//! Companion overlay: the transparent, always-on-top, click-through window the
//! desktop agent draws its intent on — a ring around the target it is about to
//! touch, a confirmation pill, a line of caption.
//!
//! It owns nothing but geometry and window state. The main window owns the
//! voice call, the Pi session and the companion's state; the overlay webview
//! only renders what it is told (`orbit:companion-state`) and reports what the
//! user did (`orbit:companion-action`). Like the quick composer, the window is
//! created on first use: people who never talk to their Mac never pay for it.
//!
//! # Never the frontmost app
//!
//! The driven app must stay in front — `ax.rs` refuses to act on anything
//! else, and the CUA driver delivers in the background to the frontmost
//! process. So this window can never become key. tao's `NSWindow` subclass
//! answers `canBecomeKeyWindow` from its `focusable` flag, and Tauri's
//! `show()` goes through `makeKeyAndOrderFront`; with `focusable(false)` that
//! call orders the window front without taking key or activating Orbit.
//! Click-through is the default and is lifted only while the pointer is over
//! the pill, so the pill is clickable and everything else passes through.
//!
//! Freefall's `OverlayPanel` (`.nonactivatingPanel`, `level = .screenSaver`,
//! `ignoresMouseEvents` toggled over the pill) is the reference; this is the
//! same shape expressed in Tauri.

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

pub const COMPANION_LABEL: &str = "companion";
/// Main → overlay: the full companion state to render. Sent from the main window's
/// TypeScript (`features/companion/controller.ts`); kept here as the wire's name.
#[allow(dead_code)]
pub const COMPANION_STATE_EVENT: &str = "orbit:companion-state";
/// Overlay → main: what the user did (pill click, mode switch, stop).
#[allow(dead_code)]
pub const COMPANION_ACTION_EVENT: &str = "orbit:companion-action";

/// How often the pointer is checked against the pill while one is shown.
const POLL_MS: u64 = 50;

/// A rectangle in screen points (the driver reports element frames and window
/// bounds in that space) or, for the pill, in window-local logical points.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    /// Inclusive on the top-left edge, exclusive on the bottom-right, so two
    /// adjacent rects never both contain the shared edge. An empty or negative
    /// rect contains nothing.
    pub fn contains(&self, x: f64, y: f64) -> bool {
        if self.is_empty() {
            return false;
        }
        x >= self.x && y >= self.y && x < self.x + self.w && y < self.y + self.h
    }

    /// A NaN side reads as empty, so a rect with one never matches anything.
    pub fn is_empty(&self) -> bool {
        !self.w.is_finite() || self.w <= 0.0 || !self.h.is_finite() || self.h <= 0.0
    }

    pub fn center(&self) -> (f64, f64) {
        (self.x + self.w / 2.0, self.y + self.h / 2.0)
    }

    /// Shifts the rect the least so it lies fully inside `bounds`; made
    /// smaller only when it is larger than `bounds`. This is Freefall's
    /// `CommandBox.clamped`: a window dragged mostly off screen is pulled
    /// back edge to edge, and one wider than the display is narrowed to it.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn clamped_to(&self, bounds: Rect) -> Rect {
        if self.is_empty() {
            return *self;
        }
        let w = self.w.min(bounds.w).max(0.0);
        let h = self.h.min(bounds.h).max(0.0);
        let x = self.x.max(bounds.x).min(bounds.x + bounds.w - w);
        let y = self.y.max(bounds.y).min(bounds.y + bounds.h - h);
        Rect { x, y, w, h }
    }
}

/// Whether the overlay should let mouse events through for a single pill.
#[cfg_attr(not(test), allow(dead_code))]
pub fn should_ignore_cursor(pill: Option<Rect>, cursor: Option<(f64, f64)>) -> bool {
    match (pill, cursor) {
        (Some(pill), Some((x, y))) => !pill.contains(x, y),
        _ => true,
    }
}

/// Whether the overlay should let mouse events through across multiple interactive hotzones.
///
/// Without any hotzone or without a readable cursor position, the safe answer is
/// always pass-through so the overlay never swallows clicks meant for another app.
pub fn should_ignore_cursor_zones(zones: &[Rect], cursor: Option<(f64, f64)>) -> bool {
    let Some((x, y)) = cursor else { return true };
    if zones.is_empty() {
        return true;
    }
    !zones.iter().any(|zone| zone.contains(x, y))
}

/// Converts a physical cursor position to window-local logical points.
///
/// Returns `None` when any input is not finite, which `should_ignore_cursor`
/// reads as "pass through".
pub fn local_cursor(cursor: (f64, f64), origin: (f64, f64), scale: f64) -> Option<(f64, f64)> {
    let (cx, cy) = cursor;
    let (ox, oy) = origin;
    if !(scale.is_finite() && scale > 0.0 && cx.is_finite() && cy.is_finite() && ox.is_finite() && oy.is_finite()) {
        return None;
    }
    Some(((cx - ox) / scale, (cy - oy) / scale))
}

/// A display's work area in screen points, or `None` for an unusable scale.
pub fn display_bounds(position: (i32, i32), size: (u32, u32), scale: f64) -> Option<Rect> {
    if !(scale.is_finite() && scale > 0.0) {
        return None;
    }
    Some(Rect { x: position.0 as f64 / scale, y: position.1 as f64 / scale, w: size.0 as f64 / scale, h: size.1 as f64 / scale })
}

/// The display whose bounds contain the point; the first (primary) otherwise.
pub fn pick_display(displays: &[Rect], point: (f64, f64)) -> Option<&Rect> {
    displays.iter().find(|display| display.contains(point.0, point.1)).or_else(|| displays.first())
}

/// Window-local state shared by the commands and the pointer poll.
#[derive(Default)]
pub struct CompanionHost {
    inner: std::sync::Mutex<CompanionInner>,
}

#[derive(Clone, Default, PartialEq)]
struct CompanionInner {
    hotzones: Vec<Rect>,
    /// What the window's pass-through flag was last set to, so it is only
    /// touched when it changes.
    ignoring: Option<bool>,
    /// Bumped whenever a new poll should supersede the running one.
    generation: u64,
}

impl CompanionHost {
    fn with<T>(&self, f: impl FnOnce(&mut CompanionInner) -> T) -> Option<T> {
        self.inner.lock().ok().map(|mut guard| f(&mut guard))
    }

    #[cfg(test)]
    fn pill(&self) -> Option<Rect> {
        self.with(|inner| inner.hotzones.first().copied()).flatten()
    }

    fn hotzones(&self) -> Vec<Rect> {
        self.with(|inner| inner.hotzones.clone()).unwrap_or_default()
    }

    fn generation(&self) -> u64 {
        self.with(|inner| inner.generation).unwrap_or(0)
    }

    /// Records the pill, bumps the generation and returns it. `None` clears
    /// all hotzones and makes the window pass everything through at once.
    fn set_pill(&self, pill: Option<Rect>) -> (Option<Rect>, u64) {
        let zones = pill.filter(|rect| !rect.is_empty()).into_iter().collect();
        let (stored, generation) = self.set_hotzones(zones);
        (stored.into_iter().next(), generation)
    }

    /// Records interactive hit-test rectangles in window-local logical points.
    fn set_hotzones(&self, rects: Vec<Rect>) -> (Vec<Rect>, u64) {
        self.with(|inner| {
            inner.hotzones = rects.into_iter().filter(|rect| !rect.is_empty()).collect();
            inner.generation = inner.generation.wrapping_add(1);
            (inner.hotzones.clone(), inner.generation)
        })
        .unwrap_or_default()
    }

    /// Returns true when the flag changed and the window must be updated.
    fn mark_ignoring(&self, ignore: bool) -> bool {
        self.with(|inner| {
            if inner.ignoring == Some(ignore) {
                false
            } else {
                inner.ignoring = Some(ignore);
                true
            }
        })
        .unwrap_or(true)
    }

    fn reset(&self) -> u64 {
        self.with(|inner| {
            *inner = CompanionInner { generation: inner.generation.wrapping_add(1), ..CompanionInner::default() };
            inner.generation
        })
        .unwrap_or(0)
    }
}

#[cfg(desktop)]
mod platform {
    use super::*;
    use tauri::{LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder};

    fn build(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
        let window = WebviewWindowBuilder::new(app, COMPANION_LABEL, WebviewUrl::App("companion.html".into()))
            .title("Orbit Companion")
            // Start with a non-degenerate size; `show` expands it to the active
            // display work area before making it visible so the Orbit mascot is
            // visible from the very first push-to-talk frame.
            .inner_size(640.0, 360.0)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .visible(false)
            .focused(false)
            // The whole point: this window can never become key, so showing it
            // never pulls the driven app out of front (see the module doc).
            .focusable(false)
            .build()
            .map_err(|error| error.to_string())?;
        window.set_ignore_cursor_events(true).map_err(|error| error.to_string())?;
        configure_native_overlay(&window);
        Ok(window)
    }

    /// On macOS, keep the companion overlay out of ScreenCaptureKit / CuaDriver
    /// screenshots (`NSWindowSharingNone`), float above fullscreen apps
    /// (`NSScreenSaverWindowLevel`), and stay visible when Orbit is inactive.
    #[cfg(target_os = "macos")]
    fn configure_native_overlay(window: &tauri::WebviewWindow) {
        let handle = window.clone();
        let _ = window.run_on_main_thread(move || {
            use objc2_app_kit::{NSWindow, NSWindowSharingType};
            if let Ok(raw) = handle.ns_window() {
                if !raw.is_null() {
                    // SAFETY: `ns_window()` returns a valid `NSWindow*` on the main thread.
                    unsafe {
                        let ns_window = &*(raw as *const NSWindow);
                        ns_window.setSharingType(NSWindowSharingType::None);
                        ns_window.setHidesOnDeactivate(false);
                        ns_window.setLevel(1000);
                    }
                }
            }
        });
    }

    #[cfg(not(target_os = "macos"))]
    fn configure_native_overlay(_window: &tauri::WebviewWindow) {}

    fn companion_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
        match app.get_webview_window(COMPANION_LABEL) {
            Some(window) => Ok(window),
            None => build(app),
        }
    }

    fn display_work_areas(window: &tauri::WebviewWindow) -> Vec<Rect> {
        window
            .available_monitors()
            .unwrap_or_default()
            .iter()
            .filter_map(|monitor| {
                display_bounds(
                    (monitor.work_area().position.x, monitor.work_area().position.y),
                    (monitor.work_area().size.width, monitor.work_area().size.height),
                    monitor.scale_factor(),
                )
            })
            .collect()
    }

    /// Best work area for the overlay: the display holding `focus` (target center
    /// or current pointer), else the primary display. Covering the full work area
    /// lets the Orbit mascot fly smoothly anywhere on screen and draw Guide ink.
    fn work_area_for(window: &tauri::WebviewWindow, focus: Option<(f64, f64)>) -> Option<Rect> {
        let displays = display_work_areas(window);
        let point = focus.or_else(|| {
            let cursor = window.cursor_position().ok()?;
            let scale = window.scale_factor().ok().filter(|s| s.is_finite() && *s > 0.0).unwrap_or(1.0);
            Some((cursor.x / scale, cursor.y / scale))
        });
        match point {
            Some(pt) => pick_display(&displays, pt).copied(),
            None => displays.first().copied(),
        }
    }

    fn apply_rect(window: &tauri::WebviewWindow, placed: Rect) -> Result<(), String> {
        if placed.is_empty() {
            return Err("companion geometry must have a positive size".into());
        }
        window.set_size(LogicalSize::new(placed.w, placed.h)).map_err(|error| error.to_string())?;
        window.set_position(LogicalPosition::new(placed.x, placed.y)).map_err(|error| error.to_string())
    }

    fn apply_geometry(window: &tauri::WebviewWindow, rect: Rect) -> Result<(), String> {
        if rect.is_empty() {
            return Err("companion geometry must have a positive size".into());
        }
        // Cover the full work area of the display containing `rect.center()` so
        // the Orbit mascot and Guide annotations never clip at a small window edge.
        let placed = work_area_for(window, Some(rect.center())).unwrap_or(rect);
        apply_rect(window, placed)
    }

    /// One poll loop per generation: it exits when superseded, hidden, or
    /// when all hotzones are gone, so a stale loop can never flip the flag back.
    fn spawn_pill_poll(app: AppHandle, generation: u64) {
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(POLL_MS)).await;
                let Some(window) = app.get_webview_window(COMPANION_LABEL) else { break };
                if !window.is_visible().unwrap_or(false) {
                    break;
                }
                let host = app.state::<CompanionHost>();
                if host.generation() != generation {
                    break;
                }
                let zones = host.hotzones();
                let ignore = if zones.is_empty() {
                    true
                } else {
                    let cursor = window.cursor_position().ok().map(|position| (position.x, position.y));
                    let origin = window.outer_position().ok().map(|position| (position.x as f64, position.y as f64));
                    let scale = window.scale_factor().unwrap_or(f64::NAN);
                    let local = match (cursor, origin) {
                        (Some(cursor), Some(origin)) => local_cursor(cursor, origin, scale),
                        _ => None,
                    };
                    should_ignore_cursor_zones(&zones, local)
                };
                if host.mark_ignoring(ignore) {
                    let _ = window.set_ignore_cursor_events(ignore);
                }
                if zones.is_empty() {
                    break;
                }
            }
        });
    }

    pub(super) fn show(app: &AppHandle, rect: Option<Rect>) -> Result<bool, String> {
        let window = companion_window(app)?;
        configure_native_overlay(&window);
        if let Some(rect) = rect {
            apply_geometry(&window, rect)?;
        } else if let Some(area) = work_area_for(&window, None) {
            let _ = apply_rect(&window, area);
        }
        // Shown pass-through; the poll lifts it only over interactive controls.
        let _ = window.set_ignore_cursor_events(true);
        app.state::<CompanionHost>().mark_ignoring(true);
        window.show().map_err(|error| error.to_string())?;
        window.set_always_on_top(true).map_err(|error| error.to_string())?;
        window.set_visible_on_all_workspaces(true).map_err(|error| error.to_string())?;
        let generation = app.state::<CompanionHost>().generation();
        if !app.state::<CompanionHost>().hotzones().is_empty() {
            spawn_pill_poll(app.clone(), generation);
        }
        Ok(window.is_visible().unwrap_or(true))
    }

    pub(super) fn hide(app: &AppHandle) -> Result<(), String> {
        if let Some(window) = app.get_webview_window(COMPANION_LABEL) {
            window.hide().map_err(|error| error.to_string())?;
            let _ = window.set_ignore_cursor_events(true);
        }
        app.state::<CompanionHost>().reset();
        Ok(())
    }

    pub(super) fn geometry(app: &AppHandle, rect: Rect) -> Result<(), String> {
        apply_geometry(&companion_window(app)?, rect)
    }

    /// Records where the pill is drawn, in window-local logical points. `None`
    /// removes it: the window passes everything through again at once.
    pub(super) fn set_pill(app: &AppHandle, pill: Option<Rect>) -> Result<bool, String> {
        let host = app.state::<CompanionHost>();
        let (stored, generation) = host.set_pill(pill);
        let Some(window) = app.get_webview_window(COMPANION_LABEL) else { return Ok(true) };
        match stored {
            None => {
                let _ = window.set_ignore_cursor_events(true);
                host.mark_ignoring(true);
                Ok(true)
            }
            Some(_) => {
                if window.is_visible().unwrap_or(false) {
                    spawn_pill_poll(app.clone(), generation);
                }
                Ok(false)
            }
        }
    }

    /// Records multiple interactive control rectangles in window-local logical points.
    pub(super) fn set_hotzones(app: &AppHandle, rects: Vec<Rect>) -> Result<bool, String> {
        let host = app.state::<CompanionHost>();
        let (stored, generation) = host.set_hotzones(rects);
        let Some(window) = app.get_webview_window(COMPANION_LABEL) else { return Ok(true) };
        if stored.is_empty() {
            let _ = window.set_ignore_cursor_events(true);
            host.mark_ignoring(true);
            Ok(true)
        } else {
            if window.is_visible().unwrap_or(false) {
                spawn_pill_poll(app.clone(), generation);
            }
            Ok(false)
        }
    }

    pub(super) fn visible(app: &AppHandle) -> bool {
        app.get_webview_window(COMPANION_LABEL).and_then(|window| window.is_visible().ok()).unwrap_or(false)
    }
}

/// 手机上没有这个形状：没有透明浮窗，也没有第二个 Pi 会话。
#[cfg(mobile)]
mod platform {
    use super::*;

    pub(super) fn show(_app: &AppHandle, _rect: Option<Rect>) -> Result<bool, String> {
        Err(COMPANION_UNAVAILABLE.into())
    }
    pub(super) fn hide(_app: &AppHandle) -> Result<(), String> {
        Ok(())
    }
    pub(super) fn geometry(_app: &AppHandle, _rect: Rect) -> Result<(), String> {
        Err(COMPANION_UNAVAILABLE.into())
    }
    pub(super) fn set_pill(_app: &AppHandle, _pill: Option<Rect>) -> Result<bool, String> {
        Err(COMPANION_UNAVAILABLE.into())
    }
    pub(super) fn set_hotzones(_app: &AppHandle, _rects: Vec<Rect>) -> Result<bool, String> {
        Err(COMPANION_UNAVAILABLE.into())
    }
    pub(super) fn visible(_app: &AppHandle) -> bool {
        false
    }
}

#[cfg(mobile)]
const COMPANION_UNAVAILABLE: &str = "companion is desktop-only";

/// Shows the overlay, optionally over the given window rectangle (screen points).
#[tauri::command(async)]
pub fn companion_show(app: AppHandle, rect: Option<Rect>) -> Result<bool, String> {
    platform::show(&app, rect)
}

#[tauri::command(async)]
pub fn companion_hide(app: AppHandle) -> Result<(), String> {
    platform::hide(&app)
}

/// Moves and resizes the overlay to a window rectangle in screen points.
#[tauri::command(async)]
pub fn companion_geometry(app: AppHandle, rect: Rect) -> Result<(), String> {
    platform::geometry(&app, rect)
}

/// Where the pill is drawn (window-local logical points), or `None` to remove it.
#[tauri::command(async)]
pub fn companion_set_pill(app: AppHandle, pill: Option<Rect>) -> Result<bool, String> {
    platform::set_pill(&app, pill)
}

/// Multiple interactive control rectangles in window-local logical points.
#[tauri::command(async)]
pub fn companion_set_hotzones(app: AppHandle, rects: Vec<Rect>) -> Result<bool, String> {
    platform::set_hotzones(&app, rects)
}

#[tauri::command(async)]
pub fn companion_visible(app: AppHandle) -> bool {
    platform::visible(&app)
}

/// Doctor probe: reports OS permissions and CuaDriver availability so the Voice &
/// Companion settings page can show green/red checks with one-click fixes.
#[tauri::command(async)]
pub fn companion_permissions_status() -> serde_json::Value {
    let cua_path = find_cua_driver_binary();
    let escape = crate::killswitch::companion_escape_status();
    #[cfg(target_os = "macos")]
    let (platform, accessibility, screen_recording) = {
        extern "C" {
            fn AXIsProcessTrusted() -> u8;
        }
        // SAFETY: plain read-only macOS accessibility & screen capture preflight queries.
        let ax = unsafe { AXIsProcessTrusted() != 0 };
        let screen = objc2_core_graphics::CGPreflightScreenCaptureAccess();
        ("macos", ax, screen)
    };
    #[cfg(not(target_os = "macos"))]
    let (platform, accessibility, screen_recording) = {
        let p = if cfg!(target_os = "windows") {
            "windows"
        } else if cfg!(target_os = "linux") {
            "linux"
        } else {
            "mobile"
        };
        (p, false, false)
    };
    serde_json::json!({
        "platform": platform,
        "accessibility": accessibility,
        "inputMonitoring": escape.permission,
        "escapeWatchActive": escape.watching,
        "screenRecording": screen_recording,
        "cuaDriverInstalled": cua_path.is_some(),
        "cuaDriverPath": cua_path,
    })
}

/// Opens the matching macOS System Settings privacy pane for the requested permission.
#[tauri::command(async)]
pub fn companion_open_permission_settings(kind: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if kind.trim() == "accessibility" {
            // Trigger macOS native AX trust prompt so the exact running app bundle
            // registers itself in Privacy -> Accessibility.
            use std::ffi::c_void;
            #[link(name = "ApplicationServices", kind = "framework")]
            extern "C" {
                static kAXTrustedCheckOptionPrompt: *const c_void;
                fn AXIsProcessTrustedWithOptions(options: *const c_void) -> u8;
            }
            #[link(name = "CoreFoundation", kind = "framework")]
            extern "C" {
                static kCFBooleanTrue: *const c_void;
                fn CFDictionaryCreate(
                    allocator: *const c_void,
                    keys: *const *const c_void,
                    values: *const *const c_void,
                    num_values: isize,
                    key_callbacks: *const c_void,
                    value_callbacks: *const c_void,
                ) -> *const c_void;
                fn CFRelease(cf: *const c_void);
            }
            unsafe {
                let keys = [kAXTrustedCheckOptionPrompt];
                let values = [kCFBooleanTrue];
                let dict = CFDictionaryCreate(
                    std::ptr::null(),
                    keys.as_ptr(),
                    values.as_ptr(),
                    1,
                    std::ptr::null(),
                    std::ptr::null(),
                );
                if !dict.is_null() {
                    let _ = AXIsProcessTrustedWithOptions(dict);
                    CFRelease(dict);
                }
            }
        }
        let pane = match kind.trim() {
            "accessibility" => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            "input-monitoring" => "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
            "screen-recording" => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            "microphone" => "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
            other => return Err(format!("未知权限类型：{other}")),
        };
        std::process::Command::new("open")
            .arg(pane)
            .spawn()
            .map_err(|e| format!("无法打开系统设置：{e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Err("仅 macOS 支持直达系统权限设置页".into())
    }
}

fn find_cua_driver_binary() -> Option<String> {
    let mut candidates = Vec::new();
    if let Ok(explicit) = std::env::var("ORBIT_CUA_DRIVER_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            candidates.push(std::path::PathBuf::from(trimmed));
        }
    }
    candidates.push(std::path::PathBuf::from("/Applications/CuaDriver.app/Contents/MacOS/cua-driver"));
    if let Ok(home) = crate::bridge::home_dir() {
        candidates.push(home.join(".local/bin/cua-driver"));
        candidates.push(home.join(".cua-driver/bin/cua-driver"));
    }
    for path in candidates {
        if path.is_file() {
            return Some(path.to_string_lossy().into_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, w: f64, h: f64) -> Rect {
        Rect { x, y, w, h }
    }

    #[test]
    fn contains_is_inclusive_top_left_and_exclusive_bottom_right() {
        let r = rect(10.0, 20.0, 100.0, 50.0);
        assert!(r.contains(10.0, 20.0));
        assert!(r.contains(109.9, 69.9));
        assert!(!r.contains(110.0, 20.0));
        assert!(!r.contains(10.0, 70.0));
        assert!(!r.contains(9.9, 20.0));
        assert!(!r.contains(10.0, 19.9));
    }

    #[test]
    fn empty_or_negative_rect_contains_nothing() {
        for r in [rect(0.0, 0.0, 0.0, 10.0), rect(0.0, 0.0, 10.0, 0.0), rect(0.0, 0.0, -1.0, 5.0), rect(0.0, 0.0, 5.0, -1.0)] {
            assert!(r.is_empty());
            assert!(!r.contains(0.0, 0.0));
            assert!(!r.contains(2.0, 2.0));
        }
        assert!(!rect(0.0, 0.0, 1.0, 1.0).is_empty());
    }

    #[test]
    fn nan_sides_make_a_rect_empty_so_it_never_matches() {
        let r = Rect { x: 0.0, y: 0.0, w: f64::NAN, h: 5.0 };
        assert!(r.is_empty());
        assert!(!r.contains(0.0, 0.0));
    }

    #[test]
    fn center() {
        assert_eq!(rect(10.0, 20.0, 100.0, 50.0).center(), (60.0, 45.0));
    }

    #[test]
    fn ignore_cursor_matrix() {
        let pill = Some(rect(0.0, 0.0, 10.0, 10.0));
        // No pill: always pass through, whatever the cursor reads.
        assert!(should_ignore_cursor(None, Some((5.0, 5.0))));
        assert!(should_ignore_cursor(None, None));
        // Pill and cursor inside: capture.
        assert!(!should_ignore_cursor(pill, Some((5.0, 5.0))));
        // Pill and cursor outside: pass through.
        assert!(should_ignore_cursor(pill, Some((15.0, 5.0))));
        // Pill but no cursor reading: fail open to pass-through.
        assert!(should_ignore_cursor(pill, None));
        // An empty pill is as good as none.
        assert!(should_ignore_cursor(Some(rect(0.0, 0.0, 0.0, 0.0)), Some((0.0, 0.0))));
    }

    #[test]
    fn local_cursor_subtracts_origin_and_divides_by_scale() {
        assert_eq!(local_cursor((200.0, 100.0), (50.0, 20.0), 2.0), Some((75.0, 40.0)));
        assert_eq!(local_cursor((0.0, 0.0), (0.0, 0.0), 1.0), Some((0.0, 0.0)));
        // Negative locals are fine: the pointer can be left of the window.
        assert_eq!(local_cursor((-10.0, 0.0), (0.0, 0.0), 1.0), Some((-10.0, 0.0)));
    }

    #[test]
    fn local_cursor_rejects_non_finite_and_bad_scale() {
        assert_eq!(local_cursor((f64::NAN, 0.0), (0.0, 0.0), 1.0), None);
        assert_eq!(local_cursor((0.0, 0.0), (f64::INFINITY, 0.0), 1.0), None);
        assert_eq!(local_cursor((0.0, 0.0), (0.0, 0.0), 0.0), None);
        assert_eq!(local_cursor((0.0, 0.0), (0.0, 0.0), -2.0), None);
        assert_eq!(local_cursor((0.0, 0.0), (0.0, 0.0), f64::NAN), None);
    }

    #[test]
    fn clamp_pulls_a_window_fully_onto_the_display_with_the_least_movement() {
        let monitor = rect(0.0, 0.0, 1440.0, 900.0);
        // Already on screen: untouched.
        let inside = rect(100.0, 100.0, 400.0, 300.0);
        assert_eq!(inside.clamped_to(monitor), inside);
        // Off the left edge: flush with it.
        assert_eq!(rect(-390.0, 100.0, 400.0, 300.0).clamped_to(monitor), rect(0.0, 100.0, 400.0, 300.0));
        // Off the right edge.
        assert_eq!(rect(1430.0, 100.0, 400.0, 300.0).clamped_to(monitor), rect(1440.0 - 400.0, 100.0, 400.0, 300.0));
        // Off the top and bottom edges.
        assert_eq!(rect(100.0, -290.0, 400.0, 300.0).clamped_to(monitor).y, 0.0);
        assert_eq!(rect(100.0, 890.0, 400.0, 300.0).clamped_to(monitor).y, 900.0 - 300.0);
        // Both axes at once.
        assert_eq!(rect(-395.0, -295.0, 400.0, 300.0).clamped_to(monitor), rect(0.0, 0.0, 400.0, 300.0));
        // A work area that starts below the menu bar keeps the window below it.
        let work = rect(0.0, 25.0, 1440.0, 850.0);
        assert_eq!(rect(100.0, 10.0, 400.0, 300.0).clamped_to(work), rect(100.0, 25.0, 400.0, 300.0));
    }

    #[test]
    fn clamp_leaves_empty_rects_alone_and_narrows_what_is_larger_than_the_display() {
        let monitor = rect(0.0, 0.0, 100.0, 100.0);
        assert_eq!(rect(5.0, 5.0, 0.0, 10.0).clamped_to(monitor), rect(5.0, 5.0, 0.0, 10.0));
        // Wider and taller than the display: narrowed to it, flush with the origin.
        assert_eq!(rect(-500.0, -500.0, 1000.0, 800.0).clamped_to(monitor), rect(0.0, 0.0, 100.0, 100.0));
        // Only one dimension too large.
        assert_eq!(rect(10.0, 10.0, 500.0, 50.0).clamped_to(monitor), rect(0.0, 10.0, 100.0, 50.0));
        // An offset display pulls a stray window onto itself.
        let second = rect(1440.0, 0.0, 1920.0, 1080.0);
        assert_eq!(rect(1300.0, 400.0, 500.0, 400.0).clamped_to(second), rect(1440.0, 400.0, 500.0, 400.0));
    }

    #[test]
    fn display_bounds_convert_physical_to_points_and_reject_bad_scales() {
        assert_eq!(display_bounds((0, 0), (2880, 1800), 2.0), Some(rect(0.0, 0.0, 1440.0, 900.0)));
        assert_eq!(display_bounds((-1440, 100), (1440, 900), 1.0), Some(rect(-1440.0, 100.0, 1440.0, 900.0)));
        assert_eq!(display_bounds((0, 0), (100, 100), 0.0), None);
        assert_eq!(display_bounds((0, 0), (100, 100), f64::NAN), None);
        assert_eq!(display_bounds((0, 0), (100, 100), -1.0), None);
    }

    #[test]
    fn pick_display_prefers_the_one_containing_the_point_then_the_primary() {
        let primary = rect(0.0, 0.0, 1440.0, 900.0);
        let above = rect(1440.0, -900.0, 1440.0, 900.0);
        let displays = [primary, above];
        assert_eq!(pick_display(&displays, (700.0, 450.0)), Some(&primary));
        assert_eq!(pick_display(&displays, (2000.0, -100.0)), Some(&above));
        // On the shared edge the first listed wins, like NSScreen.
        assert_eq!(pick_display(&displays, (1440.0, 0.0)), Some(&primary));
        // A point on no display falls back to the primary.
        assert_eq!(pick_display(&displays, (5000.0, 5000.0)), Some(&primary));
        assert_eq!(pick_display(&[], (0.0, 0.0)), None);
    }

    #[test]
    fn host_tracks_the_pill_and_bumps_the_generation() {
        let host = CompanionHost::default();
        assert_eq!(host.pill(), None);
        let (stored, first) = host.set_pill(Some(rect(0.0, 0.0, 10.0, 10.0)));
        assert_eq!(stored, Some(rect(0.0, 0.0, 10.0, 10.0)));
        assert_eq!(host.pill(), stored);
        let (_, second) = host.set_pill(Some(rect(0.0, 0.0, 0.0, 0.0)));
        assert!(second > first, "every set_pill call supersedes the previous poll");
        assert_eq!(host.pill(), None, "an empty pill is dropped, not stored");
        let after_reset = host.reset();
        assert!(after_reset > second);
        assert_eq!(host.pill(), None);
    }

    #[test]
    fn host_only_reports_a_change_when_the_flag_really_changes() {
        let host = CompanionHost::default();
        assert!(host.mark_ignoring(true), "the first assignment always applies");
        assert!(!host.mark_ignoring(true), "same value: nothing to do");
        assert!(host.mark_ignoring(false));
        assert!(!host.mark_ignoring(false));
        host.reset();
        assert!(host.mark_ignoring(false), "after a reset the window is pass-through again, so false must be re-applied");
    }
}
