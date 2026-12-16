//! Materials the emitter assigns (scene3d.ts ~4259-4268 per part, ~4597-4604
//! ground and glazing, ~4644-4650 facade frames, `materialHex` ~641-655).
//!
//! Every material is a three.js `MeshStandardMaterial` (metallic-roughness PBR,
//! the same model as Bevy's `StandardMaterial`) except the sign face, which is
//! an unlit `MeshBasicMaterial`. Colours are sRGB floats (see
//! [`crate::color`]).

use crate::color::{color_or_white, hex};

/// Which emitter material a mesh uses.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MaterialKind {
	/// `material: "stone"` and any unrecognised material string.
	Stone,
	Glass,
	Metal,
	/// `material: "accent"`: the only family that honours `part.color`.
	Accent,
	/// A part body with `material: "window"` (the shared `windowMat`).
	Window,
	/// Lit glazing panes of a window grid (`windowMat`).
	WindowLit,
	/// Dark glazing panes of a window grid (`darkGlassMat`).
	WindowDark,
	/// Facade frame pieces (piers, spandrels) of a recessed grid, per family.
	FrameStone,
	FrameGlass,
	FrameMetal,
	FrameAccent,
	FrameWindow,
	/// The 9000 x 9000 ground plane.
	Ground,
	/// The sign's text panel: unlit, double-sided, textured by the renderer.
	SignFace,
}

/// PBR parameters, three.js `MeshStandardMaterial` semantics.
#[derive(Clone, Debug, PartialEq)]
pub struct MaterialSpec {
	pub kind:               MaterialKind,
	/// sRGB, alpha last (always 1: the emitter uses no transparency).
	pub base_color:         [f32; 4],
	pub roughness:          f32,
	pub metalness:          f32,
	/// sRGB emissive colour; multiply by `emissive_intensity` (three.js
	/// semantics).
	pub emissive:           [f32; 3],
	pub emissive_intensity: f32,
	/// `MeshBasicMaterial`: no lighting.
	pub unlit:              bool,
	pub double_sided:       bool,
}

impl MaterialSpec {
	fn standard(kind: MaterialKind, color: [f32; 3], roughness: f32, metalness: f32) -> Self {
		MaterialSpec {
			kind,
			base_color: [color[0], color[1], color[2], 1.0],
			roughness,
			metalness,
			emissive: [0.0; 3],
			emissive_intensity: 1.0,
			unlit: false,
			double_sided: false,
		}
	}

	fn glowing(mut self, emissive: u32, intensity: f32) -> Self {
		self.emissive = hex(emissive);
		self.emissive_intensity = intensity;
		self
	}
}

/// The material of a part body (and of a sign's back box).
pub fn part_material(material: &str, color: Option<&str>) -> MaterialSpec {
	match material {
		"accent" => MaterialSpec::standard(
			MaterialKind::Accent,
			color_or_white(color.unwrap_or("#c0705a")),
			0.6,
			0.15,
		),
		"window" => window_lit_material(MaterialKind::Window),
		"glass" => MaterialSpec::standard(MaterialKind::Glass, hex(0x8fb6d9), 0.16, 0.65),
		"metal" => MaterialSpec::standard(MaterialKind::Metal, hex(0xc2c9d2), 0.32, 0.9),
		_ => MaterialSpec::standard(MaterialKind::Stone, hex(0xd9d5cc), 0.88, 0.02),
	}
}

/// `windowMat`: `{color:0xffd27a, emissive:0xffb347, emissiveIntensity:1.15,
/// roughness:0.4}`.
fn window_lit_material(kind: MaterialKind) -> MaterialSpec {
	MaterialSpec::standard(kind, hex(0xffd27a), 0.4, 0.0).glowing(0xffb347, 1.15)
}

/// Glazing pane material for a window grid.
pub fn pane_material(dark: bool) -> MaterialSpec {
	if dark {
		MaterialSpec::standard(MaterialKind::WindowDark, hex(0x1b2430), 0.32, 0.55)
	} else {
		window_lit_material(MaterialKind::WindowLit)
	}
}

/// `materialHex`: the diffuse colour of a family, used to tint facade frames.
pub fn material_hex(material: &str, color: Option<&str>) -> [f32; 3] {
	match material {
		"accent" => color_or_white(color.unwrap_or("#c0705a")),
		"glass" => hex(0x8fb6d9),
		"metal" => hex(0xc2c9d2),
		"window" => hex(0xffd27a),
		_ => hex(0xd9d5cc),
	}
}

/// Facade frame material: the family's `frameMats` entry (white) tinted by the
/// per-instance colour `materialHex`, which three.js multiplies in.
pub fn frame_material(material: &str, color: Option<&str>) -> MaterialSpec {
	let tint = material_hex(material, color);
	match material {
		"glass" => MaterialSpec::standard(MaterialKind::FrameGlass, tint, 0.16, 0.65),
		"metal" => MaterialSpec::standard(MaterialKind::FrameMetal, tint, 0.32, 0.9),
		"accent" => MaterialSpec::standard(MaterialKind::FrameAccent, tint, 0.6, 0.15),
		"window" => {
			MaterialSpec::standard(MaterialKind::FrameWindow, tint, 0.4, 0.0).glowing(0xffb347, 0.6)
		},
		_ => MaterialSpec::standard(MaterialKind::FrameStone, tint, 0.88, 0.02),
	}
}

/// Ground plane: `{color:0x1b2330, roughness:0.95}` (metalness default 0).
pub fn ground_material() -> MaterialSpec {
	MaterialSpec::standard(MaterialKind::Ground, hex(0x1b2330), 0.95, 0.0)
}

/// Sign face: `MeshBasicMaterial({map, side: DoubleSide})`, white times the
/// texture.
pub fn sign_face_material() -> MaterialSpec {
	MaterialSpec {
		unlit: true,
		double_sided: true,
		..MaterialSpec::standard(MaterialKind::SignFace, [1.0; 3], 1.0, 0.0)
	}
}
