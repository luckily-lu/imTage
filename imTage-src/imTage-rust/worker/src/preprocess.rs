use anyhow::{Context, Result, bail, ensure};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, RgbImage};
use std::{
    fs::File,
    io::{Cursor, Read},
    path::Path,
};

pub const SIDE: usize = 384;
pub const ELEMENTS: usize = 3 * SIDE * SIDE;
const BYTE_LIMIT: u64 = 32 * 1024 * 1024;
const PIXEL_LIMIT: u64 = 40_000_000;

pub fn tensor(path: &Path) -> Result<Vec<f32>> {
    let mut pixels = vec![0.0; ELEMENTS];
    tensor_into(path, &mut pixels)?;
    Ok(pixels)
}

pub fn tensor_into(path: &Path, tensor: &mut [f32]) -> Result<()> {
    let mut bytes = Vec::new();
    File::open(path)
        .context("open image")?
        .take(BYTE_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        !bytes.is_empty() && bytes.len() as u64 <= BYTE_LIMIT,
        "image_bytes_limit"
    );
    let format = image::guess_format(&bytes)?;
    match format {
        ImageFormat::Png => check_png(&bytes)?,
        ImageFormat::Jpeg => check_jpeg(&bytes)?,
        _ => bail!("image_format"),
    }
    let mut decoder = ImageReader::with_format(Cursor::new(&bytes), format).into_decoder()?;
    let (w, h) = decoder.dimensions();
    ensure!(
        w > 0 && h > 0 && u64::from(w) * u64::from(h) <= PIXEL_LIMIT,
        "image_pixels_limit"
    );
    let orientation = decoder.orientation()?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    bicubic_chw(&white_background(image), tensor);
    Ok(())
}

fn check_png(bytes: &[u8]) -> Result<()> {
    let mut rest = bytes.get(8..).context("image_decode_failed")?;
    while rest.len() >= 12 {
        let length = u32::from_be_bytes(rest[..4].try_into()?) as usize;
        ensure!(length <= rest.len() - 12, "image_decode_failed");
        let kind = &rest[4..8];
        ensure!(kind != b"acTL", "image_multiframe");
        let crc = u32::from_be_bytes(rest[8 + length..12 + length].try_into()?);
        ensure!(
            crc32fast::hash(&rest[4..8 + length]) == crc,
            "png_crc_mismatch"
        );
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
            return RgbImage::from_fn(gray.width(), gray.height(), |x, y| {
                image::Rgb([gray.get_pixel(x, y)[0].min(255) as u8; 3])
            });
        }
        return image.into_rgb8();
    }
    let rgba = image.into_rgba8();
    RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let pixel = rgba.get_pixel(x, y);
        let alpha = u32::from(pixel[3]);
        image::Rgb(std::array::from_fn(|c| {
            ((u32::from(pixel[c]) * alpha + 255 * (255 - alpha) + 127) / 255) as u8
        }))
    })
}

struct Kernel {
    first: usize,
    weights: Vec<i32>,
}

const PRECISION: i32 = 1 << 22;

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

fn kernels(length: usize) -> Vec<Kernel> {
    let scale = length as f64 / SIDE as f64;
    let radius = scale.max(1.0);
    (0..SIDE)
        .map(|out| {
            let center = (out as f64 + 0.5) * scale;
            let first = (center - 2.0 * radius + 0.5).max(0.0) as usize;
            let end = ((center + 2.0 * radius + 0.5) as usize).min(length);
            let weight = |i: usize| cubic((i as f64 - center + 0.5) / radius);
            let total: f64 = (first..end).map(weight).sum();
            let weights = (first..end)
                .map(|i| (weight(i) / total * f64::from(PRECISION)).round() as i32)
                .collect();
            Kernel { first, weights }
        })
        .collect()
}

fn horizontal_pixel(kernel: &Kernel, pixels: &[u8]) -> [u8; 3] {
    let mut sums = [i64::from(PRECISION / 2); 3];
    for (pixel, &weight) in pixels[kernel.first * 3..]
        .chunks_exact(3)
        .zip(&kernel.weights)
    {
        for c in 0..3 {
            sums[c] += i64::from(pixel[c]) * i64::from(weight);
        }
    }
    sums.map(|v| (v >> 22).clamp(0, 255) as u8)
}

fn bicubic_chw(image: &RgbImage, tensor: &mut [f32]) {
    debug_assert_eq!(tensor.len(), ELEMENTS);
    // Pillow's bicubic filter expands when downsampling, rounds to 22-bit fixed point,
    // and clips each separable pass to uint8 before running the next pass.
    let (w, h) = (image.width() as usize, image.height() as usize);
    let horizontal = kernels(w);
    let vertical = kernels(h);
    // Tile intermediate rows to bound scratch space for unusually tall inputs.
    let max_columns = (16 * 1024 * 1024 / (3 * h)).clamp(1, SIDE);
    for start in (0..SIDE).step_by(max_columns) {
        let end = SIDE.min(start + max_columns);
        let stride = 3 * (end - start);
        let mut rows = Vec::with_capacity(h * stride);
        for source_row in image.as_raw().chunks_exact(3 * w) {
            for kernel in &horizontal[start..end] {
                rows.extend_from_slice(&horizontal_pixel(kernel, source_row));
            }
        }
        for (y, kernel) in vertical.iter().enumerate() {
            // Accumulate adjacent channels across each source row so the compiler can
            // vectorize the vertical pass. Retain 64-bit sums for arbitrary image sizes.
            let mut sums = [i64::from(PRECISION / 2); 3 * SIDE];
            let source = &rows[kernel.first * stride..];
            for (&weight, row) in kernel.weights.iter().zip(source.chunks_exact(stride)) {
                for (sum, &byte) in sums[..stride].iter_mut().zip(row) {
                    *sum += i64::from(weight) * i64::from(byte);
                }
            }
            for (x, rgb) in sums[..stride].chunks_exact(3).enumerate() {
                for (c, &sum) in rgb.iter().enumerate() {
                    let value = (sum >> 22).clamp(0, 255) as u8;
                    tensor[c * SIDE * SIDE + y * SIDE + start + x] =
                        (f32::from(value) / 255.0 - 0.5) / 0.5;
                }
            }
        }
    }
}
