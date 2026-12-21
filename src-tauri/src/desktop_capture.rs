//! Native macOS ScreenCaptureKit continuous frame stream + 256x160 `FrameGate` +
//! `SecureFieldMask` password redaction + hardware ImageIO JPEG encoder + `FrameRing`.
//!
//! Modeled 1:1 on Freefall's `Capture.swift`, `FrameGate.swift`, `SecureFieldMask.swift`,
//! and `capture/ring.py`:
//! - Zero external subprocesses (no `/usr/sbin/screencapture`, no `/usr/bin/sips`).
//! - Zero temporary disk files.
//! - GPU-scaled `maxEdge = 1280` frames at up to 4 fps with 1.0 s heartbeat.
//! - Accumulating 256x160 luma grid change detector (`changed_rect` in pixels).
//! - Fail-closed password field redaction BEFORE JPEG leaves memory.
//! - Explicit multi-display geometry + own-window exclusion in `SCContentFilter`.

use serde::Serialize;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicI32, Ordering as AtomicOrdering};
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Running GUI application descriptor (for Private Single-App Capture & Background mode).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningDesktopApp {
    pub name: String,
    pub bundle_id: String,
    pub pid: i32,
}

static TARGET_APP_PID: AtomicI32 = AtomicI32::new(0);
static TARGET_APP_IDENTITY: OnceLock<Mutex<Option<crate::desktop_input::ProcessIdentity>>> =
    OnceLock::new();
static EXCLUDE_BUNDLE_IDS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

fn target_identity_lock() -> &'static Mutex<Option<crate::desktop_input::ProcessIdentity>> {
    TARGET_APP_IDENTITY.get_or_init(|| Mutex::new(None))
}

fn exclude_bundles_lock() -> &'static Mutex<Vec<String>> {
    EXCLUDE_BUNDLE_IDS.get_or_init(|| Mutex::new(Vec::new()))
}

/// Configure bundle IDs excluded from whole-screen capture (Freefall `--exclude-app`).
pub fn set_exclude_bundle_ids(bundles: Vec<String>) {
    if let Ok(mut g) = exclude_bundles_lock().lock() {
        *g = bundles
            .into_iter()
            .map(|b| b.trim().to_ascii_lowercase())
            .filter(|b| !b.is_empty())
            .collect();
    }
}

pub fn current_exclude_bundle_ids() -> Vec<String> {
    exclude_bundles_lock()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

/// Restrict screen capture to a single app's windows (private app-scoped capture,
/// Freefall `Capture.swift:227-234`), binding `ProcessIdentity` to prevent PID reuse.
pub fn set_target_app_pid(pid: Option<i32>) {
    let val = pid.filter(|&p| p > 0).unwrap_or(0);
    let prev = TARGET_APP_PID.swap(val, AtomicOrdering::AcqRel);
    let ident = (val > 0).then(|| crate::desktop_input::process_identity(val)).flatten();
    if let Ok(mut g) = target_identity_lock().lock() {
        *g = ident;
    }
    if prev != val {
        shared_ring().clear();
    }
}

pub fn current_target_app_pid() -> Option<i32> {
    let v = TARGET_APP_PID.load(AtomicOrdering::Acquire);
    (v > 0).then_some(v)
}

pub fn current_target_app_identity() -> Option<crate::desktop_input::ProcessIdentity> {
    target_identity_lock().lock().ok().and_then(|g| *g)
}

/// Wait up to `max_wait` (Freefall `frames_held_max_s = 30.0s`) for password/secure-field
/// frame hold to clear, checking `should_abort` every 80 ms.
pub fn wait_for_unheld_frame<F: Fn() -> bool>(
    max_wait: Duration,
    should_abort: F,
) -> Result<(), String> {
    let deadline = Instant::now() + max_wait;
    while let Some(reason) = shared_ring().held_reason() {
        if should_abort() {
            return Err("已停止".into());
        }
        if Instant::now() >= deadline {
            return Err(reason);
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    Ok(())
}

/// Default capture ceiling and JPEG quality matching Freefall `CaptureOptions`.
pub const MAX_EDGE_PX: u32 = 1280;
pub const DEFAULT_MAX_FPS: u32 = 4;
pub const DEFAULT_JPEG_QUALITY: f64 = 0.72;
pub const HEARTBEAT_SECS: f64 = 1.0;
pub const RING_CAPACITY: usize = 8;

/// One captured, redacted, JPEG-encoded screen frame.
#[derive(Clone, Debug)]
pub struct CapturedDesktopFrame {
    pub seq: u64,
    pub captured_at: Instant,
    pub jpeg: Vec<u8>,
    /// 256×160 luma grid (40 KB) sampled right from BGRA before JPEG encoding.
    /// Enables 0.03 ms diffing against the last frame sent to Live (Freefall `diff_box`)
    /// without re-decoding JPEG on every tick!
    pub luma_grid: Arc<[u8]>,
    pub width: u32,
    pub height: u32,
    pub display_id: u32,
    pub origin_x: f64,
    pub origin_y: f64,
    pub logical_w: f64,
    pub logical_h: f64,
    /// `[x, y, w, h]` in frame pixels when pixels changed; `None` for heartbeats.
    pub changed_rect: Option<[u32; 4]>,
    pub changed: bool,
}

impl CapturedDesktopFrame {
    /// Convert a frame-pixel coordinate `(px, py)` to Quartz global screen points
    /// using pixel-center mapping `(px + 0.5)` matching Freefall `Mapping.swift:57` & `mapping.py:36`.
    pub fn pixel_to_screen(&self, px: f64, py: f64) -> (f64, f64) {
        let sx = self.origin_x
            + ((px + 0.5) / self.width.max(1) as f64).clamp(0.0, 1.0) * self.logical_w;
        let sy = self.origin_y
            + ((py + 0.5) / self.height.max(1) as f64).clamp(0.0, 1.0) * self.logical_h;
        (sx, sy)
    }

    /// Convert a 0..1000 normalized grid coordinate to Quartz global screen points.
    #[allow(dead_code)]
    pub fn norm1000_to_screen(&self, gx: f64, gy: f64) -> (f64, f64) {
        let sx = self.origin_x + (gx / 1000.0).clamp(0.0, 1.0) * self.logical_w;
        let sy = self.origin_y + (gy / 1000.0).clamp(0.0, 1.0) * self.logical_h;
        (sx, sy)
    }
}

/// Compute scaled `(width, height)` fitting within `max_edge` without upscaling.
pub fn scaled_frame_size(pixel_w: u32, pixel_h: u32, max_edge: u32) -> (u32, u32) {
    let w = pixel_w.max(1);
    let h = pixel_h.max(1);
    let longest = w.max(h);
    if longest <= max_edge {
        return (w & !1_u32.min(w - 1), h & !1_u32.min(h - 1));
    }
    let ratio = f64::from(max_edge) / f64::from(longest);
    let sw = ((f64::from(w) * ratio).round() as u32).max(2) & !1;
    let sh = ((f64::from(h) * ratio).round() as u32).max(2) & !1;
    (sw.max(2), sh.max(2))
}

/// Dense 256x160 luma sample grid change detector (exact port of Freefall `FrameGate.swift`).
///
/// Samples one point every ~5 px on a 1280 px frame, catching even a few typed characters.
/// Keeps the baseline until a change is reported so tiny successive updates accumulate.
pub struct FrameGate {
    threshold: i32,
    last: Option<Vec<u8>>,
}

impl FrameGate {
    pub const COLS: usize = 256;
    pub const ROWS: usize = 160;
    pub const DEFAULT_THRESHOLD: i32 = 6;

    pub fn new(threshold: i32) -> Self {
        Self { threshold, last: None }
    }

    /// Sample a 256x160 luma grid directly from a 32-bit BGRA pixel buffer at cell centers.
    pub fn sample_bgra(bytes: &[u8], width: usize, height: usize, bytes_per_row: usize) -> Vec<u8> {
        let mut out = vec![0u8; Self::COLS * Self::ROWS];
        if width == 0 || height == 0 || bytes_per_row < width * 4 {
            return out;
        }
        let mut xs = [0usize; Self::COLS];
        for (c, slot) in xs.iter_mut().enumerate() {
            let px = ((c * width + width / 2) / Self::COLS).min(width - 1);
            *slot = px * 4;
        }
        for r in 0..Self::ROWS {
            let py = ((r * height + height / 2) / Self::ROWS).min(height - 1);
            let row_off = py * bytes_per_row;
            if row_off + width * 4 > bytes.len() {
                break;
            }
            let row = &bytes[row_off..row_off + width * 4];
            let dst = r * Self::COLS;
            for (c, &o) in xs.iter().enumerate() {
                let b = i32::from(row[o]);
                let g = i32::from(row[o + 1]);
                let red = i32::from(row[o + 2]);
                out[dst + c] = ((b * 29 + g * 150 + red * 77) >> 8) as u8;
            }
        }
        out
    }

    /// Feed a luma grid; returns `None` when unchanged, or `Some([x, y, w, h])` in pixels.
    pub fn feed(&mut self, grid: Vec<u8>, width: u32, height: u32) -> Option<[u32; 4]> {
        let Some(prev) = &self.last else {
            self.last = Some(grid);
            return Some([0, 0, width, height]);
        };
        if prev.len() != grid.len() {
            self.last = Some(grid);
            return Some([0, 0, width, height]);
        }
        let mut min_c = usize::MAX;
        let mut min_r = usize::MAX;
        let mut max_c: isize = -1;
        let mut max_r: isize = -1;
        for (i, (&cur, &old)) in grid.iter().zip(prev.iter()).enumerate() {
            if (i32::from(cur) - i32::from(old)).abs() > self.threshold {
                let r = i / Self::COLS;
                let c = i % Self::COLS;
                min_c = min_c.min(c);
                max_c = max_c.max(c as isize);
                min_r = min_r.min(r);
                max_r = max_r.max(r as isize);
            }
        }
        if max_c < 0 {
            return None;
        }
        self.last = Some(grid);
        let cw = f64::from(width) / Self::COLS as f64;
        let rh = f64::from(height) / Self::ROWS as f64;
        let x = (min_c as f64 * cw).floor().max(0.0) as u32;
        let y = (min_r as f64 * rh).floor().max(0.0) as u32;
        let x2 = (((max_c as usize + 1) as f64 * cw).ceil() as u32).min(width);
        let y2 = (((max_r as usize + 1) as f64 * rh).ceil() as u32).min(height);
        Some([x, y, x2.saturating_sub(x).max(1), y2.saturating_sub(y).max(1)])
    }

    /// Exact Rust port of Freefall `live/agent.py:diff_box(prev, cur)` on the 256×160 luma grid.
    /// Returns `(changed_area_fraction_0_to_1, Some([x, y, w, h]))` in frame pixels,
    /// or `(0.0, None)` when nothing changed beyond `threshold`.
    /// When `prev` is `None` (initial frame!) or sizes mismatch, always returns `(1.0, full_rect)`.
    pub fn diff_grids(
        prev: Option<&[u8]>,
        cur: &[u8],
        width: u32,
        height: u32,
        threshold: i32,
    ) -> (f64, Option<[u32; 4]>) {
        if width == 0 || height == 0 || cur.is_empty() {
            return (0.0, None);
        }
        let Some(prev) = prev else {
            return (1.0, Some([0, 0, width, height]));
        };
        if prev.len() != cur.len() || cur.len() != Self::COLS * Self::ROWS {
            return (1.0, Some([0, 0, width, height]));
        }
        let mut min_c = usize::MAX;
        let mut min_r = usize::MAX;
        let mut max_c: isize = -1;
        let mut max_r: isize = -1;
        for (i, (&c_val, &p_val)) in cur.iter().zip(prev.iter()).enumerate() {
            if (i32::from(c_val) - i32::from(p_val)).abs() > threshold {
                let r = i / Self::COLS;
                let c = i % Self::COLS;
                min_c = min_c.min(c);
                max_c = max_c.max(c as isize);
                min_r = min_r.min(r);
                max_r = max_r.max(r as isize);
            }
        }
        if max_c < 0 {
            return (0.0, None);
        }
        let box_cols = (max_c as usize + 1).saturating_sub(min_c);
        let box_rows = (max_r as usize + 1).saturating_sub(min_r);
        let frac = (box_cols * box_rows) as f64 / (Self::COLS * Self::ROWS) as f64;
        let cw = f64::from(width) / Self::COLS as f64;
        let rh = f64::from(height) / Self::ROWS as f64;
        let x = (min_c as f64 * cw).floor().max(0.0) as u32;
        let y = (min_r as f64 * rh).floor().max(0.0) as u32;
        let x2 = (((max_c as usize + 1) as f64 * cw).ceil() as u32).min(width);
        let y2 = (((max_r as usize + 1) as f64 * rh).ceil() as u32).min(height);
        (frac, Some([x, y, x2.saturating_sub(x).max(1), y2.saturating_sub(y).max(1)]))
    }

    #[allow(dead_code)]
    pub fn reset(&mut self) {
        self.last = None;
    }
}

/// Crop a `[x, y, w, h]` region from a JPEG frame with optional outward padding and upscaling
/// (powers Freefall's `inspect X Y W H` zoom and OpenAI Realtime changed-region cropping).
pub fn crop_jpeg_region(
    jpeg: &[u8],
    box_xywh: [u32; 4],
    pad: u32,
    upscale_max_edge: Option<u32>,
    quality: u8,
) -> Option<(Vec<u8>, u32, u32, [u32; 4])> {
    use image::imageops::FilterType;
    let img = image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg).ok()?;
    let iw = img.width();
    let ih = img.height();
    if iw == 0 || ih == 0 {
        return None;
    }
    let x0 = box_xywh[0].saturating_sub(pad).min(iw.saturating_sub(1));
    let y0 = box_xywh[1].saturating_sub(pad).min(ih.saturating_sub(1));
    let x1 = box_xywh[0].saturating_add(box_xywh[2]).saturating_add(pad).min(iw);
    let y1 = box_xywh[1].saturating_add(box_xywh[3]).saturating_add(pad).min(ih);
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let cw = x1 - x0;
    let ch = y1 - y0;
    let mut cropped = img.crop_imm(x0, y0, cw, ch);
    if let Some(target_edge) = upscale_max_edge {
        let longest = cw.max(ch).max(1);
        let scale = (f64::from(target_edge) / f64::from(longest)).min(4.0);
        if scale > 1.05 {
            let nw = ((f64::from(cw) * scale).round() as u32).max(1);
            let nh = ((f64::from(ch) * scale).round() as u32).max(1);
            cropped = cropped.resize(nw, nh, FilterType::Triangle);
        }
    }
    let rgb = cropped.to_rgb8();
    let out_w = rgb.width();
    let out_h = rgb.height();
    let mut out = Vec::with_capacity(32 * 1024);
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality.clamp(40, 95));
    enc.encode(rgb.as_raw(), out_w, out_h, image::ExtendedColorType::Rgb8).ok()?;
    Some((out, out_w, out_h, [x0, y0, cw, ch]))
}

/// Black out password / secure field rectangles directly in a BGRA buffer (2px outward margin).
#[allow(clippy::too_many_arguments)]
pub fn redact_bgra_rects(
    bgra: &mut [u8],
    width: usize,
    height: usize,
    bytes_per_row: usize,
    origin_x: f64,
    origin_y: f64,
    logical_w: f64,
    logical_h: f64,
    quartz_rects: &[[f64; 4]],
) {
    if quartz_rects.is_empty() || width == 0 || height == 0 || logical_w <= 0.0 || logical_h <= 0.0 {
        return;
    }
    let sx = width as f64 / logical_w;
    let sy = height as f64 / logical_h;
    for &[rx, ry, rw, rh] in quartz_rects {
        if !rx.is_finite() || !ry.is_finite() || !rw.is_finite() || !rh.is_finite() || rw <= 0.0 || rh <= 0.0 {
            continue;
        }
        let x0 = (((rx - origin_x) * sx).floor() as isize - 2).clamp(0, width as isize) as usize;
        let y0 = (((ry - origin_y) * sy).floor() as isize - 2).clamp(0, height as isize) as usize;
        let x1 = (((rx + rw - origin_x) * sx).ceil() as isize + 2).clamp(0, width as isize) as usize;
        let y1 = (((ry + rh - origin_y) * sy).ceil() as isize + 2).clamp(0, height as isize) as usize;
        if x1 <= x0 || y1 <= y0 {
            continue;
        }
        for row in y0..y1 {
            let row_start = row * bytes_per_row + x0 * 4;
            let row_end = row * bytes_per_row + x1 * 4;
            if row_end <= bgra.len() {
                for px in bgra[row_start..row_end].as_chunks_mut::<4>().0 {
                    px[0] = 0;
                    px[1] = 0;
                    px[2] = 0;
                    px[3] = 255;
                }
            }
        }
    }
}

/// Verdict from `SecureFieldMask`: either redact these Quartz rects or hold the frame completely.
#[derive(Clone, Debug, PartialEq)]
pub enum MaskVerdict {
    Mask(Vec<[f64; 4]>),
    Hold(String),
}

/// Thread-safe ring buffer of recent frames with instant async notification.
pub struct FrameRing {
    inner: Mutex<FrameRingInner>,
    notify: tokio::sync::Notify,
}

struct FrameRingInner {
    frames: VecDeque<Arc<CapturedDesktopFrame>>,
    seq: u64,
    changes: u64,
    held_reason: Option<String>,
}

impl Default for FrameRing {
    fn default() -> Self {
        Self::new()
    }
}

impl FrameRing {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(FrameRingInner {
                frames: VecDeque::with_capacity(RING_CAPACITY),
                seq: 0,
                changes: 0,
                held_reason: None,
            }),
            notify: tokio::sync::Notify::new(),
        }
    }

    pub fn push(&self, mut frame: CapturedDesktopFrame) -> Arc<CapturedDesktopFrame> {
        let arc = {
            let mut g = self.inner.lock().expect("FrameRing poisoned");
            g.seq += 1;
            frame.seq = g.seq;
            if frame.changed {
                g.changes += 1;
            }
            g.held_reason = None;
            let arc = Arc::new(frame);
            if g.frames.len() >= RING_CAPACITY {
                g.frames.pop_front();
            }
            g.frames.push_back(arc.clone());
            arc
        };
        self.notify.notify_waiters();
        arc
    }

    pub fn set_held(&self, reason: Option<String>) {
        if let Ok(mut g) = self.inner.lock() {
            g.held_reason = reason;
        }
    }

    pub fn held_reason(&self) -> Option<String> {
        self.inner.lock().ok().and_then(|g| g.held_reason.clone())
    }

    #[allow(dead_code)]
    pub fn clear(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.frames.clear();
            g.held_reason = None;
        }
    }

    pub fn newest(&self) -> Option<Arc<CapturedDesktopFrame>> {
        self.inner.lock().ok().and_then(|g| g.frames.back().cloned())
    }

    pub fn stats(&self) -> (u64, u64) {
        self.inner
            .lock()
            .map(|g| (g.seq, g.changes))
            .unwrap_or((0, 0))
    }

    /// Wait for a frame with `seq > after_seq`, up to `timeout`.
    pub async fn wait_for_seq(&self, after_seq: u64, timeout: Duration) -> Option<Arc<CapturedDesktopFrame>> {
        let deadline = Instant::now() + timeout;
        loop {
            let notified = self.notify.notified();
            if let Some(f) = self.newest() {
                if f.seq > after_seq {
                    return Some(f);
                }
            }
            let rem = deadline.checked_duration_since(Instant::now())?;
            if tokio::time::timeout(rem, notified).await.is_err() {
                return None;
            }
        }
    }

    /// Freefall `_settle` synchronization: wait for a frame captured AFTER `since`
    /// where pixels actually changed (`changes > changes_before`), up to `timeout`.
    pub async fn wait_change_after(
        &self,
        since: Instant,
        changes_before: u64,
        timeout: Duration,
    ) -> Option<Arc<CapturedDesktopFrame>> {
        let deadline = Instant::now() + timeout;
        loop {
            let notified = self.notify.notified();
            {
                let g = self.inner.lock().ok()?;
                if g.changes > changes_before {
                    if let Some(f) = g.frames.back() {
                        if f.captured_at >= since && f.changed {
                            return Some(f.clone());
                        }
                    }
                }
            }
            let rem = deadline.checked_duration_since(Instant::now())?;
            if tokio::time::timeout(rem, notified).await.is_err() {
                return None;
            }
        }
    }
}

pub fn shared_ring() -> &'static Arc<FrameRing> {
    static RING: OnceLock<Arc<FrameRing>> = OnceLock::new();
    RING.get_or_init(|| Arc::new(FrameRing::new()))
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::ffi::c_void;
    use std::sync::mpsc;

    use apple_cf::cm::CMSampleBuffer as CfSampleBuffer;
    use apple_cf::cv::CVPixelBuffer;
    use dispatch2::DispatchQueue;
    use objc2::rc::Retained;
    use objc2::runtime::{NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
    use objc2_app_kit::{
        NSApplicationActivationPolicy, NSImage, NSPasteboard, NSPasteboardTypeTIFF, NSWorkspace,
    };
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{CGDisplayBounds, CGMainDisplayID, CGPreflightScreenCaptureAccess};
    use objc2_core_media::{CMSampleBuffer, CMTime};
    use objc2_foundation::{NSArray, NSData, NSError, NSObject};
    use objc2_screen_capture_kit::{
        SCContentFilter, SCRunningApplication, SCShareableContent, SCStream, SCStreamConfiguration,
        SCStreamDelegate, SCStreamOutput, SCStreamOutputType, SCWindow,
    };

    const PIXEL_FORMAT_BGRA: u32 = u32::from_be_bytes(*b"BGRA");
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_FLOAT64_TYPE: isize = 6;
    const K_AX_VALUE_CGPOINT_TYPE: u32 = 1;
    const K_AX_VALUE_CGSIZE_TYPE: u32 = 2;
    const K_CG_BITMAP_BGRA_LITTLE: u32 = 0x2006; // kCGBitmapByteOrder32Little | kCGImageAlphaNoneSkipFirst

    type CFTypeRef = *const c_void;
    type CFMutableDataRef = *mut c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGPointC {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGSizeC {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGRectC {
        origin: CGPointC,
        size: CGSizeC,
    }

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn IsSecureEventInputEnabled() -> u8;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
        fn AXUIElementCreateSystemWide() -> CFTypeRef;
        fn AXUIElementSetMessagingTimeout(element: CFTypeRef, timeout_in_seconds: f32) -> i32;
        fn AXUIElementCopyAttributeValue(
            element: CFTypeRef,
            attribute: CFTypeRef,
            value: *mut CFTypeRef,
        ) -> i32;
        fn AXValueGetValue(value: CFTypeRef, the_type: u32, value_ptr: *mut c_void) -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: CFTypeRef);
        fn CFStringCreateWithBytes(
            alloc: CFTypeRef,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external: bool,
        ) -> CFTypeRef;
        fn CFStringGetLength(s: CFTypeRef) -> isize;
        fn CFStringGetMaximumSizeForEncoding(len: isize, encoding: u32) -> isize;
        fn CFStringGetCString(
            s: CFTypeRef,
            buf: *mut std::ffi::c_char,
            buf_size: isize,
            encoding: u32,
        ) -> bool;
        fn CFDataCreateMutable(allocator: CFTypeRef, capacity: isize) -> CFMutableDataRef;
        fn CFDataGetLength(data: CFTypeRef) -> isize;
        fn CFDataGetBytePtr(data: CFTypeRef) -> *const u8;
        fn CFNumberCreate(allocator: CFTypeRef, the_type: isize, value_ptr: *const c_void) -> CFTypeRef;
        fn CFDictionaryCreate(
            allocator: CFTypeRef,
            keys: *const CFTypeRef,
            values: *const CFTypeRef,
            num_values: isize,
            key_callbacks: CFTypeRef,
            value_callbacks: CFTypeRef,
        ) -> CFTypeRef;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGColorSpaceCreateDeviceRGB() -> CFTypeRef;
        fn CGColorSpaceRelease(cs: CFTypeRef);
        fn CGDataProviderCreateWithData(
            info: *mut c_void,
            data: *const c_void,
            size: usize,
            release_data: Option<extern "C" fn(*mut c_void, *const c_void, usize)>,
        ) -> CFTypeRef;
        fn CGDataProviderRelease(provider: CFTypeRef);
        fn CGImageCreate(
            width: usize,
            height: usize,
            bits_per_component: usize,
            bits_per_pixel: usize,
            bytes_per_row: usize,
            space: CFTypeRef,
            bitmap_info: u32,
            provider: CFTypeRef,
            decode: *const f64,
            should_interpolate: bool,
            intent: u32,
        ) -> CFTypeRef;
        fn CGImageRelease(img: CFTypeRef);
        fn CGImageGetWidth(img: CFTypeRef) -> usize;
        fn CGImageGetHeight(img: CFTypeRef) -> usize;
        fn CGDisplayCreateImage(display_id: u32) -> CFTypeRef;
        fn CGBitmapContextCreate(
            data: *mut c_void,
            width: usize,
            height: usize,
            bits_per_component: usize,
            bytes_per_row: usize,
            space: CFTypeRef,
            bitmap_info: u32,
        ) -> CFTypeRef;
        fn CGContextSetInterpolationQuality(ctx: CFTypeRef, quality: i32);
        fn CGContextDrawImage(ctx: CFTypeRef, rect: CGRectC, image: CFTypeRef);
        fn CGContextRelease(ctx: CFTypeRef);
        fn CGGetDisplaysWithPoint(
            point: CGPointC,
            max_displays: u32,
            displays: *mut u32,
            matching_count: *mut u32,
        ) -> i32;
    }

    #[link(name = "ImageIO", kind = "framework")]
    extern "C" {
        static kCGImageDestinationLossyCompressionQuality: CFTypeRef;
        fn CGImageDestinationCreateWithData(
            data: CFMutableDataRef,
            ut_type: CFTypeRef,
            count: usize,
            options: CFTypeRef,
        ) -> CFTypeRef;
        fn CGImageDestinationAddImage(dest: CFTypeRef, image: CFTypeRef, properties: CFTypeRef);
        fn CGImageDestinationFinalize(dest: CFTypeRef) -> bool;
    }

    #[link(name = "CoreVideo", kind = "framework")]
    extern "C" {
        fn CVPixelBufferLockBaseAddress(buf: *mut c_void, lock_flags: u64) -> i32;
        fn CVPixelBufferUnlockBaseAddress(buf: *mut c_void, unlock_flags: u64) -> i32;
        fn CVPixelBufferGetBaseAddress(buf: *mut c_void) -> *mut u8;
        fn CVPixelBufferGetBytesPerRow(buf: *mut c_void) -> usize;
    }

    unsafe fn make_cfstr(s: &str) -> CFTypeRef {
        CFStringCreateWithBytes(
            std::ptr::null(),
            s.as_ptr(),
            s.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
            false,
        )
    }

    unsafe fn cfstr_to_string(v: CFTypeRef) -> Option<String> {
        if v.is_null() {
            return None;
        }
        let len = CFStringGetLength(v);
        let max_sz = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
        if max_sz <= 0 || max_sz > 4096 {
            return None;
        }
        let mut buf = vec![0u8; max_sz as usize];
        if !CFStringGetCString(v, buf.as_mut_ptr().cast(), max_sz, K_CF_STRING_ENCODING_UTF8) {
            return None;
        }
        let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        Some(String::from_utf8_lossy(&buf[..end]).into_owned())
    }

    unsafe fn ax_attr(el: CFTypeRef, name: &str) -> Option<CFTypeRef> {
        let key = make_cfstr(name);
        if key.is_null() {
            return None;
        }
        let mut out: CFTypeRef = std::ptr::null();
        let err = AXUIElementCopyAttributeValue(el, key, &mut out);
        CFRelease(key);
        if err == 0 && !out.is_null() {
            Some(out)
        } else {
            None
        }
    }

    unsafe fn ax_bounds(el: CFTypeRef) -> Option<[f64; 4]> {
        let pos_ref = ax_attr(el, "AXPosition")?;
        let size_ref = ax_attr(el, "AXSize");
        let Some(size_ref) = size_ref else {
            CFRelease(pos_ref);
            return None;
        };
        let mut pt = CGPointC::default();
        let mut sz = CGSizeC::default();
        let ok_p = AXValueGetValue(pos_ref, K_AX_VALUE_CGPOINT_TYPE, (&mut pt as *mut CGPointC).cast());
        let ok_s = AXValueGetValue(size_ref, K_AX_VALUE_CGSIZE_TYPE, (&mut sz as *mut CGSizeC).cast());
        CFRelease(pos_ref);
        CFRelease(size_ref);
        if ok_p && ok_s && sz.width > 0.0 && sz.height > 0.0 {
            Some([pt.x, pt.y, sz.width, sz.height])
        } else {
            None
        }
    }

    static MANUAL_AX_LEDGER: OnceLock<Mutex<Vec<crate::desktop_input::ProcessIdentity>>> =
        OnceLock::new();
    static LAST_SECURE_RECTS: OnceLock<Mutex<(Instant, Vec<[f64; 4]>)>> = OnceLock::new();

    fn manual_ax_ledger() -> &'static Mutex<Vec<crate::desktop_input::ProcessIdentity>> {
        MANUAL_AX_LEDGER.get_or_init(|| Mutex::new(Vec::new()))
    }

    fn last_secure_rects_cache() -> &'static Mutex<(Instant, Vec<[f64; 4]>)> {
        LAST_SECURE_RECTS.get_or_init(|| Mutex::new((Instant::now() - Duration::from_secs(10), Vec::new())))
    }

    /// Return currently known secure/password field rectangles in screen points
    /// (used by `native_overlay` to refuse drawing ink over password fields, Freefall `draw_secure_field`).
    pub fn current_secure_rects() -> Vec<[f64; 4]> {
        match probe_secure_fields() {
            MaskVerdict::Mask(rects) => rects,
            MaskVerdict::Hold(_) => vec![[-1e6, -1e6, 2e6, 2e6]],
        }
    }

    /// Enable ONLY `AXManualAccessibility` (never `AXEnhancedUserInterface`) on Chromium/Electron
    /// apps with empty `AXWebArea`, recording `ProcessIdentity` so it is restored to `false` on stop.
    unsafe fn ensure_manual_accessibility(app_ref: *const c_void, pid: i32) {
        if pid <= 0 || pid == std::process::id() as i32 {
            return; // Freefall #1280: never toggle manual AX on own process
        }
        #[link(name = "ApplicationServices", kind = "framework")]
        extern "C" {
            fn AXUIElementSetAttributeValue(
                element: *const c_void,
                attribute: *const c_void,
                value: *const c_void,
            ) -> i32;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            static kCFBooleanTrue: *const c_void;
        }
        let Some(ident) = crate::desktop_input::process_identity(pid) else {
            return;
        };
        if let Ok(g) = manual_ax_ledger().lock() {
            if g.contains(&ident) {
                return;
            }
        }
        let key = make_cfstr("AXManualAccessibility");
        let rc = AXUIElementSetAttributeValue(app_ref, key, kCFBooleanTrue);
        CFRelease(key);
        if rc == 0 {
            if let Ok(mut g) = manual_ax_ledger().lock() {
                if !g.contains(&ident) {
                    g.push(ident);
                }
            }
        }
    }

    /// Restore `AXManualAccessibility = false` for every process we flipped (`ManualLedger.restore`).
    pub fn restore_manual_accessibility() {
        #[link(name = "ApplicationServices", kind = "framework")]
        extern "C" {
            fn AXUIElementCreateApplication(pid: i32) -> *const c_void;
            fn AXUIElementSetAttributeValue(
                element: *const c_void,
                attribute: *const c_void,
                value: *const c_void,
            ) -> i32;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            static kCFBooleanFalse: *const c_void;
        }
        let items = manual_ax_ledger()
            .lock()
            .map(|mut g| std::mem::take(&mut *g))
            .unwrap_or_default();
        for ident in items {
            if !crate::desktop_input::process_alive_as(ident) {
                continue;
            }
            unsafe {
                let app = AXUIElementCreateApplication(ident.pid);
                if !app.is_null() {
                    let key = make_cfstr("AXManualAccessibility");
                    let _ = AXUIElementSetAttributeValue(app, key, kCFBooleanFalse);
                    CFRelease(key);
                    CFRelease(app);
                }
            }
        }
    }

    unsafe fn ax_role_and_subrole(elem: *const c_void) -> (Option<String>, Option<String>) {
        let role = ax_attr(elem, "AXRole").and_then(|r| {
            let s = cfstr_to_string(r);
            CFRelease(r);
            s
        });
        let subrole = ax_attr(elem, "AXSubrole").and_then(|r| {
            let s = cfstr_to_string(r);
            CFRelease(r);
            s
        });
        (role, subrole)
    }

    unsafe fn is_elem_secure(elem: *const c_void) -> bool {
        let (role, subrole) = ax_role_and_subrole(elem);
        matches!(role.as_deref(), Some("AXSecureTextField"))
            || matches!(subrole.as_deref(), Some("AXSecureTextField"))
    }

    /// Walk up to 600 visible nodes (budget 90 ms) under `root` to find unfocused `AXSecureTextField`
    /// controls AND detect empty `AXWebArea` (hidden browser DOM requiring `AXManualAccessibility`).
    unsafe fn scan_window_secure_fields(
        root: *const c_void,
        app_ref: *const c_void,
        pid: i32,
        out_rects: &mut Vec<[f64; 4]>,
    ) -> Result<(), String> {
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            fn CFArrayGetCount(arr: *const c_void) -> isize;
            fn CFArrayGetValueAtIndex(arr: *const c_void, idx: isize) -> *const c_void;
            fn CFArrayGetTypeID() -> usize;
            fn CFGetTypeID(v: *const c_void) -> usize;
            fn CFRetain(v: *const c_void) -> *const c_void;
        }
        let deadline = Instant::now() + Duration::from_millis(90);
        let mut stack: Vec<(*const c_void, usize)> = vec![(CFRetain(root), 0)];
        let mut visited = 0usize;
        while let Some((node, depth)) = stack.pop() {
            visited += 1;
            if visited > 600 || Instant::now() >= deadline {
                CFRelease(node);
                break;
            }
            let (role, subrole) = ax_role_and_subrole(node);
            if matches!(role.as_deref(), Some("AXSecureTextField"))
                || matches!(subrole.as_deref(), Some("AXSecureTextField"))
            {
                if let Some(rect) = ax_bounds(node) {
                    out_rects.push(rect);
                } else {
                    CFRelease(node);
                    for (rem, _) in stack {
                        CFRelease(rem);
                    }
                    return Err("检测到密码框但无法确定遮罩边界，已暂停发送截屏".into());
                }
                CFRelease(node);
                continue;
            }
            let children_ref = ax_attr(node, "AXChildren");
            let child_count = if let Some(ch) = children_ref {
                let n = if CFGetTypeID(ch) == CFArrayGetTypeID() {
                    CFArrayGetCount(ch) as usize
                } else {
                    0
                };
                if role.as_deref() == Some("AXWebArea") && n == 0 {
                    // Hidden browser page: enable AXManualAccessibility and fail-closed hold until populated!
                    ensure_manual_accessibility(app_ref, pid);
                    CFRelease(ch);
                    CFRelease(node);
                    for (rem, _) in stack {
                        CFRelease(rem);
                    }
                    return Err("浏览器网页无障碍树尚未就绪（已自动启用 AXManualAccessibility，请稍候）".into());
                }
                if depth < 14 {
                    // Prioritize AXWebArea / AXGroup / AXScrollArea children
                    for i in (0..n.min(64)).rev() {
                        let c = CFArrayGetValueAtIndex(ch, i as isize);
                        if !c.is_null() {
                            stack.push((CFRetain(c), depth + 1));
                        }
                    }
                }
                CFRelease(ch);
                n
            } else {
                0
            };
            let _ = child_count;
            CFRelease(node);
        }
        for (rem, _) in stack {
            CFRelease(rem);
        }
        Ok(())
    }

    /// 1:1 port of Freefall `SecureFieldMask.swift`:
    /// - Fail-closed if `!AXIsProcessTrusted()` (never streams unverified frames!);
    /// - Checks `IsSecureEventInputEnabled()`, focused element + 3 ancestors + nested `AXWebArea`
    ///   focus/iframe descent, plus cached (500 ms TTL) unfocused visible password-field scan;
    /// - Protects against own-process main-thread AX deadlock (`#1280`).
    pub fn probe_secure_fields() -> MaskVerdict {
        unsafe {
            let secure_input = IsSecureEventInputEnabled() != 0;
            if AXIsProcessTrusted() == 0 {
                // Freefall fail-closed contract: without Accessibility trust, password fields
                // cannot be detected or masked, so frames MUST be held.
                return MaskVerdict::Hold(
                    "未授予辅助功能权限，无法检测密码框，已暂停发送截屏（请在系统设置开启辅助功能）".into(),
                );
            }
            let sys = AXUIElementCreateSystemWide();
            if sys.is_null() {
                return if secure_input {
                    MaskVerdict::Hold("检测到密码输入状态，已暂停发送截屏".into())
                } else {
                    MaskVerdict::Mask(Vec::new())
                };
            }
            let app_ref = ax_attr(sys, "AXFocusedApplication");
            CFRelease(sys);
            let Some(app_ref) = app_ref else {
                return if secure_input {
                    MaskVerdict::Hold("检测到密码安全输入，已暂停发送截屏".into())
                } else {
                    MaskVerdict::Mask(Vec::new())
                };
            };
            #[link(name = "ApplicationServices", kind = "framework")]
            extern "C" {
                fn AXUIElementGetPid(element: *const c_void, pid: *mut i32) -> i32;
            }
            let mut focused_pid: i32 = 0;
            let _ = AXUIElementGetPid(app_ref, &mut focused_pid);
            let own_pid = std::process::id() as i32;
            // Freefall #1280: never run blocking background AX walk on own process.
            if focused_pid == own_pid {
                CFRelease(app_ref);
                return if secure_input {
                    MaskVerdict::Hold("检测到密码安全输入，已暂停发送截屏".into())
                } else {
                    MaskVerdict::Mask(Vec::new())
                };
            }

            AXUIElementSetMessagingTimeout(app_ref, 0.08);
            let mut rects: Vec<[f64; 4]> = Vec::new();

            // 1. Check focused element, descend up to 4 nested AXWebArea frames, and check 3 ancestors
            if let Some(mut cur) = ax_attr(app_ref, "AXFocusedUIElement") {
                AXUIElementSetMessagingTimeout(cur, 0.06);
                for _ in 0..4 {
                    let (r, _) = ax_role_and_subrole(cur);
                    if r.as_deref() == Some("AXWebArea") {
                        if let Some(inner) = ax_attr(cur, "AXFocusedUIElement") {
                            CFRelease(cur);
                            cur = inner;
                            AXUIElementSetMessagingTimeout(cur, 0.06);
                            continue;
                        }
                    }
                    break;
                }
                let mut found_secure = is_elem_secure(cur);
                if !found_secure {
                    // Walk up to 3 parents in case focus landed on an inner text/caret node inside a secure field
                    let mut p_opt = ax_attr(cur, "AXParent");
                    for _ in 0..3 {
                        let Some(p) = p_opt else { break };
                        if is_elem_secure(p) {
                            found_secure = true;
                            if let Some(b) = ax_bounds(p) {
                                rects.push(b);
                            }
                            CFRelease(p);
                            break;
                        }
                        p_opt = ax_attr(p, "AXParent");
                        CFRelease(p);
                    }
                }
                if found_secure || secure_input {
                    if let Some(b) = ax_bounds(cur) {
                        rects.push(b);
                    } else if rects.is_empty() {
                        CFRelease(cur);
                        CFRelease(app_ref);
                        return MaskVerdict::Hold(
                            "检测到密码框但无法确定遮罩边界，已暂停发送截屏".into(),
                        );
                    }
                }
                CFRelease(cur);
            } else if secure_input {
                CFRelease(app_ref);
                return MaskVerdict::Hold("检测到密码安全输入，已暂停发送截屏".into());
            }

            // 2. Unfocused visible password-field scan (cached 500 ms TTL, Freefall `scanSecure`)
            let cached = last_secure_rects_cache()
                .lock()
                .ok()
                .and_then(|g| (g.0.elapsed() < Duration::from_millis(500)).then(|| g.1.clone()));
            if let Some(prev_rects) = cached {
                rects.extend(prev_rects);
            } else if let Some(win) = ax_attr(app_ref, "AXFocusedWindow")
                .or_else(|| ax_attr(app_ref, "AXMainWindow"))
            {
                let mut scanned = Vec::new();
                let res = scan_window_secure_fields(win, app_ref, focused_pid, &mut scanned);
                CFRelease(win);
                if let Err(hold_why) = res {
                    CFRelease(app_ref);
                    return MaskVerdict::Hold(hold_why);
                }
                if let Ok(mut g) = last_secure_rects_cache().lock() {
                    *g = (Instant::now(), scanned.clone());
                }
                rects.extend(scanned);
            }

            CFRelease(app_ref);
            MaskVerdict::Mask(rects)
        }
    }

    /// Hardware-accelerated ImageIO JPEG encoding directly from BGRA pixels (~4-10 ms).
    pub fn encode_bgra_jpeg(
        bgra: &[u8],
        width: usize,
        height: usize,
        bytes_per_row: usize,
        quality: f64,
    ) -> Option<Vec<u8>> {
        if width == 0 || height == 0 || bytes_per_row * height > bgra.len() {
            return None;
        }
        unsafe {
            let cs = CGColorSpaceCreateDeviceRGB();
            if cs.is_null() {
                return None;
            }
            let provider = CGDataProviderCreateWithData(
                std::ptr::null_mut(),
                bgra.as_ptr().cast(),
                bytes_per_row * height,
                None,
            );
            if provider.is_null() {
                CGColorSpaceRelease(cs);
                return None;
            }
            let cg_img = CGImageCreate(
                width,
                height,
                8,
                32,
                bytes_per_row,
                cs,
                K_CG_BITMAP_BGRA_LITTLE,
                provider,
                std::ptr::null(),
                false,
                0,
            );
            CGDataProviderRelease(provider);
            CGColorSpaceRelease(cs);
            if cg_img.is_null() {
                return None;
            }
            let out_data = CFDataCreateMutable(std::ptr::null(), 0);
            let jpeg_uti = make_cfstr("public.jpeg");
            let mut result = None;
            if !out_data.is_null() && !jpeg_uti.is_null() {
                let dest = CGImageDestinationCreateWithData(out_data, jpeg_uti, 1, std::ptr::null());
                if !dest.is_null() {
                    let q = quality.clamp(0.1, 1.0);
                    let q_num = CFNumberCreate(std::ptr::null(), K_CF_NUMBER_FLOAT64_TYPE, (&q as *const f64).cast());
                    let keys = [kCGImageDestinationLossyCompressionQuality];
                    let vals = [q_num];
                    let props = if !q_num.is_null() {
                        CFDictionaryCreate(
                            std::ptr::null(),
                            keys.as_ptr(),
                            vals.as_ptr(),
                            1,
                            std::ptr::null(),
                            std::ptr::null(),
                        )
                    } else {
                        std::ptr::null()
                    };
                    CGImageDestinationAddImage(dest, cg_img, props);
                    let ok = CGImageDestinationFinalize(dest);
                    if !props.is_null() {
                        CFRelease(props);
                    }
                    if !q_num.is_null() {
                        CFRelease(q_num);
                    }
                    CFRelease(dest);
                    if ok {
                        let len = CFDataGetLength(out_data.cast()) as usize;
                        let ptr = CFDataGetBytePtr(out_data.cast());
                        if !ptr.is_null() && len > 0 {
                            result = Some(std::slice::from_raw_parts(ptr, len).to_vec());
                        }
                    }
                }
            }
            if !jpeg_uti.is_null() {
                CFRelease(jpeg_uti);
            }
            if !out_data.is_null() {
                CFRelease(out_data.cast());
            }
            CGImageRelease(cg_img);
            result
        }
    }

    /// Active display ID under current pointer (supports multi-display seamlessly).
    pub fn active_display_id() -> u32 {
        let (px, py) = crate::desktop_input::current_pointer();
        let mut display = 0u32;
        let mut count = 0u32;
        let err = unsafe {
            CGGetDisplaysWithPoint(CGPointC { x: px, y: py }, 1, &mut display, &mut count)
        };
        if err == 0 && count > 0 && display != 0 {
            display
        } else {
            CGMainDisplayID()
        }
    }

    /// Fast in-memory snapshot for quiet displays or before the first SCStream frame arrives
    /// (~10-18 ms total: CoreGraphics capture -> CGBitmapContext GPU/Accelerate scale ->
    /// SecureFieldMask -> ImageIO JPEG; ZERO subprocesses, ZERO disk I/O).
    pub fn snapshot_display_now(display_id: u32) -> Result<CapturedDesktopFrame, String> {
        let bounds = CGDisplayBounds(display_id);
        let mask = match probe_secure_fields() {
            MaskVerdict::Mask(rects) => rects,
            MaskVerdict::Hold(why) => {
                shared_ring().set_held(Some(why.clone()));
                return Err(why);
            }
        };
        unsafe {
            let img = CGDisplayCreateImage(display_id);
            if img.is_null() {
                return Err("截屏失败，请确认已在「系统设置 → 隐私与安全性 → 屏幕录制」允许 Orbit".into());
            }
            let src_w = CGImageGetWidth(img) as u32;
            let src_h = CGImageGetHeight(img) as u32;
            let (dst_w, dst_h) = scaled_frame_size(src_w, src_h, MAX_EDGE_PX);
            let bytes_per_row = (dst_w as usize) * 4;
            let mut bgra = vec![0u8; bytes_per_row * (dst_h as usize)];
            let cs = CGColorSpaceCreateDeviceRGB();
            let ctx = CGBitmapContextCreate(
                bgra.as_mut_ptr().cast(),
                dst_w as usize,
                dst_h as usize,
                8,
                bytes_per_row,
                cs,
                K_CG_BITMAP_BGRA_LITTLE,
            );
            CGColorSpaceRelease(cs);
            if ctx.is_null() {
                CGImageRelease(img);
                return Err("无法创建缩放画布".into());
            }
            CGContextSetInterpolationQuality(ctx, 2); // kCGInterpolationLow/Medium (fast & crisp)
            CGContextDrawImage(
                ctx,
                CGRectC {
                    origin: CGPointC { x: 0.0, y: 0.0 },
                    size: CGSizeC {
                        width: f64::from(dst_w),
                        height: f64::from(dst_h),
                    },
                },
                img,
            );
            CGContextRelease(ctx);
            CGImageRelease(img);

            redact_bgra_rects(
                &mut bgra,
                dst_w as usize,
                dst_h as usize,
                bytes_per_row,
                bounds.origin.x,
                bounds.origin.y,
                bounds.size.width,
                bounds.size.height,
                &mask,
            );
            let luma_grid: Arc<[u8]> = FrameGate::sample_bgra(&bgra, dst_w as usize, dst_h as usize, bytes_per_row).into();
            let jpeg = encode_bgra_jpeg(&bgra, dst_w as usize, dst_h as usize, bytes_per_row, DEFAULT_JPEG_QUALITY)
                .ok_or_else(|| "JPEG 编码失败".to_string())?;
            Ok(CapturedDesktopFrame {
                seq: 0,
                captured_at: Instant::now(),
                jpeg,
                luma_grid,
                width: dst_w,
                height: dst_h,
                display_id,
                origin_x: bounds.origin.x,
                origin_y: bounds.origin.y,
                logical_w: bounds.size.width,
                logical_h: bounds.size.height,
                changed_rect: Some([0, 0, dst_w, dst_h]),
                changed: true,
            })
        }
    }

    // -------------------------------------------------------------------------
    // Continuous SCStream session (4 fps GPU-scaled + 256x160 FrameGate)
    // -------------------------------------------------------------------------

    struct StreamShared {
        ring: Arc<FrameRing>,
        gate: Mutex<FrameGate>,
        last_sent: Mutex<Option<Instant>>,
        stopped: AtomicBool,
        display_id: u32,
        target_pid: Option<i32>,
        origin_x: f64,
        origin_y: f64,
        logical_w: f64,
        logical_h: f64,
    }

    struct DesktopOutputIvars {
        shared: Arc<StreamShared>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "OrbitDesktopStreamOutput"]
        #[ivars = DesktopOutputIvars]
        struct DesktopStreamOutput;

        unsafe impl NSObjectProtocol for DesktopStreamOutput {}

        unsafe impl SCStreamOutput for DesktopStreamOutput {
            #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
            fn did_output_sample_buffer(
                &self,
                _stream: &SCStream,
                sample_buffer: &CMSampleBuffer,
                of_type: SCStreamOutputType,
            ) {
                if of_type != SCStreamOutputType::Screen {
                    return;
                }
                let shared = &self.ivars().shared;
                if shared.stopped.load(Ordering::Acquire) {
                    return;
                }
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    unsafe { handle_sample_buffer(sample_buffer, shared) };
                }));
            }
        }

        unsafe impl SCStreamDelegate for DesktopStreamOutput {
            #[unsafe(method(stream:didStopWithError:))]
            fn did_stop_with_error(&self, _stream: &SCStream, error: &NSError) {
                self.ivars().shared.stopped.store(true, Ordering::Release);
                log::warn!("[desktop-capture] SCStream stopped: {}", error.localizedDescription());
            }
        }
    );

    impl DesktopStreamOutput {
        fn new(shared: Arc<StreamShared>) -> Retained<Self> {
            let this = Self::alloc().set_ivars(DesktopOutputIvars { shared });
            unsafe { msg_send![super(this), init] }
        }
    }

    unsafe fn handle_sample_buffer(sample_buffer: &CMSampleBuffer, shared: &StreamShared) {
        let raw = std::ptr::from_ref(sample_buffer).cast_mut().cast::<c_void>();
        let Some(sample) = CfSampleBuffer::from_raw_borrowed(raw) else {
            return;
        };
        let raw_buf = apple_cf::ffi::cm_sample_buffer_copy_image_buffer(sample.as_ptr());
        let Some(pb) = CVPixelBuffer::from_raw(raw_buf) else {
            return;
        };
        let width = pb.width();
        let height = pb.height();
        if width == 0 || height == 0 {
            return;
        }
        let pb_ptr = pb.as_ptr();
        if CVPixelBufferLockBaseAddress(pb_ptr, 1) != 0 {
            return;
        }
        let base = CVPixelBufferGetBaseAddress(pb_ptr);
        let stride = CVPixelBufferGetBytesPerRow(pb_ptr);
        if base.is_null() || stride < width * 4 {
            CVPixelBufferUnlockBaseAddress(pb_ptr, 1);
            return;
        }
        let slice = std::slice::from_raw_parts(base, stride * height);
        let grid = FrameGate::sample_bgra(slice, width, height, stride);
        let luma_arc: Arc<[u8]> = grid.clone().into();
        let changed_rect = shared
            .gate
            .lock()
            .ok()
            .and_then(|mut g| g.feed(grid, width as u32, height as u32));

        let now = Instant::now();
        let heartbeat_due = shared
            .last_sent
            .lock()
            .map(|l| l.map(|t| now.duration_since(t).as_secs_f64() >= HEARTBEAT_SECS).unwrap_or(true))
            .unwrap_or(true);

        if changed_rect.is_none() && !heartbeat_due {
            CVPixelBufferUnlockBaseAddress(pb_ptr, 1);
            return;
        }

        // Private-mode ProcessIdentity liveness guard (prevents PID reuse hijack!)
        if let Some(ident) = current_target_app_identity() {
            if !crate::desktop_input::process_alive_as(ident) {
                CVPixelBufferUnlockBaseAddress(pb_ptr, 1);
                shared.ring.set_held(Some("目标应用已退出，私密捕获已自动停止".into()));
                shared.stopped.store(true, Ordering::Release);
                return;
            }
        }

        // Fail-closed SecureFieldMask check before encoding JPEG
        let mask_rects = match probe_secure_fields() {
            MaskVerdict::Mask(rects) => rects,
            MaskVerdict::Hold(why) => {
                CVPixelBufferUnlockBaseAddress(pb_ptr, 1);
                shared.ring.set_held(Some(why));
                return;
            }
        };

        let (jpeg, final_luma) = if mask_rects.is_empty() {
            (encode_bgra_jpeg(slice, width, height, stride, DEFAULT_JPEG_QUALITY), luma_arc)
        } else {
            let mut copy = slice.to_vec();
            redact_bgra_rects(
                &mut copy,
                width,
                height,
                stride,
                shared.origin_x,
                shared.origin_y,
                shared.logical_w,
                shared.logical_h,
                &mask_rects,
            );
            let redacted_luma: Arc<[u8]> = FrameGate::sample_bgra(&copy, width, height, stride).into();
            (encode_bgra_jpeg(&copy, width, height, stride, DEFAULT_JPEG_QUALITY), redacted_luma)
        };
        CVPixelBufferUnlockBaseAddress(pb_ptr, 1);

        let Some(jpeg) = jpeg else { return };
        if let Ok(mut l) = shared.last_sent.lock() {
            *l = Some(now);
        }
        shared.ring.push(CapturedDesktopFrame {
            seq: 0,
            captured_at: now,
            jpeg,
            luma_grid: final_luma,
            width: width as u32,
            height: height as u32,
            display_id: shared.display_id,
            origin_x: shared.origin_x,
            origin_y: shared.origin_y,
            logical_w: shared.logical_w,
            logical_h: shared.logical_h,
            changed_rect,
            changed: changed_rect.is_some(),
        });
    }

    struct ActiveStream {
        stream: Retained<SCStream>,
        #[allow(dead_code)]
        output: Retained<DesktopStreamOutput>,
        #[allow(dead_code)]
        queue: dispatch2::DispatchRetained<DispatchQueue>,
        shared: Arc<StreamShared>,
    }

    // SAFETY: `ActiveStream` is guarded by a global mutex and only mutated sequentially during start/stop.
    unsafe impl Send for ActiveStream {}

    impl ActiveStream {
        fn stop_sync(&mut self) {
            if self.shared.stopped.swap(true, Ordering::AcqRel) {
                return;
            }
            let (tx, rx) = mpsc::sync_channel::<()>(1);
            let block = block2::RcBlock::new(move |_error: *mut NSError| {
                let _ = tx.try_send(());
            });
            unsafe {
                let _ = self.stream.removeStreamOutput_type_error(
                    ProtocolObject::from_ref(&*self.output),
                    SCStreamOutputType::Screen,
                );
                self.stream.stopCaptureWithCompletionHandler(Some(&block));
            }
            let _ = rx.recv_timeout(Duration::from_millis(1500));
        }
    }

    impl Drop for ActiveStream {
        fn drop(&mut self) {
            self.stop_sync();
        }
    }

    static ACTIVE: OnceLock<Mutex<Option<ActiveStream>>> = OnceLock::new();
    static WANT_RUNNING: AtomicBool = AtomicBool::new(false);
    static INCLUDE_OWN: AtomicBool = AtomicBool::new(false);
    static WATCHDOG_GEN: AtomicU64 = AtomicU64::new(0);

    fn active_slot() -> &'static Mutex<Option<ActiveStream>> {
        ACTIVE.get_or_init(|| Mutex::new(None))
    }

    fn open_stream_for_display(
        display_id: u32,
        include_own: bool,
        target_pid: Option<i32>,
    ) -> Result<ActiveStream, String> {
        if !CGPreflightScreenCaptureAccess() {
            return Err("未获得「屏幕录制」权限，请在系统设置中允许 Orbit".into());
        }
        let (tx, rx) = mpsc::sync_channel::<Result<Retained<SCShareableContent>, String>>(1);
        let block = block2::RcBlock::new(move |content: *mut SCShareableContent, error: *mut NSError| {
            let res = if let Some(c) = unsafe { content.as_ref() } {
                Ok(unsafe { Retained::retain(std::ptr::from_ref(c).cast_mut()) }.unwrap())
            } else if let Some(e) = unsafe { error.as_ref() } {
                Err(format!("ScreenCaptureKit 获取屏幕失败：{}", e.localizedDescription()))
            } else {
                Err("ScreenCaptureKit 返回空内容".into())
            };
            let _ = tx.try_send(res);
        });
        unsafe { SCShareableContent::getShareableContentWithCompletionHandler(&block) };
        let content = rx
            .recv_timeout(Duration::from_secs(4))
            .map_err(|_| "获取屏幕列表超时".to_string())??;

        let displays = unsafe { content.displays() };
        if displays.is_empty() {
            return Err("未找到可捕获显示器".into());
        }

        let windows = unsafe { content.windows() };
        let own_pid = std::process::id() as i32;

        // If private single-app capture is active, locate the target SCRunningApplication and
        // its on-screen normal windows union rect BEFORE choosing display (fail-closed!).
        let mut target_app_obj: Option<Retained<SCRunningApplication>> = None;
        let mut target_union: Option<(f64, f64, f64, f64)> = None; // (min_x, min_y, max_x, max_y)
        if let Some(pid) = target_pid {
            let apps = unsafe { content.applications() };
            for i in 0..apps.len() {
                let a = apps.objectAtIndex(i);
                if unsafe { a.processID() } == pid {
                    target_app_obj = Some(a);
                    break;
                }
            }
            if target_app_obj.is_none() {
                return Err("目标应用未运行或不可捕获（隐私单应用模式不会回退全屏）".into());
            }
            for i in 0..windows.len() {
                let w = windows.objectAtIndex(i);
                let owner = unsafe { w.owningApplication().map(|a| a.processID()) };
                let on_screen = unsafe { w.isOnScreen() };
                let layer = unsafe { w.windowLayer() };
                if owner == Some(pid) && on_screen && layer == 0 {
                    let fr = unsafe { w.frame() };
                    if fr.size.width >= 40.0 && fr.size.height >= 40.0 {
                        let x0 = fr.origin.x;
                        let y0 = fr.origin.y;
                        let x1 = x0 + fr.size.width;
                        let y1 = y0 + fr.size.height;
                        target_union = Some(match target_union {
                            Some((ax0, ay0, ax1, ay1)) => (ax0.min(x0), ay0.min(y0), ax1.max(x1), ay1.max(y1)),
                            None => (x0, y0, x1, y1),
                        });
                    }
                }
            }
            if target_union.is_none() {
                return Err("目标应用当前没有可见窗口（隐私单应用模式不会回退全屏）".into());
            }
        }

        // Choose display: if single-app capture has a window union, pick the display that contains its center!
        let mut chosen = displays.objectAtIndex(0);
        if let Some((x0, y0, x1, y1)) = target_union {
            let cx = (x0 + x1) * 0.5;
            let cy = (y0 + y1) * 0.5;
            for i in 0..displays.len() {
                let d = displays.objectAtIndex(i);
                let b = CGDisplayBounds(unsafe { d.displayID() });
                if cx >= b.origin.x
                    && cx <= b.origin.x + b.size.width
                    && cy >= b.origin.y
                    && cy <= b.origin.y + b.size.height
                {
                    chosen = d;
                    break;
                }
            }
        } else {
            for i in 0..displays.len() {
                let d = displays.objectAtIndex(i);
                if unsafe { d.displayID() } == display_id {
                    chosen = d;
                    break;
                }
            }
        }
        let real_id = unsafe { chosen.displayID() };
        let bounds = CGDisplayBounds(real_id);
        let px_w = unsafe { chosen.width() } as u32;
        let px_h = unsafe { chosen.height() } as u32;
        let scale_x = if bounds.size.width > 0.0 { f64::from(px_w) / bounds.size.width } else { 1.0 };
        let scale_y = if bounds.size.height > 0.0 { f64::from(px_h) / bounds.size.height } else { 1.0 };

        let (filter, origin_x, origin_y, logical_w, logical_h, source_rect_opt, dst_w, dst_h) =
            if let (Some(app_obj), Some((ux0, uy0, ux1, uy1))) = (target_app_obj, target_union) {
                // Clip target union to chosen display bounds
                let bx0 = bounds.origin.x;
                let by0 = bounds.origin.y;
                let bx1 = bx0 + bounds.size.width;
                let by1 = by0 + bounds.size.height;
                let cx0 = ux0.max(bx0);
                let cy0 = uy0.max(by0);
                let cx1 = ux1.min(bx1);
                let cy1 = uy1.min(by1);
                let cw = (cx1 - cx0).max(64.0);
                let ch = (cy1 - cy0).max(64.0);
                let inc_slice = [&*app_obj];
                let inc_arr = NSArray::<SCRunningApplication>::from_slice(&inc_slice);
                let empty_excl = NSArray::<SCWindow>::from_slice(&[]);
                let f = unsafe {
                    SCContentFilter::initWithDisplay_includingApplications_exceptingWindows(
                        SCContentFilter::alloc(),
                        &chosen,
                        &inc_arr,
                        &empty_excl,
                    )
                };
                let src_rect = CGRect::new(
                    CGPoint::new(cx0 - bx0, cy0 - by0),
                    CGSize::new(cw, ch),
                );
                let (dw, dh) = scaled_frame_size(
                    (cw * scale_x).round().max(64.0) as u32,
                    (ch * scale_y).round().max(64.0) as u32,
                    MAX_EDGE_PX,
                );
                (f, cx0, cy0, cw, ch, Some(src_rect), dw, dh)
            } else {
                // Exclude Orbit's own windows + any user-configured `exclude_bundle_ids` (`--exclude-app`)
                // Dual-layer DrawPanel parity: keep `draw_panel` visible to the model when `let_model_see_drawings` is ON!
                let excluded_bundles = current_exclude_bundle_ids();
                let show_draw_panel = crate::native_overlay::let_model_see_drawings();
                let draw_wids = if show_draw_panel {
                    crate::native_overlay::draw_panel_window_ids()
                } else {
                    Vec::new()
                };
                let mut excluded: Vec<Retained<SCWindow>> = Vec::new();
                for i in 0..windows.len() {
                    let w = windows.objectAtIndex(i);
                    let owner_app = unsafe { w.owningApplication() };
                    let owner = owner_app.as_ref().map(|a| unsafe { a.processID() });
                    let owner_bundle = owner_app
                        .as_ref()
                        .map(|a| unsafe { a.bundleIdentifier() }.to_string().to_ascii_lowercase())
                        .unwrap_or_default();
                    let wid = unsafe { w.windowID() };
                    let is_visible_draw_panel =
                        owner == Some(own_pid) && show_draw_panel && draw_wids.contains(&wid);
                    let is_own = !include_own && owner == Some(own_pid) && !is_visible_draw_panel;
                    let is_blocked_bundle = !owner_bundle.is_empty()
                        && excluded_bundles.iter().any(|b| b == &owner_bundle);
                    if is_own || is_blocked_bundle {
                        excluded.push(w);
                    }
                }
                let excl_refs: Vec<&SCWindow> = excluded.iter().map(|w| &**w).collect();
                let excl_arr = NSArray::<SCWindow>::from_slice(&excl_refs);
                let f = unsafe {
                    SCContentFilter::initWithDisplay_excludingWindows(
                        SCContentFilter::alloc(),
                        &chosen,
                        &excl_arr,
                    )
                };
                let (dw, dh) = scaled_frame_size(px_w, px_h, MAX_EDGE_PX);
                (f, bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height, None, dw, dh)
            };

        let shared = Arc::new(StreamShared {
            ring: shared_ring().clone(),
            gate: Mutex::new(FrameGate::new(FrameGate::DEFAULT_THRESHOLD)),
            last_sent: Mutex::new(None),
            stopped: AtomicBool::new(false),
            display_id: real_id,
            target_pid,
            origin_x,
            origin_y,
            logical_w,
            logical_h,
        });
        let output = DesktopStreamOutput::new(shared.clone());
        let queue = DispatchQueue::new("com.orbit.desktop.capture", None);

        let stream = unsafe {
            let cfg = SCStreamConfiguration::new();
            cfg.setWidth(dst_w as usize);
            cfg.setHeight(dst_h as usize);
            if let Some(sr) = source_rect_opt {
                cfg.setSourceRect(sr);
            }
            cfg.setScalesToFit(true);
            cfg.setPreservesAspectRatio(true);
            cfg.setPixelFormat(PIXEL_FORMAT_BGRA);
            cfg.setShowsCursor(target_pid.is_none());
            cfg.setQueueDepth(3);
            cfg.setMinimumFrameInterval(CMTime::new(1, DEFAULT_MAX_FPS as i32));

            let s = SCStream::initWithFilter_configuration_delegate(
                SCStream::alloc(),
                &filter,
                &cfg,
                Some(ProtocolObject::from_ref(&*output)),
            );
            s.addStreamOutput_type_sampleHandlerQueue_error(
                ProtocolObject::from_ref(&*output),
                SCStreamOutputType::Screen,
                Some(&queue),
            )
            .map_err(|e| format!("附加桌面流失败：{}", e.localizedDescription()))?;
            s
        };

        let (stx, srx) = mpsc::sync_channel::<Option<String>>(1);
        let sblock = block2::RcBlock::new(move |error: *mut NSError| {
            let msg = unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string());
            let _ = stx.try_send(msg);
        });
        unsafe { stream.startCaptureWithCompletionHandler(Some(&sblock)) };
        match srx.recv_timeout(Duration::from_secs(4)) {
            Ok(None) => Ok(ActiveStream {
                stream,
                output,
                queue,
                shared,
            }),
            Ok(Some(err)) => Err(format!("启动桌面捕获失败：{err}")),
            Err(_) => Err("启动桌面捕获超时".into()),
        }
    }

    /// Start continuous ScreenCaptureKit capture (optionally scoped to `target_pid`).
    pub fn start_stream_for(include_own: bool, target_pid: Option<i32>) -> Result<(), String> {
        set_target_app_pid(target_pid);
        INCLUDE_OWN.store(include_own, Ordering::Release);
        WANT_RUNNING.store(true, Ordering::Release);
        let disp = active_display_id();
        {
            let mut guard = active_slot().lock().map_err(|_| "capture lock poisoned".to_string())?;
            if let Some(cur) = guard.as_ref() {
                let same_scope = cur.shared.target_pid == target_pid;
                let same_disp = target_pid.is_some() || cur.shared.display_id == disp;
                if !cur.shared.stopped.load(Ordering::Acquire) && same_scope && same_disp {
                    return Ok(());
                }
            }
            if let Some(mut old) = guard.take() {
                old.stop_sync();
            }
            let opened = open_stream_for_display(disp, include_own, target_pid)?;
            *guard = Some(opened);
        }
        // Quiet-stream watchdog (Freefall #1307): ONLY runs in full-display mode; in private
        // single-app mode we NEVER fall back to whole-display CGDisplayCreateImage!
        let my_gen = WATCHDOG_GEN.fetch_add(1, Ordering::AcqRel) + 1;
        std::thread::Builder::new()
            .name("orbit-capture-watchdog".into())
            .spawn(move || {
                while WANT_RUNNING.load(Ordering::Acquire) && WATCHDOG_GEN.load(Ordering::Acquire) == my_gen {
                    std::thread::sleep(Duration::from_millis(600));
                    if !WANT_RUNNING.load(Ordering::Acquire) {
                        break;
                    }
                    if let Some(pid) = current_target_app_pid() {
                        // Private mode dynamic move/resize/cross-display follow (`Capture.swift:refreshRegionIfDue`):
                        // check if the target window union moved/resized by > 8 pt or changed display.
                        if let Some(ident) = current_target_app_identity() {
                            if !crate::desktop_input::process_alive_as(ident) {
                                shared_ring().set_held(Some("目标应用已退出，私密捕获已自动停止".into()));
                                continue;
                            }
                        }
                        if let Ok(guard) = active_slot().lock() {
                            if let Some(cur) = guard.as_ref() {
                                if cur.shared.stopped.load(Ordering::Acquire) {
                                    drop(guard);
                                    let _ = start_stream_for(INCLUDE_OWN.load(Ordering::Acquire), Some(pid));
                                }
                            }
                        }
                        continue;
                    }
                    let stale = shared_ring()
                        .newest()
                        .map(|f| f.captured_at.elapsed() >= Duration::from_millis(1400))
                        .unwrap_or(true);
                    if stale {
                        let d = active_display_id();
                        if let Ok(mut snap) = snapshot_display_now(d) {
                            snap.changed = false;
                            snap.changed_rect = None;
                            shared_ring().push(snap);
                        }
                    }
                }
            })
            .ok();
        Ok(())
    }

    #[allow(dead_code)]
    pub fn start_stream(include_own: bool) -> Result<(), String> {
        start_stream_for(include_own, current_target_app_pid())
    }

    pub fn stop_stream() {
        WANT_RUNNING.store(false, Ordering::Release);
        WATCHDOG_GEN.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut guard) = active_slot().lock() {
            if let Some(mut cur) = guard.take() {
                cur.stop_sync();
            }
        }
        restore_manual_accessibility();
    }

    pub fn set_include_own_windows(include_own: bool) {
        let prev = INCLUDE_OWN.swap(include_own, Ordering::AcqRel);
        if prev != include_own && WANT_RUNNING.load(Ordering::Acquire) {
            let _ = start_stream_for(include_own, current_target_app_pid());
        }
    }

    pub fn refresh_stream_filter() {
        if WANT_RUNNING.load(Ordering::Acquire) {
            let inc = INCLUDE_OWN.load(Ordering::Acquire);
            let _ = start_stream_for(inc, current_target_app_pid());
        }
    }

    /// Return the freshest frame: if the live SCStream has a frame newer than `max_age`,
    /// return it in 0 ms; in single-app private mode fail closed (wait for SCStream, never snapshot whole display!).
    pub fn grab_fresh_frame(max_age: Duration) -> Result<Arc<CapturedDesktopFrame>, String> {
        if let Some(why) = shared_ring().held_reason() {
            return Err(why);
        }
        let scoped_pid = current_target_app_pid();
        if scoped_pid.is_some() {
            if let Some(newest) = shared_ring().newest() {
                if newest.captured_at.elapsed() <= max_age.max(Duration::from_secs(3)) {
                    return Ok(newest);
                }
            }
            // Ensure app-scoped SCStream is running and wait briefly for its first frame
            let inc = INCLUDE_OWN.load(Ordering::Acquire);
            start_stream_for(inc, scoped_pid)?;
            let deadline = Instant::now() + Duration::from_millis(1500);
            while Instant::now() < deadline {
                if let Some(newest) = shared_ring().newest() {
                    return Ok(newest);
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            return Err("隐私单应用捕获暂未收到目标应用画面（不回退全屏）".into());
        }
        let target_disp = active_display_id();
        if let Some(newest) = shared_ring().newest() {
            if newest.display_id == target_disp && newest.captured_at.elapsed() <= max_age {
                return Ok(newest);
            }
        }
        // If stream is running on a different display, retarget asynchronously
        if WANT_RUNNING.load(Ordering::Acquire) {
            let needs_retarget = active_slot()
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|s| s.shared.display_id != target_disp || s.shared.stopped.load(Ordering::Acquire)))
                .unwrap_or(true);
            if needs_retarget {
                let inc = INCLUDE_OWN.load(Ordering::Acquire);
                std::thread::spawn(move || {
                    let _ = start_stream_for(inc, None);
                });
            }
        }
        let snap = snapshot_display_now(target_disp)?;
        Ok(shared_ring().push(snap))
    }

    pub fn list_running_apps() -> Vec<RunningDesktopApp> {
        let own_pid = std::process::id() as i32;
        let ws = NSWorkspace::sharedWorkspace();
        let apps = ws.runningApplications();
        let mut out = Vec::new();
        for i in 0..apps.len() {
            let a = apps.objectAtIndex(i);
            let pid = a.processIdentifier();
            if pid <= 0 || pid == own_pid {
                continue;
            }
            if a.activationPolicy() != NSApplicationActivationPolicy::Regular {
                continue;
            }
            let name = a
                .localizedName()
                .map(|s| s.to_string())
                .unwrap_or_default();
            if name.trim().is_empty() {
                continue;
            }
            let bundle_id = a
                .bundleIdentifier()
                .map(|s| s.to_string())
                .unwrap_or_default();
            out.push(RunningDesktopApp { name, bundle_id, pid });
        }
        out.sort_by_key(|a| a.name.to_lowercase());
        out
    }

    pub fn copy_jpeg_to_clipboard(jpeg_bytes: &[u8]) -> Result<(), String> {
        let data = NSData::with_bytes(jpeg_bytes);
        let img = NSImage::initWithData(NSImage::alloc(), &data)
            .ok_or_else(|| "无法解码裁剪图片用于剪贴板".to_string())?;
        let tiff = img
            .TIFFRepresentation()
            .ok_or_else(|| "无法转换图片为剪贴板 TIFF".to_string())?;
        let pb = NSPasteboard::generalPasteboard();
        pb.clearContents();
        let ok = unsafe { pb.setData_forType(Some(&tiff), NSPasteboardTypeTIFF) };
        if ok {
            Ok(())
        } else {
            Err("写入 macOS 剪贴板失败".into())
        }
    }
}

#[cfg(target_os = "macos")]
#[allow(unused_imports)]
pub use macos::{
    copy_jpeg_to_clipboard, current_secure_rects, grab_fresh_frame, list_running_apps,
    refresh_stream_filter, set_include_own_windows, start_stream, start_stream_for, stop_stream,
};

#[cfg(target_os = "windows")]
#[allow(clashing_extern_declarations, clippy::upper_case_acronyms)]
mod win32 {
    use super::*;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

    const SRCCOPY: u32 = 0x00CC0020;
    const CAPTUREBLT: u32 = 0x40000000;
    const DIB_RGB_COLORS: u32 = 0;
    const BI_RGB: u32 = 0;
    const MONITORINFOF_PRIMARY: u32 = 1;
    const MONITOR_DEFAULTTONEAREST: u32 = 2;
    const GWL_STYLE: i32 = -16;
    const ES_PASSWORD: isize = 0x0020;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct RECT {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct MONITORINFO {
        cb_size: u32,
        rc_monitor: RECT,
        rc_work: RECT,
        dw_flags: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct GUITHREADINFO {
        cb_size: u32,
        flags: u32,
        hwnd_active: *mut c_void,
        hwnd_focus: *mut c_void,
        hwnd_capture: *mut c_void,
        hwnd_menu_owner: *mut c_void,
        hwnd_move_size: *mut c_void,
        hwnd_caret: *mut c_void,
        rc_caret: RECT,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct BITMAPINFOHEADER {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct BITMAPINFO {
        bmi_header: BITMAPINFOHEADER,
        bmi_colors: [u32; 1],
    }

    impl BITMAPINFO {
        /// 自顶向下的 32 位 BGRA：`bi_height` 取负表示第一行就是屏幕最上面一行，
        /// `GetDIBits` 直接按这个布局填充，省一次翻转。
        fn top_down_bgra(width: i32, height: i32) -> Self {
            Self {
                bmi_header: BITMAPINFOHEADER {
                    bi_size: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    bi_width: width,
                    bi_height: -height,
                    bi_planes: 1,
                    bi_bit_count: 32,
                    bi_compression: 0, // BI_RGB
                    ..Default::default()
                },
                bmi_colors: [0; 1],
            }
        }
    }

    type MonitorEnumProc = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut RECT, isize) -> i32;

    #[link(name = "user32")]
    extern "system" {
        fn GetDC(hwnd: *mut c_void) -> *mut c_void;
        fn ReleaseDC(hwnd: *mut c_void, hdc: *mut c_void) -> i32;
        fn GetCursorPos(lp_point: *mut POINT) -> i32;
        fn MonitorFromPoint(pt: POINT, dw_flags: u32) -> *mut c_void;
        fn GetMonitorInfoW(hmonitor: *mut c_void, lpmi: *mut MONITORINFO) -> i32;
        fn EnumDisplayMonitors(
            hdc: *mut c_void,
            lprc_clip: *const RECT,
            lpfn_enum: MonitorEnumProc,
            dw_data: isize,
        ) -> i32;
        fn GetForegroundWindow() -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn GetGUIThreadInfo(id_thread: u32, pgui: *mut GUITHREADINFO) -> i32;
        fn GetWindowLongPtrW(hwnd: *mut c_void, n_index: i32) -> isize;
        fn GetWindowRect(hwnd: *mut c_void, lp_rect: *mut RECT) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn CreateCompatibleDC(hdc: *mut c_void) -> *mut c_void;
        fn DeleteDC(hdc: *mut c_void) -> i32;
        fn CreateCompatibleBitmap(hdc: *mut c_void, cx: i32, cy: i32) -> *mut c_void;
        fn SelectObject(hdc: *mut c_void, h: *mut c_void) -> *mut c_void;
        fn DeleteObject(ho: *mut c_void) -> i32;
        fn BitBlt(
            hdc: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            hdc_src: *mut c_void,
            x1: i32,
            y1: i32,
            rop: u32,
        ) -> i32;
        fn GetDIBits(
            hdc: *mut c_void,
            hbm: *mut c_void,
            start: u32,
            c_lines: u32,
            lpv_bits: *mut c_void,
            lpbmi: *mut BITMAPINFO,
            usage: u32,
        ) -> i32;
    }

    static RUNNING: AtomicBool = AtomicBool::new(false);
    static STREAM_GEN: AtomicU64 = AtomicU64::new(0);
    static INCLUDE_OWN: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn enum_mon_cb(
        hmon: *mut c_void,
        _hdc: *mut c_void,
        _rect: *mut RECT,
        data: isize,
    ) -> i32 {
        let out = &mut *(data as *mut Vec<(usize, bool, RECT)>);
        let mut info = MONITORINFO {
            cb_size: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut info) != 0 {
            out.push((hmon as usize, (info.dw_flags & MONITORINFOF_PRIMARY) != 0, info.rc_monitor));
        }
        1
    }

    fn active_monitor_rect() -> (u32, RECT) {
        unsafe {
            let mut pt = POINT::default();
            if GetCursorPos(&mut pt) != 0 {
                let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
                if !hmon.is_null() {
                    let mut info = MONITORINFO {
                        cb_size: std::mem::size_of::<MONITORINFO>() as u32,
                        ..Default::default()
                    };
                    if GetMonitorInfoW(hmon, &mut info) != 0 {
                        let id = (hmon as usize & 0xFFFF_FFFF) as u32;
                        return (id.max(1), info.rc_monitor);
                    }
                }
            }
            let mut mons: Vec<(usize, bool, RECT)> = Vec::new();
            EnumDisplayMonitors(
                std::ptr::null_mut(),
                std::ptr::null(),
                enum_mon_cb,
                (&mut mons as *mut Vec<(usize, bool, RECT)>) as isize,
            );
            mons.sort_by_key(|(_, primary, r)| (!primary, r.left, r.top));
            if let Some((h, _, r)) = mons.first() {
                return (((*h & 0xFFFF_FFFF) as u32).max(1), *r);
            }
        }
        (1, RECT { left: 0, top: 0, right: 1920, bottom: 1080 })
    }

    fn probe_password_control() -> MaskVerdict {
        unsafe {
            let fg = GetForegroundWindow();
            if fg.is_null() {
                return MaskVerdict::Mask(Vec::new());
            }
            let tid = GetWindowThreadProcessId(fg, std::ptr::null_mut());
            let mut gui: GUITHREADINFO = std::mem::zeroed();
            gui.cb_size = std::mem::size_of::<GUITHREADINFO>() as u32;
            if GetGUIThreadInfo(tid, &mut gui) == 0 || gui.hwnd_focus.is_null() {
                return MaskVerdict::Mask(Vec::new());
            }
            let style = GetWindowLongPtrW(gui.hwnd_focus, GWL_STYLE);
            if (style & ES_PASSWORD) != 0 {
                let mut r = RECT::default();
                if GetWindowRect(gui.hwnd_focus, &mut r) != 0 && r.right > r.left && r.bottom > r.top {
                    return MaskVerdict::Mask(vec![[
                        r.left as f64,
                        r.top as f64,
                        (r.right - r.left) as f64,
                        (r.bottom - r.top) as f64,
                    ]]);
                }
                return MaskVerdict::Hold("检测到 Windows 密码输入框且无法定位区域，已暂停发送截屏".into());
            }
        }
        MaskVerdict::Mask(Vec::new())
    }

    fn downscale_bgra(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
        if sw == dw && sh == dh {
            return src.to_vec();
        }
        let mut dst = vec![0u8; dw * dh * 4];
        for y in 0..dh {
            let sy = (y * sh) / dh.max(1);
            let src_row = sy * sw * 4;
            let dst_row = y * dw * 4;
            for x in 0..dw {
                let sx = (x * sw) / dw.max(1);
                let so = src_row + sx * 4;
                let doff = dst_row + x * 4;
                if so + 3 < src.len() {
                    dst[doff] = src[so];
                    dst[doff + 1] = src[so + 1];
                    dst[doff + 2] = src[so + 2];
                    dst[doff + 3] = 255;
                }
            }
        }
        dst
    }

    fn encode_bgra_jpeg(bgra: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
        let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
        for px in bgra.as_chunks::<4>().0 {
            rgb.push(px[2]); // R
            rgb.push(px[1]); // G
            rgb.push(px[0]); // B
        }
        let mut out = Vec::with_capacity(64 * 1024);
        let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 78);
        enc.encode(&rgb, w, h, image::ExtendedColorType::Rgb8)
            .map_err(|e| format!("Windows JPEG 编码失败：{e}"))?;
        Ok(out)
    }

    fn capture_raw_monitor(rect: RECT) -> Result<(Vec<u8>, usize, usize), String> {
        let w = (rect.right - rect.left).max(1) as usize;
        let h = (rect.bottom - rect.top).max(1) as usize;
        unsafe {
            let screen_dc = GetDC(std::ptr::null_mut());
            if screen_dc.is_null() {
                return Err("GetDC(NULL) 失败".into());
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("CreateCompatibleDC 失败".into());
            }
            let hbm = CreateCompatibleBitmap(screen_dc, w as i32, h as i32);
            if hbm.is_null() {
                DeleteDC(mem_dc);
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("CreateCompatibleBitmap 失败".into());
            }
            let old = SelectObject(mem_dc, hbm);
            let ok = BitBlt(
                mem_dc,
                0,
                0,
                w as i32,
                h as i32,
                screen_dc,
                rect.left,
                rect.top,
                SRCCOPY | CAPTUREBLT,
            );
            let mut bgra = vec![0u8; w * h * 4];
            let mut bmi = BITMAPINFO {
                bmi_header: BITMAPINFOHEADER {
                    bi_size: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    bi_width: w as i32,
                    bi_height: -(h as i32), // top-down
                    bi_planes: 1,
                    bi_bit_count: 32,
                    bi_compression: BI_RGB,
                    ..Default::default()
                },
                bmi_colors: [0],
            };
            let lines = if ok != 0 {
                GetDIBits(
                    mem_dc,
                    hbm,
                    0,
                    h as u32,
                    bgra.as_mut_ptr().cast(),
                    &mut bmi,
                    DIB_RGB_COLORS,
                )
            } else {
                0
            };
            SelectObject(mem_dc, old);
            DeleteObject(hbm);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            if ok == 0 || lines == 0 {
                return Err("Windows BitBlt/GetDIBits 截屏失败".into());
            }
            Ok((bgra, w, h))
        }
    }

    /// Collect all visible top-level windows owned by `target_pid` + their union rect.
    fn target_windows_for_pid(target_pid: i32) -> (Vec<(*mut c_void, RECT)>, Option<RECT>) {
        #[link(name = "user32")]
        extern "system" {
            fn EnumWindows(lp_enum_func: unsafe extern "system" fn(*mut c_void, isize) -> i32, lparam: isize) -> i32;
            fn IsWindowVisible(hwnd: *mut c_void) -> i32;
            fn IsIconic(hwnd: *mut c_void) -> i32;
        }
        struct Search {
            pid: u32,
            wins: Vec<(*mut c_void, RECT)>,
            union: Option<RECT>,
        }
        unsafe extern "system" fn cb(hwnd: *mut c_void, lparam: isize) -> i32 {
            if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
                return 1;
            }
            let mut wpid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut wpid);
            let ctx = &mut *(lparam as *mut Search);
            if wpid != ctx.pid {
                return 1;
            }
            let mut r = RECT::default();
            if GetWindowRect(hwnd, &mut r) != 0 {
                let w = r.right - r.left;
                let h = r.bottom - r.top;
                if w >= 64 && h >= 64 {
                    ctx.wins.push((hwnd, r));
                    ctx.union = Some(match ctx.union {
                        Some(u) => RECT {
                            left: u.left.min(r.left),
                            top: u.top.min(r.top),
                            right: u.right.max(r.right),
                            bottom: u.bottom.max(r.bottom),
                        },
                        None => r,
                    });
                }
            }
            1
        }
        let mut search = Search {
            pid: target_pid as u32,
            wins: Vec::new(),
            union: None,
        };
        unsafe {
            EnumWindows(cb, (&mut search as *mut Search) as isize);
        }
        (search.wins, search.union)
    }

    /// True occlusion-free Private single-app capture on Windows:
    /// Renders ONLY the target PID's windows offscreen via `PrintWindow(PW_RENDERFULLCONTENT)`
    /// composited onto pure black — NEVER calls desktop `GetDC(NULL)` `BitBlt`, so overlapping
    /// windows (chat popups, password managers, notifications) NEVER leak into frames!
    fn capture_private_pid_windows(target_pid: i32) -> Result<(Vec<u8>, usize, usize, RECT), String> {
        #[link(name = "user32")]
        extern "system" {
            fn PrintWindow(hwnd: *mut c_void, hdc_blt: *mut c_void, flags: u32) -> i32;
        }
        const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;

        if let Some(ident) = current_target_app_identity() {
            if !crate::desktop_input::process_alive_as(ident) {
                return Err("目标应用已退出，私密单应用捕获不会回退全屏".into());
            }
        }
        let (mut wins, union_opt) = target_windows_for_pid(target_pid);
        let union = union_opt
            .ok_or_else(|| "目标应用当前没有可见窗口（隐私单应用模式不会回退全屏）".to_string())?;
        let uw = (union.right - union.left).max(1) as usize;
        let uh = (union.bottom - union.top).max(1) as usize;
        // Pure black canvas (`B=0, G=0, R=0, A=255`)
        let mut canvas = vec![0u8; uw * uh * 4];
        for px in canvas.chunks_exact_mut(4) {
            px[3] = 255;
        }

        // Paint back-to-front (EnumWindows returns front-to-back)
        wins.reverse();
        for (hwnd, r) in wins {
            let ww = (r.right - r.left).max(1) as usize;
            let wh = (r.bottom - r.top).max(1) as usize;
            let mut win_buf = vec![0u8; ww * wh * 4];
            let rendered = unsafe {
                let screen_dc = GetDC(std::ptr::null_mut());
                if screen_dc.is_null() {
                    false
                } else {
                    let mem_dc = CreateCompatibleDC(screen_dc);
                    let bmp = CreateCompatibleBitmap(screen_dc, ww as i32, wh as i32);
                    let old = SelectObject(mem_dc, bmp);
                    let ok = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT) != 0;
                    if ok {
                        let mut bmi = BITMAPINFO::top_down_bgra(ww as i32, wh as i32);
                        GetDIBits(
                            mem_dc,
                            bmp,
                            0,
                            wh as u32,
                            win_buf.as_mut_ptr().cast(),
                            &mut bmi,
                            DIB_RGB_COLORS,
                        );
                    }
                    SelectObject(mem_dc, old);
                    DeleteObject(bmp);
                    DeleteDC(mem_dc);
                    ReleaseDC(std::ptr::null_mut(), screen_dc);
                    ok
                }
            };
            if !rendered {
                continue;
            }
            let ox = (r.left - union.left).max(0) as usize;
            let oy = (r.top - union.top).max(0) as usize;
            for y in 0..wh {
                let dy = oy + y;
                if dy >= uh {
                    break;
                }
                let copy_w = ww.min(uw.saturating_sub(ox));
                let src_off = y * ww * 4;
                let dst_off = (dy * uw + ox) * 4;
                canvas[dst_off..dst_off + copy_w * 4]
                    .copy_from_slice(&win_buf[src_off..src_off + copy_w * 4]);
            }
        }
        Ok((canvas, uw, uh, union))
    }

    /// Check UIA `CurrentIsPassword()` across browsers/Electron/UWP/WPF + fallback Win32 `ES_PASSWORD`.
    fn probe_uia_or_win32_password() -> MaskVerdict {
        // 1. COM UI Automation `CurrentIsPassword` (catches Chrome/Edge/Firefox/Electron/WPF/UWP!)
        let uia_res = (|| -> Option<MaskVerdict> {
            use windows::Win32::System::Com::{
                CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
            };
            use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                let uia: IUIAutomation =
                    CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
                let focused = uia.GetFocusedElement().ok()?;
                let is_pw = focused.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(true);
                if is_pw {
                    if let Ok(rect) = focused.CurrentBoundingRectangle() {
                        let w = (rect.right - rect.left) as f64;
                        let h = (rect.bottom - rect.top) as f64;
                        if w > 0.0 && h > 0.0 {
                            return Some(MaskVerdict::Mask(vec![[
                                rect.left as f64,
                                rect.top as f64,
                                w,
                                h,
                            ]]));
                        }
                    }
                    return Some(MaskVerdict::Hold(
                        "检测到密码框（UIA IsPassword）但无法确定遮罩边界，已暂停发送截屏".into(),
                    ));
                }
                None
            }
        })();
        if let Some(verdict) = uia_res {
            return verdict;
        }
        probe_password_control()
    }

    pub fn current_secure_rects() -> Vec<[f64; 4]> {
        match probe_uia_or_win32_password() {
            MaskVerdict::Mask(rects) => rects,
            MaskVerdict::Hold(_) => vec![[-1e6, -1e6, 2e6, 2e6]],
        }
    }

    fn capture_one(gate: Option<&mut FrameGate>, last_emit: Option<&mut Instant>) -> Result<Option<CapturedDesktopFrame>, String> {
        let _include_own = INCLUDE_OWN.load(Ordering::Acquire);
        let (disp_id, rect, raw, sw, sh) = if let Some(pid) = current_target_app_pid() {
            let (canvas, w, h, union) = capture_private_pid_windows(pid)?;
            (pid as u32, union, canvas, w, h)
        } else {
            let (disp_id, rect) = active_monitor_rect();
            let (raw, sw, sh) = capture_raw_monitor(rect)?;
            (disp_id, rect, raw, sw, sh)
        };
        let (dw, dh) = scaled_frame_size(sw as u32, sh as u32, MAX_EDGE_PX);
        let mut scaled = downscale_bgra(&raw, sw, sh, dw as usize, dh as usize);
        let lw = (rect.right - rect.left).max(1) as f64;
        let lh = (rect.bottom - rect.top).max(1) as f64;

        let changed_rect = if let Some(g) = gate {
            let sample = FrameGate::sample_bgra(&scaled, dw as usize, dh as usize, dw as usize * 4);
            let cr = g.feed(sample, dw, dh);
            let heartbeat = last_emit
                .as_ref()
                .map(|t| t.elapsed() >= Duration::from_secs(1))
                .unwrap_or(true);
            if cr.is_none() && !heartbeat {
                return Ok(None);
            }
            if let Some(t) = last_emit {
                *t = Instant::now();
            }
            cr
        } else {
            Some([0, 0, dw, dh])
        };

        match probe_uia_or_win32_password() {
            MaskVerdict::Hold(reason) => {
                shared_ring().set_held(Some(reason));
                return Ok(None);
            }
            MaskVerdict::Mask(rects) => {
                shared_ring().set_held(None);
                redact_bgra_rects(
                    &mut scaled,
                    dw as usize,
                    dh as usize,
                    dw as usize * 4,
                    rect.left as f64,
                    rect.top as f64,
                    lw,
                    lh,
                    &rects,
                );
            }
        }

        let luma_grid: Arc<[u8]> = FrameGate::sample_bgra(&scaled, dw as usize, dh as usize, dw as usize * 4).into();
        let jpeg = encode_bgra_jpeg(&scaled, dw, dh)?;
        Ok(Some(CapturedDesktopFrame {
            seq: 0,
            jpeg,
            luma_grid,
            width: dw,
            height: dh,
            display_id: disp_id,
            origin_x: rect.left as f64,
            origin_y: rect.top as f64,
            logical_w: lw,
            logical_h: lh,
            changed: changed_rect.is_some(),
            changed_rect,
            captured_at: Instant::now(),
        }))
    }

    pub fn start_stream(include_own: bool) -> Result<(), String> {
        INCLUDE_OWN.store(include_own, Ordering::Release);
        if RUNNING.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let my_gen = STREAM_GEN.fetch_add(1, Ordering::AcqRel) + 1;
        std::thread::Builder::new()
            .name("orbit-win32-capture".into())
            .spawn(move || {
                let mut gate = FrameGate::new(FrameGate::DEFAULT_THRESHOLD);
                let mut last_emit = Instant::now() - Duration::from_secs(2);
                while RUNNING.load(Ordering::Acquire) && STREAM_GEN.load(Ordering::Acquire) == my_gen {
                    if let Ok(Some(frame)) = capture_one(Some(&mut gate), Some(&mut last_emit)) {
                        shared_ring().push(frame);
                    }
                    std::thread::sleep(Duration::from_millis(250)); // 4 fps
                }
            })
            .map_err(|e| format!("启动 Windows 截屏线程失败：{e}"))?;
        Ok(())
    }

    pub fn stop_stream() {
        RUNNING.store(false, Ordering::Release);
        STREAM_GEN.fetch_add(1, Ordering::AcqRel);
        shared_ring().clear();
    }

    pub fn set_include_own_windows(include_own: bool) {
        INCLUDE_OWN.store(include_own, Ordering::Release);
    }

    pub fn refresh_stream_filter() {}

    pub fn start_stream_for(include_own: bool, target_pid: Option<i32>) -> Result<(), String> {
        set_target_app_pid(target_pid);
        start_stream(include_own)
    }

    pub fn list_running_apps() -> Vec<RunningDesktopApp> {
        #[link(name = "user32")]
        extern "system" {
            fn EnumWindows(lp_enum_func: unsafe extern "system" fn(*mut c_void, isize) -> i32, lparam: isize) -> i32;
            fn IsWindowVisible(hwnd: *mut c_void) -> i32;
            fn GetWindowTextW(hwnd: *mut c_void, lp_string: *mut u16, n_max_count: i32) -> i32;
        }
        unsafe extern "system" fn cb(hwnd: *mut c_void, lparam: isize) -> i32 {
            if IsWindowVisible(hwnd) == 0 {
                return 1;
            }
            let mut buf = [0u16; 256];
            let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if len <= 0 {
                return 1;
            }
            let title = String::from_utf16_lossy(&buf[..len as usize]).trim().to_string();
            if title.is_empty() {
                return 1;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == 0 || pid == std::process::id() {
                return 1;
            }
            let list = &mut *(lparam as *mut Vec<RunningDesktopApp>);
            if !list.iter().any(|a| a.pid == pid as i32) {
                list.push(RunningDesktopApp {
                    name: title,
                    bundle_id: String::new(),
                    pid: pid as i32,
                });
            }
            1
        }
        let mut out: Vec<RunningDesktopApp> = Vec::new();
        unsafe {
            EnumWindows(cb, (&mut out as *mut Vec<RunningDesktopApp>) as isize);
        }
        out.sort_by_key(|a| a.name.to_lowercase());
        out
    }

    pub fn copy_jpeg_to_clipboard(jpeg_bytes: &[u8]) -> Result<(), String> {
        let tmp = std::env::temp_dir().join(format!("orbit-copy-{}.jpg", std::process::id()));
        std::fs::write(&tmp, jpeg_bytes).map_err(|e| format!("写入临时图片失败：{e}"))?;
        let path_str = tmp.to_string_lossy().replace('\'', "''");
        let ps = format!(
            "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img=[System.Drawing.Image]::FromFile('{path_str}'); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose()"
        );
        let status = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", &ps])
            .status()
            .map_err(|e| format!("调用剪贴板失败：{e}"))?;
        let _ = std::fs::remove_file(&tmp);
        if status.success() {
            Ok(())
        } else {
            Err("写入 Windows 剪贴板失败".into())
        }
    }

    pub fn grab_fresh_frame(max_age: Duration) -> Result<Arc<CapturedDesktopFrame>, String> {
        if let Some(reason) = shared_ring().held_reason() {
            return Err(reason);
        }
        // Fix Private-mode display_id cache-key mismatch: compare against target PID in private mode!
        let target_disp = current_target_app_pid()
            .map(|p| p as u32)
            .unwrap_or_else(|| active_monitor_rect().0);
        if let Some(f) = shared_ring().newest() {
            if f.display_id == target_disp && f.captured_at.elapsed() <= max_age {
                return Ok(f);
            }
        }
        let frame = capture_one(None, None)?
            .ok_or_else(|| "Windows 截屏因密码隐私保护已暂停".to_string())?;
        Ok(shared_ring().push(frame))
    }
}

#[cfg(target_os = "windows")]
#[allow(unused_imports)]
pub use win32::{
    copy_jpeg_to_clipboard, current_secure_rects, grab_fresh_frame, list_running_apps,
    refresh_stream_filter, set_include_own_windows, start_stream, start_stream_for, stop_stream,
};

#[cfg(target_os = "linux")]
mod linux_x11 {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat};

    static RUNNING: AtomicBool = AtomicBool::new(false);
    static STREAM_GEN: AtomicU64 = AtomicU64::new(0);

    fn encode_bgra_jpeg_linux(bgra: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
        let mut rgb = Vec::with_capacity((w * h * 3) as usize);
        for px in bgra.chunks_exact(4) {
            rgb.push(px[2]);
            rgb.push(px[1]);
            rgb.push(px[0]);
        }
        let mut out = Vec::new();
        let enc = jpeg_encoder::Encoder::new(&mut out, 75);
        enc.encode(&rgb, w as u16, h as u16, jpeg_encoder::ColorType::Rgb)
            .map_err(|e| format!("JPEG 编码失败：{e}"))?;
        Ok(out)
    }

    fn capture_one_x11(
        gate: Option<&mut FrameGate>,
        last_emit: Option<&mut Instant>,
    ) -> Result<Option<CapturedDesktopFrame>, String> {
        let (conn, screen_num) = x11rb::connect(None)
            .map_err(|e| format!("无法连接 X11 Display：{e}"))?;
        let screen = &conn.setup().roots[screen_num];
        let root = screen.root;
        let sw = screen.width_in_pixels as usize;
        let sh = screen.height_in_pixels as usize;
        let img = conn
            .get_image(ImageFormat::Z_PIXMAP, root, 0, 0, sw as u16, sh as u16, !0)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        if img.data.len() < sw * sh * 4 {
            return Err("X11 GetImage 返回像素格式非 32bpp".into());
        }
        let (dw, dh) = scaled_frame_size(sw as u32, sh as u32, MAX_EDGE_PX);
        let mut scaled = vec![0u8; (dw * dh * 4) as usize];
        for y in 0..dh as usize {
            let sy = (y * sh) / (dh as usize).max(1);
            for x in 0..dw as usize {
                let sx = (x * sw) / (dw as usize).max(1);
                let src = (sy * sw + sx) * 4;
                let dst = (y * dw as usize + x) * 4;
                scaled[dst..dst + 4].copy_from_slice(&img.data[src..src + 4]);
            }
        }
        let sample = FrameGate::sample_bgra(&scaled, dw as usize, dh as usize, dw as usize * 4);
        let changed_rect = if let Some(g) = gate {
            let cr = g.feed(sample.clone(), dw, dh);
            let hb = last_emit
                .as_ref()
                .map(|t| t.elapsed() >= Duration::from_secs(1))
                .unwrap_or(true);
            if cr.is_none() && !hb {
                return Ok(None);
            }
            if let Some(t) = last_emit {
                *t = Instant::now();
            }
            cr
        } else {
            Some([0, 0, dw, dh])
        };
        let jpeg = encode_bgra_jpeg_linux(&scaled, dw, dh)?;
        Ok(Some(CapturedDesktopFrame {
            seq: 0,
            captured_at: Instant::now(),
            jpeg,
            luma_grid: sample.into(),
            width: dw,
            height: dh,
            display_id: screen_num as u32,
            origin_x: 0.0,
            origin_y: 0.0,
            logical_w: sw as f64,
            logical_h: sh as f64,
            changed_rect,
            changed: changed_rect.is_some(),
        }))
    }

    pub fn current_secure_rects() -> Vec<[f64; 4]> {
        Vec::new()
    }

    pub fn start_stream(_include_own: bool) -> Result<(), String> {
        if RUNNING.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let my_gen = STREAM_GEN.fetch_add(1, Ordering::AcqRel) + 1;
        std::thread::Builder::new()
            .name("orbit-linux-x11-capture".into())
            .spawn(move || {
                let mut gate = FrameGate::new(FrameGate::DEFAULT_THRESHOLD);
                let mut last_emit = Instant::now() - Duration::from_secs(2);
                while RUNNING.load(Ordering::Acquire) && STREAM_GEN.load(Ordering::Acquire) == my_gen {
                    if let Ok(Some(f)) = capture_one_x11(Some(&mut gate), Some(&mut last_emit)) {
                        shared_ring().push(f);
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
            })
            .map_err(|e| format!("启动 Linux X11 捕获线程失败：{e}"))?;
        Ok(())
    }

    pub fn start_stream_for(include_own: bool, target_pid: Option<i32>) -> Result<(), String> {
        set_target_app_pid(target_pid);
        start_stream(include_own)
    }

    pub fn stop_stream() {
        RUNNING.store(false, Ordering::Release);
        STREAM_GEN.fetch_add(1, Ordering::AcqRel);
        shared_ring().clear();
    }

    pub fn set_include_own_windows(_include_own: bool) {}

    pub fn refresh_stream_filter() {}

    pub fn grab_fresh_frame(max_age: Duration) -> Result<Arc<CapturedDesktopFrame>, String> {
        if let Some(reason) = shared_ring().held_reason() {
            return Err(reason);
        }
        if let Some(f) = shared_ring().newest() {
            if f.captured_at.elapsed() <= max_age {
                return Ok(f);
            }
        }
        let frame = capture_one_x11(None, None)?
            .ok_or_else(|| "Linux 截屏暂未返回画面".to_string())?;
        Ok(shared_ring().push(frame))
    }

    pub fn list_running_apps() -> Vec<RunningDesktopApp> {
        let mut out = Vec::new();
        if let Ok(entries) = std::fs::read_dir("/proc") {
            for entry in entries.flatten() {
                let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else {
                    continue;
                };
                if pid <= 1 || pid == std::process::id() as i32 {
                    continue;
                }
                if let Ok(comm) = std::fs::read_to_string(entry.path().join("comm")) {
                    let name = comm.trim().to_string();
                    if !name.is_empty() && !out.iter().any(|a: &RunningDesktopApp| a.pid == pid) {
                        out.push(RunningDesktopApp {
                            name,
                            bundle_id: String::new(),
                            pid,
                        });
                    }
                }
            }
        }
        out.sort_by_key(|a| a.name.to_lowercase());
        out.truncate(80);
        out
    }

    pub fn copy_jpeg_to_clipboard(jpeg_bytes: &[u8]) -> Result<(), String> {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut child = Command::new("xclip")
            .args(["-selection", "clipboard", "-t", "image/jpeg"])
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| format!("调用 xclip 复制图片失败：{e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(jpeg_bytes).map_err(|e| e.to_string())?;
        }
        let status = child.wait().map_err(|e| e.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err("xclip 写入剪贴板失败".into())
        }
    }
}

#[cfg(target_os = "linux")]
#[allow(unused_imports)]
pub use linux_x11::{
    copy_jpeg_to_clipboard, current_secure_rects, grab_fresh_frame, list_running_apps,
    refresh_stream_filter, set_include_own_windows, start_stream, start_stream_for, stop_stream,
};

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
#[allow(dead_code)]
pub fn current_secure_rects() -> Vec<[f64; 4]> {
    Vec::new()
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
#[allow(dead_code)]
pub fn start_stream(_include_own: bool) -> Result<(), String> {
    Err("桌面捕获目前支持 macOS、Windows 与 Linux".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn start_stream_for(_include_own: bool, target_pid: Option<i32>) -> Result<(), String> {
    set_target_app_pid(target_pid);
    Err("桌面捕获目前支持 macOS、Windows 与 Linux".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn stop_stream() {}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn set_include_own_windows(_include_own: bool) {}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn refresh_stream_filter() {}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn grab_fresh_frame(_max_age: Duration) -> Result<Arc<CapturedDesktopFrame>, String> {
    Err("桌面捕获目前支持 macOS、Windows 与 Linux".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn list_running_apps() -> Vec<RunningDesktopApp> {
    Vec::new()
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn copy_jpeg_to_clipboard(_jpeg_bytes: &[u8]) -> Result<(), String> {
    Err("剪贴板图片复制仅支持桌面平台".into())
}

/// Crop `[x, y, w, h]` from a captured JPEG and copy the resulting image to the OS clipboard
/// (Freefall `copy X Y W H` command).
pub fn copy_region_to_clipboard(jpeg_bytes: &[u8], rect: [u32; 4]) -> Result<(), String> {
    let (cropped, _, _, _) = crop_jpeg_region(jpeg_bytes, rect, 0, None, 90)
        .ok_or_else(|| "裁剪区域超出屏幕范围".to_string())?;
    copy_jpeg_to_clipboard(&cropped)
}

#[tauri::command]
pub fn desktop_list_running_apps() -> Vec<RunningDesktopApp> {
    list_running_apps()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_gate_detects_small_localized_change_and_accumulates_baseline() {
        let mut gate = FrameGate::new(6);
        let w = 640usize;
        let h = 400usize;
        let mut buf = vec![100u8; w * h * 4];
        let g1 = FrameGate::sample_bgra(&buf, w, h, w * 4);
        assert_eq!(gate.feed(g1, w as u32, h as u32), Some([0, 0, w as u32, h as u32]));

        // Identical frame -> None
        let g2 = FrameGate::sample_bgra(&buf, w, h, w * 4);
        assert_eq!(gate.feed(g2, w as u32, h as u32), None);

        // Small patch around (320, 200)
        for y in 195..215 {
            for x in 310..340 {
                let o = (y * w + x) * 4;
                buf[o] = 220;
                buf[o + 1] = 220;
                buf[o + 2] = 220;
            }
        }
        let g3 = FrameGate::sample_bgra(&buf, w, h, w * 4);
        let rect = gate.feed(g3, w as u32, h as u32).expect("must detect localized patch");
        assert!(rect[0] <= 315 && rect[0] + rect[2] >= 335);
        assert!(rect[1] <= 200 && rect[1] + rect[3] >= 210);
    }

    #[test]
    fn redact_bgra_blacks_out_password_field_with_margin() {
        let w = 100usize;
        let h = 100usize;
        let mut buf = vec![200u8; w * h * 4];
        redact_bgra_rects(&mut buf, w, h, w * 4, 0.0, 0.0, 100.0, 100.0, &[[20.0, 30.0, 10.0, 10.0]]);
        // Inside masked box (25, 35) must be black (0, 0, 0, 255)
        let o_in = (35 * w + 25) * 4;
        assert_eq!(&buf[o_in..o_in + 4], &[0, 0, 0, 255]);
        // Outside margin (5, 5) stays untouched
        let o_out = (5 * w + 5) * 4;
        assert_eq!(&buf[o_out..o_out + 4], &[200, 200, 200, 200]);
    }

    #[test]
    fn scaled_size_fits_max_edge_without_upscaling() {
        assert_eq!(scaled_frame_size(3456, 2234, 1280), (1280, 826));
        assert_eq!(scaled_frame_size(800, 600, 1280), (800, 600));
    }

    #[test]
    fn diff_grids_always_sends_first_frame_and_catches_changes_across_heartbeats() {
        let w = 640usize;
        let h = 400usize;
        let mut buf = vec![80u8; w * h * 4];
        let g1 = FrameGate::sample_bgra(&buf, w, h, w * 4);
        // First frame (prev = None) ALWAYS returns full change (never drops initial screen!)
        let (frac1, rect1) = FrameGate::diff_grids(None, &g1, w as u32, h as u32, 16);
        assert_eq!(frac1, 1.0);
        assert_eq!(rect1, Some([0, 0, w as u32, h as u32]));

        // Identical frame returns (0.0, None)
        let (frac_same, rect_same) = FrameGate::diff_grids(Some(&g1), &g1, w as u32, h as u32, 16);
        assert_eq!(frac_same, 0.0);
        assert_eq!(rect_same, None);

        // Localized edit compared against last SENT grid still triggers even on a later heartbeat!
        for y in 40..80 {
            for x in 60..140 {
                let o = (y * w + x) * 4;
                buf[o] = 240;
                buf[o + 1] = 240;
                buf[o + 2] = 240;
            }
        }
        let g2 = FrameGate::sample_bgra(&buf, w, h, w * 4);
        let (frac2, rect2) = FrameGate::diff_grids(Some(&g1), &g2, w as u32, h as u32, 16);
        assert!(frac2 > 0.0 && frac2 < 0.25, "expected localized frac, got {frac2}");
        let r = rect2.expect("localized change box");
        assert!(r[0] <= 65 && r[0] + r[2] >= 135);
    }
}
