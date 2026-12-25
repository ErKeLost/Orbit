//! 基础几何类型。坐标单位是逻辑点（pt），原点在左上，y 轴向下。

use std::ops::{Add, Mul, Sub};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C)]
pub struct Vec2 {
    pub x: f32,
    pub y: f32,
}

impl Vec2 {
    #[inline]
    pub const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }

    /// 到原点的距离。
    #[inline]
    pub fn len(self) -> f32 {
        self.x.hypot(self.y)
    }

    /// 顺时针旋转（屏幕坐标 y 向下时的视觉方向），`cos`/`sin` 是旋转角的三角函数值。
    #[inline]
    pub fn rotated(self, cos: f32, sin: f32) -> Self {
        Self::new(self.x * cos - self.y * sin, self.x * sin + self.y * cos)
    }
}

impl Add for Vec2 {
    type Output = Self;
    #[inline]
    fn add(self, rhs: Self) -> Self {
        Self::new(self.x + rhs.x, self.y + rhs.y)
    }
}

impl Sub for Vec2 {
    type Output = Self;
    #[inline]
    fn sub(self, rhs: Self) -> Self {
        Self::new(self.x - rhs.x, self.y - rhs.y)
    }
}

impl Mul<f32> for Vec2 {
    type Output = Self;
    #[inline]
    fn mul(self, rhs: f32) -> Self {
        Self::new(self.x * rhs, self.y * rhs)
    }
}

/// 轴对齐矩形：左上角 `(x, y)` 加宽高。
#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Rect {
    #[inline]
    pub const fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self { x, y, w, h }
    }

    /// 右边缘（不含）。
    #[inline]
    pub fn right(self) -> f32 {
        self.x + self.w
    }

    /// 下边缘（不含）。
    #[inline]
    pub fn bottom(self) -> f32 {
        self.y + self.h
    }

    /// 宽高都为正才算有效。
    #[inline]
    pub fn is_valid(self) -> bool {
        self.w > 0.0 && self.h > 0.0
    }

    #[inline]
    pub fn contains(self, px: f32, py: f32) -> bool {
        px >= self.x && px < self.right() && py >= self.y && py < self.bottom()
    }

    #[inline]
    pub fn intersects(self, other: &Rect) -> bool {
        self.x < other.right()
            && self.right() > other.x
            && self.y < other.bottom()
            && self.bottom() > other.y
    }

    #[inline]
    pub fn union(self, other: &Rect) -> Rect {
        let x = self.x.min(other.x);
        let y = self.y.min(other.y);
        Rect::new(
            x,
            y,
            self.right().max(other.right()) - x,
            self.bottom().max(other.bottom()) - y,
        )
    }

    /// 裁剪到 `clip` 内；不相交时返回无效矩形。
    #[inline]
    pub fn clipped_to(self, clip: &Rect) -> Rect {
        let x = self.x.max(clip.x);
        let y = self.y.max(clip.y);
        let r = self.right().min(clip.right());
        let b = self.bottom().min(clip.bottom());
        if r > x && b > y {
            Rect::new(x, y, r - x, b - y)
        } else {
            Rect::new(x, y, 0.0, 0.0)
        }
    }
}

#[inline]
pub fn clamp(v: f32, lo: f32, hi: f32) -> f32 {
    if v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        v
    }
}

#[inline]
pub fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// Hermite 平滑阶跃，`e0 > e1` 时等价于反向。
#[inline]
pub fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// 符号：负数 -1、零 0、正数 1。
#[inline]
pub fn sign(v: f32) -> f32 {
    if v > 0.0 {
        1.0
    } else if v < 0.0 {
        -1.0
    } else {
        0.0
    }
}

#[inline]
pub fn remap_clamp(v: f32, in0: f32, in1: f32, out0: f32, out1: f32) -> f32 {
    lerp(out0, out1, clamp((v - in0) / (in1 - in0), 0.0, 1.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rect_basics() {
        let a = Rect::new(0.0, 0.0, 10.0, 10.0);
        let b = Rect::new(5.0, 5.0, 10.0, 10.0);
        assert!(a.intersects(&b));
        assert!(a.contains(9.9, 9.9));
        assert!(!a.contains(10.0, 5.0));
        assert_eq!(a.clipped_to(&b), Rect::new(5.0, 5.0, 5.0, 5.0));
        assert!(!Rect::new(20.0, 20.0, 1.0, 1.0).clipped_to(&a).is_valid());
    }

    #[test]
    fn rotation_is_length_preserving() {
        let v = Vec2::new(3.0, 4.0);
        let (sin, cos) = 0.7f32.sin_cos();
        assert!((v.rotated(cos, sin).len() - 5.0).abs() < 1e-4);
    }

    #[test]
    fn smoothstep_edges() {
        assert_eq!(smoothstep(0.0, 1.0, -1.0), 0.0);
        assert_eq!(smoothstep(0.0, 1.0, 2.0), 1.0);
        assert!((smoothstep(0.0, 1.0, 0.5) - 0.5).abs() < 1e-6);
    }
}
