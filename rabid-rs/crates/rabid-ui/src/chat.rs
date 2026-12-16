//! A conversation pane: `.bar`, `.statusline`, `.ctxbar`, `.transcript`,
//! `.strip`, `.composer`.
//!
//! Regions are rebuilt from the session when its generation counters move, like
//! the web client's `drawChrome` / `renderEntries` / `renderLive`.

use std::collections::HashSet;

use bevy::{
	input::keyboard::{Key, KeyboardInput},
	input_focus::{FocusedInput, InputFocus},
	prelude::*,
	text::{EditableText, TextCursorStyle},
	ui_widgets::TextInput,
};
use serde_json::Value;

use crate::{
	layout::{Layout, PaneId},
	markdown,
	session::{SendMode, Session, SessionId, Sessions, ToastLevel, role},
	theme::{self, Theme},
	util,
};

/// Which chrome region an entity renders.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part {
	Bar,
	Status,
	Ctx,
	Strip,
	Seg,
	SendButton,
	/// Attachments of the draft, above the composer field.
	Attach,
}

#[derive(Component)]
pub struct ChatPart {
	pub pane:    PaneId,
	pub session: SessionId,
	pub part:    Part,
	rendered:    u64,
}

#[derive(Component)]
pub struct TranscriptView {
	pub session:         SessionId,
	rendered_transcript: u64,
	rendered_live:       u64,
	rendered_expanded:   u64,
	/// Follow new output; cleared when the user scrolls up.
	pub stick:           bool,
	entries:             Entity,
	live:                Entity,
	/// "N earlier entries not shown", kept first in `entries`.
	header:              Entity,
	/// Keyed children of `entries` / `live` (see `reconcile`).
	entry_pieces:        Vec<(u64, Entity)>,
	live_pieces:         Vec<(u64, Entity)>,
	/// When the live area was last rebuilt (streaming redraws are paced).
	live_at:             std::time::Instant,
}

#[derive(Component)]
pub struct Composer {
	pub session: SessionId,
	rendered:    u64,
}

/// Pulsing `.dot.live`.
#[derive(Component)]
pub struct LiveDot;

/// Tool cards the user expanded or collapsed (by tool call id), across
/// rebuilds.
#[derive(Resource, Default)]
pub struct ToolCards {
	pub toggled:       HashSet<String>,
	pub generation:    u64,
	/// `Ctrl+O`: every tool card open with its whole output, thinking unclipped.
	pub expand_all:    bool,
	/// `Ctrl+Shift+O`: hide tool activity.
	pub hide_tools:    bool,
	/// `Ctrl+T`: hide thinking blocks. While they show, every tool card opens.
	pub hide_thinking: bool,
}

pub fn spawn(
	commands: &mut Commands,
	parent: Entity,
	pane: PaneId,
	session: SessionId,
	theme: &Theme,
) {
	let p = &theme.p;
	let part = |part| ChatPart { pane, session, part, rendered: u64::MAX };
	commands.spawn((
		Node {
			align_items: AlignItems::Center,
			column_gap: px(6),
			padding: UiRect::axes(px(8), px(4)),
			border: UiRect::bottom(px(1)),
			min_height: px(40),
			..default()
		},
		BackgroundColor(p.bg),
		BorderColor::all(p.hair),
		part(Part::Bar),
		ChildOf(parent),
	));
	commands.spawn((
		Node {
			column_gap: px(6),
			padding: UiRect::axes(px(8), px(6)),
			border: UiRect::bottom(px(1)),
			overflow: Overflow::clip_x(),
			min_height: px(30),
			..default()
		},
		BorderColor::all(p.hair),
		part(Part::Status),
		ChildOf(parent),
	));
	commands.spawn((
		Node { height: px(theme::CTXBAR), ..default() },
		BackgroundColor(p.wash),
		part(Part::Ctx),
		ChildOf(parent),
	));
	// The transcript fills a frame that also holds its scrollbar.
	let frame = commands
		.spawn((
			Node {
				flex_grow: 1.0,
				flex_basis: px(0),
				min_height: px(0),
				flex_direction: FlexDirection::Column,
				..default()
			},
			ChildOf(parent),
		))
		.id();
	let transcript = commands
		.spawn((
			Node {
				flex_grow: 1.0,
				flex_basis: px(0),
				min_height: px(0),
				flex_direction: FlexDirection::Column,
				padding: UiRect { left: px(10), right: px(12), top: px(8), bottom: px(16) },
				overflow: Overflow::scroll_y(),
				..default()
			},
			ScrollPosition::default(),
			ChildOf(frame),
		))
		.id();
	crate::scroll::spawn_scrollbar(commands, frame, transcript, theme);
	let entries = commands
		.spawn((Node { flex_direction: FlexDirection::Column, ..default() }, ChildOf(transcript)))
		.id();
	let live = commands
		.spawn((Node { flex_direction: FlexDirection::Column, ..default() }, ChildOf(transcript)))
		.id();
	let header = commands
		.spawn((
			Node {
				display: Display::None,
				justify_content: JustifyContent::Center,
				margin: UiRect::vertical(px(8)),
				..default()
			},
			ChildOf(entries),
		))
		.with_child(theme.text("", theme::META, theme.p.fg_faint))
		.id();
	commands.entity(transcript).insert(TranscriptView {
		session,
		rendered_transcript: u64::MAX,
		rendered_live: u64::MAX,
		rendered_expanded: u64::MAX,
		stick: true,
		entries,
		live,
		header,
		entry_pieces: Vec::new(),
		live_pieces: Vec::new(),
		live_at: std::time::Instant::now(),
	});
	commands.spawn((
		Node {
			padding: UiRect::axes(px(8), px(6)),
			border: UiRect::top(px(1)),
			column_gap: px(6),
			row_gap: px(6),
			flex_wrap: FlexWrap::Wrap,
			align_items: AlignItems::Center,
			display: Display::None,
			..default()
		},
		BackgroundColor(p.bg),
		BorderColor::all(p.hair),
		part(Part::Strip),
		ChildOf(parent),
	));
	let composer = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				row_gap: px(6),
				padding: UiRect::all(px(8)),
				border: UiRect::top(px(1)),
				..default()
			},
			BackgroundColor(p.bg),
			BorderColor::all(p.hair),
			ChildOf(parent),
		))
		.id();
	crate::slash::spawn(commands, composer, session, theme);
	commands.spawn((
		Node { display: Display::None, align_self: AlignSelf::FlexStart, ..default() },
		part(Part::Seg),
		ChildOf(composer),
	));
	commands.spawn((
		Node {
			display: Display::None,
			column_gap: px(6),
			row_gap: px(6),
			flex_wrap: FlexWrap::Wrap,
			align_items: AlignItems::Center,
			..default()
		},
		part(Part::Attach),
		ChildOf(composer),
	));
	let row = commands
		.spawn((
			Node { align_items: AlignItems::FlexEnd, column_gap: px(6), ..default() },
			ChildOf(composer),
		))
		.id();
	// +: attach files (images also drop onto the window or paste with Ctrl+V).
	commands
		.spawn((
			Node {
				width: px(theme::TAP),
				height: px(theme::TAP),
				flex_shrink: 0.0,
				border: UiRect::all(px(1)),
				border_radius: BorderRadius::MAX,
				align_items: AlignItems::Center,
				justify_content: JustifyContent::Center,
				..default()
			},
			BorderColor::all(p.hair),
			crate::script::TestId("attach"),
			ChildOf(row),
		))
		.with_child((theme.mono_text("+", 20.0, p.fg_muted), Pickable::IGNORE))
		.observe(move |mut click: On<PointerClick>, mut attach: ResMut<crate::attach::Attach>| {
			click.propagate(false);
			attach.choose(session);
		});
	commands
		.spawn((
			Node {
				flex_grow: 1.0,
				min_height: px(theme::TAP),
				padding: UiRect::axes(px(14), px(10)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(22.0),
				..default()
			},
			BackgroundColor(p.bg_inset),
			BorderColor::all(p.hair),
			TextInput,
			EditableText { allow_newlines: false, visible_lines: None, ..default() },
			TextLayout { linebreak: LineBreak::WordOrCharacter, ..default() },
			theme.mono(theme::BODY),
			TextColor(p.fg),
			TextCursorStyle { color: p.accent, selection_color: p.accent_muted, ..default() },
			Composer { session, rendered: u64::MAX },
			ChildOf(row),
		))
		.observe(on_composer_key);
	commands.spawn((
		Node { width: px(theme::TAP), height: px(theme::TAP), ..default() },
		part(Part::SendButton),
		ChildOf(row),
	));
}

/// Composer keys: the slash menu, the TUI's `app.*` shortcuts
/// ([`crate::keys`]), prompt history, Enter to send, Shift+Enter for a new
/// line, Esc to arm a steer while the agent works, Ctrl+C to clear the draft
/// (or stop, on an empty one).
#[allow(clippy::too_many_arguments)]
fn on_composer_key(
	mut on: On<FocusedInput<KeyboardInput>>,
	keys: Res<ButtonInput<Key>>,
	keymap: Res<crate::keys::Keymap>,
	mut composers: Query<(&mut EditableText, &Composer)>,
	mut menus: Query<&mut crate::slash::SlashMenu>,
	mut sessions: ResMut<Sessions>,
	mut actions: MessageWriter<crate::keys::KeyAction>,
	mut attach: ResMut<crate::attach::Attach>,
) {
	if !on.input.state.is_pressed() {
		return;
	}
	let composer_entity = on.focused_entity;
	let Ok((mut text, composer)) = composers.get_mut(composer_entity) else {
		return;
	};
	if text.is_composing() {
		return;
	}
	let Some(session) = sessions.get_mut(composer.session) else {
		return;
	};
	if *crate::trace::ENABLED {
		info!(
			"trace: composer key {:?} menu_open={}",
			on.input.logical_key,
			menus
				.iter()
				.any(|m| m.session == composer.session && m.open())
		);
	}
	let shift = keys.pressed(Key::Shift);
	let ctrl = keys.pressed(Key::Control);
	let alt = keys.pressed(Key::Alt);
	let plain = !shift && !ctrl && !alt && !keys.pressed(Key::Super);

	// Slash menu: Tab / Enter (with a selection) accept, arrows move, Esc
	// closes.
	if let Some(mut menu) = menus.iter_mut().find(|m| m.session == composer.session)
		&& menu.open()
	{
		let accept = match &on.input.logical_key {
			Key::Tab if plain => Some(menu.items[menu.sel.unwrap_or(0)].insert.clone()),
			Key::Enter if plain && menu.sel.is_some() => {
				menu.sel.map(|i| menu.items[i].insert.clone())
			},
			Key::ArrowDown | Key::ArrowUp if plain => {
				menu.step(on.input.logical_key == Key::ArrowDown);
				on.propagate(false);
				return;
			},
			Key::Escape => {
				menu.hidden = true;
				on.propagate(false);
				return;
			},
			_ => None,
		};
		if let Some(insert) = accept {
			crate::keys::set_composer_text(&mut text, &insert);
			on.propagate(false);
			return;
		}
	}

	if let Some(action) = keymap.action(&on.input, &keys) {
		actions.write(crate::keys::KeyAction {
			session: composer.session,
			composer: composer_entity,
			action,
		});
		on.propagate(false);
		return;
	}

	let draft = crate::keys::composer_text(&text);
	// Ctrl+V: a clipboard image becomes an attachment; text pastes as usual.
	if keys.pressed(Key::Control)
		&& matches!(&on.input.logical_key, Key::Character(c) if c.eq_ignore_ascii_case("v"))
	{
		attach.paste_image(composer.session);
	}
	match &on.input.logical_key {
		Key::Enter if shift => {
			text.queue_edit(bevy::text::TextEdit::Insert("\n".into()));
			on.propagate(false);
		},
		Key::Enter if plain => {
			if draft.trim() == "/swarm" {
				session.open_swarm();
				text.clear();
			} else if matches!(draft.trim(), "/agents" | "/hub") {
				session.open_hub();
				text.clear();
			} else if matches!(draft.trim(), "/usage" | "/usage show") {
				// The TUI's usage dashboard instead of the command's text report.
				session.show_usage();
				text.clear();
			} else if matches!(draft.trim(), "/login" | "/logout") {
				// TUI-only commands the desktop runs over RPC login commands.
				if draft.trim() == "/login" {
					session.pick_login();
				} else {
					session.pick_logout();
				}
				text.clear();
			} else if matches!(draft.trim(), "/resume" | "/sessions") {
				// The TUI's session picker.
				session.pick_resume(false);
				text.clear();
			} else if draft.trim() == "/model" {
				// The TUI's `/model` opens the picker.
				session.pick_model();
				text.clear();
			} else if draft.trim() == "/hotkeys" {
				session.notice_table(keymap.reference());
				text.clear();
			} else if !draft.trim().is_empty() {
				session.submit(&draft);
				text.clear();
			}
			on.propagate(false);
		},
		Key::ArrowUp | Key::ArrowDown if plain => {
			if let Some(recalled) = session.history_step(on.input.logical_key == Key::ArrowUp, &draft)
			{
				crate::keys::set_composer_text(&mut text, &recalled);
				on.propagate(false);
			}
		},
		Key::Escape => {
			if session.toggle_steer() {
				on.propagate(false);
			}
		},
		// With a selection, Ctrl+C copies (the text field handles it).
		Key::Character(c)
			if c.as_str() == "c"
				&& ctrl
				&& !shift
				&& !alt
				&& text.editor().raw_selection().is_collapsed() =>
		{
			if draft.is_empty() {
				// Ctrl+C on an empty composer interrupts the turn (the stop
				// button's shortcut).
				if session.busy() {
					session.abort();
				}
			} else {
				// The TUI's `app.clear`: drop the draft, keeping it for `Up`.
				session.remember(&draft);
				text.clear();
			}
			on.propagate(false);
		},
		_ => {},
	}
}

fn chip(
	commands: &mut Commands,
	parent: Entity,
	theme: &Theme,
	label: Option<&str>,
	text: &str,
	accent: bool,
) -> Entity {
	let p = &theme.p;
	let chip = commands
		.spawn((
			theme::chip_node(),
			BorderColor::all(if accent { p.accent } else { p.hair }),
			BackgroundColor(if accent { p.accent_muted } else { Color::NONE }),
			ChildOf(parent),
		))
		.id();
	if let Some(label) = label {
		commands.spawn((theme.mono_text(label, theme::META, p.fg_muted), ChildOf(chip)));
	}
	commands.spawn((theme.mono_text(text, theme::META, p.fg), ChildOf(chip)));
	chip
}

/// Decoded image thumbnails by a hash of their data.
#[derive(Resource, Default)]
struct ThumbCache(std::collections::HashMap<u64, Option<Handle<Image>>>);

/// A sent image (`ImageContent` block) as a thumbnail; decoded once, when the
/// node is built, and cached.
fn spawn_image_thumb(commands: &mut Commands, parent: Entity, block: &Value, theme: &Theme) {
	let Some(data) = block.get("data").and_then(Value::as_str) else {
		commands.spawn((theme.mono_text("[image]", theme::META, theme.p.fg_muted), ChildOf(parent)));
		return;
	};
	let key = hash_of(data);
	let data = data.to_owned();
	let node = commands
		.spawn((
			Node {
				max_width: px(180),
				max_height: px(180),
				border_radius: theme::radius(6.0),
				..default()
			},
			ChildOf(parent),
		))
		.id();
	commands.queue(move |world: &mut World| {
		let cached = world
			.get_resource_or_insert_with(ThumbCache::default)
			.0
			.get(&key)
			.cloned();
		let handle = match cached {
			Some(handle) => handle,
			None => {
				use base64::Engine;
				let handle = base64::engine::general_purpose::STANDARD
					.decode(data.as_bytes())
					.ok()
					.and_then(|raw| image::load_from_memory(&raw).ok())
					.map(|img| {
						let thumb = img.thumbnail(360, 360).to_rgba8();
						let (w, h) = thumb.dimensions();
						world.resource_mut::<Assets<Image>>().add(Image::new(
							bevy::render::render_resource::Extent3d {
								width:                 w,
								height:                h,
								depth_or_array_layers: 1,
							},
							bevy::render::render_resource::TextureDimension::D2,
							thumb.into_raw(),
							bevy::render::render_resource::TextureFormat::Rgba8UnormSrgb,
							bevy::asset::RenderAssetUsages::RENDER_WORLD
								| bevy::asset::RenderAssetUsages::MAIN_WORLD,
						))
					});
				world
					.resource_mut::<ThumbCache>()
					.0
					.insert(key, handle.clone());
				handle
			},
		};
		if let Ok(mut entity) = world.get_entity_mut(node) {
			match handle {
				Some(handle) => {
					entity.insert(ImageNode::new(handle));
				},
				None => {
					entity.insert(Text::new("[image]"));
				},
			}
		}
	});
}

/// The todo list as the TUI draws it: phases, then each task with its box —
/// done ✓ (green), in progress ● (accent), blocked (amber, with its note),
/// abandoned (red, faded), pending ○ (dim). Never clipped.
fn render_todo(commands: &mut Commands, card: Entity, phases: &[Value], theme: &Theme) {
	let p = &theme.p;
	let body = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				row_gap: px(3),
				padding: UiRect::new(px(12), px(10), px(8), px(10)),
				border: UiRect::top(px(1)),
				..default()
			},
			BorderColor::all(p.border),
			crate::script::TestId("todo-list"),
			ChildOf(card),
		))
		.id();
	let several = phases.len() > 1;
	for phase in phases {
		let tasks = phase
			.get("tasks")
			.and_then(Value::as_array)
			.cloned()
			.unwrap_or_default();
		if several || phases.len() == 1 && tasks.is_empty() {
			let name = phase.get("name").and_then(Value::as_str).unwrap_or("Todos");
			let done = tasks
				.iter()
				.filter(|t| t.get("status").and_then(Value::as_str) == Some("completed"))
				.count();
			let mut font = theme.ui(13.0);
			font.weight = FontWeight::SEMIBOLD;
			commands.spawn((
				Text::new(format!("{name}  {done}/{}", tasks.len())),
				font,
				TextColor(p.fg_muted),
				Node { margin: UiRect::top(px(4)), ..default() },
				ChildOf(body),
			));
		}
		for task in &tasks {
			let content = task
				.get("content")
				.and_then(Value::as_str)
				.unwrap_or_default();
			let status = task
				.get("status")
				.and_then(Value::as_str)
				.unwrap_or("pending");
			let (glyph, color, text) = match status {
				"completed" => ("✓", p.ok, content.to_owned()),
				"in_progress" => ("●", p.accent, content.to_owned()),
				"abandoned" => ("✗", p.err.with_alpha(0.7), content.to_owned()),
				"blocked" => {
					let note = task
						.get("blocker")
						.and_then(Value::as_str)
						.map_or_else(|| "blocked".to_owned(), |b| format!("blocked: {b}"));
					("○", p.warn, format!("{content} ({note})"))
				},
				_ => ("○", p.fg_faint, content.to_owned()),
			};
			let row = commands
				.spawn((
					Node { column_gap: px(8), align_items: AlignItems::FlexStart, ..default() },
					ChildOf(body),
				))
				.id();
			commands.spawn((theme.mono_text(glyph, 13.0, color), ChildOf(row)));
			let text_color = match status {
				"completed" => p.fg_muted,
				"in_progress" => p.fg,
				"pending" => p.fg_muted,
				_ => color,
			};
			commands.spawn((
				theme.text(text, 14.0, text_color),
				TextLayout { linebreak: LineBreak::WordBoundary, ..default() },
				ChildOf(row),
			));
		}
	}
}

/// The draft's attachments: thumbnail (or file badge), name, size and ×.
fn render_attachments(
	commands: &mut Commands,
	parent: Entity,
	session: &Session,
	preparing: usize,
	theme: &Theme,
) {
	let p = &theme.p;
	let session_id = session.id;
	for (index, attachment) in session.attachments.iter().enumerate() {
		let chip = commands
			.spawn((
				Node {
					column_gap: px(8),
					align_items: AlignItems::Center,
					padding: UiRect::new(px(4), px(6), px(4), px(4)),
					border: UiRect::all(px(1)),
					border_radius: theme::radius(theme::RADIUS),
					..default()
				},
				BackgroundColor(p.bg_inset),
				BorderColor::all(p.hair),
				crate::script::TestId("attachment"),
				ChildOf(parent),
			))
			.id();
		match &attachment.thumb {
			Some(thumb) => {
				commands.spawn((
					Node {
						width: px(40),
						height: px(40),
						border_radius: theme::radius(4.0),
						..default()
					},
					ImageNode::new(thumb.clone()).with_mode(bevy::ui::widget::NodeImageMode::Stretch),
					ChildOf(chip),
				));
			},
			None => {
				let ext = std::path::Path::new(&attachment.name)
					.extension()
					.map(|e| e.to_string_lossy().to_uppercase())
					.filter(|e| e.len() <= 4)
					.unwrap_or_else(|| "FILE".into());
				commands
					.spawn((
						Node {
							width: px(40),
							height: px(40),
							align_items: AlignItems::Center,
							justify_content: JustifyContent::Center,
							border_radius: theme::radius(4.0),
							..default()
						},
						BackgroundColor(p.wash),
						ChildOf(chip),
					))
					.with_child(theme.mono_text(ext, 10.0, p.fg_muted));
			},
		}
		let label = commands
			.spawn((
				Node { flex_direction: FlexDirection::Column, max_width: px(220), ..default() },
				ChildOf(chip),
			))
			.id();
		let name: String = attachment.name.chars().take(32).collect();
		commands.spawn((theme.text(name, 13.0, p.fg), TextLayout::no_wrap(), ChildOf(label)));
		let kind = match attachment.kind {
			crate::attach::AttachKind::Image { .. } => "image",
			crate::attach::AttachKind::File { .. } => "file · read by the agent",
		};
		commands.spawn((
			theme.mono_text(
				format!("{} · {kind}", crate::attach::fmt_bytes(attachment.bytes)),
				10.0,
				p.fg_faint,
			),
			ChildOf(label),
		));
		commands
			.spawn((
				Node { padding: UiRect::axes(px(6), px(2)), ..default() },
				crate::script::TestId("attachment-remove"),
				ChildOf(chip),
			))
			.with_child((theme.mono_text("×", theme::SEG, p.fg_muted), Pickable::IGNORE))
			.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
				click.propagate(false);
				if let Some(s) = sessions.get_mut(session_id) {
					s.remove_attachment(index);
				}
			});
	}
	if preparing > 0 {
		commands.spawn((theme.mono_text("attaching…", theme::META, p.fg_faint), ChildOf(parent)));
	}
}

/// One queued message above the composer: the text (click: edit it in the
/// composer) and × (drop it), unless it is already live.
fn queue_chip(
	commands: &mut Commands,
	parent: Entity,
	theme: &Theme,
	session_id: SessionId,
	text: &str,
	queue: &'static str,
	removable: bool,
) {
	let p = &theme.p;
	let steer = queue == "steering";
	let label: String = format!("{} {}", if steer { "↪" } else { "⏭" }, text.replace('\n', " "))
		.chars()
		.take(80)
		.collect();
	let chip = commands
		.spawn((
			theme::chip_node(),
			BorderColor::all(if steer { p.accent } else { p.hair }),
			BackgroundColor(if steer { p.accent_muted } else { Color::NONE }),
			crate::script::TestId("queue-chip"),
			ChildOf(parent),
		))
		.id();
	let body = commands
		.spawn((
			theme.mono_text(label, theme::META, if removable { p.fg } else { p.fg_faint }),
			ChildOf(chip),
		))
		.id();
	if !removable {
		commands.entity(chip).insert(crate::view::Faded(0.6));
		return;
	}
	let edit_text = text.to_owned();
	commands.entity(body).observe(
		move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
			click.propagate(false);
			if let Some(s) = sessions.get_mut(session_id) {
				s.remove_queued(&edit_text, queue, true);
			}
		},
	);
	let drop_text = text.to_owned();
	commands
		.spawn((
			Node { padding: UiRect::horizontal(px(4)), ..default() },
			crate::script::TestId("queue-remove"),
			ChildOf(chip),
		))
		.with_child((theme.mono_text("×", theme::SEG, p.fg_muted), Pickable::IGNORE))
		.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
			click.propagate(false);
			if let Some(s) = sessions.get_mut(session_id) {
				s.remove_queued(&drop_text, queue, false);
			}
		});
}

/// Rebuild chrome regions whose session changed.
#[allow(clippy::too_many_arguments)]
pub fn render_parts(
	mut commands: Commands,
	sessions: Res<Sessions>,
	layout: Res<Layout>,
	theme: Res<Theme>,
	attach: Res<crate::attach::Attach>,
	slots: Res<crate::local_slots::LocalSlotsFeed>,
	mut parts: Query<(Entity, &mut ChatPart, &mut Node, &mut BackgroundColor)>,
) {
	let p = theme.p;
	let local_block =
		crate::local_slots::view(&slots, &sessions).map(|v| crate::local_slots::block(&v));
	for (entity, mut part, mut node, mut bg) in &mut parts {
		let Some(session) = sessions.get(part.session) else {
			continue;
		};
		// Rebuild only when what this part shows changed. `get_state` refreshes
		// land several times a second while the agent works; respawning the
		// buttons on each one dropped clicks whose press and release
		// straddled a rebuild.
		let preparing = attach.pending.get(&part.session).copied().unwrap_or(0);
		let local = crate::local_slots::pane_chip(&slots, local_block.as_ref(), session);
		let generation = part_key(part.part, part.pane, session, &layout, preparing, local.as_ref());
		if part.rendered == generation {
			continue;
		}
		part.rendered = generation;
		crate::trace::count(&crate::trace::PARTS);
		commands.entity(entity).despawn_related::<Children>();
		match part.part {
			Part::Bar => render_bar(&mut commands, entity, part.pane, session, &layout, &theme),
			Part::Status => render_status(&mut commands, entity, session, &theme, local.as_ref()),
			Part::Ctx => {
				let percent = session
					.state
					.pointer("/contextUsage/percent")
					.and_then(Value::as_f64)
					.unwrap_or(0.0);
				commands.spawn((
					Node { width: percent_val(percent), height: percent_val(100.0), ..default() },
					BackgroundColor(p.accent),
					ChildOf(entity),
				));
			},
			Part::Strip => {
				// Queued steers (↪) and follow-ups (⏭): click the text to edit it
				// back in the composer, × to drop it. Steers already sent into the
				// live response cannot be withdrawn and show dimmed.
				let live = session.live_steered;
				let items: Vec<(String, &'static str, bool)> = session
					.queue_steer
					.iter()
					.enumerate()
					.map(|(i, t)| (t.clone(), "steering", i >= live))
					.chain(
						session
							.queue_follow
							.iter()
							.map(|t| (t.clone(), "followUp", true)),
					)
					.collect();
				node.display = if items.is_empty() {
					Display::None
				} else {
					Display::Flex
				};
				let session_id = part.session;
				for (text, queue, removable) in &items {
					queue_chip(&mut commands, entity, &theme, session_id, text, queue, *removable);
				}
				if items.iter().filter(|(_, _, r)| *r).count() >= 2 {
					let clear = commands
						.spawn((
							theme::chip_node(),
							BorderColor::all(p.hair),
							BackgroundColor(Color::NONE),
							crate::script::TestId("queue-clear"),
							ChildOf(entity),
						))
						.with_child((
							theme.mono_text("clear queue", theme::META, p.fg_muted),
							Pickable::IGNORE,
						))
						.id();
					commands.entity(clear).observe(
						move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
							click.propagate(false);
							if let Some(s) = sessions.get_mut(session_id) {
								s.clear_queue();
							}
						},
					);
				}
			},
			Part::Seg => {
				let busy = session.busy() && session.exited.is_none();
				node.display = if busy { Display::Flex } else { Display::None };
				render_seg(&mut commands, entity, part.session, session, &theme);
			},
			Part::Attach => {
				node.display = if session.attachments.is_empty() && preparing == 0 {
					Display::None
				} else {
					Display::Flex
				};
				render_attachments(&mut commands, entity, session, preparing, &theme);
			},
			Part::SendButton => {
				let busy = session.busy() && session.exited.is_none();
				let (glyph, color, fill) = if busy {
					("■", p.err, Color::NONE)
				} else {
					("↑", Color::WHITE, p.accent)
				};
				*bg = BackgroundColor(Color::NONE);
				let session_id = part.session;
				commands
					.spawn((
						Node {
							width: px(theme::TAP),
							height: px(theme::TAP),
							border: UiRect::all(px(1)),
							border_radius: BorderRadius::MAX,
							align_items: AlignItems::Center,
							justify_content: JustifyContent::Center,
							..default()
						},
						BackgroundColor(fill),
						BorderColor::all(if busy {
							p.err.with_alpha(0.45)
						} else {
							Color::NONE
						}),
						ChildOf(entity),
					))
					.with_child(theme.mono_text(glyph, 18.0, color))
					.observe(
						move |mut click: On<PointerClick>,
						      mut sessions: ResMut<Sessions>,
						      composers: Query<(Entity, &Composer)>,
						      mut texts: Query<&mut EditableText>| {
							click.propagate(false);
							let Some(session) = sessions.get_mut(session_id) else {
								return;
							};
							if session.busy() && session.exited.is_none() {
								session.abort();
								return;
							}
							for (entity, composer) in &composers {
								if composer.session == session_id
									&& let Ok(mut text) = texts.get_mut(entity)
								{
									let value: String = text.value().into_iter().collect();
									session.submit(&value);
									text.clear();
								}
							}
						},
					);
			},
		}
	}
}

/// Content signature of one chrome part.
fn part_key(
	part: Part,
	pane: PaneId,
	session: &Session,
	layout: &Layout,
	preparing: usize,
	local: Option<&(String, bool)>,
) -> u64 {
	use std::hash::{Hash, Hasher};
	let mut h = std::collections::hash_map::DefaultHasher::new();
	let busy = session.busy() && session.exited.is_none();
	match part {
		Part::Bar => {
			(
				session.title(),
				&session.exited,
				session.ready,
				session.compacting,
				session.retrying,
				busy,
			)
				.hash(&mut h);
			(
				session.artifacts.list().len(),
				session.artifacts.unseen,
				layout.artifacts_pane_of(session.id).is_some(),
				pane,
			)
				.hash(&mut h);
		},
		Part::Status => {
			session.state.to_string().hash(&mut h);
			session.statuses.hash(&mut h);
			session.git.hash(&mut h);
			crate::agents_view::active_count(&session.subagents).hash(&mut h);
			local.hash(&mut h);
		},
		Part::Ctx => session
			.state
			.pointer("/contextUsage/percent")
			.map(Value::to_string)
			.hash(&mut h),
		Part::Strip => {
			(&session.queue_steer, &session.queue_follow, session.live_steered).hash(&mut h)
		},
		Part::Seg => (busy, session.mode as u8, session.steer_armed).hash(&mut h),
		Part::SendButton => busy.hash(&mut h),
		Part::Attach => (session.gen_attach, preparing).hash(&mut h),
	}
	h.finish()
}

fn percent_val(v: f64) -> Val {
	Val::Percent(v.clamp(0.0, 100.0) as f32)
}

fn render_bar(
	commands: &mut Commands,
	bar: Entity,
	pane: PaneId,
	session: &Session,
	layout: &Layout,
	theme: &Theme,
) {
	let p = &theme.p;
	let (status, dot) = if let Some(reason) = &session.exited {
		(format!("agent exited · {reason}"), p.err)
	} else if !session.ready {
		("starting…".to_owned(), p.warn)
	} else if session.compacting {
		("compacting".to_owned(), p.ok)
	} else if session.retrying {
		("retrying".to_owned(), p.warn)
	} else if session.busy() {
		("working".to_owned(), p.ok)
	} else {
		("idle".to_owned(), p.fg_faint)
	};
	let mut dot_entity = commands.spawn((
		Node {
			width: px(theme::DOT),
			height: px(theme::DOT),
			border_radius: BorderRadius::MAX,
			flex_shrink: 0.0,
			..default()
		},
		BackgroundColor(dot),
		ChildOf(bar),
	));
	if session.busy() && session.exited.is_none() {
		dot_entity.insert(LiveDot);
	}
	let titles = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				flex_grow: 1.0,
				min_width: px(0),
				overflow: Overflow::clip(),
				..default()
			},
			ChildOf(bar),
		))
		.id();
	let mut title = theme.ui(16.0);
	title.weight = FontWeight::SEMIBOLD;
	commands.spawn((
		Text::new(session.title()),
		title,
		TextColor(p.fg),
		TextLayout::no_wrap(),
		ChildOf(titles),
	));
	let sub = format!("{status} · {}", util::short_path(&session.cwd));
	commands.spawn((
		theme.text(sub, theme::META, p.fg_muted),
		TextLayout::no_wrap(),
		ChildOf(titles),
	));

	// [◧ artifacts (n)] toggles this conversation's artifact pane (Ctrl+.).
	let open = layout.artifacts_pane_of(session.id).is_some();
	let count = session.artifacts.list().len();
	let unseen = session.artifacts.unseen;
	let label = if count == 0 {
		"◧ artifacts".to_owned()
	} else {
		format!("◧ artifacts {count}")
	};
	let button = commands
		.spawn((
			theme::button_node(true),
			BackgroundColor(if open { p.accent_muted } else { p.bg_raised }),
			BorderColor::all(if open || unseen > 0 { p.accent } else { p.hair }),
			ChildOf(bar),
		))
		.observe(move |mut click: On<PointerClick>, mut layout: ResMut<Layout>| {
			click.propagate(false);
			layout.focus = pane;
			layout.toggle_artifacts();
		})
		.id();
	commands.spawn((theme.mono_text(label, theme::SEG, p.fg), ChildOf(button)));
	if unseen > 0 && !open {
		commands
			.spawn((
				Node {
					padding: UiRect::axes(px(5), px(0)),
					border_radius: BorderRadius::MAX,
					..default()
				},
				BackgroundColor(p.accent),
				ChildOf(button),
			))
			.with_child(theme.mono_text(unseen.to_string(), 11.0, Color::WHITE));
	}
	// ⋯ pane menu: split right / split down / close.
	let menu = commands
		.spawn((
			theme::button_node(true),
			BackgroundColor(p.bg_raised),
			BorderColor::all(p.hair),
			ChildOf(bar),
		))
		.insert(crate::script::TestId("pane-menu"))
		.observe(move |mut click: On<PointerClick>, mut menus: ResMut<crate::menu::MenuRequest>| {
			click.propagate(false);
			menus.open = Some(pane);
		})
		.id();
	commands.spawn((theme.mono_text("⋯", 16.0, p.fg), ChildOf(menu)));
}

fn render_status(
	commands: &mut Commands,
	status: Entity,
	session: &Session,
	theme: &Theme,
	local: Option<&(String, bool)>,
) {
	let s = &session.state;
	if s.is_null() {
		return;
	}
	// `caibi` is absent while the watchdog is disabled (`caibi.enabled`).
	if let Some(verdict) = s.get("caibi").and_then(Value::as_str) {
		let c = chip(commands, status, theme, None, "CAIBI", false);
		if verdict == "bitchslapping" {
			commands.entity(c).insert(crate::view::Rainbow);
		} else {
			commands.entity(c).insert(crate::view::Faded(0.55));
		}
	}
	if let Some(model) = s.get("model") {
		let name = model
			.get("name")
			.or_else(|| model.get("id"))
			.and_then(Value::as_str)
			.unwrap_or("model");
		// Click the model pill to pick a model (as Alt+M).
		let session_id = session.id;
		let model_chip = chip(commands, status, theme, None, name, true);
		commands
			.entity(model_chip)
			.insert(crate::script::TestId("model-pill"))
			.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
				click.propagate(false);
				if let Some(s) = sessions.get_mut(session_id) {
					s.pick_model();
				}
			});
	}
	// Slots of the local model this pane runs on; amber when panes share too
	// few.
	if let Some((text, warn)) = local {
		let c = chip(commands, status, theme, Some("local"), text, false);
		if *warn {
			commands
				.entity(c)
				.insert(BorderColor::all(theme.p.warn))
				.insert(crate::script::TestId("local-slots-chip"));
		}
	}
	// Git branch and changes, as the TUI's status line shows them.
	if let Some(git) = &session.git {
		let p = &theme.p;
		let color = if git.dirty() { p.warn } else { p.ok };
		let c = commands
			.spawn((
				theme::chip_node(),
				BorderColor::all(p.hair),
				BackgroundColor(Color::NONE),
				crate::script::TestId("git-chip"),
				ChildOf(status),
			))
			.id();
		commands
			.spawn((theme.mono_text(format!("⑂ {}", git.branch), theme::META, color), ChildOf(c)));
		let counts = git.counts();
		if !counts.is_empty() {
			commands.spawn((theme.mono_text(counts, theme::META, color), ChildOf(c)));
		}
	}
	// Running subagents; click opens the agent hub (Alt+A).
	let active = crate::agents_view::active_count(&session.subagents);
	if active > 0 {
		let session_id = session.id;
		let c = chip(commands, status, theme, Some("agents"), &format!("{active} running"), false);
		commands
			.entity(c)
			.insert(crate::script::TestId("agents-chip"))
			.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
				click.propagate(false);
				if let Some(s) = sessions.get_mut(session_id) {
					s.open_hub();
				}
			});
	}
	let thinking = s
		.get("thinkingLevel")
		.and_then(Value::as_str)
		.unwrap_or("off");
	chip(commands, status, theme, Some("think:"), thinking, false);
	if let Some(ctx) = s.get("contextUsage") {
		let pct = ctx.get("percent").and_then(Value::as_f64).unwrap_or(0.0);
		let tokens = ctx.get("tokens").and_then(Value::as_f64).unwrap_or(0.0);
		let window = ctx
			.get("contextWindow")
			.and_then(Value::as_f64)
			.unwrap_or(0.0);
		let text =
			format!("{}% · {}/{}", pct.round(), util::fmt_tokens(tokens), util::fmt_tokens(window));
		chip(commands, status, theme, Some("ctx"), &text, false);
	}
	if let Some(tps) = s
		.get("tokensPerSecond")
		.and_then(Value::as_f64)
		.filter(|t| *t > 0.0)
	{
		chip(commands, status, theme, Some("tok/s"), &format!("{tps:.1}"), false);
	}
	if s.get("fastModeActive").and_then(Value::as_bool) == Some(true) {
		chip(commands, status, theme, None, "fast", false);
	}
	if s.get("slowModeEnabled").and_then(Value::as_bool) == Some(true) {
		chip(commands, status, theme, None, "slow", false);
	}
	let tasks: Vec<&Value> = s
		.get("todoPhases")
		.and_then(Value::as_array)
		.into_iter()
		.flatten()
		.flat_map(|ph| {
			ph.get("tasks")
				.and_then(Value::as_array)
				.into_iter()
				.flatten()
		})
		.collect();
	if !tasks.is_empty() {
		let done = tasks
			.iter()
			.filter(|t| t.get("status").and_then(Value::as_str) == Some("completed"))
			.count();
		chip(commands, status, theme, None, &format!("todo {done}/{}", tasks.len()), false);
	}
	if let Some(goal) = s.pointer("/goal/goal/status").and_then(Value::as_str) {
		chip(commands, status, theme, None, &format!("goal: {goal}"), true);
	}
	for text in session.statuses.values() {
		chip(commands, status, theme, None, text, false);
	}
}

fn render_seg(
	commands: &mut Commands,
	seg: Entity,
	session_id: SessionId,
	session: &Session,
	theme: &Theme,
) {
	let p = &theme.p;
	let group = commands
		.spawn((
			Node {
				border: UiRect::all(px(1)),
				border_radius: BorderRadius::MAX,
				overflow: Overflow::clip(),
				..default()
			},
			BorderColor::all(if session.steer_armed {
				p.accent
			} else {
				p.hair
			}),
			ChildOf(seg),
		))
		.id();
	for (mode, label) in [
		(SendMode::Steer, "Steer"),
		(SendMode::FollowUp, "Follow-up"),
		(SendMode::Interrupt, "Interrupt"),
	] {
		let on = if session.steer_armed {
			mode == SendMode::Steer
		} else {
			session.mode == mode
		};
		let mut font = theme.mono(theme::SEG);
		if on {
			font.weight = FontWeight::SEMIBOLD;
		}
		commands
			.spawn((
				Node {
					padding: UiRect::axes(px(12), px(0)),
					min_height: px(30),
					align_items: AlignItems::Center,
					..default()
				},
				BackgroundColor(if on { p.accent_muted } else { Color::NONE }),
				ChildOf(group),
			))
			.with_child((Text::new(label), font, TextColor(if on { p.fg } else { p.fg_muted })))
			.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
				click.propagate(false);
				if let Some(s) = sessions.get_mut(session_id) {
					s.set_mode(mode);
				}
			});
	}
	if session.steer_armed {
		commands.spawn((
			Node { margin: UiRect::left(px(8)), align_self: AlignSelf::Center, ..default() },
			theme.mono_text("↪ steer — Enter to send · Esc to cancel", theme::META, p.accent),
			ChildOf(seg),
		));
	}
}

/// Composer border follows the armed steer (`textarea.steerarmed`) and `!`
/// shell mode.
pub fn style_composers(
	sessions: Res<Sessions>,
	theme: Res<Theme>,
	focus: Res<InputFocus>,
	mut composers: Query<(Entity, &mut Composer, &EditableText, &mut BorderColor)>,
) {
	for (entity, mut composer, text, mut border) in &mut composers {
		let Some(session) = sessions.get(composer.session) else {
			continue;
		};
		let shell = text
			.value()
			.into_iter()
			.next()
			.is_some_and(|s| s.starts_with('!'));
		let key =
			session.gen_chrome * 4 + u64::from(shell) * 2 + u64::from(focus.get() == Some(entity));
		if composer.rendered == key {
			continue;
		}
		composer.rendered = key;
		let color = if session.steer_armed {
			theme.p.accent
		} else if shell {
			theme.p.bash_mode
		} else if focus.get() == Some(entity) {
			theme.p.ring
		} else {
			theme.p.hair
		};
		*border = BorderColor::all(color);
	}
}

// ── transcript ──

/// Most entries rendered at once (the web shows the last 60 and loads earlier
/// on demand).
const SHOWN_ENTRIES: usize = 80;
/// Minimum time between streaming redraws of the live area (20 Hz).
const LIVE_PACE: std::time::Duration = std::time::Duration::from_millis(50);

pub fn render_transcripts(
	mut commands: Commands,
	sessions: Res<Sessions>,
	theme: Res<Theme>,
	cards: Res<ToolCards>,
	mut views: Query<(&mut TranscriptView, &mut ScrollPosition)>,
) {
	for (mut view, mut scroll) in &mut views {
		let Some(session) = sessions.get(view.session) else {
			continue;
		};
		let mut changed = false;
		if view.rendered_transcript != session.gen_transcript
			|| view.rendered_expanded != cards.generation
		{
			view.rendered_transcript = session.gen_transcript;
			view.rendered_expanded = cards.generation;
			crate::trace::count(&crate::trace::TRANSCRIPT);
			let path = session.path();
			let start = path.len().saturating_sub(SHOWN_ENTRIES);
			commands.entity(view.header).insert(Node {
				display: if start > 0 {
					Display::Flex
				} else {
					Display::None
				},
				justify_content: JustifyContent::Center,
				margin: UiRect::vertical(px(8)),
				..default()
			});
			if start > 0 {
				let label = format!("{start} earlier entries not shown");
				commands.entity(view.header).despawn_related::<Children>();
				commands
					.spawn((theme.text(label, theme::META, theme.p.fg_faint), ChildOf(view.header)));
			}
			let theme = &*theme;
			let cards = &*cards;
			// Notices sit after the entry they followed; ones whose entry is not
			// on the path (another branch) go last.
			let on_path: HashSet<&str> = path
				.iter()
				.filter_map(|e| e.get("id").and_then(Value::as_str))
				.collect();
			let mut pieces: Vec<Piece> = Vec::new();
			if start == 0 {
				push_notices(&mut pieces, session, theme, cards, |after| after.is_none());
			}
			for entry in &path[start..] {
				let entry: &Value = entry;
				pieces.push(Piece::new(entry_key(entry, session, cards), move |commands, parent| {
					render_entry(commands, parent, entry, session, theme, cards)
				}));
				if let Some(id) = entry.get("id").and_then(Value::as_str) {
					push_notices(&mut pieces, session, theme, cards, |after| after == Some(id));
				}
			}
			push_notices(&mut pieces, session, theme, cards, |after| {
				after.is_some_and(|id| !on_path.contains(id))
			});
			if path.is_empty() && session.ready {
				pieces.push(Piece::new(1, move |commands, parent| {
					commands.spawn((
						Node {
							justify_content: JustifyContent::Center,
							padding: UiRect::axes(px(16), px(32)),
							..default()
						},
						theme.text("Start the conversation below.", theme::BODY, theme.p.fg_muted),
						ChildOf(parent),
					));
				}));
			}
			let entries = view.entries;
			reconcile(&mut commands, entries, &mut view.entry_pieces, pieces);
			changed = true;
		}
		// Streaming text redraws at most every LIVE_PACE: each redraw costs a UI
		// relayout, and tokens arrive faster than anyone reads them.
		if view.rendered_live != session.gen_live && view.live_at.elapsed() >= LIVE_PACE {
			view.rendered_live = session.gen_live;
			view.live_at = std::time::Instant::now();
			crate::trace::count(&crate::trace::LIVE);
			let pieces = live_pieces(session, &theme, &cards);
			let live = view.live;
			reconcile(&mut commands, live, &mut view.live_pieces, pieces);
			changed = true;
		}
		if changed && view.stick {
			// Clamped to the content by layout: "scroll to bottom".
			scroll.0.y = f32::MAX;
		}
	}
}

/// One keyed child of a transcript list: built by `spawn` into its own
/// wrapper node, and kept as long as `key` (a hash of everything it shows)
/// stays the same.
struct Piece<'a> {
	key:   u64,
	spawn: Box<dyn FnOnce(&mut Commands, Entity) + 'a>,
}

impl<'a> Piece<'a> {
	fn new(key: u64, spawn: impl FnOnce(&mut Commands, Entity) + 'a) -> Self {
		Self { key, spawn: Box::new(spawn) }
	}
}

fn hash_of(value: impl std::hash::Hash) -> u64 {
	use std::hash::Hasher;
	let mut h = std::collections::hash_map::DefaultHasher::new();
	value.hash(&mut h);
	h.finish()
}

/// Bring `parent`'s pieces up to date without rebuilding what did not change:
/// pieces that scrolled out of the front go, the unchanged run is kept, and
/// everything from the first change on is rebuilt. A streaming answer only
/// rebuilds its last paragraph; a new entry only adds itself.
fn reconcile(
	commands: &mut Commands,
	parent: Entity,
	cache: &mut Vec<(u64, Entity)>,
	pieces: Vec<Piece>,
) {
	let skip = pieces
		.first()
		.and_then(|first| cache.iter().position(|(key, _)| *key == first.key))
		.unwrap_or(cache.len());
	for (_, entity) in cache.drain(..skip) {
		commands.entity(entity).try_despawn();
	}
	let keep = cache
		.iter()
		.zip(&pieces)
		.take_while(|((key, _), piece)| *key == piece.key)
		.count();
	for (_, entity) in cache.drain(keep..) {
		commands.entity(entity).try_despawn();
	}
	for piece in pieces.into_iter().skip(keep) {
		let wrapper = commands
			.spawn((Node { flex_direction: FlexDirection::Column, ..default() }, ChildOf(parent)))
			.id();
		(piece.spawn)(commands, wrapper);
		cache.push((piece.key, wrapper));
	}
}

fn push_notices<'a>(
	pieces: &mut Vec<Piece<'a>>,
	session: &'a Session,
	theme: &'a Theme,
	cards: &'a ToolCards,
	keep: impl Fn(Option<&str>) -> bool,
) {
	for (i, notice) in session.notices.iter().enumerate() {
		if keep(notice.after.as_deref()) {
			pieces.push(notice_piece(session, i, notice, theme, cards));
		}
	}
}

fn notice_piece<'a>(
	session: &'a Session,
	i: usize,
	notice: &'a crate::session::Notice,
	theme: &'a Theme,
	cards: &'a ToolCards,
) -> Piece<'a> {
	Piece::new(notice_key(session, i, notice, cards), move |commands, parent| {
		render_notice(commands, parent, session.id, i, notice, theme, cards)
	})
}

/// What a tool card shows besides its call: result, live state, toggle.
fn tool_state_key(id: &str, session: &Session, cards: &ToolCards) -> u64 {
	let live = session
		.live_tools
		.get(id)
		.map(|t| (t.running, t.args.to_string(), t.result.as_ref().map(Value::to_string)));
	let result = session.results.get(id).map(Value::to_string);
	hash_of((id, live, result, cards.toggled.contains(&format!("{}:{id}", session.id))))
}

/// Entries are immutable once persisted: their id, plus the state of their
/// tool calls, identify what they render.
fn entry_key(entry: &Value, session: &Session, cards: &ToolCards) -> u64 {
	let id = entry
		.get("id")
		.and_then(Value::as_str)
		.map_or_else(|| entry.to_string(), str::to_owned);
	let tools: Vec<u64> = entry
		.get("message")
		.and_then(|m| m.get("content"))
		.and_then(Value::as_array)
		.into_iter()
		.flatten()
		.filter(|b| b.get("type").and_then(Value::as_str) == Some("toolCall"))
		.filter_map(|b| b.get("id").and_then(Value::as_str))
		.map(|call| tool_state_key(call, session, cards))
		.collect();
	hash_of(("entry", id, tools, cards.generation))
}

fn notice_key(
	session: &Session,
	i: usize,
	notice: &crate::session::Notice,
	cards: &ToolCards,
) -> u64 {
	let open = cards
		.toggled
		.contains(&format!("{}:notice:{i}", session.id));
	hash_of(("notice", i, &notice.text, notice.table, notice.level as u8, open, cards.generation))
}

/// Split markdown at blank lines outside code fences, so a streaming answer
/// can keep its finished paragraphs. Indented continuation lines stay with
/// the paragraph before them.
fn markdown_chunks(text: &str) -> Vec<&str> {
	let mut chunks = Vec::new();
	let mut start = 0;
	let mut fence = false;
	let mut blank_at: Option<usize> = None;
	let mut offset = 0;
	for line in text.split_inclusive('\n') {
		let trimmed = line.trim_start();
		if let Some(at) = blank_at
			&& !line.trim().is_empty()
			&& !line.starts_with([' ', '\t'])
		{
			if !text[start..at].trim().is_empty() {
				chunks.push(&text[start..at]);
			}
			start = at;
			blank_at = None;
		}
		if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
			fence = !fence;
		}
		if !fence && line.trim().is_empty() {
			blank_at.get_or_insert(offset);
		} else if !line.trim().is_empty() {
			blank_at = None;
		}
		offset += line.len();
	}
	if !text[start..].trim().is_empty() {
		chunks.push(&text[start..]);
	}
	chunks
}

/// The live area (streaming messages, running tools) as keyed pieces.
fn live_pieces<'a>(session: &'a Session, theme: &'a Theme, cards: &'a ToolCards) -> Vec<Piece<'a>> {
	let mut pieces: Vec<Piece<'a>> = Vec::new();
	let gap = |key: u64| {
		Piece::new(key, |commands: &mut Commands, parent: Entity| {
			commands
				.entity(parent)
				.insert(Node { height: px(10), ..default() });
		})
	};
	for (m, live) in session.live_msgs.iter().enumerate() {
		let message = &live.message;
		if role(message) != Some("assistant") {
			if !live.done {
				pieces.push(Piece::new(
					hash_of(("msg", m, message.to_string())),
					move |commands, parent| {
						render_message(commands, parent, message, session, theme, cards)
					},
				));
			}
			continue;
		}
		pieces.push(gap(hash_of(("gap", m))));
		for (b, block) in message
			.get("content")
			.and_then(Value::as_array)
			.into_iter()
			.flatten()
			.enumerate()
		{
			match block.get("type").and_then(Value::as_str) {
				Some("text") => {
					let text = block
						.get("text")
						.and_then(Value::as_str)
						.unwrap_or_default();
					for (c, chunk) in markdown_chunks(text).into_iter().enumerate() {
						pieces.push(Piece::new(
							hash_of(("md", m, b, c, chunk)),
							move |commands, parent| {
								commands.entity(parent).insert(Node {
									flex_direction: FlexDirection::Column,
									padding: UiRect::horizontal(px(2)),
									..default()
								});
								markdown::spawn(
									commands,
									parent,
									chunk,
									theme,
									theme.p.assistant_message_text,
								);
							},
						));
					}
				},
				Some("thinking") => {
					let text = block
						.get("thinking")
						.and_then(Value::as_str)
						.unwrap_or_default()
						.trim();
					if text.is_empty() || cards.hide_thinking {
						continue;
					}
					let key = hash_of(("think-live", session.id, m, b));
					let expand = cards.expand_all;
					pieces.push(Piece::new(
						hash_of(("think", m, b, text, expand)),
						move |commands, parent| {
							spawn_thinking(commands, parent, text, key, true, expand, theme)
						},
					));
				},
				Some("toolCall") => {
					let id = block.get("id").and_then(Value::as_str).unwrap_or_default();
					let key = hash_of((
						"tool",
						m,
						b,
						block.to_string(),
						tool_state_key(id, session, cards),
						session.busy(),
						cards.generation,
					));
					pieces.push(Piece::new(key, move |commands, parent| {
						render_tool_card(commands, parent, block, session, theme, cards, true)
					}));
				},
				_ => {},
			}
		}
		if let Some(stop) = message.get("stopReason").and_then(Value::as_str)
			&& matches!(stop, "aborted" | "error")
		{
			pieces.push(Piece::new(
				hash_of(("stop", m, message.get("errorMessage").map(Value::to_string))),
				move |commands, parent| spawn_stop(commands, parent, message, theme),
			));
		}
		pieces.push(gap(hash_of(("gap-end", m))));
	}
	// Tool calls running without a streamed assistant bubble (e.g. after a
	// reconnect).
	let shown: HashSet<String> = session
		.live_msgs
		.iter()
		.flat_map(|m| {
			m.message
				.get("content")
				.and_then(Value::as_array)
				.into_iter()
				.flatten()
		})
		.filter_map(|b| b.get("id").and_then(Value::as_str).map(str::to_owned))
		.collect();
	for (id, tool) in &session.live_tools {
		if !shown.contains(id) && !session.results.contains_key(id) {
			let call = serde_json::json!({"id": id, "name": tool.name, "arguments": tool.args});
			let key = hash_of((
				"orphan",
				call.to_string(),
				tool_state_key(id, session, cards),
				session.busy(),
				cards.generation,
			));
			pieces.push(Piece::new(key, move |commands, parent| {
				render_tool_card(commands, parent, &call, session, theme, cards, true)
			}));
		}
	}
	if session.busy()
		&& session.live_msgs.iter().all(|m| m.done)
		&& session.live_tools.values().all(|t| !t.running)
	{
		pieces.push(Piece::new(hash_of("dot"), move |commands, parent| {
			commands.spawn((
				Node { margin: UiRect::vertical(px(6)), ..default() },
				theme.mono_text("…", theme::BODY, theme.p.fg_faint),
				LiveDot,
				ChildOf(parent),
			));
		}));
	}
	pieces
}

fn render_entry(
	commands: &mut Commands,
	parent: Entity,
	entry: &Value,
	session: &Session,
	theme: &Theme,
	cards: &ToolCards,
) {
	let p = &theme.p;
	let sysline = |commands: &mut Commands, text: String| {
		commands
			.spawn((
				Node {
					justify_content: JustifyContent::Center,
					margin: UiRect::vertical(px(8)),
					..default()
				},
				ChildOf(parent),
			))
			.with_child(theme.text(text, theme::META, p.fg_faint));
	};
	match entry.get("type").and_then(Value::as_str) {
		Some("message") => {
			if let Some(message) = entry.get("message") {
				render_message(commands, parent, message, session, theme, cards);
			}
		},
		Some("model_change") => sysline(
			commands,
			format!("model → {}", entry.get("model").and_then(Value::as_str).unwrap_or("?")),
		),
		Some("thinking_level_change") => {
			sysline(
				commands,
				format!(
					"thinking → {}",
					entry
						.get("thinkingLevel")
						.and_then(Value::as_str)
						.unwrap_or("?")
				),
			);
		},
		Some("compaction") => {
			let tokens = entry
				.get("tokensBefore")
				.and_then(Value::as_f64)
				.unwrap_or(0.0);
			let summary = entry
				.get("summary")
				.and_then(Value::as_str)
				.unwrap_or_default();
			let boxed = sysbox(commands, parent, theme);
			commands.spawn((
				theme.text(
					format!("Compacted from {} tokens", util::fmt_tokens(tokens)),
					theme::META,
					p.fg_faint,
				),
				ChildOf(boxed),
			));
			let (clipped, rest) = util::clip_lines(summary, 6);
			markdown::spawn(commands, boxed, &clipped, theme, p.fg_muted);
			if rest > 0 {
				commands.spawn((
					theme.text(format!("… {rest} more lines"), theme::META, p.fg_faint),
					ChildOf(boxed),
				));
			}
		},
		Some("branch_summary") => {
			let boxed = sysbox(commands, parent, theme);
			commands.spawn((theme.text("Branch summary", theme::META, p.fg_muted), ChildOf(boxed)));
			markdown::spawn(
				commands,
				boxed,
				entry
					.get("summary")
					.and_then(Value::as_str)
					.unwrap_or_default(),
				theme,
				p.fg,
			);
		},
		Some("custom_message") if entry.get("display").and_then(Value::as_bool) == Some(true) => {
			let boxed = sysbox(commands, parent, theme);
			let kind = entry
				.get("customType")
				.and_then(Value::as_str)
				.unwrap_or("message");
			commands
				.spawn((theme.mono_text(format!("[{kind}]"), theme::META, p.fg_muted), ChildOf(boxed)));
			let content = entry.get("content").map(util::text_of).unwrap_or_default();
			markdown::spawn(commands, boxed, &content, theme, p.fg);
		},
		_ => {},
	}
}

/// Lines of a notice shown before "… N more lines".
const NOTICE_LINES: usize = 4;
/// Characters of a notice shown before "show all".
const NOTICE_CHARS: usize = 360;

/// A harness `notify` message: a muted box, clipped until clicked.
fn render_notice(
	commands: &mut Commands,
	parent: Entity,
	session: crate::session::SessionId,
	index: usize,
	notice: &crate::session::Notice,
	theme: &Theme,
	cards: &ToolCards,
) {
	let p = &theme.p;
	// Per session: notice 0 of one pane is not notice 0 of another.
	let toggle_id = format!("{session}:notice:{index}");
	let open = cards.toggled.contains(&toggle_id);
	let color = match notice.level {
		ToastLevel::Err => p.err,
		ToastLevel::Warn => p.warn,
		_ => p.fg_muted,
	};
	let total_chars = notice.text.chars().count();
	let open = open || notice.table;
	let (shown, hidden) = if open {
		(notice.text.trim_end().to_owned(), 0)
	} else {
		// Clip by lines and by length: a tool list can be one very long line.
		let (mut shown, hidden) = util::clip_lines(&notice.text, NOTICE_LINES);
		if shown.chars().count() > NOTICE_CHARS {
			shown = shown.chars().take(NOTICE_CHARS).collect::<String>() + "…";
		}
		(shown, hidden)
	};
	let clipped = !open && (hidden > 0 || total_chars > NOTICE_CHARS);
	let boxed = sysbox(commands, parent, theme);
	commands
		.entity(boxed)
		.insert(BorderColor::all(if notice.level == ToastLevel::Info {
			p.hair
		} else {
			color.with_alpha(0.45)
		}));
	if notice.table {
		commands.spawn((theme.mono_text(shown, theme::META, p.fg_muted), ChildOf(boxed)));
		return;
	}
	commands.spawn((theme.text(shown, theme::META, color), ChildOf(boxed)));
	let more = if open && (notice.text.lines().count() > NOTICE_LINES || total_chars > NOTICE_CHARS)
	{
		Some("▴ show less".to_owned())
	} else if clipped {
		Some(if hidden > 0 {
			format!("… {hidden} more lines ▾")
		} else {
			"… show all ▾".to_owned()
		})
	} else {
		None
	};
	if let Some(more) = more {
		commands
			.spawn((Node { margin: UiRect::top(px(4)), ..default() }, ChildOf(boxed)))
			.with_child(theme.mono_text(more, theme::META, p.fg_faint))
			.observe(move |mut click: On<PointerClick>, mut cards: ResMut<ToolCards>| {
				click.propagate(false);
				if !cards.toggled.remove(&toggle_id) {
					cards.toggled.insert(toggle_id.clone());
				}
				cards.generation += 1;
			});
	}
}

fn sysbox(commands: &mut Commands, parent: Entity, theme: &Theme) -> Entity {
	commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				padding: UiRect::axes(px(10), px(8)),
				margin: UiRect::vertical(px(8)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(8.0),
				..default()
			},
			BorderColor::all(theme.p.hair),
			ChildOf(parent),
		))
		.id()
}

fn render_message(
	commands: &mut Commands,
	parent: Entity,
	message: &Value,
	session: &Session,
	theme: &Theme,
	cards: &ToolCards,
) {
	let p = &theme.p;
	match role(message) {
		Some(r @ ("user" | "developer")) => {
			let content = message.get("content").unwrap_or(&Value::Null);
			let text = util::text_of(content);
			let images: Vec<&Value> = content
				.as_array()
				.into_iter()
				.flatten()
				.filter(|b| b.get("type").and_then(Value::as_str) == Some("image"))
				.collect();
			if text.trim().is_empty() && images.is_empty() {
				return;
			}
			let developer = r == "developer";
			let bubble = commands
				.spawn((
					Node {
						flex_direction: FlexDirection::Column,
						margin: UiRect {
							left:   if developer { px(0) } else { percent(14) },
							top:    px(10),
							bottom: px(10),
							right:  px(0),
						},
						padding: UiRect::axes(px(12), px(8)),
						border: UiRect::all(px(if developer { 1.0 } else { 0.0 })),
						border_radius: BorderRadius {
							top_left:     px(14).into(),
							top_right:    px(14).into(),
							bottom_right: px(4).into(),
							bottom_left:  px(14).into(),
						},
						..default()
					},
					BackgroundColor(if developer {
						Color::NONE
					} else {
						p.user_message_bg
					}),
					BorderColor::all(p.hair),
					ChildOf(parent),
				))
				.id();
			if developer {
				commands.entity(bubble).insert(crate::view::Faded(0.75));
			}
			if !images.is_empty() {
				let row = commands
					.spawn((
						Node {
							column_gap: px(6),
							row_gap: px(6),
							flex_wrap: FlexWrap::Wrap,
							margin: UiRect::vertical(px(4)),
							..default()
						},
						ChildOf(bubble),
					))
					.id();
				for image in images {
					spawn_image_thumb(commands, row, image, theme);
				}
			}
			if !text.trim().is_empty() {
				markdown::spawn(commands, bubble, &text, theme, p.user_message_text);
			}
		},
		Some("assistant") => {
			render_assistant(commands, parent, message, session, theme, cards, false)
		},
		Some("bashExecution" | "jsExecution") => {
			let command = message
				.get("command")
				.or_else(|| message.get("code"))
				.and_then(Value::as_str)
				.unwrap_or_default();
			let output = message
				.get("output")
				.and_then(Value::as_str)
				.unwrap_or_default();
			let shell = commands
				.spawn((
					Node {
						flex_direction: FlexDirection::Column,
						margin: UiRect::vertical(px(10)),
						border: UiRect::all(px(1)),
						border_radius: theme::radius(8.0),
						overflow: Overflow::clip(),
						..default()
					},
					BackgroundColor(p.bg_inset),
					BorderColor::all(p.hair),
					ChildOf(parent),
				))
				.id();
			commands
				.spawn((Node { padding: UiRect::axes(px(10), px(6)), ..default() }, ChildOf(shell)))
				.with_child(theme.mono_text(format!("$ {command}"), 13.0, p.status_line_path));
			if !output.is_empty() {
				let (clipped, rest) = util::clip_lines(output, 16);
				let text = if rest > 0 {
					format!("{clipped}\n… {rest} more lines")
				} else {
					clipped
				};
				commands
					.spawn((
						Node {
							padding: UiRect::axes(px(10), px(6)),
							border: UiRect::top(px(1)),
							..default()
						},
						BorderColor::all(p.hair),
						ChildOf(shell),
					))
					.with_child(theme.mono_text(text, 12.0, p.fg_muted));
			}
			let cancelled = message.get("cancelled").and_then(Value::as_bool) == Some(true);
			let code = message.get("exitCode").and_then(Value::as_i64);
			if cancelled || code.is_some_and(|c| c != 0) {
				let note = if cancelled {
					"(cancelled)".to_owned()
				} else {
					format!("(exit {})", code.unwrap_or_default())
				};
				commands
					.spawn((
						Node { padding: UiRect::new(px(10), px(10), px(0), px(6)), ..default() },
						ChildOf(shell),
					))
					.with_child(theme.text(note, 14.0, p.err));
			}
		},
		_ => {},
	}
}

fn render_assistant(
	commands: &mut Commands,
	parent: Entity,
	message: &Value,
	session: &Session,
	theme: &Theme,
	cards: &ToolCards,
	live: bool,
) {
	let p = &theme.p;
	let root = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				margin: UiRect::vertical(px(10)),
				padding: UiRect::horizontal(px(2)),
				..default()
			},
			ChildOf(parent),
		))
		.id();
	for block in message
		.get("content")
		.and_then(Value::as_array)
		.into_iter()
		.flatten()
	{
		match block.get("type").and_then(Value::as_str) {
			Some("text") => {
				let text = block
					.get("text")
					.and_then(Value::as_str)
					.unwrap_or_default();
				if !text.trim().is_empty() {
					markdown::spawn(commands, root, text, theme, p.assistant_message_text);
				}
			},
			Some("thinking") => {
				let text = block
					.get("thinking")
					.and_then(Value::as_str)
					.unwrap_or_default()
					.trim();
				if text.is_empty() || cards.hide_thinking {
					continue;
				}
				let key = hash_of(("think", session.id, text));
				spawn_thinking(commands, root, text, key, live, cards.expand_all, theme);
			},
			Some("toolCall") => render_tool_card(commands, root, block, session, theme, cards, live),
			_ => {},
		}
	}
	spawn_stop(commands, root, message, theme);
}

/// Tallest a thinking block grows before it scrolls inside itself.
const THINK_MAX_HEIGHT: f32 = 320.0;

/// A thinking block's scroll box. Thoughts are never cut: a long one scrolls
/// within the box. Live ones follow the newest line until the user scrolls up
/// in them; finished ones open at the top.
#[derive(Component)]
pub struct ThinkBox {
	pub key:  u64,
	pub live: bool,
}

/// Where the user left each thinking box (survives rebuilds while streaming).
/// Absent: the default (live: bottom, finished: top).
#[derive(Resource, Default)]
pub struct ThinkScroll(pub std::collections::HashMap<u64, f32>);

/// A thinking box starts where it belongs before its first layout: the offset
/// the user left it at, else the newest line while live (layout clamps the
/// overshoot), else the top. Streaming redraws rebuild the box, so this keeps
/// each rebuild from flashing another position.
pub fn start_thinking(
	add: On<Add<ThinkBox>>,
	state: Res<ThinkScroll>,
	mut boxes: Query<(&ThinkBox, &mut ScrollPosition)>,
) {
	let Ok((think, mut scroll)) = boxes.get_mut(add.entity) else {
		return;
	};
	scroll.0.y = state
		.0
		.get(&think.key)
		.copied()
		.unwrap_or(if think.live { f32::MAX } else { 0.0 });
}

/// Keep every thinking box where it belongs (see [`ThinkBox`]).
pub fn place_thinking(
	state: Res<ThinkScroll>,
	mut boxes: Query<(&ThinkBox, &ComputedNode, &mut ScrollPosition)>,
) {
	for (think, computed, mut scroll) in &mut boxes {
		// Not laid out yet (spawned this frame): its range reads as 0, which
		// would scroll it to the top for a frame before the next one put it
		// back at the newest line, on every streaming redraw: the jitter.
		// `start_thinking` already placed it.
		if computed.size().y <= 0.0 || computed.content_size().y <= 0.0 {
			continue;
		}
		// Real offsets, not "∞": writing a value layout clamps would mark the
		// box changed (and re-run layout) every frame.
		let max = ((computed.content_size().y - computed.size().y) * computed.inverse_scale_factor())
			.max(0.0);
		let y = state
			.0
			.get(&think.key)
			.copied()
			.unwrap_or(if think.live { max } else { 0.0 })
			.min(max);
		if (scroll.0.y - y).abs() > 0.5 {
			scroll.0.y = y;
		}
	}
}

fn spawn_thinking(
	commands: &mut Commands,
	parent: Entity,
	text: &str,
	key: u64,
	live: bool,
	expand: bool,
	theme: &Theme,
) {
	let p = &theme.p;
	let thinking = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				margin: UiRect::vertical(px(6)),
				..default()
			},
			ChildOf(parent),
		))
		.id();
	commands
		.spawn((
			Node { min_height: px(28), align_items: AlignItems::Center, ..default() },
			ChildOf(thinking),
		))
		.with_child(theme.text(if live { "Thinking…" } else { "Thinking" }, 14.0, p.fg_faint));
	let body = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				padding: UiRect::new(px(10), px(6), px(6), px(6)),
				border: UiRect::left(px(2)),
				// Ctrl+O shows every thought at full height.
				max_height: if expand {
					Val::Auto
				} else {
					px(THINK_MAX_HEIGHT)
				},
				overflow: if expand {
					Overflow::visible()
				} else {
					Overflow::scroll_y()
				},
				..default()
			},
			ScrollPosition::default(),
			BorderColor::all(p.hair),
			crate::script::TestId("thinking"),
			ChildOf(thinking),
		))
		.id();
	if !expand {
		commands.entity(body).insert(ThinkBox { key, live });
	}
	commands.spawn((theme.text(text.to_owned(), 14.0, p.fg_muted), ChildOf(body)));
}

/// "Aborted" / "Error: …" under an assistant message that stopped early.
fn spawn_stop(commands: &mut Commands, parent: Entity, message: &Value, theme: &Theme) {
	let p = &theme.p;
	match message.get("stopReason").and_then(Value::as_str) {
		Some("aborted") => {
			commands.spawn((theme.text("Aborted", 14.0, p.err), ChildOf(parent)));
		},
		Some("error") => {
			let error = message
				.get("errorMessage")
				.and_then(Value::as_str)
				.unwrap_or("unknown error");
			commands.spawn((theme.text(format!("Error: {error}"), 14.0, p.err), ChildOf(parent)));
		},
		_ => {},
	}
}

/// `.tv-card`: status dot, tool name, argument summary; body with the result
/// text.
fn render_tool_card(
	commands: &mut Commands,
	parent: Entity,
	call: &Value,
	session: &Session,
	theme: &Theme,
	cards: &ToolCards,
	live: bool,
) {
	if cards.hide_tools {
		return;
	}
	let p = &theme.p;
	let id = call
		.get("id")
		.and_then(Value::as_str)
		.unwrap_or_default()
		.to_owned();
	let name = call
		.get("name")
		.and_then(Value::as_str)
		.unwrap_or("tool")
		.to_owned();
	let args = call.get("arguments").cloned().unwrap_or(Value::Null);
	let persisted = session.results.get(&id);
	let live_tool = session.live_tools.get(&id);
	let result = persisted.or_else(|| live_tool.and_then(|t| t.result.as_ref()));
	let running = persisted.is_none() && live_tool.map_or(live && session.busy(), |t| t.running);
	let is_error = result
		.and_then(|r| r.get("isError"))
		.and_then(Value::as_bool)
		== Some(true);
	// The todo tool's checklist (`details.phases`), drawn as one.
	let todo = (name == "todo")
		.then(|| {
			result
				.and_then(|r| r.pointer("/details/phases"))
				.and_then(Value::as_array)
		})
		.flatten()
		.filter(|phases| !phases.is_empty());
	// With thinking shown every card opens (running and failed ones too);
	// with it hidden (`Ctrl+T`), settled successes open (the web's green-dot
	// rule) and the todo list always. Toggling a card flips that.
	let default_open = cards.expand_all
		|| !cards.hide_thinking
		|| todo.is_some()
		|| (result.is_some() && !running && !is_error);
	// Per session, so two panes on the same conversation toggle independently.
	let toggle_id = format!("{}:{id}", session.id);
	let open = default_open != cards.toggled.contains(&toggle_id);

	let card = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				margin: UiRect::vertical(px(4)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(6.0),
				overflow: Overflow::clip(),
				..default()
			},
			BackgroundColor(p.bg_raised),
			BorderColor::all(if is_error {
				p.err.mix(&p.border, 0.6)
			} else {
				p.border
			}),
			ChildOf(parent),
		))
		.id();
	let head = commands
		.spawn((
			Node {
				align_items: AlignItems::Center,
				column_gap: px(8),
				padding: UiRect::axes(px(10), px(5)),
				..default()
			},
			ChildOf(card),
		))
		.observe(move |mut click: On<PointerClick>, mut cards: ResMut<ToolCards>| {
			click.propagate(false);
			if !cards.toggled.remove(&toggle_id) {
				cards.toggled.insert(toggle_id.clone());
			}
			cards.generation += 1;
		})
		.id();
	let status = if running {
		p.accent
	} else if result.is_none() {
		p.fg_faint
	} else if is_error {
		p.err
	} else {
		p.ok
	};
	let mut dot = commands.spawn((
		Node {
			width: px(7),
			height: px(7),
			border_radius: BorderRadius::MAX,
			flex_shrink: 0.0,
			..default()
		},
		BackgroundColor(status),
		ChildOf(head),
	));
	if running {
		dot.insert(LiveDot);
	}
	let mut name_font = theme.mono(11.0);
	name_font.weight = FontWeight::SEMIBOLD;
	commands.spawn((Text::new(name.clone()), name_font, TextColor(p.fg_muted), ChildOf(head)));
	commands
		.spawn((
			Node { flex_grow: 1.0, min_width: px(0), overflow: Overflow::clip(), ..default() },
			ChildOf(head),
		))
		.with_child((
			theme.mono_text(util::tool_summary(&name, &args), 11.5, p.fg_muted),
			TextLayout::no_wrap(),
		));
	commands.spawn((theme.mono_text(if open { "▾" } else { "▸" }, 12.0, p.fg_faint), ChildOf(head)));

	if !open {
		return;
	}
	if let Some(phases) = todo {
		render_todo(commands, card, phases, theme);
		return;
	}
	let text = result
		.map(|r| util::text_of(r.get("content").unwrap_or(&Value::Null)))
		.unwrap_or_default();
	if text.trim().is_empty() {
		return;
	}
	let body = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				padding: UiRect::new(px(10), px(10), px(8), px(10)),
				border: UiRect::top(px(1)),
				..default()
			},
			BorderColor::all(p.border),
			ChildOf(card),
		))
		.id();
	let (clipped, rest) = util::clip_lines(&text, if cards.expand_all { usize::MAX } else { 24 });
	let shown = if rest > 0 {
		format!("{clipped}\n… {rest} more lines")
	} else {
		clipped
	};
	commands
		.spawn((
			Node {
				padding: UiRect::axes(px(9), px(7)),
				border_radius: theme::radius(4.0),
				..default()
			},
			BackgroundColor(p.bg_inset),
			ChildOf(body),
		))
		.with_child((
			theme.mono_text(shown, 11.5, if is_error { p.err } else { p.fg }),
			TextLayout { linebreak: LineBreak::WordOrCharacter, ..default() },
		));
}

#[cfg(test)]
mod chunk_tests {
	use super::markdown_chunks;

	#[test]
	fn splits_paragraphs_but_not_fences_or_continuations() {
		let text = "One.\n\nTwo\nlines.\n\n```rs\nfn a() {}\n\nfn b() {}\n```\n\n- item\n\n  more \
		            of item\n\nEnd";
		let chunks = markdown_chunks(text);
		assert_eq!(
			chunks.concat(),
			text.trim_end_matches(char::is_whitespace).to_owned() + &text[text.trim_end().len()..]
		);
		assert_eq!(chunks.len(), 5, "{chunks:?}");
		assert!(chunks[2].contains("fn a") && chunks[2].contains("fn b"));
		assert!(chunks[3].contains("more of item"));
		// A finished paragraph keeps its chunk while the next one grows.
		assert_eq!(markdown_chunks("One.\n\nTw")[0], markdown_chunks("One.\n\nTwo words")[0]);
	}
}
