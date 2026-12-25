//! CoreGraphics / CoreFoundation 的最小原始绑定：只取窗口列表、显示器和鼠标位置。
//!
//! 这些调用只读窗口的几何信息（位置、大小、层级、透明度），不碰标题和像素，
//! 所以不需要「屏幕录制」或「辅助功能」权限。

use std::ffi::{c_int, c_void};
use std::ptr::NonNull;

use objc2_core_graphics::{CGDirectDisplayID, CGEvent};

/// CoreFoundation 对象指针。
pub type CfRef = NonNull<c_void>;

/// 自动释放的 CoreFoundation 对象。
pub struct CfOwned(pub CfRef);

impl Drop for CfOwned {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub fn right(&self) -> f64 {
        self.x + self.w
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.h
    }
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> Option<CfRef>;
    fn CGRectMakeWithDictionaryRepresentation(dict: CfRef, rect: *mut Rect) -> bool;
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut CGDirectDisplayID,
        display_count: *mut u32,
    ) -> c_int;
    fn CGDisplayBounds(display: CGDirectDisplayID) -> Rect;
    fn CGWindowLevelForKey(key: c_int) -> c_int;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(cf: CfRef);
    fn CFArrayGetCount(array: CfRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CfRef, idx: isize) -> Option<CfRef>;
    fn CFDictionaryGetValue(dict: CfRef, key: CfRef) -> Option<CfRef>;
    fn CFNumberGetValue(num: CfRef, the_type: isize, value_ptr: *mut c_void) -> bool;
    fn CFBooleanGetValue(value: CfRef) -> bool;
    fn CFStringCreateWithBytes(
        alloc: *const c_void,
        bytes: *const u8,
        num_bytes: isize,
        encoding: u32,
        is_external: bool,
    ) -> Option<CfRef>;
    fn CFStringGetCString(
        the_string: CfRef,
        buffer: *mut u8,
        buffer_size: isize,
        encoding: u32,
    ) -> bool;
}

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const K_CF_NUMBER_SINT32_TYPE: isize = 3;
const K_CF_NUMBER_SINT64_TYPE: isize = 4;
const K_CF_NUMBER_FLOAT64_TYPE: isize = 6;
const K_CG_WINDOW_LIST_ON_SCREEN_ONLY: u32 = 1 << 0;
const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
const K_CG_WINDOW_LEVEL_KEY_DOCK: c_int = 7;

/// 用 UTF-8 名字造一个 CFString（当字典键用）。
pub fn key(name: &str) -> CfOwned {
    let ptr = unsafe {
        CFStringCreateWithBytes(
            std::ptr::null(),
            name.as_ptr(),
            name.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
            false,
        )
    }
    .expect("CFStringCreateWithBytes");
    CfOwned(ptr)
}

unsafe fn number(dict: CfRef, key: &CfOwned, the_type: isize, out: *mut c_void) -> bool {
    match CFDictionaryGetValue(dict, key.0) {
        Some(value) => CFNumberGetValue(value, the_type, out),
        None => false,
    }
}

/// 屏幕上的一个普通窗口（已经只保留第 0 层）。
#[derive(Clone, Debug, PartialEq)]
pub struct WindowInfo {
    pub id: u64,
    /// CoreGraphics 全局坐标（主显示器左上为原点，y 向下）。
    pub bounds: Rect,
    pub pid: i32,
    pub alpha: f64,
    /// 越小越靠前，0 是最前面的窗口。
    pub z: u32,
}

/// 这些进程的窗口不是用户眼里的「窗口」：菜单栏、Dock、控制中心、壁纸等。
const IGNORED_OWNERS: &[&str] = &[
    "Window Server",
    "Dock",
    "Control Center",
    "Notification Center",
    "Wallpaper",
    "WallpaperAgent",
    "WindowManager",
    "loginwindow",
    "Spotlight",
    "SystemUIServer",
];

/// 当前屏幕上的全部普通窗口，按前后顺序排列（最前面在最前）。
pub fn on_screen_windows(self_pid: i32) -> Vec<WindowInfo> {
    let mut out = Vec::new();
    let (k_num, k_bounds, k_layer, k_pid, k_alpha, k_owner) = (
        key("kCGWindowNumber"),
        key("kCGWindowBounds"),
        key("kCGWindowLayer"),
        key("kCGWindowOwnerPID"),
        key("kCGWindowAlpha"),
        key("kCGWindowOwnerName"),
    );
    let Some(list) = (unsafe {
        CGWindowListCopyWindowInfo(
            K_CG_WINDOW_LIST_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            0,
        )
    }) else {
        return out;
    };
    let list = CfOwned(list);
    let count = unsafe { CFArrayGetCount(list.0) };
    for i in 0..count {
        let Some(dict) = (unsafe { CFArrayGetValueAtIndex(list.0, i) }) else {
            continue;
        };
        unsafe {
            let mut pid = 0i32;
            if !number(
                dict,
                &k_pid,
                K_CF_NUMBER_SINT32_TYPE,
                (&mut pid as *mut i32).cast(),
            ) || pid == self_pid
            {
                continue;
            }
            let mut layer = -1i32;
            if !number(
                dict,
                &k_layer,
                K_CF_NUMBER_SINT32_TYPE,
                (&mut layer as *mut i32).cast(),
            ) || layer != 0
            {
                continue;
            }
            let mut id = 0i64;
            if !number(
                dict,
                &k_num,
                K_CF_NUMBER_SINT64_TYPE,
                (&mut id as *mut i64).cast(),
            ) {
                continue;
            }
            let mut alpha = 1.0f64;
            if let Some(value) = CFDictionaryGetValue(dict, k_alpha.0) {
                // 透明度既可能是 CFNumber 也可能是 CFBoolean。
                if !CFNumberGetValue(
                    value,
                    K_CF_NUMBER_FLOAT64_TYPE,
                    (&mut alpha as *mut f64).cast(),
                ) {
                    alpha = if CFBooleanGetValue(value) { 1.0 } else { 0.0 };
                }
            }
            if alpha <= 0.05 {
                continue;
            }
            if let Some(owner) = CFDictionaryGetValue(dict, k_owner.0) {
                let mut buf = [0u8; 256];
                if CFStringGetCString(
                    owner,
                    buf.as_mut_ptr(),
                    buf.len() as isize,
                    K_CF_STRING_ENCODING_UTF8,
                ) {
                    let name = String::from_utf8_lossy(&buf)
                        .trim_end_matches('\0')
                        .to_string();
                    if IGNORED_OWNERS.contains(&name.as_str()) {
                        continue;
                    }
                }
            }
            let mut bounds = Rect::default();
            let Some(b) = CFDictionaryGetValue(dict, k_bounds.0) else {
                continue;
            };
            if !CGRectMakeWithDictionaryRepresentation(b, &mut bounds) {
                continue;
            }
            out.push(WindowInfo {
                id: id as u64,
                bounds,
                pid,
                alpha,
                z: out.len() as u32,
            });
        }
    }
    out
}

/// 活动显示器的 id 列表。
pub fn active_displays() -> Vec<CGDirectDisplayID> {
    let mut ids = [0u32; 16];
    let mut count = 0u32;
    let err = unsafe { CGGetActiveDisplayList(16, ids.as_mut_ptr(), &mut count) };
    if err != 0 {
        return Vec::new();
    }
    ids[..count.min(16) as usize].to_vec()
}

/// 显示器在 CoreGraphics 全局坐标里的范围（主显示器左上为原点）。
pub fn display_bounds(display: CGDirectDisplayID) -> Rect {
    unsafe { CGDisplayBounds(display) }
}

/// 刚好压在 Dock 下面的窗口层级：高于所有普通窗口，低于 Dock 和菜单栏。
/// `CGWindowLevelForKey` 的参数是「层级键」而不是层级值本身：Dock 的键是 7，层级值是 20。
pub fn level_below_dock() -> isize {
    unsafe { CGWindowLevelForKey(K_CG_WINDOW_LEVEL_KEY_DOCK) as isize - 1 }
}

/// 鼠标在 CoreGraphics 全局坐标里的位置。
pub fn mouse_location() -> (f64, f64) {
    let Some(event) = CGEvent::new(None) else {
        return (f64::NAN, f64::NAN);
    };
    let p = CGEvent::location(Some(&event));
    (p.x, p.y)
}

/// 读出一个 CFString 的 UTF-8 内容。
pub fn string_value(value: CfRef) -> Option<String> {
    let mut buf = [0u8; 512];
    unsafe {
        if CFStringGetCString(
            value,
            buf.as_mut_ptr(),
            buf.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
        ) {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            Some(String::from_utf8_lossy(&buf[..end]).into_owned())
        } else {
            None
        }
    }
}

/// 从 CFArray 里依次取出元素指针。
pub fn array_items(array: CfRef) -> Vec<CfRef> {
    let count = unsafe { CFArrayGetCount(array) };
    (0..count)
        .filter_map(|i| unsafe { CFArrayGetValueAtIndex(array, i) })
        .collect()
}

/// 读字典里的一个值。
pub fn dict_value(dict: CfRef, key: CfRef) -> Option<CfRef> {
    unsafe { CFDictionaryGetValue(dict, key) }
}

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOPSCopyPowerSourcesInfo() -> Option<CfRef>;
    fn IOPSCopyPowerSourcesList(blob: CfRef) -> Option<CfRef>;
    fn IOPSGetPowerSourceDescription(blob: CfRef, source: CfRef) -> Option<CfRef>;
}

/// 当前是否在用电池（存在类型为「电池」且正在供电的电源）。
pub fn running_on_battery() -> bool {
    let Some(blob) = (unsafe { IOPSCopyPowerSourcesInfo() }) else {
        return false;
    };
    let blob = CfOwned(blob);
    let Some(list) = (unsafe { IOPSCopyPowerSourcesList(blob.0) }) else {
        return false;
    };
    let list = CfOwned(list);
    let kind = key("Type");
    for source in array_items(list.0) {
        if let Some(desc) = unsafe { IOPSGetPowerSourceDescription(blob.0, source) } {
            if let Some(value) = dict_value(desc, kind.0) {
                if string_value(value).as_deref() == Some("Battery Power") {
                    return true;
                }
            }
        }
    }
    false
}

/// 带层级的完整窗口记录（调试与验证用）。
#[derive(Clone, Debug, PartialEq)]
pub struct AnyWindow {
    pub id: u64,
    pub layer: i32,
    pub pid: i32,
    pub owner: String,
    pub name: String,
    pub bounds: Rect,
    pub alpha: f64,
    pub onscreen: bool,
}

/// 所有窗口（含不在屏幕上的），用于核对面板的层级与可见性。
pub fn all_windows() -> Vec<AnyWindow> {
    let mut out = Vec::new();
    let (k_num, k_layer, k_pid, k_owner, k_name, k_bounds, k_alpha, k_onscreen) = (
        key("kCGWindowNumber"),
        key("kCGWindowLayer"),
        key("kCGWindowOwnerPID"),
        key("kCGWindowOwnerName"),
        key("kCGWindowName"),
        key("kCGWindowBounds"),
        key("kCGWindowAlpha"),
        key("kCGWindowIsOnscreen"),
    );
    let Some(list) = (unsafe {
        CGWindowListCopyWindowInfo(
            K_CG_WINDOW_LIST_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            0,
        )
    }) else {
        return out;
    };
    let list = CfOwned(list);
    for dict in array_items(list.0) {
        unsafe {
            let mut id = 0i64;
            let mut layer = 0i32;
            let mut pid = 0i32;
            let mut alpha = 1.0f64;
            let mut bounds = Rect::default();
            number(
                dict,
                &k_num,
                K_CF_NUMBER_SINT64_TYPE,
                (&mut id as *mut i64).cast(),
            );
            number(
                dict,
                &k_layer,
                K_CF_NUMBER_SINT32_TYPE,
                (&mut layer as *mut i32).cast(),
            );
            number(
                dict,
                &k_pid,
                K_CF_NUMBER_SINT32_TYPE,
                (&mut pid as *mut i32).cast(),
            );
            if let Some(v) = CFDictionaryGetValue(dict, k_alpha.0) {
                if !CFNumberGetValue(v, K_CF_NUMBER_FLOAT64_TYPE, (&mut alpha as *mut f64).cast()) {
                    alpha = if CFBooleanGetValue(v) { 1.0 } else { 0.0 };
                }
            }
            if let Some(b) = CFDictionaryGetValue(dict, k_bounds.0) {
                CGRectMakeWithDictionaryRepresentation(b, &mut bounds);
            }
            let owner = CFDictionaryGetValue(dict, k_owner.0)
                .and_then(string_value)
                .unwrap_or_default();
            let name = CFDictionaryGetValue(dict, k_name.0)
                .and_then(string_value)
                .unwrap_or_default();
            let onscreen =
                CFDictionaryGetValue(dict, k_onscreen.0).is_some_and(|v| CFBooleanGetValue(v));
            out.push(AnyWindow {
                id: id as u64,
                layer,
                pid,
                owner,
                name,
                bounds,
                alpha,
                onscreen,
            });
        }
    }
    out
}
