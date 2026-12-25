//! 脚本化场景：用确定的时间线驱动模拟并渲染成快照。
//!
//! 每个场景都是「给定窗口关键帧、鼠标轨迹、召唤时机，跑到第 N 秒截一帧」。
//! 快照既是金图测试的输入，也是人眼审图的联系表，还能脱离 Tauri 在真机上重放。

use crate::config::{Config, Intensity};
use crate::frame::{gradient_strip, roundbox, Color, Vertex, KIND_FLAT};
use crate::geom::Rect;
use crate::raster::{self, Canvas};
use crate::world::{Simulation, WindowDef};

/// 模拟步长：与宿主的帧率上限一致。
pub const STEP: f32 = 1.0 / 60.0;
/// 窗口列表刷新间隔（步）：10 Hz，和真机宿主的空闲轮询频率相同。
pub const WINDOW_EVERY: usize = 6;

/// 一个窗口在场景里的脚本：关键帧 `(时间, 矩形)` 之间线性插值，`close_at` 之后消失。
#[derive(Clone, Debug, PartialEq)]
pub struct WindowScript {
    pub id: u64,
    pub hero: bool,
    pub keys: Vec<(f32, Rect)>,
    pub close_at: Option<f32>,
}

impl WindowScript {
    pub fn still(id: u64, rect: Rect) -> Self {
        Self {
            id,
            hero: false,
            keys: vec![(0.0, rect)],
            close_at: None,
        }
    }

    pub fn moving(id: u64, keys: Vec<(f32, Rect)>) -> Self {
        Self {
            id,
            hero: false,
            keys,
            close_at: None,
        }
    }

    pub fn closing(mut self, at: f32) -> Self {
        self.close_at = Some(at);
        self
    }

    pub fn hero(mut self) -> Self {
        self.hero = true;
        self
    }

    /// `t` 时刻的窗口矩形（关键帧之间线性插值）。
    pub fn rect_at(&self, t: f32) -> Rect {
        let keys = &self.keys;
        if keys.len() == 1 || t <= keys[0].0 {
            return keys[0].1;
        }
        for pair in keys.windows(2) {
            if t <= pair[1].0 {
                let u = (t - pair[0].0) / (pair[1].0 - pair[0].0).max(1e-6);
                return lerp_rect(pair[0].1, pair[1].1, u);
            }
        }
        keys[keys.len() - 1].1
    }
}

fn lerp_rect(a: Rect, b: Rect, u: f32) -> Rect {
    Rect::new(
        a.x + (b.x - a.x) * u,
        a.y + (b.y - a.y) * u,
        a.w + (b.w - a.w) * u,
        a.h + (b.h - a.h) * u,
    )
}

#[derive(Clone, Debug, PartialEq)]
pub struct Scenario {
    pub name: &'static str,
    pub title: &'static str,
    pub intensity: Intensity,
    pub seed: u64,
    /// 显示器逻辑尺寸。
    pub size: (f32, f32),
    /// 地面线；`None` 表示屏幕底边（无 Dock）。
    pub ground_y: Option<f32>,
    pub windows: Vec<WindowScript>,
    /// 截图时刻（秒）。
    pub until: f32,
    /// 鼠标关键帧 `(时间, x, y)`；为空则鼠标不参与。
    pub cursor: Vec<(f32, f32, f32)>,
    pub plow_at: Option<f32>,
    pub plow_surface: Option<u64>,
    pub santa_at: Option<f32>,
    pub focus: Option<Rect>,
    pub characters: bool,
    pub prewarm: Option<f32>,
    /// 是否允许自动行为（雪深自动出车、圣诞老人定时散步）。默认关闭，保证快照只反映脚本。
    pub auto: bool,
}

pub struct Outcome {
    pub sim: Simulation,
    /// 最终帧的完整三角形列表（假桌面背景 + 模拟画面），与 `canvas` 一一对应。
    pub verts: Vec<Vertex>,
    pub canvas: Canvas,
    pub frames: usize,
}

impl Scenario {
    fn window_defs(&self, t: f32) -> Vec<WindowDef> {
        let mut defs: Vec<WindowDef> = self
            .windows
            .iter()
            .filter(|w| w.close_at.is_none_or(|at| t < at))
            .map(|w| {
                let mut d = WindowDef::new(w.id, w.rect_at(t), 0);
                d.hero = w.hero;
                d
            })
            .collect();
        // 后声明的窗口画在前面：与真机窗口列表的 z 序一致（越靠前 z 越小）。
        let n = defs.len();
        for (i, d) in defs.iter_mut().enumerate() {
            d.z = (n - i) as u32;
        }
        defs
    }

    fn cursor_at(&self, t: f32) -> Option<(f32, f32)> {
        let keys = &self.cursor;
        if keys.is_empty() {
            return None;
        }
        if t <= keys[0].0 {
            return Some((keys[0].1, keys[0].2));
        }
        for pair in keys.windows(2) {
            if t <= pair[1].0 {
                let u = (t - pair[0].0) / (pair[1].0 - pair[0].0).max(1e-6);
                return Some((
                    pair[0].1 + (pair[1].1 - pair[0].1) * u,
                    pair[0].2 + (pair[1].2 - pair[0].2) * u,
                ));
            }
        }
        let last = keys[keys.len() - 1];
        Some((last.1, last.2))
    }

    /// 跑到 `until` 并截一帧。`scale` 是每点像素数；`background` 是画布底色。
    pub fn run(&self, scale: f32, background: [u8; 4]) -> Outcome {
        self.run_with(scale, background, None)
    }

    /// 同 [`Scenario::run`]，但每步之后调用 `trace`（用于行为测试与调试追踪）。
    pub fn run_with(
        &self,
        scale: f32,
        background: [u8; 4],
        mut trace: Option<&mut dyn FnMut(&Simulation)>,
    ) -> Outcome {
        let mut cfg = Config::for_intensity(self.intensity);
        cfg.characters = self.characters;
        cfg.santa = self.characters;
        if let Some(prewarm) = self.prewarm {
            cfg.prewarm_secs = prewarm;
        }
        cfg.auto_plow = self.auto;
        let (w, h) = self.size;
        let ground_y = self.ground_y.unwrap_or(h);
        let prewarm = cfg.prewarm_secs;
        let mut sim = Simulation::new(w, h, ground_y, cfg, self.seed);
        sim.set_focus(self.focus);
        // 先让窗口进场，再快进：窗沿雪帽和地面一起带着历史入场。
        let defs = self.window_defs(0.0);
        sim.update_windows(&defs);
        if let Some((x, y)) = self.cursor_at(0.0) {
            sim.place_cursor(x, y);
        }
        if prewarm > 0.0 {
            sim.prewarm(prewarm);
        }
        if !self.auto {
            sim.santa.next_at = f32::MAX;
        }
        let mut t = 0.0;
        let mut steps = 0usize;
        let (mut plow_done, mut santa_done) = (false, false);
        let mut cursor_placed = false;
        while t < self.until {
            if steps.is_multiple_of(WINDOW_EVERY) {
                let defs = self.window_defs(t);
                sim.update_windows(&defs);
            }
            if let Some((x, y)) = self.cursor_at(t) {
                if cursor_placed {
                    sim.set_cursor(x, y);
                } else {
                    sim.place_cursor(x, y);
                    cursor_placed = true;
                }
            }
            if !plow_done && self.plow_at.is_some_and(|at| t >= at) {
                sim.summon_plow(self.plow_surface);
                plow_done = true;
            }
            if !santa_done && self.santa_at.is_some_and(|at| t >= at) {
                sim.summon_santa();
                santa_done = true;
            }
            sim.step(STEP);
            t += STEP;
            steps += 1;
            if let Some(trace) = trace.as_deref_mut() {
                trace(&sim);
            }
        }
        let mut verts = self.backdrop(t, scale);
        verts.extend(sim.build_frame(scale));
        let cw = (w * scale).round() as usize;
        let ch = (h * scale).round() as usize;
        let canvas = raster::render(&verts, cw, ch, sim.t, Some(background));
        Outcome {
            sim,
            verts,
            canvas,
            frames: steps,
        }
    }

    /// 画出假桌面：壁纸渐变、菜单栏、窗口、Dock。只为了让快照看得懂，不属于产品渲染。
    fn backdrop(&self, t: f32, px: f32) -> Vec<Vertex> {
        let (w, h) = self.size;
        let mut v = Vec::new();
        let wallpaper = |v: &mut Vec<Vertex>, top: Color, bottom: Color| {
            let bands = 6;
            for k in 0..bands {
                let y0 = h * k as f32 / bands as f32;
                let y1 = h * (k + 1) as f32 / bands as f32;
                let c0 = top.lerp_to(bottom, k as f32 / bands as f32);
                let c1 = top.lerp_to(bottom, (k + 1) as f32 / bands as f32);
                gradient_strip(v, 0.0, w, y0, y1, KIND_FLAT, c0, 1.0, c1, 1.0, true, px);
            }
        };
        wallpaper(
            &mut v,
            Color::new(0.23, 0.29, 0.38),
            Color::new(0.40, 0.46, 0.56),
        );
        gradient_strip(
            &mut v,
            0.0,
            w,
            0.0,
            24.0,
            KIND_FLAT,
            Color::new(0.11, 0.12, 0.15),
            0.92,
            Color::new(0.11, 0.12, 0.15),
            0.92,
            true,
            px,
        );
        for def in self.window_defs(t) {
            let r = def.rect;
            roundbox(
                &mut v,
                r.x + r.w * 0.5,
                r.y + r.h * 0.5,
                r.w * 0.5,
                r.h * 0.5,
                10.0,
                0.0,
                Color::new(0.10, 0.12, 0.16),
                0.55,
                px,
            );
            roundbox(
                &mut v,
                r.x + r.w * 0.5,
                r.y + r.h * 0.5 + 1.0,
                r.w * 0.5,
                r.h * 0.5,
                10.0,
                0.0,
                Color::new(0.965, 0.968, 0.975),
                1.0,
                px,
            );
            gradient_strip(
                &mut v,
                r.x + 1.0,
                r.right() - 1.0,
                r.y + 1.0,
                r.y + 28.0,
                KIND_FLAT,
                Color::new(0.895, 0.905, 0.925),
                1.0,
                Color::new(0.905, 0.915, 0.935),
                1.0,
                true,
                px,
            );
            for k in 0..3 {
                let cx = r.x + 18.0 + k as f32 * 13.0;
                roundbox(
                    &mut v,
                    cx,
                    r.y + 14.5,
                    4.6,
                    4.6,
                    4.6,
                    0.0,
                    Color::new(0.99, 0.99, 0.99),
                    0.85,
                    px,
                );
            }
            // 正文占位线条
            for k in 0..9 {
                let y = r.y + 52.0 + k as f32 * 34.0;
                if y + 8.0 < r.bottom() - 10.0 {
                    let len = r.w * (0.35 + 0.55 * ((k * 7) % 5) as f32 / 5.0);
                    roundbox(
                        &mut v,
                        r.x + 28.0 + len * 0.5,
                        y,
                        len * 0.5,
                        5.0,
                        5.0,
                        0.0,
                        Color::new(0.78, 0.80, 0.84),
                        0.9,
                        px,
                    );
                }
            }
        }
        if let Some(gy) = self.ground_y {
            roundbox(
                &mut v,
                w * 0.5,
                (gy + h) * 0.5,
                w * 0.27,
                (h - gy) * 0.5 - 6.0,
                20.0,
                0.0,
                Color::new(0.86, 0.88, 0.92),
                0.93,
                px,
            );
            for k in 0..7 {
                let cx = w * 0.5 + (k as f32 - 3.0) * 76.0;
                roundbox(
                    &mut v,
                    cx,
                    (gy + h) * 0.5,
                    22.0,
                    22.0,
                    8.0,
                    0.0,
                    Color::new(0.45 + 0.07 * k as f32, 0.55, 0.80 - 0.05 * k as f32),
                    1.0,
                    px,
                );
            }
        }
        v
    }
}

pub const DISPLAY: (f32, f32) = (1512.0, 982.0);
pub const DOCK_TOP: f32 = 982.0 - 68.0;

/// 快照默认底色：深蓝灰，接近深色壁纸。
pub const BG: [u8; 4] = [40, 48, 60, 255];

fn scenario(name: &'static str, title: &'static str, intensity: Intensity, seed: u64) -> Scenario {
    Scenario {
        name,
        title,
        intensity,
        seed,
        size: DISPLAY,
        ground_y: Some(DOCK_TOP),
        windows: Vec::new(),
        until: 20.0,
        cursor: Vec::new(),
        plow_at: None,
        plow_surface: None,
        santa_at: None,
        focus: None,
        characters: true,
        prewarm: None,
        auto: false,
    }
}

fn hero_window(id: u64) -> WindowScript {
    WindowScript::still(id, Rect::new(360.0, 210.0, 800.0, 520.0)).hero()
}

/// 全部场景。名字即快照文件名。
pub fn catalog() -> Vec<Scenario> {
    let mut list = vec![scenario(
        "01_light_idle",
        "小雪 · 预热 150 秒后的空桌面",
        Intensity::Light,
        11,
    )];
    list.push(scenario(
        "02_normal_idle",
        "中雪 · 预热 150 秒后的空桌面",
        Intensity::Normal,
        12,
    ));
    list.push(scenario(
        "03_heavy_wind",
        "大雪 · 风雪斜飘",
        Intensity::Heavy,
        13,
    ));
    list.push(scenario(
        "04_blizzard",
        "暴雪 · 强风",
        Intensity::Blizzard,
        14,
    ));

    let mut s = scenario(
        "05_window_caps",
        "中雪 · 三个窗口的雪帽",
        Intensity::Normal,
        15,
    );
    s.until = 60.0;
    s.windows = vec![
        WindowScript::still(101, Rect::new(80.0, 140.0, 520.0, 420.0)),
        hero_window(102),
        WindowScript::still(103, Rect::new(1000.0, 300.0, 460.0, 380.0)),
    ];
    list.push(s);

    let mut s = scenario(
        "06_plow_ground",
        "中雪 · 铲雪车清地面",
        Intensity::Normal,
        16,
    );
    s.until = 27.0;
    s.plow_at = Some(20.0);
    list.push(s);

    let mut s = scenario("07_plow_roof", "中雪 · 铲雪车清屋顶", Intensity::Normal, 17);
    s.until = 26.2;
    s.windows = vec![
        hero_window(102),
        WindowScript::still(101, Rect::new(80.0, 140.0, 520.0, 420.0)),
    ];
    s.plow_at = Some(20.0);
    s.plow_surface = Some(102);
    list.push(s);

    let mut s = scenario(
        "08_santa_walk",
        "中雪 · 圣诞老人在屋顶散步",
        Intensity::Normal,
        18,
    );
    s.until = 24.4;
    s.windows = vec![hero_window(102)];
    s.santa_at = Some(20.0);
    list.push(s);

    let mut s = scenario(
        "09_santa_dive",
        "中雪 · 铲车赶来，圣诞老人逃出屋檐腾空",
        Intensity::Normal,
        19,
    );
    s.until = 24.95;
    s.windows = vec![
        hero_window(102),
        WindowScript::still(101, Rect::new(60.0, 640.0, 420.0, 200.0)),
    ];
    s.santa_at = Some(20.0);
    s.plow_at = Some(21.0);
    s.plow_surface = Some(102);
    list.push(s);

    let mut s = scenario("10_avalanche", "中雪 · 关窗雪崩", Intensity::Normal, 20);
    s.until = 45.4;
    s.windows = vec![
        WindowScript::still(101, Rect::new(80.0, 140.0, 520.0, 420.0)).closing(45.0),
        hero_window(102),
    ];
    list.push(s);

    let mut s = scenario(
        "11_drag_shed",
        "中雪 · 快速拖动窗口，雪帽滑落",
        Intensity::Normal,
        21,
    );
    s.until = 30.8;
    s.windows = vec![WindowScript::moving(
        102,
        vec![
            (0.0, Rect::new(360.0, 210.0, 800.0, 520.0)),
            (30.0, Rect::new(360.0, 210.0, 800.0, 520.0)),
            (30.5, Rect::new(760.0, 300.0, 800.0, 520.0)),
            (60.0, Rect::new(760.0, 300.0, 800.0, 520.0)),
        ],
    )
    .hero()];
    list.push(s);

    let mut s = scenario(
        "12_cursor_carve",
        "中雪 · 鼠标在地面雪堆上划出沟",
        Intensity::Normal,
        22,
    );
    s.until = 21.3;
    s.cursor = vec![
        (19.9, 300.0, DOCK_TOP - 6.0),
        (21.0, 900.0, DOCK_TOP - 6.0),
        (30.0, 900.0, DOCK_TOP - 6.0),
    ];
    list.push(s);

    let mut s = scenario(
        "13_focus_dim",
        "中雪 · 焦点窗口内的雪花变淡",
        Intensity::Heavy,
        23,
    );
    s.until = 30.0;
    s.windows = vec![hero_window(102)];
    s.focus = Some(Rect::new(360.0, 210.0, 800.0, 520.0));
    list.push(s);

    let mut s = scenario(
        "16_santa_boots",
        "中雪 · 圣诞老人扎进地面雪堆，只剩靴子",
        Intensity::Normal,
        26,
    );
    s.until = 26.6;
    s.windows = vec![hero_window(102)];
    s.santa_at = Some(20.0);
    s.plow_at = Some(21.0);
    s.plow_surface = Some(102);
    list.push(s);

    let mut s = scenario(
        "15_plow_falls_off_roof",
        "中雪 · 铲车冲出屋檐",
        Intensity::Normal,
        25,
    );
    s.until = 25.95;
    s.windows = vec![
        hero_window(102),
        WindowScript::still(101, Rect::new(80.0, 140.0, 520.0, 420.0)),
    ];
    s.plow_at = Some(20.0);
    s.plow_surface = Some(102);
    list.push(s);

    let mut s = scenario(
        "14_stacked_windows",
        "中雪 · 前窗挡住后窗的雪帽",
        Intensity::Normal,
        24,
    );
    s.until = 60.0;
    s.windows = vec![
        WindowScript::still(101, Rect::new(200.0, 160.0, 900.0, 480.0)),
        WindowScript::still(102, Rect::new(560.0, 120.0, 700.0, 460.0)).hero(),
    ];
    list.push(s);

    list
}
