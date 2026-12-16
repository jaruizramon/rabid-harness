//! Part to meshes: the per-shape `switch` of the emitter (scene3d.ts
//! ~4258-4424) plus the window grid that follows it.

use std::f64::consts::PI;

use crate::{
	color::color_or_white,
	dome::dome_lathe_points,
	jsnum::{fx3, fx4, js_round},
	materials::{MaterialSpec, part_material, sign_face_material},
	mesh::{Mat3, MeshData, Placement},
	primitives::*,
	types::{DomeProfile, MeshPayload, Scene3DPart, Shape, WedgeHigh},
	windows::{BoxInstance, recess_of, window_grid},
};

/// What a [`PartMesh`] is, so a renderer can treat pieces differently.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PieceRole {
	/// The part's own geometry (a carved box when the facade is recessed).
	Body,
	/// The box behind a sign.
	SignBack,
	/// The textured plane in front of a sign's box; see [`SignSpec`].
	SignFace,
	/// All glazing panes of the part's window grid, merged, in world space.
	WindowPanes,
	/// All facade frame pieces of a recessed grid, merged, in world space.
	WindowFrames,
}

/// How the page paints a sign's text texture (scene3d.ts ~4318-4331). The
/// renderer draws this onto a canvas/image and maps it onto the
/// [`PieceRole::SignFace`] plane (uv 0..1 covers the whole canvas, v up).
#[derive(Clone, Debug, PartialEq)]
pub struct SignSpec {
	pub text:              String,
	/// sRGB; `textColor ?? color ?? "#ffffff"`.
	pub text_color:        [f32; 3],
	/// sRGB; `background ?? "#111111"`, filling the whole canvas.
	pub background:        [f32; 3],
	/// Plane size in world units (w, h).
	pub panel_size:        [f32; 2],
	/// Canvas pixels: 512 wide, `max(64, round(512 * h / w))` tall.
	pub canvas_size:       [u32; 2],
	/// `bold {font_px}px sans-serif`, centred both ways, `round(height * 0.55)`.
	pub font_px:           u32,
	/// `fillText` max width: 90% of the canvas width.
	pub max_text_width_px: f32,
}

/// One renderable piece of a part.
#[derive(Clone, Debug, PartialEq)]
pub struct PartMesh {
	pub role:           PieceRole,
	pub mesh:           MeshData,
	pub material:       MaterialSpec,
	pub placement:      Placement,
	pub sign:           Option<SignSpec>,
	/// The page enables shadows on everything it adds through `add()` and the
	/// instanced grids; the sign's box and face are added without them.
	pub cast_shadow:    bool,
	pub receive_shadow: bool,
	/// Whether the page counts this piece in the scene bounds (`boxes`): all
	/// but the sign face.
	pub in_bounds:      bool,
}

impl PartMesh {
	fn new(role: PieceRole, mesh: MeshData, material: MaterialSpec, placement: Placement) -> Self {
		PartMesh {
			role,
			mesh,
			material,
			placement,
			sign: None,
			cast_shadow: true,
			receive_shadow: true,
			in_bounds: true,
		}
	}

	/// World bounds as three.js `Box3.expandByObject` computes them.
	pub fn world_aabb(&self) -> Option<crate::Aabb> {
		Some(self.placement.transform_aabb(&self.mesh.aabb()?))
	}
}

fn f32x3(v: [f64; 3]) -> [f32; 3] {
	v.map(|c| c as f32)
}

/// `sculta` triangles as an indexed mesh; `None` when the arrays disagree.
fn mesh_from_payload(payload: &MeshPayload) -> Option<MeshData> {
	let vertices = payload.positions.len() / 3;
	let consistent = payload.positions.len() % 3 == 0
		&& payload.normals.len() == payload.positions.len()
		&& payload.indices.len() % 3 == 0
		&& payload.indices.iter().all(|&i| (i as usize) < vertices);
	if !consistent || payload.indices.is_empty() {
		return None;
	}
	Some(MeshData {
		positions: payload
			.positions
			.chunks_exact(3)
			.map(|p| [p[0], p[1], p[2]])
			.collect(),
		normals:   payload
			.normals
			.chunks_exact(3)
			.map(|n| [n[0], n[1], n[2]])
			.collect(),
		uvs:       vec![[0.0; 2]; vertices],
		indices:   payload.indices.clone(),
	})
}

/// `rotationArg(part, baseY)`: degrees to radians, rounded to 4 decimals.
fn rotation(part: &Scene3DPart, base_y: f64) -> [f64; 3] {
	let r = part.rot.unwrap_or([0.0; 3]);
	let rx = r[0] * PI / 180.0;
	let ry = r[1] * PI / 180.0 + base_y;
	let rz = r[2] * PI / 180.0;
	if rx == 0.0 && ry == 0.0 && rz == 0.0 {
		return [0.0; 3];
	}
	[fx4(rx), fx4(ry), fx4(rz)]
}

/// Build every renderable piece of one part, as the HTML page would.
///
/// Placement conventions per shape (the page's, kept here):
/// * most shapes are centred: translation `(x, y + h/2, z)`, plus the scale and
///   `rot` the page passes to `add()`;
/// * `chamfered`, `wedge` and `dome` are built from the base: translation `(x,
///   y, z)`, and **they ignore `rot`** (the page passes `null`);
/// * window panes and frames are merged into world-space meshes with an
///   identity placement and also ignore `rot`.
pub fn build_part(part: &Scene3DPart) -> Vec<PartMesh> {
	let mut out = Vec::new();
	let material = part_material(&part.material, part.color.as_deref());
	let (w, h, d) = (part.w, part.h, part.d);
	let centre = [fx3(part.x), fx3(part.y + h / 2.0), fx3(part.z)];
	let base = [fx3(part.x), fx3(part.y), fx3(part.z)];
	let girth = d / w;
	let recess = recess_of(part);
	let placed = |translation: [f64; 3], scale: [f64; 3], rot: [f64; 3]| Placement {
		translation:        f32x3(translation),
		rotation_euler_xyz: f32x3(rot),
		scale:              f32x3(scale),
	};
	let body = |mesh: MeshData, placement: Placement| {
		PartMesh::new(PieceRole::Body, mesh, material.clone(), placement)
	};

	match part.shape {
		Shape::Cylinder => {
			let r = fx3(w / 2.0);
			out.push(body(
				cylinder_geometry(r, r, fx3(h), 24),
				placed(centre, [1.0; 3], rotation(part, 0.0)),
			));
		},
		Shape::Torus => {
			let radius = ((w - h) / 2.0).max(0.005);
			out.push(body(
				torus_geometry(fx3(radius), fx3(h / 2.0), 16, 32),
				placed(centre, [1.0, 1.0, fx3(d / h)], rotation(part, 0.0)),
			));
		},
		Shape::Icosahedron => out.push(body(
			icosahedron_geometry(fx3(w / 2.0), 1),
			placed(centre, [1.0, fx3(h / w), fx3(d / w)], rotation(part, 0.0)),
		)),
		Shape::Sign => {
			let rot = rotation(part, 0.0);
			let (fw, fh) = (fx3(w), fx3(h));
			let mut back = body(box_geometry(fw, fh, fx3(d)), placed(centre, [1.0; 3], rot));
			back.role = PieceRole::SignBack;
			back.cast_shadow = false;
			back.receive_shadow = false;
			out.push(back);
			let ratio_h = js_round(512.0 * fh / fw);
			let canvas_h = if ratio_h.is_finite() {
				ratio_h.clamp(64.0, 16384.0)
			} else {
				64.0
			} as u32;
			let mut face = PartMesh::new(
				PieceRole::SignFace,
				plane_geometry(fw, fh),
				sign_face_material(),
				placed([centre[0], centre[1], fx3(part.z + d / 2.0 + 0.001)], [1.0; 3], rot),
			);
			face.cast_shadow = false;
			face.receive_shadow = false;
			face.in_bounds = false;
			face.sign = Some(SignSpec {
				text:              part.text.clone().unwrap_or_default(),
				text_color:        color_or_white(
					part
						.text_color
						.as_deref()
						.or(part.color.as_deref())
						.unwrap_or("#ffffff"),
				),
				background:        color_or_white(part.background.as_deref().unwrap_or("#111111")),
				panel_size:        [fw as f32, fh as f32],
				canvas_size:       [512, canvas_h],
				font_px:           js_round(canvas_h as f64 * 0.55) as u32,
				max_text_width_px: 512.0 * 0.9,
			});
			out.push(face);
		},
		Shape::Sphere => out.push(body(
			sphere_geometry(0.5, 24, 16),
			placed(centre, [fx3(w), fx3(h), fx3(d)], rotation(part, 0.0)),
		)),
		Shape::Capsule => {
			let r = w.min(h) / 2.0;
			let length = (h - 2.0 * r).max(0.0);
			let (sx, sz) = (w / (2.0 * r), d / (2.0 * r));
			out.push(body(
				capsule_geometry(fx3(r), fx3(length), 8, 16),
				placed(centre, [fx3(sx), 1.0, fx3(sz)], rotation(part, 0.0)),
			));
		},
		Shape::Cone => out.push(body(
			cone_geometry(fx3(w / 2.0), fx3(h), 24),
			placed(centre, [1.0, 1.0, fx3(girth)], rotation(part, 0.0)),
		)),
		Shape::Frustum => {
			let sides = part.sides.unwrap_or(4.0).trunc().clamp(3.0, 24.0);
			let radius = |half: f64| half / (PI / sides).cos();
			let bottom = radius(w / 2.0);
			let top = radius(part.top_width.unwrap_or(w) / 2.0);
			out.push(body(
				cylinder_geometry(fx3(top), fx3(bottom), fx3(h), sides as u32),
				placed(centre, [1.0, 1.0, fx3(girth)], rotation(part, PI / sides)),
			));
		},
		Shape::Chamfered => {
			let (hx, hz) = (w / 2.0, d / 2.0);
			let c = part
				.chamfer
				.unwrap_or(w.min(d) * 0.06)
				.min(hx.min(hz) * 0.8);
			let outline = [
				[hx - c, -hz],
				[hx, -hz + c],
				[hx, hz - c],
				[hx - c, hz],
				[-hx + c, hz],
				[-hx, hz - c],
				[-hx, -hz + c],
				[-hx + c, -hz],
			];
			let mut mesh = extrude_polygon(&outline, fx3(h));
			mesh.apply_rotation_translation(&Mat3::rotation_x(-PI / 2.0), [0.0; 3]);
			out.push(body(mesh, placed(base, [1.0; 3], [0.0; 3])));
		},
		Shape::Wedge => {
			let high = part.high.unwrap_or(WedgeHigh::Front);
			let along_z = matches!(high, WedgeHigh::Front | WedgeHigh::Back);
			let (span, across) = if along_z { (d, w) } else { (w, d) };
			let low = part.lift.unwrap_or(0.0).min(h * 0.98);
			let outline = [[-span / 2.0, 0.0], [span / 2.0, 0.0], [span / 2.0, h], [-span / 2.0, low]];
			let turn = match high {
				WedgeHigh::Right => 0.0,
				WedgeHigh::Left => PI,
				WedgeHigh::Front => -PI / 2.0,
				_ => PI / 2.0,
			};
			let mut mesh = extrude_polygon(&outline, fx3(across));
			mesh.apply_rotation_translation(&Mat3::identity(), [0.0, 0.0, fx3(-across / 2.0)]);
			mesh.apply_rotation_translation(&Mat3::rotation_y(fx4(turn)), [0.0; 3]);
			out.push(body(mesh, placed(base, [1.0; 3], [0.0; 3])));
		},
		Shape::Dome => {
			let profile = part.profile.unwrap_or(DomeProfile::Onion);
			let sides = part.sides.unwrap_or(32.0).trunc().clamp(8.0, 64.0) as u32;
			let mesh = lathe_geometry(&dome_lathe_points(profile, w, h), sides);
			out.push(body(mesh, placed(base, [1.0; 3], [0.0; 3])));
		},
		Shape::Mesh => {
			// The page places the triangles at the base centre, 4 decimals, no
			// rotation. A payload that does not hold together draws
			// nothing rather than a guess.
			if let Some(mesh) = part.mesh.as_ref().and_then(mesh_from_payload) {
				let at = [fx4(part.x), fx4(part.y), fx4(part.z)];
				out.push(body(mesh, placed(at, [1.0; 3], [0.0; 3])));
			}
		},
		Shape::Box | Shape::Other => out.push(body(
			box_geometry(fx3(w - recess * 2.0), fx3(h), fx3(d - recess * 2.0)),
			placed(centre, [1.0; 3], rotation(part, 0.0)),
		)),
	}

	if let Some(grid) = window_grid(part) {
		let unit = box_geometry(1.0, 1.0, 1.0);
		let merge = |list: &mut dyn Iterator<Item = &BoxInstance>| {
			let mut mesh = MeshData::default();
			for b in list {
				mesh.append(&unit.scaled_translated(b.size.map(f64::from), b.center.map(f64::from)));
			}
			mesh
		};
		let panes = merge(&mut grid.panes());
		if !panes.is_empty() {
			out.push(PartMesh::new(
				PieceRole::WindowPanes,
				panes,
				grid.pane_material.clone(),
				Placement::IDENTITY,
			));
		}
		let frames = merge(&mut grid.frames());
		if !frames.is_empty() {
			out.push(PartMesh::new(
				PieceRole::WindowFrames,
				frames,
				grid.frame_material.clone(),
				Placement::IDENTITY,
			));
		}
	}
	out
}
