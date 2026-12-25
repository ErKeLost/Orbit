//! 雪景模拟：雪花、积雪、雪块、雪雾、铲雪车、圣诞老人与鼠标交互的统一步进。
//!
//! 一个 [`Simulation`] 对应一块显示器。它不知道任何窗口系统 API：宿主把窗口矩形
//! （[`WindowDef`]）、鼠标位置和焦点窗口喂进来，调用 [`Simulation::step`] 推进时间，
//! 再用 [`Simulation::build_frame`] 取出这一帧的三角形列表交给渲染器。
//!
//! 两条铁律：
//! 1. 所有随机都走 [`Rng`]，同种子同输入逐位可复现（见 [`Simulation::state_hash`]）。
//! 2. 雪以面积记账：落地、滑落、铲除、融化都有去向，[`Stats`] 记录每一笔。

use crate::config::{Config, Intensity};
use crate::frame::{circle, gradient_strip, roundbox, snow_strip, soft, Color, Vertex, KIND_FLAT};
use crate::geom::{clamp, sign, Rect};
use crate::ledge::Motion;
use crate::math;
use crate::paint::{self, SantaPose};
use crate::rng::Rng;
use crate::surface::{Surface, SurfaceKind, COL_W};

/// 地面表面的固定 id。窗口 id 由宿主提供，不会与 0 冲突（宿主负责保证）。
pub const GROUND_ID: u64 = 0;
/// 窗口窄于这个宽度就不接雪。
pub const MIN_WINDOW_W: f32 = 140.0;
/// 窗口矮于这个高度就不接雪。
pub const MIN_WINDOW_H: f32 = 60.0;
/// 每块显示器最多跟踪多少个窗口。
pub const MAX_WINDOWS: usize = 24;

const TAU: f32 = std::f32::consts::TAU;
const GRAVITY: f32 = 900.0;
const GRAIN_DRAG: f32 = 0.8;
const CURSOR_RADIUS: f32 = 10.0;
const FLAKE_MARGIN: f32 = 40.0;
const MAX_GRAINS: usize = 6000;
const MAX_MOTES: usize = 4000;
const PLOW_CARRY_CAP: f32 = 2400.0;
const SANTA_SPEED: f32 = 26.0;
/// 受惊后沿屋顶狂奔的速度。
const FLEE_SPEED: f32 = 240.0;

/// 宿主报告的一个窗口（显示器局部坐标，已裁剪到屏幕内）。`z` 越小越靠前。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WindowDef {
    pub id: u64,
    pub rect: Rect,
    pub z: u32,
    pub alpha: f32,
    /// 是否是主角窗口：圣诞老人优先在它的屋顶上散步。
    pub hero: bool,
}

impl WindowDef {
    pub fn new(id: u64, rect: Rect, z: u32) -> Self {
        Self {
            id,
            rect,
            z,
            alpha: 1.0,
            hero: false,
        }
    }

    pub fn hero(mut self) -> Self {
        self.hero = true;
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlakeKind {
    /// 太小看不清晶形，画成柔光点。
    Soft,
    /// 六瓣冰晶。
    Crystal,
    /// 贴着镜头飘过的虚化大雪花，不落地。
    Bokeh,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Flake {
    pub x: f32,
    pub y: f32,
    pub vx: f32,
    pub vy: f32,
    pub size: f32,
    /// 景深 0（远）..1（近）。
    pub depth: f32,
    pub phase: f32,
    pub rot: f32,
    pub spin: f32,
    pub alpha: f32,
    pub kind: FlakeKind,
    pub settles: bool,
    /// 落了一次没放下的表面：一段时间内忽略它。
    pub skip: Option<u64>,
    pub skip_until: f32,
    /// 焦点窗口内的不透明度倍率（平滑过渡）。
    pub dim: f32,
}

/// 从雪堆上掉下来的雪粒 / 雪块。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Grain {
    pub x: f32,
    pub y: f32,
    pub vx: f32,
    pub vy: f32,
    pub r: f32,
    pub area: f32,
    pub life: f32,
    pub bounce: u8,
    pub lump: bool,
    pub skip: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MoteKind {
    /// 铲车铲刃扬起的雪雾。
    Spray,
    /// 落地、出场时的一小团粉尘。
    Poof,
    /// 从口袋里撒出的礼物，携带颜色编号 0..=2。
    Gift(u8),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Mote {
    pub x: f32,
    pub y: f32,
    pub vx: f32,
    pub vy: f32,
    pub r: f32,
    pub life: f32,
    pub max_life: f32,
    pub rot: f32,
    pub kind: MoteKind,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PlowState {
    #[default]
    Hidden,
    Driving,
    /// 冲出屋檐，正往下栽。
    Falling,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Plow {
    pub state: PlowState,
    pub surface: Option<u64>,
    pub x: f32,
    pub y: f32,
    pub dir: f32,
    pub carried: f32,
    pub cooldown_until: f32,
    pub dist: f32,
    pub spray_budget: f32,
    pub vy: f32,
    pub rot: f32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SantaState {
    #[default]
    Hidden,
    Walk,
    Stop,
    /// 被铲车或抖动惊到，沿屋顶狂奔。
    Flee,
    /// 腾空：跑出屋檐、被掀飞，或屋顶消失了。
    Fall,
    /// 头朝下扎进雪里，只剩靴子。
    Boots,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Santa {
    pub state: SantaState,
    pub surface: Option<u64>,
    pub origin: Option<u64>,
    pub x: f32,
    pub y: f32,
    pub dir: f32,
    pub vx: f32,
    pub vy: f32,
    pub rot: f32,
    pub anim: f32,
    pub state_t: f32,
    pub stop_at: f32,
    pub stop_until: f32,
    pub next_at: f32,
    pub boots_x: f32,
    pub boots_y: f32,
}

/// 鼠标位置与平滑后的速度（显示器局部坐标）。
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Cursor {
    pub x: f32,
    pub y: f32,
    pub px: f32,
    pub py: f32,
    pub vx: f32,
    pub vy: f32,
    pub speed: f32,
    pub enabled: bool,
}

/// 面积与事件的流水账，供测试和调试面板核对守恒。
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Stats {
    pub spawned: u64,
    pub landed: u64,
    /// 落在某个表面上的总面积（pt²）。
    pub landed_area: f32,
    /// 离开屏幕（掉出底部、被挤出两端）的面积。
    pub lost_area: f32,
    pub melted_area: f32,
    pub shed_area: f32,
    pub plowed_area: f32,
    pub carved_area: f32,
    pub avalanches: u64,
    pub plow_runs: u64,
    pub santa_walks: u64,
    pub santa_dives: u64,
    pub santa_landings: u64,
}

#[derive(Clone, Debug)]
pub struct Simulation {
    pub cfg: Config,
    pub w: f32,
    pub h: f32,
    /// 第 0 项永远是地面，其余是窗口，顺序不保证，按 `id` 查找。
    pub surfaces: Vec<Surface>,
    pub flakes: Vec<Flake>,
    pub grains: Vec<Grain>,
    pub motes: Vec<Mote>,
    pub plow: Plow,
    pub santa: Santa,
    pub cursor: Cursor,
    /// 焦点窗口（显示器局部坐标），范围内的雪花会变淡。
    pub focus: Option<Rect>,
    pub rng: Rng,
    pub t: f32,
    pub steps: u64,
    pub wind: f32,
    pub stats: Stats,
    wind_phase: [f32; 4],
    pending_motion: Vec<(u64, Motion)>,
    last_shed: Vec<(u64, f32)>,
    auto_plow: Option<(u64, f32)>,
    density_scale: f32,
    /// 动态效果倍率：缩放下落速度和摇摆幅度（系统「减弱动态效果」时为 0.5）。
    motion_scale: f32,
}

impl Simulation {
    /// 新建一块显示器的模拟。`ground_y` 是地面线（通常是无自动隐藏的 Dock 顶边，否则是屏幕底边）。
    ///
    /// 不会自动预热：宿主应先 [`Simulation::update_windows`] 报告当前窗口，再按
    /// [`Config::prewarm_secs`] 调用 [`Simulation::prewarm`]，这样窗沿也带着积雪入场。
    pub fn new(w: f32, h: f32, ground_y: f32, cfg: Config, seed: u64) -> Self {
        let mut rng = Rng::new(seed);
        let wind_phase = [
            rng.range(0.0, TAU),
            rng.range(0.0, TAU),
            rng.range(0.0, TAU),
            rng.range(0.0, TAU),
        ];
        let ground = Surface::new(
            GROUND_ID,
            SurfaceKind::Ground,
            0.0,
            ground_y,
            w,
            cfg.ground_depth,
            u32::MAX,
            rng.range(0.0, 100.0),
            0.0,
        );
        let mut sim = Simulation {
            cfg,
            w,
            h,
            surfaces: vec![ground],
            flakes: Vec::new(),
            grains: Vec::new(),
            motes: Vec::new(),
            plow: Plow::default(),
            santa: Santa::default(),
            cursor: Cursor::default(),
            focus: None,
            rng,
            t: 0.0,
            steps: 0,
            wind: 0.0,
            stats: Stats::default(),
            wind_phase,
            pending_motion: Vec::new(),
            last_shed: Vec::new(),
            auto_plow: None,
            density_scale: 1.0,
            motion_scale: 1.0,
        };
        sim.santa.next_at = 12.0;
        let target = sim.target_flakes();
        sim.flakes.reserve(target + 64);
        for _ in 0..target {
            let f = sim.spawn_flake(true);
            sim.flakes.push(f);
        }
        sim
    }

    /// 快进 `secs` 秒：让地面和窗沿先积一层雪。结束后把计时器和统计复位。
    pub fn prewarm(&mut self, secs: f32) {
        let steps = (secs * 20.0).round() as usize;
        // 快进期间只跑雪：铲车和圣诞老人不参与，否则用户第一眼看到的是刚被铲平的地面。
        let characters = self.cfg.characters;
        self.cfg.characters = false;
        for _ in 0..steps {
            self.step(1.0 / 20.0);
        }
        self.cfg.characters = characters;
        self.stats = Stats::default();
        self.motes.clear();
        self.auto_plow = None;
        self.plow.cooldown_until = self.t + 20.0;
        self.santa.next_at = self.t + self.rng.range(8.0, 20.0);
    }

    pub fn target_flakes(&self) -> usize {
        (self.cfg.density_per_mp * self.w * self.h / 1e6 * self.density_scale)
            .round()
            .max(0.0) as usize
    }

    fn spawn_flake(&mut self, anywhere: bool) -> Flake {
        let cfg = self.cfg;
        let r = self.rng.f32();
        // 远处的小雪更多：r² 把分布压向 0。
        let depth = r * r;
        let bokeh = self.rng.f32() < cfg.bokeh_fraction;
        let phase = self.rng.range(0.0, TAU);
        let x = self.rng.range(-FLAKE_MARGIN, self.w + FLAKE_MARGIN);
        let (size, speed, alpha, kind, settles) = if bokeh {
            (
                self.rng.range(7.0, 13.0),
                self.rng.range(150.0, 260.0),
                self.rng.range(0.14, 0.24),
                FlakeKind::Bokeh,
                false,
            )
        } else {
            let size = 1.3 + depth * 4.2;
            let speed = (18.0 + depth * 88.0) * cfg.fall_speed * self.motion_scale;
            let alpha = 0.55 + depth * 0.45;
            let kind = if size > 2.5 {
                FlakeKind::Crystal
            } else {
                FlakeKind::Soft
            };
            (size, speed, alpha, kind, true)
        };
        let y = if anywhere {
            self.rng.range(-self.h.max(200.0), self.h + 20.0)
        } else {
            -self.rng.range(0.0, FLAKE_MARGIN)
        };
        self.stats.spawned += 1;
        Flake {
            x,
            y,
            vx: 0.0,
            vy: speed,
            size,
            depth,
            phase,
            rot: self.rng.range(0.0, TAU),
            spin: self.rng.range(-1.3, 1.3),
            alpha,
            kind,
            settles,
            skip: None,
            skip_until: 0.0,
            dim: 1.0,
        }
    }

    fn spawn_flakes(&mut self) {
        let target = self.target_flakes();
        let mut budget = 24usize;
        while self.flakes.len() < target && budget > 0 {
            let f = self.spawn_flake(false);
            self.flakes.push(f);
            budget -= 1;
        }
    }

    fn wind_at(&self, t: f32) -> f32 {
        let p = self.wind_phase;
        let base = 16.0 * math::sin(0.11 * t + p[0])
            + 10.0 * math::sin(0.043 * t + p[1])
            + 5.0 * math::sin(0.31 * t + p[2]);
        let gust = math::sin(0.07 * t + p[3]).max(0.0).powi(6) * 55.0;
        self.cfg.wind * (base + gust * sign(math::cos(0.37 * t + p[1])))
    }

    /// 推进一个固定步长（建议 1/60 秒；内部会钳到 0.05 秒以内）。
    pub fn step(&mut self, dt: f32) {
        let dt = clamp(dt, 0.0, 0.05);
        self.t += dt;
        self.steps += 1;
        self.wind = self.wind_at(self.t);

        self.apply_motion();
        self.spawn_flakes();
        for i in 0..self.flakes.len() {
            self.advance_flake(i, dt);
        }
        let mut i = 0;
        while i < self.grains.len() {
            if self.advance_grain(i, dt) {
                self.grains.swap_remove(i);
            } else {
                i += 1;
            }
        }
        let mut i = 0;
        while i < self.motes.len() {
            if self.advance_mote(i, dt) {
                self.motes.swap_remove(i);
            } else {
                i += 1;
            }
        }
        self.carve_with_cursor(dt);
        self.relax_and_melt(dt);
        self.plow_step(dt);
        self.santa_step(dt);
    }

    // ----- 窗口 ---------------------------------------------------------------

    pub fn surface_index(&self, id: u64) -> Option<usize> {
        self.surfaces.iter().position(|s| s.id == id)
    }

    pub fn surface(&self, id: u64) -> Option<&Surface> {
        self.surfaces.iter().find(|s| s.id == id)
    }

    /// 报告当前屏幕上的窗口列表。关闭的窗口雪崩，移动的窗口按运动量滑雪，新窗口从零积雪。
    pub fn update_windows(&mut self, defs: &[WindowDef]) {
        let screen = Rect::new(0.0, 0.0, self.w, self.h);
        let mut defs: Vec<WindowDef> = defs
            .iter()
            .copied()
            .filter(|d| d.rect.is_valid() && d.alpha > 0.2)
            .map(|mut d| {
                d.rect = d.rect.clipped_to(&screen);
                d
            })
            .filter(|d| d.rect.w >= MIN_WINDOW_W && d.rect.h >= 40.0)
            .collect();
        defs.sort_by_key(|d| d.z);
        defs.dedup_by_key(|d| d.id);
        defs.truncate(MAX_WINDOWS);

        for si in (1..self.surfaces.len()).rev() {
            if !defs.iter().any(|d| d.id == self.surfaces[si].id) {
                self.avalanche(si);
                self.surfaces.remove(si);
            }
        }

        for (zi, d) in defs.iter().enumerate() {
            let band = Rect::new(d.rect.x, d.rect.y - 42.0, d.rect.w, 46.0);
            let blockers: Vec<Rect> = defs[..zi]
                .iter()
                .map(|o| o.rect)
                .filter(|r| r.intersects(&band))
                .collect();
            match self.surface_index(d.id) {
                Some(si) => {
                    let motion = {
                        let s = &mut self.surfaces[si];
                        if (d.rect.x - s.x0).abs() > 0.01 || (d.rect.w - s.width).abs() > 0.01 {
                            let dropped = s.move_to(d.rect.x, d.rect.w);
                            s.loose += dropped;
                        }
                        let motion = s.ledge.update(d.rect.x, d.rect.y, self.t);
                        s.y = d.rect.y;
                        s.z = d.z;
                        s.hero = d.hero;
                        s.set_blockers(&blockers);
                        motion
                    };
                    if let Motion::Moving { shed, .. } = motion {
                        self.last_shed.push((d.id, shed));
                    }
                    self.pending_motion.push((d.id, motion));
                }
                None => {
                    let mut s = Surface::new(
                        d.id,
                        SurfaceKind::Window,
                        d.rect.x,
                        d.rect.y,
                        d.rect.w,
                        self.cfg.ledge_depth,
                        d.z,
                        self.rng.range(0.0, 100.0),
                        self.t,
                    );
                    s.hero = d.hero;
                    s.set_blockers(&blockers);
                    self.surfaces.push(s);
                }
            }
        }

        let ground_y = self.surfaces[0].y;
        let gband = Rect::new(0.0, ground_y - 42.0, self.w, 46.0);
        let gblockers: Vec<Rect> = defs
            .iter()
            .map(|d| d.rect)
            .filter(|r| r.intersects(&gband))
            .collect();
        self.surfaces[0].set_blockers(&gblockers);
    }

    /// 窗口消失：整条雪帽变成雪块掉下来。
    fn avalanche(&mut self, si: usize) {
        if self.surfaces[si].area() < 1.0 {
            return;
        }
        let (x0, width, y) = {
            let s = &self.surfaces[si];
            (s.x0, s.width, s.y)
        };
        let (vx, vy) = self.surfaces[si].ledge.velocity();
        self.shed_surface(si, 1.0, vx, vy);
        self.stats.avalanches += 1;
        let n = (width / 40.0).round().clamp(2.0, 12.0) as usize;
        for k in 0..n {
            let x = x0 + width * (k as f32 + 0.5) / n as f32;
            let (rx, ry, rr, life) = (
                self.rng.range(-20.0, 20.0),
                self.rng.range(-30.0, 10.0),
                self.rng.range(3.0, 6.0),
                self.rng.range(0.5, 0.9),
            );
            self.spawn_mote(MoteKind::Poof, x, y - 3.0, rx, ry, rr, life);
        }
    }

    fn apply_motion(&mut self) {
        let pending = std::mem::take(&mut self.pending_motion);
        for (id, motion) in pending {
            let Motion::Moving { shed, vx, vy } = motion else {
                continue;
            };
            if shed <= 0.015 {
                continue;
            }
            let Some(si) = self.surface_index(id) else {
                continue;
            };
            if self.surfaces[si].area() < 2.0 {
                continue;
            }
            let freed = self.shed_surface(si, shed, vx, vy);
            self.stats.shed_area += freed;
        }
    }

    /// 把一条表面上 `fraction` 比例的雪打成雪粒，返回释放的面积。
    fn shed_surface(&mut self, si: usize, fraction: f32, vx: f32, vy: f32) -> f32 {
        let n = self.surfaces[si].cols();
        let start = self.rng.int(n.max(1));
        let mut pending = 0.0f32;
        let mut freed = 0.0f32;
        let mut last = (0.0f32, 0.0f32);
        for k in 0..n {
            let i = (start + k) % n;
            let jitter = 0.5 + self.rng.f32();
            let (take, x, y) = {
                let s = &mut self.surfaces[si];
                if !s.vis[i] || s.h[i] <= 0.08 {
                    continue;
                }
                let take = (s.h[i] * fraction * jitter).min(s.h[i]);
                s.h[i] -= take;
                (take, s.col_center(i), s.y - s.h[i])
            };
            pending += take * COL_W;
            freed += take * COL_W;
            last = (x, y);
            if pending >= 4.0 {
                self.emit_piece(x, y, pending, vx, vy);
                pending = 0.0;
            }
        }
        if pending > 0.3 {
            self.emit_piece(last.0, last.1, pending, vx, vy);
        }
        freed
    }

    /// 生成一个下落的雪粒或雪块。超出上限时面积记为丢失。
    fn emit_piece(&mut self, x: f32, y: f32, area: f32, vx: f32, vy: f32) {
        if self.grains.len() >= MAX_GRAINS {
            self.stats.lost_area += area;
            return;
        }
        let r = clamp((area / std::f32::consts::PI).sqrt() * 0.95, 1.0, 5.5);
        self.grains.push(Grain {
            x,
            y,
            vx: vx * 0.35 + self.rng.range(-30.0, 30.0),
            vy: vy * 0.25 + self.rng.range(5.0, 70.0),
            r,
            area,
            life: 0.0,
            bounce: 0,
            lump: area > 40.0,
            skip: None,
        });
    }

    /// 雪块砸到东西上：一半就地沉积，其余炸成小雪粒和尘雾。
    fn burst(&mut self, x: f32, y: f32, area: f32, vx: f32, vy: f32) {
        let (rx, ry) = (self.rng.range(-80.0, 80.0), self.rng.range(-160.0, -40.0));
        let n = 3 + self.rng.int(3);
        for _ in 0..n {
            let (ox, oy) = (self.rng.range(-6.0, 6.0), self.rng.range(-4.0, 0.0));
            let (sx, sy) = (
                vx * 0.2 + rx + self.rng.range(-60.0, 60.0),
                vy * 0.1 + ry + self.rng.range(-60.0, 30.0),
            );
            self.emit_piece(
                x + ox,
                y + oy,
                (area / n as f32).max(1.5),
                sx * 3.0,
                sy * 4.0,
            );
        }
        self.spawn_mote(MoteKind::Poof, x, y - 2.0, 0.0, -10.0, 4.5, 0.5);
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_mote(&mut self, kind: MoteKind, x: f32, y: f32, vx: f32, vy: f32, r: f32, life: f32) {
        if self.motes.len() >= MAX_MOTES {
            return;
        }
        self.motes.push(Mote {
            x,
            y,
            vx,
            vy,
            r,
            life,
            max_life: life,
            rot: self.rng.range(0.0, TAU),
            kind,
        });
    }

    fn spawn_poof(&mut self, x: f32, y: f32, n: usize) {
        for _ in 0..n {
            let (vx, vy, r, life) = (
                self.rng.range(-40.0, 40.0),
                self.rng.range(-50.0, -5.0),
                self.rng.range(2.0, 4.5),
                self.rng.range(0.35, 0.7),
            );
            let dx = self.rng.range(-6.0, 6.0);
            self.spawn_mote(MoteKind::Poof, x + dx, y, vx, vy, r, life);
        }
    }

    /// 一个点从 `y0` 落到 `y1` 的路上，最先碰到哪条表面的雪面顶部。
    fn first_hit(&self, x: f32, y0: f32, y1: f32, skip: Option<u64>) -> Option<(usize, f32)> {
        let mut best: Option<(usize, f32)> = None;
        for (si, s) in self.surfaces.iter().enumerate() {
            if Some(s.id) == skip {
                continue;
            }
            let Some(top) = s.top_y(x) else {
                continue;
            };
            if y0 <= top && y1 >= top && best.is_none_or(|(_, b)| top < b) {
                best = Some((si, top));
            }
        }
        best
    }

    // ----- 粒子 ---------------------------------------------------------------

    fn advance_flake(&mut self, i: usize, dt: f32) {
        let (w, h, t, wind) = (self.w, self.h, self.t, self.wind);
        let focus = self.focus;
        let focus_dim = self.cfg.focus_dim;
        let cursor = self.cursor;
        let (x, y0, y1, size, settles) = {
            let f = &mut self.flakes[i];
            let sway = (9.0 * math::sin(t * 0.9 + f.phase)
                + 14.0 * math::sin(t * 0.37 + f.phase * 1.9))
                * (0.5 + 0.5 * self.motion_scale);
            let sway_prev = (9.0 * math::sin((t - dt) * 0.9 + f.phase)
                + 14.0 * math::sin((t - dt) * 0.37 + f.phase * 1.9))
                * (0.5 + 0.5 * self.motion_scale);
            let speed = f.vy * (1.0 + 0.12 * math::sin(t * 1.7 + f.phase));
            let y0 = f.y;
            f.x += (f.vx + wind * (0.35 + 0.65 * f.depth)) * dt
                + (sway - sway_prev) * (0.6 + 0.4 * f.depth);
            f.y += speed * dt;
            f.rot += f.spin * dt;
            if f.x < -FLAKE_MARGIN {
                f.x = w + FLAKE_MARGIN;
            } else if f.x > w + FLAKE_MARGIN {
                f.x = -FLAKE_MARGIN;
            }
            let inside = focus.is_some_and(|fr| fr.contains(f.x, f.y));
            let target = if inside { focus_dim } else { 1.0 };
            f.dim += (target - f.dim) * (1.0 - math::exp(-dt * 8.0));
            if cursor.enabled && cursor.speed > 400.0 {
                let (dx, dy) = (f.x - cursor.x, f.y - cursor.y);
                let d2 = dx * dx + dy * dy;
                if d2 < 4900.0 {
                    let k = 1.0 - d2 / 4900.0;
                    f.vx += clamp(cursor.vx * 0.10 * k, -90.0, 90.0) * dt * 8.0;
                }
            }
            f.vx *= math::exp(-dt * 1.5);
            (f.x, y0, f.y, f.size, f.settles)
        };

        if settles {
            let skip = {
                let f = &self.flakes[i];
                if t >= f.skip_until {
                    None
                } else {
                    f.skip
                }
            };
            if let Some((si, top)) = self.first_hit(x, y0, y1, skip) {
                let area = self.cfg.flake_area_scale
                    * 0.18
                    * std::f32::consts::PI
                    * (size * 0.5)
                    * (size * 0.5);
                let unplaced = self.surfaces[si].deposit(x, area);
                self.stats.landed_area += area - unplaced;
                if unplaced < area * 0.5 {
                    self.stats.landed += 1;
                    self.flakes[i] = self.spawn_flake(false);
                    return;
                }
                // 放不下：沿表面滑向较近的一端，这一阵子不再尝试这条表面。
                let s = &self.surfaces[si];
                let center = s.x0 + s.width * 0.5;
                let (id, push) = (s.id, sign(x - center) * 45.0);
                let f = &mut self.flakes[i];
                f.skip = Some(id);
                f.skip_until = t + 0.4;
                f.y = top - 0.5;
                f.vx += push + self.rng.range(-15.0, 15.0);
            }
        }
        if y1 > h + 20.0 {
            self.flakes[i] = self.spawn_flake(false);
        }
    }

    /// 返回 true 表示这个雪粒已经消失。
    fn advance_grain(&mut self, i: usize, dt: f32) -> bool {
        let y0 = {
            let g = &mut self.grains[i];
            let y0 = g.y;
            g.vy += GRAVITY * dt;
            let drag = math::exp(-GRAIN_DRAG * dt);
            g.vx *= drag;
            g.vy *= drag;
            g.x += (g.vx + self.wind * 0.25) * dt;
            g.y += g.vy * dt;
            g.life += dt;
            y0
        };
        let (x, y1, area, lump) = {
            let g = &self.grains[i];
            (g.x, g.y, g.area, g.lump)
        };
        if y1 > self.h + 30.0 || x < -60.0 || x > self.w + 60.0 {
            self.stats.lost_area += area;
            return true;
        }
        let skip = self.grains[i].skip;
        let Some((si, top)) = self.first_hit(x, y0, y1, skip) else {
            return false;
        };
        let try_place = if lump { area * 0.5 } else { area };
        let unplaced = self.surfaces[si].deposit(x, try_place);
        self.stats.landed_area += try_place - unplaced;
        let remaining = unplaced;
        if lump {
            if remaining > 0.5 {
                self.burst(x, top, remaining, self.grains[i].vx, self.grains[i].vy);
            } else {
                self.spawn_poof(x, top, 2);
            }
            return true;
        }
        if remaining < area * 0.2 {
            return true;
        }
        // 没放下的部分弹开再试。
        let g = &mut self.grains[i];
        g.area = remaining;
        g.vy = -g.vy * 0.22;
        g.vx = g.vx * 0.6
            + sign(x - (self.surfaces[si].x0 + self.surfaces[si].width * 0.5))
                * self.rng.range(10.0, 30.0);
        g.y = top - 0.5;
        g.bounce += 1;
        if g.bounce > 2 {
            g.skip = Some(self.surfaces[si].id);
        }
        false
    }

    /// 返回 true 表示这颗尘雾已经消失。
    fn advance_mote(&mut self, i: usize, dt: f32) -> bool {
        let (x, y0) = {
            let m = &mut self.motes[i];
            let y0 = m.y;
            let gravity = match m.kind {
                MoteKind::Gift(_) => 900.0,
                _ => 500.0,
            };
            m.vy += gravity * dt;
            let drag = math::exp(-1.6 * dt);
            m.vx *= drag;
            m.vy *= drag;
            m.x += m.vx * dt;
            m.y += m.vy * dt;
            m.rot += dt * 3.0;
            m.life -= dt;
            (m.x, y0)
        };
        debug_assert!(y0.is_finite());
        let m = &self.motes[i];
        if m.life <= 0.0 || m.y > self.h + 20.0 {
            return true;
        }
        // 碰到雪面就停在表面附近迅速消散。
        if let Some((_, top)) = self.first_hit(x, y0, m.y, None) {
            let m = &mut self.motes[i];
            m.y = top - 0.5;
            m.vy = 0.0;
            m.vx *= 0.5;
            m.life = m.life.min(0.15);
        }
        false
    }

    // ----- 鼠标 ---------------------------------------------------------------

    pub fn set_cursor(&mut self, x: f32, y: f32) {
        self.cursor.x = x;
        self.cursor.y = y;
        self.cursor.enabled = true;
    }

    /// 把鼠标「瞬移」到某处而不产生划动：用于鼠标第一次出现或切换显示器。
    pub fn place_cursor(&mut self, x: f32, y: f32) {
        self.cursor.x = x;
        self.cursor.y = y;
        self.cursor.px = x;
        self.cursor.py = y;
        self.cursor.vx = 0.0;
        self.cursor.vy = 0.0;
        self.cursor.speed = 0.0;
        self.cursor.enabled = true;
    }

    pub fn set_cursor_enabled(&mut self, on: bool) {
        self.cursor.enabled = on;
        self.cursor.speed = 0.0;
    }

    fn carve_with_cursor(&mut self, dt: f32) {
        let (dx, dy) = (
            self.cursor.x - self.cursor.px,
            self.cursor.y - self.cursor.py,
        );
        let dist = (dx * dx + dy * dy).sqrt();
        let k = 1.0 - math::exp(-dt / 0.05);
        self.cursor.vx += (dx / dt - self.cursor.vx) * k;
        self.cursor.vy += (dy / dt - self.cursor.vy) * k;
        self.cursor.speed = if self.cursor.enabled {
            (self.cursor.vx * self.cursor.vx + self.cursor.vy * self.cursor.vy).sqrt()
        } else {
            0.0
        };

        if self.cfg.cursor_carve && self.cursor.enabled && dist > 0.05 {
            let speed = dist / dt;
            if dist > 400.0 {
                // 瞬移（换屏、唤醒）：只在落点挖一下。
                self.carve_at(self.cursor.x, self.cursor.y, 0.0, 0.0);
            } else {
                let n = (dist / 5.0).ceil() as usize;
                for k in 1..=n {
                    let u = k as f32 / n as f32;
                    self.carve_at(
                        self.cursor.px + dx * u,
                        self.cursor.py + dy * u,
                        self.cursor.vx,
                        speed,
                    );
                }
            }
        }
        self.cursor.px = self.cursor.x;
        self.cursor.py = self.cursor.y;
    }

    fn carve_at(&mut self, cx: f32, cy: f32, vx: f32, speed: f32) {
        for si in 0..self.surfaces.len() {
            let (x0, width) = (self.surfaces[si].x0, self.surfaces[si].width);
            if cx + CURSOR_RADIUS < x0 || cx - CURSOR_RADIUS > x0 + width {
                continue;
            }
            let (removed, span) = self.surfaces[si].carve(cx, cy, CURSOR_RADIUS, 1.0, self.t);
            let Some((first, last)) = span else {
                continue;
            };
            self.stats.carved_area += removed;
            let spray = removed * clamp((speed - 60.0) / 600.0, 0.08, 0.45);
            let push = removed - spray;
            let (xf, xl) = (
                self.surfaces[si].col_center(first),
                self.surfaces[si].col_center(last),
            );
            let bias = if vx.abs() > 40.0 {
                sign(vx)
            } else {
                sign(cx - 0.5 * (xf + xl))
            };
            let (left, right) = if bias < 0.0 {
                (push * 0.8, push * 0.2)
            } else {
                (push * 0.2, push * 0.8)
            };
            let unplaced = self.surfaces[si].deposit(xf - CURSOR_RADIUS - 6.0, left)
                + self.surfaces[si].deposit(xl + CURSOR_RADIUS + 6.0, right);
            let n = ((spray / 1.5).ceil() as usize).clamp(1, 6);
            for _ in 0..n {
                let (sx, sy) = (
                    vx * 0.5 + self.rng.range(-40.0, 40.0),
                    -self.rng.range(20.0, 120.0),
                );
                self.emit_piece(cx, cy, (spray / n as f32).max(0.6), sx * 3.0, sy * 4.0);
            }
            if unplaced > 0.3 {
                let (rx, ry) = (self.rng.range(-20.0, 20.0), self.rng.range(0.0, 40.0));
                self.emit_piece(cx, cy, unplaced, rx, ry);
            }
            self.spawn_poof(cx, cy - 2.0, 2);
        }
    }

    // ----- 积雪维护 -----------------------------------------------------------

    fn relax_and_melt(&mut self, dt: f32) {
        let rate = 1.0 - math::exp(-9.0 * dt);
        let melt = self.cfg.melt_rate;
        for si in 0..self.surfaces.len() {
            let shed = self.surfaces[si].relax(self.t, rate);
            let melted = self.surfaces[si].melt(dt, melt);
            self.stats.melted_area += melted;
            if shed <= 0.0 {
                continue;
            }
            let drop = {
                let s = &mut self.surfaces[si];
                s.loose += shed;
                if s.loose < 3.0 {
                    continue;
                }
                let n = s.cols();
                let left_heavy = s.h[0] >= s.h[n - 1];
                let i = if left_heavy { 0 } else { n - 1 };
                let area = s.loose;
                s.loose = 0.0;
                (
                    s.col_center(i) + if left_heavy { -1.0 } else { 1.0 },
                    s.y - s.h[i],
                    area,
                )
            };
            self.emit_piece(drop.0, drop.1, drop.2, 0.0, 10.0);
        }
    }

    // ----- 铲雪车 -------------------------------------------------------------

    pub fn summon_plow(&mut self, surface: Option<u64>) -> bool {
        if !self.cfg.characters || self.plow.state != PlowState::Hidden {
            return false;
        }
        let si = match surface.and_then(|id| self.surface_index(id)) {
            Some(si) => si,
            None => {
                // 默认挑雪最多的那条表面。
                let mut best: Option<(usize, f32)> = None;
                for (si, s) in self.surfaces.iter().enumerate() {
                    if s.width < 380.0 {
                        continue;
                    }
                    let score = s.area() * if s.hero { 1.25 } else { 1.0 };
                    if best.is_none_or(|(_, b)| score > b) {
                        best = Some((si, score));
                    }
                }
                match best {
                    Some((si, _)) => si,
                    None => 0,
                }
            }
        };
        let s = &self.surfaces[si];
        let dir = self.rng.sign();
        // 地面：从屏幕外开进来。屋顶：从屋檐内侧现身（整个车身都在屋顶上）。
        let x = if s.kind == SurfaceKind::Window {
            if dir > 0.0 {
                s.x0 + 50.0
            } else {
                s.x0 + s.width - 50.0
            }
        } else if dir > 0.0 {
            s.x0 - 100.0
        } else {
            s.x0 + s.width + 100.0
        };
        self.plow = Plow {
            state: PlowState::Driving,
            surface: Some(s.id),
            x,
            y: s.y,
            dir,
            carried: 0.0,
            cooldown_until: self.plow.cooldown_until,
            dist: self.rng.range(0.0, 40.0),
            spray_budget: 0.0,
            vy: 0.0,
            rot: 0.0,
        };
        self.stats.plow_runs += 1;
        true
    }

    fn plow_step(&mut self, dt: f32) {
        if !self.cfg.characters {
            self.plow.state = PlowState::Hidden;
            self.auto_plow = None;
            return;
        }
        // 地面雪够深 → 自动出车。
        if self.plow.state == PlowState::Hidden
            && self.cfg.auto_plow
            && self.auto_plow.is_none()
            && self.t >= self.plow.cooldown_until
        {
            let g = &self.surfaces[0];
            if g.mean_depth() >= g.depth * self.cfg.plow_threshold {
                self.auto_plow = Some((GROUND_ID, self.t + 2.0));
            }
        }
        if let Some((sid, at)) = self.auto_plow {
            if self.t >= at {
                self.auto_plow = None;
                self.summon_plow(Some(sid));
            }
        }
        if self.plow.state == PlowState::Hidden {
            return;
        }
        let Some(si) = self.plow.surface.and_then(|id| self.surface_index(id)) else {
            self.plow_finish();
            return;
        };
        if self.plow.state == PlowState::Falling {
            self.plow_fall(dt, si);
            return;
        }
        let (x0, width, y, is_window) = {
            let s = &self.surfaces[si];
            (s.x0, s.width, s.y, s.kind == SurfaceKind::Window)
        };
        let speed = self.cfg.plow_speed;
        self.plow.x += self.plow.dir * speed * dt;
        self.plow.y = y;
        self.plow.dist += speed * dt;
        let (back, front) = (
            self.plow.x + self.plow.dir * 26.0,
            self.plow.x + self.plow.dir * 80.0,
        );
        let removed = self.surfaces[si].sweep(back, front, 0.35);
        if removed > 0.0 {
            self.stats.plowed_area += removed;
            self.plow.carried += removed * 0.30;
            self.plow.spray_budget += removed * 0.70;
        }
        if self.plow.carried > PLOW_CARRY_CAP {
            let dump = self.plow.carried * 0.5;
            let _ = self.surfaces[si].deposit(front + self.plow.dir * 34.0, dump);
            self.stats.lost_area += 0.0;
            self.plow.carried -= dump;
        }
        // 铲刃扬雪
        let mut spray = 0usize;
        while self.plow.spray_budget > 1.2 && spray < 10 {
            self.plow.spray_budget -= 1.2;
            spray += 1;
            let (vx, vy, r, life) = (
                self.plow.dir * self.rng.range(60.0, 190.0),
                -self.rng.range(60.0, 230.0),
                self.rng.range(1.5, 3.6),
                self.rng.range(0.45, 0.9),
            );
            self.spawn_mote(
                MoteKind::Spray,
                front - self.plow.dir * 6.0,
                y - 4.0,
                vx,
                vy,
                r,
                life,
            );
        }
        // 屋顶：铲刃一探出屋檐就连人带车栽下去；地面：开出屏幕外再收工。
        let off_roof = is_window
            && ((self.plow.dir > 0.0 && front > x0 + width + 6.0)
                || (self.plow.dir < 0.0 && front < x0 - 6.0));
        if off_roof {
            self.plow.state = PlowState::Falling;
            self.plow.vy = -70.0;
            return;
        }
        if self.plow.x < x0 - 110.0 || self.plow.x > x0 + width + 110.0 {
            self.plow_finish();
        }
    }

    fn plow_finish(&mut self) {
        self.plow.state = PlowState::Hidden;
        self.plow.cooldown_until = self.t + self.cfg.plow_cooldown;
        self.plow.rot = 0.0;
        self.plow.vy = 0.0;
    }

    /// 从屋檐栽下去：抛物线下坠、车头朝下翻转，扎进下方第一个雪面或地面。
    fn plow_fall(&mut self, dt: f32, si: usize) {
        self.plow.x += self.plow.dir * self.cfg.plow_speed * 0.5 * dt;
        self.plow.vy += 1500.0 * dt;
        let y0 = self.plow.y;
        self.plow.y += self.plow.vy * dt;
        self.plow.rot += self.plow.dir * 2.4 * dt;
        let skip = self.surfaces[si].id;
        if let Some((li, top)) = self.first_hit(self.plow.x, y0, self.plow.y, Some(skip)) {
            // 车头扎进雪里：推着的雪全倒出来，再扬起一大团雪雾。
            let (x, y) = (self.plow.x, top);
            let carried = self.plow.carried + 90.0;
            self.surfaces[li].deposit(x, carried * 0.5);
            self.emit_piece(x, y - 4.0, carried * 0.5, self.plow.dir * 40.0, -140.0);
            for _ in 0..10 {
                let (vx, vy, r, life) = (
                    self.rng.range(-160.0, 160.0),
                    -self.rng.range(60.0, 280.0),
                    self.rng.range(2.0, 4.5),
                    self.rng.range(0.5, 1.0),
                );
                let dx = self.rng.range(-10.0, 10.0);
                self.spawn_mote(MoteKind::Spray, x + dx, y - 4.0, vx, vy, r, life);
            }
            self.spawn_poof(x, y - 6.0, 6);
            self.plow_finish();
        } else if self.plow.y > self.h + 80.0 {
            self.plow_finish();
        }
    }

    // ----- 圣诞老人 -----------------------------------------------------------

    fn pick_santa_surface(&self) -> Option<usize> {
        let mut best: Option<(usize, f32)> = None;
        for (si, s) in self.surfaces.iter().enumerate().skip(1) {
            if s.width < 240.0 || s.peak() < 1.5 {
                continue;
            }
            let score = s.width + if s.hero { 1.0e6 } else { 0.0 };
            if best.is_none_or(|(_, b)| score > b) {
                best = Some((si, score));
            }
        }
        best.map(|(si, _)| si)
    }

    fn santa_enter(&mut self, si: usize) {
        let from_left = self.rng.chance(0.5);
        let (id, x, y) = {
            let s = &self.surfaces[si];
            (
                s.id,
                if from_left {
                    s.x0 + 14.0
                } else {
                    s.x0 + s.width - 14.0
                },
                s.y,
            )
        };
        self.santa = Santa {
            state: SantaState::Walk,
            surface: Some(id),
            origin: Some(id),
            x,
            y,
            dir: if from_left { 1.0 } else { -1.0 },
            vx: 0.0,
            vy: 0.0,
            rot: 0.0,
            anim: 0.0,
            state_t: 0.0,
            stop_at: self.t + self.rng.range(2.0, 4.5),
            stop_until: 0.0,
            next_at: self.t,
            boots_x: 0.0,
            boots_y: 0.0,
        };
        self.stats.santa_walks += 1;
        self.spawn_poof(x, y - 2.0, 5);
    }

    fn santa_hide(&mut self, delay: f32) {
        self.santa.state = SantaState::Hidden;
        self.santa.surface = None;
        self.santa.next_at = self.t + delay;
    }

    /// 退场，并在 30..70 秒后再出来散步。
    fn santa_hide_soon(&mut self) {
        let delay = self.rng.range(30.0, 70.0);
        self.santa_hide(delay);
    }

    /// 让圣诞老人立刻出场散步（有屋顶的话）。
    pub fn summon_santa(&mut self) -> bool {
        if !self.cfg.characters || !self.cfg.santa || self.santa.state != SantaState::Hidden {
            return false;
        }
        match self.pick_santa_surface() {
            Some(si) => {
                self.santa_enter(si);
                true
            }
            None => false,
        }
    }

    fn santa_step(&mut self, dt: f32) {
        if !self.cfg.characters || !self.cfg.santa {
            if self.santa.state != SantaState::Hidden {
                self.santa_hide(f32::MAX);
            }
            return;
        }
        // 主角窗口的雪帽够深 → 圣诞老人先出来散步，铲车随后赶到。
        if self.santa.state == SantaState::Hidden
            && self.cfg.auto_plow
            && self.auto_plow.is_none()
            && self.t >= self.plow.cooldown_until
        {
            let deep_hero = self
                .surfaces
                .iter()
                .find(|s| s.hero && s.mean_depth() >= s.depth * 0.6)
                .map(|s| s.id);
            if let Some(id) = deep_hero {
                if let Some(si) = self.surface_index(id) {
                    self.santa_enter(si);
                    self.auto_plow = Some((id, self.t + 5.0));
                }
            }
        }

        match self.santa.state {
            SantaState::Hidden => {
                if self.t >= self.santa.next_at {
                    if let Some(si) = self.pick_santa_surface() {
                        self.santa_enter(si);
                    } else {
                        self.santa.next_at = self.t + 6.0;
                    }
                }
            }
            SantaState::Walk | SantaState::Stop => {
                let Some(sid) = self.santa.surface else {
                    self.santa_hide(10.0);
                    return;
                };
                if self.surface_index(sid).is_none() {
                    // 屋顶没了：直接掉下来。
                    self.santa_lift(sid, -40.0);
                    return;
                }
                let plow_here =
                    self.plow.state == PlowState::Driving && self.plow.surface == Some(sid);
                let plow_close = plow_here && (self.plow.x - self.santa.x).abs() < 96.0;
                let shaken = self
                    .last_shed
                    .iter()
                    .any(|(id, shed)| *id == sid && *shed > 0.3);
                if plow_close || shaken {
                    self.santa_flee(if plow_here {
                        sign(self.santa.x - self.plow.x)
                    } else {
                        self.santa.dir
                    });
                    return;
                }
                self.santa.state_t += dt;
                self.santa.anim += dt;
                let si = self.surface_index(sid).unwrap_or(0);
                let (x0, width) = (self.surfaces[si].x0, self.surfaces[si].width);
                match self.santa.state {
                    SantaState::Walk => {
                        self.santa.x += self.santa.dir * SANTA_SPEED * dt;
                        if self.santa.x < x0 + 6.0 || self.santa.x > x0 + width - 6.0 {
                            self.santa_hide_soon();
                            return;
                        }
                        if self.t >= self.santa.stop_at {
                            self.santa.state = SantaState::Stop;
                            self.santa.state_t = 0.0;
                            self.santa.stop_until = self.t + self.rng.range(0.7, 1.6);
                            // 跺一脚：踢起一小团雪。
                            let (x, y) = (self.santa.x + self.santa.dir * 5.0, self.santa.y - 6.0);
                            self.spawn_poof(x, y, 3);
                            let (sx, sy) = (
                                self.santa.dir * self.rng.range(30.0, 80.0),
                                -self.rng.range(40.0, 110.0),
                            );
                            let (rx, ry) = (self.rng.range(-1.0, 1.0), self.rng.range(-1.0, 1.0));
                            self.emit_piece(x + rx, y + ry, 1.2, sx * 3.0, sy * 4.0);
                        }
                    }
                    _ => {
                        if self.t >= self.santa.stop_until {
                            self.santa.state = SantaState::Walk;
                            self.santa.stop_at = self.t + self.rng.range(2.0, 4.5);
                            if self.rng.chance(0.25) {
                                self.santa.dir = -self.santa.dir;
                            }
                        }
                    }
                }
                self.santa.y = self.surfaces[si]
                    .top_y(self.santa.x)
                    .unwrap_or(self.surfaces[si].y);
            }
            SantaState::Flee => {
                // 在屋顶上朝远离铲车的方向狂奔，一跑出屋檐就腾空。
                let Some(sid) = self.santa.surface else {
                    self.santa_hide_soon();
                    return;
                };
                if self.surface_index(sid).is_none() {
                    self.santa_lift(sid, -40.0);
                    return;
                }
                self.santa.state_t += dt;
                self.santa.anim += dt * 2.4;
                self.santa.x += self.santa.dir * FLEE_SPEED * dt;
                let si = self.surface_index(sid).unwrap_or(0);
                let (x0, width) = (self.surfaces[si].x0, self.surfaces[si].width);
                self.santa.y = self.surfaces[si]
                    .top_y(self.santa.x)
                    .unwrap_or(self.surfaces[si].y);
                let caught = self.plow.state == PlowState::Driving
                    && self.plow.surface == Some(sid)
                    && (self.plow.x - self.santa.x).abs() < 26.0;
                if caught {
                    // 被铲车掀飞。
                    self.santa_lift(sid, -320.0);
                } else if self.santa.x <= x0 + 2.0 || self.santa.x >= x0 + width - 2.0 {
                    self.santa_lift(sid, -130.0);
                }
            }
            SantaState::Fall => {
                self.santa.state_t += dt;
                self.santa.vy += 1400.0 * dt;
                let y0 = self.santa.y;
                self.santa.x += self.santa.vx * dt;
                self.santa.y += self.santa.vy * dt;
                self.santa.rot += self.santa.dir * 4.5 * dt;
                if self.rng.chance(0.22) {
                    let (vx, vy, r, life) = (
                        self.rng.range(-80.0, 80.0),
                        self.rng.range(-30.0, 40.0),
                        self.rng.range(1.8, 2.8),
                        self.rng.range(0.9, 1.5),
                    );
                    let color = self.rng.int(3) as u8;
                    let (gx, gy) = (self.santa.x, self.santa.y - 18.0);
                    self.spawn_mote(MoteKind::Gift(color), gx, gy, vx, vy, r, life);
                }
                // 起跳后的头 0.12 秒不理会原来的屋顶，之后落到什么算什么。
                let skip = if self.santa.state_t < 0.12 {
                    self.santa.origin
                } else {
                    None
                };
                if let Some((li, top)) = self.first_hit(self.santa.x, y0, self.santa.y, skip) {
                    let (x, y) = (self.santa.x, top);
                    self.surfaces[li].deposit(x, 26.0);
                    self.spawn_poof(x, y - 2.0, 8);
                    self.santa.state = SantaState::Boots;
                    self.santa.boots_x = x;
                    self.santa.boots_y = y;
                    self.santa.state_t = 0.0;
                    self.stats.santa_landings += 1;
                    return;
                }
                if self.santa.y > self.h + 40.0 {
                    self.santa_hide_soon();
                }
            }
            SantaState::Boots => {
                self.santa.state_t += dt;
                if self.santa.state_t >= 1.9 {
                    let (bx, by) = (self.santa.boots_x, self.santa.boots_y);
                    self.spawn_poof(bx, by, 3);
                    self.santa_hide_soon();
                }
            }
        }
    }

    /// 受惊：朝着 `away` 方向沿屋顶狂奔。
    fn santa_flee(&mut self, away: f32) {
        let dir = if away == 0.0 { self.santa.dir } else { away };
        let (x, y) = (self.santa.x, self.santa.y);
        self.santa.state = SantaState::Flee;
        self.santa.dir = dir;
        self.santa.state_t = 0.0;
        self.stats.santa_dives += 1;
        self.spawn_poof(x, y - 4.0, 4);
    }

    /// 腾空：`vy` 是起跳的竖直初速（负值向上）。
    fn santa_lift(&mut self, origin: u64, vy: f32) {
        let (vx, ledge_vy) = self
            .surface_index(origin)
            .map(|si| self.surfaces[si].ledge.velocity())
            .unwrap_or((0.0, 0.0));
        self.santa.state = SantaState::Fall;
        self.santa.vx = self.santa.dir * 150.0 + vx * 0.4;
        self.santa.vy = vy + ledge_vy * 0.3;
        self.santa.state_t = 0.0;
        self.stats.santa_dives += 1;
        self.spawn_poof(self.santa.x, self.santa.y - 4.0, 4);
    }

    // ----- 设置与查询 ---------------------------------------------------------

    pub fn set_intensity(&mut self, level: Intensity) {
        self.cfg = Config::for_intensity(level).with_intensity(level, &self.cfg.clone());
        // 雪量骤减时把多余的雪花回收，避免拖慢每帧。
        let target = self.target_flakes();
        if self.flakes.len() > target {
            self.flakes.truncate(target);
        }
    }

    /// 调整空中雪花密度倍率（0..=1）：低电量 / 发热时降低，0 表示停雪。
    pub fn set_density_scale(&mut self, scale: f32) {
        self.density_scale = clamp(scale, 0.0, 1.0);
        let target = self.target_flakes();
        if self.flakes.len() > target {
            self.flakes.truncate(target);
        }
    }

    /// 调整动态效果倍率（0.5..=1）：只影响雪花速度与摆幅，不影响积雪。
    pub fn set_motion_scale(&mut self, scale: f32) {
        self.motion_scale = clamp(scale, 0.1, 1.0);
        for f in &mut self.flakes {
            f.vy = f.vy.min(300.0 * self.motion_scale);
        }
    }

    pub fn set_focus(&mut self, rect: Option<Rect>) {
        self.focus = rect;
    }

    /// 所有表面上的积雪总面积（pt²）。
    pub fn snow_area(&self) -> f32 {
        self.surfaces.iter().map(Surface::area).sum()
    }

    /// 地面雪堆面积。
    pub fn ground_area(&self) -> f32 {
        self.surfaces[0].area()
    }

    /// 所有窗沿雪帽面积。
    pub fn window_area(&self) -> f32 {
        self.surfaces.iter().skip(1).map(Surface::area).sum()
    }

    /// 正在空中飞舞的雪花、雪块、尘雾数量。
    pub fn particle_count(&self) -> usize {
        self.flakes.len() + self.grains.len() + self.motes.len()
    }

    /// 对全部可变状态做 FNV-1a 哈希，用于确定性回放测试。
    pub fn state_hash(&self) -> u64 {
        fn mix(mut h: u64, bytes: &[u8]) -> u64 {
            for &b in bytes {
                h ^= b as u64;
                h = h.wrapping_mul(0x100_0000_01b3);
            }
            h
        }
        let mut h = 0xcbf2_9ce4_8422_2325u64;
        h = mix(h, &self.t.to_bits().to_le_bytes());
        h = mix(h, &self.steps.to_le_bytes());
        h = mix(h, &self.wind.to_bits().to_le_bytes());
        for s in &self.surfaces {
            h = mix(h, &s.id.to_le_bytes());
            for v in [s.x0, s.y, s.width] {
                h = mix(h, &v.to_bits().to_le_bytes());
            }
            for v in &s.h {
                h = mix(h, &v.to_bits().to_le_bytes());
            }
            for b in &s.vis {
                h = mix(h, &[*b as u8]);
            }
        }
        for f in &self.flakes {
            for v in [f.x, f.y, f.vx, f.vy, f.rot, f.dim] {
                h = mix(h, &v.to_bits().to_le_bytes());
            }
        }
        for g in &self.grains {
            for v in [g.x, g.y, g.vx, g.vy, g.area] {
                h = mix(h, &v.to_bits().to_le_bytes());
            }
        }
        for m in &self.motes {
            for v in [m.x, m.y, m.life] {
                h = mix(h, &v.to_bits().to_le_bytes());
            }
        }
        for v in [
            self.plow.x,
            self.plow.carried,
            self.santa.x,
            self.santa.y,
            self.santa.rot,
        ] {
            h = mix(h, &v.to_bits().to_le_bytes());
        }
        h = mix(h, &[self.plow.state as u8, self.santa.state as u8]);
        h = mix(h, &self.rng.state().to_le_bytes());
        h
    }

    // ----- 绘制列表 -----------------------------------------------------------

    /// 生成本帧的三角形列表。`px` 是每点像素数（渲染分辨率 / 逻辑分辨率）。
    pub fn build_frame(&self, px: f32) -> Vec<Vertex> {
        let mut v: Vec<Vertex> = Vec::with_capacity(8192);
        let mut order: Vec<usize> = (0..self.surfaces.len()).collect();
        order.sort_by_key(|&i| std::cmp::Reverse(self.surfaces[i].z));
        for &si in &order {
            self.paint_surface(&mut v, si, px);
        }
        if self.plow.state != PlowState::Hidden {
            paint::plow(
                &mut v,
                self.plow.x,
                self.plow.y,
                self.plow.dir,
                self.plow.dist,
                self.plow.carried,
                self.t,
                self.plow.rot,
                px,
            );
        }
        self.paint_santa(&mut v, px);

        for g in &self.grains {
            circle(&mut v, g.x, g.y, g.r, Color::SNOW_TOP, 0.97, px);
            if g.lump {
                circle(
                    &mut v,
                    g.x - g.r * 0.3,
                    g.y - g.r * 0.35,
                    g.r * 0.45,
                    Color::WHITE,
                    0.9,
                    px,
                );
            }
        }
        for m in &self.motes {
            let k = (m.life / m.max_life.max(1e-3)).clamp(0.0, 1.0);
            match m.kind {
                MoteKind::Spray => soft(&mut v, m.x, m.y, m.r, Color::FLAKE, 0.85 * k, px),
                MoteKind::Poof => soft(&mut v, m.x, m.y, m.r * 1.3, Color::SNOW_TOP, 0.34 * k, px),
                MoteKind::Gift(c) => {
                    let col = match c % 3 {
                        0 => Color::new(0.86, 0.20, 0.22),
                        1 => Color::new(0.18, 0.62, 0.34),
                        _ => Color::new(0.96, 0.76, 0.25),
                    };
                    roundbox(
                        &mut v,
                        m.x,
                        m.y,
                        m.r,
                        m.r * 0.9,
                        0.6,
                        m.rot,
                        col,
                        0.97 * k,
                        px,
                    );
                }
            }
        }

        // 雪花由远及近，近的盖住远的。
        let mut idx: Vec<u32> = (0..self.flakes.len() as u32).collect();
        idx.sort_by(|a, b| {
            self.flakes[*a as usize]
                .depth
                .total_cmp(&self.flakes[*b as usize].depth)
        });
        for i in idx {
            let f = &self.flakes[i as usize];
            let a = f.alpha * f.dim;
            match f.kind {
                FlakeKind::Bokeh => soft(&mut v, f.x, f.y, f.size * 0.30, Color::FLAKE, a, px),
                FlakeKind::Soft => soft(&mut v, f.x, f.y, f.size * 0.26, Color::FLAKE, a * 1.1, px),
                FlakeKind::Crystal => {
                    if f.size * px < 3.2 {
                        soft(&mut v, f.x, f.y, f.size * 0.26, Color::FLAKE, a * 1.1, px);
                    } else {
                        paint::flake(&mut v, f.x, f.y, f.size * 0.5, f.rot, a, px);
                    }
                }
            }
        }
        v
    }

    fn paint_surface(&self, v: &mut Vec<Vertex>, si: usize, px: f32) {
        let s = &self.surfaces[si];
        let n = s.cols();
        let mut i = 0;
        while i + 1 < n {
            let vis = s.vis[i] || s.vis[i + 1];
            let ha = if s.vis[i] { s.h[i] } else { 0.0 };
            let hb = if s.vis[i + 1] { s.h[i + 1] } else { 0.0 };
            if vis && (ha >= 0.02 || hb >= 0.02) {
                let xa = s.x0 + s.off + i as f32 * COL_W;
                let xb = xa + COL_W;
                if ha >= 0.5 || hb >= 0.5 {
                    gradient_strip(
                        v,
                        xa,
                        xb,
                        s.y,
                        s.y + 2.6,
                        KIND_FLAT,
                        Color::SNOW_SHADOW,
                        0.30,
                        Color::SNOW_SHADOW,
                        0.0,
                        false,
                        px,
                    );
                }
                snow_strip(v, xa, xb, ha, hb, s.y, px);
            }
            i += 1;
        }
    }

    fn paint_santa(&self, v: &mut Vec<Vertex>, px: f32) {
        let s = &self.santa;
        match s.state {
            SantaState::Hidden => {}
            SantaState::Boots => paint::boots(v, s.boots_x, s.boots_y, s.state_t, px),
            SantaState::Walk | SantaState::Stop => paint::santa(
                v,
                &SantaPose {
                    x: s.x,
                    y: s.y,
                    dir: s.dir,
                    anim: s.anim,
                    rot: 0.0,
                    spread: 0.0,
                },
                px,
            ),
            SantaState::Flee => paint::santa(
                v,
                &SantaPose {
                    x: s.x,
                    y: s.y,
                    dir: s.dir,
                    anim: s.anim,
                    rot: 0.0,
                    spread: 0.45,
                },
                px,
            ),
            SantaState::Fall => paint::santa(
                v,
                &SantaPose {
                    x: s.x,
                    y: s.y,
                    dir: s.dir,
                    anim: s.anim,
                    rot: s.rot,
                    spread: clamp(s.state_t * 3.0, 0.3, 1.0),
                },
                px,
            ),
        }
    }
}
