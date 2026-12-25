use anyhow::{Context, Result, anyhow, ensure};
use bytes::Bytes;
use hashlink::LinkedHashMap;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, OnceLock, RwLock},
    time::UNIX_EPOCH,
};

const DEFAULT_MAX_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB unified preview + tile disk LRU
const DEFAULT_MAX_ENTRIES: usize = 60_000;
const HOT_MEM_MAX_BYTES: usize = 64 * 1024 * 1024; // 64 MiB hot memory LRU
const HOT_MEM_MAX_ENTRIES: usize = 512;
const MAX_CONCURRENT_DECODES: usize = 4;
const MAX_SOURCE_READ_BYTES: u64 = 256 * 1024 * 1024;

pub fn valid_webp_bytes(buf: &[u8]) -> bool {
    if buf.len() < 12 || &buf[0..4] != b"RIFF" || &buf[8..12] != b"WEBP" {
        return false;
    }
    let riff_size = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize;
    riff_size + 8 == buf.len() || riff_size + 8 + (riff_size & 1) == buf.len()
}

pub fn valid_png_bytes(buf: &[u8]) -> bool {
    buf.len() >= 24
        && buf.starts_with(b"\x89PNG\r\n\x1a\n")
        && buf.ends_with(b"IEND\xaeB\x60\x82")
}

fn valid_cached_bytes(key: &str, buf: &[u8]) -> bool {
    if key.ends_with(".png") {
        valid_png_bytes(buf)
    } else if key.ends_with(".webp") {
        valid_webp_bytes(buf)
    } else {
        false
    }
}

fn parse_photo_id(name: &str) -> Option<i64> {
    let stem = name
        .strip_suffix(".webp")
        .or_else(|| name.strip_suffix(".png"))?;
    stem.strip_prefix('p')?
        .split_once("-tv")?
        .0
        .parse::<i64>()
        .ok()
}

fn extract_tv_and_stamp(name: &str) -> Option<(&str, &str)> {
    let stem = name
        .strip_suffix(".webp")
        .or_else(|| name.strip_suffix(".png"))?;
    let (_, after_tv) = stem.split_once("-tv")?;
    let (tv_part, rest) = after_tv.split_once('-')?;
    let stamp = rest.rsplit('-').next()?;
    Some((tv_part, stamp))
}

fn modified_ns(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos())
}

fn file_stamp_hex(expected_bytes: u64, expected_mtime: i64, salt: &[u8]) -> String {
    let mut hasher = Sha256::new();
    if !salt.is_empty() {
        hasher.update(salt);
    }
    hasher.update(expected_mtime.to_le_bytes());
    hasher.update(expected_bytes.to_le_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..8])
}

fn cache_key(
    photo_id: i64,
    thumb_version: i64,
    expected_bytes: u64,
    expected_mtime: i64,
    hd: bool,
) -> String {
    let salt: &[u8] = if expected_bytes > 32 * 1024 * 1024 {
        b"large-overview-v2"
    } else {
        b""
    };
    let stamp_hex = file_stamp_hex(expected_bytes, expected_mtime, salt);
    if hd {
        format!("p{photo_id}-tv{thumb_version}-hd-{stamp_hex}.webp")
    } else {
        format!("p{photo_id}-tv{thumb_version}-{stamp_hex}.webp")
    }
}

pub fn tile_cache_key(
    photo_id: i64,
    thumb_version: i64,
    expected_bytes: u64,
    expected_mtime: i64,
    div: u32,
    tx: u32,
    ty: u32,
) -> String {
    let stamp_hex = file_stamp_hex(expected_bytes, expected_mtime, b"tile-v1");
    let ext = if div == 1 { "png" } else { "webp" };
    format!("p{photo_id}-tv{thumb_version}-t{div}-{tx}x{ty}-{stamp_hex}.{ext}")
}

#[derive(Default)]
struct CacheIndex {
    entries: LinkedHashMap<String, u64>,
    by_photo: HashMap<i64, Vec<String>>,
    total_bytes: u64,
}

impl CacheIndex {
    fn remove_entry(&mut self, key: &str) -> bool {
        let Some(bytes) = self.entries.remove(key) else {
            return false;
        };
        self.total_bytes = self.total_bytes.saturating_sub(bytes);
        if let Some(pid) = parse_photo_id(key)
            && let Some(list) = self.by_photo.get_mut(&pid)
        {
            list.retain(|k| k != key);
            if list.is_empty() {
                self.by_photo.remove(&pid);
            }
        }
        true
    }

    fn upsert(&mut self, key: String, bytes: u64) {
        if let Some(prev) = self.entries.insert(key.clone(), bytes) {
            self.total_bytes = self.total_bytes.saturating_sub(prev);
        } else if let Some(pid) = parse_photo_id(&key) {
            self.by_photo.entry(pid).or_default().push(key);
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
    }

    fn touch(&mut self, key: &str, bytes: u64) {
        if let Some(stored) = self.entries.to_back(key) {
            if *stored != bytes {
                self.total_bytes = self.total_bytes.saturating_sub(*stored).saturating_add(bytes);
                *stored = bytes;
            }
        } else {
            self.upsert(key.to_owned(), bytes);
        }
    }
}

#[derive(Default)]
struct HotCache {
    entries: LinkedHashMap<String, (u128, Bytes)>,
    total_bytes: usize,
}

impl HotCache {
    fn get(&mut self, key: &str, disk_len: u64, disk_mtime: u128) -> Option<Bytes> {
        let (mtime, data) = self.entries.to_back(key)?;
        if data.len() as u64 == disk_len && *mtime == disk_mtime {
            return Some(data.clone());
        }
        self.remove(key);
        None
    }

    fn put(&mut self, key: String, mtime: u128, data: Bytes) {
        if data.len() > HOT_MEM_MAX_BYTES / 4 {
            return;
        }
        self.total_bytes += data.len();
        if let Some((_, old)) = self.entries.insert(key, (mtime, data)) {
            self.total_bytes -= old.len();
        }
        while self.total_bytes > HOT_MEM_MAX_BYTES || self.entries.len() > HOT_MEM_MAX_ENTRIES {
            let Some((_, (_, evicted))) = self.entries.pop_front() else {
                break;
            };
            self.total_bytes -= evicted.len();
        }
    }

    fn remove(&mut self, key: &str) {
        if let Some((_, old)) = self.entries.remove(key) {
            self.total_bytes -= old.len();
        }
    }
}

type InFlight = OnceLock<std::result::Result<Bytes, String>>;

struct DecodeSemaphore {
    permits: Mutex<usize>,
    cv: Condvar,
}

struct DecodePermit<'a>(&'a DecodeSemaphore);

impl Drop for DecodePermit<'_> {
    fn drop(&mut self) {
        let mut count = self.0.permits.lock().unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_add(1);
        self.0.cv.notify_one();
    }
}

impl DecodeSemaphore {
    fn new(max: usize) -> Self {
        Self {
            permits: Mutex::new(max),
            cv: Condvar::new(),
        }
    }

    fn acquire(&self) -> DecodePermit<'_> {
        let mut count = self.permits.lock().unwrap_or_else(|e| e.into_inner());
        while *count == 0 {
            count = self.cv.wait(count).unwrap_or_else(|e| e.into_inner());
        }
        *count -= 1;
        DecodePermit(self)
    }
}

pub struct PreviewCache {
    dir: PathBuf,
    maintenance: RwLock<()>,
    max_bytes: u64,
    max_entries: usize,
    index: Mutex<Option<CacheIndex>>,
    hot: Mutex<HotCache>,
    inflight: Mutex<HashMap<String, Arc<InFlight>>>,
    decode_sem: DecodeSemaphore,
}

impl PreviewCache {
    pub fn new(dir: PathBuf) -> Self {
        Self::with_limits(dir, DEFAULT_MAX_BYTES, DEFAULT_MAX_ENTRIES)
    }

    pub fn with_limits(dir: PathBuf, max_bytes: u64, max_entries: usize) -> Self {
        Self {
            dir,
            maintenance: RwLock::new(()),
            max_bytes,
            max_entries,
            index: Mutex::new(None),
            hot: Mutex::new(HotCache::default()),
            inflight: Mutex::new(HashMap::new()),
            decode_sem: DecodeSemaphore::new(MAX_CONCURRENT_DECODES),
        }
    }

    pub fn total_bytes(&self) -> u64 {
        let Ok(mut guard) = self.index.lock() else {
            return 0;
        };
        self.ensure_index(&mut guard).total_bytes
    }

    pub fn clear(&self) -> u64 {
        let _maintenance = self.maintenance.write().unwrap_or_else(|e| e.into_inner());
        let mut guard = self.index.lock().unwrap_or_else(|e| e.into_inner());
        let mut reclaimed = 0u64;
        if let Ok(entries) = fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() {
                    let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    if fs::remove_file(&path).is_ok() {
                        reclaimed = reclaimed.saturating_add(len);
                    }
                }
            }
        }
        *guard = Some(CacheIndex::default());
        *self.hot.lock().unwrap_or_else(|e| e.into_inner()) = HotCache::default();
        reclaimed
    }

    pub fn cached_photo_sizes(&self) -> HashMap<i64, u64> {
        let mut sizes = HashMap::new();
        let Ok(mut guard) = self.index.lock() else {
            return sizes;
        };
        let idx = self.ensure_index(&mut guard);
        sizes.reserve(idx.by_photo.len());
        for (&pid, keys) in &idx.by_photo {
            let sum: u64 = keys.iter().filter_map(|k| idx.entries.get(k)).sum();
            if sum > 0 {
                sizes.insert(pid, sum);
            }
        }
        sizes
    }

    pub fn clear_photos(&self, photos: &HashSet<i64>) -> Result<(usize, u64)> {
        if photos.is_empty() {
            return Ok((0, 0));
        }
        let _maintenance = self.maintenance.write().unwrap_or_else(|e| e.into_inner());
        let mut guard = self.index.lock().unwrap_or_else(|e| e.into_inner());
        let idx = self.ensure_index(&mut guard);
        let mut keys_to_remove = Vec::new();
        for &pid in photos {
            if let Some(keys) = idx.by_photo.get(&pid) {
                keys_to_remove.extend(keys.iter().cloned());
            }
        }
        let mut count = 0;
        let mut bytes = 0;
        let mut hot = self.hot.lock().unwrap_or_else(|e| e.into_inner());
        for name in keys_to_remove {
            hot.remove(&name);
            let path = self.dir.join(&name);
            let size = idx.entries.get(&name).copied().unwrap_or(0);
            match fs::remove_file(&path) {
                Ok(()) => {
                    idx.remove_entry(&name);
                    count += 1;
                    bytes += size;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    idx.remove_entry(&name);
                }
                Err(e) => return Err(e.into()),
            }
        }
        Ok((count, bytes))
    }

    fn scan_dir(dir: &Path) -> CacheIndex {
        let mut idx = CacheIndex::default();
        let Ok(entries) = fs::read_dir(dir) else {
            return idx;
        };
        let mut found: Vec<(u128, String, u64)> = Vec::new();
        for entry in entries.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if name.starts_with('.') && name.ends_with(".tmp") {
                let _ = fs::remove_file(entry.path());
                continue;
            }
            if !name.ends_with(".webp") && !name.ends_with(".png") {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let mtime_ns = modified_ns(&meta);
            found.push((mtime_ns, name, meta.len()));
        }
        found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        for (_, name, bytes) in found {
            idx.upsert(name, bytes);
        }
        idx
    }

    fn ensure_index<'a>(&self, guard: &'a mut Option<CacheIndex>) -> &'a mut CacheIndex {
        guard.get_or_insert_with(|| Self::scan_dir(&self.dir))
    }

    fn try_read_cached(&self, key: &str) -> Option<Bytes> {
        let path = self.dir.join(key);
        let meta = fs::metadata(&path).ok()?;
        let disk_len = meta.len();
        let disk_mtime = modified_ns(&meta);
        let cached = self
            .hot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key, disk_len, disk_mtime);
        let data = match cached {
            Some(hit) => hit,
            None => {
                let bytes = fs::read(&path).ok()?;
                if !valid_cached_bytes(key, &bytes) {
                    let _ = fs::remove_file(&path);
                    if let Ok(mut guard) = self.index.lock() {
                        self.ensure_index(&mut guard).remove_entry(key);
                    }
                    return None;
                }
                let data = Bytes::from(bytes);
                self.hot
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .put(key.to_owned(), disk_mtime, data.clone());
                data
            }
        };
        if let Ok(mut guard) = self.index.lock() {
            self.ensure_index(&mut guard).touch(key, data.len() as u64);
        }
        Some(data)
    }

    fn store_cached(&self, photo_id: i64, key: &str, data: &Bytes) {
        if fs::create_dir_all(&self.dir).is_err() {
            return;
        }
        let rand_hex = hex::encode(rand::random::<[u8; 6]>());
        let tmp_path = self.dir.join(format!(".{key}.{rand_hex}.tmp"));
        let final_path = self.dir.join(key);
        // Finish the initial directory scan before any builder creates temporary files.
        if let Ok(mut guard) = self.index.lock() {
            self.ensure_index(&mut guard);
        }
        if fs::write(&tmp_path, data)
            .and_then(|_| fs::rename(&tmp_path, &final_path))
            .is_err()
        {
            let _ = fs::remove_file(&tmp_path);
            return;
        }
        let mtime = fs::metadata(&final_path).map_or(0, |m| modified_ns(&m));
        let new_tv = extract_tv_and_stamp(key).map(|(tv, _)| tv);
        let mut evicted = Vec::new();
        if let Ok(mut guard) = self.index.lock() {
            let idx = self.ensure_index(&mut guard);
            // Only evict entries of this photo that belong to a DIFFERENT thumb_version
            // so previews (std + hd) and all tiles of the current version coexist peacefully.
            if let (Some(tv), Some(existing)) = (new_tv, idx.by_photo.get(&photo_id)) {
                let stale: Vec<String> = existing
                    .iter()
                    .filter(|k| {
                        k.as_str() != key
                            && extract_tv_and_stamp(k).is_some_and(|(old_tv, _)| old_tv != tv)
                    })
                    .cloned()
                    .collect();
                for k in stale {
                    idx.remove_entry(&k);
                    evicted.push(k);
                }
            }
            idx.upsert(key.to_owned(), data.len() as u64);

            if (idx.total_bytes > self.max_bytes || idx.entries.len() > self.max_entries)
                && self.max_bytes > 0
                && self.max_entries > 0
            {
                let target_bytes = (self.max_bytes.saturating_mul(85)) / 100;
                let target_entries = ((self.max_entries * 85) / 100).max(1);
                while idx.total_bytes > target_bytes || idx.entries.len() > target_entries {
                    let Some(k) = idx.entries.front().map(|(k, _)| k.clone()) else {
                        break;
                    };
                    if k == key && idx.entries.len() == 1 {
                        break;
                    }
                    if idx.remove_entry(&k) {
                        evicted.push(k);
                    } else {
                        break;
                    }
                }
            }
        }
        {
            let mut hot = self.hot.lock().unwrap_or_else(|e| e.into_inner());
            for k in &evicted {
                hot.remove(k);
            }
            hot.put(key.to_owned(), mtime, data.clone());
        }

        for k in evicted {
            let _ = fs::remove_file(self.dir.join(k));
        }
    }

    pub fn get_cached(&self, key: &str) -> Option<Bytes> {
        let _maintenance = self.maintenance.read().unwrap_or_else(|e| e.into_inner());
        self.try_read_cached(key)
    }

    pub fn put_tile(&self, photo_id: i64, key: &str, data: &Bytes) {
        if !valid_cached_bytes(key, data) {
            return;
        }
        let _maintenance = self.maintenance.read().unwrap_or_else(|e| e.into_inner());
        self.store_cached(photo_id, key, data);
    }

    pub fn seed_hd(&self, id: i64, version: i64, bytes: u64, mtime: i64, data: Vec<u8>) {
        let _guard = self.maintenance.read().unwrap_or_else(|e| e.into_inner());
        self.store_cached(
            id,
            &cache_key(id, version, bytes, mtime, true),
            &Bytes::from(data),
        );
    }

    #[cfg(test)]
    pub fn get_or_build(
        &self,
        photo_id: i64,
        thumb_version: i64,
        source_path: &Path,
        expected_bytes: u64,
        expected_mtime: i64,
    ) -> Result<Bytes> {
        self.get_or_build_tier(photo_id, thumb_version, source_path, expected_bytes, expected_mtime, false)
    }

    pub fn get_or_build_tier(
        &self,
        photo_id: i64,
        thumb_version: i64,
        source_path: &Path,
        expected_bytes: u64,
        expected_mtime: i64,
        hd: bool,
    ) -> Result<Bytes> {
        let _maintenance = self.maintenance.read().unwrap_or_else(|e| e.into_inner());
        let key = cache_key(photo_id, thumb_version, expected_bytes, expected_mtime, hd);
        if let Some(cached) = self.try_read_cached(&key) {
            return Ok(cached);
        }

        let slot = self
            .inflight
            .lock()
            .map_err(|_| anyhow!("preview inflight lock poisoned"))?
            .entry(key.clone())
            .or_default()
            .clone();
        let build = || -> Result<Bytes> {
            let _permit = self.decode_sem.acquire();
            if let Some(cached) = self.try_read_cached(&key) {
                return Ok(cached);
            }

            ensure!(crate::import::verified_source(source_path), "MEDIA_NOT_FOUND");
            let file = File::open(source_path).context("MEDIA_NOT_FOUND")?;
            let meta = file.metadata()?;
            ensure!(
                meta.len() == expected_bytes
                    && meta.len() <= MAX_SOURCE_READ_BYTES
                    && meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos() as i64
                        == expected_mtime,
                "MEDIA_NOT_FOUND"
            );
            let webp = Bytes::from(crate::import::LocalInput::open(file)?.preview(hd)?);
            ensure!(valid_webp_bytes(&webp), "PREVIEW_INVALID_WEBP");
            self.store_cached(photo_id, &key, &webp);
            Ok(webp)
        };
        let result = slot.get_or_init(|| build().map_err(|err| err.to_string()));
        if let Ok(mut map) = self.inflight.lock()
            && map.get(&key).is_some_and(|current| Arc::ptr_eq(current, &slot))
        {
            map.remove(&key);
        }
        result.clone().map_err(anyhow::Error::msg)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageEncoder, Rgba, RgbaImage, codecs::png::PngEncoder};

    struct TempDirGuard(PathBuf);
    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "imtage-{prefix}-{}",
                hex::encode(rand::random::<[u8; 6]>())
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_test_png(path: &Path, width: u32, height: u32, seed: u8) -> (PathBuf, u64, i64) {
        let mut img = RgbaImage::new(width, height);
        for (x, y, px) in img.enumerate_pixels_mut() {
            let r = ((x.wrapping_mul(17) ^ y.wrapping_mul(31) ^ u32::from(seed)) & 0xff) as u8;
            let g = ((x.wrapping_add(y).wrapping_mul(13) ^ u32::from(seed)) & 0xff) as u8;
            let b = ((y.wrapping_mul(23) ^ u32::from(seed)) & 0xff) as u8;
            *px = Rgba([r, g, b, 255]);
        }
        let file = File::create(path).unwrap();
        PngEncoder::new(file)
            .write_image(img.as_raw(), width, height, image::ExtendedColorType::Rgba8)
            .unwrap();
        let canonical = fs::canonicalize(path).unwrap();
        let meta = fs::metadata(&canonical).unwrap();
        let mtime = meta.modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_nanos() as i64;
        (canonical, meta.len(), mtime)
    }

    fn decode_webp_dims(bytes: &[u8]) -> (u32, u32) {
        let decoded = webp::Decoder::new(bytes).decode().expect("valid webp decode");
        (decoded.width(), decoded.height())
    }

    #[test]
    fn concurrent_previews_share_one_decode_and_allow_retries() {
        let tmp = TempDirGuard::new("preview-shared");
        let cache = PreviewCache::new(tmp.0.join("cache"));
        let (path, bytes, stamp) = write_test_png(&tmp.0.join("photo.png"), 640, 480, 9);
        assert!(cache.get_or_build(1, 1, &tmp.0.join("missing.png"), bytes, stamp).is_err());
        let barrier = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            let readers: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        cache.get_or_build(1, 1, &path, bytes, stamp).unwrap()
                    })
                })
                .collect();
            let results: Vec<_> = readers.into_iter().map(|r| r.join().unwrap()).collect();
            assert!(results.iter().all(|data| data.as_ptr() == results[0].as_ptr()));
            assert_eq!(cache.total_bytes(), results[0].len() as u64);
        });
        assert!(cache.inflight.lock().unwrap().is_empty());
    }

    #[test]
    fn preview_scales_caches_replaces_stale_and_evicts_lru() {
        let tmp = TempDirGuard::new("preview-unit");
        let cache_dir = tmp.0.join("cache");
        let src_dir = tmp.0.join("src");
        fs::create_dir_all(&src_dir).unwrap();

        let cache = PreviewCache::with_limits(cache_dir.clone(), 4096, 2);

        let (p1, b1, m1) = write_test_png(&src_dir.join("p1.png"), 800, 1200, 11);
        let out1 = cache.get_or_build(1, 1, &p1, b1, m1).unwrap();
        assert!(valid_webp_bytes(&out1));
        assert_eq!(decode_webp_dims(&out1), (512, 768));

        let (p2, b2, m2) = write_test_png(&src_dir.join("p2.png"), 200, 300, 22);
        let out2 = cache.get_or_build(2, 1, &p2, b2, m2).unwrap();
        assert!(valid_webp_bytes(&out2));
        assert_eq!(decode_webp_dims(&out2), (200, 300));

        let (p3, b3, m3) = write_test_png(&src_dir.join("p3.png"), 1000, 500, 33);
        let cache_no_limit = PreviewCache::with_limits(tmp.0.join("cache2"), 1024 * 1024, 100);
        let built3 = cache_no_limit.get_or_build(3, 1, &p3, b3, m3).unwrap();
        assert_eq!(decode_webp_dims(&built3), (1000, 500));
        let cached_name = cache_key(3, 1, b3, m3, false);
        let cached_file = tmp.0.join("cache2").join(&cached_name);
        assert!(cached_file.is_file());

        // HD preview and tiles for the same thumb_version coexist without evicting each other.
        let built3_hd = cache_no_limit.get_or_build_tier(3, 1, &p3, b3, m3, true).unwrap();
        assert_eq!(decode_webp_dims(&built3_hd), (1000, 500));
        assert!(cached_file.is_file());

        let tkey = tile_cache_key(3, 1, b3, m3, 2, 0, 0);
        cache_no_limit.put_tile(3, &tkey, &built3);
        assert!(cache_no_limit.get_cached(&tkey).is_some());
        assert!(cached_file.is_file());

        fs::remove_file(&p3).unwrap();
        let hit3 = cache_no_limit.get_or_build(3, 1, &p3, b3, m3).unwrap();
        assert_eq!(hit3, built3);
        assert!(cache_no_limit.get_or_build(4, 1, &p3, b3, m3).is_err());

        // Bumping thumb_version removes stale tv=1 previews AND tiles for photo 3.
        let (p3_new, b3_new, m3_new) = write_test_png(&src_dir.join("p3.png"), 900, 600, 44);
        let out3_new = cache_no_limit.get_or_build(3, 2, &p3_new, b3_new, m3_new).unwrap();
        assert_eq!(decode_webp_dims(&out3_new), (768, 512));
        assert!(!cached_file.is_file());
        assert!(cache_no_limit.get_cached(&tkey).is_none());

        let new_cached_name = cache_key(3, 2, b3_new, m3_new, false);
        let new_cached_file = tmp.0.join("cache2").join(&new_cached_name);
        fs::write(&new_cached_file, b"corrupt-webp").unwrap();
        let rebuilt = cache_no_limit.get_or_build(3, 2, &p3_new, b3_new, m3_new).unwrap();
        assert_eq!(decode_webp_dims(&rebuilt), (768, 512));

        let cache_lru = PreviewCache::with_limits(tmp.0.join("cache-lru"), 1024 * 1024, 2);
        let (lp1, lb1, lm1) = write_test_png(&src_dir.join("l1.png"), 300, 300, 51);
        let (lp2, lb2, lm2) = write_test_png(&src_dir.join("l2.png"), 300, 300, 52);
        let (lp3, lb3, lm3) = write_test_png(&src_dir.join("l3.png"), 300, 300, 53);
        cache_lru.get_or_build(10, 1, &lp1, lb1, lm1).unwrap();
        cache_lru.get_or_build(11, 1, &lp2, lb2, lm2).unwrap();
        cache_lru.get_or_build(10, 1, &lp1, lb1, lm1).unwrap();
        cache_lru.get_or_build(12, 1, &lp3, lb3, lm3).unwrap();
        assert!(tmp.0.join("cache-lru").join(cache_key(12, 1, lb3, lm3, false)).is_file());
        assert!(!tmp.0.join("cache-lru").join(cache_key(11, 1, lb2, lm2, false)).is_file());
    }

    #[test]
    fn preview_smoke_with_sample_library_image() {
        let sample_dir = std::env::var_os("IMTAGE_SAMPLE_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../imTage-sample"));
        if !sample_dir.is_dir() {
            return;
        }
        let sample_file = walkdir::WalkDir::new(sample_dir)
            .into_iter()
            .filter_map(std::result::Result::ok)
            .find(|e| {
                e.file_type().is_file()
                    && e.path()
                        .extension()
                        .and_then(|s| s.to_str())
                        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "png"))
            });
        let Some(entry) = sample_file else {
            return;
        };
        let path = fs::canonicalize(entry.path()).unwrap();
        let meta = fs::metadata(&path).unwrap();
        let mtime = meta.modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_nanos() as i64;
        let tmp = TempDirGuard::new("preview-sample");
        let cache = PreviewCache::new(tmp.0.join("preview-cache"));

        let first = cache.get_or_build(999, 1, &path, meta.len(), mtime).unwrap();
        assert!(valid_webp_bytes(&first));
        let (pw, ph) = decode_webp_dims(&first);
        assert!(pw > 0 && ph > 0);
        #[cfg(windows)]
        let overview = crate::large_jpeg::probe(&mut File::open(&path).unwrap())
            .unwrap()
            .map(|h| h.dimensions());
        #[cfg(not(windows))]
        let overview: Option<(u32, u32)> = None;
        if let Some((w, h)) = overview {
            assert_eq!((pw, ph), (w.div_ceil(8), h.div_ceil(8)));
        } else {
            assert!(pw.min(ph) <= 512 && pw.max(ph) <= 1536);
        }

        let second = cache.get_or_build(999, 1, &path, meta.len(), mtime).unwrap();
        assert_eq!(first, second);
    }
}
