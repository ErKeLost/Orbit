//! 确定性数学函数。
//!
//! 模拟路径只允许用这里的 `sin` / `cos` / `exp`：它们是纯 IEEE 算术（加、减、乘、除、开方、取整），
//! 不调用系统数学库。系统 `libm` 的超越函数在不同平台最后几位可能不同，哪怕只差 1e-7，
//! 经过几千步的阈值判断也会让同一颗种子在 macOS 与 Linux 上分叉。
//!
//! 渲染路径（顶点位置、抗锯齿边）继续用标准库：那里只影响边缘像素的一个灰阶，在金图容差内。

#[inline]
fn sin_poly(r: f32) -> f32 {
    // 泰勒展开到 r^11；|r| ≤ π/4 时截断误差约 7e-12。
    let r2 = r * r;
    r + r
        * (r2
            * (-1.0 / 6.0
                + r2 * (1.0 / 120.0
                    + r2 * (-1.0 / 5040.0 + r2 * (1.0 / 362_880.0 + r2 * (-1.0 / 39_916_800.0))))))
}

#[inline]
fn cos_poly(r: f32) -> f32 {
    let r2 = r * r;
    1.0 + r2
        * (-1.0 / 2.0
            + r2 * (1.0 / 24.0
                + r2 * (-1.0 / 720.0
                    + r2 * (1.0 / 40_320.0
                        + r2 * (-1.0 / 3_628_800.0 + r2 * (1.0 / 479_001_600.0))))))
}

/// 范围归约：把 `x` 折到 `[-π/4, π/4]`，返回 `(r, k)`，`x = r + k·π/2`。
///
/// π/2 拆成三段，每段只有 12 个有效位，于是 `k · 段` 在 f32 里是精确乘法（k ≤ 4095），
/// 随后的减法满足 Sterbenz 条件也是精确的——归约本身不引入舍入误差。
#[inline]
fn reduce(x: f32) -> (f32, i64) {
    const P1: f32 = 1.570_312_5;
    // π/2 − P1 截断成 2^-23 的整数倍（4058 × 2^-23，只有 12 个有效位），
    // 与 12 位以内的 k 相乘在 f32 里是精确的；剩下的零头放进 P3。
    const P2_UNITS: u64 = ((std::f64::consts::FRAC_PI_2 - P1 as f64) * 8_388_608.0) as u64;
    const P2: f32 = P2_UNITS as f32 / 8_388_608.0;
    const P3: f32 =
        (std::f64::consts::FRAC_PI_2 - P1 as f64 - P2_UNITS as f64 / 8_388_608.0) as f32;
    const INV_HALF_PI: f32 = 0.636_619_75;
    let k = (x * INV_HALF_PI).round();
    let r = ((x - k * P1) - k * P2) - k * P3;
    (r, k as i64)
}

pub fn sin(x: f32) -> f32 {
    let (r, k) = reduce(x);
    let (s, c) = (sin_poly(r), cos_poly(r));
    match k.rem_euclid(4) {
        0 => s,
        1 => c,
        2 => -s,
        _ => -c,
    }
}

pub fn cos(x: f32) -> f32 {
    let (r, k) = reduce(x);
    let (s, c) = (sin_poly(r), cos_poly(r));
    match k.rem_euclid(4) {
        0 => c,
        1 => -s,
        2 => -c,
        _ => s,
    }
}

/// `e^x`。`x < -87` 时下溢为 0。
pub fn exp(x: f32) -> f32 {
    if x < -87.0 {
        return 0.0;
    }
    const LN2_HI: f32 = 0.693_359_4;
    const LN2_LO: f32 = -2.121_944_4e-4;
    const INV_LN2: f32 = std::f32::consts::LOG2_E;
    let k = (x * INV_LN2).round();
    let r = (x - k * LN2_HI) - k * LN2_LO;
    // 泰勒展开到 r^7；|r| ≤ ln2/2 时截断误差约 3e-10。
    let p = 1.0
        + r * (1.0
            + r * (0.5
                + r * (1.0 / 6.0
                    + r * (1.0 / 24.0
                        + r * (1.0 / 120.0 + r * (1.0 / 720.0 + r * (1.0 / 5040.0)))))));
    p * (2.0f32).powi(k as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sin_matches_libm_closely() {
        let mut max_err = 0.0f32;
        let mut x = -200.0f32;
        while x < 2000.0 {
            let e = (sin(x) - x.sin()).abs();
            max_err = max_err.max(e);
            x += 0.0137;
        }
        assert!(max_err < 2e-6, "max |Δsin| = {max_err}");
    }

    #[test]
    fn cos_matches_libm_closely() {
        let mut max_err = 0.0f32;
        let mut x = -50.0f32;
        while x < 500.0 {
            max_err = max_err.max((cos(x) - x.cos()).abs());
            x += 0.0111;
        }
        assert!(max_err < 2e-6, "max |Δcos| = {max_err}");
    }

    #[test]
    fn exp_matches_libm_closely() {
        let mut max_rel = 0.0f32;
        let mut x = -80.0f32;
        while x < 20.0 {
            let (a, b) = (exp(x), x.exp());
            max_rel = max_rel.max((a - b).abs() / b);
            x += 0.0173;
        }
        assert!(max_rel < 1e-6, "max relative error = {max_rel}");
        assert_eq!(exp(-100.0), 0.0);
    }

    #[test]
    fn special_values() {
        assert_eq!(sin(0.0), 0.0);
        assert!((sin(std::f32::consts::PI / 2.0) - 1.0).abs() < 1e-6);
        assert!((cos(0.0) - 1.0).abs() < 1e-7);
        assert_eq!(exp(0.0), 1.0);
    }
}
