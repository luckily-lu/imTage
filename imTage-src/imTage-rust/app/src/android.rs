use super::*;
use jni::{
    jni_sig, jni_str,
    objects::{JClass, JObject, JString},
    Env, EnvUnowned, JValue, JavaVM,
};
use std::{
    cell::RefCell,
    collections::HashSet,
    sync::{LazyLock, Mutex},
};
use winit::platform::android::activity::AndroidApp;

thread_local! { static ACTIVITY: RefCell<Option<AndroidApp>> = const { RefCell::new(None) }; }

#[derive(Default)]
struct Bridge {
    ctx: Option<Context>,
    background: bool,
    trim: bool,
    back: bool,
    progress: Option<f32>,
    right: bool,
    cancel_preview: bool,
    preview_applied: bool,
    resume: bool,
    pause_at: Option<Instant>,
    paused_for: Duration,
    insets: [i32; 4],
    scale: f32,
    reduced: bool,
    accessibility: bool,
    activated: Option<String>,
    frame_action: Option<String>,
    focus: Option<String>,
    nodes: Vec<(egui::LayerId, egui::Rect, Value)>,
    previous_nodes: Vec<Value>,
    editing: Option<Editor>,
    fields: HashSet<String>,
    updates: HashMap<String, String>,
    restore: String,
    snapshot: String,
}
struct Editor {
    key: String,
    bounds: [i32; 4],
    text: String,
}
static BRIDGE: LazyLock<Mutex<Bridge>> = LazyLock::new(Default::default);

fn repaint(b: &Bridge) {
    if let Some(ctx) = &b.ctx {
        ctx.request_repaint();
    }
}
pub(super) fn bind(app: Option<AndroidApp>) {
    ACTIVITY.with(|a| *a.borrow_mut() = app);
}
fn with_activity(f: impl FnOnce(&mut Env<'_>, &JObject<'_>) -> jni::errors::Result<()>) {
    ACTIVITY.with(|slot| {
        let slot = slot.borrow();
        let Some(app) = slot.as_ref() else { return };
        // AndroidApp holds the VM and Activity global reference throughout this JNI scope.
        let vm = unsafe { JavaVM::from_raw(app.vm_as_ptr().cast()) };
        let raw = app.activity_as_ptr() as jni::sys::jobject;
        let _ = vm.attach_current_thread(|env| -> jni::errors::Result<()> {
            let activity = unsafe { env.as_cast_raw::<JObject>(&raw)? };
            f(env, &activity)
        });
    });
}
fn bounds(rect: egui::Rect, p: f32) -> [i32; 4] {
    let min = rect.min * p;
    let max = rect.max * p;
    let (x, y) = (min.x.round() as i32, min.y.round() as i32);
    [
        x,
        y,
        (max.x.round() as i32 - x).max(1),
        (max.y.round() as i32 - y).max(1),
    ]
}
pub(super) fn reduced_motion() -> bool {
    BRIDGE.lock().unwrap().reduced
}
pub(super) fn font_scale() -> f32 {
    let scale = BRIDGE.lock().unwrap().scale;
    if scale > 0. {
        scale
    } else {
        1.
    }
}
pub(super) fn back_progress() -> Option<f32> {
    BRIDGE.lock().unwrap().progress
}
pub(super) fn back_from_right() -> bool {
    BRIDGE.lock().unwrap().right
}
fn node(
    ctx: &Context,
    layer: egui::LayerId,
    rect: egui::Rect,
    key: &str,
    label: &str,
    selected: bool,
    clickable: bool,
) -> bool {
    let mut b = BRIDGE.lock().unwrap();
    if !b.accessibility || !rect.is_positive() {
        return false;
    }
    let [x, y, w, h] = bounds(rect, ctx.pixels_per_point());
    b.nodes.push((
        layer,
        rect,
        json!([key, label, selected, clickable, x, y, w, h]),
    ));
    let activated = clickable && b.frame_action.as_deref() == Some(key);
    if activated {
        b.frame_action = None
    }
    activated
}
pub(super) fn accessible(
    response: &egui::Response,
    key: &str,
    label: &str,
    selected: bool,
) -> bool {
    node(
        &response.ctx,
        response.layer_id,
        response.interact_rect,
        key,
        label,
        selected,
        response.enabled(),
    ) || response.clicked()
}
pub(super) fn describe(ui: &egui::Ui, rect: egui::Rect, key: &str, label: &str) {
    node(
        ui.ctx(),
        ui.layer_id(),
        rect.intersect(ui.clip_rect()),
        key,
        label,
        false,
        false,
    );
}
pub(super) fn focus(key: &str) {
    let mut b = BRIDGE.lock().unwrap();
    if b.accessibility {
        b.focus = Some(key.into());
        repaint(&b);
    }
}

pub(super) fn input(ui: &mut egui::Ui, label: &str, value: &mut String) -> bool {
    input_focused(ui, label, value, false)
}
pub(super) fn input_focused(
    ui: &mut egui::Ui,
    label: &str,
    value: &mut String,
    request_focus: bool,
) -> bool {
    let key = format!("editor-{}", ui.make_persistent_id(label).value());
    let mut changed = false;
    {
        let mut b = BRIDGE.lock().unwrap();
        if let Some(new_value) = b.updates.remove(&key) {
            changed = *value != new_value;
            *value = new_value;
            if let Some(editor) = b.editing.as_mut().filter(|e| e.key == key) {
                editor.text.clone_from(value);
            }
        }
    }
    let caption = if value.is_empty() {
        label
    } else {
        value.as_str()
    };
    let width = ui.available_width().clamp(100., 280.);
    let height = ui.spacing().interact_size.y.max(48.);
    let r = ui.add_sized([width, height], egui::Button::new(caption).truncate());
    // The geometry is the clipped, currently visible field, in physical window pixels.
    let rect = r.interact_rect;
    if !rect.is_positive() {
        return changed;
    }
    let box_px = bounds(rect, ui.ctx().pixels_per_point());
    let [x, y, w, h] = box_px;
    let clicked = accessible(&r, &key, &format!("{label}，编辑框"), false);
    let mut b = BRIDGE.lock().unwrap();
    b.fields.insert(key.clone());
    if (clicked || request_focus) && !b.editing.as_ref().is_some_and(|e| e.key == key) {
        b.editing = Some(Editor {
            key: key.clone(),
            bounds: box_px,
            text: value.clone(),
        });
        drop(b);
        with_activity(|env, activity| {
            let k = env.new_string(&key)?;
            let l = env.new_string(label)?;
            let v = env.new_string(value.as_str())?;
            env.call_method(
                activity,
                jni_str!("showEditor"),
                jni_sig!("(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;IIII)V"),
                &[
                    JValue::Object(&k),
                    JValue::Object(&l),
                    JValue::Object(&v),
                    JValue::Int(x),
                    JValue::Int(y),
                    JValue::Int(w),
                    JValue::Int(h),
                ],
            )?;
            Ok(())
        });
    } else if let Some(editor) = b.editing.as_mut().filter(|e| e.key == key) {
        let moved = editor.bounds != box_px;
        let previous = if editor.text != *value {
            Some(std::mem::replace(&mut editor.text, value.clone()))
        } else {
            None
        };
        if moved || previous.is_some() {
            editor.bounds = box_px;
            drop(b);
            with_activity(|env, activity| {
                let k = env.new_string(&key)?;
                if moved {
                    env.call_method(
                        activity,
                        jni_str!("moveEditor"),
                        jni_sig!("(Ljava/lang/String;IIII)V"),
                        &[
                            JValue::Object(&k),
                            JValue::Int(x),
                            JValue::Int(y),
                            JValue::Int(w),
                            JValue::Int(h),
                        ],
                    )?;
                }
                if let Some(previous) = previous {
                    let old = env.new_string(previous)?;
                    let new = env.new_string(value.as_str())?;
                    env.call_method(
                        activity,
                        jni_str!("replaceEditorText"),
                        jni_sig!("(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V"),
                        &[
                            JValue::Object(&k),
                            JValue::Object(&old),
                            JValue::Object(&new),
                        ],
                    )?;
                }
                Ok(())
            });
        }
    }
    changed
}
pub(super) fn finish_frame(ctx: &Context) {
    let (hide, frame) = {
        let mut b = BRIDGE.lock().unwrap();
        let fields = std::mem::take(&mut b.fields);
        b.updates.retain(|k, _| fields.contains(k));
        let hide = if b.editing.as_ref().is_some_and(|e| !fields.contains(&e.key)) {
            b.editing.take().map(|e| e.key)
        } else {
            None
        };
        let nodes = std::mem::take(&mut b.nodes)
            .into_iter()
            .filter(|(layer, rect, _)| {
                ctx.layer_id_at(rect.center())
                    .is_none_or(|top| top == *layer)
            })
            .map(|(_, _, value)| value)
            .collect::<Vec<_>>();
        let focus = b
            .focus
            .as_ref()
            .filter(|k| nodes.iter().any(|n| n[0].as_str() == Some(k.as_str())))
            .cloned();
        let frame = if nodes != b.previous_nodes || focus.is_some() {
            let data = serde_json::to_string(&nodes).unwrap_or_default();
            b.previous_nodes = nodes;
            if focus.is_some() {
                b.focus = None;
            }
            Some((data, focus.unwrap_or_default()))
        } else {
            None
        };
        (hide, frame)
    };
    if let Some(key) = hide {
        with_activity(|env, activity| {
            let k = env.new_string(&key)?;
            env.call_method(
                activity,
                jni_str!("hideEditor"),
                jni_sig!("(Ljava/lang/String;)V"),
                &[JValue::Object(&k)],
            )?;
            Ok(())
        });
    }
    if let Some((nodes, focus)) = frame {
        with_activity(|env, activity| {
            let n = env.new_string(nodes)?;
            let f = env.new_string(focus)?;
            env.call_method(
                activity,
                jni_str!("accessibilityFrame"),
                jni_sig!("(Ljava/lang/String;Ljava/lang/String;)V"),
                &[JValue::Object(&n), JValue::Object(&f)],
            )?;
            Ok(())
        });
    }
}
#[no_mangle]
pub extern "system" fn Java_org_imtage_gallery_GalleryActivity_nativeStart(
    mut env: EnvUnowned<'_>,
    _: JClass<'_>,
    state: JString<'_>,
) {
    env.with_env(|_| -> jni::errors::Result<()> {
        *BRIDGE.lock().unwrap() = Bridge {
            restore: state.to_string(),
            ..Default::default()
        };
        Ok(())
    })
    .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}
#[no_mangle]
pub extern "system" fn Java_org_imtage_gallery_GalleryActivity_nativeSnapshot<'a>(
    mut env: EnvUnowned<'a>,
    _: JClass<'a>,
) -> JString<'a> {
    env.with_env(|e| {
        let b = BRIDGE.lock().unwrap();
        e.new_string(if b.snapshot.is_empty() {
            &b.restore
        } else {
            &b.snapshot
        })
    })
    .resolve::<jni::errors::ThrowRuntimeExAndDefault>()
}
#[no_mangle]
pub extern "system" fn Java_org_imtage_gallery_GalleryActivity_nativeText(
    mut env: EnvUnowned<'_>,
    _: JClass<'_>,
    key: JString<'_>,
    value: JString<'_>,
    ended: jni::sys::jboolean,
) {
    env.with_env(|_| -> jni::errors::Result<()> {
        let key = key.to_string();
        let mut b = BRIDGE.lock().unwrap();
        if b.editing.as_ref().is_some_and(|e| e.key == key) {
            b.updates.insert(key, value.to_string());
            if ended {
                b.editing = None;
            }
            repaint(&b);
        }
        Ok(())
    })
    .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}
#[no_mangle]
pub extern "system" fn Java_org_imtage_gallery_GalleryActivity_nativeActivate(
    mut env: EnvUnowned<'_>,
    _: JClass<'_>,
    key: JString<'_>,
) {
    env.with_env(|_| -> jni::errors::Result<()> {
        let mut b = BRIDGE.lock().unwrap();
        b.activated = Some(key.to_string());
        repaint(&b);
        Ok(())
    })
    .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}
#[no_mangle]
pub extern "system" fn Java_org_imtage_gallery_GalleryActivity_nativePreferences(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    scale: f32,
    reduced: jni::sys::jboolean,
    access: jni::sys::jboolean,
) {
    let mut b = BRIDGE.lock().unwrap();
    b.scale = scale;
    b.reduced = reduced;
    b.accessibility = access;
    repaint(&b);
}
#[no_mangle]
pub extern "system" fn Java_org_imtage_gallery_GalleryActivity_nativeBack(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    progress: f32,
    right: jni::sys::jboolean,
    cancelled: jni::sys::jboolean,
) {
    let mut b = BRIDGE.lock().unwrap();
    b.progress = (!cancelled).then_some(progress.clamp(0., 1.));
    b.right = right;
    b.cancel_preview |= cancelled;
    repaint(&b);
}
#[no_mangle]
pub extern "system" fn Java_org_imtage_gallery_GalleryActivity_nativeEvent(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    event: i32,
) {
    let mut b = BRIDGE.lock().unwrap();
    match event {
        1 => {
            b.background = true;
            b.pause_at.get_or_insert_with(Instant::now);
            b.trim = true;
            b.progress = None;
            b.cancel_preview = true;
        }
        2 => {
            b.resume = b.background;
            if let Some(start) = b.pause_at.take() {
                b.paused_for += start.elapsed();
            }
            b.background = false;
        }
        3 => b.trim = true,
        4 => {
            b.back = true;
            b.progress = None;
        }
        _ => return,
    };
    repaint(&b);
}
#[no_mangle]
pub extern "system" fn Java_org_imtage_gallery_GalleryActivity_nativeInsets(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    l: i32,
    t: i32,
    r: i32,
    bottom: i32,
) {
    let mut b = BRIDGE.lock().unwrap();
    let insets = [l, t, r, bottom];
    if b.insets != insets {
        b.insets = insets;
        repaint(&b);
    }
}

impl Gallery {
    pub(super) fn mobile_frame(&mut self, ctx: &Context) -> bool {
        let (background, trim, back, resume, paused_for, insets, progress, cancel, applied) = {
            let mut b = BRIDGE.lock().unwrap();
            b.ctx = Some(ctx.clone());
            b.frame_action = b.activated.take();
            (
                b.background,
                std::mem::take(&mut b.trim),
                std::mem::take(&mut b.back),
                std::mem::take(&mut b.resume),
                std::mem::take(&mut b.paused_for),
                b.insets,
                b.progress,
                std::mem::take(&mut b.cancel_preview),
                b.preview_applied,
            )
        };
        if background || trim {
            self.media = None;
        }
        let now = ctx.input(|i| i.time);
        if resume {
            if let Some(r) = self.reader.as_mut() {
                r.openness.at += paused_for.as_secs_f64();
                if let Some((motion, _)) = &mut r.page_motion {
                    motion.at += paused_for.as_secs_f64();
                } else {
                    r.page_offset = 0.;
                }
                r.drag = Vec2::ZERO;
                r.gesture = Gesture::Undecided;
                r.panned_touch = false;
            }
            self.drag_select = None;
        }
        if cancel && applied {
            if let Some(r) = self.reader.as_mut() {
                r.cancel_back(now);
            }
            BRIDGE.lock().unwrap().preview_applied = false;
        }
        if background {
            return false;
        }
        let scale = font_scale();
        if (ctx.zoom_factor() - scale).abs() > 0.001 {
            ctx.set_zoom_factor(scale);
        }
        if self.media.is_none() {
            if let Some(c) = self.client.clone() {
                self.media = Some(Media::new(c, ctx.clone()));
            }
        }
        let popup = ctx.memory(|m| m.any_popup_open());
        if let (Some(progress), Some(r)) = (progress, self.reader.as_mut()) {
            if !reduced_motion()
                && !popup
                && self.settings.edit_rows.is_empty()
                && !r.drawer
                && !r.info
                && r.scale == 1.
                && r.closing.is_none()
            {
                let same_entry = self
                    .browse
                    .items
                    .get(r.index)
                    .is_some_and(|v| id(v) == self.browse.focus);
                r.preview_back(now, progress, same_entry);
                BRIDGE.lock().unwrap().preview_applied = true;
            }
        }
        if back {
            BRIDGE.lock().unwrap().preview_applied = false;
            if popup {
                ctx.memory_mut(|m| m.close_popup());
            } else if !self.settings.dismiss() {
                if self.reader.is_none()
                    && self.history.is_empty()
                    && self.active_root == Page::Photos
                    && self.browse.page == Page::Photos
                    && !self.browse.selecting
                {
                    ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                } else {
                    self.back();
                }
            }
        }
        if resume {
            self.poll = Instant::now()
                .checked_sub(Duration::from_secs(20))
                .unwrap_or_else(Instant::now);
        }
        let p = ctx.pixels_per_point();
        if insets[1] > 0 {
            egui::TopBottomPanel::top("safe-top")
                .exact_height(insets[1] as f32 / p)
                .show_separator_line(false)
                .show(ctx, |_| {});
        }
        if insets[3] > 0 {
            egui::TopBottomPanel::bottom("safe-bottom")
                .exact_height(insets[3] as f32 / p)
                .show_separator_line(false)
                .show(ctx, |_| {});
        }
        if insets[0] > 0 {
            egui::SidePanel::left("safe-left")
                .exact_width(insets[0] as f32 / p)
                .show_separator_line(false)
                .show(ctx, |_| {});
        }
        if insets[2] > 0 {
            egui::SidePanel::right("safe-right")
                .exact_width(insets[2] as f32 / p)
                .show_separator_line(false)
                .show(ctx, |_| {});
        }
        true
    }
    pub(super) fn snapshot(&self) {
        fn snap(b: &Browse, r: Option<&Reader>) -> Value {
            let reader = r.and_then(|r| Some(json!({
                "id":id(b.items.get(r.index)?), "tools":r.tools, "info":r.info, "drawer":r.drawer,
                "scale":r.scale, "pan":[r.pan.x,r.pan.y], "fitWidth":r.fit_width, "search":r.search,
                "tagScroll":r.tag_scroll, "tagFocus":r.tag_focus
            })));
            json!({
                "page":b.page, "filter":b.filter, "category":b.category, "sub":b.sub,
                "branch":b.branch_name, "all":b.bookmark_all, "mode":b.pick_mode, "focus":b.focus,
                "anchor":b.resume_anchor.as_ref().or(b.visible_anchor.as_ref()), "scroll":b.scroll,
                "reader":reader.unwrap_or_else(|| b.resume_reader.clone())
            })
        }
        let mut frames = self
            .history
            .iter()
            .rev()
            .take(20)
            .rev()
            .map(|(b, r)| snap(b, r.as_ref()))
            .collect::<Vec<_>>();
        frames.push(snap(&self.browse, self.reader.as_ref()));
        BRIDGE.lock().unwrap().snapshot =
            json!({"activeRoot":self.active_root, "frames":frames}).to_string();
    }
    pub(super) fn resume_navigation(&mut self) {
        let text = std::mem::take(&mut BRIDGE.lock().unwrap().restore);
        let Ok(mut state) = serde_json::from_str::<Value>(&text) else {
            return;
        };
        let active_root: Option<Page> = serde_json::from_value(state["activeRoot"].clone()).ok();
        // Older activities saved the array directly.
        let frames = if state.is_array() {
            state
        } else {
            state["frames"].take()
        };
        let Value::Array(frames) = frames else { return };
        let mut frames = frames
            .into_iter()
            .filter_map(|s| {
                let mut b = Browse::new(serde_json::from_value(s["page"].clone()).ok()?);
                b.filter = serde_json::from_value(s["filter"].clone()).unwrap_or_default();
                b.category = field(&s, &["category"]);
                b.sub = field(&s, &["sub"]);
                b.branch_name = field(&s, &["branch"]);
                b.bookmark_all = s["all"].as_bool().unwrap_or(false);
                b.pick_mode = s["mode"].as_i64().unwrap_or_default() as i8;
                b.focus = field(&s, &["focus"]);
                b.scroll = s["scroll"].as_f64().unwrap_or(0.) as f32;
                b.restore = Some(b.scroll);
                b.visible_anchor = serde_json::from_value(s["anchor"].clone()).unwrap_or_default();
                b.resume_anchor = b.visible_anchor.clone();
                b.resume_reader = s["reader"].clone();
                Some((b, None))
            })
            .collect::<Vec<_>>();
        if let Some((b, _)) = frames.pop() {
            self.active_root = active_root
                .unwrap_or_else(|| frames.first().map_or(b.page, |(first, _)| first.page));
            self.browse = b;
            self.history = frames;
            self.load(false);
        }
    }
    pub(super) fn finish_resume(&mut self) {
        let key = field(&self.browse.resume_reader, &["id"]);
        let pos = |k: &str| self.browse.items.iter().position(|i| id(i) == k);
        let reader = pos(&key);
        let anchor = self.browse.resume_anchor.as_ref().and_then(|(k, _)| pos(k));
        let entry_pending =
            !key.is_empty() && !self.browse.focus.is_empty() && pos(&self.browse.focus).is_none();
        if (entry_pending
            || !key.is_empty() && reader.is_none()
            || self.browse.resume_anchor.is_some() && anchor.is_none())
            && !self.browse.next.is_empty()
        {
            self.load(true);
            return;
        }
        if anchor.is_some() {
            self.browse.place = self.browse.resume_anchor.take();
        } else {
            self.browse.resume_anchor = None;
        }
        let s = self.browse.resume_reader.take();
        if let Some(index) = reader {
            let entry = self.browse.focus.clone();
            self.open_reader(index, None);
            if !entry.is_empty() {
                self.browse.focus = entry;
            }
            let r = self.reader.as_mut().unwrap();
            r.tools = s["tools"].as_bool().unwrap_or(false);
            r.info = s["info"].as_bool().unwrap_or(false);
            r.drawer = s["drawer"].as_bool().unwrap_or(false);
            r.scale = (s["scale"].as_f64().unwrap_or(1.) as f32).clamp(1., 4.);
            r.fit_width = s["fitWidth"].as_bool().unwrap_or(true);
            r.pan = Vec2::new(
                s["pan"][0].as_f64().unwrap_or(0.) as f32,
                s["pan"][1].as_f64().unwrap_or(0.) as f32,
            );
            r.search = field(&s, &["search"]);
            r.tag_scroll = s["tagScroll"].as_f64().unwrap_or(0.) as f32;
            r.tag_focus = field(&s, &["tagFocus"]);
            r.restore_tag_focus = !r.tag_focus.is_empty();
        }
    }
}
