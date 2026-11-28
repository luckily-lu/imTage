use crate::media::field;
use eframe::egui::{Rect, Vec2};
use serde_json::Value;
use std::collections::HashSet;

#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Page {
    Photos,
    Tags,
    Folders,
    Favorites,
    Trash,
    Tasks,
    Host,
}
impl Page {
    pub fn title(self) -> &'static str {
        match self {
            Self::Photos => "照片",
            Self::Tags => "标签",
            Self::Folders => "文件夹",
            Self::Favorites => "已收藏照片",
            Self::Trash => "回收站",
            Self::Tasks => "导入与任务",
            Self::Host => "主机与设备",
        }
    }
}
#[derive(serde::Serialize, serde::Deserialize, Clone, Default)]
pub struct Filter {
    pub folder: String,
    pub include: Vec<(String, String)>,
    pub exclude: Vec<(String, String)>,
    pub search: String,
    pub order: String,
    pub seed: String,
}
pub fn query(base: &str, pairs: Vec<(&str, String)>) -> String {
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        if !v.is_empty() {
            params.append_pair(k, &v);
        }
    }
    format!("{}?{}", base, params.finish())
}
#[derive(Clone)]
pub struct Browse {
    pub page: Page,
    pub filter: Filter,
    pub items: Vec<Value>,
    pub data: Value,
    pub cols: usize,
    pub scroll: f32,
    pub restore: Option<f32>,
    pub next: String,
    pub revision: String,
    pub category: String,
    pub sub: String,
    pub branch_name: String,
    pub bookmark_all: bool,
    pub focus: String,
    pub selected: HashSet<String>,
    pub selecting: bool,
    pub anchor: String,
    pub visible_anchor: Option<(String, f32)>,
    #[cfg(target_os = "android")]
    pub resume_anchor: Option<(String, f32)>,
    #[cfg(target_os = "android")]
    pub resume_reader: Value,
    pub pinch: f32,
    pub place: Option<(String, f32)>,
    pub pick_mode: i8,
    pub loaded: bool,
}
impl Browse {
    pub fn new(page: Page) -> Self {
        Self {
            page,
            filter: Default::default(),
            items: vec![],
            data: Value::Null,
            cols: 3,
            scroll: 0.,
            restore: None,
            next: String::new(),
            revision: String::new(),
            category: String::new(),
            sub: String::new(),
            branch_name: String::new(),
            bookmark_all: false,
            focus: String::new(),
            selected: Default::default(),
            selecting: false,
            anchor: String::new(),
            visible_anchor: None,
            #[cfg(target_os = "android")]
            resume_anchor: None,
            #[cfg(target_os = "android")]
            resume_reader: Value::Null,
            pinch: 1.,
            place: None,
            pick_mode: 0,
            loaded: false,
        }
    }
    pub fn photos(&self) -> bool {
        matches!(self.page, Page::Photos | Page::Favorites | Page::Trash)
    }
    pub fn url(&self, append: bool) -> String {
        match self.page {
            Page::Photos | Page::Favorites | Page::Trash => {
                let f = &self.filter;
                query(
                    "/v1/photos",
                    vec![
                        ("folder", f.folder.clone()),
                        (
                            "include",
                            f.include
                                .iter()
                                .map(|t| t.0.as_str())
                                .collect::<Vec<_>>()
                                .join(","),
                        ),
                        (
                            "exclude",
                            f.exclude
                                .iter()
                                .map(|t| t.0.as_str())
                                .collect::<Vec<_>>()
                                .join(","),
                        ),
                        ("q", f.search.clone()),
                        (
                            "favorites",
                            (self.page == Page::Favorites)
                                .then_some("true")
                                .unwrap_or("")
                                .into(),
                        ),
                        (
                            "trash",
                            (self.page == Page::Trash)
                                .then_some("true")
                                .unwrap_or("")
                                .into(),
                        ),
                        (
                            "sort",
                            if !f.order.is_empty() {
                                f.order.clone()
                            } else if f.include.is_empty() {
                                "latest".into()
                            } else {
                                "fit".into()
                            },
                        ),
                        ("seed", f.seed.clone()),
                        (
                            "cursor",
                            if append {
                                self.next.clone()
                            } else {
                                String::new()
                            },
                        ),
                        ("limit", "120".into()),
                    ],
                )
            }
            Page::Tags => query(
                "/v1/tags",
                vec![
                    ("folder", self.filter.folder.clone()),
                    ("category", self.category.clone()),
                    ("subcategory", self.sub.clone()),
                    ("q", self.filter.search.clone()),
                ],
            ),
            Page::Folders => "/v1/folders".into(),
            Page::Tasks => "/v1/admin/tasks".into(),
            Page::Host => "/v1/admin/status".into(),
        }
    }
    pub fn title(&self) -> String {
        if self.photos() && !self.filter.include.is_empty() {
            let t = &self.filter.include;
            if t.len() == 1 {
                t[0].1.clone()
            } else {
                format!("{} +{}", t[0].1, t.len() - 1)
            }
        } else if !self.branch_name.is_empty() {
            self.branch_name.clone()
        } else {
            self.page.title().into()
        }
    }
}
#[derive(Clone)]
pub struct Reader {
    pub index: usize,
    pub detail: Value,
    pub drawer: bool,
    pub info: bool,
    pub search: String,
    pub tag_scroll: f32,
    pub tag_focus: String,
    pub restore_tag_focus: bool,
    pub tools: bool,
    pub scale: f32,
    pub pan: Vec2,
    pub fit_width: bool,
    pub start_box: Option<Rect>,
    pub entry_rect: Option<Rect>,
    pub closing: Option<f64>,
    pub openness: Motion,
    back_origin: Option<f32>,
    pub pending_forward: bool,
    pub slide: bool,
    pub slide_activity: Option<f64>,
    pub paused: bool,
    pub seconds: u64,
    pub since: Option<std::time::Instant>,
    pub fullscreen: bool,
    pub drag: Vec2,
    pub panned_touch: bool,
    pub gesture: Gesture,
    pub page_offset: f32,
    pub page_motion: Option<(Motion, isize)>,
    pub slide_target: Option<String>,
    pub slide_previous: Option<(eframe::egui::TextureHandle, Vec2, f64)>,
    pub end: bool,
}
#[derive(Clone, Copy, Default, PartialEq)]
pub enum Gesture {
    #[default]
    Undecided,
    Page,
    Vertical,
    Pan,
}

#[derive(Clone, Copy)]
pub struct Motion {
    pub from: f32,
    pub to: f32,
    pub at: f64,
    pub duration: f64,
}
impl Motion {
    pub fn value(self, now: f64) -> f32 {
        if self.finished(now) {
            self.to
        } else {
            let t = ((now - self.at) / self.duration).clamp(0., 1.) as f32;
            self.to + (self.from - self.to) * (1. - t).powi(2)
        }
    }
    pub fn finished(self, now: f64) -> bool {
        self.duration <= 0. || now >= self.at + self.duration
    }
    pub fn new(from: f32, to: f32, now: f64, duration: f64) -> Self {
        Self {
            from,
            to,
            at: now,
            duration,
        }
    }
}
impl Reader {
    pub fn new(index: usize, rect: Option<Rect>, time: f64) -> Self {
        Self {
            index,
            detail: Value::Null,
            drawer: false,
            info: false,
            search: String::new(),
            tag_scroll: 0.,
            tag_focus: String::new(),
            restore_tag_focus: false,
            tools: !cfg!(target_os = "android"),
            scale: 1.,
            pan: Vec2::ZERO,
            fit_width: cfg!(target_os = "android"),
            start_box: rect,
            entry_rect: rect,
            closing: None,
            openness: Motion::new(if rect.is_some() { 0. } else { 1. }, 1., time, 0.24),
            back_origin: None,
            pending_forward: false,
            slide: false,
            slide_activity: None,
            paused: false,
            seconds: 5,
            since: None,
            fullscreen: false,
            drag: Vec2::ZERO,
            panned_touch: false,
            gesture: Gesture::Undecided,
            page_offset: 0.,
            page_motion: None,
            slide_target: None,
            slide_previous: None,
            end: false,
        }
    }
    pub fn reset_zoom(&mut self) {
        self.scale = 1.;
        self.pan = Vec2::ZERO;
    }
    pub fn show_backdrop(&self, now: f64) -> bool {
        self.closing.is_some() || self.back_origin.is_some() || self.openness.value(now) < 1.
    }
    pub fn begin_close(&mut self, now: f64, same_entry: bool) {
        if self.closing.is_none() {
            let p = self.openness.value(now);
            self.start_box = self.entry_rect.filter(|_| same_entry);
            self.openness = Motion::new(p, 0., now, 0.24 * f64::from(p));
            self.closing = Some(now);
            self.back_origin = None;
        }
    }
    pub fn preview_back(&mut self, now: f64, fraction: f32, same_entry: bool) {
        let p = self.openness.value(now);
        let origin = *self.back_origin.get_or_insert(p);
        let value = origin * (1. - fraction.clamp(0., 1.));
        self.closing = None;
        self.start_box = self.entry_rect.filter(|_| same_entry);
        self.openness = Motion::new(value, value, now, 0.);
    }
    pub fn cancel_back(&mut self, now: f64) {
        let p = self.openness.value(now);
        self.back_origin = None;
        self.closing = None;
        self.openness = Motion::new(p, 1., now, 0.24 * f64::from(1. - p));
    }
}
pub fn id(v: &Value) -> String {
    field(v, &["id"])
}
pub fn list(v: &Value, key: &str) -> Vec<Value> {
    v[key].as_array().cloned().unwrap_or_default()
}
pub fn endpoint(id: &str, kind: &str) -> String {
    let mut u = url::Url::parse("http://localhost/v1/photos/").unwrap();
    {
        let mut parts = u.path_segments_mut().unwrap();
        parts.pop_if_empty().push(id);
        if !kind.is_empty() {
            parts.push(kind);
        }
    }
    u.path().into()
}
