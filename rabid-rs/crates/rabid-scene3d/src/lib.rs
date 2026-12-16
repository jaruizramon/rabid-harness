//! Engine-free port of how the TypeScript `scene3d` tool turns its part list
//! into three.js geometry (`packages/coding-agent/src/tools/scene3d.ts`, the
//! `html()` emitter ~4199-4720), so a native renderer can draw the same scene.
//!
//! * [`types`]: the JSON model (`Scene3DPart`, `Scene3DDetails`) and
//!   [`details_from_value`] to read a tool result.
//! * [`build_part`]: every renderable piece of a part ([`PartMesh`]: mesh,
//!   material, placement, sign texture spec).
//! * [`build_scene_env`]: ground, lights, fog, background, bounds, camera.
//! * [`part_hash`] / [`diff_parts`]: cache meshes and rebuild only what
//!   changed.
//! * [`primitives`]: the three.js r160 geometry generators, ported.
//!
//! Conventions: right-handed, Y up, units as in the tool (metres). Parts are
//! positioned by their footprint centre and **base** (`y` is the bottom).
//! Colours are **sRGB** floats 0..1 (see [`color`]). Rotations are radians
//! with three.js Euler order XYZ (= Bevy `EulerRot::XYZ`), see [`Placement`].

pub mod color;
pub mod diff;
pub mod dome;
pub mod env;
mod jsnum;
pub mod materials;
pub mod mesh;
pub mod part;
pub mod primitives;
pub mod types;
pub mod windows;

pub use color::{parse_hex_color, srgb_to_linear};
pub use diff::{PartsDiff, diff_parts, part_hash};
pub use env::{
	CameraSpec, CameraView, DirectionalLightSpec, FogSpec, GroundSpec, HemisphereLightSpec,
	SceneEnv, ShadowSpec, ToneMapping, build_scene_env, build_scene_env_with, frame_camera,
};
pub use materials::{MaterialKind, MaterialSpec};
pub use mesh::{Aabb, MeshData, Placement};
pub use part::{PartMesh, PieceRole, SignSpec, build_part};
pub use types::{
	Detail, DetailFaces, DetailTone, DomeProfile, MeshPayload, Scene3DDetails, Scene3DPart, Shape,
	WedgeHigh, details_from_value,
};
pub use windows::{BoxInstance, FaceAxis, FaceGrid, WindowGrid, recess_of, window_grid};

#[cfg(test)]
mod tests;
