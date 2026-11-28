use super::{symbol::Symbol, *};
use egui::{Painter, Response, Stroke, StrokeKind, Ui};

const SURFACE: Color32 = Color32::from_rgb(32, 34, 39);
const PANEL: Color32 = Color32::from_rgb(26, 28, 34);
const INK: Color32 = Color32::from_rgb(250, 250, 252);
const SECONDARY: Color32 = Color32::from_rgb(190, 193, 204);
const ACCENT: Color32 = Color32::from_rgb(173, 208, 253);

pub(super) struct Chrome {
    view: Rect,
    back: Rect,
    title: Rect,
    primary: Rect,
    bar: Rect,
    strip: Rect,
    remove: Rect,
    panel: Rect,
    reset: Rect,
    mobile: bool,
    narrow: bool,
    tools: bool,
    alpha: f32,
}

impl Chrome {
    pub(super) fn layout(ui: &Ui, view: Rect, r: &mut Reader, count: usize) -> Self {
        let mobile = cfg!(target_os = "android");
        let narrow = view.width() < 680.;
        let margin = if mobile || narrow { 12. } else { 24. };
        let point = |x, y| egui::pos2(x, y);
        let size = if mobile { 48. } else { 44. };
        let now = ui.input(|i| i.time);
        let active = ui.input(|i| {
            i.events.iter().any(|e| {
                matches!(
                    e,
                    egui::Event::PointerMoved(_)
                        | egui::Event::PointerButton { .. }
                        | egui::Event::Key { pressed: true, .. }
                        | egui::Event::MouseWheel { .. }
                )
            })
        });
        let mut presenting = r.slide;
        if r.slide {
            let last = r.slide_activity.get_or_insert(now);
            if active {
                *last = now;
            }
            let idle_in = 2.8 - (now - *last);
            presenting = r.paused || r.end || idle_in > 0. || ui.memory(|m| m.any_popup_open());
            if !r.paused && idle_in > 0. {
                ui.ctx()
                    .request_repaint_after(Duration::from_secs_f64(idle_in));
            }
        }
        let panel_open = r.drawer || r.info;
        let tools = r.closing.is_none()
            && if r.slide {
                presenting
            } else {
                r.tools || panel_open
            };
        let duration = if reduce_motion(ui.ctx()) { 0. } else { 0.16 };
        let alpha = ui
            .ctx()
            .animate_bool_with_time("reader.hud.visible".into(), tools, duration)
            * r.openness.value(now);
        let mut panel = Rect::NOTHING;
        let mut usable = view.shrink(margin);
        let top_y = usable.top();
        if panel_open {
            let progress =
                ui.ctx()
                    .animate_bool_with_time("reader.inspector.open".into(), true, duration);
            if narrow {
                let height = (view.height() * 0.56)
                    .clamp(200., 460.)
                    .min(view.height() - top_y + view.top() - 57.);
                panel = Rect::from_min_max(
                    point(view.left() + 6., view.bottom() - height),
                    point(view.right() - 6., view.bottom() - 5.),
                );
                panel = panel.translate(Vec2::new(0., 20. * (1. - progress)));
            } else {
                let width = (view.width() * 0.31).clamp(292., 374.);
                panel = Rect::from_min_max(
                    point(view.right() - margin - width, top_y),
                    point(view.right() - margin, view.bottom() - margin),
                );
                panel = panel.translate(Vec2::new(16. * (1. - progress), 0.));
                usable.max.x = panel.left() - 14.;
            }
        } else {
            ui.ctx()
                .animate_bool_with_time("reader.inspector.open".into(), false, duration);
        }
        let back = Rect::from_min_size(usable.min, Vec2::splat(size));
        let primary_width = if r.slide {
            size
        } else if mobile {
            if r.scale > 1. {
                106.
            } else {
                0.
            }
        } else if usable.width() < 410. {
            size
        } else {
            118.
        };
        let primary = if primary_width > 0. {
            Rect::from_min_size(
                point(usable.right() - primary_width, top_y),
                Vec2::new(primary_width, size),
            )
        } else {
            Rect::NOTHING
        };
        let title_right = if primary.is_positive() {
            primary.left() - 8.
        } else {
            usable.right()
        };
        let title = Rect::from_min_max(
            point(back.right() + 7., top_y),
            point(title_right.min(back.right() + 260.), top_y + size),
        );
        let reset = if !tools && r.closing.is_none() && mobile && r.scale > 1. {
            primary
        } else {
            Rect::NOTHING
        };
        let mut bar = Rect::NOTHING;
        let mut strip = Rect::NOTHING;
        let mut remove = Rect::NOTHING;
        if !narrow || !panel_open {
            let unit = if mobile { 46. } else { 40. };
            let roomy = !mobile && usable.width() >= 475.;
            let width = if r.slide {
                if roomy {
                    243.
                } else {
                    204.
                }
            } else if mobile {
                3. * unit + 12.
            } else {
                6. * unit + 22. + if roomy { 75. } else { 0. }
            };
            let remove_w = if r.slide { 0. } else { size + 8. };
            let group_w = (width + remove_w).min(usable.width());
            let start = usable.center().x - group_w * 0.5;
            let bottom = usable.bottom();
            let bar_height = unit + 12.;
            bar = Rect::from_min_max(
                point(start, bottom - bar_height),
                point(start + group_w - remove_w, bottom),
            );
            if !r.slide {
                remove = Rect::from_center_size(
                    point(start + group_w - size / 2., bar.center().y),
                    Vec2::splat(size),
                );
            }
            if count > 1 && view.height() >= 400. && (!r.slide || r.paused) {
                let max_w = (usable.width() - 8.).min(if mobile { 330. } else { 415. });
                let w = film_width(max_w, count);
                strip = Rect::from_center_size(
                    point(usable.center().x, bar.top() - 30.),
                    Vec2::new(w, 46.),
                );
            }
        }
        Self {
            view,
            back,
            title,
            primary,
            bar,
            strip,
            remove,
            panel,
            reset,
            mobile,
            narrow,
            tools,
            alpha,
        }
    }

    pub(super) fn blocks(&self, point: Pos2) -> bool {
        self.reset.contains(point)
            || (self.tools
                && [
                    self.back,
                    self.primary,
                    self.bar,
                    self.strip,
                    self.remove,
                    self.panel,
                ]
                .iter()
                .any(|r| r.contains(point)))
    }
}

fn film_count(max_width: f32, total: usize) -> usize {
    let slots = ((max_width - 15.) / 41.).floor().max(1.) as usize;
    slots.min(total)
}
fn film_width(max_width: f32, total: usize) -> f32 {
    (film_count(max_width, total) as f32 * 41. + 15.).min(max_width)
}

fn surface(p: &Painter, rect: Rect, radius: u8, color: Color32) {
    if !rect.is_positive() {
        return;
    }
    p.rect_filled(
        rect.translate(Vec2::new(0., 2.)).expand(2.),
        radius.saturating_add(2),
        Color32::from_black_alpha(50),
    );
    p.rect(
        rect,
        radius,
        color,
        Stroke::new(1., Color32::from_white_alpha(43)),
        StrokeKind::Inside,
    );
}

fn label_line(painter: &Painter, rect: Rect, text: &str, size: f32, ink: Color32) {
    if rect.width() < 9. {
        return;
    }
    let mut job =
        egui::text::LayoutJob::simple_singleline(text.to_owned(), FontId::proportional(size), ink);
    job.wrap.max_width = rect.width();
    job.wrap.max_rows = 1;
    let galley = painter.layout_job(job);
    painter.with_clip_rect(rect).galley(
        Pos2::new(rect.left(), rect.center().y - galley.size().y * 0.5),
        galley,
        ink,
    );
}

struct Tool<'a> {
    id: &'a str,
    name: &'a str,
    icon: Symbol,
    text: &'a str,
    selected: bool,
    enabled: bool,
}
impl<'a> Tool<'a> {
    fn new(id: &'a str, name: &'a str, icon: Symbol) -> Self {
        Self {
            id,
            name,
            icon,
            text: "",
            selected: false,
            enabled: true,
        }
    }
    fn text(mut self, text: &'a str) -> Self {
        self.text = text;
        self
    }
    fn selected(mut self, selected: bool) -> Self {
        self.selected = selected;
        self
    }
    fn enabled(mut self, enabled: bool) -> Self {
        self.enabled = enabled;
        self
    }
    fn draw(self, ui: &mut Ui, r: Rect) -> (Response, bool) {
        let response = ui.interact(
            r,
            ui.make_persistent_id(self.id),
            if self.enabled {
                Sense::click()
            } else {
                Sense::hover()
            },
        );
        let pressed = self.enabled && response.is_pointer_button_down_on();
        let hover = self.enabled && response.hovered();
        let mut ink = if self.enabled {
            INK
        } else {
            Color32::from_gray(110)
        };
        if self.selected {
            ink = ACCENT;
        }
        if self.enabled && (self.selected || hover || pressed || response.has_focus()) {
            let fill = if pressed {
                Color32::from_gray(83)
            } else if self.selected {
                Color32::from_rgb(51, 65, 82)
            } else {
                Color32::from_gray(67)
            };
            ui.painter().rect_filled(r.shrink(2.), u8::MAX, fill);
        }
        if response.has_focus() {
            ui.painter().rect_stroke(
                r.shrink(1.5),
                u8::MAX,
                Stroke::new(1.5, ACCENT),
                StrokeKind::Inside,
            );
        }
        let symbol_size = if r.height() >= 41. { 21. } else { 18. };
        if self.text.is_empty() {
            self.icon
                .paint(ui.painter(), r.center(), symbol_size, ink, self.selected);
        } else {
            let galley =
                ui.painter()
                    .layout_no_wrap(self.text.to_string(), FontId::proportional(14.), ink);
            let w = symbol_size + 7. + galley.size().x;
            let x = r.center().x - w * 0.5;
            self.icon.paint(
                ui.painter(),
                Pos2::new(x + symbol_size * 0.5, r.center().y),
                symbol_size,
                ink,
                self.selected,
            );
            let pos = Pos2::new(x + symbol_size + 7., r.center().y - galley.size().y * 0.5);
            ui.painter().with_clip_rect(r).galley(pos, galley, ink);
        }
        let clicked = if self.enabled {
            activate(&response, self.id, self.name, self.selected)
        } else {
            response.widget_info(|| {
                egui::WidgetInfo::selected(
                    egui::WidgetType::Button,
                    false,
                    self.selected,
                    self.name,
                )
            });
            false
        };
        let response = if self.enabled {
            response
                .on_hover_cursor(egui::CursorIcon::PointingHand)
                .on_hover_text(self.name)
        } else {
            response
        };
        (response, clicked)
    }
}

fn slot(x: &mut f32, bar: Rect, width: f32) -> Rect {
    let r = Rect::from_min_max(
        Pos2::new(*x, bar.top() + 4.),
        Pos2::new(*x + width, bar.bottom() - 4.),
    );
    *x += width;
    r
}
fn divide(p: &Painter, x: &mut f32, bar: Rect) {
    *x += 4.;
    p.vline(
        *x,
        bar.center().y - 9. ..=bar.center().y + 9.,
        Stroke::new(1., Color32::from_white_alpha(48)),
    );
    *x += 4.;
}

impl Gallery {
    pub(super) fn reader_controls(&mut self, ui: &mut Ui, chrome: &Chrome) {
        let mut layer = ui.new_child(
            egui::UiBuilder::new()
                .max_rect(chrome.view)
                .id_salt("reader.hud"),
        );
        let ui = &mut layer;
        let mut visuals = egui::Visuals::dark();
        visuals.window_fill = PANEL;
        visuals.window_stroke = Stroke::new(1., Color32::from_gray(74));
        visuals.menu_corner_radius = 13.into();
        ui.style_mut().visuals = visuals;
        if chrome.reset.is_positive() {
            surface(ui.painter(), chrome.reset, u8::MAX, SURFACE);
            if Tool::new("reader.reset", "退出缩放", Symbol::Fit)
                .text("退出缩放")
                .draw(ui, chrome.reset)
                .1
            {
                self.reader.as_mut().unwrap().reset_zoom();
            }
        }
        if chrome.alpha <= 0.001 {
            return;
        }
        ui.multiply_opacity(chrome.alpha);
        if !chrome.tools {
            ui.disable();
        }
        let r = self.reader.as_ref().unwrap();
        let (idx, slide, full, scale) = (r.index, r.slide, r.fullscreen, r.scale);
        let title = self.item().map(|p| field(p, &["name"])).unwrap_or_default();
        let stem = std::path::Path::new(&title)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&title);
        let total = self.browse.data["total"]
            .as_u64()
            .unwrap_or(self.browse.items.len() as u64);
        let pos = if self.browse.next.is_empty() || total > self.browse.items.len() as u64 {
            format!("{} / {}", idx + 1, total)
        } else {
            format!("第 {} 张", idx + 1)
        };
        surface(ui.painter(), chrome.back, u8::MAX, SURFACE);
        if Tool::new(
            "reader.back",
            if slide { "退出幻灯片" } else { "返回" },
            Symbol::Back,
        )
        .draw(ui, chrome.back)
        .1
        {
            if slide {
                if full {
                    ui.ctx()
                        .send_viewport_cmd(egui::ViewportCommand::Fullscreen(false));
                }
                self.return_view();
            } else {
                self.back();
            }
            return;
        }
        if chrome.title.width() >= 42. {
            let scope = self.browse.title();
            let sub = format!("{pos}  ·  {scope}");
            let measure = |s: &str, sz| {
                ui.painter()
                    .layout_no_wrap(s.to_owned(), FontId::proportional(sz), INK)
                    .size()
                    .x
            };
            let width =
                (measure(stem, 15.5).max(measure(&sub, 11.5)) + 28.).min(chrome.title.width());
            let rect =
                Rect::from_min_size(chrome.title.min, Vec2::new(width, chrome.title.height()));
            surface(ui.painter(), rect, 18, SURFACE);
            let text = rect.shrink2(Vec2::new(13., 2.));
            label_line(
                ui.painter(),
                Rect::from_min_max(text.min, Pos2::new(text.right(), text.center().y + 2.)),
                stem,
                15.5,
                INK,
            );
            label_line(
                ui.painter(),
                Rect::from_min_max(Pos2::new(text.left(), text.center().y + 1.), text.max),
                &sub,
                11.5,
                SECONDARY,
            );
            let _label = ui.interact(
                rect,
                ui.make_persistent_id("reader.caption"),
                Sense::hover(),
            );
            _label.widget_info(|| {
                egui::WidgetInfo::labeled(egui::WidgetType::Label, true, format!("{title}，{sub}"))
            });
            #[cfg(target_os = "android")]
            crate::android::describe(ui, rect, "reader.caption", &format!("{title}，{sub}"));
        }
        if chrome.primary.is_positive() {
            let rect = chrome.primary;
            let (icon, title, caption) = if slide {
                if full {
                    (Symbol::Contract, "退出全屏", "")
                } else {
                    (Symbol::Expand, "全屏播放", "")
                }
            } else if chrome.mobile {
                (Symbol::Fit, "退出缩放", "退出缩放")
            } else {
                (
                    Symbol::Play,
                    "播放幻灯片",
                    if rect.width() > 74. {
                        "播放幻灯片"
                    } else {
                        ""
                    },
                )
            };
            surface(
                ui.painter(),
                rect,
                u8::MAX,
                if !slide && !chrome.mobile {
                    Color32::from_rgb(48, 53, 60)
                } else {
                    SURFACE
                },
            );
            if Tool::new("reader.primary", title, icon)
                .text(caption)
                .draw(ui, rect)
                .1
            {
                if slide {
                    self.reader.as_mut().unwrap().fullscreen = !full;
                    ui.ctx()
                        .send_viewport_cmd(egui::ViewportCommand::Fullscreen(!full));
                } else if chrome.mobile && scale > 1. {
                    self.reader.as_mut().unwrap().reset_zoom();
                } else {
                    self.start_slide(Some(idx));
                    return;
                }
            }
        }
        if chrome.strip.is_positive() {
            self.filmstrip(ui, chrome.strip);
        }
        if chrome.bar.is_positive() {
            surface(ui.painter(), chrome.bar, u8::MAX, SURFACE);
            if slide {
                self.transport(ui, chrome.bar);
            } else {
                self.edit_bar(ui, chrome);
            }
        }
        if chrome.panel.is_positive() && self.reader.as_ref().is_some_and(|r| r.drawer || r.info) {
            let r = chrome.panel;
            surface(ui.painter(), r, 22, PANEL);
            let inset = if chrome.narrow { 16. } else { 20. };
            let mut content = ui.new_child(
                egui::UiBuilder::new()
                    .max_rect(r.shrink(inset))
                    .layout(egui::Layout::top_down(egui::Align::Min))
                    .id_salt("reader.inspector"),
            );
            content.set_clip_rect(r.shrink(2.).intersect(ui.clip_rect()));
            self.drawer(&mut content);
        }
    }

    fn filmstrip(&mut self, ui: &mut Ui, rect: Rect) {
        let current = self.reader.as_ref().unwrap().index;
        let total = self.browse.items.len();
        let count = film_count(rect.width(), total);
        let start = current.saturating_sub(count / 2).min(total - count);
        surface(ui.painter(), rect, 13, SURFACE);
        let mut x = rect.center().x - (count as f32 * 41. + 7.) / 2.;
        for idx in start..start + count {
            let selected = idx == current;
            let cell = Rect::from_center_size(
                Pos2::new(x + if selected { 24. } else { 20.5 }, rect.center().y),
                Vec2::new(
                    if selected { 44. } else { 35. },
                    if selected { 34. } else { 29. },
                ),
            );
            let photo = &self.browse.items[idx];
            let key = id(photo);
            let name = field(photo, &["name"]);
            let ver = field(photo, &["thumbnailVersion"]);
            let hit = Rect::from_min_max(
                Pos2::new(x, rect.top()),
                Pos2::new(x + if selected { 48. } else { 41. }, rect.bottom()),
            );
            x = hit.right();
            let response = ui.interact(
                hit,
                ui.make_persistent_id(("reader.film", &key)),
                Sense::click(),
            );
            if let Some(texture) = self.texture(&key, &ver, Kind::Thumb) {
                let sz = texture.size_vec2();
                let fit = (cell.width() / sz.x).max(cell.height() / sz.y);
                let uv = Rect::from_center_size(Pos2::new(0.5, 0.5), cell.size() / (sz * fit));
                egui::Image::new(&texture)
                    .uv(uv)
                    .corner_radius(5)
                    .paint_at(ui, cell);
            } else {
                ui.painter().rect_filled(cell, 5, Color32::from_gray(66));
            }
            if selected || response.has_focus() {
                ui.painter().rect_stroke(
                    cell.expand(2.),
                    7,
                    Stroke::new(1.6, if selected { INK } else { ACCENT }),
                    StrokeKind::Inside,
                );
            }
            let label = format!("第 {} 张 {name}", idx + 1);
            if activate(&response, &format!("reader.film.{key}"), &label, selected) && !selected {
                self.advance(idx as isize - current as isize, true);
            }
            response
                .on_hover_cursor(egui::CursorIcon::PointingHand)
                .on_hover_text(name);
        }
    }

    fn edit_bar(&mut self, ui: &mut Ui, chrome: &Chrome) {
        let bar = chrome.bar;
        let r = self.reader.as_ref().unwrap();
        let (idx, tags, info, scale, fit_width) = (r.index, r.drawer, r.info, r.scale, r.fit_width);
        let row = self.action_row();
        let saved = row["favorite"].as_bool().unwrap_or(false);
        let can_write = !self.busy && !self.offline;
        let detailed = !chrome.mobile && bar.width() >= 316.;
        let extra = if detailed { 37. } else { 0. };
        let unit = if chrome.mobile {
            (bar.width() - 12.) / 3.
        } else {
            (bar.width() - 28. - extra * 2.) / 6.
        };
        let mut x = bar.left() + 6.;
        if !chrome.mobile {
            if Tool::new("reader.prev", "上一张", Symbol::Back)
                .enabled(idx > 0)
                .draw(ui, slot(&mut x, bar, unit))
                .1
            {
                self.advance(-1, true);
            }
            if Tool::new("reader.next", "下一张", Symbol::Next)
                .enabled(idx + 1 < self.browse.items.len() || !self.browse.next.is_empty())
                .draw(ui, slot(&mut x, bar, unit))
                .1
            {
                self.advance(1, true);
            }
            divide(ui.painter(), &mut x, bar);
        }
        if Tool::new(
            "reader.favorite",
            if saved {
                "取消收藏"
            } else {
                "收藏照片"
            },
            Symbol::Heart,
        )
        .selected(saved)
        .enabled(can_write)
        .draw(ui, slot(&mut x, bar, unit))
        .1
        {
            self.action("favorite", vec![row.clone()], String::new(), !saved, false);
        }
        if Tool::new("reader.tags", "标签", Symbol::Tag)
            .text(if detailed { "标签" } else { "" })
            .selected(tags)
            .draw(ui, slot(&mut x, bar, unit + extra))
            .1
        {
            let r = self.reader.as_mut().unwrap();
            r.drawer = !r.drawer;
            r.info = false;
            r.tools = true;
        }
        if Tool::new("reader.info", "文件信息", Symbol::Info)
            .selected(info)
            .draw(ui, slot(&mut x, bar, unit))
            .1
        {
            let r = self.reader.as_mut().unwrap();
            r.info = !r.info;
            r.drawer = false;
            r.tools = true;
        }
        if !chrome.mobile {
            divide(ui.painter(), &mut x, bar);
            let title = if (scale - 1.).abs() < 0.005 {
                if fit_width {
                    "适宽".into()
                } else {
                    "适屏".into()
                }
            } else {
                format!("{:.0}%", scale * 100.)
            };
            let (resp, click) = Tool::new("reader.zoom", "查看比例", Symbol::Zoom)
                .text(if detailed { &title } else { "" })
                .draw(ui, slot(&mut x, bar, unit + extra));
            let ratio = options(
                ui,
                &resp,
                click,
                "reader.zoom.menu",
                &["适应窗口", "适合宽度", "原始像素"],
                if (scale - 1.).abs() < 0.005 {
                    Some(usize::from(fit_width))
                } else {
                    None
                },
            );
            if let Some(choice) = ratio {
                let r = self.reader.as_mut().unwrap();
                r.fit_width = choice == 1;
                r.reset_zoom();
                if choice == 2 {
                    r.scale = -1.;
                }
            }
        }
        if chrome.remove.is_positive() {
            let restore = self.browse.page == Page::Trash;
            surface(ui.painter(), chrome.remove, u8::MAX, SURFACE);
            if Tool::new(
                "reader.recycle",
                if restore {
                    "恢复照片"
                } else {
                    "移入回收站"
                },
                if restore {
                    Symbol::Restore
                } else {
                    Symbol::Trash
                },
            )
            .enabled(can_write)
            .draw(ui, chrome.remove)
            .1
            {
                self.action(
                    if restore { "restore" } else { "trash" },
                    vec![row],
                    String::new(),
                    true,
                    false,
                );
            }
        }
    }

    fn transport(&mut self, ui: &mut Ui, bar: Rect) {
        let r = self.reader.as_ref().unwrap();
        let (idx, paused, end, seconds) = (r.index, r.paused, r.end, r.seconds);
        let fraction = r
            .since
            .map(|t| (t.elapsed().as_secs_f32() / seconds.max(1) as f32).clamp(0., 1.));
        let mut x = bar.left() + 6.;
        let roomy = bar.width() > 220.;
        let clock_w = if roomy { 78. } else { 64. };
        let unit = (bar.width() - 12. - clock_w - 8.) / 3.;
        if Tool::new("slide.prev", "上一张", Symbol::Back)
            .enabled(idx > 0)
            .draw(ui, slot(&mut x, bar, unit))
            .1
        {
            self.advance(-1, true);
        }
        let play_rect = slot(&mut x, bar, unit);
        let (name, icon) = if end {
            ("重播", Symbol::Replay)
        } else if paused {
            ("继续播放", Symbol::Play)
        } else {
            ("暂停播放", Symbol::Pause)
        };
        let disk = Rect::from_center_size(
            play_rect.center(),
            Vec2::splat((play_rect.height() - 2.).min(38.)),
        );
        ui.painter()
            .circle_filled(disk.center(), disk.width() * 0.5, INK);
        let resp = ui.interact(
            play_rect,
            ui.make_persistent_id("slide.play"),
            Sense::click(),
        );
        if resp.hovered() || resp.has_focus() {
            ui.painter().circle_stroke(
                disk.center(),
                disk.width() * 0.5 + 1.5,
                Stroke::new(1.5, ACCENT),
            );
        }
        icon.paint(ui.painter(), disk.center(), 19., SURFACE, false);
        if activate(&resp, "slide.play", name, false) {
            self.toggle_slide();
        }
        resp.on_hover_cursor(egui::CursorIcon::PointingHand)
            .on_hover_text(name);
        if Tool::new("slide.next", "下一张", Symbol::Next)
            .enabled(idx + 1 < self.browse.items.len() || !self.browse.next.is_empty())
            .draw(ui, slot(&mut x, bar, unit))
            .1
        {
            self.advance(1, true);
        }
        divide(ui.painter(), &mut x, bar);
        let time_rect = slot(&mut x, bar, clock_w);
        let (resp, click) = Tool::new("slide.interval", "播放间隔", Symbol::Time)
            .text(&format!("{seconds} 秒"))
            .draw(ui, time_rect);
        if let Some(value) = options(
            ui,
            &resp,
            click,
            "reader.interval",
            &["3 秒", "5 秒", "10 秒"],
            [3, 5, 10].iter().position(|&n| n == seconds),
        ) {
            let r = self.reader.as_mut().unwrap();
            r.seconds = [3, 5, 10][value];
            r.paused = true;
            r.since = None;
            r.slide_target = None;
            r.pending_forward = false;
        }
        if !paused {
            if let Some(f) = fraction {
                let track = Rect::from_center_size(
                    Pos2::new(time_rect.center().x, time_rect.bottom() - 4.),
                    Vec2::new(time_rect.width() - 20., 2.),
                );
                ui.painter().rect_filled(track, 1, Color32::from_gray(76));
                let mut elapsed = track;
                elapsed.set_width(track.width() * f);
                ui.painter().rect_filled(elapsed, 1, ACCENT);
                ui.ctx().request_repaint_after(Duration::from_millis(100));
            }
        }
    }
}

fn options(
    ui: &mut Ui,
    button: &Response,
    clicked: bool,
    key: &str,
    labels: &[&str],
    selected: Option<usize>,
) -> Option<usize> {
    let id = ui.make_persistent_id(key);
    if clicked {
        ui.memory_mut(|m| m.toggle_popup(id));
    }
    let mut picked = None;
    egui::popup_above_or_below_widget(
        ui,
        id,
        button,
        egui::AboveOrBelow::Above,
        egui::PopupCloseBehavior::CloseOnClickOutside,
        |ui| {
            ui.set_width(148.);
            for (i, &label) in labels.iter().enumerate() {
                let (r, response) =
                    ui.allocate_exact_size(Vec2::new(ui.available_width(), 36.), Sense::click());
                let current = selected == Some(i);
                if response.hovered() || current || response.has_focus() {
                    ui.painter()
                        .rect_filled(r, 8, Color32::from_rgb(52, 59, 70));
                }
                ui.painter().text(
                    Pos2::new(r.left() + 11., r.center().y),
                    Align2::LEFT_CENTER,
                    label,
                    FontId::proportional(14.5),
                    INK,
                );
                if current {
                    Symbol::Check.paint(
                        ui.painter(),
                        Pos2::new(r.right() - 16., r.center().y),
                        15.,
                        ACCENT,
                        false,
                    );
                }
                if activate(&response, &format!("{key}.{i}"), label, current) {
                    picked = Some(i);
                    ui.memory_mut(|m| m.close_popup());
                }
            }
        },
    );
    picked
}
