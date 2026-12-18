//! 启动画面。
//!
//! 主窗口在 `tauri.conf.json` 里是 `visible: false`。它从创建到首帧之间那段
//! 「CEF 占位页的白 → 页面底色 → 主题色 → window-state 恢复几何 → 首页银河」
//! 一串跳变，以前全都亮在用户眼前；现在这段时间由一块同尺寸的 splash 盖住：
//!
//! 1. [`show`]：按主窗口恢复好的几何建 splash（先不可见）→ 一次 `show`；
//! 2. [`splash_painted`]：splash 画完首帧后把自己置顶，再把主窗口显示在它底下。
//!    从这一刻起主窗口对 Chromium 来说是可见的，rAF / ResizeObserver 照常跑，
//!    剩下的启动和以前一模一样，只是没人看；
//! 3. [`reveal`]：页面报「就绪」（`src/lib/boot-reveal.ts`）→ splash 淡出 →
//!    主窗口拿焦点 → 关掉 splash。
//!
//! 两条看门狗兜底：splash 三秒没画出来就直接亮主窗口；页面十秒没报就绪也揭示。
//! 手机没有 splash（主窗口由 `setup` 直接 `show`），整个模块是桌面专属。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{window::Color, AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const LABEL: &str = "splash";
const MAIN: &str = "main";
/// 与 `index.html` 内联脚本里的默认底色一致：首帧之前 CEF 画的就是它。
const BACKGROUND: Color = Color(0x17, 0x17, 0x17, 0xff);
/// splash 淡出时长，和 `splash.html` 里 `.is-leaving` 的 transition 对齐。
const FADE: Duration = Duration::from_millis(180);
/// splash 这么久还没画出来：它多半坏了，主窗口直接上。
const PAINT_WATCHDOG: Duration = Duration::from_secs(3);
/// 页面这么久还没报就绪：再慢也不能把人留在 splash 上。
const READY_WATCHDOG: Duration = Duration::from_secs(10);

static PAINTED: AtomicBool = AtomicBool::new(false);
static REVEALED: AtomicBool = AtomicBool::new(false);

/// 建一块盖在主窗口位置上的 splash 并显示。必须在 window-state 插件恢复完主窗口
/// 几何之后调用——`setup` 在 `on_window_ready` 之后跑，正好。
pub fn show(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let main = app.get_webview_window(MAIN);
    let maximized = main.as_ref().and_then(|main| main.is_maximized().ok()).unwrap_or(false);
    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("splash.html".into()))
        .title("Orbit")
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .shadow(false)
        .background_color(BACKGROUND)
        .visible(false);
    if maximized {
        // 最大化要在建窗时就定下：显示后再 zoom 是一段看得见的放大动画。
        builder = builder.maximized(true);
    }
    let splash = builder.build()?;
    if let Some(main) = &main {
        if !maximized {
            // 外框对齐。两边都没有装饰，内框 == 外框，所以直接抄主窗口的 outer 值。
            if let Ok(position) = main.outer_position() {
                let _ = splash.set_position(position);
            }
            if let Ok(size) = main.outer_size() {
                let _ = splash.set_size(size);
            }
        }
    }
    let _ = splash.show();
    let _ = splash.set_focus();
    log::info!("[orbit] splash shown (main maximized: {maximized})");
    Ok(splash)
}

/// splash 画完首帧。先把它置顶，再把主窗口显示在它底下：主窗口从这一刻起
/// 是「可见」的，启动余下的部分在 splash 下面照常进行。
#[tauri::command]
pub fn splash_painted(app: AppHandle, window: WebviewWindow) {
    if window.label() != LABEL || PAINTED.swap(true, Ordering::SeqCst) {
        return;
    }
    log::info!("[orbit] splash painted; showing main window underneath");
    if let Some(splash) = app.get_webview_window(LABEL) {
        let _ = splash.set_always_on_top(true);
    }
    if let Some(main) = app.get_webview_window(MAIN) {
        let _ = main.show();
    }
}

/// 页面报就绪（`src/lib/boot-reveal.ts`）。只认主窗口。
#[tauri::command]
pub fn reveal_main_window(app: AppHandle, window: WebviewWindow, reason: Option<String>) {
    if window.label() != MAIN {
        return;
    }
    reveal(&app, reason.as_deref().unwrap_or("ready"));
}

/// 把主窗口亮出来。splash 画过就先淡出再关；没画过、或已经揭示过（第二次启动、
/// 点 Dock 图标、⌘R 重载）就直接 show + focus。
pub fn reveal(app: &AppHandle, reason: &str) {
    let splash = app.get_webview_window(LABEL);
    let painted = PAINTED.load(Ordering::SeqCst);
    let first = !REVEALED.swap(true, Ordering::SeqCst);
    log::info!("[orbit] revealing main window ({reason}, splash painted: {painted}, first: {first})");
    let Some(splash) = splash else {
        show_main(app);
        return;
    };
    if !first || !painted {
        let _ = splash.close();
        show_main(app);
        return;
    }
    let _ = splash.eval("document.documentElement.classList.add('is-leaving')");
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FADE);
        show_main(&handle);
        if let Some(splash) = handle.get_webview_window(LABEL) {
            let _ = splash.close();
        }
    });
}

fn show_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window(MAIN) {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// 两条看门狗：splash 没画出来，或页面没报就绪，都不能让人盯着 splash 不动。
pub fn arm_watchdogs(app: &AppHandle) {
    let paint = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(PAINT_WATCHDOG);
        if PAINTED.load(Ordering::SeqCst) {
            return;
        }
        log::warn!("[orbit] splash did not paint within {PAINT_WATCHDOG:?}; showing the main window");
        show_main(&paint);
    });
    let ready = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(READY_WATCHDOG);
        reveal(&ready, "watchdog");
    });
}
