//! Fixed 512x512 tile pyramid server backed by PreviewCache (1 GiB LRU).
//! - d == 1: lossless fast PNG (+ ICC) ensuring RGB max diff == 0 against source.
//! - d in {2, 4, 8, 16}: WebP Q92 (+ ICC) via SIMD fast_image_resize.
//! - Giant baseline JPEGs use Windows WIC super-tile scans (<= 4MP per scan) so
//!   up to 16 tiles are populated in a single compressed scan.
//! - Giant PNG / WebP / progressive JPEGs use a single-slot short-TTL decoded
//!   buffer so panning across tiles takes < 2ms with zero re-decodes.

use crate::{
    browse::Query,
    import::{
        LARGE_IMAGE, decode_local_image, file_stamp, read_file_bounded,
        resize_and_encode_webp_with_icc, resize_rgb_fast, resize_rgba_fast, verified_source,
    },
    preview::tile_cache_key,
    store::Host,
};
use anyhow::{Context, Result, ensure};
use bytes::Bytes;
use fast_image_resize::{
    FilterType as FirFilterType, PixelType, ResizeAlg, ResizeOptions, Resizer,
    images::{Image as FirImage, ImageRef as FirImageRef},
};
use image::{DynamicImage, GenericImageView, RgbImage, RgbaImage};
use rusqlite::OptionalExtension;
use std::{
    collections::HashMap,
    fs::File,
    path::Path,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

pub const TILE_SIZE: u32 = 512;
const SUPER_TILES: u32 = 4; // 4x4 = 16 tiles (max 2048x2048 = 4MP per WIC scan)
const DECODED_SLOT_TTL: Duration = Duration::from_secs(15);

type SuperInFlight = OnceLock<std::result::Result<(), String>>;

struct DecodedSlot {
    photo_id: i64,
    bytes: u64,
    mtime: i64,
    image: Arc<DynamicImage>,
    icc: Arc<Vec<u8>>,
    touched: Instant,
}

static SUPER_INFLIGHT: OnceLock<Mutex<HashMap<String, Arc<SuperInFlight>>>> = OnceLock::new();
static DECODED_SLOT: OnceLock<Mutex<Option<DecodedSlot>>> = OnceLock::new();
#[cfg(windows)]
static WIC_READER: OnceLock<Mutex<()>> = OnceLock::new();

fn inflight_map() -> &'static Mutex<HashMap<String, Arc<SuperInFlight>>> {
    SUPER_INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn decoded_slot() -> &'static Mutex<Option<DecodedSlot>> {
    DECODED_SLOT.get_or_init(|| Mutex::new(None))
}

#[cfg(windows)]
fn wic_lock() -> &'static Mutex<()> {
    WIC_READER.get_or_init(|| Mutex::new(()))
}

pub fn clear_decoded_slot() {
    if let Ok(mut guard) = decoded_slot().lock() {
        *guard = None;
    }
}

pub fn parse_tile_coords(div_str: &str, xy_str: &str) -> Result<(u32, u32, u32)> {
    let div: u32 = div_str.parse().context("无效瓦片缩放层级")?;
    ensure!(matches!(div, 1 | 2 | 4 | 8 | 16), "无效瓦片缩放层级");
    let (x_str, y_str) = xy_str.split_once('_').context("无效瓦片坐标")?;
    let tx: u32 = x_str.parse().context("无效瓦片坐标")?;
    let ty: u32 = y_str.parse().context("无效瓦片坐标")?;
    Ok((div, tx, ty))
}

pub fn encode_lossless_tile_png(tile: &DynamicImage, icc: &[u8]) -> Result<Vec<u8>> {
    let (w, h) = tile.dimensions();
    let has_alpha = tile.color().has_alpha();
    let mut info = png::Info::with_size(w, h);
    info.color_type = if has_alpha {
        png::ColorType::Rgba
    } else {
        png::ColorType::Rgb
    };
    if !icc.is_empty() {
        info.icc_profile = Some(icc.into());
    }
    let pixel_bytes = (w as usize) * (h as usize) * if has_alpha { 4 } else { 3 };
    let mut data = Vec::with_capacity(pixel_bytes / 2 + 4096);
    {
        let mut encoder = png::Encoder::with_info(&mut data, info)?;
        encoder.set_compression(png::Compression::Fast);
        encoder.set_filter(png::Filter::Sub);
        let mut writer = encoder.write_header()?;
        if has_alpha {
            let rgba = tile.to_rgba8();
            writer.write_image_data(rgba.as_raw())?;
        } else {
            let rgb = tile.to_rgb8();
            writer.write_image_data(rgb.as_raw())?;
        }
    }
    Ok(data)
}

fn encode_tile(tile: DynamicImage, div: u32, icc: &[u8]) -> Result<Bytes> {
    if div == 1 {
        Ok(Bytes::from(encode_lossless_tile_png(&tile, icc)?))
    } else {
        let (w, h) = tile.dimensions();
        Ok(Bytes::from(resize_and_encode_webp_with_icc(
            tile, w, h, 92.0, icc,
        )?))
    }
}

fn slice_super_image_into_tiles(
    host: &Host,
    photo_id: i64,
    tv: i64,
    bytes: u64,
    mtime: i64,
    div: u32,
    bx: u32,
    by: u32,
    super_img: &DynamicImage,
    icc: &[u8],
    target: (u32, u32),
) -> Result<Option<Bytes>> {
    let (sw, sh) = super_img.dimensions();
    let base_tx = bx * SUPER_TILES;
    let base_ty = by * SUPER_TILES;
    let tiles_x = sw.div_ceil(TILE_SIZE);
    let tiles_y = sh.div_ceil(TILE_SIZE);
    let mut wanted = None;
    for ly in 0..tiles_y {
        let py = ly * TILE_SIZE;
        let th = (sh - py).min(TILE_SIZE);
        for lx in 0..tiles_x {
            let px = lx * TILE_SIZE;
            let tw = (sw - px).min(TILE_SIZE);
            let tx = base_tx + lx;
            let ty = base_ty + ly;
            let key = tile_cache_key(photo_id, tv, bytes, mtime, div, tx, ty);
            if host.preview_cache.get_cached(&key).is_some() && (tx, ty) != target {
                continue;
            }
            let crop = super_img.crop_imm(px, py, tw, th);
            let encoded = encode_tile(crop, div, icc)?;
            host.preview_cache.put_tile(photo_id, &key, &encoded);
            if (tx, ty) == target {
                wanted = Some(encoded);
            }
        }
    }
    Ok(wanted)
}

fn crop_and_scale_super_from_full(
    full: &DynamicImage,
    div: u32,
    sx: u32,
    sy: u32,
    sw: u32,
    sh: u32,
) -> Result<DynamicImage> {
    if div == 1 {
        return Ok(full.crop_imm(sx, sy, sw, sh));
    }
    let (fw, fh) = full.dimensions();
    let src_left = f64::from(sx.saturating_mul(div)).min(f64::from(fw.saturating_sub(1)));
    let src_top = f64::from(sy.saturating_mul(div)).min(f64::from(fh.saturating_sub(1)));
    let src_right = f64::from(sx.saturating_add(sw).saturating_mul(div)).min(f64::from(fw));
    let src_bottom = f64::from(sy.saturating_add(sh).saturating_mul(div)).min(f64::from(fh));
    let src_w = (src_right - src_left).max(1.0);
    let src_h = (src_bottom - src_top).max(1.0);

    let mut resizer = Resizer::new();
    if !full.color().has_alpha() {
        let rgb = full.to_rgb8();
        let src = FirImageRef::new(fw, fh, rgb.as_raw(), PixelType::U8x3)
            .map_err(|e| anyhow::anyhow!("瓦片输入无效: {e}"))?;
        let mut dst = FirImage::new(sw, sh, PixelType::U8x3);
        let opts = ResizeOptions::new()
            .resize_alg(ResizeAlg::Convolution(FirFilterType::CatmullRom))
            .crop(src_left, src_top, src_w, src_h);
        resizer
            .resize(&src, &mut dst, Some(&opts))
            .map_err(|e| anyhow::anyhow!("瓦片 SIMD 缩放失败: {e}"))?;
        let out = RgbImage::from_raw(sw, sh, dst.into_vec()).context("瓦片缓冲尺寸异常")?;
        Ok(DynamicImage::ImageRgb8(out))
    } else {
        let rgba = full.to_rgba8();
        let src = FirImageRef::new(fw, fh, rgba.as_raw(), PixelType::U8x4)
            .map_err(|e| anyhow::anyhow!("瓦片输入无效: {e}"))?;
        let mut dst = FirImage::new(sw, sh, PixelType::U8x4);
        let opts = ResizeOptions::new()
            .resize_alg(ResizeAlg::Convolution(FirFilterType::CatmullRom))
            .use_alpha(true)
            .crop(src_left, src_top, src_w, src_h);
        resizer
            .resize(&src, &mut dst, Some(&opts))
            .map_err(|e| anyhow::anyhow!("瓦片 SIMD 缩放失败: {e}"))?;
        let out = RgbaImage::from_raw(sw, sh, dst.into_vec()).context("瓦片缓冲尺寸异常")?;
        Ok(DynamicImage::ImageRgba8(out))
    }
}

fn load_or_reuse_decoded(
    photo_id: i64,
    path: &Path,
    bytes: u64,
    mtime: i64,
) -> Result<(Arc<DynamicImage>, Arc<Vec<u8>>)> {
    {
        let mut guard = decoded_slot().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = guard.as_mut() {
            if slot.photo_id == photo_id
                && slot.bytes == bytes
                && slot.mtime == mtime
                && slot.touched.elapsed() <= DECODED_SLOT_TTL
            {
                slot.touched = Instant::now();
                return Ok((slot.image.clone(), slot.icc.clone()));
            }
            if slot.touched.elapsed() > DECODED_SLOT_TTL {
                *guard = None;
            }
        }
    }
    let _budget = LARGE_IMAGE.lock().unwrap_or_else(|e| e.into_inner());
    // Re-check after acquiring decode budget in case another worker just decoded it.
    {
        let mut guard = decoded_slot().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = guard.as_mut()
            && slot.photo_id == photo_id
            && slot.bytes == bytes
            && slot.mtime == mtime
        {
            slot.touched = Instant::now();
            return Ok((slot.image.clone(), slot.icc.clone()));
        }
    }
    ensure!(verified_source(path) && file_stamp(path)? == (bytes as i64, mtime), "MEDIA_NOT_FOUND");
    let raw = read_file_bounded(File::open(path).context("MEDIA_NOT_FOUND")?)?;
    let decoded = decode_local_image(&raw)?;
    ensure!(file_stamp(path)? == (bytes as i64, mtime), "MEDIA_NOT_FOUND");
    // Normalize to RGB8/RGBA8 once so subsequent crops are zero-conversion copies.
    let normalized = if decoded.image.color().has_alpha() {
        DynamicImage::ImageRgba8(decoded.image.into_rgba8())
    } else {
        DynamicImage::ImageRgb8(decoded.image.into_rgb8())
    };
    let img = Arc::new(normalized);
    let icc = Arc::new(decoded.icc);
    let mut guard = decoded_slot().lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(DecodedSlot {
        photo_id,
        bytes,
        mtime,
        image: img.clone(),
        icc: icc.clone(),
        touched: Instant::now(),
    });
    Ok((img, icc))
}

fn build_super_tile(
    host: &Host,
    photo_id: i64,
    tv: i64,
    path: &Path,
    format: &str,
    bytes: u64,
    mtime: i64,
    width: u32,
    height: u32,
    div: u32,
    bx: u32,
    by: u32,
    target: (u32, u32),
) -> Result<Option<Bytes>> {
    let level_w = width.div_ceil(div);
    let level_h = height.div_ceil(div);
    let sx = bx.saturating_mul(SUPER_TILES * TILE_SIZE);
    let sy = by.saturating_mul(SUPER_TILES * TILE_SIZE);
    ensure!(sx < level_w && sy < level_h, "瓦片越界");
    let sw = (level_w - sx).min(SUPER_TILES * TILE_SIZE);
    let sh = (level_h - sy).min(SUPER_TILES * TILE_SIZE);

    #[cfg(windows)]
    if format == "jpeg" {
        ensure!(verified_source(path) && file_stamp(path)? == (bytes as i64, mtime), "MEDIA_NOT_FOUND");
        let mut file = File::open(path).context("MEDIA_NOT_FOUND")?;
        if let Some(header) = crate::large_jpeg::probe(&mut file)? {
            ensure!(header.dimensions() == (width, height), "MEDIA_NOT_FOUND");
            let _slot = wic_lock().lock().unwrap_or_else(|e| e.into_inner());
            let decoder = crate::large_jpeg::Decoder::new(file, header)?;
            let super_img = if div <= 8 {
                decoder.region(div, sx, sy, sw, sh)?
            } else {
                // div == 16: read 1/8 via WIC and SIMD downsample 2x.
                let w8 = width.div_ceil(8);
                let h8 = height.div_ceil(8);
                let sx8 = (sx * 2).min(w8.saturating_sub(1));
                let sy8 = (sy * 2).min(h8.saturating_sub(1));
                let sw8 = (sw * 2).min(w8 - sx8).max(1);
                let sh8 = (sh * 2).min(h8 - sy8).max(1);
                let r8 = decoder.region(8, sx8, sy8, sw8, sh8)?;
                if r8.color().has_alpha() {
                    DynamicImage::ImageRgba8(resize_rgba_fast(r8.into_rgba8(), sw, sh)?)
                } else {
                    DynamicImage::ImageRgb8(resize_rgb_fast(r8.into_rgb8(), sw, sh)?)
                }
            };
            ensure!(file_stamp(path)? == (bytes as i64, mtime), "MEDIA_NOT_FOUND");
            return slice_super_image_into_tiles(
                host,
                photo_id,
                tv,
                bytes,
                mtime,
                div,
                bx,
                by,
                &super_img,
                &decoder.header.icc,
                target,
            );
        }
    }

    let (full, icc) = load_or_reuse_decoded(photo_id, path, bytes, mtime)?;
    let super_img = crop_and_scale_super_from_full(&full, div, sx, sy, sw, sh)?;
    slice_super_image_into_tiles(
        host, photo_id, tv, bytes, mtime, div, bx, by, &super_img, &icc, target,
    )
}

pub fn get_tile(
    host: &Host,
    id: i64,
    div: u32,
    tx: u32,
    ty: u32,
    query: &Query,
) -> Result<(Bytes, &'static str, bool)> {
    ensure!(matches!(div, 1 | 2 | 4 | 8 | 16), "无效瓦片缩放层级");
    let (path_str, format, animated, size, mtime, width, height, tv): (
        String,
        String,
        bool,
        u64,
        i64,
        u32,
        u32,
        i64,
    ) = host
        .read_db()?
        .prepare_cached(
            "select path,format,animated,bytes,mtime,width,height,thumb_version
             from photos where id=? and archived=0 and missing=0",
        )?
        .query_row([id], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
            ))
        })
        .optional()?
        .context("MEDIA_NOT_FOUND")?;

    ensure!(!animated, "动图不支持瓦片模式");
    ensure!(width > 0 && height > 0, "MEDIA_NOT_FOUND");

    let req_v = query.get("v").and_then(|v| v.parse::<i64>().ok());
    if let Some(v) = req_v
        && v > 0
        && tv > 0
    {
        ensure!(v == tv, "MEDIA_NOT_FOUND");
    }
    let cacheable = req_v.is_some_and(|v| v > 0);
    let mime = if div == 1 { "image/png" } else { "image/webp" };

    let level_w = width.div_ceil(div);
    let level_h = height.div_ceil(div);
    let max_tx = level_w.div_ceil(TILE_SIZE);
    let max_ty = level_h.div_ceil(TILE_SIZE);
    ensure!(tx < max_tx && ty < max_ty, "无效瓦片坐标");

    let key = tile_cache_key(id, tv, size, mtime, div, tx, ty);
    if let Some(hit) = host.preview_cache.get_cached(&key) {
        return Ok((hit, mime, cacheable));
    }

    let bx = tx / SUPER_TILES;
    let by = ty / SUPER_TILES;
    let super_key = format!("{id}:{tv}:{size}:{mtime}:{div}:{bx}:{by}");
    let slot = inflight_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(super_key.clone())
        .or_default()
        .clone();

    let path = Path::new(&path_str);
    let mut direct_bytes: Option<Bytes> = None;
    let outcome = slot.get_or_init(|| {
        match build_super_tile(
            host,
            id,
            tv,
            path,
            &format,
            size,
            mtime,
            width,
            height,
            div,
            bx,
            by,
            (tx, ty),
        ) {
            Ok(bytes) => {
                direct_bytes = bytes;
                Ok(())
            }
            Err(err) => Err(err.to_string()),
        }
    });
    if let Ok(mut map) = inflight_map().lock()
        && map.get(&super_key).is_some_and(|cur| Arc::ptr_eq(cur, &slot))
    {
        map.remove(&super_key);
    }
    if let Err(msg) = outcome {
        anyhow::bail!("{msg}");
    }
    if let Some(bytes) = direct_bytes {
        return Ok((bytes, mime, cacheable));
    }
    if let Some(hit) = host.preview_cache.get_cached(&key) {
        return Ok((hit, mime, cacheable));
    }
    // Fallback if an ultra-small cache budget evicted the tile right after super-tile build.
    let direct = build_super_tile(
        host,
        id,
        tv,
        path,
        &format,
        size,
        mtime,
        width,
        height,
        div,
        bx,
        by,
        (tx, ty),
    )?
    .context("瓦片生成失败")?;
    Ok((direct, mime, cacheable))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageEncoder, Rgb, codecs::png::PngEncoder};

    #[test]
    fn lossless_d1_tile_matches_source_pixels_with_zero_rgb_diff() -> Result<()> {
        let full = DynamicImage::ImageRgb8(RgbImage::from_fn(700, 620, |x, y| {
            Rgb([
                ((x * 7 + y * 3) & 255) as u8,
                ((x ^ y) & 255) as u8,
                ((y * 11 + 19) & 255) as u8,
            ])
        }));
        let crop = crop_and_scale_super_from_full(&full, 1, 512, 512, 188, 108)?;
        let png_bytes = encode_lossless_tile_png(&crop, &[])?;
        let decoded = image::load_from_memory(&png_bytes)?.into_rgb8();
        assert_eq!(decoded.dimensions(), (188, 108));
        let expected = full.crop_imm(512, 512, 188, 108).into_rgb8();
        let max_diff = decoded
            .as_raw()
            .iter()
            .zip(expected.as_raw().iter())
            .map(|(&a, &b)| a.abs_diff(b))
            .max()
            .unwrap_or(0);
        assert_eq!(max_diff, 0);
        Ok(())
    }

    #[test]
    fn downsampled_super_tile_crops_exact_edge_dimensions() -> Result<()> {
        let full = DynamicImage::ImageRgba8(RgbaImage::from_fn(1100, 900, |x, y| {
            image::Rgba([
                (x & 255) as u8,
                (y & 255) as u8,
                128,
                if (x + y) % 2 == 0 { 255 } else { 180 },
            ])
        }));
        // div=2 -> level 550x450; super-tile bx=0, by=0 -> 550x450
        let scaled = crop_and_scale_super_from_full(&full, 2, 0, 0, 550, 450)?;
        assert_eq!(scaled.dimensions(), (550, 450));
        let webp_bytes = encode_tile(scaled.crop_imm(512, 0, 38, 450), 2, &[])?;
        assert!(crate::preview::valid_webp_bytes(&webp_bytes));
        let dec = webp::Decoder::new(&webp_bytes).decode().unwrap();
        assert_eq!((dec.width(), dec.height()), (38, 450));
        Ok(())
    }

    #[test]
    fn parse_tile_coords_rejects_invalid_divisors_and_syntax() {
        assert_eq!(parse_tile_coords("1", "0_0").unwrap(), (1, 0, 0));
        assert_eq!(parse_tile_coords("16", "12_7").unwrap(), (16, 12, 7));
        assert!(parse_tile_coords("3", "0_0").is_err());
        assert!(parse_tile_coords("32", "0_0").is_err());
        assert!(parse_tile_coords("2", "1-2").is_err());
        assert!(parse_tile_coords("2", "-1_0").is_err());
    }

    #[test]
    fn icc_preserved_in_lossless_tile_png_and_webp() -> Result<()> {
        let mut fake_icc = vec![0u8; 64];
        fake_icc[16..20].copy_from_slice(b"RGB ");
        let img = DynamicImage::ImageRgba8(RgbaImage::from_fn(64, 64, |x, y| {
            image::Rgba([x as u8, y as u8, 200, 220])
        }));
        let png_bytes = encode_lossless_tile_png(&img, &fake_icc)?;
        assert!(crate::preview::valid_png_bytes(&png_bytes));
        let mut dec = png::Decoder::new(std::io::Cursor::new(&png_bytes)).read_info()?;
        assert_eq!(dec.info().icc_profile.as_deref(), Some(fake_icc.as_slice()));
        let mut buf = vec![0; dec.output_buffer_size().unwrap()];
        dec.next_frame(&mut buf)?;

        let webp_bytes = encode_tile(img, 2, &fake_icc)?;
        assert!(crate::preview::valid_webp_bytes(&webp_bytes));
        let mut wdec = image::codecs::webp::WebPDecoder::new(std::io::Cursor::new(&webp_bytes))?;
        use image::ImageDecoder;
        assert_eq!(wdec.icc_profile()?.as_deref(), Some(fake_icc.as_slice()));
        // Also verify libwebp decodes the injected RGBA VP8X+ICCP file cleanly
        assert!(webp::Decoder::new(&webp_bytes).decode().is_some());

        // Write a real PNG file to check round-trip via PngEncoder
        let mut out = Vec::new();
        PngEncoder::new(&mut out).write_image(
            &vec![120u8; 32 * 32 * 3],
            32,
            32,
            image::ExtendedColorType::Rgb8,
        )?;
        assert!(crate::preview::valid_png_bytes(&out));
        Ok(())
    }
}
