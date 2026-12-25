//! 窗沿运动分析：把窗口位置的跳变翻译成「雪帽应该掉多少」。
//!
//! 纯值类型，不依赖窗口系统。宿主每次拿到新的窗口位置就调一次 [`Ledge::update`]，
//! 模拟层根据返回的 [`Motion`] 决定雪是跟着走、滑掉一部分，还是整堆雪崩。

use crate::geom::{clamp, sign};
use crate::math;

/// 缓动时间常数：窗口速度按这个时间常数做指数平滑，过滤轮询带来的抖动。
const SMOOTH_SECS: f32 = 0.06;
/// 水平位移超过这个值视为瞬移（最大化、贴边、切换 Space），雪原地跟着走。
const JUMP_X: f32 = 420.0;
/// 垂直位移超过这个值视为瞬移。
const JUMP_Y: f32 = 300.0;
/// 两次位置更新间隔超过这个值说明窗口列表停更过（休眠、被遮挡），不做运动推断。
const JUMP_DT: f32 = 0.45;
/// 低于这个速度（pt/s）雪完全跟着窗口走。
const STICK_SPEED: f32 = 350.0;
/// 速度每超出 `STICK_SPEED` 这么多，滑落比例线性增加到 0.6。
const SHED_SPAN: f32 = 1500.0;
/// 连续反向摆动的速度门槛。
const SWING_SPEED: f32 = 160.0;
/// 窗口向下抽离的速度门槛：超过后雪「被从脚下抽走」。
const PULL_DOWN: f32 = 900.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Motion {
    /// 没有值得反应的运动。
    Still,
    /// 位置跳变：雪应该原样跟到新位置，不滑落。
    Teleport,
    /// 正常运动，`shed` 是应该从雪帽上滑掉的比例（0..=1）。
    Moving { shed: f32, vx: f32, vy: f32 },
}

#[derive(Clone, Debug)]
pub struct Ledge {
    px: f32,
    py: f32,
    vx: f32,
    vy: f32,
    last_t: f32,
    swing_sign: f32,
    agitation: f32,
    speed: f32,
}

impl Ledge {
    pub fn new(x: f32, y: f32, t: f32) -> Self {
        Ledge {
            px: x,
            py: y,
            vx: 0.0,
            vy: 0.0,
            last_t: t,
            swing_sign: 0.0,
            agitation: 0.0,
            speed: 0.0,
        }
    }

    /// 平滑后的窗口速度（pt/s）。
    pub fn speed(&self) -> f32 {
        self.speed
    }

    /// 平滑后的速度分量，供雪崩时给雪块一个初速。
    pub fn velocity(&self) -> (f32, f32) {
        (self.vx, self.vy)
    }

    pub fn update(&mut self, x: f32, y: f32, t: f32) -> Motion {
        let dt = clamp(t - self.last_t, 0.001, JUMP_DT);
        let fresh = t - self.last_t;
        self.last_t = t;
        let dx = x - self.px;
        let dy = y - self.py;
        self.px = x;
        self.py = y;

        if dx.abs() > JUMP_X || dy.abs() > JUMP_Y || fresh >= JUMP_DT {
            self.vx = 0.0;
            self.vy = 0.0;
            self.agitation = 0.0;
            self.speed = 0.0;
            self.swing_sign = 0.0;
            return Motion::Teleport;
        }

        let ivx = dx / dt;
        let ivy = dy / dt;
        let k = 1.0 - math::exp(-dt / SMOOTH_SECS);
        let (pvx, pvy) = (self.vx, self.vy);
        self.vx += (ivx - self.vx) * k;
        self.vy += (ivy - self.vy) * k;
        let speed = (self.vx * self.vx + self.vy * self.vy).sqrt();
        self.speed = speed;

        // 抖动：只数方向反转且够快的摆动，慢速拖动不算。
        let s = sign(self.vx);
        if s != 0.0 && s != self.swing_sign && self.vx.abs() > SWING_SPEED {
            self.swing_sign = s;
            self.agitation = (self.agitation + 1.0).min(6.0);
        }
        self.agitation *= math::exp(-dt / 0.3);

        let mut shed = clamp((speed - STICK_SPEED) / SHED_SPAN, 0.0, 0.6);
        if self.agitation > 3.0 {
            shed = (shed + 0.12 * (self.agitation - 3.0)).min(0.85);
        }
        if self.vy > PULL_DOWN {
            shed = (shed + (self.vy - PULL_DOWN) / 1500.0).min(0.95);
        }
        let (jx, jy) = ((self.vx - pvx) / dt, (self.vy - pvy) / dt);
        let jolt = (jx * jx + jy * jy).sqrt();
        if jolt > 6000.0 {
            shed = (shed + 0.15).min(0.9);
        }

        if shed <= 0.0 {
            Motion::Still
        } else {
            Motion::Moving {
                shed,
                vx: self.vx,
                vy: self.vy,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 以 `dt` 步长沿 x 方向拖动 `secs` 秒，返回期间出现过的最大滑落比例。
    fn drag_speed(vx: f32, secs: f32) -> (f32, bool) {
        let mut ledge = Ledge::new(0.0, 0.0, 0.0);
        let mut t = 0.0f32;
        let mut max_shed = 0.0f32;
        let mut teleported = false;
        let steps = (secs / (1.0 / 60.0)) as usize;
        for _ in 0..steps {
            t += 1.0 / 60.0;
            let x = vx * t;
            match ledge.update(x, 0.0, t) {
                Motion::Still => {}
                Motion::Teleport => teleported = true,
                Motion::Moving { shed, .. } => max_shed = shed.max(max_shed),
            }
        }
        (max_shed, teleported)
    }

    #[test]
    fn slow_drag_keeps_snow() {
        let (shed, teleport) = drag_speed(120.0, 1.5);
        assert_eq!(shed, 0.0);
        assert!(!teleport);
    }

    #[test]
    fn fast_drag_sheds_some_snow() {
        let (shed, teleport) = drag_speed(1600.0, 0.6);
        assert!(shed > 0.3 && shed <= 0.95, "shed {shed}");
        assert!(!teleport);
    }

    #[test]
    fn big_jump_is_a_teleport_not_a_shed() {
        let mut ledge = Ledge::new(100.0, 100.0, 0.0);
        assert_eq!(ledge.update(900.0, 100.0, 1.0 / 60.0), Motion::Teleport);
        assert_eq!(ledge.speed(), 0.0);
    }

    #[test]
    fn stale_updates_do_not_infer_motion() {
        let mut ledge = Ledge::new(0.0, 0.0, 0.0);
        assert_eq!(ledge.update(40.0, 0.0, 2.0), Motion::Teleport);
    }

    #[test]
    fn shaking_raises_agitation() {
        let mut ledge = Ledge::new(0.0, 0.0, 0.0);
        let mut t = 0.0f32;
        let mut max_shed = 0.0f32;
        for _ in 0..150 {
            t += 1.0 / 60.0;
            let x = 140.0 * (t * 7.0).sin();
            if let Motion::Moving { shed, .. } = ledge.update(x, 0.0, t) {
                max_shed = max_shed.max(shed);
            }
        }
        assert!(max_shed > 0.3, "shake should shed, got {max_shed}");
    }
}
