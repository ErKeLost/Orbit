//! Metal 与软件参考光栅器的一致性：同一份三角形列表，两条路径画的必须是同一张图。

use snow_scene_core::png;
use snow_scene_core::raster::Canvas;
use snow_scene_core::scenario::{catalog, BG};
use snow_scene_macos::renderer::{composite_over, MetalRenderer};

const SCALE: f32 = 0.5;

#[test]
fn metal_matches_the_software_rasterizer() {
    let mut renderer = match MetalRenderer::new() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("skipping: no Metal ({e})");
            return;
        }
    };
    let mut report = String::from(
        "| 场景 | 顶点 | 最大通道差 | 平均差 | 有差异像素 |\n|---|---:|---:|---:|---:|\n",
    );
    for scenario in catalog() {
        let mut scenario = scenario.clone();
        scenario.prewarm = Some(20.0);
        let name = scenario.name;
        let out = scenario.run(SCALE, BG);
        let (w, h) = (out.canvas.w, out.canvas.h);
        let gpu = renderer
            .render_offscreen(&out.verts, w, h, out.sim.t)
            .expect("offscreen render");
        let canvas = Canvas {
            w,
            h,
            rgba: composite_over(BG, &gpu),
        };
        let diff = png::diff(&canvas, &out.canvas).expect("same size");
        report.push_str(&format!(
            "| {name} | {} | {} | {:.4} | {} |\n",
            out.verts.len(),
            diff.max_channel_delta,
            diff.mean_abs_delta,
            diff.differing_pixels
        ));
        std::fs::create_dir_all("/tmp/orbit-snow-snapshots/metal").expect("mkdir");
        std::fs::write(
            format!("/tmp/orbit-snow-snapshots/metal/{name}.png"),
            png::encode(&canvas),
        )
        .expect("write png");
        // 实测：最大通道差 ≤ 5、平均差 ≈ 0.004——两条路径只在舍入的最后一位不同。
        assert!(
            diff.mean_abs_delta < 0.05,
            "{name}: mean {mean} (max {max})",
            mean = diff.mean_abs_delta,
            max = diff.max_channel_delta
        );
        assert!(
            diff.max_channel_delta <= 12,
            "{name}: max channel delta {max} (mean {mean})",
            mean = diff.mean_abs_delta,
            max = diff.max_channel_delta
        );
    }
    std::fs::write("/tmp/orbit-snow-snapshots/metal/report.md", report).expect("write report");
}
