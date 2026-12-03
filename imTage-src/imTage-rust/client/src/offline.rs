use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, FileTimes, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::SystemTime,
};

const MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ENTRIES: usize = 768;
const JSON_LIMIT: u64 = 2 * 1024 * 1024;
const THUMB_LIMIT: u64 = 1024 * 1024;

#[derive(Clone, Debug)]
pub(crate) struct OfflineCache {
    directory: PathBuf,
    partition: String,
    revoked: Arc<AtomicBool>,
}

fn key_limit(key: &str) -> Option<u64> {
    let path = key.split('?').next()?;
    match path {
        "/v1/photos" | "/v1/folders" | "/v1/tags" => Some(JSON_LIMIT),
        _ => {
            let mut rest = path.strip_prefix("/v1/photos/")?.split('/');
            let id = rest.next()?;
            if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            match (rest.next(), rest.next()) {
                (None, None) => Some(JSON_LIMIT),
                (Some("thumb"), None) => Some(THUMB_LIMIT),
                _ => None,
            }
        }
    }
}

impl OfflineCache {
    pub(crate) fn new(private: &Path, url: &str, pin: &str, token: &str) -> Result<Self> {
        ensure!(
            !private.as_os_str().is_empty()
                && !url.is_empty()
                && !pin.is_empty()
                && !token.is_empty(),
            "缺少离线缓存身份"
        );
        let mut identity = Sha256::new();
        for value in [url.trim_end_matches('/'), pin, token] {
            identity.update((value.len() as u64).to_be_bytes());
            identity.update(value.as_bytes());
        }
        let directory = private.join("imtage-browse-cache-v1");
        fs::create_dir_all(&directory)?;
        ensure!(
            !fs::symlink_metadata(&directory)?.file_type().is_symlink(),
            "离线缓存目录不可用"
        );
        Ok(Self {
            directory,
            partition: format!("{:x}", identity.finalize()),
            revoked: Arc::new(AtomicBool::new(false)),
        })
    }

    fn file(&self, key: &str) -> PathBuf {
        self.directory.join(format!(
            "{}.{:x}.cache",
            self.partition,
            Sha256::digest(key.as_bytes())
        ))
    }

    fn tombstone(&self) -> PathBuf {
        self.directory.join(format!("{}.revoked", self.partition))
    }

    // Each operation opens its own descriptor, so this also serializes independent
    // clients and processes sharing Android's app-private storage.
    fn lock(&self) -> Result<File> {
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.directory.join("cache.lock"))?;
        lock.lock()?;
        Ok(lock)
    }

    fn available(&self) -> bool {
        !self.revoked.load(Ordering::Acquire)
            && self.tombstone().try_exists().is_ok_and(|exists| !exists)
    }

    pub(crate) fn read(&self, key: &str) -> Option<Vec<u8>> {
        let limit = key_limit(key)?;
        let _lock = self.lock().ok()?;
        if !self.available() {
            return None;
        }
        let file = File::open(self.file(key)).ok()?;
        let size = file.metadata().ok()?.len();
        if size == 0 || size > limit {
            return None;
        }
        let mut bytes = Vec::with_capacity(size as usize);
        (&file).take(limit + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 != size {
            return None;
        }
        let _ = file.set_times(FileTimes::new().set_modified(SystemTime::now()));
        Some(bytes)
    }

    pub(crate) fn write(&self, key: &str, bytes: &[u8]) {
        let Some(limit) = key_limit(key) else { return };
        if bytes.is_empty() || bytes.len() as u64 > limit {
            return;
        }
        let Ok(_lock) = self.lock() else { return };
        if !self.available() {
            return;
        }
        let target = self.file(key);
        // Repeated responses are common when paging back through an album. Keep
        // their LRU timestamp without listing the cache or syncing identical bytes.
        if let Ok(mut cached) = File::open(&target) {
            if cached.metadata().is_ok_and(|m| m.len() == bytes.len() as u64) {
                let mut buffer = [0u8; 8192];
                if bytes.chunks(8192).all(|chunk| {
                    let part = &mut buffer[..chunk.len()];
                    cached.read_exact(part).is_ok() && part == chunk
                }) {
                    let _ = cached.set_times(FileTimes::new().set_modified(SystemTime::now()));
                    return;
                }
            }
        }
        if self.make_room(bytes.len() as u64).is_err() {
            return;
        }
        let scratch =
            self.directory
                .join(format!("{}.{}.tmp", self.partition, uuid::Uuid::new_v4()));
        let result = (|| -> Result<()> {
            let mut output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&scratch)?;
            output.write_all(bytes)?;
            output.sync_data()?;
            drop(output);
            fs::rename(&scratch, target)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&scratch);
        }
    }

    // The budget covers every credential partition, including older pairings.
    fn make_room(&self, incoming: u64) -> Result<()> {
        let mut entries = Vec::new();
        let mut total = incoming;
        for entry in fs::read_dir(&self.directory)? {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let path = entry.path();
            match path.extension().and_then(|ext| ext.to_str()) {
                Some("tmp") => {
                    fs::remove_file(path)?;
                }
                Some("cache" | "revoked") => {
                    let info = entry.metadata()?;
                    total = total.checked_add(info.len()).context("缓存大小无效")?;
                    entries.push((
                        info.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                        path,
                        info.len(),
                    ));
                }
                _ => {}
            }
        }
        let mut count = entries.len() + 1;
        if total <= MAX_BYTES && count <= MAX_ENTRIES {
            return Ok(());
        }
        entries.sort_unstable();
        for (_, path, size) in entries {
            if total <= MAX_BYTES && count <= MAX_ENTRIES {
                break;
            }
            fs::remove_file(path)?;
            total -= size;
            count -= 1;
        }
        Ok(())
    }

    pub(crate) fn revoke(&self) {
        self.revoked.store(true, Ordering::Release);
        let Ok(_lock) = self.lock() else { return };
        let marker = self.tombstone();
        // The marker also prevents an earlier in-flight request from another
        // client instance from repopulating a revoked partition.
        if !marker.exists() {
            let _ = self.make_room(0);
            let _ = File::create(&marker);
        }
        let prefix = format!("{}.", self.partition);
        if let Ok(entries) = fs::read_dir(&self.directory) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                if name.starts_with(&prefix) && (name.ends_with(".cache") || name.ends_with(".tmp"))
                {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_reads_and_same_size_replacements_respect_revocation() -> Result<()> {
        let private = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let cache = OfflineCache::new(&private,"https://test","pin","credential")?;
        let peer = OfflineCache::new(&private,"https://test","pin","credential")?;
        let key = "/v1/photos/1/thumb?v=1";
        let first = vec![2;8193];
        let mut changed = first.clone();
        changed[8192]=3;
        cache.write(key,&first);
        peer.write(key,&first);
        assert_eq!(peer.read(key).unwrap(),first);
        peer.write(key,&changed);
        assert_eq!(cache.read(key).unwrap(),changed);
        cache.revoke();
        peer.write(key,&first);
        assert!(peer.read(key).is_none());
        fs::remove_dir_all(private)?;
        Ok(())
    }
}
