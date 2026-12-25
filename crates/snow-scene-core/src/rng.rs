//! 确定性伪随机数发生器（SplitMix64）。
//!
//! 模拟里的每一次随机都必须经过这里：同一个种子 + 同一串输入 = 逐位相同的快照。
//! 这样测试可以回放任意场景，快照金图也能在所有平台上复现。

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rng {
    state: u64,
}

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    /// 内部状态字，供确定性校验使用。
    pub fn state(&self) -> u64 {
        self.state
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// `[0, 1)` 内的 f32，取高 24 位保证分辨率与 f32 尾数一致。
    #[inline]
    pub fn f32(&mut self) -> f32 {
        (self.next_u64() >> 40) as f32 * (1.0 / 16_777_216.0)
    }

    /// `[lo, hi)` 内的均匀 f32。
    #[inline]
    pub fn range(&mut self, lo: f32, hi: f32) -> f32 {
        lo + (hi - lo) * self.f32()
    }

    /// `[0, n)` 内的整数。
    #[inline]
    pub fn int(&mut self, n: usize) -> usize {
        if n == 0 {
            0
        } else {
            (self.next_u64() % n as u64) as usize
        }
    }

    /// 以概率 `p` 返回 true。
    #[inline]
    pub fn chance(&mut self, p: f32) -> bool {
        self.f32() < p
    }

    /// `-1.0` 或 `1.0`。
    #[inline]
    pub fn sign(&mut self) -> f32 {
        if self.chance(0.5) {
            -1.0
        } else {
            1.0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_seed_same_sequence() {
        let mut a = Rng::new(42);
        let mut b = Rng::new(42);
        for _ in 0..1000 {
            assert_eq!(a.next_u64(), b.next_u64());
        }
    }

    #[test]
    fn different_seeds_diverge() {
        assert_ne!(Rng::new(1).next_u64(), Rng::new(2).next_u64());
    }

    #[test]
    fn f32_stays_in_unit_interval() {
        let mut rng = Rng::new(7);
        let mut seen_lo = false;
        let mut seen_hi = false;
        for _ in 0..100_000 {
            let v = rng.f32();
            assert!((0.0..1.0).contains(&v));
            seen_lo |= v < 0.01;
            seen_hi |= v > 0.99;
        }
        assert!(seen_lo && seen_hi);
    }

    #[test]
    fn int_respects_bound() {
        let mut rng = Rng::new(9);
        for _ in 0..10_000 {
            assert!(rng.int(5) < 5);
        }
        assert_eq!(rng.int(0), 0);
    }

    /// 粗略的均匀性检查：把 `[0,1)` 分 16 桶，每桶占比都应在 1/16 附近。
    #[test]
    fn distribution_is_roughly_uniform() {
        let mut rng = Rng::new(123);
        let mut buckets = [0u64; 16];
        let n = 160_000;
        for _ in 0..n {
            buckets[(rng.f32() * 16.0) as usize] += 1;
        }
        for b in buckets {
            let share = b as f64 / n as f64;
            assert!((share - 1.0 / 16.0).abs() < 0.01, "share {share}");
        }
    }
}
