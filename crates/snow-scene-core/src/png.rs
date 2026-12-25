//! PNG 编解码与对比（仅测试和开发工具启用，不进发布二进制）。

use crate::raster::Canvas;

pub fn encode(canvas: &Canvas) -> Vec<u8> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, canvas.w as u32, canvas.h as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().expect("write png header");
        writer
            .write_image_data(&canvas.rgba)
            .expect("write png data");
    }
    out
}

pub fn decode(bytes: &[u8]) -> Result<Canvas, String> {
    let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("png header: {e}"))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("png frame: {e}"))?;
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return Err(format!(
            "expected 8-bit RGBA, got {:?}/{:?}",
            info.color_type, info.bit_depth
        ));
    }
    let (w, h) = (info.width as usize, info.height as usize);
    buf.truncate(w * h * 4);
    Ok(Canvas { w, h, rgba: buf })
}

/// 两张画布的逐像素差异。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Diff {
    pub max_channel_delta: u8,
    pub mean_abs_delta: f32,
    pub differing_pixels: usize,
    pub pixels: usize,
}

/// 尺寸必须一致；返回每个通道的最大差、平均绝对差和有差异的像素数。
pub fn diff(a: &Canvas, b: &Canvas) -> Result<Diff, String> {
    if a.w != b.w || a.h != b.h {
        return Err(format!("size mismatch: {}x{} vs {}x{}", a.w, a.h, b.w, b.h));
    }
    let mut max = 0u8;
    let mut sum = 0u64;
    let mut differing = 0usize;
    for (pa, pb) in a
        .rgba
        .as_chunks::<4>()
        .0
        .iter()
        .zip(b.rgba.as_chunks::<4>().0.iter())
    {
        let mut pixel_diff = false;
        for k in 0..4 {
            let d = pa[k].abs_diff(pb[k]);
            max = max.max(d);
            sum += d as u64;
            pixel_diff |= d > 0;
        }
        if pixel_diff {
            differing += 1;
        }
    }
    let channels = (a.w * a.h * 4) as f32;
    Ok(Diff {
        max_channel_delta: max,
        mean_abs_delta: sum as f32 / channels,
        differing_pixels: differing,
        pixels: a.w * a.h,
    })
}

/// 把多张同尺寸画布拼成一张联系表（contact sheet）。
pub fn contact_sheet(tiles: &[Canvas], cols: usize, gap: usize, fill: [u8; 4]) -> Canvas {
    if tiles.is_empty() {
        return Canvas::new(1, 1, fill);
    }
    let (tw, th) = (tiles[0].w, tiles[0].h);
    let rows = tiles.len().div_ceil(cols);
    let w = cols * tw + (cols + 1) * gap;
    let h = rows * th + (rows + 1) * gap;
    let mut out = Canvas::new(w, h, fill);
    for (i, tile) in tiles.iter().enumerate() {
        let ox = gap + (i % cols) * (tw + gap);
        let oy = gap + (i / cols) * (th + gap);
        for y in 0..tile.h.min(th) {
            let src = y * tile.w * 4;
            let dst = ((oy + y) * w + ox) * 4;
            let len = tile.w.min(tw) * 4;
            out.rgba[dst..dst + len].copy_from_slice(&tile.rgba[src..src + len]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_round_trip() {
        let mut c = Canvas::new(5, 3, [1, 2, 3, 255]);
        c.rgba[0..4].copy_from_slice(&[200, 100, 50, 128]);
        let bytes = encode(&c);
        assert!(bytes.starts_with(&[0x89, b'P', b'N', b'G']));
        let back = decode(&bytes).expect("decode");
        assert_eq!(back, c);
    }

    #[test]
    fn diff_counts_differences() {
        let a = Canvas::new(2, 1, [0, 0, 0, 0]);
        let mut b = a.clone();
        b.rgba[0] = 9;
        b.rgba[4] = 3;
        let d = diff(&a, &b).unwrap();
        assert_eq!(d.max_channel_delta, 9);
        assert_eq!(d.differing_pixels, 2);
        assert!(d.mean_abs_delta > 0.0);
        assert!(diff(&a, &Canvas::new(3, 1, [0, 0, 0, 0])).is_err());
    }

    #[test]
    fn contact_sheet_places_tiles() {
        let a = Canvas::new(2, 2, [255, 0, 0, 255]);
        let b = Canvas::new(2, 2, [0, 255, 0, 255]);
        let sheet = contact_sheet(
            &[a.clone(), b.clone(), a.clone(), b.clone(), a],
            2,
            1,
            [0, 0, 0, 255],
        );
        assert_eq!((sheet.w, sheet.h), (7, 10));
        assert_eq!(sheet.pixel(1, 1), [255, 0, 0, 255]);
        assert_eq!(sheet.pixel(4, 1), [0, 255, 0, 255]);
        assert_eq!(sheet.pixel(3, 1), [0, 0, 0, 255]);
    }
}
