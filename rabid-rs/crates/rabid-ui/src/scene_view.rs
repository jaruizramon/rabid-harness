//! Live native rendering of `scene3d` builds in an artifact pane.
//!
//! Every `scene3d` tool result carries the whole part list so far. Each new
//! revision is diffed against what is on screen by `tag`: new parts grow in
//! from their base, changed parts are rebuilt, removed parts shrink away.
//! Geometry, materials, lights, fog and camera framing come
//! from `rabid-scene3d`, the port of the three.js emitter, so the native view
//! matches the page `emit` writes. The orbit camera follows the growing scene
//! until the user moves it.

use std::{
	collections::HashMap,
	f32::consts::FRAC_PI_2,
	hash::{Hash, Hasher},
	sync::atomic::{AtomicUsize, Ordering},
};

use bevy::{
	asset::RenderAssetUsages,
	camera::{RenderTarget, visibility::RenderLayers},
	core_pipeline::tonemapping::Tonemapping,
	light::CascadeShadowConfigBuilder,
	mesh::{Indices, PrimitiveTopology},
	pbr::{DistanceFog, FogFalloff},
	prelude::*,
	render::render_resource::TextureFormat,
	ui::widget::ViewportNode,
};
use rabid_scene3d::{MaterialSpec, MeshData, PartMesh, PieceRole, Scene3DPart, SceneEnv, SignSpec};

use crate::{
	layout::PaneId,
	session::{SessionId, Sessions},
};

/// Render layer 0 is the UI; each viewer gets its own so scenes never mix.
static NEXT_LAYER: AtomicUsize = AtomicUsize::new(1);

const GROW_SECS: f32 = 0.25;

#[derive(Component)]
pub struct SceneViewer {
	session:    SessionId,
	artifact:   String,
	layer:      usize,
	camera:     Option<Entity>,
	rendered:   u64,
	/// Part entities by tag, with the content hash they were built from.
	parts:      HashMap<String, (u64, Entity)>,
	/// Lights and ground of the current environment.
	world:      Vec<Entity>,
	orbit:      Orbit,
	/// The user dragged or zoomed: stop auto-framing until double-click.
	user_moved: bool,
	home:       Option<(Vec3, f32, f32, f32)>,
}

#[derive(Clone, Copy)]
struct Orbit {
	target: Vec3,
	yaw:    f32,
	pitch:  f32,
	dist:   f32,
	goal:   Option<(Vec3, f32, f32, f32)>,
}

/// Grow from the part's base when it appears.
#[derive(Component)]
pub struct Grow {
	t:     f32,
	delay: f32,
}

/// Shrink away, then despawn.
#[derive(Component)]
pub struct Shrink {
	t: f32,
}

/// Entities a viewer owns outside the UI tree (camera, lights, meshes),
/// despawned with it.
#[derive(Resource, Default)]
pub struct SceneOwned {
	by_viewer: HashMap<Entity, Vec<Entity>>,
}

#[derive(Resource, Default)]
pub struct SceneMaterials {
	cache: HashMap<u64, Handle<StandardMaterial>>,
}

pub fn spawn_viewer(
	commands: &mut Commands,
	parent: Entity,
	_pane: PaneId,
	session: SessionId,
	artifact: String,
) {
	commands
		.spawn((
			Node { width: percent(100), height: percent(100), ..default() },
			SceneViewer {
				session,
				artifact,
				layer: NEXT_LAYER.fetch_add(1, Ordering::Relaxed),
				camera: None,
				rendered: u64::MAX,
				parts: HashMap::new(),
				world: Vec::new(),
				orbit: Orbit {
					target: Vec3::ZERO,
					yaw:    0.6,
					pitch:  0.3,
					dist:   60.0,
					goal:   None,
				},
				user_moved: false,
				home: None,
			},
			ChildOf(parent),
		))
		.observe(|drag: On<PointerDrag>, mut viewers: Query<&mut SceneViewer>| {
			if let Ok(mut v) = viewers.get_mut(drag.entity) {
				v.orbit.yaw -= drag.delta.x * 0.008;
				v.orbit.pitch = (v.orbit.pitch + drag.delta.y * 0.008).clamp(-0.05, FRAC_PI_2 - 0.02);
				v.orbit.goal = None;
				v.user_moved = true;
			}
		})
		.observe(|scroll: On<PointerScroll>, mut viewers: Query<&mut SceneViewer>| {
			if let Ok(mut v) = viewers.get_mut(scroll.entity) {
				let step = if scroll.unit == bevy::input::mouse::MouseScrollUnit::Line {
					scroll.y
				} else {
					scroll.y / 40.0
				};
				v.orbit.dist = (v.orbit.dist * 0.88f32.powf(step)).max(0.5);
				v.orbit.goal = None;
				v.user_moved = true;
			}
		})
		.observe(|click: On<PointerClick>, mut viewers: Query<&mut SceneViewer>| {
			// Double-click: re-frame and follow the build again.
			if click.count >= 2
				&& let Ok(mut v) = viewers.get_mut(click.entity)
			{
				v.user_moved = false;
				v.orbit.goal = v.home;
			}
		});
}

/// Create cameras for new viewers, apply new scene revisions, clean up closed
/// viewers.
#[allow(clippy::too_many_arguments)]
pub fn sync_scenes(
	mut commands: Commands,
	sessions: Res<Sessions>,
	mut viewers: Query<(Entity, &mut SceneViewer)>,
	mut owned: ResMut<SceneOwned>,
	mut materials_cache: ResMut<SceneMaterials>,
	mut images: ResMut<Assets<Image>>,
	mut meshes: ResMut<Assets<Mesh>>,
	mut materials: ResMut<Assets<StandardMaterial>>,
	mut cameras: Query<(&mut Camera, &mut DistanceFog, &mut AmbientLight)>,
) {
	// Closed viewers: despawn what they owned.
	owned.by_viewer.retain(|viewer, entities| {
		if viewers.contains(*viewer) {
			return true;
		}
		for e in entities.drain(..) {
			commands.entity(e).try_despawn();
		}
		false
	});

	for (entity, mut viewer) in &mut viewers {
		let layers = RenderLayers::layer(viewer.layer);
		if viewer.camera.is_none() {
			let image =
				images.add(Image::new_target_texture(1, 1, TextureFormat::Bgra8UnormSrgb, None));
			let camera = commands
				.spawn((
					Camera3d::default(),
					Camera {
						order: -1 - viewer.layer as isize,
						clear_color: ClearColorConfig::Custom(Color::srgb_u8(0x0b, 0x12, 0x20)),
						..default()
					},
					RenderTarget::Image(image.into()),
					Projection::Perspective(PerspectiveProjection {
						fov: 34f32.to_radians(),
						near: 0.5,
						far: 40000.0,
						..default()
					}),
					Tonemapping::AcesFitted,
					bevy::camera::Exposure { ev100: 0.0 },
					DistanceFog {
						color: Color::srgb_u8(0x0b, 0x12, 0x20),
						falloff: FogFalloff::Linear { start: 200.0, end: 600.0 },
						..default()
					},
					AmbientLight { color: Color::WHITE, brightness: 0.0, ..default() },
					Transform::from_xyz(40.0, 30.0, 40.0).looking_at(Vec3::ZERO, Vec3::Y),
					layers.clone(),
				))
				.id();
			viewer.camera = Some(camera);
			commands.entity(entity).insert(ViewportNode::new(camera));
			owned.by_viewer.entry(entity).or_default().push(camera);
		}

		let Some(session) = sessions.get(viewer.session) else {
			continue;
		};
		let Some(artifact) = session.artifacts.get(&viewer.artifact) else {
			continue;
		};
		if artifact.revision == viewer.rendered {
			continue;
		}
		viewer.rendered = artifact.revision;
		let Some(details) = artifact
			.scene
			.as_ref()
			.and_then(rabid_scene3d::details_from_value)
		else {
			continue;
		};
		let parts = details.parts;

		// Parts: diff by tag and content hash.
		let wanted: HashMap<&str, &Scene3DPart> = parts.iter().map(|p| (p.tag.as_str(), p)).collect();
		let gone: Vec<String> = viewer
			.parts
			.keys()
			.filter(|t| !wanted.contains_key(t.as_str()))
			.cloned()
			.collect();
		for tag in gone {
			if let Some((_, e)) = viewer.parts.remove(&tag) {
				commands.entity(e).try_insert(Shrink { t: 0.0 });
			}
		}
		let mut fresh = 0usize;
		let mut built_all: Vec<PartMesh> = Vec::new();
		for part in &parts {
			let hash = rabid_scene3d::part_hash(part);
			let pieces = rabid_scene3d::build_part(part);
			if viewer.parts.get(&part.tag).is_some_and(|(h, _)| *h == hash) {
				built_all.extend(pieces);
				continue;
			}
			let replacing = viewer
				.parts
				.remove(&part.tag)
				.map(|(_, e)| commands.entity(e).despawn())
				.is_some();
			let base = Vec3::new(part.x as f32, part.y as f32, part.z as f32);
			let root = commands
				.spawn((
					Transform::from_translation(base).with_scale(if replacing {
						Vec3::ONE
					} else {
						Vec3::splat(0.001)
					}),
					Visibility::default(),
				))
				.id();
			if !replacing {
				// Big batches (a `city`) ripple in rather than pop.
				commands
					.entity(root)
					.insert(Grow { t: 0.0, delay: (fresh as f32 * 0.004).min(0.6) });
				fresh += 1;
			}
			for piece in &pieces {
				let mesh = meshes.add(to_mesh(&piece.mesh));
				let material = material_for(
					&piece.material,
					piece
						.sign
						.as_ref()
						.filter(|_| piece.role == PieceRole::SignFace),
					&mut materials_cache,
					&mut materials,
					&mut images,
				);
				let p = &piece.placement;
				let [qx, qy, qz, qw] = p.rotation_quat();
				let mut child = commands.spawn((
					Mesh3d(mesh),
					MeshMaterial3d(material),
					Transform {
						translation: Vec3::from(p.translation) - base,
						rotation:    Quat::from_xyzw(qx, qy, qz, qw),
						scale:       Vec3::from(p.scale),
					},
					layers.clone(),
					ChildOf(root),
				));
				if !piece.cast_shadow {
					child.insert(bevy::light::NotShadowCaster);
				}
			}
			built_all.extend(pieces);
			viewer.parts.insert(part.tag.clone(), (hash, root));
			owned.by_viewer.entry(entity).or_default().push(root);
		}

		// Environment: lights, ground, fog, framing.
		let env = rabid_scene3d::build_scene_env_with(&parts, &built_all);
		for e in viewer.world.drain(..) {
			commands.entity(e).try_despawn();
		}
		let world = spawn_env(
			&mut commands,
			&env,
			&layers,
			&mut meshes,
			&mut materials_cache,
			&mut materials,
			&mut images,
		);
		owned
			.by_viewer
			.entry(entity)
			.or_default()
			.extend(world.iter().copied());
		viewer.world = world;
		if let Some(camera) = viewer.camera
			&& let Ok((mut cam, mut fog, mut ambient)) = cameras.get_mut(camera)
		{
			let bg = srgb(env.background);
			cam.clear_color = ClearColorConfig::Custom(bg);
			*fog = DistanceFog {
				color: srgb(env.fog.color),
				falloff: FogFalloff::Linear { start: env.fog.near, end: env.fog.far },
				..default()
			};
			// Hemisphere light approximated as ambient: the mean of sky and
			// ground, at three's intensity scaled for `Exposure { ev100:
			// 0 }` (×1.2).
			let h = &env.hemisphere;
			let mix = [0, 1, 2].map(|i| (h.sky_color[i] + h.ground_color[i]) * 0.5);
			*ambient = AmbientLight { color: srgb(mix), brightness: h.intensity * 1.2, ..default() };
		}
		let home = &env.camera.home;
		let (pos, target) = (Vec3::from(home.position), Vec3::from(home.target));
		let offset = pos - target;
		let dist = offset.length().max(0.5);
		let goal =
			(target, offset.x.atan2(offset.z), (offset.y / dist).clamp(-1.0, 1.0).asin(), dist);
		viewer.home = Some(goal);
		if !viewer.user_moved {
			if viewer.rendered <= 1 || parts.len() <= 1 {
				viewer.orbit = Orbit {
					target: goal.0,
					yaw:    goal.1,
					pitch:  goal.2,
					dist:   goal.3,
					goal:   None,
				};
			} else {
				viewer.orbit.goal = Some(goal);
			}
		}
	}
}

fn srgb(c: [f32; 3]) -> Color {
	Color::srgb(c[0], c[1], c[2])
}

fn to_mesh(data: &MeshData) -> Mesh {
	Mesh::new(PrimitiveTopology::TriangleList, RenderAssetUsages::RENDER_WORLD)
		.with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, data.positions.clone())
		.with_inserted_attribute(Mesh::ATTRIBUTE_NORMAL, data.normals.clone())
		// three.js textures are flipped on upload (v = 0 at the bottom); Bevy's v = 0 is the top.
		.with_inserted_attribute(
			Mesh::ATTRIBUTE_UV_0,
			data
				.uvs
				.iter()
				.map(|[u, v]| [*u, 1.0 - *v])
				.collect::<Vec<_>>(),
		)
		.with_inserted_indices(Indices::U32(data.indices.clone()))
}

fn material_for(
	spec: &MaterialSpec,
	sign: Option<&SignSpec>,
	cache: &mut SceneMaterials,
	materials: &mut Assets<StandardMaterial>,
	images: &mut Assets<Image>,
) -> Handle<StandardMaterial> {
	let mut hasher = std::collections::hash_map::DefaultHasher::new();
	format!("{spec:?}").hash(&mut hasher);
	if let Some(sign) = sign {
		format!("{sign:?}").hash(&mut hasher);
	}
	let key = hasher.finish();
	if let Some(handle) = cache.cache.get(&key) {
		return handle.clone();
	}
	let [r, g, b, a] = spec.base_color;
	let e = spec.emissive;
	// three.js emissive radiance (colour × intensity) at `Exposure { ev100: 0
	// }`.
	let emissive = LinearRgba::from(Color::srgb(e[0], e[1], e[2])) * spec.emissive_intensity * 1.2;
	let mut material = StandardMaterial {
		base_color: Color::srgba(r, g, b, a),
		perceptual_roughness: spec.roughness,
		metallic: spec.metalness,
		emissive,
		unlit: spec.unlit,
		double_sided: spec.double_sided,
		cull_mode: if spec.double_sided {
			None
		} else {
			Some(bevy::render::render_resource::Face::Back)
		},
		..default()
	};
	if let Some(sign) = sign
		&& let Ok(image) = sign_texture(sign)
	{
		material.base_color = Color::WHITE;
		material.base_color_texture = Some(images.add(image));
	}
	let handle = materials.add(material);
	cache.cache.insert(key, handle.clone());
	handle
}

/// The sign canvas of the emitter (bold sans, centred, 55% of the height) drawn
/// with resvg.
fn sign_texture(sign: &SignSpec) -> Result<Image, String> {
	let hex = |c: [f32; 3]| {
		format!(
			"#{:02x}{:02x}{:02x}",
			(c[0] * 255.0) as u8,
			(c[1] * 255.0) as u8,
			(c[2] * 255.0) as u8
		)
	};
	let [w, h] = sign.canvas_size;
	let text = sign
		.text
		.replace('&', "&amp;")
		.replace('<', "&lt;")
		.replace('>', "&gt;");
	let svg = format!(
		r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}"><rect width="100%" height="100%" fill="{bg}"/><text x="50%" y="50%" dominant-baseline="central" text-anchor="middle" font-family="sans-serif" font-weight="bold" font-size="{size}" fill="{fg}" textLength="{max}" lengthAdjust="spacingAndGlyphs">{text}</text></svg>"#,
		bg = hex(sign.background),
		fg = hex(sign.text_color),
		size = sign.font_px,
		max = sign
			.max_text_width_px
			.min(text.chars().count() as f32 * sign.font_px as f32 * 0.62),
	);
	crate::artifacts_view::rasterize_svg(svg.as_bytes())
}

#[allow(clippy::too_many_arguments)]
fn spawn_env(
	commands: &mut Commands,
	env: &SceneEnv,
	layers: &RenderLayers,
	meshes: &mut Assets<Mesh>,
	cache: &mut SceneMaterials,
	materials: &mut Assets<StandardMaterial>,
	images: &mut Assets<Image>,
) -> Vec<Entity> {
	let mut out = Vec::new();
	let r = env.r.max(1.0);
	for (spec, shadows) in [(&env.key, env.shadows_enabled), (&env.rim, false)] {
		let from = Vec3::from(spec.position);
		let to = Vec3::from(spec.target);
		let mut light = commands.spawn((
			DirectionalLight {
				color: srgb(spec.color),
				// three's directional intensity is irradiance; ×1.2 for `Exposure { ev100: 0 }`.
				illuminance: spec.intensity * 1.2,
				shadow_maps_enabled: shadows && spec.shadow.is_some(),
				..default()
			},
			Transform::from_translation(from).looking_at(to, Vec3::Y),
			layers.clone(),
		));
		if shadows {
			light.insert(
				CascadeShadowConfigBuilder {
					maximum_distance: r * 12.0,
					first_cascade_far_bound: r * 2.0,
					..default()
				}
				.build(),
			);
		}
		out.push(light.id());
	}
	let ground = &env.ground;
	let p = &ground.placement;
	let [qx, qy, qz, qw] = p.rotation_quat();
	out.push(
		commands
			.spawn((
				Mesh3d(meshes.add(to_mesh(&ground.mesh))),
				MeshMaterial3d(material_for(&ground.material, None, cache, materials, images)),
				Transform {
					translation: Vec3::from(p.translation),
					rotation:    Quat::from_xyzw(qx, qy, qz, qw),
					scale:       Vec3::from(p.scale),
				},
				bevy::light::NotShadowCaster,
				layers.clone(),
			))
			.id(),
	);
	out
}

/// Orbit camera easing and part grow/shrink animations.
pub fn orbit(
	mut commands: Commands,
	time: Res<Time>,
	mut viewers: Query<&mut SceneViewer>,
	mut transforms: Query<&mut Transform>,
	mut grow: Query<(Entity, &mut Grow)>,
	mut shrink: Query<(Entity, &mut Shrink)>,
) {
	let dt = time.delta_secs();
	for mut viewer in &mut viewers {
		if let Some((target, yaw, pitch, dist)) = viewer.orbit.goal {
			let k = 1.0 - (-dt * 5.0).exp();
			let o = &mut viewer.orbit;
			o.target = o.target.lerp(target, k);
			o.yaw += (yaw - o.yaw) * k;
			o.pitch += (pitch - o.pitch) * k;
			o.dist += (dist - o.dist) * k;
			if (o.dist - dist).abs() < 0.01 * dist && o.target.distance(target) < 0.01 * dist {
				o.goal = None;
			}
		}
		let o = viewer.orbit;
		let Some(camera) = viewer.camera else {
			continue;
		};
		if let Ok(mut t) = transforms.get_mut(camera) {
			let eye = o.target
				+ o.dist
					* Vec3::new(o.pitch.cos() * o.yaw.sin(), o.pitch.sin(), o.pitch.cos() * o.yaw.cos());
			*t = Transform::from_translation(eye).looking_at(o.target, Vec3::Y);
		}
	}
	for (entity, mut g) in &mut grow {
		if g.delay > 0.0 {
			g.delay -= dt;
			continue;
		}
		g.t = (g.t + dt / GROW_SECS).min(1.0);
		let s = 1.0 - (1.0 - g.t).powi(3);
		if let Ok(mut t) = transforms.get_mut(entity) {
			t.scale = Vec3::splat(s.max(0.001));
		}
		if g.t >= 1.0 {
			commands.entity(entity).remove::<Grow>();
		}
	}
	for (entity, mut s) in &mut shrink {
		s.t = (s.t + dt / GROW_SECS).min(1.0);
		if let Ok(mut t) = transforms.get_mut(entity) {
			t.scale = Vec3::splat((1.0 - s.t).max(0.001));
		}
		if s.t >= 1.0 {
			commands.entity(entity).despawn();
		}
	}
}
