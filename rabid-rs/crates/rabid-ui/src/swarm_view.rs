//! The swarm panel (TUI Alt+S, `/swarm`): send one prompt to several models at
//! once and watch their answers stream side by side. A prompt field, a model
//! checklist (session model preselected) and one card per model with its
//! status. Enter runs, Shift+Enter is a new line, Stop cancels, Esc closes
//! (cancelling a run of this host). Runs of the agent's `swarm` tool show
//! here too. Data from `get_swarm_models` / `swarm_run` / `swarm_event` frames.

use std::collections::HashMap;

use bevy::{
	input::keyboard::{Key, KeyboardInput},
	input_focus::{FocusCause, FocusedInput, InputFocus},
	prelude::*,
	text::{EditableText, TextCursorStyle},
	ui_widgets::TextInput,
};
use serde_json::Value;

use crate::{
	keys::composer_text,
	layout::Layout,
	session::{SessionId, Sessions, Swarm},
	sheet,
	theme::{self, Theme},
	util,
};

#[derive(Resource, Default)]
pub struct SwarmUi {
	session:   Option<SessionId>,
	layer:     Option<Entity>,
	field:     Option<Entity>,
	dynamic:   Option<Entity>,
	drawn:     u64,
	drawn_txt: u64,
	/// Answer text nodes by selector, updated in place while streaming.
	texts:     HashMap<String, Entity>,
}

#[derive(Component)]
struct SwarmPrompt {
	session: SessionId,
}

pub fn status_color(theme: &Theme, status: &str) -> Color {
	let p = &theme.p;
	match status {
		"streaming" => p.accent,
		"done" => p.ok,
		"error" => p.err,
		"aborted" => p.warn,
		_ => p.fg_faint,
	}
}

#[allow(clippy::too_many_arguments)]
pub fn render_swarm(
	mut commands: Commands,
	mut ui: ResMut<SwarmUi>,
	sessions: Res<Sessions>,
	layout: Res<Layout>,
	theme: Res<Theme>,
	mut focus: ResMut<InputFocus>,
	mut texts: Query<&mut Text>,
) {
	let focused = layout.session_of(layout.focus);
	let want = focused
		.filter(|id| sessions.get(*id).is_some_and(|s| s.swarm.open))
		.or_else(|| sessions.map.values().find(|s| s.swarm.open).map(|s| s.id));
	if want != ui.session {
		if let Some(layer) = ui.layer.take() {
			commands.entity(layer).try_despawn();
		}
		*ui = SwarmUi { session: want, drawn: u64::MAX, drawn_txt: u64::MAX, ..default() };
		let Some(id) = want else { return };
		let Some(session) = sessions.get(id) else {
			return;
		};
		build(&mut commands, &mut ui, id, &session.swarm.prompt, &theme);
		if let Some(field) = ui.field {
			focus.set(field, FocusCause::Auto);
		}
	}
	let (Some(id), Some(dynamic)) = (ui.session, ui.dynamic) else {
		return;
	};
	let Some(session) = sessions.get(id) else {
		return;
	};
	if let Some(field) = ui.field
		&& focus.get().is_none()
	{
		focus.set(field, FocusCause::Auto);
	}
	let swarm = &session.swarm;
	if ui.drawn != swarm.generation {
		ui.drawn = swarm.generation;
		ui.drawn_txt = swarm.gen_text;
		commands.entity(dynamic).despawn_related::<Children>();
		ui.texts = draw_dynamic(&mut commands, dynamic, id, swarm, &theme);
	} else if ui.drawn_txt != swarm.gen_text {
		ui.drawn_txt = swarm.gen_text;
		for (selector, entity) in &ui.texts {
			if let (Ok(mut text), Some(answer)) = (texts.get_mut(*entity), swarm.answers.get(selector))
			{
				text.0.clone_from(&answer.text);
			}
		}
	}
}

fn build(
	commands: &mut Commands,
	ui: &mut SwarmUi,
	session: SessionId,
	prompt: &str,
	theme: &Theme,
) {
	let p = &theme.p;
	let (layer, body) = sheet::spawn_sized(commands, theme, "Swarm", 46, 980.0);
	commands
		.entity(layer)
		.insert(crate::script::TestId("swarm-panel"))
		.observe(move |_close: On<sheet::SheetClose>, mut sessions: ResMut<Sessions>| {
			if let Some(s) = sessions.get_mut(session) {
				s.close_swarm();
			}
		});
	commands.spawn((
		theme.text(
			"One prompt to several models at once. Answers stay out of the conversation.",
			theme::META,
			p.fg_muted,
		),
		ChildOf(body),
	));
	let field = commands
		.spawn((
			Node {
				min_height: px(64),
				padding: UiRect::axes(px(12), px(10)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(theme::RADIUS),
				..default()
			},
			BackgroundColor(p.bg_inset),
			BorderColor::all(p.ring),
			TextInput,
			{
				let mut text = EditableText { allow_newlines: false, visible_lines: None, ..default() };
				text.queue_edit(bevy::text::TextEdit::Insert(prompt.into()));
				text
			},
			TextLayout { linebreak: LineBreak::WordOrCharacter, ..default() },
			theme.ui(15.0),
			TextColor(p.fg),
			TextCursorStyle { color: p.accent, selection_color: p.accent_muted, ..default() },
			SwarmPrompt { session },
			crate::script::TestId("swarm-prompt"),
			ChildOf(body),
		))
		.observe(on_prompt_key)
		.id();
	let dynamic = commands
		.spawn((
			Node { flex_direction: FlexDirection::Column, row_gap: px(10), ..default() },
			ChildOf(body),
		))
		.id();
	commands.spawn((
		theme.mono_text(
			"enter run · shift+enter new line · click models to pick · esc close",
			theme::META,
			p.fg_faint,
		),
		ChildOf(body),
	));
	ui.layer = Some(layer);
	ui.field = Some(field);
	ui.dynamic = Some(dynamic);
}

/// Buttons, the model checklist, and one card per answer.
fn draw_dynamic(
	commands: &mut Commands,
	parent: Entity,
	session: SessionId,
	swarm: &Swarm,
	theme: &Theme,
) -> HashMap<String, Entity> {
	let p = &theme.p;
	let mut texts = HashMap::new();
	// Actions.
	let bar = commands
		.spawn((
			Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
			ChildOf(parent),
		))
		.id();
	if swarm.running {
		let stop = sheet::button(commands, bar, theme, "Stop", false, true);
		commands
			.entity(stop)
			.insert(crate::script::TestId("swarm-stop"))
			.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
				click.propagate(false);
				if let Some(s) = sessions.get_mut(session) {
					s.swarm_abort();
				}
			});
		let who = if swarm.source == "tool" {
			"the agent's swarm is running"
		} else {
			"running"
		};
		commands.spawn((theme.mono_text(who, theme::META, p.accent), ChildOf(bar)));
	} else {
		let run = sheet::button(commands, bar, theme, "Run", true, false);
		commands
			.entity(run)
			.insert(crate::script::TestId("swarm-run"))
			.observe(
				move |mut click: On<PointerClick>,
				      fields: Query<(&EditableText, &SwarmPrompt)>,
				      mut sessions: ResMut<Sessions>| {
					click.propagate(false);
					let prompt = fields
						.iter()
						.find(|(_, f)| f.session == session)
						.map(|(t, _)| composer_text(t))
						.unwrap_or_default();
					if let Some(s) = sessions.get_mut(session) {
						s.swarm_run(&prompt);
					}
				},
			);
		if !swarm.order.is_empty() {
			let clear = sheet::button(commands, bar, theme, "Clear answers", false, false);
			commands.entity(clear).observe(
				move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
					click.propagate(false);
					if let Some(s) = sessions.get_mut(session) {
						s.swarm_reset();
					}
				},
			);
		}
		let picked = format!("{} of {} models", swarm.selected.len(), swarm.models.len());
		commands.spawn((theme.mono_text(picked, theme::META, p.fg_faint), ChildOf(bar)));
	}
	// Model checklist (hidden while a run shows its answers).
	if swarm.order.is_empty() {
		let list = commands
			.spawn((
				Node {
					flex_wrap: FlexWrap::Wrap,
					column_gap: px(6),
					row_gap: px(6),
					max_height: px(220),
					overflow: Overflow::scroll_y(),
					..default()
				},
				ScrollPosition::default(),
				ChildOf(parent),
			))
			.id();
		if swarm.models.is_empty() {
			commands.spawn((theme.text("Loading models…", theme::META, p.fg_muted), ChildOf(list)));
		}
		// Picked models first, then loaded local ones, then the catalogue order.
		let mut models: Vec<&Value> = swarm.models.iter().collect();
		models.sort_by_key(|m| {
			let selector = m
				.get("selector")
				.and_then(Value::as_str)
				.unwrap_or_default();
			let loaded = m.get("local").and_then(Value::as_bool) == Some(true)
				&& m.get("loaded").and_then(Value::as_bool) == Some(true);
			(!swarm.selected.iter().any(|s| s == selector), !loaded)
		});
		for model in models {
			let selector = model
				.get("selector")
				.and_then(Value::as_str)
				.unwrap_or_default()
				.to_owned();
			let on = swarm.selected.contains(&selector);
			let note = model
				.get("note")
				.and_then(Value::as_str)
				.unwrap_or_default();
			let chip = commands
				.spawn((
					theme::chip_node(),
					BorderColor::all(if on { p.accent } else { p.hair }),
					BackgroundColor(if on { p.accent_muted } else { Color::NONE }),
					crate::script::TestId("swarm-model"),
					ChildOf(list),
				))
				.id();
			commands.spawn((
				theme.mono_text(
					if on { "☑" } else { "☐" },
					theme::META,
					if on { p.accent } else { p.fg_faint },
				),
				Pickable::IGNORE,
				ChildOf(chip),
			));
			commands.spawn((
				theme.mono_text(selector.clone(), theme::META, p.fg),
				Pickable::IGNORE,
				ChildOf(chip),
			));
			if !note.is_empty() {
				commands.spawn((
					theme.mono_text(note, 11.0, p.fg_faint),
					Pickable::IGNORE,
					ChildOf(chip),
				));
			}
			commands.entity(chip).observe(
				move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
					click.propagate(false);
					if let Some(s) = sessions.get_mut(session) {
						s.swarm_toggle(&selector);
					}
				},
			);
		}
		return texts;
	}
	// Answers, side by side.
	let grid = commands
		.spawn((
			Node { flex_wrap: FlexWrap::Wrap, column_gap: px(10), row_gap: px(10), ..default() },
			ChildOf(parent),
		))
		.id();
	let width = match swarm.order.len() {
		1 => 100.0,
		2 | 4 => 48.5,
		_ => 32.0,
	};
	for selector in &swarm.order {
		let answer = swarm.answers.get(selector).cloned().unwrap_or_default();
		let card = commands
			.spawn((
				Node {
					flex_direction: FlexDirection::Column,
					row_gap: px(6),
					width: percent(width),
					max_height: px(420),
					padding: UiRect::all(px(10)),
					border: UiRect::all(px(1)),
					border_radius: theme::radius(theme::RADIUS),
					overflow: Overflow::scroll_y(),
					..default()
				},
				ScrollPosition::default(),
				BackgroundColor(p.bg_inset),
				BorderColor::all(status_color(theme, &answer.status)),
				ChildOf(grid),
			))
			.id();
		let head = commands
			.spawn((
				Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
				ChildOf(card),
			))
			.id();
		commands.spawn((
			theme.mono_text("●", theme::META, status_color(theme, &answer.status)),
			ChildOf(head),
		));
		commands.spawn((theme.mono_text(selector.clone(), theme::SEG, p.fg), ChildOf(head)));
		commands.spawn((
			theme.mono_text(answer.status.clone(), 11.0, status_color(theme, &answer.status)),
			ChildOf(head),
		));
		let text = commands
			.spawn((theme.text(answer.text.clone(), 14.0, p.fg), ChildOf(card)))
			.id();
		texts.insert(selector.clone(), text);
		if let Some(error) = &answer.error {
			let (line, _) = util::clip_lines(error, 3);
			commands.spawn((theme.mono_text(line, 12.0, p.err), ChildOf(card)));
		}
	}
	texts
}

fn on_prompt_key(
	mut on: On<FocusedInput<KeyboardInput>>,
	mut fields: Query<(&mut EditableText, &SwarmPrompt)>,
	keys: Res<ButtonInput<Key>>,
	mut sessions: ResMut<Sessions>,
) {
	if !on.input.state.is_pressed() || !matches!(on.input.logical_key, Key::Enter | Key::Escape) {
		return;
	}
	let Ok((mut text, prompt)) = fields.get_mut(on.focused_entity) else {
		return;
	};
	on.propagate(false);
	if on.input.logical_key == Key::Escape {
		// The field takes Esc, so the sheet's own Esc never fires: close here.
		if let Some(s) = sessions.get_mut(prompt.session) {
			s.close_swarm();
		}
		return;
	}
	if keys.pressed(Key::Shift) {
		text.queue_edit(bevy::text::TextEdit::Insert("\n".into()));
		return;
	}
	let value = composer_text(&text);
	if let Some(s) = sessions.get_mut(prompt.session)
		&& !s.swarm.running
	{
		s.swarm_run(&value);
	}
}
