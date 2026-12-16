//! `extension_ui_request` dialogs: select (incl. tool approvals), confirm,
//! input, editor, ask. Answers go back as `extension_ui_response` (docs/rpc.md,
//! "Extension UI Sub-Protocol").

use std::collections::BTreeSet;

use bevy::{
	input::keyboard::{Key, KeyboardInput},
	input_focus::{FocusedInput, InputFocus},
	prelude::*,
	text::{EditableText, TextCursorStyle},
	ui_widgets::TextInput,
};
use serde_json::{Value, json};

use crate::{
	layout::Layout,
	session::{SessionId, Sessions},
	sheet,
	theme::{self, Theme},
};

#[derive(Resource, Default)]
pub struct DialogLayer {
	shown:    Option<(SessionId, String, u64)>,
	layer:    Option<Entity>,
	/// `AskState::generation` the shown dialog was built from: rebuild only when
	/// a selection changes (not on every mutable access to `AskState`, which
	/// rebuilt it each frame and wiped what was typed).
	ask_seen: u64,
}

/// State of an open `ask` dialog: selected labels per question.
#[derive(Resource, Default)]
pub struct AskState {
	id:         String,
	selected:   Vec<BTreeSet<String>>,
	multi:      Vec<bool>,
	generation: u64,
}

#[derive(Component)]
pub struct DialogInput {
	session:  SessionId,
	id:       String,
	/// `ask` free-text field for question `n`.
	question: Option<usize>,
}

#[derive(Component)]
struct AskOption {
	question: usize,
	label:    String,
}

/// Show the oldest pending dialog of the focused conversation first, else of
/// any conversation.
pub fn render_dialogs(
	mut commands: Commands,
	mut state: ResMut<DialogLayer>,
	mut ask: ResMut<AskState>,
	sessions: Res<Sessions>,
	layout: Res<Layout>,
	theme: Res<Theme>,
	mut focus: ResMut<InputFocus>,
	inputs: Query<(Entity, &EditableText, &DialogInput)>,
) {
	let focused = layout.session_of(layout.focus);
	let pick = focused
		.and_then(|id| sessions.get(id).filter(|s| !s.dialogs.is_empty()))
		.or_else(|| sessions.map.values().find(|s| !s.dialogs.is_empty()));
	let want = pick.and_then(|s| {
		let d = s.dialogs.front()?;
		Some((
			s.id,
			d.get("id")
				.and_then(Value::as_str)
				.unwrap_or_default()
				.to_owned(),
			s.gen_dialog,
		))
	});
	let same = match (&state.shown, &want) {
		(Some((s1, id1, _)), Some((s2, id2, _))) => s1 == s2 && id1 == id2,
		(None, None) => true,
		_ => false,
	};
	if same && ask.generation == state.ask_seen {
		return;
	}
	// Rebuilding the same dialog (an option was picked): keep what was typed in
	// its fields, and the field that had the keys.
	let mut typed: Vec<(Option<usize>, String, bool)> = Vec::new();
	if same {
		for (entity, text, input) in &inputs {
			let value: String = text.value().into_iter().collect();
			typed.push((input.question, value, focus.get() == Some(entity)));
		}
	}
	if let Some(layer) = state.layer.take() {
		commands.entity(layer).despawn();
	}
	state.shown.clone_from(&want);
	let (Some(session), Some((session_id, id, _))) = (pick, want) else {
		return;
	};
	let Some(dialog) = session.dialogs.front() else {
		return;
	};
	let method = dialog
		.get("method")
		.and_then(Value::as_str)
		.unwrap_or_default();
	let title = dialog
		.get("title")
		.and_then(Value::as_str)
		.unwrap_or(match method {
			"confirm" => "Confirm",
			"ask" => "Question",
			_ => "Input needed",
		});
	let title = format!("{title} · {}", session.title());
	let (layer, body) = sheet::spawn(&mut commands, &theme, &title, 60);
	state.layer = Some(layer);
	{
		// ×, scrim click or Esc: the dialog is cancelled. Dialogs sit above other
		// sheets (z 60): a hub or picker can ask for input.
		let id = id.clone();
		commands.entity(layer).observe(
			move |_close: On<sheet::SheetClose>, mut sessions: ResMut<Sessions>| {
				if let Some(s) = sessions.get_mut(session_id)
					&& s
						.dialogs
						.iter()
						.any(|d| d.get("id").and_then(Value::as_str) == Some(id.as_str()))
				{
					s.answer_dialog(&id, json!({"cancelled": true}));
				}
			},
		);
	}
	let p = &theme.p;
	if let Some(message) = dialog
		.get("message")
		.and_then(Value::as_str)
		.filter(|m| !m.is_empty())
	{
		commands.spawn((theme.text(message, theme::BODY, p.fg), ChildOf(body)));
	}
	match method {
		"select" => {
			let options = dialog
				.get("options")
				.and_then(Value::as_array)
				.cloned()
				.unwrap_or_default();
			let details = dialog
				.get("optionDetails")
				.and_then(Value::as_array)
				.cloned()
				.unwrap_or_default();
			for (i, option) in options.iter().enumerate() {
				let label = option.as_str().unwrap_or_default().to_owned();
				let meta = details
					.get(i)
					.and_then(|d| d.get("description"))
					.and_then(Value::as_str);
				let item = sheet::item(&mut commands, body, &theme, &label, meta);
				let id = id.clone();
				commands.entity(item).observe(
					move |_c: On<PointerClick>, mut sessions: ResMut<Sessions>| {
						if let Some(s) = sessions.get_mut(session_id) {
							s.answer_dialog(&id, json!({"value": label}));
						}
					},
				);
			}
			cancel_footer(&mut commands, body, &theme, session_id, &id);
		},
		"confirm" => {
			let footer = sheet::footer(&mut commands, body);
			let no = sheet::button(&mut commands, footer, &theme, "Cancel", false, false);
			let yes = sheet::button(&mut commands, footer, &theme, "Confirm", true, false);
			for (button, confirmed) in [(no, false), (yes, true)] {
				let id = id.clone();
				commands.entity(button).observe(
					move |_c: On<PointerClick>, mut sessions: ResMut<Sessions>| {
						if let Some(s) = sessions.get_mut(session_id) {
							s.answer_dialog(&id, json!({"confirmed": confirmed}));
						}
					},
				);
			}
		},
		"input" | "editor" => {
			let prefill = dialog
				.get("prefill")
				.or_else(|| dialog.get("text"))
				.and_then(Value::as_str)
				.unwrap_or_default();
			let placeholder = dialog
				.get("placeholder")
				.and_then(Value::as_str)
				.unwrap_or_default();
			if !placeholder.is_empty() {
				commands.spawn((theme.text(placeholder, theme::META, p.fg_muted), ChildOf(body)));
			}
			let input = text_field(&mut commands, body, &theme, prefill, method == "editor");
			commands.entity(input).insert(DialogInput {
				session:  session_id,
				id:       id.clone(),
				question: None,
			});
			focus.set(input, bevy::input_focus::FocusCause::Auto);
			let footer = sheet::footer(&mut commands, body);
			let cancel = sheet::button(&mut commands, footer, &theme, "Cancel", false, false);
			let submit = sheet::button(&mut commands, footer, &theme, "Submit", true, false);
			{
				let id = id.clone();
				commands.entity(cancel).observe(
					move |_c: On<PointerClick>, mut sessions: ResMut<Sessions>| {
						if let Some(s) = sessions.get_mut(session_id) {
							s.answer_dialog(&id, json!({"cancelled": true}));
						}
					},
				);
			}
			commands.entity(submit).observe(
				move |_c: On<PointerClick>,
				      inputs: Query<(&EditableText, &DialogInput)>,
				      mut sessions: ResMut<Sessions>| {
					submit_text(&inputs, &mut sessions);
				},
			);
		},
		"ask" => render_ask(
			&mut commands,
			body,
			&theme,
			dialog,
			session_id,
			&id,
			&mut ask,
			&mut focus,
			&typed,
		),
		_ => {},
	}
	state.ask_seen = ask.generation;
}

fn cancel_footer(
	commands: &mut Commands,
	body: Entity,
	theme: &Theme,
	session: SessionId,
	id: &str,
) {
	let footer = sheet::footer(commands, body);
	let cancel = sheet::button(commands, footer, theme, "Cancel", false, false);
	let id = id.to_owned();
	commands
		.entity(cancel)
		.observe(move |_c: On<PointerClick>, mut sessions: ResMut<Sessions>| {
			if let Some(s) = sessions.get_mut(session) {
				s.answer_dialog(&id, json!({"cancelled": true}));
			}
		});
}

fn text_field(
	commands: &mut Commands,
	parent: Entity,
	theme: &Theme,
	prefill: &str,
	multiline: bool,
) -> Entity {
	let p = &theme.p;
	commands
		.spawn((
			Node {
				min_height: px(if multiline { 120.0 } else { theme::TAP }),
				padding: UiRect::axes(px(12), px(10)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(theme::RADIUS),
				..default()
			},
			BackgroundColor(p.bg_inset),
			BorderColor::all(p.hair),
			TextInput,
			EditableText {
				allow_newlines: multiline,
				visible_lines: None,
				..EditableText::new(prefill)
			},
			TextLayout { linebreak: LineBreak::WordOrCharacter, ..default() },
			theme.ui(theme::BODY),
			TextColor(p.fg),
			TextCursorStyle { color: p.accent, selection_color: p.accent_muted, ..default() },
			ChildOf(parent),
		))
		.observe(on_field_key)
		.id()
}

/// Enter submits an `input` (Ctrl+Enter an `editor`); Esc cancels.
fn on_field_key(
	mut on: On<FocusedInput<KeyboardInput>>,
	keys: Res<ButtonInput<Key>>,
	inputs: Query<(&EditableText, &DialogInput)>,
	all: Query<(&EditableText, &DialogInput)>,
	mut sessions: ResMut<Sessions>,
) {
	if !on.input.state.is_pressed() {
		return;
	}
	let Ok((text, input)) = inputs.get(on.focused_entity) else {
		return;
	};
	match on.input.logical_key {
		Key::Enter
			if (!text.allow_newlines || keys.pressed(Key::Control)) && input.question.is_none() =>
		{
			on.propagate(false);
			submit_text(&all, &mut sessions);
		},
		Key::Escape => {
			on.propagate(false);
			if let Some(s) = sessions.get_mut(input.session) {
				s.answer_dialog(&input.id, json!({"cancelled": true}));
			}
		},
		_ => {},
	}
}

fn submit_text(inputs: &Query<(&EditableText, &DialogInput)>, sessions: &mut Sessions) {
	for (text, input) in inputs {
		if input.question.is_none() {
			let value: String = text.value().into_iter().collect();
			if let Some(s) = sessions.get_mut(input.session) {
				s.answer_dialog(&input.id, json!({"value": value}));
			}
			return;
		}
	}
}

#[allow(clippy::too_many_arguments)]
fn render_ask(
	commands: &mut Commands,
	body: Entity,
	theme: &Theme,
	dialog: &Value,
	session: SessionId,
	id: &str,
	ask: &mut AskState,
	focus: &mut InputFocus,
	typed: &[(Option<usize>, String, bool)],
) {
	let p = &theme.p;
	let questions = dialog
		.get("questions")
		.and_then(Value::as_array)
		.cloned()
		.unwrap_or_default();
	if ask.id != id {
		ask.id = id.to_owned();
		ask.multi = questions
			.iter()
			.map(|q| q.get("multi").and_then(Value::as_bool).unwrap_or(false))
			.collect();
		ask.selected = questions
			.iter()
			.map(|q| {
				// Pre-select the recommended option, as the TUI does.
				let mut set = BTreeSet::new();
				if let Some(r) = q.get("recommended").and_then(Value::as_u64)
					&& let Some(label) = q
						.pointer(&format!("/options/{r}/label"))
						.and_then(Value::as_str)
				{
					set.insert(label.to_owned());
				}
				set
			})
			.collect();
		ask.generation += 1;
	}
	for (qi, question) in questions.iter().enumerate() {
		if let Some(header) = question.get("header").and_then(Value::as_str) {
			let mut font = theme.ui(theme::META);
			font.weight = FontWeight::SEMIBOLD;
			commands.spawn((
				Text::new(header.to_uppercase()),
				font,
				TextColor(p.fg_muted),
				ChildOf(body),
			));
		}
		let text = question
			.get("question")
			.and_then(Value::as_str)
			.unwrap_or_default();
		commands.spawn((theme.text(text, theme::BODY, p.fg), ChildOf(body)));
		for option in question
			.get("options")
			.and_then(Value::as_array)
			.into_iter()
			.flatten()
		{
			let label = option
				.get("label")
				.and_then(Value::as_str)
				.unwrap_or_default()
				.to_owned();
			let selected = ask.selected.get(qi).is_some_and(|s| s.contains(&label));
			let mark = match (ask.multi.get(qi).copied().unwrap_or(false), selected) {
				(true, true) => "☑ ",
				(true, false) => "☐ ",
				(false, true) => "● ",
				(false, false) => "○ ",
			};
			let item = sheet::item(
				commands,
				body,
				theme,
				&format!("{mark}{label}"),
				option.get("description").and_then(Value::as_str),
			);
			if selected {
				commands
					.entity(item)
					.insert((BorderColor::all(p.accent), BackgroundColor(p.accent_muted)));
			}
			commands
				.entity(item)
				.insert(AskOption { question: qi, label });
			commands.entity(item).observe(
				|click: On<PointerClick>, options: Query<&AskOption>, mut ask: ResMut<AskState>| {
					let Ok(option) = options.get(click.entity) else {
						return;
					};
					let multi = ask.multi.get(option.question).copied().unwrap_or(false);
					let Some(set) = ask.selected.get_mut(option.question) else {
						return;
					};
					if !set.remove(&option.label) {
						if !multi {
							set.clear();
						}
						set.insert(option.label.clone());
					}
					ask.generation += 1;
				},
			);
		}
		commands
			.spawn((theme.text("Other (type an answer):", theme::META, p.fg_muted), ChildOf(body)));
		let kept = typed.iter().find(|(q, ..)| *q == Some(qi));
		let field = text_field(commands, body, theme, kept.map_or("", |(_, v, _)| v.as_str()), false);
		commands
			.entity(field)
			.insert(DialogInput { session, id: id.to_owned(), question: Some(qi) });
		// First build: the first field takes the keys. A rebuild: the field that
		// had them keeps them (none if focus was elsewhere, e.g. on an option).
		let had_focus = kept.is_some_and(|(_, _, f)| *f);
		if (typed.is_empty() && qi == 0) || had_focus {
			focus.set(field, bevy::input_focus::FocusCause::Auto);
		}
	}
	let footer = sheet::footer(commands, body);
	let cancel = sheet::button(commands, footer, theme, "Cancel", false, false);
	let submit = sheet::button(commands, footer, theme, "Submit", true, false);
	{
		let id = id.to_owned();
		commands.entity(cancel).observe(
			move |_c: On<PointerClick>, mut sessions: ResMut<Sessions>| {
				if let Some(s) = sessions.get_mut(session) {
					s.answer_dialog(&id, json!({"cancelled": true}));
				}
			},
		);
	}
	let question_ids: Vec<String> = questions
		.iter()
		.map(|q| {
			q.get("id")
				.and_then(Value::as_str)
				.unwrap_or_default()
				.to_owned()
		})
		.collect();
	let id = id.to_owned();
	commands.entity(submit).observe(
		move |_c: On<PointerClick>,
		      ask: Res<AskState>,
		      inputs: Query<(&EditableText, &DialogInput)>,
		      mut sessions: ResMut<Sessions>| {
			let mut answers = Vec::new();
			for (qi, qid) in question_ids.iter().enumerate() {
				let custom: String = inputs
					.iter()
					.find(|(_, d)| d.question == Some(qi))
					.map(|(t, _)| t.value().into_iter().collect())
					.unwrap_or_default();
				let custom = custom.trim().to_owned();
				let multi = ask.multi.get(qi).copied().unwrap_or(false);
				// A single-select takes an option or free text, not both: typed
				// text wins.
				let selected: Vec<String> = if !multi && !custom.is_empty() {
					Vec::new()
				} else {
					ask.selected
						.get(qi)
						.map(|s| s.iter().cloned().collect())
						.unwrap_or_default()
				};
				let mut answer = json!({"id": qid, "selectedOptions": selected});
				if !custom.is_empty() {
					answer["customInput"] = Value::String(custom);
				}
				answers.push(answer);
			}
			if let Some(s) = sessions.get_mut(session) {
				s.answer_dialog(&id, json!({"answers": answers}));
			}
		},
	);
}
