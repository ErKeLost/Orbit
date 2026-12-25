//! 调试：按前后顺序打印屏幕上所有窗口的层级、属主、范围与透明度。
use snow_scene_macos::cg;
fn main() {
    let filter = std::env::args().nth(1);
    for w in cg::all_windows() {
        if let Some(f) = &filter {
            if !w.owner.to_lowercase().contains(&f.to_lowercase()) {
                continue;
            }
        }
        println!(
            "id={:6} layer={:3} pid={:6} alpha={:.2} onscreen={} owner={:?} name={:?} bounds=({:.0},{:.0} {:.0}x{:.0})",
            w.id, w.layer, w.pid, w.alpha, w.onscreen, w.owner, w.name, w.bounds.x, w.bounds.y, w.bounds.w, w.bounds.h
        );
    }
}
