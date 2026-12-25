#![allow(clippy::chunks_exact_to_as_chunks)]

use anyhow::{Context, Result, bail, ensure};
use image::{AnimationDecoder, DynamicImage, ImageDecoder, ImageFormat, ImageReader, RgbImage};
use std::{
    cell::RefCell,
    fs::File,
    io::{Cursor, Read},
    path::Path,
};

pub const SIDE: usize = 384;
pub const ELEMENTS: usize = 3 * SIDE * SIDE;
const STATIC_BYTE_LIMIT: u64 = 256 * 1024 * 1024;
const STATIC_PIXEL_LIMIT: u64 = 300_000_000;
const ANIMATED_BYTE_LIMIT: u64 = 128 * 1024 * 1024;
const ANIMATED_PIXEL_LIMIT: u64 = 100_000_000;
const PRECISION: i32 = 1 << 22;

const NORM_LUT: [f32; 256] = {
    let mut lut = [0.0_f32; 256];
    let mut i = 0;
    while i < 256 {
        lut[i] = (i as f32 / 255.0 - 0.5) / 0.5;
        i += 1;
    }
    lut
};

thread_local! {
    static SCRATCH: RefCell<(Vec<u8>, Vec<u8>)> = const { RefCell::new((Vec::new(), Vec::new())) };
}

pub fn tensor(path: &Path) -> Result<Vec<f32>> {
    let mut pixels = vec![0.0; ELEMENTS];
    tensor_into(path, &mut pixels)?;
    Ok(pixels)
}

pub fn tensor_into(path: &Path, tensor: &mut [f32]) -> Result<()> {
    SCRATCH.with(|cell| {
        let mut guard = cell.borrow_mut();
        let (bytes, rows) = &mut *guard;
        bytes.clear();
        static LARGE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let file = File::open(path).context("open image")?;
        #[cfg(windows)]
        let mut file = file;
        #[cfg(windows)]
        if let Some(header) = crate::large_jpeg::probe(&mut file)? {
            let _slot = LARGE.lock().unwrap_or_else(|e| e.into_inner());
            let image = crate::large_jpeg::Decoder::new(file, header)?.reduced()?;
            bicubic_chw(&image.into_rgb8(), tensor, rows);
            return Ok(());
        }
        if let Ok(meta) = file.metadata() {
            let cap = meta.len().min(STATIC_BYTE_LIMIT + 1) as usize;
            if bytes.capacity() < cap {
                bytes.reserve(cap - bytes.len());
            }
        }
        file.take(STATIC_BYTE_LIMIT + 1).read_to_end(bytes)?;
        ensure!(
            !bytes.is_empty() && bytes.len() as u64 <= STATIC_BYTE_LIMIT,
            "image_bytes_limit"
        );
        let format = image::guess_format(bytes)?;
        let image = match format {
            ImageFormat::Gif => {
                ensure!(bytes.len() as u64 <= ANIMATED_BYTE_LIMIT, "image_bytes_limit");
                let decoder = image::codecs::gif::GifDecoder::new(Cursor::new(bytes.as_slice()))?;
                let (w, h) = decoder.dimensions();
                ensure!(
                    w > 0 && h > 0 && u64::from(w) * u64::from(h) <= ANIMATED_PIXEL_LIMIT,
                    "image_pixels_limit"
                );
                let _budget = (u64::from(w) * u64::from(h) > 40_000_000 || bytes.len() > 32 * 1024 * 1024)
                    .then(|| LARGE.lock().unwrap_or_else(|e| e.into_inner()));
                let first = decoder
                    .into_frames()
                    .next()
                    .transpose()?
                    .context("image_decode_failed")?;
                DynamicImage::ImageRgba8(first.into_buffer())
            }
            ImageFormat::Png => {
                check_png(bytes)?;
                let mut d = image::codecs::png::PngDecoder::new(Cursor::new(bytes.as_slice()))?;
                let (w, h) = d.dimensions();
                let is_apng = d.is_apng()?;
                let pixel_limit = if is_apng { ANIMATED_PIXEL_LIMIT } else { STATIC_PIXEL_LIMIT };
                if is_apng {
                    ensure!(bytes.len() as u64 <= ANIMATED_BYTE_LIMIT, "image_bytes_limit");
                }
                ensure!(
                    w > 0 && h > 0 && u64::from(w) * u64::from(h) <= pixel_limit,
                    "image_pixels_limit"
                );
                let _budget = (u64::from(w) * u64::from(h) > 40_000_000 || bytes.len() > 32 * 1024 * 1024)
                    .then(|| LARGE.lock().unwrap_or_else(|e| e.into_inner()));
                let orientation = d.orientation()?;
                let mut img = if is_apng {
                    let first = d
                        .apng()?
                        .into_frames()
                        .next()
                        .transpose()?
                        .context("image_decode_failed")?;
                    DynamicImage::ImageRgba8(first.into_buffer())
                } else {
                    DynamicImage::from_decoder(d)?
                };
                img.apply_orientation(orientation);
                img
            }
            ImageFormat::WebP => {
                let mut d = image::codecs::webp::WebPDecoder::new(Cursor::new(bytes.as_slice()))?;
                let (w, h) = d.dimensions();
                let is_anim = d.has_animation();
                let pixel_limit = if is_anim { ANIMATED_PIXEL_LIMIT } else { STATIC_PIXEL_LIMIT };
                if is_anim {
                    ensure!(bytes.len() as u64 <= ANIMATED_BYTE_LIMIT, "image_bytes_limit");
                }
                ensure!(
                    w > 0 && h > 0 && u64::from(w) * u64::from(h) <= pixel_limit,
                    "image_pixels_limit"
                );
                let _budget = (u64::from(w) * u64::from(h) > 40_000_000 || bytes.len() > 32 * 1024 * 1024)
                    .then(|| LARGE.lock().unwrap_or_else(|e| e.into_inner()));
                let orientation = d.orientation()?;
                let mut img = if is_anim {
                    let first = d
                        .into_frames()
                        .next()
                        .transpose()?
                        .context("image_decode_failed")?;
                    DynamicImage::ImageRgba8(first.into_buffer())
                } else {
                    DynamicImage::from_decoder(d)?
                };
                img.apply_orientation(orientation);
                img
            }
            ImageFormat::Jpeg => {
                check_jpeg(bytes)?;
                let mut decoder = ImageReader::with_format(Cursor::new(bytes.as_slice()), format).into_decoder()?;
                let (w, h) = decoder.dimensions();
                ensure!(
                    w > 0 && h > 0 && u64::from(w) * u64::from(h) <= STATIC_PIXEL_LIMIT,
                    "image_pixels_limit"
                );
                let _budget = (u64::from(w) * u64::from(h) > 40_000_000 || bytes.len() > 32 * 1024 * 1024)
                    .then(|| LARGE.lock().unwrap_or_else(|e| e.into_inner()));
                let orientation = decoder.orientation()?;
                let mut img = DynamicImage::from_decoder(decoder)?;
                img.apply_orientation(orientation);
                img
            }
            _ => bail!("image_format"),
        };
        bicubic_chw(&white_background(image), tensor, rows);
        if bytes.capacity() > 32 * 1024 * 1024 {
            *bytes = Vec::new();
        }
        Ok(())
    })
}

fn check_png(bytes: &[u8]) -> Result<()> {
    let mut rest = bytes.get(8..).context("image_decode_failed")?;
    while rest.len() >= 12 {
        let length = u32::from_be_bytes(rest[..4].try_into()?) as usize;
        ensure!(length <= rest.len() - 12, "image_decode_failed");
        let kind = &rest[4..8];
        // The `png` decoder validates every IDAT chunk CRC32 during inflate; skip hashing
        // the multi-megabyte compressed pixel stream twice while still validating header/ancillary chunks.
        if kind != b"IDAT" && kind != b"fdAT" {
            let crc = u32::from_be_bytes(rest[8 + length..12 + length].try_into()?);
            ensure!(
                crc32fast::hash(&rest[4..8 + length]) == crc,
                "png_crc_mismatch"
            );
        }
        if kind == b"IEND" {
            return Ok(());
        }
        rest = &rest[12 + length..];
    }
    bail!("image_decode_failed")
}

fn check_jpeg(bytes: &[u8]) -> Result<()> {
    // MPF in an APP2 segment identifies a multi-picture file, even with a .jpg extension.
    let mut rest = bytes.get(2..).context("image_decode_failed")?;
    while rest.len() >= 4 {
        ensure!(rest[0] == 0xff, "image_decode_failed");
        if rest[1] == 0xff {
            rest = &rest[1..];
            continue;
        }
        if rest[1] == 0xda {
            // The EOI normally occupies the final two bytes. Trailing metadata is allowed.
            ensure!(
                rest.windows(2).rev().any(|w| w == [0xff, 0xd9]),
                "truncated_jpeg"
            );
            return Ok(());
        }
        let length = usize::from(u16::from_be_bytes([rest[2], rest[3]]));
        ensure!(
            length >= 2 && length <= rest.len() - 2,
            "image_decode_failed"
        );
        ensure!(
            rest[1] != 0xe2 || !rest[4..length + 2].starts_with(b"MPF\0"),
            "image_multiframe"
        );
        rest = &rest[2 + length..];
    }
    bail!("image_decode_failed")
}

fn white_background(image: DynamicImage) -> RgbImage {
    if !image.color().has_alpha() {
        // Pillow opens 16-bit grayscale PNG as I;16. Conversion to RGB clamps it to u8.
        if let DynamicImage::ImageLuma16(gray) = image {
            let (w, h) = gray.dimensions();
            let raw = gray.as_raw();
            let mut out = Vec::with_capacity(raw.len() * 3);
            for &px in raw {
                let v = px.min(255) as u8;
                out.push(v);
                out.push(v);
                out.push(v);
            }
            return RgbImage::from_raw(w, h, out).expect("rgb buffer size");
        }
        return image.into_rgb8();
    }
    let rgba = image.into_rgba8();
    let (w, h) = rgba.dimensions();
    let mut out = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for px in rgba.as_raw().chunks_exact(4) {
        let alpha = u32::from(px[3]);
        if alpha == 255 {
            out.push(px[0]);
            out.push(px[1]);
            out.push(px[2]);
        } else if alpha == 0 {
            out.push(255);
            out.push(255);
            out.push(255);
        } else {
            let bg = 255 * (255 - alpha) + 127;
            out.push(((u32::from(px[0]) * alpha + bg) / 255) as u8);
            out.push(((u32::from(px[1]) * alpha + bg) / 255) as u8);
            out.push(((u32::from(px[2]) * alpha + bg) / 255) as u8);
        }
    }
    RgbImage::from_raw(w, h, out).expect("rgb buffer size")
}

struct FlatKernels {
    /// (first_source_index, weight_slice_start, weight_slice_len) per output coordinate.
    spans: [(usize, usize, usize); SIDE],
    weights: Vec<i32>,
}

#[inline]
fn cubic(x: f64) -> f64 {
    let x = x.abs();
    if x < 1.0 {
        ((1.5 * x - 2.5) * x) * x + 1.0
    } else if x < 2.0 {
        ((-0.5 * x + 2.5) * x - 4.0) * x + 2.0
    } else {
        0.0
    }
}

fn kernels(length: usize) -> FlatKernels {
    let scale = length as f64 / SIDE as f64;
    let radius = scale.max(1.0);
    let est_taps = ((4.0 * radius).ceil() as usize + 2).min(length);
    let mut weights = Vec::with_capacity(SIDE * est_taps);
    let mut spans = [(0usize, 0usize, 0usize); SIDE];
    for (out, slot) in spans.iter_mut().enumerate() {
        let center = (out as f64 + 0.5) * scale;
        let first = (center - 2.0 * radius + 0.5).max(0.0) as usize;
        let end = ((center + 2.0 * radius + 0.5) as usize).min(length);
        let weight = |i: usize| cubic((i as f64 - center + 0.5) / radius);
        let total: f64 = (first..end).map(weight).sum();
        let inv_total = f64::from(PRECISION) / total;
        let w_start = weights.len();
        for i in first..end {
            weights.push((weight(i) * inv_total).round() as i32);
        }
        *slot = (first, w_start, weights.len() - w_start);
    }
    FlatKernels { spans, weights }
}

#[inline]
fn horizontal_pixel(first: usize, weights: &[i32], pixels: &[u8]) -> [u8; 3] {
    // Max possible intermediate sum <= 1.15 * 255 * 2^22 + 2^21 ~= 1.23e9 < i32::MAX (2.14e9).
    let (mut r, mut g, mut b) = (PRECISION / 2, PRECISION / 2, PRECISION / 2);
    let start = first * 3;
    let end = start + weights.len() * 3;
    let slice = if end <= pixels.len() {
        &pixels[start..end]
    } else {
        &pixels[start..]
    };
    for (px, &w) in slice.chunks_exact(3).zip(weights) {
        r += i32::from(px[0]) * w;
        g += i32::from(px[1]) * w;
        b += i32::from(px[2]) * w;
    }
    [
        (r >> 22).clamp(0, 255) as u8,
        (g >> 22).clamp(0, 255) as u8,
        (b >> 22).clamp(0, 255) as u8,
    ]
}

fn bicubic_chw(image: &RgbImage, tensor: &mut [f32], rows: &mut Vec<u8>) {
    debug_assert_eq!(tensor.len(), ELEMENTS);
    // Pillow's bicubic filter expands when downsampling, rounds to 22-bit fixed point,
    // and clips each separable pass to uint8 before running the next pass.
    let (w, h) = (image.width() as usize, image.height() as usize);
    let horizontal = kernels(w);
    let vertical = kernels(h);
    let plane = SIDE * SIDE;
    // Tile intermediate rows to bound scratch space for unusually tall inputs.
    let max_columns = (16 * 1024 * 1024 / (3 * h)).clamp(1, SIDE);
    for start in (0..SIDE).step_by(max_columns) {
        let end = SIDE.min(start + max_columns);
        let stride = 3 * (end - start);
        rows.clear();
        let need = h * stride;
        if rows.capacity() < need {
            rows.reserve(need - rows.len());
        }
        for source_row in image.as_raw().chunks_exact(3 * w) {
            for &(first, w_off, w_len) in &horizontal.spans[start..end] {
                let ws = &horizontal.weights[w_off..w_off + w_len];
                rows.extend_from_slice(&horizontal_pixel(first, ws, source_row));
            }
        }
        for (y, &(first, w_off, w_len)) in vertical.spans.iter().enumerate() {
            let mut sums = [PRECISION / 2; 3 * SIDE];
            let source = &rows[first * stride..];
            let ws = &vertical.weights[w_off..w_off + w_len];
            for (&weight, row) in ws.iter().zip(source.chunks_exact(stride)) {
                for (sum, &byte) in sums[..stride].iter_mut().zip(row) {
                    *sum += weight * i32::from(byte);
                }
            }
            let row_off = y * SIDE + start;
            for (x, rgb) in sums[..stride].chunks_exact(3).enumerate() {
                tensor[row_off + x] = NORM_LUT[(rgb[0] >> 22).clamp(0, 255) as usize];
                tensor[plane + row_off + x] = NORM_LUT[(rgb[1] >> 22).clamp(0, 255) as usize];
                tensor[2 * plane + row_off + x] = NORM_LUT[(rgb[2] >> 22).clamp(0, 255) as usize];
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Delay, Frame, RgbaImage, codecs::gif::GifEncoder};

    #[test]
    fn preprocess_supports_animated_gif_first_frame() -> Result<()> {
        let path = std::env::temp_dir().join(format!("imtage-worker-gif-{}.gif", std::process::id()));
        {
            let file = File::create(&path)?;
            let mut enc = GifEncoder::new(file);
            let f1 = Frame::from_parts(
                RgbaImage::from_pixel(32, 24, image::Rgba([255, 0, 0, 128])),
                0,
                0,
                Delay::from_numer_denom_ms(60, 1),
            );
            let f2 = Frame::from_parts(
                RgbaImage::from_pixel(32, 24, image::Rgba([0, 255, 0, 255])),
                0,
                0,
                Delay::from_numer_denom_ms(60, 1),
            );
            enc.encode_frames([f1, f2])?;
        }
        let out = tensor(&path);
        let _ = std::fs::remove_file(&path);
        let vec = out?;
        assert_eq!(vec.len(), ELEMENTS);
        assert!(vec.iter().all(|v| v.is_finite() && *v >= -1.01 && *v <= 1.01));
        Ok(())
    }
}
