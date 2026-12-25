//! 角色绘制：铲雪车、圣诞老人、雪里的靴子。
//!
//! 全部用有向距离图元拼成，没有任何贴图，所以软件光栅和 Metal 画出来完全一致。
//! 局部坐标以角色脚底中心为原点，y 向上为正；`dir` 是朝向（1 向右）。
// 绘图图元的参数就是多：位置、尺寸、旋转、颜色、缩放各占一两个。
#![allow(clippy::too_many_arguments)]

use crate::frame::{capsule, circle, cone, crystal, roundbox, soft, triangle, Color, Vertex};
use crate::geom::Vec2;

const RED: Color = Color::new(0.82, 0.15, 0.17);
const RED_DARK: Color = Color::new(0.62, 0.10, 0.12);
const RED_LIGHT: Color = Color::new(0.91, 0.27, 0.25);
const TRUCK_RED: Color = Color::new(0.80, 0.17, 0.16);
const GLASS: Color = Color::new(0.74, 0.89, 0.98);
const CHASSIS: Color = Color::new(0.20, 0.22, 0.26);
const TIRE: Color = Color::new(0.10, 0.11, 0.13);
const HUB: Color = Color::new(0.78, 0.81, 0.86);
const STEEL: Color = Color::new(0.76, 0.81, 0.87);
const AMBER: Color = Color::new(1.0, 0.62, 0.10);
const WARM: Color = Color::new(1.0, 0.93, 0.72);
const SKIN: Color = Color::new(0.96, 0.80, 0.68);
const WHITE: Color = Color::new(0.975, 0.98, 1.0);
const BLACK: Color = Color::new(0.09, 0.08, 0.09);
const BURLAP: Color = Color::new(0.56, 0.41, 0.26);
const BURLAP_DARK: Color = Color::new(0.44, 0.31, 0.19);
const GOLD: Color = Color::new(0.95, 0.76, 0.22);
const TROUSER: Color = Color::new(0.17, 0.19, 0.25);
const BOOT: Color = Color::new(0.12, 0.10, 0.10);
const PINK: Color = Color::new(0.93, 0.55, 0.52);
const GREEN: Color = Color::new(0.18, 0.62, 0.34);

/// 把「局部、y 向上」的坐标转成屏幕坐标（pt，y 向下），并按 `dir` 镜像。
#[inline]
fn p(x: f32, y: f32, ox: f32, oy: f32, dir: f32) -> Vec2 {
    Vec2::new(ox + x * dir, oy - y)
}

/// 铲雪车。`(ox, oy)` 是车轮触地中心，`dist` 是已行驶距离（车轮转角），`carried` 是车前推着的雪量（pt²），
/// `rot` 是整车在屏幕坐标里的旋转角（冲出屋檐下坠时用）。
pub fn plow(
    verts: &mut Vec<Vertex>,
    ox: f32,
    oy: f32,
    dir: f32,
    dist: f32,
    carried: f32,
    t: f32,
    rot: f32,
    px: f32,
) {
    let bounce = (t * 16.0).sin() * 0.9;
    let oy = oy + bounce;
    let (rs, rc) = rot.sin_cos();
    // 局部坐标（y 向上）→ 镜像 → 整车旋转 → 屏幕坐标。
    let p = |x: f32, y: f32| {
        let (dx, dy) = (x * dir, -y);
        Vec2::new(ox + dx * rc - dy * rs, oy + dx * rs + dy * rc)
    };
    let disc = |verts: &mut Vec<Vertex>, x: f32, y: f32, r: f32, col: Color, a: f32| {
        let c = p(x, y);
        circle(verts, c.x, c.y, r, col, a, px);
    };
    let box_at = |verts: &mut Vec<Vertex>,
                  x: f32,
                  y: f32,
                  hw: f32,
                  hh: f32,
                  radius: f32,
                  tilt: f32,
                  col: Color,
                  a: f32| {
        let c = p(x, y);
        // 镜像时局部倾斜方向反过来，再叠加整车旋转。
        let local = if dir < 0.0 { -tilt } else { tilt };
        roundbox(verts, c.x, c.y, hw, hh, radius, local + rot, col, a, px);
    };
    let limb = |verts: &mut Vec<Vertex>,
                a: (f32, f32),
                b: (f32, f32),
                r0: f32,
                r1: f32,
                col: Color,
                alpha: f32| {
        let (pa, pb) = (p(a.0, a.1), p(b.0, b.1));
        capsule(verts, pa, pb, r0, r1, col, alpha, px);
    };
    let glow_at = |verts: &mut Vec<Vertex>, x: f32, y: f32, sigma: f32, col: Color, a: f32| {
        let c = p(x, y);
        soft(verts, c.x, c.y, sigma, col, a, px);
    };

    // 车灯光锥（先画，垫在最下面）
    let beam_len = 78.0;
    let axis = (if dir > 0.0 { 0.0 } else { std::f32::consts::PI }) + rot;
    let head = p(27.0, 13.0);
    cone(verts, head.x, head.y, axis, 0.20, beam_len, WARM, 0.17, px);
    glow_at(verts, 27.0, 13.0, 5.0, WARM, 0.35);

    // 车斗里的礼物（在车身后面）
    box_at(verts, -30.0, 27.5, 3.6, 3.2, 0.8, 0.15, GREEN, 1.0);
    box_at(verts, -23.5, 28.5, 3.4, 3.4, 0.8, -0.25, GOLD, 1.0);
    box_at(verts, -27.0, 31.5, 3.0, 2.6, 0.8, 0.5, RED_LIGHT, 1.0);

    // 车斗、底盘、驾驶室
    box_at(verts, -24.0, 18.0, 12.5, 7.5, 2.5, 0.0, RED_DARK, 1.0);
    box_at(verts, 0.0, 6.0, 31.0, 3.6, 2.0, 0.0, CHASSIS, 1.0);
    box_at(verts, 4.0, 16.0, 24.0, 9.0, 4.5, 0.0, TRUCK_RED, 1.0);
    box_at(verts, 5.0, 13.0, 22.0, 2.4, 2.0, 0.0, RED_LIGHT, 0.55);
    box_at(verts, -1.0, 27.5, 13.0, 6.0, 4.0, 0.0, RED_LIGHT, 1.0);
    box_at(verts, 0.0, 27.0, 8.5, 4.2, 3.0, 0.0, GLASS, 0.96);
    box_at(verts, 3.6, 27.0, 1.2, 4.0, 0.6, 0.0, TRUCK_RED, 1.0);
    // 车头格栅与保险杠
    box_at(verts, 27.0, 9.0, 2.0, 6.5, 1.5, 0.0, CHASSIS, 1.0);
    box_at(verts, 26.0, 14.5, 1.6, 2.2, 1.2, 0.0, WARM, 1.0);

    // 铲刃：一块向前倾斜的弧形钢板
    box_at(verts, 41.0, 13.0, 2.4, 13.5, 2.0, -0.36, STEEL, 1.0);
    box_at(verts, 43.2, 10.0, 1.0, 10.0, 0.8, -0.36, WHITE, 0.8);
    limb(verts, (30.0, 9.0), (39.0, 12.0), 1.4, 1.4, CHASSIS, 1.0);

    // 车轮：轮胎 + 轮毂 + 两根辐条随行驶转动
    let wheel = |verts: &mut Vec<Vertex>, wx: f32, r: f32| {
        disc(verts, wx, r, r + 1.6, TIRE, 1.0);
        disc(verts, wx, r, r, Color::new(0.16, 0.17, 0.19), 1.0);
        disc(verts, wx, r, r * 0.46, HUB, 1.0);
        let ang = dist / r;
        for k in 0..2 {
            let a = ang + k as f32 * std::f32::consts::FRAC_PI_2;
            let (sa, ca) = a.sin_cos();
            limb(
                verts,
                (wx - ca * r * 0.62, r - sa * r * 0.62),
                (wx + ca * r * 0.62, r + sa * r * 0.62),
                0.9,
                0.9,
                HUB,
                1.0,
            );
        }
    };
    wheel(verts, -19.0, 6.5);
    wheel(verts, 19.0, 6.5);

    // 车顶琥珀色警示灯：呼吸式闪烁
    let pulse = 0.5 + 0.5 * (t * 9.5).sin();
    let glow = 0.30 + 0.45 * pulse;
    disc(verts, -6.0, 34.5, 4.2, AMBER, 0.30 * glow);
    glow_at(verts, -6.0, 34.5, 7.0, AMBER, glow * 0.55);
    disc(verts, -6.0, 34.0, 2.8, AMBER, 0.65 + 0.35 * pulse);
    box_at(verts, -6.0, 31.2, 3.4, 1.0, 0.6, 0.0, CHASSIS, 1.0);

    // 车前推着的雪堆
    if carried > 20.0 {
        let k = (carried / 2400.0).min(1.0);
        let (h, w) = (3.0 + 11.0 * k, 8.0 + 12.0 * k);
        let bx = 46.0 + w * 0.45;
        let base = p(bx, 0.0);
        let lump = |verts: &mut Vec<Vertex>, dx: f32, dy: f32, r: f32| {
            circle(
                verts,
                base.x + dx * dir,
                base.y - dy,
                r,
                Color::SNOW_TOP,
                0.98,
                px,
            )
        };
        lump(verts, -w * 0.35, h * 0.35, h * 0.55);
        lump(verts, 0.0, h * 0.5, h * 0.7);
        lump(verts, w * 0.4, h * 0.3, h * 0.5);
        lump(verts, w * 0.15, h * 0.1, h * 0.75);
    }
}

/// 圣诞老人。`s` 里的 `x`、`y` 是脚底中心，`dir` 是朝向，`anim` 是行走动画时间，`rot` 是整体翻转角。
pub struct SantaPose {
    pub x: f32,
    pub y: f32,
    pub dir: f32,
    pub anim: f32,
    pub rot: f32,
    /// 四肢张开程度：0 正常站立，1 完全张开（俯冲）。
    pub spread: f32,
}

fn rot_xy(x: f32, y: f32, rot: f32, origin: (f32, f32)) -> (f32, f32) {
    let (s, c) = rot.sin_cos();
    let (dx, dy) = (x - origin.0, y - origin.1);
    (origin.0 + dx * c - dy * s, origin.1 + dx * s + dy * c)
}

pub fn santa(verts: &mut Vec<Vertex>, pose: &SantaPose, px: f32) {
    let (ox, oy, dir) = (pose.x, pose.y, pose.dir);
    let rot = pose.rot;
    let pivot = (0.0, 18.0);
    let swing = (pose.anim * 8.0).sin();
    let bob = (pose.anim * 8.0).sin().abs() * 1.1;
    let spread = pose.spread;

    // 局部坐标先按整体翻转角绕胸口旋转，再镜像、转屏幕坐标。
    let pt = |x: f32, y: f32| -> Vec2 {
        let (rx, ry) = rot_xy(x, y + bob, rot, pivot);
        p(rx, ry, ox, oy, dir)
    };
    let limb_rot = |verts: &mut Vec<Vertex>,
                    a: (f32, f32),
                    b: (f32, f32),
                    r0: f32,
                    r1: f32,
                    col: Color,
                    al: f32| {
        let a = rot_xy(a.0, a.1 + bob, rot, pivot);
        let b = rot_xy(b.0, b.1 + bob, rot, pivot);
        let pa = p(a.0, a.1, ox, oy, dir);
        let pb = p(b.0, b.1, ox, oy, dir);
        capsule(verts, pa, pb, r0, r1, col, al, px);
    };
    let disc = |verts: &mut Vec<Vertex>, x: f32, y: f32, r: f32, col: Color, al: f32| {
        let (rx, ry) = rot_xy(x, y + bob, rot, pivot);
        let c = p(rx, ry, ox, oy, dir);
        circle(verts, c.x, c.y, r, col, al, px);
    };
    let rbox = |verts: &mut Vec<Vertex>,
                x: f32,
                y: f32,
                hw: f32,
                hh: f32,
                radius: f32,
                tilt: f32,
                col: Color,
                al: f32| {
        let (rx, ry) = rot_xy(x, y + bob, rot, pivot);
        let c = p(rx, ry, ox, oy, dir);
        roundbox(
            verts,
            c.x,
            c.y,
            hw,
            hh,
            radius,
            (tilt + rot) * dir,
            col,
            al,
            px,
        );
    };

    let leg_swing = swing * 7.0 * (1.0 - spread) + spread * 9.0;
    let arm_swing = -swing * 6.0 * (1.0 - spread);

    // 麻布口袋（在身体后面）
    disc(verts, -9.0, 27.0, 7.6, BURLAP_DARK, 1.0);
    disc(verts, -9.5, 27.5, 6.8, BURLAP, 1.0);
    disc(verts, -11.5, 30.0, 2.6, BURLAP_DARK, 1.0);

    // 后腿、后手臂（暗一点，分出前后层次）
    limb_rot(
        verts,
        (-3.0, 15.0),
        (-3.0 - leg_swing, 3.0),
        2.7,
        2.3,
        TROUSER,
        1.0,
    );
    rbox(
        verts,
        -4.5 - leg_swing,
        1.8,
        4.2,
        2.0,
        1.6,
        0.0,
        Color::new(0.09, 0.07, 0.07),
        1.0,
    );
    limb_rot(
        verts,
        (-7.0, 26.0),
        (-9.0 - arm_swing, 17.0),
        2.6,
        2.2,
        RED_DARK,
        1.0,
    );

    // 身体：红袍 + 白色下摆 + 腰带
    rbox(verts, 0.0, 22.5, 9.2, 9.4, 8.4, 0.0, RED, 1.0);
    rbox(verts, 0.0, 14.6, 9.6, 2.1, 2.0, 0.0, WHITE, 1.0);
    rbox(verts, 0.0, 19.8, 9.4, 1.6, 1.2, 0.0, BLACK, 1.0);
    disc(verts, 0.0, 19.8, 1.7, GOLD, 1.0);
    // 胸口背带
    limb_rot(
        verts,
        (-6.0, 30.0),
        (-8.6, 20.0),
        1.2,
        1.2,
        BURLAP_DARK,
        1.0,
    );

    // 前腿、靴子
    limb_rot(
        verts,
        (3.0, 15.0),
        (3.0 + leg_swing, 3.0),
        2.8,
        2.4,
        TROUSER,
        1.0,
    );
    rbox(verts, 4.6 + leg_swing, 1.8, 4.4, 2.1, 1.6, 0.0, BOOT, 1.0);
    rbox(verts, 3.2 + leg_swing, 4.6, 3.0, 1.0, 0.8, 0.0, WHITE, 1.0);

    // 头：脸、胡子、鼻子、眼睛、脸颊
    disc(verts, 0.5, 37.0, 6.0, SKIN, 1.0);
    disc(verts, 0.0, 33.0, 5.6, WHITE, 1.0);
    rbox(verts, 0.0, 31.2, 4.6, 2.4, 2.2, 0.0, WHITE, 1.0);
    disc(verts, 6.0, 36.6, 1.8, PINK, 1.0);
    disc(verts, 3.2, 38.4, 0.75, BLACK, 1.0);
    disc(verts, -1.0, 38.6, 0.7, BLACK, 1.0);
    disc(verts, 4.4, 34.8, 1.5, PINK, 0.45);
    // 嘴里叼着的胡子卷
    disc(verts, 5.2, 31.6, 1.5, WHITE, 1.0);

    // 帽子：三角帽身向后仰 + 白色帽檐 + 绒球
    let tri_center = pt(-2.0, 45.5);
    triangle(
        verts,
        tri_center.x,
        tri_center.y,
        6.8,
        7.0,
        (-0.32 + rot) * dir,
        RED,
        1.0,
        px,
    );
    rbox(verts, -1.0, 41.2, 7.2, 1.9, 1.8, 0.0, WHITE, 1.0);
    let pom = pt(-6.6, 51.4);
    circle(verts, pom.x, pom.y, 2.8, WHITE, 1.0, px);

    // 前手臂：挥动 / 俯冲时张开
    limb_rot(
        verts,
        (7.0, 26.5),
        (9.0 + arm_swing + spread * 7.0, 17.0 - spread * 6.0),
        2.7,
        2.3,
        RED,
        1.0,
    );
    let hand = rot_xy(
        9.6 + arm_swing + spread * 7.0,
        15.6 + bob - spread * 6.0,
        rot,
        pivot,
    );
    let hc = p(hand.0, hand.1, ox, oy, dir);
    circle(verts, hc.x, hc.y, 2.2, SKIN, 1.0, px);
    // 手里的礼物
    let gift = rot_xy(
        10.4 + arm_swing + spread * 7.0,
        13.0 + bob - spread * 6.0,
        rot,
        pivot,
    );
    let gc = p(gift.0, gift.1, ox, oy, dir);
    roundbox(verts, gc.x, gc.y, 2.6, 2.4, 0.6, 0.3, GREEN, 1.0, px);
    roundbox(verts, gc.x, gc.y, 0.6, 2.4, 0.2, 0.3, GOLD, 1.0, px);
}

/// 插在雪里的两只靴子：`t` 是入雪后的时间，靴子会左右晃两下再不动。
pub fn boots(verts: &mut Vec<Vertex>, x: f32, y: f32, t: f32, px: f32) {
    let wobble = if t < 1.1 {
        (t * 9.0).sin() * 0.28 * (1.0 - t / 1.1)
    } else {
        0.0
    };
    for (dx, tilt) in [(-4.4, -0.32), (4.4, 0.32)] {
        roundbox(
            verts,
            x + dx,
            y - 3.4,
            3.0,
            5.2,
            2.0,
            tilt + wobble,
            BOOT,
            1.0,
            px,
        );
        roundbox(
            verts,
            x + dx * 0.8,
            y + 0.8,
            3.4,
            1.4,
            0.8,
            tilt + wobble,
            WHITE,
            1.0,
            px,
        );
    }
    // 入雪口的雪沿
    circle(verts, x - 9.0, y + 0.6, 2.4, Color::SNOW_TOP, 0.95, px);
    circle(verts, x + 9.2, y + 0.8, 2.2, Color::SNOW_TOP, 0.95, px);
    circle(verts, x, y + 1.6, 2.6, Color::SNOW_TOP, 0.95, px);
}

/// 一颗冰晶（雪花）——对外复用，供示例与测试单独绘制。
pub fn flake(verts: &mut Vec<Vertex>, x: f32, y: f32, radius: f32, rot: f32, alpha: f32, px: f32) {
    crystal(
        verts,
        x,
        y,
        radius,
        (radius * 0.11).max(0.32),
        rot,
        Color::FLAKE,
        alpha,
        px,
    );
}
