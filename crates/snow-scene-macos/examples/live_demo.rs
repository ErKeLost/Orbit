//! 独立实机运行：不经 Tauri，直接在桌面上把雪景跑起来，用于真机验证与调试。
//!
//! ```text
//! cargo run --release --example live_demo -- [--seconds 20] [--intensity light|normal|heavy|blizzard]
//!        [--capture-visible] [--plow 5] [--santa 8] [--quality auto|native|eco] [--max-fps 60] [--verbose]
//! ```
//!
//! `--capture-visible` 让面板对截屏可见（默认对录屏隐身）；`--verbose` 每秒打印一行状态 JSON。

use std::sync::{Arc, Mutex};
use std::time::Duration;

use dispatch2::DispatchQueue;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
use snow_scene_core::config::Intensity;
use snow_scene_macos::{
    HostOptions, HostStatus, MainThreadExecutor, Quality, SnowSceneHost, SystemFlags,
};

/// 用 dispatch 主队列把闭包送到主线程。
struct MainQueue;

impl MainThreadExecutor for MainQueue {
    fn run(&self, f: Box<dyn FnOnce(MainThreadMarker) + Send>) {
        DispatchQueue::main().exec_async(move || {
            if let Some(mtm) = MainThreadMarker::new() {
                f(mtm);
            }
        });
    }
}

struct Args {
    seconds: f64,
    intensity: Intensity,
    capture_visible: bool,
    plow_at: Option<f64>,
    santa_at: Option<f64>,
    quality: Quality,
    max_fps: u32,
    verbose: bool,
}

fn parse_args() -> Args {
    let mut args = Args {
        seconds: 20.0,
        intensity: Intensity::Normal,
        capture_visible: false,
        plow_at: None,
        santa_at: None,
        quality: Quality::Auto,
        max_fps: 60,
        verbose: false,
    };
    let mut it = std::env::args().skip(1);
    let value = |it: &mut dyn Iterator<Item = String>, name: &str| -> String {
        it.next().unwrap_or_else(|| panic!("{name} 需要一个参数"))
    };
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--seconds" => args.seconds = value(&mut it, &arg).parse().expect("seconds"),
            "--intensity" => {
                args.intensity = Intensity::from_key(&value(&mut it, &arg)).expect("intensity")
            }
            "--capture-visible" => args.capture_visible = true,
            "--plow" => args.plow_at = Some(value(&mut it, &arg).parse().expect("plow")),
            "--santa" => args.santa_at = Some(value(&mut it, &arg).parse().expect("santa")),
            "--quality" => {
                args.quality = match value(&mut it, &arg).as_str() {
                    "auto" => Quality::Auto,
                    "native" => Quality::Native,
                    "eco" => Quality::Eco,
                    other => panic!("未知 quality：{other}"),
                }
            }
            "--max-fps" => args.max_fps = value(&mut it, &arg).parse().expect("max-fps"),
            "--verbose" => args.verbose = true,
            other => panic!("未知参数：{other}"),
        }
    }
    args
}

fn status_json(s: &HostStatus) -> String {
    let displays: Vec<String> = s
        .displays
        .iter()
        .map(|d| {
            format!(
                "{{\"id\":{},\"size\":[{},{}],\"scale\":{:.2},\"paused\":{},\"particles\":{},\"snow_area\":{:.0},\"frames\":{},\"plow\":{},\"santa\":{}}}",
                d.id,
                d.width as u32,
                d.height as u32,
                d.render_scale,
                d.paused.map(|r| format!("\"{}\"", r.key())).unwrap_or_else(|| "null".into()),
                d.particles,
                d.snow_area,
                d.frames,
                d.plow_out,
                d.santa_out
            )
        })
        .collect();
    format!(
        "{{\"running\":{},\"enabled\":{},\"windows\":{},\"frame_ms\":{:.2},\"draw_wait_ms\":{:.2},\"fps\":{:.1},\"error\":{},\"displays\":[{}]}}",
        s.running,
        s.enabled,
        s.tracked_windows,
        s.frame_ms,
        s.draw_wait_ms,
        s.measured_fps,
        s.error.as_deref().map(|e| format!("\"{e}\"")).unwrap_or_else(|| "null".into()),
        displays.join(",")
    )
}

fn main() {
    let args = parse_args();
    let mtm = MainThreadMarker::new().expect("live_demo 必须从主线程启动");
    let app = NSApplication::sharedApplication(mtm);
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    let flags = SystemFlags::new();
    flags.install_observers();

    let options = HostOptions {
        intensity: args.intensity,
        capture_visible: args.capture_visible,
        quality: args.quality,
        max_fps: args.max_fps,
        ..HostOptions::default()
    };
    let host = Arc::new(Mutex::new(SnowSceneHost::start(
        options,
        Arc::new(MainQueue),
        flags,
        true,
        0,
    )));

    // 定时动作与状态打印都在旁路线程上做；它们只调用线程安全的宿主接口。
    {
        let host = Arc::clone(&host);
        std::thread::spawn(move || {
            let start = std::time::Instant::now();
            let mut next_report = start + Duration::from_secs(1);
            let (mut plow_at, mut santa_at) = (args.plow_at, args.santa_at);
            loop {
                let elapsed = start.elapsed().as_secs_f64();
                if let Some(t) = plow_at {
                    if elapsed >= t {
                        host.lock().unwrap().summon_plow();
                        plow_at = None;
                    }
                }
                if let Some(t) = santa_at {
                    if elapsed >= t {
                        host.lock().unwrap().summon_santa();
                        santa_at = None;
                    }
                }
                std::thread::sleep(Duration::from_millis(100));
                if args.verbose && std::time::Instant::now() >= next_report {
                    next_report += Duration::from_secs(1);
                    println!("{}", status_json(&host.lock().unwrap().status()));
                }
            }
        });
    }
    if args.seconds > 0.0 {
        let host = Arc::clone(&host);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs_f64(args.seconds));
            let status = host.lock().unwrap().status();
            host.lock().unwrap().stop();
            println!("{}", status_json(&status));
            std::process::exit(0);
        });
    }
    app.run();
}
