use super::*;
use crate::model::{Gesture, Motion};
use egui::{Align2, Color32, FontId, Pos2, Rect, Sense, Vec2};

mod canvas;
mod controls;
mod inspector;
mod symbol;

impl Gallery {
    pub(super) fn start_slide(&mut self, start: Option<usize>) {
        if cfg!(target_os = "android")
            || self.browse.items.is_empty()
            || self.reader.as_ref().is_some_and(|r| r.slide)
        {
            return;
        }
        let idx = start
            .or_else(|| self.reader.as_ref().map(|r| r.index))
            .or_else(|| {
                self.browse
                    .items
                    .iter()
                    .position(|v| id(v) == self.browse.focus)
            })
            .unwrap_or(0);
        let snapshot = self.reader.take();
        self.history.push((self.browse.clone(), snapshot));
        self.open_reader(idx, None);
        let r = self.reader.as_mut().unwrap();
        r.slide = true;
        r.tools = true;
        r.fit_width = false;
    }
    pub(super) fn advance(&mut self, delta: isize, manual: bool) {
        let Some(r) = self.reader.as_mut() else {
            return;
        };
        if manual && r.slide {
            r.paused = true;
        }
        if manual {
            r.pending_forward = false;
            r.slide_target = None;
        }
        let to = r.index as isize + delta;
        if to >= self.browse.items.len() as isize && !self.browse.next.is_empty() {
            r.pending_forward = true;
            r.page_offset = 0.;
            self.load(true);
            return;
        }
        if to < 0 {
            return;
        }
        if to >= self.browse.items.len() as isize {
            if r.slide {
                r.end = true;
                r.paused = true;
            }
            return;
        }
        if r.slide && to as usize != r.index {
            r.slide_target = Some(id(&self.browse.items[to as usize]));
            self.ctx.request_repaint();
        } else if to as usize != r.index {
            self.select_reader_photo(to as usize);
        }
    }
    fn select_reader_photo(&mut self, index: usize) {
        let r = self.reader.as_mut().unwrap();
        r.index = index;
        r.detail = Value::Null;
        r.reset_zoom();
        r.start_box = None;
        r.search.clear();
        r.tag_scroll = 0.;
        r.tag_focus.clear();
        r.restore_tag_focus = false;
        r.page_offset = 0.;
        r.page_motion = None;
        r.slide_target = None;
        r.pending_forward = false;
        r.since = None;
        r.end = false;
        r.openness = Motion::new(1., 1., 0., 0.);
        r.closing = None;
        self.ctx.request_repaint();
        self.detail();
    }
    fn toggle_slide(&mut self) {
        let r = self.reader.as_mut().unwrap();
        let replay = r.end;
        r.paused = !r.paused;
        if !r.paused {
            r.reset_zoom();
        }
        r.pending_forward = false;
        r.slide_target = None;
        r.since = None;
        if replay {
            r.end = false;
            r.slide_target = self.browse.items.first().map(id);
        }
    }
    pub(super) fn reader_ui(&mut self, ctx: &Context, view: Rect) {
        if !ctx.wants_keyboard_input() && ctx.input(|i| i.key_pressed(Key::ArrowRight)) {
            self.advance(1, true);
        }
        if !ctx.wants_keyboard_input() && ctx.input(|i| i.key_pressed(Key::ArrowLeft)) {
            self.advance(-1, true);
        }
        let Some(r) = self.reader.as_ref() else {
            return;
        };
        if r.slide && !ctx.wants_keyboard_input() && ctx.input(|i| i.key_pressed(Key::Space)) {
            self.toggle_slide();
        }
        egui::Area::new("reader-surface".into())
            .order(egui::Order::Middle)
            .movable(false)
            .constrain(false)
            .fixed_pos(view.min)
            .default_size(view.size())
            .fade_in(false)
            .show(ctx, |ui| {
                ui.set_min_size(view.size());
                ui.set_max_size(view.size());
                let mut canvas =
                    ui.new_child(egui::UiBuilder::new().max_rect(view).id_salt("canvas"));
                let chrome = controls::Chrome::layout(
                    ui,
                    view,
                    self.reader.as_mut().unwrap(),
                    self.browse.items.len(),
                );
                self.image(&mut canvas, &chrome);
                if self.reader.is_some() {
                    self.reader_controls(ui, &chrome);
                }
            });
    }
    fn action_row(&self) -> Value {
        let r = self.reader.as_ref().unwrap();
        if r.detail["version"].is_number() {
            r.detail.clone()
        } else {
            self.item().cloned().unwrap_or_default()
        }
    }
}
