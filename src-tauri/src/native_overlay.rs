//! Native macOS transparent desktop overlay for Orbit Desktop Companion.
//!
//! Built directly on AppKit `NSPanel` (`isOpaque = false`, `backgroundColor = clear`,
//! `level = NSScreenSaverWindowLevel`, `sharingType = None`) rather than a CEF
//! webview, rendering Orbit's own `orbit-mark.png` emblem across all 7 animated states.
//!
//! Clicks pass completely through the overlay except over interactive pills
//! (Confirm Allow/Cancel, Stop button, and the compact bottom-center dock).

use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

#[cfg(target_os = "macos")]
use tauri::{AppHandle, Emitter, Manager};

pub const OVERLAY_ACTION_EVENT: &str = "orbit:desktop-overlay-action";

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
    Guide,
    DryRun,
}

impl DesktopMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::Drive => "操控",
            Self::Guide => "指路",
            Self::DryRun => "演练",
        }
    }

    pub fn next(self) -> Self {
        match self {
            Self::Drive => Self::Guide,
            Self::Guide => Self::DryRun,
            Self::DryRun => Self::Drive,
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
}

#[derive(Clone, Debug)]
pub struct InkMark {
    pub shape: String, // "box" | "circle" | "arrow" | "label"
    pub rect: Rect2,
    pub end: Option<Point2>,
    pub text: Option<String>,
    pub until: f64,
    pub fade: f64,
}

impl InkMark {
    pub fn opacity(&self, now: f64) -> f64 {
        if self.fade <= 0.0 {
            return if now < self.until { 1.0 } else { 0.0 };
        }
        ((self.until - now) / self.fade).clamp(0.0, 1.0)
    }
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
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayPrefsPatch {
    pub show_buddy: Option<bool>,
    pub follow_pointer: Option<bool>,
    pub cursor_speed: Option<f64>,
    pub drawing_enabled: Option<bool>,
    pub let_model_see_overlay: Option<bool>,
    pub takeover_tolerance_px: Option<f64>,
}

#[derive(Clone, Copy, Debug)]
pub struct Hitbox {
    pub rect: Rect2,
    pub action: OverlayAction,
}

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
    pub takeover_tolerance_px: f64,
    pub last_pointer: Option<Point2>,
    pub agent_move_grace_until: f64,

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
    pub burst_start: Option<f64>,
    pub error_start: Option<f64>,
    pub state_reset_at: Option<f64>,
    pub last_state_change: f64,
    pub last_advance: f64,
    pub time: f64,

    // Rich UI elements
    pub bubble: Option<Bubble>,
    pub confirm: Option<ConfirmPrompt>,
    pub ink: Vec<InkMark>,
    pub hitboxes: Vec<Hitbox>,
    pub confirm_pill_rect: Option<Rect2>,
    pub hovered_action: Option<OverlayAction>,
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
            takeover_tolerance_px: 70.0,
            last_pointer: None,
            agent_move_grace_until: 0.0,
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
            burst_start: None,
            error_start: None,
            state_reset_at: None,
            last_state_change: 0.0,
            last_advance: 0.0,
            time: 0.0,
            bubble: None,
            confirm: None,
            ink: Vec::new(),
            hitboxes: Vec::new(),
            confirm_pill_rect: None,
            hovered_action: None,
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
        }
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
    }

    /// Advance 60Hz overlay physics. Returns `(timed_out_confirm_id, takeover_triggered)`.
    pub fn advance(&mut self, pointer: Point2, now: f64) -> (Option<String>, bool) {
        let dt = if self.last_advance == 0.0 {
            1.0 / 60.0
        } else {
            (now - self.last_advance).clamp(0.001, 0.05)
        };
        self.last_advance = now;
        self.time = now;

        // Detect human pointer takeover during Drive/DryRun execution
        let mut takeover = false;
        if let Some(prev) = self.last_pointer {
            let moved = (pointer.x - prev.x).hypot(pointer.y - prev.y);
            if self.takeover_tolerance_px > 0.0
                && self.buddy_state == BuddyState::Working
                && self.mode != DesktopMode::Guide
                && now > self.agent_move_grace_until
                && moved >= self.takeover_tolerance_px
            {
                takeover = true;
            }
        }
        self.last_pointer = Some(pointer);

        // Smooth mic level (40ms attack / 180ms release)
        let tau = if self.raw_mic_level > self.mic_level { 0.04 } else { 0.18 };
        self.mic_level += (self.raw_mic_level - self.mic_level) * (1.0 - (-dt / tau).exp());
        if self.mic_level < 0.002 {
            self.mic_level = 0.0;
        }

        // Flight or spring pointer follow
        if let Some(flight) = self.flight {
            let (pt, sc) = flight.pose(now);
            self.tip = pt;
            self.scale = sc;
            self.trail = flight.trail(now);
            self.velocity = Point2::default();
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
            // Critically-damped spring toward pointer + rest offset (+22, +22)
            let target = Point2 {
                x: pointer.x + 22.0,
                y: pointer.y + 22.0,
            };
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
        }

        // Idle breathing (starts 1.5s after last state change)
        if self.flight.is_none() && now - self.last_state_change > 1.5 {
            self.breath = (1.0 - (2.0 * std::f64::consts::PI * (now - self.last_state_change - 1.5) / 3.2).cos()) * 0.5;
        } else {
            self.breath = 0.0;
        }

        // Error shake: 3 cycles, 6pt, 0.4s
        if let Some(err_t) = self.error_start {
            let elapsed = now - err_t;
            if elapsed < 0.4 {
                self.shake = 6.0 * ((elapsed / 0.4) * 3.0 * 2.0 * std::f64::consts::PI).sin() * (1.0 - elapsed / 0.4);
            } else {
                self.shake = 0.0;
            }
        } else {
            self.shake = 0.0;
        }

        // Auto reset Done / Error back to Listening (if mic open) or Idle
        if let Some(reset_t) = self.state_reset_at {
            if now >= reset_t {
                self.state_reset_at = None;
                let next = if self.mic_open { BuddyState::Listening } else { BuddyState::Idle };
                self.set_state(next, None, now);
            }
        }

        if let Some(bubble) = &self.bubble {
            if bubble.expired(now) {
                self.bubble = None;
            }
        }

        // Hover pauses confirm countdown
        let mut timed_out_confirm = None;
        if let Some(confirm) = &mut self.confirm {
            let hovering = self
                .confirm_pill_rect
                .map(|r| r.contains(pointer))
                .unwrap_or(false);
            match (hovering, confirm.hover_start) {
                (true, None) => confirm.hover_start = Some(now),
                (false, Some(start)) => {
                    confirm.paused_for += (now - start).max(0.0);
                    confirm.hover_start = None;
                }
                _ => {}
            }
            if confirm.remaining(now) <= 0.0 {
                timed_out_confirm = Some(confirm.id.clone());
                self.confirm = None;
            }
        }

        self.ink.retain(|mark| mark.until > now);
        if let Some(h) = self.hold_until {
            if now >= h {
                self.hold_until = None;
            }
        }
        if let Some((_, t)) = self.ripple {
            if now - t > 0.6 {
                self.ripple = None;
            }
        }
        if let Some(t) = self.burst_start {
            if now - t > 0.7 {
                self.burst_start = None;
            }
        }

        (timed_out_confirm, takeover)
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

#[cfg(target_os = "macos")]
fn dispatch_action(action: OverlayAction, app: Option<&AppHandle>) {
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

#[cfg(target_os = "macos")]
pub fn minimize_main_window(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.minimize();
    }
}

#[cfg(target_os = "macos")]
pub fn restore_main_window(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

// ============================================================================
// Public high-level API (called by desktop_agent + Tauri commands)
// ============================================================================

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
        if let Some(v) = patch.takeover_tolerance_px { s.takeover_tolerance_px = v.max(0.0); }
    }
}

pub fn note_agent_pointer_move() {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.agent_move_grace_until = now + 0.55;
    }
}

pub fn set_buddy_state(state: BuddyState, label: Option<String>) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.set_state(state, label, now);
    }
}

pub fn set_mic_level(level: f64) {
    if let Ok(mut s) = shared_state().lock() {
        s.raw_mic_level = level.clamp(0.0, 1.0);
    }
}

pub fn set_mic_status(mic_open: bool, live_mode: bool) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.mic_open = mic_open;
        s.live_mode = live_mode;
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
    }
}

pub fn show_transcript(text: impl Into<String>) {
    let now = now_secs();
    let text = text.into();
    if let Ok(mut s) = shared_state().lock() {
        if text.trim().is_empty() {
            if matches!(s.bubble.as_ref().map(|b| b.style), Some(BubbleStyle::Transcript)) {
                s.bubble = None;
            }
        } else {
            s.bubble = Some(Bubble {
                text,
                style: BubbleStyle::Transcript,
                start: now,
            });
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
    }
}

pub fn fly_to(x: f64, y: f64, ripple: bool, hold_seconds: f64) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.fly_to(Point2 { x, y }, ripple, hold_seconds, now);
    }
}

pub fn click_ripple(x: f64, y: f64) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.ripple = Some((Point2 { x, y }, now));
    }
}

pub fn add_ink(shape: impl Into<String>, rect: Rect2, end: Option<Point2>, text: Option<String>, duration_secs: f64) {
    let now = now_secs();
    if let Ok(mut s) = shared_state().lock() {
        s.ink.push(InkMark {
            shape: shape.into(),
            rect,
            end,
            text,
            until: now + duration_secs.max(1.0),
            fade: 0.8,
        });
    }
}

pub fn clear_ink() {
    if let Ok(mut s) = shared_state().lock() {
        s.ink.clear();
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
    }
}

pub fn clear_confirm() {
    if let Ok(mut s) = shared_state().lock() {
        s.confirm = None;
        s.confirm_pill_rect = None;
    }
}

// ============================================================================
// macOS Native NSPanel Implementation (Zero CEF, 100% True Transparency)
// ============================================================================

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSBackingStoreType, NSBezierPath, NSColor, NSCompositingOperation,
        NSEvent, NSFont, NSFontAttributeName, NSForegroundColorAttributeName, NSGraphicsContext,
        NSImage, NSPanel, NSScreen, NSStringDrawing, NSView, NSWindowCollectionBehavior,
        NSWindowSharingType, NSWindowStyleMask,
    };
    use objc2_foundation::{
        NSAttributedStringKey, NSData, NSDictionary, NSPoint, NSRect, NSSize, NSString, NSZeroRect,
    };
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicBool, Ordering};

    const ORBIT_LOGO_PNG: &[u8] = include_bytes!("../../public/orbit-mark.png");

    struct OverlayViewIvars {
        app: AppHandle,
        origin_x: f64,
        origin_y: f64,
        logo: Option<Retained<NSImage>>,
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
                let loc = event.locationInWindow();
                let local = self.convertPoint_fromView(loc, None);
                let pt = Point2 { x: local.x, y: local.y };
                let hit = shared_state().lock().ok().and_then(|s| {
                    s.hitboxes
                        .iter()
                        .rev()
                        .find(|hb| hb.rect.contains(pt))
                        .map(|hb| hb.action)
                });
                if let Some(action) = hit {
                    dispatch_action(action, Some(&self.ivars().app));
                }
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
        ) -> Retained<Self> {
            let data = NSData::with_bytes(ORBIT_LOGO_PNG);
            let logo = NSImage::initWithData(NSImage::alloc(), &data);
            let this = mtm.alloc().set_ivars(OverlayViewIvars {
                app,
                origin_x,
                origin_y,
                logo,
            });
            unsafe { msg_send![super(this), initWithFrame: frame] }
        }

        fn paint(&self) {
            let bounds = self.bounds();
            let view_w = bounds.size.width;
            let view_h = bounds.size.height;
            let ox = self.ivars().origin_x;
            let oy = self.ivars().origin_y;

            let Ok(mut state) = shared_state().lock() else {
                return;
            };
            if !state.visible {
                return;
            }

            // Clear entire view to transparent
            NSColor::clearColor().setFill();
            NSBezierPath::fillRect(bounds);

            let mut hitboxes: Vec<Hitbox> = Vec::new();
            let mut confirm_rect: Option<Rect2> = None;

            let to_local = |p: Point2| Point2 {
                x: p.x - ox,
                y: p.y - oy,
            };

            // 1. Guide ink shapes
            if state.drawing_enabled {
            for mark in &state.ink {
                let alpha = mark.opacity(state.time);
                if alpha <= 0.01 {
                    continue;
                }
                let r = Rect2 {
                    x: mark.rect.x - ox,
                    y: mark.rect.y - oy,
                    w: mark.rect.w,
                    h: mark.rect.h,
                };
                let stroke = rgba(0.388, 0.400, 0.945, alpha);
                let fill = rgba(0.388, 0.400, 0.945, 0.14 * alpha);
                match mark.shape.as_str() {
                    "circle" => {
                        let path = NSBezierPath::bezierPathWithOvalInRect(nsrect(r));
                        fill.setFill();
                        path.fill();
                        path.setLineWidth(3.0);
                        stroke.setStroke();
                        path.stroke();
                    }
                    "arrow" => {
                        if let Some(end_global) = mark.end {
                            let a = Point2 { x: r.x, y: r.y };
                            let b = to_local(end_global);
                            draw_arrow(a, b, &stroke);
                        }
                    }
                    _ => {
                        let path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                            nsrect(r.inset(-3.0, -3.0)),
                            8.0,
                            8.0,
                        );
                        fill.setFill();
                        path.fill();
                        path.setLineWidth(2.5);
                        stroke.setStroke();
                        path.stroke();
                    }
                }
                if let Some(txt) = &mark.text {
                    if !txt.trim().is_empty() {
                        let font = NSFont::boldSystemFontOfSize(12.0);
                        let sz = measure_text(txt, &font);
                        let pw = sz.width + 18.0;
                        let ph = 24.0;
                        let px = (r.x + r.w * 0.5 - pw * 0.5).clamp(10.0, (view_w - pw - 10.0).max(10.0));
                        let py = if r.y + r.h + 8.0 + ph < view_h {
                            r.y + r.h + 8.0
                        } else {
                            (r.y - ph - 8.0).max(10.0)
                        };
                        let box_r = Rect2 { x: px, y: py, w: pw, h: ph };
                        let pill = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(box_r), ph * 0.5, ph * 0.5);
                        rgba(0.310, 0.275, 0.898, 0.94 * alpha).setFill();
                        pill.fill();
                        draw_text_at(txt, Point2 { x: px + 9.0, y: py + 4.0 }, &font, &rgba(1.0, 1.0, 1.0, alpha));
                    }
                }
            }
            }

            // 2. Flight trail dots
            if state.show_buddy {
            for &(pt, diameter, alpha) in &state.trail {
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

            // 3. Click ripple ring
            if let Some((pt, start)) = state.ripple {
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
            } // end show_buddy (trail + ripple)

            // 4. Orbit Logo Buddy (38x38 pt emblem following cursor / flying to target)
            let local_tip = to_local(state.tip);
            let center = Point2 {
                x: (local_tip.x + state.shake).clamp(26.0, (view_w - 26.0).max(26.0)),
                y: (local_tip.y - 2.0 * state.breath).clamp(26.0, (view_h - 68.0).max(26.0)),
            };
            let base_size = 38.0 * state.scale * (1.0 + 0.035 * state.breath);
            let half = base_size * 0.5;
            let (accent_r, accent_g, accent_b) = state_accent_rgb(state.buddy_state);

            if state.show_buddy {

            // Listening voice-reactive concentric rings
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

            // Done emerald burst ring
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

            // Soft colored outer glow
            let glow_r = half + if state.buddy_state == BuddyState::Working { 8.0 } else { 5.0 };
            let glow = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                x: center.x - glow_r,
                y: center.y - glow_r,
                w: glow_r * 2.0,
                h: glow_r * 2.0,
            }));
            rgba(accent_r, accent_g, accent_b, 0.24).setFill();
            glow.fill();

            // Crisp dark backing + Orbit native mark clipped cleanly to circle
            let logo_rect = Rect2 {
                x: center.x - half,
                y: center.y - half,
                w: base_size,
                h: base_size,
            };
            let logo_circle = NSBezierPath::bezierPathWithOvalInRect(nsrect(logo_rect));
            NSGraphicsContext::saveGraphicsState_class();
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
            // Thinking diagonal shimmer sweep across Orbit Logo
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
            // State tint wash for Paused / Error
            if matches!(state.buddy_state, BuddyState::Paused | BuddyState::Waiting) {
                rgba(0.961, 0.620, 0.043, 0.22).setFill();
                logo_circle.fill();
            } else if state.buddy_state == BuddyState::Error {
                rgba(0.937, 0.267, 0.267, 0.24).setFill();
                logo_circle.fill();
            }
            NSGraphicsContext::restoreGraphicsState_class();

            // White crisp outer rim
            logo_circle.setLineWidth(1.8);
            rgba(1.0, 1.0, 1.0, 0.92).setStroke();
            logo_circle.stroke();

            // Corner state badge for Paused / Waiting / Error / Done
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
            } // end show_buddy (logo)

            // 5. Speech Bubble (transcript or Orbit reply) right beside Orbit Logo
            if let Some(bubble) = &state.bubble {
                let alpha = bubble.opacity(state.time);
                if alpha > 0.02 {
                    let font = NSFont::systemFontOfSize(12.5);
                    let display = if bubble.style == BubbleStyle::Transcript && (state.time % 1.0) < 0.5 {
                        format!("{} ▏", bubble.text)
                    } else {
                        bubble.text.clone()
                    };
                    let max_w = 240.0;
                    let measured = measure_text(&display, &font);
                    let bw = (measured.width + 22.0).clamp(64.0, max_w);
                    let lines = (measured.width / (max_w - 22.0)).ceil().clamp(1.0, 4.0);
                    let bh = (lines * 18.0 + 16.0).max(32.0);
                    let flip = center.x + half + 14.0 + bw > view_w - 12.0;
                    let bx = if flip {
                        (center.x - half - 12.0 - bw).max(12.0)
                    } else {
                        center.x + half + 12.0
                    };
                    let by = (center.y - bh * 0.5).clamp(12.0, (view_h - bh - 56.0).max(12.0));
                    let br = Rect2 { x: bx, y: by, w: bw, h: bh };
                    let path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(br), 13.0, 13.0);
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
                    draw_text_in_rect(&display, br.inset(11.0, 7.0), &font, &text_color);
                }
            }

            // 6. ConfirmPill or LabelPill centered right below Orbit Logo
            let pill_y = (center.y + half + 10.0).min(view_h - 86.0);
            if let Some(confirm) = &state.confirm {
                let rem = confirm.remaining(state.time).ceil() as i32;
                let font = NSFont::boldSystemFontOfSize(12.0);
                let summary_str = format!("{} ({}s)", truncate_chars(&confirm.summary, 20), rem.max(0));
                let sz = measure_text(&summary_str, &font);
                let cancel_w = 46.0;
                let ok_w = 46.0;
                let pw = 24.0 + sz.width + 16.0 + cancel_w + 8.0 + ok_w + 14.0;
                let ph = 34.0;
                let px = (center.x - pw * 0.5).clamp(12.0, (view_w - pw - 12.0).max(12.0));
                let pr = Rect2 { x: px, y: pill_y, w: pw, h: ph };
                confirm_rect = Some(pr);

                let bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(pr), ph * 0.5, ph * 0.5);
                rgba(0.067, 0.094, 0.153, 0.95).setFill();
                bg.fill();
                bg.setLineWidth(1.2);
                rgba(0.961, 0.620, 0.043, 0.85).setStroke();
                bg.stroke();

                // Amber indicator dot
                let dot = NSBezierPath::bezierPathWithOvalInRect(nsrect(Rect2 {
                    x: px + 10.0,
                    y: pill_y + 13.0,
                    w: 8.0,
                    h: 8.0,
                }));
                rgba(0.961, 0.620, 0.043, 1.0).setFill();
                dot.fill();

                draw_text_at(&summary_str, Point2 { x: px + 24.0, y: pill_y + 9.0 }, &font, &rgba(1.0, 1.0, 1.0, 0.96));

                // Cancel button
                let cancel_x = px + 24.0 + sz.width + 12.0;
                let cancel_r = Rect2 { x: cancel_x, y: pill_y + 5.0, w: cancel_w, h: 24.0 };
                let cancel_hovered = state.hovered_action == Some(OverlayAction::ConfirmCancel);
                let cancel_path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(cancel_r), 12.0, 12.0);
                rgba(1.0, 1.0, 1.0, if cancel_hovered { 0.22 } else { 0.12 }).setFill();
                cancel_path.fill();
                draw_text_at("取消", Point2 { x: cancel_x + 11.0, y: pill_y + 9.0 }, &font, &rgba(1.0, 1.0, 1.0, 0.92));
                hitboxes.push(Hitbox { rect: cancel_r, action: OverlayAction::ConfirmCancel });

                // Approve button
                let ok_x = cancel_x + cancel_w + 8.0;
                let ok_r = Rect2 { x: ok_x, y: pill_y + 5.0, w: ok_w, h: 24.0 };
                let ok_hovered = state.hovered_action == Some(OverlayAction::ConfirmApprove);
                let ok_path = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(ok_r), 12.0, 12.0);
                rgba(0.063, 0.725, 0.506, if ok_hovered { 1.0 } else { 0.88 }).setFill();
                ok_path.fill();
                draw_text_at("允许", Point2 { x: ok_x + 11.0, y: pill_y + 9.0 }, &font, &rgba(1.0, 1.0, 1.0, 1.0));
                hitboxes.push(Hitbox { rect: ok_r, action: OverlayAction::ConfirmApprove });
            } else if state.buddy_state != BuddyState::Idle && !state.label.is_empty() {
                let font = NSFont::boldSystemFontOfSize(11.5);
                let text = truncate_chars(&state.label, 24);
                let sz = measure_text(&text, &font);
                let pw = 22.0 + sz.width + 28.0;
                let ph = 26.0;
                let px = (center.x - pw * 0.5).clamp(12.0, (view_w - pw - 12.0).max(12.0));
                let pr = Rect2 { x: px, y: pill_y, w: pw, h: ph };

                let bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(pr), ph * 0.5, ph * 0.5);
                rgba(0.067, 0.094, 0.153, 0.90).setFill();
                bg.fill();
                bg.setLineWidth(1.0);
                rgba(1.0, 1.0, 1.0, 0.14).setStroke();
                bg.stroke();

                // State dot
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

                draw_text_at(&text, Point2 { x: px + 20.0, y: pill_y + 5.5 }, &font, &rgba(1.0, 1.0, 1.0, 0.94));

                // Clickable stop square button
                let stop_r = Rect2 { x: px + pw - 22.0, y: pill_y + 4.0, w: 18.0, h: 18.0 };
                let stop_hovered = state.hovered_action == Some(OverlayAction::Stop);
                let stop_bg = NSBezierPath::bezierPathWithOvalInRect(nsrect(stop_r));
                rgba(1.0, 1.0, 1.0, if stop_hovered { 0.28 } else { 0.14 }).setFill();
                stop_bg.fill();
                let sq = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(
                    nsrect(Rect2 { x: stop_r.x + 5.5, y: stop_r.y + 5.5, w: 7.0, h: 7.0 }),
                    1.5,
                    1.5,
                );
                rgba(1.0, 1.0, 1.0, 0.95).setFill();
                sq.fill();
                hitboxes.push(Hitbox { rect: stop_r, action: OverlayAction::Stop });
            }

            // 7. Compact Bottom-Center Control Dock (toggle mic / mode / Return to Orbit)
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

            let dock_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(dock_r), dock_h * 0.5, dock_h * 0.5);
            rgba(0.055, 0.075, 0.125, 0.88).setFill();
            dock_bg.fill();
            dock_bg.setLineWidth(1.0);
            rgba(1.0, 1.0, 1.0, 0.16).setStroke();
            dock_bg.stroke();

            // Mini Orbit mark inside dock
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

            // Mic toggle pill
            let mic_r = Rect2 { x: dock_x + 34.0, y: dock_y + 5.0, w: mic_w, h: 26.0 };
            let mic_hovered = state.hovered_action == Some(OverlayAction::ToggleMic);
            let mic_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(mic_r), 13.0, 13.0);
            if state.mic_open {
                rgba(0.388, 0.400, 0.945, if mic_hovered { 0.96 } else { 0.82 }).setFill();
            } else {
                rgba(1.0, 1.0, 1.0, if mic_hovered { 0.20 } else { 0.10 }).setFill();
            }
            mic_bg.fill();
            draw_text_at(mic_txt, Point2 { x: mic_r.x + 10.0, y: mic_r.y + 5.5 }, &dock_font, &rgba(1.0, 1.0, 1.0, 0.96));
            hitboxes.push(Hitbox { rect: mic_r, action: OverlayAction::ToggleMic });

            // Mode cycle pill
            let mode_r = Rect2 { x: mic_r.x + mic_w + 6.0, y: dock_y + 5.0, w: mode_w, h: 26.0 };
            let mode_hovered = state.hovered_action == Some(OverlayAction::CycleMode);
            let mode_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(mode_r), 13.0, 13.0);
            rgba(1.0, 1.0, 1.0, if mode_hovered { 0.22 } else { 0.10 }).setFill();
            mode_bg.fill();
            draw_text_at(&mode_txt, Point2 { x: mode_r.x + 9.0, y: mode_r.y + 5.5 }, &dock_font, &rgba(0.88, 0.92, 0.98, 0.94));
            hitboxes.push(Hitbox { rect: mode_r, action: OverlayAction::CycleMode });

            // Return to Orbit pill
            let back_r = Rect2 { x: mode_r.x + mode_w + 6.0, y: dock_y + 5.0, w: back_w, h: 26.0 };
            let back_hovered = state.hovered_action == Some(OverlayAction::ReturnToOrbit);
            let back_bg = NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(nsrect(back_r), 13.0, 13.0);
            rgba(1.0, 1.0, 1.0, if back_hovered { 0.26 } else { 0.14 }).setFill();
            back_bg.fill();
            draw_text_at(back_txt, Point2 { x: back_r.x + 10.0, y: back_r.y + 5.5 }, &dock_font, &rgba(1.0, 1.0, 1.0, 0.96));
            hitboxes.push(Hitbox { rect: back_r, action: OverlayAction::ReturnToOrbit });

            state.hitboxes = hitboxes;
            state.confirm_pill_rect = confirm_rect;
        }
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
                (0.388, 0.400, 0.945) // Orbit indigo
            }
            BuddyState::Paused | BuddyState::Waiting => (0.961, 0.620, 0.043), // Amber
            BuddyState::Error => (0.937, 0.267, 0.267),                        // Crimson
            BuddyState::Done => (0.063, 0.725, 0.506),                         // Emerald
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

    fn draw_arrow(a: Point2, b: Point2, color: &NSColor) {
        let angle = (b.y - a.y).atan2(b.x - a.x);
        let head = 14.0;
        let line = NSBezierPath::bezierPath();
        line.setLineWidth(3.0);
        line.moveToPoint(NSPoint::new(a.x, a.y));
        line.lineToPoint(NSPoint::new(
            b.x - angle.cos() * head * 0.6,
            b.y - angle.sin() * head * 0.6,
        ));
        color.setStroke();
        line.stroke();

        let tip = NSBezierPath::bezierPath();
        tip.moveToPoint(NSPoint::new(b.x, b.y));
        tip.lineToPoint(NSPoint::new(
            b.x - (angle - std::f64::consts::PI / 7.0).cos() * head,
            b.y - (angle - std::f64::consts::PI / 7.0).sin() * head,
        ));
        tip.lineToPoint(NSPoint::new(
            b.x - (angle + std::f64::consts::PI / 7.0).cos() * head,
            b.y - (angle + std::f64::consts::PI / 7.0).sin() * head,
        ));
        tip.closePath();
        color.setFill();
        tip.fill();
    }

    fn text_attrs(font: &NSFont, color: &NSColor) -> Retained<NSDictionary<NSAttributedStringKey, AnyObject>> {
        let keys: [&NSAttributedStringKey; 2] = unsafe { [NSFontAttributeName, NSForegroundColorAttributeName] };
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
        unsafe {
            s.drawInRect_withAttributes(nsrect(rect), Some(&attrs));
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

    /// Main-thread-owned panel & view holder.
    struct NativePanelSlot {
        panel: Retained<NSPanel>,
        view: Retained<OrbitOverlayView>,
        screen_x: f64,
        screen_y: f64,
        screen_h: f64,
        primary_h: f64,
        ignoring_mouse: bool,
    }

    thread_local! {
        static PANEL: RefCell<Option<NativePanelSlot>> = const { RefCell::new(None) };
    }

    static TICKER_RUNNING: AtomicBool = AtomicBool::new(false);

    /// Convert AppKit bottom-left global mouse coords to Quartz top-left global coords.
    fn global_pointer_top_left(primary_h: f64) -> Point2 {
        let pt = NSEvent::mouseLocation();
        Point2 {
            x: pt.x,
            y: primary_h - pt.y,
        }
    }

    fn ensure_panel(mtm: MainThreadMarker, app: &AppHandle) {
        PANEL.with(|cell| {
            let mut slot = cell.borrow_mut();
            if slot.is_some() {
                return;
            }
            let screens = NSScreen::screens(mtm);
            let primary_h = screens
                .firstObject()
                .map(|s| s.frame().size.height)
                .unwrap_or(900.0);
            let screen = NSScreen::mainScreen(mtm).or_else(|| screens.firstObject());
            let frame = screen
                .map(|s| s.frame())
                .unwrap_or_else(|| NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(1440.0, 900.0)));

            let top_left_x = frame.origin.x;
            let top_left_y = primary_h - (frame.origin.y + frame.size.height);

            let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
            let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
                mtm.alloc(),
                frame,
                style,
                NSBackingStoreType::Buffered,
                false,
            );
            panel.setFloatingPanel(true);
            panel.setBecomesKeyOnlyIfNeeded(true);
            panel.setLevel(1000); // NSScreenSaverWindowLevel
            panel.setOpaque(false);
            panel.setBackgroundColor(Some(&NSColor::clearColor()));
            panel.setHasShadow(false);
            panel.setIgnoresMouseEvents(true);
            panel.setHidesOnDeactivate(false);
            panel.setSharingType(NSWindowSharingType::None);
            panel.setCollectionBehavior(
                NSWindowCollectionBehavior::CanJoinAllSpaces
                    | NSWindowCollectionBehavior::Stationary
                    | NSWindowCollectionBehavior::FullScreenAuxiliary
                    | NSWindowCollectionBehavior::IgnoresCycle,
            );
            unsafe { panel.setReleasedWhenClosed(false) };

            let content_rect = NSRect::new(NSPoint::new(0.0, 0.0), frame.size);
            let view = OrbitOverlayView::new(
                mtm,
                content_rect,
                app.clone(),
                top_left_x,
                top_left_y,
            );
            panel.setContentView(Some(&view));
            panel.setFrame_display(frame, false);

            // Seed initial tip near cursor so first paint never jumps from (0,0)
            let ptr = global_pointer_top_left(primary_h);
            if let Ok(mut s) = shared_state().lock() {
                s.tip = Point2 { x: ptr.x + 22.0, y: ptr.y + 22.0 };
                s.velocity = Point2::default();
            }

            *slot = Some(NativePanelSlot {
                panel,
                view,
                screen_x: top_left_x,
                screen_y: top_left_y,
                screen_h: frame.size.height,
                primary_h,
                ignoring_mouse: true,
            });
        });
    }

    fn step_on_main(app: &AppHandle) {
        let Some(_mtm) = MainThreadMarker::new() else {
            return;
        };
        PANEL.with(|cell| {
            let mut borrow = cell.borrow_mut();
            let Some(slot) = borrow.as_mut() else {
                return;
            };
            let ptr = global_pointer_top_left(slot.primary_h);
            let local_ptr = Point2 {
                x: ptr.x - slot.screen_x,
                y: ptr.y - slot.screen_y,
            };
            let now = now_secs();
            let (visible, over_any, timed_out, takeover, see_overlay) = {
                let Ok(mut state) = shared_state().lock() else {
                    return;
                };
                if !state.visible {
                    (false, false, None, false, false)
                } else {
                    let (timed_out, takeover) = state.advance(ptr, now);
                    let hovered = state
                        .hitboxes
                        .iter()
                        .rev()
                        .find(|hb| hb.rect.contains(local_ptr))
                        .map(|hb| hb.action);
                    state.hovered_action = hovered;
                    (true, hovered.is_some(), timed_out, takeover, state.let_model_see_overlay)
                }
            };

            if !visible {
                slot.panel.orderOut(None);
                return;
            }

            let want_sharing = if see_overlay {
                NSWindowSharingType::ReadOnly
            } else {
                NSWindowSharingType::None
            };
            if slot.panel.sharingType() != want_sharing {
                slot.panel.setSharingType(want_sharing);
            }

            let want_ignore = !over_any;
            if slot.ignoring_mouse != want_ignore {
                slot.panel.setIgnoresMouseEvents(want_ignore);
                slot.ignoring_mouse = want_ignore;
            }

            let _ = slot.screen_h;
            slot.view.setNeedsDisplay(true);

            if timed_out.is_some() {
                dispatch_action(OverlayAction::ConfirmCancel, Some(app));
            } else if takeover {
                dispatch_action(OverlayAction::TakeoverPause, Some(app));
            }
        });
    }

    fn ensure_ticker(app: &AppHandle) {
        if TICKER_RUNNING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let app = app.clone();
        std::thread::Builder::new()
            .name("orbit-native-overlay-60hz".into())
            .spawn(move || {
                while TICKER_RUNNING.load(Ordering::SeqCst) {
                    let is_visible = shared_state()
                        .lock()
                        .map(|s| s.visible)
                        .unwrap_or(false);
                    if !is_visible {
                        let app_hide = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            step_on_main(&app_hide);
                        });
                        TICKER_RUNNING.store(false, Ordering::SeqCst);
                        break;
                    }
                    let app_tick = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        step_on_main(&app_tick);
                    });
                    std::thread::sleep(std::time::Duration::from_millis(16));
                }
            })
            .ok();
    }

    pub fn show(app: &AppHandle) -> Result<(), String> {
        if let Ok(mut s) = shared_state().lock() {
            s.visible = true;
            s.last_advance = now_secs();
        }
        let app_clone = app.clone();
        app.run_on_main_thread(move || {
            if let Some(mtm) = MainThreadMarker::new() {
                ensure_panel(mtm, &app_clone);
                PANEL.with(|cell| {
                    if let Some(slot) = cell.borrow().as_ref() {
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
            s.bubble = None;
            s.ink.clear();
            s.hitboxes.clear();
            s.hovered_action = None;
        }
        let _ = app.run_on_main_thread(|| {
            PANEL.with(|cell| {
                if let Some(slot) = cell.borrow_mut().as_mut() {
                    slot.panel.setIgnoresMouseEvents(true);
                    slot.ignoring_mouse = true;
                    slot.panel.orderOut(None);
                }
            });
        });
        Ok(())
    }

    /// Safe zero-click showcase cycling Orbit Logo across all 7 states.
    pub fn run_demo_showcase(app: &AppHandle) -> Result<(), String> {
        show(app)?;
        let app = app.clone();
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
            add_ink("box", Rect2 { x: 520.0, y: 260.0, w: 180.0, h: 48.0 }, None, Some("演示目标区域".into()), 3.5);
            fly_to(610.0, 284.0, true, 0.8);
            sleep_ms(1300);
            if !active() { return; }

            add_ink("arrow", Rect2 { x: 460.0, y: 360.0, w: 0.0, h: 0.0 }, Some(Point2 { x: 740.0, y: 410.0 }), Some("指路箭头".into()), 3.0);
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
            show_say("7 态演示完成，你可以随时说话操控电脑！");
            sleep_ms(2200);
            let _ = app;
        });
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub use macos::{hide, run_demo_showcase, show};

#[cfg(not(target_os = "macos"))]
pub fn show(_app: &tauri::AppHandle) -> Result<(), String> {
    if let Ok(mut s) = shared_state().lock() {
        s.visible = true;
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub fn hide(_app: &tauri::AppHandle) -> Result<(), String> {
    if let Ok(mut s) = shared_state().lock() {
        s.visible = false;
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub fn run_demo_showcase(_app: &tauri::AppHandle) -> Result<(), String> {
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
    fn confirm_countdown_pauses_while_hovered_and_times_out_safely() {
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
        s.confirm_pill_rect = Some(Rect2 { x: 100.0, y: 100.0, w: 200.0, h: 34.0 });

        // Hover at t=12 -> stays open even at t=20
        assert!(s.advance(Point2 { x: 150.0, y: 115.0 }, 12.0).0.is_none());
        assert!(s.advance(Point2 { x: 150.0, y: 115.0 }, 20.0).0.is_none());
        assert!(s.confirm.is_some());

        // Move away at t=20 -> resumes remaining 3s, times out at t=23.5
        assert!(s.advance(Point2 { x: 10.0, y: 10.0 }, 20.0).0.is_none());
        assert_eq!(s.advance(Point2 { x: 10.0, y: 10.0 }, 23.5).0.as_deref(), Some("c1"));
        assert!(s.confirm.is_none());
    }
}
