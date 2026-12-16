//! `.slashmenu`: completions for `/command` and its subcommands above the
//! composer, from the harness's command catalogue (`get_available_commands` /
//! `available_commands_update`). A port of the web client's `updateSlash` /
//! `drawSlash` / `acceptSlash`.

use bevy::{prelude::*, text::EditableText};
use serde_json::Value;

use crate::{
	chat::Composer,
	keys::{composer_text, set_composer_text},
	session::{SessionId, Sessions},
	theme::{self, Theme},
};

#[derive(Clone, PartialEq)]
pub struct SlashItem {
	pub insert: String,
	label:      String,
	desc:       String,
}

#[derive(Component)]
pub struct SlashMenu {
	pub session: SessionId,
	pub items:   Vec<SlashItem>,
	pub sel:     Option<usize>,
	/// Esc closed the menu for this text.
	pub hidden:  bool,
	text:        String,
	commands:    usize,
	rendered:    Option<(Vec<SlashItem>, Option<usize>, bool)>,
}

impl SlashMenu {
	pub fn new(session: SessionId) -> Self {
		Self {
			session,
			items: Vec::new(),
			sel: None,
			hidden: false,
			text: String::new(),
			commands: 0,
			rendered: None,
		}
	}

	pub fn open(&self) -> bool {
		!self.hidden && !self.items.is_empty()
	}

	pub fn step(&mut self, down: bool) {
		let last = self.items.len().saturating_sub(1);
		self.sel = Some(match (self.sel, down) {
			(None, _) => 0,
			(Some(i), true) => (i + 1).min(last),
			(Some(i), false) => i.saturating_sub(1),
		});
	}
}

/// The completions for a draft (`updateSlash`).
pub fn items_for(text: &str, commands: &[Value]) -> Vec<SlashItem> {
	if !text.starts_with('/') || text.contains('\n') {
		return Vec::new();
	}
	let str_of = |v: &Value, k: &str| {
		v.get(k)
			.and_then(Value::as_str)
			.unwrap_or_default()
			.to_owned()
	};
	let aliases = |c: &Value| -> Vec<String> {
		c.get("aliases")
			.and_then(Value::as_array)
			.into_iter()
			.flatten()
			.filter_map(Value::as_str)
			.map(str::to_owned)
			.collect()
	};
	match text.find(' ') {
		None => {
			let q = text[1..].to_lowercase();
			let mut matches: Vec<&Value> = commands
				.iter()
				.filter(|c| {
					str_of(c, "name").to_lowercase().contains(&q)
						|| aliases(c).iter().any(|a| a.to_lowercase().contains(&q))
				})
				.collect();
			matches.sort_by(|a, b| {
				let (na, nb) = (str_of(a, "name"), str_of(b, "name"));
				nb.to_lowercase()
					.starts_with(&q)
					.cmp(&na.to_lowercase().starts_with(&q))
					.then(na.cmp(&nb))
			});
			matches
				.into_iter()
				.take(40)
				.map(|c| {
					let name = str_of(c, "name");
					let desc = c
						.get("description")
						.and_then(Value::as_str)
						.filter(|d| !d.is_empty())
						.or_else(|| c.pointer("/input/hint").and_then(Value::as_str))
						.unwrap_or_default()
						.to_owned();
					SlashItem { insert: format!("/{name} "), label: format!("/{name}"), desc }
				})
				.collect()
		},
		Some(space) => {
			let head = &text[1..space];
			let Some(cmd) = commands
				.iter()
				.find(|c| str_of(c, "name") == head || aliases(c).iter().any(|a| a == head))
			else {
				return Vec::new();
			};
			let rest = text[space + 1..].to_lowercase();
			if rest.contains(' ') {
				return Vec::new();
			}
			cmd.get("subcommands")
				.and_then(Value::as_array)
				.into_iter()
				.flatten()
				.filter(|s| str_of(s, "name").to_lowercase().starts_with(&rest))
				.map(|s| {
					let name = str_of(s, "name");
					let desc = s
						.get("description")
						.and_then(Value::as_str)
						.filter(|d| !d.is_empty())
						.or_else(|| s.get("usage").and_then(Value::as_str))
						.unwrap_or_default()
						.to_owned();
					SlashItem { insert: format!("{}{name} ", &text[..=space]), label: name, desc }
				})
				.collect()
		},
	}
}

/// The harness catalogue plus commands the desktop answers itself.
fn with_local(commands: &[Value]) -> Vec<Value> {
	let mut all = commands.to_vec();
	if !all
		.iter()
		.any(|c| c.get("name").and_then(Value::as_str) == Some("hotkeys"))
	{
		all.push(serde_json::json!({"name": "hotkeys", "description": "Keyboard shortcuts"}));
	}
	for (name, description) in [
		("resume", "Reopen a saved conversation"),
		("login", "Sign in to a provider (Claude Pro/Max, …)"),
		("logout", "Remove a signed-in account"),
		("agents", "Agent hub: subagents, transcripts, steer, cancel (Alt+A)"),
		("swarm", "One prompt to several models at once (Alt+S)"),
	] {
		if !all
			.iter()
			.any(|c| c.get("name").and_then(Value::as_str) == Some(name))
		{
			all.push(serde_json::json!({"name": name, "description": description}));
		}
	}
	all
}

/// Recompute completions when the draft or the catalogue changes, and redraw.
pub fn update_slash(
	mut commands: Commands,
	sessions: Res<Sessions>,
	theme: Res<Theme>,
	composers: Query<(&Composer, &EditableText)>,
	mut menus: Query<(Entity, &mut SlashMenu, &mut Node, &mut ScrollPosition)>,
) {
	for (entity, mut menu, mut node, mut scroll) in &mut menus {
		let Some(session) = sessions.get(menu.session) else {
			continue;
		};
		let Some((_, text)) = composers.iter().find(|(c, _)| c.session == menu.session) else {
			continue;
		};
		let text = composer_text(text);
		if text != menu.text || session.commands.len() != menu.commands {
			let items = items_for(&text, &with_local(&session.commands));
			// Keep the highlighted row while the list stays the same (edits land a
			// frame after the key that made them).
			if items != menu.items {
				menu.items = items;
				menu.sel = None;
			}
			menu.hidden = false;
			menu.text = text;
			menu.commands = session.commands.len();
		}
		let state = (menu.items.clone(), menu.sel, menu.open());
		if menu.rendered.as_ref() == Some(&state) {
			continue;
		}
		menu.rendered = Some(state);
		if *crate::trace::ENABLED {
			info!(
				"trace: slash redraw items={} sel={:?} open={} text={:?}",
				menu.items.len(),
				menu.sel,
				menu.open(),
				menu.text
			);
		}
		commands.entity(entity).despawn_related::<Children>();
		node.display = if menu.open() {
			Display::Flex
		} else {
			Display::None
		};
		if !menu.open() {
			continue;
		}
		// Keep the selection in view (rows are at least TAP tall).
		if let Some(sel) = menu.sel {
			scroll.0.y = ((sel as f32 - 2.0) * theme::TAP).max(0.0);
		} else {
			scroll.0.y = 0.0;
		}
		let p = &theme.p;
		for (i, item) in menu.items.iter().enumerate() {
			let insert = item.insert.clone();
			let session_id = menu.session;
			let row = commands
				.spawn((
					Node {
						column_gap: px(8),
						padding: UiRect::axes(px(12), px(8)),
						min_height: px(theme::TAP),
						align_items: AlignItems::Center,
						flex_shrink: 0.0,
						overflow: Overflow::clip(),
						..default()
					},
					BackgroundColor(if menu.sel == Some(i) {
						p.wash
					} else {
						Color::NONE
					}),
					ChildOf(entity),
				))
				.observe(
					move |mut click: On<PointerClick>,
					      mut texts: Query<(&Composer, &mut EditableText)>| {
						click.propagate(false);
						if let Some((_, mut text)) =
							texts.iter_mut().find(|(c, _)| c.session == session_id)
						{
							set_composer_text(&mut text, &insert);
						}
					},
				)
				.id();
			commands.spawn((
				theme.mono_text(item.label.clone(), theme::SEG, p.accent),
				Pickable::IGNORE,
				ChildOf(row),
			));
			if !item.desc.is_empty() {
				commands.spawn((
					theme.text(item.desc.clone(), 13.0, p.fg_muted),
					TextLayout::no_wrap(),
					Pickable::IGNORE,
					ChildOf(row),
				));
			}
		}
	}
}

/// The `.slashmenu` container, placed above the composer row.
pub fn spawn(commands: &mut Commands, parent: Entity, session: SessionId, theme: &Theme) {
	commands.spawn((
		Node {
			display: Display::None,
			flex_direction: FlexDirection::Column,
			max_height: vh(34),
			overflow: Overflow::scroll_y(),
			border: UiRect::all(px(1)),
			border_radius: theme::radius(theme::RADIUS),
			margin: UiRect::bottom(px(6)),
			..default()
		},
		ScrollPosition::default(),
		BackgroundColor(theme.p.bg_raised),
		BorderColor::all(theme.p.hair),
		SlashMenu::new(session),
		ChildOf(parent),
	));
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;

	#[test]
	fn completes_commands_and_subcommands() {
		let commands = vec![
			json!({"name": "model", "description": "Pick a model"}),
			json!({"name": "mcp", "description": "MCP servers", "subcommands": [{"name": "list"}, {"name": "reload", "usage": "reload <server>"}]}),
			json!({"name": "compact", "aliases": ["cmp"]}),
		];
		let names = |t: &str| {
			items_for(t, &commands)
				.into_iter()
				.map(|i| i.label)
				.collect::<Vec<_>>()
		};
		assert_eq!(names("/m"), vec!["/mcp", "/model", "/compact"]);
		assert_eq!(names("/cmp"), vec!["/compact"]);
		assert_eq!(names("/mcp "), vec!["list", "reload"]);
		assert_eq!(items_for("/mcp re", &commands)[0].insert, "/mcp reload ");
		assert!(names("hello").is_empty());
	}
}
