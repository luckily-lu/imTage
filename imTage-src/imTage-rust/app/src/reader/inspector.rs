use super::*;
use egui::{CornerRadius, Label, Layout, RichText, Stroke, StrokeKind};
use std::collections::HashSet;

const TEXT: Color32 = Color32::from_rgb(246, 247, 251);
const MUTED: Color32 = Color32::from_rgb(174, 179, 193);
const LINE: Color32 = Color32::from_rgb(57, 61, 72);
const FIELD: Color32 = Color32::from_rgb(40, 44, 54);
const HOVER: Color32 = Color32::from_rgb(52, 59, 75);
const ACCENT: Color32 = Color32::from_rgb(158, 194, 255);
const SEARCH_LABEL: &str = "搜索标签";

impl Gallery {
    pub(super) fn drawer(&mut self, ui: &mut egui::Ui) {
        let file_summary = self
            .reader
            .as_ref()
            .filter(|reader| !reader.drawer && reader.detail.is_null())
            .and_then(|_| self.item())
            .cloned();
        let Some(reader) = self.reader.as_mut() else {
            return;
        };
        inspector_style(ui);

        if !reader.drawer {
            if panel_header(ui, "文件信息", None) {
                reader.info = false;
                return;
            }
            let detail = file_summary.as_ref().unwrap_or(&reader.detail);
            if detail.is_null() {
                loading(ui, "正在读取文件信息");
            } else {
                let folder = self.folder_names.get(&field(detail, &["folderId"]));
                file_details(ui, detail, folder.map(String::as_str));
            }
            return;
        }

        let groups = tag_groups(&reader.detail);
        let count = (!reader.detail.is_null()).then(|| groups.iter().map(Vec::len).sum());
        if panel_header(ui, "标签", count) {
            reader.drawer = false;
            reader.info = false;
            return;
        }
        if reader.detail.is_null() {
            loading(ui, "正在读取标签");
            return;
        }

        let changed = search_tags(ui, &mut reader.search);
        let needle = reader.search.trim().to_lowercase();
        let mut picked = None;
        let footer_height = ui.spacing().interact_size.y + 12.;
        let mut scroll = inspector_scroll(ui, ("tags", id(&reader.detail)))
            .max_height((ui.available_height() - footer_height).max(0.));
        if changed || reader.restore_tag_focus {
            scroll = scroll.vertical_scroll_offset(if changed { 0. } else { reader.tag_scroll });
        }
        let output = scroll.show(ui, |ui| {
            ui.add_space(2.);
            let mut found = false;
            for (title, group) in ["人工添加", "已收藏的标签", "自动标签"]
                .into_iter()
                .zip(groups)
            {
                let visible: Vec<_> = group
                    .into_iter()
                    .filter(|tag| matches_search(tag, &needle))
                    .collect();
                if visible.is_empty() {
                    continue;
                }
                if found {
                    ui.add_space(10.);
                }
                found = true;
                ui.label(
                    RichText::new(format!("{title}  ·  {}", visible.len()))
                        .size(13.)
                        .color(MUTED),
                );
                for tag in visible {
                    let key = id(tag);
                    let name = field(tag, &["name", "id"]);
                    let score = tag_score(tag);
                    let response = tag_row(ui, &key, &name, score.as_deref());
                    let access_key = format!("reader.tag.{key}");
                    if reader.restore_tag_focus && key == reader.tag_focus {
                        response.request_focus();
                        #[cfg(target_os = "android")]
                        crate::android::focus(&access_key);
                    } else if response.gained_focus() {
                        response.scroll_to_me(None);
                    }
                    let label = match score {
                        Some(score) => format!("{name}，拟合度 {score}"),
                        None => name,
                    };
                    if activate(&response, &access_key, &label, false) {
                        picked = Some((key, tag.clone()));
                    }
                }
            }
            if !found {
                ui.add_space(10.);
                ui.label(
                    RichText::new(if needle.is_empty() {
                        "暂无标签"
                    } else {
                        "没有匹配的标签"
                    })
                    .color(MUTED),
                );
            }
        });
        reader.tag_scroll = output.state.offset.y;
        reader.restore_tag_focus = picked.is_some();
        if let Some((key, tag)) = picked {
            reader.tag_focus = key;
            self.choose_tag(&tag);
            return;
        }

        divider(ui);
        let edit = ui.add(egui::Button::new(
            RichText::new("整理人工标签…").size(13.).color(ACCENT),
        ));
        if activate(&edit, "reader.edit-manual-tags", "整理人工标签", false) {
            self.settings.edit_rows = vec![reader.detail.clone()];
        }
    }
}

fn inspector_style(ui: &mut egui::Ui) {
    let style = ui.style_mut();
    style.spacing.item_spacing = Vec2::new(8., 4.);
    style.spacing.button_padding = Vec2::new(10., 4.);
    style.spacing.interact_size.y = if cfg!(target_os = "android") {
        44.
    } else {
        30.
    };
    style.spacing.scroll = egui::style::ScrollStyle::thin();
    style.spacing.scroll.floating_allocated_width = 8.;
    style.spacing.scroll.bar_width = 6.;
    style.spacing.scroll.dormant_handle_opacity = 0.60;
    let mut visuals = egui::Visuals::dark();
    visuals.extreme_bg_color = FIELD;
    visuals.widgets.noninteractive.fg_stroke.color = TEXT;
    visuals.selection.bg_fill = Color32::from_rgb(52, 82, 128);
    visuals.selection.stroke.color = ACCENT;
    for (widget, fill, line) in [
        (&mut visuals.widgets.inactive, FIELD, LINE),
        (&mut visuals.widgets.hovered, HOVER, MUTED),
        (&mut visuals.widgets.active, HOVER, ACCENT),
    ] {
        widget.weak_bg_fill = fill;
        widget.bg_fill = fill;
        widget.bg_stroke = Stroke::new(1.0_f32, line);
        widget.fg_stroke.color = TEXT;
        widget.corner_radius = CornerRadius::same(9);
        widget.expansion = 0.;
    }
    style.visuals = visuals;
}

fn panel_header(ui: &mut egui::Ui, title: &str, count: Option<usize>) -> bool {
    let close = ui
        .horizontal(|ui| {
            ui.label(RichText::new(title).size(21.).strong().color(TEXT));
            if let Some(count) = count {
                ui.label(RichText::new(format!("{count} 个")).size(13.).color(MUTED));
            }
            ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
                let size = if cfg!(target_os = "android") {
                    44.
                } else {
                    33.
                };
                let (rect, response) = ui.allocate_exact_size(Vec2::splat(size), Sense::click());
                highlight(ui, rect, &response);
                let center = rect.center();
                let stroke = Stroke::new(1.6_f32, TEXT);
                for y in [-4., 4.] {
                    ui.painter().line_segment(
                        [center + Vec2::new(-4., y), center + Vec2::new(4., -y)],
                        stroke,
                    );
                }
                let response = response
                    .on_hover_cursor(egui::CursorIcon::PointingHand)
                    .on_hover_text("收起面板");
                activate(&response, "reader.dismiss-panel", "收起面板", false)
            })
            .inner
        })
        .inner;
    ui.add_space(5.);
    close
}

fn search_tags(ui: &mut egui::Ui, search: &mut String) -> bool {
    #[cfg(target_os = "android")]
    let changed = crate::android::input(ui, SEARCH_LABEL, search);
    #[cfg(not(target_os = "android"))]
    let changed = {
        let response = ui.add_sized(
            [ui.available_width(), 36.],
            egui::TextEdit::singleline(search)
                .id_salt("search-tags")
                .hint_text(RichText::new(SEARCH_LABEL).color(MUTED))
                .margin(egui::Margin {
                    left: 30,
                    right: 10,
                    top: 7,
                    bottom: 7,
                }),
        );
        #[cfg(windows)]
        response
            .ctx
            .accesskit_node_builder(response.id, |node| node.set_label(SEARCH_LABEL));
        let center = Pos2::new(response.rect.left() + 15., response.rect.center().y - 1.);
        let stroke = Stroke::new(1.4_f32, MUTED);
        ui.painter().circle_stroke(center, 4., stroke);
        ui.painter()
            .line_segment([center + Vec2::splat(3.), center + Vec2::splat(6.)], stroke);
        response.changed()
    };
    ui.add_space(6.);
    changed
}

fn loading(ui: &mut egui::Ui, message: &str) {
    ui.horizontal(|ui| {
        ui.spinner();
        ui.label(RichText::new(message).color(MUTED));
    });
}

fn inspector_scroll(ui: &egui::Ui, key: impl std::hash::Hash) -> egui::ScrollArea {
    egui::ScrollArea::vertical()
        .id_salt(key)
        .max_height(ui.available_height().max(0.))
        .min_scrolled_height(0.)
        .auto_shrink([false, false])
}

fn tag_groups(detail: &Value) -> [Vec<&Value>; 3] {
    let mut groups: [Vec<&Value>; 3] = Default::default();
    if let Some(tags) = detail["tags"].as_array() {
        for tag in tags {
            let group = if manual(tag) {
                0
            } else if tag["bookmarked"] == true {
                1
            } else {
                2
            };
            groups[group].push(tag);
        }
    }
    let mut seen = HashSet::new();
    for group in &mut groups {
        group.retain(|tag| seen.insert(id(tag)));
    }
    groups
}

fn manual(tag: &Value) -> bool {
    matches!(tag["source"].as_str(), Some("manual" | "human"))
}

fn tag_score(tag: &Value) -> Option<String> {
    if manual(tag) {
        return None;
    }
    tag["score"]
        .as_f64()
        .map(|score| format!("{:.0}%", score * 100.))
}

fn matches_search(tag: &Value, needle: &str) -> bool {
    needle.is_empty()
        || field(tag, &["name"]).to_lowercase().contains(needle)
        || id(tag).to_lowercase().contains(needle)
}

fn tag_row(ui: &mut egui::Ui, key: &str, name: &str, score: Option<&str>) -> egui::Response {
    let width = ui.available_width();
    let score = score.map(|score| {
        ui.painter()
            .layout_no_wrap(score.to_owned(), FontId::proportional(12.), MUTED)
    });
    let right_width = 26. + score.as_ref().map_or(0., |galley| galley.size().x + 8.);
    let name = ui.painter().layout(
        name.to_owned(),
        FontId::proportional(15.),
        TEXT,
        (width - 10. - right_width).max(1.),
    );
    let min_height = if cfg!(target_os = "android") {
        44.
    } else {
        34.
    };
    let height = (name.size().y + 12.).max(min_height);
    let (rect, response) = ui
        .push_id(key, |ui| {
            ui.allocate_exact_size(Vec2::new(width, height), Sense::click())
        })
        .inner;
    if ui.is_rect_visible(rect) {
        highlight(ui, rect, &response);
        ui.painter().galley(
            Pos2::new(rect.left() + 10., rect.center().y - name.size().y / 2.),
            name,
            TEXT,
        );
        if let Some(score) = score {
            ui.painter().galley(
                Pos2::new(
                    rect.right() - 25. - score.size().x,
                    rect.center().y - score.size().y / 2.,
                ),
                score,
                MUTED,
            );
        }
        let point = Pos2::new(rect.right() - 11., rect.center().y);
        let stroke = Stroke::new(1.4_f32, MUTED);
        ui.painter()
            .line_segment([point + Vec2::new(-3.5, -3.5), point], stroke);
        ui.painter()
            .line_segment([point, point + Vec2::new(-3.5, 3.5)], stroke);
    }
    response.on_hover_cursor(egui::CursorIcon::PointingHand)
}

fn highlight(ui: &egui::Ui, rect: Rect, response: &egui::Response) {
    if response.hovered() || response.is_pointer_button_down_on() {
        ui.painter().rect_filled(rect, 7, HOVER);
    }
    if response.has_focus() {
        ui.painter()
            .rect_stroke(rect, 7, Stroke::new(1.5_f32, ACCENT), StrokeKind::Inside);
    }
}

fn file_details(ui: &mut egui::Ui, detail: &Value, known_folder: Option<&str>) {
    let folder = field(detail, &["folder"]);
    let folder = if folder.is_empty() || folder == field(detail, &["folderId"]) {
        known_folder.unwrap_or_default()
    } else {
        folder.as_str()
    };
    let width = field(detail, &["width"]);
    let height = field(detail, &["height"]);
    let dimensions = if width.is_empty() || height.is_empty() {
        String::new()
    } else {
        format!("{width} × {height} px")
    };
    let format = field(detail, &["format"]).to_uppercase();
    let bytes = detail["bytes"]
        .as_u64()
        .map(format_bytes)
        .unwrap_or_default();
    inspector_scroll(ui, ("file", id(detail))).show(ui, |ui| {
        fact(ui, "文件名", &field(detail, &["name"]), 19.);
        ui.add_space(10.);
        fact(ui, "文件夹", folder, 14.);
        ui.add_space(9.);
        divider(ui);
        ui.add_space(5.);
        let facts = [("原图尺寸", dimensions), ("格式", format), ("大小", bytes)];
        if ui.available_width() >= 300. {
            ui.columns(3, |columns| {
                for (ui, (title, value)) in columns.iter_mut().zip(facts) {
                    fact(ui, title, &value, 14.);
                }
            });
        } else {
            for (title, value) in facts {
                fact(ui, title, &value, 14.);
                ui.add_space(6.);
            }
        }
    });
}

fn fact(ui: &mut egui::Ui, label: &str, value: &str, size: f32) {
    let start = ui.cursor().min;
    ui.label(RichText::new(label).size(12.).color(MUTED));
    let value = if value.is_empty() { "—" } else { value };
    let response = ui.add(
        Label::new(RichText::new(value).size(size).color(TEXT))
            .wrap()
            .selectable(!cfg!(target_os = "android")),
    );
    #[cfg(target_os = "android")]
    crate::android::describe(
        ui,
        Rect::from_min_max(start, response.rect.max),
        &format!("reader.file.{label}"),
        &format!("{label}，{value}"),
    );
    #[cfg(not(target_os = "android"))]
    let _ = (start, response);
}

fn divider(ui: &mut egui::Ui) {
    let (rect, _) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 1.), Sense::hover());
    ui.painter()
        .hline(rect.x_range(), rect.center().y, Stroke::new(1.0_f32, LINE));
}

fn format_bytes(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MiB", bytes as f64 / (1024. * 1024.))
    } else if bytes >= 1024 {
        format!("{:.1} KiB", bytes as f64 / 1024.)
    } else {
        format!("{bytes} B")
    }
}
