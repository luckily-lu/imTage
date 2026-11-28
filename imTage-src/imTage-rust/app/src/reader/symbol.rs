use super::*;
use egui::{epaint::CubicBezierShape, Shape, Stroke};

#[derive(Clone, Copy)]
pub(super) enum Symbol {
    Back,
    Next,
    Play,
    Pause,
    Replay,
    Heart,
    Tag,
    Info,
    Zoom,
    Fit,
    Expand,
    Contract,
    Time,
    Trash,
    Restore,
    Check,
}

impl Symbol {
    pub(super) fn paint(
        self,
        painter: &egui::Painter,
        center: Pos2,
        size: f32,
        ink: Color32,
        filled: bool,
    ) {
        let k = size / 24.;
        let at = |x, y| center + Vec2::new(x - 12., y - 12.) * k;
        let stroke = Stroke::new(1.75 * k, ink);
        let path = |coords: &[(f32, f32)]| {
            painter.add(Shape::line(
                coords.iter().map(|&(x, y)| at(x, y)).collect(),
                stroke,
            ));
        };
        let shape = |coords: &[(f32, f32)]| {
            painter.add(Shape::convex_polygon(
                coords.iter().map(|&(x, y)| at(x, y)).collect(),
                ink,
                Stroke::NONE,
            ));
        };
        let line = |x1, y1, x2, y2| {
            painter.line_segment([at(x1, y1), at(x2, y2)], stroke);
        };
        match self {
            Self::Back => path(&[(15.4, 4.8), (8.2, 12.), (15.4, 19.2)]),
            Self::Next => path(&[(8.6, 4.8), (15.8, 12.), (8.6, 19.2)]),
            Self::Play => shape(&[(6.8, 3.8), (20., 12.), (6.8, 20.2)]),
            Self::Pause => {
                for x in [6.6, 14.] {
                    painter.rect_filled(
                        Rect::from_min_size(at(x, 4.), Vec2::new(3.8, 16.) * k),
                        1.2 * k,
                        ink,
                    );
                }
            }
            Self::Replay | Self::Restore => {
                let arc = (0..=24)
                    .map(|i| {
                        let a = (-1.96 + i as f32 * 5.25 / 24.) as f32;
                        at(12. + 7.6 * a.cos(), 12. + 7.6 * a.sin())
                    })
                    .collect();
                painter.add(Shape::line(arc, stroke));
                path(&[(9.5, 2.4), (6.7, 5.7), (10.7, 7.6)]);
                if matches!(self, Self::Restore) {
                    path(&[(12., 7.8), (12., 12.), (15.2, 14.2)]);
                }
            }
            Self::Heart => {
                let a = CubicBezierShape::from_points_stroke(
                    [at(12., 20.), at(-4., 9.), at(5., -1.), at(12., 7.2)],
                    false,
                    Color32::TRANSPARENT,
                    stroke,
                );
                let b = CubicBezierShape::from_points_stroke(
                    [at(12., 7.2), at(19., -1.), at(28., 9.), at(12., 20.)],
                    false,
                    Color32::TRANSPARENT,
                    stroke,
                );
                if filled {
                    for curve in [&a, &b] {
                        painter.add(Shape::convex_polygon(
                            curve.flatten(Some(0.18)),
                            ink,
                            Stroke::NONE,
                        ));
                    }
                }
                painter.add(a);
                painter.add(b);
            }
            Self::Tag => {
                path(&[
                    (3.2, 4.),
                    (11.8, 4.),
                    (20.8, 12.8),
                    (13., 20.5),
                    (3.2, 11.),
                    (3.2, 4.),
                ]);
                painter.circle_stroke(at(7.9, 8.5), 1.35 * k, stroke);
            }
            Self::Info => {
                painter.circle_stroke(center, 8.7 * k, stroke);
                painter.circle_filled(at(12., 8.), 1.16 * k, ink);
                line(12., 11., 12., 16.3);
            }
            Self::Zoom => {
                painter.circle_stroke(at(10.2, 10.2), 6.2 * k, stroke);
                line(14.8, 14.8, 20.1, 20.1);
                line(7.4, 10.2, 13., 10.2);
                line(10.2, 7.4, 10.2, 13.);
            }
            Self::Fit => {
                path(&[(3., 8.), (3., 5.), (8., 5.)]);
                path(&[(16., 5.), (21., 5.), (21., 8.)]);
                path(&[(3., 16.), (3., 19.), (8., 19.)]);
                path(&[(16., 19.), (21., 19.), (21., 16.)]);
                line(7., 12., 17., 12.);
            }
            Self::Expand => {
                path(&[(3.6, 9.), (3.6, 4.), (8.8, 4.)]);
                path(&[(15.2, 4.), (20.4, 4.), (20.4, 9.)]);
                path(&[(3.6, 15.), (3.6, 20.), (8.8, 20.)]);
                path(&[(15.2, 20.), (20.4, 20.), (20.4, 15.)]);
            }
            Self::Contract => {
                path(&[(3., 9.), (9., 9.), (9., 3.)]);
                path(&[(15., 3.), (15., 9.), (21., 9.)]);
                path(&[(3., 15.), (9., 15.), (9., 21.)]);
                path(&[(15., 21.), (15., 15.), (21., 15.)]);
            }
            Self::Time => {
                painter.circle_stroke(center, 8.6 * k, stroke);
                path(&[(12., 6.3), (12., 12.), (16.1, 14.3)]);
            }
            Self::Trash => {
                line(3.8, 6.6, 20.2, 6.6);
                path(&[(9., 6.5), (9., 3.7), (15., 3.7), (15., 6.5)]);
                path(&[(5.9, 8.8), (6.7, 20.), (17.3, 20.), (18.1, 8.8)]);
                line(10., 10.3, 10.4, 17.);
                line(14., 10.3, 13.6, 17.);
            }
            Self::Check => path(&[(4.2, 12.), (9.1, 17.), (20., 6.7)]),
        }
    }
}
