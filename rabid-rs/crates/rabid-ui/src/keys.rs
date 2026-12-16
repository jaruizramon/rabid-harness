//! The TUI's application shortcuts (`app.*` in
//! `packages/tui/src/app-keybindings.ts`), with the same default chords and the
//! same remaps from `<agent dir>/keybindings.yml`.
//!
//! The focused composer recognises a chord and sends a [`KeyAction`];
//! [`run_actions`] carries it out with access to everything an action touches.

use std::{io::Write as _, path::PathBuf, sync::Mutex};

use bevy::{
	input::keyboard::{Key, KeyboardInput},
	prelude::*,
	text::{EditableText, TextEdit},
};
use crossbeam_channel::{Receiver, Sender};
use serde_json::json;

use crate::{
	chat::{Composer, ToolCards},
	session::{SendMode, SessionId, Sessions, ToastLevel},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Action {
	ThinkingCycle,
	ThinkingToggle,
	ModelCycleForward,
	ModelCycleBackward,
	ModelSelect,
	ModelSelectTemporary,
	ToolsExpand,
	ToolsToggleVisibility,
	EditorExternal,
	MessageFollowUp,
	Retry,
	MessageDequeue,
	CopyLine,
	CopyPrompt,
	PlanToggle,
	HistorySearch,
	AgentsHub,
	Swarm,
}

/// `(action id, default chords, what it does)`, in `/hotkeys` order.
const DEFAULTS: &[(Action, &str, &[&str], &str)] = &[
	(Action::ThinkingCycle, "app.thinking.cycle", &["shift+tab"], "Cycle thinking level"),
	(Action::ThinkingToggle, "app.thinking.toggle", &["ctrl+t"], "Show or hide thinking blocks"),
	(Action::ModelCycleForward, "app.model.cycleForward", &["ctrl+p"], "Cycle role models forward"),
	(
		Action::ModelCycleBackward,
		"app.model.cycleBackward",
		&["shift+ctrl+p"],
		"Cycle role models backward",
	),
	(Action::ModelSelect, "app.model.select", &["alt+m"], "Select a model"),
	(
		Action::ModelSelectTemporary,
		"app.model.selectTemporary",
		&["alt+p"],
		"Pick a model for this session",
	),
	(Action::ToolsExpand, "app.tools.expand", &["ctrl+o"], "Expand or collapse all tool output"),
	(
		Action::ToolsToggleVisibility,
		"app.tools.toggleVisibility",
		&["ctrl+shift+o"],
		"Show or hide tool activity",
	),
	(
		Action::EditorExternal,
		"app.editor.external",
		&["ctrl+g"],
		"Edit the draft in $VISUAL / $EDITOR",
	),
	(
		Action::MessageFollowUp,
		"app.message.followUp",
		&["ctrl+q", "ctrl+enter"],
		"Send as a follow-up",
	),
	(Action::Retry, "app.retry", &["f5", "alt+r"], "Retry the last failed turn"),
	(
		Action::MessageDequeue,
		"app.message.dequeue",
		&["alt+up", "shift+up"],
		"Pull the last queued message back",
	),
	(Action::CopyLine, "app.clipboard.copyLine", &["alt+shift+l"], "Copy the current line"),
	(Action::CopyPrompt, "app.clipboard.copyPrompt", &["alt+shift+c"], "Copy the whole prompt"),
	(Action::PlanToggle, "app.plan.toggle", &["alt+shift+p"], "Toggle plan mode"),
	(Action::HistorySearch, "app.history.search", &["ctrl+r"], "Search prompt history"),
	(Action::AgentsHub, "app.agents.hub", &["alt+a"], "Agent hub (/agents)"),
	(Action::Swarm, "app.swarm", &["alt+s"], "Swarm panel (/swarm)"),
];

/// Desktop-only keys, listed by `/hotkeys` after the remappable ones.
const FIXED: &[(&str, &str)] = &[
	("Enter / Shift+Enter", "Send / new line"),
	("Esc, then Enter", "While the agent works: steer with the typed prompt (Esc again cancels)"),
	("Ctrl+C", "Clear the draft (Up recalls it); on an empty draft, stop the agent"),
	("Up / Down", "Prompt history (on an empty or recalled draft)"),
	("/ then Tab or Enter", "Complete a slash command"),
	("Ctrl+.", "Show or hide artifacts"),
	("Ctrl+\\ / Ctrl+Shift+\\", "Split right / down"),
	("Ctrl+W", "Close pane"),
	("Ctrl+1…9, Ctrl+Alt+←/→", "Focus pane"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chord {
	ctrl:  bool,
	alt:   bool,
	shift: bool,
	sup:   bool,
	/// Lower-case key name: `p`, `enter`, `tab`, `up`, `f5`, …
	key:   String,
}

impl Chord {
	pub fn parse(text: &str) -> Option<Self> {
		let mut chord =
			Self { ctrl: false, alt: false, shift: false, sup: false, key: String::new() };
		for part in text.split('+').map(|p| p.trim().to_lowercase()) {
			match part.as_str() {
				"ctrl" | "control" => chord.ctrl = true,
				"alt" | "option" | "opt" => chord.alt = true,
				"shift" => chord.shift = true,
				"super" | "cmd" | "meta" | "win" => chord.sup = true,
				"" => {},
				key => chord.key = normalise(key),
			}
		}
		(!chord.key.is_empty()).then_some(chord)
	}

	fn label(&self) -> String {
		let mut parts = Vec::new();
		for (on, name) in
			[(self.ctrl, "Ctrl"), (self.alt, "Alt"), (self.shift, "Shift"), (self.sup, "Super")]
		{
			if on {
				parts.push(name.to_owned());
			}
		}
		let mut key = self.key.clone();
		if let Some(first) = key.get_mut(0..1) {
			first.make_ascii_uppercase();
		}
		parts.push(key);
		parts.join("+")
	}
}

fn normalise(key: &str) -> String {
	match key {
		"return" => "enter",
		"esc" => "escape",
		"arrowup" => "up",
		"arrowdown" => "down",
		"arrowleft" => "left",
		"arrowright" => "right",
		"del" => "delete",
		"pgup" => "pageup",
		"pgdown" => "pagedown",
		" " => "space",
		other => other,
	}
	.to_owned()
}

/// Names the pressed key can be matched by: the logical key, then the physical
/// one (Alt on macOS and some layouts turn letters into other characters).
fn key_names(input: &KeyboardInput) -> Vec<String> {
	let mut names = Vec::new();
	let logical = match &input.logical_key {
		Key::Character(c) => Some(c.to_lowercase()),
		Key::Enter => Some("enter".into()),
		Key::Tab => Some("tab".into()),
		Key::Escape => Some("escape".into()),
		Key::Space => Some("space".into()),
		Key::Backspace => Some("backspace".into()),
		Key::Delete => Some("delete".into()),
		Key::ArrowUp => Some("up".into()),
		Key::ArrowDown => Some("down".into()),
		Key::ArrowLeft => Some("left".into()),
		Key::ArrowRight => Some("right".into()),
		Key::Home => Some("home".into()),
		Key::End => Some("end".into()),
		Key::PageUp => Some("pageup".into()),
		Key::PageDown => Some("pagedown".into()),
		other => {
			let debug = format!("{other:?}").to_lowercase();
			(debug.starts_with('f') && debug[1..].chars().all(|c| c.is_ascii_digit())).then_some(debug)
		},
	};
	names.extend(logical);
	let code = format!("{:?}", input.key_code);
	if let Some(letter) = code.strip_prefix("Key") {
		names.push(letter.to_lowercase());
	} else if let Some(digit) = code.strip_prefix("Digit") {
		names.push(digit.to_owned());
	}
	names
}

#[derive(Resource)]
pub struct Keymap {
	bindings: Vec<(Chord, Action)>,
}

impl Keymap {
	pub fn load() -> Self {
		let overrides = agent_dir()
			.map(|d| d.join("keybindings.yml"))
			.and_then(|f| std::fs::read_to_string(f).ok())
			.map(|s| parse_yaml(&s))
			.unwrap_or_default();
		let mut bindings = Vec::new();
		for (action, id, defaults, _) in DEFAULTS {
			let chords: Vec<String> = match overrides.iter().find(|(k, _)| k == id) {
				Some((_, chords)) => chords.clone(),
				None => defaults.iter().map(|s| (*s).to_owned()).collect(),
			};
			for chord in chords.iter().filter_map(|c| Chord::parse(c)) {
				bindings.push((chord, *action));
			}
		}
		Self { bindings }
	}

	pub fn action(&self, input: &KeyboardInput, keys: &ButtonInput<Key>) -> Option<Action> {
		let (ctrl, alt, shift, sup) = (
			keys.pressed(Key::Control),
			keys.pressed(Key::Alt),
			keys.pressed(Key::Shift),
			keys.pressed(Key::Super),
		);
		let names = key_names(input);
		self
			.bindings
			.iter()
			.find(|(c, _)| {
				c.ctrl == ctrl
					&& c.alt == alt
					&& c.shift == shift
					&& c.sup == sup
					&& names.contains(&c.key)
			})
			.map(|(_, a)| *a)
	}

	/// The `/hotkeys` reference.
	pub fn reference(&self) -> String {
		let mut out = String::from("Keyboard shortcuts\n");
		for (action, id, _, what) in DEFAULTS {
			let chords: Vec<String> = self
				.bindings
				.iter()
				.filter(|(_, a)| a == action)
				.map(|(c, _)| c.label())
				.collect();
			let chords = if chords.is_empty() {
				"unbound".to_owned()
			} else {
				chords.join(", ")
			};
			out.push_str(&format!("{chords:<24} {what}  ({id})\n"));
		}
		for (keys, what) in FIXED {
			out.push_str(&format!("{keys:<24} {what}\n"));
		}
		out
	}
}

/// The harness's agent directory (`RABID_CODING_AGENT_DIR`, else
/// `~/.rabid/agent`).
fn agent_dir() -> Option<PathBuf> {
	if let Some(dir) = std::env::var_os("RABID_CODING_AGENT_DIR") {
		return Some(PathBuf::from(dir));
	}
	std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".rabid").join("agent"))
}

/// The flat `action.id: Chord` / `action.id: [A, B]` / `action.id: []` mapping
/// of `keybindings.yml`.
fn parse_yaml(text: &str) -> Vec<(String, Vec<String>)> {
	let unquote = |s: &str| s.trim().trim_matches(|c| c == '"' || c == '\'').to_owned();
	let mut out: Vec<(String, Vec<String>)> = Vec::new();
	let mut list_for: Option<usize> = None;
	for raw in text.lines() {
		let line = raw.split(" #").next().unwrap_or_default();
		if line.trim().is_empty() || line.trim_start().starts_with('#') {
			continue;
		}
		if let Some(item) = line.trim_start().strip_prefix("- ") {
			if let Some(i) = list_for {
				out[i].1.push(unquote(item));
			}
			continue;
		}
		list_for = None;
		let Some((key, value)) = line.split_once(':') else {
			continue;
		};
		let key = unquote(key);
		let value = value.trim();
		let chords = if value.is_empty() {
			list_for = Some(out.len());
			Vec::new()
		} else if let Some(inner) = value.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
			inner
				.split(',')
				.map(unquote)
				.filter(|s| !s.is_empty())
				.collect()
		} else {
			vec![unquote(value)]
		};
		out.push((key, chords));
	}
	out
}

#[derive(Message, Clone)]
pub struct KeyAction {
	pub session:  SessionId,
	pub composer: Entity,
	pub action:   Action,
}

/// Drafts coming back from `$VISUAL` / `$EDITOR`.
#[derive(Resource)]
pub struct ExternalEdits {
	tx: Sender<(Entity, String)>,
	rx: Mutex<Receiver<(Entity, String)>>,
}

impl Default for ExternalEdits {
	fn default() -> Self {
		let (tx, rx) = crossbeam_channel::unbounded();
		Self { tx, rx: Mutex::new(rx) }
	}
}

/// Shift+Space types a space in every text field. Bevy's text input only
/// inserts Space with no modifiers, so typing in capitals with Shift held
/// dropped the spaces.
pub fn shift_space(
	mut on: On<bevy::input_focus::FocusedInput<KeyboardInput>>,
	keys: Res<ButtonInput<Key>>,
	mut texts: Query<&mut EditableText>,
) {
	if on.focused_entity != on.original_event_target()
		|| !on.input.state.is_pressed()
		|| on.input.logical_key != Key::Space
		|| !keys.pressed(Key::Shift)
		|| keys.any_pressed([Key::Control, Key::Alt, Key::Super])
	{
		return;
	}
	let Ok(mut text) = texts.get_mut(on.focused_entity) else {
		return;
	};
	if text.is_composing() {
		return;
	}
	let typed = on
		.input
		.text
		.clone()
		.filter(|t| !t.is_empty())
		.unwrap_or_else(|| " ".into());
	text.queue_edit(TextEdit::Insert(typed));
	on.propagate(false);
}

pub fn composer_text(text: &EditableText) -> String {
	text.value().into_iter().collect()
}

pub fn set_composer_text(text: &mut EditableText, value: &str) {
	text.clear();
	if !value.is_empty() {
		text.queue_edit(TextEdit::Insert(value.into()));
	}
}

#[allow(clippy::too_many_arguments)]
pub fn run_actions(
	mut actions: MessageReader<KeyAction>,
	mut sessions: ResMut<Sessions>,
	mut cards: ResMut<ToolCards>,
	mut texts: Query<&mut EditableText, With<Composer>>,
	mut clipboard: ResMut<bevy::clipboard::Clipboard>,
	external: Res<ExternalEdits>,
) {
	for KeyAction { session: id, composer, action } in actions.read().cloned() {
		let Some(session) = sessions.get_mut(id) else {
			continue;
		};
		let Ok(mut text) = texts.get_mut(composer) else {
			continue;
		};
		let draft = composer_text(&text);
		match action {
			Action::ThinkingCycle => {
				session.command(json!({"type": "cycle_thinking_level"}), "Thinking level")
			},
			Action::ThinkingToggle => {
				cards.hide_thinking = !cards.hide_thinking;
				cards.toggled.clear();
				cards.generation += 1;
			},
			Action::ToolsExpand => {
				cards.expand_all = !cards.expand_all;
				cards.toggled.clear();
				cards.generation += 1;
			},
			Action::ToolsToggleVisibility => {
				cards.hide_tools = !cards.hide_tools;
				cards.generation += 1;
			},
			Action::ModelCycleForward => {
				session.command(json!({"type": "cycle_model", "direction": "forward"}), "Model")
			},
			Action::ModelCycleBackward => {
				session.command(json!({"type": "cycle_model", "direction": "backward"}), "Model")
			},
			Action::ModelSelect | Action::ModelSelectTemporary => session.pick_model(),
			Action::MessageFollowUp => {
				if !draft.trim().is_empty() {
					session.submit_as(&draft, Some(SendMode::FollowUp));
					text.clear();
				}
			},
			Action::Retry => session.submit_as("/retry", None),
			// TUI-only commands (no RPC handler): sending them would hand the
			// literal text to the model. Say so until the desktop has them.
			Action::AgentsHub => session.open_hub(),
			Action::Swarm => session.open_swarm(),
			Action::PlanToggle => {
				let what = "Plan mode";
				session.flash(format!("{what} is not in the desktop app yet"), ToastLevel::Warn);
			},
			// The text comes back once the harness confirms the removal.
			Action::MessageDequeue => {
				if !session.dequeue() {
					session.flash("Nothing queued that can be taken back", ToastLevel::Info);
				}
			},
			Action::HistorySearch => session.pick_history(&draft),
			Action::CopyPrompt | Action::CopyLine => {
				let copied = if action == Action::CopyPrompt {
					draft.clone()
				} else {
					let cursor = text
						.editor()
						.raw_selection()
						.focus()
						.index()
						.min(draft.len());
					let start = draft[..cursor].rfind('\n').map_or(0, |i| i + 1);
					let end = draft[cursor..]
						.find('\n')
						.map_or(draft.len(), |i| cursor + i);
					draft[start..end].to_owned()
				};
				match clipboard.set_text(copied) {
					Ok(()) => session.flash("Copied", ToastLevel::Info),
					Err(error) => session.flash(format!("Copy failed: {error:?}"), ToastLevel::Err),
				}
			},
			Action::EditorExternal => {
				open_external_editor(composer, draft, external.tx.clone(), session)
			},
		}
	}
	// Drafts edited externally.
	let rx = external.rx.lock().expect("external edits lock");
	while let Ok((composer, value)) = rx.try_recv() {
		if let Ok(mut text) = texts.get_mut(composer) {
			set_composer_text(&mut text, value.trim_end_matches('\n'));
		}
	}
}

/// `Ctrl+G`: edit the draft in `$VISUAL` / `$EDITOR`. A terminal editor (vim,
/// nano, …) needs a terminal window: it runs in `x-terminal-emulator` (or
/// `$TERMINAL`).
fn open_external_editor(
	composer: Entity,
	draft: String,
	tx: Sender<(Entity, String)>,
	session: &mut crate::session::Session,
) {
	let Some(editor) = std::env::var("VISUAL")
		.ok()
		.or_else(|| std::env::var("EDITOR").ok())
		.filter(|e| !e.trim().is_empty())
	else {
		session.flash("Set $VISUAL or $EDITOR to edit the draft externally", ToastLevel::Warn);
		return;
	};
	let path = std::env::temp_dir().join(format!(
		"rabid-draft-{}-{}.md",
		std::process::id(),
		composer.to_bits()
	));
	if let Err(error) = std::fs::File::create(&path).and_then(|mut f| f.write_all(draft.as_bytes()))
	{
		session.flash(format!("Could not write the draft: {error}"), ToastLevel::Err);
		return;
	}
	std::thread::spawn(move || {
		let program = editor
			.split_whitespace()
			.next()
			.unwrap_or_default()
			.rsplit('/')
			.next()
			.unwrap_or_default()
			.to_owned();
		let gui = [
			"code",
			"codium",
			"subl",
			"gedit",
			"kate",
			"zed",
			"mousepad",
			"gnome-text-editor",
			"xed",
			"atom",
		]
		.contains(&program.as_str());
		let quoted = format!("'{}'", path.display().to_string().replace('\'', r"'\''"));
		let script = format!("{editor} {quoted}");
		let status = if gui {
			std::process::Command::new("sh")
				.arg("-c")
				.arg(&script)
				.status()
		} else {
			let terminal = std::env::var("TERMINAL").unwrap_or_else(|_| "x-terminal-emulator".into());
			std::process::Command::new(terminal)
				.arg("-e")
				.arg("sh")
				.arg("-c")
				.arg(&script)
				.status()
		};
		if status.is_ok_and(|s| s.success())
			&& let Ok(value) = std::fs::read_to_string(&path)
		{
			let _ = tx.send((composer, value));
		}
		let _ = std::fs::remove_file(&path);
	});
}

/// Put text a local dialog chose (history search) into that session's composer.
pub fn apply_compose(
	mut sessions: ResMut<Sessions>,
	mut texts: Query<(&Composer, &mut EditableText)>,
) {
	for (composer, mut text) in &mut texts {
		let Some(session) = sessions.get_mut(composer.session) else {
			continue;
		};
		if let Some(value) = session.compose.take() {
			set_composer_text(&mut text, &value);
		}
		// Queued messages taken back: after the draft, not over it.
		if let Some(value) = session.compose_append.take() {
			let draft = composer_text(&text);
			let joined = if draft.trim().is_empty() {
				value
			} else {
				format!("{draft}\n\n{value}")
			};
			set_composer_text(&mut text, &joined);
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_chords_and_yaml() {
		let c = Chord::parse("Shift+Ctrl+P").unwrap();
		assert!(c.ctrl && c.shift && !c.alt && c.key == "p");
		assert_eq!(Chord::parse("F5").unwrap().key, "f5");
		let y = parse_yaml(
			"app.model.cycleForward: Ctrl+P\napp.history.search: []\napp.retry:\n  - F5\n  - \
			 \"Alt+R\"\n# note\n",
		);
		assert_eq!(y[0], ("app.model.cycleForward".into(), vec!["Ctrl+P".into()]));
		assert_eq!(y[1], ("app.history.search".into(), vec![]));
		assert_eq!(y[2], ("app.retry".into(), vec!["F5".into(), "Alt+R".into()]));
	}
}
