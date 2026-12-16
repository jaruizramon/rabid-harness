//! `/usage` as a sheet (the TUI's usage dashboard): one card per provider with
//! a meter per quota window (accent when fine, warning under pressure, error
//! when exhausted, reset time on the right), then this session's token, cache
//! and cost totals. Data from `get_usage_report`.

use bevy::prelude::*;
use serde_json::Value;

use crate::{
	layout::Layout,
	session::{SessionId, Sessions},
	sheet,
	theme::{self, Theme},
	util,
};

#[derive(Resource, Default)]
pub struct UsageUi {
	session: Option<SessionId>,
	layer:   Option<Entity>,
}

/// Fraction used (0..1, above 1 is overage), as `resolveUsedFraction` reads it.
pub fn used_fraction(amount: &Value) -> Option<f64> {
	let n = |k: &str| amount.get(k).and_then(Value::as_f64);
	if let Some(f) = n("usedFraction") {
		return Some(f);
	}
	if let (Some(used), Some(limit)) = (n("used"), n("limit"))
		&& limit > 0.0
	{
		return Some(used / limit);
	}
	if amount.get("unit").and_then(Value::as_str) == Some("percent")
		&& let Some(used) = n("used")
	{
		return Some(used / 100.0);
	}
	n("remainingFraction").map(|r| (1.0 - r).max(0.0))
}

/// `resets in 2h 14m` / `resets in 3d 4h`, from the server clock.
pub fn resets_in(resets_at: f64, now: f64, verb: &str) -> Option<String> {
	let secs = ((resets_at - now) / 1000.0).round() as i64;
	if secs <= 0 {
		return None;
	}
	let (d, h, m) = (secs / 86_400, secs % 86_400 / 3600, secs % 3600 / 60);
	let span = if d > 0 {
		format!("{d}d {h}h")
	} else if h > 0 {
		format!("{h}h {m}m")
	} else {
		format!("{}m", m.max(1))
	};
	Some(format!("{verb} in {span}"))
}

fn amount_text(amount: &Value, fraction: Option<f64>) -> String {
	let n = |k: &str| amount.get(k).and_then(Value::as_f64);
	let unit = amount
		.get("unit")
		.and_then(Value::as_str)
		.unwrap_or("unknown");
	match (n("used"), n("limit"), unit) {
		(Some(used), Some(limit), "usd") => format!("${used:.2} / ${limit:.2}"),
		(Some(used), Some(limit), "tokens") => {
			format!("{} / {}", util::fmt_tokens(used), util::fmt_tokens(limit))
		},
		(Some(used), Some(limit), u) if u != "percent" => format!("{used:.0} / {limit:.0} {u}"),
		_ => fraction
			.map(|f| format!("{:.0}%", f * 100.0))
			.unwrap_or_else(|| "—".into()),
	}
}

pub fn render_usage(
	mut commands: Commands,
	mut ui: ResMut<UsageUi>,
	sessions: Res<Sessions>,
	layout: Res<Layout>,
	theme: Res<Theme>,
) {
	let focused = layout.session_of(layout.focus);
	let want = focused
		.filter(|id| sessions.get(*id).is_some_and(|s| s.usage.is_some()))
		.or_else(|| {
			sessions
				.map
				.values()
				.find(|s| s.usage.is_some())
				.map(|s| s.id)
		});
	if want == ui.session {
		return;
	}
	if let Some(layer) = ui.layer.take() {
		commands.entity(layer).try_despawn();
	}
	ui.session = want;
	let Some(id) = want else { return };
	let Some(report) = sessions.get(id).and_then(|s| s.usage.as_ref()) else {
		return;
	};
	ui.layer = Some(build(&mut commands, id, report, &theme));
}

fn build(commands: &mut Commands, session: SessionId, data: &Value, theme: &Theme) -> Entity {
	let p = &theme.p;
	let (layer, body) = sheet::spawn_sized(commands, theme, "Usage", 46, 680.0);
	commands
		.entity(layer)
		.insert(crate::script::TestId("usage-sheet"))
		.observe(move |_close: On<sheet::SheetClose>, mut sessions: ResMut<Sessions>| {
			if let Some(s) = sessions.get_mut(session) {
				s.usage = None;
			}
		});
	let now = data.get("now").and_then(Value::as_f64).unwrap_or(0.0);
	let current = data.get("currentProvider").and_then(Value::as_str);
	let reports = data
		.get("reports")
		.and_then(Value::as_array)
		.cloned()
		.unwrap_or_default();
	if reports.is_empty() {
		commands.spawn((
			theme.text(
				"No provider reports usage limits for the signed-in accounts.",
				theme::META,
				p.fg_muted,
			),
			ChildOf(body),
		));
	}
	for report in &reports {
		let provider = report
			.get("provider")
			.and_then(Value::as_str)
			.unwrap_or("provider");
		let card = card(commands, body, theme);
		let head = commands
			.spawn((
				Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
				ChildOf(card),
			))
			.id();
		let mut font = theme.ui(15.0);
		font.weight = FontWeight::SEMIBOLD;
		commands.spawn((Text::new(provider), font, TextColor(p.fg), ChildOf(head)));
		if Some(provider) == current {
			commands.spawn((theme.mono_text("in use", 11.0, p.accent), ChildOf(head)));
		}
		for note in report
			.get("notes")
			.and_then(Value::as_array)
			.into_iter()
			.flatten()
			.filter_map(Value::as_str)
		{
			commands.spawn((theme.text(note, 12.0, p.fg_muted), ChildOf(card)));
		}
		for limit in report
			.get("limits")
			.and_then(Value::as_array)
			.into_iter()
			.flatten()
		{
			limit_row(commands, card, limit, now, theme);
		}
		if let Some(credits) = report
			.get("resetCredits")
			.and_then(|c| c.get("available"))
			.and_then(Value::as_f64)
			.filter(|c| *c > 0.0)
		{
			commands.spawn((
				theme.mono_text(
					format!("{credits:.0} saved reset(s) · /usage reset"),
					theme::META,
					p.fg_muted,
				),
				ChildOf(card),
			));
		}
	}
	// This session's totals.
	if let Some(stats) = data.get("stats") {
		let n = |k: &str| stats.get(k).and_then(Value::as_f64).unwrap_or(0.0);
		let card = card(commands, body, theme);
		let mut font = theme.ui(15.0);
		font.weight = FontWeight::SEMIBOLD;
		commands.spawn((Text::new("This session"), font, TextColor(p.fg), ChildOf(card)));
		let grid = commands
			.spawn((
				Node { flex_wrap: FlexWrap::Wrap, column_gap: px(18), row_gap: px(6), ..default() },
				ChildOf(card),
			))
			.id();
		let mut cells = vec![
			("input", util::fmt_tokens(n("input"))),
			("output", util::fmt_tokens(n("output"))),
			("cache read", util::fmt_tokens(n("cacheRead"))),
			("cache write", util::fmt_tokens(n("cacheWrite"))),
			("total", util::fmt_tokens(n("totalTokens"))),
			("cost", format!("${:.4}", n("cost"))),
		];
		if n("subagentCost") > 0.0 {
			cells.push(("subagents", format!("${:.4}", n("subagentCost"))));
		}
		if n("premiumRequests") > 0.0 {
			cells.push(("premium requests", format!("{:.0}", n("premiumRequests"))));
		}
		for (label, value) in cells {
			let cell = commands
				.spawn((Node { flex_direction: FlexDirection::Column, ..default() }, ChildOf(grid)))
				.id();
			commands.spawn((theme.mono_text(label, 11.0, p.fg_faint), ChildOf(cell)));
			commands.spawn((theme.mono_text(value, theme::SEG, p.fg), ChildOf(cell)));
		}
	}
	commands.spawn((
		theme.mono_text("esc close · /usage reset spends a saved reset", theme::META, p.fg_faint),
		ChildOf(body),
	));
	layer
}

fn card(commands: &mut Commands, parent: Entity, theme: &Theme) -> Entity {
	commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				row_gap: px(8),
				padding: UiRect::all(px(12)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(theme::RADIUS),
				flex_shrink: 0.0,
				..default()
			},
			BorderColor::all(theme.p.hair),
			BackgroundColor(theme.p.bg_inset),
			ChildOf(parent),
		))
		.id()
}

fn limit_row(commands: &mut Commands, parent: Entity, limit: &Value, now: f64, theme: &Theme) {
	let p = &theme.p;
	let amount = limit.get("amount").cloned().unwrap_or(Value::Null);
	let fraction = used_fraction(&amount);
	let status = limit
		.get("status")
		.and_then(Value::as_str)
		.unwrap_or_else(|| match fraction {
			Some(f) if f >= 1.0 => "exhausted",
			Some(f) if f >= 0.8 => "warning",
			Some(_) => "ok",
			None => "unknown",
		});
	let tone = match status {
		"exhausted" => p.err,
		"warning" => p.warn,
		"ok" => p.accent,
		_ => p.fg_faint,
	};
	let row = commands
		.spawn((
			Node { flex_direction: FlexDirection::Column, row_gap: px(4), ..default() },
			ChildOf(parent),
		))
		.id();
	let top = commands
		.spawn((
			Node { column_gap: px(8), align_items: AlignItems::Baseline, ..default() },
			ChildOf(row),
		))
		.id();
	let label = limit
		.get("label")
		.and_then(Value::as_str)
		.unwrap_or("limit");
	commands.spawn((theme.text(label, theme::BODY, p.fg), ChildOf(top)));
	let window = limit.pointer("/window/label").and_then(Value::as_str);
	if let Some(window) = window.filter(|w| !label.contains(*w)) {
		commands.spawn((theme.mono_text(window, 11.0, p.fg_faint), ChildOf(top)));
	}
	commands.spawn((Node { flex_grow: 1.0, ..default() }, ChildOf(top)));
	commands
		.spawn((theme.mono_text(amount_text(&amount, fraction), theme::SEG, tone), ChildOf(top)));
	// Meter.
	let track = commands
		.spawn((
			Node {
				height: px(8),
				border_radius: theme::radius(4.0),
				overflow: Overflow::clip(),
				..default()
			},
			BackgroundColor(p.hair),
			ChildOf(row),
		))
		.id();
	commands.spawn((
		Node {
			width: percent((fraction.unwrap_or(0.0) * 100.0).clamp(0.0, 100.0) as f32),
			height: percent(100),
			..default()
		},
		BackgroundColor(tone),
		crate::script::TestId("usage-meter"),
		ChildOf(track),
	));
	let verb = limit
		.pointer("/window/resetLabel")
		.and_then(Value::as_str)
		.unwrap_or("resets");
	let mut foot = Vec::new();
	if let Some(at) = limit.pointer("/window/resetsAt").and_then(Value::as_f64)
		&& let Some(text) = resets_in(at, now, verb)
	{
		foot.push(text);
	}
	foot.extend(
		limit
			.get("notes")
			.and_then(Value::as_array)
			.into_iter()
			.flatten()
			.filter_map(Value::as_str)
			.map(str::to_owned),
	);
	if !foot.is_empty() {
		commands.spawn((theme.mono_text(foot.join(" · "), 11.0, p.fg_muted), ChildOf(row)));
	}
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;

	#[test]
	fn reads_fractions_and_resets() {
		assert_eq!(used_fraction(&json!({"usedFraction": 0.4, "unit": "percent"})), Some(0.4));
		assert_eq!(
			used_fraction(&json!({"used": 30.0, "limit": 120.0, "unit": "requests"})),
			Some(0.25)
		);
		assert_eq!(used_fraction(&json!({"used": 72.0, "unit": "percent"})), Some(0.72));
		assert_eq!(used_fraction(&json!({"remainingFraction": 0.1, "unit": "percent"})), Some(0.9));
		assert_eq!(used_fraction(&json!({"unit": "unknown"})), None);
		assert_eq!(
			resets_in(1_000.0 + 8_040_000.0, 1_000.0, "resets").as_deref(),
			Some("resets in 2h 14m")
		);
		assert_eq!(resets_in(0.0, 5.0, "resets"), None);
		assert_eq!(
			amount_text(&json!({"used": 3.5, "limit": 10.0, "unit": "usd"}), Some(0.35)),
			"$3.50 / $10.00"
		);
	}
}
