use super::*;

const UV: Rect = Rect {
    min: Pos2::ZERO,
    max: Pos2::new(1., 1.),
};

fn source_size(photo: &Value) -> Vec2 {
    Vec2::new(
        photo["width"].as_f64().unwrap_or(1.) as f32,
        photo["height"].as_f64().unwrap_or(1.) as f32,
    )
    .max(Vec2::splat(1.))
}

// The viewport and catalogue dimensions are the only inputs to image layout.
// A thumbnail, a decoded original, and an adjacent preview all use this coordinate system.
#[derive(Clone, Copy)]
struct Placement {
    base: Vec2,
    center: Pos2,
    view: Rect,
}
impl Placement {
    fn new(view: Rect, source: Vec2, width: bool) -> Self {
        let factor = view.width() / source.x;
        let base = source
            * if width {
                factor
            } else {
                factor.min(view.height() / source.y)
            };
        let center = Pos2::new(view.center().x, view.top() + view.height().max(base.y) / 2.);
        Self { base, center, view }
    }
    fn rect(self, scale: f32, pan: Vec2) -> Rect {
        let size = self.base * scale;
        let half_overflow = ((size - self.view.size()) / 2.).max(Vec2::ZERO);
        let offset = (self.center + pan - self.view.center()).clamp(-half_overflow, half_overflow);
        Rect::from_center_size(self.view.center() + offset, size)
    }
}

fn shared_geometry(
    view: Rect,
    target: Rect,
    source: Vec2,
    entry: Option<(Rect, Rect)>,
    p: f32,
) -> (Rect, Rect) {
    let Some((entry, visible)) = entry else {
        return (target, view);
    };
    let cover = (entry.width() / source.x).max(entry.height() / source.y);
    let initial = Rect::from_center_size(entry.center(), source * cover);
    let blend = |a: Rect, b: Rect| Rect::from_min_max(a.min.lerp(b.min, p), a.max.lerp(b.max, p));
    (blend(initial, target), blend(visible, view).intersect(view))
}

impl Gallery {
    fn photo_texture(&mut self, photo: &Value, kind: Kind) -> Option<egui::TextureHandle> {
        let version = if kind == Kind::Original {
            "version"
        } else {
            "thumbnailVersion"
        };
        self.texture(&id(photo), &field(photo, &[version]), kind)
    }
    fn original_error(&self, photo: &Value) -> Option<String> {
        let key = MediaKey(
            format!("{}@{}", id(photo), field(photo, &["version"])),
            Kind::Original,
        );
        self.media.as_ref()?.error(&key).map(str::to_owned)
    }
    fn slide_frame(&mut self, now: f64, reduced: bool) {
        let Some(target) = self.reader.as_ref().and_then(|r| r.slide_target.clone()) else {
            return;
        };
        let Some(index) = self.browse.items.iter().position(|v| id(v) == target) else {
            self.reader.as_mut().unwrap().slide_target = None;
            return;
        };
        let next = self.browse.items[index].clone();
        if self.photo_texture(&next, Kind::Original).is_none() {
            if let Some(err) = self.original_error(&next) {
                let r = self.reader.as_mut().unwrap();
                r.paused = true;
                r.slide_target = None;
                r.since = None;
                self.message = format!("{} · {}", field(&next, &["name"]), error_label(&err));
            }
            return;
        }
        let previous = self
            .item()
            .cloned()
            .filter(|v| !reduced && id(v) != target)
            .and_then(|v| {
                self.photo_texture(&v, Kind::Original)
                    .map(|t| (t, source_size(&v), now))
            });
        self.select_reader_photo(index);
        self.reader.as_mut().unwrap().slide_previous = previous;
    }

    pub(super) fn image(&mut self, ui: &mut egui::Ui, chrome: &controls::Chrome) {
        let now = ui.input(|i| i.time);
        let reduced = reduce_motion(ui.ctx());
        if !ui.input(|i| i.focused) {
            if let Some(r) = self.reader.as_mut().filter(|r| r.slide) {
                r.paused = true;
                r.pending_forward = false;
                r.slide_target = None;
            }
        }
        self.slide_frame(now, reduced);
        let Some(photo) = self.item().cloned() else {
            return;
        };
        let source = source_size(&photo);
        let same_entry = id(&photo) == self.browse.focus;
        let original = self.photo_texture(&photo, Kind::Original);
        let ready = original.is_some();
        let texture = original.or_else(|| self.photo_texture(&photo, Kind::Thumb));
        let error = self.original_error(&photo);
        let (view, resp) = ui.allocate_exact_size(
            ui.available_size().max(Vec2::splat(1.)),
            Sense::click_and_drag(),
        );
        let label = format!("{}，轻点控制阅读器", field(&photo, &["name"]));
        let clicked = activate(&resp, "reader.canvas", &label, false);
        let (left, right) = {
            let idx = self.reader.as_ref().unwrap().index;
            (idx > 0, idx + 1 < self.browse.items.len())
        };
        let paginated = !self.browse.next.is_empty();
        let r = self.reader.as_mut().unwrap();
        let layout = Placement::new(view, source, r.fit_width && !r.slide);
        if reduced {
            r.openness.duration = 0.;
        }
        if r.scale < 0. {
            r.scale = (source.x / (ui.ctx().pixels_per_point() * layout.base.x)).max(0.001);
        }
        let step = interact(
            ui, &resp, clicked, chrome, layout, r, same_entry, left, right, reduced,
        );
        let p = r.openness.value(now);
        let photo_rect = layout.rect(r.scale, r.pan);
        r.pan = photo_rect.center() - layout.center;
        let painter = ui.painter().with_clip_rect(view);
        painter.rect_filled(view, 0., Color32::from_black_alpha((255. * p) as u8));
        let translation = Vec2::new(r.page_offset * view.width(), 0.);
        let (dest, clip) = shared_geometry(
            view,
            photo_rect.translate(translation),
            source,
            r.start_box.map(|entry| {
                let key = egui::Id::new(("album-entry-clip", &self.browse.focus));
                let visible = ui.ctx().data(|d| d.get_temp::<Rect>(key)).unwrap_or(entry);
                (entry, entry.intersect(visible))
            }),
            p,
        );
        let mut opacity = if r.start_box.is_some() { 1. } else { p };
        if let Some((previous, size, start)) = &r.slide_previous {
            let fade = ((now - *start) / 0.15).clamp(0., 1.) as f32;
            if fade < 1. && !reduced {
                painter.image(
                    previous.id(),
                    Placement::new(view, *size, false).rect(1., Vec2::ZERO),
                    UV,
                    Color32::WHITE,
                );
                opacity *= fade;
                ui.ctx().request_repaint();
            } else {
                r.slide_previous = None;
            }
        }
        if let Some(tex) = texture {
            painter.with_clip_rect(clip).image(
                tex.id(),
                dest,
                UV,
                Color32::from_white_alpha((255. * opacity) as u8),
            );
        } else if error.is_none() {
            let spinner = Rect::from_center_size(view.center() + translation, Vec2::splat(22.));
            ui.put(spinner, egui::Spinner::new().color(Color32::WHITE));
        }
        if !r.openness.finished(now) {
            ui.ctx().request_repaint();
        }
        if r.closing.is_some() && r.openness.finished(now) {
            self.reader = None;
            self.browse.restore = Some(self.browse.scroll);
            self.restore_grid_focus();
            ui.ctx().request_repaint();
            return;
        }
        let mut advance_slide = false;
        if let Some(err) = error {
            r.paused = true;
            painter.text(
                view.center(),
                Align2::CENTER_CENTER,
                error_label(&err),
                FontId::proportional(17.),
                Color32::WHITE,
            );
        } else if r.slide {
            if ready && !r.paused && r.slide_target.is_none() && !r.pending_forward {
                let elapsed = r.since.get_or_insert_with(Instant::now).elapsed();
                let delay = Duration::from_secs(r.seconds);
                if !left && !right && !paginated {
                    r.end = true;
                    r.paused = true;
                } else if elapsed >= delay {
                    advance_slide = true;
                } else {
                    ui.ctx().request_repaint_after(delay - elapsed);
                }
            }
        }
        let width_mode = r.fit_width && !r.slide;
        let offset = r.page_offset;
        let idx = r.index;
        let prefetch_page = idx + 1 >= self.browse.items.len()
            && paginated
            && !self.loading
            && (offset < -0.01 || r.slide && !r.paused);
        let preload_slide = r.slide && !r.paused && ready;
        let preload_neighbors = !r.slide && offset == 0.;
        let neighbor_index = if offset < 0. {
            idx.checked_add(1)
        } else if offset > 0. {
            idx.checked_sub(1)
        } else {
            None
        };
        if let Some(neighbor) = neighbor_index
            .and_then(|i| self.browse.items.get(i))
            .cloned()
        {
            let texture = self
                .photo_texture(&neighbor, Kind::Thumb)
                .or_else(|| self.photo_texture(&neighbor, Kind::Original));
            if let Some(tex) = texture {
                let rect = Placement::new(view, source_size(&neighbor), width_mode)
                    .rect(1., Vec2::ZERO)
                    .translate(Vec2::new((offset - offset.signum()) * view.width(), 0.));
                painter.image(
                    tex.id(),
                    rect,
                    UV,
                    Color32::from_white_alpha((255. * p) as u8),
                );
            }
        } else if preload_slide {
            if let Some(next) = self.browse.items.get(idx + 1).cloned() {
                self.photo_texture(&next, Kind::Original);
            }
        } else if preload_neighbors {
            for index in [idx.checked_sub(1), idx.checked_add(1)]
                .into_iter()
                .flatten()
            {
                if let Some(neighbor) = self.browse.items.get(index).cloned() {
                    self.photo_texture(&neighbor, Kind::Thumb);
                }
            }
        }
        if prefetch_page {
            self.load(true);
        }
        match step {
            Action::Advance(delta) => self.advance(delta, true),
            Action::Back => self.close_reader(),
            Action::Play => self.toggle_slide(),
            Action::None if advance_slide => self.advance(1, false),
            _ => {}
        }
    }
}

fn error_label(err: &str) -> String {
    if err.contains("404") || err.contains("410") {
        "原图丢失".into()
    } else {
        format!("原图读取失败 · {err}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reader_geometry_preserves_crop_and_aspect() {
        let source = Vec2::new(200., 1000.);
        let view = Rect::from_min_size(Pos2::new(8., 14.), Vec2::new(400., 600.));
        let entry = Rect::from_min_size(Pos2::new(32., 120.), Vec2::new(100., 160.));
        let layout = Placement::new(view, source, true);
        let target = layout.rect(1., Vec2::ZERO);
        assert_eq!(target.top(), view.top());
        assert_eq!(
            layout.rect(1., Vec2::new(0., -4000.)).bottom(),
            view.bottom()
        );
        let visible = Rect::from_min_max(entry.min + Vec2::new(0., 40.), entry.max);
        let position = Some((entry, visible));
        let (start, crop) = shared_geometry(view, target, source, position, 0.);
        assert_eq!(crop, visible);
        assert_eq!(start.center(), entry.center());
        assert_eq!(start.width(), entry.width());
        for progress in [0., 0.25, 0.5, 1.] {
            let (rect, _) = shared_geometry(view, target, source, position, progress);
            assert!((rect.width() / rect.height() - source.x / source.y).abs() < 0.0001);
        }
        assert_eq!(
            shared_geometry(view, target, source, position, 1.),
            (target, view)
        );
    }

    #[test]
    fn reader_exit_reverses_from_visible_frame() {
        let entry = Rect::from_min_size(Pos2::ZERO, Vec2::splat(40.));
        let mut r = Reader::new(0, Some(entry), 0.);
        let entering = r.openness.value(0.08);
        r.begin_close(0.08, true);
        assert!((r.openness.value(0.08) - entering).abs() < 0.0001);
        let closing = r.openness.value(0.11);
        r.cancel_back(0.11);
        assert!((r.openness.value(0.11) - closing).abs() < 0.0001);
        r.preview_back(1., 0.4, false);
        assert_eq!(r.start_box, None);
        r.preview_back(1.1, 0.2, false);
        assert!((r.openness.value(1.1) - 0.8).abs() < 0.0001);
        r.begin_close(1.1, false);
        assert_eq!(r.start_box, None);
        assert_eq!(r.openness.value(2.), 0.);
    }
}

enum Action {
    None,
    Back,
    Advance(isize),
    Play,
}

fn interact(
    ui: &egui::Ui,
    resp: &egui::Response,
    clicked: bool,
    chrome: &controls::Chrome,
    layout: Placement,
    r: &mut Reader,
    same_entry: bool,
    left: bool,
    right: bool,
    reduced: bool,
) -> Action {
    let now = ui.input(|i| i.time);
    let view = layout.view;
    let pointer = ui
        .input(|i| i.pointer.interact_pos())
        .unwrap_or(view.center());
    let exposed = |p| view.contains(p) && !chrome.blocks(p) && !ui.memory(|m| m.any_popup_open());
    let on_canvas = exposed(pointer) && resp.hovered();
    let began_inside = ui.input(|i| i.pointer.press_origin()).is_some_and(exposed);
    let mobile = cfg!(target_os = "android");
    let touch = ui
        .input(|i| i.multi_touch())
        .filter(|t| began_inside || exposed(t.center_pos));
    if r.closing.is_some() {
        if on_canvas && ui.input(|i| i.pointer.any_pressed()) {
            r.cancel_back(now);
        } else {
            return Action::None;
        }
    }

    if let Some((motion, delta)) = r.page_motion {
        r.page_offset = motion.value(now);
        if resp.drag_started() && began_inside {
            r.page_motion = None;
        } else if motion.finished(now) || reduced {
            r.page_motion = None;
            r.page_offset = if delta != 0 { motion.to } else { 0. };
            if delta != 0 {
                return Action::Advance(delta);
            }
        } else {
            ui.ctx().request_repaint();
        }
    }
    let old = r.scale;
    let center = layout.rect(old, r.pan).center();
    let wheel = if on_canvas {
        ui.input(|i| i.raw_scroll_delta.y)
    } else {
        0.
    };
    let mut focal = pointer;
    if resp.double_clicked() && exposed(pointer) {
        r.scale = if (r.scale - 1.).abs() < 0.01 { 2. } else { 1. };
    } else if wheel != 0. && !mobile {
        if ui.input(|i| i.modifiers.shift) {
            r.pan.y += wheel;
        } else {
            r.scale = (r.scale * (wheel * 0.0035).exp()).clamp(0.1, 32.);
        }
    }
    if let Some(t) = touch {
        r.panned_touch = true;
        r.page_offset = 0.;
        if r.drag.y > 0. && r.gesture == Gesture::Vertical {
            r.cancel_back(now);
        }
        if !mobile || r.scale > 1. {
            r.scale = (r.scale * t.zoom_delta).clamp(1., if mobile { 4. } else { 32. });
            r.pan += t.translation_delta;
            focal = t.center_pos;
        }
    }
    if (old - r.scale).abs() > f32::EPSILON {
        r.pan += (center - focal) * (r.scale / old - 1.);
        if r.scale == 1. {
            r.pan = Vec2::ZERO;
        }
        if r.slide {
            r.paused = true;
            r.slide_target = None;
            r.pending_forward = false;
        }
    }
    if resp.drag_started() && began_inside {
        r.drag = Vec2::new(r.page_offset * view.width(), 0.);
        r.gesture = Gesture::Undecided;
        r.panned_touch = touch.is_some();
    }
    let dragging = resp.dragged_by(egui::PointerButton::Primary)
        || resp.dragged_by(egui::PointerButton::Middle);
    if dragging && began_inside && !r.panned_touch {
        let d = ui.input(|i| i.pointer.delta());
        if r.gesture == Gesture::Undecided {
            r.drag += d;
            if r.drag.length() >= 3. {
                r.gesture = if (r.scale - 1.).abs() > 0.01
                    || resp.dragged_by(egui::PointerButton::Middle)
                    || r.slide
                    || r.drawer
                    || r.info
                {
                    Gesture::Pan
                } else if r.drag.x.abs() > r.drag.y.abs() {
                    Gesture::Page
                } else {
                    Gesture::Vertical
                };
            }
            if r.gesture == Gesture::Vertical {
                r.drag.y = 0.;
            }
        } else if r.gesture == Gesture::Page {
            r.drag.x += d.x;
        }
        match r.gesture {
            Gesture::Page => {
                let inside = if r.drag.x < 0. { right } else { left };
                let distance = (r.drag.x / view.width()).clamp(-1., 1.);
                r.page_offset = if inside { distance } else { distance * 0.18 };
            }
            Gesture::Pan => r.pan += d,
            Gesture::Vertical => {
                // Consume the scrollable part of a tall photograph first. Reversing the
                // pull pays back the dismissal distance before scrolling the photograph.
                let before = layout.rect(r.scale, r.pan);
                let movement = r.drag.y + d.y;
                let after = layout.rect(
                    r.scale,
                    before.center() - layout.center + Vec2::new(0., movement),
                );
                r.pan = after.center() - layout.center;
                let pull = (movement - (after.center().y - before.center().y)).max(0.);
                if pull > 0. || r.drag.y > 0. {
                    r.preview_back(
                        now,
                        (pull / (view.height() * 0.65).max(1.)).min(0.96),
                        same_entry,
                    );
                }
                r.drag.y = pull;
            }
            Gesture::Undecided => {}
        }
    }
    if resp.drag_stopped() {
        let gesture = std::mem::take(&mut r.gesture);
        if !r.panned_touch {
            if gesture == Gesture::Page {
                let distance = r.page_offset.abs() * view.width();
                let delta = if r.page_offset < 0. && right {
                    1
                } else if r.page_offset > 0. && left {
                    -1
                } else {
                    0
                };
                let commit = delta != 0 && distance >= (view.width() * 0.2).clamp(40., 140.);
                let target = if commit { -delta as f32 } else { 0. };
                r.page_motion = Some((
                    Motion::new(
                        r.page_offset,
                        target,
                        now,
                        if reduced {
                            0.
                        } else {
                            0.20 * f64::from((target - r.page_offset).abs()).sqrt()
                        },
                    ),
                    if commit { delta } else { 0 },
                ));
                ui.ctx().request_repaint();
            } else if gesture == Gesture::Vertical {
                if r.drag.y >= (view.height() * 0.15).clamp(48., 110.) {
                    return Action::Back;
                }
                r.cancel_back(now);
            }
        }
        r.panned_touch = false;
    }
    if clicked && !resp.double_clicked() && (!resp.clicked() || exposed(pointer)) {
        if r.slide {
            return Action::Play;
        }
        if r.drawer || r.info {
            r.drawer = false;
            r.info = false;
        } else {
            r.tools = !r.tools;
        }
    }
    Action::None
}
