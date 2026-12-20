//! Screenshot pixels to global display points and back. Port of
//! `freefall/act/mapping.py`; `tests/parity.rs` checks it against
//! Python on every mapping the suite used.
//!
//! The model sees a downscaled screenshot of one display (W x H pixels).
//! Input events want global points: origin at the main display's top-left,
//! Y down, other displays offset by their origin (which can be negative).

/// One frame's mapping (`Mapping` in mapping.py).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Mapping {
    pub shot_w: i64,
    pub shot_h: i64,
    pub origin_x: f64,
    pub origin_y: f64,
    pub width_pt: f64,
    pub height_pt: f64,
    pub display_id: i64,
}

/// Python's `round(x, 1)`: the decimal with one digit nearest to the exact
/// value of `x`, ties to even, as a float. Rust's formatting rounds the same
/// way, and parsing gives the nearest float.
pub fn round1(x: f64) -> f64 {
    format!("{x:.1}").parse().unwrap_or(x)
}

impl Mapping {
    /// `Mapping.for_frame` for a frame without display geometry: the
    /// screenshot is the display, one point per pixel, at the origin.
    pub fn for_size(width: i64, height: i64) -> Mapping {
        Mapping {
            shot_w: width,
            shot_h: height,
            origin_x: 0.0,
            origin_y: 0.0,
            width_pt: width as f64,
            height_pt: height as f64,
            display_id: 0,
        }
    }

    /// `to_global`: the centre of screenshot pixel (x, y), clamped to the
    /// screenshot, in global points rounded to 0.1.
    pub fn to_global(&self, x: f64, y: f64) -> (f64, f64) {
        let x = x.max(0.0).min((self.shot_w - 1) as f64);
        let y = y.max(0.0).min((self.shot_h - 1) as f64);
        let gx = self.origin_x + (x + 0.5) * self.width_pt / self.shot_w as f64;
        let gy = self.origin_y + (y + 0.5) * self.height_pt / self.shot_h as f64;
        (round1(gx), round1(gy))
    }

    /// `to_shot`: a global point to a screenshot pixel, or None when it is
    /// not on this display.
    pub fn to_shot(&self, gx: f64, gy: f64) -> Option<(i64, i64)> {
        let (lx, ly) = (gx - self.origin_x, gy - self.origin_y);
        if !(0.0 <= lx && lx < self.width_pt && 0.0 <= ly && ly < self.height_pt) {
            return None;
        }
        // Python's int() truncates toward zero; both values are >= 0 here.
        Some((
            (lx * self.shot_w as f64 / self.width_pt) as i64,
            (ly * self.shot_h as f64 / self.height_pt) as i64,
        ))
    }

    /// `scale_delta`: a distance in screenshot pixels in points.
    pub fn scale_delta(&self, dx: f64, dy: f64) -> (f64, f64) {
        (
            dx * self.width_pt / self.shot_w as f64,
            dy * self.height_pt / self.shot_h as f64,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round1_is_pythons_round() {
        // Python: round(0.25, 1) == 0.2, round(0.35, 1) == 0.3 (0.35 is
        // just below .35), round(2.675, 1) == 2.7, round(-0.04, 1) == -0.0.
        assert_eq!(round1(0.25), 0.2);
        assert_eq!(round1(0.35), 0.3);
        assert_eq!(round1(2.675), 2.7);
        assert!(round1(-0.04) == 0.0 && round1(-0.04).is_sign_negative());
    }

    #[test]
    fn a_retina_secondary_display() {
        let m = Mapping {
            shot_w: 1440,
            shot_h: 900,
            origin_x: -1440.0,
            origin_y: 0.0,
            width_pt: 1440.0,
            height_pt: 900.0,
            display_id: 2,
        };
        assert_eq!(m.to_global(0.0, 0.0), (-1439.5, 0.5));
        assert_eq!(m.to_global(5000.0, -3.0), (-0.5, 0.5));
        assert_eq!(m.to_shot(-1439.5, 0.5), Some((0, 0)));
        assert_eq!(m.to_shot(10.0, 0.5), None);
    }
}
