use eframe::egui::{self, Color32, ColorImage, Pos2, Rect, TextureHandle};
use image::{DynamicImage, ImageDecoder, ImageReader};
use imtage_client::Client;
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Kind {
    Thumb,
    Original,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct MediaKey(pub String, pub Kind);

struct Request {
    key: MediaKey,
    path: String,
}
struct Ready {
    key: MediaKey,
    result: Result<ColorImage, String>,
}
type Queue = Arc<(Mutex<Option<VecDeque<Request>>>, Condvar)>;

pub struct Media {
    queue: Queue,
    rx: mpsc::Receiver<Ready>,
    pending: HashSet<MediaKey>,
    cache: HashMap<MediaKey, (TextureHandle, u64)>,
    failed: HashMap<MediaKey, (Instant, String)>,
    tick: u64,
    wanted: HashSet<MediaKey>,
}

impl Media {
    pub fn new(client: Client, ctx: egui::Context) -> Self {
        let queue: Queue = Arc::new((Mutex::new(Some(VecDeque::new())), Condvar::new()));
        let (tx, rx) = mpsc::sync_channel(3);
        for _ in 0..3 {
            let (queue, tx, client, ctx) = (queue.clone(), tx.clone(), client.clone(), ctx.clone());
            std::thread::spawn(move || loop {
                let (lock, wake) = &*queue;
                let mut guard = lock.lock().unwrap();
                let request = loop {
                    match guard.as_mut() {
                        None => return,
                        Some(q) => {
                            if let Some(item) = q.pop_front() {
                                break item;
                            }
                        }
                    }
                    guard = wake.wait(guard).unwrap();
                };
                drop(guard);
                let result = (|| -> anyhow::Result<ColorImage> {
                    let mobile = cfg!(target_os = "android");
                    let thumb = request.key.1 == Kind::Thumb;
                    let max = if thumb {
                        1024 * 1024
                    } else if mobile {
                        64 * 1024 * 1024
                    } else {
                        128 * 1024 * 1024
                    };
                    let data = client.bytes_limited(&request.path, max)?;
                    let mut reader =
                        ImageReader::new(std::io::Cursor::new(data)).with_guessed_format()?;
                    let mut limits = image::Limits::default();
                    limits.max_alloc = Some(if thumb {
                        16 << 20
                    } else if mobile {
                        160 << 20
                    } else {
                        512 << 20
                    });
                    reader.limits(limits.clone());
                    let mut decoder = reader.into_decoder()?;
                    anyhow::ensure!(
                        decoder.total_bytes() <= limits.max_alloc.unwrap(),
                        "原图解码内存超过设备预算"
                    );
                    let orientation = decoder.orientation()?;
                    let mut decoded = DynamicImage::from_decoder(decoder)?;
                    decoded.apply_orientation(orientation);
                    let device_limit = ctx.input(|i| i.max_texture_side).max(1) as u32;
                    let limit = (if thumb {
                        1536
                    } else if mobile {
                        4096
                    } else {
                        8192
                    })
                    .min(device_limit);
                    let decoded = if decoded.width().max(decoded.height()) > limit {
                        decoded.thumbnail(limit, limit)
                    } else {
                        decoded
                    };
                    let rgba = decoded.into_rgba8();
                    Ok(ColorImage::from_rgba_unmultiplied(
                        [rgba.width() as usize, rgba.height() as usize],
                        &rgba,
                    ))
                })()
                .map_err(|e| e.to_string());
                if tx
                    .send(Ready {
                        key: request.key,
                        result,
                    })
                    .is_err()
                {
                    return;
                }
                ctx.request_repaint();
            });
        }
        Self {
            queue,
            rx,
            pending: Default::default(),
            cache: Default::default(),
            failed: Default::default(),
            tick: 0,
            wanted: Default::default(),
        }
    }

    pub fn poll(&mut self, ctx: &egui::Context) {
        if let Some(q) = self.queue.0.lock().unwrap().as_mut() {
            q.retain(|r| {
                let keep = self.wanted.contains(&r.key);
                if !keep {
                    self.pending.remove(&r.key);
                }
                keep
            });
        }
        self.wanted.clear();
        self.tick += 1;
        self.failed
            .retain(|_, (at, _)| at.elapsed() < Duration::from_secs(25));
        while let Ok(ready) = self.rx.try_recv() {
            self.pending.remove(&ready.key);
            match ready.result {
                Ok(img) => {
                    self.failed.remove(&ready.key);
                    let tex = ctx.load_texture(
                        format!("{:?}", ready.key),
                        img,
                        egui::TextureOptions::LINEAR,
                    );
                    self.cache.insert(ready.key, (tex, self.tick));
                }
                Err(e) => {
                    self.failed.insert(ready.key, (Instant::now(), e));
                }
            }
        }
        let mut used: usize = self.cache.values().map(|(t, _)| t.byte_size()).sum();
        let budget = if cfg!(target_os = "android") { 96 } else { 320 } * 1024 * 1024;
        while used > budget && self.cache.len() > 1 {
            let key = self
                .cache
                .iter()
                .min_by_key(|(_, (_, tick))| *tick)
                .unwrap()
                .0
                .clone();
            used -= self.cache.remove(&key).unwrap().0.byte_size();
        }
    }

    pub fn lookup(&mut self, key: MediaKey, path: String) -> Option<TextureHandle> {
        self.wanted.insert(key.clone());
        if let Some((texture, last)) = self.cache.get_mut(&key) {
            *last = self.tick;
            return Some(texture.clone());
        }
        if self
            .failed
            .get(&key)
            .is_some_and(|(at, _)| at.elapsed() < Duration::from_secs(12))
        {
            return None;
        }
        if self.pending.insert(key.clone()) {
            let (lock, wake) = &*self.queue;
            let mut guard = lock.lock().unwrap();
            if let Some(q) = guard.as_mut() {
                if q.len() >= 80 {
                    if let Some(old) = q.pop_back() {
                        self.pending.remove(&old.key);
                    }
                }
                let req = Request {
                    key: key.clone(),
                    path,
                };
                if key.1 == Kind::Original {
                    q.push_front(req);
                } else {
                    q.push_back(req);
                }
                wake.notify_one();
            }
        }
        None
    }

    pub fn error(&self, key: &MediaKey) -> Option<&str> {
        self.failed.get(key).map(|(_, s)| s.as_str())
    }
}

impl Drop for Media {
    fn drop(&mut self) {
        *self.queue.0.lock().unwrap() = None;
        self.queue.1.notify_all();
    }
}

pub fn cover(painter: &egui::Painter, rect: Rect, texture: &TextureHandle) {
    let size = texture.size_vec2();
    let scale = (rect.width() / size.x).max(rect.height() / size.y);
    let visible = rect.size() / (size * scale);
    let uv = Rect::from_center_size(Pos2::new(0.5, 0.5), visible);
    painter.image(texture.id(), rect, uv, Color32::WHITE);
}

pub fn field(v: &Value, names: &[&str]) -> String {
    names
        .iter()
        .find_map(|k| match &v[*k] {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
        .unwrap_or_default()
}
