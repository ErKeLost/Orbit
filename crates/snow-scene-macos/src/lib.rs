//! # snow-scene-macos
//!
//! 冬日雪景在 macOS 上的宿主：透明点击穿透面板、Metal 渲染、窗口跟踪与省电策略。
//! 可以脱离 Tauri，用 `examples/live_demo.rs` 在真机上直接跑起来。
//!
//! - [`cg`]：CoreGraphics 的最小原始绑定（窗口列表、显示器、鼠标、电源），免权限。
//! - [`panel`]：每块显示器一个透明面板（只在主线程使用）。
//! - [`renderer`]：Metal 渲染器，片元模型与核心的软件光栅器逐行对应。
//! - [`policy`]：省电与打扰策略（纯函数）。
//! - [`system`]：锁屏 / 休眠 / 会话 / 电源状态。
//! - [`host`]：把它们串起来的主循环。

pub mod cg;
pub mod host;
pub mod panel;
pub mod policy;
pub mod renderer;
pub mod system;

pub use host::{
    DisplayStatus, HostOptions, HostStatus, MainThreadExecutor, Quality, SnowSceneHost,
};
pub use policy::{PauseReason, Thermal};
pub use renderer::MetalRenderer;
pub use system::SystemFlags;
