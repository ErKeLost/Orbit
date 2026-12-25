//! # snow-scene-core
//!
//! 冬日雪景的平台无关核心：确定性模拟、统一顶点格式、软件参考光栅器。
//!
//! 分层：
//! - [`surface`]：积雪表面（列高场，面积守恒）。
//! - [`ledge`]：窗口运动 → 雪帽滑落比例。
//! - [`world`]：[`Simulation`]，把雪花、雪块、尘雾、铲雪车、圣诞老人、鼠标串成一个步进循环。
//! - [`frame`]：三角形列表顶点格式与片元模型；Metal 与软件光栅共用。
//! - [`paint`]：角色（全图元，无贴图）。
//! - [`raster`]：软件参考光栅器。
//! - [`scenario`]（feature `scenarios`）：脚本化场景，产出快照。
//! - [`png`]（feature `png`）：PNG 编解码与对比。
//!
//! 任何平台都能 `cargo test --all-features` 完整复现这里的行为。

pub mod config;
pub mod frame;
pub mod geom;
pub mod ledge;
pub mod math;
pub mod paint;
pub mod raster;
pub mod rng;
pub mod surface;
pub mod world;

#[cfg(feature = "png")]
pub mod png;
#[cfg(feature = "scenarios")]
pub mod scenario;

pub use config::{Config, Intensity};
pub use geom::Rect;
pub use world::{Simulation, Stats, WindowDef};
