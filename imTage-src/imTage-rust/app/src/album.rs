use super::*;
use egui::{Align2, Color32, FontId, Pos2, Rect, Sense, Vec2};

mod glyph;
mod shell;
use glyph::{glyph, icon_button, Glyph};

const MUTED: Color32 = Color32::from_rgb(87, 96, 110);
const BLUE: Color32 = Color32::from_rgb(32, 90, 139);
const GAP: f32 = 2.;

#[derive(Default)]
pub struct Layout {
    key: (u64, usize, u32, u32),
    rects: Vec<Rect>,
    heights: Vec<f32>,
    // One sorted list per column for viewport lookup.
    columns: Vec<Vec<usize>>,
}
impl Layout {
    fn update(&mut self, serial: u64, b: &Browse, width: f32, height: f32, cols: usize) {
        let key = (serial, cols, width.to_bits(), height.to_bits());
        if key != self.key || self.rects.len() > b.items.len() {
            self.key = key;
            self.rects.clear();
            self.heights = vec![0.; cols];
            self.columns = vec![vec![]; cols];
        }
        let w = ((width - GAP * (cols - 1) as f32) / cols as f32).max(1.);
        let max = (w * 2.2).min(height * 0.60).max(1.);
        for (i, v) in b.items.iter().enumerate().skip(self.rects.len()) {
            let col = self
                .heights
                .iter()
                .enumerate()
                .min_by(|a, b| a.1.total_cmp(b.1))
                .unwrap()
                .0;
            let ratio =
                v["height"].as_f64().unwrap_or(1.) / v["width"].as_f64().unwrap_or(1.).max(1.);
            let h = (w * ratio as f32).clamp((w * 0.50).min(max), max);
            self.rects.push(Rect::from_min_size(
                Pos2::new(col as f32 * (w + GAP), self.heights[col]),
                Vec2::new(w, h),
            ));
            self.heights[col] += h + GAP;
            self.columns[col].push(i);
        }
    }
    fn visible(&self, top: f32, bottom: f32) -> Vec<usize> {
        let mut visible = vec![];
        for indices in &self.columns {
            let start = indices.partition_point(|i| self.rects[*i].bottom() < top);
            for i in &indices[start..] {
                if self.rects[*i].top() > bottom {
                    break;
                }
                visible.push(*i);
            }
        }
        visible
    }
}
#[derive(Default)]
pub(super) struct AlbumUiState {
    explicit_selection: bool,
    logo: Option<egui::TextureHandle>,
    restore_focus_on_return: bool,
    search_open: bool,
    focus_search: bool,
    desktop_columns: Option<usize>,
    grid_clip: Option<Rect>,
    last_drag_pos: Option<Pos2>,
    pinch_anchor: Option<(String, f32, f32)>,
    focus_request: Option<String>,
    grid_focus_id: Option<egui::Id>,
    backdrops: Vec<Backdrop>,
}
#[derive(Clone, Copy, PartialEq)]
enum CoverStyle {
    Bookmark,
    Folder,
    Tag,
}

struct Backdrop {
    scope: String,
    entry: String,
    screen: Rect,
    available: Rect,
    density: f32,
    shapes: Vec<egui::epaint::ClippedShape>,
    textures: std::collections::HashSet<egui::TextureId>,
}
fn command(ui: &mut egui::Ui, label: &str) -> bool {
    activate(
        &ui.button(label),
        &format!("album-command-{label}"),
        label,
        false,
    )
}
fn option(ui: &mut egui::Ui, key: &str, label: &str, selected: bool) -> bool {
    let height = if cfg!(target_os = "android") {
        44.
    } else {
        33.
    };
    let (rect, response) =
        ui.allocate_exact_size(Vec2::new(ui.available_width(), height), Sense::click());
    if selected || response.hovered() || response.has_focus() {
        let fill = if selected {
            Color32::from_rgb(224, 237, 247)
        } else {
            Color32::from_rgb(238, 242, 245)
        };
        ui.painter().rect_filled(rect, 7, fill);
    }
    ui.painter().text(
        rect.left_center() + Vec2::new(11., 0.),
        Align2::LEFT_CENTER,
        label,
        FontId::proportional(14.),
        if selected {
            BLUE
        } else {
            Color32::from_rgb(35, 45, 55)
        },
    );
    if selected {
        glyph(
            ui.painter(),
            Rect::from_center_size(rect.right_center() - Vec2::new(16., 0.), Vec2::splat(16.)),
            Glyph::Mark,
            BLUE,
        );
    }
    activate(
        &response.on_hover_cursor(egui::CursorIcon::PointingHand),
        key,
        label,
        selected,
    )
}
fn menu_command(ui: &mut egui::Ui, label: &str) -> bool {
    option(ui, &format!("album-command-{label}"), label, false)
}
fn batch_command(ui: &mut egui::Ui, label: &str, enabled: bool) -> bool {
    activate(
        &ui.add_enabled(enabled, egui::Button::new(label)),
        &format!("batch-{label}"),
        label,
        false,
    )
}
impl Gallery {
    fn scope_key(&self) -> String {
        format!(
            "{}:{:?}:{:?}:{}:{}:{}:{}",
            self.browse.page.title(),
            self.browse.filter.include,
            self.browse.filter.exclude,
            self.browse.filter.folder,
            self.browse.filter.search,
            self.browse.filter.order,
            self.browse.filter.seed
        )
    }
    fn capture_album(&mut self, ctx: &Context, available: Rect) {
        let scope = self.scope_key();
        let entry = self.browse.focus.clone();
        let layers = [
            egui::LayerId::background(),
            egui::LayerId::new(egui::Order::Middle, "album-dock".into()),
        ];
        let shapes: Vec<_> = ctx.graphics(|g| {
            layers
                .into_iter()
                .filter_map(|id| g.get(id))
                .flat_map(|list| list.all_entries().cloned())
                .collect()
        });
        let textures = shapes
            .iter()
            .map(|s| s.shape.texture_id())
            .filter(|id| *id != egui::TextureId::default())
            .collect();
        let backdrops = &mut self.album.backdrops;
        backdrops.retain(|b| b.scope != scope || b.entry != entry);
        if backdrops.len() >= 4 {
            let removed = backdrops.remove(0);
            ctx.data_mut(|d| d.remove::<Rect>(egui::Id::new(("album-entry-clip", &removed.entry))));
        }
        backdrops.push(Backdrop {
            scope,
            entry,
            available,
            screen: ctx.screen_rect(),
            density: ctx.pixels_per_point(),
            textures,
            shapes,
        });
    }
    fn saved_backdrop(&self, ctx: &Context) -> Option<&Backdrop> {
        let scope = self.scope_key();
        let full = ctx.screen_rect();
        let available = ctx.available_rect();
        let density = ctx.pixels_per_point();
        let manager = ctx.tex_manager();
        let textures = manager.read();
        self.album.backdrops.iter().rev().find(|b| {
            b.scope == scope
                && b.entry == self.browse.focus
                && b.available == available
                && b.screen == full
                && b.density == density
                && b.textures.iter().all(|t| textures.meta(*t).is_some())
        })
    }
    pub(super) fn album_backdrop_valid(&self, ctx: &Context) -> bool {
        self.saved_backdrop(ctx).is_some()
    }
    pub(super) fn album_backdrop(&mut self, ctx: &Context) {
        if let Some(b) = self.saved_backdrop(ctx) {
            ctx.graphics_mut(|g| {
                let list = g.entry(egui::LayerId::background());
                for s in &b.shapes {
                    list.add(s.clip_rect, s.shape.clone());
                }
            });
        }
    }
    pub(super) fn album_grid_has_focus(&self, ctx: &Context) -> bool {
        self.album
            .grid_focus_id
            .is_some_and(|id| ctx.memory(|m| m.has_focus(id)))
    }
    pub(super) fn targets(&self) -> Vec<Value> {
        if let Some(item) = self.item() {
            return vec![item.clone()];
        }
        self.browse
            .items
            .iter()
            .filter(|v| self.browse.selected.contains(&id(v)))
            .cloned()
            .collect()
    }
    fn bulk_toolbar(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            let rows: Vec<_> = self
                .browse
                .items
                .iter()
                .filter(|v| self.browse.selected.contains(&id(v)))
                .cloned()
                .collect();
            if self.browse.page == Page::Trash {
                if batch_command(ui, "恢复", !rows.is_empty()) {
                    self.action("restore", rows.clone(), String::new(), true, false);
                }
                #[cfg(windows)]
                if rows.len() == 1 && ui.button("移至系统回收站…").clicked() {
                    self.settings.recycle = rows.first().cloned();
                }
            } else {
                if batch_command(ui, "收藏", !rows.is_empty()) {
                    self.action("favorite", rows.clone(), String::new(), true, false);
                }
                if batch_command(ui, "标签…", !rows.is_empty()) {
                    self.settings.edit_rows = rows.clone();
                }
                if batch_command(ui, "回收", !rows.is_empty()) {
                    self.action("trash", rows, String::new(), true, false);
                }
            }
            if command(ui, "完成") {
                self.browse.selecting = false;
                self.browse.selected.clear();
            }
        });
    }
    pub(super) fn restore_grid_focus(&mut self) {
        self.album.restore_focus_on_return = true;
    }
    pub(super) fn open_reader(&mut self, index: usize, rect: Option<Rect>) {
        self.browse.focus = id(&self.browse.items[index]);
        if let (Some(tile), Some(clip)) = (rect, self.album.grid_clip) {
            self.ctx.data_mut(|d| {
                d.insert_temp(
                    egui::Id::new(("album-entry-clip", &self.browse.focus)),
                    tile.intersect(clip),
                )
            });
        }
        self.album.restore_focus_on_return = true;
        self.reader = Some(Reader::new(index, rect, self.ctx.input(|i| i.time)));
        self.detail();
    }
    fn select_desktop(&mut self, index: usize, toggle: bool, extend: bool) {
        let b = &mut self.browse;
        let key = id(&b.items[index]);
        if extend {
            let start = b
                .items
                .iter()
                .position(|v| id(v) == b.anchor)
                .unwrap_or(index);
            if !toggle {
                b.selected.clear();
            }
            for row in &b.items[start.min(index)..=start.max(index)] {
                b.selected.insert(id(row));
            }
        } else {
            if toggle || b.selecting && self.album.explicit_selection {
                if !b.selected.remove(&key) {
                    b.selected.insert(key.clone());
                }
            } else {
                b.selected.clear();
                b.selected.insert(key.clone());
            }
            b.anchor = key.clone();
        }
        b.selecting = b.selected.len() > 1 || b.selecting && self.album.explicit_selection;
        b.focus = key;
    }
    fn grid_keyboard(&mut self, ui: &egui::Ui, height: f32) {
        if cfg!(target_os = "android") || !self.album_grid_has_focus(ui.ctx()) {
            return;
        }
        let key = ui.input(|i| {
            [
                Key::ArrowLeft,
                Key::ArrowRight,
                Key::ArrowUp,
                Key::ArrowDown,
                Key::Home,
                Key::End,
            ]
            .into_iter()
            .find(|k| i.key_pressed(*k))
        });
        let Some(key) = key else {
            return;
        };
        let Some(current) = self
            .browse
            .items
            .iter()
            .position(|v| id(v) == self.browse.focus)
        else {
            return;
        };
        let rect = self.layout.rects[current];
        let column = self
            .layout
            .columns
            .iter()
            .position(|c| c.binary_search(&current).is_ok())
            .unwrap_or(0);
        let rows = &self.layout.columns[column];
        let pos = rows.binary_search(&current).unwrap_or(0);
        let next = match key {
            Key::ArrowUp => pos.checked_sub(1).and_then(|i| rows.get(i)).copied(),
            Key::ArrowDown => rows.get(pos + 1).copied(),
            Key::Home => Some(0),
            Key::End => self.layout.rects.len().checked_sub(1),
            Key::ArrowLeft | Key::ArrowRight => {
                let neighbor = if key == Key::ArrowLeft {
                    column.checked_sub(1)
                } else {
                    Some(column + 1)
                };
                neighbor
                    .and_then(|col| self.layout.columns.get(col))
                    .and_then(|indices| {
                        let y = rect.center().y;
                        let i =
                            indices.partition_point(|idx| self.layout.rects[*idx].center().y < y);
                        indices[i.saturating_sub(1)..(i + 1).min(indices.len())]
                            .iter()
                            .copied()
                            .min_by(|a, b| {
                                (self.layout.rects[*a].center().y - y)
                                    .abs()
                                    .total_cmp(&(self.layout.rects[*b].center().y - y).abs())
                            })
                    })
            }
            _ => None,
        };
        if let Some(next) = next {
            let mods = ui.input(|i| i.modifiers);
            if mods.command && !mods.shift {
                self.browse.focus = id(&self.browse.items[next]);
            } else {
                self.select_desktop(next, false, mods.shift);
            }
            self.album.focus_request = Some(self.browse.focus.clone());
            let r = self.layout.rects[next];
            let offset = self.browse.scroll;
            if r.top() < offset {
                self.browse.restore = Some(r.top());
            } else if r.bottom() > offset + height {
                self.browse.restore = Some((r.bottom() - height).max(0.));
            }
            ui.ctx().request_repaint();
        }
    }
    fn grid(&mut self, ui: &mut egui::Ui) {
        if self.browse.items.is_empty() {
            ui.add_space((ui.available_height() * 0.16).min(83.));
            ui.vertical_centered(|ui| {
                let (r, _) = ui.allocate_exact_size(Vec2::splat(56.), Sense::hover());
                ui.painter()
                    .circle_filled(r.center(), 27., Color32::from_rgb(228, 235, 238));
                glyph(ui.painter(), r.shrink(15.), self.browse.page.into(), MUTED);
                ui.add_space(8.);
                ui.label(if self.loading {
                    "正在读取照片…"
                } else if self.browse.page == Page::Photos
                    && self.browse.filter.include.is_empty()
                    && self.browse.filter.exclude.is_empty()
                    && self.browse.filter.folder.is_empty()
                    && self.browse.filter.search.is_empty()
                {
                    if cfg!(target_os = "android") {
                        "请在 Windows 端导入图片文件夹"
                    } else {
                        "图库里还没有照片"
                    }
                } else {
                    "当前范围没有匹配的照片"
                });
                if !self.loading {
                    ui.add_space(5.);
                    let filtered = !self.browse.filter.include.is_empty()
                        || !self.browse.filter.exclude.is_empty()
                        || !self.browse.filter.search.is_empty();
                    if filtered && command(ui, "移除条件") {
                        self.browse.filter.include.clear();
                        self.browse.filter.exclude.clear();
                        self.browse.filter.search.clear();
                        self.new_results();
                    }
                    if filtered || !self.browse.filter.folder.is_empty() {
                        if command(ui, "更改文件夹") {
                            self.pick_folder();
                        }
                    } else if self.browse.page == Page::Photos
                        && !cfg!(target_os = "android")
                        && command(ui, "导入图片文件夹")
                    {
                        self.settings.import_open = true;
                    }
                }
            });
            return;
        }
        let height = ui.available_height().max(1.);
        let width = ui.available_width().max(1.);
        let cols = if cfg!(target_os = "android") {
            self.browse.cols
        } else {
            self.album.desktop_columns.unwrap_or_else(|| {
                let columns = (width / 215.).round().clamp(2., 8.) as usize;
                if self.browse.next.is_empty() {
                    columns.min(self.browse.items.len().max(2))
                } else {
                    columns
                }
            })
        };
        let layout_serial = self.layout_epoch;
        self.layout
            .update(layout_serial, &self.browse, width, height, cols);
        if let Some((key, fraction, y)) = self.album.pinch_anchor.take() {
            if let Some(i) = self.browse.items.iter().position(|v| id(v) == key) {
                let r = self.layout.rects[i];
                self.browse.restore = Some((r.top() + r.height() * fraction - y).max(0.));
            }
        }
        if self.album.restore_focus_on_return && !self.browse.focus.is_empty() {
            self.album.restore_focus_on_return = false;
            self.album.focus_request = Some(self.browse.focus.clone());
        }
        self.grid_keyboard(ui, height);
        if !self.browse.selecting {
            self.album.explicit_selection = false;
        }
        if !self.loading {
            if let Some((key, y)) = self.browse.place.take() {
                if let Some(idx) = self.browse.items.iter().position(|v| id(v) == key) {
                    self.browse.restore = Some((self.layout.rects[idx].center().y - y).max(0.));
                }
            }
        }
        let mut scroll = egui::ScrollArea::vertical()
            .id_salt(("photo-grid", self.active_root.title(), self.scope_key()))
            .auto_shrink([false, false]);
        if self.drag_select.is_some() {
            scroll = scroll.drag_to_scroll(false);
        }
        scroll =
            scroll.vertical_scroll_offset(self.browse.restore.take().unwrap_or(self.browse.scroll));
        let out = scroll.show_viewport(ui, |ui, view| {
            let origin = ui.cursor().min;
            self.album.grid_clip = Some(ui.clip_rect());
            let total = self.layout.heights.iter().copied().fold(0., f32::max);
            ui.set_min_size(Vec2::new(
                width,
                total
                    + if cfg!(target_os = "android") || self.browse.selecting {
                        76.
                    } else {
                        0.
                    },
            ));
            let pointer = ui.input(|i| i.pointer.interact_pos());
            let released_selection = if !ui.input(|i| i.pointer.primary_down()) {
                self.album.last_drag_pos = None;
                self.drag_select.take()
            } else {
                None
            };
            let pinch = ui.input(|i| i.multi_touch().map(|t| (t.zoom_delta, t.center_pos)));
            if let Some((factor, p)) = pinch.filter(|(_, p)| ui.clip_rect().contains(*p)) {
                self.drag_select = None;
                self.browse.pinch *= factor;
                let direction = if self.browse.pinch > 1.18 {
                    -1
                } else if self.browse.pinch < 0.85 {
                    1
                } else {
                    0
                };
                if direction != 0 {
                    let local = p - origin.to_vec2();
                    let id_at = self
                        .layout
                        .visible(local.y, local.y)
                        .into_iter()
                        .find(|i| self.layout.rects[*i].contains(local));
                    let next = (cols as i32 + direction).clamp(2, 6) as usize;
                    if next != cols {
                        if let Some(i) = id_at {
                            let r = self.layout.rects[i];
                            self.album.pinch_anchor = Some((
                                id(&self.browse.items[i]),
                                (local.y - r.top()) / r.height(),
                                local.y - view.top(),
                            ));
                        }
                        if cfg!(target_os = "android") {
                            self.browse.cols = next;
                        } else {
                            self.album.desktop_columns = Some(next);
                        }
                    }
                    self.browse.pinch = 1.;
                    ui.ctx().request_repaint();
                }
            } else {
                self.browse.pinch = 1.;
            }
            let visible = self.layout.visible(view.top() - 2., view.bottom() + 2.);
            if let Some(&i) = visible.first() {
                self.browse.visible_anchor = Some((
                    id(&self.browse.items[i]),
                    self.layout.rects[i].center().y - view.top(),
                ));
            }
            for idx in visible {
                let item = self.browse.items[idx].clone();
                let key = id(&item);
                let rect = self.layout.rects[idx].translate(origin.to_vec2());
                let response = ui
                    .interact(
                        rect,
                        egui::Id::new(("gallery-tile", &key)),
                        if cfg!(target_os = "android") {
                            Sense::click()
                        } else {
                            Sense::click_and_drag()
                        },
                    )
                    .on_hover_cursor(egui::CursorIcon::PointingHand);
                let selected = self.browse.selected.contains(&key);
                let spoken = format!(
                    "照片 {}{}",
                    field(&item, &["name", "id"]),
                    if selected { "，已选择" } else { "" }
                );
                let clicked = activate(&response, &format!("photo-{key}"), &spoken, selected);
                if self.album.focus_request.as_deref() == Some(key.as_str()) {
                    response.request_focus();
                    #[cfg(target_os = "android")]
                    crate::android::focus(&format!("photo-{key}"));
                    self.album.focus_request = None;
                }
                let tex = self.texture(&key, &field(&item, &["thumbnailVersion"]), Kind::Thumb);
                if let Some(t) = tex {
                    media::cover(ui.painter(), rect, &t);
                } else {
                    ui.painter()
                        .rect_filled(rect, 0., Color32::from_rgb(222, 225, 229));
                }
                if self.browse.selecting && !selected {
                    let center = rect.left_top() + Vec2::splat(15.);
                    ui.painter().circle(
                        center,
                        9.,
                        Color32::from_black_alpha(70),
                        egui::Stroke::new(1.6_f32, Color32::WHITE),
                    );
                }
                if selected {
                    ui.painter().rect_stroke(
                        rect.shrink(2.),
                        0.,
                        egui::Stroke::new(3.0_f32, BLUE),
                        egui::StrokeKind::Inside,
                    );
                    ui.painter()
                        .circle_filled(rect.left_top() + Vec2::splat(15.), 10., BLUE);
                    glyph(
                        ui.painter(),
                        Rect::from_center_size(
                            rect.left_top() + Vec2::splat(15.),
                            Vec2::splat(14.),
                        ),
                        Glyph::Mark,
                        Color32::WHITE,
                    );
                }
                if self.reader.is_none() && response.has_focus() {
                    self.browse.focus = key.clone();
                    self.album.grid_focus_id = Some(response.id);
                    ui.memory_mut(|m| {
                        m.set_focus_lock_filter(
                            response.id,
                            egui::EventFilter {
                                horizontal_arrows: true,
                                vertical_arrows: true,
                                ..Default::default()
                            },
                        )
                    });
                    ui.painter().rect_stroke(
                        rect.shrink(4.),
                        0,
                        egui::Stroke::new(1.5_f32, Color32::WHITE),
                        egui::StrokeKind::Inside,
                    );
                }
                let down = ui.input(|i| i.pointer.primary_down());
                if cfg!(target_os = "android")
                    && pinch.is_none()
                    && (response.long_touched()
                        || self.browse.selecting
                            && down
                            && ui.input(|i| i.pointer.any_pressed())
                            && pointer.is_some_and(|p| rect.contains(p))
                            && response.is_pointer_button_down_on())
                {
                    self.browse.selecting = true;
                    let add = !self.browse.selected.contains(&key);
                    self.drag_select = Some((add, Default::default()));
                    self.album.last_drag_pos = pointer;
                }
                if let Some((add, seen)) = &mut self.drag_select {
                    if down
                        && pointer.is_some_and(|p| {
                            let previous = self.album.last_drag_pos.unwrap_or(p);
                            rect.contains(p)
                                || previous != p
                                    && rect.intersects(Rect::from_two_pos(previous, p))
                                    && rect.intersects_ray(previous, (p - previous).normalized())
                        })
                        && seen.insert(key.clone())
                    {
                        if *add {
                            self.browse.selected.insert(key.clone());
                        } else {
                            self.browse.selected.remove(&key);
                        }
                    }
                }
                let mut play = false;
                if !cfg!(target_os = "android")
                    && ui.rect_contains_pointer(rect)
                    && !self.browse.selecting
                {
                    let play_rect = Rect::from_min_size(
                        rect.right_top() + Vec2::new(-39., 4.),
                        Vec2::new(35., 30.),
                    );
                    play = ui
                        .scope_builder(egui::UiBuilder::new().max_rect(play_rect), |ui| {
                            icon_button(ui, Glyph::Play, "从这里播放幻灯片", 30.)
                        })
                        .inner
                        .1;
                }
                if play {
                    self.start_slide(Some(idx));
                } else if self.reader.is_none() && pinch.is_none() {
                    if !cfg!(target_os = "android") && response.double_clicked() {
                        self.open_reader(idx, Some(rect));
                    } else if clicked && !response.long_touched() {
                        let modifiers = ui.input(|i| i.modifiers);
                        if cfg!(target_os = "android") {
                            if !self.browse.selecting {
                                self.open_reader(idx, Some(rect));
                            } else if !released_selection
                                .as_ref()
                                .is_some_and(|(_, seen)| seen.contains(&key))
                            {
                                if !self.browse.selected.remove(&key) {
                                    self.browse.selected.insert(key.clone());
                                }
                            }
                        } else {
                            // Keyboard/assistive activation opens the focused picture.
                            if !response.clicked_by(egui::PointerButton::Primary) {
                                self.open_reader(idx, Some(rect));
                            } else {
                                self.select_desktop(idx, modifiers.command, modifiers.shift);
                                response.request_focus();
                                self.album.grid_focus_id = Some(response.id);
                            }
                        }
                    }
                }
                if !cfg!(target_os = "android") {
                    response.context_menu(|ui| {
                        if ui.button("查看原图").clicked() {
                            self.open_reader(idx, Some(rect));
                            ui.close_menu();
                        }
                        let (action, title) = if self.browse.page == Page::Trash {
                            ("restore", "恢复照片")
                        } else {
                            ("trash", "移入回收站")
                        };
                        if ui.button(title).clicked() {
                            let rows = if self.browse.selected.contains(&key) {
                                self.targets()
                            } else {
                                vec![item.clone()]
                            };
                            self.action(action, rows, String::new(), true, false);
                            ui.close_menu();
                        }
                    });
                }
            }
            if self.drag_select.is_some() {
                self.album.last_drag_pos = pointer;
                if let Some(p) = pointer {
                    let clip = ui.clip_rect();
                    let d = if p.y < clip.top() + 32. {
                        -12.
                    } else if p.y > clip.bottom() - 32. {
                        12.
                    } else {
                        0.
                    };
                    if d != 0. {
                        self.browse.restore = Some((view.top() + d).max(0.));
                        ui.ctx().request_repaint_after(Duration::from_millis(16));
                    }
                }
            }
            if self.reader.is_none() && view.bottom() > total - 300. {
                self.load(true);
            }
        });
        self.browse.scroll = out.state.offset.y;
    }

    fn directory(&mut self, ui: &mut egui::Ui) {
        let folders = self.browse.page == Page::Folders;
        if folders && self.browse.pick_mode == 2 && command(ui, "全部图片") {
            self.choose_folder(String::new());
            return;
        }
        if folders && !self.browse.category.is_empty() && command(ui, "查看此文件夹的照片")
        {
            self.choose_folder(self.browse.category.clone());
            return;
        }
        let hierarchy = folders
            && self
                .browse
                .items
                .first()
                .is_some_and(|v| v.get("parentId").is_some());
        let categories = list(&self.browse.data, "categories");
        let bookmarks = list(&self.browse.data, "bookmarks");
        if !folders && self.browse.loaded {
            self.settings.bookmarks = bookmarks.iter().map(id).collect();
        }
        let all_bookmarks = self.browse.bookmark_all;
        let search = self.browse.filter.search.trim().to_lowercase();
        let mut scroll = egui::ScrollArea::vertical()
            .id_salt((
                "directory",
                self.browse.page.title(),
                &self.browse.category,
                &self.browse.sub,
                self.browse.bookmark_all,
            ))
            .auto_shrink([false, false]);
        if let Some(offset) = self.browse.restore.take() {
            scroll = scroll.vertical_scroll_offset(offset);
        }
        let start_serial = self.serial;
        let output = scroll.show(ui, |ui| {
            if !folders
                && !all_bookmarks
                && self.browse.category.is_empty()
                && self.browse.filter.search.is_empty()
                && !bookmarks.is_empty()
            {
                ui.horizontal(|ui| {
                    ui.label(egui::RichText::new("已收藏").size(23.).strong());
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if activate(
                            &ui.link("查看全部  ›"),
                            "all-bookmarked-tags",
                            "查看全部收藏标签",
                            false,
                        ) {
                            let mut b = self.browse.clone();
                            b.bookmark_all = true;
                            b.branch_name = "已收藏标签".into();
                            b.scroll = 0.;
                            b.restore = Some(0.);
                            self.navigate(b);
                        }
                    });
                });
                ui.add_space(6.);
                let width = if bookmarks.len() == 1 {
                    if cfg!(target_os = "android") {
                        ui.available_width()
                    } else {
                        ui.available_width().min(390.)
                    }
                } else {
                    (ui.available_width() * 0.58).min(360.)
                };
                egui::ScrollArea::horizontal()
                    .id_salt("bookmark-strip")
                    .show(ui, |ui| {
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 10.;
                            for tag in &bookmarks {
                                if self.card(ui, tag, width, CoverStyle::Bookmark) {
                                    self.choose_tag(tag);
                                    break;
                                }
                            }
                        });
                    });
                ui.add_space(16.);
            }
            let items = if folders && !search.is_empty() {
                let parent = self
                    .folder_names
                    .get(&self.browse.category)
                    .map(|s| format!("{s}/"));
                self.browse
                    .items
                    .iter()
                    .filter(|item| {
                        let path = field(item, &["name"]);
                        parent.as_ref().is_none_or(|p| path.starts_with(p))
                            && path.to_lowercase().contains(&search)
                    })
                    .cloned()
                    .collect()
            } else if hierarchy {
                self.browse
                    .items
                    .iter()
                    .filter(|v| field(v, &["parentId"]) == self.browse.category)
                    .cloned()
                    .collect()
            } else if all_bookmarks {
                if search.is_empty() {
                    bookmarks
                } else {
                    self.browse
                        .items
                        .iter()
                        .filter(|v| v["bookmarked"] == true)
                        .cloned()
                        .collect()
                }
            } else if !folders && !categories.is_empty() && self.browse.filter.search.is_empty() {
                categories.clone()
            } else {
                self.browse.items.clone()
            };
            if items.is_empty() {
                ui.add_space((ui.available_height() * 0.14).min(72.));
                ui.vertical_centered(|ui| {
                    let (r, _) = ui.allocate_exact_size(Vec2::splat(52.), Sense::hover());
                    ui.painter()
                        .circle_filled(r.center(), 26., Color32::from_rgb(230, 235, 240));
                    glyph(ui.painter(), r.shrink(14.), self.browse.page.into(), MUTED);
                    ui.add_space(5.);
                    let message = if self.loading {
                        "正在读取…"
                    } else if !search.is_empty() {
                        "没有找到匹配项"
                    } else if folders {
                        "此处还没有文件夹"
                    } else if all_bookmarks {
                        "还没有收藏标签"
                    } else {
                        "此范围还没有标签"
                    };
                    ui.label(egui::RichText::new(message).size(16.).color(MUTED));
                });
                return;
            }
            if !folders
                && self.browse.category.is_empty()
                && !all_bookmarks
                && self.browse.filter.search.is_empty()
            {
                ui.label(egui::RichText::new("全部分类").size(23.).strong());
            }
            ui.add_space(6.);
            let columns = if cfg!(target_os = "android") {
                2
            } else {
                (ui.available_width() / 230.).floor().clamp(2., 6.) as usize
            };
            let gap = if cfg!(target_os = "android") {
                12.
            } else {
                16.
            };
            let w = ((ui.available_width() - gap * (columns - 1) as f32) / columns as f32).max(24.);
            let style = if folders {
                CoverStyle::Folder
            } else {
                CoverStyle::Tag
            };
            for row in items.chunks(columns) {
                ui.horizontal_top(|ui| {
                    ui.spacing_mut().item_spacing.x = gap;
                    for item in row {
                        if self.card(ui, item, w, style) {
                            if folders {
                                let key = id(item);
                                if hierarchy
                                    && self
                                        .browse
                                        .items
                                        .iter()
                                        .any(|v| field(v, &["parentId"]) == key)
                                {
                                    let mut next = Browse::new(Page::Folders);
                                    next.pick_mode = self.browse.pick_mode;
                                    next.category = key;
                                    next.branch_name = field(item, &["label", "name"]);
                                    self.navigate(next);
                                } else {
                                    self.choose_folder(key);
                                }
                            } else if !all_bookmarks
                                && self.browse.filter.search.is_empty()
                                && categories.iter().any(|c| id(c) == id(item))
                            {
                                let mut b = self.browse.clone();
                                if b.category.is_empty() {
                                    b.category = id(item);
                                } else {
                                    b.sub = id(item);
                                }
                                b.branch_name = field(item, &["name"]);
                                b.loaded = false;
                                b.scroll = 0.;
                                b.restore = Some(0.);
                                b.data = Value::Null;
                                b.items.clear();
                                self.navigate(b);
                            } else {
                                self.choose_tag(item);
                            }
                        }
                    }
                });
                ui.add_space(6.);
            }
            if cfg!(target_os = "android") {
                ui.add_space(72.);
            }
        });
        if self.serial == start_serial {
            self.browse.scroll = output.state.offset.y;
        }
    }
    fn card(&mut self, ui: &mut egui::Ui, item: &Value, w: f32, style: CoverStyle) -> bool {
        let bookmark = style == CoverStyle::Bookmark;
        let h = w / if bookmark { 1.6 } else { 4. / 3. };
        let radius = if bookmark { 15 } else { 11 };
        let (rect, response) = ui.allocate_exact_size(Vec2::new(w, h + 35.), Sense::click());
        let label = field(item, &["label", "name"]);
        let count = field(item, &["count"]);
        let response = response.on_hover_cursor(egui::CursorIcon::PointingHand);
        if ui.is_rect_visible(rect) {
            let mut pic = Rect::from_min_size(rect.min, Vec2::new(w, h));
            if style == CoverStyle::Folder {
                let rim = Rect::from_min_max(
                    pic.min + Vec2::new(8., 0.),
                    pic.right_top() + Vec2::new(-8., 14.),
                );
                ui.painter()
                    .rect_filled(rim, 7, Color32::from_rgb(210, 221, 231));
                pic.min.y += 4.;
            }
            let tex = self.texture(
                &field(item, &["coverId"]),
                &field(item, &["thumbnailVersion"]),
                Kind::Thumb,
            );
            if let Some(t) = tex {
                let size = t.size_vec2();
                let scale = (pic.width() / size.x).max(pic.height() / size.y);
                let uv = Rect::from_center_size(Pos2::new(0.5, 0.5), pic.size() / (size * scale));
                egui::Image::new(&t)
                    .uv(uv)
                    .corner_radius(radius)
                    .paint_at(ui, pic);
            } else {
                ui.painter()
                    .rect_filled(pic, radius, Color32::from_rgb(229, 234, 238));
                glyph(
                    ui.painter(),
                    Rect::from_center_size(pic.center(), Vec2::splat(24.)),
                    self.browse.page.into(),
                    MUTED,
                );
            }
            if response.has_focus() || response.hovered() {
                ui.painter().rect_stroke(
                    pic,
                    radius,
                    egui::Stroke::new(
                        if response.has_focus() {
                            2.5_f32
                        } else {
                            1.3_f32
                        },
                        BLUE,
                    ),
                    egui::StrokeKind::Inside,
                );
            }
            let baseline = pic.bottom() + 17.;
            let mut left = pic.left();
            let icon = match style {
                CoverStyle::Folder => Some(Glyph::Folders),
                CoverStyle::Bookmark => Some(Glyph::StarFilled),
                CoverStyle::Tag => None,
            };
            if let Some(icon) = icon {
                glyph(
                    ui.painter(),
                    Rect::from_center_size(Pos2::new(left + 8., baseline), Vec2::splat(16.)),
                    icon,
                    BLUE,
                );
                left += 22.;
            }
            let count_rect = ui.painter().text(
                Pos2::new(pic.right(), baseline),
                Align2::RIGHT_CENTER,
                format!("{count} 张"),
                FontId::proportional(13.),
                MUTED,
            );
            let color = Color32::from_rgb(25, 35, 45);
            let mut title = egui::text::LayoutJob::simple_singleline(
                label.clone(),
                FontId::proportional(if bookmark { 18. } else { 16. }),
                color,
            );
            title.wrap.max_width = (count_rect.left() - left - 8.).max(1.);
            title.wrap.max_rows = 1;
            let text = ui.painter().layout_job(title);
            ui.painter()
                .galley(Pos2::new(left, baseline - text.size().y / 2.), text, color);
        }
        activate(
            &response,
            &format!(
                "cover-{}-{}-{}",
                self.browse.page.title(),
                if bookmark { "bookmark" } else { "entry" },
                id(item)
            ),
            &format!("{label}，{count} 张照片"),
            false,
        )
    }
    fn choose_folder(&mut self, key: String) {
        if self.browse.pick_mode == 2 {
            while self.browse.page == Page::Folders && !self.history.is_empty() {
                self.return_view();
            }
            self.browse.filter.folder = key;
            self.new_results();
        } else {
            let mut b = Browse::new(Page::Photos);
            b.branch_name = self
                .folder_names
                .get(&key)
                .and_then(|s| s.rsplit('/').next())
                .unwrap_or("文件夹")
                .to_owned();
            b.filter.folder = key;
            self.navigate(b);
        }
    }
    pub(super) fn choose_tag(&mut self, item: &Value) {
        let key = id(item);
        let name = field(item, &["name", "id"]);
        self.tag_cards.insert(key.clone(), item.clone());
        if item["bookmarked"] == true {
            self.settings.bookmarks.insert(key.clone());
        } else {
            self.settings.bookmarks.remove(&key);
        }
        let mode = self.browse.pick_mode;
        if mode != 0 && self.reader.is_none() {
            while self.browse.page == Page::Tags && !self.history.is_empty() {
                self.return_view();
            }
            let tags = if mode < 0 {
                &mut self.browse.filter.exclude
            } else {
                &mut self.browse.filter.include
            };
            if !tags.iter().any(|t| t.0 == key) {
                tags.push((key, name));
            }
            self.new_results();
        } else {
            let mut b = Browse::new(Page::Photos);
            b.filter.folder = self.browse.filter.folder.clone();
            b.filter.include.push((key, name));
            self.navigate(b);
        }
    }
}
