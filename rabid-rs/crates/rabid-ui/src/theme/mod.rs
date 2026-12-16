//! The `rabid web` design system in Bevy terms.
//!
//! Spec: `packages/coding-agent/src/web/client/web-client.css`. Colours are
//! generated from the web palette (`palette_generated.rs`, by
//! `scripts/gen-bevy-palette.ts`); the metrics below are the CSS `:root` and
//! component values. Where this file and the CSS disagree, this file is wrong.

mod palette_generated;

use bevy::prelude::*;
pub use palette_generated::{DARK, LIGHT, Palette};

/// `--radius`.
pub const RADIUS: f32 = 10.0;
/// `--tap`: minimum height of buttons and list items.
pub const TAP: f32 = 44.0;
/// Body text, `font: 16px/1.5`.
pub const BODY: f32 = 16.0;
/// `.item .meta`, `.bar .sub`, `.section-title`.
pub const META: f32 = 12.0;
/// `.seg` text.
pub const SEG: f32 = 13.0;
/// `.split > .divider` thickness.
pub const DIVIDER: f32 = 6.0;
/// `.ctxbar` height.
pub const CTXBAR: f32 = 3.0;
/// `.dot` size.
pub const DOT: f32 = 8.0;
/// `.dot.live` pulse period (`animation: pulse 1.2s`).
pub const PULSE_SECS: f32 = 1.2;
/// Most chat panes at once (`MAX_SPLIT_PANES` in web-client.js).
pub const MAX_CHAT_PANES: usize = 4;

/// Bundled mono face (Px IBM VGA8, int10h.org, CC BY-SA 4.0).
const VGA8: &[u8] = include_bytes!("../../assets/fonts/px-ibm-vga8.ttf");

/// Active palette and fonts.
#[derive(Resource, Clone)]
pub struct Theme {
	pub p:              Palette,
	/// `--font-ui`: "Tiempos Text", Georgia, "Times New Roman", serif — prose.
	pub ui:             TextFont,
	/// `--font-mono`: "Px IBM VGA8", ui-monospace, Menlo, Consolas, monospace —
	/// chrome and code.
	pub mono:           TextFont,
	pub reduced_motion: bool,
}

impl Theme {
	pub fn new(p: Palette, fonts: &mut Assets<Font>) -> Self {
		let mut db = fontdb::Database::new();
		db.load_system_fonts();
		let vga = fonts.add(Font::from_bytes(VGA8.to_vec()));
		// The CSS stacks, resolved against the fonts installed on this machine.
		let serif = load_family(
			&db,
			fonts,
			&["Tiempos Text", "Georgia", "Times New Roman", "Liberation Serif", "DejaVu Serif"],
			fontdb::Family::Serif,
		);
		let mono = load_family(
			&db,
			fonts,
			&["Menlo", "Consolas", "DejaVu Sans Mono", "Liberation Mono"],
			fontdb::Family::Monospace,
		);
		// Glyph fallback after the stack: arrows, box drawing, symbols, emoji
		// (the browser's system fallback the web client gets for free).
		let fallback: Vec<FontSource> =
			[&["DejaVu Sans"][..], &["Noto Sans Symbols"], &["Noto Sans Symbols2"], &[
				"Noto Color Emoji"
			]]
			.iter()
			.filter_map(|stack| {
				load_family(&db, fonts, stack, fontdb::Family::SansSerif)
					.filter(|(f, _)| stack.contains(&f.as_str()))
			})
			.map(|(_, handle)| FontSource::Handle(handle))
			.collect();
		let mut ui_sources = Vec::new();
		if let Some((family, regular)) = serif {
			ui_sources.extend([FontSource::Family(family.into()), FontSource::Handle(regular)]);
		}
		ui_sources.extend(fallback.iter().cloned());
		let ui = TextFont {
			font: if ui_sources.is_empty() {
				FontSource::default()
			} else {
				FontSource::List(ui_sources)
			},
			font_size: FontSize::Px(BODY),
			..default()
		};
		let mut mono_sources = vec![FontSource::Handle(vga)];
		if let Some((family, regular)) = mono {
			mono_sources.extend([FontSource::Family(family.into()), FontSource::Handle(regular)]);
		}
		mono_sources.extend(fallback);
		let mono = TextFont {
			font: FontSource::List(mono_sources),
			font_size: FontSize::Px(BODY),
			..default()
		};
		Self { p, ui, mono, reduced_motion: false }
	}

	pub fn ui(&self, size: f32) -> TextFont {
		self.ui.clone().with_font_size(FontSize::Px(size))
	}

	pub fn mono(&self, size: f32) -> TextFont {
		self.mono.clone().with_font_size(FontSize::Px(size))
	}

	/// Prose text bundle.
	pub fn text(&self, s: impl Into<String>, size: f32, color: Color) -> impl Bundle {
		(Text::new(s), self.ui(size), TextColor(color))
	}

	/// Mono text bundle (chrome speaks IBM VGA).
	pub fn mono_text(&self, s: impl Into<String>, size: f32, color: Color) -> impl Bundle {
		(Text::new(s), self.mono(size), TextColor(color))
	}
}

/// Rounded border on all corners.
pub fn radius(r: f32) -> BorderRadius {
	BorderRadius::all(px(r))
}

/// `.chip`: small mono label, hairline border, pill.
pub fn chip_node() -> Node {
	Node {
		padding: UiRect::axes(px(8), px(2)),
		border: UiRect::all(px(1)),
		border_radius: BorderRadius::MAX,
		align_items: AlignItems::Center,
		column_gap: px(4),
		flex_shrink: 0.0,
		..default()
	}
}

/// `.btn` (`min-height: var(--tap)` relaxed to 32 for desktop density in
/// `.btn.small`).
pub fn button_node(small: bool) -> Node {
	Node {
		min_height: px(if small { 32.0 } else { TAP }),
		padding: UiRect::axes(px(if small { 12.0 } else { 16.0 }), px(0)),
		border: UiRect::all(px(1)),
		border_radius: radius(RADIUS),
		align_items: AlignItems::Center,
		justify_content: JustifyContent::Center,
		column_gap: px(6),
		flex_shrink: 0.0,
		..default()
	}
}

/// Load the first installed family of `stack` (else the generic family) into
/// the asset store — regular, bold, italic and bold italic — so weight and
/// style resolve by family name. Returns the family name and the regular face.
fn load_family(
	db: &fontdb::Database,
	fonts: &mut Assets<Font>,
	stack: &[&str],
	generic: fontdb::Family<'_>,
) -> Option<(String, Handle<Font>)> {
	let mut families: Vec<fontdb::Family<'_>> =
		stack.iter().map(|n| fontdb::Family::Name(n)).collect();
	families.push(generic);
	let regular = db.query(&fontdb::Query { families: &families, ..Default::default() })?;
	let family = db.face(regular)?.families.first()?.0.clone();
	let mut regular_handle = None;
	let mut seen = Vec::new();
	for (weight, style) in [
		(fontdb::Weight::NORMAL, fontdb::Style::Normal),
		(fontdb::Weight::BOLD, fontdb::Style::Normal),
		(fontdb::Weight::NORMAL, fontdb::Style::Italic),
		(fontdb::Weight::BOLD, fontdb::Style::Italic),
	] {
		let query = fontdb::Query {
			families: &[fontdb::Family::Name(&family)],
			weight,
			style,
			..Default::default()
		};
		// Families without a bold or italic face answer with the regular one:
		// load it once.
		let Some(id) = db.query(&query).filter(|id| !seen.contains(id)) else {
			continue;
		};
		seen.push(id);
		if let Some(bytes) = db.with_face_data(id, |data, _| data.to_vec()) {
			let handle = fonts.add(Font::from_bytes(bytes));
			regular_handle.get_or_insert(handle);
		}
	}
	Some((family, regular_handle?))
}
