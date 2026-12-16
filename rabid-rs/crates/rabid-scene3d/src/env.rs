//! Scene-level setup: bounds, ground, lights, fog, background and camera
//! (scene3d.ts `html()` ~4200-4238 and the page script ~4568-4728, plus
//! `frameCamera` ~3671-3697 and `boxOf` ~3163).

use std::f64::consts::PI;

use crate::{
	color::hex,
	materials::{MaterialSpec, ground_material},
	mesh::{Aabb, MeshData, Placement},
	part::{PartMesh, build_part},
	primitives::plane_geometry,
	types::Scene3DPart,
};

/// `THREE.Fog(color, near, far)`: linear fog.
#[derive(Clone, Debug, PartialEq)]
pub struct FogSpec {
	pub color: [f32; 3],
	pub near:  f32,
	pub far:   f32,
}

/// `THREE.HemisphereLight(sky, ground, intensity)`.
#[derive(Clone, Debug, PartialEq)]
pub struct HemisphereLightSpec {
	pub sky_color:    [f32; 3],
	pub ground_color: [f32; 3],
	pub intensity:    f32,
}

/// Orthographic shadow frustum of the key light.
#[derive(Clone, Debug, PartialEq)]
pub struct ShadowSpec {
	pub map_size:    u32,
	pub bias:        f32,
	pub normal_bias: f32,
	pub left:        f32,
	pub right:       f32,
	pub top:         f32,
	pub bottom:      f32,
	/// three.js `DirectionalLightShadow` camera defaults (the page leaves them).
	pub near:        f32,
	pub far:         f32,
}

/// `THREE.DirectionalLight`: shines from `position` toward `target`
/// (three.js default target: the origin).
#[derive(Clone, Debug, PartialEq)]
pub struct DirectionalLightSpec {
	pub color:     [f32; 3],
	/// three.js r160 physical units (the page does not enable legacy lights).
	pub intensity: f32,
	pub position:  [f32; 3],
	pub target:    [f32; 3],
	pub shadow:    Option<ShadowSpec>,
}

impl DirectionalLightSpec {
	/// Unit vector the light travels along (`target - position`).
	pub fn direction(&self) -> [f32; 3] {
		let v = [0, 1, 2].map(|i| f64::from(self.target[i]) - f64::from(self.position[i]));
		crate::mesh::normalize(v).map(|c| c as f32)
	}
}

/// A camera pose: eye and look-at target.
#[derive(Clone, Debug, PartialEq)]
pub struct CameraView {
	pub position:      [f32; 3],
	pub target:        [f32; 3],
	/// Vertical field of view, degrees.
	pub fov_y_degrees: f32,
}

/// The page's perspective camera and its screenshot presets.
#[derive(Clone, Debug, PartialEq)]
pub struct CameraSpec {
	/// The framing the page opens with.
	pub home:             CameraView,
	/// `__scene3d_view("aerial")`: theta + 0.6, phi = 0.62, same radius, target
	/// at the bbox centre.
	pub aerial:           CameraView,
	/// `__scene3d_view("eye")` for an intact building: theta + 0.35,
	/// phi + 0.12 (max 1.5), same radius, target at the bbox centre.
	/// (The cutaway-interior eye needs tool state that `details` lacks.)
	pub eye:              CameraView,
	pub near:             f32,
	pub far:              f32,
	/// The preview canvas the emitter picks: 720x960 for a tall subject, else
	/// 960x600. The live page follows the window size instead.
	pub preview_viewport: [u32; 2],
}

/// The 9000 x 9000 ground plane.
#[derive(Clone, Debug, PartialEq)]
pub struct GroundSpec {
	/// PlaneGeometry(9000, 9000) in XY; `placement` lays it flat (rot.x =
	/// -pi/2).
	pub mesh:           MeshData,
	pub material:       MaterialSpec,
	pub placement:      Placement,
	/// Height of the plane (also in `placement.translation[1]`).
	pub y:              f32,
	pub receive_shadow: bool,
}

/// Tone mapping the page's renderer uses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToneMapping {
	/// `THREE.ACESFilmicToneMapping`, exposure 1.
	AcesFilmic,
}

/// Everything about the scene that is not a part.
#[derive(Clone, Debug, PartialEq)]
pub struct SceneEnv {
	/// sRGB `0x0b1220`.
	pub background:      [f32; 3],
	pub fog:             FogSpec,
	/// Mesh bounds as the page computes them (`Box3.expandByObject` over every
	/// piece with `in_bounds`), `None` for an empty scene.
	pub bounds:          Option<Aabb>,
	/// `bbox.getCenter()` (origin when empty).
	pub center:          [f32; 3],
	/// `bbox.getSize()` (zero when empty).
	pub size:            [f32; 3],
	/// The page's `r = max(size.x, size.y, size.z)`; it scales fog and the key
	/// light.
	pub r:               f32,
	pub ground:          GroundSpec,
	pub hemisphere:      HemisphereLightSpec,
	pub key:             DirectionalLightSpec,
	pub rim:             DirectionalLightSpec,
	pub camera:          CameraSpec,
	pub tone_mapping:    ToneMapping,
	pub shadows_enabled: bool,
}

struct BoxF {
	x0: f64,
	x1: f64,
	y0: f64,
	y1: f64,
	z0: f64,
	z1: f64,
}

/// `boxOf`: the declared box of a part (y is the base).
fn box_of(p: &Scene3DPart) -> BoxF {
	BoxF {
		x0: p.x - p.w / 2.0,
		x1: p.x + p.w / 2.0,
		y0: p.y,
		y1: p.y + p.h,
		z0: p.z - p.d / 2.0,
		z1: p.z + p.d / 2.0,
	}
}

fn contains(p: &Scene3DPart, point: [f64; 3]) -> bool {
	let b = box_of(p);
	let pad = 0.02;
	point[0] > b.x0 + pad
		&& point[0] < b.x1 - pad
		&& point[1] > b.y0 + pad
		&& point[1] < b.y1 - pad
		&& point[2] > b.z0 + pad
		&& point[2] < b.z1 - pad
}

/// `frameCamera`: an eye fitted to the declared boxes' bounding sphere along a
/// fixed direction, pushed out until it is inside no part. `[0,0,0]` when
/// empty.
pub fn frame_camera(parts: &[Scene3DPart]) -> [f64; 3] {
	if parts.is_empty() {
		return [0.0; 3];
	}
	let fold = |f: fn(&BoxF) -> f64, init: f64, pick: fn(f64, f64) -> f64| {
		parts.iter().map(|p| f(&box_of(p))).fold(init, pick)
	};
	let min_x = fold(|b| b.x0, f64::INFINITY, f64::min);
	let max_x = fold(|b| b.x1, f64::NEG_INFINITY, f64::max);
	let min_y = fold(|b| b.y0, f64::INFINITY, f64::min);
	let max_y = fold(|b| b.y1, f64::NEG_INFINITY, f64::max);
	let min_z = fold(|b| b.z0, f64::INFINITY, f64::min);
	let max_z = fold(|b| b.z1, f64::NEG_INFINITY, f64::max);
	let centre = [(min_x + max_x) / 2.0, (min_y + max_y) / 2.0, (min_z + max_z) / 2.0];
	let (sx, sy, sz) = (max_x - min_x, max_y - min_y, max_z - min_z);
	let radius = (0.5 * (sx * sx + sy * sy + sz * sz).sqrt()).max(1.0);
	let fov = 34.0 * PI / 180.0;
	let dist = (radius / (fov / 2.0).sin()) * 1.12;
	let dir = [0.55, 0.22, 0.81];
	let len = crate::mesh::length(dir);
	let mut eye = [0, 1, 2].map(|i| centre[i] + dir[i] / len * dist);
	for _ in 0..40 {
		if !parts.iter().any(|p| contains(p, eye)) {
			break;
		}
		eye = [eye[0] * 1.15, eye[1] * 1.05, eye[2] * 1.15];
	}
	eye
}

/// three.js `Spherical.setFromVector3` / `Vector3.setFromSpherical` (Y up).
fn to_spherical(v: [f64; 3]) -> (f64, f64, f64) {
	let radius = crate::mesh::length(v);
	if radius == 0.0 {
		return (0.0, 0.0, 0.0);
	}
	(radius, v[0].atan2(v[2]), (v[1] / radius).clamp(-1.0, 1.0).acos())
}

fn from_spherical(radius: f64, theta: f64, phi: f64) -> [f64; 3] {
	let s = phi.sin() * radius;
	[s * theta.sin(), phi.cos() * radius, s * theta.cos()]
}

/// Build the scene environment, building the parts' meshes to measure them.
pub fn build_scene_env(parts: &[Scene3DPart]) -> SceneEnv {
	let meshes: Vec<PartMesh> = parts.iter().flat_map(build_part).collect();
	build_scene_env_with(parts, &meshes)
}

/// Like [`build_scene_env`] but reuses meshes the caller already built with
/// [`build_part`] (all pieces of all parts, any order).
pub fn build_scene_env_with(parts: &[Scene3DPart], meshes: &[PartMesh]) -> SceneEnv {
	let bounds = meshes
		.iter()
		.filter(|m| m.in_bounds)
		.filter_map(PartMesh::world_aabb)
		.reduce(|a, b| a.union(&b));
	let (center, size) = bounds.map_or(([0.0; 3], [0.0; 3]), |b| (b.center(), b.size()));
	let r = size[0].max(size[1]).max(size[2]);
	let rf = f64::from(r);

	// html(): declared bounds seeded with the unit box at the origin
	let mut decl = BoxF { x0: 0.0, x1: 1.0, y0: 0.0, y1: 1.0, z0: 0.0, z1: 1.0 };
	for p in parts {
		let b = box_of(p);
		decl.x0 = decl.x0.min(b.x0);
		decl.x1 = decl.x1.max(b.x1);
		decl.y0 = decl.y0.min(b.y0);
		decl.y1 = decl.y1.max(b.y1);
		decl.z0 = decl.z0.min(b.z0);
		decl.z1 = decl.z1.max(b.z1);
	}
	let span_y = decl.y1 - decl.y0;
	let span_xz = (decl.x1 - decl.x0).max(decl.z1 - decl.z0);
	let portrait = span_y > 1.45 * span_xz;

	// ground: under the lowest mesh, or at the declared floor when every part is
	// free
	let ground_y = if parts.iter().all(Scene3DPart::is_free) {
		decl.y0
	} else {
		bounds.map_or(0.0, |b| f64::from(b.min[1]))
	} - 0.01;

	let eye = frame_camera(parts);
	let target = [
		f64::from(center[0]),
		f64::from(center[1]) + f64::from(size[1]) * 0.03,
		f64::from(center[2]),
	];
	let (radius, theta, phi) = to_spherical([0, 1, 2].map(|i| eye[i] - target[i]));
	let preset = |theta: f64, phi: f64, target: [f64; 3]| {
		let offset = from_spherical(radius, theta, phi);
		CameraView {
			position:      [0, 1, 2].map(|i| (offset[i] + target[i]) as f32),
			target:        target.map(|c| c as f32),
			fov_y_degrees: 34.0,
		}
	};
	let centred = [target[0], f64::from(center[1]), target[2]];

	SceneEnv {
		background: hex(0x0b1220),
		fog: FogSpec { color: hex(0x0b1220), near: r * 3.4, far: r * 11.0 },
		bounds,
		center,
		size,
		r,
		ground: GroundSpec {
			mesh:           plane_geometry(9000.0, 9000.0),
			material:       ground_material(),
			placement:      Placement {
				translation:        [0.0, ground_y as f32, 0.0],
				rotation_euler_xyz: [(-PI / 2.0) as f32, 0.0, 0.0],
				scale:              [1.0; 3],
			},
			y:              ground_y as f32,
			receive_shadow: true,
		},
		hemisphere: HemisphereLightSpec {
			sky_color:    hex(0xbcd4ff),
			ground_color: hex(0x1a2230),
			intensity:    1.15,
		},
		key: DirectionalLightSpec {
			color:     hex(0xfff2d8),
			intensity: 2.4,
			position:  [(rf * 1.1) as f32, (rf * 2.2) as f32, (rf * 1.4) as f32],
			target:    [0.0; 3],
			shadow:    Some(ShadowSpec {
				map_size:    2048,
				bias:        -0.0004,
				normal_bias: 0.03,
				left:        -r * 1.3,
				right:       r * 1.3,
				top:         r * 1.3,
				bottom:      -r * 0.4,
				near:        0.5,
				far:         500.0,
			}),
		},
		rim: DirectionalLightSpec {
			color:     hex(0x7fa8ff),
			intensity: 1.1,
			position:  [-900.0, 600.0, -800.0],
			target:    [0.0; 3],
			shadow:    None,
		},
		camera: CameraSpec {
			home:             CameraView {
				position:      eye.map(|c| crate::jsnum::fx3(c) as f32),
				target:        target.map(|c| c as f32),
				fov_y_degrees: 34.0,
			},
			aerial:           preset(theta + 0.6, 0.62, centred),
			eye:              preset(theta + 0.35, (phi + 0.12).min(1.5), centred),
			near:             0.5,
			far:              40000.0,
			preview_viewport: if portrait { [720, 960] } else { [960, 600] },
		},
		tone_mapping: ToneMapping::AcesFilmic,
		shadows_enabled: true,
	}
}
