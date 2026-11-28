use super::*;

const INK: Color32 = Color32::from_rgb(23, 32, 43);
const SIDEBAR: Color32 = Color32::from_rgb(244, 246, 248);
const LINE: Color32 = Color32::from_rgb(212, 220, 223);
const TINT: Color32 = Color32::from_rgb(217, 233, 247);
const DESKTOP: [Page; 7] = [
    Page::Photos,
    Page::Tags,
    Page::Folders,
    Page::Favorites,
    Page::Trash,
    Page::Tasks,
    Page::Host,
];
const MOBILE: [Page; 3] = [Page::Photos, Page::Tags, Page::Folders];

impl Gallery {
    pub(crate) fn album_ui(&mut self, ctx: &Context) {
        let phone = cfg!(target_os = "android");
        let area = ctx.available_rect();
        let compact = area.width() < 820.;
        if !phone && !compact {
            self.sidebar(ctx);
        }
        let body = egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(if phone {
                Color32::from_rgb(240, 241, 243)
            } else {
                Color32::from_rgb(252, 252, 251)
            }))
            .show(ctx, |ui| {
                let pad = if phone {
                    16
                } else if compact {
                    16
                } else {
                    29
                };
                egui::Frame::new()
                    .inner_margin(egui::Margin::symmetric(pad, 0))
                    .show(ui, |ui| {
                        self.page_header(ui, phone, compact);
                    });
                if self.browse.photos() {
                    egui::Frame::new()
                        .inner_margin(egui::Margin::symmetric(if phone { 0 } else { pad }, 0))
                        .show(ui, |ui| self.grid(ui));
                } else if matches!(self.browse.page, Page::Tasks | Page::Host) {
                    egui::Frame::new()
                        .inner_margin(egui::Margin::symmetric(pad, 0))
                        .show(ui, |ui| self.manage(ui));
                } else {
                    egui::Frame::new()
                        .inner_margin(egui::Margin::symmetric(pad, 0))
                        .show(ui, |ui| self.directory(ui));
                }
            });
        if phone || self.browse.selecting {
            self.floating_dock(ctx, body.response.rect, phone);
        }
        if self.changed {
            let y = body.response.rect.top() + if phone { 53. } else { 56. };
            egui::Area::new("album-updated".into())
                .order(egui::Order::Middle)
                .pivot(Align2::CENTER_TOP)
                .fixed_pos(Pos2::new(body.response.rect.center().x, y))
                .show(ctx, |ui| {
                    if command(ui, "图库有更新  ·  刷新") {
                        self.refresh_range();
                    }
                });
        }
        if self.reader.as_ref().is_some_and(|r| r.start_box.is_some()) {
            self.capture_album(ctx, area);
        }
        #[cfg(windows)]
        for f in ctx.input(|i| i.raw.dropped_files.clone()) {
            if let Some(p) = f.path.filter(|p| p.is_dir()) {
                self.settings.import_path = p.to_string_lossy().into_owned();
                self.settings.import_open = true;
                break;
            }
        }
    }

    fn sidebar(&mut self, ctx: &Context) {
        egui::SidePanel::left("library-navigation")
            .exact_width(198.)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(SIDEBAR)
                    .inner_margin(egui::Margin::symmetric(14, 22)),
            )
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    let (r, _) = ui.allocate_exact_size(Vec2::splat(35.), Sense::hover());
                    if self.album.logo.is_none() {
                        if let Ok(image) = image::load_from_memory(include_bytes!(
                            "../../../../../imTage-assets/imTage-icon.png"
                        )) {
                            let image = image.to_rgba8();
                            self.album.logo = Some(ctx.load_texture(
                                "imtage-brand",
                                egui::ColorImage::from_rgba_unmultiplied(
                                    [image.width() as usize, image.height() as usize],
                                    image.as_raw(),
                                ),
                                Default::default(),
                            ));
                        }
                    }
                    if let Some(logo) = &self.album.logo {
                        egui::Image::new(logo).corner_radius(8).paint_at(ui, r);
                    }
                    ui.label(egui::RichText::new("imTage").size(23.).strong().color(INK));
                });
                ui.add_space(28.);
                egui::ScrollArea::vertical()
                    .id_salt("library-links")
                    .show(ui, |ui| {
                        for p in DESKTOP {
                            if p == Page::Photos || p == Page::Tasks {
                                if p == Page::Tasks {
                                    ui.add_space(19.);
                                }
                                ui.label(
                                    egui::RichText::new(if p == Page::Photos {
                                        "图库"
                                    } else {
                                        "本机管理"
                                    })
                                    .size(12.)
                                    .color(MUTED),
                                );
                                ui.add_space(5.);
                            }
                            if self.nav_item(ui, p, false) {
                                self.root(p);
                            }
                        }
                    });
            });
    }

    fn nav_item(&self, ui: &mut egui::Ui, page: Page, floating: bool) -> bool {
        let selected = self.active_root == page;
        let size = if floating {
            Vec2::new(
                ((ui.ctx().available_rect().width() - 42.) / 3.).clamp(60., 88.),
                40.,
            )
        } else {
            Vec2::new(ui.available_width(), 39.)
        };
        let (r, resp) = ui.allocate_exact_size(size, Sense::click());
        let fg = if selected { BLUE } else { INK };
        if selected || resp.hovered() {
            ui.painter().rect_filled(
                r,
                if floating { 22 } else { 8 },
                if selected {
                    TINT
                } else {
                    Color32::from_rgb(226, 233, 235)
                },
            );
        }
        if resp.has_focus() {
            ui.painter().rect_stroke(
                r.shrink(1.),
                9,
                egui::Stroke::new(1.7_f32, BLUE),
                egui::StrokeKind::Inside,
            );
        }
        let x = if floating {
            r.center().x - 24.
        } else {
            r.left() + 12.
        };
        glyph(
            ui.painter(),
            Rect::from_center_size(Pos2::new(x + 9., r.center().y), Vec2::splat(18.)),
            page.into(),
            fg,
        );
        ui.painter().text(
            Pos2::new(x + 25., r.center().y),
            Align2::LEFT_CENTER,
            page.title(),
            FontId::proportional(if floating { 13. } else { 15. }),
            fg,
        );
        if page == Page::Trash {
            if let Some(n) = self.settings.trash_count.filter(|n| *n > 0) {
                ui.painter().text(
                    r.right_center() - Vec2::new(12., 0.),
                    Align2::RIGHT_CENTER,
                    n.to_string(),
                    FontId::proportional(12.),
                    MUTED,
                );
            }
        }
        activate(
            &resp.on_hover_cursor(egui::CursorIcon::PointingHand),
            &format!("nav-{}", page.title()),
            page.title(),
            selected,
        )
    }

    fn floating_dock(&mut self, ctx: &Context, area: Rect, phone: bool) {
        egui::Area::new("album-dock".into())
            .order(egui::Order::Middle)
            .pivot(Align2::CENTER_BOTTOM)
            .fixed_pos(area.center_bottom() - Vec2::new(0., 12.))
            .movable(false)
            .show(ctx, |ui| {
                let frame = egui::Frame::new()
                    .fill(Color32::from_white_alpha(251))
                    .stroke(egui::Stroke::new(1.0_f32, LINE))
                    .corner_radius(27)
                    .inner_margin(5)
                    .shadow(egui::epaint::Shadow {
                        offset: [0, 3],
                        blur: 14,
                        spread: 0,
                        color: Color32::from_black_alpha(37),
                    });
                frame.show(ui, |ui| {
                    ui.spacing_mut().item_spacing.x = 3.;
                    if self.browse.selecting {
                        self.bulk_toolbar(ui);
                    } else if phone {
                        ui.horizontal(|ui| {
                            for p in MOBILE {
                                if self.nav_item(ui, p, true) {
                                    self.root(p);
                                }
                            }
                        });
                    }
                });
            });
    }

    fn page_header(&mut self, ui: &mut egui::Ui, phone: bool, compact: bool) {
        let shrink = if phone {
            (self.browse.scroll / 85.).clamp(0., 1.)
        } else {
            0.
        };
        ui.add_space(if phone { 14. - 9. * shrink } else { 20. });
        let h = if phone { 44. - 6. * shrink } else { 49. };
        let (row, _) = ui.allocate_exact_size(Vec2::new(ui.available_width(), h), Sense::hover());
        let mut trailing = 0.;
        ui.scope_builder(
            egui::UiBuilder::new()
                .max_rect(row)
                .layout(egui::Layout::right_to_left(egui::Align::Center)),
            |ui| {
                ui.spacing_mut().item_spacing.x = if phone { 4. } else { 8. };
                if !phone {
                    if compact {
                        if icon_button(ui, Glyph::Import, "导入文件夹", 38.).1 {
                            self.settings.import_open = true;
                        }
                    } else {
                        let import = egui::Button::new(
                            egui::RichText::new("＋  导入文件夹")
                                .color(Color32::WHITE)
                                .size(14.),
                        )
                        .fill(BLUE)
                        .stroke(egui::Stroke::NONE)
                        .corner_radius(20)
                        .min_size(Vec2::new(114., 38.));
                        if ui
                            .add(import)
                            .on_hover_cursor(egui::CursorIcon::PointingHand)
                            .clicked()
                        {
                            self.settings.import_open = true;
                        }
                    }
                }
                if self.browse.photos()
                    || self.browse.page == Page::Tags
                    || self.browse.page == Page::Folders
                {
                    let control_size = if phone { 44. } else { 38. };
                    let (response, options) =
                        icon_button(ui, Glyph::More, "浏览选项", control_size);
                    let menu = ui.make_persistent_id("album-options");
                    if options {
                        ui.data_mut(|d| d.insert_temp(egui::Id::new("album-show-density"), false));
                        ui.memory_mut(|m| m.toggle_popup(menu));
                    }
                    egui::popup_below_widget(
                        ui,
                        menu,
                        &response,
                        egui::PopupCloseBehavior::CloseOnClickOutside,
                        |ui| {
                            ui.set_width(if phone { 202. } else { 194. });
                            egui::ScrollArea::vertical()
                                .max_height((ui.ctx().screen_rect().height() * 0.65).max(115.))
                                .show(ui, |ui| self.browse_menu(ui));
                        },
                    );
                    if !self.browse.selecting
                        && icon_button(ui, Glyph::Search, "搜索当前页", control_size).1
                    {
                        self.album.search_open = !self.album.search_open;
                        self.album.focus_search = self.album.search_open;
                    }
                    if self.browse.photos() && self.browse.filter.include.len() == 1 {
                        let (key, _) = self.browse.filter.include[0].clone();
                        let saved = self.settings.bookmarks.contains(&key);
                        let (_, activated) = icon_button(
                            ui,
                            if saved {
                                Glyph::StarFilled
                            } else {
                                Glyph::Star
                            },
                            if saved {
                                "取消收藏标签"
                            } else {
                                "收藏标签"
                            },
                            control_size,
                        );
                        if activated {
                            if let Some(tag) = self.tag_cards.get(&key).cloned() {
                                self.action("bookmark", vec![tag], key, !saved, false);
                            }
                        }
                    }
                }
                trailing = row.right() - ui.cursor().right();
            },
        );
        let mut title_rect = Rect::from_min_max(
            row.min,
            Pos2::new(
                (row.right() - trailing - 4.).max(row.left() + 1.),
                row.bottom(),
            ),
        );
        if compact && !phone {
            let leading = Rect::from_center_size(
                title_rect.left_center() + Vec2::new(19., 0.),
                Vec2::splat(38.),
            );
            ui.scope_builder(egui::UiBuilder::new().max_rect(leading), |ui| {
                let (response, clicked) = icon_button(ui, Glyph::Sidebar, "导航", 38.);
                let menu = ui.make_persistent_id("compact-nav");
                if clicked {
                    ui.memory_mut(|m| m.toggle_popup(menu));
                }
                egui::popup_below_widget(
                    ui,
                    menu,
                    &response,
                    egui::PopupCloseBehavior::CloseOnClickOutside,
                    |ui| {
                        ui.set_width(165.);
                        for p in DESKTOP {
                            if self.nav_item(ui, p, false) {
                                ui.close_menu();
                                self.root(p);
                            }
                        }
                    },
                );
            });
            title_rect.min.x += 46.;
        }
        if !self.history.is_empty() {
            let back_rect = Rect::from_min_size(
                title_rect.left_center() - Vec2::new(0., 17.5),
                Vec2::splat(35.),
            );
            let back = ui
                .scope_builder(egui::UiBuilder::new().max_rect(back_rect), |ui| {
                    icon_button(ui, Glyph::Back, "返回上一级", 35.)
                })
                .inner;
            title_rect.min.x += 41.;
            if back.1 {
                self.back();
            }
        }
        let title = if self.browse.selecting {
            format!("已选 {} 张", self.browse.selected.len())
        } else {
            self.browse.title()
        };
        #[cfg(target_os = "android")]
        crate::android::describe(ui, title_rect, "album-title", &title);
        let size = if phone { 32. - 10. * shrink } else { 35. };
        let mut title_ui = ui.new_child(
            egui::UiBuilder::new()
                .id_salt("album-page-title")
                .max_rect(title_rect)
                .layout(egui::Layout::left_to_right(egui::Align::Center)),
        );
        title_ui.set_clip_rect(ui.clip_rect().intersect(title_rect));
        title_ui.add(
            egui::Label::new(egui::RichText::new(title).size(size).strong().color(INK))
                .truncate()
                .halign(egui::Align::Min),
        );
        if self.album.search_open
            && matches!(
                self.browse.page,
                Page::Photos | Page::Trash | Page::Favorites | Page::Tags | Page::Folders
            )
        {
            self.search_bar(ui);
        }
        let scope = self.browse.page == Page::Tags
            || self.browse.photos()
                && (!self.browse.filter.folder.is_empty()
                    || !self.browse.filter.include.is_empty()
                    || !self.browse.filter.exclude.is_empty());
        if scope {
            ui.horizontal_wrapped(|ui| {
                let folder = &self.browse.filter.folder;
                let path = self
                    .folder_names
                    .get(folder)
                    .map(String::as_str)
                    .unwrap_or(folder);
                let label = path
                    .rsplit('/')
                    .next()
                    .filter(|p| !p.is_empty())
                    .unwrap_or("全部图片");
                let folder_ctl = ui
                    .add(
                        egui::Button::new(
                            egui::RichText::new(format!("文件夹 · {label}  ▾"))
                                .size(14.)
                                .color(BLUE),
                        )
                        .corner_radius(20)
                        .fill(TINT)
                        .stroke(egui::Stroke::NONE),
                    )
                    .on_hover_text(if path.is_empty() {
                        "全部图片"
                    } else {
                        path
                    });
                if activate(
                    &folder_ctl,
                    "scope-folder",
                    &format!("更改文件夹，{label}"),
                    false,
                ) {
                    self.pick_folder();
                }
                if self.browse.photos() && command(ui, "＋ 加标签") {
                    self.pick_tag(1);
                }
            });
        }
        if self.browse.photos() {
            if !self.browse.filter.include.is_empty() || !self.browse.filter.exclude.is_empty() {
                ui.horizontal_wrapped(|ui| {
                    for (except, tags) in [
                        (false, self.browse.filter.include.clone()),
                        (true, self.browse.filter.exclude.clone()),
                    ] {
                        for (key, label) in tags {
                            let text = if except {
                                format!("排除 {label}  ×")
                            } else {
                                format!("{label}  ×")
                            };
                            if activate(
                                &ui.button(egui::RichText::new(text).color(BLUE)),
                                &format!("remove-{except}-{key}"),
                                &format!("移除条件 {label}"),
                                false,
                            ) {
                                let terms = if except {
                                    &mut self.browse.filter.exclude
                                } else {
                                    &mut self.browse.filter.include
                                };
                                terms.retain(|t| t.0 != key);
                                self.new_results();
                            }
                        }
                    }
                });
            }
            if !phone || scope || !self.browse.filter.search.is_empty() {
                let mode = self.sort_label();
                let count = self.browse.items.len();
                let count = if !self.browse.loaded {
                    "读取中".into()
                } else if self.browse.next.is_empty() {
                    format!("{count} 张照片")
                } else {
                    format!("已载入 {count} 张")
                };
                ui.label(
                    egui::RichText::new(format!("{count}   ·   {mode}"))
                        .size(13.)
                        .color(MUTED),
                );
            }
        } else if self.browse.page == Page::Folders && !self.browse.category.is_empty() {
            ui.label(
                egui::RichText::new(
                    self.folder_names
                        .get(&self.browse.category)
                        .cloned()
                        .unwrap_or_default(),
                )
                .size(13.)
                .color(MUTED),
            );
        } else if self.browse.page == Page::Tags && !self.browse.category.is_empty() {
            ui.label(
                egui::RichText::new(if self.browse.sub.is_empty() {
                    format!("全部分类  /  {}", self.browse.category)
                } else {
                    format!(
                        "全部分类  /  {}  /  {}",
                        self.browse.category, self.browse.sub
                    )
                })
                .size(13.)
                .color(MUTED),
            );
        }
        ui.add_space(if phone { 7. } else { 12. });
    }

    fn search_bar(&mut self, ui: &mut egui::Ui) {
        let hint = match self.browse.page {
            Page::Tags => "搜索标签或别名",
            Page::Folders => "搜索当前文件夹",
            _ => "搜索当前范围的照片",
        };
        ui.horizontal(|ui| {
            #[cfg(target_os = "android")]
            let apply = crate::android::input_focused(
                ui,
                hint,
                &mut self.browse.filter.search,
                std::mem::take(&mut self.album.focus_search),
            );
            #[cfg(not(target_os = "android"))]
            let apply = {
                let edit = ui.add(
                    egui::TextEdit::singleline(&mut self.browse.filter.search)
                        .hint_text(hint)
                        .desired_width((ui.available_width() - 90.).min(320.).max(65.)),
                );
                if self.album.focus_search {
                    edit.request_focus();
                    self.album.focus_search = false;
                }
                edit.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter))
                    || ui.button("搜索").clicked()
            };
            if !self.browse.filter.search.is_empty() && ui.small_button("清除").clicked() {
                self.browse.filter.search.clear();
                if self.browse.page != Page::Folders {
                    self.new_results();
                }
            } else if apply && self.browse.page != Page::Folders {
                self.new_results();
            }
        });
    }

    pub(super) fn pick_folder(&mut self) {
        let mut next = Browse::new(Page::Folders);
        next.pick_mode = 2;
        self.navigate(next);
    }
    fn pick_tag(&mut self, mode: i8) {
        let mut next = Browse::new(Page::Tags);
        next.filter.folder = self.browse.filter.folder.clone();
        next.pick_mode = mode;
        self.navigate(next);
    }
    pub(super) fn new_results(&mut self) {
        self.browse.restore = Some(0.);
        self.browse.scroll = 0.;
        self.browse.visible_anchor = None;
        self.browse.focus.clear();
        self.browse.selected.clear();
        self.browse.selecting = false;
        self.browse.filter.seed.clear();
        self.load(false);
    }
    fn sort_label(&self) -> &'static str {
        match self.browse.filter.order.as_str() {
            "random" => "随机顺序",
            "fit" => "拟合度优先",
            "" if !self.browse.filter.include.is_empty() => "拟合度优先",
            _ => "最新导入",
        }
    }
    fn browse_menu(&mut self, ui: &mut egui::Ui) {
        ui.spacing_mut().item_spacing.y = 2.;
        if self.browse.photos() {
            if menu_command(ui, "选择照片") {
                self.browse.selecting = true;
                self.album.explicit_selection = true;
                ui.memory_mut(|m| m.close_popup());
            }
            if menu_command(ui, "更改文件夹…") {
                ui.memory_mut(|m| m.close_popup());
                self.pick_folder();
                return;
            }
            if menu_command(ui, "添加包含标签…") {
                ui.memory_mut(|m| m.close_popup());
                self.pick_tag(1);
                return;
            }
            if menu_command(ui, "添加排除标签…") {
                ui.memory_mut(|m| m.close_popup());
                self.pick_tag(-1);
                return;
            }
            ui.separator();
            for (key, label) in [
                ("latest", "最新导入"),
                ("fit", "拟合度优先"),
                ("random", "随机顺序"),
            ] {
                if key == "fit" && self.browse.filter.include.is_empty() {
                    continue;
                }
                if option(
                    ui,
                    &format!("sort-{key}"),
                    label,
                    self.sort_label() == label,
                ) {
                    self.browse.filter.order = key.into();
                    self.new_results();
                    ui.memory_mut(|m| m.close_popup());
                }
            }
            let density_id = egui::Id::new("album-show-density");
            let mut show = ui.data(|d| d.get_temp::<bool>(density_id).unwrap_or(false));
            if menu_command(ui, "网格密度") {
                show = !show;
                ui.data_mut(|d| d.insert_temp(density_id, show));
            }
            if show {
                for cols in 2..=6 {
                    let active = if cfg!(target_os = "android") {
                        self.browse.cols
                    } else {
                        self.album.desktop_columns.unwrap_or(self.layout.key.1)
                    };
                    if option(
                        ui,
                        &format!("columns-{cols}"),
                        &format!("{cols} 列"),
                        cols == active,
                    ) {
                        self.browse.place = self.browse.visible_anchor.clone();
                        if cfg!(target_os = "android") {
                            self.browse.cols = cols;
                        } else {
                            self.album.desktop_columns = Some(cols);
                        }
                        ui.memory_mut(|m| m.close_popup());
                    }
                }
                if !cfg!(target_os = "android")
                    && option(
                        ui,
                        "columns-auto",
                        "随窗口调整",
                        self.album.desktop_columns.is_none(),
                    )
                {
                    self.album.desktop_columns = None;
                    ui.memory_mut(|m| m.close_popup());
                }
            }
            ui.separator();
        }
        if cfg!(target_os = "android") {
            for page in [Page::Favorites, Page::Trash] {
                if menu_command(ui, page.title()) {
                    ui.memory_mut(|m| m.close_popup());
                    self.root(page);
                    return;
                }
            }
        }
        if menu_command(ui, "刷新当前页") {
            self.refresh_range();
            ui.memory_mut(|m| m.close_popup());
        }
    }
}
