//! An empty pane: choose a directory and start or continue a conversation there
//! (the web's split placeholder and "Open another directory…").

use std::path::PathBuf;

use bevy::{
	input::keyboard::{Key, KeyboardInput},
	input_focus::FocusedInput,
	prelude::*,
	text::{EditableText, TextCursorStyle},
	ui_widgets::TextInput,
};
use rabid_agent_rpc::SpawnOptions;

use crate::{
	layout::{Layout, PaneContent, PaneId},
	session::{Sessions, ToastLevel},
	sheet,
	theme::{self, Theme},
	toast::Toasts,
	util,
};

#[derive(Component)]
pub struct DirField {
	pub pane: PaneId,
}

/// Folders chosen in the system file manager, delivered to their pane's field.
#[derive(Resource)]
pub struct FolderPicks {
	tx:   crossbeam_channel::Sender<(Option<PaneId>, PathBuf)>,
	rx:   crossbeam_channel::Receiver<(Option<PaneId>, PathBuf)>,
	/// A dialog is open (a second click does not stack another).
	busy: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl FolderPicks {
	/// As if the chooser returned `dir` for the first empty pane (UI test
	/// scripts).
	pub fn inject(&self, dir: PathBuf) {
		let _ = self.tx.send((None, dir));
	}
}

impl Default for FolderPicks {
	fn default() -> Self {
		let (tx, rx) = crossbeam_channel::unbounded();
		Self { tx, rx, busy: Default::default() }
	}
}

/// Open the system folder chooser (xdg desktop portal) off the main thread.
fn browse(pane: PaneId, start: PathBuf, picks: &FolderPicks) {
	use std::sync::atomic::Ordering;
	if picks.busy.swap(true, Ordering::SeqCst) {
		return;
	}
	let (tx, busy) = (picks.tx.clone(), picks.busy.clone());
	std::thread::spawn(move || {
		let mut dialog = rfd::FileDialog::new().set_title("Open a conversation in…");
		if start.is_dir() {
			dialog = dialog.set_directory(&start);
		}
		if let Some(dir) = dialog.pick_folder() {
			let _ = tx.send((Some(pane), dir));
		}
		busy.store(false, Ordering::SeqCst);
	});
}

/// Put a chosen folder into its pane's directory field.
pub fn apply_folder_picks(
	picks: Res<FolderPicks>,
	mut fields: Query<(Entity, &mut EditableText, &DirField)>,
	mut focus: ResMut<bevy::input_focus::InputFocus>,
) {
	for (pane, dir) in picks.rx.try_iter() {
		if let Some((entity, mut text, _)) = fields
			.iter_mut()
			.find(|(_, _, f)| pane.is_none_or(|p| f.pane == p))
		{
			crate::keys::set_composer_text(&mut text, &util::short_path(&dir));
			focus.set(entity, bevy::input_focus::FocusCause::Auto);
		}
	}
}

pub fn spawn(
	commands: &mut Commands,
	parent: Entity,
	pane: PaneId,
	cwd: &std::path::Path,
	theme: &Theme,
) {
	let p = &theme.p;
	let column = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				row_gap: px(10),
				margin: UiRect::AUTO,
				width: px(460),
				max_width: percent(92),
				padding: UiRect::all(px(24)),
				..default()
			},
			ChildOf(parent),
		))
		.id();
	let mut font = theme.ui(18.0);
	font.weight = FontWeight::SEMIBOLD;
	commands.spawn((Text::new("Open a conversation"), font, TextColor(p.fg), ChildOf(column)));
	commands.spawn((theme.text("Directory", theme::META, p.fg_muted), ChildOf(column)));
	let field_row = commands
		.spawn((
			Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
			ChildOf(column),
		))
		.id();
	commands
		.spawn((
			Node {
				flex_grow: 1.0,
				min_width: px(0),
				min_height: px(theme::TAP),
				padding: UiRect::axes(px(12), px(10)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(theme::RADIUS),
				..default()
			},
			BackgroundColor(p.bg_inset),
			BorderColor::all(p.hair),
			TextInput,
			EditableText::new(util::short_path(cwd)),
			TextLayout::no_wrap(),
			theme.mono(15.0),
			TextColor(p.fg),
			TextCursorStyle { color: p.accent, selection_color: p.accent_muted, ..default() },
			DirField { pane },
			crate::script::TestId("dir-field"),
			ChildOf(field_row),
		))
		.observe(
			|mut on: On<FocusedInput<KeyboardInput>>,
			 fields: Query<(&EditableText, &DirField)>,
			 mut layout: ResMut<Layout>,
			 mut sessions: ResMut<Sessions>,
			 mut toasts: ResMut<Toasts>| {
				if on.input.state.is_pressed()
					&& on.input.logical_key == Key::Enter
					&& let Ok((text, field)) = fields.get(on.focused_entity)
				{
					on.propagate(false);
					let dir: String = text.value().into_iter().collect();
					open(field.pane, &dir, false, &mut layout, &mut sessions, &mut toasts);
				}
			},
		);
	// Browse…: the system file manager's folder chooser.
	let start = cwd.to_path_buf();
	let browse_button = sheet::button(commands, field_row, theme, "Browse…", false, false);
	commands
		.entity(browse_button)
		.insert(crate::script::TestId("dir-browse"))
		.observe(
			move |mut click: On<PointerClick>,
			      fields: Query<(&EditableText, &DirField)>,
			      picks: Res<FolderPicks>| {
				click.propagate(false);
				let typed = fields
					.iter()
					.find(|(_, f)| f.pane == pane)
					.map(|(t, _)| expand(&crate::keys::composer_text(t)));
				browse(
					pane,
					typed
						.filter(|d| d.is_dir())
						.unwrap_or_else(|| start.clone()),
					&picks,
				);
			},
		);
	let row = commands
		.spawn((Node { column_gap: px(8), margin: UiRect::top(px(6)), ..default() }, ChildOf(column)))
		.id();
	let new = sheet::button(commands, row, theme, "New session", true, false);
	let cont = sheet::button(commands, row, theme, "Continue latest", false, false);
	for (button, resume) in [(new, false), (cont, true)] {
		commands.entity(button).observe(
			move |_c: On<PointerClick>,
			      fields: Query<(&EditableText, &DirField)>,
			      mut layout: ResMut<Layout>,
			      mut sessions: ResMut<Sessions>,
			      mut toasts: ResMut<Toasts>| {
				if let Some((text, _)) = fields.iter().find(|(_, f)| f.pane == pane) {
					let dir: String = text.value().into_iter().collect();
					open(pane, &dir, resume, &mut layout, &mut sessions, &mut toasts);
				}
			},
		);
	}
}

fn expand(dir: &str) -> PathBuf {
	let dir = dir.trim();
	match (dir.strip_prefix('~'), std::env::var_os("HOME")) {
		(Some(rest), Some(home)) => PathBuf::from(home).join(rest.trim_start_matches('/')),
		_ => PathBuf::from(dir),
	}
}

fn open(
	pane: PaneId,
	dir: &str,
	resume: bool,
	layout: &mut Layout,
	sessions: &mut Sessions,
	toasts: &mut Toasts,
) {
	let cwd = expand(dir);
	if !cwd.is_dir() {
		toasts.push(format!("Not a directory: {}", cwd.display()), ToastLevel::Err);
		return;
	}
	let mut options = SpawnOptions::new(cwd);
	if resume {
		options.extra_args.push("--continue".into());
	}
	match sessions.spawn(&options) {
		Ok(session) => {
			layout.set_content(pane, PaneContent::Chat { session });
			layout.focus = pane;
		},
		Err(error) => toasts.push(error, ToastLevel::Err),
	}
}
