mod album;
#[cfg(target_os = "android")]
mod android;
mod appearance;
mod media;
mod model;
mod reader;
mod settings;
#[cfg(windows)]
mod tray;

use appearance::{activate, reduce_motion};
use eframe::egui::{self, Color32, Context, Key};
#[cfg(target_os = "android")]
use egui::Vec2;
use imtage_client::Client;
use media::{field, Kind, Media, MediaKey};
use model::*;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

enum Reply {
    Connect(anyhow::Result<Client>),
    Discover(anyhow::Result<Vec<Value>>),
    Page(u64, bool, anyhow::Result<Value>),
    Detail(String, anyhow::Result<Value>),
    Action(String, Vec<Value>, anyhow::Result<Value>),
    Admin(String, anyhow::Result<Value>),
    #[cfg(windows)]
    Picked(Option<PathBuf>),
    Revision(u64, anyhow::Result<Value>),
    #[cfg(windows)]
    Stats(anyhow::Result<Value>),
    TagCard(u64, String, anyhow::Result<Value>),
}
struct TabState {
    browse: Browse,
    reader: Option<Reader>,
    history: Vec<(Browse, Option<Reader>)>,
}

struct Gallery {
    ctx: Context,
    client: Option<Client>,
    media: Option<Media>,
    tx: mpsc::Sender<Reply>,
    rx: mpsc::Receiver<Reply>,
    browse: Browse,
    reader: Option<Reader>,
    history: Vec<(Browse, Option<Reader>)>,
    active_root: Page,
    tabs: HashMap<Page, TabState>,
    album: album::AlbumUiState,
    serial: u64,
    loading: bool,
    message: String,
    action_notice: Option<(String, Option<Instant>, bool)>,
    undo: Option<(String, Vec<Value>)>,
    busy: bool,
    settings: settings::Settings,
    folder_names: HashMap<String, String>,
    poll: Instant,
    private: Option<PathBuf>,
    layout: album::Layout,
    revision_pending: bool,
    changed: bool,
    offline: bool,
    layout_epoch: u64,
    tag_cards: HashMap<String, Value>,
    drag_select: Option<(bool, std::collections::HashSet<String>)>,
}
impl Gallery {
    fn new(cc: &eframe::CreationContext<'_>, private: Option<PathBuf>) -> Self {
        let ctx = cc.egui_ctx.clone();
        appearance::install(&ctx);
        let mut fonts = egui::FontDefinitions::default();
        for path in [
            r"C:\Windows\Fonts\msyh.ttc",
            r"C:\Windows\Fonts\msyhbd.ttc",
            "/system/fonts/NotoSansCJK-Regular.ttc",
            "/system/fonts/NotoSansSC-Regular.otf",
            "/system/fonts/NotoSansCJK-VF.ttc",
            "/system/fonts/NotoSansSC-VF.ttf",
            "/product/fonts/NotoSansCJK-Regular.ttc",
            "/system/fonts/NotoSerifCJK-Regular.ttc",
        ] {
            if let Ok(bytes) = std::fs::read(path) {
                fonts.font_data.insert(
                    "gallery-cjk".into(),
                    egui::FontData::from_owned(bytes).into(),
                );
                for family in [egui::FontFamily::Proportional, egui::FontFamily::Monospace] {
                    fonts
                        .families
                        .get_mut(&family)
                        .unwrap()
                        .push("gallery-cjk".into());
                }
                break;
            }
        }
        ctx.set_fonts(fonts);
        let (tx, rx) = mpsc::channel();
        let mut app = Self {
            ctx,
            client: None,
            media: None,
            tx,
            rx,
            browse: Browse::new(Page::Photos),
            reader: None,
            history: vec![],
            active_root: Page::Photos,
            tabs: Default::default(),
            album: Default::default(),
            serial: 0,
            loading: false,
            message: String::new(),
            action_notice: None,
            undo: None,
            busy: false,
            settings: Default::default(),
            folder_names: Default::default(),
            poll: Instant::now(),
            private,
            layout: Default::default(),
            revision_pending: false,
            changed: false,
            offline: false,
            layout_epoch: 0,
            tag_cards: Default::default(),
            drag_select: None,
        };
        app.connect();
        app
    }
    fn task(&self, job: impl FnOnce() -> Reply + Send + 'static) {
        let (tx, ctx) = (self.tx.clone(), self.ctx.clone());
        std::thread::spawn(move || {
            let reply = job();
            if tx.send(reply).is_ok() {
                ctx.request_repaint();
            }
        });
    }
    fn load(&mut self, append: bool) {
        if append && (self.loading || self.browse.next.is_empty()) {
            return;
        }
        let Some(c) = self.client.clone() else {
            return;
        };
        self.serial += 1;
        let serial = self.serial;
        self.loading = true;
        if !append {
            self.changed = false;
        }
        let path = self.browse.url(append);
        self.task(move || Reply::Page(serial, append, c.get(&path)));
    }
    fn item(&self) -> Option<&Value> {
        self.browse.items.get(self.reader.as_ref()?.index)
    }
    fn detail(&self) {
        if let (Some(c), Some(item)) = (self.client.clone(), self.item()) {
            let key = id(item);
            self.task(move || Reply::Detail(key.clone(), c.get(&endpoint(&key, ""))));
        }
    }
    fn navigate(&mut self, next: Browse) {
        let old = std::mem::replace(&mut self.browse, next);
        self.history.push((old, self.reader.take()));
        self.layout_epoch += 1;
        self.drag_select = None;
        self.message.clear();
        self.load(false);
    }
    fn root(&mut self, page: Page) {
        if self.active_root == page {
            if !self.browse.loaded && !self.loading {
                self.load(false);
            }
            return;
        }
        let mut next = self.tabs.remove(&page).unwrap_or_else(|| {
            let mut browse = Browse::new(page);
            if page == Page::Tags {
                browse.filter.folder = self.browse.filter.folder.clone();
            }
            TabState {
                browse,
                reader: None,
                history: Vec::new(),
            }
        });
        std::mem::swap(&mut self.browse, &mut next.browse);
        std::mem::swap(&mut self.reader, &mut next.reader);
        std::mem::swap(&mut self.history, &mut next.history);
        self.tabs.insert(self.active_root, next);
        self.active_root = page;
        self.restore_view();
    }

    fn restore_view(&mut self) {
        self.serial += 1;
        self.layout_epoch += 1;
        self.changed = false;
        self.loading = false;
        self.drag_select = None;
        self.message.clear();
        self.browse.restore = Some(self.browse.scroll);
        if !self.browse.loaded || matches!(self.browse.page, Page::Tasks | Page::Host) {
            self.refresh_range();
        }
        if self.reader.is_some() {
            self.detail();
        }
        self.ctx.request_repaint();
    }
    fn return_view(&mut self) {
        if let Some((b, r)) = self.history.pop() {
            self.browse = b;
            self.reader = r;
            self.restore_view();
        } else {
            self.root(Page::Photos);
        }
    }
    fn back(&mut self) {
        if self.ctx.memory(|m| m.any_popup_open()) {
            self.ctx.memory_mut(|m| m.close_popup());
            return;
        }
        if self.settings.dismiss() {
            return;
        }
        if let Some(r) = self.reader.as_mut() {
            if r.fullscreen {
                r.fullscreen = false;
                self.ctx
                    .send_viewport_cmd(egui::ViewportCommand::Fullscreen(false));
            } else if r.drawer || r.info {
                r.drawer = false;
                r.info = false;
            } else if r.scale != 1. {
                r.reset_zoom();
            } else if r.slide {
                self.return_view();
            } else {
                self.close_reader();
            }
        } else if self.browse.selecting {
            self.browse.selecting = false;
            self.browse.selected.clear();
        } else if !self.history.is_empty() {
            self.return_view();
        } else if self.browse.page != Page::Photos {
            self.root(Page::Photos);
        }
    }
    fn close_reader(&mut self) {
        let same_entry = self
            .item()
            .is_some_and(|photo| id(photo) == self.browse.focus)
            && self.album_backdrop_valid(&self.ctx);
        if let Some(r) = self.reader.as_mut() {
            let now = self.ctx.input(|i| i.time);
            r.begin_close(now, same_entry);
            self.ctx.request_repaint();
        }
    }
    fn texture(&mut self, key: &str, ver: &str, kind: Kind) -> Option<egui::TextureHandle> {
        if key.is_empty() {
            return None;
        }
        let path = endpoint(
            key,
            if kind == Kind::Thumb {
                "thumb"
            } else {
                "original"
            },
        );
        self.media
            .as_mut()?
            .lookup(MediaKey(format!("{key}@{ver}"), kind), path)
    }
    fn action(
        &mut self,
        action: &str,
        rows: Vec<Value>,
        tag: String,
        value: bool,
        confirmed: bool,
    ) {
        if self.offline {
            self.message = "等待重新连接后再操作".into();
            return;
        }
        if self.busy {
            return;
        }
        let Some(c) = self.client.clone() else {
            return;
        };
        let versions: HashMap<_, _> = rows.iter().map(|v| (id(v), v["version"].clone())).collect();
        let ids: Vec<_> = rows.iter().map(id).collect();
        let a = action.to_owned();
        let body = json!({"action":a,"ids":ids,"versions":versions,"tag":tag,"value":value,"confirmed":confirmed});
        self.busy = true;
        self.task(move || Reply::Action(a, rows, c.post("/v1/actions", body)));
    }
    fn refresh_range(&mut self) {
        if !self.browse.photos() || self.browse.items.len() <= 120 {
            self.browse.place = self.browse.visible_anchor.clone();
            self.load(false);
            return;
        }
        let Some(c) = self.client.clone() else {
            return;
        };
        let mut b = Browse::new(self.browse.page);
        b.filter = self.browse.filter.clone();
        let count = self.browse.items.len();
        let current = self.item().map(id);
        self.browse.place = self.browse.visible_anchor.clone();
        self.serial += 1;
        let serial = self.serial;
        self.loading = true;
        self.changed = false;
        self.task(move || {
            Reply::Page(
                serial,
                false,
                (|| {
                    let mut items = Vec::new();
                    let mut result = c.get(&b.url(false))?;
                    loop {
                        items.extend(list(&result, "items"));
                        b.next = field(&result, &["nextCursor"]);
                        if b.next.is_empty()
                            || (items.len() >= count
                                && (current
                                    .as_ref()
                                    .is_none_or(|k| items.iter().any(|v| id(v) == *k))
                                    || items.len() > count + 120))
                        {
                            break;
                        }
                        result = c.get(&b.url(true))?;
                    }
                    result["items"] = json!(items);
                    Ok(result)
                })(),
            )
        })
    }
    fn tag_card(&self) {
        if self.browse.filter.include.len() != 1 || !self.browse.photos() {
            return;
        }
        if let Some(c) = self.client.clone() {
            let key = self.browse.filter.include[0].0.clone();
            let path = query(
                "/v1/tags",
                vec![
                    ("q", key.clone()),
                    ("folder", self.browse.filter.folder.clone()),
                ],
            );
            let serial = self.serial;
            self.task(move || Reply::TagCard(serial, key, c.get(&path)));
        }
    }
    fn stats(&self) {
        #[cfg(windows)]
        if let Some(c) = self.client.clone() {
            self.task(move || Reply::Stats(c.get("/v1/admin/status")));
        }
    }
    fn receive(&mut self) {
        while let Ok(reply) = self.rx.try_recv() {
            match reply {
                Reply::Connect(res) => {
                    self.settings.connecting = false;
                    match res {
                        Ok(c) => {
                            #[cfg(target_os = "android")]
                            let c = if let Some(p) = &self.private {
                                c.with_offline_cache(p)
                            } else {
                                c
                            };
                            self.persist(&c);
                            self.media = Some(Media::new(c.clone(), self.ctx.clone()));
                            self.client = Some(c);
                            self.offline = false;
                            self.stats();
                            self.message.clear();
                            self.root(Page::Photos);
                            #[cfg(target_os = "android")]
                            self.resume_navigation();
                        }
                        Err(e) => self.message = e.to_string(),
                    }
                }
                Reply::Discover(res) => {
                    self.settings.discovering = false;
                    match res {
                        Ok(list) => {
                            self.settings.hosts = list;
                            if self.settings.hosts.is_empty() {
                                self.message = "未发现主机，请填写 Windows 显示的地址".into();
                            }
                        }
                        Err(e) => self.message = e.to_string(),
                    }
                }
                Reply::Page(serial, append, res) if serial == self.serial => {
                    self.loading = false;
                    self.poll = Instant::now();
                    match res {
                        Ok(v) => {
                            self.offline = self.client.as_ref().is_some_and(|c| c.is_offline());
                            if self.offline {
                                self.message = "离线 · 正在显示已缓存的照片".into();
                            }
                            if self.browse.page == Page::Host {
                                self.settings.trash_count = v["trashCount"].as_u64();
                                self.settings.keep_running = v["keepRunning"] == true;
                            }
                            if self.browse.page == Page::Folders {
                                for f in list(&v, "items") {
                                    self.folder_names.insert(id(&f), field(&f, &["name"]));
                                }
                            }
                            let current = self.item().map(id);
                            let batch = list(&v, "items");
                            self.browse.next = field(&v, &["nextCursor"]);
                            self.browse.revision = field(&v, &["revision"]);
                            if self.browse.filter.order == "random" {
                                self.browse.filter.seed = field(&v, &["seed"]);
                            }
                            if append {
                                self.browse.items.extend(batch);
                            } else {
                                self.layout_epoch += 1;
                                self.browse.items = batch;
                                if let (Some(r), Some(key)) = (self.reader.as_mut(), current) {
                                    if self.browse.items.is_empty() {
                                        self.reader = None;
                                    } else {
                                        r.index = self
                                            .browse
                                            .items
                                            .iter()
                                            .position(|v| id(v) == key)
                                            .unwrap_or(r.index.min(self.browse.items.len() - 1));
                                    }
                                }
                            }
                            if !append {
                                self.tag_card();
                            }
                            self.browse.loaded = true;
                            self.browse.data = v;
                            #[cfg(target_os = "android")]
                            self.finish_resume();
                            if append && self.reader.as_ref().is_some_and(|r| r.pending_forward) {
                                self.reader.as_mut().unwrap().pending_forward = false;
                                self.advance(1, false);
                            }
                        }
                        Err(e) => {
                            let msg = e.to_string();
                            if append && msg.contains("CURSOR_EXPIRED") {
                                self.refresh_range();
                            } else {
                                self.auth_error(&msg);
                            }
                        }
                    }
                }
                Reply::Page(..) => {}
                Reply::Detail(key, result) if self.item().is_some_and(|i| id(i) == key) => {
                    match result {
                        Ok(v) => self.reader.as_mut().unwrap().detail = v,
                        Err(e) => self.auth_error(&e.to_string()),
                    }
                }
                Reply::Detail(..) => {}
                Reply::Action(a, rows, result) => {
                    self.busy = false;
                    match result {
                        Err(e) => {
                            self.auth_error(&e.to_string());
                            if a == "bookmark" && e.to_string().contains("VERSION_CONFLICT") {
                                self.tag_card();
                            }
                        }
                        Ok(v) => self.applied(&a, &rows, &v),
                    }
                }
                Reply::Revision(serial, res) => {
                    self.revision_pending = false;
                    self.poll = Instant::now();
                    match res {
                        Err(e) => self.auth_error(&e.to_string()),
                        Ok(v) if serial == self.serial => {
                            if self.offline || !self.browse.loaded {
                                self.offline = false;
                                self.message.clear();
                                self.refresh_range();
                            } else if field(&v, &["revision"]) != self.browse.revision {
                                if self.reader.is_none() && self.browse.scroll < 30.
                                    || !self.browse.photos()
                                {
                                    self.refresh_range();
                                } else {
                                    self.changed = true;
                                    if self.reader.is_some() {
                                        self.detail();
                                    }
                                }
                            }
                        }
                        Ok(_) => {}
                    }
                }
                Reply::TagCard(serial, key, Ok(v)) if serial == self.serial => {
                    if let Some(tag) = list(&v, "items")
                        .into_iter()
                        .chain(list(&v, "bookmarks"))
                        .find(|t| id(t) == key)
                    {
                        if tag["bookmarked"] == true {
                            self.settings.bookmarks.insert(key.clone());
                        } else {
                            self.settings.bookmarks.remove(&key);
                        }
                        self.tag_cards.insert(key, tag);
                    }
                }
                Reply::TagCard(..) => {}
                #[cfg(windows)]
                Reply::Stats(Ok(v)) => {
                    self.settings.trash_count = v["trashCount"].as_u64();
                    self.settings.keep_running = v["keepRunning"] == true;
                }
                #[cfg(windows)]
                Reply::Stats(Err(_)) => {}
                #[cfg(windows)]
                Reply::Picked(path) => {
                    if let Some(p) = path {
                        self.settings.import_path = p.to_string_lossy().into_owned();
                        self.settings.import_open = true;
                    }
                }
                Reply::Admin(key, r) => {
                    self.busy = false;
                    match r {
                        Ok(v) => {
                            if key == "pair-code" {
                                self.settings.pair_info = v;
                            } else {
                                self.message = "已保存".into();
                                self.load(false);
                            }
                        }
                        Err(e) => self.auth_error(&e.to_string()),
                    }
                }
            }
        }
    }
    fn applied(&mut self, action: &str, rows: &[Value], v: &Value) {
        let mut ok = vec![];
        let mut errors = vec![];
        for item in list(v, "items") {
            let key = id(&item);
            if item["ok"].as_bool() == Some(false) {
                errors.push(format!("{} {}", key, field(&item, &["error"])));
                continue;
            }
            if let Some(row) = rows.iter().find(|x| id(x) == key) {
                let mut row = row.clone();
                row["version"] = item["version"].clone();
                ok.push(row);
            }
            self.browse.selected.remove(&key);
        }
        if action == "bookmark" {
            for row in &ok {
                let key = id(row);
                let mut tag = row.clone();
                let saved = !tag["bookmarked"].as_bool().unwrap_or(false);
                tag["bookmarked"] = json!(saved);
                self.tag_cards.insert(key.clone(), tag);
                if saved {
                    self.settings.bookmarks.insert(key);
                } else {
                    self.settings.bookmarks.remove(&key);
                }
            }
        }
        // Hidden pages keep their context and refresh their data when revisited.
        for (b, _) in &mut self.history {
            b.loaded = false;
        }
        for tab in self.tabs.values_mut() {
            tab.browse.loaded = false;
            for (b, _) in &mut tab.history {
                b.loaded = false;
            }
        }
        if matches!(action, "restore" | "trash" | "system_recycle") {
            self.stats();
        }
        if matches!(action, "trash" | "restore") && !ok.is_empty() {
            self.undo = Some((
                if action == "trash" {
                    "restore"
                } else {
                    "trash"
                }
                .into(),
                ok.clone(),
            ));
        }
        self.message = if errors.is_empty() {
            match action {
                "trash" => format!("已移入回收站 · {} 张", ok.len()),
                "restore" => format!("已恢复 {} 张照片", ok.len()),
                "bookmark" => "已更新收藏标签".into(),
                "favorite" => "已更新照片收藏".into(),
                _ => "已保存".into(),
            }
        } else {
            errors.join(" · ")
        };
        let can_undo = matches!(action, "trash" | "restore") && !ok.is_empty();
        let expires = errors.is_empty().then(|| {
            let lifetime = Duration::from_secs(if can_undo { 8 } else { 4 });
            self.ctx.request_repaint_after(lifetime);
            Instant::now() + lifetime
        });
        self.action_notice = Some((self.message.clone(), expires, can_undo));
        if self.browse.selected.is_empty() {
            self.browse.selecting = false;
        }
        if matches!(action, "trash" | "restore" | "system_recycle") {
            let ids: std::collections::HashSet<_> = ok.iter().map(id).collect();
            fn adjust(
                b: &mut Browse,
                r: &mut Option<Reader>,
                ids: &std::collections::HashSet<String>,
                action: &str,
            ) {
                if !b.photos()
                    || (action == "trash" && b.page == Page::Trash)
                    || (action == "restore" && b.page != Page::Trash)
                {
                    return;
                }
                let key = r.as_ref().and_then(|x| b.items.get(x.index)).map(id);
                b.items.retain(|v| !ids.contains(&id(v)));
                b.selected.retain(|key| !ids.contains(key));
                if let Some(rr) = r {
                    if b.items.is_empty() {
                        *r = None;
                    } else {
                        rr.index = b
                            .items
                            .iter()
                            .position(|v| Some(id(v)) == key)
                            .unwrap_or(rr.index.min(b.items.len() - 1));
                        if Some(id(&b.items[rr.index])) != key {
                            rr.detail = Value::Null;
                            rr.reset_zoom();
                        }
                        if ids.contains(&b.focus) {
                            b.focus = id(&b.items[rr.index]);
                            b.place = Some((b.focus.clone(), 0.));
                            rr.entry_rect = None;
                        }
                    }
                }
            }
            adjust(&mut self.browse, &mut self.reader, &ids, action);
            for (b, r) in &mut self.history {
                adjust(b, r, &ids, action);
            }
            for tab in self.tabs.values_mut() {
                adjust(&mut tab.browse, &mut tab.reader, &ids, action);
                for (b, r) in &mut tab.history {
                    adjust(b, r, &ids, action);
                }
            }
            self.layout_epoch += 1;
        }
        if self.reader.is_some() {
            self.detail();
        } else {
            self.refresh_range();
        }
    }
    fn auth_error(&mut self, error: &str) {
        self.message = error.into();
        if error.contains("error sending request") || error.contains("timed out") {
            self.offline = true;
            self.message = "主机未连接 · 正在等待重新连接".into();
        }
        if cfg!(target_os = "android") && error.starts_with("HTTP 401 ·") {
            self.serial += 1;
            self.layout_epoch += 1;
            self.offline = false;
            self.loading = false;
            self.busy = false;
            self.settings = Default::default();
            self.undo = None;
            self.tag_cards.clear();
            self.folder_names.clear();
            self.media = None;
            self.client = None;
            self.history.clear();
            self.tabs.clear();
            self.active_root = Page::Photos;
            self.album = Default::default();
            self.reader = None;
            self.browse = Browse::new(Page::Photos);
            if let Some(p) = &self.private {
                let _ = std::fs::write(p.join("connection.json"), b"{}");
            }
        }
    }
    fn undo(&mut self) {
        if !self.busy && !self.offline {
            if let Some((a, rows)) = self.undo.take() {
                self.action(&a, rows, String::new(), false, false);
            }
        }
    }
}
impl eframe::App for Gallery {
    fn update(&mut self, ctx: &Context, _frame: &mut eframe::Frame) {
        #[cfg(windows)]
        appearance::sync_preferences(ctx);
        #[cfg(target_os = "android")]
        if !self.mobile_frame(ctx) {
            return;
        }
        self.receive();
        #[cfg(windows)]
        if self.settings.keep_running
            && ctx.input(|i| i.viewport().close_requested())
            && tray::hide(_frame)
        {
            ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
            return;
        }
        if let Some(m) = &mut self.media {
            m.poll(ctx);
        }
        if self.client.is_none() {
            self.onboarding(ctx);
            #[cfg(target_os = "android")]
            android::finish_frame(ctx);
            return;
        }
        if ctx.input(|i| i.key_pressed(Key::Escape)) {
            self.back();
        }
        if (!ctx.wants_keyboard_input() || self.album_grid_has_focus(ctx))
            && !cfg!(target_os = "android")
            && !self.settings.modal_open()
            && !ctx.memory(|m| m.any_popup_open())
        {
            if ctx.input(|i| i.modifiers.command && i.key_pressed(Key::Z)) {
                self.undo();
            }
            if ctx.input(|i| {
                i.events.iter().any(|e| {
                    matches!(
                        e,
                        egui::Event::Key {
                            key: Key::Delete,
                            pressed: true,
                            repeat: false,
                            ..
                        }
                    )
                })
            }) {
                let rows = self.targets();
                if !rows.is_empty() && self.browse.page != Page::Trash {
                    self.action("trash", rows, String::new(), true, false);
                }
            }
            if ctx.input(|i| i.key_pressed(Key::F5))
                && !self.browse.items.is_empty()
                && self.browse.photos()
            {
                self.start_slide(None);
            }
        }
        if let Some(r) = &self.reader {
            let view = ctx.available_rect();
            if r.show_backdrop(ctx.input(|i| i.time)) {
                self.album_backdrop(ctx);
            }
            self.reader_ui(ctx, view);
        } else {
            self.album_ui(ctx);
        }
        self.dialogs(ctx);
        let mut show_undo = false;
        if let Some((notice, until, can_undo)) = &self.action_notice {
            if notice != &self.message {
                self.action_notice = None;
            } else if until.is_some_and(|t| Instant::now() >= t) {
                self.message.clear();
                self.action_notice = None;
            } else {
                show_undo = *can_undo && self.undo.is_some();
            }
        }
        if !self.message.is_empty() {
            egui::Area::new("notification".into())
                .anchor(egui::Align2::CENTER_BOTTOM, [0., -55.])
                .order(egui::Order::Foreground)
                .show(ctx, |ui| {
                    egui::Frame::popup(ui.style()).show(ui, |ui| {
                        ui.horizontal_wrapped(|ui| {
                            let _notice = ui.label(&self.message);
                            #[cfg(target_os = "android")]
                            android::describe(ui, _notice.rect, "notification-text", &self.message);
                            if show_undo
                                && activate(
                                    &ui.button("撤销"),
                                    "notification-undo",
                                    "撤销上次回收或恢复",
                                    false,
                                )
                            {
                                self.undo();
                            }
                            if activate(
                                &ui.small_button("×"),
                                "notification-close",
                                "收起提示",
                                false,
                            ) {
                                self.message.clear();
                                self.action_notice = None;
                            }
                        });
                    });
                });
        }
        let focused = ctx.input(|i| i.focused);
        if focused && !self.loading {
            if !self.revision_pending && self.poll.elapsed() > Duration::from_secs(4) {
                self.poll = Instant::now();
                if matches!(self.browse.page, Page::Tasks | Page::Host) {
                    self.load(false);
                } else if let Some(c) = self.client.clone() {
                    self.revision_pending = true;
                    let serial = self.serial;
                    self.task(move || Reply::Revision(serial, c.get("/v1/revision")));
                }
            }
            ctx.request_repaint_after(Duration::from_secs(3));
        }
        #[cfg(target_os = "android")]
        {
            self.snapshot();
            android::finish_frame(ctx);
        }
    }
}
#[cfg(windows)]
impl Drop for Gallery {
    fn drop(&mut self) {
        if let Some(c) = &self.client {
            imtage_client::shutdown_desktop(c);
        }
    }
}

fn options() -> eframe::NativeOptions {
    let viewport = egui::ViewportBuilder::default()
        .with_title("imTage")
        .with_inner_size([1160., 780.])
        .with_min_inner_size([400., 360.]);
    #[cfg(windows)]
    let viewport = if let Ok(img) =
        image::load_from_memory(include_bytes!("../../../../imTage-assets/imTage-icon.png"))
    {
        let rgba = img.to_rgba8();
        let (width, height) = rgba.dimensions();
        viewport.with_icon(egui::IconData {
            rgba: rgba.into_raw(),
            width,
            height,
        })
    } else {
        viewport
    };
    eframe::NativeOptions {
        renderer: eframe::Renderer::Wgpu,
        viewport,
        ..Default::default()
    }
}

#[cfg(not(target_os = "android"))]
pub fn run_desktop() -> eframe::Result<()> {
    eframe::run_native(
        "imTage",
        options(),
        Box::new(|cc| Ok(Box::new(Gallery::new(cc, None)))),
    )
}
#[cfg(target_os = "android")]
#[no_mangle]
pub fn android_main(app: winit::platform::android::activity::AndroidApp) {
    android::bind(Some(app.clone()));
    let private = app.internal_data_path();
    let mut opts = options();
    opts.android_app = Some(app);
    let _ = eframe::run_native(
        "imTage",
        opts,
        Box::new(move |cc| Ok(Box::new(Gallery::new(cc, private)))),
    );
    android::bind(None);
}
