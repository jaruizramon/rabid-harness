//! The artifact pane: a strip of artifact chips, the active preview, and a
//! footer.
//!
//! Images and SVGs are decoded into textures; `scene3d` builds render natively
//! and live (`scene_view`); webpages need the offscreen Chromium engine, which
//! this build does not have yet (docs/plans/rust-harness.md, "Web preview"), so
//! they show an honest placeholder card.

use std::path::Path;

use bevy::{
	asset::RenderAssetUsages,
	image::{CompressedImageFormats, ImageSampler, ImageType},
	prelude::*,
};
use rabid_artifacts::{Artifact, ArtifactKind};

use crate::{
	layout::{Layout, PaneContent, PaneId},
	scene_view,
	session::{SessionId, Sessions},
	theme::{self, Theme},
	util,
};

#[derive(Component)]
pub struct ArtifactsView {
	pub pane:       PaneId,
	pub session:    SessionId,
	strip:          Entity,
	body:           Entity,
	footer:         Entity,
	rendered_strip: u64,
	/// (artifact id, revision) the body shows.
	rendered_body:  Option<(String, u64, ArtifactKind)>,
}

pub fn spawn(
	commands: &mut Commands,
	parent: Entity,
	pane: PaneId,
	session: SessionId,
	_pinned: Option<String>,
	theme: &Theme,
) {
	let p = &theme.p;
	let header = commands
		.spawn((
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
			ChildOf(parent),
		))
		.id();
	let mut font = theme.ui(16.0);
	font.weight = FontWeight::SEMIBOLD;
	commands.spawn((
		Text::new("Artifacts"),
		font,
		TextColor(p.fg),
		Node { flex_grow: 1.0, ..default() },
		ChildOf(header),
	));
	let close = commands
		.spawn((
			theme::button_node(true),
			BackgroundColor(p.bg_raised),
			BorderColor::all(p.hair),
			ChildOf(header),
		))
		.observe(move |mut click: On<PointerClick>, mut layout: ResMut<Layout>| {
			click.propagate(false);
			layout.close(pane);
		})
		.id();
	commands.spawn((theme.mono_text("×", 16.0, p.fg), ChildOf(close)));
	let strip = commands
		.spawn((
			Node {
				column_gap: px(6),
				row_gap: px(6),
				flex_wrap: FlexWrap::Wrap,
				padding: UiRect::axes(px(8), px(6)),
				border: UiRect::bottom(px(1)),
				min_height: px(34),
				..default()
			},
			BorderColor::all(p.hair),
			ChildOf(parent),
		))
		.id();
	let body = commands
		.spawn((
			Node {
				flex_grow: 1.0,
				flex_basis: px(0),
				min_height: px(0),
				align_items: AlignItems::Center,
				justify_content: JustifyContent::Center,
				overflow: Overflow::clip(),
				..default()
			},
			BackgroundColor(p.bg_inset),
			ChildOf(parent),
		))
		.id();
	let footer = commands
		.spawn((
			Node {
				align_items: AlignItems::Center,
				column_gap: px(8),
				padding: UiRect::axes(px(8), px(6)),
				border: UiRect::top(px(1)),
				min_height: px(36),
				..default()
			},
			BorderColor::all(p.hair),
			ChildOf(parent),
		))
		.id();
	commands.entity(parent).insert(ArtifactsView {
		pane,
		session,
		strip,
		body,
		footer,
		rendered_strip: u64::MAX,
		rendered_body: None,
	});
}

/// Which artifact a pane shows: the pinned one, else the newest.
fn active<'a>(list: &[&'a Artifact], pinned: Option<&str>) -> Option<&'a Artifact> {
	pinned
		.and_then(|id| list.iter().find(|a| a.id == id).copied())
		.or_else(|| list.last().copied())
}

pub fn render_artifacts(
	mut commands: Commands,
	mut sessions: ResMut<Sessions>,
	layout: Res<Layout>,
	theme: Res<Theme>,
	mut images: ResMut<Assets<Image>>,
	mut views: Query<&mut ArtifactsView>,
) {
	let p = theme.p;
	for mut view in &mut views {
		let pinned = match layout.panes.get(&view.pane) {
			Some(PaneContent::Artifacts { pinned, .. }) => pinned.clone(),
			_ => None,
		};
		let Some(session) = sessions.get_mut(view.session) else {
			continue;
		};
		session.artifacts.mark_seen();
		let store = &session.artifacts;
		let list = store.list();
		let current = active(&list, pinned.as_deref());
		let strip_key = store
			.generation
			.wrapping_mul(31)
			.wrapping_add(pinned.as_ref().map_or(0, |s| s.len() as u64 + 1));
		if view.rendered_strip != strip_key {
			view.rendered_strip = strip_key;
			commands.entity(view.strip).despawn_related::<Children>();
			if list.is_empty() {
				commands.spawn((
					theme.text(
						"Nothing yet: pages, images and 3D scenes the agent makes show up here.",
						theme::META,
						p.fg_muted,
					),
					ChildOf(view.strip),
				));
			}
			for artifact in &list {
				let on = current.is_some_and(|c| c.id == artifact.id);
				let chip = commands
					.spawn((
						theme::chip_node(),
						BorderColor::all(if on { p.accent } else { p.hair }),
						BackgroundColor(if on { p.accent_muted } else { Color::NONE }),
						ChildOf(view.strip),
					))
					.id();
				if artifact.live {
					commands.spawn((
						Node {
							width: px(theme::DOT),
							height: px(theme::DOT),
							border_radius: BorderRadius::MAX,
							..default()
						},
						BackgroundColor(p.ok),
						crate::chat::LiveDot,
						ChildOf(chip),
					));
				}
				commands.spawn((
					theme.mono_text(artifact.kind.label(), theme::META, p.fg_muted),
					ChildOf(chip),
				));
				commands
					.spawn((theme.mono_text(artifact.title.clone(), theme::META, p.fg), ChildOf(chip)));
				let id = artifact.id.clone();
				let pane = view.pane;
				commands.entity(chip).observe(
					move |mut click: On<PointerClick>, mut layout: ResMut<Layout>| {
						click.propagate(false);
						if let Some(PaneContent::Artifacts { pinned, .. }) = layout.panes.get_mut(&pane) {
							// Clicking the pinned chip again returns to following the
							// newest artifact.
							*pinned = if pinned.as_deref() == Some(&id) {
								None
							} else {
								Some(id.clone())
							};
						}
					},
				);
			}
			// Footer: path · revision · open externally.
			commands.entity(view.footer).despawn_related::<Children>();
			if let Some(artifact) = current {
				let where_ = artifact
					.path
					.as_deref()
					.map_or_else(|| "live scene (not emitted yet)".to_owned(), util::short_path);
				let op = artifact
					.op
					.as_deref()
					.filter(|_| artifact.live)
					.map(|op| format!(" · building · op {op}"))
					.unwrap_or_default();
				commands.spawn((
					theme.mono_text(
						format!("{where_} · rev {}{op}", artifact.revision),
						theme::META,
						p.fg_muted,
					),
					TextLayout::no_wrap(),
					Node { flex_grow: 1.0, min_width: px(0), overflow: Overflow::clip(), ..default() },
					ChildOf(view.footer),
				));
				if let Some(path) = artifact.path.clone() {
					let open = commands
						.spawn((
							theme::button_node(true),
							BackgroundColor(p.bg_raised),
							BorderColor::all(p.hair),
							ChildOf(view.footer),
						))
						.observe(move |mut click: On<PointerClick>| {
							click.propagate(false);
							util::open_external(&path.to_string_lossy());
						})
						.id();
					commands
						.spawn((theme.mono_text("open externally", theme::SEG, p.fg), ChildOf(open)));
				}
			}
		}

		// Body: rebuilt when the shown artifact or its revision changes. A live
		// scene keeps its viewer; `scene_view` applies part diffs itself.
		let want = current.map(|a| (a.id.clone(), a.revision, a.kind));
		let keep_scene = matches!((&view.rendered_body, &want), (Some((id1, _, ArtifactKind::Scene3d)), Some((id2, _, ArtifactKind::Scene3d))) if id1 == id2);
		if keep_scene || view.rendered_body == want {
			continue;
		}
		view.rendered_body.clone_from(&want);
		commands.entity(view.body).despawn_related::<Children>();
		let Some(artifact) = current else {
			commands
				.spawn((theme.text("No artifacts yet.", theme::BODY, p.fg_muted), ChildOf(view.body)));
			continue;
		};
		match artifact.kind {
			ArtifactKind::Image | ArtifactKind::Svg => match artifact
				.path
				.as_deref()
				.map(|path| load_image(path, artifact.kind))
			{
				Some(Ok(image)) => {
					let handle = images.add(image);
					commands.spawn((
						ImageNode::new(handle),
						Node { max_width: percent(100), max_height: percent(100), ..default() },
						ChildOf(view.body),
					));
				},
				Some(Err(error)) => {
					notice(&mut commands, view.body, &theme, "Could not load this image", &error)
				},
				None => {},
			},
			ArtifactKind::Scene3d => scene_view::spawn_viewer(
				&mut commands,
				view.body,
				view.pane,
				view.session,
				artifact.id.clone(),
			),
			ArtifactKind::Webpage => notice(
				&mut commands,
				view.body,
				&theme,
				"Live web preview needs the offscreen Chromium engine",
				"This build does not include it yet (no webview is used). The page is tracked and \
				 reloads here once the engine lands; use “open externally” meanwhile.",
			),
			ArtifactKind::Model => notice(
				&mut commands,
				view.body,
				&theme,
				"glTF preview is not wired yet",
				"Use “open externally” to view the model.",
			),
		}
	}
}

fn notice(commands: &mut Commands, parent: Entity, theme: &Theme, title: &str, detail: &str) {
	let p = &theme.p;
	let card = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				row_gap: px(6),
				max_width: px(420),
				padding: UiRect::all(px(16)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(theme::RADIUS),
				..default()
			},
			BackgroundColor(p.bg_raised),
			BorderColor::all(p.hair),
			ChildOf(parent),
		))
		.id();
	let mut font = theme.ui(theme::BODY);
	font.weight = FontWeight::SEMIBOLD;
	commands.spawn((Text::new(title), font, TextColor(p.fg), ChildOf(card)));
	commands.spawn((theme.text(detail, 14.0, p.fg_muted), ChildOf(card)));
}

fn load_image(path: &Path, kind: ArtifactKind) -> Result<Image, String> {
	let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
	if kind == ArtifactKind::Svg {
		return rasterize_svg(&bytes);
	}
	let ext = path
		.extension()
		.and_then(|e| e.to_str())
		.unwrap_or("png")
		.to_ascii_lowercase();
	Image::from_buffer(
		&bytes,
		ImageType::Extension(&ext),
		CompressedImageFormats::NONE,
		true,
		ImageSampler::linear(),
		RenderAssetUsages::RENDER_WORLD,
	)
	.map_err(|e| e.to_string())
}

/// Render an SVG to a texture at up to 1600 px on its long side.
pub fn rasterize_svg(bytes: &[u8]) -> Result<Image, String> {
	use resvg::{tiny_skia, usvg};
	let mut options = usvg::Options::default();
	options.fontdb_mut().load_system_fonts();
	let tree = usvg::Tree::from_data(bytes, &options).map_err(|e| e.to_string())?;
	let size = tree.size();
	let scale = (1600.0 / size.width().max(size.height())).clamp(0.1, 4.0);
	let (w, h) = ((size.width() * scale).ceil() as u32, (size.height() * scale).ceil() as u32);
	let mut pixmap = tiny_skia::Pixmap::new(w.max(1), h.max(1)).ok_or("svg too large")?;
	resvg::render(&tree, tiny_skia::Transform::from_scale(scale, scale), &mut pixmap.as_mut());
	// tiny-skia is premultiplied; textures expect straight alpha.
	let mut data = pixmap.take();
	for px in data.chunks_exact_mut(4) {
		let a = px[3] as f32 / 255.0;
		if a > 0.0 && a < 1.0 {
			for c in &mut px[..3] {
				*c = ((*c as f32 / a).round()).min(255.0) as u8;
			}
		}
	}
	Ok(Image::new(
		bevy::render::render_resource::Extent3d {
			width:                 w.max(1),
			height:                h.max(1),
			depth_or_array_layers: 1,
		},
		bevy::render::render_resource::TextureDimension::D2,
		data,
		bevy::render::render_resource::TextureFormat::Rgba8UnormSrgb,
		RenderAssetUsages::RENDER_WORLD,
	))
}
