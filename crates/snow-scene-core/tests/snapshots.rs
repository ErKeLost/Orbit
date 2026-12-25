//! 快照金图：每个脚本化场景跑到指定时刻截一帧，与 `tests/snapshots/<name>.png` 逐像素对比。
//!
//! - 设置 `SNOW_UPDATE_SNAPSHOTS=1` 重新生成金图（改了视觉之后用）。
//! - 容差：单通道最大差 3、平均差 < 0.5——留给不同平台 libm 在渲染路径上的最后一位差异。
//! - 每次运行都会把联系表写到 `/tmp/orbit-snow-snapshots/`，方便人眼审图。

use std::path::PathBuf;

use snow_scene_core::png;
use snow_scene_core::scenario::{catalog, BG};

/// 每点像素数：半分辨率足够看清构图，也让金图只有 150KB 左右。
const SCALE: f32 = 0.5;

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn golden_dir() -> PathBuf {
    manifest_dir().join("tests/snapshots")
}

fn review_dir() -> PathBuf {
    PathBuf::from("/tmp/orbit-snow-snapshots")
}

#[test]
fn scenarios_match_golden_snapshots() {
    let update = std::env::var_os("SNOW_UPDATE_SNAPSHOTS").is_some();
    std::fs::create_dir_all(golden_dir()).expect("create golden dir");
    std::fs::create_dir_all(review_dir()).expect("create review dir");
    let mut tiles = Vec::new();
    let mut report = String::from("# snow-scene 快照对比报告\n\n| 场景 | 帧 | 峰值地面厚度 | 窗沿面积 | 最大通道差 | 平均差 | 有差异像素 |\n|---|---:|---:|---:|---:|---:|---:|\n");

    for scenario in catalog() {
        let started = std::time::Instant::now();
        let outcome = scenario.run(SCALE, BG);
        let elapsed = started.elapsed();
        let png_bytes = png::encode(&outcome.canvas);
        let name = scenario.name;
        std::fs::write(review_dir().join(format!("{name}.png")), &png_bytes)
            .expect("write review png");

        let golden_path = golden_dir().join(format!("{name}.png"));
        if update || !golden_path.exists() {
            std::fs::write(&golden_path, &png_bytes).expect("write golden png");
        }
        let golden = png::decode(&std::fs::read(&golden_path).expect("read golden png"))
            .expect("decode golden png");
        let diff = png::diff(&outcome.canvas, &golden).expect("sizes match");
        report.push_str(&format!(
            "| {} | {} | {:.1} | {:.0} | {} | {:.4} | {} |\n",
            name,
            outcome.frames,
            outcome.sim.surface(0).map(|s| s.peak()).unwrap_or(0.0),
            outcome.sim.window_area(),
            diff.max_channel_delta,
            diff.mean_abs_delta,
            diff.differing_pixels
        ));
        assert!(
            diff.max_channel_delta <= 3 && diff.mean_abs_delta < 0.5,
            "{name}: differs from golden: {diff:?} ({elapsed:?} to simulate {SCALE}x)"
        );
        tiles.push(outcome.canvas);
    }

    let sheet = png::contact_sheet(&tiles, 3, 6, [20, 22, 26, 255]);
    std::fs::write(review_dir().join("contact-sheet.png"), png::encode(&sheet))
        .expect("write contact sheet");
    std::fs::write(review_dir().join("report.md"), report).expect("write report");
}
