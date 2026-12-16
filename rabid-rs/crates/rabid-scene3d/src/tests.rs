//! Crate-level tests: every shape, window grids, scene environment.

use crate::{
	mesh::{cross, sub},
	*,
};

fn part(shape: Shape, w: f64, h: f64, d: f64) -> Scene3DPart {
	Scene3DPart {
		tag: format!("{shape:?}").to_lowercase(),
		shape,
		x: 1.0,
		y: 2.0,
		z: 3.0,
		w,
		h,
		d,
		material: "stone".into(),
		..Default::default()
	}
}

/// Index validity, attribute lengths, unit normals, and CCW winding that
/// agrees with the vertex normals on every non-degenerate triangle.
fn check_mesh(name: &str, m: &MeshData) {
	assert!(!m.is_empty(), "{name}: empty mesh");
	assert_eq!(m.indices.len() % 3, 0, "{name}: index count");
	assert_eq!(m.normals.len(), m.positions.len(), "{name}: normals");
	assert_eq!(m.uvs.len(), m.positions.len(), "{name}: uvs");
	let n = m.positions.len() as u32;
	assert!(m.indices.iter().all(|&i| i < n), "{name}: index out of range");
	for (i, normal) in m.normals.iter().enumerate() {
		let len = normal.iter().map(|c| c * c).sum::<f32>().sqrt();
		assert!((len - 1.0).abs() < 1e-4, "{name}: normal {i} has length {len}");
	}
	assert!(m.positions.iter().flatten().all(|c| c.is_finite()), "{name}: non-finite position");
	let mut checked = 0;
	for t in m.indices.chunks(3) {
		let p = |i: u32| m.positions[i as usize].map(f64::from);
		let geo = cross(sub(p(t[1]), p(t[0])), sub(p(t[2]), p(t[0])));
		let area = crate::mesh::length(geo);
		if area < 1e-6 {
			continue; // lathe/sphere pole slivers, as in three.js
		}
		let avg = [0, 1, 2].map(|k| {
			t.iter()
				.map(|&i| f64::from(m.normals[i as usize][k]))
				.sum::<f64>()
		});
		let dot = geo[0] * avg[0] + geo[1] * avg[1] + geo[2] * avg[2];
		assert!(dot > 0.0, "{name}: triangle {t:?} winds against its normals");
		checked += 1;
	}
	assert!(checked > 0, "{name}: no non-degenerate triangles");
}

fn body(meshes: &[PartMesh]) -> &PartMesh {
	meshes
		.iter()
		.find(|m| matches!(m.role, PieceRole::Body | PieceRole::SignBack))
		.expect("body")
}

fn assert_close3(name: &str, got: [f32; 3], want: [f64; 3], tol: f64) {
	for i in 0..3 {
		assert!(
			(f64::from(got[i]) - want[i]).abs() <= tol,
			"{name}: axis {i}: got {got:?}, want {want:?}"
		);
	}
}

/// Tight world bounds: every vertex transformed (unlike `world_aabb`, which
/// boxes the transformed local box, as three.js does).
fn tight(m: &PartMesh) -> Aabb {
	let pts: Vec<[f32; 3]> = m
		.mesh
		.positions
		.iter()
		.map(|&p| m.placement.transform_point(p))
		.collect();
	MeshData { positions: pts, ..Default::default() }
		.aabb()
		.unwrap()
}

/// Builds the part, checks every mesh, and returns the body's tight world
/// bounds.
fn world_bounds(p: &Scene3DPart) -> Aabb {
	let meshes = build_part(p);
	for m in &meshes {
		check_mesh(&format!("{:?}/{:?}", p.shape, m.role), &m.mesh);
	}
	tight(body(&meshes))
}

#[test]
fn every_shape_builds_a_valid_mesh() {
	let shapes = [
		Shape::Box,
		Shape::Cylinder,
		Shape::Sphere,
		Shape::Capsule,
		Shape::Cone,
		Shape::Frustum,
		Shape::Chamfered,
		Shape::Torus,
		Shape::Icosahedron,
		Shape::Sign,
		Shape::Wedge,
		Shape::Dome,
		Shape::Other,
	];
	for shape in shapes {
		// a torus with h > w is a self-intersecting spindle; give it a real ring
		let p = if shape == Shape::Torus {
			part(shape, 2.0, 0.5, 0.5)
		} else {
			part(shape, 2.0, 3.0, 1.5)
		};
		let b = world_bounds(&p);
		assert!(b.size().iter().all(|&s| s > 0.0), "{shape:?}: flat bounds");
	}
}

#[test]
fn bounds_match_declared_dimensions() {
	let tol = 2e-3;
	// shapes that fill w x h x d, centred on (x, y + h/2, z)
	for shape in [
		Shape::Box,
		Shape::Sphere,
		Shape::Capsule,
		Shape::Cone,
		Shape::Chamfered,
		Shape::Icosahedron,
		Shape::Sign,
		Shape::Wedge,
		Shape::Other,
	] {
		let p = part(shape, 2.0, 3.0, 1.5);
		let b = world_bounds(&p);
		assert_close3(&format!("{shape:?} size"), b.size(), [2.0, 3.0, 1.5], tol);
		assert_close3(&format!("{shape:?} min"), b.min, [0.0, 2.0, 2.25], tol);
	}
	// a capsule shorter than it is wide keeps its declared height
	let b = world_bounds(&part(Shape::Capsule, 2.0, 1.0, 1.0));
	assert_close3("squat capsule", b.size(), [2.0, 1.0, 1.0], tol);
	// the page sizes a cylinder from w only (d is ignored)
	let b = world_bounds(&part(Shape::Cylinder, 2.0, 3.0, 1.5));
	assert_close3("cylinder", b.size(), [2.0, 3.0, 2.0], tol);
	// a dome is a lathe of radius w/2 (d is ignored)
	let b = world_bounds(&part(Shape::Dome, 2.0, 3.0, 1.5));
	assert_close3("dome", b.size(), [2.0, 3.0, 2.0], tol);
	assert_close3("dome min", b.min, [0.0, 2.0, 2.0], tol);
	// a torus: h is the tube thickness, its ring is w across in X and Y, d deep
	let b = world_bounds(&part(Shape::Torus, 2.0, 0.5, 0.5));
	assert_close3("torus", b.size(), [2.0, 2.0, 0.5], tol);
	// a square frustum with flats on the axes (scale is applied before the
	// pi/4 turn, so only d == w gives a clean w x d footprint, as in the page)
	let b = world_bounds(&part(Shape::Frustum, 2.0, 3.0, 2.0));
	assert_close3("frustum", b.size(), [2.0, 3.0, 2.0], tol);
	// three.js Box3.expandByObject boxes the rotated local box, so the page's
	// (and our world_aabb's) bounds of that frustum are looser: 2 * R * sqrt(2)
	let loose = build_part(&part(Shape::Frustum, 2.0, 3.0, 2.0))[0]
		.world_aabb()
		.unwrap();
	assert!((loose.size()[0] - 4.0).abs() < 2e-3, "{loose:?}");
}

#[test]
fn every_dome_profile_and_wedge_side() {
	for profile in [
		DomeProfile::Onion,
		DomeProfile::Bell,
		DomeProfile::Hemisphere,
		DomeProfile::Ogee,
		DomeProfile::Pointed,
	] {
		let mut p = part(Shape::Dome, 4.0, 2.0, 4.0);
		p.profile = Some(profile);
		p.sides = Some(16.0);
		let b = world_bounds(&p);
		assert_close3(&format!("{profile:?}"), b.size(), [4.0, 2.0, 4.0], 1e-3);
	}
	let cases = [
		(WedgeHigh::Front, [0.0, 1.0]),
		(WedgeHigh::Back, [0.0, -1.0]),
		(WedgeHigh::Right, [1.0, 0.0]),
		(WedgeHigh::Left, [-1.0, 0.0]),
	];
	for (high, dir) in cases {
		for lift in [0.0, 0.5] {
			let mut p = part(Shape::Wedge, 2.0, 1.0, 4.0);
			p.high = Some(high);
			p.lift = Some(lift);
			let meshes = build_part(&p);
			let m = body(&meshes);
			check_mesh(&format!("wedge {high:?}"), &m.mesh);
			let b = tight(m);
			assert_close3("wedge size", b.size(), [2.0, 1.0, 4.0], 1e-3);
			// the tallest vertices sit on the `high` side
			let top: Vec<[f32; 3]> = m
				.mesh
				.positions
				.iter()
				.map(|&q| m.placement.transform_point(q))
				.filter(|q| (q[1] - 3.0).abs() < 1e-4)
				.collect();
			assert!(!top.is_empty());
			for q in top {
				let off = [f64::from(q[0]) - 1.0, f64::from(q[2]) - 3.0];
				let along = off[0] * dir[0] + off[1] * dir[1];
				let half = if dir[0] != 0.0 { 1.0 } else { 2.0 };
				assert!((along - half).abs() < 1e-3, "wedge {high:?}: top vertex at {q:?}");
			}
		}
	}
}

#[test]
fn primitive_counts_match_three() {
	use crate::primitives::*;
	let b = box_geometry(1.0, 1.0, 1.0);
	assert_eq!((b.vertex_count(), b.indices.len()), (24, 36));
	let s = sphere_geometry(0.5, 24, 16);
	assert_eq!(s.vertex_count(), 25 * 17);
	assert_eq!(s.indices.len(), (24 * 16 * 2 - 24 * 2) * 3);
	let c = cylinder_geometry(1.0, 1.0, 2.0, 24);
	assert_eq!(c.vertex_count(), 25 * 2 + 2 * (24 + 25));
	assert_eq!(c.indices.len(), (24 * 2 + 24 * 2) * 3);
	let cone = cone_geometry(1.0, 2.0, 24);
	assert_eq!(cone.indices.len(), (24 + 24) * 3);
	let t = torus_geometry(1.0, 0.25, 16, 32);
	assert_eq!((t.vertex_count(), t.indices.len()), (17 * 33, 16 * 32 * 6));
	let i = icosahedron_geometry(1.0, 1);
	assert_eq!((i.vertex_count(), i.indices.len()), (240, 240));
	let cap = capsule_geometry(0.5, 1.0, 8, 16);
	assert_eq!(cap.vertex_count(), 34 * 17);
	let octagon: Vec<[f64; 2]> = (0..8)
		.map(|k| {
			let a = k as f64 * std::f64::consts::TAU / 8.0;
			[a.cos(), a.sin()]
		})
		.collect();
	let e = extrude_polygon(&octagon, 1.0);
	assert_eq!(e.triangle_count(), 6 * 2 + 8 * 2);
	let tri = extrude_polygon(&[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 0.0]], 1.0);
	assert_eq!(tri.triangle_count(), 2 + 3 * 2);
}

#[test]
fn placements_follow_the_page() {
	let mut p = part(Shape::Box, 2.0, 3.0, 1.5);
	p.rot = Some([90.0, 0.0, 0.0]);
	let m = &build_part(&p)[0];
	assert_eq!(m.placement.translation, [1.0, 3.5, 3.0]);
	// toFixed(4) of pi/2, as the page writes it
	let quarter = crate::jsnum::fx4(std::f64::consts::FRAC_PI_2) as f32;
	assert_eq!(m.placement.rotation_euler_xyz, [quarter, 0.0, 0.0]);
	assert_ne!(f64::from(quarter), std::f64::consts::FRAC_PI_2);
	// a frustum always carries its pi/sides turn
	let mut f = part(Shape::Frustum, 2.0, 3.0, 2.0);
	f.sides = Some(6.0);
	let m = &build_part(&f)[0];
	let sixth = crate::jsnum::fx4(std::f64::consts::PI / 6.0) as f32;
	assert_eq!(m.placement.rotation_euler_xyz[1], sixth);
	// chamfered/wedge/dome are placed by their base and ignore rot
	for shape in [Shape::Chamfered, Shape::Wedge, Shape::Dome] {
		let mut q = part(shape, 2.0, 3.0, 1.5);
		q.rot = Some([0.0, 45.0, 0.0]);
		let m = &build_part(&q)[0];
		assert_eq!(m.placement.translation, [1.0, 2.0, 3.0]);
		assert_eq!(m.placement.rotation_euler_xyz, [0.0; 3]);
	}
}

#[test]
fn sign_has_back_and_face() {
	let mut p = part(Shape::Sign, 4.0, 1.0, 0.1);
	p.text = Some("CAFE".into());
	p.color = Some("#ff0000".into());
	let meshes = build_part(&p);
	assert_eq!(meshes.len(), 2);
	let face = meshes
		.iter()
		.find(|m| m.role == PieceRole::SignFace)
		.unwrap();
	let sign = face.sign.as_ref().unwrap();
	assert_eq!(sign.text, "CAFE");
	assert_eq!(sign.text_color, [1.0, 0.0, 0.0], "falls back to part colour");
	assert_eq!(sign.background, parse_hex_color("#111111").unwrap());
	assert_eq!(sign.canvas_size, [512, 128]);
	assert_eq!(sign.font_px, 70);
	assert!(face.material.unlit && face.material.double_sided && !face.in_bounds);
	assert!((face.placement.translation[2] - 3.051).abs() < 1e-6);
	let back = meshes
		.iter()
		.find(|m| m.role == PieceRole::SignBack)
		.unwrap();
	assert!(!back.cast_shadow && back.in_bounds);
}

#[test]
fn materials_follow_the_page() {
	let mut p = part(Shape::Box, 1.0, 1.0, 1.0);
	p.color = Some("#00ff00".into());
	// only accent honours colour
	assert_eq!(build_part(&p)[0].material.kind, MaterialKind::Stone);
	assert_eq!(&build_part(&p)[0].material.base_color[..3], parse_hex_color("#d9d5cc").unwrap());
	p.material = "accent".into();
	let m = &build_part(&p)[0].material;
	assert_eq!(m.base_color, [0.0, 1.0, 0.0, 1.0]);
	assert_eq!((m.roughness, m.metalness), (0.6, 0.15));
	p.material = "window".into();
	let m = &build_part(&p)[0].material;
	assert_eq!(m.emissive_intensity, 1.15);
	assert_eq!(m.emissive, parse_hex_color("#ffb347").unwrap());
	p.material = "granite".into();
	assert_eq!(build_part(&p)[0].material.kind, MaterialKind::Stone);
}

fn tower(faces: Option<DetailFaces>, recess: Option<f64>) -> Scene3DPart {
	Scene3DPart {
		tag: "tower".into(),
		shape: Shape::Box,
		y: 0.0,
		w: 20.0,
		h: 12.0,
		d: 10.0,
		material: "glass".into(),
		detail: Some(Detail { rows: 3.0, cols: 4.0, faces, recess, ..Default::default() }),
		..Default::default()
	}
}

#[test]
fn window_grid_counts() {
	let front = window_grid(&tower(Some(DetailFaces::Front), None)).unwrap();
	assert_eq!(front.faces.len(), 1);
	assert_eq!(front.panes().count(), 12);
	assert_eq!(front.frames().count(), 0);
	// corner: four faces; side columns = round(depth / front pitch) = round(10 /
	// 5)
	let corner = window_grid(&tower(None, None)).unwrap();
	let columns: Vec<u32> = corner.faces.iter().map(|f| f.columns).collect();
	assert_eq!(columns, [4, 2, 4, 2]);
	for face in &corner.faces {
		assert_eq!(face.panes.len() as u32, corner.rows * face.columns);
	}
	assert_eq!(corner.panes().count(), 36);
	// flush panes sit just proud of the front wall
	let pane = front.faces[0].panes[0];
	let plate = 0.03f32;
	assert!((pane.center[2] - (5.0 + 0.004 - plate / 2.0)).abs() < 1e-3, "{pane:?}");
	assert_eq!(pane.size[2], plate);
	assert_eq!(front.pane_material.kind, MaterialKind::WindowLit);

	let p = tower(Some(DetailFaces::Front), None);
	let meshes = build_part(&p);
	let panes = meshes
		.iter()
		.find(|m| m.role == PieceRole::WindowPanes)
		.unwrap();
	assert_eq!(panes.mesh.vertex_count(), 12 * 24);
	check_mesh("panes", &panes.mesh);
}

#[test]
fn recess_carves_core_and_frames() {
	let p = tower(Some(DetailFaces::Front), Some(0.5));
	assert_eq!(recess_of(&p), 0.5);
	let grid = window_grid(&p).unwrap();
	// 5 piers + 2 edge bands + 2 spandrels
	assert_eq!(grid.faces[0].frames.len(), 9);
	assert_eq!(grid.frame_material.kind, MaterialKind::FrameGlass);
	let pane = grid.faces[0].panes[0];
	assert!((pane.center[2] - (5.0 - 0.5 + 0.02 - 0.015)).abs() < 1e-3);
	let meshes = build_part(&p);
	let core = tight(body(&meshes));
	assert_close3("core", core.size(), [19.0, 12.0, 9.0], 1e-4);
	let frames = meshes
		.iter()
		.find(|m| m.role == PieceRole::WindowFrames)
		.unwrap();
	check_mesh("frames", &frames.mesh);
	let fb = frames.world_aabb().unwrap();
	assert!((fb.max[2] - 5.0).abs() < 1e-4, "frames reach the facade plane");

	// clamped to 30% of the smaller side, and never on a rotated box
	assert_eq!(recess_of(&tower(None, Some(9.0))), 3.0);
	let mut rotated = tower(None, Some(0.5));
	rotated.rot = Some([0.0, 0.0, 0.0]);
	assert_eq!(recess_of(&rotated), 0.0);
	assert_eq!(window_grid(&rotated).unwrap().frames().count(), 0);
	let mut dark = tower(None, None);
	dark.detail.as_mut().unwrap().tone = Some(DetailTone::Dark);
	assert_eq!(window_grid(&dark).unwrap().pane_material.kind, MaterialKind::WindowDark);
}

#[test]
fn scene_env_numbers() {
	let mut p = part(Shape::Box, 2.0, 2.0, 2.0);
	p.x = 0.0;
	p.y = 0.0;
	p.z = 0.0;
	let env = build_scene_env(std::slice::from_ref(&p));
	assert_eq!(env.r, 2.0);
	assert_eq!((env.fog.near, env.fog.far), (6.8, 22.0));
	assert_close3("key", env.key.position, [2.2, 4.4, 2.8], 1e-6);
	assert_eq!(env.key.intensity, 2.4);
	let shadow = env.key.shadow.as_ref().unwrap();
	assert_eq!((shadow.left, shadow.right, shadow.top, shadow.bottom), (-2.6, 2.6, 2.6, -0.8));
	assert_eq!(env.rim.position, [-900.0, 600.0, -800.0]);
	assert_eq!(env.hemisphere.intensity, 1.15);
	assert!((env.ground.y + 0.01).abs() < 1e-6);
	assert_eq!(env.camera.home.target, [0.0, 1.06, 0.0]);
	// the eye is outside the part and points at it
	let eye = env.camera.home.position;
	assert!(eye[0] > 1.0 && eye[2] > 1.0);
	for view in [&env.camera.aerial, &env.camera.eye] {
		let r0 = (0..3)
			.map(|i| (eye[i] - env.camera.home.target[i]).powi(2))
			.sum::<f32>()
			.sqrt();
		let r1 = (0..3)
			.map(|i| (view.position[i] - view.target[i]).powi(2))
			.sum::<f32>()
			.sqrt();
		assert!((r0 - r1).abs() < 1e-2, "presets keep the fitted radius");
	}
	assert_eq!(env.camera.preview_viewport, [960, 600]);
	check_mesh("ground", &env.ground.mesh);

	// a floating free part: the ground goes to y = 0 (seeded), not under the
	// part
	let mut free = p.clone();
	free.y = 5.0;
	free.free = Some(true);
	assert!((build_scene_env(&[free.clone()]).ground.y + 0.01).abs() < 1e-6);
	free.y = -3.0;
	assert!((build_scene_env(&[free]).ground.y + 3.01).abs() < 1e-5);
	// non-free: under the lowest mesh
	let mut high = p.clone();
	high.y = 5.0;
	assert!((build_scene_env(&[high]).ground.y - 4.99).abs() < 1e-5);
	// a tall subject gets a portrait preview
	let tall = part(Shape::Box, 1.0, 10.0, 1.0);
	assert_eq!(build_scene_env(&[tall]).camera.preview_viewport, [720, 960]);
	// empty scene: no panic
	let empty = build_scene_env(&[]);
	assert!(empty.bounds.is_none());
	assert_eq!(empty.r, 0.0);
}

#[test]
fn details_to_meshes_end_to_end() {
	let v = serde_json::json!({
		 "details": { "parts": [
			  { "tag": "a", "shape": "box", "x": 0, "y": 0, "z": 0, "w": 10, "h": 20, "d": 10,
				 "material": "stone", "detail": { "rows": 5, "cols": 3, "recess": 0.4 } },
			  { "tag": "b", "shape": "dome", "profile": "bell", "x": 0, "y": 20, "z": 0,
				 "w": 6, "h": 4, "d": 6, "material": "metal" }
		 ]}
	});
	let details = details_from_value(&v).unwrap();
	let meshes: Vec<PartMesh> = details.parts.iter().flat_map(build_part).collect();
	assert_eq!(meshes.len(), 4);
	let env = build_scene_env_with(&details.parts, &meshes);
	let b = env.bounds.unwrap();
	assert!((b.max[1] - 24.0).abs() < 1e-4 && b.min[1].abs() < 1e-4);
}

#[test]
fn sculta_mesh_sits_on_its_base_centre_and_rejects_a_broken_payload() {
	// a tetrahedron as the scene3d `sculta` op stores it: local to the base
	// centre
	let tetra = serde_json::json!({
		"tag": "t", "shape": "mesh", "x": 1, "y": 2, "z": 3, "w": 1, "h": 1, "d": 1, "material": "metal",
		"mesh": {
			"positions": [-0.5, 0, -0.5,  0.5, 0, -0.5,  0, 0, 0.5,  0, 1, 0],
			"normals": [-0.577, -0.577, -0.577,  0.577, -0.577, -0.577,  0, -0.707, 0.707,  0, 1, 0],
			"indices": [0, 1, 2,  0, 3, 1,  1, 3, 2,  2, 3, 0]
		}
	});
	let part: Scene3DPart = serde_json::from_value(tetra.clone()).unwrap();
	assert_eq!(part.shape, Shape::Mesh);
	let meshes = build_part(&part);
	assert_eq!(meshes.len(), 1);
	assert_eq!(meshes[0].mesh.triangle_count(), 4);
	assert_eq!(meshes[0].mesh.uvs.len(), 4);
	let b = tight(&meshes[0]);
	assert_close3("min", b.min, [0.5, 2.0, 2.5], 1e-5);
	assert_close3("max", b.max, [1.5, 3.0, 3.5], 1e-5);

	let mut broken = tetra;
	broken["mesh"]["indices"] = serde_json::json!([0, 1, 9]);
	let part: Scene3DPart = serde_json::from_value(broken).unwrap();
	assert!(build_part(&part).is_empty(), "an index past the vertex list must draw nothing");
}
