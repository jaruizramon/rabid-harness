//! Scripted UI tests: `rabid-rs --screenshot out.png --script steps.txt` drives
//! the offscreen app with synthetic keyboard and pointer input and checks what
//! is on screen. One step per line (`#` comments):
//!
//! ```text
//! wait 1.5                     seconds
//! wait-text Switch Model       until a UI text contains it (fails after 20 s)
//! wait-gone Switch Model       until no UI text contains it
//! type /model                  literal characters
//! key ctrl+t                   a chord: ctrl, shift, alt + enter, esc, tab, up, down,
//!                              pageup, pagedown, home, end, backspace, or a character
//! click-text DeepSeek-V4-Pro   click the centre of a text equal to it, else the first containing it
//! click 120 64                 click at logical pixels
//! click-id model-pill          click the centre of the node tagged `TestId("model-pill")`
//! expect-text current          a UI text contains it
//! expect-no-text No models
//! expect-input /model          the focused pane's composer contains it
//! expect-field /tmp             some text field (composer, search, directory) contains it
//! pick-folder /tmp             as if the Browse… folder chooser returned it
//! subagents fixture.json        replace the focused session's subagent snapshots
//! frame {"type": …}             feed a harness frame to the focused session
//! resume fixture.json            open /resume with a saved-session list fixture
//! drop path                       drop a file on the window (as from a file manager)
//! shot /tmp/x.png              save a screenshot
//! ```
//!
//! Prints `script: ok …` / `script: FAIL …` per check and exits 1 if any
//! failed.

use std::{collections::VecDeque, path::PathBuf};

use bevy::{
	camera::{ImageRenderTarget, NormalizedRenderTarget},
	input::{
		ButtonState,
		keyboard::{Key, KeyCode, KeyboardInput, NativeKeyCode},
	},
	picking::pointer::{Location, PointerAction, PointerButton, PointerId, PointerInput},
	prelude::*,
	render::view::screenshot::{Screenshot, save_to_disk},
	text::EditableText,
	ui::UiGlobalTransform,
};

use crate::{HeadlessTarget, chat::Composer};

#[derive(Clone, Debug)]
enum Step {
	Wait(f32),
	WaitText(String, bool),
	Type(String),
	Key(String),
	ClickText(String),
	ClickId(String),
	Click(Vec2),
	ExpectText(String, bool),
	ExpectInput(String),
	ExpectField(String),
	Shot(PathBuf),
	PickFolder(PathBuf),
	Subagents(PathBuf),
	Frame(String),
	Resume(PathBuf),
	Drop(PathBuf),
	/// `press left|middle|right <x y | text>`: the button goes down there.
	Press(PointerButton, Where),
	/// `move <x y | text>`
	Move(Where),
	/// `release left|middle|right`: where the pointer is.
	Release(PointerButton),
	/// `expect-selection <text>` / `expect-no-selection`
	ExpectSelection(Option<String>),
	/// `expect-scroll < px` / `expect-scroll > px`: the first transcript's
	/// offset.
	ExpectScroll(bool, f32),
	/// `key-down <key>` / `key-up <key>`: hold a key across steps (Ctrl for
	/// Ctrl+click).
	KeyHold(String, bool),
	/// `expect-opened <url>`: a link was opened (recorded, not launched).
	ExpectOpened(String),
}

/// A pointer position: logical px, or the centre of a text on screen.
#[derive(Clone, Debug)]
enum Where {
	At(Vec2),
	Text(String),
}

fn parse_where(arg: &str) -> Where {
	let v: Vec<f32> = arg
		.split_whitespace()
		.filter_map(|s| s.parse().ok())
		.collect();
	if v.len() == 2 && arg.split_whitespace().count() == 2 {
		Where::At(Vec2::new(v[0], v[1]))
	} else {
		Where::Text(arg.to_owned())
	}
}

fn parse_button(name: &str) -> Option<PointerButton> {
	match name {
		"left" => Some(PointerButton::Primary),
		"middle" => Some(PointerButton::Middle),
		"right" => Some(PointerButton::Secondary),
		_ => None,
	}
}

/// Extra state the script reads (a bundle: systems take at most 16
/// parameters).
#[derive(bevy::ecs::system::SystemParam)]
pub struct Extra<'w, 's> {
	picks:   Res<'w, crate::placeholder::FolderPicks>,
	select:  Res<'w, crate::select::TextSelect>,
	views:   Query<'w, 's, &'static ScrollPosition, With<crate::chat::TranscriptView>>,
	links:   Res<'w, crate::select::Links>,
	pointer: Local<'s, Vec2>,
}

fn parse(script: &str) -> Result<Vec<(usize, Step)>, String> {
	let mut steps = Vec::new();
	for (n, line) in script.lines().enumerate() {
		let line = line.trim();
		if line.is_empty() || line.starts_with('#') {
			continue;
		}
		let (cmd, arg) = line
			.split_once(' ')
			.map_or((line, ""), |(c, a)| (c, a.trim()));
		let arg = arg.to_owned();
		steps.push((n + 1, match cmd {
			"wait" => Step::Wait(
				arg.parse()
					.map_err(|_| format!("line {}: wait needs seconds", n + 1))?,
			),
			"wait-text" => Step::WaitText(arg, true),
			"wait-gone" => Step::WaitText(arg, false),
			"type" => Step::Type(arg),
			"key" => Step::Key(arg),
			"key-down" => Step::KeyHold(arg, true),
			"key-up" => Step::KeyHold(arg, false),
			"expect-opened" => Step::ExpectOpened(arg),
			"click-text" => Step::ClickText(arg),
			"click-id" => Step::ClickId(arg),
			"click" => {
				let v: Vec<f32> = arg
					.split_whitespace()
					.filter_map(|s| s.parse().ok())
					.collect();
				if v.len() != 2 {
					return Err(format!("line {}: click needs x y", n + 1));
				}
				Step::Click(Vec2::new(v[0], v[1]))
			},
			"expect-text" => Step::ExpectText(arg, true),
			"expect-no-text" => Step::ExpectText(arg, false),
			"expect-input" => Step::ExpectInput(arg),
			"expect-field" => Step::ExpectField(arg),
			"shot" => Step::Shot(PathBuf::from(arg)),
			"pick-folder" => Step::PickFolder(PathBuf::from(arg)),
			"subagents" => Step::Subagents(PathBuf::from(arg)),
			"frame" => Step::Frame(arg),
			"resume" => Step::Resume(PathBuf::from(arg)),
			"drop" => Step::Drop(PathBuf::from(arg)),
			"press" => {
				let (button, at) = arg.split_once(' ').unwrap_or((arg.as_str(), ""));
				let Some(button) = parse_button(button) else {
					return Err(format!("line {}: press left|middle|right <x y | text>", n + 1));
				};
				Step::Press(button, parse_where(at))
			},
			"move" => Step::Move(parse_where(&arg)),
			"release" => match parse_button(&arg) {
				Some(button) => Step::Release(button),
				None => return Err(format!("line {}: release left|middle|right", n + 1)),
			},
			"expect-selection" => Step::ExpectSelection(Some(arg)),
			"expect-no-selection" => Step::ExpectSelection(None),
			"expect-scroll" => {
				let (op, value) = arg.split_once(' ').unwrap_or(("", ""));
				match (op, value.trim().parse::<f32>()) {
					("<", Ok(v)) => Step::ExpectScroll(true, v),
					(">", Ok(v)) => Step::ExpectScroll(false, v),
					_ => return Err(format!("line {}: expect-scroll < px | > px", n + 1)),
				}
			},
			other => return Err(format!("line {}: unknown step `{other}`", n + 1)),
		}));
	}
	Ok(steps)
}

#[derive(Resource)]
pub struct Script {
	steps:    VecDeque<(usize, Step)>,
	/// Input to send on the next frame (key or button releases).
	pending:  Vec<Pending>,
	until:    f32,
	started:  Option<f32>,
	failures: usize,
	checks:   usize,
	done:     Option<f32>,
}

enum Pending {
	Keys(Vec<KeyboardInput>),
	Release(Location),
}

impl Script {
	pub fn load(path: &std::path::Path) -> Result<Self, String> {
		let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
		let steps = parse(&text)?;
		Ok(Self {
			steps:    steps.into_iter().collect(),
			pending:  Vec::new(),
			until:    0.0,
			started:  None,
			failures: 0,
			checks:   0,
			done:     None,
		})
	}
}

fn named_key(name: &str) -> (Key, KeyCode) {
	match name {
		"enter" | "return" => (Key::Enter, KeyCode::Enter),
		"esc" | "escape" => (Key::Escape, KeyCode::Escape),
		"tab" => (Key::Tab, KeyCode::Tab),
		"up" => (Key::ArrowUp, KeyCode::ArrowUp),
		"down" => (Key::ArrowDown, KeyCode::ArrowDown),
		"left" => (Key::ArrowLeft, KeyCode::ArrowLeft),
		"right" => (Key::ArrowRight, KeyCode::ArrowRight),
		"pageup" => (Key::PageUp, KeyCode::PageUp),
		"pagedown" => (Key::PageDown, KeyCode::PageDown),
		"home" => (Key::Home, KeyCode::Home),
		"end" => (Key::End, KeyCode::End),
		"backspace" => (Key::Backspace, KeyCode::Backspace),
		"ctrl" => (Key::Control, KeyCode::ControlLeft),
		"shift" => (Key::Shift, KeyCode::ShiftLeft),
		"alt" => (Key::Alt, KeyCode::AltLeft),
		"space" => (Key::Space, KeyCode::Space),
		c => (Key::Character(c.into()), KeyCode::Unidentified(NativeKeyCode::Unidentified)),
	}
}

fn key_event(
	key: Key,
	key_code: KeyCode,
	state: ButtonState,
	text: Option<String>,
) -> KeyboardInput {
	KeyboardInput {
		key_code,
		logical_key: key,
		state,
		text: text.map(Into::into),
		repeat: false,
		window: Entity::PLACEHOLDER,
	}
}

/// Tags a node so scripts can click it (`click-id`).
#[derive(Component)]
pub struct TestId(pub &'static str);

/// Where a `Where` is on screen, in logical px.
fn resolve(
	at: &Where,
	texts: &Query<(
		&Text,
		&ComputedNode,
		&UiGlobalTransform,
		&InheritedVisibility,
		Option<&Children>,
	)>,
	spans: &Query<&TextSpan>,
) -> Option<Vec2> {
	match at {
		Where::At(p) => Some(*p),
		Where::Text(needle) => screen_texts(texts, spans)
			.find(|(t, _)| t == needle)
			.or_else(|| screen_texts(texts, spans).find(|(t, _)| t.contains(needle.as_str())))
			.map(|(_, p)| p),
	}
}

/// Texts on screen: visible `Text` nodes (with their styled `TextSpan`
/// children, as Markdown writes them) and their centre.
fn screen_texts<'a>(
	texts: &'a Query<(
		&Text,
		&ComputedNode,
		&UiGlobalTransform,
		&InheritedVisibility,
		Option<&Children>,
	)>,
	spans: &'a Query<&TextSpan>,
) -> impl Iterator<Item = (String, Vec2)> + 'a {
	texts
		.iter()
		.filter(|(_, node, _, vis, _)| vis.get() && node.size().x > 0.0 && node.size().y > 0.0)
		.map(|(text, node, transform, _, children)| {
			let mut all = text.0.clone();
			for child in children.into_iter().flatten() {
				if let Ok(span) = spans.get(*child) {
					all.push_str(&span.0);
				}
			}
			(all, transform.translation * node.inverse_scale_factor())
		})
}

#[allow(clippy::too_many_arguments)]
pub fn run_script(
	mut commands: Commands,
	script: Option<ResMut<Script>>,
	time: Res<Time>,
	target: Option<Res<HeadlessTarget>>,
	texts: Query<(
		&Text,
		&ComputedNode,
		&UiGlobalTransform,
		&InheritedVisibility,
		Option<&Children>,
	)>,
	spans: Query<&TextSpan>,
	composers: Query<(&Composer, &EditableText)>,
	tagged: Query<(&TestId, &ComputedNode, &UiGlobalTransform, &InheritedVisibility)>,
	layout: Res<crate::layout::Layout>,
	mut keys: MessageWriter<KeyboardInput>,
	mut pointer: MessageWriter<PointerInput>,
	mut exit: MessageWriter<AppExit>,
	mut extra: Extra,
	fields: Query<&EditableText>,
	mut sessions: ResMut<crate::session::Sessions>,
	mut drops: MessageWriter<bevy::window::FileDragAndDrop>,
) {
	let Some(mut script) = script else { return };
	let now = time.elapsed_secs();
	let started = *script.started.get_or_insert(now);
	if let Some(done) = script.done {
		// Give the last screenshot time to land, then exit with the verdict.
		if now - done > 1.5 {
			info!("script: {} checks, {} failed", script.checks, script.failures);
			exit.write(if script.failures == 0 {
				AppExit::Success
			} else {
				AppExit::from_code(1)
			});
			script.done = Some(f32::INFINITY);
		}
		return;
	}
	let Some(target) = target else {
		error!("script: needs --screenshot (offscreen) mode");
		exit.write(AppExit::from_code(2));
		return;
	};
	let location = |position: Vec2| Location {
		target: NormalizedRenderTarget::Image(ImageRenderTarget {
			handle:       target.0.clone(),
			scale_factor: 1.0,
		}),
		position,
	};

	// Releases from last frame's presses.
	for pending in std::mem::take(&mut script.pending) {
		match pending {
			Pending::Keys(events) => {
				keys.write_batch(events);
			},
			Pending::Release(at) => {
				pointer.write(PointerInput::new(
					PointerId::Mouse,
					at,
					PointerAction::Release(PointerButton::Primary),
				));
			},
		}
	}
	if now < script.until {
		return;
	}
	let Some((line, step)) = script.steps.front().cloned() else {
		script.done = Some(now);
		return;
	};
	let check = |script: &mut Script, ok: bool, what: String| {
		script.checks += 1;
		if ok {
			info!("script: ok   line {line}: {what}");
		} else {
			script.failures += 1;
			error!("script: FAIL line {line}: {what}");
		}
	};
	match step {
		Step::Wait(secs) => script.until = now + secs,
		Step::WaitText(needle, present) => {
			let found = screen_texts(&texts, &spans).any(|(t, _)| t.contains(&needle));
			let what = format!("{}`{needle}`", if present { "" } else { "no " });
			if found != present {
				let since = script.started.unwrap_or(started);
				if now - since < 20.0 {
					return; // keep waiting on this step
				}
				check(&mut script, false, format!("timed out waiting for {what}"));
			} else {
				check(&mut script, true, format!("waited for {what}"));
			}
		},
		Step::Type(text) => {
			let events: Vec<KeyboardInput> = text
				.chars()
				.flat_map(|c| {
					// winit reports the space bar as a named key carrying " ".
					let (key, code) = if c == ' ' {
						(Key::Space, KeyCode::Space)
					} else {
						(
							Key::Character(c.to_string().into()),
							KeyCode::Unidentified(NativeKeyCode::Unidentified),
						)
					};
					[
						key_event(key.clone(), code, ButtonState::Pressed, Some(c.to_string())),
						key_event(key, code, ButtonState::Released, None),
					]
				})
				.collect();
			keys.write_batch(events);
		},
		Step::KeyHold(name, down) => {
			let (key, code) = named_key(&name.to_lowercase());
			let state = if down {
				ButtonState::Pressed
			} else {
				ButtonState::Released
			};
			keys.write(key_event(key, code, state, None));
		},
		Step::ExpectOpened(url) => {
			let opened = &extra.links.opened;
			check(&mut script, opened.contains(&url), format!("opened `{url}` (opened: {opened:?})"));
		},
		Step::Key(chord) => {
			let parts: Vec<String> = chord.to_lowercase().split('+').map(str::to_owned).collect();
			let names: Vec<(Key, KeyCode)> = parts.iter().map(|p| named_key(p)).collect();
			let text = |k: &Key| match k {
				Key::Character(c) if parts.len() == 1 => Some(c.to_string()),
				// The space bar types " " under Shift too.
				Key::Space => Some(" ".to_owned()),
				_ => None,
			};
			keys.write_batch(
				names
					.iter()
					.map(|(k, c)| key_event(k.clone(), *c, ButtonState::Pressed, text(k))),
			);
			script.pending.push(Pending::Keys(
				names
					.iter()
					.rev()
					.map(|(k, c)| key_event(k.clone(), *c, ButtonState::Released, None))
					.collect(),
			));
		},
		Step::ClickText(needle) => match screen_texts(&texts, &spans)
			.find(|(t, _)| *t == needle)
			.or_else(|| screen_texts(&texts, &spans).find(|(t, _)| t.contains(&needle)))
		{
			Some((_, at)) => {
				pointer.write(PointerInput::new(PointerId::Mouse, location(at), PointerAction::Move {
					delta: Vec2::ZERO,
				}));
				pointer.write(PointerInput::new(
					PointerId::Mouse,
					location(at),
					PointerAction::Press(PointerButton::Primary),
				));
				script.pending.push(Pending::Release(location(at)));
				script.until = now + 0.2;
			},
			None => check(&mut script, false, format!("no text `{needle}` to click")),
		},
		Step::ClickId(id) => match tagged
			.iter()
			.find(|(t, node, _, vis)| t.0 == id && vis.get() && node.size().x > 0.0)
		{
			Some((_, node, transform, _)) => {
				let at = transform.translation * node.inverse_scale_factor();
				pointer.write(PointerInput::new(PointerId::Mouse, location(at), PointerAction::Move {
					delta: Vec2::ZERO,
				}));
				pointer.write(PointerInput::new(
					PointerId::Mouse,
					location(at),
					PointerAction::Press(PointerButton::Primary),
				));
				script.pending.push(Pending::Release(location(at)));
				script.until = now + 0.2;
			},
			None => check(&mut script, false, format!("no node tagged `{id}` to click")),
		},
		Step::Click(at) => {
			pointer.write(PointerInput::new(PointerId::Mouse, location(at), PointerAction::Move {
				delta: Vec2::ZERO,
			}));
			pointer.write(PointerInput::new(
				PointerId::Mouse,
				location(at),
				PointerAction::Press(PointerButton::Primary),
			));
			script.pending.push(Pending::Release(location(at)));
			script.until = now + 0.2;
		},
		Step::ExpectText(needle, present) => {
			let found = screen_texts(&texts, &spans).any(|(t, _)| t.contains(&needle));
			check(
				&mut script,
				found == present,
				format!("{}text `{needle}`", if present { "" } else { "no " }),
			);
		},
		Step::ExpectInput(needle) => {
			let session = layout.session_of(layout.focus);
			let value = composers
				.iter()
				.find(|(c, _)| Some(c.session) == session)
				.map(|(_, t)| crate::keys::composer_text(t))
				.unwrap_or_default();
			check(
				&mut script,
				value.contains(&needle),
				format!("composer contains `{needle}` (it has `{value}`)"),
			);
		},
		Step::PickFolder(dir) => extra.picks.inject(dir),
		Step::Frame(json) => match (
			serde_json::from_str::<serde_json::Value>(&json),
			layout
				.session_of(layout.focus)
				.and_then(|id| sessions.get_mut(id)),
		) {
			(Ok(frame), Some(session)) => session.inject_frame(&frame),
			(Err(e), _) => check(&mut script, false, format!("bad frame json: {e}")),
			_ => check(&mut script, false, "no focused session for frame".into()),
		},
		Step::Press(button, at) => match resolve(&at, &texts, &spans) {
			Some(at) => {
				*extra.pointer = at;
				pointer.write(PointerInput::new(PointerId::Mouse, location(at), PointerAction::Move {
					delta: Vec2::ZERO,
				}));
				pointer.write(PointerInput::new(
					PointerId::Mouse,
					location(at),
					PointerAction::Press(button),
				));
				script.until = now + 0.15;
			},
			None => check(&mut script, false, format!("nowhere to press: {at:?}")),
		},
		Step::Move(at) => match resolve(&at, &texts, &spans) {
			Some(to) => {
				// In a few steps, as a hand would.
				let from = *extra.pointer;
				for i in 1..=4 {
					let p = from.lerp(to, i as f32 / 4.0);
					pointer.write(PointerInput::new(
						PointerId::Mouse,
						location(p),
						PointerAction::Move { delta: p - from },
					));
				}
				*extra.pointer = to;
				script.until = now + 0.15;
			},
			None => check(&mut script, false, format!("nowhere to move: {at:?}")),
		},
		Step::Release(button) => {
			let at = *extra.pointer;
			pointer.write(PointerInput::new(
				PointerId::Mouse,
				location(at),
				PointerAction::Release(button),
			));
			script.until = now + 0.15;
		},
		Step::ExpectSelection(want) => {
			let got = extra.select.text.clone();
			match want {
				Some(want) => check(
					&mut script,
					got.contains(&want),
					format!("selection contains `{want}` (selection: {got:?})"),
				),
				None => {
					check(&mut script, got.is_empty(), format!("nothing selected (selection: {got:?})"))
				},
			}
		},
		Step::ExpectScroll(below, px) => {
			let y = extra.views.iter().next().map_or(0.0, |s| s.0.y);
			let ok = if below { y < px } else { y > px };
			check(
				&mut script,
				ok,
				format!("transcript scrolled {} {px} (at {y})", if below { "<" } else { ">" }),
			);
		},
		Step::Drop(path) => {
			drops.write(bevy::window::FileDragAndDrop::DroppedFile {
				window:   Entity::PLACEHOLDER,
				path_buf: path,
			});
		},
		Step::Resume(path) => {
			let data = std::fs::read_to_string(&path)
				.ok()
				.and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
			match (
				data,
				layout
					.session_of(layout.focus)
					.and_then(|id| sessions.get_mut(id)),
			) {
				(Some(data), Some(session)) => session.inject_resume(&data, false),
				(None, _) => {
					check(&mut script, false, format!("bad resume fixture {}", path.display()))
				},
				_ => check(&mut script, false, "no focused session for resume".into()),
			}
		},
		Step::Subagents(path) => {
			let list = std::fs::read_to_string(&path)
				.ok()
				.and_then(|t| serde_json::from_str::<Vec<serde_json::Value>>(&t).ok());
			match (
				list,
				layout
					.session_of(layout.focus)
					.and_then(|id| sessions.get_mut(id)),
			) {
				(Some(list), Some(session)) => session.inject_subagents(list),
				_ => check(
					&mut script,
					false,
					format!("could not load subagents from {}", path.display()),
				),
			}
		},
		Step::ExpectField(needle) => {
			let values: Vec<String> = fields.iter().map(crate::keys::composer_text).collect();
			check(
				&mut script,
				values.iter().any(|v| v.contains(&needle)),
				format!("a field contains `{needle}` (fields: {values:?})"),
			);
		},
		Step::Shot(path) => {
			commands
				.spawn(Screenshot::image(target.0.clone()))
				.observe(save_to_disk(path));
			script.until = now + 0.5;
		},
	}
	script.steps.pop_front();
	// A wait-text step restarts its timeout from when it begins.
	script.started = Some(now);
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_steps() {
		let steps =
			parse("# c\nwait 1\ntype /m\nkey ctrl+t\nclick 10 20\nexpect-no-text x\n").unwrap();
		assert_eq!(steps.len(), 5);
		assert!(matches!(steps[4], (6, Step::ExpectText(_, false))));
		assert!(parse("bogus").is_err());
	}
}
