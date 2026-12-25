//! 渲染层与模拟层共享的绘制列表（顶点缓冲）格式。
//!
//! 一帧就是一个 [`Vertex`] 数组（三角形列表）。Metal 端把它原样上传到顶点缓冲，
//! 软件参考光栅器（`raster`）解释同一份数据；两条路径共用这里的片元模型 [`shade`]，
//! 所以「GPU 画出来的」和「测试里算出来的」在数学上是同一件事。
//!
//! 坐标约定：模拟用逻辑点（pt），顶点位置用像素（px），`px` 字段是每点像素数。
// 绘图图元的参数就是多：位置、尺寸、旋转、颜色、缩放各占一两个。
#![allow(clippy::too_many_arguments)]

use crate::geom::{clamp, Vec2};

/// 高度场条带，不带闪粉（接触阴影等）。
pub const KIND_FLAT: f32 = 0.0;
/// 高度场条带，积雪材质，带闪粉。
pub const KIND_SNOW: f32 = 1.0;
/// 椭圆 / 圆：`hx`、`hy` 是半轴。
pub const KIND_ELLIPSE: f32 = 10.0;
/// 圆角矩形：`hx`、`hy` 是半宽高，`r0` 是圆角半径，绕中心旋转 `rot`。
pub const KIND_ROUNDBOX: f32 = 11.0;
/// 锥形胶囊：从 `(ax, ay)` 到 `(bx, by)`，两端半径 `r0`、`r1`（绝对 pt 坐标，不旋转）。
pub const KIND_CAPSULE: f32 = 12.0;
/// 等腰三角形：底边半宽 `hx`、高 `2 * hy`，顶点朝上，绕中心旋转 `rot`。
pub const KIND_TRIANGLE: f32 = 13.0;
/// 扇形光锥：沿 `rot` 方向，`hy` 是半角正切，`r0` 是长度；亮度沿长度衰减。
pub const KIND_CONE: f32 = 14.0;
/// 六瓣冰晶：`hx` 是半径，`r0` 是臂厚。
pub const KIND_CRYSTAL: f32 = 15.0;
/// 柔光团（高斯）：`hx` 是西格玛半径。
pub const KIND_SOFT: f32 = 16.0;

/// 每个 `Vertex` 的 f32 个数。Metal 着色器里的结构体必须与之一一对应。
pub const VERTEX_FLOATS: usize = 20;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C)]
pub struct Vertex {
    /// 顶点位置（px）。
    pub x: f32,
    pub y: f32,
    pub kind: f32,
    /// 有向距离图元：中心。条带：顶边 y（px）。
    pub cx: f32,
    /// 有向距离图元：中心。条带：基准线 y（px）。
    pub cy: f32,
    /// 有向距离图元：半宽。条带：1 表示顶边软边、0 表示硬边。
    pub hx: f32,
    pub hy: f32,
    pub ax: f32,
    pub ay: f32,
    pub bx: f32,
    pub by: f32,
    pub r0: f32,
    pub r1: f32,
    pub cosr: f32,
    pub sinr: f32,
    /// 预乘 alpha 的颜色（sRGB 分量 0..1）。
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
    /// 每点像素数，决定抗锯齿宽度。
    pub px: f32,
}

impl Vertex {
    pub const SIZE: usize = VERTEX_FLOATS * 4;

    /// 仅供 Metal 上传：按 f32 切片访问。布局由 `#[repr(C)]` 和全 f32 字段保证。
    pub fn as_floats(v: &[Vertex]) -> &[f32] {
        // SAFETY: `Vertex` 是 `#[repr(C)]` 的 21 个 f32，与 `[f32; 21]` 布局相同。
        unsafe { std::slice::from_raw_parts(v.as_ptr().cast::<f32>(), v.len() * VERTEX_FLOATS) }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Color {
    pub r: f32,
    pub g: f32,
    pub b: f32,
}

impl Color {
    pub const fn new(r: f32, g: f32, b: f32) -> Self {
        Self { r, g, b }
    }

    pub const WHITE: Color = Color::new(1.0, 1.0, 1.0);
    /// 积雪顶面：略带蓝的冷白，给闪粉留出提亮到纯白的空间。
    pub const SNOW_TOP: Color = Color::new(0.90, 0.94, 1.0);
    /// 积雪底部：更蓝一些，落在白色窗口上也能分出层次。
    pub const SNOW_BOTTOM: Color = Color::new(0.70, 0.78, 0.90);
    /// 积雪与窗口接触处的暗线。
    pub const SNOW_SHADOW: Color = Color::new(0.16, 0.22, 0.32);
    /// 雪花：淡蓝白。纯白雪花落在白色窗口上会完全看不见。
    pub const FLAKE: Color = Color::new(0.80, 0.88, 1.0);

    /// 线性插值到 `other`。
    pub fn lerp_to(self, other: Color, t: f32) -> Color {
        Color::new(
            self.r + (other.r - self.r) * t,
            self.g + (other.g - self.g) * t,
            self.b + (other.b - self.b) * t,
        )
    }
}

#[inline]
fn template(
    kind: f32,
    cx: f32,
    cy: f32,
    hx: f32,
    hy: f32,
    rot: f32,
    a: Vec2,
    b: Vec2,
    r0: f32,
    r1: f32,
    col: Color,
    alpha: f32,
    px: f32,
) -> Vertex {
    let (sin, cos) = rot.sin_cos();
    Vertex {
        x: 0.0,
        y: 0.0,
        kind,
        cx,
        cy,
        hx,
        hy,
        ax: a.x,
        ay: a.y,
        bx: b.x,
        by: b.y,
        r0,
        r1,
        cosr: cos,
        sinr: sin,
        r: col.r * alpha,
        g: col.g * alpha,
        b: col.b * alpha,
        a: alpha,
        px,
    }
}

/// 以四个角（pt，顺时针或逆时针皆可）发出两个三角形。
#[inline]
fn quad(verts: &mut Vec<Vertex>, t: Vertex, corners: [Vec2; 4]) {
    let p = |v: Vec2| Vertex {
        x: v.x * t.px,
        y: v.y * t.px,
        ..t
    };
    let (a, b, c, d) = (p(corners[0]), p(corners[1]), p(corners[2]), p(corners[3]));
    verts.extend_from_slice(&[a, b, c, a, c, d]);
}

#[inline]
fn margin(px: f32) -> f32 {
    1.5 / px
}

#[inline]
fn square(cx: f32, cy: f32, half: f32) -> [Vec2; 4] {
    [
        Vec2::new(cx - half, cy - half),
        Vec2::new(cx - half, cy + half),
        Vec2::new(cx + half, cy + half),
        Vec2::new(cx + half, cy - half),
    ]
}

pub fn ellipse(
    verts: &mut Vec<Vertex>,
    cx: f32,
    cy: f32,
    rx: f32,
    ry: f32,
    col: Color,
    alpha: f32,
    px: f32,
) {
    let m = margin(px);
    let t = template(
        KIND_ELLIPSE,
        cx,
        cy,
        rx,
        ry,
        0.0,
        Vec2::new(0.0, 0.0),
        Vec2::new(0.0, 0.0),
        0.0,
        0.0,
        col,
        alpha,
        px,
    );
    quad(
        verts,
        t,
        [
            Vec2::new(cx - rx - m, cy - ry - m),
            Vec2::new(cx - rx - m, cy + ry + m),
            Vec2::new(cx + rx + m, cy + ry + m),
            Vec2::new(cx + rx + m, cy - ry - m),
        ],
    );
}

pub fn circle(verts: &mut Vec<Vertex>, cx: f32, cy: f32, r: f32, col: Color, alpha: f32, px: f32) {
    ellipse(verts, cx, cy, r, r, col, alpha, px);
}

pub fn roundbox(
    verts: &mut Vec<Vertex>,
    cx: f32,
    cy: f32,
    hw: f32,
    hh: f32,
    radius: f32,
    rot: f32,
    col: Color,
    alpha: f32,
    px: f32,
) {
    let m = margin(px);
    let t = template(
        KIND_ROUNDBOX,
        cx,
        cy,
        hw,
        hh,
        rot,
        Vec2::new(0.0, 0.0),
        Vec2::new(0.0, 0.0),
        radius.min(hw).min(hh),
        0.0,
        col,
        alpha,
        px,
    );
    // 四个角是「相对中心的偏移」绕中心旋转，再平移到中心——不能把绝对坐标拿去绕原点转。
    let (a, b) = (hw + m, hh + m);
    let corner = |dx: f32, dy: f32| Vec2::new(cx, cy) + Vec2::new(dx, dy).rotated(t.cosr, t.sinr);
    quad(
        verts,
        t,
        [corner(-a, -b), corner(-a, b), corner(a, b), corner(a, -b)],
    );
}

/// 锥形胶囊：两端半径可以不同，用来画四肢、树枝、雪铲臂。
pub fn capsule(
    verts: &mut Vec<Vertex>,
    a: Vec2,
    b: Vec2,
    r0: f32,
    r1: f32,
    col: Color,
    alpha: f32,
    px: f32,
) {
    let m = margin(px);
    let d = b - a;
    let len = d.len().max(1e-3);
    let n = Vec2::new(-d.y / len, d.x / len);
    let rm = r0.max(r1) + m;
    let t = template(
        KIND_CAPSULE,
        0.0,
        0.0,
        0.0,
        0.0,
        0.0,
        a,
        b,
        r0,
        r1,
        col,
        alpha,
        px,
    );
    quad(verts, t, [a - n * rm, a + n * rm, b + n * rm, b - n * rm]);
}

pub fn triangle(
    verts: &mut Vec<Vertex>,
    cx: f32,
    cy: f32,
    hw: f32,
    hh: f32,
    rot: f32,
    col: Color,
    alpha: f32,
    px: f32,
) {
    let m = margin(px);
    let t = template(
        KIND_TRIANGLE,
        cx,
        cy,
        hw,
        hh,
        rot,
        Vec2::new(0.0, 0.0),
        Vec2::new(0.0, 0.0),
        0.0,
        0.0,
        col,
        alpha,
        px,
    );
    let pts = [Vec2::new(0.0, -hh), Vec2::new(-hw, hh), Vec2::new(hw, hh)]
        .map(|p| Vec2::new(cx, cy) + p.rotated(t.cosr, t.sinr));
    let min_x = pts.iter().map(|p| p.x).fold(f32::MAX, f32::min) - m;
    let max_x = pts.iter().map(|p| p.x).fold(f32::MIN, f32::max) + m;
    let min_y = pts.iter().map(|p| p.y).fold(f32::MAX, f32::min) - m;
    let max_y = pts.iter().map(|p| p.y).fold(f32::MIN, f32::max) + m;
    quad(
        verts,
        t,
        [
            Vec2::new(min_x, min_y),
            Vec2::new(min_x, max_y),
            Vec2::new(max_x, max_y),
            Vec2::new(max_x, min_y),
        ],
    );
}

/// 扇形光锥：`rot` 是轴向，`half_angle` 是半角（弧度），`len` 是长度。
pub fn cone(
    verts: &mut Vec<Vertex>,
    cx: f32,
    cy: f32,
    rot: f32,
    half_angle: f32,
    len: f32,
    col: Color,
    alpha: f32,
    px: f32,
) {
    let m = margin(px);
    let tan = half_angle.tan();
    let t = template(
        KIND_CONE,
        cx,
        cy,
        0.0,
        tan,
        rot,
        Vec2::new(0.0, 0.0),
        Vec2::new(0.0, 0.0),
        len,
        0.0,
        col,
        alpha,
        px,
    );
    let mut min_x = cx;
    let mut max_x = cx;
    let mut min_y = cy;
    let mut max_y = cy;
    for k in -2..=2 {
        let ang = rot + half_angle * (k as f32 / 2.0);
        let (sin, cos) = ang.sin_cos();
        let p = Vec2::new(cx + len * cos, cy + len * sin);
        min_x = min_x.min(p.x);
        max_x = max_x.max(p.x);
        min_y = min_y.min(p.y);
        max_y = max_y.max(p.y);
    }
    quad(
        verts,
        t,
        [
            Vec2::new(min_x - m, min_y - m),
            Vec2::new(min_x - m, max_y + m),
            Vec2::new(max_x + m, max_y + m),
            Vec2::new(max_x + m, min_y - m),
        ],
    );
}

pub fn crystal(
    verts: &mut Vec<Vertex>,
    cx: f32,
    cy: f32,
    radius: f32,
    thickness: f32,
    rot: f32,
    col: Color,
    alpha: f32,
    px: f32,
) {
    let t = template(
        KIND_CRYSTAL,
        cx,
        cy,
        radius,
        0.0,
        rot,
        Vec2::new(0.0, 0.0),
        Vec2::new(0.0, 0.0),
        thickness,
        0.0,
        col,
        alpha,
        px,
    );
    quad(verts, t, square(cx, cy, radius + margin(px)));
}

/// 柔光团：`sigma` 是高斯西格玛半径，峰值不透明度为 `alpha`。
pub fn soft(
    verts: &mut Vec<Vertex>,
    cx: f32,
    cy: f32,
    sigma: f32,
    col: Color,
    alpha: f32,
    px: f32,
) {
    let t = template(
        KIND_SOFT,
        cx,
        cy,
        sigma,
        0.0,
        0.0,
        Vec2::new(0.0, 0.0),
        Vec2::new(0.0, 0.0),
        0.0,
        0.0,
        col,
        alpha,
        px,
    );
    quad(verts, t, square(cx, cy, sigma * 2.3 + margin(px)));
}

/// 竖直渐变条带：`y_top` 到 `y_bottom`（pt）。底边总是 1 像素软边，顶边可选。
/// `kind` 用 [`KIND_FLAT`] / [`KIND_SNOW`]。覆盖率按「像素行与条带区间的重叠长度」解析计算，
/// 所以不足一个像素厚的条带会整体变淡，不会随亚像素位置闪烁。
pub fn gradient_strip(
    verts: &mut Vec<Vertex>,
    xa: f32,
    xb: f32,
    y_top: f32,
    y_bottom: f32,
    kind: f32,
    top: Color,
    top_alpha: f32,
    bottom: Color,
    bottom_alpha: f32,
    soft_top: bool,
    px: f32,
) {
    let m = 0.5 / px;
    let y0 = if soft_top { y_top - m } else { y_top };
    let y1 = y_bottom + m;
    let mk = |x: f32, y: f32, c: Color, a: f32| Vertex {
        x: x * px,
        y: y * px,
        kind,
        cx: y_top * px,
        cy: y_bottom * px,
        hx: if soft_top { 1.0 } else { 0.0 },
        r: c.r * a,
        g: c.g * a,
        b: c.b * a,
        a,
        px,
        ..Vertex::default()
    };
    let tl = mk(xa, y0, top, top_alpha);
    let tr = mk(xb, y0, top, top_alpha);
    let bl = mk(xa, y1, bottom, bottom_alpha);
    let br = mk(xb, y1, bottom, bottom_alpha);
    verts.extend_from_slice(&[tl, bl, br, tl, br, tr]);
}

/// 积雪条带：左右两端各有自己的雪面高度，顶边软边、底部贴在基准线。
pub fn snow_strip(
    verts: &mut Vec<Vertex>,
    xa: f32,
    xb: f32,
    h_a: f32,
    h_b: f32,
    base: f32,
    px: f32,
) {
    let m = 0.5 / px;
    let top_a = base - h_a;
    let top_b = base - h_b;
    let a = 0.97;
    let mk = |x: f32, y: f32, top: f32, c: Color| Vertex {
        x: x * px,
        y: y * px,
        kind: KIND_SNOW,
        cx: top * px,
        cy: base * px,
        hx: 1.0,
        r: c.r * a,
        g: c.g * a,
        b: c.b * a,
        a,
        px,
        ..Vertex::default()
    };
    let tl = mk(xa, top_a - m, top_a, Color::SNOW_TOP);
    let tr = mk(xb, top_b - m, top_b, Color::SNOW_TOP);
    let bl = mk(xa, base + m, top_a, Color::SNOW_BOTTOM);
    let br = mk(xb, base + m, top_b, Color::SNOW_BOTTOM);
    verts.extend_from_slice(&[tl, bl, br, tl, br, tr]);
}

// ---------------------------------------------------------------------------
// 片元模型：软件光栅器直接调用，Metal 着色器逐行对应。
// ---------------------------------------------------------------------------

#[inline]
fn sd_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32, r0: f32, r1: f32) -> f32 {
    let (pax, pay) = (px - ax, py - ay);
    let (bax, bay) = (bx - ax, by - ay);
    let hh = clamp(
        (pax * bax + pay * bay) / (bax * bax + bay * bay).max(1e-6),
        0.0,
        1.0,
    );
    let (dx, dy) = (pax - bax * hh, pay - bay * hh);
    (dx * dx + dy * dy).sqrt() - (r0 + (r1 - r0) * hh)
}

#[inline]
fn hash2(ix: i32, iy: i32) -> u32 {
    let h = (ix as u32).wrapping_mul(73_856_093) ^ (iy as u32).wrapping_mul(19_349_663);
    h.wrapping_mul(2_654_435_761) & 0xFFFF
}

/// 六瓣冰晶的有向距离：六条主臂 + 每条臂两侧各两组分枝。
fn sd_crystal(x: f32, y: f32, radius: f32, thickness: f32) -> f32 {
    let mut d = f32::MAX;
    for k in 0..6 {
        let ang = k as f32 * (std::f32::consts::PI / 3.0);
        let (sin, cos) = ang.sin_cos();
        let (ux, uy) = (cos, sin);
        // 主臂
        d = d.min(sd_segment(
            x,
            y,
            0.0,
            0.0,
            radius * ux,
            radius * uy,
            thickness,
            thickness * 0.35,
        ));
        // 两组分枝，相对主臂 ±58°
        for (base, blen, rot) in [(0.42, 0.21, 1.012), (0.68, 0.16, 1.012)] {
            let (bx, by) = (radius * base * ux, radius * base * uy);
            for s in [-1.0, 1.0] {
                let a2 = ang + s * rot;
                let (s2, c2) = a2.sin_cos();
                d = d.min(sd_segment(
                    x,
                    y,
                    bx,
                    by,
                    bx + radius * blen * c2,
                    by + radius * blen * s2,
                    thickness * 0.6,
                    thickness * 0.2,
                ));
            }
        }
    }
    d
}

fn sd_triangle(x: f32, y: f32, hw: f32, hh: f32) -> f32 {
    // 顶点朝上（y 向下的屏幕坐标里「上」是 -hh）。
    let pts = [(0.0, -hh), (-hw, hh), (hw, hh)];
    let mut inside = true;
    let mut d = f32::MAX;
    for i in 0..3 {
        let (ax, ay) = pts[i];
        let (bx, by) = pts[(i + 1) % 3];
        d = d.min(sd_segment(x, y, ax, ay, bx, by, 0.0, 0.0));
        let cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
        // 顶点顺序是顺时针（屏幕坐标），内部点都在每条边的同一侧。
        inside &= cross <= 0.0;
    }
    if inside {
        -d
    } else {
        d
    }
}

/// 片元着色：返回预乘 alpha 的颜色。`(sx, sy)` 是像素坐标，`time` 用于闪粉闪烁。
pub fn shade(v: &Vertex, sx: f32, sy: f32, time: f32) -> [f32; 4] {
    // 图元类型在三个顶点上相同，但插值权重之和可能差最后一位（0.99999994），
    // 直接截断会把 11 插成 10.999999 再变成 10——必须先四舍五入。
    let kind = v.kind.round() as i32;
    if kind <= 1 {
        // 条带：像素行 [sy - 0.5, sy + 0.5] 与 [顶边, 基准线] 的重叠长度。
        // 两个 clamp 分别是「像素行下沿在顶边以下的长度」和「像素行上沿在基准线以上的长度」，
        // 相加减 1 恰好是重叠长度，边在同一条像素行内（细雪）时也精确。
        let soft_top = v.hx > 0.5;
        let c_top = if soft_top {
            clamp(sy + 0.5 - v.cx, 0.0, 1.0)
        } else {
            1.0
        };
        let c_bottom = clamp(v.cy - (sy - 0.5), 0.0, 1.0);
        let cov = (c_top + c_bottom - 1.0).max(0.0);
        let (mut r, mut g, mut b, a) = (v.r, v.g, v.b, v.a);
        if kind == 1 && cov > 0.0 {
            let ix = (sx / (v.px * 3.0)).floor() as i32;
            let iy = (sy / (v.px * 3.0)).floor() as i32;
            let h = hash2(ix, iy);
            if h > 65_300 {
                let tw = 0.5 + 0.5 * (time * 2.6 + h as f32 * 0.37).sin();
                let boost = 0.85 * tw;
                let (br, bg, bb) = (
                    1.0 - v.r / v.a.max(1e-6),
                    1.0 - v.g / v.a.max(1e-6),
                    1.0 - v.b / v.a.max(1e-6),
                );
                r += br * a * boost;
                g += bg * a * boost;
                b += bb * a * boost;
            }
        }
        return [r * cov, g * cov, b * cov, a * cov];
    }
    let inv = 1.0 / v.px;
    let ptx = sx * inv;
    let pty = sy * inv;
    let qx = ptx - v.cx;
    let qy = pty - v.cy;
    let x = qx * v.cosr + qy * v.sinr;
    let y = -qx * v.sinr + qy * v.cosr;
    let cov = match kind {
        10 => {
            let d = (((x / v.hx.max(1e-3)) * (x / v.hx.max(1e-3))
                + (y / v.hy.max(1e-3)) * (y / v.hy.max(1e-3)))
            .sqrt()
                - 1.0)
                * v.hx.min(v.hy);
            clamp(0.5 - d * v.px, 0.0, 1.0)
        }
        11 => {
            let (qx2, qy2) = (x.abs() - (v.hx - v.r0), y.abs() - (v.hy - v.r0));
            let (ox, oy) = (qx2.max(0.0), qy2.max(0.0));
            let d = (ox * ox + oy * oy).sqrt() + qx2.max(qy2).min(0.0) - v.r0;
            clamp(0.5 - d * v.px, 0.0, 1.0)
        }
        12 => {
            let d = sd_segment(ptx, pty, v.ax, v.ay, v.bx, v.by, v.r0, v.r1);
            clamp(0.5 - d * v.px, 0.0, 1.0)
        }
        13 => {
            let d = sd_triangle(x, y, v.hx, v.hy);
            clamp(0.5 - d * v.px, 0.0, 1.0)
        }
        14 => {
            let len = v.r0;
            let t = v.hy;
            let norm = (1.0 + t * t).sqrt();
            let s1 = -x;
            let s2 = (y.abs() - x * t) / norm;
            let s3 = x - len;
            let d = s1.max(s2).max(s3);
            let u = clamp(x / len.max(1e-3), 0.0, 1.0);
            let fade = (1.0 - u) * (1.0 - u) * (1.0 - u).sqrt();
            clamp(0.5 - d * v.px, 0.0, 1.0) * fade
        }
        15 => {
            let d = sd_crystal(x, y, v.hx, v.r0);
            clamp(0.5 - d * v.px, 0.0, 1.0)
        }
        16 => {
            let t = (x * x + y * y).sqrt() / v.hx.max(1e-3);
            (-2.2 * t * t).exp().min(1.0)
        }
        _ => 0.0,
    };
    [v.r * cov, v.g * cov, v.b * cov, v.a * cov]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vertex_layout_is_tightly_packed_f32() {
        assert_eq!(std::mem::size_of::<Vertex>(), Vertex::SIZE);
        assert_eq!(std::mem::align_of::<Vertex>(), 4);
        assert_eq!(VERTEX_FLOATS, 20);
    }

    #[test]
    fn rotated_roundbox_stays_around_its_center() {
        let mut v = Vec::new();
        let (cx, cy) = (400.0, 300.0);
        roundbox(&mut v, cx, cy, 20.0, 6.0, 2.0, 0.7, Color::WHITE, 1.0, 1.0);
        // 四个角的偏移长度都应等于半对角线，而不是到原点的距离。
        let r = (21.5f32 * 21.5 + 7.5 * 7.5).sqrt();
        for vt in &v {
            let d = ((vt.x - cx) * (vt.x - cx) + (vt.y - cy) * (vt.y - cy)).sqrt();
            assert!((d - r).abs() < 0.05, "corner distance {d} vs {r}");
        }
        let c = crate::raster::render(&v, 420, 320, 0.0, None);
        assert!(
            c.pixel(400, 300)[3] > 250,
            "rotated box center should be opaque"
        );
    }

    #[test]
    fn every_shape_emits_two_triangles() {
        let mut v = Vec::new();
        circle(&mut v, 5.0, 5.0, 3.0, Color::WHITE, 1.0, 2.0);
        roundbox(&mut v, 5.0, 5.0, 4.0, 2.0, 1.0, 0.3, Color::WHITE, 1.0, 2.0);
        capsule(
            &mut v,
            Vec2::new(0.0, 0.0),
            Vec2::new(5.0, 5.0),
            1.0,
            0.5,
            Color::WHITE,
            1.0,
            2.0,
        );
        triangle(&mut v, 5.0, 5.0, 4.0, 5.0, 0.0, Color::WHITE, 1.0, 2.0);
        cone(&mut v, 0.0, 0.0, 0.0, 0.2, 40.0, Color::WHITE, 0.5, 2.0);
        crystal(&mut v, 5.0, 5.0, 4.0, 0.5, 0.0, Color::FLAKE, 1.0, 2.0);
        soft(&mut v, 5.0, 5.0, 3.0, Color::WHITE, 0.3, 2.0);
        gradient_strip(
            &mut v,
            0.0,
            10.0,
            0.0,
            5.0,
            KIND_SNOW,
            Color::SNOW_TOP,
            1.0,
            Color::SNOW_BOTTOM,
            1.0,
            true,
            2.0,
        );
        snow_strip(&mut v, 0.0, 2.0, 3.0, 4.0, 10.0, 2.0);
        assert_eq!(v.len(), 9 * 6);
    }

    #[test]
    fn interpolated_kind_is_rounded_not_truncated() {
        // 模拟权重之和略小于 1 时的插值结果。
        let mut v = Vec::new();
        roundbox(
            &mut v,
            50.0,
            50.0,
            30.0,
            20.0,
            5.0,
            0.0,
            Color::WHITE,
            1.0,
            1.0,
        );
        let mut frag = v[0];
        frag.kind = 10.999_999;
        frag.x = 50.25;
        frag.y = 50.25;
        let center = shade(&frag, 50.25, 50.25, 0.0);
        assert!(center[3] > 0.99, "center coverage {}", center[3]);
    }

    #[test]
    fn shape_centers_are_opaque_and_outside_is_empty() {
        let mut v = Vec::new();
        circle(&mut v, 50.0, 50.0, 10.0, Color::WHITE, 1.0, 1.0);
        let center = shade(&v[0], 50.25, 50.25, 0.0);
        assert!(center[3] > 0.99);
        let outside = shade(&v[0], 70.25, 50.25, 0.0);
        assert_eq!(outside[3], 0.0);
    }

    #[test]
    fn edge_pixels_are_half_covered() {
        let mut v = Vec::new();
        circle(&mut v, 50.5, 50.5, 10.0, Color::WHITE, 1.0, 1.0);
        // 圆右边沿在 x = 60.5，采样点 60.5 正好压线 → 覆盖率约 0.5。
        let edge = shade(&v[0], 60.5, 50.5, 0.0);
        assert!((edge[3] - 0.5).abs() < 0.02, "edge coverage {}", edge[3]);
    }

    #[test]
    fn strip_top_edge_is_antialiased_and_fades_when_thin() {
        // 顶边落在像素行中间（y = 14.75）：这一行覆盖 1/4，上一行没有，再往下不透明。
        let mut v = Vec::new();
        snow_strip(&mut v, 0.0, 10.0, 6.0, 6.0, 20.75, 1.0);
        let c = crate::raster::render(&v, 12, 24, 0.0, None);
        assert_eq!(c.pixel(5, 13)[3], 0);
        // 顶边行：覆盖率 0.25；底边行：覆盖率 0.75。
        assert!(
            (c.pixel(5, 14)[3] as i32 - 61).abs() <= 6,
            "top row alpha {}",
            c.pixel(5, 14)[3]
        );
        assert!(c.pixel(5, 15)[3] > 245);
        assert!(c.pixel(5, 19)[3] > 245);
        assert!(
            (c.pixel(5, 20)[3] as i32 - 186).abs() <= 6,
            "base row alpha {}",
            c.pixel(5, 20)[3]
        );
        assert_eq!(c.pixel(5, 21)[3], 0);
        // 细得不足一个像素的雪整体变淡（覆盖率 = 厚度），与亚像素位置无关。
        let mut hairline = Vec::new();
        snow_strip(&mut hairline, 0.0, 10.0, 0.3, 0.3, 20.5, 1.0);
        let h = crate::raster::render(&hairline, 12, 24, 0.0, None);
        let faint = h.pixel(5, 20)[3];
        assert!((faint as i32 - 73).abs() <= 10, "hairline alpha {faint}");
        let mut shifted = Vec::new();
        snow_strip(&mut shifted, 0.0, 10.0, 0.3, 0.3, 20.8, 1.0);
        let sh = crate::raster::render(&shifted, 12, 24, 0.0, None);
        assert!(
            (sh.pixel(5, 20)[3] as i32 - faint as i32).abs() <= 12,
            "sub-pixel shift changed brightness {} vs {faint}",
            sh.pixel(5, 20)[3]
        );
    }

    #[test]
    fn crystal_center_is_solid_arm_tip_is_empty() {
        let mut v = Vec::new();
        crystal(&mut v, 50.0, 50.0, 6.0, 0.5, 0.0, Color::FLAKE, 1.0, 1.0);
        // 采样点落在主臂轴线上。
        assert!(shade(&v[0], 50.25, 50.0, 0.0)[3] > 0.9);
        // 两条臂之间（30° 方向、半径 5pt 处）应该是空的。
        let ang = std::f32::consts::PI / 6.0;
        let gap = shade(&v[0], 50.25 + 5.0 * ang.cos(), 50.25 + 5.0 * ang.sin(), 0.0);
        assert_eq!(gap[3], 0.0);
    }

    #[test]
    fn cone_fades_along_its_length() {
        let mut v = Vec::new();
        cone(&mut v, 0.0, 50.0, 0.0, 0.2, 100.0, Color::WHITE, 1.0, 1.0);
        let near = shade(&v[0], 20.25, 50.25, 0.0);
        let far = shade(&v[0], 90.25, 50.25, 0.0);
        assert!(near[3] > far[3]);
        assert!(far[3] > 0.0);
        let past = shade(&v[0], 110.25, 50.25, 0.0);
        assert_eq!(past[3], 0.0);
    }
}
