//! The rabid desktop UI on Bevy.
//!
//! Design spec: the `rabid web` client
//! (`packages/coding-agent/src/web/client/`). Behaviour spec: the RPC protocol
//! (`docs/rpc.md`). Plan: `docs/plans/rust-harness.md`.

mod agents_view;
mod artifacts_view;
mod attach;
mod chat;
mod dialogs;
mod figures;
mod frame_cap;
mod frame_stats;
mod keys;
pub mod layout;
mod local_slots;
mod markdown;
mod menu;
mod model_picker;
mod placeholder;
mod resume_view;
mod scene_view;
mod script;
mod scroll;
mod select;
pub mod session;
mod sheet;
mod slash;
pub mod swarm_view;
mod theme;
mod toast;
mod trace;
mod usage_view;
mod util;
mod vcs;
mod view;
mod watch;

use std::{path::PathBuf, time::Duration};

use bevy::{input_focus::InputFocus, prelude::*, window::WindowResolution};
use rabid_agent_rpc::SpawnOptions;

use crate::{
	layout::{Layout, PaneContent},
	session::{Sessions, ToastLevel},
	theme::Theme,
	toast::Toasts,
};

/// What to open at launch.
#[derive(Debug, Clone, Default)]
pub struct LaunchOptions {
	/// Directories to open, one pane each (split right). Empty: restore the
	/// saved layout, else the current directory.
	pub dirs:             Vec<PathBuf>,
	/// Pass `--continue` to each new session.
	pub continue_latest:  bool,
	/// Start clean instead of restoring the workspace's last state.
	pub fresh:            bool,
	/// Extra harness arguments (`--model …`).
	pub harness_args:     Vec<String>,
	/// Light scheme instead of dark.
	pub light:            bool,
	/// Render offscreen (no window, no compositor), save a PNG after
	/// `screenshot_after` seconds, and exit. For visual checks and CI parity
	/// tests.
	pub screenshot:       Option<PathBuf>,
	pub screenshot_after: f32,
	/// Run a UI test script offscreen (see `script.rs`); exits 1 if a check
	/// fails.
	pub script:           Option<PathBuf>,
}

/// Offscreen size in headless mode.
const HEADLESS_SIZE: (u32, u32) = (1440, 920);

#[derive(Resource, Clone)]
pub(crate) struct HeadlessTarget(pub(crate) Handle<Image>);

#[derive(Resource, Clone)]
struct Launch(LaunchOptions);

pub fn run(options: LaunchOptions) -> AppExit {
	let palette = if options.light {
		theme::LIGHT
	} else {
		theme::DARK
	};
	let mut app = App::new();
	if let Some(path) = &options.script {
		match script::Script::load(path) {
			Ok(script) => {
				app.insert_resource(script);
			},
			Err(error) => {
				eprintln!("script: {error}");
				return AppExit::from_code(2);
			},
		}
	}
	if options.screenshot.is_some() || options.script.is_some() {
		app.add_plugins((
			DefaultPlugins
				.set(WindowPlugin {
					primary_window: None,
					exit_condition: bevy::window::ExitCondition::DontExit,
					..default()
				})
				.disable::<bevy::winit::WinitPlugin>(),
			bevy::app::ScheduleRunnerPlugin::run_loop(Duration::from_secs_f64(1.0 / 30.0)),
		));
	} else {
		app.add_plugins(DefaultPlugins.set(WindowPlugin {
			primary_window: Some(Window {
				title: "rabid".into(),
				resolution: WindowResolution::new(1440, 920),
				..default()
			}),
			..default()
		}));
		app.add_plugins(frame_cap::plugin);
	}
	app.add_plugins(frame_stats::plugin);
	app.insert_resource(ClearColor(palette.bg))
		.insert_resource(Launch(options.clone()))
		.init_resource::<Sessions>()
		.init_resource::<Toasts>()
		.init_resource::<chat::ToolCards>()
		.init_resource::<chat::ThinkScroll>()
		.init_resource::<menu::MenuRequest>()
		.init_resource::<dialogs::DialogLayer>()
		.init_resource::<dialogs::AskState>()
		.init_resource::<watch::FileWatch>()
		.init_resource::<scene_view::SceneOwned>()
		.init_resource::<keys::ExternalEdits>()
		.init_resource::<model_picker::PickerUi>()
		.init_resource::<placeholder::FolderPicks>()
		.init_resource::<vcs::VcsPoll>()
		.init_resource::<usage_view::UsageUi>()
		.init_resource::<resume_view::ResumeUi>()
		.init_resource::<attach::Attach>()
		.init_resource::<figures::FigureCache>()
		.init_resource::<select::TextSelect>()
		.insert_resource(select::Links::new(options.screenshot.is_some() || options.script.is_some()))
		.init_resource::<scroll::AutoScroll>()
		.add_observer(chat::start_thinking)
		.add_observer(keys::shift_space)
		.init_resource::<agents_view::HubUi>()
		.init_resource::<local_slots::LocalSlotsFeed>()
		.init_resource::<swarm_view::SwarmUi>()
		.insert_resource(keys::Keymap::load())
		.add_message::<keys::KeyAction>()
		.init_resource::<scene_view::SceneMaterials>()
		.add_systems(Startup, setup)
		.add_systems(
			Update,
			(
				session::pump_sessions,
				local_slots::poll_local_slots,
				menu::shortcuts,
				watch::watch_artifacts,
				view::render_layout,
				(
					chat::render_parts,
					chat::render_transcripts,
					artifacts_view::render_artifacts,
					scene_view::sync_scenes,
				),
				(view::apply_ratios, view::focus_ring, focus_composer, chat::style_composers),
				(menu::render_menu, dialogs::render_dialogs, toast::render_toasts),
				(view::wheel_scroll, view::pulse, view::apply_fade, view::rainbow, scene_view::orbit),
				autosave,
			)
				.chain(),
		)
		.add_systems(Update, (dev_screenshot, dev_scene_fixture))
		.add_systems(
			Update,
			(
				keys::run_actions,
				keys::apply_compose,
				slash::update_slash,
				model_picker::render_model_picker,
				sheet::escape_closes_sheet,
			)
				.chain()
				.after(session::pump_sessions),
		)
		.add_systems(PreUpdate, dev_type.before(bevy::input::InputSystems))
		.add_systems(Update, script::run_script)
		.add_systems(Update, placeholder::apply_folder_picks)
		.add_systems(Update, usage_view::render_usage.after(session::pump_sessions))
		.add_systems(Update, resume_view::render_resume.after(session::pump_sessions))
		.add_systems(Update, figures::resolve_figures.after(chat::render_transcripts))
		.add_systems(
			Update,
			(
				// After every way of scrolling (the wheel runs late in the
				// chain); the next frame's render follows or not.
				scroll::sync_stick.after(view::wheel_scroll),
				scroll::autoscroll.before(scroll::sync_stick),
				select::select_text
					.after(chat::render_transcripts)
					.before(scroll::sync_stick),
				scroll::scrollbar_visibility,
			),
		)
		.add_systems(
			Update,
			chat::place_thinking
				.after(chat::render_transcripts)
				.after(view::wheel_scroll),
		)
		.add_systems(
			Update,
			(attach::drop_files, attach::apply_attachments)
				.chain()
				.before(chat::render_parts),
		)
		.add_systems(Update, agents_view::render_hub.after(session::pump_sessions))
		.add_systems(Update, swarm_view::render_swarm.after(session::pump_sessions))
		.add_systems(Update, vcs::poll_vcs.before(chat::render_parts))
		.add_systems(Last, trace::report)
		.add_systems(Last, shutdown_on_exit)
		.run()
}

#[allow(clippy::too_many_arguments)]
fn setup(
	mut commands: Commands,
	launch: Res<Launch>,
	mut fonts: ResMut<Assets<Font>>,
	mut images: ResMut<Assets<Image>>,
	mut sessions: ResMut<Sessions>,
	mut toasts: ResMut<Toasts>,
) {
	let palette = if launch.0.light {
		theme::LIGHT
	} else {
		theme::DARK
	};
	commands.insert_resource(Theme::new(palette, &mut fonts));
	if launch.0.screenshot.is_some() || launch.0.script.is_some() {
		let (w, h) = HEADLESS_SIZE;
		let target = images.add(Image::new_target_texture(
			w,
			h,
			bevy::render::render_resource::TextureFormat::Rgba8UnormSrgb,
			None,
		));
		commands.spawn((
			Camera2d,
			Camera { order: 10, clear_color: ClearColorConfig::Custom(palette.bg), ..default() },
			bevy::camera::RenderTarget::Image(target.clone().into()),
			IsDefaultUiCamera,
		));
		commands.insert_resource(HeadlessTarget(target));
		// Keyboard dispatch (`bevy_input_focus`) needs a primary window entity;
		// this one has no surface, so nothing is presented to it.
		commands.spawn((Window { visible: false, ..default() }, bevy::window::PrimaryWindow));
	} else {
		commands.spawn((Camera2d, Camera { order: 10, ..default() }, IsDefaultUiCamera));
	}
	let root = commands
		.spawn((
			Node {
				width: percent(100),
				height: percent(100),
				flex_direction: FlexDirection::Column,
				..default()
			},
			BackgroundColor(palette.bg),
		))
		.id();
	view::spawn_host(&mut commands, root);
	toast::spawn_layer(&mut commands);

	let options = &launch.0;
	let open =
		|cwd: &PathBuf, resume: Option<&str>, sessions: &mut Sessions, toasts: &mut Toasts| {
			let mut spawn = SpawnOptions::new(cwd.clone());
			spawn
				.extra_args
				.extend(options.harness_args.iter().cloned());
			if let Some(file) = resume {
				spawn
					.extra_args
					.extend(["--resume".into(), file.to_owned()]);
			} else if options.continue_latest {
				spawn.extra_args.push("--continue".into());
			}
			match sessions.spawn(&spawn) {
				Ok(id) => Some(id),
				Err(error) => {
					toasts.push(error, ToastLevel::Err);
					None
				},
			}
		};

	// Restore the last state: the workspace's (these directories) when opened
	// on directories, else the last layout. Tests and screenshots start clean
	// and never save.
	let headless = options.screenshot.is_some() || options.script.is_some();
	let workspace_file = layout::workspace_file(&options.dirs);
	commands.insert_resource(Workspace { file: workspace_file.clone(), persist: !headless });
	let saved = if headless || options.fresh {
		None
	} else if options.dirs.is_empty() {
		layout::load_saved()
	} else {
		workspace_file.as_deref().and_then(|file| {
			layout::load_saved_from(file).or_else(|| {
				// First run with per-workspace state (no workspace saved yet):
				// carry on from the last layout, as the window left it.
				let first_run = file.parent().is_some_and(|dir| !dir.exists());
				first_run.then(layout::load_saved).flatten()
			})
		})
	};
	let layout = if let Some(saved) = saved {
		Layout::from_saved(&saved, &mut |cwd, file| {
			let cwd = cwd.clone().filter(|c| c.is_dir())?;
			open(&cwd, file.as_deref(), &mut sessions, &mut toasts)
		})
	} else {
		let dirs = if options.dirs.is_empty() {
			vec![std::env::current_dir().unwrap_or_default()]
		} else {
			options.dirs.clone()
		};
		let first = open(&dirs[0], None, &mut sessions, &mut toasts);
		let mut layout = Layout::single(match first {
			Some(session) => PaneContent::Chat { session },
			None => PaneContent::Placeholder { cwd: dirs[0].clone() },
		});
		for dir in &dirs[1..] {
			let focus = layout.focus;
			let content = match open(dir, None, &mut sessions, &mut toasts) {
				Some(session) => PaneContent::Chat { session },
				None => PaneContent::Placeholder { cwd: dir.clone() },
			};
			if let Some(pane) = layout.split(focus, layout::Dir::H, content) {
				layout.focus = pane;
			}
		}
		layout
	};
	commands.insert_resource(layout);
}

/// Keyboard focus follows the focused pane's composer.
fn focus_composer(
	layout: Res<Layout>,
	composers: Query<(Entity, &chat::Composer)>,
	added: Query<(), Or<(Added<chat::Composer>, Added<placeholder::DirField>)>>,
	dir_fields: Query<(Entity, &placeholder::DirField)>,
	sheets: Query<(), With<sheet::SheetLayer>>,
	mut focus: ResMut<InputFocus>,
) {
	// Clicking anything that is not a text field clears focus; like the web
	// composer, keep typing going to the focused pane unless a sheet is open.
	let lost = focus.get().is_none() && sheets.is_empty();
	if !layout.is_changed() && added.is_empty() && !lost {
		return;
	}
	// An empty pane's directory field takes the keys like a composer does.
	let target = match layout.panes.get(&layout.focus) {
		Some(PaneContent::Chat { session }) => composers
			.iter()
			.find(|(_, c)| c.session == *session)
			.map(|(e, _)| e),
		Some(PaneContent::Placeholder { .. }) => dir_fields
			.iter()
			.find(|(_, f)| f.pane == layout.focus)
			.map(|(e, _)| e),
		_ => None,
	};
	if let Some(entity) = target {
		focus.set(entity, bevy::input_focus::FocusCause::Auto);
	}
}

/// Where the workspace's state is saved, and whether to save at all.
#[derive(Resource, Default)]
pub struct Workspace {
	pub file:    Option<PathBuf>,
	pub persist: bool,
}

/// Save the layout shortly after it changes, or after a pane's conversation
/// changes file (its first message, `/resume`, a new session), so a crash
/// loses nothing; stop sessions no pane shows any more.
fn autosave(
	layout: Res<Layout>,
	mut sessions: ResMut<Sessions>,
	workspace: Res<Workspace>,
	time: Res<Time>,
	mut due: Local<Option<Duration>>,
	mut files: Local<u64>,
) {
	if !workspace.persist {
		return;
	}
	let mut ids: Vec<_> = sessions.map.keys().copied().collect();
	ids.sort();
	let now = crate::figures::hash_of(
		ids.iter()
			.map(|id| sessions.get(*id).and_then(|s| s.session_file()))
			.collect::<Vec<_>>(),
	);
	if now != *files {
		*files = now;
		due.get_or_insert(time.elapsed() + Duration::from_millis(800));
	}
	if layout.is_changed() {
		*due = Some(time.elapsed() + Duration::from_millis(800));
		let shown: std::collections::HashSet<_> = layout
			.panes
			.keys()
			.filter_map(|p| layout.session_of(*p))
			.collect();
		sessions.map.retain(|id, _| shown.contains(id));
	}
	if due.is_some_and(|d| time.elapsed() >= d) {
		*due = None;
		layout::save(&layout, &sessions, workspace.file.as_deref());
	}
}

fn shutdown_on_exit(
	mut exits: MessageReader<AppExit>,
	layout: Option<Res<Layout>>,
	workspace: Option<Res<Workspace>>,
	mut sessions: ResMut<Sessions>,
) {
	if exits.read().next().is_none() {
		return;
	}
	if let (Some(layout), Some(workspace)) = (layout, workspace)
		&& workspace.persist
	{
		layout::save(&layout, &sessions, workspace.file.as_deref());
	}
	for session in sessions.map.values_mut() {
		session.shutdown();
	}
}

/// `--screenshot <png>` (offscreen) or `RABID_RS_SCREENSHOT=<png>` (window):
/// capture after `--after` / `RABID_RS_SCREENSHOT_AFTER` seconds (default 8),
/// then quit.
fn dev_screenshot(
	mut commands: Commands,
	time: Res<Time>,
	launch: Res<Launch>,
	headless: Option<Res<HeadlessTarget>>,
	mut state: Local<u8>,
	mut exit: MessageWriter<AppExit>,
) {
	use bevy::render::view::screenshot::{Screenshot, save_to_disk};
	if launch.0.script.is_some() {
		return;
	}
	let (path, after) = match &launch.0.screenshot {
		Some(path) => (path.clone(), launch.0.screenshot_after),
		None => match std::env::var("RABID_RS_SCREENSHOT") {
			Ok(path) => (
				PathBuf::from(path),
				std::env::var("RABID_RS_SCREENSHOT_AFTER")
					.ok()
					.and_then(|s| s.parse().ok())
					.unwrap_or(8.0),
			),
			Err(_) => return,
		},
	};
	let t = time.elapsed_secs();
	if *state == 0 && t >= after {
		*state = 1;
		let shot = match headless {
			Some(target) => Screenshot::image(target.0.clone()),
			None => Screenshot::primary_window(),
		};
		commands.spawn(shot).observe(save_to_disk(path));
	} else if *state == 1 && t >= after + 2.0 {
		*state = 2;
		exit.write(AppExit::Success);
	}
}

/// Development aid: `RABID_RS_SCENE_FIXTURE=<json>` replays a JSON array of
/// `scene3d` tool results into the focused session, one per second, and opens
/// its artifacts pane: the live 3D view can be checked without running a model.
fn dev_scene_fixture(
	time: Res<Time>,
	mut layout: ResMut<Layout>,
	mut sessions: ResMut<Sessions>,
	mut next: Local<(usize, f32, Option<Vec<serde_json::Value>>)>,
) {
	let Ok(path) = std::env::var("RABID_RS_SCENE_FIXTURE") else {
		return;
	};
	let (index, due, frames) = &mut *next;
	if frames.is_none() {
		let parsed = std::fs::read_to_string(&path)
			.ok()
			.and_then(|s| serde_json::from_str::<Vec<serde_json::Value>>(&s).ok());
		*frames = Some(parsed.unwrap_or_default());
		*due = 2.0;
	}
	let frames = frames.as_ref().expect("set above");
	if *index >= frames.len() || time.elapsed_secs() < *due {
		return;
	}
	let Some(session_id) = layout.session_of(layout.focus) else {
		return;
	};
	let Some(session) = sessions.get_mut(session_id) else {
		return;
	};
	let call = format!("fixture-{index}");
	session
		.artifacts
		.on_tool_start(&call, "scene3d", &serde_json::json!({}));
	session
		.artifacts
		.on_tool_end(&call, "scene3d", &frames[*index], false);
	session.gen_chrome += 1;
	if *index == 0 && layout.artifacts_pane_of(session_id).is_none() {
		layout.toggle_artifacts();
	}
	*index += 1;
	*due = time.elapsed_secs() + 1.0;
}

/// Development aid: `RABID_RS_TYPE=<text>` types into the focused composer 4 s
/// after start, one step per frame. `{ctrl+t}`, `{enter}`, `{tab}`, `{down}`,
/// `{shift+tab}` … press chords, to check shortcuts end to end.
fn dev_type(
	time: Res<Time>,
	mut steps: Local<
		Option<
			std::collections::VecDeque<
				Vec<(bevy::input::keyboard::Key, bevy::input::ButtonState, Option<String>)>,
			>,
		>,
	>,
	mut keys: MessageWriter<bevy::input::keyboard::KeyboardInput>,
) {
	use bevy::input::{
		ButtonState,
		keyboard::{Key, KeyCode, KeyboardInput, NativeKeyCode},
	};
	let Ok(script) = std::env::var("RABID_RS_TYPE") else {
		return;
	};
	if time.elapsed_secs() < 4.0 {
		return;
	}
	let steps = steps.get_or_insert_with(|| {
		let named = |name: &str| -> Key {
			match name {
				"enter" => Key::Enter,
				"tab" => Key::Tab,
				"esc" | "escape" => Key::Escape,
				"up" => Key::ArrowUp,
				"down" => Key::ArrowDown,
				"ctrl" => Key::Control,
				"shift" => Key::Shift,
				"alt" => Key::Alt,
				c => Key::Character(c.into()),
			}
		};
		let mut out = std::collections::VecDeque::new();
		let mut rest = script.as_str();
		while !rest.is_empty() {
			if let Some(after) = rest.strip_prefix('{')
				&& let Some(end) = after.find('}')
			{
				let parts: Vec<&str> = after[..end].split('+').collect();
				let (mods, key) = parts.split_at(parts.len() - 1);
				out.push_back(
					mods
						.iter()
						.map(|m| (named(m), ButtonState::Pressed, None))
						.chain([(named(key[0]), ButtonState::Pressed, None)])
						.collect(),
				);
				out.push_back(
					std::iter::once((named(key[0]), ButtonState::Released, None))
						.chain(mods.iter().map(|m| (named(m), ButtonState::Released, None)))
						.collect(),
				);
				rest = &after[end + 1..];
			} else {
				let c = rest.chars().next().expect("non-empty");
				out.push_back(vec![
					(Key::Character(c.to_string().into()), ButtonState::Pressed, Some(c.to_string())),
					(Key::Character(c.to_string().into()), ButtonState::Released, None),
				]);
				rest = &rest[c.len_utf8()..];
			}
		}
		out
	});
	if let Some(step) = steps.pop_front() {
		for (logical_key, state, text) in step {
			keys.write(KeyboardInput {
				key_code: KeyCode::Unidentified(NativeKeyCode::Unidentified),
				logical_key,
				state,
				text: text.map(Into::into),
				repeat: false,
				window: Entity::PLACEHOLDER,
			});
		}
	}
}
