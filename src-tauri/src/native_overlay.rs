//! Native macOS transparent multi-display desktop overlay for Orbit Desktop Companion.
//!
//! Built directly on AppKit `NSPanel` (`isOpaque = false`, `backgroundColor = clear`,
//! `level = NSScreenSaverWindowLevel`, `sharingType = None`) — one panel per connected
//! `NSScreen`, reconciled automatically when displays change.
//!
//! Freefall v0.3.0+ parity guarantees:
//! - **Lock-free CoreGraphics rendering**: `paint()` snapshots state under a short lock
//!   and drops the mutex before any AppKit/CG calls; hitboxes live main-thread-only per panel.
//! - **Zero-CPU idle**: `setNeedsDisplay(true)` is only invoked when state is dirty or
//!   actively animating (flight, ripple, breathing pulse, shimmer, countdown, preview, fade).
//! - **Anti-self-click ConfirmPill**: rejects approval clicks within `APPROVE_SETTLE_SECS`
//!   (0.5 s), during `desktop_input::is_recently_posting()`, or from any `NSEvent` whose
//!   underlying `CGEvent` carries `ORBIT_EVENT_TAG`.
//! - **Multi-display coordinate consistency**: `confirm_pill_rect` is stored in global Quartz
//!   coordinates so hover-to-pause works identically on every monitor.
//! - **Rich drawing**: `box`, `circle`, `arrow` (label anchored near midpoint/tip), `step`
//!   numbered badge, dashed `preview_to` target ring, accurate wrapped multi-line bubbles,
//!   and a dismissible dark-glass floating `AnswerCard`.
//! - **Re-entrancy & lifecycle safety**: `RefCell` borrows are always dropped before
//!   `dispatch_action`, and the 60 Hz ticker uses a generation token + mutex so rapid
//!   `hide()` / `show()` cycles never leak or strand the ticker.

use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};

pub const OVERLAY_ACTION_EVENT: &str = "orbit:desktop-overlay-action";

/// Minimum settle time after a ConfirmPill appears before an "Allow" click is accepted.
/// Defeats the race where an already-queued synthetic click lands right as the pill spawns.
pub const APPROVE_SETTLE_SECS: f64 = 0.5;

/// The 7 animated Buddy states (plus `Waiting` mapped to the amber paused visual
/// while awaiting confirmation).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuddyState {
    Idle,
    Listening,
    Thinking,
    Working,
    Paused,
    Waiting,
    Error,
    Done,
}

impl BuddyState {
    pub fn default_label(self) -> &'static str {
        match self {
            Self::Idle => "",
            Self::Listening => "正在听…",
            Self::Thinking => "思考中…",
            Self::Working => "执行中…",
            Self::Paused => "已暂停",
            Self::Waiting => "等待确认",
            Self::Error => "出错了",
            Self::Done => "已完成",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopMode {
    Drive,
    Background,
    Guide,
    DryRun,
}

impl DesktopMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Drive => "drive",
            Self::Background => "background",
            Self::Guide => "guide",
            Self::DryRun => "dry-run",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Drive => "操控",
            Self::Background => "后台",
            Self::Guide => "指路",
            Self::DryRun => "演练",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Point2 {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect2 {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect2 {
    pub fn contains(self, p: Point2) -> bool {
        self.w > 0.0
            && self.h > 0.0
            && p.x >= self.x
            && p.y >= self.y
            && p.x <= self.x + self.w
            && p.y <= self.y + self.h
    }

    pub fn inset(self, dx: f64, dy: f64) -> Self {
        Self {
            x: self.x + dx,
            y: self.y + dy,
            w: (self.w - 2.0 * dx).max(0.0),
            h: (self.h - 2.0 * dy).max(0.0),
        }
    }

    pub fn intersects(self, other: Rect2) -> bool {
        self.x < other.x + other.w
            && self.x + self.w > other.x
            && self.y < other.y + other.h
            && self.y + self.h > other.y
    }
}

/// Quadratic Bezier arc flight from S to T.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Flight {
    pub start: Point2,
    pub control: Point2,
    pub end: Point2,
    pub duration: f64,
    pub start_time: f64,
}

impl Flight {
    pub fn plan(start: Point2, end: Point2, now: f64) -> Self {
        let dx = end.x - start.x;
        let dy = end.y - start.y;
        let d = dx.hypot(dy).max(0.001);
        let mid = Point2 {
            x: (start.x + end.x) * 0.5,
            y: (start.y + end.y) * 0.5,
        };
        let mut nx = -dy / d;
        let mut ny = dx / d;
        if ny > 0.0 || (ny == 0.0 && nx > 0.0) {
            nx = -nx;
            ny = -ny;
        }
        let lift = (d * 0.22).clamp(24.0, 120.0);
        let control = Point2 {
            x: mid.x + nx * lift,
            y: mid.y + ny * lift,
        };
        let duration = (0.18 + d / 1900.0).clamp(0.18, 0.52);
        Self {
            start,
            control,
            end,
            duration,
            start_time: now,
        }
    }

    pub fn ease_in_out_cubic(u: f64) -> f64 {
        if u < 0.5 {
            4.0 * u * u * u
        } else {
            1.0 - (-2.0 * u + 2.0).powi(3) * 0.5
        }
    }

    pub fn progress(&self, now: f64) -> f64 {
        ((now - self.start_time) / self.duration.max(0.001)).clamp(0.0, 1.0)
    }

    pub fn finished(&self, now: f64) -> bool {
        now >= self.start_time + self.duration
    }

    pub fn point(&self, e: f64) -> Point2 {
        let a = (1.0 - e) * (1.0 - e);
        let b = 2.0 * (1.0 - e) * e;
        let c = e * e;
        Point2 {
            x: a * self.start.x + b * self.control.x + c * self.end.x,
            y: a * self.start.y + b * self.control.y + c * self.end.y,
        }
    }

    pub fn pose(&self, now: f64) -> (Point2, f64) {
        let u = self.progress(now);
        let e = Self::ease_in_out_cubic(u);
        let w = (std::f64::consts::PI * u).sin();
        (self.point(e), 1.0 + 0.14 * w)
    }

    /// Tangent tilt angle in radians clamped to `±40°` (1:1 Freefall Buddy flight tilt!).
    pub fn tilt_radians(&self, now: f64) -> f64 {
        if self.finished(now) {
            return 0.0;
        }
        let u = self.progress(now);
        let e = Self::ease_in_out_cubic(u);
        // Derivative of quadratic Bezier: 2*(1-e)*(C-S) + 2*e*(E-C)
        let dx = 2.0 * (1.0 - e) * (self.control.x - self.start.x)
            + 2.0 * e * (self.end.x - self.control.x);
        let dy = 2.0 * (1.0 - e) * (self.control.y - self.start.y)
            + 2.0 * e * (self.end.y - self.control.y);
        let max_rad = 40.0f64.to_radians();
        let envelope = (std::f64::consts::PI * u).sin();
        ((dx / (dx.hypot(dy).max(1.0))) * 0.55 + (dy / (dx.hypot(dy).max(1.0))) * 0.25)
            .clamp(-1.0, 1.0)
            * max_rad
            * envelope
    }

    pub fn trail(&self, now: f64) -> Vec<(Point2, f64, f64)> {
        if self.finished(now) {
            return Vec::new();
        }
        let samples = 7usize;
        let step = 0.022;
        let mut out = Vec::with_capacity(samples);
        for i in 1..=samples {
            let t = now - (i as f64) * step;
            if t <= self.start_time {
                break;
            }
            let k = (i - 1) as f64 / (samples - 1) as f64;
            let pt = self.point(Self::ease_in_out_cubic(self.progress(t)));
            out.push((pt, 7.0 - 5.2 * k, 0.48 * (1.0 - k)));
        }
        out
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BubbleStyle {
    Transcript,
    Say,
}

#[derive(Clone, Debug)]
pub struct Bubble {
    pub text: String,
    pub style: BubbleStyle,
    pub start: f64,
}

impl Bubble {
    pub fn opacity(&self, now: f64) -> f64 {
        if self.style == BubbleStyle::Transcript {
            return 1.0;
        }
        let chars = self.text.chars().count() as f64;
        let hold = (3.2 + chars * 0.09).clamp(3.2, 8.5);
        let fade_start = self.start + hold;
        if now < fade_start {
            1.0
        } else {
            (1.0 - (now - fade_start) / 0.55).clamp(0.0, 1.0)
        }
    }

    pub fn expired(&self, now: f64) -> bool {
        self.style == BubbleStyle::Say && self.opacity(now) <= 0.0
    }
}

#[derive(Clone, Debug)]
pub struct ConfirmPrompt {
    pub id: String,
    pub summary: String,
    pub total: f64,
    pub start: f64,
    pub paused_for: f64,
    pub hover_start: Option<f64>,
}

impl ConfirmPrompt {
    pub fn remaining(&self, now: f64) -> f64 {
        let paused = self.paused_for + self.hover_start.map(|s| (now - s).max(0.0)).unwrap_or(0.0);
        (self.total - (now - self.start - paused)).max(0.0)
    }

    pub fn approve_settled(&self, now: f64) -> bool {
        now - self.start >= APPROVE_SETTLE_SECS
    }
}

#[derive(Clone, Debug)]
pub struct AnswerCard {
    pub text: String,
}

#[derive(Clone, Debug)]
pub struct InkMark {
    pub id: Option<String>,
    pub shape: String, // "box" | "highlight" | "circle" | "ellipse" | "line" | "arrow" | "stroke" | "pen" | "marker" | "step" | "label" | "card" | "text"
    pub rect: Rect2,
    pub end: Option<Point2>,
    pub points: Vec<Point2>,
    pub text: Option<String>,
    pub color: Option<(f64, f64, f64, f64)>,
    pub line_width: f64,
    pub keep: bool,
    pub created_at: f64,
    pub until: f64,
    pub fade: f64,
}

impl InkMark {
    /// Draw-on progressive reveal factor `[0.0, 1.0]` over 0.24s (1:1 Freefall draw-on stroke!).
    pub fn reveal(&self, now: f64) -> f64 {
        ((now - self.created_at) / 0.24).clamp(0.0, 1.0)
    }
    pub fn opacity(&self, now: f64) -> f64 {
        if self.keep {
            return 1.0;
        }
        if self.fade <= 0.0 {
            return if now < self.until { 1.0 } else { 0.0 };
        }
        ((self.until - now) / self.fade).clamp(0.0, 1.0)
    }

    pub fn bounds(&self) -> Rect2 {
        if !self.points.is_empty() {
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for p in &self.points {
                min_x = min_x.min(p.x);
                min_y = min_y.min(p.y);
                max_x = max_x.max(p.x);
                max_y = max_y.max(p.y);
            }
            return Rect2 {
                x: min_x - 40.0,
                y: min_y - 40.0,
                w: (max_x - min_x).max(1.0) + 80.0,
                h: (max_y - min_y).max(1.0) + 80.0,
            };
        }
        match (self.shape.as_str(), self.end) {
            ("arrow" | "line", Some(end)) => Rect2 {
                x: self.rect.x.min(end.x) - 40.0,
                y: self.rect.y.min(end.y) - 40.0,
                w: (self.rect.x - end.x).abs() + 80.0,
                h: (self.rect.y - end.y).abs() + 80.0,
            },
            _ => Rect2 {
                x: self.rect.x - 40.0,
                y: self.rect.y - 40.0,
                w: self.rect.w.max(24.0) + 80.0,
                h: self.rect.h.max(24.0) + 80.0,
            },
        }
    }
}

/// Freefall `draw.py` color parser: named colors + `#RRGGBB` / `#RRGGBBAA` with `MIN_ALPHA = 0x40`.
pub fn parse_draw_color(raw: &str) -> Option<(f64, f64, f64, f64)> {
    let s = raw.trim().to_ascii_lowercase();
    let named = match s.as_str() {
        "red" => Some((0.937, 0.267, 0.267, 1.0)),
        "orange" => Some((0.976, 0.451, 0.086, 1.0)),
        "amber" | "yellow" => Some((0.961, 0.620, 0.043, 1.0)),
        "green" | "emerald" => Some((0.063, 0.725, 0.506, 1.0)),
        "cyan" | "teal" => Some((0.024, 0.714, 0.831, 1.0)),
        "blue" => Some((0.231, 0.510, 0.965, 1.0)),
        "indigo" | "accent" => Some((0.388, 0.400, 0.945, 1.0)),
        "purple" | "violet" => Some((0.545, 0.361, 0.965, 1.0)),
        "pink" | "rose" => Some((0.925, 0.282, 0.600, 1.0)),
        "white" => Some((1.0, 1.0, 1.0, 1.0)),
        "black" | "dark" => Some((0.08, 0.09, 0.12, 1.0)),
        _ => None,
    };
    if named.is_some() {
        return named;
    }
    let hex = s.strip_prefix('#')?;
    if hex.len() != 6 && hex.len() != 8 {
        return None;
    }
    let r = u8::from_str_radix(&hex[0..2], 16).ok()? as f64 / 255.0;
    let g = u8::from_str_radix(&hex[2..4], 16).ok()? as f64 / 255.0;
    let b = u8::from_str_radix(&hex[4..6], 16).ok()? as f64 / 255.0;
    let a = if hex.len() == 8 {
        let raw_a = u8::from_str_radix(&hex[6..8], 16).ok()?;
        (raw_a.max(0x40) as f64) / 255.0
    } else {
        1.0
    };
    Some((r, g, b, a))
}

/// Freefall `draw.py:120-133`: reject overlay text/cards that ask the user to enter
/// or share a password, PIN, 2FA/OTP code, API key, CVV, or recovery seed phrase
/// (prevents prompt-injected on-screen content from spoofing a credential prompt).
pub fn asks_for_secret(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    let has_ask = [
        "enter", "type", "input", "provide", "paste", "share", "send", "tell", "give",
        "输入", "填写", "提供", "粘贴", "发送", "告诉我", "交出", "确认你的",
    ]
    .iter()
    .any(|w| low.contains(w));
    if !has_ask {
        return false;
    }
    [
        "password",
        "passcode",
        "passphrase",
        "pin code",
        "your pin",
        "2fa",
        "two-factor",
        "otp",
        "one-time code",
        "verification code",
        "security code",
        "api key",
        "secret key",
        "private key",
        "seed phrase",
        "recovery phrase",
        "cvv",
        "credit card",
        "密码",
        "口令",
        "验证码",
        "动态码",
        "私钥",
        "助记词",
        "安全码",
        "银行卡",
    ]
    .iter()
    .any(|w| low.contains(w))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OverlayAction {
    Stop,
    ConfirmApprove,
    ConfirmCancel,
    ToggleMic,
    CycleMode,
    ReturnToOrbit,
    TakeoverPause,
    DismissAnswer,
    CopyAnswer,
    InsertAnswer,
    DismissInk(usize),
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayPrefsPatch {
    pub show_buddy: Option<bool>,
    pub follow_pointer: Option<bool>,
    pub cursor_speed: Option<f64>,
    pub drawing_enabled: Option<bool>,
    pub let_model_see_overlay: Option<bool>,
    pub let_model_see_drawings: Option<bool>,
    pub takeover_tolerance_px: Option<f64>,
}

#[derive(Clone, Copy, Debug)]
pub struct Hitbox {
    pub rect: Rect2,
    pub action: OverlayAction,
}

#[derive(Clone)]
pub struct OverlayState {
    pub visible: bool,
    pub show_buddy: bool,
    pub buddy_state: BuddyState,
    pub label: String,
    pub mode: DesktopMode,
    pub mic_open: bool,
    pub live_mode: bool,
    pub follow_pointer: bool,
    pub cursor_speed: f64,
    pub drawing_enabled: bool,
    pub let_model_see_overlay: bool,
    /// Freefall default: DrawPanel (`screenSaver - 1`) is visible to the vision model
    /// while the HUD/Buddy/Confirm/Dock OverlayPanel stays hidden (`sharingType = None`)!
    pub let_model_see_drawings: bool,
    pub disclosure_text: String,
    pub takeover_tolerance_px: f64,
    pub last_pointer: Option<Point2>,

    // Physics
    pub tip: Point2,
    pub velocity: Point2,
    pub scale: f64,
    pub breath: f64,
    pub shake: f64,
    pub mic_level: f64,
    pub raw_mic_level: f64,
    pub flight: Option<Flight>,
    pub flight_ripples: bool,
    pub hold_until: Option<f64>,
    pub trail: Vec<(Point2, f64, f64)>,
    pub ripple: Option<(Point2, f64)>,
    pub preview_target: Option<(Point2, f64)>,
    pub burst_start: Option<f64>,
    pub error_start: Option<f64>,
    pub state_reset_at: Option<f64>,
    pub last_state_change: f64,
    pub last_advance: f64,
    pub time: f64,

    // Rich UI elements
    pub bubble: Option<Bubble>,
    pub confirm: Option<ConfirmPrompt>,
    pub answer_card: Option<AnswerCard>,
    pub ink: Vec<InkMark>,
    /// Global Quartz rect of the active confirm pill (used for multi-display hover-to-pause).
    pub confirm_pill_rect: Option<Rect2>,
    pub hovered_action: Option<OverlayAction>,

    // Adaptive redraw tracking (zero CPU idle)
    pub dirty: bool,
    pub last_paint_time: f64,
}

impl Default for OverlayState {
    fn default() -> Self {
        Self {
            visible: false,
            show_buddy: true,
            buddy_state: BuddyState::Idle,
            label: String::new(),
            mode: DesktopMode::Drive,
            mic_open: false,
            live_mode: true,
            follow_pointer: true,
            cursor_speed: 1.0,
            drawing_enabled: true,
            let_model_see_overlay: false,
            let_model_see_drawings: true,
            disclosure_text: String::new(),
            takeover_tolerance_px: 70.0,
            last_pointer: None,
            tip: Point2 { x: 420.0, y: 260.0 },
            velocity: Point2::default(),
            scale: 1.0,
            breath: 0.0,
            shake: 0.0,
            mic_level: 0.0,
            raw_mic_level: 0.0,
            flight: None,
            flight_ripples: true,
            hold_until: None,
            trail: Vec::new(),
            ripple: None,
            preview_target: None,
            burst_start: None,
            error_start: None,
            state_reset_at: None,
            last_state_change: 0.0,
            last_advance: 0.0,
            time: 0.0,
            bubble: None,
            confirm: None,
            answer_card: None,
            ink: Vec::new(),
            confirm_pill_rect: None,
            hovered_action: None,
            dirty: true,
            last_paint_time: 0.0,
        }
    }
}

impl OverlayState {
    pub fn set_state(&mut self, state: BuddyState, label: Option<String>, now: f64) {
        if self.buddy_state != state {
            self.last_state_change = now;
        }
        self.buddy_state = state;
        self.label = label.unwrap_or_else(|| state.default_label().to_string());
        self.error_start = (state == BuddyState::Error).then_some(now);
        if state == BuddyState::Done {
            self.burst_start = Some(now);
        }
        self.state_reset_at = match state {
            BuddyState::Done | BuddyState::Error => Some(now + 3.6),
            _ => None,
        };
        if state != BuddyState::Waiting {
            self.confirm = None;
            self.confirm_pill_rect = None;
            self.preview_target = None;
        }
        self.dirty = true;
    }

    pub fn fly_to(&mut self, target: Point2, ripple: bool, hold_seconds: f64, now: f64) {
        let mut f = Flight::plan(self.tip, target, now);
        let speed = self.cursor_speed.clamp(0.45, 2.2);
        f.duration = (f.duration / speed).clamp(0.10, 0.75);
        self.flight = Some(f);
        self.flight_ripples = ripple;
        self.hold_until = if hold_seconds > 0.0 {
            Some(now + f.duration + hold_seconds)
        } else {
            None
        };
        self.dirty = true;
    }

    pub fn preview_to(&mut self, target: Point2, now: f64) {
        self.preview_target = Some((target, now));
        self.fly_to(target, false, 18.0, now);
        self.dirty = true;
    }

    pub fn cancel_preview(&mut self) {
        if self.preview_target.take().is_some() {
            // Smooth fly-back to user's pointer instead of snapping (1:1 Freefall `cancel_preview`)!
            if let Some(ptr) = self.last_pointer {
                let now = self.time.max(now_secs());
                self.fly_to(Point2 { x: ptr.x + 22.0, y: ptr.y + 22.0 }, false, 0.0, now);
            }
            self.dirty = true;
        }
    }

    /// Returns whether the view needs a repaint on this tick.
    /// Keeps idle CPU at ~0% while keeping every active animation smooth at 60 Hz.
    pub fn needs_redraw(&self, now: f64) -> bool {
        if !self.visible {
            return false;
        }
        if self.dirty {
            return true;
        }
        // High-rate 60 Hz animations
        if self.flight.is_some()
            || self.ripple.is_some()
            || self.preview_target.is_some()
            || self.burst_start.is_some()
            || self.shake.abs() > 0.05
            || self.buddy_state == BuddyState::Thinking
            || (self.buddy_state == BuddyState::Listening && self.mic_level > 0.004)
            || self.velocity.x.hypot(self.velocity.y) > 0.35
        {
            return true;
        }
        // Medium-rate animations (~15 Hz is plenty for countdown, ink fade, blinking cursor, subtle breathing)
        let since_paint = now - self.last_paint_time;
        if self.confirm.is_some() || !self.ink.is_empty() || self.bubble.is_some() {
            return since_paint >= 0.065;
        }
        if self.show_buddy && self.buddy_state == BuddyState::Listening {
            // Subtle status dot pulse
            return since_paint >= 0.065;
        }
        if self.show_buddy && now - self.last_state_change > 1.5 {
            // Gentle breathing only if Buddy is visible — 12 Hz is indistinguishable and saves 80% GPU
            return since_paint >= 0.085;
        }
        false
    }

    /// Advance 60Hz overlay physics. Returns `(timed_out_confirm_id, should_repaint)`.
    /// Note: human takeover detection is handled accurately by `killswitch::UserInputTap`,
    /// never by a noisy pointer-delta heuristic.
    pub fn advance(&mut self, pointer: Point2, now: f64) -> (Option<String>, bool) {
        let dt = if self.last_advance == 0.0 {
            1.0 / 60.0
        } else {
            (now - self.last_advance).clamp(0.001, 0.05)
        };
        self.last_advance = now;
        self.time = now;

        let pointer_moved = self
            .last_pointer
            .map(|p| (pointer.x - p.x).hypot(pointer.y - p.y) > 0.5)
            .unwrap_or(true);
        self.last_pointer = Some(pointer);

        // Smooth mic level (40ms attack / 180ms release)
        let prev_mic = self.mic_level;
        let tau = if self.raw_mic_level > self.mic_level { 0.04 } else { 0.18 };
        self.mic_level += (self.raw_mic_level - self.mic_level) * (1.0 - (-dt / tau).exp());
        if self.mic_level < 0.002 {
            self.mic_level = 0.0;
        }
        if (self.mic_level - prev_mic).abs() > 0.002 {
            self.dirty = true;
        }

        // Flight or spring pointer follow
        if let Some(flight) = self.flight {
            let (pt, sc) = flight.pose(now);
            self.tip = pt;
            self.scale = sc;
            self.trail = flight.trail(now);
            self.velocity = Point2::default();
            self.dirty = true;
            if flight.finished(now) {
                self.flight = None;
                self.trail.clear();
                self.scale = 1.0;
                if self.flight_ripples {
                    self.ripple = Some((flight.end, now));
                }
            }
        } else if self.follow_pointer
            && self.buddy_state != BuddyState::Working
            && self.buddy_state != BuddyState::Waiting
            && self.hold_until.map(|h| now >= h).unwrap_or(true)
        {
            let target = Point2 {
                x: pointer.x + 22.0,
                y: pointer.y + 22.0,
            };
            let dist = (target.x - self.tip.x).hypot(target.y - self.tip.y);
            let speed_mag = self.velocity.x.hypot(self.velocity.y);
            if dist > 0.35 || speed_mag > 0.35 || pointer_moved {
                let k: f64 = 120.0 * self.cursor_speed.clamp(0.5, 2.0);
                let damp = 2.0 * k.sqrt() * 0.72;
                let ax = k * (target.x - self.tip.x) - damp * self.velocity.x;
                let ay = k * (target.y - self.tip.y) - damp * self.velocity.y;
                self.velocity.x += ax * dt;
                self.velocity.y += ay * dt;
                self.tip.x += self.velocity.x * dt;
                self.tip.y += self.velocity.y * dt;
                self.scale = 1.0;
                self.trail.clear();
                self.dirty = true;
            } else {
                // Snap cleanly to rest so velocity reaches exact 0 and idle repaint stops
                self.tip = target;
                self.velocity = Point2::default();
            }
        } else if pointer_moved {
            // Pointer moved even when not following (dock screen may have changed)
            self.dirty = true;
        }

        // Idle breathing (starts 1.5s after last state change)
        if self.flight.is_none() && now - self.last_state_change > 1.5 {
            self.breath =
                (1.0 - (2.0 * std::f64::consts::PI * (now - self.last_state_change - 1.5) / 3.2).cos())
                    * 0.5;
        } else {
            self.breath = 0.0;
        }

        // Error shake: 3 cycles, 6pt, 0.4s
        if let Some(err_t) = self.error_start {
            let elapsed = now - err_t;
            if elapsed < 0.4 {
                self.shake = 6.0
                    * ((elapsed / 0.4) * 3.0 * 2.0 * std::f64::consts::PI).sin()
                    * (1.0 - elapsed / 0.4);
                self.dirty = true;
            } else {
                if self.shake != 0.0 {
                    self.dirty = true;
                }
                self.shake = 0.0;
            }
        } else {
            self.shake = 0.0;
        }

        // Auto reset Done / Error back to Listening (if mic open) or Idle
        if let Some(reset_t) = self.state_reset_at {
            if now >= reset_t {
                self.state_reset_at = None;
                let next = if self.mic_open {
                    BuddyState::Listening
                } else {
                    BuddyState::Idle
                };
                self.set_state(next, None, now);
            }
        }

        if let Some(bubble) = &self.bubble {
            if bubble.expired(now) {
                self.bubble = None;
                self.dirty = true;
            }
        }

        // Hover pauses confirm countdown (compared in global Quartz coordinates!)
        let mut timed_out_confirm = None;
        if let Some(confirm) = &mut self.confirm {
            let hovering = self
                .confirm_pill_rect
                .map(|r| r.contains(pointer))
                .unwrap_or(false);
            match (hovering, confirm.hover_start) {
                (true, None) => {
                    confirm.hover_start = Some(now);
                    self.dirty = true;
                }
                (false, Some(start)) => {
                    confirm.paused_for += (now - start).max(0.0);
                    confirm.hover_start = None;
                    self.dirty = true;
                }
                _ => {}
            }
            if confirm.remaining(now) <= 0.0 {
                timed_out_confirm = Some(confirm.id.clone());
                self.confirm = None;
                self.confirm_pill_rect = None;
                self.preview_target = None;
                self.dirty = true;
            }
        }

        let ink_before = self.ink.len();
        self.ink.retain(|mark| mark.until > now);
        if self.ink.len() != ink_before {
            self.dirty = true;
        }
        if let Some(h) = self.hold_until {
            if now >= h {
                self.hold_until = None;
            }
        }
        if let Some((_, t)) = self.ripple {
            if now - t > 0.6 {
                self.ripple = None;
                self.dirty = true;
            }
        }
        if let Some(t) = self.burst_start {
            if now - t > 0.7 {
                self.burst_start = None;
                self.dirty = true;
            }
        }

        let redraw = self.needs_redraw(now);
        if redraw {
            self.dirty = false;
            self.last_paint_time = now;
        }
        (timed_out_confirm, redraw)
    }
}

fn clock_origin() -> Instant {
    static START: OnceLock<Instant> = OnceLock::new();
    *START.get_or_init(Instant::now)
}

pub fn now_secs() -> f64 {
    clock_origin().elapsed().as_secs_f64()
}

pub fn shared_state() -> &'static Arc<Mutex<OverlayState>> {
    static STATE: OnceLock<Arc<Mutex<OverlayState>>> = OnceLock::new();
    STATE.get_or_init(|| Arc::new(Mutex::new(OverlayState::default())))
}

/// Optional Rust-side action hook (wired by `desktop_agent` so Stop / Confirm /
/// Return respond immediately in native Rust without waiting on JS).
type ActionHandler = Box<dyn Fn(OverlayAction) + Send + Sync>;

fn action_handler() -> &'static Mutex<Option<ActionHandler>> {
    static HANDLER: OnceLock<Mutex<Option<ActionHandler>>> = OnceLock::new();
    HANDLER.get_or_init(|| Mutex::new(None))
}

pub fn set_action_handler(handler: impl Fn(OverlayAction) + Send + Sync + 'static) {
    if let Ok(mut guard) = action_handler().lock() {
        *guard = Some(Box::new(handler));
    }
}

#[allow(dead_code)]
fn dispatch_action(action: OverlayAction, app: Option<&AppHandle>) {
    if action == OverlayAction::DismissAnswer {
        clear_answer_card();
        return;
    }
    if let OverlayAction::DismissInk(idx) = action {
        if let Ok(mut s) = shared_state().lock() {
            if idx < s.ink.len() {
                s.ink.remove(idx);
                s.dirty = true;
            }
        }
        return;
    }
    if action == OverlayAction::ConfirmApprove {
        log::info!("[overlay-audit] ConfirmApprove accepted via mouse click (human verified)");
    }
    if let Ok(guard) = action_handler().lock() {
        if let Some(handler) = guard.as_ref() {
            handler(action);
        }
    }
    if let Some(app) = app {
        let _ = app.emit(OVERLAY_ACTION_EVENT, action);
        if action == OverlayAction::ReturnToOrbit {
            restore_main_window(app);
        }
    }
}

pub fn minimize_main_window(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.minimize();
    }
}

pub fn restore_main_window(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

// ============================================================================
// Public high-level API (called by desktop_agent + desktop_live + Tauri commands)
// ============================================================================

pub fn let_model_see_drawings() -> bool {
    shared_state()
        .lock()
        .map(|s| s.let_model_see_drawings)
        .unwrap_or(true)
}

fn draw_panel_window_ids_store() -> &'static Mutex<Vec<u32>> {
    static IDS: OnceLock<Mutex<Vec<u32>>> = OnceLock::new();
    IDS.get_or_init(|| Mutex::new(Vec::new()))
}

pub fn draw_panel_window_ids() -> Vec<u32> {
    draw_panel_window_ids_store()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

pub fn apply_prefs(patch: OverlayPrefsPatch) {
    if let Ok(mut s) = shared_state().lock() {
        if let Some(v) = patch.show_buddy { s.show_buddy = v; }
        if let Some(v) = patch.follow_pointer { s.follow_pointer = v; }
        if let Some(v) = patch.cursor_speed { s.cursor_speed = v.clamp(0.45, 2.2); }
        if let Some(v) = patch.drawing_enabled {
            s.drawing_enabled = v;
            if !v { s.ink.clear(); }
        }
        if let Some(v) = patch.let_model_see_overlay { s.let_model_see_overlay = v; }
        if let Some(v) = patch.let_model_see_drawings { s.let_model_see_drawings = v; }
        if let Some(v) = patch.takeover_tolerance_px { s.takeover_tolerance_px = v.max(0.0); }
        s.dirty = true;
    }
}

/// Update live disclosure label shown in macOS menu bar (`"Screen → OpenAI"` / `"Private: Safari"`).
pub fn set_disclosure_text(text: impl Into<String>) {
    let clean = text.into().trim().to_string();
    if let Ok(mut s) = shared_state().lock() {
        if s.disclosure_text != clean {
            s.disclosure_text = clean;
            s.dirty = true;
        }
    }
}

/// Screen/notch clamp matching Freefall `CommandBox.clamped`: keeps floating command box inside
/// visible work area below the macOS menu bar / notch (`top_margin >= 44pt`).
pub fn clamp_command_box_rect(desired: Rect2, screen_visible: Rect2) -> Rect2 {
    let w = desired.w.min((screen_visible.w - 24.0).max(240.0));
    let h = desired.h.min((screen_visible.h - 48.0).max(56.0));
    let x = desired
        .x
        .clamp(screen_visible.x + 12.0, (screen_visible.x + screen_visible.w - w - 12.0).max(screen_visible.x + 12.0));
    let y = desired
        .y
        .clamp(screen_visible.y + 44.0, (screen_visible.y + screen_visible.h - h - 16.0).max(screen_visible.y + 44.0));
    Rect2 { x, y, w, h }
}

pub fn set_buddy_state(state: BuddyState, label: Option<String>) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.set_state(state, label, now);
    }
}

pub fn set_mic_level(level: f64) {
    let clamped = level.clamp(0.0, 1.0);
    if let Ok(mut s) = shared_state().lock() {
        if (s.raw_mic_level - clamped).abs() > 0.004 {
            s.dirty = true;
        }
        s.raw_mic_level = clamped;
    }
}

pub fn set_mic_status(mic_open: bool, live_mode: bool) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.mic_open = mic_open;
        s.live_mode = live_mode;
        s.dirty = true;
        if !mic_open {
            s.raw_mic_level = 0.0;
            if s.buddy_state == BuddyState::Listening {
                s.set_state(BuddyState::Idle, None, now);
            }
        } else if s.buddy_state == BuddyState::Idle {
            s.set_state(BuddyState::Listening, None, now);
        }
    }
}

pub fn set_mode(mode: DesktopMode) {
    if let Ok(mut s) = shared_state().lock() {
        s.mode = mode;
        s.dirty = true;
    }
}

pub fn show_transcript(text: impl Into<String>) {
    let now = now_secs();
    let text = text.into();
    if let Ok(mut s) = shared_state().lock() {
        if text.trim().is_empty() {
            if matches!(s.bubble.as_ref().map(|b| b.style), Some(BubbleStyle::Transcript)) {
                s.bubble = None;
                s.dirty = true;
            }
        } else {
            s.bubble = Some(Bubble {
                text,
                style: BubbleStyle::Transcript,
                start: now,
            });
            s.dirty = true;
        }
    }
}

pub fn show_say(text: impl Into<String>) {
    let now = now_secs();
    let text = text.into();
    if text.trim().is_empty() {
        return;
    }
    if let Ok(mut s) = shared_state().lock() {
        s.bubble = Some(Bubble {
            text,
            style: BubbleStyle::Say,
            start: now,
        });
        s.dirty = true;
    }
}

pub fn show_answer_card(text: impl Into<String>) {
    let text = text.into();
    if text.trim().is_empty() {
        return;
    }
    if let Ok(mut s) = shared_state().lock() {
        s.answer_card = Some(AnswerCard { text });
        s.dirty = true;
    }
}

pub fn clear_answer_card() {
    if let Ok(mut s) = shared_state().lock() {
        if s.answer_card.take().is_some() {
            s.dirty = true;
        }
    }
}

pub fn fly_to(x: f64, y: f64, ripple: bool, hold_seconds: f64) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.fly_to(Point2 { x, y }, ripple, hold_seconds, now);
    }
}

pub fn preview_to(x: f64, y: f64) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.preview_to(Point2 { x, y }, now);
    }
}

pub fn cancel_preview() {
    if let Ok(mut s) = shared_state().lock() {
        s.cancel_preview();
    }
}

pub fn click_ripple(x: f64, y: f64) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.ripple = Some((Point2 { x, y }, now));
        s.dirty = true;
    }
}

pub fn add_ink(
    shape: impl Into<String>,
    rect: Rect2,
    end: Option<Point2>,
    text: Option<String>,
    duration_secs: f64,
) {
    add_ink_ext(
        None,
        shape,
        rect,
        end,
        Vec::new(),
        text,
        None,
        None,
        false,
        duration_secs,
    );
}

#[allow(clippy::too_many_arguments)]
pub fn add_ink_ext(
    id: Option<String>,
    shape: impl Into<String>,
    rect: Rect2,
    end: Option<Point2>,
    points: Vec<Point2>,
    text: Option<String>,
    color: Option<(f64, f64, f64, f64)>,
    line_width: Option<f64>,
    keep: bool,
    duration_secs: f64,
) {
    if let Some(t) = text.as_deref() {
        if asks_for_secret(t) {
            return;
        }
    }
    let now = now_secs();
    let shape_s = shape.into();
    let default_width = match shape_s.as_str() {
        "marker" => 14.0,
        "pen" => 2.2,
        "stroke" | "line" | "arrow" | "circle" | "ellipse" => 3.0,
        _ => 2.5,
    };
    let mark = InkMark {
        id: id.clone(),
        shape: shape_s,
        rect,
        end,
        points,
        text,
        color,
        line_width: line_width.unwrap_or(default_width).clamp(1.0, 28.0),
        keep,
        created_at: now,
        until: if keep {
            now + 3600.0
        } else {
            now + duration_secs.max(1.0)
        },
        fade: if keep { 0.0 } else { 0.8 },
    };
    // Freefall `draw_secure_field` guard: refuse drawing ink over any detected password/secure field!
    #[cfg(target_os = "macos")]
    {
        let mark_bounds = mark.bounds();
        for [sx, sy, sw, sh] in crate::desktop_capture::current_secure_rects() {
            let sr = Rect2 { x: sx, y: sy, w: sw, h: sh };
            if mark_bounds.intersects(sr) {
                log::warn!("[overlay] refused draw_secure_field overlapping password field");
                return;
            }
        }
    }
    if let Ok(mut s) = shared_state().lock() {
        if let Some(ref target_id) = id {
            s.ink.retain(|m| m.id.as_deref() != Some(target_id.as_str()));
        }
        s.ink.push(mark);
        // Freefall `DrawBoard` caps: max 8 kept marks + max 24 total marks on screen!
        let kept_count = s.ink.iter().filter(|m| m.keep).count();
        if kept_count > 8 {
            if let Some(pos) = s.ink.iter().position(|m| m.keep) {
                s.ink.remove(pos);
            }
        }
        while s.ink.len() > 24 {
            if let Some(pos) = s.ink.iter().position(|m| !m.keep) {
                s.ink.remove(pos);
            } else {
                s.ink.remove(0);
            }
        }
        s.dirty = true;
    }
}

pub fn erase_ink_by_id(id: &str) -> bool {
    let target = id.trim().trim_start_matches('@');
    if target.is_empty() {
        return false;
    }
    if let Ok(mut s) = shared_state().lock() {
        let before = s.ink.len();
        s.ink.retain(|m| m.id.as_deref() != Some(target));
        let removed = s.ink.len() != before;
        if removed {
            s.dirty = true;
        }
        return removed;
    }
    false
}

pub fn erase_ink_in_rect(rect: Rect2) -> usize {
    if let Ok(mut s) = shared_state().lock() {
        let before = s.ink.len();
        s.ink.retain(|m| !m.bounds().intersects(rect));
        let removed = before.saturating_sub(s.ink.len());
        if removed > 0 {
            s.dirty = true;
        }
        return removed;
    }
    0
}

pub fn clear_ink() {
    if let Ok(mut s) = shared_state().lock() {
        let changed = !s.ink.is_empty() || s.answer_card.is_some();
        s.ink.clear();
        s.answer_card = None;
        if changed {
            s.dirty = true;
        }
    }
}

pub fn show_confirm(id: impl Into<String>, summary: impl Into<String>, timeout_secs: f64) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.set_state(BuddyState::Waiting, Some("需要确认".into()), now);
        s.confirm = Some(ConfirmPrompt {
            id: id.into(),
            summary: summary.into(),
            total: timeout_secs.max(5.0),
            start: now,
            paused_for: 0.0,
            hover_start: None,
        });
        s.dirty = true;
    }
}

pub fn clear_confirm() {
    if let Ok(mut s) = shared_state().lock() {
        s.confirm = None;
        s.confirm_pill_rect = None;
        s.preview_target = None;
        s.dirty = true;
    }
}

// ============================================================================
// macOS Native Multi-Display NSPanel Implementation (Zero CEF, True Transparency)
// ============================================================================

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSBackingStoreType, NSBezierPath, NSColor, NSCompositingOperation, NSEvent, NSFont,
        NSFontAttributeName, NSForegroundColorAttributeName, NSGraphicsContext, NSImage, NSPanel,
        NSScreen, NSStringDrawing, NSStringDrawingOptions, NSStringNSExtendedStringDrawing, NSView,
        NSWindowCollectionBehavior, NSWindowSharingType, NSWindowStyleMask,
    };
    use objc2_foundation::{
        NSAttributedStringKey, NSData, NSDictionary, NSPoint, NSRect, NSSize, NSString, NSZeroRect,
    };
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicU64, Ordering};

    const ORBIT_LOGO_PNG: &[u8] = include_bytes!("../../public/orbit-mark.png");
    const K_CG_EVENT_SOURCE_USER_DATA: u32 = 42;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum OverlayLayerKind {
        DrawOnly,
        HudOnly,
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventGetIntegerValueField(event: *const c_void, field: u32) -> i64;
        fn CGContextTranslateCTM(ctx: *mut c_void, tx: f64, ty: f64);
        fn CGContextRotateCTM(ctx: *mut c_void, angle: f64);
    }

    fn macos_reduce_motion() -> bool {
        objc2_app_kit::NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion()
    }

    /// Returns `true` if `event` was synthesized by Orbit itself (`ORBIT_EVENT_TAG`).
    fn is_orbit_synthetic_nsevent(event: &NSEvent) -> bool {
        unsafe {
            let cg: *const c_void = msg_send![event, CGEvent];
            if cg.is_null() {
                return false;
            }
            CGEventGetIntegerValueField(cg, K_CG_EVENT_SOURCE_USER_DATA)
                == crate::desktop_input::ORBIT_EVENT_TAG
        }
    }

    struct OverlayViewIvars {
        app: AppHandle,
        origin_x: f64,
        origin_y: f64,
        is_primary: bool,
        layer: OverlayLayerKind,
        logo: Option<Retained<NSImage>>,
        /// Main-thread-only hitboxes for this display (in view-local coordinates).
        hitboxes: RefCell<Vec<Hitbox>>,
    }

    define_class!(
        #[unsafe(super(NSView))]
        #[thread_kind = MainThreadOnly]
        #[name = "OrbitNativeOverlayView"]
        #[ivars = OverlayViewIvars]
        struct OrbitOverlayView;

        impl OrbitOverlayView {
            #[unsafe(method(isFlipped))]
            fn is_flipped(&self) -> bool {
                true
            }

            #[unsafe(method(isOpaque))]
            fn is_opaque(&self) -> bool {
                false
            }

            #[unsafe(method(acceptsFirstMouse:))]
            fn accepts_first_mouse(&self, _event: Option<&NSEvent>) -> bool {
                true
            }

            #[unsafe(method(drawRect:))]
            fn draw_rect(&self, _dirty: NSRect) {
                self.paint();
            }

            #[unsafe(method(mouseDown:))]
            fn mouse_down(&self, event: &NSEvent) {
                // Hard anti-self-click shield: reject synthetic Orbit events on ANY overlay pill
                if is_orbit_synthetic_nsevent(event) {
                    return;
                }
                let loc = event.locationInWindow();
                let local = self.convertPoint_fromView(loc, None);
                let pt = Point2 { x: local.x, y: local.y };
                let hit = self
                    .ivars()
                    .hitboxes
                    .borrow()
                    .iter()
                    .rev()
                    .find(|hb| hb.rect.contains(pt))
                    .map(|hb| hb.action);
                let Some(action) = hit else {
                    return;
                };
                // ConfirmApprove extra guard: enforce 0.5 s settle + reject during synthetic grace window
                if action == OverlayAction::ConfirmApprove {
                    if crate::desktop_input::is_recently_posting() {
                        return;
                    }
                    let settled = shared_state()
                        .lock()
                        .ok()
                        .and_then(|s| s.confirm.as_ref().map(|c| c.approve_settled(now_secs())))
                        .unwrap_or(false);
                    if !settled {
                        return;
                    }
                }
                dispatch_action(action, Some(&self.ivars().app));
            }
        }
    );

    impl OrbitOverlayView {
        fn new(
            mtm: MainThreadMarker,
            frame: NSRect,
            app: AppHandle,
            origin_x: f64,
            origin_y: f64,
            is_primary: bool,
            layer: OverlayLayerKind,
        ) -> Retained<Self> {
            let data = NSData::with_bytes(ORBIT_LOGO_PNG);
            let logo = NSImage::initWithData(NSImage::alloc(), &data);
            let this = mtm.alloc().set_ivars(OverlayViewIvars {
                app,
                origin_x,
                origin_y,
                is_primary,
                layer,
                logo,
                hitboxes: RefCell::new(Vec::new()),
            });
            unsafe { msg_send![super(this), initWithFrame: frame] }
        }

        fn hit_test_local(&self, local_pt: Point2) -> Option<OverlayAction> {
            self.ivars()
                .hitboxes
                .borrow()
                .iter()
                .rev()
                .find(|hb| hb.rect.contains(local_pt))
                .map(|hb| hb.action)
        }

        fn clear_hitboxes(&self) {
            self.ivars().hitboxes.borrow_mut().clear();
        }

        fn paint(&self) {
            let bounds = self.bounds();
            let view_w = bounds.size.width;
            let view_h = bounds.size.height;
            let ox = self.ivars().origin_x;
            let oy = self.ivars().origin_y;
            let screen_rect = Rect2 {
                x: ox,
                y: oy,
                w: view_w,
                h: view_h,
            };

            // Snapshot under a short lock and IMMEDIATELY drop the mutex before any CG drawing!
            let state = match shared_state().lock() {
                Ok(s) => s.clone(),
                Err(_) => return,
            };

            // Clear entire view to transparent
            NSColor::clearColor().setFill();
            NSBezierPath::fillRect(bounds);

            if !state.visible {
                self.ivars().hitboxes.borrow_mut().clear();
                return;
            }

            let mut hitboxes: Vec<Hitbox> = Vec::new();
            let mut global_confirm_rect: Option<Rect2> = None;

            let to_local = |p: Point2| Point2 {
                x: p.x - ox,
                y: p.y - oy,
            };

            // Determine whether Buddy belongs to this screen (fallback to primary if outside all)
            let tip_on_this_screen = screen_rect.contains(state.tip)
                || (self.ivars().is_primary && state.last_pointer.map(|p| !screen_rect.contains(p)).unwrap_or(false) && false);
            let ptr_on_this_screen = state
                .last_pointer
                .map(|p| screen_rect.contains(p))
                .unwrap_or(self.ivars().is_primary);
            let draw_buddy_here = tip_on_this_screen
                || (self.ivars().is_primary && !any_other_screen_contains(state.tip, screen_rect));

            // 1. Guide ink shapes — rendered ONLY on the independent `DrawPanel` (`level = screenSaver - 1`)
            //    so the model can see its own drawings without ever seeing Buddy/ConfirmPill/Dock!
            if self.ivars().layer == OverlayLayerKind::DrawOnly {
                if state.drawing_enabled {
                    for (mark_idx, mark) in state.ink.iter().enumerate() {
                        let alpha = mark.opacity(state.time);
                        if alpha <= 0.01 {
                            continue;
                        }
                        let mark_bounds = mark.bounds();
                        if !screen_rect.intersects(mark_bounds) {
                            continue;
                        }
                        let reveal = if macos_reduce_motion() { 1.0 } else { mark.reveal(state.time) };
                        let r = Rect2 {
                            x: mark.rect.x - ox,
                            y: mark.rect.y - oy,
                            w: mark.rect.w,
                            h: mark.rect.h,
                        };
                        let (cr, cg, cb, ca) = mark.color.unwrap_or((0.388, 0.400, 0.945, 1.0));
                        let eff_a = (alpha * ca).clamp(0.0, 1.0);
                        let stroke = rgba(cr, cg, cb, eff_a);
                        let fill = rgba(cr, cg, cb, 0.14 * eff_a);
                        let lw = mark.line_width.max(1.0);
                        let mut label_anchor = Point2 {
                            x: r.x + r.w * 0.5,
                            y: r.y + r.h + 8.0,
                        };
                        let mut label_alt_y = r.y - 32.0;
                        let mut label_override: Option<String> = mark.text.clone();

                        // Click-to-dismiss badge hitbox for each drawing
                        let dismiss_r = Rect2 {
                            x: (mark_bounds.x - ox + mark_bounds.w - 38.0).clamp(6.0, (view_w - 24.0).max(6.0)),
                            y: (mark_bounds.y - oy + 26.0).clamp(6.0, (view_h - 24.0).max(6.0)),
                            w: 18.0,
                            h: 18.0,
                        };
                        hitboxes.push(Hitbox {
                            rect: dismiss_r,
                            action: OverlayAction::DismissInk(mark_idx),
                        });

                        match mark.shape.as_str() {
                            "circle" | "ellipse" => {
                                let path = NSBezierPath::bezierPathWithOvalInRect(nsrect(r));
                                fill.setFill();
                                path.fill();
                                path.setLineWidth(lw);
                                stroke.setStroke();
                                path.stroke();
                            }
                            "line" => {
                                if let Some(end_global) = mark.end {
                                    let a = Point2 { x: r.x, y: r.y };
                                    let b_full = to_local(end_global);
                                    let b = Point2 {
                                        x: a.x + (b_full.x - a.x) * reveal,
                                        y: a.y + (b_full.y - a.y) * reveal,
                                    };
                                    let path = NSBezierPath::bezierPath();
                                    path.setLineWidth(lw);
                                    path.moveToPoint(NSPoint::new(a.x, a.y));
                                    path.lineToPoint(NSPoint::new(b.x, b.y));
                                    stroke.setStroke();
                                    path.stroke();
                                    label_anchor = Point2 {
                                        x: (a.x + b_full.x) * 0.5,
                                        y: (a.y + b_full.y) * 0.5 + 10.0,
                                    };
                                    label_alt_y = (a.y + b_full.y) * 0.5 - 30.0;
                                }
                            }
                            "stroke" | "pen" | "marker" => {
                                if mark.points.len() >= 2 {
                                    let pts: Vec<Point2> = mark.points.iter().map(|p| to_local(*p)).collect();
                                    let count = ((pts.len() as f64) * reveal).ceil().max(2.0) as usize;
                                    let visible_pts = &pts[..count.min(pts.len())];
                                    let path = NSBezierPath::bezierPath();
                                    let stroke_w = if mark.shape == "marker" { lw.max(12.0) } else { lw };
                                    path.setLineWidth(stroke_w);
                                    path.moveToPoint(NSPoint::new(visible_pts[0].x, visible_pts[0].y));
                                    if visible_pts.len() == 2 {
                                        path.lineToPoint(NSPoint::new(visible_pts[1].x, visible_pts[1].y));
                                    } else {
                                        for i in 0..visible_pts.len() - 1 {
                                            let p0 = visible_pts[i.saturating_sub(1)];
                                            let p1 = visible_pts[i];
                                            let p2 = visible_pts[i + 1];
                                            let p3 = visible_pts[(i + 2).min(visible_pts.len() - 1)];
                                            let cp1 = NSPoint::new(
                                                p1.x + (p2.x - p0.x) / 6.0,
                                                p1.y + (p2.y - p0.y) / 6.0,
                                            );
                                            let cp2 = NSPoint::new(
                                                p2.x - (p3.x - p1.x) / 6.0,
                                                p2.y - (p3.y - p1.y) / 6.0,
                                            );
                                            path.curveToPoint_controlPoint1_controlPoint2(
                                                NSPoint::new(p2.x, p2.y),
                                                cp1,
                                                cp2,
                                            );
                                        }
                                    }
                                    let draw_col = if mark.shape == "marker" {
                                        rgba(cr, cg, cb, 0.34 * eff_a)
                                    } else {
                                        stroke.clone()
                                    };
                                    draw_col.setStroke();
                                    path.stroke();
                                    let last = *pts.last().unwrap();
                                    label_anchor = Point2 { x: last.x, y: last.y + 10.0 };
                                    label_alt_y = last.y - 30.0;
                                }
                            }
                            "arrow" => {
                                if let Some(end_global) = mark.end {
                                    let a = Point2 { x: r.x, y: r.y };
                                    let b = to_local(end_global);
                                    draw_curved_arrow(a, b, reveal, lw, &stroke);
                                    let mx = a.x * 0.35 + b.x * 0.65;
                                    let my = a.y * 0.35 + b.y * 0.65;
                                    label_anchor = Point2 { x: mx, y: my + 12.0 };
                                    label_alt_y = my - 34.0;
                                }
                            }
                            "label" => {
                                label_anchor = Point2 { x: r.x, y: r.y };
                                label_alt_y = r.y - 30.0;
                            }
                            "text" => {
                                if let Some(txt) = mark.text.as_deref() {
                                    if !txt.trim().is_empty() {
                                        let font = NSFont::boldSystemFontOfSize(14.0);
                                        let shadow_col = rgba(0.05, 0.06, 0.09, 0.88 * eff_a);
                                        for (dx, dy) in [(-1.0, 0.0), (1.0, 0.0), (0.0, -1.0), (0.0, 1.0)] {
                                            draw_text_at(
                                                txt,
                                                Point2 { x: r.x + dx, y: r.y + dy },
                                                &font,
                                                &shadow_col,
                                            );
                                        }
                                        draw_text_at(txt, Point2 { x: r.x, y: r.y }, &font, &stroke);
                                    }
                                }
                                label_override = None;
                            }
                            "card" => {
                                if let Some(txt) = mark.text.as_deref() {
                                    if !txt.trim().is_empty() {
                                        let font = NSFont::systemFontOfSize(12.5);
                                        let badge_font = NSFont::boldSystemFontOfSize(9.5);
                                        let max_w = 280.0;
                                        let sz = measure_wrapped_text(txt, &font, max_w - 22.0);
                                        let cw = (sz.width + 24.0).clamp(124.0, max_w);
                                        let ch = (sz.height + 32.0).max(46.0);
                                        let cx = r.x.clamp(10.0, (view_w - cw - 10.0).max(10.0));
                                        let cy = r.y.clamp(10.0, (view_h - ch - 10.0).max(10.0));
                                        let card_r = Rect2 { x: cx, y: cy, w: cw, h: ch };
                                        let bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                                            nsrect(card_r),
                                            10.0,
                                            10.0,
                                        );
                                        rgba(0.08, 0.09, 0.13, 0.92 * eff_a).setFill();
                                        bg.fill();
                                        bg.setLineWidth(1.2);
                                        rgba(cr, cg, cb, 0.85 * eff_a).setStroke();
                                        bg.stroke();
                                        draw_text_at(
                                            "Orbit 标注",
                                            Point2 { x: cx + 11.0, y: cy + 5.0 },
                                            &badge_font,
                                            &rgba(0.68, 0.74, 0.96, 0.85 * eff_a),
                                        );
                                        let ns_s = NSString::from_str(txt);
                                        let attrs = text_attrs(&font, &rgba(0.96, 0.97, 1.0, eff_a));
                                        unsafe {
                                            ns_s.drawWithRect_options_attributes_context(
                                                nsrect(Rect2 {
                                                    x: cx + 12.0,
                                                    y: cy + 20.0,
                                                    w: cw - 24.0,
                                                    h: ch - 26.0,
                                                }),
                                                NSStringDrawingOptions::UsesLineFragmentOrigin
                                                    | NSStringDrawingOptions::UsesFontLeading,
                                                Some(&attrs),
                                                None,
                                            );
                                        }
                                    }
                                }
                                label_override = None;
                            }
                            "step" => {
                                let (num_str, rest_label) = split_step_tag(mark.text.as_deref().unwrap_or("1"));
                                let cx = r.x + r.w * 0.5;
                                let cy = r.y + r.h * 0.5;
                                let rad = 14.0;
                                let halo = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                                    x: cx - rad - 4.0,
                                    y: cy - rad - 4.0,
                                    w: (rad + 4.0) * 2.0,
                                    h: (rad + 4.0) * 2.0,
                                }));
                                rgba(cr, cg, cb, 0.28 * eff_a).setFill();
                                halo.fill();
                                let disc = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                                    x: cx - rad,
                                    y: cy - rad,
                                    w: rad * 2.0,
                                    h: rad * 2.0,
                                }));
                                rgba(cr, cg, cb, 0.96 * eff_a).setFill();
                                disc.fill();
                                disc.setLineWidth(2.0);
                                rgba(1.0, 1.0, 1.0, 0.95 * eff_a).setStroke();
                                disc.stroke();
                                let nfont = NSFont::boldSystemFontOfSize(13.0);
                                let nsz = measure_text(&num_str, &nfont);
                                draw_text_at(
                                    &num_str,
                                    Point2 {
                                        x: cx - nsz.width * 0.5,
                                        y: cy - nsz.height * 0.5 - 0.5,
                                    },
                                    &nfont,
                                    &rgba(1.0, 1.0, 1.0, eff_a),
                                );
                                label_anchor = Point2 { x: cx, y: cy + rad + 8.0 };
                                label_alt_y = cy - rad - 32.0;
                                label_override = rest_label;
                            }
                            _ => {
                                let path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                                    nsrect(r.inset(-3.0, -3.0)),
                                    8.0,
                                    8.0,
                                );
                                fill.setFill();
                                path.fill();
                                path.setLineWidth(lw);
                                stroke.setStroke();
                                path.stroke();
                            }
                        }

                        if let Some(txt) = label_override.as_deref() {
                            if !txt.trim().is_empty() {
                                let font = NSFont::boldSystemFontOfSize(12.0);
                                let tagged = format!("Orbit · {txt}");
                                let sz = measure_text(&tagged, &font);
                                let pw = sz.width + 18.0;
                                let ph = 24.0;
                                let px = (label_anchor.x - pw * 0.5)
                                    .clamp(10.0, (view_w - pw - 10.0).max(10.0));
                                let py = if label_anchor.y + ph < view_h - 12.0 {
                                    label_anchor.y.max(10.0)
                                } else {
                                    label_alt_y.clamp(10.0, (view_h - ph - 10.0).max(10.0))
                                };
                                let box_r = Rect2 { x: px, y: py, w: pw, h: ph };
                                let pill = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                                    nsrect(box_r),
                                    ph * 0.5,
                                    ph * 0.5,
                                );
                                rgba(cr * 0.82, cg * 0.72, cb * 0.95, 0.94 * eff_a).setFill();
                                pill.fill();
                                draw_text_at(
                                    &tagged,
                                    Point2 { x: px + 9.0, y: py + 4.0 },
                                    &font,
                                    &rgba(1.0, 1.0, 1.0, eff_a),
                                );
                            }
                        }

                        if state.hovered_action == Some(OverlayAction::DismissInk(mark_idx)) {
                            let bg = NSBezierPath::bezierPathWithOvalInRect(nsrect(dismiss_r));
                            rgba(0.08, 0.09, 0.14, 0.88).setFill();
                            bg.fill();
                            draw_text_at(
                                "×",
                                Point2 { x: dismiss_r.x + 4.5, y: dismiss_r.y + 1.0 },
                                &NSFont::boldSystemFontOfSize(11.0),
                                &rgba(1.0, 1.0, 1.0, 0.95),
                            );
                        }
                    }
                }
                *self.ivars().hitboxes.borrow_mut() = hitboxes;
                return;
            }

            // 1b. Preview target pulsing dashed ring (shown while awaiting confirmation)
            if let Some((pt, start)) = state.preview_target {
                if screen_rect.contains(pt) {
                    let p = to_local(pt);
                    let pulse = 0.5 + 0.5 * ((state.time - start) * 4.5).sin();
                    let rad = 16.0 + 4.0 * pulse;
                    let ring = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                        x: p.x - rad,
                        y: p.y - rad,
                        w: rad * 2.0,
                        h: rad * 2.0,
                    }));
                    let pattern: [f64; 2] = [5.0, 4.0];
                    unsafe {
                        ring.setLineDash_count_phase(pattern.as_ptr(), 2, (state.time - start) * 18.0);
                    }
                    ring.setLineWidth(2.4);
                    rgba(0.961, 0.620, 0.043, 0.92).setStroke();
                    ring.stroke();

                    let center_dot = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                        x: p.x - 3.0,
                        y: p.y - 3.0,
                        w: 6.0,
                        h: 6.0,
                    }));
                    rgba(0.961, 0.620, 0.043, 0.95).setFill();
                    center_dot.fill();
                }
            }

            // 2. Flight trail dots & 3. Click ripple ring
            if state.show_buddy {
                for &(pt, diameter, alpha) in &state.trail {
                    if !screen_rect.contains(pt) {
                        continue;
                    }
                    let p = to_local(pt);
                    let r = Rect2 {
                        x: p.x - diameter * 0.5,
                        y: p.y - diameter * 0.5,
                        w: diameter,
                        h: diameter,
                    };
                    let dot = NSBezierPath::bezierPathWithOvalInRect(nsrect(r));
                    rgba(0.45, 0.52, 0.98, alpha).setFill();
                    dot.fill();
                }

                if let Some((pt, start)) = state.ripple {
                    if screen_rect.contains(pt) {
                        let k = ((state.time - start) / 0.6).clamp(0.0, 1.0);
                        let p = to_local(pt);
                        let radius = 12.0 + 26.0 * k;
                        let ring = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                            x: p.x - radius,
                            y: p.y - radius,
                            w: radius * 2.0,
                            h: radius * 2.0,
                        }));
                        ring.setLineWidth(2.4);
                        rgba(0.388, 0.400, 0.945, 0.78 * (1.0 - k)).setStroke();
                        ring.stroke();
                    }
                }
            }

            // 4. Orbit Logo Buddy + 5. Speech Bubble + 6. ConfirmPill / LabelPill
            if draw_buddy_here {
                let local_tip = to_local(state.tip);
                let center = Point2 {
                    x: (local_tip.x + state.shake).clamp(26.0, (view_w - 26.0).max(26.0)),
                    y: (local_tip.y - 2.0 * state.breath).clamp(26.0, (view_h - 68.0).max(26.0)),
                };
                let base_size = 38.0 * state.scale * (1.0 + 0.035 * state.breath);
                let half = base_size * 0.5;
                let (accent_r, accent_g, accent_b) = state_accent_rgb(state.buddy_state);

                if state.show_buddy {
                    if state.buddy_state == BuddyState::Listening {
                        let lv = state.mic_level;
                        let r1 = half * (1.12 + lv * 0.85);
                        let ring1 = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                            x: center.x - r1,
                            y: center.y - r1,
                            w: r1 * 2.0,
                            h: r1 * 2.0,
                        }));
                        ring1.setLineWidth(1.8);
                        rgba(accent_r, accent_g, accent_b, 0.48 + lv * 0.35).setStroke();
                        ring1.stroke();

                        let r2 = half * (1.42 + lv * 1.25);
                        let ring2 = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                            x: center.x - r2,
                            y: center.y - r2,
                            w: r2 * 2.0,
                            h: r2 * 2.0,
                        }));
                        ring2.setLineWidth(1.2);
                        rgba(accent_r, accent_g, accent_b, 0.22 + lv * 0.22).setStroke();
                        ring2.stroke();
                    }

                    if let Some(burst_t) = state.burst_start {
                        let k = ((state.time - burst_t) / 0.65).clamp(0.0, 1.0);
                        let r = half * (0.9 + 1.5 * k);
                        let burst = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                            x: center.x - r,
                            y: center.y - r,
                            w: r * 2.0,
                            h: r * 2.0,
                        }));
                        burst.setLineWidth(2.2);
                        rgba(0.063, 0.725, 0.506, 0.75 * (1.0 - k)).setStroke();
                        burst.stroke();
                    }

                    let glow_r = half + if state.buddy_state == BuddyState::Working { 8.0 } else { 5.0 };
                    let glow = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                        x: center.x - glow_r,
                        y: center.y - glow_r,
                        w: glow_r * 2.0,
                        h: glow_r * 2.0,
                    }));
                    rgba(accent_r, accent_g, accent_b, 0.24).setFill();
                    glow.fill();

                    let logo_rect = Rect2 {
                        x: center.x - half,
                        y: center.y - half,
                        w: base_size,
                        h: base_size,
                    };
                    let tilt = if macos_reduce_motion() {
                        0.0
                    } else {
                        state.flight.map(|f| f.tilt_radians(state.time)).unwrap_or(0.0)
                    };
                    let logo_circle = NSBezierPath::bezierPathWithOvalInRect(nsrect(logo_rect));
                    NSGraphicsContext::saveGraphicsState_class();
                    if tilt.abs() > 0.005 {
                        if let Some(ctx) = NSGraphicsContext::currentContext() {
                            unsafe {
                                let cg_ctx: *mut c_void = msg_send![&*ctx, CGContext];
                                if !cg_ctx.is_null() {
                                    CGContextTranslateCTM(cg_ctx, center.x, center.y);
                                    CGContextRotateCTM(cg_ctx, tilt);
                                    CGContextTranslateCTM(cg_ctx, -center.x, -center.y);
                                }
                            }
                        }
                    }
                    logo_circle.addClip();
                    rgba(0.06, 0.08, 0.14, 0.96).setFill();
                    logo_circle.fill();
                    if let Some(logo) = &self.ivars().logo {
                        let pad = 2.0;
                        let dst = nsrect(logo_rect.inset(pad, pad));
                        unsafe {
                            logo.drawInRect_fromRect_operation_fraction_respectFlipped_hints(
                                dst,
                                NSZeroRect,
                                NSCompositingOperation::SourceOver,
                                1.0,
                                true,
                                None,
                            );
                        }
                    }
                    if state.buddy_state == BuddyState::Thinking {
                        let phase = (state.time % 1.1) / 1.1;
                        let sx = logo_rect.x - base_size * 0.6 + base_size * 2.2 * phase;
                        let band = NSBezierPath::bezierPath();
                        band.moveToPoint(NSPoint::new(sx, logo_rect.y - 6.0));
                        band.lineToPoint(NSPoint::new(sx + 11.0, logo_rect.y - 6.0));
                        band.lineToPoint(NSPoint::new(sx - 3.0, logo_rect.y + base_size + 6.0));
                        band.lineToPoint(NSPoint::new(sx - 14.0, logo_rect.y + base_size + 6.0));
                        band.closePath();
                        rgba(1.0, 1.0, 1.0, 0.42).setFill();
                        band.fill();
                    }
                    if matches!(state.buddy_state, BuddyState::Paused | BuddyState::Waiting) {
                        rgba(0.961, 0.620, 0.043, 0.22).setFill();
                        logo_circle.fill();
                    } else if state.buddy_state == BuddyState::Error {
                        rgba(0.937, 0.267, 0.267, 0.24).setFill();
                        logo_circle.fill();
                    }
                    NSGraphicsContext::restoreGraphicsState_class();

                    logo_circle.setLineWidth(1.8);
                    rgba(1.0, 1.0, 1.0, 0.92).setStroke();
                    logo_circle.stroke();

                    match state.buddy_state {
                        BuddyState::Paused | BuddyState::Waiting => {
                            draw_corner_badge(center, half, (0.961, 0.620, 0.043), "II");
                        }
                        BuddyState::Error => {
                            draw_corner_badge(center, half, (0.937, 0.267, 0.267), "!");
                        }
                        BuddyState::Done => {
                            draw_corner_badge(center, half, (0.063, 0.725, 0.506), "✓");
                        }
                        _ => {}
                    }
                }

                // 5. Speech Bubble (with exact wrapped height via boundingRectWithSize!)
                if let Some(bubble) = &state.bubble {
                    let alpha = bubble.opacity(state.time);
                    if alpha > 0.02 {
                        let font = NSFont::systemFontOfSize(12.5);
                        let display = if bubble.style == BubbleStyle::Transcript && (state.time % 1.0) < 0.5 {
                            format!("{} ▏", bubble.text)
                        } else {
                            bubble.text.clone()
                        };
                        let max_inner_w = 248.0;
                        let wrapped = measure_wrapped_text(&display, &font, max_inner_w);
                        let bw = (wrapped.width.ceil() + 24.0).clamp(64.0, max_inner_w + 24.0);
                        let bh = (wrapped.height.ceil() + 16.0).clamp(32.0, 148.0);
                        let flip = center.x + half + 14.0 + bw > view_w - 12.0;
                        let bx = if flip {
                            (center.x - half - 12.0 - bw).max(12.0)
                        } else {
                            center.x + half + 12.0
                        };
                        let by = (center.y - bh * 0.5).clamp(12.0, (view_h - bh - 62.0).max(12.0));
                        let br = Rect2 { x: bx, y: by, w: bw, h: bh };
                        let path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                            nsrect(br),
                            13.0,
                            13.0,
                        );
                        rgba(0.067, 0.094, 0.153, 0.90 * alpha).setFill();
                        path.fill();
                        path.setLineWidth(1.0);
                        rgba(1.0, 1.0, 1.0, 0.16 * alpha).setStroke();
                        path.stroke();
                        let text_color = if bubble.style == BubbleStyle::Transcript {
                            rgba(0.86, 0.90, 0.98, alpha)
                        } else {
                            rgba(1.0, 1.0, 1.0, alpha)
                        };
                        draw_text_in_rect(&display, br.inset(12.0, 8.0), &font, &text_color);
                    }
                }

                // 6. ConfirmPill or LabelPill centered right below Orbit Logo
                let pill_y = (center.y + half + 10.0).min(view_h - 86.0);
                if let Some(confirm) = &state.confirm {
                    let rem = confirm.remaining(state.time).ceil() as i32;
                    let settled = confirm.approve_settled(state.time);
                    let font = NSFont::boldSystemFontOfSize(12.0);
                    let summary_str =
                        format!("{} ({}s)", truncate_chars(&confirm.summary, 22), rem.max(0));
                    let sz = measure_text(&summary_str, &font);
                    let cancel_w = 46.0;
                    let ok_w = 46.0;
                    let pw = 24.0 + sz.width + 16.0 + cancel_w + 8.0 + ok_w + 14.0;
                    let ph = 34.0;
                    let px = (center.x - pw * 0.5).clamp(12.0, (view_w - pw - 12.0).max(12.0));
                    let pr = Rect2 { x: px, y: pill_y, w: pw, h: ph };
                    // Store confirm pill rect in GLOBAL Quartz coordinates so multi-display hover works!
                    global_confirm_rect = Some(Rect2 {
                        x: ox + pr.x,
                        y: oy + pr.y,
                        w: pr.w,
                        h: pr.h,
                    });

                    let bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                        nsrect(pr),
                        ph * 0.5,
                        ph * 0.5,
                    );
                    rgba(0.067, 0.094, 0.153, 0.95).setFill();
                    bg.fill();
                    bg.setLineWidth(1.2);
                    rgba(0.961, 0.620, 0.043, 0.85).setStroke();
                    bg.stroke();

                    let frac = (confirm.remaining(state.time) / confirm.total.max(0.1)).clamp(0.0, 1.0);
                    let gauge_cx = px + 14.0;
                    let gauge_cy = pill_y + 17.0;
                    let gauge_r = 6.5;
                    let track = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                        x: gauge_cx - gauge_r,
                        y: gauge_cy - gauge_r,
                        w: gauge_r * 2.0,
                        h: gauge_r * 2.0,
                    }));
                    track.setLineWidth(1.8);
                    rgba(1.0, 1.0, 1.0, 0.18).setStroke();
                    track.stroke();
                    let arc = NSBezierPath::bezierPath();
                    arc.setLineWidth(2.2);
                    arc.appendBezierPathWithArcWithCenter_radius_startAngle_endAngle_clockwise(
                        NSPoint::new(gauge_cx, gauge_cy),
                        gauge_r,
                        -90.0,
                        -90.0 + 360.0 * frac,
                        false,
                    );
                    rgba(0.961, 0.620, 0.043, 1.0).setStroke();
                    arc.stroke();

                    draw_text_at(
                        &summary_str,
                        Point2 { x: px + 24.0, y: pill_y + 9.0 },
                        &font,
                        &rgba(1.0, 1.0, 1.0, 0.96),
                    );

                    // Cancel button
                    let cancel_x = px + 24.0 + sz.width + 12.0;
                    let cancel_r = Rect2 {
                        x: cancel_x,
                        y: pill_y + 5.0,
                        w: cancel_w,
                        h: 24.0,
                    };
                    let cancel_hovered = state.hovered_action == Some(OverlayAction::ConfirmCancel);
                    let cancel_path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                        nsrect(cancel_r),
                        12.0,
                        12.0,
                    );
                    rgba(1.0, 1.0, 1.0, if cancel_hovered { 0.24 } else { 0.12 }).setFill();
                    cancel_path.fill();
                    draw_text_at(
                        "取消",
                        Point2 { x: cancel_x + 11.0, y: pill_y + 9.0 },
                        &font,
                        &rgba(1.0, 1.0, 1.0, 0.92),
                    );
                    hitboxes.push(Hitbox {
                        rect: cancel_r,
                        action: OverlayAction::ConfirmCancel,
                    });

                    // Approve button (visually dimmed during 0.5 s anti-self-click settle window)
                    let ok_x = cancel_x + cancel_w + 8.0;
                    let ok_r = Rect2 {
                        x: ok_x,
                        y: pill_y + 5.0,
                        w: ok_w,
                        h: 24.0,
                    };
                    let ok_hovered = state.hovered_action == Some(OverlayAction::ConfirmApprove);
                    let ok_path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                        nsrect(ok_r),
                        12.0,
                        12.0,
                    );
                    let ok_alpha = if !settled {
                        0.42
                    } else if ok_hovered {
                        1.0
                    } else {
                        0.88
                    };
                    rgba(0.063, 0.725, 0.506, ok_alpha).setFill();
                    ok_path.fill();
                    draw_text_at(
                        "允许",
                        Point2 { x: ok_x + 11.0, y: pill_y + 9.0 },
                        &font,
                        &rgba(1.0, 1.0, 1.0, if settled { 1.0 } else { 0.65 }),
                    );
                    hitboxes.push(Hitbox {
                        rect: ok_r,
                        action: OverlayAction::ConfirmApprove,
                    });
                } else if state.buddy_state != BuddyState::Idle && !state.label.is_empty() {
                    let font = NSFont::boldSystemFontOfSize(11.5);
                    let text = truncate_chars(&state.label, 24);
                    let sz = measure_text(&text, &font);
                    let pw = 22.0 + sz.width + 28.0;
                    let ph = 26.0;
                    let px = (center.x - pw * 0.5).clamp(12.0, (view_w - pw - 12.0).max(12.0));
                    let pr = Rect2 { x: px, y: pill_y, w: pw, h: ph };

                    let bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                        nsrect(pr),
                        ph * 0.5,
                        ph * 0.5,
                    );
                    rgba(0.067, 0.094, 0.153, 0.90).setFill();
                    bg.fill();
                    bg.setLineWidth(1.0);
                    rgba(1.0, 1.0, 1.0, 0.14).setStroke();
                    bg.stroke();

                    let dot_alpha = if state.buddy_state == BuddyState::Listening {
                        0.55 + 0.45 * (2.0 * std::f64::consts::PI * state.time / 1.2).cos()
                    } else {
                        1.0
                    };
                    let dot = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                        x: px + 9.0,
                        y: pill_y + 10.0,
                        w: 6.0,
                        h: 6.0,
                    }));
                    rgba(accent_r, accent_g, accent_b, dot_alpha).setFill();
                    dot.fill();

                    draw_text_at(
                        &text,
                        Point2 { x: px + 20.0, y: pill_y + 5.5 },
                        &font,
                        &rgba(1.0, 1.0, 1.0, 0.94),
                    );

                    let stop_r = Rect2 {
                        x: px + pw - 22.0,
                        y: pill_y + 4.0,
                        w: 18.0,
                        h: 18.0,
                    };
                    let stop_hovered = state.hovered_action == Some(OverlayAction::Stop);
                    let stop_bg = NSBezierPath::bezierPathWithOvalInRect(nsrect(stop_r));
                    rgba(1.0, 1.0, 1.0, if stop_hovered { 0.28 } else { 0.14 }).setFill();
                    stop_bg.fill();
                    let sq = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                        nsrect(Rect2 {
                            x: stop_r.x + 5.5,
                            y: stop_r.y + 5.5,
                            w: 7.0,
                            h: 7.0,
                        }),
                        1.5,
                        1.5,
                    );
                    rgba(1.0, 1.0, 1.0, 0.95).setFill();
                    sq.fill();
                    hitboxes.push(Hitbox {
                        rect: stop_r,
                        action: OverlayAction::Stop,
                    });
                }
            }

            // 7. Floating Glass AnswerCard (top-right of active screen, click × to dismiss)
            if ptr_on_this_screen {
                if let Some(card) = &state.answer_card {
                    let body_font = NSFont::systemFontOfSize(13.0);
                    let header_font = NSFont::boldSystemFontOfSize(12.0);
                    let card_w = (view_w * 0.28).clamp(280.0, 400.0);
                    let inner_w = card_w - 28.0;
                    let body_sz = measure_wrapped_text(&card.text, &body_font, inner_w);
                    let card_h = (42.0 + body_sz.height.ceil() + 18.0).clamp(84.0, view_h * 0.55);
                    let cx = (view_w - card_w - 20.0).max(16.0);
                    let cy = 44.0;
                    let cr = Rect2 { x: cx, y: cy, w: card_w, h: card_h };

                    let card_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                        nsrect(cr),
                        16.0,
                        16.0,
                    );
                    rgba(0.055, 0.075, 0.130, 0.93).setFill();
                    card_bg.fill();
                    card_bg.setLineWidth(1.1);
                    rgba(0.388, 0.400, 0.945, 0.45).setStroke();
                    card_bg.stroke();

                    // Header row: mini Orbit mark + "Orbit 回复" + close × pill
                    if let Some(logo) = &self.ivars().logo {
                        let mr = Rect2 { x: cx + 12.0, y: cy + 10.0, w: 18.0, h: 18.0 };
                        NSGraphicsContext::saveGraphicsState_class();
                        NSBezierPath::bezierPathWithOvalInRect(nsrect(mr)).addClip();
                        unsafe {
                            logo.drawInRect_fromRect_operation_fraction_respectFlipped_hints(
                                nsrect(mr),
                                NSZeroRect,
                                NSCompositingOperation::SourceOver,
                                1.0,
                                true,
                                None,
                            );
                        }
                        NSGraphicsContext::restoreGraphicsState_class();
                    }
                    draw_text_at(
                        "Orbit 回复",
                        Point2 { x: cx + 36.0, y: cy + 11.0 },
                        &header_font,
                        &rgba(0.86, 0.90, 0.98, 0.95),
                    );

                    let copy_r = Rect2 {
                        x: cx + card_w - 116.0,
                        y: cy + 8.0,
                        w: 38.0,
                        h: 20.0,
                    };
                    let copy_hov = state.hovered_action == Some(OverlayAction::CopyAnswer);
                    let copy_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(copy_r), 10.0, 10.0);
                    rgba(1.0, 1.0, 1.0, if copy_hov { 0.24 } else { 0.11 }).setFill();
                    copy_bg.fill();
                    draw_text_at(
                        "复制",
                        Point2 { x: copy_r.x + 8.0, y: copy_r.y + 3.0 },
                        &NSFont::boldSystemFontOfSize(10.5),
                        &rgba(1.0, 1.0, 1.0, 0.92),
                    );
                    hitboxes.push(Hitbox { rect: copy_r, action: OverlayAction::CopyAnswer });

                    let ins_r = Rect2 {
                        x: cx + card_w - 74.0,
                        y: cy + 8.0,
                        w: 38.0,
                        h: 20.0,
                    };
                    let ins_hov = state.hovered_action == Some(OverlayAction::InsertAnswer);
                    let ins_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(ins_r), 10.0, 10.0);
                    rgba(0.388, 0.400, 0.945, if ins_hov { 0.85 } else { 0.55 }).setFill();
                    ins_bg.fill();
                    draw_text_at(
                        "插入",
                        Point2 { x: ins_r.x + 8.0, y: ins_r.y + 3.0 },
                        &NSFont::boldSystemFontOfSize(10.5),
                        &rgba(1.0, 1.0, 1.0, 0.96),
                    );
                    hitboxes.push(Hitbox { rect: ins_r, action: OverlayAction::InsertAnswer });

                    let close_r = Rect2 {
                        x: cx + card_w - 30.0,
                        y: cy + 9.0,
                        w: 20.0,
                        h: 20.0,
                    };
                    let close_hovered = state.hovered_action == Some(OverlayAction::DismissAnswer);
                    let close_bg = NSBezierPath::bezierPathWithOvalInRect(nsrect(close_r));
                    rgba(1.0, 1.0, 1.0, if close_hovered { 0.26 } else { 0.12 }).setFill();
                    close_bg.fill();
                    draw_text_at(
                        "×",
                        Point2 { x: close_r.x + 5.5, y: close_r.y + 1.5 },
                        &NSFont::boldSystemFontOfSize(13.0),
                        &rgba(1.0, 1.0, 1.0, 0.92),
                    );
                    hitboxes.push(Hitbox {
                        rect: close_r,
                        action: OverlayAction::DismissAnswer,
                    });

                    // Subtle divider
                    let div = NSBezierPath::bezierPath();
                    div.moveToPoint(NSPoint::new(cx + 12.0, cy + 34.0));
                    div.lineToPoint(NSPoint::new(cx + card_w - 12.0, cy + 34.0));
                    div.setLineWidth(0.75);
                    rgba(1.0, 1.0, 1.0, 0.10).setStroke();
                    div.stroke();

                    let formatted_body = format_markdown_plain(&card.text);
                    draw_text_in_rect(
                        &formatted_body,
                        Rect2 {
                            x: cx + 14.0,
                            y: cy + 42.0,
                            w: inner_w,
                            h: card_h - 54.0,
                        },
                        &body_font,
                        &rgba(0.96, 0.97, 1.0, 0.96),
                    );
                }
            }

            // 8. Compact Bottom-Center Control Dock (shown on the screen containing pointer)
            if ptr_on_this_screen {
                let dock_font = NSFont::boldSystemFontOfSize(11.5);
                let mic_txt = if state.mic_open {
                    if state.live_mode { "● 实时对话中" } else { "● 正在收音" }
                } else if state.live_mode {
                    "○ 麦克风已静音"
                } else {
                    "○ 按住说话"
                };
                let mode_txt = format!("模式:{}", state.mode.label());
                let back_txt = "回到 Orbit";

                let mic_w = measure_text(mic_txt, &dock_font).width + 20.0;
                let mode_w = measure_text(&mode_txt, &dock_font).width + 18.0;
                let back_w = measure_text(back_txt, &dock_font).width + 20.0;
                let dock_w = 34.0 + mic_w + 6.0 + mode_w + 6.0 + back_w + 10.0;
                let dock_h = 36.0;
                let dock_x = (view_w - dock_w) * 0.5;
                let dock_y = (view_h - dock_h - 18.0).max(12.0);
                let dock_r = Rect2 { x: dock_x, y: dock_y, w: dock_w, h: dock_h };

                let dock_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                    nsrect(dock_r),
                    dock_h * 0.5,
                    dock_h * 0.5,
                );
                rgba(0.055, 0.075, 0.125, 0.88).setFill();
                dock_bg.fill();
                dock_bg.setLineWidth(1.0);
                rgba(1.0, 1.0, 1.0, 0.16).setStroke();
                dock_bg.stroke();

                if let Some(logo) = &self.ivars().logo {
                    let mr = Rect2 { x: dock_x + 8.0, y: dock_y + 7.0, w: 22.0, h: 22.0 };
                    NSGraphicsContext::saveGraphicsState_class();
                    NSBezierPath::bezierPathWithOvalInRect(nsrect(mr)).addClip();
                    unsafe {
                        logo.drawInRect_fromRect_operation_fraction_respectFlipped_hints(
                            nsrect(mr),
                            NSZeroRect,
                            NSCompositingOperation::SourceOver,
                            1.0,
                            true,
                            None,
                        );
                    }
                    NSGraphicsContext::restoreGraphicsState_class();
                }

                let mic_r = Rect2 { x: dock_x + 34.0, y: dock_y + 5.0, w: mic_w, h: 26.0 };
                let mic_hovered = state.hovered_action == Some(OverlayAction::ToggleMic);
                let mic_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                    nsrect(mic_r),
                    13.0,
                    13.0,
                );
                if state.mic_open {
                    rgba(0.388, 0.400, 0.945, if mic_hovered { 0.96 } else { 0.82 }).setFill();
                } else {
                    rgba(1.0, 1.0, 1.0, if mic_hovered { 0.20 } else { 0.10 }).setFill();
                }
                mic_bg.fill();
                draw_text_at(
                    mic_txt,
                    Point2 { x: mic_r.x + 10.0, y: mic_r.y + 5.5 },
                    &dock_font,
                    &rgba(1.0, 1.0, 1.0, 0.96),
                );
                hitboxes.push(Hitbox {
                    rect: mic_r,
                    action: OverlayAction::ToggleMic,
                });

                let mode_r = Rect2 {
                    x: mic_r.x + mic_w + 6.0,
                    y: dock_y + 5.0,
                    w: mode_w,
                    h: 26.0,
                };
                let mode_hovered = state.hovered_action == Some(OverlayAction::CycleMode);
                let mode_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                    nsrect(mode_r),
                    13.0,
                    13.0,
                );
                rgba(1.0, 1.0, 1.0, if mode_hovered { 0.22 } else { 0.10 }).setFill();
                mode_bg.fill();
                draw_text_at(
                    &mode_txt,
                    Point2 { x: mode_r.x + 9.0, y: mode_r.y + 5.5 },
                    &dock_font,
                    &rgba(0.88, 0.92, 0.98, 0.94),
                );
                hitboxes.push(Hitbox {
                    rect: mode_r,
                    action: OverlayAction::CycleMode,
                });

                let back_r = Rect2 {
                    x: mode_r.x + mode_w + 6.0,
                    y: dock_y + 5.0,
                    w: back_w,
                    h: 26.0,
                };
                let back_hovered = state.hovered_action == Some(OverlayAction::ReturnToOrbit);
                let back_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                    nsrect(back_r),
                    13.0,
                    13.0,
                );
                rgba(1.0, 1.0, 1.0, if back_hovered { 0.26 } else { 0.14 }).setFill();
                back_bg.fill();
                draw_text_at(
                    back_txt,
                    Point2 { x: back_r.x + 10.0, y: back_r.y + 5.5 },
                    &dock_font,
                    &rgba(1.0, 1.0, 1.0, 0.96),
                );
                hitboxes.push(Hitbox {
                    rect: back_r,
                    action: OverlayAction::ReturnToOrbit,
                });
            }

            // Store hitboxes locally on this view (lock-free, main-thread-only)
            *self.ivars().hitboxes.borrow_mut() = hitboxes;

            // Only touch shared_state briefly if we painted the ConfirmPill on this screen
            if let Some(cr) = global_confirm_rect {
                if let Ok(mut s) = shared_state().lock() {
                    s.confirm_pill_rect = Some(cr);
                }
            }
        }
    }

    fn split_step_tag(tag: &str) -> (String, Option<String>) {
        if let Some((n, rest)) = tag.split_once('·') {
            let num = n.trim();
            let rest = rest.trim();
            return (
                if num.is_empty() { "1".into() } else { num.into() },
                (!rest.is_empty()).then(|| rest.into()),
            );
        }
        (tag.trim().to_string(), None)
    }

    fn nsrect(r: Rect2) -> NSRect {
        NSRect::new(NSPoint::new(r.x, r.y), NSSize::new(r.w, r.h))
    }

    fn rgba(r: f64, g: f64, b: f64, a: f64) -> Retained<NSColor> {
        NSColor::colorWithSRGBRed_green_blue_alpha(r, g, b, a)
    }

    fn state_accent_rgb(state: BuddyState) -> (f64, f64, f64) {
        match state {
            BuddyState::Idle | BuddyState::Listening | BuddyState::Thinking | BuddyState::Working => {
                (0.388, 0.400, 0.945)
            }
            BuddyState::Paused | BuddyState::Waiting => (0.961, 0.620, 0.043),
            BuddyState::Error => (0.937, 0.267, 0.267),
            BuddyState::Done => (0.063, 0.725, 0.506),
        }
    }

    fn draw_corner_badge(center: Point2, half: f64, rgb: (f64, f64, f64), glyph: &str) {
        let br = 8.5;
        let bx = center.x + half * 0.72;
        let by = center.y + half * 0.72;
        let badge = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
            x: bx - br,
            y: by - br,
            w: br * 2.0,
            h: br * 2.0,
        }));
        rgba(rgb.0, rgb.1, rgb.2, 1.0).setFill();
        badge.fill();
        badge.setLineWidth(1.5);
        rgba(1.0, 1.0, 1.0, 0.96).setStroke();
        badge.stroke();
        let font = NSFont::boldSystemFontOfSize(9.5);
        let sz = measure_text(glyph, &font);
        draw_text_at(
            glyph,
            Point2 {
                x: bx - sz.width * 0.5,
                y: by - sz.height * 0.5 - 0.5,
            },
            &font,
            &rgba(1.0, 1.0, 1.0, 1.0),
        );
    }

    fn format_markdown_plain(raw: &str) -> String {
        let mut out = String::with_capacity(raw.len());
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with("```") {
                continue;
            }
            if let Some(h) = trimmed
                .strip_prefix("### ")
                .or_else(|| trimmed.strip_prefix("## "))
                .or_else(|| trimmed.strip_prefix("# "))
            {
                out.push_str("▸ ");
                out.push_str(h.trim());
            } else if let Some(b) = trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("* ")) {
                out.push_str("• ");
                out.push_str(b.trim());
            } else {
                out.push_str(&trimmed.replace("**", "").replace('`', ""));
            }
            out.push('\n');
        }
        out.trim().to_string()
    }

    fn draw_curved_arrow(a: Point2, b: Point2, reveal: f64, width: f64, color: &NSColor) {
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = dx.hypot(dy).max(1.0);
        let curve = if dist > 48.0 { (dist * 0.14).clamp(10.0, 56.0) } else { 0.0 };
        let nx = -dy / dist;
        let ny = dx / dist;
        let ctrl = Point2 {
            x: (a.x + b.x) * 0.5 + nx * curve,
            y: (a.y + b.y) * 0.5 + ny * curve,
        };
        let t = reveal.clamp(0.05, 1.0);
        let q0 = Point2 { x: a.x + (ctrl.x - a.x) * t, y: a.y + (ctrl.y - a.y) * t };
        let q1 = Point2 { x: ctrl.x + (b.x - ctrl.x) * t, y: ctrl.y + (b.y - ctrl.y) * t };
        let cur_end = Point2 { x: q0.x + (q1.x - q0.x) * t, y: q0.y + (q1.y - q0.y) * t };

        let angle = (cur_end.y - q0.y).atan2(cur_end.x - q0.x);
        let head = 14.0;
        let line = NSBezierPath::bezierPath();
        line.setLineWidth(width.max(2.6));
        line.moveToPoint(NSPoint::new(a.x, a.y));
        let cp1 = NSPoint::new(a.x + (2.0 / 3.0) * (q0.x - a.x), a.y + (2.0 / 3.0) * (q0.y - a.y));
        let cp2 = NSPoint::new(
            cur_end.x + (2.0 / 3.0) * (q0.x - cur_end.x),
            cur_end.y + (2.0 / 3.0) * (q0.y - cur_end.y),
        );
        line.curveToPoint_controlPoint1_controlPoint2(NSPoint::new(cur_end.x, cur_end.y), cp1, cp2);
        color.setStroke();
        line.stroke();

        if t >= 0.75 {
            let tip = NSBezierPath::bezierPath();
            tip.moveToPoint(NSPoint::new(cur_end.x, cur_end.y));
            tip.lineToPoint(NSPoint::new(
                cur_end.x - (angle - std::f64::consts::PI / 7.0).cos() * head,
                cur_end.y - (angle - std::f64::consts::PI / 7.0).sin() * head,
            ));
            tip.lineToPoint(NSPoint::new(
                cur_end.x - (angle + std::f64::consts::PI / 7.0).cos() * head,
                cur_end.y - (angle + std::f64::consts::PI / 7.0).sin() * head,
            ));
            tip.closePath();
            color.setFill();
            tip.fill();
        }
    }

    fn text_attrs(
        font: &NSFont,
        color: &NSColor,
    ) -> Retained<NSDictionary<NSAttributedStringKey, AnyObject>> {
        let keys: [&NSAttributedStringKey; 2] =
            unsafe { [NSFontAttributeName, NSForegroundColorAttributeName] };
        let font_obj: &AnyObject = font.as_ref();
        let color_obj: &AnyObject = color.as_ref();
        let vals: [&AnyObject; 2] = [font_obj, color_obj];
        NSDictionary::from_slices(&keys, &vals)
    }

    fn measure_text(text: &str, font: &NSFont) -> NSSize {
        let s = NSString::from_str(text);
        let white = NSColor::whiteColor();
        let attrs = text_attrs(font, &white);
        unsafe { s.sizeWithAttributes(Some(&attrs)) }
    }

    fn measure_wrapped_text(text: &str, font: &NSFont, max_width: f64) -> NSSize {
        let s = NSString::from_str(text);
        let white = NSColor::whiteColor();
        let attrs = text_attrs(font, &white);
        let opts = NSStringDrawingOptions::UsesLineFragmentOrigin
            | NSStringDrawingOptions::UsesFontLeading;
        let rect = unsafe {
            s.boundingRectWithSize_options_attributes_context(
                NSSize::new(max_width.max(40.0), 10_000.0),
                opts,
                Some(&attrs),
                None,
            )
        };
        rect.size
    }

    fn draw_text_at(text: &str, pt: Point2, font: &NSFont, color: &NSColor) {
        let s = NSString::from_str(text);
        let attrs = text_attrs(font, color);
        unsafe {
            s.drawAtPoint_withAttributes(NSPoint::new(pt.x, pt.y), Some(&attrs));
        }
    }

    fn draw_text_in_rect(text: &str, rect: Rect2, font: &NSFont, color: &NSColor) {
        let s = NSString::from_str(text);
        let attrs = text_attrs(font, color);
        let opts = NSStringDrawingOptions::UsesLineFragmentOrigin
            | NSStringDrawingOptions::UsesFontLeading;
        unsafe {
            s.drawWithRect_options_attributes_context(nsrect(rect), opts, Some(&attrs), None);
        }
    }

    fn truncate_chars(text: &str, max_chars: usize) -> String {
        let count = text.chars().count();
        if count <= max_chars {
            text.to_string()
        } else {
            let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
            out.push('…');
            out
        }
    }

    /// Main-thread-owned dual-layer panel pair (one per connected `NSScreen`):
    /// - `draw_panel` (level 999 = `screenSaver - 1`, `sharingType` controlled by `let_model_see_drawings`, default ON)
    /// - `panel` (level 1000 = `screenSaver`, `sharingType` controlled by `let_model_see_overlay`, default OFF)
    struct NativePanelSlot {
        draw_panel: Retained<NSPanel>,
        draw_view: Retained<OrbitOverlayView>,
        panel: Retained<NSPanel>,
        view: Retained<OrbitOverlayView>,
        appkit_frame: Rect2,
        screen_x: f64,
        screen_y: f64,
        screen_w: f64,
        screen_h: f64,
        ignoring_mouse: bool,
        draw_ignoring_mouse: bool,
    }

    struct PanelManager {
        slots: Vec<NativePanelSlot>,
        primary_h: f64,
        tick_counter: u64,
        status_item: Option<Retained<AnyObject>>,
        last_disclosure: String,
    }

    thread_local! {
        static PANELS: RefCell<PanelManager> = const {
            RefCell::new(PanelManager {
                slots: Vec::new(),
                primary_h: 900.0,
                tick_counter: 0,
                status_item: None,
                last_disclosure: String::new(),
            })
        };
    }

    fn sync_status_bar_disclosure(mgr: &mut PanelManager, visible: bool, text: &str) {
        unsafe {
            let Some(cls) = objc2::runtime::AnyClass::get(c"NSStatusBar") else {
                return;
            };
            let bar: *mut AnyObject = msg_send![cls, systemStatusBar];
            if bar.is_null() {
                return;
            }
            if !visible || text.is_empty() {
                if let Some(item) = mgr.status_item.take() {
                    let _: () = msg_send![bar, removeStatusItem: &*item];
                }
                mgr.last_disclosure.clear();
                return;
            }
            if mgr.last_disclosure == text && mgr.status_item.is_some() {
                return;
            }
            if mgr.status_item.is_none() {
                let raw: *mut AnyObject = msg_send![bar, statusItemWithLength: -1.0f64];
                if let Some(retained) = Retained::retain(raw) {
                    mgr.status_item = Some(retained);
                }
            }
            if let Some(ref item) = mgr.status_item {
                let button: *mut AnyObject = msg_send![&**item, button];
                if !button.is_null() {
                    let title = NSString::from_str(&format!("● {text}"));
                    let _: () = msg_send![button, setTitle: &*title];
                }
            }
            mgr.last_disclosure = text.to_string();
        }
    }

    fn any_other_screen_contains(pt: Point2, self_rect: Rect2) -> bool {
        PANELS.with(|cell| {
            let Ok(mgr) = cell.try_borrow() else {
                return false;
            };
            mgr.slots.iter().any(|slot| {
                let r = Rect2 {
                    x: slot.screen_x,
                    y: slot.screen_y,
                    w: slot.screen_w,
                    h: slot.screen_h,
                };
                r != self_rect && r.contains(pt)
            })
        })
    }

    /// Convert AppKit bottom-left global mouse coords to Quartz top-left global coords.
    fn global_pointer_top_left(primary_h: f64) -> Point2 {
        let pt = NSEvent::mouseLocation();
        Point2 {
            x: pt.x,
            y: primary_h - pt.y,
        }
    }

    /// Ensure we have one transparent `NSPanel` per currently connected `NSScreen`,
    /// rebuilding seamlessly if display count or frames changed (hotplug / resolution change).
    fn sync_panels(mtm: MainThreadMarker, app: &AppHandle) -> bool {
        let screens = NSScreen::screens(mtm);
        let primary_h = screens
            .firstObject()
            .map(|s| s.frame().size.height)
            .unwrap_or(900.0);

        let mut desired: Vec<(NSRect, Rect2)> = Vec::new();
        for i in 0..screens.count() {
            let scr = screens.objectAtIndex(i);
            let f = scr.frame();
            desired.push((
                f,
                Rect2 {
                    x: f.origin.x,
                    y: f.origin.y,
                    w: f.size.width,
                    h: f.size.height,
                },
            ));
        }
        if desired.is_empty() {
            let f = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(1440.0, 900.0));
            desired.push((f, Rect2 { x: 0.0, y: 0.0, w: 1440.0, h: 900.0 }));
        }

        PANELS.with(|cell| {
            let mut mgr = cell.borrow_mut();
            let same = mgr.slots.len() == desired.len()
                && (mgr.primary_h - primary_h).abs() < 0.5
                && mgr
                    .slots
                    .iter()
                    .zip(desired.iter())
                    .all(|(s, (_, r))| s.appkit_frame == *r);
            if same {
                return false;
            }

            let was_empty = mgr.slots.is_empty();
            for old in mgr.slots.drain(..) {
                old.draw_panel.setIgnoresMouseEvents(true);
                old.draw_panel.orderOut(None);
                old.panel.setIgnoresMouseEvents(true);
                old.panel.orderOut(None);
            }

            let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
            let make_panel = |frame: NSRect, level: isize, sharing: NSWindowSharingType| -> Retained<NSPanel> {
                let p = NSPanel::initWithContentRect_styleMask_backing_defer(
                    mtm.alloc(),
                    frame,
                    style,
                    NSBackingStoreType::Buffered,
                    false,
                );
                p.setFloatingPanel(true);
                p.setBecomesKeyOnlyIfNeeded(true);
                p.setLevel(level);
                p.setOpaque(false);
                p.setBackgroundColor(Some(&NSColor::clearColor()));
                p.setHasShadow(false);
                p.setIgnoresMouseEvents(true);
                p.setHidesOnDeactivate(false);
                p.setSharingType(sharing);
                p.setCollectionBehavior(
                    NSWindowCollectionBehavior::CanJoinAllSpaces
                        | NSWindowCollectionBehavior::Stationary
                        | NSWindowCollectionBehavior::FullScreenAuxiliary
                        | NSWindowCollectionBehavior::IgnoresCycle,
                );
                unsafe { p.setReleasedWhenClosed(false) };
                p
            };

            for (idx, (frame, appkit_rect)) in desired.into_iter().enumerate() {
                let top_left_x = frame.origin.x;
                let top_left_y = primary_h - (frame.origin.y + frame.size.height);
                let content_rect = NSRect::new(NSPoint::new(0.0, 0.0), frame.size);

                let draw_panel = make_panel(frame, 999, NSWindowSharingType::ReadOnly);
                let draw_view = OrbitOverlayView::new(
                    mtm,
                    content_rect,
                    app.clone(),
                    top_left_x,
                    top_left_y,
                    idx == 0,
                    OverlayLayerKind::DrawOnly,
                );
                draw_panel.setContentView(Some(&draw_view));
                draw_panel.setFrame_display(frame, false);

                let panel = make_panel(frame, 1000, NSWindowSharingType::None);
                let view = OrbitOverlayView::new(
                    mtm,
                    content_rect,
                    app.clone(),
                    top_left_x,
                    top_left_y,
                    idx == 0,
                    OverlayLayerKind::HudOnly,
                );
                panel.setContentView(Some(&view));
                panel.setFrame_display(frame, false);

                mgr.slots.push(NativePanelSlot {
                    draw_panel,
                    draw_view,
                    panel,
                    view,
                    appkit_frame: appkit_rect,
                    screen_x: top_left_x,
                    screen_y: top_left_y,
                    screen_w: frame.size.width,
                    screen_h: frame.size.height,
                    ignoring_mouse: true,
                    draw_ignoring_mouse: true,
                });
            }
            if let Ok(mut ids) = draw_panel_window_ids_store().lock() {
                ids.clear();
                for slot in &mgr.slots {
                    let wn = slot.draw_panel.windowNumber();
                    if wn > 0 {
                        ids.push(wn as u32);
                    }
                }
            }
            mgr.primary_h = primary_h;

            if was_empty {
                let ptr = global_pointer_top_left(primary_h);
                if let Ok(mut s) = shared_state().lock() {
                    s.tip = Point2 { x: ptr.x + 22.0, y: ptr.y + 22.0 };
                    s.velocity = Point2::default();
                    s.dirty = true;
                }
            }
            true
        })
    }

    fn step_on_main(app: &AppHandle) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };

        // Reconcile display topology every ~0.5 s (30 ticks) so hotplugged/rearranged monitors work automatically
        let check_displays = PANELS.with(|cell| {
            let mut mgr = cell.borrow_mut();
            mgr.tick_counter = mgr.tick_counter.wrapping_add(1);
            mgr.slots.is_empty() || mgr.tick_counter % 30 == 0
        });
        let rebuilt = if check_displays {
            sync_panels(mtm, app)
        } else {
            false
        };

        // Never call dispatch_action while borrowing PANELS (prevents RefCell re-entrancy panic!)
        let mut pending_action: Option<OverlayAction> = None;

        PANELS.with(|cell| {
            let mut mgr = cell.borrow_mut();
            if mgr.slots.is_empty() {
                return;
            }
            let ptr = global_pointer_top_left(mgr.primary_h);
            let now = now_secs();

            let mut hovered_global: Option<OverlayAction> = None;
            let mut per_panel_hit: Vec<(bool, bool)> = Vec::with_capacity(mgr.slots.len());
            for slot in &mgr.slots {
                let local_ptr = Point2 {
                    x: ptr.x - slot.screen_x,
                    y: ptr.y - slot.screen_y,
                };
                let hud_hit = slot.view.hit_test_local(local_ptr);
                let draw_hit = if hud_hit.is_none() {
                    slot.draw_view.hit_test_local(local_ptr)
                } else {
                    None
                };
                if let Some(h) = hud_hit.or(draw_hit) {
                    if hovered_global.is_none() {
                        hovered_global = Some(h);
                    }
                }
                per_panel_hit.push((hud_hit.is_some(), draw_hit.is_some()));
            }

            let (visible, timed_out, should_redraw, see_overlay, see_drawings, disclosure) = {
                let Ok(mut state) = shared_state().lock() else {
                    return;
                };
                if !state.visible {
                    (false, None, false, false, true, String::new())
                } else {
                    if state.hovered_action != hovered_global {
                        state.hovered_action = hovered_global;
                        state.dirty = true;
                    }
                    if rebuilt {
                        state.dirty = true;
                    }
                    let (timed_out, redraw) = state.advance(ptr, now);
                    (
                        true,
                        timed_out,
                        redraw || rebuilt,
                        state.let_model_see_overlay,
                        state.let_model_see_drawings,
                        state.disclosure_text.clone(),
                    )
                }
            };

            sync_status_bar_disclosure(&mut mgr, visible, &disclosure);

            if !visible {
                for slot in &mut mgr.slots {
                    slot.draw_panel.setIgnoresMouseEvents(true);
                    slot.draw_ignoring_mouse = true;
                    slot.draw_panel.orderOut(None);
                    slot.draw_view.clear_hitboxes();

                    slot.panel.setIgnoresMouseEvents(true);
                    slot.ignoring_mouse = true;
                    slot.panel.orderOut(None);
                    slot.view.clear_hitboxes();
                }
                return;
            }

            let want_hud_sharing = if see_overlay {
                NSWindowSharingType::ReadOnly
            } else {
                NSWindowSharingType::None
            };
            let want_draw_sharing = if see_drawings {
                NSWindowSharingType::ReadOnly
            } else {
                NSWindowSharingType::None
            };

            for (slot, (over_hud, over_draw)) in mgr.slots.iter_mut().zip(per_panel_hit) {
                if rebuilt {
                    slot.draw_panel.orderFrontRegardless();
                    slot.panel.orderFrontRegardless();
                }
                if slot.draw_panel.sharingType() != want_draw_sharing {
                    slot.draw_panel.setSharingType(want_draw_sharing);
                }
                if slot.panel.sharingType() != want_hud_sharing {
                    slot.panel.setSharingType(want_hud_sharing);
                }
                let want_draw_ignore = !over_draw;
                if slot.draw_ignoring_mouse != want_draw_ignore {
                    slot.draw_panel.setIgnoresMouseEvents(want_draw_ignore);
                    slot.draw_ignoring_mouse = want_draw_ignore;
                }
                let want_ignore = !over_hud;
                if slot.ignoring_mouse != want_ignore {
                    slot.panel.setIgnoresMouseEvents(want_ignore);
                    slot.ignoring_mouse = want_ignore;
                }
                if should_redraw {
                    slot.draw_view.setNeedsDisplay(true);
                    slot.view.setNeedsDisplay(true);
                }
            }

            if timed_out.is_some() {
                pending_action = Some(OverlayAction::ConfirmCancel);
            }
        });

        // Safe: PANELS borrow has been dropped
        if let Some(action) = pending_action {
            dispatch_action(action, Some(app));
        }
    }

    static TICKER_GEN: AtomicU64 = AtomicU64::new(0);
    fn ticker_lock() -> &'static Mutex<bool> {
        static LOCK: OnceLock<Mutex<bool>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(false))
    }

    fn ensure_ticker(app: &AppHandle) {
        let Ok(mut running) = ticker_lock().lock() else {
            return;
        };
        let my_gen = TICKER_GEN.fetch_add(1, Ordering::AcqRel) + 1;
        if *running {
            return;
        }
        *running = true;
        drop(running);

        let app = app.clone();
        std::thread::Builder::new()
            .name("orbit-native-overlay-60hz".into())
            .spawn(move || {
                loop {
                    let is_visible = shared_state()
                        .lock()
                        .map(|s| s.visible)
                        .unwrap_or(false);
                    if !is_visible {
                        let app_hide = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            step_on_main(&app_hide);
                        });
                        // Hold ticker_lock while double-checking visibility to close the hide->show TOCTOU window!
                        if let Ok(mut guard) = ticker_lock().lock() {
                            let still_hidden = shared_state()
                                .lock()
                                .map(|s| !s.visible)
                                .unwrap_or(true);
                            if still_hidden {
                                *guard = false;
                                break;
                            }
                        } else {
                            break;
                        }
                    }
                    let app_tick = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        step_on_main(&app_tick);
                    });
                    // Keep checking TICKER_GEN only for diagnostics; visibility governs lifetime
                    let _ = my_gen;
                    std::thread::sleep(std::time::Duration::from_millis(16));
                }
            })
            .ok();
    }

    pub fn show(app: &AppHandle) -> Result<(), String> {
        if let Ok(mut s) = shared_state().lock() {
            s.visible = true;
            s.last_advance = now_secs();
            s.dirty = true;
        }
        let app_clone = app.clone();
        app.run_on_main_thread(move || {
            if let Some(mtm) = MainThreadMarker::new() {
                sync_panels(mtm, &app_clone);
                PANELS.with(|cell| {
                    for slot in &cell.borrow().slots {
                        slot.draw_panel.orderFrontRegardless();
                        slot.draw_view.setNeedsDisplay(true);
                        slot.panel.orderFrontRegardless();
                        slot.view.setNeedsDisplay(true);
                    }
                });
            }
        })
        .map_err(|e| e.to_string())?;
        ensure_ticker(app);
        Ok(())
    }

    pub fn hide(app: &AppHandle) -> Result<(), String> {
        if let Ok(mut s) = shared_state().lock() {
            s.visible = false;
            s.confirm = None;
            s.confirm_pill_rect = None;
            s.preview_target = None;
            s.bubble = None;
            s.answer_card = None;
            s.ink.clear();
            s.hovered_action = None;
            s.dirty = true;
        }
        let _ = app.run_on_main_thread(|| {
            PANELS.with(|cell| {
                let mut mgr = cell.borrow_mut();
                sync_status_bar_disclosure(&mut mgr, false, "");
                for slot in &mut mgr.slots {
                    slot.draw_panel.setIgnoresMouseEvents(true);
                    slot.draw_ignoring_mouse = true;
                    slot.draw_panel.orderOut(None);
                    slot.draw_view.clear_hitboxes();

                    slot.panel.setIgnoresMouseEvents(true);
                    slot.ignoring_mouse = true;
                    slot.panel.orderOut(None);
                    slot.view.clear_hitboxes();
                }
            });
        });
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub use macos::{hide, show};

#[cfg(target_os = "windows")]
#[allow(clashing_extern_declarations, clippy::upper_case_acronyms, clippy::too_many_arguments)]
mod win32 {
    use super::*;
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

    const WS_POPUP: u32 = 0x8000_0000;
    const WS_EX_TOPMOST: u32 = 0x0000_0008;
    const WS_EX_TRANSPARENT: u32 = 0x0000_0020;
    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    const WS_EX_LAYERED: u32 = 0x0008_0000;
    const WS_EX_NOACTIVATE: u32 = 0x0800_0000;

    const GWL_EXSTYLE: i32 = -20;
    const SW_HIDE: i32 = 0;
    const SW_SHOWNOACTIVATE: i32 = 4;
    const HWND_TOPMOST: isize = -1;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_SHOWWINDOW: u32 = 0x0040;

    const WDA_NONE: u32 = 0x0000_0000;
    const WDA_EXCLUDEFROMCAPTURE: u32 = 0x0000_0011;

    const WM_DESTROY: u32 = 0x0002;
    const WM_TIMER: u32 = 0x0113;
    const WM_LBUTTONDOWN: u32 = 0x0201;
    const WM_MOUSEACTIVATE: u32 = 0x0021;
    const WM_USER: u32 = 0x0400;
    const WM_APP_SYNC: u32 = WM_USER + 42;
    const MA_NOACTIVATE: isize = 3;

    const ULW_ALPHA: u32 = 0x0000_0002;
    const AC_SRC_OVER: u8 = 0x00;
    const AC_SRC_ALPHA: u8 = 0x01;
    const DIB_RGB_COLORS: u32 = 0;
    const BI_RGB: u32 = 0;
    const TRANSPARENT: i32 = 1;
    const DT_LEFT: u32 = 0x0000_0000;
    const DT_WORDBREAK: u32 = 0x0000_0010;
    const DT_NOPREFIX: u32 = 0x0000_0800;
    const DT_CALCRECT: u32 = 0x0000_0400;
    const MONITORINFOF_PRIMARY: u32 = 1;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct SIZE {
        cx: i32,
        cy: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default, PartialEq, Eq)]
    struct RECT {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct MONITORINFO {
        cb_size: u32,
        rc_monitor: RECT,
        rc_work: RECT,
        dw_flags: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct BLENDFUNCTION {
        blend_op: u8,
        blend_flags: u8,
        source_constant_alpha: u8,
        alpha_format: u8,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct BITMAPINFOHEADER {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct BITMAPINFO {
        bmi_header: BITMAPINFOHEADER,
        bmi_colors: [u32; 1],
    }

    #[repr(C)]
    #[derive(Default)]
    struct MSG {
        hwnd: *mut c_void,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        pt: POINT,
        l_private: u32,
    }

    type WndProc = unsafe extern "system" fn(*mut c_void, u32, usize, isize) -> isize;
    type MonitorEnumProc = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut RECT, isize) -> i32;

    #[repr(C)]
    struct WNDCLASSEXW {
        cb_size: u32,
        style: u32,
        lpfn_wnd_proc: WndProc,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: *mut c_void,
        h_icon: *mut c_void,
        h_cursor: *mut c_void,
        hbr_background: *mut c_void,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
        h_icon_sm: *mut c_void,
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterClassExW(lpwcx: *const WNDCLASSEXW) -> u16;
        fn CreateWindowExW(
            dw_ex_style: u32,
            lp_class_name: *const u16,
            lp_window_name: *const u16,
            dw_style: u32,
            x: i32,
            y: i32,
            n_width: i32,
            n_height: i32,
            hwnd_parent: *mut c_void,
            h_menu: *mut c_void,
            h_instance: *mut c_void,
            lp_param: *mut c_void,
        ) -> *mut c_void;
        fn DestroyWindow(hwnd: *mut c_void) -> i32;
        fn DefWindowProcW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn ShowWindow(hwnd: *mut c_void, n_cmd_show: i32) -> i32;
        fn SetWindowPos(
            hwnd: *mut c_void,
            hwnd_after: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            u_flags: u32,
        ) -> i32;
        fn SetWindowLongW(hwnd: *mut c_void, n_index: i32, dw_new_long: i32) -> i32;
        fn SetWindowDisplayAffinity(hwnd: *mut c_void, dw_affinity: u32) -> i32;
        fn GetMessageExtraInfo() -> isize;
        fn UpdateLayeredWindow(
            hwnd: *mut c_void,
            hdc_dst: *mut c_void,
            ppt_dst: *const POINT,
            psize: *const SIZE,
            hdc_src: *mut c_void,
            ppt_src: *const POINT,
            cr_key: u32,
            pblend: *const BLENDFUNCTION,
            dw_flags: u32,
        ) -> i32;
        fn SetTimer(hwnd: *mut c_void, id: usize, elapse: u32, func: *mut c_void) -> usize;
        fn GetMessageW(lp_msg: *mut MSG, hwnd: *mut c_void, w_min: u32, w_max: u32) -> i32;
        fn TranslateMessage(lp_msg: *const MSG) -> i32;
        fn DispatchMessageW(lp_msg: *const MSG) -> isize;
        fn PostThreadMessageW(id_thread: u32, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn GetCursorPos(lp_point: *mut POINT) -> i32;
        fn EnumDisplayMonitors(
            hdc: *mut c_void,
            lprc_clip: *const RECT,
            lpfn_enum: MonitorEnumProc,
            dw_data: isize,
        ) -> i32;
        fn GetMonitorInfoW(hmonitor: *mut c_void, lpmi: *mut MONITORINFO) -> i32;
        fn DrawTextW(
            hdc: *mut c_void,
            lpch_text: *const u16,
            cch_text: i32,
            lprc: *mut RECT,
            format: u32,
        ) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn CreateCompatibleDC(hdc: *mut c_void) -> *mut c_void;
        fn DeleteDC(hdc: *mut c_void) -> i32;
        fn CreateDIBSection(
            hdc: *mut c_void,
            pbmi: *const BITMAPINFO,
            usage: u32,
            ppv_bits: *mut *mut c_void,
            h_section: *mut c_void,
            offset: u32,
        ) -> *mut c_void;
        fn SelectObject(hdc: *mut c_void, h: *mut c_void) -> *mut c_void;
        fn DeleteObject(ho: *mut c_void) -> i32;
        fn CreateFontW(
            c_height: i32,
            c_width: i32,
            c_escapement: i32,
            c_orientation: i32,
            c_weight: i32,
            b_italic: u32,
            b_underline: u32,
            b_strikeout: u32,
            i_char_set: u32,
            i_out_precision: u32,
            i_clip_precision: u32,
            i_quality: u32,
            i_pitch_and_family: u32,
            psz_face_name: *const u16,
        ) -> *mut c_void;
        fn SetBkMode(hdc: *mut c_void, mode: i32) -> i32;
        fn SetTextColor(hdc: *mut c_void, color: u32) -> u32;
        fn GdiFlush() -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
        fn GetCurrentThreadId() -> u32;
    }

    fn utf16_z(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Premultiplied BGRA surface backed by a Win32 DIBSection for `UpdateLayeredWindow`.
    struct LayeredSurface {
        dc: *mut c_void,
        bmp: *mut c_void,
        old_bmp: *mut c_void,
        bits: *mut u8,
        w: usize,
        h: usize,
        // Scratch opaque DC for crisp anti-aliased ClearType text coverage extraction
        text_dc: *mut c_void,
        text_bmp: *mut c_void,
        text_old: *mut c_void,
        text_bits: *mut u8,
        text_w: usize,
        text_h: usize,
        font_regular: *mut c_void,
        font_bold: *mut c_void,
    }

    impl LayeredSurface {
        unsafe fn new(w: usize, h: usize) -> Option<Self> {
            let dc = CreateCompatibleDC(std::ptr::null_mut());
            if dc.is_null() {
                return None;
            }
            let bmi = BITMAPINFO {
                bmi_header: BITMAPINFOHEADER {
                    bi_size: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    bi_width: w as i32,
                    bi_height: -(h as i32),
                    bi_planes: 1,
                    bi_bit_count: 32,
                    bi_compression: BI_RGB,
                    ..Default::default()
                },
                bmi_colors: [0],
            };
            let mut bits: *mut c_void = std::ptr::null_mut();
            let bmp = CreateDIBSection(dc, &bmi, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
            if bmp.is_null() || bits.is_null() {
                DeleteDC(dc);
                return None;
            }
            let old_bmp = SelectObject(dc, bmp);

            let tw = 440usize;
            let th = 420usize;
            let text_dc = CreateCompatibleDC(std::ptr::null_mut());
            let tbmi = BITMAPINFO {
                bmi_header: BITMAPINFOHEADER {
                    bi_size: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    bi_width: tw as i32,
                    bi_height: -(th as i32),
                    bi_planes: 1,
                    bi_bit_count: 32,
                    bi_compression: BI_RGB,
                    ..Default::default()
                },
                bmi_colors: [0],
            };
            let mut text_bits: *mut c_void = std::ptr::null_mut();
            let text_bmp = CreateDIBSection(
                text_dc,
                &tbmi,
                DIB_RGB_COLORS,
                &mut text_bits,
                std::ptr::null_mut(),
                0,
            );
            let text_old = SelectObject(text_dc, text_bmp);
            SetBkMode(text_dc, TRANSPARENT);
            SetTextColor(text_dc, 0x00FF_FFFF);

            let face = utf16_z("Microsoft YaHei UI");
            let font_regular = CreateFontW(-14, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 4, 0, face.as_ptr());
            let font_bold = CreateFontW(-13, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 4, 0, face.as_ptr());

            Some(Self {
                dc,
                bmp,
                old_bmp,
                bits: bits.cast(),
                w,
                h,
                text_dc,
                text_bmp,
                text_old,
                text_bits: text_bits.cast(),
                text_w: tw,
                text_h: th,
                font_regular,
                font_bold,
            })
        }

        fn clear(&mut self) {
            unsafe {
                std::ptr::write_bytes(self.bits, 0, self.w * self.h * 4);
            }
        }

        #[inline]
        fn blend_px(&mut self, x: i32, y: i32, r: u8, g: u8, b: u8, a: f64) {
            if x < 0 || y < 0 || x >= self.w as i32 || y >= self.h as i32 || a <= 0.004 {
                return;
            }
            let sa = a.clamp(0.0, 1.0);
            let off = ((y as usize) * self.w + (x as usize)) * 4;
            unsafe {
                let p = self.bits.add(off);
                let db = *p as f64 / 255.0;
                let dg = *p.add(1) as f64 / 255.0;
                let dr = *p.add(2) as f64 / 255.0;
                let da = *p.add(3) as f64 / 255.0;

                let inv = 1.0 - sa;
                let ob = (b as f64 / 255.0) * sa + db * inv;
                let og = (g as f64 / 255.0) * sa + dg * inv;
                let or = (r as f64 / 255.0) * sa + dr * inv;
                let oa = sa + da * inv;

                *p = (ob.clamp(0.0, 1.0) * 255.0).round() as u8;
                *p.add(1) = (og.clamp(0.0, 1.0) * 255.0).round() as u8;
                *p.add(2) = (or.clamp(0.0, 1.0) * 255.0).round() as u8;
                *p.add(3) = (oa.clamp(0.0, 1.0) * 255.0).round() as u8;
            }
        }

        fn fill_circle(&mut self, cx: f64, cy: f64, rad: f64, col: (u8, u8, u8, f64)) {
            let x0 = (cx - rad - 1.5).floor() as i32;
            let x1 = (cx + rad + 1.5).ceil() as i32;
            let y0 = (cy - rad - 1.5).floor() as i32;
            let y1 = (cy + rad + 1.5).ceil() as i32;
            for y in y0.max(0)..=y1.min(self.h as i32 - 1) {
                for x in x0.max(0)..=x1.min(self.w as i32 - 1) {
                    let d = (x as f64 + 0.5 - cx).hypot(y as f64 + 0.5 - cy) - rad;
                    let cov = (0.5 - d).clamp(0.0, 1.0);
                    if cov > 0.0 {
                        self.blend_px(x, y, col.0, col.1, col.2, col.3 * cov);
                    }
                }
            }
        }

        fn stroke_circle(&mut self, cx: f64, cy: f64, rad: f64, lw: f64, col: (u8, u8, u8, f64), dashed: bool, phase: f64) {
            let half = lw * 0.5;
            let outer = rad + half + 1.5;
            let x0 = (cx - outer).floor() as i32;
            let x1 = (cx + outer).ceil() as i32;
            let y0 = (cy - outer).floor() as i32;
            let y1 = (cy + outer).ceil() as i32;
            for y in y0.max(0)..=y1.min(self.h as i32 - 1) {
                for x in x0.max(0)..=x1.min(self.w as i32 - 1) {
                    let dx = x as f64 + 0.5 - cx;
                    let dy = y as f64 + 0.5 - cy;
                    let dist = dx.hypot(dy);
                    let d = (dist - rad).abs() - half;
                    let cov = (0.5 - d).clamp(0.0, 1.0);
                    if cov <= 0.0 {
                        continue;
                    }
                    if dashed {
                        let ang = dy.atan2(dx) + std::f64::consts::PI + phase;
                        if ((ang * 6.0) as i32) % 2 != 0 {
                            continue;
                        }
                    }
                    self.blend_px(x, y, col.0, col.1, col.2, col.3 * cov);
                }
            }
        }

        fn fill_round_rect(
            &mut self,
            r: Rect2,
            rad: f64,
            fill: (u8, u8, u8, f64),
            stroke: Option<(u8, u8, u8, f64, f64)>,
        ) {
            let rad = rad.min(r.w * 0.5).min(r.h * 0.5).max(0.0);
            let x0 = (r.x - 2.0).floor() as i32;
            let y0 = (r.y - 2.0).floor() as i32;
            let x1 = (r.x + r.w + 2.0).ceil() as i32;
            let y1 = (r.y + r.h + 2.0).ceil() as i32;
            let cx = r.x + r.w * 0.5;
            let cy = r.y + r.h * 0.5;
            let bx = (r.w * 0.5 - rad).max(0.0);
            let by = (r.h * 0.5 - rad).max(0.0);
            for y in y0.max(0)..=y1.min(self.h as i32 - 1) {
                for x in x0.max(0)..=x1.min(self.w as i32 - 1) {
                    let qx = (x as f64 + 0.5 - cx).abs() - bx;
                    let qy = (y as f64 + 0.5 - cy).abs() - by;
                    let sdf = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - rad;
                    let fill_cov = (0.5 - sdf).clamp(0.0, 1.0);
                    if fill_cov > 0.0 && fill.3 > 0.0 {
                        self.blend_px(x, y, fill.0, fill.1, fill.2, fill.3 * fill_cov);
                    }
                    if let Some((sr, sg, sb, sa, sw)) = stroke {
                        let d = sdf.abs() - sw * 0.5;
                        let scov = (0.5 - d).clamp(0.0, 1.0);
                        if scov > 0.0 {
                            self.blend_px(x, y, sr, sg, sb, sa * scov);
                        }
                    }
                }
            }
        }

        fn draw_line(&mut self, a: Point2, b: Point2, lw: f64, col: (u8, u8, u8, f64)) {
            let x0 = (a.x.min(b.x) - lw - 2.0).floor() as i32;
            let y0 = (a.y.min(b.y) - lw - 2.0).floor() as i32;
            let x1 = (a.x.max(b.x) + lw + 2.0).ceil() as i32;
            let y1 = (a.y.max(b.y) + lw + 2.0).ceil() as i32;
            let vx = b.x - a.x;
            let vy = b.y - a.y;
            let len2 = (vx * vx + vy * vy).max(0.0001);
            let half = lw * 0.5;
            for y in y0.max(0)..=y1.min(self.h as i32 - 1) {
                for x in x0.max(0)..=x1.min(self.w as i32 - 1) {
                    let px = x as f64 + 0.5 - a.x;
                    let py = y as f64 + 0.5 - a.y;
                    let t = ((px * vx + py * vy) / len2).clamp(0.0, 1.0);
                    let dist = (px - vx * t).hypot(py - vy * t);
                    let cov = (0.5 - (dist - half)).clamp(0.0, 1.0);
                    if cov > 0.0 {
                        self.blend_px(x, y, col.0, col.1, col.2, col.3 * cov);
                    }
                }
            }
        }

        fn measure_text(&self, text: &str, bold: bool, max_w: i32) -> (f64, f64) {
            if text.is_empty() {
                return (0.0, 16.0);
            }
            let wide: Vec<u16> = text.encode_utf16().collect();
            let mut r = RECT { left: 0, top: 0, right: max_w.max(20), bottom: 0 };
            unsafe {
                SelectObject(self.text_dc, if bold { self.font_bold } else { self.font_regular });
                DrawTextW(
                    self.text_dc,
                    wide.as_ptr(),
                    wide.len() as i32,
                    &mut r,
                    DT_LEFT | DT_WORDBREAK | DT_NOPREFIX | DT_CALCRECT,
                );
            }
            ((r.right - r.left).max(1) as f64, (r.bottom - r.top).max(16) as f64)
        }

        fn draw_text(&mut self, text: &str, rect: Rect2, bold: bool, col: (u8, u8, u8, f64)) {
            if text.is_empty() || rect.w <= 1.0 || rect.h <= 1.0 {
                return;
            }
            let rw = (rect.w.ceil() as usize).min(self.text_w);
            let rh = (rect.h.ceil() as usize).min(self.text_h);
            let wide: Vec<u16> = text.encode_utf16().collect();
            unsafe {
                // Clear only the region we need in the scratch black buffer
                for row in 0..rh {
                    std::ptr::write_bytes(self.text_bits.add(row * self.text_w * 4), 0, rw * 4);
                }
                SelectObject(self.text_dc, if bold { self.font_bold } else { self.font_regular });
                let mut r = RECT { left: 0, top: 0, right: rw as i32, bottom: rh as i32 };
                DrawTextW(
                    self.text_dc,
                    wide.as_ptr(),
                    wide.len() as i32,
                    &mut r,
                    DT_LEFT | DT_WORDBREAK | DT_NOPREFIX,
                );
                GdiFlush();
                let ox = rect.x.floor() as i32;
                let oy = rect.y.floor() as i32;
                for y in 0..rh {
                    let row_ptr = self.text_bits.add(y * self.text_w * 4);
                    for x in 0..rw {
                        let p = row_ptr.add(x * 4);
                        // Use max channel coverage from white-on-black text rendering
                        let cov = (*p).max(*p.add(1)).max(*p.add(2)) as f64 / 255.0;
                        if cov > 0.02 {
                            self.blend_px(ox + x as i32, oy + y as i32, col.0, col.1, col.2, col.3 * cov);
                        }
                    }
                }
            }
        }
    }

    impl Drop for LayeredSurface {
        fn drop(&mut self) {
            unsafe {
                SelectObject(self.dc, self.old_bmp);
                DeleteObject(self.bmp);
                DeleteDC(self.dc);
                SelectObject(self.text_dc, self.text_old);
                DeleteObject(self.text_bmp);
                DeleteDC(self.text_dc);
                DeleteObject(self.font_regular);
                DeleteObject(self.font_bold);
            }
        }
    }

    struct WinPanel {
        hwnd: *mut c_void,
        rect: RECT,
        is_primary: bool,
        surface: LayeredSurface,
        hitboxes: Vec<Hitbox>,
        ignoring_mouse: bool,
        exclude_capture: bool,
    }

    struct WinOverlayMgr {
        panels: Vec<WinPanel>,
        app: Option<AppHandle>,
        class_name: Vec<u16>,
        hinst: *mut c_void,
        tick: u64,
    }

    thread_local! {
        static MGR: RefCell<Option<WinOverlayMgr>> = const { RefCell::new(None) };
    }

    static THREAD_STARTED: AtomicBool = AtomicBool::new(false);
    static THREAD_ID: AtomicU32 = AtomicU32::new(0);
    static APP_HANDLE: OnceLock<Mutex<Option<AppHandle>>> = OnceLock::new();

    unsafe extern "system" fn enum_mon_cb(
        hmon: *mut c_void,
        _hdc: *mut c_void,
        _r: *mut RECT,
        data: isize,
    ) -> i32 {
        let out = &mut *(data as *mut Vec<(bool, RECT)>);
        let mut info = MONITORINFO {
            cb_size: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut info) != 0 {
            out.push(((info.dw_flags & MONITORINFOF_PRIMARY) != 0, info.rc_monitor));
        }
        1
    }

    fn connected_monitors() -> Vec<RECT> {
        let mut mons: Vec<(bool, RECT)> = Vec::new();
        unsafe {
            EnumDisplayMonitors(
                std::ptr::null_mut(),
                std::ptr::null(),
                enum_mon_cb,
                (&mut mons as *mut Vec<(bool, RECT)>) as isize,
            );
        }
        mons.sort_by_key(|(primary, r)| (!primary, r.left, r.top));
        if mons.is_empty() {
            vec![RECT { left: 0, top: 0, right: 1920, bottom: 1080 }]
        } else {
            mons.into_iter().map(|(_, r)| r).collect()
        }
    }

    fn sync_monitors(mgr: &mut WinOverlayMgr) -> bool {
        let desired = connected_monitors();
        let same = mgr.panels.len() == desired.len()
            && mgr.panels.iter().zip(desired.iter()).all(|(p, r)| p.rect == *r);
        if same {
            return false;
        }
        for old in mgr.panels.drain(..) {
            unsafe {
                DestroyWindow(old.hwnd);
            }
        }
        let ex_style =
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
        for (idx, r) in desired.into_iter().enumerate() {
            let w = (r.right - r.left).max(1) as usize;
            let h = (r.bottom - r.top).max(1) as usize;
            let Some(surface) = (unsafe { LayeredSurface::new(w, h) }) else {
                continue;
            };
            let hwnd = unsafe {
                CreateWindowExW(
                    ex_style,
                    mgr.class_name.as_ptr(),
                    std::ptr::null(),
                    WS_POPUP,
                    r.left,
                    r.top,
                    w as i32,
                    h as i32,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    mgr.hinst,
                    std::ptr::null_mut(),
                )
            };
            if hwnd.is_null() {
                continue;
            }
            unsafe {
                let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            }
            mgr.panels.push(WinPanel {
                hwnd,
                rect: r,
                is_primary: idx == 0,
                surface,
                hitboxes: Vec::new(),
                ignoring_mouse: true,
                exclude_capture: true,
            });
        }
        true
    }

    fn accent_rgb(state: BuddyState) -> (u8, u8, u8) {
        match state {
            BuddyState::Idle | BuddyState::Listening | BuddyState::Thinking | BuddyState::Working => {
                (99, 102, 241)
            }
            BuddyState::Paused | BuddyState::Waiting => (245, 158, 11),
            BuddyState::Error => (239, 68, 68),
            BuddyState::Done => (16, 185, 129),
        }
    }

    fn truncate_chars(text: &str, max_chars: usize) -> String {
        if text.chars().count() <= max_chars {
            text.to_string()
        } else {
            let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
            out.push('…');
            out
        }
    }

    fn paint_panel(panel: &mut WinPanel, state: &OverlayState, all_rects: &[RECT]) -> Option<Rect2> {
        let ox = panel.rect.left as f64;
        let oy = panel.rect.top as f64;
        let vw = panel.surface.w as f64;
        let vh = panel.surface.h as f64;
        let screen_rect = Rect2 { x: ox, y: oy, w: vw, h: vh };
        let to_local = |p: Point2| Point2 { x: p.x - ox, y: p.y - oy };

        panel.surface.clear();
        panel.hitboxes.clear();
        let mut global_confirm: Option<Rect2> = None;

        if !state.visible {
            return None;
        }

        let any_other_contains_tip = all_rects.iter().any(|r| {
            let rr = Rect2 {
                x: r.left as f64,
                y: r.top as f64,
                w: (r.right - r.left) as f64,
                h: (r.bottom - r.top) as f64,
            };
            rr != screen_rect && rr.contains(state.tip)
        });
        let draw_buddy_here = screen_rect.contains(state.tip) || (panel.is_primary && !any_other_contains_tip);
        let ptr_here = state
            .last_pointer
            .map(|p| screen_rect.contains(p))
            .unwrap_or(panel.is_primary);

        // 1. Guide ink shapes (full Freefall draw verb parity)
        if state.drawing_enabled {
            for mark in &state.ink {
                let alpha = mark.opacity(state.time);
                if alpha <= 0.01 {
                    continue;
                }
                if !screen_rect.intersects(mark.bounds()) {
                    continue;
                }
                let r = Rect2 {
                    x: mark.rect.x - ox,
                    y: mark.rect.y - oy,
                    w: mark.rect.w,
                    h: mark.rect.h,
                };
                let (cr, cg, cb, ca) = mark.color.unwrap_or((0.388, 0.400, 0.945, 1.0));
                let eff_a = (alpha * ca).clamp(0.0, 1.0);
                let col_rgb = ((cr * 255.0) as u8, (cg * 255.0) as u8, (cb * 255.0) as u8);
                let lw = mark.line_width.max(1.0);
                let mut draw_pill_label = true;
                match mark.shape.as_str() {
                    "circle" | "ellipse" => {
                        let rad = r.w.max(r.h) * 0.5;
                        panel.surface.fill_circle(r.x + r.w * 0.5, r.y + r.h * 0.5, rad, (col_rgb.0, col_rgb.1, col_rgb.2, 0.14 * eff_a));
                        panel.surface.stroke_circle(r.x + r.w * 0.5, r.y + r.h * 0.5, rad, lw, (col_rgb.0, col_rgb.1, col_rgb.2, eff_a), false, 0.0);
                    }
                    "line" => {
                        if let Some(end_g) = mark.end {
                            panel.surface.draw_line(Point2 { x: r.x, y: r.y }, to_local(end_g), lw, (col_rgb.0, col_rgb.1, col_rgb.2, eff_a));
                        }
                    }
                    "stroke" | "pen" | "marker" => {
                        let stroke_w = if mark.shape == "marker" { lw.max(12.0) } else { lw };
                        let stroke_a = if mark.shape == "marker" { 0.34 * eff_a } else { eff_a };
                        for pair in mark.points.windows(2) {
                            panel.surface.draw_line(
                                to_local(pair[0]),
                                to_local(pair[1]),
                                stroke_w,
                                (col_rgb.0, col_rgb.1, col_rgb.2, stroke_a),
                            );
                        }
                    }
                    "arrow" => {
                        if let Some(end_g) = mark.end {
                            let a = Point2 { x: r.x, y: r.y };
                            let b = to_local(end_g);
                            panel.surface.draw_line(a, b, lw, (col_rgb.0, col_rgb.1, col_rgb.2, eff_a));
                            let ang = (b.y - a.y).atan2(b.x - a.x);
                            let h1 = Point2 {
                                x: b.x - (ang - 0.45).cos() * 14.0,
                                y: b.y - (ang - 0.45).sin() * 14.0,
                            };
                            let h2 = Point2 {
                                x: b.x - (ang + 0.45).cos() * 14.0,
                                y: b.y - (ang + 0.45).sin() * 14.0,
                            };
                            panel.surface.draw_line(b, h1, lw, (col_rgb.0, col_rgb.1, col_rgb.2, eff_a));
                            panel.surface.draw_line(b, h2, lw, (col_rgb.0, col_rgb.1, col_rgb.2, eff_a));
                        }
                    }
                    "label" => {}
                    "text" => {
                        draw_pill_label = false;
                        if let Some(txt) = mark.text.as_deref() {
                            if !txt.trim().is_empty() {
                                let (tw, th) = panel.surface.measure_text(txt, true, 320);
                                let tr = Rect2 { x: r.x, y: r.y, w: tw + 8.0, h: th + 4.0 };
                                panel.surface.draw_text(txt, tr, true, (col_rgb.0, col_rgb.1, col_rgb.2, eff_a));
                            }
                        }
                    }
                    "card" => {
                        draw_pill_label = false;
                        if let Some(txt) = mark.text.as_deref() {
                            if !txt.trim().is_empty() {
                                let (tw, th) = panel.surface.measure_text(txt, false, 260);
                                let cw = (tw + 24.0).clamp(110.0, 284.0);
                                let ch = (th + 18.0).max(34.0);
                                let cx = r.x.clamp(10.0, (vw - cw - 10.0).max(10.0));
                                let cy = r.y.clamp(10.0, (vh - ch - 10.0).max(10.0));
                                let cr_box = Rect2 { x: cx, y: cy, w: cw, h: ch };
                                panel.surface.fill_round_rect(
                                    cr_box,
                                    10.0,
                                    (20, 23, 33, 0.92 * eff_a),
                                    Some((col_rgb.0, col_rgb.1, col_rgb.2, 0.85 * eff_a, 1.3)),
                                );
                                panel.surface.draw_text(txt, cr_box.inset(12.0, 9.0), false, (245, 247, 255, eff_a));
                            }
                        }
                    }
                    "step" => {
                        let cx = r.x + r.w * 0.5;
                        let cy = r.y + r.h * 0.5;
                        panel.surface.fill_circle(cx, cy, 17.0, (col_rgb.0, col_rgb.1, col_rgb.2, 0.25 * eff_a));
                        panel.surface.fill_circle(cx, cy, 13.5, (col_rgb.0, col_rgb.1, col_rgb.2, 0.96 * eff_a));
                        panel.surface.stroke_circle(cx, cy, 13.5, 1.8, (255, 255, 255, 0.95 * eff_a), false, 0.0);
                    }
                    _ => {
                        panel.surface.fill_round_rect(
                            r.inset(-2.0, -2.0),
                            8.0,
                            (col_rgb.0, col_rgb.1, col_rgb.2, 0.14 * eff_a),
                            Some((col_rgb.0, col_rgb.1, col_rgb.2, eff_a, lw)),
                        );
                    }
                }
                if draw_pill_label {
                    if let Some(txt) = mark.text.as_deref() {
                        if !txt.trim().is_empty() {
                            let (tw, th) = panel.surface.measure_text(txt, true, 240);
                            let pw = tw + 18.0;
                            let ph = (th + 8.0).max(24.0);
                            let ax = match (mark.shape.as_str(), mark.end) {
                                ("arrow", Some(end_g)) => {
                                    let b = to_local(end_g);
                                    r.x * 0.35 + b.x * 0.65
                                }
                                ("line", Some(end_g)) => {
                                    let b = to_local(end_g);
                                    (r.x + b.x) * 0.5
                                }
                                _ => r.x + r.w * 0.5,
                            };
                            let px = (ax - pw * 0.5).clamp(10.0, (vw - pw - 10.0).max(10.0));
                            let py = (r.y + r.h + 8.0).clamp(10.0, (vh - ph - 10.0).max(10.0));
                            let pr = Rect2 { x: px, y: py, w: pw, h: ph };
                            panel.surface.fill_round_rect(pr, ph * 0.5, (col_rgb.0, col_rgb.1, col_rgb.2, 0.94 * eff_a), None);
                            panel.surface.draw_text(txt, pr.inset(9.0, 4.0), true, (255, 255, 255, eff_a));
                        }
                    }
                }
            }
        }

        // 1b. Preview pulsing dashed ring
        if let Some((pt, start)) = state.preview_target {
            if screen_rect.contains(pt) {
                let p = to_local(pt);
                let pulse = 0.5 + 0.5 * ((state.time - start) * 4.5).sin();
                panel.surface.stroke_circle(
                    p.x,
                    p.y,
                    16.0 + 4.0 * pulse,
                    2.4,
                    (245, 158, 11, 0.92),
                    true,
                    (state.time - start) * 2.5,
                );
                panel.surface.fill_circle(p.x, p.y, 3.0, (245, 158, 11, 0.96));
            }
        }

        // 2. Trail + 3. Ripple
        if state.show_buddy {
            for &(pt, diameter, alpha) in &state.trail {
                if screen_rect.contains(pt) {
                    let p = to_local(pt);
                    panel.surface.fill_circle(p.x, p.y, diameter * 0.5, (115, 133, 250, alpha));
                }
            }
            if let Some((pt, start)) = state.ripple {
                if screen_rect.contains(pt) {
                    let k = ((state.time - start) / 0.6).clamp(0.0, 1.0);
                    let p = to_local(pt);
                    panel.surface.stroke_circle(p.x, p.y, 12.0 + 26.0 * k, 2.4, (99, 102, 241, 0.78 * (1.0 - k)), false, 0.0);
                }
            }
        }

        // 4. Orbit Buddy Emblem + 5. Bubble + 6. Confirm / Label Pill
        if draw_buddy_here {
            let local_tip = to_local(state.tip);
            let center = Point2 {
                x: (local_tip.x + state.shake).clamp(26.0, (vw - 26.0).max(26.0)),
                y: (local_tip.y - 2.0 * state.breath).clamp(26.0, (vh - 68.0).max(26.0)),
            };
            let base = 38.0 * state.scale * (1.0 + 0.035 * state.breath);
            let half = base * 0.5;
            let (ar, ag, ab) = accent_rgb(state.buddy_state);

            if state.show_buddy {
                if state.buddy_state == BuddyState::Listening {
                    let lv = state.mic_level;
                    panel.surface.stroke_circle(center.x, center.y, half * (1.14 + lv * 0.85), 1.8, (ar, ag, ab, 0.48 + lv * 0.35), false, 0.0);
                    panel.surface.stroke_circle(center.x, center.y, half * (1.42 + lv * 1.25), 1.2, (ar, ag, ab, 0.24 + lv * 0.2), false, 0.0);
                }
                if let Some(bt) = state.burst_start {
                    let k = ((state.time - bt) / 0.65).clamp(0.0, 1.0);
                    panel.surface.stroke_circle(center.x, center.y, half * (0.9 + 1.5 * k), 2.2, (16, 185, 129, 0.75 * (1.0 - k)), false, 0.0);
                }
                // Soft outer aura + crisp dark Orbit emblem with dual orbital arc
                panel.surface.fill_circle(center.x, center.y, half + 5.5, (ar, ag, ab, 0.24));
                panel.surface.fill_circle(center.x, center.y, half, (15, 20, 36, 0.96));
                panel.surface.stroke_circle(center.x, center.y, half * 0.56, 2.2, (129, 140, 248, 0.92), false, 0.0);
                panel.surface.fill_circle(center.x, center.y, half * 0.24, (240, 245, 255, 0.98));
                let ang = state.time * if state.buddy_state == BuddyState::Thinking { 4.2 } else { 1.4 };
                panel.surface.fill_circle(
                    center.x + ang.cos() * half * 0.56,
                    center.y + ang.sin() * half * 0.56,
                    2.8,
                    (56, 189, 248, 0.96),
                );
                panel.surface.stroke_circle(center.x, center.y, half, 1.8, (255, 255, 255, 0.92), false, 0.0);
            }

            if let Some(bubble) = &state.bubble {
                let alpha = bubble.opacity(state.time);
                if alpha > 0.02 {
                    let (tw, th) = panel.surface.measure_text(&bubble.text, false, 240);
                    let bw = (tw + 24.0).clamp(64.0, 268.0);
                    let bh = (th + 16.0).clamp(32.0, 148.0);
                    let bx = if center.x + half + 14.0 + bw > vw - 12.0 {
                        (center.x - half - 12.0 - bw).max(12.0)
                    } else {
                        center.x + half + 12.0
                    };
                    let by = (center.y - bh * 0.5).clamp(12.0, (vh - bh - 62.0).max(12.0));
                    let br = Rect2 { x: bx, y: by, w: bw, h: bh };
                    panel.surface.fill_round_rect(br, 13.0, (17, 24, 39, 0.92 * alpha), Some((255, 255, 255, 0.16 * alpha, 1.0)));
                    panel.surface.draw_text(&bubble.text, br.inset(12.0, 8.0), false, (244, 247, 255, alpha));
                }
            }

            let pill_y = (center.y + half + 10.0).min(vh - 86.0);
            if let Some(confirm) = &state.confirm {
                let rem = confirm.remaining(state.time).ceil() as i32;
                let settled = confirm.approve_settled(state.time);
                let summary_str = format!("{} ({}s)", truncate_chars(&confirm.summary, 22), rem.max(0));
                let (sw, _) = panel.surface.measure_text(&summary_str, true, 260);
                let cancel_w = 48.0;
                let ok_w = 48.0;
                let pw = 24.0 + sw + 16.0 + cancel_w + 8.0 + ok_w + 14.0;
                let ph = 34.0;
                let px = (center.x - pw * 0.5).clamp(12.0, (vw - pw - 12.0).max(12.0));
                let pr = Rect2 { x: px, y: pill_y, w: pw, h: ph };
                global_confirm = Some(Rect2 { x: ox + pr.x, y: oy + pr.y, w: pr.w, h: pr.h });

                panel.surface.fill_round_rect(pr, ph * 0.5, (17, 24, 39, 0.95), Some((245, 158, 11, 0.85, 1.2)));
                panel.surface.fill_circle(px + 14.0, pill_y + 17.0, 4.0, (245, 158, 11, 1.0));
                panel.surface.draw_text(&summary_str, Rect2 { x: px + 24.0, y: pill_y + 9.0, w: sw + 6.0, h: 20.0 }, true, (255, 255, 255, 0.96));

                let cancel_x = px + 24.0 + sw + 12.0;
                let cancel_r = Rect2 { x: cancel_x, y: pill_y + 5.0, w: cancel_w, h: 24.0 };
                let chov = state.hovered_action == Some(OverlayAction::ConfirmCancel);
                panel.surface.fill_round_rect(cancel_r, 12.0, (255, 255, 255, if chov { 0.24 } else { 0.12 }), None);
                panel.surface.draw_text("取消", Rect2 { x: cancel_x + 11.0, y: pill_y + 9.0, w: 32.0, h: 18.0 }, true, (255, 255, 255, 0.92));
                panel.hitboxes.push(Hitbox { rect: cancel_r, action: OverlayAction::ConfirmCancel });

                let ok_x = cancel_x + cancel_w + 8.0;
                let ok_r = Rect2 { x: ok_x, y: pill_y + 5.0, w: ok_w, h: 24.0 };
                let ohov = state.hovered_action == Some(OverlayAction::ConfirmApprove);
                let ok_a = if !settled { 0.42 } else if ohov { 1.0 } else { 0.88 };
                panel.surface.fill_round_rect(ok_r, 12.0, (16, 185, 129, ok_a), None);
                panel.surface.draw_text("允许", Rect2 { x: ok_x + 11.0, y: pill_y + 9.0, w: 32.0, h: 18.0 }, true, (255, 255, 255, if settled { 1.0 } else { 0.65 }));
                panel.hitboxes.push(Hitbox { rect: ok_r, action: OverlayAction::ConfirmApprove });
            } else if state.buddy_state != BuddyState::Idle && !state.label.is_empty() {
                let txt = truncate_chars(&state.label, 24);
                let (tw, _) = panel.surface.measure_text(&txt, true, 240);
                let pw = 22.0 + tw + 28.0;
                let ph = 26.0;
                let px = (center.x - pw * 0.5).clamp(12.0, (vw - pw - 12.0).max(12.0));
                let pr = Rect2 { x: px, y: pill_y, w: pw, h: ph };
                panel.surface.fill_round_rect(pr, ph * 0.5, (17, 24, 39, 0.90), Some((255, 255, 255, 0.14, 1.0)));
                panel.surface.fill_circle(px + 12.0, pill_y + 13.0, 3.0, (ar, ag, ab, 1.0));
                panel.surface.draw_text(&txt, Rect2 { x: px + 20.0, y: pill_y + 5.0, w: tw + 4.0, h: 18.0 }, true, (255, 255, 255, 0.94));
                let stop_r = Rect2 { x: px + pw - 22.0, y: pill_y + 4.0, w: 18.0, h: 18.0 };
                let shov = state.hovered_action == Some(OverlayAction::Stop);
                panel.surface.fill_circle(stop_r.x + 9.0, stop_r.y + 9.0, 9.0, (255, 255, 255, if shov { 0.28 } else { 0.14 }));
                panel.surface.fill_round_rect(Rect2 { x: stop_r.x + 5.5, y: stop_r.y + 5.5, w: 7.0, h: 7.0 }, 1.5, (255, 255, 255, 0.95), None);
                panel.hitboxes.push(Hitbox { rect: stop_r, action: OverlayAction::Stop });
            }
        }

        // 7. Floating AnswerCard (top-right on active monitor)
        if ptr_here {
            if let Some(card) = &state.answer_card {
                let card_w = (vw * 0.26).clamp(280.0, 390.0);
                let inner_w = card_w - 28.0;
                let (_, th) = panel.surface.measure_text(&card.text, false, inner_w as i32);
                let card_h = (42.0 + th + 18.0).clamp(84.0, vh * 0.52);
                let cx = (vw - card_w - 20.0).max(16.0);
                let cy = 40.0;
                let cr = Rect2 { x: cx, y: cy, w: card_w, h: card_h };
                panel.surface.fill_round_rect(cr, 16.0, (14, 19, 33, 0.94), Some((99, 102, 241, 0.45, 1.1)));
                panel.surface.draw_text("Orbit 回复", Rect2 { x: cx + 14.0, y: cy + 11.0, w: 120.0, h: 20.0 }, true, (220, 230, 250, 0.96));
                let close_r = Rect2 { x: cx + card_w - 30.0, y: cy + 9.0, w: 20.0, h: 20.0 };
                let chov = state.hovered_action == Some(OverlayAction::DismissAnswer);
                panel.surface.fill_circle(close_r.x + 10.0, close_r.y + 10.0, 10.0, (255, 255, 255, if chov { 0.26 } else { 0.12 }));
                panel.surface.draw_text("×", Rect2 { x: close_r.x + 6.0, y: close_r.y + 1.0, w: 14.0, h: 18.0 }, true, (255, 255, 255, 0.92));
                panel.hitboxes.push(Hitbox { rect: close_r, action: OverlayAction::DismissAnswer });
                panel.surface.draw_text(
                    &card.text,
                    Rect2 { x: cx + 14.0, y: cy + 40.0, w: inner_w, h: card_h - 52.0 },
                    false,
                    (244, 247, 255, 0.96),
                );
            }

            // 8. Bottom-Center Control Dock
            let mic_txt = if state.mic_open {
                if state.live_mode { "● 实时对话中" } else { "● 正在收音" }
            } else if state.live_mode {
                "○ 麦克风已静音"
            } else {
                "○ 按住说话"
            };
            let mode_txt = format!("模式:{}", state.mode.label());
            let back_txt = "回到 Orbit";
            let (mw, _) = panel.surface.measure_text(mic_txt, true, 200);
            let (mdw, _) = panel.surface.measure_text(&mode_txt, true, 160);
            let (bw, _) = panel.surface.measure_text(back_txt, true, 160);
            let mic_w = mw + 20.0;
            let mode_w = mdw + 18.0;
            let back_w = bw + 20.0;
            let dock_w = 14.0 + mic_w + 6.0 + mode_w + 6.0 + back_w + 10.0;
            let dock_h = 36.0;
            let dock_x = (vw - dock_w) * 0.5;
            let dock_y = (vh - dock_h - 20.0).max(12.0);
            let dock_r = Rect2 { x: dock_x, y: dock_y, w: dock_w, h: dock_h };
            panel.surface.fill_round_rect(dock_r, dock_h * 0.5, (14, 19, 32, 0.88), Some((255, 255, 255, 0.16, 1.0)));

            let mic_r = Rect2 { x: dock_x + 12.0, y: dock_y + 5.0, w: mic_w, h: 26.0 };
            let mhov = state.hovered_action == Some(OverlayAction::ToggleMic);
            let mic_col = if state.mic_open {
                (99, 102, 241, if mhov { 0.96 } else { 0.82 })
            } else {
                (255, 255, 255, if mhov { 0.20 } else { 0.10 })
            };
            panel.surface.fill_round_rect(mic_r, 13.0, mic_col, None);
            panel.surface.draw_text(mic_txt, Rect2 { x: mic_r.x + 10.0, y: mic_r.y + 5.0, w: mw + 4.0, h: 18.0 }, true, (255, 255, 255, 0.96));
            panel.hitboxes.push(Hitbox { rect: mic_r, action: OverlayAction::ToggleMic });

            let mode_r = Rect2 { x: mic_r.x + mic_w + 6.0, y: dock_y + 5.0, w: mode_w, h: 26.0 };
            let mdhov = state.hovered_action == Some(OverlayAction::CycleMode);
            panel.surface.fill_round_rect(mode_r, 13.0, (255, 255, 255, if mdhov { 0.22 } else { 0.10 }), None);
            panel.surface.draw_text(&mode_txt, Rect2 { x: mode_r.x + 9.0, y: mode_r.y + 5.0, w: mdw + 4.0, h: 18.0 }, true, (224, 234, 250, 0.94));
            panel.hitboxes.push(Hitbox { rect: mode_r, action: OverlayAction::CycleMode });

            let back_r = Rect2 { x: mode_r.x + mode_w + 6.0, y: dock_y + 5.0, w: back_w, h: 26.0 };
            let bhov = state.hovered_action == Some(OverlayAction::ReturnToOrbit);
            panel.surface.fill_round_rect(back_r, 13.0, (255, 255, 255, if bhov { 0.26 } else { 0.14 }), None);
            panel.surface.draw_text(back_txt, Rect2 { x: back_r.x + 10.0, y: back_r.y + 5.0, w: bw + 4.0, h: 18.0 }, true, (255, 255, 255, 0.96));
            panel.hitboxes.push(Hitbox { rect: back_r, action: OverlayAction::ReturnToOrbit });
        }

        // Present premultiplied BGRA surface via UpdateLayeredWindow
        let dst_pt = POINT { x: panel.rect.left, y: panel.rect.top };
        let src_pt = POINT { x: 0, y: 0 };
        let sz = SIZE { cx: panel.surface.w as i32, cy: panel.surface.h as i32 };
        let blend = BLENDFUNCTION {
            blend_op: AC_SRC_OVER,
            blend_flags: 0,
            source_constant_alpha: 255,
            alpha_format: AC_SRC_ALPHA,
        };
        unsafe {
            let _ = UpdateLayeredWindow(
                panel.hwnd,
                std::ptr::null_mut(),
                &dst_pt,
                &sz,
                panel.surface.dc,
                &src_pt,
                0,
                &blend,
                ULW_ALPHA,
            );
        }
        global_confirm
    }

    fn step_overlay() {
        let mut pending_action: Option<(OverlayAction, Option<AppHandle>)> = None;

        MGR.with(|cell| {
            let mut borrow = cell.borrow_mut();
            let Some(mgr) = borrow.as_mut() else { return };
            mgr.tick = mgr.tick.wrapping_add(1);
            let rebuilt = if mgr.panels.is_empty() || mgr.tick % 30 == 0 {
                sync_monitors(mgr)
            } else {
                false
            };

            let mut pt = POINT::default();
            unsafe {
                let _ = GetCursorPos(&mut pt);
            }
            let ptr = Point2 { x: pt.x as f64, y: pt.y as f64 };
            let now = now_secs();

            let mut hovered: Option<OverlayAction> = None;
            let mut hits: Vec<bool> = Vec::with_capacity(mgr.panels.len());
            for p in &mgr.panels {
                let local = Point2 { x: ptr.x - p.rect.left as f64, y: ptr.y - p.rect.top as f64 };
                let hit = p.hitboxes.iter().rev().find(|hb| hb.rect.contains(local)).map(|hb| hb.action);
                if hit.is_some() && hovered.is_none() {
                    hovered = hit;
                }
                hits.push(hit.is_some());
            }

            let (snap, timed_out, should_redraw) = {
                let Ok(mut state) = shared_state().lock() else { return };
                if !state.visible {
                    (state.clone(), None, false)
                } else {
                    if state.hovered_action != hovered {
                        state.hovered_action = hovered;
                        state.dirty = true;
                    }
                    if rebuilt {
                        state.dirty = true;
                    }
                    let (timed_out, redraw) = state.advance(ptr, now);
                    (state.clone(), timed_out, redraw || rebuilt)
                }
            };

            if !snap.visible {
                for p in &mut mgr.panels {
                    unsafe {
                        ShowWindow(p.hwnd, SW_HIDE);
                    }
                    p.hitboxes.clear();
                }
                return;
            }

            let all_rects: Vec<RECT> = mgr.panels.iter().map(|p| p.rect).collect();
            let want_exclude = !snap.let_model_see_overlay;
            let mut new_confirm_rect: Option<Rect2> = None;

            for (p, over) in mgr.panels.iter_mut().zip(hits) {
                if rebuilt {
                    unsafe {
                        SetWindowPos(
                            p.hwnd,
                            HWND_TOPMOST as *mut c_void,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                        );
                        ShowWindow(p.hwnd, SW_SHOWNOACTIVATE);
                    }
                }
                if p.exclude_capture != want_exclude {
                    unsafe {
                        let _ = SetWindowDisplayAffinity(
                            p.hwnd,
                            if want_exclude { WDA_EXCLUDEFROMCAPTURE } else { WDA_NONE },
                        );
                    }
                    p.exclude_capture = want_exclude;
                }
                let want_ignore = !over;
                if p.ignoring_mouse != want_ignore {
                    let base = WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
                    let style = if want_ignore { base | WS_EX_TRANSPARENT } else { base };
                    unsafe {
                        SetWindowLongW(p.hwnd, GWL_EXSTYLE, style as i32);
                    }
                    p.ignoring_mouse = want_ignore;
                }
                if should_redraw {
                    unsafe {
                        ShowWindow(p.hwnd, SW_SHOWNOACTIVATE);
                    }
                    if let Some(cr) = paint_panel(p, &snap, &all_rects) {
                        new_confirm_rect = Some(cr);
                    }
                }
            }

            if let Some(cr) = new_confirm_rect {
                if let Ok(mut s) = shared_state().lock() {
                    s.confirm_pill_rect = Some(cr);
                }
            }
            if timed_out.is_some() {
                pending_action = Some((OverlayAction::ConfirmCancel, mgr.app.clone()));
            }
        });

        if let Some((act, app)) = pending_action {
            dispatch_action(act, app.as_ref());
        }
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: *mut c_void,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        match msg {
            WM_MOUSEACTIVATE => MA_NOACTIVATE,
            WM_TIMER => {
                let _ = std::panic::catch_unwind(step_overlay);
                0
            }
            WM_LBUTTONDOWN => {
                // CRITICAL ANTI-SELF-CLICK SHIELD (1:1 Freefall): reject synthetic Orbit mouse events!
                if GetMessageExtraInfo() as i64 == crate::desktop_input::ORBIT_EVENT_TAG {
                    return 0;
                }
                let x = (lparam & 0xFFFF) as i16 as f64;
                let y = ((lparam >> 16) & 0xFFFF) as i16 as f64;
                let pt = Point2 { x, y };
                let mut found: Option<(OverlayAction, Option<AppHandle>)> = None;
                MGR.with(|cell| {
                    if let Ok(borrow) = cell.try_borrow() {
                        if let Some(mgr) = borrow.as_ref() {
                            if let Some(p) = mgr.panels.iter().find(|p| p.hwnd == hwnd) {
                                if let Some(act) = p.hitboxes.iter().rev().find(|hb| hb.rect.contains(pt)).map(|hb| hb.action) {
                                    found = Some((act, mgr.app.clone()));
                                }
                            }
                        }
                    }
                });
                if let Some((action, app)) = found {
                    if action == OverlayAction::ConfirmApprove {
                        if crate::desktop_input::is_recently_posting() {
                            return 0;
                        }
                        let settled = shared_state()
                            .lock()
                            .ok()
                            .and_then(|s| s.confirm.as_ref().map(|c| c.approve_settled(now_secs())))
                            .unwrap_or(false);
                        if !settled {
                            return 0;
                        }
                    }
                    dispatch_action(action, app.as_ref());
                }
                0
            }
            WM_DESTROY => 0,
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn ensure_thread(app: &AppHandle) -> Result<(), String> {
        let cell = APP_HANDLE.get_or_init(|| Mutex::new(None));
        if let Ok(mut g) = cell.lock() {
            *g = Some(app.clone());
        }
        if THREAD_STARTED.swap(true, Ordering::AcqRel) {
            let tid = THREAD_ID.load(Ordering::Acquire);
            if tid != 0 {
                unsafe {
                    PostThreadMessageW(tid, WM_APP_SYNC, 0, 0);
                }
            }
            return Ok(());
        }
        let app_clone = app.clone();
        std::thread::Builder::new()
            .name("orbit-win32-overlay".into())
            .spawn(move || unsafe {
                let hinst = GetModuleHandleW(std::ptr::null());
                let class_name = utf16_z("OrbitNativeOverlayWindow");
                let wc = WNDCLASSEXW {
                    cb_size: std::mem::size_of::<WNDCLASSEXW>() as u32,
                    style: 0,
                    lpfn_wnd_proc: wnd_proc,
                    cb_cls_extra: 0,
                    cb_wnd_extra: 0,
                    h_instance: hinst,
                    h_icon: std::ptr::null_mut(),
                    h_cursor: std::ptr::null_mut(),
                    hbr_background: std::ptr::null_mut(),
                    lpsz_menu_name: std::ptr::null(),
                    lpsz_class_name: class_name.as_ptr(),
                    h_icon_sm: std::ptr::null_mut(),
                };
                let _ = RegisterClassExW(&wc);
                let mut mgr = WinOverlayMgr {
                    panels: Vec::new(),
                    app: Some(app_clone),
                    class_name,
                    hinst,
                    tick: 0,
                };
                sync_monitors(&mut mgr);
                if let Some(first) = mgr.panels.first() {
                    let _ = SetTimer(first.hwnd, 1, 16, std::ptr::null_mut());
                }
                MGR.with(|c| {
                    *c.borrow_mut() = Some(mgr);
                });
                THREAD_ID.store(GetCurrentThreadId(), Ordering::Release);
                step_overlay();

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    if msg.message == WM_APP_SYNC {
                        step_overlay();
                        continue;
                    }
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            })
            .map_err(|e| format!("启动 Windows 透明浮层线程失败：{e}"))?;
        Ok(())
    }

    pub fn show(app: &AppHandle) -> Result<(), String> {
        if let Ok(mut s) = shared_state().lock() {
            s.visible = true;
            s.last_advance = now_secs();
            s.dirty = true;
            let (px, py) = crate::desktop_input::current_pointer();
            s.tip = Point2 { x: px + 22.0, y: py + 22.0 };
        }
        ensure_thread(app)
    }

    pub fn hide(_app: &AppHandle) -> Result<(), String> {
        if let Ok(mut s) = shared_state().lock() {
            s.visible = false;
            s.confirm = None;
            s.confirm_pill_rect = None;
            s.preview_target = None;
            s.bubble = None;
            s.answer_card = None;
            s.ink.clear();
            s.hovered_action = None;
            s.dirty = true;
        }
        let tid = THREAD_ID.load(Ordering::Acquire);
        if tid != 0 {
            unsafe {
                PostThreadMessageW(tid, WM_APP_SYNC, 0, 0);
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub use win32::{hide, show};

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn show(_app: &AppHandle) -> Result<(), String> {
    if let Ok(mut s) = shared_state().lock() {
        s.visible = true;
        s.dirty = true;
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn hide(_app: &AppHandle) -> Result<(), String> {
    if let Ok(mut s) = shared_state().lock() {
        s.visible = false;
        s.dirty = true;
    }
    Ok(())
}

/// Safe zero-click showcase cycling Orbit Logo across all 7 states (macOS + Windows).
pub fn run_demo_showcase(app: &AppHandle) -> Result<(), String> {
    show(app)?;
    std::thread::spawn(move || {
        let sleep_ms = |ms: u64| std::thread::sleep(std::time::Duration::from_millis(ms));
        let active = || shared_state().lock().map(|s| s.visible).unwrap_or(false);

        set_buddy_state(BuddyState::Idle, Some("跟随鼠标待命".into()));
        show_say("桌面伙伴已启动，Orbit Logo 会平滑跟随你的鼠标");
        sleep_ms(1400);
        if !active() { return; }

        set_buddy_state(BuddyState::Listening, Some("正在听…".into()));
        show_transcript("帮我打开计算器算一下 128 × 64");
        for step in 0..16 {
            if !active() { return; }
            let lv = 0.25 + 0.65 * ((step as f64) * 0.55).sin().abs();
            set_mic_level(lv);
            sleep_ms(95);
        }
        set_mic_level(0.0);
        if !active() { return; }

        set_buddy_state(BuddyState::Thinking, Some("思考中…".into()));
        show_say("正在规划执行步骤…");
        sleep_ms(1200);
        if !active() { return; }

        set_buddy_state(BuddyState::Working, Some("飞向目标并点击（演练）".into()));
        add_ink(
            "box",
            Rect2 { x: 520.0, y: 260.0, w: 180.0, h: 48.0 },
            None,
            Some("演示目标区域".into()),
            3.5,
        );
        fly_to(610.0, 284.0, true, 0.8);
        sleep_ms(1300);
        if !active() { return; }

        add_ink(
            "step",
            Rect2 { x: 726.0, y: 396.0, w: 28.0, h: 28.0 },
            None,
            Some("1 · 指路标注".into()),
            3.0,
        );
        add_ink(
            "arrow",
            Rect2 { x: 460.0, y: 360.0, w: 0.0, h: 0.0 },
            Some(Point2 { x: 740.0, y: 410.0 }),
            Some("指路箭头".into()),
            3.0,
        );
        fly_to(740.0, 410.0, true, 0.7);
        sleep_ms(1200);
        if !active() { return; }

        set_buddy_state(BuddyState::Paused, Some("已暂停 · 你已接管".into()));
        sleep_ms(1100);
        if !active() { return; }

        set_buddy_state(BuddyState::Error, Some("演示提示：操作被拦截".into()));
        sleep_ms(1100);
        if !active() { return; }

        clear_ink();
        set_buddy_state(BuddyState::Done, Some("演练完成（未做真实点击）".into()));
        show_answer_card("7 态演示完成，支持原生多屏浮层、语音实时打断与安全门控。");
        sleep_ms(2200);
    });
    Ok(())
}

#[tauri::command]
pub fn desktop_overlay_set_disclosure(text: String) -> Result<(), String> {
    set_disclosure_text(text);
    Ok(())
}

#[tauri::command]
pub fn desktop_command_box_toggle(app: AppHandle) -> Result<(), String> {
    let _ = app.emit("orbit:desktop-command-box-toggle", serde_json::json!({}));
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flight_arcs_upward_and_lands_at_target() {
        let start = Point2 { x: 100.0, y: 300.0 };
        let end = Point2 { x: 700.0, y: 300.0 };
        let f = Flight::plan(start, end, 1.0);
        assert!(f.control.y < 300.0, "arc should lift upward (smaller Y)");
        let (mid, mid_scale) = f.pose(1.0 + f.duration * 0.5);
        assert!(mid.y < 300.0);
        assert!(mid_scale > 1.05);
        let (land, _) = f.pose(1.0 + f.duration);
        assert!((land.x - end.x).abs() < 1e-6);
        assert!((land.y - end.y).abs() < 1e-6);
        assert!(f.finished(1.0 + f.duration));
    }

    #[test]
    fn buddy_follows_cursor_smoothly_and_resets_done_state() {
        let mut s = OverlayState::default();
        s.visible = true;
        s.tip = Point2 { x: 100.0, y: 100.0 };
        let pointer = Point2 { x: 500.0, y: 400.0 };
        for i in 1..=90 {
            s.advance(pointer, (i as f64) / 60.0);
        }
        assert!((s.tip.x - 522.0).abs() < 8.0, "tip.x={}", s.tip.x);
        assert!((s.tip.y - 422.0).abs() < 8.0, "tip.y={}", s.tip.y);

        s.set_state(BuddyState::Done, Some("完成".into()), 2.0);
        assert_eq!(s.buddy_state, BuddyState::Done);
        s.advance(pointer, 6.0);
        assert_eq!(s.buddy_state, BuddyState::Idle);
    }

    #[test]
    fn confirm_countdown_pauses_while_hovered_and_enforces_settle() {
        let mut s = OverlayState::default();
        s.visible = true;
        s.confirm = Some(ConfirmPrompt {
            id: "c1".into(),
            summary: "发送消息".into(),
            total: 5.0,
            start: 10.0,
            paused_for: 0.0,
            hover_start: None,
        });
        // Anti-self-click settle window (0.5 s)
        assert!(!s.confirm.as_ref().unwrap().approve_settled(10.2));
        assert!(s.confirm.as_ref().unwrap().approve_settled(10.55));

        // Secondary display global Quartz coordinates
        s.confirm_pill_rect = Some(Rect2 { x: 2100.0, y: 100.0, w: 200.0, h: 34.0 });

        // Hover at t=12 -> stays open even at t=20
        assert!(s.advance(Point2 { x: 2150.0, y: 115.0 }, 12.0).0.is_none());
        assert!(s.advance(Point2 { x: 2150.0, y: 115.0 }, 20.0).0.is_none());
        assert!(s.confirm.is_some());

        // Move away at t=20 -> resumes remaining 3s, times out at t=23.5
        assert!(s.advance(Point2 { x: 10.0, y: 10.0 }, 20.0).0.is_none());
        assert_eq!(s.advance(Point2 { x: 10.0, y: 10.0 }, 23.5).0.as_deref(), Some("c1"));
        assert!(s.confirm.is_none());
    }

    #[test]
    fn preview_and_idle_redraw_gating() {
        let mut s = OverlayState::default();
        s.visible = true;
        s.show_buddy = false;
        let ptr = Point2 { x: 300.0, y: 300.0 };
        s.tip = Point2 { x: 322.0, y: 322.0 };
        s.last_pointer = Some(ptr);
        // First tick consumes initial dirty
        let (_, r1) = s.advance(ptr, 1.0);
        assert!(r1);
        // Second stationary tick requires zero redraw!
        let (_, r2) = s.advance(ptr, 1.016);
        assert!(!r2);

        // Preview target marks dirty & animates
        s.preview_to(Point2 { x: 500.0, y: 400.0 }, 1.05);
        assert!(s.preview_target.is_some());
        let (_, r3) = s.advance(ptr, 1.066);
        assert!(r3);
        s.cancel_preview();
        assert!(s.preview_target.is_none());
    }

    #[test]
    fn draw_color_and_secret_guard_match_freefall() {
        assert!(parse_draw_color("red").is_some());
        let (_, _, _, low_a) = parse_draw_color("#ff000010").unwrap();
        assert!(low_a >= 0x40 as f64 / 255.0 - 1e-6);
        assert!(asks_for_secret("Please enter your password here"));
        assert!(asks_for_secret("请输入你的验证码"));
        assert!(!asks_for_secret("Click the Search button"));
        assert!(!asks_for_secret("点击这里打开设置"));
    }
}
