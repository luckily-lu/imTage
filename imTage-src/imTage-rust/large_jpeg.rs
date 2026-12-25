//! File-backed Windows JPEG path shared by the import host and tag worker.
//! Keep the compressed file off the heap, even before waiting for a decode slot.
use anyhow::{Context, Result, ensure};
use image::{DynamicImage, RgbImage, metadata::Orientation};
use std::{
    fs::File,
    io::{BufReader, Read, Seek, SeekFrom},
    os::windows::io::AsRawHandle,
};
use windows::{
    Win32::{Graphics::Imaging::*, System::Com::*},
    core::Interface,
};

pub const MAX_BYTES: u64 = 256 * 1024 * 1024;
const MAX_PIXELS: u64 = 300_000_000;
// One 4K viewport fits in a single scan, including rounding at its edges.
// 27 MB of RGB plus the PNG container and ICC fit the 32 MiB transport cap.
const MAX_REGION_PIXELS: u64 = 9_000_000;

pub struct Header {
    raw: (u32, u32),
    orientation: Orientation,
    #[allow(dead_code)] // Only the host transports the profile.
    pub icc: Vec<u8>,
}

impl Header {
    pub fn dimensions(&self) -> (u32, u32) {
        if self.orientation.to_exif() >= 5 {
            (self.raw.1, self.raw.0)
        } else {
            self.raw
        }
    }
}

// image::JpegDecoder reads the entire stream even to get dimensions. Inspect
// markers through SOS first, with bounded segment and metadata allocations.
pub fn probe(file: &mut File) -> Result<Option<Header>> {
    let size = file.metadata()?.len();
    ensure!(size <= MAX_BYTES, "图片体积超过 256 MiB 上限");
    let result = parse(&mut BufReader::new(&mut *file), size);
    file.rewind()?;
    result
}

fn parse(reader: &mut (impl Read + Seek), size: u64) -> Result<Option<Header>> {
    let mut pair = [0; 2];
    if size < 4 {
        return Ok(None);
    }
    reader.read_exact(&mut pair)?;
    if pair != [0xff, 0xd8] {
        return Ok(None);
    }
    let mut orientation = Orientation::NoTransforms;
    let mut raw = None;
    let mut mpf = false;
    let mut icc = Vec::new();
    let mut next_icc = 1u16;
    let mut total_icc = 0u16;
    let mut segment = Vec::new();
    loop {
        reader.read_exact(&mut pair)?;
        ensure!(pair[0] == 0xff, "无效的 JPEG 标记");
        while pair[1] == 0xff {
            reader.read_exact(&mut pair[1..])?;
        }
        let marker = pair[1];
        if marker == 0xda {
            break;
        }
        reader.read_exact(&mut pair)?;
        let len = u16::from_be_bytes(pair)
            .checked_sub(2)
            .context("无效的 JPEG 段长度")?;
        segment.resize(len as usize, 0);
        reader.read_exact(&mut segment)?;
        match marker {
            0xc0..=0xc3 if segment.len() >= 6 => {
                let w = u16::from_be_bytes([segment[3], segment[4]]) as u32;
                let h = u16::from_be_bytes([segment[1], segment[2]]) as u32;
                let pixels = u64::from(w) * u64::from(h);
                if pixels <= 40_000_000 && size <= 32 * 1024 * 1024 {
                    return Ok(None);
                }
                ensure!(
                    pixels > 0 && pixels <= MAX_PIXELS,
                    "JPEG 图片像素超过 3 亿上限"
                );
                // Progressive / non-baseline JPEG needs a full coefficient buffer;
                // let the caller's unified budget-guarded decoder handle it up to 256 MiB / 300MP.
                if marker != 0xc0 {
                    return Ok(None);
                }
                raw = Some((w, h));
            }
            0xe1 if segment.starts_with(b"Exif\0\0") => {
                if let Some(value) = Orientation::from_exif_chunk(&segment[6..]) {
                    orientation = value;
                }
            }
            0xe2 if segment.starts_with(b"MPF\0") => mpf = true,
            0xe2 if segment.starts_with(b"ICC_PROFILE\0") && segment.len() >= 14 => {
                if u16::from(segment[12]) == next_icc && icc.len() + segment.len() <= 512 * 1024 {
                    total_icc = u16::from(segment[13]);
                    next_icc += 1;
                    icc.extend_from_slice(&segment[14..]);
                }
            }
            _ => {}
        }
    }
    let Some(raw) = raw else { return Ok(None) };
    ensure!(!mpf, "image_multiframe");
    if total_icc + 1 != next_icc || icc.get(16..20) != Some(b"RGB ") {
        icc.clear();
    }
    // Match the worker's EOI check, allowing trailers without reading the
    // whole file into a Vec. Most files need only the last two bytes.
    let start = reader.stream_position()?;
    let mut end = size;
    loop {
        let pos = start.max(end.saturating_sub(8192));
        ensure!(end > pos + 1, "truncated_jpeg");
        reader.seek(SeekFrom::Start(pos))?;
        segment.resize((end - pos) as usize, 0);
        reader.read_exact(&mut segment)?;
        if segment.windows(2).rev().any(|s| s == [0xff, 0xd9]) {
            break;
        }
        end = pos + 1;
    }
    Ok(Some(Header {
        raw,
        orientation,
        icc,
    }))
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

// COM objects, backing file and apartment must be dropped in that order,
// on the creating thread.
pub struct Decoder {
    frame: IWICBitmapFrameDecode,
    _decoder: IWICBitmapDecoder,
    _file: File,
    _apartment: Apartment,
    pub header: Header,
}

impl Decoder {
    pub fn new(file: File, header: Header) -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            let apartment = Apartment;
            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
            let decoder = factory.CreateDecoderFromFileHandle(
                file.as_raw_handle() as usize,
                std::ptr::null(),
                WICDecodeMetadataCacheOnDemand,
            )?;
            let frame = decoder.GetFrame(0)?;
            let (mut w, mut h) = (0, 0);
            frame.GetSize(&mut w, &mut h)?;
            ensure!(
                (w, h) == header.raw && decoder.GetContainerFormat()? == GUID_ContainerFormatJpeg,
                "JPEG 尺寸不一致"
            );
            Ok(Self {
                frame,
                _decoder: decoder,
                _apartment: apartment,
                _file: file,
                header,
            })
        }
    }

    pub fn reduced(&self) -> Result<DynamicImage> {
        let (w, h) = self.header.dimensions();
        self.region(8, 0, 0, w.div_ceil(8), h.div_ceil(8))
    }

    /// Decode at the coarsest WIC JPEG native divisor (8/4/2/1) that still satisfies
    /// `target_max_side` without exceeding `MAX_REGION_PIXELS`.
    #[allow(dead_code)]
    pub fn reduced_for_max_side(&self, target_max_side: u32) -> Result<DynamicImage> {
        let (w, h) = self.header.dimensions();
        let mut chosen = 8u32;
        for div in [8u32, 4, 2, 1] {
            let sw = w.div_ceil(div);
            let sh = h.div_ceil(div);
            if u64::from(sw) * u64::from(sh) > MAX_REGION_PIXELS {
                break;
            }
            chosen = div;
            if sw.max(sh) >= target_max_side {
                break;
            }
        }
        self.region(chosen, 0, 0, w.div_ceil(chosen), h.div_ceil(chosen))
    }

    // Input rectangle is in oriented, reduced image pixels. Crop before
    // rotating so even a 1:1 request allocates only the requested rectangle.
    pub fn region(&self, div: u32, x: u32, y: u32, w: u32, h: u32) -> Result<DynamicImage> {
        ensure!(matches!(div, 1 | 2 | 4 | 8), "无效缩放倍率");
        let (sw, sh) = (
            self.header.raw.0.div_ceil(div),
            self.header.raw.1.div_ceil(div),
        );
        let (ox, oy, rw, rh) = source_rect(self.header.orientation, sw, sh, x, y, w, h)?;
        ensure!(u64::from(rw) * u64::from(rh) <= MAX_REGION_PIXELS, "请求区域过大");
        let rect = WICRect {
            X: ox as i32,
            Y: oy as i32,
            Width: rw as i32,
            Height: rh as i32,
        };
        let mut rgb = RgbImage::new(rw, rh);
        unsafe {
            let source: IWICBitmapSource = if div == 1 {
                self.frame.cast()?
            } else {
                // WIC negotiates a JPEG-native 1/2, 1/4 or 1/8 decoder
                // transform before falling back to the scaler.
                let factory: IWICImagingFactory =
                    CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
                let scaler = factory.CreateBitmapScaler()?;
                scaler.Initialize(&self.frame, sw, sh, WICBitmapInterpolationModeFant)?;
                scaler.cast()?
            };
            let converted = WICConvertBitmapSource(&GUID_WICPixelFormat24bppRGB, &source)?;
            converted.CopyPixels(&rect, rw * 3, rgb.as_mut())?;
        }
        let mut image = DynamicImage::ImageRgb8(rgb);
        image.apply_orientation(self.header.orientation);
        Ok(image)
    }
}

fn source_rect(
    orientation: Orientation,
    sw: u32,
    sh: u32,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
) -> Result<(u32, u32, u32, u32)> {
    let code = orientation.to_exif();
    let (x, y, w, h) = if code >= 5 {
        (y, x, h, w)
    } else {
        (x, y, w, h)
    };
    ensure!(
        w > 0 && h > 0 && x.saturating_add(w) <= sw && y.saturating_add(h) <= sh,
        "无效图块范围"
    );
    let x = if matches!(code, 2 | 3 | 7 | 8) {
        sw - x - w
    } else {
        x
    };
    let y = if matches!(code, 3 | 4 | 6 | 7) {
        sh - y - h
    } else {
        y
    };
    Ok((x, y, w, h))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn crop_matches_all_exif_transforms() {
        let source = DynamicImage::ImageRgb8(RgbImage::from_fn(17, 13, |x, y| {
            image::Rgb([x as u8, y as u8, 0])
        }));
        for code in 1..=8 {
            let orientation = Orientation::from_exif(code).unwrap();
            let mut full = source.clone();
            full.apply_orientation(orientation);
            let (x, y, w, h) = source_rect(orientation, 17, 13, 2, 3, 4, 6).unwrap();
            let mut tile = source.crop_imm(x, y, w, h);
            tile.apply_orientation(orientation);
            assert_eq!(tile, full.crop_imm(2, 3, 4, 6));
            assert!(source_rect(orientation, 17, 13, u32::MAX, 0, 2, 2).is_err());
        }
    }

    fn fixture(w: u16, h: u16, sof: u8) -> Vec<u8> {
        let mut bytes = vec![0xff, 0xd8, 0xff, sof, 0, 8, 8];
        bytes.extend(h.to_be_bytes());
        bytes.extend(w.to_be_bytes());
        bytes.extend([3, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
        bytes
    }

    #[test]
    fn jpeg_limits_only_expand_for_baseline() {
        use std::io::Cursor;
        let read = |v: Vec<u8>| {
            let len = v.len() as u64;
            parse(&mut Cursor::new(v), len)
        };
        assert!(read(fixture(8000, 5000, 0xc0)).unwrap().is_none());
        let big = read(fixture(20000, 15000, 0xc0)).unwrap().unwrap();
        assert_eq!(big.dimensions(), (20000, 15000));
        assert!(read(fixture(20000, 15001, 0xc0)).is_err());
        assert!(read(fixture(20000, 15000, 0xc2)).unwrap().is_none());
        let mut truncated = fixture(14000, 8000, 0xc0);
        truncated.pop();
        assert!(read(truncated).is_err());
        let mut mpf = fixture(14000, 8000, 0xc0);
        mpf.splice(2..2, *b"\xff\xe2\x00\x06MPF\0");
        assert!(read(mpf).is_err());
    }

    #[test]
    fn native_crop_and_reduction_are_consistent() -> Result<()> {
        use std::fs::OpenOptions;
        use std::os::windows::fs::OpenOptionsExt;
        let path = std::env::temp_dir().join(format!("imtage-crop-{}.jpg", std::process::id()));
        // FILE_FLAG_DELETE_ON_CLOSE leaves no fixture behind even on failure.
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .read(true)
            .custom_flags(0x04000000)
            .open(path)?;
        let rgb = RgbImage::from_fn(513, 389, |x, y| {
            image::Rgb([x as u8, y as u8, (x ^ y) as u8])
        });
        image::codecs::jpeg::JpegEncoder::new(&mut file).encode_image(&rgb)?;
        file.rewind()?;
        let decoder = Decoder::new(
            file,
            Header {
                raw: (513, 389),
                orientation: Orientation::NoTransforms,
                icc: vec![],
            },
        )?;
        for div in [1, 2, 4, 8] {
            let w = 513u32.div_ceil(div);
            let h = 389u32.div_ceil(div);
            let full = decoder.region(div, 0, 0, w, h)?;
            let part = decoder.region(div, 5, 7, 41, 29)?;
            assert_eq!(full.crop_imm(5, 7, 41, 29), part, "divisor {div}");
            assert!(decoder.region(div, w, 0, 1, 1).is_err());
        }
        assert!(decoder.region(0, 0, 0, 1, 1).is_err());
        Ok(())
    }
}
