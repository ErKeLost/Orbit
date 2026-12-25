//! 宿主主循环：一条专用线程，按显示器各跑一份模拟，把窗口、鼠标、电源状态喂进去，
//! 再把每帧的三角形列表交给 Metal 画到各自的透明面板上。
//!
//! 所有 AppKit 对象都只在主线程创建和操作；线程之间只传纯数据和 `CAMetalLayer` 句柄。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use objc2::MainThreadMarker;
use objc2_core_foundation::CGFloat;
use objc2_core_foundation::CGSize;
use snow_scene_core::config::{Config, Intensity};
use snow_scene_core::geom::Rect;
use snow_scene_core::world::{PlowState, SantaState, Simulation, WindowDef};

use crate::cg::{self, Rect as CgRect, WindowInfo};
use crate::panel::{self, LayerHandle, PanelInfo};
use crate::policy::{decide, Activity, PauseReason, PolicyInput, FULL_FPS};
use crate::renderer::MetalRenderer;
use crate::system::SystemFlags;

/// 把闭包送到主线程执行。Tauri 侧用 `run_on_main_thread` 实现，独立示例用 dispatch 主队列。
pub trait MainThreadExecutor: Send + Sync + 'static {
    fn run(&self, f: Box<dyn FnOnce(MainThreadMarker) + Send>);
}

/// 渲染分辨率策略。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Quality {
    /// 原生分辨率，但每块显示器的像素总数不超过约 650 万。
    #[default]
    Auto,
    /// 始终原生分辨率。
    Native,
    /// 省 GPU：每点 1 像素。
    Eco,
}

#[derive(Clone, Debug, PartialEq)]
pub struct HostOptions {
    pub intensity: Intensity,
    /// 是否让截屏 / 屏幕共享拍到雪。默认隐身，避免进桌面 agent 的截图。
    pub capture_visible: bool,
    pub characters: bool,
    pub santa: bool,
    pub cursor_carve: bool,
    /// 焦点窗口里雪花的不透明度倍率；1 表示不变暗。
    pub focus_dim: f32,
    pub quality: Quality,
    pub seed: u64,
    /// 帧率硬上限（策略算出来的帧率不会超过它）。
    pub max_fps: u32,
}

impl Default for HostOptions {
    fn default() -> Self {
        HostOptions {
            intensity: Intensity::Normal,
            capture_visible: false,
            characters: true,
            santa: true,
            cursor_carve: true,
            focus_dim: 0.6,
            quality: Quality::Auto,
            seed: 0x5EED,
            max_fps: FULL_FPS,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DisplayStatus {
    pub id: u32,
    pub width: f32,
    pub height: f32,
    pub render_scale: f32,
    pub paused: Option<PauseReason>,
    pub particles: usize,
    pub snow_area: f32,
    pub frames: u64,
    pub plow_out: bool,
    pub santa_out: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct HostStatus {
    pub running: bool,
    pub enabled: bool,
    pub displays: Vec<DisplayStatus>,
    pub tracked_windows: usize,
    pub frame_ms: f32,
    /// 上一秒里，`nextDrawable`（等垂直同步）平均占掉的时间（毫秒）。
    pub draw_wait_ms: f32,
    pub measured_fps: f32,
    pub error: Option<String>,
}

/// 主线程建面板的结果：成功时带上显示器范围。
type PanelResult = Result<(PanelInfo, CgRect), String>;

enum Command {
    SetIntensity(Intensity),
    SetCaptureVisible(bool),
    SummonPlow,
    SummonSanta,
}

struct Shared {
    stop: AtomicBool,
    enabled: AtomicBool,
    hero_window: AtomicU32,
    options: Mutex<HostOptions>,
    commands: Mutex<Vec<Command>>,
    status: Mutex<HostStatus>,
    /// 主线程建好面板后把结果放在这里。
    slots: Mutex<HashMap<u32, PanelResult>>,
    visibility: Mutex<HashMap<u32, bool>>,
    executor: Arc<dyn MainThreadExecutor>,
    flags: Arc<SystemFlags>,
}

impl Shared {
    fn on_main(&self, f: impl FnOnce(MainThreadMarker) + Send + 'static) {
        self.executor.run(Box::new(f));
    }

    fn show_panel(&self, id: u32, visible: bool) {
        self.on_main(move |mtm| panel::set_visible(mtm, id, visible));
    }
}

/// 雪景宿主。创建后立即在后台线程运行；`Drop` 时停线程并撤掉全部面板。
pub struct SnowSceneHost {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl SnowSceneHost {
    /// `hero_window` 是 Orbit 主窗口的 CGWindowID（0 表示没有）：圣诞老人优先在它屋顶上散步。
    pub fn start(
        options: HostOptions,
        executor: Arc<dyn MainThreadExecutor>,
        flags: Arc<SystemFlags>,
        enabled: bool,
        hero_window: u32,
    ) -> Self {
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            enabled: AtomicBool::new(enabled),
            hero_window: AtomicU32::new(hero_window),
            options: Mutex::new(options),
            commands: Mutex::new(Vec::new()),
            status: Mutex::new(HostStatus {
                running: true,
                enabled,
                ..HostStatus::default()
            }),
            slots: Mutex::new(HashMap::new()),
            visibility: Mutex::new(HashMap::new()),
            executor,
            flags,
        });
        let thread = std::thread::Builder::new()
            .name("orbit-snow-scene".into())
            .spawn({
                let shared = Arc::clone(&shared);
                move || run_scene(shared)
            })
            .expect("spawn snow scene thread");
        SnowSceneHost {
            shared,
            thread: Some(thread),
        }
    }

    pub fn stop(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }

    pub fn set_enabled(&self, on: bool) {
        self.shared.enabled.store(on, Ordering::SeqCst);
    }

    pub fn enabled(&self) -> bool {
        self.shared.enabled.load(Ordering::SeqCst)
    }

    pub fn set_intensity(&self, level: Intensity) {
        self.shared
            .commands
            .lock()
            .unwrap()
            .push(Command::SetIntensity(level));
    }

    pub fn set_capture_visible(&self, on: bool) {
        self.shared
            .commands
            .lock()
            .unwrap()
            .push(Command::SetCaptureVisible(on));
    }

    pub fn summon_plow(&self) {
        self.shared
            .commands
            .lock()
            .unwrap()
            .push(Command::SummonPlow);
    }

    pub fn summon_santa(&self) {
        self.shared
            .commands
            .lock()
            .unwrap()
            .push(Command::SummonSanta);
    }

    pub fn set_hero_window(&self, id: u32) {
        self.shared.hero_window.store(id, Ordering::SeqCst);
    }

    pub fn status(&self) -> HostStatus {
        self.shared.status.lock().unwrap().clone()
    }
}

impl Drop for SnowSceneHost {
    fn drop(&mut self) {
        self.stop();
    }
}

struct DisplayState {
    bounds: CgRect,
    sim: Simulation,
    layer: LayerHandle,
    render_scale: f32,
    accumulator: f64,
    paused: Option<PauseReason>,
    frames: u64,
}

/// 按 [`Quality`] 和显示器尺寸决定每点像素数。
pub fn render_scale_for(quality: Quality, width: f32, height: f32, backing_scale: f32) -> f32 {
    match quality {
        Quality::Native => backing_scale,
        Quality::Eco => 1.0,
        Quality::Auto => {
            let native_pixels = width * height * backing_scale * backing_scale;
            backing_scale * (6_500_000.0 / native_pixels).sqrt().min(1.0)
        }
    }
}

impl DisplayState {
    fn new(info: &PanelInfo, bounds: CgRect, options: &HostOptions) -> Self {
        let mut cfg = Config::for_intensity(options.intensity);
        cfg.characters = options.characters;
        cfg.santa = options.santa;
        cfg.cursor_carve = options.cursor_carve;
        cfg.focus_dim = options.focus_dim;
        let (w, h) = (info.width, info.height);
        let render_scale = render_scale_for(options.quality, w, h, info.backing_scale);
        let layer = &info.layer.0;
        layer.setContentsScale(render_scale as CGFloat);
        layer.setDrawableSize(CGSize::new(
            (w * render_scale) as f64,
            (h * render_scale) as f64,
        ));
        let mut sim = Simulation::new(
            w,
            h,
            info.ground_y,
            cfg,
            options.seed.wrapping_add(info.window_number as u64),
        );
        sim.prewarm(cfg.prewarm_secs);
        DisplayState {
            bounds,
            sim,
            layer: info.layer.clone(),
            render_scale,
            accumulator: 0.0,
            paused: None,
            frames: 0,
        }
    }
}

const SIM_DT: f32 = 1.0 / 60.0;
const WINDOW_POLL_IDLE: Duration = Duration::from_millis(200);
const WINDOW_POLL_BUSY: Duration = Duration::from_millis(50);
const DISPLAY_POLL: Duration = Duration::from_millis(1000);
const POWER_POLL: Duration = Duration::from_millis(3000);
const BUSY_LINGER: Duration = Duration::from_millis(700);

/// 窗口矩形换算到显示器局部坐标并裁剪到屏幕内。
pub fn to_local(bounds: &CgRect, display: &CgRect, w: f32, h: f32) -> Rect {
    Rect::new(
        (bounds.x - display.x) as f32,
        (bounds.y - display.y) as f32,
        bounds.w as f32,
        bounds.h as f32,
    )
    .clipped_to(&Rect::new(0.0, 0.0, w, h))
}

/// 这块显示器是否被一个（几乎）铺满全屏的窗口盖住：顶部贴边、宽高都到边。
pub fn is_covered(windows: &[WindowInfo], display: &CgRect, w: f32, h: f32) -> bool {
    windows.iter().any(|win| {
        let local = to_local(&win.bounds, display, w, h);
        local.w >= w - 2.0 && local.h >= h - 2.0 && local.y <= 2.0
    })
}

/// 把当前线程提升到「用户交互」QoS：定时器合并的容忍度更小，`sleep` 不会一睡就多睡几毫秒。
fn become_interactive() {
    const QOS_CLASS_USER_INTERACTIVE: u32 = 0x21;
    extern "C" {
        fn pthread_set_qos_class_self_np(qos_class: u32, relative_priority: i32) -> i32;
    }
    unsafe {
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
    }
}

fn run_scene(shared: Arc<Shared>) {
    become_interactive();
    let mut renderer = match MetalRenderer::new() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[snow-scene] {e}");
            let mut status = shared.status.lock().unwrap();
            status.error = Some(e);
            status.running = false;
            return;
        }
    };
    let self_pid = std::process::id() as i32;
    let mut displays: HashMap<u32, DisplayState> = HashMap::new();
    let mut pending: HashSet<u32> = HashSet::new();
    let mut windows: Vec<WindowInfo> = Vec::new();
    let mut windows_changed_at = Instant::now() - BUSY_LINGER;
    let (mut next_window_poll, mut next_display_poll, mut next_power_poll, mut next_status) = (
        Instant::now(),
        Instant::now(),
        Instant::now(),
        Instant::now(),
    );
    let (mut fps_window_start, mut fps_frames) = (Instant::now(), 0u32);
    let mut measured_fps = 0.0f32;
    let mut frame_ms;
    let (mut draw_wait_total, mut draw_count) = (0.0f32, 0u32);
    let mut draw_wait_ms = 0.0f32;
    let mut last_tick = Instant::now();

    loop {
        if shared.stop.load(Ordering::SeqCst) {
            break;
        }
        let tick_start = Instant::now();
        let enabled = shared.enabled.load(Ordering::SeqCst);
        let options = shared.options.lock().unwrap().clone();

        // ---- 命令 ----
        let commands: Vec<Command> = std::mem::take(&mut *shared.commands.lock().unwrap());
        for command in commands {
            match command {
                Command::SetIntensity(level) => {
                    shared.options.lock().unwrap().intensity = level;
                    for d in displays.values_mut() {
                        d.sim.set_intensity(level);
                    }
                }
                Command::SetCaptureVisible(on) => {
                    shared.options.lock().unwrap().capture_visible = on;
                    let ids: Vec<u32> = displays.keys().copied().collect();
                    shared.on_main(move |mtm| {
                        for id in ids {
                            panel::set_capture_visible(mtm, id, on);
                        }
                    });
                }
                Command::SummonPlow => {
                    for d in displays.values_mut() {
                        d.sim.summon_plow(None);
                    }
                }
                Command::SummonSanta => {
                    let mut done = false;
                    for d in displays.values_mut() {
                        if !done && d.sim.summon_santa() {
                            done = true;
                        }
                    }
                }
            }
        }

        // ---- 显示器对账 + 可见性 ----
        if tick_start >= next_display_poll {
            next_display_poll = tick_start + DISPLAY_POLL;
            let active = cg::active_displays();
            for &id in &active {
                if displays.contains_key(&id) || pending.contains(&id) {
                    continue;
                }
                pending.insert(id);
                let device = renderer.device();
                let bounds = cg::display_bounds(id);
                let capture_visible = options.capture_visible;
                let target = Arc::clone(&shared);
                shared.on_main(move |mtm| {
                    let result = panel::ensure(mtm, id, &bounds, &device, capture_visible)
                        .map(|info| (info, bounds));
                    target.slots.lock().unwrap().insert(id, result);
                });
            }
            for (id, result) in shared.slots.lock().unwrap().drain() {
                pending.remove(&id);
                match result {
                    Ok((info, bounds)) => {
                        let state = DisplayState::new(&info, bounds, &options);
                        shared.status.lock().unwrap().error = None;
                        displays.insert(id, state);
                    }
                    Err(e) => {
                        eprintln!("[snow-scene] 显示器 {id} 建面板失败：{e}");
                        shared.status.lock().unwrap().error = Some(e);
                    }
                }
            }
            let gone: Vec<u32> = displays
                .keys()
                .copied()
                .filter(|id| !active.contains(id))
                .collect();
            for id in gone {
                shared.on_main(move |mtm| panel::remove(mtm, id));
                displays.remove(&id);
            }
            let ids: Vec<u32> = displays.keys().copied().collect();
            let target = Arc::clone(&shared);
            shared.on_main(move |mtm| {
                let mut visibility = target.visibility.lock().unwrap();
                visibility.clear();
                for id in ids {
                    visibility.insert(id, panel::is_visible(mtm, id));
                }
            });
        }

        // ---- 窗口列表（关着雪景时不轮询）----
        if enabled && tick_start >= next_window_poll {
            let fresh = cg::on_screen_windows(self_pid);
            if fresh != windows {
                windows = fresh;
                windows_changed_at = tick_start;
            }
            let busy = tick_start.duration_since(windows_changed_at) < BUSY_LINGER;
            next_window_poll = tick_start
                + if busy {
                    WINDOW_POLL_BUSY
                } else {
                    WINDOW_POLL_IDLE
                };
        }

        // ---- 电源 ----
        if enabled && tick_start >= next_power_poll {
            next_power_poll = tick_start + POWER_POLL;
            shared.flags.refresh_power();
        }

        // ---- 每块显示器：喂数据、判策略、推进 ----
        let (mx, my) = cg::mouse_location();
        let hero = shared.hero_window.load(Ordering::SeqCst);
        let frontmost = windows
            .iter()
            .find(|w| w.bounds.w >= 200.0 && w.bounds.h >= 100.0 && w.alpha > 0.5);
        let flags = &shared.flags;
        let policy_base = PolicyInput {
            enabled,
            screen_locked: flags.screen_locked.load(Ordering::Relaxed),
            screens_asleep: flags.screens_asleep.load(Ordering::Relaxed),
            session_active: flags.session_active.load(Ordering::Relaxed),
            low_power: flags.low_power.load(Ordering::Relaxed),
            thermal: flags.thermal(),
            on_battery: flags.on_battery.load(Ordering::Relaxed),
            display_covered: false,
            reduce_motion: flags.reduce_motion.load(Ordering::Relaxed),
        };
        let visibility = shared.visibility.lock().unwrap().clone();
        let mut target_fps = options.max_fps;
        let mut any_running = false;

        for (&id, d) in displays.iter_mut() {
            let b = d.bounds;
            let (w, h) = (d.sim.w, d.sim.h);
            let mut defs: Vec<WindowDef> = Vec::with_capacity(windows.len());
            for win in &windows {
                let local = to_local(&win.bounds, &b, w, h);
                if local.w < 1.0 || local.h < 1.0 {
                    continue;
                }
                let mut def = WindowDef::new(win.id, local, win.z);
                def.alpha = win.alpha as f32;
                def.hero = hero != 0 && win.id == hero as u64;
                defs.push(def);
            }
            d.sim.update_windows(&defs);

            // 鼠标只属于它所在的那块显示器。
            let (lx, ly) = (mx - b.x, my - b.y);
            if lx >= 0.0 && ly >= 0.0 && lx < b.w && ly < b.h {
                d.sim.set_cursor(lx as f32, ly as f32);
            } else {
                d.sim.set_cursor_enabled(false);
            }
            // 焦点窗口：最前面的那个普通窗口。
            let focus = frontmost.and_then(|win| {
                let local = to_local(&win.bounds, &b, w, h);
                (local.w > 40.0 && local.h > 40.0).then_some(local)
            });
            d.sim.set_focus(focus);

            let mut input = policy_base;
            let shown = visibility.get(&id).copied().unwrap_or(true);
            input.display_covered = is_covered(&windows, &b, w, h) || !shown;
            match decide(&input) {
                Activity::Pause(reason) => {
                    if d.paused.is_none() {
                        shared.show_panel(id, false);
                    }
                    d.paused = Some(reason);
                    d.accumulator = 0.0;
                }
                Activity::Run {
                    fps,
                    density,
                    motion,
                } => {
                    if d.paused.is_some() {
                        // 暂停期间积下的「真实时间」丢掉，避免一恢复就快进。
                        d.accumulator = 0.0;
                        shared.show_panel(id, true);
                    }
                    d.paused = None;
                    d.sim.set_density_scale(density);
                    d.sim.set_motion_scale(motion);
                    target_fps = target_fps.min(fps);
                    any_running = true;
                }
            }
        }

        let now = Instant::now();
        if any_running {
            let elapsed = now.duration_since(last_tick).as_secs_f64().min(0.1);
            for d in displays.values_mut() {
                if d.paused.is_some() {
                    continue;
                }
                d.accumulator = (d.accumulator + elapsed).min(SIM_DT as f64 * 4.0);
                let mut steps = 0;
                while d.accumulator >= SIM_DT as f64 && steps < 4 {
                    d.sim.step(SIM_DT);
                    d.accumulator -= SIM_DT as f64;
                    steps += 1;
                }
                if steps > 0 {
                    let verts = d.sim.build_frame(d.render_scale);
                    if let Some(waited) = renderer.draw(&d.layer.0, &verts, d.sim.t) {
                        draw_wait_total += waited.as_secs_f32() * 1000.0;
                        draw_count += 1;
                    }
                    d.frames += 1;
                }
            }
            fps_frames += 1;
            if now.duration_since(fps_window_start) >= Duration::from_secs(1) {
                measured_fps =
                    fps_frames as f32 / now.duration_since(fps_window_start).as_secs_f32();
                draw_wait_ms = if draw_count > 0 {
                    draw_wait_total / draw_count as f32
                } else {
                    0.0
                };
                fps_frames = 0;
                draw_count = 0;
                draw_wait_total = 0.0;
                fps_window_start = now;
            }
        }
        last_tick = Instant::now();
        frame_ms = last_tick.duration_since(tick_start).as_secs_f32() * 1000.0;

        if now >= next_status {
            next_status = now + Duration::from_millis(500);
            let mut status = shared.status.lock().unwrap();
            status.running = true;
            status.enabled = enabled;
            status.tracked_windows = windows.len();
            status.frame_ms = frame_ms;
            status.draw_wait_ms = draw_wait_ms;
            status.measured_fps = measured_fps;
            status.displays = displays
                .iter()
                .map(|(&id, d)| DisplayStatus {
                    id,
                    width: d.sim.w,
                    height: d.sim.h,
                    render_scale: d.render_scale,
                    paused: d.paused,
                    particles: d.sim.particle_count(),
                    snow_area: d.sim.snow_area(),
                    frames: d.frames,
                    plow_out: d.sim.plow.state != PlowState::Hidden,
                    santa_out: d.sim.santa.state != SantaState::Hidden,
                })
                .collect();
        }

        // 下一拍：以最慢的显示器为准；暂停时降到 10Hz 省电。
        // 提前 2ms 醒来，剩下的交给 nextDrawable 在垂直同步上等，帧率才贴得稳。
        let interval = if any_running {
            Duration::from_micros(1_000_000 / target_fps.max(1) as u64)
                .saturating_sub(Duration::from_millis(2))
                .max(Duration::from_millis(1))
        } else {
            Duration::from_millis(100)
        };
        let wake = last_tick + interval;
        if wake > Instant::now() {
            std::thread::sleep(wake - Instant::now());
        }
    }

    shared.on_main(panel::remove_all);
    let mut status = shared.status.lock().unwrap();
    status.running = false;
    status.displays.clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_quality_caps_total_pixels() {
        // 内置屏 1512×982 @2x ≈ 5.9MP：保持原生 2 倍。
        assert!((render_scale_for(Quality::Auto, 1512.0, 982.0, 2.0) - 2.0).abs() < 0.01);
        // 5K 外接 2560×1440 @2x ≈ 14.7MP：降到约 1.33 倍。
        let s = render_scale_for(Quality::Auto, 2560.0, 1440.0, 2.0);
        assert!(s > 1.3 && s < 1.4, "{s}");
        assert_eq!(render_scale_for(Quality::Native, 2560.0, 1440.0, 2.0), 2.0);
        assert_eq!(render_scale_for(Quality::Eco, 2560.0, 1440.0, 2.0), 1.0);
    }

    fn win(id: u64, x: f64, y: f64, w: f64, h: f64) -> WindowInfo {
        WindowInfo {
            id,
            bounds: CgRect { x, y, w, h },
            pid: 1,
            alpha: 1.0,
            z: 0,
        }
    }

    #[test]
    fn coverage_needs_a_full_screen_window_flush_with_the_top() {
        let display = CgRect {
            x: 0.0,
            y: 0.0,
            w: 1512.0,
            h: 982.0,
        };
        assert!(!is_covered(&[], &display, 1512.0, 982.0));
        // 最大化但没盖住菜单栏：不算。
        assert!(!is_covered(
            &[win(1, 0.0, 25.0, 1512.0, 900.0)],
            &display,
            1512.0,
            982.0
        ));
        assert!(is_covered(
            &[win(1, 0.0, 0.0, 1512.0, 982.0)],
            &display,
            1512.0,
            982.0
        ));
        assert!(is_covered(
            &[win(1, 0.0, 1.0, 1511.0, 980.0)],
            &display,
            1512.0,
            982.0
        ));
        // 副屏上的全屏窗口不影响主屏。
        let _side = CgRect {
            x: 1512.0,
            y: 0.0,
            w: 2560.0,
            h: 1440.0,
        };
        assert!(!is_covered(
            &[win(1, 1512.0, 0.0, 2560.0, 1440.0)],
            &display,
            1512.0,
            982.0
        ));
    }

    #[test]
    fn local_coordinates_clip_to_the_display() {
        let display = CgRect {
            x: 1512.0,
            y: -100.0,
            w: 2560.0,
            h: 1440.0,
        };
        let r = to_local(
            &CgRect {
                x: 1400.0,
                y: -300.0,
                w: 400.0,
                h: 600.0,
            },
            &display,
            2560.0,
            1440.0,
        );
        assert_eq!(r, Rect::new(0.0, 0.0, 288.0, 400.0));
        let off = to_local(
            &CgRect {
                x: 0.0,
                y: 0.0,
                w: 10.0,
                h: 10.0,
            },
            &display,
            2560.0,
            1440.0,
        );
        assert!(
            !off.is_valid(),
            "window on another display must clip to nothing: {off:?}"
        );
    }
}
