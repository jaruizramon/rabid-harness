//! The agent hub (TUI Alt+A, `/agents`): every subagent of the session with its
//! status, task, current tool and spend; Transcript opens its messages
//! (updating live from progress frames), Steer sends it a message, Cancel kills
//! it without aborting the parent turn. Data from `get_subagents` /
//! `get_subagent_messages`, kept fresh by `subagent_progress` frames.

use bevy::prelude::*;
use serde_json::{Value, json};

use crate::{
	layout::Layout,
	local_slots::{self, Block, LocalSlotsFeed},
	session::{SessionId, Sessions},
	sheet,
	theme::{self, Theme},
	util,
};

#[derive(Resource, Default)]
pub struct HubUi {
	session: Option<SessionId>,
	layer:   Option<Entity>,
	body:    Option<Entity>,
	/// `(session.gen_hub, local slots block key)` of the last draw.
	drawn:   (u64, u64),
}

pub fn status_color(theme: &Theme, status: &str) -> Color {
	let p = &theme.p;
	match status {
		"running" => p.accent,
		"pending" => p.fg_muted,
		"completed" => p.ok,
		"failed" => p.err,
		"aborted" => p.warn,
		_ => p.fg_faint,
	}
}

/// Running or pending subagents (the status chip's count).
pub fn active_count(subagents: &[Value]) -> usize {
	subagents
		.iter()
		.filter(|a| matches!(a.get("status").and_then(Value::as_str), Some("running" | "pending")))
		.count()
}

pub fn render_hub(
	mut commands: Commands,
	mut ui: ResMut<HubUi>,
	sessions: Res<Sessions>,
	layout: Res<Layout>,
	theme: Res<Theme>,
	feed: Res<LocalSlotsFeed>,
) {
	let focused = layout.session_of(layout.focus);
	let want = focused
		.filter(|id| sessions.get(*id).is_some_and(|s| s.hub.is_some()))
		.or_else(|| {
			sessions
				.map
				.values()
				.find(|s| s.hub.is_some())
				.map(|s| s.id)
		});
	if want != ui.session {
		if let Some(layer) = ui.layer.take() {
			commands.entity(layer).try_despawn();
		}
		*ui = HubUi { session: want, ..default() };
		let Some(id) = want else { return };
		let (layer, body) = sheet::spawn_sized(&mut commands, &theme, "Agents", 46, 760.0);
		commands
			.entity(layer)
			.insert(crate::script::TestId("agent-hub"))
			.observe(move |_close: On<sheet::SheetClose>, mut sessions: ResMut<Sessions>| {
				if let Some(s) = sessions.get_mut(id) {
					// Esc in a transcript goes back to the list first.
					if matches!(s.hub, Some(Some(_))) {
						s.hub_show(None);
					} else {
						s.close_hub();
					}
				}
			});
		ui.layer = Some(layer);
		ui.body = Some(body);
		ui.drawn = (u64::MAX, 0);
	}
	let (Some(id), Some(body)) = (ui.session, ui.body) else {
		return;
	};
	let Some(session) = sessions.get(id) else {
		return;
	};
	// The local model's slots (when a pane runs on it) sit above the list.
	let local = local_slots::view(&feed, &sessions).map(|v| local_slots::block(&v));
	let stamp = (session.gen_hub, local.as_ref().map_or(0, local_slots::key));
	if ui.drawn == stamp {
		return;
	}
	ui.drawn = stamp;
	commands.entity(body).despawn_related::<Children>();
	match session.hub.clone().flatten() {
		None => draw_list(&mut commands, body, id, &session.subagents, local.as_ref(), &theme),
		Some(agent) => {
			let snapshot = session
				.subagents
				.iter()
				.find(|a| a.get("id").and_then(Value::as_str) == Some(agent.as_str()));
			draw_transcript(&mut commands, body, id, &agent, snapshot, &session.hub_messages, &theme);
		},
	}
}

fn draw_list(
	commands: &mut Commands,
	body: Entity,
	session: SessionId,
	subagents: &[Value],
	local: Option<&Block>,
	theme: &Theme,
) {
	let p = &theme.p;
	if let Some(block) = local {
		local_slots::draw_block(commands, body, theme, block);
	}
	if subagents.is_empty() {
		commands.spawn((
			theme.text(
				"No subagents in this session yet. They appear here when the agent runs tasks.",
				theme::BODY,
				p.fg_muted,
			),
			ChildOf(body),
		));
	}
	for agent in subagents {
		let s = |k: &str| {
			agent
				.get(k)
				.and_then(Value::as_str)
				.unwrap_or_default()
				.to_owned()
		};
		let id = s("id");
		let status = s("status");
		let progress = agent.get("progress").cloned().unwrap_or(Value::Null);
		let ps = |k: &str| {
			progress
				.get(k)
				.and_then(Value::as_str)
				.unwrap_or_default()
				.to_owned()
		};
		let pn = |k: &str| progress.get(k).and_then(Value::as_f64).unwrap_or(0.0);
		let row = commands
			.spawn((
				Node {
					flex_direction: FlexDirection::Column,
					row_gap: px(4),
					padding: UiRect::axes(px(12), px(10)),
					border: UiRect::left(px(3)),
					flex_shrink: 0.0,
					..default()
				},
				BackgroundColor(p.bg_inset),
				BorderColor::all(status_color(theme, &status)),
				ChildOf(body),
			))
			.id();
		let head = commands
			.spawn((
				Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
				ChildOf(row),
			))
			.id();
		commands
			.spawn((theme.mono_text("●", theme::SEG, status_color(theme, &status)), ChildOf(head)));
		let mut font = theme.ui(15.0);
		font.weight = FontWeight::SEMIBOLD;
		let index = agent.get("index").and_then(Value::as_i64).unwrap_or(0);
		commands.spawn((
			Text::new(format!("{} #{index}", s("agent"))),
			font,
			TextColor(p.fg),
			ChildOf(head),
		));
		commands.spawn((
			theme.mono_text(status.clone(), 11.0, status_color(theme, &status)),
			ChildOf(head),
		));
		commands.spawn((Node { flex_grow: 1.0, ..default() }, ChildOf(head)));
		let meta =
			format!("{} tools · {} tok", pn("toolCount") as i64, util::fmt_tokens(pn("tokens")));
		commands.spawn((theme.mono_text(meta, 11.0, p.fg_faint), ChildOf(head)));
		let task = [s("description"), s("task"), ps("task")]
			.into_iter()
			.find(|t| !t.is_empty())
			.unwrap_or_default();
		if !task.is_empty() {
			let (line, _) = util::clip_lines(&task, 2);
			commands.spawn((theme.text(line, 13.0, p.fg_muted), ChildOf(row)));
		}
		let tool = ps("currentTool");
		let now = if !tool.is_empty() {
			format!("→ {tool} {}", ps("currentToolArgs"))
		} else {
			ps("lastIntent")
		};
		if !now.trim().is_empty() && status == "running" {
			let (line, _) = util::clip_lines(&now, 1);
			commands.spawn((
				theme.mono_text(line, 12.0, p.accent),
				TextLayout::no_wrap(),
				ChildOf(row),
			));
		}
		let actions = commands
			.spawn((Node { column_gap: px(6), margin: UiRect::top(px(2)), ..default() }, ChildOf(row)))
			.id();
		let open = sheet::button(commands, actions, theme, "Transcript", false, false);
		let open_id = id.clone();
		commands
			.entity(open)
			.insert(crate::script::TestId("hub-transcript"))
			.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
				click.propagate(false);
				if let Some(s) = sessions.get_mut(session) {
					s.hub_show(Some(open_id.clone()));
				}
			});
		if matches!(status.as_str(), "running" | "pending") {
			let steer = sheet::button(commands, actions, theme, "Steer", false, false);
			let steer_id = id.clone();
			commands.entity(steer).observe(
				move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
					click.propagate(false);
					if let Some(s) = sessions.get_mut(session) {
						s.dialogs.push_front(json!({
							"id": format!("local:steer:{steer_id}"),
							"method": "input",
							"title": format!("Steer {steer_id}"),
							"placeholder": "Message for the subagent",
						}));
						s.gen_dialog += 1;
					}
				},
			);
			let cancel = sheet::button(commands, actions, theme, "Cancel", false, true);
			let cancel_id = id.clone();
			commands.entity(cancel).observe(
				move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
					click.propagate(false);
					if let Some(s) = sessions.get_mut(session) {
						s.cancel_subagent(&cancel_id);
					}
				},
			);
		}
	}
	commands.spawn((
		theme.mono_text("esc close · live while subagents run", theme::META, p.fg_faint),
		ChildOf(body),
	));
}

fn draw_transcript(
	commands: &mut Commands,
	body: Entity,
	session: SessionId,
	agent: &str,
	snapshot: Option<&Value>,
	messages: &[Value],
	theme: &Theme,
) {
	let p = &theme.p;
	let bar = commands
		.spawn((
			Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
			ChildOf(body),
		))
		.id();
	let back = sheet::button(commands, bar, theme, "← Agents", false, false);
	commands
		.entity(back)
		.insert(crate::script::TestId("hub-back"))
		.observe(move |mut click: On<PointerClick>, mut sessions: ResMut<Sessions>| {
			click.propagate(false);
			if let Some(s) = sessions.get_mut(session) {
				s.hub_show(None);
			}
		});
	let status = snapshot
		.and_then(|a| a.get("status"))
		.and_then(Value::as_str)
		.unwrap_or("unknown");
	commands.spawn((
		theme.mono_text(format!("{agent} · {status}"), theme::SEG, status_color(theme, status)),
		ChildOf(bar),
	));
	if messages.is_empty() {
		commands.spawn((theme.text("No messages yet.", theme::BODY, p.fg_muted), ChildOf(body)));
		return;
	}
	for message in messages {
		let role = message
			.get("role")
			.and_then(Value::as_str)
			.unwrap_or_default();
		let content = message.get("content").cloned().unwrap_or(Value::Null);
		let (label, color) = match role {
			"user" => ("task", p.accent),
			"assistant" => ("agent", p.fg),
			"toolResult" => ("result", p.fg_faint),
			other => (other, p.fg_muted),
		};
		let mut lines = Vec::new();
		let text = util::text_of(&content);
		if !text.trim().is_empty() {
			let max = if role == "toolResult" { 6 } else { 40 };
			let (clipped, more) = util::clip_lines(text.trim(), max);
			lines.push(if more > 0 {
				format!("{clipped}\n… {more} more lines")
			} else {
				clipped
			});
		}
		for call in content
			.as_array()
			.into_iter()
			.flatten()
			.filter(|b| b.get("type").and_then(Value::as_str) == Some("toolCall"))
		{
			let name = call.get("name").and_then(Value::as_str).unwrap_or("tool");
			lines.push(format!(
				"→ {}",
				util::tool_summary(name, call.get("arguments").unwrap_or(&Value::Null))
			));
		}
		if lines.is_empty() {
			continue;
		}
		let block = commands
			.spawn((
				Node {
					flex_direction: FlexDirection::Column,
					row_gap: px(2),
					flex_shrink: 0.0,
					..default()
				},
				ChildOf(body),
			))
			.id();
		commands.spawn((theme.mono_text(label, 11.0, color), ChildOf(block)));
		let mono = role == "toolResult";
		for line in lines {
			if mono || line.starts_with('→') {
				commands.spawn((theme.mono_text(line, 12.0, p.fg_muted), ChildOf(block)));
			} else {
				commands.spawn((theme.text(line, 14.0, p.fg), ChildOf(block)));
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn counts_active_subagents() {
		let list = vec![
			json!({"status": "running"}),
			json!({"status": "completed"}),
			json!({"status": "pending"}),
		];
		assert_eq!(active_count(&list), 2);
	}
}
