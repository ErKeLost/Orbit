//! Desktop Companion OS permission diagnostics and System Settings launchers.
//!
//! The legacy transparent WebView overlay (`companion.html`) has been retired in
//! favour of Orbit's native macOS `NSPanel` dual-layer overlay (`native_overlay.rs`)
//! so there is a single non-activating overlay and shortcut owner across the app.

#[cfg(target_os = "macos")]
fn probe_macos_permissions() -> (bool, bool, bool) {
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
    }
    // SAFETY: plain read-only macOS TCC preflight queries.
    let ax = unsafe { AXIsProcessTrusted() != 0 };
    let screen = objc2_core_graphics::CGPreflightScreenCaptureAccess();
    let mic = probe_macos_microphone_access();
    (ax, screen, mic)
}

#[cfg(target_os = "macos")]
fn probe_macos_microphone_access() -> bool {
    use objc2::msg_send;
    use objc2::runtime::AnyClass;
    use objc2_foundation::NSString;
    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {}
    // AVAuthorizationStatusAuthorized == 3 for AVMediaTypeAudio ("soun").
    let Some(cls) = AnyClass::get(c"AVCaptureDevice") else {
        return true;
    };
    let media_type = NSString::from_str("soun");
    let status: isize = unsafe { msg_send![cls, authorizationStatusForMediaType: &*media_type] };
    status == 3
}

/// Reports OS TCC permissions so the Desktop Companion page can show green/red
/// checks with one-click System Settings links.
#[tauri::command(async)]
pub fn companion_permissions_status() -> serde_json::Value {
    let escape = crate::killswitch::companion_escape_status();
    #[cfg(target_os = "macos")]
    let (platform, accessibility, screen_recording, microphone) = {
        let (ax, screen, mic) = probe_macos_permissions();
        ("macos", ax, screen, mic)
    };
    #[cfg(target_os = "windows")]
    let (platform, accessibility, screen_recording, microphone) = {
        // On Windows, SendInput, GDI capture, WH_KEYBOARD_LL/WH_MOUSE_LL hooks, and winmm
        // microphone work directly without macOS-style TCC prompts.
        ("windows", true, true, true)
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let (platform, accessibility, screen_recording, microphone) = {
        let p = if cfg!(target_os = "linux") { "linux" } else { "mobile" };
        (p, false, false, false)
    };
    serde_json::json!({
        "platform": platform,
        "accessibility": accessibility,
        "inputMonitoring": escape.permission,
        "escapeWatchActive": escape.watching,
        "screenRecording": screen_recording,
        "microphone": microphone,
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
    #[cfg(target_os = "windows")]
    {
        let uri = match kind.trim() {
            "microphone" => "ms-settings:privacy-microphone",
            "screen-recording" => "ms-settings:privacy-broadfilesystemaccess",
            "accessibility" | "input-monitoring" => "ms-settings:easeofaccess",
            _ => "ms-settings:privacy",
        };
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "start", "", uri]);
        crate::hide_window_console(&mut cmd);
        cmd.spawn()
            .map_err(|e| format!("无法打开 Windows 系统设置：{e}"))?;
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = kind;
        Err("仅 macOS 与 Windows 支持直达系统权限设置页".into())
    }
}
