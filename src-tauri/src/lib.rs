// The native AX engine (observation ledger, worker protocol, now-playing)
// ships for macOS in this release; other desktop platforms reject gui_task at
// the client layer instead of compiling platform-specific code.
#[cfg(target_os = "macos")]
pub mod ax;
#[cfg(target_os = "macos")]
pub mod now_playing;
#[cfg(target_os = "macos")]
pub mod fast_ax;
#[cfg(target_os = "macos")]
pub mod ax_settle;
#[cfg(target_os = "macos")]
pub mod ax_worker;
#[cfg(target_os = "macos")]
pub mod disclaim;
/// Screen channel (`docs/SCREEN.md`). The bus, protocol, encoder, and
/// subscription logic are platform independent; only the capture backend and
/// input injection have per-platform implementations, and non-macOS targets
/// report that they are unavailable instead of failing to build.
mod screen;
pub mod browser;
pub mod browser_view;
#[cfg(all(desktop, not(target_os = "linux")))]
mod browser_cdp;
mod browser_leases;
mod cookie_import;
// Pi bridge split by domain: `bridge` keeps the shared worker registry and
// runtime discovery; each command lives with the data it reads and writes.
mod attachments;
mod bridge;
mod computer_use;
mod companion;
#[cfg(desktop)]
mod splash;
mod desktop_input;
mod killswitch;
mod gui_settings;
mod mcp;
mod pi_session;
mod providers;
mod provider_auth;
mod pi_runtime_settings;
mod magpie;
mod sessions;
mod sessions_cmd;
mod session_fork;
#[cfg(desktop)]
mod session_worktrees;
#[cfg(desktop)]
mod session_worktree_remove;
#[cfg(desktop)]
mod usage;
#[cfg(desktop)]
mod pi_packages;
mod history;
mod git;
mod github_inbox;
mod gitlab;
mod review_tools;
mod review_context;
mod image_config;
mod preview;
mod secrets;
mod text_gen;
mod web_search;
mod speech;
#[cfg(desktop)]
mod native_overlay;
#[cfg(desktop)]
mod desktop_capture;
#[cfg(desktop)]
mod desktop_audio;
#[cfg(desktop)]
mod desktop_decider;
#[cfg(desktop)]
mod desktop_memory;
#[cfg(desktop)]
mod desktop_safety;
#[cfg(desktop)]
mod desktop_agent;
#[cfg(desktop)]
mod desktop_live;
#[cfg(desktop)]
mod desktop_mcp;
// 不按 desktop 门控：gui_settings 在移动端也引用它的设置类型；平台差异在模块内部处理。
mod snow_scene;
// 语音 Agent 的 STT/TTS 都建立在 tungstenite + openssl 上，那两个 crate 是桌面专属依赖
// （见 Cargo.toml 的 `cfg(not(any(android, ios)))` 段）。这里跟着一起门控，否则 Android
// 目标会在 `cargo check --target aarch64-linux-android` 上找不到 crate。
#[cfg(desktop)]
mod rime;
#[cfg(desktop)]
mod voice_gate;
mod filelog;
mod media;
mod pty_term;
mod search;
mod artifacts;
mod notes;
mod quick_composer;
mod automations;
#[cfg(desktop)]
pub mod automation_worker;
mod automation_service;
// 频道（钉钉 / 抖音）：以用户本人身份在消息平台上收话回话。依赖桌面专属的进程与窗口生命周期。
#[cfg(desktop)]
mod channels;
// 钉钉桥接：监听 dws 的事件流，群 ↔ 项目绑定，收件箱与发送。
#[cfg(desktop)]
mod dingtalk;
// 抖音频道：定时拉作品评论，作品 ↔ 项目绑定，收件箱与发送。
#[cfg(desktop)]
mod douyin;
mod mobile_background;
mod mobile_update;
mod power;
mod remote;
mod remote_ops;
mod runtime;
#[cfg(windows)]
mod windows;
use tauri::Manager;

/// Finder/Dock-launched apps inherit launchd's minimal PATH, so every shell
/// Pi spawns would miss Homebrew tools like rg and ffmpeg. Normalize once at
/// startup; all child processes inherit the corrected environment. Existing
/// entries keep their order, so user overrides always win.
#[cfg(unix)]
fn normalize_path() {
    let current = std::env::var("PATH").unwrap_or_default();
    let mut entries: Vec<&str> = current.split(':').collect();
    for dir in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"] {
        if !entries.contains(&dir) {
            entries.push(dir);
        }
    }
    std::env::set_var("PATH", entries.join(":"));
}

#[cfg(windows)]
fn normalize_windows_path() {
    let current = std::env::var_os("PATH").unwrap_or_default();
    let mut entries: Vec<std::path::PathBuf> = std::env::split_paths(&current).collect();
    let mut seen: std::collections::HashSet<String> = entries
        .iter()
        .map(|entry| entry.to_string_lossy().trim_end_matches(['\\', '/']).to_ascii_lowercase())
        .collect();
    let mut candidates = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let home = std::path::PathBuf::from(home);
        candidates.push(home.join(".local").join("bin"));
        candidates.push(home.join(".bun").join("bin"));
        candidates.push(home.join(".cargo").join("bin"));
    }
    if let Some(appdata) = std::env::var_os("APPDATA") {
        candidates.push(std::path::PathBuf::from(appdata).join("npm"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(std::path::PathBuf::from(local).join("Programs").join("GitHub CLI"));
    }
    candidates.push(std::path::PathBuf::from(r"C:\Program Files\Git\cmd"));
    candidates.push(std::path::PathBuf::from(r"C:\Program Files\GitHub CLI"));
    let mut changed = false;
    for dir in candidates {
        if !dir.is_dir() {
            continue;
        }
        let key = dir.to_string_lossy().trim_end_matches(['\\', '/']).to_ascii_lowercase();
        if seen.insert(key) {
            entries.push(dir);
            changed = true;
        }
    }
    if changed {
        if let Ok(joined) = std::env::join_paths(&entries) {
            std::env::set_var("PATH", joined);
        }
    }
}

/// Hide the console window that Windows allocates for GUI-spawned children.
#[allow(dead_code)]
pub(crate) fn hide_window_console(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(WINDOWS_BACKGROUND_CREATION_FLAGS);
    }
    let _ = cmd;
}

#[cfg(windows)]
const WINDOWS_BACKGROUND_CREATION_FLAGS: u32 = 0x0800_0000; // CREATE_NO_WINDOW

/// Run the user's login shell once and capture the PATH it produces, so
/// entries from ~/.zshrc & co (nvm, bun, cargo, npm globals…) reach agent
/// spawns. User dirs come first; the app-inherited PATH fills the gaps.
#[cfg(unix)]
fn probe_login_shell_path() -> Option<String> {
    let shell = std::env::var_os("SHELL")?;
    if std::path::Path::new(&shell).file_name()? == "fish" {
        return None;
    }
    login_path_from_shell(&shell, std::time::Duration::from_secs(4))
}

#[cfg(unix)]
fn login_path_from_shell(shell: &std::ffi::OsStr, timeout: std::time::Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    // Give the result its own private file. Startup banners and background jobs
    // inheriting stdout can otherwise fill a pipe or keep its reader waiting for EOF.
    let mut result = tempfile::NamedTempFile::new().ok()?;
    let mut child = Command::new(shell)
        .args(["-l", "-i", "-c", "printf '%s' \"$PATH\" > \"$1\"", "orbit-login-path"])
        .arg(result.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + timeout;
    let mut delay = Duration::from_millis(1);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(delay.min(deadline.saturating_duration_since(Instant::now())));
                delay = (delay * 2).min(Duration::from_millis(25));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut path = String::new();
    result.read_to_string(&mut path).ok()?;
    (!path.is_empty()).then_some(path)
}

#[cfg(unix)]
fn login_path_cache() -> std::path::PathBuf {
    let home = std::env::var("HOME").unwrap_or_default();
    std::path::PathBuf::from(home)
        .join(".pi")
        .join("agent")
        .join("login-path")
}

#[cfg(unix)]
fn read_cached_login_path() -> Option<String> {
    let path = std::fs::read_to_string(login_path_cache()).ok()?;
    let path = path.trim();
    (!path.is_empty()).then(|| path.to_string())
}

/// `setenv` is process-global and not thread-safe. Apply PATH only on this
/// thread, before Tauri starts its runtime threads.
#[cfg(unix)]
fn merge_login_path(login: &str) {
    let current = std::env::var("PATH").unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    let merged: Vec<&str> = login
        .split(':')
        .chain(current.split(':'))
        .filter(|dir| !dir.is_empty() && seen.insert(dir.to_string()))
        .collect();
    std::env::set_var("PATH", merged.join(":"));
}

/// A login shell can take seconds. Use the last successful PATH immediately,
/// and refresh the cache in the background for the next launch. The first
/// launch, with no cache, still waits — there is nothing else to apply.
#[cfg(unix)]
fn adopt_login_shell_path() {
    let started = std::time::Instant::now();
    if let Some(cached) = read_cached_login_path() {
        merge_login_path(&cached);
        eprintln!(
            "[orbit] login PATH cache applied in {}ms",
            started.elapsed().as_millis()
        );
        std::thread::spawn(|| {
            let started = std::time::Instant::now();
            match probe_login_shell_path() {
                Some(login) => {
                    if let Some(parent) = login_path_cache().parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let _ = std::fs::write(login_path_cache(), login);
                    eprintln!(
                        "[orbit] login PATH cache refreshed in {}ms",
                        started.elapsed().as_millis()
                    );
                }
                None => eprintln!(
                    "[orbit] login PATH probe failed after {}ms",
                    started.elapsed().as_millis()
                ),
            }
        });
        return;
    }
    let Some(login) = probe_login_shell_path() else {
        eprintln!(
            "[orbit] login PATH probe missed after {}ms",
            started.elapsed().as_millis()
        );
        return;
    };
    merge_login_path(&login);
    if let Some(parent) = login_path_cache().parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(login_path_cache(), &login);
    eprintln!(
        "[orbit] login PATH probed in {}ms",
        started.elapsed().as_millis()
    );
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The dependency tree enables both rustls crypto backends (ring via
    // tungstenite, aws-lc-rs via reqwest). Without an explicit default,
    // rustls panics on first use — silently killing the relay thread.
    let _ = rustls::crypto::ring::default_provider().install_default();
    #[cfg(unix)]
    {
        // Finder/Dock launch inherits launchd's minimal PATH and stores dirs in
        // a login shell, so both fixes are POSIX-only: Windows keeps its own
        // PATH semantics (';' separators, no login shell) and is left alone.
        normalize_path();
        adopt_login_shell_path();
    }
    #[cfg(windows)]
    {
        normalize_windows_path();
    }
    // The desktop runtime is chosen per platform. Linux keeps WRY (GTK3/WebKitGTK):
    // `tauri` 2.11.5 still links GTK3 unconditionally through muda and webkit2gtk,
    // while the CEF runtime initialises GTK4 through winit. Both in one process
    // means `gtk_init_check` is resolved to libgtk-3 and the GTK4 call crashes in
    // `g_option_context_parse`, so every Linux launch died before the window.
    #[cfg(all(desktop, not(target_os = "linux")))]
    let builder = tauri::Builder::default().runtime(
        tauri_runtime_cef::Cef::default()
            .root_cache_path(browser::browser_dir().expect("browser data directory").join("cef"))
            // Do not touch the login keychain at launch. `System` reads the shared
            // "Chromium Safe Storage" item while CEF starts, and this ad-hoc signature
            // cannot hold an ACL, so macOS asks for the login password on every open.
            // The panel still persists its own cookies (`persist_session_cookies`).
            // A Chromium browser's cookies are decrypted only when the user imports
            // them, and only with the login password they type in that form.
            .secret_storage(tauri_runtime_cef::SecretStorage::Mock)
            .persist_session_cookies(true)
            .log_severity(cef::LogSeverity::ERROR),
    );
    // Mobile and Linux stay on wry. Linux cannot host CEF in this process:
    // `tauri` still links GTK3, and the CEF runtime initialises GTK4.
    #[cfg(any(mobile, target_os = "linux"))]
    let builder = tauri::Builder::default().runtime(tauri_runtime_wry::Wry::default());
    // Managed on both desktop runtimes so the browser commands answer with an
    // error instead of "state not managed" when CEF is not the runtime.
    #[cfg(all(desktop, not(target_os = "linux")))]
    let builder = builder.manage(browser_cdp::NativeCdp::default());
    #[cfg(desktop)]
    let builder = builder.manage(dingtalk::DingtalkHost::default()).manage(douyin::DouyinHost::default());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(mobile_update::init()).plugin(mobile_background::init());
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    #[cfg(target_os = "ios")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        let _ = webview.reload();
    });
    // Desktop integration. single-instance must be registered before every other
    // plugin: a second launch focuses the running window instead of starting a
    // second bundled Pi runtime and accessibility grant.
    // Skipped in debug builds so a dev instance can run next to the installed
    // app, which shares its identifier.
    #[cfg(all(desktop, not(debug_assertions)))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
        }
        splash::reveal(app, "second launch");
    }));
    // Window state: geometry, maximized and fullscreen are the user's and
    // survive a restart. Decorations are not: `tauri.windows.conf.json` turns
    // them off and the page draws its own window buttons (`WindowControls`), but
    // the plugin's default flags include DECORATIONS, so a `.window-state.json`
    // written by a version before 1.0.99 (`decorated: true`) put the native
    // title bar back on top of them. VISIBLE is out too: the main window starts
    // hidden behind the splash (`splash.rs`) and the plugin would otherwise
    // `show` it the moment it is ready — before the splash has covered it. The
    // splash itself is never tracked.
    #[cfg(desktop)]
    let builder = builder
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        & !tauri_plugin_window_state::StateFlags::DECORATIONS
                        & !tauri_plugin_window_state::StateFlags::VISIBLE,
                )
                .with_denylist(&[splash::LABEL])
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build());
    builder
        // 产物沙箱：`orbitartifact://localhost/<id>` 只服务 html 产物，
        // 响应带 CSP（sandbox allow-scripts），页面在 opaque origin 里跑。
        .register_uri_scheme_protocol(artifacts::HTML_SCHEME, |ctx, request| {
            artifacts::serve_html(ctx.app_handle(), &request)
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // Per-step timings go out with the total: the hook runs before the first
            // frame, so every millisecond here is a millisecond the user waits.
            let setup_started = std::time::Instant::now();
            let mut step_started = setup_started;
            let mut steps: Vec<(&str, u128)> = Vec::new();
            macro_rules! lap {
                ($name:literal) => {{
                    steps.push(($name, step_started.elapsed().as_millis()));
                    step_started = std::time::Instant::now();
                }};
            }
            // First, so everything below leaves a trace: the host's own complaints
            // about a stalled socket, and both sides of a phone call.
            if let Ok(dir) = app.path().app_log_dir() {
                filelog::install(&dir);
            }
            lap!("log");
            // 先亮 splash，再做别的：它后面的每一步都是用户盯着 splash 等的时间。
            // 主窗口此刻已由 window-state 恢复好几何，splash 照着它建就能严丝合缝。
            #[cfg(desktop)]
            {
                if let Err(error) = splash::show(app.handle()) {
                    log::warn!("[orbit] splash unavailable: {error}; showing the main window");
                    if let Some(main) = app.get_webview_window("main") {
                        let _ = main.show();
                    }
                }
                splash::arm_watchdogs(app.handle());
            }
            lap!("splash");
            // The screen channel pushes status changes to the UI instead of
            // being polled, and the pipeline thread — not the webview — is what
            // knows them.
            #[cfg(target_os = "macos")]
            app.state::<screen::ScreenHost>().attach(app.handle().clone());
            #[cfg(desktop)]
            rime::attach(app.handle().clone());
            lap!("hosts");
            // 开着就接着监听钉钉：事件先落进收件箱，界面起来后再按群绑定的项目处理。
            #[cfg(desktop)]
            dingtalk::attach(app.handle());
            lap!("dingtalk");
            // 抖音同理：开着就接着按周期拉评论。
            #[cfg(desktop)]
            douyin::attach(app.handle());
            lap!("douyin");
            // 设置里开着雪景就把它跑起来；关着什么都不做。必须在主线程上挂观察者。
            #[cfg(desktop)]
            snow_scene::attach(app.handle());
            lap!("snow-scene");
            #[cfg(desktop)]
            {
                app.handle().plugin(tauri_plugin_process::init())?;
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            lap!("plugins");
            #[cfg(mobile)]
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.show();
            }
            #[cfg(all(desktop, not(target_os = "linux")))]
            browser_cdp::serve(app.handle().clone());
            lap!("cdp");
            // 历史图片抽出来的文件是个缓存；超预算时在后台按修改时间清掉最旧的，
            // 不挡启动（缺的图下次装载时会重新抽）。
            if let Some(dir) = media::session_media_dir(app.handle()) {
                std::thread::spawn(move || media::prune_session_media(&dir));
            }
            // Last step: record without re-arming the lap timer.
            steps.push(("media", step_started.elapsed().as_millis()));
            eprintln!(
                "[orbit] window setup finished in {}ms [{}]",
                setup_started.elapsed().as_millis(),
                steps.iter().map(|(name, ms)| format!("{name} {ms}ms")).collect::<Vec<_>>().join(", ")
            );
            Ok(())
        })
        .manage(bridge::Bridge::default())
        .manage(provider_auth::ProviderAuthHost::default())
        .manage(remote::RemoteHost::default())
        .manage(power::KeepAwake::new())
        .manage(pty_term::PtyHost::new())
        .manage(screen::ScreenHost::default())
        .manage(browser_view::BrowserViewHost::default())
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "macos")]
            ax::ax_observe,
            #[cfg(desktop)]
            splash::splash_painted,
            #[cfg(desktop)]
            splash::reveal_main_window,
            runtime::runtime_environment,
            power::set_keep_awake,
            providers::discover,
            pi_runtime_settings::get_pi_runtime_settings,
            pi_runtime_settings::save_pi_runtime_settings,
            pi_runtime_settings::probe_pi_runtime,
            #[cfg(desktop)]
            pi_runtime_settings::runtime_health,
            providers::list_provider_models,
            providers::list_provider_profiles,
            provider_auth::list_provider_auth,
            provider_auth::logout_provider,
            provider_auth::start_provider_login,
            provider_auth::provider_login_status,
            provider_auth::answer_provider_login,
            provider_auth::cancel_provider_login,
            magpie::magpie_status,
            magpie::connect_magpie,
            providers::probe_provider_models,
            providers::save_provider,
            providers::save_provider_model_settings,
            providers::delete_provider,
            providers::sync_provider_models,
            providers::set_default_model,
            gui_settings::get_project_trust_mode,
            gui_settings::set_project_trust_mode,
            mcp::list_mcp_servers,
            mcp::save_mcp_server,
            mcp::delete_mcp_server,
            mcp::set_mcp_auto_codemode,
            mcp::mcp_config_location,
            gui_settings::get_gui_settings,
            gui_settings::set_gui_setting,
            gui_settings::get_request_budget,
            gui_settings::save_request_budget,
            computer_use::computer_use_key_status,
            // Native Chromium pages, browser placement and verified Profile import.
            browser::browser_client_report,
            browser::browser_import_sources,
            browser::browser_import_session,
            browser::browser_import_state,
            // The column's engine view: a real child web view, not a frame
            // stream. See `browser_view.rs`.
            browser_view::browser_view_sync,
            browser_view::browser_view_activate,
            browser_view::browser_view_navigate,
            browser_view::browser_view_go,
            browser_view::browser_view_reload,
            browser_view::browser_view_stop,
            browser_view::browser_view_set_audio_muted,
            browser_view::browser_view_eval,
            browser_view::browser_view_status,
            browser_view::browser_view_page,
            browser_view::browser_view_close,
            browser_view::browser_view_reconcile,
            browser_view::browser_view_restore,
            computer_use::save_computer_use_key,
            computer_use::computer_use_config,
            computer_use::save_computer_use_config,
            computer_use::save_computer_use_cloudflare_token,
            computer_use::test_computer_use_decision,
            attachments::clipboard_file_paths,
            attachments::read_file_attachment,
            attachments::save_media_file,
            attachments::stage_drag_file,
            media::copy_media_file,
            preview::preview_document,
            text_gen::text_gen_config,
            text_gen::save_text_gen,
            text_gen::text_generate,
            pi_session::pi_oneshot,
            pi_session::pi_connect,
            pi_session::pi_send,
            pi_session::pi_disconnect,
            pi_session::pi_process_stats,
            sessions_cmd::list_sessions,
            sessions_cmd::list_project_files,
            sessions_cmd::delete_session,
            sessions_cmd::rename_session,
            sessions_cmd::clear_sessions,
            sessions_cmd::session_turn_durations,
            sessions_cmd::session_stamp,
            #[cfg(desktop)]
            usage::usage_report,
            #[cfg(desktop)]
            usage::usage_sessions,
            #[cfg(desktop)]
            pi_packages::list_pi_packages,
            #[cfg(desktop)]
            pi_packages::install_pi_package,
            #[cfg(desktop)]
            pi_packages::remove_pi_package,
            #[cfg(desktop)]
            pi_packages::update_pi_packages,
            sessions_cmd::session_project,
            session_fork::fork_session,
            session_fork::session_fork_lineage,
            session_fork::promote_btw_session,
            sessions_cmd::session_image,
            sessions_cmd::session_image_file,
            pi_session::open_pi_terminal,
            git::git_diff_stats,
            git::git_changed_files,
            git::git_diff_index,
            git::git_diff_files,
            git::git_file_diff,
            git::git_history,
            git::git_commit_files,
            git::git_commit_file_diff,
            git::git_stage_file,
            git::git_stage_contents,
            git::git_unstage_file,
            git::git_discard_file,
            git::git_discard_all,
            git::git_stage_all,
            git::git_unstage_all,
            git::git_commit,
            git::git_head_message,
            git::git_push,
            git::git_pull,
            git::git_sync,
            git::git_staged_context,
            git::git_range_context,
            git::git_pr_status,
            git::git_pr_create,
            #[cfg(desktop)]
            session_worktree_remove::remove_session_worktree,
            #[cfg(desktop)]
            session_worktree_remove::purge_session_worktree,
            #[cfg(desktop)]
            session_worktree_remove::merge_session_worktree,
            #[cfg(desktop)]
            session_worktrees::create_session_worktree,
            #[cfg(desktop)]
            session_worktrees::list_session_worktree_refs,
            #[cfg(desktop)]
            session_worktrees::list_session_worktrees,
            #[cfg(desktop)]
            session_worktrees::restore_session_worktree,
            git::git_current_branch,
            git::git_branches,
            git::git_checkout,
            git::git_create_branch,
            git::list_dir,
            git::read_text_file,
            git::file_meta,
            git::write_text_file,
            git::create_dir,
            git::rename_path,
            git::delete_path,
            github_inbox::git_github_status,
            review_tools::coderabbit_status,
            review_context::inbox_review_context,
            github_inbox::git_github_repo,
            github_inbox::git_github_repositories,
            github_inbox::git_github_work_items,
            github_inbox::git_github_work_item,
            github_inbox::git_github_work_item_details,
            github_inbox::git_github_work_item_thread,
            github_inbox::git_github_work_item_comment,
            github_inbox::git_github_pr_action,
            github_inbox::git_github_pr_diff,
            github_inbox::git_github_pr_checks,
            github_inbox::git_github_check_details,
            gitlab::gitlab_status,
            gitlab::gitlab_set_config,
            gitlab::gitlab_repo,
            gitlab::gitlab_list_work_items,
            gitlab::gitlab_list_todos,
            gitlab::gitlab_work_item,
            gitlab::gitlab_work_item_details,
            gitlab::gitlab_work_item_thread,
            gitlab::gitlab_work_item_comment,
            gitlab::gitlab_mr_diff,
            image_config::image_config,
            image_config::save_image_config,
            image_config::save_image_api_key,
            web_search::web_search_config,
            web_search::save_web_search_config,
            web_search::save_web_search_api_key,
            speech::speech_config,
            speech::save_speech_config,
            speech::save_speech_api_key,
            speech::transcribe_audio,
            speech::speech_test,
            speech::speech_speak,
            speech::speech_list_voices,
            speech::speech_stop_speak,
            #[cfg(desktop)]
            speech::speech_stream_start,
            #[cfg(desktop)]
            speech::speech_stream_audio,
            #[cfg(desktop)]
            speech::speech_stream_finish,
            #[cfg(desktop)]
            speech::speech_stream_cancel,
            #[cfg(desktop)]
            speech::desktop_speech_models_list,
            #[cfg(desktop)]
            speech::desktop_speech_model_install,
            #[cfg(desktop)]
            speech::desktop_speech_model_remove,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_capabilities,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_start,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_exit,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_demo,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_run,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_stop,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_confirm,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_overlay_update,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_apply_prefs,
            #[cfg(desktop)]
            desktop_agent::desktop_routines_replay,
            #[cfg(desktop)]
            desktop_agent::desktop_insert_answer,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_set_exclude_apps,
            #[cfg(desktop)]
            desktop_agent::desktop_tasks_list,
            #[cfg(desktop)]
            desktop_agent::desktop_task_status,
            #[cfg(desktop)]
            desktop_agent::desktop_agent_point,
            #[cfg(desktop)]
            desktop_capture::desktop_list_running_apps,
            #[cfg(desktop)]
            desktop_audio::desktop_audio_list_input_devices,
            #[cfg(desktop)]
            desktop_audio::desktop_audio_set_input_device,
            #[cfg(desktop)]
            desktop_memory::desktop_app_notes_list,
            #[cfg(desktop)]
            desktop_memory::desktop_app_notes_add,
            #[cfg(desktop)]
            desktop_memory::desktop_app_notes_remove,
            #[cfg(desktop)]
            desktop_memory::desktop_memory_get,
            #[cfg(desktop)]
            desktop_memory::desktop_memory_set_enabled,
            #[cfg(desktop)]
            desktop_memory::desktop_memory_clear,
            #[cfg(desktop)]
            desktop_memory::desktop_routines_list,
            #[cfg(desktop)]
            desktop_memory::desktop_routines_delete,
            #[cfg(desktop)]
            desktop_memory::desktop_history_list,
            #[cfg(desktop)]
            desktop_memory::desktop_history_clear,
            #[cfg(desktop)]
            desktop_memory::desktop_history_export_tsv,
            #[cfg(desktop)]
            desktop_memory::desktop_consent_status,
            #[cfg(desktop)]
            desktop_memory::desktop_consent_accept,
            #[cfg(desktop)]
            desktop_memory::desktop_consent_reset,
            #[cfg(desktop)]
            desktop_memory::desktop_diagnostic_report,
            #[cfg(desktop)]
            native_overlay::desktop_overlay_set_disclosure,
            #[cfg(desktop)]
            native_overlay::desktop_command_box_toggle,
            #[cfg(desktop)]
            desktop_live::desktop_live_start,
            #[cfg(desktop)]
            desktop_live::desktop_live_stop,
            #[cfg(desktop)]
            snow_scene::snow_scene_status,
            #[cfg(desktop)]
            snow_scene::snow_scene_set_enabled,
            #[cfg(desktop)]
            snow_scene::snow_scene_set_intensity,
            #[cfg(desktop)]
            snow_scene::snow_scene_set_capture_visible,
            #[cfg(desktop)]
            snow_scene::snow_scene_summon_plow,
            #[cfg(desktop)]
            snow_scene::snow_scene_summon_santa,
            #[cfg(desktop)]
            desktop_live::desktop_native_voice_start,
            #[cfg(desktop)]
            desktop_live::desktop_native_ptt_finish,
            #[cfg(desktop)]
            desktop_live::desktop_native_voice_stop,
            #[cfg(desktop)]
            desktop_mcp::desktop_mcp_start,
            #[cfg(desktop)]
            desktop_mcp::desktop_mcp_stop,
            #[cfg(desktop)]
            desktop_mcp::desktop_mcp_status,
            #[cfg(desktop)]
            voice_gate::voice_classify,
            filelog::log_write,
            #[cfg(desktop)]
            rime::rime_config,
            #[cfg(desktop)]
            rime::save_rime_api_key,
            #[cfg(desktop)]
            rime::rime_speak,
            #[cfg(desktop)]
            rime::rime_prism_open,
            #[cfg(desktop)]
            rime::rime_prism_audio,
            #[cfg(desktop)]
            rime::rime_prism_truncate,
            #[cfg(desktop)]
            rime::rime_prism_nudge,
            #[cfg(desktop)]
            rime::rime_prism_hold,
            #[cfg(desktop)]
            rime::rime_prism_tool_result,
            #[cfg(desktop)]
            rime::rime_prism_quiet,
            #[cfg(desktop)]
            rime::rime_prism_close,
            media::media_meta,
            media::read_media_file,
            pty_term::pty_spawn,
            pty_term::pty_write,
            pty_term::pty_resize,
            pty_term::pty_status,
            pty_term::pty_kill,
            pty_term::pty_kill_all,
            search::search_files,
            search::search_sessions,
            quick_composer::quick_toggle,
            quick_composer::quick_hide,
            quick_composer::quick_send,
            quick_composer::quick_scope,
            companion::companion_permissions_status,
            companion::companion_open_permission_settings,
            killswitch::companion_escape_watch,
            killswitch::companion_escape_status,
            artifacts::artifacts_list,
            artifacts::artifacts_get,
            artifacts::artifacts_upsert,
            artifacts::artifacts_delete,
            notes::notes_list,
            notes::notes_get,
            notes::notes_upsert,
            notes::notes_delete,
            notes::notes_save_image,
            notes::notes_save_image_data,
            notes::notes_image_path,
            automations::automations_list,
            automations::automations_upsert,
            automations::automations_delete,
            automations::automation_runs_list,
            automations::automation_runs_recover,
            automations::automation_run_now,
            automations::automations_claim_due,
            automations::automation_run_update,
            automation_service::automation_service_status,
            automation_service::automation_service_set_enabled,
            #[cfg(desktop)]
            dingtalk::dingtalk_status,
            #[cfg(desktop)]
            dingtalk::dingtalk_employee,
            #[cfg(desktop)]
            dingtalk::dingtalk_employee_tick,
            #[cfg(desktop)]
            dingtalk::dingtalk_config_save,
            #[cfg(desktop)]
            dingtalk::dingtalk_persona,
            #[cfg(desktop)]
            dingtalk::dingtalk_skill_evolution,
            #[cfg(desktop)]
            dingtalk::dingtalk_skill_review,
            #[cfg(desktop)]
            dingtalk::dingtalk_skill_eval,
            #[cfg(desktop)]
            dingtalk::dingtalk_binding_mode,
            #[cfg(desktop)]
            dingtalk::dingtalk_binding_session,
            #[cfg(desktop)]
            dingtalk::dingtalk_inbox,
            #[cfg(desktop)]
            dingtalk::dingtalk_inbox_claim,
            #[cfg(desktop)]
            dingtalk::dingtalk_inbox_update,
            #[cfg(desktop)]
            dingtalk::dingtalk_inbox_clear,
            #[cfg(desktop)]
            dingtalk::dingtalk_inbox_remove,
            #[cfg(desktop)]
            dingtalk::dingtalk_send,
            #[cfg(desktop)]
            dingtalk::dingtalk_groups,
            #[cfg(desktop)]
            dingtalk::dingtalk_skills,
            #[cfg(desktop)]
            dingtalk::dingtalk_context,
            #[cfg(desktop)]
            dingtalk::dingtalk_images,
            #[cfg(desktop)]
            dingtalk::dingtalk_files,
            #[cfg(desktop)]
            dingtalk::dingtalk_send_files,
            #[cfg(desktop)]
            dingtalk::dingtalk_memory_recall,
            #[cfg(desktop)]
            dingtalk::dingtalk_finish_draft,
            #[cfg(desktop)]
            dingtalk::dingtalk_learned_method,
            #[cfg(desktop)]
            dingtalk::dingtalk_route_incoming,
            #[cfg(desktop)]
            dingtalk::dingtalk_mark_steered,
            #[cfg(desktop)]
            dingtalk::dingtalk_mid_turn_reply,
            #[cfg(desktop)]
            dingtalk::dingtalk_release_steered,
            #[cfg(desktop)]
            dingtalk::dingtalk_send_ack,
            #[cfg(desktop)]
            dingtalk::dingtalk_send_agent_files,
            #[cfg(desktop)]
            dingtalk::dingtalk_task_route,
            #[cfg(desktop)]
            dingtalk::dingtalk_task_continue,
            #[cfg(desktop)]
            dingtalk::dingtalk_task_relabel_branch,
            #[cfg(desktop)]
            dingtalk::dingtalk_dispatch_tasks,
            #[cfg(desktop)]
            dingtalk::dingtalk_team_facts,
            #[cfg(desktop)]
            dingtalk::dingtalk_task_prepare,
            #[cfg(desktop)]
            dingtalk::dingtalk_task_context,
            #[cfg(desktop)]
            dingtalk::dingtalk_task_retry_mr,
            #[cfg(desktop)]
            dingtalk::dingtalk_task_finish,
            #[cfg(desktop)]
            dingtalk::dingtalk_task_gitlab,
            #[cfg(desktop)]
            dingtalk::dingtalk_task_publish,
            #[cfg(desktop)]
            dingtalk::dingtalk_memory_entries,
            #[cfg(desktop)]
            dingtalk::dingtalk_memory_forget,
            #[cfg(desktop)]
            dingtalk::dingtalk_personal_memory,
            #[cfg(desktop)]
            dingtalk::dingtalk_group_correction,
            #[cfg(desktop)]
            dingtalk::dingtalk_memory_clear,
            #[cfg(desktop)]
            dingtalk::dingtalk_login,
            #[cfg(desktop)]
            dingtalk::dingtalk_logout,
            #[cfg(desktop)]
            dingtalk::dingtalk_install,
            #[cfg(desktop)]
            douyin::douyin_status,
            #[cfg(desktop)]
            douyin::douyin_config_save,
            #[cfg(desktop)]
            douyin::douyin_binding_session,
            #[cfg(desktop)]
            douyin::douyin_inbox,
            #[cfg(desktop)]
            douyin::douyin_inbox_update,
            #[cfg(desktop)]
            douyin::douyin_inbox_clear,
            #[cfg(desktop)]
            douyin::douyin_inbox_remove,
            #[cfg(desktop)]
            douyin::douyin_send,
            #[cfg(desktop)]
            douyin::douyin_context,
            #[cfg(desktop)]
            douyin::douyin_videos,
            #[cfg(desktop)]
            douyin::douyin_poll_now,
            #[cfg(desktop)]
            douyin::douyin_login,
            #[cfg(desktop)]
            douyin::douyin_logout,
            #[cfg(desktop)]
            douyin::douyin_install,
            mobile_background::background_connection_status,
            mobile_background::set_background_connection,
            mobile_update::mobile_update_install,
            mobile_update::mobile_update_probe,
            remote::remote_host_start,
            remote::publish_projects,
            remote::relay_settings_status,
            remote::save_relay_settings,
            remote::remote_host_status,
            remote::remote_host_stop,
            remote::remote_host_set_theme,
            screen::screen_status,
            screen::screen_displays,
            screen::screen_request_permission,
            screen::screen_stop
        ])
        .on_window_event(|window, event| {
            if hid_the_window_instead_of_closing(window, event) {
                return;
            }
            if let tauri::WindowEvent::Destroyed = event {
                // The bridge and PTYs belong to the main window's lifetime.
                if window.label() != "main" {
                    return;
                }
                window.state::<pty_term::PtyHost>().kill_all();
                window.state::<bridge::Bridge>().stop();
                window.state::<remote::RemoteHost>().stop();
                // dws 要优雅停（SIGTERM），强杀会在钉钉服务端泄漏订阅。
                #[cfg(desktop)]
                window.state::<dingtalk::DingtalkHost>().stop();
                #[cfg(desktop)]
                window.state::<douyin::DouyinHost>().stop();
                #[cfg(desktop)]
                desktop_agent::shutdown_all();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Orbit")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            reopen_main_window(app, event);
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}

/// Closing the main window hides it instead of quitting — as long as the Host
/// is running.
///
/// The mobile Host lives in this process, so a closed window takes every
/// attached phone with it, and from the phone "the Mac stopped answering" is
/// indistinguishable from the Mac being off. Hiding keeps the Host serving and
/// the window comes back from the Dock, the show/hide hotkey, or a second
/// launch; `⌘Q` still quits. With mobile access off, closing the window means
/// what it has always meant.
///
/// macOS only, deliberately: the Dock icon and `⌘Q` are always there to bring
/// the window back or quit, while a Windows/Linux window that hides itself has
/// no tray and no menu behind it — it would leave a process the user cannot
/// find, let alone quit.
///
/// Returns whether the close request was consumed.
#[cfg(target_os = "macos")]
fn hid_the_window_instead_of_closing(window: &tauri::Window, event: &tauri::WindowEvent) -> bool {
    let tauri::WindowEvent::CloseRequested { api, .. } = event else {
        return false;
    };
    if window.label() != "main" {
        return false;
    }
    // 两件事都住在这个进程里：手机的 Host，和替你盯着钉钉的监听。窗口关了它们也得
    // 继续——网页端是「在群绑定的项目里开会话」的那一半，窗口隐藏时它仍然活着。
    if !window.state::<remote::RemoteHost>().is_running() && !window.state::<dingtalk::DingtalkHost>().is_active() && !window.state::<douyin::DouyinHost>().is_active() {
        return false;
    }
    api.prevent_close();
    let _ = window.hide();
    true
}

#[cfg(not(target_os = "macos"))]
fn hid_the_window_instead_of_closing(_window: &tauri::Window, _event: &tauri::WindowEvent) -> bool {
    false
}

/// Clicking the Dock icon while no window is visible asks the app to reopen,
/// not to launch. That is the way back from close-to-hide, whose whole point is
/// that the process — and the mobile Host inside it — outlives the window.
#[cfg(target_os = "macos")]
fn reopen_main_window(app: &tauri::AppHandle, event: tauri::RunEvent) {
    if let tauri::RunEvent::Reopen { .. } = event {
        splash::reveal(app, "reopen");
    }
}

#[cfg(all(test, unix))]
mod login_path_tests {
    use super::login_path_from_shell;
    use std::{fs, os::unix::fs::PermissionsExt, time::Duration};

    fn probe(script: &str, timeout: Duration) -> Option<String> {
        let dir = tempfile::tempdir().unwrap();
        let shell = dir.path().join("login shell");
        fs::write(&shell, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(&shell, fs::Permissions::from_mode(0o700)).unwrap();
        login_path_from_shell(shell.as_os_str(), timeout)
    }

    #[test]
    fn noisy_login_only_returns_the_configured_path() {
        // More banner output than fits in a pipe. The login command still runs. The budget is
        // generous on purpose: under a loaded test runner, dd + sh alone can take a second.
        let shell = "/bin/dd if=/dev/zero bs=1024 count=1024 2>/dev/null\nexport PATH='/tools with spaces:/bin'\nshift 2\nexec /bin/sh \"$@\"";
        assert_eq!(probe(shell, Duration::from_secs(10)).as_deref(), Some("/tools with spaces:/bin"));
    }

    #[test]
    fn stalled_or_failed_login_keeps_the_inherited_path() {
        assert!(probe("exec /bin/sleep 5", Duration::from_millis(35)).is_none());
        assert!(probe("exit 1", Duration::from_secs(2)).is_none());
    }
}
