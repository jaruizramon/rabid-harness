//! The pane menu (`⋯` in the bar): the split/close/directory items of the web's
//! "Menu" sheet.

use bevy::prelude::*;

use crate::{
	layout::{Dir, Layout, PaneContent, PaneId},
	session::{SessionId, Sessions, ToastLevel},
	sheet,
	theme::{MAX_CHAT_PANES, Theme},
	toast::Toasts,
};

#[derive(Resource, Default)]
pub struct MenuRequest {
	/// Open the menu for this pane.
	pub open: Option<PaneId>,
	layer:    Option<Entity>,
}

#[derive(Clone, Copy)]
enum Action {
	SplitRight,
	SplitDown,
	Close,
	Artifacts,
	OtherDirectory,
	Stop,
}

pub fn render_menu(
	mut commands: Commands,
	mut request: ResMut<MenuRequest>,
	layout: Res<Layout>,
	sessions: Res<Sessions>,
	theme: Res<Theme>,
) {
	let Some(pane) = request.open.take() else {
		return;
	};
	if let Some(layer) = request.layer.take() {
		commands.entity(layer).despawn();
	}
	let session = layout.session_of(pane);
	let (layer, body) = sheet::spawn(&mut commands, &theme, "Menu", 40);
	request.layer = Some(layer);
	commands.entity(layer).observe(
		move |_close: On<crate::sheet::SheetClose>,
		      mut commands: Commands,
		      mut request: ResMut<MenuRequest>| {
			if let Some(layer) = request.layer.take() {
				commands.entity(layer).despawn();
			}
		},
	);
	let can_split = layout.chat_panes() < MAX_CHAT_PANES;
	let mut items: Vec<(&str, String, Action)> = Vec::new();
	if can_split {
		items.push((
			"Split right",
			"open a second pane beside this one (Ctrl+\\)".into(),
			Action::SplitRight,
		));
		items.push((
			"Split down",
			"open a second pane below this one (Ctrl+Shift+\\)".into(),
			Action::SplitDown,
		));
	}
	if layout.panes.len() > 1 {
		items.push((
			"Close this pane",
			"collapse back into the sibling pane (Ctrl+W)".into(),
			Action::Close,
		));
	}
	if let Some(id) = session {
		let open = layout.artifacts_pane_of(id).is_some();
		let count = sessions.get(id).map_or(0, |s| s.artifacts.list().len());
		items.push((
			if open {
				"Hide artifacts"
			} else {
				"Show artifacts"
			},
			format!("{count} this session (Ctrl+.)"),
			Action::Artifacts,
		));
		items.push((
			"Open another directory…",
			"a session in a folder, in this pane".into(),
			Action::OtherDirectory,
		));
		if sessions.get(id).is_some_and(|s| s.busy()) {
			items.push((
				"Stop the agent",
				"interrupt the running turn (Ctrl+C on an empty composer)".into(),
				Action::Stop,
			));
		}
	}
	for (title, meta, action) in items {
		let item = sheet::item(&mut commands, body, &theme, title, Some(&meta));
		commands.entity(item).observe(
			move |mut click: On<PointerClick>,
			      mut commands: Commands,
			      mut request: ResMut<MenuRequest>,
			      mut layout: ResMut<Layout>,
			      mut sessions: ResMut<Sessions>,
			      mut toasts: ResMut<Toasts>| {
				click.propagate(false);
				if let Some(layer) = request.layer.take() {
					commands.entity(layer).despawn();
				}
				run(action, pane, session, &mut layout, &mut sessions, &mut toasts);
			},
		);
	}
}

fn run(
	action: Action,
	pane: PaneId,
	session: Option<SessionId>,
	layout: &mut Layout,
	sessions: &mut Sessions,
	toasts: &mut Toasts,
) {
	let cwd = session
		.and_then(|s| sessions.get(s))
		.map(|s| s.cwd.clone())
		.or_else(|| match layout.panes.get(&pane) {
			Some(PaneContent::Placeholder { cwd }) => Some(cwd.clone()),
			_ => None,
		})
		.unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
	match action {
		Action::SplitRight | Action::SplitDown => {
			let dir = if matches!(action, Action::SplitRight) {
				Dir::H
			} else {
				Dir::V
			};
			match layout.split(pane, dir, PaneContent::Placeholder { cwd }) {
				Some(new) => layout.focus = new,
				None => toasts.push("Four panes is the maximum.", ToastLevel::Warn),
			}
		},
		Action::Close => {
			layout.close(pane);
		},
		Action::Artifacts => {
			layout.focus = pane;
			layout.toggle_artifacts();
		},
		Action::OtherDirectory => layout.set_content(pane, PaneContent::Placeholder { cwd }),
		Action::Stop => {
			if let Some(s) = session.and_then(|s| sessions.get_mut(s)) {
				s.abort();
			}
		},
	}
}

/// Keyboard: `Ctrl+.` artifacts, `Ctrl+\` split right, `Ctrl+Shift+\` split
/// down, `Ctrl+W` close, `Ctrl+1…9` focus pane, `Ctrl+Alt+←/→` previous/next
/// pane.
pub fn shortcuts(
	keys: Res<ButtonInput<KeyCode>>,
	mut layout: ResMut<Layout>,
	mut sessions: ResMut<Sessions>,
	mut toasts: ResMut<Toasts>,
) {
	let ctrl = keys.any_pressed([KeyCode::ControlLeft, KeyCode::ControlRight]);
	if !ctrl {
		return;
	}
	let shift = keys.any_pressed([KeyCode::ShiftLeft, KeyCode::ShiftRight]);
	let alt = keys.any_pressed([KeyCode::AltLeft, KeyCode::AltRight]);
	let focus = layout.focus;
	let session = layout.session_of(focus);
	if keys.just_pressed(KeyCode::Period) {
		layout.toggle_artifacts();
	} else if keys.just_pressed(KeyCode::Backslash) {
		let action = if shift {
			Action::SplitDown
		} else {
			Action::SplitRight
		};
		run(action, focus, session, &mut layout, &mut sessions, &mut toasts);
	} else if keys.just_pressed(KeyCode::KeyW) {
		layout.close(focus);
	} else if alt
		&& (keys.just_pressed(KeyCode::ArrowLeft) || keys.just_pressed(KeyCode::ArrowRight))
	{
		let order = layout.ordered_panes();
		if let Some(i) = order.iter().position(|p| *p == focus) {
			let next = if keys.just_pressed(KeyCode::ArrowRight) {
				(i + 1) % order.len()
			} else {
				(i + order.len() - 1) % order.len()
			};
			layout.focus = order[next];
		}
	} else {
		let digits = [
			KeyCode::Digit1,
			KeyCode::Digit2,
			KeyCode::Digit3,
			KeyCode::Digit4,
			KeyCode::Digit5,
			KeyCode::Digit6,
			KeyCode::Digit7,
			KeyCode::Digit8,
			KeyCode::Digit9,
		];
		if let Some(n) = digits.iter().position(|k| keys.just_pressed(*k))
			&& let Some(pane) = layout.ordered_panes().get(n).copied()
		{
			layout.focus = pane;
		}
	}
}
