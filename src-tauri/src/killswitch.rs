//! Kill switch: Escape twice within a second stops everything, from any app.
//!
//! Freefall's `safety/killswitch.py` + `act/interrupt.py` (see
//! `references/freefall`): a listen-only CGEvent tap on a thread of its own;
//! every Escape key-down feeds a tracker, and two inside the window trip the
//! switch. The overlay and the stop shortcut answer to the same `stop()`.
//!
//! Unlike Freefall this tap does **not** pause on pointer or keyboard input.
//! Freefall tags the events it posts and ignores them; ours are posted by the
//! Cua Driver, a separate process we cannot tag, so a task's own clicks would
//! read as the person taking over. Esc×2 is the one gesture a task never
//! makes twice in a second by accident.
//!
//! The tap needs Input Monitoring (or Accessibility). Without it the watch
//! reports `permission: false` and nothing else changes: the stop shortcut
//! and the overlay's stop button still work, as Freefall's non-live CLI does.

/// Main ← Rust: Esc×2 was pressed. The companion controller stops everything on it.
pub const COMPANION_KILL_EVENT: &str = "orbit:companion-kill";

/// The macOS virtual keycode for Escape.
pub const ESCAPE_KEYCODE: i64 = 53;
/// Two Escapes further apart than this are two single presses.
pub const ESCAPE_WINDOW_MS: u128 = 1_000;
/// How often the tap thread wakes to notice a stop request.
#[cfg(target_os = "macos")]
const RUN_LOOP_TICK_SECONDS: f64 = 0.5;

/// Two Escapes inside the window trip the switch; one Escape only arms it.
///
/// Once tripped it stays tripped until `reset`, so a third Escape does not
/// fire a second kill while the first is being handled. A clock that goes
/// backwards (it should not) reads as a single press, never as a zero gap.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct EscapeTracker {
    last: Option<u128>,
    tripped: bool,
}

impl EscapeTracker {
    /// Feeds one Escape key-down at `now_ms`; true when this press trips the switch.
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

    /// Feeds any raw keycode down event; non-Escape keys are ignored so normal
    /// typing can never arm, trip, or permanently lock the tracker.
    pub fn on_key_down(&mut self, keycode: i64, now_ms: u128) -> bool {
        if keycode != ESCAPE_KEYCODE {
            return false;
        }
        self.on_escape(now_ms)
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

/// What the watch is doing, for the overlay and the settings page.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EscapeWatchStatus {
    /// True while a tap is live and Esc×2 will stop the companion.
    pub watching: bool,
    /// True when the process may listen to events.
    pub permission: bool,
}

/// Starts (or stops) the Esc×2 watch. Starting without permission asks for it
/// once and reports `watching: false` if it is still missing.
#[tauri::command(async)]
pub fn companion_escape_watch(app: tauri::AppHandle, enabled: bool) -> EscapeWatchStatus {
    platform::set_escape_watch(&app, enabled)
}

#[tauri::command(async)]
pub fn companion_escape_status() -> EscapeWatchStatus {
    platform::escape_watch_status()
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{EscapeTracker, EscapeWatchStatus, ESCAPE_KEYCODE, RUN_LOOP_TICK_SECONDS};
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::Instant;

    use objc2_core_foundation::{kCFRunLoopDefaultMode, CFMachPort, CFRetained, CFRunLoop};
    use objc2_core_graphics::{CGEvent, CGEventField, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventTapProxy, CGEventType, CGEventMask};
    use tauri::{AppHandle, Emitter};

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        /// True when this process may listen to events without modifying them.
        fn CGPreflightListenEventAccess() -> bool;
        /// Asks the person for Input Monitoring; true if it was already granted.
        fn CGRequestListenEventAccess() -> bool;
    }

    /// Whether the process may run a listen-only tap.
    pub fn listen_only_access() -> bool {
        // SAFETY: a plain boolean query with no arguments.
        unsafe { CGPreflightListenEventAccess() }
    }

    /// Prompts for Input Monitoring if it is missing. Returns the state afterwards.
    pub fn request_listen_only_access() -> bool {
        // SAFETY: as above; the prompt is the only side effect.
        unsafe { CGRequestListenEventAccess() || CGPreflightListenEventAccess() }
    }

    static TRACKER: Mutex<EscapeTracker> = Mutex::new(EscapeTracker { last: None, tripped: false });
    static KILL_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();
    /// The live tap port, for re-enabling after the system disables it. Null when no tap runs.
    static TAP_PORT: AtomicPtr<CFMachPort> = AtomicPtr::new(std::ptr::null_mut());
    static WATCHING: AtomicBool = AtomicBool::new(false);
    static STOP: AtomicBool = AtomicBool::new(false);
    static FORWARDER: AtomicBool = AtomicBool::new(false);

    fn now_ms() -> u128 {
        // The callback's own clock: monotonic, process-local; only differences matter.
        static START: OnceLock<Instant> = OnceLock::new();
        START.get_or_init(Instant::now).elapsed().as_millis()
    }

    /// The tap callback: passes every event through untouched, re-enables the tap
    /// when the system turns it off, and feeds Escape presses to the tracker.
    unsafe extern "C-unwind" fn on_event(_proxy: CGEventTapProxy, kind: CGEventType, event: NonNull<CGEvent>, _user_info: *mut std::ffi::c_void) -> *mut CGEvent {
        match kind {
            CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput => {
                let port = TAP_PORT.load(Ordering::Acquire);
                if !port.is_null() {
                    // SAFETY: set by the tap thread and cleared before the port is
                    // dropped, so it is live for as long as it is non-null.
                    CGEvent::tap_enable(&*port, true);
                }
            }
            CGEventType::KeyDown => {
                // SAFETY: the event reference is valid for the duration of the callback.
                let keycode = CGEvent::integer_value_field(Some(event.as_ref()), CGEventField::KeyboardEventKeycode);
                if keycode == ESCAPE_KEYCODE {
                    let tripped = TRACKER.lock().map(|mut tracker| tracker.on_key_down(keycode, now_ms())).unwrap_or(false);
                    if tripped {
                        KILL_NOTIFY.notify_one();
                    }
                }
            }
            _ => {}
        }
        event.as_ptr()
    }

    /// Runs the tap on its own thread until `stop` is set. The port and the run
    /// loop never leave this thread: CoreFoundation types are not `Send` here,
    /// and nothing else needs them.
    fn spawn_tap_thread() {
        WATCHING.store(true, Ordering::Release);
        let spawned = std::thread::Builder::new().name("orbit-killswitch".into()).spawn(|| unsafe {
            let interest: CGEventMask = 1u64 << CGEventType::KeyDown.0;
            // SAFETY: a listen-only tap whose callback passes events through; the
            // port is kept alive on this thread for the tap's whole life.
            let Some(port) = CGEvent::tap_create(CGEventTapLocation::SessionEventTap, CGEventTapPlacement::HeadInsertEventTap, CGEventTapOptions::ListenOnly, interest, Some(on_event), std::ptr::null_mut()) else {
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
            CGEvent::tap_enable(&port, true);
            while !STOP.load(Ordering::Acquire) {
                // SAFETY: running this thread's own run loop for a bounded time.
                CFRunLoop::run_in_mode(kCFRunLoopDefaultMode, RUN_LOOP_TICK_SECONDS, false);
            }
            TAP_PORT.store(std::ptr::null_mut(), Ordering::Release);
            CGEvent::tap_enable(&port, false);
            run_loop.remove_source(Some(&source), kCFRunLoopDefaultMode);
            WATCHING.store(false, Ordering::Release);
        });
        if spawned.is_err() {
            WATCHING.store(false, Ordering::Release);
        }
    }

    /// Forwards trips to the main window for as long as the process lives; the
    /// first `watch` starts it. Each trip re-arms the tracker after it is sent.
    fn ensure_forwarder(app: &AppHandle) {
        if FORWARDER.swap(true, Ordering::AcqRel) {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                KILL_NOTIFY.notified().await;
                if let Ok(mut tracker) = TRACKER.lock() {
                    tracker.reset();
                }
                #[cfg(desktop)]
                crate::desktop_agent::stop_active_run("Esc ×2 急停");
                let _ = app.emit(super::COMPANION_KILL_EVENT, ());
            }
        });
    }

    pub fn escape_watch_status() -> EscapeWatchStatus {
        EscapeWatchStatus { watching: WATCHING.load(Ordering::Acquire), permission: listen_only_access() }
    }

    pub fn set_escape_watch(app: &AppHandle, enabled: bool) -> EscapeWatchStatus {
        if !enabled {
            STOP.store(true, Ordering::Release);
            return escape_watch_status();
        }
        STOP.store(false, Ordering::Release);
        ensure_forwarder(app);
        if !WATCHING.load(Ordering::Acquire) {
            if !listen_only_access() {
                request_listen_only_access();
            }
            if listen_only_access() {
                spawn_tap_thread();
            }
        }
        escape_watch_status()
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn the_window_is_the_one_freefall_uses() {
            assert_eq!(super::super::ESCAPE_WINDOW_MS, 1_000);
            assert_eq!(ESCAPE_KEYCODE, 53);
        }

        #[test]
        fn the_tracker_reports_the_live_state() {
            let status = escape_watch_status();
            assert_eq!(status.watching, WATCHING.load(Ordering::Acquire));
            // On a test runner without Input Monitoring this is false; the
            // point is that the query itself does not panic or prompt.
            let _ = status.permission;
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::EscapeWatchStatus;
    use tauri::AppHandle;

    pub fn escape_watch_status() -> EscapeWatchStatus {
        EscapeWatchStatus { watching: false, permission: false }
    }

    pub fn set_escape_watch(_app: &AppHandle, _enabled: bool) -> EscapeWatchStatus {
        escape_watch_status()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(!tracker.on_escape(2_001), "1001 ms apart is two single presses");
        assert!(!tracker.tripped());
        // The second press re-arms from its own time.
        assert!(tracker.on_escape(3_000));
    }

    #[test]
    fn exact_boundary_trips() {
        let mut tracker = EscapeTracker::default();
        assert!(!tracker.on_escape(5));
        assert!(tracker.on_escape(5 + ESCAPE_WINDOW_MS));
    }

    #[test]
    fn a_clock_that_goes_backwards_reads_as_a_single_press() {
        let mut tracker = EscapeTracker::default();
        assert!(!tracker.on_escape(900));
        assert!(!tracker.on_escape(100));
        assert!(!tracker.tripped());
        assert!(tracker.on_escape(1_000));
    }

    #[test]
    fn once_tripped_it_stays_quiet_until_reset() {
        let mut tracker = EscapeTracker::default();
        assert!(!tracker.on_escape(0));
        assert!(tracker.on_escape(10));
        assert!(!tracker.on_escape(20), "no second kill while the first is handled");
        assert!(!tracker.on_escape(30));
        assert!(tracker.tripped());
        tracker.reset();
        assert!(!tracker.tripped());
        assert!(!tracker.on_escape(40));
        assert!(tracker.on_escape(41));
    }

    #[test]
    fn a_slow_first_press_does_not_count_against_a_later_pair() {
        let mut tracker = EscapeTracker::default();
        assert!(!tracker.on_escape(0));
        assert!(!tracker.on_escape(5_000), "5 s later is a fresh press");
        assert!(tracker.on_escape(5_500), "and 500 ms after that one is a pair");
        assert!(!tracker.on_escape(6_200), "tripped: nothing more to say");
    }

    #[test]
    fn default_is_disarmed_and_the_max_clock_is_handled() {
        let mut tracker = EscapeTracker::default();
        assert!(!tracker.tripped());
        assert!(!tracker.on_escape(u128::MAX));
        assert!(tracker.on_escape(u128::MAX), "the same instant twice is a zero gap, no overflow");
        assert!(tracker.tripped());
    }

    #[test]
    fn non_escape_keys_never_arm_trip_or_lock_the_tracker() {
        let mut tracker = EscapeTracker::default();
        // Fast typing of normal keys must never trip or lock the kill switch.
        for (idx, code) in [0i64, 1, 2, 3, 49, 36].into_iter().enumerate() {
            assert!(!tracker.on_key_down(code, idx as u128 * 80));
            assert!(!tracker.tripped());
        }
        // A single Escape right after normal typing only arms; it does not trip.
        assert!(!tracker.on_key_down(ESCAPE_KEYCODE, 500));
        assert!(!tracker.tripped());
        // Another normal key between two Escapes does not break or falsely trip it.
        assert!(!tracker.on_key_down(49, 700));
        assert!(!tracker.tripped());
        // The second Escape inside 1000 ms still trips cleanly.
        assert!(tracker.on_key_down(ESCAPE_KEYCODE, 900));
        assert!(tracker.tripped());
    }
}
