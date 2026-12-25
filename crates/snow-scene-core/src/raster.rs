//! 软件参考光栅器：解释与 Metal 完全相同的顶点缓冲。
//!
//! 它慢，但确定、可移植、不依赖 GPU——金图测试、跨平台 CI 和「GPU 结果是否正确」的
//! 对照组都靠它。片元模型直接复用 [`crate::frame::shade`]。

use crate::frame::{shade, Vertex};

/// 直通 alpha 的 RGBA8 画布。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Canvas {
    pub w: usize,
    pub h: usize,
    pub rgba: Vec<u8>,
}

impl Canvas {
    pub fn new(w: usize, h: usize, fill: [u8; 4]) -> Self {
        let mut rgba = Vec::with_capacity(w * h * 4);
        for _ in 0..w * h {
            rgba.extend_from_slice(&fill);
        }
        Canvas { w, h, rgba }
    }

    /// 读取一个像素（直通 alpha）。越界返回全透明。
    pub fn pixel(&self, x: usize, y: usize) -> [u8; 4] {
        if x >= self.w || y >= self.h {
            return [0, 0, 0, 0];
        }
        let i = (y * self.w + x) * 4;
        [
            self.rgba[i],
            self.rgba[i + 1],
            self.rgba[i + 2],
            self.rgba[i + 3],
        ]
    }

    /// 指定矩形内「亮度 × 不透明度」的平均值，0..=1。雪越白越多越接近 1。
    pub fn mean_brightness(&self, x0: usize, y0: usize, x1: usize, y1: usize) -> f32 {
        let (x1, y1) = (x1.min(self.w), y1.min(self.h));
        let (mut sum, mut n) = (0.0f64, 0usize);
        for y in y0..y1.max(y0 + 1) {
            for x in x0..x1.max(x0 + 1) {
                let p = self.pixel(x, y);
                let a = p[3] as f64 / 255.0;
                let luma =
                    (0.2126 * p[0] as f64 + 0.7152 * p[1] as f64 + 0.0722 * p[2] as f64) / 255.0;
                sum += luma * a;
                n += 1;
            }
        }
        if n == 0 {
            0.0
        } else {
            (sum / n as f64) as f32
        }
    }

    /// 不透明像素的数量。
    pub fn opaque_pixels(&self) -> usize {
        self.rgba
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[3] > 128)
            .count()
    }
}

#[inline]
fn edge(ax: f32, ay: f32, bx: f32, by: f32, px: f32, py: f32) -> f32 {
    (bx - ax) * (py - ay) - (by - ay) * (px - ax)
}

/// 顶点缓冲 -> 画布。`background` 是可选的直通 alpha 底色；`time` 传给闪粉闪烁。
pub fn render(
    verts: &[Vertex],
    w: usize,
    h: usize,
    time: f32,
    background: Option<[u8; 4]>,
) -> Canvas {
    let mut dst = vec![[0.0f32; 4]; w * h];
    if let Some(bg) = background {
        let a = bg[3] as f32 / 255.0;
        for px in dst.iter_mut() {
            *px = [
                bg[0] as f32 / 255.0 * a,
                bg[1] as f32 / 255.0 * a,
                bg[2] as f32 / 255.0 * a,
                a,
            ];
        }
    }
    let tris = verts.len() / 3 * 3;
    for t in (0..tris).step_by(3) {
        raster_tri(
            &mut dst,
            w,
            h,
            &verts[t],
            &verts[t + 1],
            &verts[t + 2],
            time,
        );
    }
    let mut rgba = Vec::with_capacity(w * h * 4);
    for px in dst {
        let a = px[3].clamp(0.0, 1.0);
        let to_u8 = |v: f32| (v.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        if a > 1e-5 {
            rgba.extend_from_slice(&[
                to_u8(px[0] / a),
                to_u8(px[1] / a),
                to_u8(px[2] / a),
                to_u8(a),
            ]);
        } else {
            rgba.extend_from_slice(&[0, 0, 0, 0]);
        }
    }
    Canvas { w, h, rgba }
}

fn raster_tri(
    dst: &mut [[f32; 4]],
    w: usize,
    h: usize,
    a: &Vertex,
    b: &Vertex,
    c: &Vertex,
    time: f32,
) {
    let area = edge(a.x, a.y, b.x, b.y, c.x, c.y);
    if area.abs() < 1e-9 || !area.is_finite() {
        return;
    }
    let min_x = a.x.min(b.x).min(c.x);
    let max_x = a.x.max(b.x).max(c.x);
    let min_y = a.y.min(b.y).min(c.y);
    let max_y = a.y.max(b.y).max(c.y);
    // 采样点带一个极小的偏移，避免恰好压在共享边上时被两个三角形同时覆盖。
    let (ex, ey) = (1e-4f32, 3e-4f32);
    let x0 = ((min_x - 0.5 - ex).ceil() as i64).clamp(0, w as i64 - 1);
    let x1 = ((max_x - 0.5 - ex).floor() as i64).clamp(0, w as i64 - 1);
    let y0 = ((min_y - 0.5 - ey).ceil() as i64).clamp(0, h as i64 - 1);
    let y1 = ((max_y - 0.5 - ey).floor() as i64).clamp(0, h as i64 - 1);
    if x0 > x1 || y0 > y1 {
        return;
    }
    let inv = 1.0 / area;
    for py in y0..=y1 {
        let sy = py as f32 + 0.5 + ey;
        for px in x0..=x1 {
            let sx = px as f32 + 0.5 + ex;
            let wa = edge(b.x, b.y, c.x, c.y, sx, sy) * inv;
            let wb = edge(c.x, c.y, a.x, a.y, sx, sy) * inv;
            let wc = 1.0 - wa - wb;
            if wa < 0.0 || wb < 0.0 || wc < 0.0 {
                continue;
            }
            let lerp3 = |get: fn(&Vertex) -> f32| get(a) * wa + get(b) * wb + get(c) * wc;
            let frag = Vertex {
                x: sx,
                y: sy,
                kind: lerp3(|v| v.kind),
                cx: lerp3(|v| v.cx),
                cy: lerp3(|v| v.cy),
                hx: lerp3(|v| v.hx),
                hy: lerp3(|v| v.hy),
                ax: lerp3(|v| v.ax),
                ay: lerp3(|v| v.ay),
                bx: lerp3(|v| v.bx),
                by: lerp3(|v| v.by),
                r0: lerp3(|v| v.r0),
                r1: lerp3(|v| v.r1),
                cosr: lerp3(|v| v.cosr),
                sinr: lerp3(|v| v.sinr),
                r: lerp3(|v| v.r),
                g: lerp3(|v| v.g),
                b: lerp3(|v| v.b),
                a: lerp3(|v| v.a),
                px: lerp3(|v| v.px),
            };
            let src = shade(&frag, sx, sy, time);
            let d = &mut dst[py as usize * w + px as usize];
            // 预乘 alpha 的 over 合成。
            let keep = 1.0 - src[3];
            d[0] = src[0] + d[0] * keep;
            d[1] = src[1] + d[1] * keep;
            d[2] = src[2] + d[2] * keep;
            d[3] = src[3] + d[3] * keep;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{circle, Color};

    #[test]
    fn renders_an_opaque_disc() {
        let mut v = Vec::new();
        circle(&mut v, 20.0, 20.0, 10.0, Color::WHITE, 1.0, 1.0);
        let c = render(&v, 40, 40, 0.0, None);
        assert_eq!(c.pixel(20, 20), [255, 255, 255, 255]);
        assert_eq!(c.pixel(2, 2), [0, 0, 0, 0]);
        let expected = (std::f32::consts::PI * 100.0) as usize;
        let n = c.opaque_pixels();
        assert!(
            n > expected - 40 && n < expected + 40,
            "opaque {n} vs {expected}"
        );
    }

    #[test]
    fn overlapping_shapes_compose() {
        let mut v = Vec::new();
        circle(
            &mut v,
            20.0,
            20.0,
            10.0,
            Color::new(1.0, 0.0, 0.0),
            0.5,
            1.0,
        );
        circle(
            &mut v,
            20.0,
            20.0,
            10.0,
            Color::new(0.0, 0.0, 1.0),
            0.5,
            1.0,
        );
        let c = render(&v, 40, 40, 0.0, None);
        let p = c.pixel(20, 20);
        assert!((p[3] as i32 - 191).abs() <= 1, "alpha {p:?}");
        // 红 0.5 之上叠蓝 0.5：红剩 0.25，蓝 0.5，直通后红 ≈ 0.25/0.75*255。
        assert!((p[0] as i32 - 85).abs() <= 2, "pixel {p:?}");
        assert!(p[2] >= 170, "pixel {p:?}");
    }

    #[test]
    fn background_shows_through() {
        let mut v = Vec::new();
        circle(&mut v, 20.0, 20.0, 5.0, Color::WHITE, 1.0, 1.0);
        let c = render(&v, 40, 40, 0.0, Some([10, 20, 30, 255]));
        assert_eq!(c.pixel(35, 35), [10, 20, 30, 255]);
        assert_eq!(c.pixel(20, 20), [255, 255, 255, 255]);
    }
}
