use anyhow::{Context, Result, anyhow, ensure};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, RwLock},
    time::UNIX_EPOCH,
};

const DEFAULT_MAX_BYTES: u64 = 300 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES: usize = 12_000;
const MAX_CONCURRENT_DECODES: usize = 4;
const MAX_SOURCE_READ_BYTES: u64 = 256 * 1024 * 1024;

pub fn valid_webp_bytes(buf: &[u8]) -> bool {
    if buf.len() < 12 || &buf[0..4] != b"RIFF" || &buf[8..12] != b"WEBP" {
        return false;
    }
    let riff_size = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize;
    riff_size + 8 == buf.len() || riff_size + 8 + (riff_size & 1) == buf.len()
}

fn cache_key(photo_id: i64, thumb_version: i64, expected_bytes: u64, expected_mtime: i64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(expected_mtime.to_le_bytes());
    hasher.update(expected_bytes.to_le_bytes());
    let digest = hasher.finalize();
    let stamp_hex = hex::encode(&digest[..8]);
    format!("p{photo_id}-tv{thumb_version}-{stamp_hex}.webp")
}

struct CacheEntry {
    bytes: u64,
    seq: u64,
}

#[derive(Default)]
struct CacheIndex {
    entries: HashMap<String, CacheEntry>,
    total_bytes: u64,
    clock: u64,
}

impl CacheIndex {
    fn next_seq(&mut self) -> u64 {
        self.clock = self.clock.saturating_add(1);
        self.clock
    }

    fn remove_entry(&mut self, key: &str) -> bool {
        if let Some(removed) = self.entries.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            true
        } else {
            false
        }
    }

    fn upsert(&mut self, key: String, bytes: u64) -> u64 {
        let seq = self.next_seq();
        if let Some(prev) = self.entries.insert(key, CacheEntry { bytes, seq }) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes);
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        seq
    }

    fn touch(&mut self, key: &str, bytes: u64) {
        let seq = self.next_seq();
        if let Some(entry) = self.entries.get_mut(key) {
            if entry.bytes != bytes {
                self.total_bytes = self
                    .total_bytes
                    .saturating_sub(entry.bytes)
                    .saturating_add(bytes);
                entry.bytes = bytes;
            }
            entry.seq = seq;
        } else {
            self.entries.insert(key.to_owned(), CacheEntry { bytes, seq });
            self.total_bytes = self.total_bytes.saturating_add(bytes);
        }
    }
}

struct InFlightState {
    done: bool,
    outcome: Option<std::result::Result<Vec<u8>, String>>,
}

struct InFlight {
    state: Mutex<InFlightState>,
    cv: Condvar,
}

impl InFlight {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(InFlightState {
                done: false,
                outcome: None,
            }),
            cv: Condvar::new(),
        })
    }

    fn finish(&self, outcome: std::result::Result<Vec<u8>, String>) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.done {
            st.done = true;
            st.outcome = Some(outcome);
            self.cv.notify_all();
        }
    }

    fn wait(&self) -> Result<Vec<u8>> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !st.done {
            st = self.cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        match st.outcome.as_ref() {
            Some(Ok(bytes)) => Ok(bytes.clone()),
            Some(Err(msg)) => Err(anyhow!("{msg}")),
            None => Err(anyhow!("PREVIEW_ABORTED")),
        }
    }
}

struct LeaderGuard<'a> {
    inflight: &'a Mutex<HashMap<String, Arc<InFlight>>>,
    key: String,
    slot: Arc<InFlight>,
    completed: bool,
}

impl Drop for LeaderGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut map) = self.inflight.lock() {
            if map.get(&self.key).is_some_and(|cur| Arc::ptr_eq(cur, &self.slot)) {
                map.remove(&self.key);
            }
        }
        if !self.completed {
            self.slot.finish(Err("PREVIEW_ABORTED".to_owned()));
        }
    }
}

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
            inflight: Mutex::new(HashMap::new()),
            decode_sem: DecodeSemaphore::new(MAX_CONCURRENT_DECODES),
        }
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
        reclaimed
    }

    pub fn cached_photo_sizes(&self) -> HashMap<i64, u64> {
        let mut sizes = HashMap::new();
        let Ok(mut guard) = self.index.lock() else {
            return sizes;
        };
        let idx = self.ensure_index(&mut guard);
        for (name, entry) in &idx.entries {
            let id = name
                .strip_suffix(".webp")
                .and_then(|s| s.strip_prefix('p'))
                .and_then(|s| s.split_once("-tv"))
                .and_then(|(id, _)| id.parse::<i64>().ok());
            if let Some(id) = id {
                *sizes.entry(id).or_insert(0) += entry.bytes;
            }
        }
        sizes
    }

    pub fn clear_photos(&self, photos: &HashSet<i64>) -> Result<(usize, u64)> {
        if photos.is_empty() {
            return Ok((0, 0));
        }
        // Finish any decode that started before the rescan before removing its output.
        let _maintenance = self.maintenance.write().unwrap_or_else(|e| e.into_inner());
        let mut index = self.index.lock().unwrap_or_else(|e| e.into_inner());
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((0, 0)),
            Err(e) => return Err(e.into()),
        };
        let mut count = 0;
        let mut bytes = 0;
        for entry in entries {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else { continue };
            let id = name.strip_suffix(".webp").and_then(|s| s.strip_prefix('p'))
                .and_then(|s| s.split_once("-tv")).and_then(|(id, _)| id.parse().ok());
            if id.is_some_and(|id: i64| photos.contains(&id)) && entry.file_type()?.is_file() {
                let size = entry.metadata()?.len();
                fs::remove_file(entry.path())?;
                if let Some(index) = index.as_mut() {
                    index.remove_entry(&name);
                }
                count += 1;
                bytes += size;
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
            if !name.ends_with(".webp") {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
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

    fn try_read_cached(&self, key: &str) -> Option<Vec<u8>> {
        let path = self.dir.join(key);
        let bytes = fs::read(&path).ok()?;
        if !valid_webp_bytes(&bytes) {
            let _ = fs::remove_file(&path);
            if let Ok(mut guard) = self.index.lock() {
                let idx = self.ensure_index(&mut guard);
                idx.remove_entry(key);
            }
            return None;
        }
        if let Ok(mut guard) = self.index.lock() {
            let idx = self.ensure_index(&mut guard);
            idx.touch(key, bytes.len() as u64);
        }
        Some(bytes)
    }

    fn store_cached(&self, photo_id: i64, key: &str, webp: &[u8]) {
        if fs::create_dir_all(&self.dir).is_err() {
            return;
        }
        let rand_hex = hex::encode(rand::random::<[u8; 6]>());
        let tmp_path = self.dir.join(format!(".{key}.{rand_hex}.tmp"));
        let final_path = self.dir.join(key);
        let write_ok = (|| -> std::io::Result<()> {
            let mut file = File::create(&tmp_path)?;
            file.write_all(webp)?;
            file.sync_data()?;
            drop(file);
            fs::rename(&tmp_path, &final_path)?;
            Ok(())
        })();
        if write_ok.is_err() {
            let _ = fs::remove_file(&tmp_path);
            return;
        }

        let photo_prefix = format!("p{photo_id}-");
        let mut stale_files: Vec<PathBuf> = Vec::new();
        let mut evicted_files: Vec<PathBuf> = Vec::new();

        if let Ok(mut guard) = self.index.lock() {
            let idx = self.ensure_index(&mut guard);
            let stale_keys: Vec<String> = idx
                .entries
                .keys()
                .filter(|k| k.starts_with(&photo_prefix) && k.as_str() != key)
                .cloned()
                .collect();
            for stale in stale_keys {
                idx.remove_entry(&stale);
                stale_files.push(self.dir.join(stale));
            }
            idx.upsert(key.to_owned(), webp.len() as u64);

            if (idx.total_bytes > self.max_bytes || idx.entries.len() > self.max_entries)
                && (self.max_bytes > 0 && self.max_entries > 0)
            {
                let target_bytes = (self.max_bytes.saturating_mul(85)) / 100;
                let target_entries = ((self.max_entries * 85) / 100).max(1);
                let mut by_lru: BTreeMap<(u64, String), ()> = idx
                    .entries
                    .iter()
                    .map(|(k, v)| ((v.seq, k.clone()), ()))
                    .collect();
                while let Some(((seq, k), _)) = by_lru.pop_first() {
                    if idx.total_bytes <= target_bytes && idx.entries.len() <= target_entries {
                        break;
                    }
                    if k == key && idx.entries.len() == 1 {
                        break;
                    }
                    let _ = seq;
                    if idx.remove_entry(&k) {
                        evicted_files.push(self.dir.join(k));
                    }
                }
            }
        }

        for path in stale_files.into_iter().chain(evicted_files) {
            let _ = fs::remove_file(path);
        }
    }

    pub fn get_or_build(
        &self,
        photo_id: i64,
        thumb_version: i64,
        source_path: &Path,
        expected_bytes: u64,
        expected_mtime: i64,
    ) -> Result<Vec<u8>> {
        let _maintenance = self.maintenance.read().unwrap_or_else(|e| e.into_inner());
        let key = cache_key(photo_id, thumb_version, expected_bytes, expected_mtime);
        if let Some(cached) = self.try_read_cached(&key) {
            return Ok(cached);
        }

        let (slot, is_leader) = {
            let mut map = self
                .inflight
                .lock()
                .map_err(|_| anyhow!("preview inflight lock poisoned"))?;
            if let Some(existing) = map.get(&key) {
                (existing.clone(), false)
            } else {
                let created = InFlight::new();
                map.insert(key.clone(), created.clone());
                (created, true)
            }
        };

        if !is_leader {
            return slot.wait();
        }

        let mut leader = LeaderGuard {
            inflight: &self.inflight,
            key: key.clone(),
            slot: slot.clone(),
            completed: false,
        };

        let result = (|| -> Result<Vec<u8>> {
            let _permit = self.decode_sem.acquire();
            if let Some(cached) = self.try_read_cached(&key) {
                return Ok(cached);
            }

            ensure!(
                crate::import::verified_source(source_path),
                "MEDIA_NOT_FOUND"
            );
            let mut file = File::open(source_path).context("MEDIA_NOT_FOUND")?;
            let meta = file.metadata()?;
            ensure!(
                meta.len() == expected_bytes
                    && meta.len() <= MAX_SOURCE_READ_BYTES
                    && meta
                        .modified()?
                        .duration_since(UNIX_EPOCH)?
                        .as_nanos() as i64
                        == expected_mtime,
                "MEDIA_NOT_FOUND"
            );
            let mut raw = Vec::with_capacity(expected_bytes as usize);
            file.read_to_end(&mut raw)?;
            let webp = crate::import::decode_and_preview_from_bytes(&raw)?;
            ensure!(valid_webp_bytes(&webp), "PREVIEW_INVALID_WEBP");
            self.store_cached(photo_id, &key, &webp);
            Ok(webp)
        })();

        match &result {
            Ok(bytes) => slot.finish(Ok(bytes.clone())),
            Err(err) => slot.finish(Err(err.to_string())),
        }
        leader.completed = true;
        drop(leader);
        result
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
        let mtime = meta
            .modified()
            .unwrap()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos() as i64;
        (canonical, meta.len(), mtime)
    }

    fn decode_webp_dims(bytes: &[u8]) -> (u32, u32) {
        let decoded = webp::Decoder::new(bytes).decode().expect("valid webp decode");
        (decoded.width(), decoded.height())
    }

    #[test]
    fn preview_scales_caches_replaces_stale_and_evicts_lru() {
        let tmp = TempDirGuard::new("preview-unit");
        let cache_dir = tmp.0.join("cache");
        let src_dir = tmp.0.join("src");
        fs::create_dir_all(&src_dir).unwrap();

        let cache = PreviewCache::with_limits(cache_dir.clone(), 4096, 2);

        // 1. Large 800x1200 portrait scales down cleanly to short side 512 => 512x768.
        let (p1, b1, m1) = write_test_png(&src_dir.join("p1.png"), 800, 1200, 11);
        let out1 = cache.get_or_build(1, 1, &p1, b1, m1).unwrap();
        assert!(valid_webp_bytes(&out1));
        assert_eq!(decode_webp_dims(&out1), (512, 768));

        // 2. Small 200x300 is never upscaled.
        let (p2, b2, m2) = write_test_png(&src_dir.join("p2.png"), 200, 300, 22);
        let out2 = cache.get_or_build(2, 1, &p2, b2, m2).unwrap();
        assert!(valid_webp_bytes(&out2));
        assert_eq!(decode_webp_dims(&out2), (200, 300));

        // 3. Cache hit serves even if original is moved away; corrupt cache entry rebuilds from original.
        let (p3, b3, m3) = write_test_png(&src_dir.join("p3.png"), 1000, 500, 33);
        let cache_no_limit = PreviewCache::with_limits(tmp.0.join("cache2"), 1024 * 1024, 100);
        let built3 = cache_no_limit.get_or_build(3, 1, &p3, b3, m3).unwrap();
        assert_eq!(decode_webp_dims(&built3), (1000, 500));
        let cached_name = cache_key(3, 1, b3, m3);
        let cached_file = tmp.0.join("cache2").join(&cached_name);
        assert!(cached_file.is_file());

        // Delete source and confirm cache hit succeeds.
        fs::remove_file(&p3).unwrap();
        let hit3 = cache_no_limit.get_or_build(3, 1, &p3, b3, m3).unwrap();
        assert_eq!(hit3, built3);

        // Missing source on cache miss returns Err (enabling fallback).
        assert!(cache_no_limit.get_or_build(4, 1, &p3, b3, m3).is_err());

        // Corrupt cache file is discarded & rebuilt cleanly once source exists again.
        let (p3_new, b3_new, m3_new) = write_test_png(&src_dir.join("p3.png"), 900, 600, 44);
        let out3_new = cache_no_limit.get_or_build(3, 2, &p3_new, b3_new, m3_new).unwrap();
        assert_eq!(decode_webp_dims(&out3_new), (768, 512));
        // Previous key for photo 3 was removed automatically.
        assert!(!cached_file.is_file());

        let new_cached_name = cache_key(3, 2, b3_new, m3_new);
        let new_cached_file = tmp.0.join("cache2").join(&new_cached_name);
        fs::write(&new_cached_file, b"corrupt-webp").unwrap();
        let rebuilt = cache_no_limit.get_or_build(3, 2, &p3_new, b3_new, m3_new).unwrap();
        assert_eq!(decode_webp_dims(&rebuilt), (768, 512));

        // 4. Verify strict LRU eviction: with max_entries=2, touch p1 so p2 becomes LRU, then insert p5.
        let cache_lru = PreviewCache::with_limits(tmp.0.join("cache-lru"), 1024 * 1024, 2);
        let (lp1, lb1, lm1) = write_test_png(&src_dir.join("l1.png"), 300, 300, 51);
        let (lp2, lb2, lm2) = write_test_png(&src_dir.join("l2.png"), 300, 300, 52);
        let (lp3, lb3, lm3) = write_test_png(&src_dir.join("l3.png"), 300, 300, 53);
        cache_lru.get_or_build(10, 1, &lp1, lb1, lm1).unwrap();
        cache_lru.get_or_build(11, 1, &lp2, lb2, lm2).unwrap();
        // Touch 10 so 11 is the oldest.
        cache_lru.get_or_build(10, 1, &lp1, lb1, lm1).unwrap();
        // Insert 12 -> exceeds max_entries (2) -> targets (2*85/100)=1 -> evicts 11 and leaves <= 2!
        cache_lru.get_or_build(12, 1, &lp3, lb3, lm3).unwrap();
        assert!(tmp.0.join("cache-lru").join(cache_key(12, 1, lb3, lm3)).is_file());
        assert!(!tmp.0.join("cache-lru").join(cache_key(11, 1, lb2, lm2)).is_file());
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
        let mtime = meta
            .modified()
            .unwrap()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos() as i64;
        let tmp = TempDirGuard::new("preview-sample");
        let cache = PreviewCache::new(tmp.0.join("preview-cache"));

        let first = cache.get_or_build(999, 1, &path, meta.len(), mtime).unwrap();
        assert!(valid_webp_bytes(&first));
        let (pw, ph) = decode_webp_dims(&first);
        assert!(pw > 0 && ph > 0);
        assert!(pw.min(ph) <= 512 && pw.max(ph) <= 1536);

        // Second read hits disk cache cleanly.
        let second = cache.get_or_build(999, 1, &path, meta.len(), mtime).unwrap();
        assert_eq!(first, second);
    }
}
