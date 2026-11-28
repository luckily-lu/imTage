use super::*;
use std::collections::HashSet;

pub(super) struct Settings {
    pub connecting: bool,
    pub discovering: bool,
    pub hosts: Vec<Value>,
    address: String,
    fingerprint: String,
    code: String,
    name: String,
    pub import_open: bool,
    pub import_path: String,
    auto_tag: bool,
    pub pair_info: Value,
    revoke: Option<Value>,
    pub recycle: Option<Value>,
    pub edit_rows: Vec<Value>,
    edit_tag: String,
    pub bookmarks: HashSet<String>,
    pub keep_running: bool,
    pub trash_count: Option<u64>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            connecting: false,
            discovering: false,
            hosts: vec![],
            address: String::new(),
            fingerprint: String::new(),
            code: String::new(),
            name: "Android 手机".into(),
            import_open: false,
            import_path: String::new(),
            auto_tag: true,
            pair_info: Value::Null,
            revoke: None,
            recycle: None,
            edit_rows: vec![],
            edit_tag: String::new(),
            bookmarks: Default::default(),
            keep_running: false,
            trash_count: None,
        }
    }
}
impl Settings {
    pub(super) fn modal_open(&self) -> bool {
        self.recycle.is_some()
            || self.revoke.is_some()
            || self.import_open
            || !self.edit_rows.is_empty()
    }
    pub(super) fn dismiss(&mut self) -> bool {
        if self.recycle.take().is_some() || self.revoke.take().is_some() {
            return true;
        }
        if !self.edit_rows.is_empty() {
            self.edit_rows.clear();
            return true;
        }
        if self.import_open {
            self.import_open = false;
            return true;
        }
        false
    }
}

impl Gallery {
    pub(super) fn connect(&mut self) {
        #[cfg(windows)]
        {
            self.settings.connecting = true;
            self.task(|| Reply::Connect(imtage_client::desktop()));
        }
        #[cfg(target_os = "android")]
        {
            if let Some(record) = self
                .private
                .as_ref()
                .and_then(|p| std::fs::read(p.join("connection.json")).ok())
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            {
                let address = field(&record, &["url"]);
                let pin = field(&record, &["fingerprint"]);
                let token = field(&record, &["token"]);
                if !token.is_empty() && address.starts_with("https://") {
                    self.settings.connecting = true;
                    self.task(move || Reply::Connect(Client::new(&address, &token, &pin)));
                    return;
                }
            }
            self.discover();
        }
    }
    fn discover(&mut self) {
        if !self.settings.discovering {
            self.settings.discovering = true;
            self.message.clear();
            self.task(|| Reply::Discover(Client::discover()));
        }
    }
    pub(super) fn persist(&self, c: &Client) {
        if let Some(p) = &self.private {
            let record = json!({"url":c.url,"fingerprint":c.fingerprint,"token":c.token});
            let _ = std::fs::create_dir_all(p);
            let stage = p.join("connection.new");
            if std::fs::write(&stage, record.to_string()).is_ok() {
                let _ = std::fs::rename(stage, p.join("connection.json"));
            }
        }
    }
    pub(super) fn onboarding(&mut self, ctx: &Context) {
        egui::CentralPanel::default().show(ctx, |ui| {
            egui::ScrollArea::vertical().show(ui, |ui| {
                ui.add_space(32.);
                ui.heading(if cfg!(windows) {
                    "打开本机相册"
                } else {
                    "连接 Windows 主机"
                });
                ui.add_space(12.);
                if !self.message.is_empty() {
                    ui.label(&self.message);
                }
                if self.settings.connecting {
                    ui.spinner();
                    ui.label("正在连接图库…");
                    return;
                }
                if cfg!(windows) {
                    if ui.button("重新连接本机图库").clicked() {
                        self.connect();
                    }
                    return;
                }
                ui.label("在 Windows 的「主机与设备」开启局域网访问，两台设备连接同一网络。");
                let discover = ui.add_enabled(
                    !self.settings.discovering,
                    egui::Button::new(if self.settings.discovering {
                        "正在发现…"
                    } else {
                        "发现同一网络的主机"
                    }),
                );
                if activate(&discover, "discover-host", "发现同一网络的主机", false) {
                    self.discover();
                }
                for h in self.settings.hosts.clone() {
                    let url = field(&h, &["url"]);
                    let row = ui.selectable_label(
                        self.settings.address == url,
                        format!("{}  {url}", field(&h, &["name"])),
                    );
                    if activate(
                        &row,
                        &format!("host-{url}"),
                        &field(&h, &["name"]),
                        self.settings.address == url,
                    ) {
                        self.settings.address = url;
                        self.settings.fingerprint = field(&h, &["fingerprint"]);
                    }
                }
                ui.separator();
                input(ui, "主机地址", &mut self.settings.address);
                input(
                    ui,
                    "证书指纹（与 Windows 核对）",
                    &mut self.settings.fingerprint,
                );
                input(ui, "一次性配对码", &mut self.settings.code);
                input(ui, "设备名称", &mut self.settings.name);
                if activate(
                    &ui.button("配对并打开相册"),
                    "pair-host",
                    "配对并打开相册",
                    false,
                ) {
                    let (mut url, pin, code, name) = (
                        self.settings.address.trim().to_owned(),
                        self.settings.fingerprint.trim().to_owned(),
                        self.settings.code.trim().to_owned(),
                        self.settings.name.trim().to_owned(),
                    );
                    if !url.contains("://") {
                        url = format!("https://{url}");
                    }
                    self.settings.connecting = true;
                    self.task(move || Reply::Connect(Client::pair(&url, &pin, &code, &name)));
                }
            });
        });
    }
    fn admin(&mut self, key: &'static str, body: Value) {
        if self.busy {
            return;
        }
        if let Some(c) = self.client.clone() {
            self.busy = true;
            self.task(move || Reply::Admin(key.into(), c.post(&format!("/v1/admin/{key}"), body)));
        }
    }
    pub(super) fn manage(&mut self, ui: &mut egui::Ui) {
        let data = self.browse.data.clone();
        if data.is_null() {
            if self.loading {
                ui.spinner();
            }
            return;
        }
        egui::ScrollArea::vertical()
            .id_salt(("host-management", self.browse.page.title()))
            .show(ui, |ui| {
                ui.add_space(6.);
                if self.browse.page == Page::Tasks {
                    section(ui, "导入来源", |ui| {
                        let sources = list(&data, "sources");
                        if sources.is_empty() {
                            ui.label("选择图片文件夹后，可在这里查看处理进度。");
                        }
                        for source in sources {
                            ui.horizontal_wrapped(|ui| {
                                ui.label(field(&source, &["path"]));
                                if ui.button("设置并重新扫描").clicked() {
                                    self.settings.import_path = field(&source, &["path"]);
                                    self.settings.auto_tag =
                                        source["autoTag"].as_bool().unwrap_or(true);
                                    self.settings.import_open = true;
                                }
                            });
                        }
                    });
                    section(ui, "最近任务", |ui| {
                        let tasks = list(&data, "items");
                        if tasks.is_empty() {
                            ui.weak("尚无导入任务");
                        }
                        for task in tasks {
                            let state = match task["state"].as_str().unwrap_or("") {
                                "queued" => "等待",
                                "running" => "处理中",
                                "completed" => "已完成",
                                "partial" => "部分完成",
                                "interrupted" => "已中断",
                                _ => "失败",
                            };
                            ui.strong(format!("{} · {state}", field(&task, &["path"])));
                            ui.horizontal_wrapped(|ui| {
                                for (k, l) in [
                                    ("scanned", "扫描"),
                                    ("imported", "新增"),
                                    ("thumbs", "缩略图"),
                                    ("tags", "打标"),
                                    ("skipped", "跳过"),
                                    ("failed", "失败"),
                                ] {
                                    ui.label(format!("{l} {}", field(&task, &[k])));
                                }
                            });
                            let err = field(&task, &["error"]);
                            if !err.is_empty() {
                                ui.label(err);
                            }
                            ui.separator();
                        }
                    });
                    return;
                }
                section(ui, "本机相册", |ui| {
                    ui.horizontal_wrapped(|ui| {
                        for (field_name, label) in [
                            ("photoCount", "张照片"),
                            ("sourceCount", "个来源"),
                            ("trashCount", "张已回收"),
                        ] {
                            ui.horizontal(|ui| {
                                ui.label(
                                    egui::RichText::new(field(&data, &[field_name]))
                                        .strong()
                                        .size(24.),
                                );
                                ui.weak(label);
                            });
                            ui.add_space(10.);
                        }
                    });
                });
                section(ui, "手机共享", |ui| {
                    let mut sharing = data["sharing"].as_bool().unwrap_or(false);
                    if ui.checkbox(&mut sharing, "允许局域网访问").changed() {
                        self.settings.pair_info = Value::Null;
                        self.admin("settings", json!({"sharing":sharing}));
                    }
                    let mut keep = data["keepRunning"].as_bool().unwrap_or(false);
                    if ui.checkbox(&mut keep, "关闭窗口后继续供手机浏览").changed() {
                        self.admin("settings", json!({"keepRunning":keep}));
                    }
                    if sharing {
                        for url in list(&data, "addresses") {
                            if let Some(url) = url.as_str() {
                                ui.label(url);
                            }
                        }
                        ui.label(format!("SHA-256  {}", field(&data, &["fingerprint"])));
                        if ui.button("生成一次性配对码").clicked() {
                            self.admin("pair-code", json!({}));
                        }
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as u64;
                        if let Some(end) = self.settings.pair_info["expiresAt"]
                            .as_u64()
                            .filter(|e| *e > now)
                        {
                            ui.heading(field(&self.settings.pair_info, &["code"]));
                            ui.label(format!("{} 秒后失效", (end - now).div_ceil(1000)));
                            ui.ctx().request_repaint_after(Duration::from_secs(1));
                        }
                    }
                });
                section(ui, "已授权设备", |ui| {
                    let devices = list(&data, "devices");
                    if devices.is_empty() {
                        ui.weak("尚无已配对的设备");
                    }
                    for d in devices {
                        ui.horizontal(|ui| {
                            ui.label(field(&d, &["name"]));
                            if ui.button("撤销授权…").clicked() {
                                self.settings.revoke = Some(d);
                            }
                        });
                    }
                });
                section(ui, "存储与自动打标", |ui| {
                    ui.label(field(&data, &["dataDir"]));
                    ui.label(format!(
                        "缩略图占用　{:.1} MiB",
                        data["packBytes"].as_f64().unwrap_or(0.) / 1048576.
                    ));
                    ui.label(if data["clReady"] == true {
                        "CL Tagger v2 · 资源就绪"
                    } else {
                        "CL Tagger v2 · 模型或运行时缺失"
                    });
                });
            });
    }
    pub(super) fn dialogs(&mut self, ctx: &Context) {
        if self.settings.import_open {
            let dialog = modal(ctx, "import-folder", "导入图片文件夹", |ui| {
                ui.label("包含子文件夹中的 PNG 和 JPEG 图片。");
                input(ui, "文件夹路径", &mut self.settings.import_path);
                #[cfg(windows)]
                if ui.button("浏览…").clicked() {
                    self.task(|| Reply::Picked(rfd::FileDialog::new().pick_folder()));
                }
                ui.checkbox(&mut self.settings.auto_tag, "自动打标签（CL Tagger v2）");
                ui.add_space(6.);
                ui.horizontal(|ui| {
                if ui.add_enabled(!self.settings.import_path.trim().is_empty() && !self.busy,egui::Button::new("开始导入")).clicked(){
                    self.admin("import",json!({"path":self.settings.import_path.trim(),"autoTag":self.settings.auto_tag}));
                    self.settings.import_open=false;self.root(Page::Tasks);
                }
                if ui.button("取消").clicked() { self.settings.import_open = false; }
                });
            });
            if dialog.should_close() {
                self.settings.import_open = false;
            }
        }
        if let Some(d) = self.settings.revoke.clone() {
            let dialog = modal(ctx, "revoke-device", "撤销设备授权", |ui| {
                ui.label(format!(
                    "撤销「{}」后，该设备需要重新配对。",
                    field(&d, &["name"])
                ));
                ui.horizontal(|ui| {
                    if ui.button("取消").clicked() {
                        self.settings.revoke = None;
                    }
                    if ui.button("撤销授权").clicked() {
                        self.settings.revoke = None;
                        self.admin("revoke", json!({"id":id(&d)}));
                    }
                });
            });
            if dialog.should_close() {
                self.settings.revoke = None;
            }
        }
        if let Some(row) = self.settings.recycle.clone() {
            let dialog = modal(
                ctx,
                "recycle-original",
                "移至 Windows 系统回收站",
                |ui| {
                    ui.label(format!(
                        "将移动源文件「{}」，并从图库移除该记录。",
                        field(&row, &["name"])
                    ));
                    ui.horizontal(|ui| {
                        if ui.button("取消").clicked() {
                            self.settings.recycle = None;
                        }
                        if ui.button("确认移动原文件").clicked() {
                            self.settings.recycle = None;
                            self.action("system_recycle", vec![row], String::new(), true, true);
                        }
                    });
                },
            );
            if dialog.should_close() {
                self.settings.recycle = None;
            }
        }
        if !self.settings.edit_rows.is_empty() {
            let dialog = modal(ctx, "edit-tags", "整理人工标签", |ui| {
                ui.label(format!("已选 {} 张", self.settings.edit_rows.len()));
                input(ui, "标签原名", &mut self.settings.edit_tag);
                ui.horizontal_wrapped(|ui| {
                    for (op, label) in [
                        ("tag_add", "添加"),
                        ("tag_block", "屏蔽"),
                        ("tag_clear", "撤销人工修改"),
                    ] {
                        if ui
                            .add_enabled(
                                !self.settings.edit_tag.trim().is_empty() && !self.busy,
                                egui::Button::new(label),
                            )
                            .clicked()
                        {
                            let rows = std::mem::take(&mut self.settings.edit_rows);
                            self.action(
                                op,
                                rows,
                                self.settings.edit_tag.trim().to_owned(),
                                true,
                                false,
                            );
                        }
                    }
                    if activate(&ui.button("取消"), "cancel-tag-edit", "取消", false) {
                        self.settings.edit_rows.clear();
                    }
                });
            });
            if dialog.should_close() {
                self.settings.edit_rows.clear();
            }
        }
    }
}

fn section(ui: &mut egui::Ui, title: &str, body: impl FnOnce(&mut egui::Ui)) {
    let width = ui.available_width();
    egui::Frame::new()
        .fill(Color32::WHITE)
        .stroke(egui::Stroke::new(1.0_f32, Color32::from_rgb(218, 224, 226)))
        .corner_radius(12)
        .inner_margin(egui::Margin::same(16))
        .show(ui, |ui| {
            ui.set_width((width - 34.).max(1.));
            ui.label(egui::RichText::new(title).size(18.).strong());
            ui.add_space(5.);
            body(ui);
        });
    ui.add_space(8.);
}

fn modal(
    ctx: &Context,
    id: &str,
    title: &str,
    body: impl FnOnce(&mut egui::Ui),
) -> egui::ModalResponse<()> {
    egui::Modal::new(egui::Id::new(id)).show(ctx, |ui| {
        ui.set_width((ctx.available_rect().width() - 64.).clamp(120., 410.));
        ui.label(egui::RichText::new(title).size(21.).strong());
        ui.add_space(5.);
        egui::ScrollArea::vertical()
            .max_height((ctx.available_rect().height() - 110.).max(120.))
            .show(ui, body);
    })
}

pub(super) fn input(ui: &mut egui::Ui, label: &str, value: &mut String) -> bool {
    #[cfg(target_os = "android")]
    {
        return crate::android::input(ui, label, value);
    }
    #[cfg(not(target_os = "android"))]
    {
        ui.label(label);
        ui.add(egui::TextEdit::singleline(value).desired_width(ui.available_width().min(380.)))
            .changed()
    }
}
