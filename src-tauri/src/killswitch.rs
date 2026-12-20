//! Unified listen-only `UserInputTap` + `InputArbiter` modeled on Freefall's
//! `InputTap.swift` + `FreefallCore/Safety.swift`.
//!
//! Because `desktop_input` stamps every injected CGEvent with `ORBIT_EVENT_TAG`
//! (`0x05C7_D1FE`), this tap cleanly distinguishes human input from Orbit's own:
//! - Single `Esc` (not ours): stops speech and clears overlay ink/drawings.
//! - `Esc ×2` within 1.0 s (not ours): kills everything (task, Live session, audio, held inputs).
//! - Any human keyboard/click/scroll/drag or sustained pointer motion while Orbit
//!   is acting in Drive/Dry-run: immediately pauses & hands control back to the user!
//! - Autorepeat keys and redundant `flagsChanged` (Karabiner-Elements virtual boards)
//!   are filtered out to avoid false interrupts.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};

/// Main ← Rust: Esc×2 was pressed. Stops task, Live session, mic & TTS.
pub const COMPANION_KILL_EVENT: &str = "orbit:companion-kill";
/// Main ← Rust: Human touched mouse or keyboard while Orbit was driving.
pub const COMPANION_TAKEOVER_EVENT: &str = "orbit:companion-takeover";
/// Main ← Rust: Single Escape pressed (stops TTS and clears drawings).
pub const COMPANION_ESCAPE_SINGLE_EVENT: &str = "orbit:companion-escape-single";

/// The macOS virtual keycode for Escape.
pub const ESCAPE_KEYCODE: i64 = 53;
/// Two Escapes further apart than this are two single presses.
pub const ESCAPE_WINDOW_MS: u128 = 1_000;

/// Device-independent modifier bitmask (CapsLock, Shift, Control, Option, Command, Fn).
/// Side bits and coalescing flags are masked out so remappers like Karabiner-Elements
/// do not cause spurious `flagsChanged` interrupts (Freefall #371).
pub const MODIFIER_MASK: u64 = 0x0001_0000
    | 0x0002_0000
    | 0x0004_0000
    | 0x0008_0000
    | 0x0010_0000
    | 0x0080_0000;

/// Global monotonic counter incremented on every genuine human input event so
/// `desktop_input::type_text` and `drag` can abort mid-action immediately.
static USER_EVENT_COUNT: AtomicU64 = AtomicU64::new(0);
/// True while Orbit is actively planning/acting and accepts human takeover
/// (Drive / Dry-run; false in Guide or idle).
static AGENT_ACCEPTS_TAKEOVER: AtomicBool = AtomicBool::new(false);
/// Pointer tolerance preset: 0 = Standard, 1 = Sensitive, 2 = Assistive.
static TOLERANCE_MODE: AtomicU8 = AtomicU8::new(0);

pub fn user_event_count() -> u64 {
    USER_EVENT_COUNT.load(Ordering::Acquire)
}

pub fn set_accepts_takeover(accepts: bool) {
    AGENT_ACCEPTS_TAKEOVER.store(accepts, Ordering::Release);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PointerTolerance {
    /// Default: 3 pointer move events within 250 ms.
    Standard,
    /// Sensitive: 2 pointer move events within 250 ms.
    Sensitive,
    /// Assistive devices (head pointer / joystick): 3 events within 500 ms AND >= 48 pt travel.
    Assistive,
    /// Pointer-move takeover disabled (keyboard/click takeover & Esc×2 remain active).
    Off,
}

impl PointerTolerance {
    pub fn from_px_setting(px: f64) -> Self {
        if px <= 0.0 {
            Self::Off
        } else if px <= 45.0 {
            Self::Sensitive
        } else if px >= 120.0 {
            Self::Assistive
        } else {
            Self::Standard
        }
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Sensitive,
            2 => Self::Assistive,
            3 => Self::Off,
            _ => Self::Standard,
        }
    }

    fn to_u8(self) -> u8 {
        match self {
            Self::Standard => 0,
            Self::Sensitive => 1,
            Self::Assistive => 2,
            Self::Off => 3,
        }
    }

    fn params(self) -> (usize, u128, f64) {
        match self {
            Self::Standard => (3, 250, 0.0),
            Self::Sensitive => (2, 250, 0.0),
            Self::Assistive => (3, 500, 48.0),
            Self::Off => (usize::MAX, 0, f64::INFINITY),
        }
    }
}

pub fn set_pointer_tolerance(t: PointerTolerance) {
    TOLERANCE_MODE.store(t.to_u8(), Ordering::Release);
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn current_pointer_tolerance() -> PointerTolerance {
    PointerTolerance::from_u8(TOLERANCE_MODE.load(Ordering::Acquire))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn monotonic_ms() -> u128 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START.get_or_init(std::time::Instant::now).elapsed().as_millis()
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn arbiter() -> &'static std::sync::Mutex<InputArbiter> {
    static ARBITER: std::sync::OnceLock<std::sync::Mutex<InputArbiter>> = std::sync::OnceLock::new();
    ARBITER.get_or_init(|| std::sync::Mutex::new(InputArbiter::default()))
}

/// Two Escapes inside the window trip the switch; one Escape only arms it.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct EscapeTracker {
    last: Option<u128>,
    tripped: bool,
}

impl EscapeTracker {
    pub fn on_escape(&mut self, now_ms: u128) -> bool {
        if self.tripped {
            return false;
        }
        match self.last.take() {
            Some(first) if now_ms >= first && now_ms - first <= ESCAPE_WINDOW_MS => {
                self.tripped = true;
                true
            }
            _ => {
                self.last = Some(now_ms);
                false
            }
        }
    }

    #[cfg(test)]
    pub fn tripped(&self) -> bool {
        self.tripped
    }

    pub fn reset(&mut self) {
        self.last = None;
        self.tripped = false;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputKind {
    KeyDown,
    KeyUp,
    FlagsChanged,
    MouseDown,
    MouseUp,
    MouseMove,
    MouseDrag,
    Scroll,
}

#[derive(Clone, Copy, Debug)]
pub struct ObservedInput {
    pub kind: InputKind,
    pub keycode: Option<i64>,
    pub user_data: i64,
    pub autorepeat: bool,
    pub time_ms: u128,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub flags: Option<u64>,
}

impl ObservedInput {
    pub fn is_ours(&self) -> bool {
        crate::desktop_input::is_our_event_tag(self.user_data)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArbiterDecision {
    Ignore,
    SingleEscape,
    Takeover,
    KillAll,
}

/// Pure, clock-injected arbiter mirroring Freefall's `InputArbiter`.
#[derive(Debug, Default)]
pub struct InputArbiter {
    pub kill_switch: EscapeTracker,
    moves: VecDeque<(u128, f64, f64)>,
    last_flags: Option<u64>,
}

impl InputArbiter {
    pub fn observe(
        &mut self,
        input: ObservedInput,
        agent_busy: bool,
        tolerance: PointerTolerance,
    ) -> ArbiterDecision {
        if input.is_ours() {
            return ArbiterDecision::Ignore;
        }
        if input.kind == InputKind::KeyDown && input.autorepeat {
            return ArbiterDecision::Ignore;
        }
        if input.kind == InputKind::FlagsChanged {
            let masked = input.flags.unwrap_or(0) & MODIFIER_MASK;
            if self.last_flags == Some(masked) {
                return ArbiterDecision::Ignore;
            }
            self.last_flags = Some(masked);
        }

        // Escape: check Esc×2 kill switch first, then single-Esc interrupt.
        // Matches Freefall `Safety.swift:136` / `safety.rs:104`: single Esc while agent is busy
        // immediately interrupts/takes over AND cancels any pending confirmation pill.
        if input.kind == InputKind::KeyDown && input.keycode == Some(ESCAPE_KEYCODE) {
            if self.kill_switch.on_escape(input.time_ms) {
                self.moves.clear();
                return ArbiterDecision::KillAll;
            }
            if agent_busy {
                self.moves.clear();
                return ArbiterDecision::Takeover;
            }
            return ArbiterDecision::SingleEscape;
        }

        if !agent_busy {
            self.moves.clear();
            return ArbiterDecision::Ignore;
        }

        match input.kind {
            InputKind::KeyDown
            | InputKind::FlagsChanged
            | InputKind::MouseDown
            | InputKind::MouseDrag
            | InputKind::Scroll => {
                self.moves.clear();
                ArbiterDecision::Takeover
            }
            InputKind::MouseMove => {
                if tolerance == PointerTolerance::Off {
                    self.moves.clear();
                    return ArbiterDecision::Ignore;
                }
                let (min_events, window_ms, min_dist) = tolerance.params();
                let (x, y) = (input.x.unwrap_or(0.0), input.y.unwrap_or(0.0));
                self.moves.push_back((input.time_ms, x, y));
                while let Some(&(t0, _, _)) = self.moves.front() {
                    if input.time_ms.saturating_sub(t0) > window_ms {
                        self.moves.pop_front();
                    } else {
                        break;
                    }
                }
                if self.moves.len() >= min_events {
                    let (_, sx, sy) = self.moves.front().copied().unwrap_or((0, x, y));
                    let dist = (x - sx).hypot(y - sy);
                    if dist >= min_dist {
                        self.moves.clear();
                        return ArbiterDecision::Takeover;
                    }
                }
                ArbiterDecision::Ignore
            }
            InputKind::KeyUp | InputKind::MouseUp => ArbiterDecision::Ignore,
        }
    }

    pub fn reset_kill_switch(&mut self) {
        self.kill_switch.reset();
    }
}

/// What the watch is doing, for the overlay and the settings page.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EscapeWatchStatus {
    pub watching: bool,
    pub permission: bool,
}

#[tauri::command(async)]
pub fn companion_escape_watch(app: tauri::AppHandle, enabled: bool) -> EscapeWatchStatus {
    platform::set_escape_watch(&app, enabled)
}

#[tauri::command(async)]
pub fn companion_escape_status() -> EscapeWatchStatus {
    platform::escape_watch_status()
}

pub fn shutdown_tap() {
    platform::shutdown();
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, Ordering};
    use std::sync::Mutex;

    use objc2_core_foundation::{kCFRunLoopDefaultMode, CFMachPort, CFRetained, CFRunLoop};
    use objc2_core_graphics::{
        CGEvent, CGEventField, CGEventMask, CGEventTapLocation, CGEventTapOptions,
        CGEventTapPlacement, CGEventTapProxy, CGEventType,
    };
    use tauri::{AppHandle, Emitter};

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightListenEventAccess() -> bool;
        fn CGRequestListenEventAccess() -> bool;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRunLoopStop(rl: *mut std::ffi::c_void);
    }

    pub fn listen_only_access() -> bool {
        // Either Input Monitoring or Accessibility suffices for a session listen-only tap.
        unsafe { CGPreflightListenEventAccess() || AXIsProcessTrusted() != 0 }
    }

    pub fn request_listen_only_access() -> bool {
        unsafe { CGRequestListenEventAccess() || listen_only_access() }
    }

    static KILL_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();
    static TAKEOVER_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();
    static SINGLE_ESC_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();

    /// Lifecycle mutex serializing start/stop so rapid toggling can NEVER spawn
    /// duplicate tap threads or leave `WATCHING` stuck.
    static LIFECYCLE: Mutex<()> = Mutex::new(());
    static TAP_PORT: AtomicPtr<CFMachPort> = AtomicPtr::new(std::ptr::null_mut());
    static RUN_LOOP: AtomicPtr<std::ffi::c_void> = AtomicPtr::new(std::ptr::null_mut());
    static WATCHING: AtomicBool = AtomicBool::new(false);
    static STOP: AtomicBool = AtomicBool::new(false);
    static TAP_GEN: AtomicU64 = AtomicU64::new(0);
    static FORWARDER: AtomicBool = AtomicBool::new(false);

    fn map_event_kind(kind: CGEventType) -> Option<InputKind> {
        match kind {
            CGEventType::KeyDown => Some(InputKind::KeyDown),
            CGEventType::KeyUp => Some(InputKind::KeyUp),
            CGEventType::FlagsChanged => Some(InputKind::FlagsChanged),
            CGEventType::LeftMouseDown | CGEventType::RightMouseDown | CGEventType::OtherMouseDown => {
                Some(InputKind::MouseDown)
            }
            CGEventType::LeftMouseUp | CGEventType::RightMouseUp | CGEventType::OtherMouseUp => {
                Some(InputKind::MouseUp)
            }
            CGEventType::MouseMoved => Some(InputKind::MouseMove),
            CGEventType::LeftMouseDragged | CGEventType::RightMouseDragged | CGEventType::OtherMouseDragged => {
                Some(InputKind::MouseDrag)
            }
            CGEventType::ScrollWheel => Some(InputKind::Scroll),
            _ => None,
        }
    }

    fn event_mask() -> CGEventMask {
        let types = [
            CGEventType::KeyDown,
            CGEventType::KeyUp,
            CGEventType::FlagsChanged,
            CGEventType::LeftMouseDown,
            CGEventType::RightMouseDown,
            CGEventType::OtherMouseDown,
            CGEventType::LeftMouseUp,
            CGEventType::MouseMoved,
            CGEventType::LeftMouseDragged,
            CGEventType::RightMouseDragged,
            CGEventType::OtherMouseDragged,
            CGEventType::ScrollWheel,
        ];
        types.iter().fold(0u64, |acc, t| acc | (1u64 << t.0))
    }

    /// Listen-only tap callback. Wrapped in `catch_unwind` so a Rust panic can
    /// NEVER unwind across the macOS CoreGraphics C frame.
    unsafe extern "C-unwind" fn on_event(
        _proxy: CGEventTapProxy,
        kind: CGEventType,
        event: NonNull<CGEvent>,
        _user_info: *mut std::ffi::c_void,
    ) -> *mut CGEvent {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if matches!(kind, CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput) {
                let port = TAP_PORT.load(Ordering::Acquire);
                if !port.is_null() {
                    CGEvent::tap_enable(&*port, true);
                }
                return;
            }
            let Some(ik) = map_event_kind(kind) else { return };
            let ev_ref = Some(event.as_ref());
            let user_data = CGEvent::integer_value_field(ev_ref, CGEventField::EventSourceUserData);
            if crate::desktop_input::is_our_event_tag(user_data) {
                return;
            }

            let is_key = matches!(ik, InputKind::KeyDown | InputKind::KeyUp | InputKind::FlagsChanged);
            let keycode = if matches!(ik, InputKind::KeyDown | InputKind::KeyUp) {
                Some(CGEvent::integer_value_field(ev_ref, CGEventField::KeyboardEventKeycode))
            } else {
                None
            };
            let autorepeat = ik == InputKind::KeyDown
                && CGEvent::integer_value_field(ev_ref, CGEventField::KeyboardEventAutorepeat) != 0;
            // Freefall parity: only deliberate human key/click/drag/scroll (never 1px MouseMove
            // jitter or autorepeat or redundant Karabiner FlagsChanged) bumps USER_EVENT_COUNT.
            if matches!(
                ik,
                InputKind::MouseDown | InputKind::MouseDrag | InputKind::Scroll
            ) || (ik == InputKind::KeyDown && !autorepeat)
            {
                USER_EVENT_COUNT.fetch_add(1, Ordering::AcqRel);
            }
            let (x, y) = if is_key {
                (None, None)
            } else {
                let loc = CGEvent::location(ev_ref);
                (Some(loc.x), Some(loc.y))
            };
            let flags = if ik == InputKind::FlagsChanged {
                Some(CGEvent::flags(ev_ref).0)
            } else {
                None
            };

            let observed = ObservedInput {
                kind: ik,
                keycode,
                user_data,
                autorepeat,
                time_ms: monotonic_ms(),
                x,
                y,
                flags,
            };

            let busy = AGENT_ACCEPTS_TAKEOVER.load(Ordering::Acquire);
            let tol = current_pointer_tolerance();
            let decision = arbiter()
                .lock()
                .map(|mut a| a.observe(observed, busy, tol))
                .unwrap_or(ArbiterDecision::Ignore);

            match decision {
                ArbiterDecision::KillAll => {
                    USER_EVENT_COUNT.fetch_add(1, Ordering::AcqRel);
                    KILL_NOTIFY.notify_one();
                }
                ArbiterDecision::Takeover => {
                    USER_EVENT_COUNT.fetch_add(1, Ordering::AcqRel);
                    TAKEOVER_NOTIFY.notify_one();
                }
                ArbiterDecision::SingleEscape => SINGLE_ESC_NOTIFY.notify_one(),
                ArbiterDecision::Ignore => {}
            }
        }));
        event.as_ptr()
    }

    fn spawn_tap_thread(my_gen: u64) {
        if WATCHING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let spawned = std::thread::Builder::new().name("orbit-user-input-tap".into()).spawn(move || unsafe {
            let Some(port) = CGEvent::tap_create(
                CGEventTapLocation::SessionEventTap,
                CGEventTapPlacement::HeadInsertEventTap,
                CGEventTapOptions::ListenOnly,
                event_mask(),
                Some(on_event),
                std::ptr::null_mut(),
            ) else {
                WATCHING.store(false, Ordering::Release);
                return;
            };
            let Some(source) = CFMachPort::new_run_loop_source(None, Some(&port), 0) else {
                WATCHING.store(false, Ordering::Release);
                return;
            };
            let Some(run_loop) = CFRunLoop::current() else {
                WATCHING.store(false, Ordering::Release);
                return;
            };
            run_loop.add_source(Some(&source), kCFRunLoopDefaultMode);
            TAP_PORT.store(CFRetained::as_ptr(&port).as_ptr(), Ordering::Release);
            RUN_LOOP.store(CFRetained::as_ptr(&run_loop).as_ptr().cast(), Ordering::Release);
            CGEvent::tap_enable(&port, true);

            while !STOP.load(Ordering::Acquire) && TAP_GEN.load(Ordering::Acquire) == my_gen {
                CFRunLoop::run_in_mode(kCFRunLoopDefaultMode, 0.25, false);
            }

            RUN_LOOP.store(std::ptr::null_mut(), Ordering::Release);
            TAP_PORT.store(std::ptr::null_mut(), Ordering::Release);
            CGEvent::tap_enable(&port, false);
            run_loop.remove_source(Some(&source), kCFRunLoopDefaultMode);
            WATCHING.store(false, Ordering::Release);
        });
        if spawned.is_err() {
            WATCHING.store(false, Ordering::Release);
        }
    }

    fn ensure_forwarder(app: &AppHandle) {
        if FORWARDER.swap(true, Ordering::AcqRel) {
            return;
        }
        let app_kill = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                KILL_NOTIFY.notified().await;
                if let Ok(mut a) = arbiter().lock() {
                    a.reset_kill_switch();
                }
                crate::desktop_input::release_all_held();
                #[cfg(desktop)]
                crate::desktop_agent::stop_active_run("Esc ×2 急停");
                let _ = app_kill.emit(super::COMPANION_KILL_EVENT, ());
            }
        });

        let app_take = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                TAKEOVER_NOTIFY.notified().await;
                if !AGENT_ACCEPTS_TAKEOVER.load(Ordering::Acquire) {
                    continue;
                }
                crate::desktop_input::release_all_held();
                #[cfg(desktop)]
                crate::desktop_agent::stop_active_run("已暂停 · 你已接管");
                let _ = app_take.emit(super::COMPANION_TAKEOVER_EVENT, ());
            }
        });

        let app_esc = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                SINGLE_ESC_NOTIFY.notified().await;
                let _ = crate::speech::stop_local_tts();
                #[cfg(desktop)]
                {
                    crate::desktop_agent::cancel_pending_confirm();
                    crate::native_overlay::clear_ink();
                }
                let _ = app_esc.emit(super::COMPANION_ESCAPE_SINGLE_EVENT, ());
            }
        });
    }

    pub fn escape_watch_status() -> EscapeWatchStatus {
        EscapeWatchStatus {
            watching: WATCHING.load(Ordering::Acquire),
            permission: listen_only_access(),
        }
    }

    pub fn shutdown() {
        let _lock = LIFECYCLE.lock();
        STOP.store(true, Ordering::Release);
        TAP_GEN.fetch_add(1, Ordering::AcqRel);
        let rl = RUN_LOOP.load(Ordering::Acquire);
        if !rl.is_null() {
            unsafe { CFRunLoopStop(rl) };
        }
    }

    pub fn set_escape_watch(app: &AppHandle, enabled: bool) -> EscapeWatchStatus {
        let _lock = LIFECYCLE.lock();
        if !enabled {
            STOP.store(true, Ordering::Release);
            TAP_GEN.fetch_add(1, Ordering::AcqRel);
            let rl = RUN_LOOP.load(Ordering::Acquire);
            if !rl.is_null() {
                unsafe { CFRunLoopStop(rl) };
            }
            // Wait briefly for the tap thread to drop its port cleanly so status is accurate.
            for _ in 0..20 {
                if !WATCHING.load(Ordering::Acquire) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            return escape_watch_status();
        }
        STOP.store(false, Ordering::Release);
        ensure_forwarder(app);
        if !WATCHING.load(Ordering::Acquire) {
            if !listen_only_access() {
                request_listen_only_access();
            }
            if listen_only_access() {
                let gen = TAP_GEN.fetch_add(1, Ordering::AcqRel) + 1;
                spawn_tap_thread(gen);
                for _ in 0..10 {
                    if WATCHING.load(Ordering::Acquire) {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            }
        }
        escape_watch_status()
    }
}

#[cfg(target_os = "windows")]
#[allow(clashing_extern_declarations, clippy::upper_case_acronyms)]
mod platform {
    use super::{
        arbiter, current_pointer_tolerance, monotonic_ms, ArbiterDecision, EscapeWatchStatus,
        InputKind, ObservedInput, AGENT_ACCEPTS_TAKEOVER, ESCAPE_KEYCODE, USER_EVENT_COUNT,
    };
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::Mutex;
    use tauri::{AppHandle, Emitter};
    use tokio::sync::Notify;

    const WH_KEYBOARD_LL: i32 = 13;
    const WH_MOUSE_LL: i32 = 14;
    const HC_ACTION: i32 = 0;

    const WM_QUIT: u32 = 0x0012;
    const WM_KEYDOWN: u32 = 0x0100;
    const WM_KEYUP: u32 = 0x0101;
    const WM_SYSKEYDOWN: u32 = 0x0104;
    const WM_SYSKEYUP: u32 = 0x0105;
    const WM_MOUSEMOVE: u32 = 0x0200;
    const WM_LBUTTONDOWN: u32 = 0x0201;
    const WM_LBUTTONUP: u32 = 0x0202;
    const WM_RBUTTONDOWN: u32 = 0x0204;
    const WM_RBUTTONUP: u32 = 0x0205;
    const WM_MBUTTONDOWN: u32 = 0x0207;
    const WM_MBUTTONUP: u32 = 0x0208;
    const WM_MOUSEWHEEL: u32 = 0x020A;
    const WM_XBUTTONDOWN: u32 = 0x020B;
    const WM_XBUTTONUP: u32 = 0x020C;
    const WM_MOUSEHWHEEL: u32 = 0x020E;
    const VK_ESCAPE: u32 = 0x1B;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct KBDLLHOOKSTRUCT {
        vk_code: u32,
        scan_code: u32,
        flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    struct MSLLHOOKSTRUCT {
        pt: POINT,
        mouse_data: u32,
        flags: u32,
        time: u32,
        dw_extra_info: usize,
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

    type HookProc = unsafe extern "system" fn(i32, usize, isize) -> isize;

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowsHookExW(
            id_hook: i32,
            lpfn: HookProc,
            hmod: *mut c_void,
            dw_thread_id: u32,
        ) -> *mut c_void;
        fn UnhookWindowsHookEx(hhk: *mut c_void) -> i32;
        fn CallNextHookEx(hhk: *mut c_void, n_code: i32, wparam: usize, lparam: isize) -> isize;
        fn GetMessageW(lp_msg: *mut MSG, hwnd: *mut c_void, w_min: u32, w_max: u32) -> i32;
        fn TranslateMessage(lp_msg: *const MSG) -> i32;
        fn DispatchMessageW(lp_msg: *const MSG) -> isize;
        fn PostThreadMessageW(id_thread: u32, msg: u32, wparam: usize, lparam: isize) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
        fn GetCurrentThreadId() -> u32;
    }

    static WATCHING: AtomicBool = AtomicBool::new(false);
    static STOP: AtomicBool = AtomicBool::new(false);
    static FORWARDER: AtomicBool = AtomicBool::new(false);
    static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
    static TAP_GEN: AtomicU64 = AtomicU64::new(0);
    static LIFECYCLE: Mutex<()> = Mutex::new(());

    static KILL_NOTIFY: Notify = Notify::const_new();
    static TAKEOVER_NOTIFY: Notify = Notify::const_new();
    static SINGLE_ESC_NOTIFY: Notify = Notify::const_new();

    fn dispatch_observed(obs: ObservedInput) {
        if !crate::desktop_input::is_our_event_tag(obs.user_data)
            && matches!(
                obs.kind,
                InputKind::KeyDown | InputKind::MouseDown | InputKind::Scroll
            )
        {
            USER_EVENT_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        let accepts = AGENT_ACCEPTS_TAKEOVER.load(Ordering::Acquire);
        let tol = current_pointer_tolerance();
        if let Ok(mut guard) = arbiter().lock() {
            match guard.observe(obs, accepts, tol) {
                ArbiterDecision::KillAll => KILL_NOTIFY.notify_one(),
                ArbiterDecision::SingleEscape => SINGLE_ESC_NOTIFY.notify_one(),
                ArbiterDecision::Takeover => TAKEOVER_NOTIFY.notify_one(),
                ArbiterDecision::Ignore => {}
            }
        }
    }

    unsafe extern "system" fn keyboard_hook(code: i32, wparam: usize, lparam: isize) -> isize {
        if code == HC_ACTION && lparam != 0 {
            let _ = std::panic::catch_unwind(|| {
                let k = &*(lparam as *const KBDLLHOOKSTRUCT);
                let kind = match wparam as u32 {
                    WM_KEYDOWN | WM_SYSKEYDOWN => InputKind::KeyDown,
                    WM_KEYUP | WM_SYSKEYUP => InputKind::KeyUp,
                    _ => return,
                };
                let keycode = if k.vk_code == VK_ESCAPE {
                    Some(ESCAPE_KEYCODE)
                } else {
                    Some(k.vk_code as i64)
                };
                dispatch_observed(ObservedInput {
                    kind,
                    keycode,
                    user_data: k.dw_extra_info as i64,
                    autorepeat: false,
                    time_ms: monotonic_ms(),
                    x: None,
                    y: None,
                    flags: None,
                });
            });
        }
        CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
    }

    unsafe extern "system" fn mouse_hook(code: i32, wparam: usize, lparam: isize) -> isize {
        if code == HC_ACTION && lparam != 0 {
            let _ = std::panic::catch_unwind(|| {
                let m = &*(lparam as *const MSLLHOOKSTRUCT);
                let kind = match wparam as u32 {
                    WM_MOUSEMOVE => InputKind::MouseMove,
                    WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN => {
                        InputKind::MouseDown
                    }
                    WM_LBUTTONUP | WM_RBUTTONUP | WM_MBUTTONUP | WM_XBUTTONUP => InputKind::MouseUp,
                    WM_MOUSEWHEEL | WM_MOUSEHWHEEL => InputKind::Scroll,
                    _ => return,
                };
                dispatch_observed(ObservedInput {
                    kind,
                    keycode: None,
                    user_data: m.dw_extra_info as i64,
                    autorepeat: false,
                    time_ms: monotonic_ms(),
                    x: Some(m.pt.x as f64),
                    y: Some(m.pt.y as f64),
                    flags: None,
                });
            });
        }
        CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
    }

    fn spawn_hook_thread(my_gen: u64) {
        let spawned = std::thread::Builder::new()
            .name("orbit-win32-input-hooks".into())
            .spawn(move || {
                unsafe {
                    let hmod = GetModuleHandleW(std::ptr::null());
                    let kb = SetWindowsHookExW(WH_KEYBOARD_LL, keyboard_hook, hmod, 0);
                    let ms = SetWindowsHookExW(WH_MOUSE_LL, mouse_hook, hmod, 0);
                    if kb.is_null() || ms.is_null() {
                        if !kb.is_null() {
                            UnhookWindowsHookEx(kb);
                        }
                        if !ms.is_null() {
                            UnhookWindowsHookEx(ms);
                        }
                        WATCHING.store(false, Ordering::Release);
                        return;
                    }
                    HOOK_THREAD_ID.store(GetCurrentThreadId(), Ordering::Release);
                    WATCHING.store(true, Ordering::Release);

                    let mut msg = MSG::default();
                    while !STOP.load(Ordering::Acquire) && TAP_GEN.load(Ordering::Acquire) == my_gen {
                        let rc = GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0);
                        if rc == 0 {
                            break; // WM_QUIT
                        }
                        if rc == -1 {
                            // Fail-safe (Freefall hooks::hooks_lost): if hooks break, stop active work
                            KILL_NOTIFY.notify_one();
                            break;
                        }
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                    UnhookWindowsHookEx(kb);
                    UnhookWindowsHookEx(ms);
                    HOOK_THREAD_ID.store(0, Ordering::Release);
                    WATCHING.store(false, Ordering::Release);
                }
            });
        if spawned.is_err() {
            WATCHING.store(false, Ordering::Release);
        }
    }

    fn ensure_forwarder(app: &AppHandle) {
        if FORWARDER.swap(true, Ordering::AcqRel) {
            return;
        }
        let app_kill = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                KILL_NOTIFY.notified().await;
                if let Ok(mut a) = arbiter().lock() {
                    a.reset_kill_switch();
                }
                crate::desktop_input::release_all_held();
                #[cfg(desktop)]
                crate::desktop_agent::stop_active_run("Esc ×2 急停");
                let _ = app_kill.emit(super::COMPANION_KILL_EVENT, ());
            }
        });

        let app_take = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                TAKEOVER_NOTIFY.notified().await;
                if !AGENT_ACCEPTS_TAKEOVER.load(Ordering::Acquire) {
                    continue;
                }
                crate::desktop_input::release_all_held();
                #[cfg(desktop)]
                crate::desktop_agent::stop_active_run("已暂停 · 你已接管");
                let _ = app_take.emit(super::COMPANION_TAKEOVER_EVENT, ());
            }
        });

        let app_esc = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                SINGLE_ESC_NOTIFY.notified().await;
                let _ = crate::speech::stop_local_tts();
                #[cfg(desktop)]
                {
                    crate::desktop_agent::cancel_pending_confirm();
                    crate::native_overlay::clear_ink();
                }
                let _ = app_esc.emit(super::COMPANION_ESCAPE_SINGLE_EVENT, ());
            }
        });
    }

    pub fn escape_watch_status() -> EscapeWatchStatus {
        EscapeWatchStatus {
            watching: WATCHING.load(Ordering::Acquire),
            permission: true, // Windows WH_*_LL hooks require no TCC prompt
        }
    }

    pub fn shutdown() {
        let _lock = LIFECYCLE.lock();
        STOP.store(true, Ordering::Release);
        TAP_GEN.fetch_add(1, Ordering::AcqRel);
        let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
        if tid != 0 {
            unsafe {
                PostThreadMessageW(tid, WM_QUIT, 0, 0);
            }
        }
    }

    pub fn set_escape_watch(app: &AppHandle, enabled: bool) -> EscapeWatchStatus {
        let _lock = LIFECYCLE.lock();
        if !enabled {
            STOP.store(true, Ordering::Release);
            TAP_GEN.fetch_add(1, Ordering::AcqRel);
            let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
            if tid != 0 {
                unsafe {
                    PostThreadMessageW(tid, WM_QUIT, 0, 0);
                }
            }
            for _ in 0..20 {
                if !WATCHING.load(Ordering::Acquire) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            return escape_watch_status();
        }
        STOP.store(false, Ordering::Release);
        ensure_forwarder(app);
        if !WATCHING.load(Ordering::Acquire) {
            let gen = TAP_GEN.fetch_add(1, Ordering::AcqRel) + 1;
            spawn_hook_thread(gen);
            for _ in 0..10 {
                if WATCHING.load(Ordering::Acquire) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
        escape_watch_status()
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{ArbiterDecision, EscapeWatchStatus, InputKind, ObservedInput};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use tauri::{AppHandle, Emitter};

    static STOP: AtomicBool = AtomicBool::new(false);
    static WATCHING: AtomicBool = AtomicBool::new(false);
    static LIFECYCLE: Mutex<()> = Mutex::new(());
    static FORWARDER_STARTED: OnceLock<()> = OnceLock::new();
    static KILL_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();
    static TAKEOVER_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();
    static SINGLE_ESC_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();

    fn ensure_forwarder(app: &AppHandle) {
        if FORWARDER_STARTED.set(()).is_err() {
            return;
        }
        let app_kill = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                KILL_NOTIFY.notified().await;
                #[cfg(desktop)]
                {
                    crate::desktop_input::release_all_held();
                    crate::desktop_agent::stop_active_run("已触发 Esc×2 急停");
                    crate::desktop_live::stop_live().await;
                }
                let _ = app_kill.emit(super::COMPANION_KILL_EVENT, ());
            }
        });
        let app_take = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                TAKEOVER_NOTIFY.notified().await;
                #[cfg(desktop)]
                {
                    crate::desktop_input::release_all_held();
                    crate::desktop_agent::stop_active_run("已暂停 · 你已接管");
                }
                let _ = app_take.emit(super::COMPANION_TAKEOVER_EVENT, ());
            }
        });
        let app_esc = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                SINGLE_ESC_NOTIFY.notified().await;
                let _ = crate::speech::stop_local_tts();
                #[cfg(desktop)]
                {
                    crate::desktop_agent::cancel_pending_confirm();
                    crate::native_overlay::clear_ink();
                }
                let _ = app_esc.emit(super::COMPANION_ESCAPE_SINGLE_EVENT, ());
            }
        });
    }

    pub fn escape_watch_status() -> EscapeWatchStatus {
        EscapeWatchStatus {
            watching: WATCHING.load(Ordering::Acquire),
            permission: std::env::var("DISPLAY").is_ok(),
        }
    }

    pub fn shutdown() {
        let _lock = LIFECYCLE.lock();
        STOP.store(true, Ordering::Release);
    }

    pub fn set_escape_watch(app: &AppHandle, enabled: bool) -> EscapeWatchStatus {
        let _lock = LIFECYCLE.lock();
        if !enabled {
            STOP.store(true, Ordering::Release);
            return escape_watch_status();
        }
        STOP.store(false, Ordering::Release);
        ensure_forwarder(app);
        if !WATCHING.load(Ordering::Acquire) {
            std::thread::Builder::new()
                .name("orbit-linux-killswitch".into())
                .spawn(|| {
                    use x11rb::connection::Connection;
                    use x11rb::protocol::xinput::{self, ConnectionExt as _, EventMask, XIEventMask};
                    let Ok((conn, screen_num)) = x11rb::connect(None) else {
                        return;
                    };
                    let root = conn.setup().roots[screen_num].root;
                    if xinput::xi_query_version(&conn, 2, 0).is_err() {
                        return;
                    }
                    let mask = EventMask {
                        deviceid: 2, // XIAllMasterDevices
                        mask: vec![
                            (u32::from(XIEventMask::RAW_KEY_PRESS)
                                | u32::from(XIEventMask::RAW_BUTTON_PRESS)
                                | u32::from(XIEventMask::RAW_MOTION)),
                        ],
                    };
                    if conn.xinput_xi_select_events(root, &[mask]).is_err() {
                        return;
                    }
                    let _ = conn.flush();
                    WATCHING.store(true, Ordering::Release);
                    let mut arbiter = super::InputArbiter::default();
                    let start = std::time::Instant::now();
                    while !STOP.load(Ordering::Acquire) {
                        match conn.poll_for_event() {
                            Ok(Some(ev)) => {
                                let t_ms = start.elapsed().as_millis();
                                let observed = match ev {
                                    x11rb::protocol::Event::XinputRawKeyPress(e) => {
                                        // X11 Escape keycode is typically 9
                                        let kc = if e.detail == 9 { Some(super::ESCAPE_KEYCODE) } else { Some(e.detail as i64) };
                                        Some(ObservedInput {
                                            kind: InputKind::KeyDown,
                                            keycode: kc,
                                            user_data: 0,
                                            autorepeat: false,
                                            time_ms: t_ms,
                                            x: None,
                                            y: None,
                                            flags: None,
                                        })
                                    }
                                    x11rb::protocol::Event::XinputRawButtonPress(_) => Some(ObservedInput {
                                        kind: InputKind::MouseDown,
                                        keycode: None,
                                        user_data: 0,
                                        autorepeat: false,
                                        time_ms: t_ms,
                                        x: None,
                                        y: None,
                                        flags: None,
                                    }),
                                    _ => None,
                                };
                                if let Some(obs) = observed {
                                    if crate::desktop_input::recently_posted() {
                                        continue;
                                    }
                                    let busy = super::accepts_takeover();
                                    let tol = super::pointer_tolerance();
                                    match arbiter.observe(obs, busy, tol) {
                                        ArbiterDecision::KillAll => {
                                            super::USER_EVENT_COUNT.fetch_add(1, Ordering::AcqRel);
                                            KILL_NOTIFY.notify_one();
                                        }
                                        ArbiterDecision::Takeover => {
                                            super::USER_EVENT_COUNT.fetch_add(1, Ordering::AcqRel);
                                            TAKEOVER_NOTIFY.notify_one();
                                        }
                                        ArbiterDecision::SingleEscape => {
                                            SINGLE_ESC_NOTIFY.notify_one();
                                        }
                                        ArbiterDecision::Ignore => {}
                                    }
                                }
                            }
                            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(12)),
                            Err(_) => break,
                        }
                    }
                    WATCHING.store(false, Ordering::Release);
                })
                .ok();
        }
        escape_watch_status()
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod platform {
    use super::EscapeWatchStatus;
    use tauri::AppHandle;

    pub fn escape_watch_status() -> EscapeWatchStatus {
        EscapeWatchStatus { watching: false, permission: false }
    }

    pub fn set_escape_watch(_app: &AppHandle, _enabled: bool) -> EscapeWatchStatus {
        escape_watch_status()
    }

    pub fn shutdown() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_input(kind: InputKind, time_ms: u128) -> ObservedInput {
        ObservedInput {
            kind,
            keycode: None,
            user_data: 0,
            autorepeat: false,
            time_ms,
            x: None,
            y: None,
            flags: None,
        }
    }

    #[test]
    fn one_escape_arms_and_a_second_inside_the_window_trips() {
        let mut tracker = EscapeTracker::default();
        assert!(!tracker.on_escape(0));
        assert!(!tracker.tripped());
        assert!(tracker.on_escape(400));
        assert!(tracker.tripped());
    }

    #[test]
    fn the_window_is_inclusive_and_then_some_is_two_presses() {
        let mut tracker = EscapeTracker::default();
        assert!(!tracker.on_escape(1_000));
        assert!(!tracker.on_escape(2_001));
        assert!(!tracker.tripped());
        assert!(tracker.on_escape(3_000));
    }

    #[test]
    fn arbiter_ignores_orbit_tagged_events_and_detects_human_takeover() {
        let mut a = InputArbiter::default();
        let mut ours = mk_input(InputKind::MouseDown, 100);
        ours.user_data = crate::desktop_input::ORBIT_EVENT_TAG;
        assert_eq!(a.observe(ours, true, PointerTolerance::Standard), ArbiterDecision::Ignore);

        // Genuine human click during active agent triggers Takeover immediately
        let human = mk_input(InputKind::MouseDown, 120);
        assert_eq!(a.observe(human, true, PointerTolerance::Standard), ArbiterDecision::Takeover);

        // Standard mouse move needs 3 moves in 250ms
        let mut m1 = mk_input(InputKind::MouseMove, 200);
        m1.x = Some(10.0);
        m1.y = Some(10.0);
        let mut m2 = mk_input(InputKind::MouseMove, 250);
        m2.x = Some(15.0);
        m2.y = Some(15.0);
        let mut m3 = mk_input(InputKind::MouseMove, 300);
        m3.x = Some(20.0);
        m3.y = Some(20.0);
        assert_eq!(a.observe(m1, true, PointerTolerance::Standard), ArbiterDecision::Ignore);
        assert_eq!(a.observe(m2, true, PointerTolerance::Standard), ArbiterDecision::Ignore);
        assert_eq!(a.observe(m3, true, PointerTolerance::Standard), ArbiterDecision::Takeover);
    }

    #[test]
    fn arbiter_filters_autorepeat_and_karabiner_flags() {
        let mut a = InputArbiter::default();
        let mut esc_rep = mk_input(InputKind::KeyDown, 100);
        esc_rep.keycode = Some(ESCAPE_KEYCODE);
        esc_rep.autorepeat = true;
        assert_eq!(a.observe(esc_rep, true, PointerTolerance::Standard), ArbiterDecision::Ignore);

        // First real Escape while agent_busy -> Takeover (1:1 Freefall `Safety.swift:136`);
        // second within 1s -> KillAll; single Escape while idle -> SingleEscape!
        let mut esc1 = mk_input(InputKind::KeyDown, 120);
        esc1.keycode = Some(ESCAPE_KEYCODE);
        assert_eq!(a.observe(esc1, true, PointerTolerance::Standard), ArbiterDecision::Takeover);
        let mut esc2 = mk_input(InputKind::KeyDown, 400);
        esc2.keycode = Some(ESCAPE_KEYCODE);
        assert_eq!(a.observe(esc2, true, PointerTolerance::Standard), ArbiterDecision::KillAll);

        let mut idle_a = InputArbiter::default();
        let mut esc_idle = mk_input(InputKind::KeyDown, 120);
        esc_idle.keycode = Some(ESCAPE_KEYCODE);
        assert_eq!(idle_a.observe(esc_idle, false, PointerTolerance::Standard), ArbiterDecision::SingleEscape);

        // Redundant flagsChanged with identical masked modifier bits is ignored
        let mut f1 = mk_input(InputKind::FlagsChanged, 500);
        f1.flags = Some(0x0010_0001); // Cmd + side bit
        assert_eq!(a.observe(f1, true, PointerTolerance::Standard), ArbiterDecision::Takeover);
        let mut f2 = mk_input(InputKind::FlagsChanged, 520);
        f2.flags = Some(0x0010_0008); // Same Cmd, different side bit
        assert_eq!(a.observe(f2, true, PointerTolerance::Standard), ArbiterDecision::Ignore);
    }
}
