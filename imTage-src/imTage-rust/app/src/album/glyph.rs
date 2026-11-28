use super::*;

#[derive(Clone, Copy)]
pub(super) enum Glyph {
    Photos,
    Tags,
    Folders,
    Star,
    StarFilled,
    More,
    Sidebar,
    Import,
    Trash,
    Tasks,
    Host,
    Back,
    Play,
    Search,
    Mark,
}

impl From<Page> for Glyph {
    fn from(page: Page) -> Self {
        match page {
            Page::Photos => Self::Photos,
            Page::Tags => Self::Tags,
            Page::Folders => Self::Folders,
            Page::Favorites => Self::Star,
            Page::Trash => Self::Trash,
            Page::Tasks => Self::Tasks,
            Page::Host => Self::Host,
        }
    }
}

pub(super) fn glyph(p: &egui::Painter, area: Rect, glyph: Glyph, color: Color32) {
    let unit = area.width().min(area.height()) / 24.;
    let origin = area.center() - Vec2::splat(12. * unit);
    let pt = |x: f32, y: f32| origin + Vec2::new(x, y) * unit;
    let line = egui::Stroke::new(1.65 * unit, color);
    let path = |coords: &[(f32, f32)]| {
        p.add(egui::Shape::line(
            coords.iter().map(|(x, y)| pt(*x, *y)).collect(),
            line,
        ));
    };
    let outline = |x, y, w, h, r: u8| {
        p.rect_stroke(
            Rect::from_min_size(pt(x, y), Vec2::new(w, h) * unit),
            r,
            line,
            egui::StrokeKind::Middle,
        );
    };
    match glyph {
        Glyph::Photos => {
            outline(3., 4., 18., 16., 3);
            path(&[(4., 17.), (9., 12.), (12., 15.), (15., 11.), (20., 16.)]);
            p.circle_filled(pt(8., 9.), 1.5 * unit, color);
        }
        Glyph::Tags => {
            path(&[
                (3., 4.),
                (12., 4.),
                (21., 13.),
                (13., 21.),
                (3., 11.),
                (3., 4.),
            ]);
            p.circle_stroke(pt(7.8, 8.1), 1.2 * unit, line);
        }
        Glyph::Folders => path(&[
            (3., 7.),
            (3., 5.),
            (9., 5.),
            (11.5, 7.5),
            (21., 7.5),
            (21., 19.),
            (3., 19.),
            (3., 7.),
        ]),
        Glyph::Star | Glyph::StarFilled => {
            let points = [
                (12., 2.8),
                (14.9, 8.9),
                (21.8, 9.9),
                (16.8, 14.8),
                (18., 21.6),
                (12., 18.3),
                (6., 21.6),
                (7.2, 14.8),
                (2.2, 9.9),
                (9.1, 8.9),
                (12., 2.8),
            ];
            if matches!(glyph, Glyph::StarFilled) {
                for pair in points.windows(2) {
                    let [(x, y), (xx, yy)] = [pair[0], pair[1]];
                    p.add(egui::Shape::convex_polygon(
                        vec![pt(12., 12.), pt(x, y), pt(xx, yy)],
                        color,
                        egui::Stroke::NONE,
                    ));
                }
            }
            path(&points);
        }
        Glyph::More => {
            for x in [5., 12., 19.] {
                p.circle_filled(pt(x, 12.), 1.7 * unit, color);
            }
        }
        Glyph::Import => {
            path(&[(12., 4.), (12., 16.)]);
            path(&[(7., 10.5), (12., 16.), (17., 10.5)]);
            path(&[(4., 15.), (4., 20.), (20., 20.), (20., 15.)]);
        }
        Glyph::Sidebar => {
            outline(2., 4., 20., 16., 3);
            path(&[(9., 4.), (9., 20.)]);
        }
        Glyph::Trash => {
            path(&[(3., 6.5), (21., 6.5)]);
            path(&[(9., 6.), (9., 3.5), (15., 3.5), (15., 6.)]);
            path(&[(5.5, 8.), (6.4, 20.), (17.6, 20.), (18.5, 8.)]);
            path(&[(10., 10.), (10., 17.)]);
            path(&[(14., 10.), (14., 17.)]);
        }
        Glyph::Tasks => {
            outline(4., 3., 16., 18., 3);
            path(&[(7., 8.), (8.5, 9.5), (11., 6.5)]);
            path(&[(13., 8.), (17., 8.)]);
            path(&[(7., 14.), (8.5, 15.5), (11., 12.5)]);
            path(&[(13., 14.), (17., 14.)]);
        }
        Glyph::Host => {
            outline(2., 4., 18., 13., 2);
            path(&[(8., 20.), (15., 20.)]);
            outline(16., 10., 6., 11., 1);
        }
        Glyph::Back => path(&[(15.5, 4.8), (8., 12.), (15.5, 19.2)]),
        Glyph::Play => {
            p.add(egui::Shape::convex_polygon(
                vec![pt(8., 4.5), pt(19., 12.), pt(8., 19.5)],
                color,
                egui::Stroke::NONE,
            ));
        }
        Glyph::Search => {
            p.circle_stroke(pt(10., 10.), 6. * unit, line);
            path(&[(14.8, 14.8), (20.5, 20.5)]);
        }
        Glyph::Mark => path(&[(4.5, 12.), (10., 17.), (19.5, 7.)]),
    }
}

pub(super) fn icon_button(
    ui: &mut egui::Ui,
    icon: Glyph,
    label: &str,
    size: f32,
) -> (egui::Response, bool) {
    let (r, response) = ui.allocate_exact_size(Vec2::splat(size), Sense::click());
    response.widget_info(|| {
        egui::WidgetInfo::labeled(egui::WidgetType::Button, ui.is_enabled(), label)
    });
    let active = response.is_pointer_button_down_on();
    let fill = if active {
        Color32::from_rgb(209, 227, 239)
    } else if response.hovered() {
        Color32::from_rgb(222, 232, 239)
    } else {
        Color32::from_rgb(235, 239, 242)
    };
    let stroke = if response.has_focus() {
        egui::Stroke::new(1.5_f32, BLUE)
    } else {
        egui::Stroke::NONE
    };
    ui.painter()
        .rect(r, u8::MAX, fill, stroke, egui::StrokeKind::Inside);
    glyph(
        ui.painter(),
        Rect::from_center_size(r.center(), Vec2::splat(if size >= 35. { 20. } else { 17. })),
        icon,
        if matches!(icon, Glyph::StarFilled) {
            BLUE
        } else {
            Color32::from_rgb(40, 56, 69)
        },
    );
    let key = if matches!(icon, Glyph::More) {
        "album-options".into()
    } else {
        format!("album-icon-{label}")
    };
    let activated = activate(&response, &key, label, false);
    (
        response
            .on_hover_cursor(egui::CursorIcon::PointingHand)
            .on_hover_text(label),
        activated,
    )
}
