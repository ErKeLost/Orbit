// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// CEF owns the process entry point on the platforms that use it. Linux and
// mobile keep the platform WebKit runtime (see `lib::run`), so they must not
// get CEF's entry point.
#[cfg_attr(
    all(desktop, not(target_os = "linux")),
    tauri_runtime_cef::cef_entry_point
)]
fn main() {
    // Must run before any app setup: this invocation only execs the Pi runtime.
    #[cfg(target_os = "macos")]
    app_lib::disclaim::exec_if_requested();
    // Background automation worker: no window, no WebView, no single-instance
    // plugin — launchd starts this same binary with --automation-worker.
    #[cfg(desktop)]
    if app_lib::automation_worker::is_worker_invocation() {
        std::process::exit(app_lib::automation_worker::run_cli());
    }
    app_lib::run();
}
