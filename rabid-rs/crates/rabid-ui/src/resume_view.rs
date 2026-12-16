//! "Resume": the TUI session picker (`/resume`) as a sheet. Saved
//! conversations of this project, newest first (Tab switches to every
//! project's); typing filters by title, first message and folder; ↑↓ /
//! PgUp / PgDn move, Enter or a click reopens it here, Esc clears the search
//! and then closes. Data from `list_sessions`; the switch is `switch_session`.

use std::time::{SystemTime, UNIX_EPOCH};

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

const ROW: f32 = 56.0;
const VISIBLE: f32 = 7.0;
const PAGE: isize = 8;

/// One saved session, flattened for display and search.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
	pub path: String,
	title:    String,
	cwd:      String,
	modified: f64,
	messages: i64,
	status:   String,
	hay:      String,
}

impl Row {
	fn from(v: &Value) -> Option<Self> {
		let path = v.get("path")?.as_str()?.to_owned();
		let s = |k: &str| {
			v.get(k)
				.and_then(Value::as_str)
				.unwrap_or_default()
				.trim()
				.to_owned()
		};
		let title = [s("title"), s("firstMessage").replace('\n', " ")]
			.into_iter()
			.find(|t| !t.is_empty())
			.unwrap_or_else(|| "(empty conversation)".into());
		let cwd = s("cwd");
		let hay = format!("{} {} {}", title, s("firstMessage"), cwd).to_lowercase();
		Some(Self {
			path,
			title,
			cwd,
			modified: v.get("modified").and_then(Value::as_f64).unwrap_or(0.0),
			messages: v.get("messageCount").and_then(Value::as_i64).unwrap_or(0),
			status: s("status"),
			hay,
		})
	}
}

/// Every word of the query appears somewhere; the list order (pinned, then
/// newest) is kept.
pub fn filter(rows: &[Row], query: &str) -> Vec<usize> {
	let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
	rows
		.iter()
		.enumerate()
		.filter(|(_, r)| words.iter().all(|w| r.hay.contains(w.as_str())))
		.map(|(i, _)| i)
		.collect()
}

/// "3m ago", "5h ago", "2d ago", "4w ago".
pub fn ago(ms: f64, now_ms: f64) -> String {
	let secs = ((now_ms - ms) / 1000.0).max(0.0) as u64;
	match secs {
		0..60 => "just now".into(),
		60..3600 => format!("{}m ago", secs / 60),
		3600..86_400 => format!("{}h ago", secs / 3600),
		86_400..1_209_600 => format!("{}d ago", secs / 86_400),
		_ => format!("{}w ago", secs / 604_800),
	}
}

#[derive(Resource, Default)]
pub struct ResumeUi {
	session:     Option<SessionId>,
	all:         bool,
	layer:       Option<Entity>,
	field:       Option<Entity>,
	list:        Option<Entity>,
	count:       Option<Entity>,
	placeholder: Option<Entity>,
	rows:        Vec<Row>,
	current:     Option<String>,
	query:       String,
	hits:        Vec<usize>,
	sel:         usize,
	drawn:       Option<(Vec<usize>, usize)>,
}

impl ResumeUi {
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
			.map(|r| r.path.clone())
	}
}

#[derive(Component)]
struct ResumeSearch {
	session: SessionId,
}

#[allow(clippy::too_many_arguments)]
pub fn render_resume(
	mut commands: Commands,
	mut ui: ResMut<ResumeUi>,
	sessions: Res<Sessions>,
	layout: Res<Layout>,
	theme: Res<Theme>,
	mut focus: ResMut<InputFocus>,
	fields: Query<&EditableText>,
	mut scrolls: Query<&mut ScrollPosition>,
) {
	let focused = layout.session_of(layout.focus);
	let want = focused
		.filter(|id| sessions.get(*id).is_some_and(|s| s.resume.is_some()))
		.or_else(|| {
			sessions
				.map
				.values()
				.find(|s| s.resume.is_some())
				.map(|s| s.id)
		});
	let want_all = want
		.and_then(|id| sessions.get(id))
		.and_then(|s| s.resume.as_ref())
		.map(|r| r.all);

	if want != ui.session || (want.is_some() && want_all != Some(ui.all)) {
		if let Some(layer) = ui.layer.take() {
			commands.entity(layer).try_despawn();
		}
		*ui = ResumeUi::default();
		let Some(id) = want else { return };
		let Some(list) = sessions.get(id).and_then(|s| s.resume.as_ref()) else {
			return;
		};
		ui.session = Some(id);
		ui.all = list.all;
		ui.rows = list.sessions.iter().filter_map(Row::from).collect();
		ui.current = list.current.clone();
		ui.hits = filter(&ui.rows, "");
		// Start on the newest session that is not the open one.
		ui.sel = ui
			.hits
			.iter()
			.position(|&i| Some(&ui.rows[i].path) != ui.current.as_ref())
			.unwrap_or(0);
		build(&mut commands, &mut ui, id, &theme);
		if let Some(field) = ui.field {
			focus.set(field, FocusCause::Auto);
		}
		return;
	}
	let Some(field) = ui.field else { return };
	if focus.get().is_none() {
		focus.set(field, FocusCause::Auto);
	}
	if let Ok(text) = fields.get(field) {
		let query = composer_text(text);
		if query != ui.query {
			ui.query = query;
			ui.hits = filter(&ui.rows, &ui.query);
			ui.sel = 0;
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
	if let Some(list) = ui.list
		&& let Ok(mut scroll) = scrolls.get_mut(list)
	{
		let top = ui.sel as f32 * ROW;
		let view = ROW * VISIBLE;
		if top < scroll.0.y {
			scroll.0.y = top;
		} else if top + ROW > scroll.0.y + view {
			scroll.0.y = top + ROW - view;
		}
	}
}

fn build(commands: &mut Commands, ui: &mut ResumeUi, session: SessionId, theme: &Theme) {
	let p = &theme.p;
	let title = if ui.all {
		"Resume · all projects"
	} else {
		"Resume · this project"
	};
	let (layer, body) = sheet::spawn_sized(commands, theme, title, 46, 760.0);
	commands
		.entity(layer)
		.insert(crate::script::TestId("resume-sheet"))
		.observe(move |_close: On<sheet::SheetClose>, mut sessions: ResMut<Sessions>| {
			if let Some(s) = sessions.get_mut(session) {
				s.close_resume(None);
			}
		});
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
			ResumeSearch { session },
			ChildOf(field_box),
		))
		.observe(on_search_key)
		.id();
	let placeholder = commands
		.spawn((
			Node { position_type: PositionType::Absolute, left: px(13), top: px(12), ..default() },
			theme.mono_text("Search conversations…", 15.0, p.fg_faint),
			Pickable::IGNORE,
			ChildOf(field_box),
		))
		.id();
	let bar = commands
		.spawn((
			Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
			ChildOf(body),
		))
		.id();
	let count = commands
		.spawn((theme.mono_text("", theme::META, p.fg_faint), ChildOf(bar)))
		.id();
	commands.spawn((Node { flex_grow: 1.0, ..default() }, ChildOf(bar)));
	let scope = sheet::button(
		commands,
		bar,
		theme,
		if ui.all {
			"This project only"
		} else {
			"All projects"
		},
		false,
		false,
	);
	let all = ui.all;
	commands
		.entity(scope)
		.insert(crate::script::TestId("resume-scope"))
		.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
			click.propagate(false);
			if let Some(s) = sessions.get_mut(session) {
				s.pick_resume(!all);
			}
		});
	let list = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				height: px(ROW * VISIBLE),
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
	commands.spawn((
		theme.mono_text(
			"↑↓ move · enter resume · tab all projects · type to search · esc close",
			theme::META,
			p.fg_faint,
		),
		ChildOf(body),
	));
	ui.layer = Some(layer);
	ui.field = Some(field);
	ui.list = Some(list);
	ui.count = Some(count);
	ui.placeholder = Some(placeholder);
}

fn draw_rows(commands: &mut Commands, ui: &ResumeUi, theme: &Theme) {
	let p = &theme.p;
	let (Some(list), Some(count), Some(session)) = (ui.list, ui.count, ui.session) else {
		return;
	};
	commands.entity(list).despawn_related::<Children>();
	let noun = if ui.rows.len() == 1 {
		"conversation"
	} else {
		"conversations"
	};
	commands
		.entity(count)
		.insert(Text::new(if ui.query.trim().is_empty() {
			format!("{} {noun}", ui.rows.len())
		} else {
			format!("{} of {} {noun}", ui.hits.len(), ui.rows.len())
		}));
	if ui.hits.is_empty() {
		let text = if ui.rows.is_empty() && !ui.all {
			"No saved conversations in this project. Tab shows every project's."
		} else {
			"No conversations match"
		};
		commands.spawn((
			Node { padding: UiRect::all(px(14)), ..default() },
			theme.text(text, theme::BODY, p.fg_muted),
			ChildOf(list),
		));
		return;
	}
	let now = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0.0, |d| d.as_millis() as f64);
	for (pos, &i) in ui.hits.iter().enumerate() {
		let row = &ui.rows[i];
		let selected = pos == ui.sel;
		let current = ui.current.as_deref() == Some(row.path.as_str());
		let path = row.path.clone();
		let entity = commands
			.spawn((
				Node {
					flex_direction: FlexDirection::Column,
					justify_content: JustifyContent::Center,
					row_gap: px(2),
					height: px(ROW),
					flex_shrink: 0.0,
					padding: UiRect::axes(px(12), px(6)),
					border: UiRect::left(px(3)),
					..default()
				},
				BackgroundColor(if selected { p.wash } else { Color::NONE }),
				BorderColor::all(if selected { p.accent } else { Color::NONE }),
				crate::script::TestId("resume-row"),
				ChildOf(list),
			))
			.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
				click.propagate(false);
				if let Some(s) = sessions.get_mut(session) {
					s.close_resume(Some(&path));
				}
			})
			.id();
		let (title, _) = util::clip_lines(&row.title, 1);
		let title: String = title.chars().take(110).collect();
		commands.spawn((
			theme.text(title, 14.0, if selected { p.fg } else { p.fg_muted }),
			TextLayout::no_wrap(),
			Pickable::IGNORE,
			ChildOf(entity),
		));
		let line = commands
			.spawn((
				Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
				Pickable::IGNORE,
				ChildOf(entity),
			))
			.id();
		let mut meta = vec![ago(row.modified, now), format!("{} msgs", row.messages)];
		if ui.all && !row.cwd.is_empty() {
			meta.push(util::short_path(std::path::Path::new(&row.cwd)));
		}
		commands.spawn((
			theme.mono_text(meta.join(" · "), 11.0, p.fg_faint),
			Pickable::IGNORE,
			ChildOf(line),
		));
		let (tag, color) = match (current, row.status.as_str()) {
			(true, _) => ("open", p.accent),
			(_, "interrupted" | "aborted") => ("interrupted", p.warn),
			(_, "error") => ("error", p.err),
			(_, "pending") => ("unfinished", p.warn),
			_ => ("", p.fg_faint),
		};
		if !tag.is_empty() {
			commands.spawn((theme.mono_text(tag, 11.0, color), Pickable::IGNORE, ChildOf(line)));
		}
	}
}

fn on_search_key(
	mut on: On<FocusedInput<KeyboardInput>>,
	mut ui: ResMut<ResumeUi>,
	mut fields: Query<(&mut EditableText, &ResumeSearch)>,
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
		Key::PageDown => ui.step(PAGE),
		Key::PageUp => ui.step(-PAGE),
		Key::Tab => {
			let all = ui.all;
			if let Some(s) = sessions.get_mut(search.session) {
				s.pick_resume(!all);
			}
		},
		Key::Enter => {
			let choice = ui.chosen();
			if let Some(s) = sessions.get_mut(search.session) {
				s.close_resume(choice.as_deref());
			}
		},
		Key::Escape => {
			if composer_text(&text).is_empty() {
				if let Some(s) = sessions.get_mut(search.session) {
					s.close_resume(None);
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

	#[test]
	fn filters_by_every_word_and_formats_age() {
		let rows: Vec<Row> = [
			json!({"path": "/a", "title": "Hedge cap fix", "firstMessage": "fix the hedge", "cwd": "/home/x/game"}),
			json!({"path": "/b", "firstMessage": "it's the three.js scene\nmore", "cwd": "/home/x/game"}),
			json!({"path": "/c", "firstMessage": "", "cwd": "/srv"}),
		]
		.iter()
		.filter_map(Row::from)
		.collect();
		assert_eq!(rows[1].title, "it's the three.js scene more");
		assert_eq!(rows[2].title, "(empty conversation)");
		assert_eq!(filter(&rows, ""), vec![0, 1, 2]);
		assert_eq!(filter(&rows, "three scene"), vec![1]);
		assert_eq!(filter(&rows, "GAME"), vec![0, 1]);
		assert!(filter(&rows, "zzz").is_empty());
		assert_eq!(ago(0.0, 30_000.0), "just now");
		assert_eq!(ago(0.0, 7_200_000.0), "2h ago");
		assert_eq!(ago(0.0, 3.0 * 86_400_000.0), "3d ago");
	}
}
