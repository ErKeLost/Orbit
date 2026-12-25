//! 开发工具：把某个场景快照的一个区域放大若干倍写成 PNG，供人眼审图。
//!
//! 用法：`cargo run --example zoom -- <场景名> <x> <y> <w> <h> <放大倍数> <渲染比例>`
//! 坐标是渲染比例下的像素。输出到 `/tmp/orbit-snow-snapshots/zoom-<场景名>.png`。

use snow_scene_core::png;
use snow_scene_core::raster::Canvas;
use snow_scene_core::scenario::{catalog, BG};

fn arg(args: &[String], i: usize, default: &str) -> String {
    args.get(i).cloned().unwrap_or_else(|| default.to_string())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let name = arg(&args, 1, "05_window_caps");
    let (x, y, w, h): (usize, usize, usize, usize) = (
        arg(&args, 2, "30").parse().expect("x"),
        arg(&args, 3, "300").parse().expect("y"),
        arg(&args, 4, "80").parse().expect("w"),
        arg(&args, 5, "60").parse().expect("h"),
    );
    let zoom: usize = arg(&args, 6, "8").parse().expect("zoom");
    let scale: f32 = arg(&args, 7, "0.5").parse().expect("scale");
    let scenario = catalog()
        .into_iter()
        .find(|s| s.name == name)
        .unwrap_or_else(|| panic!("unknown scenario {name}"));
    let out = scenario.run(scale, BG);
    let c = &out.canvas;
    let mut z = Canvas::new(w * zoom, h * zoom, [0, 0, 0, 255]);
    for yy in 0..h * zoom {
        for xx in 0..w * zoom {
            let p = c.pixel((x + xx / zoom).min(c.w - 1), (y + yy / zoom).min(c.h - 1));
            let i = (yy * w * zoom + xx) * 4;
            z.rgba[i..i + 4].copy_from_slice(&p);
        }
    }
    std::fs::create_dir_all("/tmp/orbit-snow-snapshots").expect("mkdir");
    let path = format!("/tmp/orbit-snow-snapshots/zoom-{name}.png");
    std::fs::write(&path, png::encode(&z)).expect("write zoom");
    println!("{path}");
}
