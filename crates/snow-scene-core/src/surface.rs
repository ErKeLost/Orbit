//! 积雪表面：一维列高场。
//!
//! 地面和每个窗口的顶边各是一条 [`Surface`]。雪在这里以「每列高度」记账，
//! 所有操作都遵守面积守恒——搬走多少、掉落多少、融化多少都有返回值，方便测试核对。

use crate::geom::{clamp, Rect};
use crate::ledge::Ledge;
use crate::math;
use crate::rng::Rng;

/// 每列宽度（pt）。2pt 兼顾雪帽轮廓的平滑度和每帧松弛的开销。
pub const COL_W: f32 = 2.0;
/// 落地时摊到相邻列的权重。
pub const KERNEL: [f32; 5] = [0.0625, 0.25, 0.375, 0.25, 0.0625];
/// 休止角：相邻列高差超过 `REPOSE_SLOPE * COL_W` 就会往低处流。
pub const REPOSE_SLOPE: f32 = 0.8;
/// 鼠标划开的列保持多久不被雪重新填平（秒）。
pub const HOLD_SECS: f32 = 2.5;
/// 每步最多做几遍松弛。
const RELAX_SWEEPS: usize = 4;
/// 窗沿两端在这个长度（pt）内厚度逐渐收到 0，形成圆头。
const TAPER: f32 = 14.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SurfaceKind {
    Ground,
    Window,
}

#[derive(Clone, Debug)]
pub struct Surface {
    pub id: u64,
    pub kind: SurfaceKind,
    /// 左边缘（显示器局部坐标，pt）。
    pub x0: f32,
    /// 列原点相对 `x0` 的亚列偏移（pt），范围 (-COL_W, COL_W)。
    /// 窗口从左侧改宽时雪在屏幕上原地不动，于是相对窗口平移；不足一列的部分记在这里，
    /// 攒够一列才整体挪一列——避免每次事件都重采样把雪磨掉。
    pub off: f32,
    /// 基准线：窗口顶边或地面线。
    pub y: f32,
    pub width: f32,
    /// 前后顺序，越小越靠前。
    pub z: u32,
    pub h: Vec<f32>,
    /// 这一列是否露在外面（没被更靠前的窗口挡住）。
    pub vis: Vec<bool>,
    /// 每列最大厚度。
    pub cap: Vec<f32>,
    pub depth: f32,
    /// 厚度起伏的相位，让每条表面的轮廓都不一样。
    pub phase: f32,
    /// 被鼠标划开的列保持到这个时刻为止，期间松弛不会让它塌回去（时间单位：秒）。
    pub held_until: Vec<f32>,
    pub ledge: Ledge,
    /// 从两端松落、还没变成雪块的面积（pt²）。攒够一小团再掉，避免每步都生成粒子。
    pub loose: f32,
    /// 宿主标记的主角窗口（通常是 Orbit 自己的主窗口）。
    pub hero: bool,
}

impl Surface {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        id: u64,
        kind: SurfaceKind,
        x0: f32,
        y: f32,
        width: f32,
        depth: f32,
        z: u32,
        phase: f32,
        t: f32,
    ) -> Self {
        let cols = cols_for(width);
        let mut s = Surface {
            id,
            kind,
            x0,
            off: 0.0,
            y,
            width,
            z,
            h: vec![0.0; cols],
            vis: vec![true; cols],
            cap: vec![0.0; cols],
            depth,
            phase,
            held_until: vec![0.0; cols],
            ledge: Ledge::new(x0, y, t),
            loose: 0.0,
            hero: false,
        };
        s.recompute_capacity();
        s
    }

    #[inline]
    pub fn cols(&self) -> usize {
        self.h.len()
    }

    /// 第 `i` 列中心的 x。
    #[inline]
    pub fn col_center(&self, i: usize) -> f32 {
        self.x0 + self.off + (i as f32 + 0.5) * COL_W
    }

    /// `x` 落在哪一列；超出范围返回 `None`。
    #[inline]
    pub fn col_of(&self, x: f32) -> Option<usize> {
        let rel = x - self.x0 - self.off;
        if rel < 0.0 || rel >= self.cols() as f32 * COL_W {
            return None;
        }
        Some((rel / COL_W) as usize)
    }

    /// 雪面顶部的 y（越小越高）。不可见的列当作没有雪。
    #[inline]
    pub fn top_y(&self, x: f32) -> Option<f32> {
        let i = self.col_of(x)?;
        let h = if self.vis[i] { self.h[i] } else { 0.0 };
        Some(self.y - h)
    }

    /// 峰值厚度（只算可见列）。
    pub fn peak(&self) -> f32 {
        let mut peak = 0.0f32;
        for i in 0..self.cols() {
            if self.vis[i] {
                peak = peak.max(self.h[i]);
            }
        }
        peak
    }

    /// 可见列的平均厚度（pt）。
    pub fn mean_depth(&self) -> f32 {
        let mut sum = 0.0;
        let mut n = 0usize;
        for i in 0..self.cols() {
            if self.vis[i] {
                sum += self.h[i];
                n += 1;
            }
        }
        if n == 0 {
            0.0
        } else {
            sum / n as f32
        }
    }

    /// 总面积（pt²）。
    pub fn area(&self) -> f32 {
        self.h.iter().sum::<f32>() * COL_W
    }

    fn recompute_capacity(&mut self) {
        let phase = self.phase;
        let (x0, width, depth) = (self.x0, self.width, self.depth);
        let window = self.kind == SurfaceKind::Window;
        for i in 0..self.cols() {
            let x = x0 + (i as f32 + 0.5) * COL_W;
            let wave = 0.92
                + 0.10 * math::sin(0.0105 * x + phase)
                + 0.06 * math::sin(0.037 * x + phase * 1.7);
            let taper = if window {
                let edge = (x - x0).min(x0 + width - x);
                let t = clamp(edge / TAPER, 0.0, 1.0);
                t * t * (3.0 - 2.0 * t)
            } else {
                1.0
            };
            self.cap[i] = (depth * wave * taper).max(0.0);
        }
    }

    /// 把雪放进第 `i` 列，返回放不下（已满或该列不可见）的面积。
    pub fn place(&mut self, i: usize, area: f32) -> f32 {
        if area <= 0.0 {
            return 0.0;
        }
        if i >= self.cols() || !self.vis[i] {
            return area;
        }
        let room = ((self.cap[i] - self.h[i]) * COL_W).max(0.0);
        let put = area.min(room);
        self.h[i] += put / COL_W;
        area - put
    }

    /// 以 `x` 为中心按五列核摊开沉积，返回放不下的面积。
    pub fn deposit(&mut self, x: f32, area: f32) -> f32 {
        let Some(c) = self.col_of(x) else {
            return area;
        };
        let mut unplaced = 0.0;
        for (k, weight) in KERNEL.iter().enumerate() {
            let i = c as isize + k as isize - 2;
            if i < 0 || i >= self.cols() as isize {
                unplaced += area * weight;
            } else {
                unplaced += self.place(i as usize, area * weight);
            }
        }
        unplaced
    }

    #[inline]
    fn held(&self, i: usize, t: f32) -> bool {
        self.held_until[i] > t
    }

    /// 休止角松弛。返回从两端滑掉的面积。
    pub fn relax(&mut self, t: f32, rate: f32) -> f32 {
        let n = self.cols();
        if n < 2 {
            return 0.0;
        }
        let lim = REPOSE_SLOPE * COL_W;
        let mut shed = 0.0;
        for sweep in 0..RELAX_SWEEPS {
            let mut moved = 0.0;
            let forward = sweep % 2 == 0;
            for k in 0..n - 1 {
                let i = if forward { k } else { n - 2 - k };
                let d = self.h[i] - self.h[i + 1];
                if !self.vis[i] || !self.vis[i + 1] {
                    continue;
                }
                if d > lim && !self.held(i, t) {
                    let m = ((d - lim) * 0.5 * rate).min(self.h[i]);
                    self.h[i] -= m;
                    self.h[i + 1] += m;
                    moved += m;
                } else if d < -lim && !self.held(i + 1, t) {
                    let m = ((-d - lim) * 0.5 * rate).min(self.h[i + 1]);
                    self.h[i + 1] -= m;
                    self.h[i] += m;
                    moved += m;
                }
            }
            // 两端之外当作高度为 0 的虚拟列，太厚的雪会从边上滑走。
            if self.kind == SurfaceKind::Window {
                for &e in &[0usize, n - 1] {
                    if !self.held(e, t) && self.h[e] > lim {
                        let m = ((self.h[e] - lim) * 0.5 * rate).min(self.h[e]);
                        self.h[e] -= m;
                        shed += m;
                    }
                }
            }
            if moved < 1e-4 {
                break;
            }
        }
        shed * COL_W
    }

    /// 融化高于保底厚度的雪，返回融掉的面积。
    pub fn melt(&mut self, dt: f32, rate: f32) -> f32 {
        let floor = if self.kind == SurfaceKind::Ground {
            self.depth * 0.18
        } else {
            self.depth * 0.25
        };
        let mut gone = 0.0;
        for i in 0..self.cols() {
            let ex = (self.h[i] - floor).max(0.0);
            if ex > 0.0 {
                let m = ((0.01 + 0.06 * ex / self.depth) * rate * dt).min(ex);
                self.h[i] -= m;
                gone += m;
            }
        }
        gone * COL_W
    }

    /// 铲掉 `[xa, xb]` 内高出 `keep` 的雪，返回铲走的面积。
    pub fn sweep(&mut self, xa: f32, xb: f32, keep: f32) -> f32 {
        let (lo, hi) = if xa <= xb { (xa, xb) } else { (xb, xa) };
        let mut removed = 0.0;
        for i in 0..self.cols() {
            let x = self.col_center(i);
            if x >= lo && x <= hi {
                let take = (self.h[i] - keep).max(0.0);
                self.h[i] -= take;
                removed += take;
            }
        }
        removed * COL_W
    }

    /// 鼠标在 `(cx, cy)` 处以半径 `radius` 划过：挖掉圆内的雪，返回（挖掉面积，挖到的列范围）。
    /// 挖过的列保持 [`HOLD_SECS`] 秒不塌回去，沟才留得住。
    pub fn carve(
        &mut self,
        cx: f32,
        cy: f32,
        radius: f32,
        swept: f32,
        t: f32,
    ) -> (f32, Option<(usize, usize)>) {
        if cy + radius < self.y - self.depth || cy - radius > self.y {
            return (0.0, None);
        }
        let mut removed = 0.0f32;
        let mut first = usize::MAX;
        let mut last = 0usize;
        for i in 0..self.cols() {
            let x = self.col_center(i);
            let dx = x - cx;
            if dx.abs() >= radius || !self.vis[i] || self.h[i] <= 0.0 {
                continue;
            }
            let reach = (radius * radius - dx * dx).sqrt();
            let top = cy - reach;
            let bottom = cy + reach;
            let snow_top = self.y - self.h[i];
            if bottom < snow_top || top > self.y {
                continue;
            }
            let cut_from = top.max(snow_top);
            let cut_to = bottom.min(self.y);
            let mut thick = cut_to - cut_from;
            if cy > snow_top {
                // 鼠标埋在雪里：只刮掉扫过的那一层。
                thick *= swept.clamp(0.0, 1.0);
            }
            let take = thick.min(self.h[i]);
            self.h[i] -= take;
            self.held_until[i] = t + HOLD_SECS;
            removed += take * COL_W;
            first = first.min(i);
            last = last.max(i);
        }
        let span = if first <= last {
            Some((first, last))
        } else {
            None
        };
        (removed, span)
    }

    /// 窗口移动或改宽后重新对齐列，返回被挤出窗口的面积（应当变成掉落的雪）。
    ///
    /// - 纯移动（宽度和右边缘都没变）：雪原样跟着窗口走，不做任何重采样。
    /// - 左边缘被拖动、右边缘基本不动：雪在屏幕上原地不动，相对窗口按整列平移，余数记进 [`Surface::off`]。
    /// - 其它（右边缘被拖动、对角缩放、跳变）：雪跟着左边缘走，列数按新宽度截断或补零。
    pub fn move_to(&mut self, new_x0: f32, new_width: f32) -> f32 {
        let (dx, dw) = (new_x0 - self.x0, new_width - self.width);
        let left_moved = dx.abs() > 0.01;
        let right_delta = dx + dw;
        let right_fixed = right_delta.abs() <= dw.abs().min(40.0) * 0.25 + 0.75;
        let mut dropped = 0.0;
        if left_moved && right_fixed && dw.abs() > 0.5 {
            self.off -= dx;
            let n = self.cols();
            while self.off <= -COL_W {
                if let Some(&h) = self.h.first() {
                    dropped += h * COL_W;
                }
                self.h.remove(0);
                self.vis.remove(0);
                self.held_until.remove(0);
                self.cap.remove(0);
                self.h.push(0.0);
                self.vis.push(true);
                self.held_until.push(0.0);
                self.cap.push(0.0);
                self.off += COL_W;
            }
            while self.off >= COL_W {
                if let Some(&h) = self.h.last() {
                    dropped += h * COL_W;
                }
                self.h.pop();
                self.vis.pop();
                self.held_until.pop();
                self.cap.pop();
                self.h.insert(0, 0.0);
                self.vis.insert(0, true);
                self.held_until.insert(0, 0.0);
                self.cap.insert(0, 0.0);
                self.off -= COL_W;
            }
            debug_assert_eq!(self.cols(), n);
        }
        self.x0 = new_x0;
        self.width = new_width;
        let new_cols = cols_for(new_width);
        while self.cols() > new_cols {
            dropped += self.h.pop().unwrap_or(0.0) * COL_W;
            self.vis.pop();
            self.held_until.pop();
            self.cap.pop();
        }
        while self.cols() < new_cols {
            self.h.push(0.0);
            self.vis.push(true);
            self.held_until.push(0.0);
            self.cap.push(0.0);
        }
        self.recompute_capacity();
        dropped
    }

    /// 用挡在前面的窗口矩形标记哪些列被遮住。
    pub fn set_blockers(&mut self, blockers: &[Rect]) {
        for v in self.vis.iter_mut() {
            *v = true;
        }
        for b in blockers {
            for i in 0..self.cols() {
                let x = self.col_center(i);
                if x >= b.x && x < b.right() {
                    self.vis[i] = false;
                }
            }
        }
    }

    /// 预填一部分雪，用于测试与场景初始化。
    pub fn prefill(&mut self, fraction: f32, rng: &mut Rng) {
        for i in 0..self.cols() {
            let bump = 0.55 + 0.9 * rng.f32();
            self.h[i] = self.cap[i] * fraction * bump;
        }
        for k in 0..12 {
            self.relax(k as f32, 0.5);
        }
    }

    /// 清空全部雪并返回清掉的面积。
    pub fn clear(&mut self) -> f32 {
        let area = self.area();
        self.h.iter_mut().for_each(|h| *h = 0.0);
        area
    }
}

/// 容纳 `width` 宽度需要多少列。
#[inline]
pub fn cols_for(width: f32) -> usize {
    if width <= 0.0 {
        1
    } else {
        ((width / COL_W).ceil() as usize).max(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ground(width: f32) -> Surface {
        Surface::new(
            0,
            SurfaceKind::Ground,
            0.0,
            100.0,
            width,
            40.0,
            u32::MAX,
            0.3,
            0.0,
        )
    }

    fn window(width: f32) -> Surface {
        Surface::new(
            7,
            SurfaceKind::Window,
            100.0,
            50.0,
            width,
            14.0,
            0,
            1.1,
            0.0,
        )
    }

    #[test]
    fn cols_match_width() {
        assert_eq!(cols_for(0.0), 1);
        assert_eq!(cols_for(2.0), 1);
        assert_eq!(cols_for(2.1), 2);
        assert_eq!(cols_for(200.0), 100);
    }

    #[test]
    fn deposit_conserves_area_until_full() {
        let mut s = ground(200.0);
        let unplaced = s.deposit(100.0, 10.0);
        assert!((unplaced - 0.0).abs() < 1e-3, "unplaced {unplaced}");
        assert!((s.area() - 10.0).abs() < 1e-3, "area {}", s.area());
    }

    #[test]
    fn deposit_beyond_capacity_is_returned() {
        let mut s = ground(40.0);
        let mut placed = 0.0;
        for _ in 0..400 {
            placed += 20.0 - s.deposit(20.0, 20.0);
        }
        assert!((placed - s.area()).abs() < 1e-2);
        assert!(s.peak() <= 40.0 * 1.09 + 1e-3, "peak {}", s.peak());
    }

    #[test]
    fn invisible_columns_refuse_snow() {
        let mut s = ground(100.0);
        s.set_blockers(&[Rect::new(0.0, 0.0, 100.0, 200.0)]);
        assert_eq!(s.deposit(50.0, 5.0), 5.0);
        assert_eq!(s.area(), 0.0);
        assert_eq!(s.top_y(50.0), Some(100.0));
    }

    #[test]
    fn relax_flattens_a_pile_and_conserves_area() {
        let mut s = ground(400.0);
        for _ in 0..200 {
            s.deposit(200.0, 2.0);
        }
        let before = s.area();
        for k in 0..600 {
            s.relax(k as f32 / 60.0, 0.3);
        }
        let after = s.area();
        assert!(
            (before - after).abs() < before * 0.03,
            "lost {} of {}",
            before - after,
            before
        );
        let slope = (s.h[100] - s.h[101]).abs();
        assert!(slope <= REPOSE_SLOPE * COL_W + 0.01, "slope {slope}");
    }

    #[test]
    fn window_snow_slides_off_the_ends() {
        let mut s = window(200.0);
        // 整条窗沿铺满到最大厚度：之后雪只能从两端滑走。
        for i in 0..s.cols() {
            s.h[i] = s.depth;
        }
        let before = s.area();
        let mut shed = 0.0;
        for k in 0..1200 {
            shed += s.relax(k as f32 / 60.0, 0.3);
        }
        assert!(shed > 0.0, "nothing slid off");
        assert!((before - shed - s.area()).abs() < before * 0.03 + 1e-2);
    }

    #[test]
    fn held_columns_do_not_flow() {
        let mut s = ground(200.0);
        for _ in 0..100 {
            s.deposit(100.0, 2.0);
        }
        let peak_before = s.peak();
        for i in 0..s.cols() {
            if s.h[i] > 0.5 {
                s.held_until[i] = 10.0;
            }
        }
        for k in 0..200 {
            s.relax(k as f32 / 60.0, 0.3);
        }
        assert!((s.peak() - peak_before).abs() < 1e-3);
        // 保持期一过，雪照常塌回去。
        for k in 0..600 {
            s.relax(10.0 + k as f32 / 60.0, 0.3);
        }
        assert!(s.peak() < peak_before - 1.0, "peak after hold {}", s.peak());
    }

    #[test]
    fn melt_keeps_a_floor() {
        let mut s = ground(100.0);
        for _ in 0..400 {
            s.deposit(50.0, 20.0);
        }
        let start = s.peak();
        assert!(start > s.depth * 0.5);
        // 10 分钟融掉一半以上，但不会融穿保底厚度。
        for _ in 0..60 * 60 * 10 {
            s.melt(1.0 / 60.0, 1.0);
        }
        let floor = s.depth * 0.18;
        let mid = s.peak();
        assert!(mid < start * 0.6, "10 min: peak {mid} (start {start})");
        for _ in 0..20 * 60 * 60 * 3 {
            s.melt(0.05, 1.0);
        }
        assert!(s.peak() <= floor + 0.05, "peak {}", s.peak());
        assert!(s.area() > 0.0);
    }

    #[test]
    fn sweep_removes_only_inside_the_blade() {
        let mut s = ground(400.0);
        for i in 0..s.cols() {
            s.h[i] = 10.0;
        }
        let removed = s.sweep(100.0, 200.0, 0.4);
        assert!(
            (removed - (50.0 * 9.6 * COL_W)).abs() < 1e-2
                || (removed - (51.0 * 9.6 * COL_W)).abs() < 1e-2,
            "removed {removed}"
        );
        assert!((s.h[10] - 10.0).abs() < 1e-6);
        assert!((s.h[75] - 0.4).abs() < 1e-6);
    }

    #[test]
    fn carve_cuts_a_trench() {
        let mut s = ground(200.0);
        for i in 0..s.cols() {
            s.h[i] = 12.0;
        }
        // 鼠标圆心在雪面之上：圆的下沿挖到 94，雪面从 88 降到 94，剩 6。
        let (removed, span) = s.carve(100.0, 84.0, 10.0, 1.0, 100.0);
        assert!(removed > 0.0);
        let (first, last) = span.expect("should touch columns");
        assert!(first <= 45 && last >= 54, "span {first}..{last}");
        assert!((s.h[50] - 6.0).abs() < 0.6, "center height {}", s.h[50]);
        assert!(s.held_until[50] >= 100.0 + HOLD_SECS);
        assert!(s.h[5] > 11.9);
        // 鼠标埋进雪里：整列被圆覆盖，雪被清空。
        let (removed, _) = s.carve(100.0, 95.0, 10.0, 1.0, 100.0);
        assert!(removed > 0.0);
        assert!(s.h[50] < 0.6, "buried center height {}", s.h[50]);
    }

    fn peak_x(s: &Surface) -> f32 {
        (0..s.cols())
            .max_by(|a, b| s.h[*a].total_cmp(&s.h[*b]))
            .map(|i| s.col_center(i))
            .unwrap()
    }

    #[test]
    fn moving_a_window_carries_its_snow_untouched() {
        let mut s = window(200.0);
        for _ in 0..100 {
            s.deposit(200.0, 3.0);
        }
        let (area, px) = (s.area(), peak_x(&s));
        let dropped = s.move_to(130.0, 200.0);
        assert_eq!(dropped, 0.0);
        assert!((s.area() - area).abs() < 1e-3);
        assert!(
            (peak_x(&s) - (px + 30.0)).abs() < COL_W,
            "peak should ride along: {px} -> {}",
            peak_x(&s)
        );
        // 一小步一小步地拖 60 次，面积一毫不差。
        for k in 0..60 {
            s.move_to(130.0 + 1.7 * (k as f32 + 1.0), 200.0);
        }
        assert!(
            (s.area() - area).abs() < 1e-3,
            "area after many small moves: {}",
            s.area()
        );
    }

    #[test]
    fn dragging_the_left_edge_keeps_snow_on_screen() {
        let mut s = window(300.0);
        for _ in 0..200 {
            s.deposit(250.0, 3.0);
        }
        let (area, px) = (s.area(), peak_x(&s));
        let mut dropped = 0.0;
        // 左边缘从 100 拖到 160，右边缘不动：分 30 步。
        for k in 1..=30 {
            let x0 = 100.0 + 2.0 * k as f32;
            dropped += s.move_to(x0, 400.0 - x0);
        }
        assert!(
            (peak_x(&s) - px).abs() < COL_W,
            "peak should stay put on screen: {px} -> {}",
            peak_x(&s)
        );
        assert!(
            (s.area() + dropped - area).abs() < area * 0.03 + 1.0,
            "area {} dropped {} of {}",
            s.area(),
            dropped,
            area
        );
        assert!(
            s.off > -COL_W && s.off < COL_W,
            "offset {} must stay sub-column",
            s.off
        );
        // 峰值附近没有被插值磨平。
        assert!(s.peak() > 8.0, "peak {}", s.peak());
    }

    #[test]
    fn dragging_the_right_edge_truncates_or_extends() {
        let mut s = window(300.0);
        for _ in 0..200 {
            s.deposit(250.0, 3.0);
        }
        let area = s.area();
        assert_eq!(s.move_to(100.0, 500.0), 0.0);
        assert_eq!(s.cols(), cols_for(500.0));
        assert!((s.area() - area).abs() < 1e-3);
        let dropped = s.move_to(100.0, 120.0);
        assert!(dropped > 0.0);
        assert_eq!(s.cols(), cols_for(120.0));
        assert!(
            (s.area() + dropped - area).abs() < 1e-2,
            "{} + {} vs {area}",
            s.area(),
            dropped
        );
    }

    #[test]
    fn prefill_respects_capacity() {
        let mut rng = Rng::new(3);
        let mut s = window(300.0);
        s.prefill(0.6, &mut rng);
        assert!(s.area() > 0.0);
        for i in 0..s.cols() {
            assert!(s.h[i] <= s.cap[i] + 1e-3, "column {i} over capacity");
        }
    }

    #[test]
    fn window_capacity_tapers_to_zero_at_the_ends() {
        let s = window(300.0);
        assert!(s.cap[0] < s.depth * 0.05, "edge capacity {}", s.cap[0]);
        assert!(s.cap[75] > s.depth * 0.6, "middle capacity {}", s.cap[75]);
    }
}
