//! "Switch Model": the TUI model picker
//! (`packages/tui/src/overlays/model-picker.ts`) as a sheet. A search field
//! filters as you type (exact id, then contiguous, then fuzzy matches),
//! ↑↓ / PgUp / PgDn / Home / End move, Enter switches the session model, Esc
//! clears the search and then closes; the ×, a click outside, or a click on a
//! row work too.

use bevy::{
	input::keyboard::{Key, KeyboardInput},
	input_focus::{FocusCause, FocusedInput, InputFocus},
	prelude::*,
	text::{EditableText, TextCursorStyle},
	ui_widgets::TextInput,
};
use serde_json::Value;

use crate::{
	keys::{composer_text, set_composer_text},
	layout::Layout,
	session::{SessionId, Sessions},
	sheet,
	theme::{self, Theme},
	util,
};

const STATUS_HINT: &str = "Session-only switch — role models stay unchanged";
/// Rows moved by PgUp / PgDn.
const PAGE: usize = 8;

/// One model, flattened for display and search.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
	pub selector: String,
	name:         String,
	provider:     String,
	meta:         String,
}

impl Row {
	fn from(model: &Value) -> Option<Self> {
		let provider = model.get("provider")?.as_str()?.to_owned();
		let id = model.get("id")?.as_str()?.to_owned();
		let name = model
			.get("name")
			.and_then(Value::as_str)
			.unwrap_or(&id)
			.to_owned();
		let mut meta = Vec::new();
		if let Some(ctx) = model
			.get("contextWindow")
			.and_then(Value::as_f64)
			.filter(|c| *c > 0.0)
		{
			meta.push(format!("{} ctx", util::fmt_tokens(ctx)));
		}
		if let Some(out) = model
			.get("maxTokens")
			.and_then(Value::as_f64)
			.filter(|c| *c > 0.0)
		{
			meta.push(format!("{} out", util::fmt_tokens(out)));
		}
		if model.get("reasoning").and_then(Value::as_bool) == Some(true) {
			meta.push("reasoning".into());
		}
		if model
			.get("input")
			.and_then(Value::as_array)
			.is_some_and(|i| i.iter().any(|v| v.as_str() == Some("image")))
		{
			meta.push("vision".into());
		}
		Some(Self { selector: format!("{provider}/{id}"), name, provider, meta: meta.join(" · ") })
	}
}

/// Collapse punctuation so `qwen3.6-35b` matches `qwen3635b` and `qwen 3.6`.
fn compact(s: &str) -> String {
	s.chars()
		.filter(char::is_ascii_alphanumeric)
		.flat_map(char::to_lowercase)
		.collect()
}

/// Subsequence match score (lower is better), or `None`.
fn fuzzy(hay: &str, needle: &str) -> Option<usize> {
	let mut gaps = 0;
	let mut last: Option<usize> = None;
	let mut chars = hay.char_indices();
	for n in needle.chars() {
		let (i, _) = chars.by_ref().find(|(_, h)| *h == n)?;
		if let Some(l) = last {
			gaps += i - l - 1;
		}
		last = Some(i);
	}
	Some(gaps)
}

/// The TUI's ranking: exact id/selector, then contiguous (punctuation-blind)
/// matches, then fuzzy-only; the catalogue order settles ties.
pub fn rank(rows: &[Row], query: &str) -> Vec<usize> {
	let q = query.trim().to_lowercase();
	if q.is_empty() {
		return (0..rows.len()).collect();
	}
	let cq = compact(&q);
	let mut scored: Vec<(u8, usize, usize)> = rows
		.iter()
		.enumerate()
		.filter_map(|(i, r)| {
			let sel = r.selector.to_lowercase();
			let id = sel
				.split_once('/')
				.map_or(sel.as_str(), |(_, id)| id)
				.to_owned();
			let hay = format!("{sel} {}", r.name.to_lowercase());
			if sel == q || id == q {
				return Some((0, 0, i));
			}
			if hay.contains(&q) || (!cq.is_empty() && compact(&hay).contains(&cq)) {
				return Some((1, 0, i));
			}
			fuzzy(&compact(&hay), &cq)
				.filter(|_| !cq.is_empty())
				.map(|gaps| (2, gaps, i))
		})
		.collect();
	scored.sort();
	scored.into_iter().map(|(_, _, i)| i).collect()
}

#[derive(Resource, Default)]
pub struct PickerUi {
	session:     Option<SessionId>,
	layer:       Option<Entity>,
	field:       Option<Entity>,
	list:        Option<Entity>,
	detail:      Option<Entity>,
	count:       Option<Entity>,
	placeholder: Option<Entity>,
	rows:        Vec<Row>,
	current:     Option<String>,
	query:       String,
	pub hits:    Vec<usize>,
	pub sel:     usize,
	drawn:       Option<(Vec<usize>, usize)>,
}

impl PickerUi {
	fn step(&mut self, delta: isize) {
		if self.hits.is_empty() {
			return;
		}
		let last = self.hits.len() as isize - 1;
		self.sel = (self.sel as isize + delta).clamp(0, last) as usize;
	}

	fn chosen(&self) -> Option<String> {
		self
			.hits
			.get(self.sel)
			.and_then(|&i| self.rows.get(i))
			.map(|r| r.selector.clone())
	}

	/// Selection on the current model when the search is empty, else the best
	/// hit.
	fn reset_selection(&mut self) {
		self.sel = if self.query.trim().is_empty() {
			self
				.hits
				.iter()
				.position(|&i| Some(&self.rows[i].selector) == self.current.as_ref())
				.unwrap_or(0)
		} else {
			0
		};
	}
}

/// Open, refresh and close the picker sheet from session state.
#[allow(clippy::too_many_arguments)]
pub fn render_model_picker(
	mut commands: Commands,
	mut ui: ResMut<PickerUi>,
	sessions: Res<Sessions>,
	layout: Res<Layout>,
	theme: Res<Theme>,
	mut focus: ResMut<InputFocus>,
	fields: Query<&EditableText>,
	mut scrolls: Query<&mut ScrollPosition>,
) {
	let focused = layout.session_of(layout.focus);
	let want = focused
		.filter(|id| sessions.get(*id).is_some_and(|s| s.model_picker.is_some()))
		.or_else(|| {
			sessions
				.map
				.values()
				.find(|s| s.model_picker.is_some())
				.map(|s| s.id)
		});

	if want != ui.session {
		if let Some(layer) = ui.layer.take() {
			commands.entity(layer).try_despawn();
		}
		*ui = PickerUi::default();
		let Some(id) = want else { return };
		let Some(picker) = sessions.get(id).and_then(|s| s.model_picker.as_ref()) else {
			return;
		};
		ui.session = Some(id);
		ui.rows = picker.models.iter().filter_map(Row::from).collect();
		ui.current = picker.current.clone();
		ui.hits = rank(&ui.rows, "");
		ui.reset_selection();
		build(&mut commands, &mut ui, id, &theme);
		if let Some(field) = ui.field {
			focus.set(field, FocusCause::Auto);
		}
		return;
	}
	let Some(field) = ui.field else { return };
	// Esc in the field drops focus (the text input's default); keep typing in
	// the search.
	if focus.get().is_none() {
		focus.set(field, FocusCause::Auto);
	}
	if let Ok(text) = fields.get(field) {
		let query = composer_text(text);
		if query != ui.query {
			ui.query = query;
			ui.hits = rank(&ui.rows, &ui.query);
			ui.reset_selection();
		}
	}
	let state = (ui.hits.clone(), ui.sel);
	if ui.drawn.as_ref() == Some(&state) {
		return;
	}
	ui.drawn = Some(state);
	if let Some(placeholder) = ui.placeholder {
		commands.entity(placeholder).insert(if ui.query.is_empty() {
			Visibility::Inherited
		} else {
			Visibility::Hidden
		});
	}
	draw_rows(&mut commands, &ui, &theme);
	// Keep the selection in view (rows are 52 px; the list shows about eight).
	if let Some(list) = ui.list
		&& let Ok(mut scroll) = scrolls.get_mut(list)
	{
		let row = 52.0;
		let top = ui.sel as f32 * row;
		let view = row * 7.0;
		if top < scroll.0.y {
			scroll.0.y = top;
		} else if top + row > scroll.0.y + view {
			scroll.0.y = top + row - view;
		}
	}
}

fn build(commands: &mut Commands, ui: &mut PickerUi, session: SessionId, theme: &Theme) {
	let p = &theme.p;
	let (layer, body) = sheet::spawn_sized(commands, theme, "Switch Model", 46, 680.0);
	commands.entity(layer).insert(ModelPickerLayer).observe(
		move |_close: On<sheet::SheetClose>, mut sessions: ResMut<Sessions>| {
			if let Some(s) = sessions.get_mut(session) {
				s.close_model_picker(None);
			}
		},
	);
	commands.spawn((theme.text(STATUS_HINT, theme::META, p.fg_muted), ChildOf(body)));
	// The field and its "Search models…" placeholder share a relative box.
	let field_box = commands
		.spawn((Node { flex_direction: FlexDirection::Column, ..default() }, ChildOf(body)))
		.id();
	let field = commands
		.spawn((
			Node {
				height: px(theme::TAP),
				padding: UiRect::axes(px(12), px(12)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(theme::RADIUS),
				..default()
			},
			BackgroundColor(p.bg_inset),
			BorderColor::all(p.ring),
			TextInput,
			EditableText { allow_newlines: false, ..default() },
			TextLayout::no_wrap(),
			theme.mono(15.0),
			TextColor(p.fg),
			TextCursorStyle { color: p.accent, selection_color: p.accent_muted, ..default() },
			ModelSearch { session },
			ChildOf(field_box),
		))
		.observe(on_search_key)
		.id();
	let placeholder = commands
		.spawn((
			Node { position_type: PositionType::Absolute, left: px(13), top: px(12), ..default() },
			theme.mono_text("Search models…", 15.0, p.fg_faint),
			Pickable::IGNORE,
			ChildOf(field_box),
		))
		.id();
	let count = commands
		.spawn((theme.mono_text("", theme::META, p.fg_faint), ChildOf(body)))
		.id();
	let list = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				height: px(52.0 * 7.0),
				overflow: Overflow::scroll_y(),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(theme::RADIUS),
				..default()
			},
			ScrollPosition::default(),
			BorderColor::all(p.hair),
			ChildOf(body),
		))
		.id();
	let detail = commands
		.spawn((
			Node { flex_direction: FlexDirection::Column, min_height: px(36), ..default() },
			ChildOf(body),
		))
		.id();
	commands.spawn((
		theme.mono_text(
			"↑↓ models · enter use for this session · type to search · esc close",
			theme::META,
			p.fg_faint,
		),
		ChildOf(body),
	));
	ui.layer = Some(layer);
	ui.field = Some(field);
	ui.list = Some(list);
	ui.detail = Some(detail);
	ui.count = Some(count);
	ui.placeholder = Some(placeholder);
}

/// Marks the picker's layer (for tests and Esc routing).
#[derive(Component)]
pub struct ModelPickerLayer;

#[derive(Component)]
struct ModelSearch {
	session: SessionId,
}

fn draw_rows(commands: &mut Commands, ui: &PickerUi, theme: &Theme) {
	let p = &theme.p;
	let (Some(list), Some(detail), Some(count), Some(session)) =
		(ui.list, ui.detail, ui.count, ui.session)
	else {
		return;
	};
	commands.entity(list).despawn_related::<Children>();
	commands.entity(detail).despawn_related::<Children>();
	commands
		.entity(count)
		.insert(Text::new(if ui.query.trim().is_empty() {
			format!("{} models", ui.rows.len())
		} else {
			format!("{} of {} models", ui.hits.len(), ui.rows.len())
		}));
	if ui.hits.is_empty() {
		commands.spawn((
			Node { padding: UiRect::all(px(14)), ..default() },
			theme.text("No models match", theme::BODY, p.fg_muted),
			ChildOf(list),
		));
		return;
	}
	for (pos, &i) in ui.hits.iter().enumerate() {
		let row = &ui.rows[i];
		let selected = pos == ui.sel;
		let current = ui.current.as_deref() == Some(row.selector.as_str());
		let selector = row.selector.clone();
		let entity = commands
			.spawn((
				Node {
					flex_direction: FlexDirection::Column,
					justify_content: JustifyContent::Center,
					height: px(52),
					flex_shrink: 0.0,
					padding: UiRect::axes(px(12), px(6)),
					border: UiRect::left(px(3)),
					..default()
				},
				BackgroundColor(if selected { p.wash } else { Color::NONE }),
				BorderColor::all(if selected { p.accent } else { Color::NONE }),
				ChildOf(list),
			))
			.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
				click.propagate(false);
				if let Some(s) = sessions.get_mut(session) {
					s.close_model_picker(Some(&selector));
				}
			})
			.id();
		let line = commands
			.spawn((
				Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
				Pickable::IGNORE,
				ChildOf(entity),
			))
			.id();
		commands.spawn((
			theme.mono_text(
				row.selector.clone(),
				theme::SEG,
				if selected { p.fg } else { p.fg_muted },
			),
			Pickable::IGNORE,
			ChildOf(line),
		));
		if current {
			commands.spawn((
				theme.mono_text("current", 11.0, p.accent),
				Pickable::IGNORE,
				ChildOf(line),
			));
		}
		commands.spawn((
			theme.text(row.name.clone(), 13.0, p.fg_faint),
			TextLayout::no_wrap(),
			Pickable::IGNORE,
			ChildOf(entity),
		));
	}
	if let Some(row) = ui.hits.get(ui.sel).and_then(|&i| ui.rows.get(i)) {
		commands.spawn((theme.text(row.name.clone(), theme::BODY, p.fg), ChildOf(detail)));
		let meta = if row.meta.is_empty() {
			row.provider.clone()
		} else {
			format!("{} · {}", row.provider, row.meta)
		};
		commands.spawn((theme.mono_text(meta, theme::META, p.fg_muted), ChildOf(detail)));
	}
}

fn on_search_key(
	mut on: On<FocusedInput<KeyboardInput>>,
	mut ui: ResMut<PickerUi>,
	mut fields: Query<(&mut EditableText, &ModelSearch)>,
	mut sessions: ResMut<Sessions>,
) {
	if !on.input.state.is_pressed() {
		return;
	}
	let Ok((mut text, search)) = fields.get_mut(on.focused_entity) else {
		return;
	};
	match &on.input.logical_key {
		Key::ArrowDown => ui.step(1),
		Key::ArrowUp => ui.step(-1),
		Key::PageDown => ui.step(PAGE as isize),
		Key::PageUp => ui.step(-(PAGE as isize)),
		Key::Home if ui.query.is_empty() => ui.sel = 0,
		Key::End if ui.query.is_empty() => ui.sel = ui.hits.len().saturating_sub(1),
		Key::Enter => {
			let choice = ui.chosen();
			if let Some(s) = sessions.get_mut(search.session) {
				s.close_model_picker(choice.as_deref());
			}
		},
		Key::Escape => {
			// Esc clears a search first (the TUI's "Clear search"), then closes.
			if composer_text(&text).is_empty() {
				if let Some(s) = sessions.get_mut(search.session) {
					s.close_model_picker(None);
				}
			} else {
				set_composer_text(&mut text, "");
			}
		},
		_ => return,
	}
	on.propagate(false);
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;

	fn rows() -> Vec<Row> {
		[
			json!({"provider": "deepseek", "id": "deepseek-flash", "name": "DeepSeek-V4.1-Flash", "contextWindow": 1000000}),
			json!({"provider": "deepseek", "id": "deepseek-v4-pro", "name": "DeepSeek-V4-Pro"}),
			json!({"provider": "local-llama", "id": "qwen3.6-35b-a3b-q5-k-m", "name": "Qwen3.6-35B-A3B", "reasoning": true, "input": ["text", "image"]}),
			json!({"provider": "local-llama", "id": "qwen3.8-27b", "name": "Qwen3.8-27B"}),
		]
		.iter()
		.filter_map(Row::from)
		.collect()
	}

	#[test]
	fn ranks_exact_then_contiguous_then_fuzzy() {
		let r = rows();
		let names = |q: &str| {
			rank(&r, q)
				.into_iter()
				.map(|i| r[i].selector.clone())
				.collect::<Vec<_>>()
		};
		assert_eq!(names("qwen3.8-27b")[0], "local-llama/qwen3.8-27b");
		assert_eq!(names("pro"), vec!["deepseek/deepseek-v4-pro"]);
		// Punctuation-blind: "qwen36" finds qwen3.6.
		assert_eq!(names("qwen36")[0], "local-llama/qwen3.6-35b-a3b-q5-k-m");
		// Fuzzy: "dsflash" is a subsequence of deepseek…flash.
		assert_eq!(names("dsflash"), vec!["deepseek/deepseek-flash"]);
		assert!(names("zzz").is_empty());
		assert_eq!(names("").len(), 4);
		assert!(r[2].meta.contains("vision") && r[2].meta.contains("reasoning"));
	}
}
