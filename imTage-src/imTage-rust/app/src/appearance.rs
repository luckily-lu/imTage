use eframe::egui::{self, Color32, Context, FontId, Response, Stroke, TextStyle, Vec2};
#[cfg(not(target_os = "android"))]
use egui::Id;

const INK: Color32 = Color32::from_rgb(31, 39, 45);
const ACCENT: Color32 = Color32::from_rgb(33, 91, 113);

pub(super) fn install(ctx: &Context) {
    ctx.set_theme(egui::Theme::Light);
    let mut visuals = egui::Visuals::light();
    visuals.panel_fill = Color32::from_rgb(240, 241, 243);
    visuals.window_fill = Color32::from_rgb(253, 253, 252);
    visuals.window_corner_radius = 15.into();
    visuals.menu_corner_radius = 11.into();
    visuals.window_stroke = Stroke::new(1.0_f32, Color32::from_rgb(206, 214, 217));
    visuals.window_highlight_topmost = false;
    visuals.selection.bg_fill = Color32::from_rgb(204, 225, 234);
    visuals.selection.stroke = Stroke::new(1.5_f32, ACCENT);
    visuals.hyperlink_color = ACCENT;
    visuals.extreme_bg_color = Color32::WHITE;
    visuals.faint_bg_color = Color32::from_rgb(234, 238, 240);
    visuals.widgets.noninteractive.fg_stroke.color = INK;
    for (widget, fill, line) in [
        (
            &mut visuals.widgets.inactive,
            Color32::from_rgb(247, 249, 249),
            Color32::from_rgb(210, 218, 221),
        ),
        (
            &mut visuals.widgets.hovered,
            Color32::from_rgb(228, 239, 243),
            Color32::from_rgb(131, 165, 178),
        ),
        (
            &mut visuals.widgets.active,
            Color32::from_rgb(209, 229, 236),
            ACCENT,
        ),
    ] {
        widget.bg_fill = fill;
        widget.weak_bg_fill = fill;
        widget.bg_stroke = Stroke::new(1.0_f32, line);
        widget.fg_stroke = Stroke::new(1.4_f32, INK);
        widget.corner_radius = 8.into();
        widget.expansion = 0.;
    }
    ctx.set_visuals(visuals);
    ctx.style_mut(|s| {
        s.spacing.button_padding = Vec2::new(11., 6.);
        s.spacing.item_spacing = Vec2::new(7., 6.);
        s.spacing.interact_size.y = if cfg!(target_os = "android") {
            44.
        } else {
            32.
        };
        s.spacing.menu_margin = egui::Margin::same(7);
        s.spacing.window_margin = egui::Margin::same(16);
        s.spacing.scroll = egui::style::ScrollStyle::thin();
        s.spacing.scroll.bar_width = 7.;
        s.spacing.scroll.dormant_handle_opacity = 0.40;
        s.spacing.scroll.active_handle_opacity = 0.72;
        s.text_styles
            .insert(TextStyle::Body, FontId::proportional(15.));
        s.text_styles
            .insert(TextStyle::Button, FontId::proportional(15.));
        s.text_styles
            .insert(TextStyle::Heading, FontId::proportional(26.));
    });
}

pub(super) fn activate(response: &Response, key: &str, label: &str, selected: bool) -> bool {
    response.widget_info(|| {
        egui::WidgetInfo::selected(
            egui::WidgetType::Button,
            response.enabled(),
            selected,
            label,
        )
    });
    #[cfg(target_os = "android")]
    {
        super::android::accessible(response, key, label, selected)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = key;
        response.clicked()
    }
}

pub(super) fn reduce_motion(ctx: &Context) -> bool {
    #[cfg(target_os = "android")]
    {
        let _ = ctx;
        super::android::reduced_motion()
    }
    #[cfg(not(target_os = "android"))]
    {
        ctx.data(|d| {
            d.get_temp::<bool>(Id::new("system-reduce-motion"))
                .unwrap_or(false)
        })
    }
}

#[cfg(windows)]
pub(super) fn sync_preferences(ctx: &Context) {
    use windows_sys::Win32::{
        System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD},
        UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION},
    };
    let key = Id::new("system-appearance");
    let now = ctx.input(|i| i.time);
    if ctx
        .data(|d| d.get_temp::<f64>(key))
        .is_some_and(|last| now - last < 2.)
    {
        return;
    }
    let mut animation: i32 = 1;
    let mut percent: u32 = 100;
    let mut size = std::mem::size_of_val(&percent) as u32;
    let path = windows_sys::w!("Software\\Microsoft\\Accessibility");
    unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            (&mut animation as *mut i32).cast(),
            0,
        );
        if RegGetValueW(
            HKEY_CURRENT_USER,
            path,
            windows_sys::w!("TextScaleFactor"),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut percent as *mut u32).cast(),
            &mut size,
        ) != 0
        {
            percent = 100;
        }
    }
    let scale = percent.clamp(100, 225) as f32 / 100.;
    let changed = ctx.data_mut(|d| {
        let previous = d.get_temp::<f32>(key.with("scale"));
        d.insert_temp(key.with("scale"), scale);
        d.insert_temp(key, now);
        d.insert_temp(Id::new("system-reduce-motion"), animation == 0);
        previous != Some(scale)
    });
    if changed {
        ctx.set_zoom_factor(scale);
    }
}
