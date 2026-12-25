//! 透明、点击穿透、压在 Dock 下面的全屏面板。所有函数都必须在主线程调用。
//!
//! 一块显示器一个 `NSPanel`：不透明度 0、不接收鼠标、跨所有 Space、不进 Mission Control 切换，
//! 默认对截屏和屏幕共享隐身（`sharingType = None`），避免污染桌面 agent 的截图。

use std::cell::RefCell;
use std::collections::HashMap;

use objc2::rc::Retained;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSBackingStoreType, NSColor, NSPanel, NSScreen, NSView, NSWindowCollectionBehavior,
    NSWindowOcclusionState, NSWindowSharingType, NSWindowStyleMask,
};
use objc2_foundation::{NSPoint, NSRect, NSSize};
use objc2_quartz_core::CAMetalLayer;

use crate::cg::{self, Rect};
use crate::renderer::{DeviceHandle, MetalRenderer};

/// 可以跨线程传递的图层句柄。`CAMetalLayer` 的 `nextDrawable` / 绘制是线程安全的。
#[derive(Clone)]
pub struct LayerHandle(pub Retained<CAMetalLayer>);

unsafe impl Send for LayerHandle {}
unsafe impl Sync for LayerHandle {}

/// 面板建好之后宿主线程需要知道的全部信息。
#[derive(Clone)]
pub struct PanelInfo {
    pub layer: LayerHandle,
    /// 窗口号，用于把它从「被跟踪的窗口」里排除。
    pub window_number: i32,
    /// 地面线（显示器局部坐标，pt）：无自动隐藏的 Dock 顶边，否则是屏幕底边。
    pub ground_y: f32,
    /// 显示器后备缩放（Retina 为 2）。
    pub backing_scale: f32,
    pub width: f32,
    pub height: f32,
}

thread_local! {
    static PANELS: RefCell<HashMap<u32, (Retained<NSPanel>, PanelInfo)>> = RefCell::new(HashMap::new());
}

/// 面板所在层级：高于所有普通窗口，低于 Dock 与菜单栏。
pub fn level() -> isize {
    cg::level_below_dock()
}

fn screen_geometry(mtm: MainThreadMarker, bounds: &Rect) -> Option<(NSRect, f32, f32)> {
    let screens = NSScreen::screens(mtm);
    let main_height = screens.firstObject()?.frame().size.height;
    for screen in screens.iter() {
        let frame = screen.frame();
        // AppKit 原点在主显示器左下，CoreGraphics 在左上。
        let cg_y = main_height - (frame.origin.y + frame.size.height);
        let close = |a: f64, b: f64| (a - b).abs() < 1.5;
        if close(frame.origin.x, bounds.x)
            && close(cg_y, bounds.y)
            && close(frame.size.width, bounds.w)
            && close(frame.size.height, bounds.h)
        {
            let visible = screen.visibleFrame();
            // 只考虑贴底的 Dock；Dock 在左右两侧时不影响地面线。
            let dock_bottom = (visible.origin.y - frame.origin.y).max(0.0) as f32;
            return Some((frame, dock_bottom, screen.backingScaleFactor() as f32));
        }
    }
    None
}

/// 为显示器 `display_id` 建面板，并在主线程上新建图层挂上去。已经建过则直接返回已有信息。
pub fn ensure(
    mtm: MainThreadMarker,
    display_id: u32,
    bounds: &Rect,
    device: &DeviceHandle,
    capture_visible: bool,
) -> Result<PanelInfo, String> {
    // 图层必须在主线程创建，见 MetalRenderer::make_layer。
    let layer = LayerHandle(MetalRenderer::make_layer(&device.0));
    if let Some(info) = PANELS.with(|p| p.borrow().get(&display_id).map(|(_, info)| info.clone())) {
        return Ok(info);
    }
    let (frame, dock_bottom, backing_scale) = screen_geometry(mtm, bounds)
        .ok_or_else(|| format!("显示器 {display_id} 没有对应的 NSScreen"))?;
    let (w, h) = (bounds.w as f32, bounds.h as f32);
    let content = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(w as f64, h as f64));
    let view = NSView::initWithFrame(mtm.alloc(), content);
    // 顺序不能反：先挂图层再打开 wantsLayer，视图才是「托管」这个图层的宿主；
    // 反过来的话 AppKit 会把它当成自己的绘制层，每次刷新用空的 drawRect 盖掉 Metal 的内容。
    view.setLayer(Some(&layer.0));
    view.setWantsLayer(true);

    let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
    let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
        mtm.alloc(),
        frame,
        style,
        NSBackingStoreType::Buffered,
        false,
    );
    panel.setFloatingPanel(true);
    panel.setBecomesKeyOnlyIfNeeded(true);
    panel.setLevel(level());
    panel.setOpaque(false);
    panel.setBackgroundColor(Some(&NSColor::clearColor()));
    panel.setHasShadow(false);
    panel.setIgnoresMouseEvents(true);
    panel.setHidesOnDeactivate(false);
    panel.setSharingType(if capture_visible {
        NSWindowSharingType::ReadOnly
    } else {
        NSWindowSharingType::None
    });
    // 故意不加 FullScreenAuxiliary：原生全屏 Space 会自然盖住它，省掉轮询判断。
    panel.setCollectionBehavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::IgnoresCycle,
    );
    unsafe {
        panel.setReleasedWhenClosed(false);
    }
    panel.setContentView(Some(&view));
    panel.setFrame_display(frame, false);
    panel.orderFrontRegardless();

    let info = PanelInfo {
        layer,
        window_number: panel.windowNumber() as i32,
        ground_y: h - dock_bottom,
        backing_scale,
        width: w,
        height: h,
    };
    PANELS.with(|p| p.borrow_mut().insert(display_id, (panel, info.clone())));
    Ok(info)
}

pub fn remove(mtm: MainThreadMarker, display_id: u32) {
    if let Some((panel, _)) = PANELS.with(|p| p.borrow_mut().remove(&display_id)) {
        let _ = mtm;
        panel.orderOut(None);
    }
}

pub fn remove_all(mtm: MainThreadMarker) {
    for (_, (panel, _)) in PANELS.with(|p| std::mem::take(&mut *p.borrow_mut())) {
        let _ = mtm;
        panel.orderOut(None);
    }
}

fn with_panel(display_id: u32, f: impl FnOnce(&NSPanel)) {
    let panel = PANELS.with(|p| p.borrow().get(&display_id).map(|(panel, _)| panel.clone()));
    if let Some(panel) = panel {
        f(&panel);
    }
}

pub fn set_visible(_mtm: MainThreadMarker, display_id: u32, visible: bool) {
    with_panel(display_id, |panel| {
        if visible {
            panel.orderFrontRegardless();
        } else {
            panel.orderOut(None);
        }
    });
}

pub fn set_capture_visible(_mtm: MainThreadMarker, display_id: u32, on: bool) {
    with_panel(display_id, |panel| {
        panel.setSharingType(if on {
            NSWindowSharingType::ReadOnly
        } else {
            NSWindowSharingType::None
        });
    });
}

/// 面板此刻是否真的在屏幕上（已显示且没被完全遮挡）。
pub fn is_visible(_mtm: MainThreadMarker, display_id: u32) -> bool {
    let mut visible = false;
    with_panel(display_id, |panel| {
        visible = panel.isVisible()
            && panel
                .occlusionState()
                .contains(NSWindowOcclusionState::Visible);
    });
    visible
}

/// 调试信息：面板与图层的几何、缩放、可见性。
pub fn debug_info(_mtm: MainThreadMarker, display_id: u32) -> String {
    let mut out = String::new();
    with_panel(display_id, |panel| {
        let frame = panel.frame();
        let content = panel.contentView();
        let view = content.as_ref().map(|v| v.frame());
        let layer = content.as_ref().and_then(|v| v.layer());
        let l = layer
            .as_ref()
            .map(|l| (l.bounds(), l.contentsScale(), l.isOpaque()));
        out = format!(
            "window frame=({:.0},{:.0} {:.0}x{:.0}) visible={} occlusion={:?} level={} view={:?} layer={:?} sharing={:?}",
            frame.origin.x,
            frame.origin.y,
            frame.size.width,
            frame.size.height,
            panel.isVisible(),
            panel.occlusionState(),
            panel.level(),
            view,
            l,
            panel.sharingType()
        );
    });
    out
}

/// 当前管理着的显示器 id。
pub fn display_ids() -> Vec<u32> {
    PANELS.with(|p| p.borrow().keys().copied().collect())
}

pub fn window_numbers() -> Vec<i32> {
    PANELS.with(|p| {
        p.borrow()
            .values()
            .map(|(_, info)| info.window_number)
            .collect()
    })
}
