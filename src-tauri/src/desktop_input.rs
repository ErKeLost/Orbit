//! Native tagged OS input executor modeled on Freefall's `EventPoster.swift` & `Executor.swift`.
//!
//! Why this replaces `xa11y::input_sim()` in `desktop_agent.rs`:
//! 1. `xa11y-macos 0.15.0`'s `pointer_down`/`pointer_up` hardcodes `Point::new(0, 0)`,
//!    sending clicks to the top-left Apple menu corner on macOS Quartz!
//! 2. `xa11y`'s `move_to` posts `MouseMoved` instead of `LeftMouseDragged`, breaking drag-and-drop.
//! 3. `xa11y` scrolls in `LINE` units (so passing 420px scrolls 420 lines!).
//! 4. `xa11y` passes `NULL` `CGEventSourceRef` and sets no `kCGEventSourceUserData` tag,
//!    making it impossible for a `CGEventTap` to distinguish Orbit's own input from human takeover.
//!
//! Every `CGEvent` posted here carries `ORBIT_EVENT_TAG` (`0x05C7_D1FE`) in
//! `kCGEventSourceUserData` and sets `localEventsSuppressionInterval = 0`.
//! Supports both system HID delivery (Drive) and per-PID delivery with AppKit
//! window-routing fields 91/92 (Background / Private Drive), plus safe
//! release-where-pressed on interrupt/stop.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::time::Duration;
use std::time::Instant;

/// Magic `kCGEventSourceUserData` tag applied to every CGEvent Orbit posts.
/// `killswitch::UserInputTap` and `native_overlay::OverlayPanel` ignore events
/// carrying this tag so Orbit never triggers its own human-takeover interrupt
/// or approves its own confirmation pill.
pub const ORBIT_EVENT_TAG: i64 = 0x05C7_D1FE;

/// Post-execution grace period (ms) during which `is_recently_posting()` stays
/// true, matching Freefall's `InjectedInput.swift` (0.3 s).
const POSTING_GRACE_MS: u64 = 300;

static POSTING: AtomicBool = AtomicBool::new(false);
static LAST_POSTED_MS: AtomicU64 = AtomicU64::new(0);

fn monotonic_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

pub fn is_our_event_tag(user_data: i64) -> bool {
    user_data == ORBIT_EVENT_TAG
}

pub fn is_recently_posting() -> bool {
    if POSTING.load(Ordering::Acquire) {
        return true;
    }
    let last = LAST_POSTED_MS.load(Ordering::Acquire);
    last > 0 && monotonic_ms().saturating_sub(last) < POSTING_GRACE_MS
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
struct PostingGuard;

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl PostingGuard {
    fn enter() -> Self {
        POSTING.store(true, Ordering::Release);
        LAST_POSTED_MS.store(monotonic_ms().max(1), Ordering::Release);
        Self
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl Drop for PostingGuard {
    fn drop(&mut self) {
        LAST_POSTED_MS.store(monotonic_ms().max(1), Ordering::Release);
        POSTING.store(false, Ordering::Release);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseBtn {
    Left,
    Right,
    Middle,
}

impl MouseBtn {
    pub fn from_str_lossy(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "right" => Self::Right,
            "middle" | "center" => Self::Middle,
            _ => Self::Left,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PostTarget {
    /// System HID event stream (Drive mode).
    System,
    /// Single process delivery via `CGEventPostToPid` / `PostMessageW` (Background / Private Drive).
    #[allow(dead_code)]
    Process(i32),
}

/// Freefall `ProcessIdentity` (`Capture.swift`, `win/owner.rs`, `linux/proc.rs`):
/// binds a target PID with its kernel creation timestamp so PID reuse can never hijack
/// Private capture or Background input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProcessIdentity {
    pub pid: i32,
    pub start_stamp: u64,
}

#[cfg(target_os = "macos")]
pub fn process_identity(pid: i32) -> Option<ProcessIdentity> {
    if pid <= 0 {
        return None;
    }
    #[repr(C)]
    struct ProcBsdShortInfo {
        pbsi_pid: u32,
        pbsi_ppid: u32,
        pbsi_pgid: u32,
        pbsi_status: u32,
        pbsi_comm: [u8; 16],
        pbsi_flags: u32,
        pbsi_uid: u32,
        pbsi_gid: u32,
        pbsi_ruid: u32,
        pbsi_rgid: u32,
        pbsi_svuid: u32,
        pbsi_svgid: u32,
        pbsi_rfu: u32,
    }
    // Use `sysctl` KERN_PROC_PID to read `kp_proc.p_starttime` (tv_sec, tv_usec).
    // On Darwin arm64/x86_64, `kinfo_proc` is 648 bytes with `p_starttime` at offset 0 (tv_sec i64, tv_usec i32).
    let mut mib = [1i32 /* CTL_KERN */, 14i32 /* KERN_PROC */, 1i32 /* KERN_PROC_PID */, pid];
    let mut buf = [0u8; 648];
    let mut len = buf.len();
    let rc = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            4,
            buf.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || len < 16 {
        return None;
    }
    let tv_sec = i64::from_ne_bytes(buf[0..8].try_into().ok()?);
    let tv_usec = i32::from_ne_bytes(buf[8..12].try_into().ok()?);
    let _ = std::mem::size_of::<ProcBsdShortInfo>();
    let stamp = ((tv_sec as u64).wrapping_mul(1_000_000)).wrapping_add(tv_usec as u64);
    Some(ProcessIdentity {
        pid,
        start_stamp: stamp.max(1),
    })
}

#[cfg(target_os = "windows")]
pub fn process_identity(pid: i32) -> Option<ProcessIdentity> {
    if pid <= 0 {
        return None;
    }
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
        if h.is_null() {
            return None;
        }
        let mut created = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut exit_t = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut kernel_t = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut user_t = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let ok = GetProcessTimes(h, &mut created, &mut exit_t, &mut kernel_t, &mut user_t);
        CloseHandle(h);
        if ok == 0 {
            return None;
        }
        let stamp = ((created.dwHighDateTime as u64) << 32) | (created.dwLowDateTime as u64);
        Some(ProcessIdentity {
            pid,
            start_stamp: stamp.max(1),
        })
    }
}

#[cfg(target_os = "linux")]
pub fn process_identity(pid: i32) -> Option<ProcessIdentity> {
    if pid <= 0 {
        return None;
    }
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after_comm = stat.rsplit_once(')')?.1;
    // Field 22 in /proc/pid/stat is index 19 after `)` (field 3 is index 0).
    let start_ticks: u64 = after_comm.split_whitespace().nth(19)?.parse().ok()?;
    Some(ProcessIdentity {
        pid,
        start_stamp: start_ticks.max(1),
    })
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn process_identity(pid: i32) -> Option<ProcessIdentity> {
    (pid > 0).then_some(ProcessIdentity { pid, start_stamp: 1 })
}

pub fn process_alive_as(ident: ProcessIdentity) -> bool {
    process_identity(ident.pid) == Some(ident)
}

#[derive(Default)]
struct HeldInputs {
    /// `(origin_x, origin_y, button, target)` while a mouse button is held down.
    mouse: Option<(f64, f64, MouseBtn, PostTarget)>,
    /// Currently held modifier / key virtual keycodes (macOS) for cleanup on stop.
    keys: Vec<(u16, PostTarget)>,
}

fn held_inputs() -> &'static Mutex<HeldInputs> {
    static HELD: OnceLock<Mutex<HeldInputs>> = OnceLock::new();
    HELD.get_or_init(|| Mutex::new(HeldInputs::default()))
}

#[allow(dead_code)]
pub fn has_held_inputs() -> bool {
    held_inputs()
        .lock()
        .map(|h| h.mouse.is_some() || !h.keys.is_empty())
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::ffi::c_void;

    type CGEventSourceRef = *mut c_void;
    type CGEventRef = *mut c_void;
    type CFTypeRef = *const c_void;
    type CFIndex = isize;

    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    const K_CG_EVENT_SOURCE_STATE_PRIVATE: i32 = -1;
    const K_CG_HID_EVENT_TAP: u32 = 0;

    // CGEventType
    const EV_LEFT_MOUSE_DOWN: u32 = 1;
    const EV_LEFT_MOUSE_UP: u32 = 2;
    const EV_RIGHT_MOUSE_DOWN: u32 = 3;
    const EV_RIGHT_MOUSE_UP: u32 = 4;
    const EV_MOUSE_MOVED: u32 = 5;
    const EV_LEFT_MOUSE_DRAGGED: u32 = 6;
    const EV_RIGHT_MOUSE_DRAGGED: u32 = 7;
    const EV_OTHER_MOUSE_DOWN: u32 = 25;
    const EV_OTHER_MOUSE_UP: u32 = 26;
    const EV_OTHER_MOUSE_DRAGGED: u32 = 27;

    // CGMouseButton
    const BTN_LEFT: u32 = 0;
    const BTN_RIGHT: u32 = 1;
    const BTN_CENTER: u32 = 2;

    // CGEventField
    const FIELD_MOUSE_CLICK_STATE: u32 = 1;
    const FIELD_EVENT_SOURCE_USER_DATA: u32 = 42;
    const FIELD_WINDOW_UNDER_POINTER: u32 = 91;
    const FIELD_WINDOW_THAT_CAN_HANDLE: u32 = 92;

    // CGEventFlags
    const FLAG_SHIFT: u64 = 0x0002_0000;
    const FLAG_CONTROL: u64 = 0x0004_0000;
    const FLAG_ALTERNATE: u64 = 0x0008_0000;
    const FLAG_COMMAND: u64 = 0x0010_0000;

    // CGScrollEventUnit
    const SCROLL_UNIT_PIXEL: u32 = 0;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT32_TYPE: CFIndex = 3;
    const K_CF_NUMBER_SINT64_TYPE: CFIndex = 4;
    const K_CF_NUMBER_FLOAT64_TYPE: CFIndex = 6;
    const K_CG_WINDOW_LIST_OPT: u32 = (1 << 0) | (1 << 4); // OnScreenOnly | ExcludeDesktopElements

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceCreate(state_id: i32) -> CGEventSourceRef;
        fn CGEventSourceSetUserData(source: CGEventSourceRef, user_data: i64);
        fn CGEventSourceSetLocalEventsSuppressionInterval(source: CGEventSourceRef, seconds: f64);
        fn CGEventCreate(source: CGEventSourceRef) -> CGEventRef;
        fn CGEventGetLocation(event: CGEventRef) -> CGPoint;
        fn CGEventSetLocation(event: CGEventRef, location: CGPoint);
        fn CGEventCreateMouseEvent(
            source: CGEventSourceRef,
            mouse_type: u32,
            mouse_cursor_position: CGPoint,
            mouse_button: u32,
        ) -> CGEventRef;
        fn CGEventCreateKeyboardEvent(
            source: CGEventSourceRef,
            virtual_key: u16,
            key_down: bool,
        ) -> CGEventRef;
        fn CGEventCreateScrollWheelEvent2(
            source: CGEventSourceRef,
            units: u32,
            wheel_count: u32,
            wheel1: i32,
            wheel2: i32,
            wheel3: i32,
        ) -> CGEventRef;
        fn CGEventKeyboardSetUnicodeString(
            event: CGEventRef,
            string_length: usize,
            unicode_string: *const u16,
        );
        fn CGEventSetIntegerValueField(event: CGEventRef, field: u32, value: i64);
        fn CGEventSetFlags(event: CGEventRef, flags: u64);
        fn CGEventPost(tap: u32, event: CGEventRef);
        fn CGEventPostToPid(pid: i32, event: CGEventRef);
        fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFTypeRef;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: CFTypeRef);
        fn CFArrayGetCount(array: CFTypeRef) -> CFIndex;
        fn CFArrayGetValueAtIndex(array: CFTypeRef, idx: CFIndex) -> CFTypeRef;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFNumberGetValue(num: CFTypeRef, the_type: CFIndex, value_ptr: *mut c_void) -> bool;
        fn CFStringCreateWithBytes(
            alloc: CFTypeRef,
            bytes: *const u8,
            num_bytes: CFIndex,
            encoding: u32,
            is_external: bool,
        ) -> CFTypeRef;
    }

    struct TaggedSource(CGEventSourceRef);

    impl TaggedSource {
        fn new() -> Result<Self, String> {
            unsafe {
                let src = CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_PRIVATE);
                if src.is_null() {
                    return Err("无法创建 CGEventSource".into());
                }
                CGEventSourceSetUserData(src, ORBIT_EVENT_TAG);
                CGEventSourceSetLocalEventsSuppressionInterval(src, 0.0);
                Ok(Self(src))
            }
        }
    }

    impl Drop for TaggedSource {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0.cast()) };
            }
        }
    }

    fn mouse_constants(btn: MouseBtn) -> (u32, u32, u32, u32) {
        match btn {
            MouseBtn::Left => (EV_LEFT_MOUSE_DOWN, EV_LEFT_MOUSE_UP, EV_LEFT_MOUSE_DRAGGED, BTN_LEFT),
            MouseBtn::Right => (EV_RIGHT_MOUSE_DOWN, EV_RIGHT_MOUSE_UP, EV_RIGHT_MOUSE_DRAGGED, BTN_RIGHT),
            MouseBtn::Middle => (EV_OTHER_MOUSE_DOWN, EV_OTHER_MOUSE_UP, EV_OTHER_MOUSE_DRAGGED, BTN_CENTER),
        }
    }

    /// Resolve the target process's on-screen normal window ID under `(x, y)` (or
    /// fallback to its frontmost normal window) so `CGEventPostToPid` can route
    /// background mouse clicks inside AppKit without WindowServer hit-testing.
    fn window_id_for_pid(pid: i32, x: f64, y: f64) -> Option<i64> {
        unsafe {
            let make_cf = |s: &str| {
                CFStringCreateWithBytes(
                    std::ptr::null(),
                    s.as_ptr(),
                    s.len() as CFIndex,
                    K_CF_STRING_ENCODING_UTF8,
                    false,
                )
            };
            let list = CGWindowListCopyWindowInfo(K_CG_WINDOW_LIST_OPT, 0);
            if list.is_null() {
                return None;
            }
            let k_pid = make_cf("kCGWindowOwnerPID");
            let k_layer = make_cf("kCGWindowLayer");
            let k_num = make_cf("kCGWindowNumber");
            let k_bounds = make_cf("kCGWindowBounds");
            let k_x = make_cf("X");
            let k_y = make_cf("Y");
            let k_w = make_cf("Width");
            let k_h = make_cf("Height");

            let count = CFArrayGetCount(list);
            let mut fallback = None;
            let mut matched = None;
            for i in 0..count {
                let dict = CFArrayGetValueAtIndex(list, i);
                if dict.is_null() {
                    continue;
                }
                let mut owner_pid = 0i32;
                let pv = CFDictionaryGetValue(dict, k_pid);
                if pv.is_null() || !CFNumberGetValue(pv, K_CF_NUMBER_SINT32_TYPE, (&mut owner_pid as *mut i32).cast()) {
                    continue;
                }
                if owner_pid != pid {
                    continue;
                }
                let mut layer = -1i32;
                let lv = CFDictionaryGetValue(dict, k_layer);
                if !lv.is_null() {
                    let _ = CFNumberGetValue(lv, K_CF_NUMBER_SINT32_TYPE, (&mut layer as *mut i32).cast());
                }
                if layer != 0 {
                    continue;
                }
                let mut wid = 0i64;
                let nv = CFDictionaryGetValue(dict, k_num);
                if nv.is_null() || !CFNumberGetValue(nv, K_CF_NUMBER_SINT64_TYPE, (&mut wid as *mut i64).cast()) {
                    continue;
                }
                if fallback.is_none() {
                    fallback = Some(wid);
                }
                let bv = CFDictionaryGetValue(dict, k_bounds);
                if !bv.is_null() {
                    let mut bx = 0.0f64;
                    let mut by = 0.0f64;
                    let mut bw = 0.0f64;
                    let mut bh = 0.0f64;
                    let rx = CFDictionaryGetValue(bv, k_x);
                    let ry = CFDictionaryGetValue(bv, k_y);
                    let rw = CFDictionaryGetValue(bv, k_w);
                    let rh = CFDictionaryGetValue(bv, k_h);
                    if !rx.is_null() && !ry.is_null() && !rw.is_null() && !rh.is_null() {
                        let _ = CFNumberGetValue(rx, K_CF_NUMBER_FLOAT64_TYPE, (&mut bx as *mut f64).cast());
                        let _ = CFNumberGetValue(ry, K_CF_NUMBER_FLOAT64_TYPE, (&mut by as *mut f64).cast());
                        let _ = CFNumberGetValue(rw, K_CF_NUMBER_FLOAT64_TYPE, (&mut bw as *mut f64).cast());
                        let _ = CFNumberGetValue(rh, K_CF_NUMBER_FLOAT64_TYPE, (&mut bh as *mut f64).cast());
                        if x >= bx && x < bx + bw && y >= by && y < by + bh {
                            matched = Some(wid);
                            break;
                        }
                    }
                }
            }
            for k in [k_pid, k_layer, k_num, k_bounds, k_x, k_y, k_w, k_h] {
                if !k.is_null() {
                    CFRelease(k);
                }
            }
            CFRelease(list);
            matched.or(fallback)
        }
    }

    unsafe fn deliver(ev: CGEventRef, target: PostTarget, flags: u64) {
        CGEventSetIntegerValueField(ev, FIELD_EVENT_SOURCE_USER_DATA, ORBIT_EVENT_TAG);
        CGEventSetFlags(ev, flags);
        match target {
            PostTarget::System => CGEventPost(K_CG_HID_EVENT_TAP, ev),
            PostTarget::Process(pid) => CGEventPostToPid(pid, ev),
        }
        CFRelease(ev.cast());
    }

    fn post_mouse_event(
        src: &TaggedSource,
        ev_type: u32,
        x: f64,
        y: f64,
        cg_btn: u32,
        click_state: Option<i64>,
        target: PostTarget,
    ) -> Result<(), String> {
        unsafe {
            let ev = CGEventCreateMouseEvent(src.0, ev_type, CGPoint { x, y }, cg_btn);
            if ev.is_null() {
                return Err("无法创建鼠标事件".into());
            }
            if let Some(cs) = click_state {
                CGEventSetIntegerValueField(ev, FIELD_MOUSE_CLICK_STATE, cs);
            }
            if let PostTarget::Process(pid) = target {
                if let Some(wid) = window_id_for_pid(pid, x, y) {
                    CGEventSetIntegerValueField(ev, FIELD_WINDOW_UNDER_POINTER, wid);
                    CGEventSetIntegerValueField(ev, FIELD_WINDOW_THAT_CAN_HANDLE, wid);
                }
            }
            deliver(ev, target, 0);
            Ok(())
        }
    }

    pub fn current_pointer() -> (f64, f64) {
        unsafe {
            let ev = CGEventCreate(std::ptr::null_mut());
            if ev.is_null() {
                return (640.0, 400.0);
            }
            let loc = CGEventGetLocation(ev);
            CFRelease(ev.cast());
            (loc.x, loc.y)
        }
    }

    pub fn move_to(x: f64, y: f64, target: PostTarget) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;
        post_mouse_event(&src, EV_MOUSE_MOVED, x, y, BTN_LEFT, None, target)
    }

    pub fn click(x: f64, y: f64, btn: MouseBtn, clicks: u32, target: PostTarget) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;
        let (down_ev, up_ev, _, cg_btn) = mouse_constants(btn);
        let count = clicks.clamp(1, 3);
        post_mouse_event(&src, EV_MOUSE_MOVED, x, y, BTN_LEFT, None, target)?;
        std::thread::sleep(Duration::from_millis(8));
        for n in 1..=count {
            post_mouse_event(&src, down_ev, x, y, cg_btn, Some(i64::from(n)), target)?;
            std::thread::sleep(Duration::from_millis(18));
            post_mouse_event(&src, up_ev, x, y, cg_btn, Some(i64::from(n)), target)?;
            if n < count {
                std::thread::sleep(Duration::from_millis(38));
            }
        }
        Ok(())
    }

    pub fn drag<F: Fn() -> bool>(
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        btn: MouseBtn,
        target: PostTarget,
        should_abort: F,
    ) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;
        let (down_ev, up_ev, drag_ev, cg_btn) = mouse_constants(btn);

        post_mouse_event(&src, EV_MOUSE_MOVED, x1, y1, BTN_LEFT, None, target)?;
        std::thread::sleep(Duration::from_millis(10));
        post_mouse_event(&src, down_ev, x1, y1, cg_btn, Some(1), target)?;
        if let Ok(mut h) = held_inputs().lock() {
            h.mouse = Some((x1, y1, btn, target));
        }
        std::thread::sleep(Duration::from_millis(35));

        let steps = 14usize;
        for i in 1..=steps {
            if should_abort() {
                // Freefall safe-release invariant: move back to where the button went down
                // before releasing, so aborting a drag never clicks the control under the cursor.
                let _ = post_mouse_event(&src, drag_ev, x1, y1, cg_btn, None, target);
                std::thread::sleep(Duration::from_millis(10));
                let _ = post_mouse_event(&src, up_ev, x1, y1, cg_btn, Some(1), target);
                if let Ok(mut h) = held_inputs().lock() {
                    h.mouse = None;
                }
                return Err("操作已中断".into());
            }
            let t = i as f64 / steps as f64;
            let px = x1 + (x2 - x1) * t;
            let py = y1 + (y2 - y1) * t;
            post_mouse_event(&src, drag_ev, px, py, cg_btn, None, target)?;
            std::thread::sleep(Duration::from_millis(12));
        }
        std::thread::sleep(Duration::from_millis(18));
        post_mouse_event(&src, up_ev, x2, y2, cg_btn, Some(1), target)?;
        if let Ok(mut h) = held_inputs().lock() {
            h.mouse = None;
        }
        Ok(())
    }

    pub fn scroll(x: f64, y: f64, dx_px: i32, dy_px: i32, target: PostTarget) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;
        let (px, py) = if x < 0.0 || y < 0.0 {
            current_pointer()
        } else {
            post_mouse_event(&src, EV_MOUSE_MOVED, x, y, BTN_LEFT, None, target)?;
            (x, y)
        };
        // Break large scrolls into smooth chunks of <= 120 px so apps don't drop or over-accelerate.
        let total_steps = ((dy_px.abs().max(dx_px.abs()) as f64) / 80.0).ceil().clamp(1.0, 12.0) as i32;
        let step_y = (-dy_px) / total_steps; // macOS Quartz: negative wheel1 scrolls down
        let rem_y = (-dy_px) % total_steps;
        let step_x = (-dx_px) / total_steps;
        let rem_x = (-dx_px) % total_steps;

        for i in 0..total_steps {
            let wy = step_y + if i == total_steps - 1 { rem_y } else { 0 };
            let wx = step_x + if i == total_steps - 1 { rem_x } else { 0 };
            unsafe {
                let ev = CGEventCreateScrollWheelEvent2(src.0, SCROLL_UNIT_PIXEL, 2, wy, wx, 0);
                if ev.is_null() {
                    return Err("无法创建滚轮事件".into());
                }
                CGEventSetLocation(ev, CGPoint { x: px, y: py });
                if let PostTarget::Process(pid) = target {
                    if let Some(wid) = window_id_for_pid(pid, px, py) {
                        CGEventSetIntegerValueField(ev, FIELD_WINDOW_UNDER_POINTER, wid);
                        CGEventSetIntegerValueField(ev, FIELD_WINDOW_THAT_CAN_HANDLE, wid);
                    }
                }
                deliver(ev, target, 0);
            }
            if total_steps > 1 {
                std::thread::sleep(Duration::from_millis(8));
            }
        }
        Ok(())
    }

    fn post_key(src: &TaggedSource, keycode: u16, down: bool, flags: u64, target: PostTarget) -> Result<(), String> {
        unsafe {
            let ev = CGEventCreateKeyboardEvent(src.0, keycode, down);
            if ev.is_null() {
                return Err(format!("无法创建键盘事件 keycode={keycode}"));
            }
            deliver(ev, target, flags);
            Ok(())
        }
    }

    fn post_unicode_chunk(src: &TaggedSource, units: &[u16], target: PostTarget) -> Result<(), String> {
        if units.is_empty() {
            return Ok(());
        }
        unsafe {
            for down in [true, false] {
                let ev = CGEventCreateKeyboardEvent(src.0, 0, down);
                if ev.is_null() {
                    return Err("无法创建 Unicode 键盘事件".into());
                }
                CGEventKeyboardSetUnicodeString(ev, units.len(), units.as_ptr());
                deliver(ev, target, 0);
            }
        }
        Ok(())
    }

    pub fn type_text<F: Fn() -> bool>(
        text: &str,
        target: PostTarget,
        calculator_mode: bool,
        should_abort: F,
    ) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;

        if calculator_mode {
            for ch in text.chars() {
                if should_abort() {
                    return Err("输入已中断".into());
                }
                match ch {
                    '\n' | '\r' | '=' => {
                        post_key(&src, 36, true, 0, target)?;
                        post_key(&src, 36, false, 0, target)?;
                    }
                    '+' => {
                        post_key(&src, 24, true, FLAG_SHIFT, target)?;
                        post_key(&src, 24, false, FLAG_SHIFT, target)?;
                    }
                    '*' | '×' => {
                        post_key(&src, 28, true, FLAG_SHIFT, target)?;
                        post_key(&src, 28, false, FLAG_SHIFT, target)?;
                    }
                    '÷' => {
                        post_key(&src, 44, true, 0, target)?;
                        post_key(&src, 44, false, 0, target)?;
                    }
                    ' ' => {}
                    c => {
                        let units: Vec<u16> = c.to_string().encode_utf16().collect();
                        post_unicode_chunk(&src, &units, target)?;
                    }
                }
                std::thread::sleep(Duration::from_millis(24));
            }
            return Ok(());
        }

        // Split on newlines so `\n` sends a real Return key event; chunk UTF-16
        // into <= 20 code units (Quartz's per-event limit) and check abort + Private Drive
        // focus guard between chunks (`Executor.swift:343, 377`).
        let mut lines = text.split('\n').peekable();
        while let Some(seg) = lines.next() {
            let units: Vec<u16> = seg.encode_utf16().collect();
            for chunk in units.chunks(20) {
                if should_abort() {
                    return Err("输入已中断".into());
                }
                post_unicode_chunk(&src, chunk, target)?;
                std::thread::sleep(Duration::from_millis(6));
            }
            if lines.peek().is_some() {
                if should_abort() {
                    return Err("输入已中断".into());
                }
                post_key(&src, 36, true, 0, target)?;
                std::thread::sleep(Duration::from_millis(12));
                post_key(&src, 36, false, 0, target)?;
                std::thread::sleep(Duration::from_millis(12));
            }
        }
        Ok(())
    }

    fn mouse_types(btn: MouseBtn) -> (u32, u32, u32) {
        match btn {
            MouseBtn::Left => (EV_LEFT_MOUSE_DOWN, EV_LEFT_MOUSE_UP, BTN_LEFT),
            MouseBtn::Right => (EV_RIGHT_MOUSE_DOWN, EV_RIGHT_MOUSE_UP, BTN_RIGHT),
            MouseBtn::Middle => (EV_OTHER_MOUSE_DOWN, EV_OTHER_MOUSE_UP, BTN_CENTER),
        }
    }

    /// Freefall Private Drive click-occlusion guard (`Executor.swift:80-131`):
    /// returns `true` when another app's on-screen layer-0 window covers `(x, y)` above `target_pid`
    /// (never leaks the covering app's name).
    pub fn is_point_occluded_for_pid(target_pid: i32, x: f64, y: f64) -> bool {
        let own_pid = std::process::id() as i32;
        unsafe {
            let list = CGWindowListCopyWindowInfo(K_CG_WINDOW_LIST_OPT, 0);
            if list.is_null() {
                return false;
            }
            let make_cf = |s: &str| {
                CFStringCreateWithBytes(
                    std::ptr::null(),
                    s.as_ptr(),
                    s.len() as CFIndex,
                    K_CF_STRING_ENCODING_UTF8,
                    false,
                )
            };
            let k_pid = make_cf("kCGWindowOwnerPID");
            let k_layer = make_cf("kCGWindowLayer");
            let k_bounds = make_cf("kCGWindowBounds");
            let k_x = make_cf("X");
            let k_y = make_cf("Y");
            let k_w = make_cf("Width");
            let k_h = make_cf("Height");
            let count = CFArrayGetCount(list);
            let mut occluded = false;
            for i in 0..count {
                let dict = CFArrayGetValueAtIndex(list, i);
                if dict.is_null() {
                    continue;
                }
                let mut layer = 0i32;
                let lv = CFDictionaryGetValue(dict, k_layer);
                if !lv.is_null() {
                    let _ = CFNumberGetValue(lv, K_CF_NUMBER_SINT32_TYPE, (&mut layer as *mut i32).cast());
                }
                if layer != 0 {
                    continue;
                }
                let mut owner_pid = 0i32;
                let pv = CFDictionaryGetValue(dict, k_pid);
                if pv.is_null()
                    || !CFNumberGetValue(pv, K_CF_NUMBER_SINT32_TYPE, (&mut owner_pid as *mut i32).cast())
                {
                    continue;
                }
                if owner_pid == own_pid {
                    continue;
                }
                let bv = CFDictionaryGetValue(dict, k_bounds);
                if bv.is_null() {
                    continue;
                }
                let (mut wx, mut wy, mut ww, mut wh) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
                let rx = CFDictionaryGetValue(bv, k_x);
                let ry = CFDictionaryGetValue(bv, k_y);
                let rw = CFDictionaryGetValue(bv, k_w);
                let rh = CFDictionaryGetValue(bv, k_h);
                if rx.is_null() || ry.is_null() || rw.is_null() || rh.is_null() {
                    continue;
                }
                let _ = CFNumberGetValue(rx, K_CF_NUMBER_FLOAT64_TYPE, (&mut wx as *mut f64).cast());
                let _ = CFNumberGetValue(ry, K_CF_NUMBER_FLOAT64_TYPE, (&mut wy as *mut f64).cast());
                let _ = CFNumberGetValue(rw, K_CF_NUMBER_FLOAT64_TYPE, (&mut ww as *mut f64).cast());
                let _ = CFNumberGetValue(rh, K_CF_NUMBER_FLOAT64_TYPE, (&mut wh as *mut f64).cast());
                if ww <= 1.0 || wh <= 1.0 {
                    continue;
                }
                if x >= wx && x <= wx + ww && y >= wy && y <= wy + wh {
                    occluded = owner_pid != target_pid;
                    break;
                }
            }
            for k in [k_pid, k_layer, k_bounds, k_x, k_y, k_w, k_h] {
                if !k.is_null() {
                    CFRelease(k);
                }
            }
            CFRelease(list);
            occluded
        }
    }

    /// Hold a single key down until `release_key` or `release_all_held` (Freefall `hold KEY`).
    pub fn hold_key(key: &str, target: PostTarget) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;
        let tok = key.trim().to_ascii_lowercase();
        let (code, flag) = if let Some((f, c)) = modifier_key(&tok) {
            (c, f)
        } else {
            resolve_macos_keycode(&tok).ok_or_else(|| format!("不支持的按键：{key}"))?
        };
        if let Ok(mut h) = held_inputs().lock() {
            if !h.keys.iter().any(|&(c, _)| c == code) {
                h.keys.push((code, target));
            }
        }
        post_key(&src, code, true, flag, target)
    }

    /// Release a held key (or `"all"` to release all held keys & mouse).
    pub fn release_key(key: &str, target: PostTarget) -> Result<(), String> {
        if key.trim().eq_ignore_ascii_case("all") {
            release_all_held();
            return Ok(());
        }
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;
        let tok = key.trim().to_ascii_lowercase();
        let (code, _) = if let Some((_, c)) = modifier_key(&tok) {
            (c, 0)
        } else {
            resolve_macos_keycode(&tok).ok_or_else(|| format!("不支持的按键：{key}"))?
        };
        if let Ok(mut h) = held_inputs().lock() {
            h.keys.retain(|&(c, _)| c != code);
        }
        post_key(&src, code, false, 0, target)
    }

    /// Press and hold a mouse button at current pointer (Freefall `hold mouse [left|right|middle]`).
    pub fn hold_mouse(btn: MouseBtn, target: PostTarget) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;
        let (x, y) = current_pointer();
        if let Ok(mut h) = held_inputs().lock() {
            h.mouse = Some((x, y, btn, target));
        }
        let (down_ty, _, cg_btn) = mouse_types(btn);
        post_mouse_event(&src, down_ty, x, y, cg_btn, Some(1), target)
    }

    /// Release a held mouse button at current pointer (or `release_all_held` safely at origin on abort).
    pub fn release_mouse(target: PostTarget) -> Result<(), String> {
        let held = held_inputs().lock().ok().and_then(|mut h| h.mouse.take());
        let Some((_, _, btn, orig_target)) = held else {
            return Ok(());
        };
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;
        let (x, y) = current_pointer();
        let (_, up_ty, cg_btn) = mouse_types(btn);
        let deliver_target = if matches!(target, PostTarget::Process(_)) {
            target
        } else {
            orig_target
        };
        post_mouse_event(&src, up_ty, x, y, cg_btn, Some(1), deliver_target)
    }

    pub fn press_chord(spec: &str, target: PostTarget) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let src = TaggedSource::new()?;

        let tokens = split_chord_tokens(spec);
        if tokens.is_empty() {
            return Err("按键为空".into());
        }

        let mut flags = 0u64;
        let mut modifier_codes: Vec<u16> = Vec::new();
        let mut main_key: Option<(u16, u64)> = None;

        for (idx, tok) in tokens.iter().enumerate() {
            let is_last = idx + 1 == tokens.len();
            if let Some((flag, code)) = modifier_key(tok) {
                flags |= flag;
                modifier_codes.push(code);
                if is_last && main_key.is_none() {
                    main_key = Some((code, 0));
                }
            } else {
                let (code, extra_flag) = resolve_macos_keycode(tok)
                    .ok_or_else(|| format!("不支持的按键：{tok}"))?;
                main_key = Some((code, extra_flag));
            }
        }

        let Some((key_code, extra_flag)) = main_key else {
            return Err(format!("无法解析按键组合：{spec}"));
        };
        let total_flags = flags | extra_flag;

        // Press modifiers down in order
        if let Ok(mut h) = held_inputs().lock() {
            for &mc in &modifier_codes {
                h.keys.push((mc, target));
            }
        }
        for &mc in &modifier_codes {
            if mc != key_code {
                post_key(&src, mc, true, total_flags, target)?;
            }
        }
        if extra_flag & FLAG_SHIFT != 0 && !modifier_codes.contains(&56) {
            post_key(&src, 56, true, total_flags, target)?;
        }

        post_key(&src, key_code, true, total_flags, target)?;
        std::thread::sleep(Duration::from_millis(16));
        post_key(&src, key_code, false, total_flags, target)?;

        if extra_flag & FLAG_SHIFT != 0 && !modifier_codes.contains(&56) {
            post_key(&src, 56, false, 0, target)?;
        }
        for &mc in modifier_codes.iter().rev() {
            if mc != key_code {
                post_key(&src, mc, false, 0, target)?;
            }
        }
        if let Ok(mut h) = held_inputs().lock() {
            h.keys.clear();
        }
        Ok(())
    }

    /// Release any held mouse button (moving back to `pressed_at` first!) and held keys.
    pub fn release_all_held() {
        let snapshot = held_inputs().lock().ok().map(|mut h| {
            let mouse = h.mouse.take();
            let keys = std::mem::take(&mut h.keys);
            (mouse, keys)
        });
        let Some((mouse, keys)) = snapshot else { return };
        if mouse.is_none() && keys.is_empty() {
            return;
        }
        let Ok(src) = TaggedSource::new() else { return };
        let _guard = PostingGuard::enter();
        if let Some((ox, oy, btn, target)) = mouse {
            let (_, up_ev, drag_ev, cg_btn) = mouse_constants(btn);
            let _ = post_mouse_event(&src, drag_ev, ox, oy, cg_btn, None, target);
            std::thread::sleep(Duration::from_millis(8));
            let _ = post_mouse_event(&src, up_ev, ox, oy, cg_btn, Some(1), target);
        }
        for (kc, target) in keys.into_iter().rev() {
            let _ = post_key(&src, kc, false, 0, target);
        }
    }

    fn modifier_key(tok: &str) -> Option<(u64, u16)> {
        match tok {
            "cmd" | "command" | "meta" | "super" => Some((FLAG_COMMAND, 55)),
            "shift" => Some((FLAG_SHIFT, 56)),
            "alt" | "option" => Some((FLAG_ALTERNATE, 58)),
            "ctrl" | "control" => Some((FLAG_CONTROL, 59)),
            _ => None,
        }
    }

    /// Split a chord like `cmd+shift+t`, `cmd++`, or `+` cleanly into lowercase tokens.
    pub(super) fn split_chord_tokens(spec: &str) -> Vec<String> {
        let trimmed = spec.trim();
        if trimmed == "+" {
            return vec!["+".into()];
        }
        let mut out = Vec::new();
        let mut cur = String::new();
        let chars: Vec<char> = trimmed.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            if chars[i] == '+' {
                if !cur.trim().is_empty() {
                    out.push(cur.trim().to_ascii_lowercase());
                    cur.clear();
                } else if i + 1 == chars.len() {
                    // Trailing `+` in e.g. `cmd++`
                    out.push("+".into());
                }
            } else {
                cur.push(chars[i]);
            }
            i += 1;
        }
        if !cur.trim().is_empty() {
            out.push(cur.trim().to_ascii_lowercase());
        }
        out
    }

    /// Resolve a single-char key dynamically against the active macOS Carbon TIS keyboard
    /// layout (AZERTY, QWERTZ, ISO, etc.) via `UCKeyTranslate`, falling back to the ASCII-capable
    /// layout for non-Latin input sources (1:1 port of Freefall `KeyboardLayout.swift`).
    fn resolve_tis_char_keycode(ch: char) -> Option<(u16, u64)> {
        #[link(name = "Carbon", kind = "framework")]
        extern "C" {
            fn TISCopyCurrentKeyboardLayoutInputSource() -> *const c_void;
            fn TISCopyCurrentASCIICapableKeyboardLayoutInputSource() -> *const c_void;
            fn TISGetInputSourceProperty(source: *const c_void, key: *const c_void) -> *const c_void;
            static kTISPropertyUnicodeKeyLayoutData: *const c_void;
            fn LMGetKbdType() -> u8;
            fn UCKeyTranslate(
                key_layout_ptr: *const c_void,
                virtual_key_code: u16,
                key_action: u16,
                modifier_key_state: u32,
                keyboard_type: u32,
                key_translate_options: u32,
                dead_key_state: *mut u32,
                max_string_length: usize,
                actual_string_length: *mut usize,
                unicode_string: *mut u16,
            ) -> i32;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            fn CFDataGetBytePtr(the_data: *const c_void) -> *const u8;
        }

        const K_UC_KEY_ACTION_DOWN: u16 = 0;
        const K_UC_KEY_TRANSLATE_NO_DEAD_KEYS_BIT: u32 = 1;
        const MOD_NONE: u32 = 0;
        const MOD_SHIFT: u32 = 2; // (shiftKey >> 8) & 0xFF == 0x02

        let target_low = ch.to_lowercase().next().unwrap_or(ch);
        let probe_layout = |source: *const c_void| -> Option<(u16, u64)> {
            if source.is_null() {
                return None;
            }
            let data = unsafe { TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) };
            if data.is_null() {
                return None;
            }
            let layout_ptr = unsafe { CFDataGetBytePtr(data) as *const c_void };
            if layout_ptr.is_null() {
                return None;
            }
            let kbd_type = unsafe { LMGetKbdType() } as u32;
            for (mod_state, flag) in [(MOD_NONE, 0u64), (MOD_SHIFT, FLAG_SHIFT)] {
                for vk in 0u16..128 {
                    let mut dead_state: u32 = 0;
                    let mut actual_len: usize = 0;
                    let mut buf = [0u16; 4];
                    let rc = unsafe {
                        UCKeyTranslate(
                            layout_ptr,
                            vk,
                            K_UC_KEY_ACTION_DOWN,
                            mod_state,
                            kbd_type,
                            K_UC_KEY_TRANSLATE_NO_DEAD_KEYS_BIT,
                            &mut dead_state,
                            buf.len(),
                            &mut actual_len,
                            buf.as_mut_ptr(),
                        )
                    };
                    if rc == 0 && actual_len == 1 {
                        if let Some(got) = char::from_u32(buf[0] as u32) {
                            if got == ch || (mod_state == MOD_NONE && got.to_lowercase().next() == Some(target_low)) {
                                return Some((vk, flag));
                            }
                        }
                    }
                }
            }
            None
        };

        unsafe {
            let cur = TISCopyCurrentKeyboardLayoutInputSource();
            let hit = probe_layout(cur);
            if !cur.is_null() {
                CFRelease(cur);
            }
            if hit.is_some() {
                return hit;
            }
            let ascii = TISCopyCurrentASCIICapableKeyboardLayoutInputSource();
            let hit2 = probe_layout(ascii);
            if !ascii.is_null() {
                CFRelease(ascii);
            }
            hit2
        }
    }

    /// macOS dynamic TIS keyboard layout + ANSI virtual keycode fallback.
    pub(super) fn resolve_macos_keycode(tok: &str) -> Option<(u16, u64)> {
        // For single printable ASCII letters/punctuation (except space/special names),
        // consult active Carbon TIS layout first so AZERTY/QWERTZ/ISO layouts work 1:1.
        let mut chars = tok.chars();
        if let (Some(ch), None) = (chars.next(), chars.next()) {
            if ch.is_ascii_graphic() {
                if let Some(hit) = resolve_tis_char_keycode(ch) {
                    return Some(hit);
                }
            }
        }
        Some(match tok {
            "a" => (0, 0),
            "s" => (1, 0),
            "d" => (2, 0),
            "f" => (3, 0),
            "h" => (4, 0),
            "g" => (5, 0),
            "z" => (6, 0),
            "x" => (7, 0),
            "c" => (8, 0),
            "v" => (9, 0),
            "b" => (11, 0),
            "q" => (12, 0),
            "w" => (13, 0),
            "e" => (14, 0),
            "r" => (15, 0),
            "y" => (16, 0),
            "t" => (17, 0),
            "1" => (18, 0),
            "2" => (19, 0),
            "3" => (20, 0),
            "4" => (21, 0),
            "6" => (22, 0),
            "5" => (23, 0),
            "=" | "equal" | "equals" | "kp_equal" => (24, 0),
            "+" | "plus" | "kp_add" | "add" => (24, FLAG_SHIFT),
            "9" => (25, 0),
            "7" => (26, 0),
            "-" | "minus" | "kp_subtract" => (27, 0),
            "_" => (27, FLAG_SHIFT),
            "8" => (28, 0),
            "*" | "kp_multiply" | "multiply" => (28, FLAG_SHIFT),
            "0" => (29, 0),
            "]" => (30, 0),
            "o" => (31, 0),
            "u" => (32, 0),
            "[" => (33, 0),
            "i" => (34, 0),
            "p" => (35, 0),
            "return" | "enter" | "kp_enter" | "numpad_enter" => (36, 0),
            "l" => (37, 0),
            "j" => (38, 0),
            "'" | "quote" => (39, 0),
            "k" => (40, 0),
            ";" | "semicolon" => (41, 0),
            "\\" | "backslash" => (42, 0),
            "," | "comma" => (43, 0),
            "/" | "slash" | "kp_divide" | "divide" => (44, 0),
            "n" => (45, 0),
            "m" => (46, 0),
            "." | "period" => (47, 0),
            "tab" => (48, 0),
            "space" => (49, 0),
            "`" | "grave" => (50, 0),
            "backspace" => (51, 0),
            "escape" | "esc" => (53, 0),
            "f17" => (64, 0),
            "f18" => (79, 0),
            "f19" => (80, 0),
            "f20" => (90, 0),
            "f5" => (96, 0),
            "f6" => (97, 0),
            "f7" => (98, 0),
            "f3" => (99, 0),
            "f8" => (100, 0),
            "f9" => (101, 0),
            "f11" => (103, 0),
            "f13" => (105, 0),
            "f16" => (106, 0),
            "f14" => (107, 0),
            "f10" => (109, 0),
            "f12" => (111, 0),
            "f15" => (113, 0),
            "home" => (115, 0),
            "pageup" => (116, 0),
            "delete" | "del" | "forwarddelete" => (117, 0),
            "f4" => (118, 0),
            "end" => (119, 0),
            "f2" => (120, 0),
            "pagedown" => (121, 0),
            "f1" => (122, 0),
            "left" | "arrowleft" => (123, 0),
            "right" | "arrowright" => (124, 0),
            "down" | "arrowdown" => (125, 0),
            "up" | "arrowup" => (126, 0),
            _ => return None,
        })
    }
}

#[cfg(target_os = "macos")]
pub use macos::{
    click, current_pointer, drag, hold_key, hold_mouse, is_point_occluded_for_pid, move_to,
    press_chord, release_all_held, release_key, release_mouse, scroll, type_text,
};

#[cfg(target_os = "windows")]
#[allow(clashing_extern_declarations, clippy::upper_case_acronyms)]
mod win32 {
    use super::*;
    use std::ffi::c_void;

    const INPUT_MOUSE: u32 = 0;
    const INPUT_KEYBOARD: u32 = 1;

    const MOUSEEVENTF_MOVE: u32 = 0x0001;
    const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
    const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
    const MOUSEEVENTF_RIGHTDOWN: u32 = 0x0008;
    const MOUSEEVENTF_RIGHTUP: u32 = 0x0010;
    const MOUSEEVENTF_MIDDLEDOWN: u32 = 0x0020;
    const MOUSEEVENTF_MIDDLEUP: u32 = 0x0040;
    const MOUSEEVENTF_WHEEL: u32 = 0x0800;
    const MOUSEEVENTF_HWHEEL: u32 = 0x1000;
    const MOUSEEVENTF_VIRTUALDESK: u32 = 0x4000;
    const MOUSEEVENTF_ABSOLUTE: u32 = 0x8000;

    const KEYEVENTF_EXTENDEDKEY: u32 = 0x0001;
    const KEYEVENTF_KEYUP: u32 = 0x0002;
    const KEYEVENTF_UNICODE: u32 = 0x0004;

    const SM_XVIRTUALSCREEN: i32 = 76;
    const SM_YVIRTUALSCREEN: i32 = 77;
    const SM_CXVIRTUALSCREEN: i32 = 78;
    const SM_CYVIRTUALSCREEN: i32 = 79;

    const VK_BACK: u16 = 0x08;
    const VK_TAB: u16 = 0x09;
    const VK_RETURN: u16 = 0x0D;
    const VK_LSHIFT: u16 = 0xA0;
    const VK_LCONTROL: u16 = 0xA2;
    const VK_LMENU: u16 = 0xA4;
    const VK_LWIN: u16 = 0x5B;

    const EXTRA_INFO: usize = ORBIT_EVENT_TAG as usize;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct MOUSEINPUT {
        dx: i32,
        dy: i32,
        mouse_data: u32,
        dw_flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct KEYBDINPUT {
        w_vk: u16,
        w_scan: u16,
        dw_flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct HARDWAREINPUT {
        u_msg: u32,
        w_param_l: u16,
        w_param_h: u16,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union INPUT_UNION {
        mi: MOUSEINPUT,
        ki: KEYBDINPUT,
        hi: HARDWAREINPUT,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct INPUT {
        r#type: u32,
        u: INPUT_UNION,
    }

    #[link(name = "user32")]
    extern "system" {
        fn SendInput(c_inputs: u32, p_inputs: *const INPUT, cb_size: i32) -> u32;
        fn GetCursorPos(lp_point: *mut POINT) -> i32;
        fn GetSystemMetrics(n_index: i32) -> i32;
        fn GetForegroundWindow() -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn GetKeyboardLayout(id_thread: u32) -> *mut c_void;
        fn VkKeyScanExW(ch: u16, dwhkl: *mut c_void) -> i16;
    }

    fn virtual_screen() -> (i32, i32, i32, i32) {
        unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1),
                GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1),
            )
        }
    }

    /// Exact Freefall `clients/windows/src/keys.rs` 0..65535 virtual-desk mapping.
    fn to_abs_coord(point: f64, origin: i32, size: i32) -> i32 {
        let pixel = (point.floor() as i64 - origin as i64).clamp(0, (size as i64 - 1).max(0));
        ((((pixel as f64 + 0.5) * 65536.0 / size.max(1) as f64) - 0.5).ceil() as i32).clamp(0, 65535)
    }

    fn make_mouse(dx: i32, dy: i32, data: i32, flags: u32) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            u: INPUT_UNION {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouse_data: data as u32,
                    dw_flags: flags,
                    time: 0,
                    dw_extra_info: EXTRA_INFO,
                },
            },
        }
    }

    fn make_key(vk: u16, scan: u16, flags: u32) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            u: INPUT_UNION {
                ki: KEYBDINPUT {
                    w_vk: vk,
                    w_scan: scan,
                    dw_flags: flags,
                    time: 0,
                    dw_extra_info: EXTRA_INFO,
                },
            },
        }
    }

    fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
        if inputs.is_empty() {
            return Ok(());
        }
        let sent = unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            )
        };
        if sent == 0 {
            return Err("Windows SendInput 被拦截（目标窗口可能是管理员权限进程）".into());
        }
        Ok(())
    }

    fn btn_flags(btn: MouseBtn) -> (u32, u32) {
        match btn {
            MouseBtn::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            MouseBtn::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            MouseBtn::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        }
    }

    pub fn current_pointer() -> (f64, f64) {
        let mut pt = POINT::default();
        unsafe {
            if GetCursorPos(&mut pt) != 0 {
                return (pt.x as f64, pt.y as f64);
            }
        }
        (640.0, 400.0)
    }

    const WM_LBUTTONDOWN: u32 = 0x0201;
    const WM_LBUTTONUP: u32 = 0x0202;
    const WM_RBUTTONDOWN: u32 = 0x0204;
    const WM_RBUTTONUP: u32 = 0x0205;
    const WM_MBUTTONDOWN: u32 = 0x0207;
    const WM_MBUTTONUP: u32 = 0x0208;
    const WM_MOUSEWHEEL: u32 = 0x020A;
    const WM_KEYDOWN: u32 = 0x0100;
    const WM_KEYUP: u32 = 0x0101;
    const WM_CHAR: u32 = 0x0102;
    const MK_LBUTTON: usize = 0x0001;
    const MK_RBUTTON: usize = 0x0002;
    const MK_MBUTTON: usize = 0x0010;
    const WINDOWS_DRIVE_TYPE_CHARS: usize = 1_000;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct RectWin {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn PostMessageW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn EnumWindows(
            callback: unsafe extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn GetWindowRect(hwnd: *mut c_void, rect: *mut RectWin) -> i32;
        fn ScreenToClient(hwnd: *mut c_void, pt: *mut PointWin) -> i32;
        fn ChildWindowFromPointEx(hwnd: *mut c_void, pt: PointWin, flags: u32) -> *mut c_void;
        fn GetAsyncKeyState(vkey: i32) -> i16;
        fn MapVirtualKeyW(code: u32, map_type: u32) -> u32;
    }

    /// Freefall `modifier_guard` (`clients/windows/src/keys.rs`): refuse Drive input while
    /// the human is physically holding Shift / Ctrl / Alt / Win.
    fn user_holding_modifier() -> bool {
        const MOD_VKS: &[i32] = &[0x10, 0x11, 0x12, 0x5B, 0x5C]; // Shift, Ctrl, Alt, LWin, RWin
        unsafe { MOD_VKS.iter().any(|&vk| (GetAsyncKeyState(vk) as u16 & 0x8000) != 0) }
    }

    /// Find the topmost visible window of `pid` (preferring one containing `(x, y)`),
    /// for Freefall Windows Background `PostMessageW` delivery (`clients/windows/src/background.rs`).
    fn find_window_for_pid(pid: i32, pt: Option<(f64, f64)>) -> Option<*mut c_void> {
        struct Search {
            pid: u32,
            pt: Option<(i32, i32)>,
            exact: *mut c_void,
            fallback: *mut c_void,
        }
        unsafe extern "system" fn enum_cb(hwnd: *mut c_void, lparam: isize) -> i32 {
            let st = &mut *(lparam as *mut Search);
            if IsWindowVisible(hwnd) == 0 {
                return 1;
            }
            let mut owner: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut owner);
            if owner != st.pid {
                return 1;
            }
            if st.fallback.is_null() {
                st.fallback = hwnd;
            }
            if let Some((px, py)) = st.pt {
                let mut r = RectWin { left: 0, top: 0, right: 0, bottom: 0 };
                if GetWindowRect(hwnd, &mut r) != 0
                    && px >= r.left
                    && px < r.right
                    && py >= r.top
                    && py < r.bottom
                {
                    st.exact = hwnd;
                    return 0;
                }
            }
            1
        }
        let mut st = Search {
            pid: pid as u32,
            pt: pt.map(|(x, y)| (x.round() as i32, y.round() as i32)),
            exact: std::ptr::null_mut(),
            fallback: std::ptr::null_mut(),
        };
        unsafe {
            EnumWindows(enum_cb, (&mut st as *mut Search) as isize);
        }
        if !st.exact.is_null() {
            Some(st.exact)
        } else if !st.fallback.is_null() {
            Some(st.fallback)
        } else {
            None
        }
    }

    fn resolve_child_client_pt(top_hwnd: *mut c_void, x: f64, y: f64) -> (*mut c_void, isize) {
        let mut pt = PointWin { x: x.round() as i32, y: y.round() as i32 };
        unsafe {
            ScreenToClient(top_hwnd, &mut pt);
            let child = ChildWindowFromPointEx(top_hwnd, pt, 0x0001 | 0x0002 /* CWP_SKIPINVISIBLE | CWP_SKIPDISABLED */);
            let target = if !child.is_null() && child != top_hwnd {
                let mut cpt = PointWin { x: x.round() as i32, y: y.round() as i32 };
                ScreenToClient(child, &mut cpt);
                pt = cpt;
                child
            } else {
                top_hwnd
            };
            let lp = (((pt.y as i16) as u16 as usize) << 16) | ((pt.x as i16) as u16 as usize);
            (target, lp as isize)
        }
    }

    pub fn is_point_occluded_for_pid(target_pid: i32, x: f64, y: f64) -> bool {
        // Check whether foreground window at (x, y) belongs to target_pid
        unsafe {
            let fg = GetForegroundWindow();
            if fg.is_null() {
                return false;
            }
            let mut fg_pid: u32 = 0;
            GetWindowThreadProcessId(fg, &mut fg_pid);
            let mut r = RectWin { left: 0, top: 0, right: 0, bottom: 0 };
            if GetWindowRect(fg, &mut r) != 0 {
                let xi = x.round() as i32;
                let yi = y.round() as i32;
                if xi >= r.left && xi < r.right && yi >= r.top && yi < r.bottom {
                    return fg_pid != target_pid as u32;
                }
            }
            false
        }
    }

    pub fn move_to(x: f64, y: f64, target: PostTarget) -> Result<(), String> {
        if matches!(target, PostTarget::Process(_)) {
            return Ok(()); // Background mode never moves the physical pointer!
        }
        let _guard = PostingGuard::enter();
        let (ox, oy, w, h) = virtual_screen();
        let ax = to_abs_coord(x, ox, w);
        let ay = to_abs_coord(y, oy, h);
        send_inputs(&[make_mouse(
            ax,
            ay,
            0,
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        )])
    }

    pub fn click(x: f64, y: f64, btn: MouseBtn, clicks: u32, target: PostTarget) -> Result<(), String> {
        // True Windows Background mode via PostMessageW (`clients/windows/src/background.rs`):
        // never steals foreground focus and never moves the user's pointer.
        if let PostTarget::Process(pid) = target {
            let hwnd = find_window_for_pid(pid, Some((x, y)))
                .ok_or_else(|| format!("后台目标窗口不可用 (pid={pid})"))?;
            let (dest, lparam) = resolve_child_client_pt(hwnd, x, y);
            let (down_msg, up_msg, mk) = match btn {
                MouseBtn::Left => (WM_LBUTTONDOWN, WM_LBUTTONUP, MK_LBUTTON),
                MouseBtn::Right => (WM_RBUTTONDOWN, WM_RBUTTONUP, MK_RBUTTON),
                MouseBtn::Middle => (WM_MBUTTONDOWN, WM_MBUTTONUP, MK_MBUTTON),
            };
            let count = clicks.clamp(1, 3);
            for idx in 0..count {
                unsafe {
                    PostMessageW(dest, down_msg, mk, lparam);
                    std::thread::sleep(Duration::from_millis(16));
                    PostMessageW(dest, up_msg, 0, lparam);
                }
                if idx + 1 < count {
                    std::thread::sleep(Duration::from_millis(35));
                }
            }
            return Ok(());
        }
        if user_holding_modifier() {
            return Err("用户正在按住修饰键，已暂停点击".into());
        }
        let _guard = PostingGuard::enter();
        let (ox, oy, w, h) = virtual_screen();
        let ax = to_abs_coord(x, ox, w);
        let ay = to_abs_coord(y, oy, h);
        let (down_f, up_f) = btn_flags(btn);
        let count = clicks.clamp(1, 3);
        let abs = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;

        send_inputs(&[make_mouse(ax, ay, 0, abs)])?;
        std::thread::sleep(Duration::from_millis(12));

        for idx in 0..count {
            if let Ok(mut held) = held_inputs().lock() {
                held.mouse = Some((x, y, btn, target));
            }
            send_inputs(&[make_mouse(ax, ay, 0, abs | down_f)])?;
            std::thread::sleep(Duration::from_millis(18));
            send_inputs(&[make_mouse(ax, ay, 0, abs | up_f)])?;
            if let Ok(mut held) = held_inputs().lock() {
                held.mouse = None;
            }
            if idx + 1 < count {
                std::thread::sleep(Duration::from_millis(35));
            }
        }
        Ok(())
    }

    pub fn drag<F: Fn() -> bool>(
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        btn: MouseBtn,
        target: PostTarget,
        should_abort: F,
    ) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let (ox, oy, w, h) = virtual_screen();
        let (down_f, up_f) = btn_flags(btn);
        let abs = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
        let ax1 = to_abs_coord(x1, ox, w);
        let ay1 = to_abs_coord(y1, oy, h);

        send_inputs(&[make_mouse(ax1, ay1, 0, abs)])?;
        std::thread::sleep(Duration::from_millis(20));

        if let Ok(mut held) = held_inputs().lock() {
            held.mouse = Some((x1, y1, btn, target));
        }
        send_inputs(&[make_mouse(ax1, ay1, 0, abs | down_f)])?;
        std::thread::sleep(Duration::from_millis(25));

        let steps = ((x2 - x1).hypot(y2 - y1) / 22.0).ceil().clamp(6.0, 28.0) as usize;
        let mut last_ax = ax1;
        let mut last_ay = ay1;
        for i in 1..=steps {
            if should_abort() {
                let _ = send_inputs(&[make_mouse(ax1, ay1, 0, abs | up_f)]);
                if let Ok(mut held) = held_inputs().lock() {
                    held.mouse = None;
                }
                return Err("拖拽已被中断，已在起点安全松开".into());
            }
            let t = (i as f64) / (steps as f64);
            let px = x1 + (x2 - x1) * t;
            let py = y1 + (y2 - y1) * t;
            last_ax = to_abs_coord(px, ox, w);
            last_ay = to_abs_coord(py, oy, h);
            let _ = send_inputs(&[make_mouse(last_ax, last_ay, 0, abs)]);
            std::thread::sleep(Duration::from_millis(12));
        }
        std::thread::sleep(Duration::from_millis(20));
        send_inputs(&[make_mouse(last_ax, last_ay, 0, abs | up_f)])?;
        if let Ok(mut held) = held_inputs().lock() {
            held.mouse = None;
        }
        Ok(())
    }

    pub fn scroll(x: f64, y: f64, dx_px: i32, dy_px: i32, target: PostTarget) -> Result<(), String> {
        // Freefall convention: positive `dy_px` = scroll DOWN.
        // Windows `MOUSEEVENTF_WHEEL` / `WM_MOUSEWHEEL`: positive delta = scroll UP, negative = DOWN!
        if let PostTarget::Process(pid) = target {
            let hwnd = find_window_for_pid(pid, Some((x, y)))
                .ok_or_else(|| format!("后台目标窗口不可用 (pid={pid})"))?;
            if dy_px != 0 {
                let delta = (-dy_px).clamp(-2400, 2400);
                let delta = if delta.abs() < 60 { delta.signum() * 120 } else { delta };
                let wp = (((delta as i16) as u16 as usize) << 16);
                let lp = (((y.round() as i16) as u16 as usize) << 16)
                    | ((x.round() as i16) as u16 as usize);
                unsafe {
                    PostMessageW(hwnd, WM_MOUSEWHEEL, wp, lp as isize);
                }
            }
            return Ok(());
        }
        let _guard = PostingGuard::enter();
        let (ox, oy, w, h) = virtual_screen();
        let ax = to_abs_coord(x, ox, w);
        let ay = to_abs_coord(y, oy, h);
        send_inputs(&[make_mouse(
            ax,
            ay,
            0,
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        )])?;
        std::thread::sleep(Duration::from_millis(10));

        // 120 WHEEL_DELTA units = 1 notch. Negate dy_px so positive dy_px scrolls DOWN (fixed bug!).
        let mut batch = Vec::new();
        if dy_px != 0 {
            let delta = ((-dy_px).clamp(-2400, 2400) as f64 * 1.0).round() as i32;
            let delta = if delta.abs() < 60 { delta.signum() * 120 } else { delta };
            batch.push(make_mouse(0, 0, delta, MOUSEEVENTF_WHEEL));
        }
        if dx_px != 0 {
            let delta = (dx_px.clamp(-2400, 2400) as f64 * 1.0).round() as i32;
            let delta = if delta.abs() < 60 { delta.signum() * 120 } else { delta };
            batch.push(make_mouse(0, 0, delta, MOUSEEVENTF_HWHEEL));
        }
        send_inputs(&batch)
    }

    /// Freefall #939 Windows 11 Notepad-safe paced UTF-16 Unicode typing (15 ms/char) +
    /// `PostMessageW` WM_CHAR Background typing + full `TypingWatch` (`modifier_guard`,
    /// foreground-window guard, 1000-char Drive cap).
    pub fn type_text<F: Fn() -> bool>(
        text: &str,
        target: PostTarget,
        _calculator_mode: bool,
        should_abort: F,
    ) -> Result<(), String> {
        let normalized = text.replace("\r\n", "\n");
        if let PostTarget::Process(pid) = target {
            let hwnd = find_window_for_pid(pid, None)
                .ok_or_else(|| format!("后台目标窗口不可用 (pid={pid})"))?;
            let mut buf = [0u16; 2];
            for (idx, ch) in normalized.chars().enumerate() {
                if idx > 0 && should_abort() {
                    return Err("文本输入已被用户中断".into());
                }
                match ch {
                    '\n' | '\r' => unsafe {
                        PostMessageW(hwnd, WM_KEYDOWN, VK_RETURN as usize, 1);
                        PostMessageW(hwnd, WM_KEYUP, VK_RETURN as usize, 1);
                    },
                    '\t' => unsafe {
                        PostMessageW(hwnd, WM_KEYDOWN, VK_TAB as usize, 1);
                        PostMessageW(hwnd, WM_KEYUP, VK_TAB as usize, 1);
                    },
                    _ => {
                        for &u in ch.encode_utf16(&mut buf).iter() {
                            unsafe {
                                PostMessageW(hwnd, WM_CHAR, u as usize, 1);
                            }
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(8));
            }
            return Ok(());
        }

        if normalized.chars().count() > WINDOWS_DRIVE_TYPE_CHARS {
            return Err(format!(
                "Windows Drive 单次输入超过上限 {WINDOWS_DRIVE_TYPE_CHARS} 字符，请拆分输入"
            ));
        }
        if user_holding_modifier() {
            return Err("用户正在按住修饰键，已暂停输入".into());
        }
        let initial_fg = unsafe { GetForegroundWindow() };
        let _guard = PostingGuard::enter();
        let mut buf = [0u16; 2];
        for (idx, ch) in normalized.chars().enumerate() {
            if idx > 0 {
                std::thread::sleep(Duration::from_millis(15));
                if should_abort() {
                    return Err("文本输入已被用户中断".into());
                }
                if user_holding_modifier() {
                    return Err("检测到用户按住修饰键，已中断输入".into());
                }
                let cur_fg = unsafe { GetForegroundWindow() };
                if !initial_fg.is_null() && cur_fg != initial_fg {
                    return Err("target_changed: 前台窗口在输入期间切换，已中断输入".into());
                }
            }
            match ch {
                '\n' | '\r' => {
                    let scan = unsafe { MapVirtualKeyW(VK_RETURN as u32, 0) } as u16;
                    send_inputs(&[
                        make_key(VK_RETURN, scan, 0),
                        make_key(VK_RETURN, scan, KEYEVENTF_KEYUP),
                    ])?;
                }
                '\t' => {
                    let scan = unsafe { MapVirtualKeyW(VK_TAB as u32, 0) } as u16;
                    send_inputs(&[
                        make_key(VK_TAB, scan, 0),
                        make_key(VK_TAB, scan, KEYEVENTF_KEYUP),
                    ])?;
                }
                _ => {
                    let units = ch.encode_utf16(&mut buf);
                    let mut batch = Vec::with_capacity(units.len() * 2);
                    for &u in units.iter() {
                        batch.push(make_key(0, u, KEYEVENTF_UNICODE));
                        batch.push(make_key(0, u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                    }
                    send_inputs(&batch)?;
                }
            }
        }
        Ok(())
    }

    fn split_chord_tokens(spec: &str) -> Vec<String> {
        let s = spec.trim();
        if s == "+" {
            return vec!["+".into()];
        }
        let mut out = Vec::new();
        let mut cur = String::new();
        let chars: Vec<char> = s.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            if chars[i] == '+' {
                if cur.is_empty() && i + 1 == chars.len() {
                    out.push("+".into());
                } else {
                    if !cur.is_empty() {
                        out.push(cur.trim().to_ascii_lowercase());
                        cur.clear();
                    }
                    if i + 1 < chars.len() && chars[i + 1] == '+' {
                        out.push("+".into());
                        i += 1;
                    }
                }
            } else {
                cur.push(chars[i]);
            }
            i += 1;
        }
        if !cur.is_empty() {
            out.push(cur.trim().to_ascii_lowercase());
        }
        out
    }

    fn resolve_vk(tok: &str) -> Option<(u16, bool, bool)> {
        // Returns (vk, is_extended, needs_shift)
        let named: Option<(u16, bool)> = match tok {
            "backspace" => Some((VK_BACK, false)),
            "delete" | "del" | "forwarddelete" => Some((0x2E, true)),
            "tab" => Some((VK_TAB, false)),
            "return" | "enter" => Some((VK_RETURN, false)),
            "escape" | "esc" => Some((0x1B, false)),
            "space" => Some((0x20, false)),
            "pageup" => Some((0x21, true)),
            "pagedown" => Some((0x22, true)),
            "end" => Some((0x23, true)),
            "home" => Some((0x24, true)),
            "left" | "arrowleft" => Some((0x25, true)),
            "up" | "arrowup" => Some((0x26, true)),
            "right" | "arrowright" => Some((0x27, true)),
            "down" | "arrowdown" => Some((0x28, true)),
            "cmd" | "command" | "super" | "meta" | "win" => Some((VK_LWIN, true)),
            "ctrl" | "control" => Some((VK_LCONTROL, false)),
            "alt" | "option" | "opt" => Some((VK_LMENU, false)),
            "shift" => Some((VK_LSHIFT, false)),
            "mute" => Some((0xAD, true)),
            "volumedown" => Some((0xAE, true)),
            "volumeup" => Some((0xAF, true)),
            "plus" | "+" | "kp_add" | "add" => Some((0x6B, false)),
            "minus" | "-" | "kp_subtract" | "subtract" => Some((0x6D, false)),
            "multiply" | "*" | "kp_multiply" => Some((0x6A, false)),
            "divide" | "kp_divide" => Some((0x6F, false)),
            _ => None,
        };
        if let Some((vk, ext)) = named {
            return Some((vk, ext, false));
        }
        if let Some(n) = tok.strip_prefix('f').and_then(|s| s.parse::<u16>().ok()) {
            if (1..=12).contains(&n) {
                return Some((0x70 + n - 1, false, false));
            }
        }
        let mut chars = tok.chars();
        if let (Some(ch), None) = (chars.next(), chars.next()) {
            if ch.is_ascii_alphanumeric() {
                return Some((ch.to_ascii_uppercase() as u16, false, false));
            }
            // Layout-dependent punctuation via foreground thread's HKL
            let mut units = [0u16; 2];
            if ch.encode_utf16(&mut units).len() == 1 {
                let raw = unsafe {
                    let fg = GetForegroundWindow();
                    let tid = GetWindowThreadProcessId(fg, std::ptr::null_mut());
                    let hkl = GetKeyboardLayout(tid);
                    VkKeyScanExW(units[0], hkl)
                };
                if raw != -1 {
                    let vk = (raw & 0xFF) as u16;
                    let shift = (raw & 0x0100) != 0;
                    return Some((vk, false, shift));
                }
            }
        }
        None
    }

    pub fn press_chord(spec: &str, target: PostTarget) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let tokens = split_chord_tokens(spec);
        if tokens.is_empty() {
            return Err("空按键指令".into());
        }
        let mut mods: Vec<(u16, bool)> = Vec::new();
        let mut main_tok: Option<String> = None;
        for tok in tokens {
            match tok.as_str() {
                "cmd" | "command" | "super" | "meta" | "win" => mods.push((VK_LWIN, true)),
                "ctrl" | "control" => mods.push((VK_LCONTROL, false)),
                "alt" | "option" | "opt" => mods.push((VK_LMENU, false)),
                "shift" => mods.push((VK_LSHIFT, false)),
                _ => main_tok = Some(tok),
            }
        }
        let key_name = main_tok.ok_or_else(|| format!("快捷键缺少主键：{spec}"))?;
        let (main_vk, main_ext, needs_shift) =
            resolve_vk(&key_name).ok_or_else(|| format!("不支持的 Windows 按键：{key_name}"))?;
        // Windows Background mode (`clients/windows/src/background.rs`):
        // single unmodified keys go via PostMessageW; modifier chords cannot safely post to background.
        if let PostTarget::Process(pid) = target {
            if !mods.is_empty() || needs_shift {
                return Err(format!("background_chord_unsupported: Windows 后台模式不支持组合快捷键 {spec}"));
            }
            let hwnd = find_window_for_pid(pid, None)
                .ok_or_else(|| format!("后台目标窗口不可用 (pid={pid})"))?;
            unsafe {
                PostMessageW(hwnd, WM_KEYDOWN, main_vk as usize, 1);
                std::thread::sleep(Duration::from_millis(14));
                PostMessageW(hwnd, WM_KEYUP, main_vk as usize, 1);
            }
            return Ok(());
        }
        if user_holding_modifier() {
            return Err("用户正在按住修饰键，已暂停按键".into());
        }
        if needs_shift && !mods.iter().any(|(v, _)| *v == VK_LSHIFT) {
            mods.push((VK_LSHIFT, false));
        }

        let mut down_batch = Vec::new();
        for &(vk, ext) in &mods {
            let f = if ext { KEYEVENTF_EXTENDEDKEY } else { 0 };
            let scan = unsafe { MapVirtualKeyW(vk as u32, 0) } as u16;
            down_batch.push(make_key(vk, scan, f));
        }
        let main_scan = unsafe { MapVirtualKeyW(main_vk as u32, 0) } as u16;
        down_batch.push(make_key(
            main_vk,
            main_scan,
            if main_ext { KEYEVENTF_EXTENDEDKEY } else { 0 },
        ));

        if let Ok(mut held) = held_inputs().lock() {
            for &(vk, _) in &mods {
                held.keys.push((vk, target));
            }
            held.keys.push((main_vk, target));
        }
        send_inputs(&down_batch)?;
        std::thread::sleep(Duration::from_millis(16));

        let mut up_batch = Vec::new();
        up_batch.push(make_key(
            main_vk,
            0,
            KEYEVENTF_KEYUP | if main_ext { KEYEVENTF_EXTENDEDKEY } else { 0 },
        ));
        for &(vk, ext) in mods.iter().rev() {
            up_batch.push(make_key(
                vk,
                0,
                KEYEVENTF_KEYUP | if ext { KEYEVENTF_EXTENDEDKEY } else { 0 },
            ));
        }
        let res = send_inputs(&up_batch);
        if let Ok(mut held) = held_inputs().lock() {
            held.keys.clear();
        }
        res
    }

    pub fn release_all_held() {
        let (mouse, keys) = match held_inputs().lock() {
            Ok(mut h) => (h.mouse.take(), std::mem::take(&mut h.keys)),
            Err(_) => return,
        };
        if mouse.is_none() && keys.is_empty() {
            return;
        }
        let _guard = PostingGuard::enter();
        let mut batch = Vec::new();
        if let Some((x, y, btn, _)) = mouse {
            let (ox, oy, w, h) = virtual_screen();
            let ax = to_abs_coord(x, ox, w);
            let ay = to_abs_coord(y, oy, h);
            let (_, up_f) = btn_flags(btn);
            batch.push(make_mouse(
                ax,
                ay,
                0,
                MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | up_f,
            ));
        }
        for (vk, _) in keys.into_iter().rev() {
            batch.push(make_key(vk, 0, KEYEVENTF_KEYUP));
        }
        let _ = send_inputs(&batch);
    }

    pub fn hold_key(key: &str, target: PostTarget) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let tok = key.trim().to_ascii_lowercase();
        let (vk, ext) = match tok.as_str() {
            "cmd" | "command" | "super" | "meta" | "win" => (VK_LWIN, true),
            "ctrl" | "control" => (VK_LCONTROL, false),
            "alt" | "option" | "opt" => (VK_LMENU, false),
            "shift" => (VK_LSHIFT, false),
            _ => {
                let (v, e, _) = resolve_vk(&tok)
                    .ok_or_else(|| format!("不支持的 Windows 按键：{key}"))?;
                (v, e)
            }
        };
        if let Ok(mut held) = held_inputs().lock() {
            held.keys.push((vk, target));
        }
        let scan = unsafe { MapVirtualKeyW(vk as u32, 0) } as u16;
        send_inputs(&[make_key(vk, scan, if ext { KEYEVENTF_EXTENDEDKEY } else { 0 })])
    }

    pub fn release_key(key: &str, _target: PostTarget) -> Result<(), String> {
        if key.trim().eq_ignore_ascii_case("all") {
            release_all_held();
            return Ok(());
        }
        let _guard = PostingGuard::enter();
        let tok = key.trim().to_ascii_lowercase();
        let (vk, ext) = match tok.as_str() {
            "cmd" | "command" | "super" | "meta" | "win" => (VK_LWIN, true),
            "ctrl" | "control" => (VK_LCONTROL, false),
            "alt" | "option" | "opt" => (VK_LMENU, false),
            "shift" => (VK_LSHIFT, false),
            _ => {
                let (v, e, _) = resolve_vk(&tok)
                    .ok_or_else(|| format!("不支持的 Windows 按键：{key}"))?;
                (v, e)
            }
        };
        if let Ok(mut held) = held_inputs().lock() {
            held.keys.retain(|&(v, _)| v != vk);
        }
        let scan = unsafe { MapVirtualKeyW(vk as u32, 0) } as u16;
        send_inputs(&[make_key(
            vk,
            scan,
            KEYEVENTF_KEYUP | if ext { KEYEVENTF_EXTENDEDKEY } else { 0 },
        )])
    }

    pub fn hold_mouse(btn: MouseBtn, target: PostTarget) -> Result<(), String> {
        let _guard = PostingGuard::enter();
        let (x, y) = current_pointer();
        let (ox, oy, w, h) = virtual_screen();
        let ax = to_abs_coord(x, ox, w);
        let ay = to_abs_coord(y, oy, h);
        let (down_f, _) = btn_flags(btn);
        if let Ok(mut held) = held_inputs().lock() {
            held.mouse = Some((x, y, btn, target));
        }
        send_inputs(&[make_mouse(
            ax,
            ay,
            0,
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | down_f,
        )])
    }

    pub fn release_mouse(_target: PostTarget) -> Result<(), String> {
        let held = held_inputs().lock().ok().and_then(|mut h| h.mouse.take());
        let Some((_, _, btn, _)) = held else {
            return Ok(());
        };
        let _guard = PostingGuard::enter();
        let (x, y) = current_pointer();
        let (ox, oy, w, h) = virtual_screen();
        let ax = to_abs_coord(x, ox, w);
        let ay = to_abs_coord(y, oy, h);
        let (_, up_f) = btn_flags(btn);
        send_inputs(&[make_mouse(
            ax,
            ay,
            0,
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | up_f,
        )])
    }
}

#[cfg(target_os = "windows")]
pub use win32::{
    click, current_pointer, drag, hold_key, hold_mouse, is_point_occluded_for_pid, move_to,
    press_chord, release_all_held, release_key, release_mouse, scroll, type_text,
};

#[cfg(target_os = "linux")]
mod linux_x11 {
    use super::*;
    use std::time::Duration;
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::ConnectionExt as _;
    use x11rb::protocol::xtest::ConnectionExt as _;

    fn connect() -> Result<(x11rb::rust_connection::RustConnection, usize), String> {
        x11rb::connect(None).map_err(|e| format!("无法连接 X11 Display（Wayland 请使用 XWayland 或启用 Portal）：{e}"))
    }

    pub fn current_pointer() -> (f64, f64) {
        let Ok((conn, screen_num)) = connect() else {
            return (640.0, 400.0);
        };
        let root = conn.setup().roots[screen_num].root;
        if let Ok(cookie) = conn.query_pointer(root) {
            if let Ok(reply) = cookie.reply() {
                return (reply.root_x as f64, reply.root_y as f64);
            }
        }
        (640.0, 400.0)
    }

    pub fn is_point_occluded_for_pid(_target_pid: i32, _x: f64, _y: f64) -> bool {
        false
    }

    pub fn move_to(x: f64, y: f64, _target: PostTarget) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        conn.xtest_fake_input(6 /* MotionNotify */, 0, 0, root, x.round() as i16, y.round() as i16, 0)
            .map_err(|e| e.to_string())?;
        conn.flush().map_err(|e| e.to_string())
    }

    pub fn click(x: f64, y: f64, btn: MouseBtn, clicks: u32, _target: PostTarget) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        let detail = match btn {
            MouseBtn::Left => 1u8,
            MouseBtn::Middle => 2u8,
            MouseBtn::Right => 3u8,
        };
        conn.xtest_fake_input(6, 0, 0, root, x.round() as i16, y.round() as i16, 0)
            .map_err(|e| e.to_string())?;
        for idx in 0..clicks.clamp(1, 3) {
            conn.xtest_fake_input(4 /* ButtonPress */, detail, 0, root, 0, 0, 0)
                .map_err(|e| e.to_string())?;
            conn.flush().map_err(|e| e.to_string())?;
            std::thread::sleep(Duration::from_millis(16));
            conn.xtest_fake_input(5 /* ButtonRelease */, detail, 0, root, 0, 0, 0)
                .map_err(|e| e.to_string())?;
            conn.flush().map_err(|e| e.to_string())?;
            if idx + 1 < clicks {
                std::thread::sleep(Duration::from_millis(35));
            }
        }
        Ok(())
    }

    pub fn drag<F: Fn() -> bool>(
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        btn: MouseBtn,
        _target: PostTarget,
        should_abort: F,
    ) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        let detail = match btn {
            MouseBtn::Left => 1u8,
            MouseBtn::Middle => 2u8,
            MouseBtn::Right => 3u8,
        };
        conn.xtest_fake_input(6, 0, 0, root, x1.round() as i16, y1.round() as i16, 0)
            .map_err(|e| e.to_string())?;
        conn.xtest_fake_input(4, detail, 0, root, 0, 0, 0)
            .map_err(|e| e.to_string())?;
        conn.flush().map_err(|e| e.to_string())?;
        let steps = ((x2 - x1).hypot(y2 - y1) / 22.0).ceil().clamp(6.0, 28.0) as usize;
        for i in 1..=steps {
            if should_abort() {
                let _ = conn.xtest_fake_input(6, 0, 0, root, x1.round() as i16, y1.round() as i16, 0);
                let _ = conn.xtest_fake_input(5, detail, 0, root, 0, 0, 0);
                let _ = conn.flush();
                return Err("拖拽已被中断，已在起点安全松开".into());
            }
            let t = i as f64 / steps as f64;
            let px = x1 + (x2 - x1) * t;
            let py = y1 + (y2 - y1) * t;
            let _ = conn.xtest_fake_input(6, 0, 0, root, px.round() as i16, py.round() as i16, 0);
            let _ = conn.flush();
            std::thread::sleep(Duration::from_millis(12));
        }
        conn.xtest_fake_input(5, detail, 0, root, 0, 0, 0)
            .map_err(|e| e.to_string())?;
        conn.flush().map_err(|e| e.to_string())
    }

    pub fn scroll(x: f64, y: f64, dx_px: i32, dy_px: i32, _target: PostTarget) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        let _ = conn.xtest_fake_input(6, 0, 0, root, x.round() as i16, y.round() as i16, 0);
        let notches_y = (dy_px.abs() / 60).clamp(1, 15);
        if dy_px != 0 {
            let btn = if dy_px > 0 { 5u8 /* down */ } else { 4u8 /* up */ };
            for _ in 0..notches_y {
                let _ = conn.xtest_fake_input(4, btn, 0, root, 0, 0, 0);
                let _ = conn.xtest_fake_input(5, btn, 0, root, 0, 0, 0);
            }
        }
        if dx_px != 0 {
            let btn = if dx_px > 0 { 7u8 } else { 6u8 };
            for _ in 0..(dx_px.abs() / 60).clamp(1, 15) {
                let _ = conn.xtest_fake_input(4, btn, 0, root, 0, 0, 0);
                let _ = conn.xtest_fake_input(5, btn, 0, root, 0, 0, 0);
            }
        }
        conn.flush().map_err(|e| e.to_string())
    }

    fn keysym_for_token(tok: &str) -> Option<u32> {
        Some(match tok {
            "return" | "enter" => 0xFF0D,
            "tab" => 0xFF09,
            "escape" | "esc" => 0xFF1B,
            "backspace" | "delete" => 0xFF08,
            "forwarddelete" | "del" => 0xFFFF,
            "space" => 0x0020,
            "left" => 0xFF51,
            "up" => 0xFF52,
            "right" => 0xFF53,
            "down" => 0xFF54,
            "home" => 0xFF50,
            "end" => 0xFF57,
            "pageup" => 0xFF55,
            "pagedown" => 0xFF56,
            "ctrl" | "control" => 0xFFE3,
            "shift" => 0xFFE1,
            "alt" | "option" => 0xFFE9,
            "cmd" | "super" | "meta" | "win" => 0xFFEB,
            "f1" => 0xFFBE,
            "f2" => 0xFFBF,
            "f3" => 0xFFC0,
            "f4" => 0xFFC1,
            "f5" => 0xFFC2,
            "f6" => 0xFFC3,
            "f7" => 0xFFC4,
            "f8" => 0xFFC5,
            "f9" => 0xFFC6,
            "f10" => 0xFFC7,
            "f11" => 0xFFC8,
            "f12" => 0xFFC9,
            other if other.chars().count() == 1 => {
                let c = other.chars().next().unwrap();
                if (c as u32) < 0x100 { c as u32 } else { 0x0100_0000 | (c as u32) }
            }
            _ => return None,
        })
    }

    fn keycode_for_keysym(conn: &x11rb::rust_connection::RustConnection, keysym: u32) -> Option<(u8, bool)> {
        let min_kc = conn.setup().min_keycode;
        let max_kc = conn.setup().max_keycode;
        let count = max_kc.saturating_sub(min_kc).saturating_add(1);
        let reply = conn.get_keyboard_mapping(min_kc, count).ok()?.reply().ok()?;
        let per = reply.keysyms_per_keycode as usize;
        if per == 0 {
            return None;
        }
        for (i, chunk) in reply.keysyms.chunks(per).enumerate() {
            if chunk.first().copied() == Some(keysym) {
                return Some((min_kc + i as u8, false));
            }
            if chunk.get(1).copied() == Some(keysym) {
                return Some((min_kc + i as u8, true));
            }
        }
        None
    }

    pub fn type_text<F: Fn() -> bool>(
        text: &str,
        _target: PostTarget,
        _calculator_mode: bool,
        should_abort: F,
    ) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        let shift_kc = keycode_for_keysym(&conn, 0xFFE1).map(|(kc, _)| kc);
        for ch in text.chars() {
            if should_abort() {
                return Err("输入已中断".into());
            }
            let ks = match ch {
                '\n' | '\r' => 0xFF0D,
                '\t' => 0xFF09,
                c if (c as u32) < 0x100 => c as u32,
                c => 0x0100_0000 | (c as u32),
            };
            if let Some((kc, needs_shift)) = keycode_for_keysym(&conn, ks) {
                if needs_shift {
                    if let Some(sk) = shift_kc {
                        let _ = conn.xtest_fake_input(2 /* KeyPress */, sk, 0, root, 0, 0, 0);
                    }
                }
                let _ = conn.xtest_fake_input(2, kc, 0, root, 0, 0, 0);
                let _ = conn.xtest_fake_input(3 /* KeyRelease */, kc, 0, root, 0, 0, 0);
                if needs_shift {
                    if let Some(sk) = shift_kc {
                        let _ = conn.xtest_fake_input(3, sk, 0, root, 0, 0, 0);
                    }
                }
                let _ = conn.flush();
                std::thread::sleep(Duration::from_millis(8));
            }
        }
        Ok(())
    }

    pub fn press_chord(spec: &str, _target: PostTarget) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        let mut codes = Vec::new();
        for tok in spec.split('+').map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()) {
            let ks = keysym_for_token(&tok).ok_or_else(|| format!("不支持的 Linux 按键：{tok}"))?;
            let (kc, _) = keycode_for_keysym(&conn, ks).ok_or_else(|| format!("当前 X11 键盘映射中未找到：{tok}"))?;
            codes.push(kc);
        }
        for &kc in &codes {
            let _ = conn.xtest_fake_input(2, kc, 0, root, 0, 0, 0);
        }
        let _ = conn.flush();
        std::thread::sleep(Duration::from_millis(16));
        for &kc in codes.iter().rev() {
            let _ = conn.xtest_fake_input(3, kc, 0, root, 0, 0, 0);
        }
        conn.flush().map_err(|e| e.to_string())
    }

    pub fn hold_key(key: &str, _target: PostTarget) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        let ks = keysym_for_token(&key.trim().to_ascii_lowercase())
            .ok_or_else(|| format!("不支持的 Linux 按键：{key}"))?;
        let (kc, _) = keycode_for_keysym(&conn, ks)
            .ok_or_else(|| format!("X11 键盘映射未找到：{key}"))?;
        conn.xtest_fake_input(2, kc, 0, root, 0, 0, 0).map_err(|e| e.to_string())?;
        conn.flush().map_err(|e| e.to_string())
    }

    pub fn release_key(key: &str, _target: PostTarget) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        let ks = keysym_for_token(&key.trim().to_ascii_lowercase())
            .ok_or_else(|| format!("不支持的 Linux 按键：{key}"))?;
        let (kc, _) = keycode_for_keysym(&conn, ks)
            .ok_or_else(|| format!("X11 键盘映射未找到：{key}"))?;
        conn.xtest_fake_input(3, kc, 0, root, 0, 0, 0).map_err(|e| e.to_string())?;
        conn.flush().map_err(|e| e.to_string())
    }

    pub fn hold_mouse(btn: MouseBtn, _target: PostTarget) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        let detail = match btn { MouseBtn::Left => 1, MouseBtn::Middle => 2, MouseBtn::Right => 3 };
        conn.xtest_fake_input(4, detail, 0, root, 0, 0, 0).map_err(|e| e.to_string())?;
        conn.flush().map_err(|e| e.to_string())
    }

    pub fn release_mouse(_target: PostTarget) -> Result<(), String> {
        let (conn, screen_num) = connect()?;
        let root = conn.setup().roots[screen_num].root;
        for d in [1u8, 2, 3] {
            let _ = conn.xtest_fake_input(5, d, 0, root, 0, 0, 0);
        }
        conn.flush().map_err(|e| e.to_string())
    }

    pub fn release_all_held() {
        let _ = release_mouse(PostTarget::System);
    }
}

#[cfg(target_os = "linux")]
pub use linux_x11::{
    click, current_pointer, drag, hold_key, hold_mouse, is_point_occluded_for_pid, move_to,
    press_chord, release_all_held, release_key, release_mouse, scroll, type_text,
};

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn current_pointer() -> (f64, f64) {
    (640.0, 400.0)
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn is_point_occluded_for_pid(_target_pid: i32, _x: f64, _y: f64) -> bool {
    false
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn move_to(_x: f64, _y: f64, _target: PostTarget) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn click(_x: f64, _y: f64, _btn: MouseBtn, _clicks: u32, _target: PostTarget) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn drag<F: Fn() -> bool>(
    _x1: f64,
    _y1: f64,
    _x2: f64,
    _y2: f64,
    _btn: MouseBtn,
    _target: PostTarget,
    _should_abort: F,
) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn scroll(_x: f64, _y: f64, _dx_px: i32, _dy_px: i32, _target: PostTarget) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn type_text<F: Fn() -> bool>(
    _text: &str,
    _target: PostTarget,
    _calculator_mode: bool,
    _should_abort: F,
) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn press_chord(_spec: &str, _target: PostTarget) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn hold_key(_key: &str, _target: PostTarget) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn release_key(_key: &str, _target: PostTarget) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn hold_mouse(_btn: MouseBtn, _target: PostTarget) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn release_mouse(_target: PostTarget) -> Result<(), String> {
    Err("当前平台不支持桌面键鼠执行".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn release_all_held() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_orbit_event_tag() {
        assert!(is_our_event_tag(ORBIT_EVENT_TAG));
        assert!(!is_our_event_tag(0));
        assert!(!is_our_event_tag(ORBIT_EVENT_TAG + 1));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn chord_tokenizer_handles_plus_and_standard_chords() {
        assert_eq!(macos::split_chord_tokens("cmd+shift+t"), vec!["cmd", "shift", "t"]);
        assert_eq!(macos::split_chord_tokens("+"), vec!["+"]);
        assert_eq!(macos::split_chord_tokens("cmd++"), vec!["cmd", "+"]);
        assert!(macos::resolve_macos_keycode("plus").is_some());
        assert!(macos::resolve_macos_keycode("multiply").is_some());
        assert!(macos::resolve_macos_keycode("return").is_some());
    }
}
