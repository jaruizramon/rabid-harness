//! Figures in assistant answers, drawn instead of shown as Markdown source:
//! ```svg fences become images, and numeric tables (rankings, comparisons,
//! ranges, trends) get the TUI's chart underneath (`chart_table`, the harness's
//! chart planner). The harness is launched with `--rpc-figures`, so the model
//! knows it may answer with them.
//!
//! Markdown spawns a [`Figure`] node; [`resolve_figures`] fills it in once
//! the SVG is complete (or the chart arrives): sources are themed the TUI's
//! way (`var(--fg)`, `--c1`…`--c6`, `currentColor`), rasterized with resvg at
//! 2× and cached by source.

use std::{
	collections::{HashMap, HashSet},
	sync::{Arc, LazyLock},
};

use bevy::{
	asset::RenderAssetUsages,
	prelude::*,
	render::render_resource::{Extent3d, TextureDimension, TextureFormat},
};
use resvg::{tiny_skia, usvg};

use crate::{
	session::Sessions,
	theme::{self, Theme},
};

/// System fonts, loaded once for every figure.
static FONTS: LazyLock<Arc<usvg::fontdb::Database>> = LazyLock::new(|| {
	let mut db = usvg::fontdb::Database::new();
	db.load_system_fonts();
	Arc::new(db)
});

/// Widest a figure is drawn (logical px); wider ones scale down to fit.
const MAX_WIDTH: f32 = 980.0;
/// Pixels per logical px when rasterizing (sharp on HiDPI).
const RASTER_SCALE: f32 = 2.0;

#[derive(Clone, Debug)]
pub enum FigureKind {
	/// A ```svg fence's source.
	Svg(String),
	/// A table to chart: header cells, body rows.
	Chart { header: Vec<String>, rows: Vec<Vec<String>> },
}

/// A figure's slot in the transcript.
#[derive(Component, Clone, Debug)]
pub struct Figure {
	pub key:  u64,
	pub kind: FigureKind,
}

/// Filled in (or judged empty): no more work.
#[derive(Component)]
pub struct FigureDone;

#[derive(Resource, Default)]
pub struct FigureCache {
	/// Rasterized figures by source key: image and logical size, or `None`
	/// when the source does not draw.
	images:    HashMap<u64, Option<(Handle<Image>, Vec2)>>,
	/// Charts by table key: SVG source, or `None` (not worth a chart).
	charts:    HashMap<u64, Option<String>>,
	requested: HashSet<u64>,
}

pub fn hash_of(value: impl std::hash::Hash) -> u64 {
	use std::hash::Hasher;
	let mut h = std::collections::hash_map::DefaultHasher::new();
	value.hash(&mut h);
	h.finish()
}

/// A ```svg fence's slot: drawn once the source is complete.
pub fn spawn_svg(commands: &mut Commands, parent: Entity, source: &str, theme: &Theme) {
	let slot = slot(commands, parent, theme);
	commands
		.entity(slot)
		.insert(Figure { key: hash_of(("svg", source)), kind: FigureKind::Svg(source.to_owned()) });
	commands
		.spawn((theme.mono_text("drawing figure…", theme::META, theme.p.fg_faint), ChildOf(slot)));
}

/// The chart slot under a table: empty until (and unless) a chart arrives.
pub fn spawn_chart(
	commands: &mut Commands,
	parent: Entity,
	header: Vec<String>,
	rows: Vec<Vec<String>>,
	theme: &Theme,
) {
	// Only tables with numbers can chart.
	if !rows
		.iter()
		.flatten()
		.any(|c| c.chars().any(|ch| ch.is_ascii_digit()))
	{
		return;
	}
	let slot = slot(commands, parent, theme);
	let key = hash_of(("chart", &header, &rows));
	commands
		.entity(slot)
		.insert(Figure { key, kind: FigureKind::Chart { header, rows } });
}

fn slot(commands: &mut Commands, parent: Entity, _theme: &Theme) -> Entity {
	commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				margin: UiRect::vertical(px(6)),
				..default()
			},
			crate::script::TestId("figure"),
			ChildOf(parent),
		))
		.id()
}

/// The theme's color for each figure token (the TUI's `svgFigurePalette`).
fn palette(theme: &Theme) -> HashMap<&'static str, String> {
	let p = &theme.p;
	let hex = |c: Color| c.to_srgba().to_hex();
	let light = p.bg.to_srgba().red + p.bg.to_srgba().green + p.bg.to_srgba().blue > 1.5;
	let series: [&str; 6] = if light {
		["#2f6fd0", "#c4610f", "#2c8a3e", "#8250c8", "#c43c78", "#14838f"]
	} else {
		["#6cb6ff", "#ffa657", "#7ee787", "#d2a8ff", "#ff8fc6", "#56d4dd"]
	};
	let mut map = HashMap::from([
		("fg", hex(p.fg)),
		("muted", hex(p.fg_muted)),
		("border", hex(p.border)),
		("accent", hex(p.accent)),
		("success", hex(p.ok)),
		("warning", hex(p.warn)),
		("error", hex(p.err)),
		("surface", hex(p.bg_raised)),
	]);
	for (i, color) in series.iter().enumerate() {
		map.insert(["c1", "c2", "c3", "c4", "c5", "c6"][i], (*color).to_owned());
	}
	map
}

/// Resolve `var(--name[, fallback])` to the palette (unknown: fallback, else
/// fg) and give the root `<svg>` what a rasterizer needs: `color` (for
/// `currentColor`), a sans-serif font, and the SVG namespace.
pub fn prepare_svg(svg: &str, palette: &HashMap<&'static str, String>) -> String {
	let fg = palette
		.get("fg")
		.cloned()
		.unwrap_or_else(|| "#cccccc".into());
	let mut out = String::with_capacity(svg.len());
	let mut rest = svg;
	while let Some(at) = rest.find("var(") {
		out.push_str(&rest[..at]);
		let body = &rest[at + 4..];
		// The closing paren, allowing one nested level in the fallback.
		let mut depth = 0;
		let mut end = None;
		for (i, ch) in body.char_indices() {
			match ch {
				'(' => depth += 1,
				')' if depth == 0 => {
					end = Some(i);
					break;
				},
				')' => depth -= 1,
				_ => {},
			}
		}
		let Some(end) = end else {
			out.push_str(&rest[at..]);
			rest = "";
			break;
		};
		let inner = &body[..end];
		let (name, fallback) = match inner.split_once(',') {
			Some((n, f)) => (n.trim(), Some(f.trim())),
			None => (inner.trim(), None),
		};
		let name = name.trim_start_matches("--");
		let value = palette
			.get(name)
			.cloned()
			.or_else(|| fallback.filter(|f| !f.is_empty()).map(str::to_owned))
			.unwrap_or_else(|| fg.clone());
		out.push_str(&value);
		rest = &body[end + 1..];
	}
	out.push_str(rest);
	// Root tag attributes.
	if let Some(start) = out.find("<svg")
		&& let Some(len) = out[start..].find('>')
	{
		let tag = out[start..start + len].to_owned();
		let mut added = String::new();
		if !tag.contains(" color=") {
			added.push_str(&format!(" color=\"{fg}\""));
		}
		if !tag.contains("font-family=") {
			added.push_str(" font-family=\"sans-serif\"");
		}
		if !tag.contains("xmlns=") {
			added.push_str(" xmlns=\"http://www.w3.org/2000/svg\"");
		}
		if out.contains("xlink:") && !tag.contains("xmlns:xlink") {
			added.push_str(" xmlns:xlink=\"http://www.w3.org/1999/xlink\"");
		}
		out.insert_str(start + 4, &added);
	}
	out
}

/// Rasterize prepared SVG: straight-alpha RGBA at [`RASTER_SCALE`] and the
/// logical size to show it at.
fn rasterize(svg: &str) -> Option<(u32, u32, Vec<u8>, Vec2)> {
	let mut options = usvg::Options::default();
	options.fontdb = FONTS.clone();
	let tree = usvg::Tree::from_data(svg.as_bytes(), &options).ok()?;
	let size = tree.size();
	let logical = Vec2::new(size.width(), size.height());
	let fit = (MAX_WIDTH / logical.x).min(1.0);
	let shown = logical * fit;
	let scale = fit * RASTER_SCALE;
	let (w, h) = ((size.width() * scale).ceil() as u32, (size.height() * scale).ceil() as u32);
	if w == 0 || h == 0 || w > 8192 || h > 8192 {
		return None;
	}
	let mut pixmap = tiny_skia::Pixmap::new(w, h)?;
	resvg::render(&tree, tiny_skia::Transform::from_scale(scale, scale), &mut pixmap.as_mut());
	let mut data = pixmap.take();
	for px in data.chunks_exact_mut(4) {
		let a = px[3] as f32 / 255.0;
		if a > 0.0 && a < 1.0 {
			for c in &mut px[..3] {
				*c = ((*c as f32 / a).round()).min(255.0) as u8;
			}
		}
	}
	Some((w, h, data, shown))
}

fn draw(
	cache: &mut FigureCache,
	images: &mut Assets<Image>,
	key: u64,
	source: &str,
	theme: &Theme,
) -> Option<(Handle<Image>, Vec2)> {
	cache
		.images
		.entry(key)
		.or_insert_with(|| {
			let prepared = prepare_svg(source, &palette(theme));
			rasterize(&prepared).map(|(w, h, rgba, shown)| {
				let handle = images.add(Image::new(
					Extent3d {
						width:                 w,
						height:                h,
						depth_or_array_layers: 1,
					},
					TextureDimension::D2,
					rgba,
					TextureFormat::Rgba8UnormSrgb,
					RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
				));
				(handle, shown)
			})
		})
		.clone()
}

/// Fill figure slots: complete SVG sources draw at once; charts are asked of
/// the harness and draw when they arrive.
pub fn resolve_figures(
	mut commands: Commands,
	slots: Query<(Entity, &Figure), Without<FigureDone>>,
	mut cache: ResMut<FigureCache>,
	mut images: ResMut<Assets<Image>>,
	mut sessions: ResMut<Sessions>,
	theme: Res<Theme>,
) {
	// Charts that came back.
	for session in sessions.map.values_mut() {
		for (key, svg) in session.chart_results.drain(..) {
			cache.charts.insert(key, svg);
		}
	}
	for (entity, figure) in &slots {
		let drawn = match &figure.kind {
			FigureKind::Svg(source) => {
				if !source.contains("</svg>") {
					continue; // still streaming
				}
				Some(draw(&mut cache, &mut images, figure.key, source, &theme))
			},
			FigureKind::Chart { header, rows } => match cache.charts.get(&figure.key).cloned() {
				Some(Some(svg)) => {
					Some(draw(&mut cache, &mut images, hash_of(("chart-svg", figure.key)), &svg, &theme))
				},
				Some(None) => Some(None),
				None => {
					if cache.requested.insert(figure.key)
						&& let Some(session) = sessions
							.map
							.values_mut()
							.find(|s| s.ready && s.exited.is_none())
					{
						session.chart_table(figure.key, header, rows);
					}
					None
				},
			},
		};
		let Some(drawn) = drawn else { continue };
		commands
			.entity(entity)
			.insert(FigureDone)
			.despawn_related::<Children>();
		match drawn {
			Some((handle, size)) => {
				commands.spawn((
					Node {
						width: px(size.x),
						max_width: percent(100),
						aspect_ratio: Some(size.x / size.y.max(1.0)),
						..default()
					},
					ImageNode::new(handle),
					crate::script::TestId("figure-image"),
					ChildOf(entity),
				));
			},
			None => {
				if matches!(figure.kind, FigureKind::Svg(_)) {
					commands.spawn((
						theme.mono_text("figure could not be drawn", theme::META, theme.p.fg_faint),
						ChildOf(entity),
					));
				} else {
					commands
						.entity(entity)
						.insert(Node { display: Display::None, ..default() });
				}
			},
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn themes_and_draws_svg() {
		let palette = HashMap::from([("fg", "#eeeeee".to_owned()), ("c1", "#ff0000".to_owned())]);
		let svg = r#"<svg viewBox="0 0 100 50"><rect width="40" height="20" fill="var(--c1)"/><text fill="var(--nope, rgb(1,2,3))">x</text><line stroke="var(--muted)"/></svg>"#;
		let out = prepare_svg(svg, &palette);
		assert!(out.contains(r##"fill="#ff0000""##), "{out}");
		assert!(out.contains(r#"fill="rgb(1,2,3)""#), "{out}");
		assert!(out.contains(r##"stroke="#eeeeee""##), "{out}");
		assert!(
			out.starts_with(
				r##"<svg color="#eeeeee" font-family="sans-serif" xmlns="http://www.w3.org/2000/svg""##
			),
			"{out}"
		);
		let (w, h, rgba, shown) = rasterize(&out).expect("draws");
		assert_eq!((w, h), (200, 100));
		assert_eq!(shown, Vec2::new(100.0, 50.0));
		// The red rect's pixel.
		assert_eq!(&rgba[(10 * 200 + 10) * 4..(10 * 200 + 10) * 4 + 3], &[255, 0, 0]);
		assert!(rasterize("<svg").is_none());
	}
}
