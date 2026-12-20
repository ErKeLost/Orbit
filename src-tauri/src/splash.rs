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
use tauri::{
    window::Color, AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition,
    PhysicalRect, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

pub const LABEL: &str = "splash";
const MAIN: &str = "main";
const DEFAULT_WIDTH: f64 = 1280.0;
const DEFAULT_HEIGHT: f64 = 840.0;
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

#[derive(Debug, Clone, Copy, PartialEq)]
struct SplashFrame {
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    physical_position: PhysicalPosition<i32>,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    physical_size: PhysicalSize<u32>,
    logical_position: LogicalPosition<f64>,
    logical_size: LogicalSize<f64>,
}

/// 按主窗口几何与所在屏幕的可用区，算出 splash 建窗时就该落定的矩形。
///
/// 两个 macOS 坑必须在这里一起避开：
/// 1. 不能先建默认 800×600 再 `set_position` + `set_size`：`winit-appkit` 的
///    `set_size` 走 `NSWindow::setContentSize:`，固定**左下角**向上生长；
///    borderless 窗口又不受菜单栏约束，主窗口每高出 600pt 就会整块往上蹿，
///    导致居中的 logo 掉到屏幕顶部，同时 CEF 子视图首帧也会按 800×600 起步。
/// 2. 主窗口在 `show()` 之前还是隐藏态，如果上次存在外接竖屏上的高度超出了当前
///    屏幕的 `visibleFrame`，AppKit 会在 `orderFront` 时把它压回可用区；splash
///    提前按同样的规则约束，盖上去就能严丝合缝、logo 稳稳居中。
fn resolve_splash_frame(
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    scale: f64,
    work_area: Option<PhysicalRect<i32, u32>>,
    constrain_to_work_area: bool,
) -> Option<SplashFrame> {
    if size.width == 0 || size.height == 0 {
        return None;
    }
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let (physical_position, physical_size) = match (constrain_to_work_area, work_area) {
        (true, Some(area)) if area.size.width > 0 && area.size.height > 0 => {
            let width = size.width.min(area.size.width);
            let height = size.height.min(area.size.height);
            let x = if size.width > area.size.width {
                area.position.x
            } else {
                position.x
            };
            let y = if size.height > area.size.height {
                area.position.y
            } else {
                position.y.max(area.position.y)
            };
            (PhysicalPosition::new(x, y), PhysicalSize::new(width, height))
        }
        _ => (position, size),
    };
    Some(SplashFrame {
        physical_position,
        physical_size,
        logical_position: physical_position.to_logical(scale),
        logical_size: physical_size.to_logical(scale),
    })
}

/// 建一块盖在主窗口位置上的 splash 并显示。必须在 window-state 插件恢复完主窗口
/// 几何之后调用——`setup` 在 `on_window_ready` 之后跑，正好。
pub fn show(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let main = app.get_webview_window(MAIN);
    let maximized = main
        .as_ref()
        .and_then(|main| main.is_maximized().ok())
        .unwrap_or(false);
    let fullscreen = main
        .as_ref()
        .and_then(|main| main.is_fullscreen().ok())
        .unwrap_or(false);
    let monitor = main.as_ref().and_then(|main| {
        main.current_monitor()
            .ok()
            .flatten()
            .or_else(|| main.primary_monitor().ok().flatten())
    });
    let work_area = monitor.as_ref().map(|monitor| *monitor.work_area());
    let frame = main.as_ref().and_then(|main| {
        let scale = main.scale_factor().ok().unwrap_or(1.0);
        // macOS 上 `resizable(false)` + `maximized(true)` 会把窗口硬放到 `mainScreen`，
        // 外接屏最大化时会错屏；直接用主窗口所在屏的 `work_area` 建窗就准且无放大动画。
        if cfg!(target_os = "macos") && maximized && !fullscreen {
            if let Some(monitor) = &monitor {
                let area = *monitor.work_area();
                return resolve_splash_frame(
                    area.position,
                    area.size,
                    monitor.scale_factor(),
                    None,
                    false,
                );
            }
        }
        let position = main.outer_position().ok()?;
        let size = main.outer_size().ok()?;
        resolve_splash_frame(
            position,
            size,
            scale,
            work_area,
            cfg!(target_os = "macos") && !fullscreen,
        )
    });

    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("splash.html".into()))
        .title("Orbit")
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .shadow(false)
        .background_color(BACKGROUND)
        .visible(false);
    if let Some(frame) = frame {
        builder = builder
            .inner_size(frame.logical_size.width, frame.logical_size.height)
            .position(frame.logical_position.x, frame.logical_position.y);
    } else {
        builder = builder.inner_size(DEFAULT_WIDTH, DEFAULT_HEIGHT).center();
    }
    if maximized && !cfg!(target_os = "macos") {
        // 最大化要在建窗时就定下：显示后再 zoom 是一段看得见的放大动画。
        builder = builder.maximized(true);
    }
    let splash = builder.build()?;
    #[cfg(not(target_os = "macos"))]
    if !maximized {
        if let Some(frame) = frame {
            // Windows 多屏异 DPI 下 builder 的逻辑坐标会按主屏缩放，建完再按物理像素对齐；
            // 始终先 set_size 再 set_position，避免尺寸变化把原点带偏。
            let _ = splash.set_size(frame.physical_size);
            let _ = splash.set_position(frame.physical_position);
        }
    }
    let _ = splash.show();
    let _ = splash.set_focus();
    log::info!(
        "[orbit] splash shown (main maximized: {maximized}, fullscreen: {fullscreen}, pos: {:?}, size: {:?})",
        splash.outer_position().ok(),
        splash.outer_size().ok(),
    );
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

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: i32, y: i32, width: u32, height: u32) -> PhysicalRect<i32, u32> {
        PhysicalRect {
            position: PhysicalPosition::new(x, y),
            size: PhysicalSize::new(width, height),
        }
    }

    #[test]
    fn preserves_window_that_fits_inside_work_area() {
        let frame = resolve_splash_frame(
            PhysicalPosition::new(232, 282),
            PhysicalSize::new(2560, 1400),
            2.0,
            Some(rect(0, 76, 3024, 1670)),
            true,
        )
        .expect("valid frame");
        assert_eq!(frame.logical_position, LogicalPosition::new(116.0, 141.0));
        assert_eq!(frame.logical_size, LogicalSize::new(1280.0, 700.0));
    }

    #[test]
    fn clamps_oversized_preshow_window_to_macos_work_area() {
        // Reproduces an external vertical monitor's saved height (2830px) restored onto a
        // 3024×1964 MacBook display (visible work area 3024×1670 starting at y=76).
        let frame = resolve_splash_frame(
            PhysicalPosition::new(232, 76),
            PhysicalSize::new(2560, 2830),
            2.0,
            Some(rect(0, 76, 3024, 1670)),
            true,
        )
        .expect("valid frame");
        assert_eq!(frame.physical_position, PhysicalPosition::new(232, 76));
        assert_eq!(frame.physical_size, PhysicalSize::new(2560, 1670));
        assert_eq!(frame.logical_position, LogicalPosition::new(116.0, 38.0));
        assert_eq!(frame.logical_size, LogicalSize::new(1280.0, 835.0));
    }

    #[test]
    fn keeps_negative_y_coordinates_on_secondary_monitor() {
        let frame = resolve_splash_frame(
            PhysicalPosition::new(3024, -866),
            PhysicalSize::new(2560, 2830),
            2.0,
            Some(rect(3024, -866, 2560, 2880)),
            true,
        )
        .expect("valid frame");
        assert_eq!(frame.logical_position, LogicalPosition::new(1512.0, -433.0));
        assert_eq!(frame.logical_size, LogicalSize::new(1280.0, 1415.0));
    }

    #[test]
    fn nudges_top_below_menu_bar_when_above_work_area() {
        let frame = resolve_splash_frame(
            PhysicalPosition::new(232, -100),
            PhysicalSize::new(2560, 1400),
            2.0,
            Some(rect(0, 76, 3024, 1670)),
            true,
        )
        .expect("valid frame");
        assert_eq!(frame.logical_position, LogicalPosition::new(116.0, 38.0));
        assert_eq!(frame.logical_size, LogicalSize::new(1280.0, 700.0));
    }

    #[test]
    fn skips_work_area_clamp_when_disabled_for_fullscreen() {
        let frame = resolve_splash_frame(
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(3024, 1964),
            2.0,
            Some(rect(0, 76, 3024, 1670)),
            false,
        )
        .expect("valid frame");
        assert_eq!(frame.logical_position, LogicalPosition::new(0.0, 0.0));
        assert_eq!(frame.logical_size, LogicalSize::new(1512.0, 982.0));
    }

    #[test]
    fn rejects_zero_sized_window() {
        assert!(resolve_splash_frame(
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(0, 840),
            2.0,
            None,
            true,
        )
        .is_none());
    }
}
