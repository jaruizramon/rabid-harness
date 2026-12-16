//! JSON data model of the scene3d tool.
//!
//! Ports `Scene3DPart` (scene3d.ts ~438-510) and `Scene3DDetails` (~512-518).
//! Field names match the TS JSON (camelCase); optional TS fields are `Option`.
//! Numbers are `f64` because the TS side is double precision and the emitter
//! rounds them with `toFixed`; meshes come out as `f32`.
//!
//! Deserialisation is tolerant: missing numbers default to 0, a missing
//! `material` to `"stone"`, and unknown enum strings map to an `Other` variant
//! that renders the way the emitter's fallback branch would.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Part shape (`Scene3DPart.shape`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
	#[default]
	Box,
	Cylinder,
	Sphere,
	Capsule,
	Cone,
	Frustum,
	Chamfered,
	Torus,
	Icosahedron,
	Sign,
	Wedge,
	Dome,
	/// Triangles from the `sculta` op, carried in [`Scene3DPart::mesh`].
	Mesh,
	/// Any other string; the emitter's `default:` branch draws it as a box.
	#[serde(other)]
	Other,
}

/// Wedge `high`: the side where the ramp is tallest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WedgeHigh {
	Front,
	Back,
	Left,
	Right,
	/// Unknown string: the emitter treats it like neither axis (span = w, turn =
	/// +pi/2).
	#[serde(other)]
	Other,
}

/// Dome revolution profile.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DomeProfile {
	Onion,
	Bell,
	Hemisphere,
	Ogee,
	Pointed,
	/// Unknown string: the emitter falls back to onion.
	#[serde(other)]
	Other,
}

/// Window grid `faces`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DetailFaces {
	Front,
	Corner,
	/// Unknown string: anything but `front` clads all four faces.
	#[serde(other)]
	Other,
}

/// Window grid `tone`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DetailTone {
	Lit,
	Dark,
	/// Unknown string: anything but `dark` is lit.
	#[serde(other)]
	Other,
}

/// `Scene3DPart.detail`: a window grid (scene3d.ts ~484-503).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
	#[serde(default)]
	pub rows:     f64,
	#[serde(default)]
	pub cols:     f64,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub window_w: Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub window_h: Option<f64>,
	/// Span of the grid on the front face; defaults to `w`.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub width:    Option<f64>,
	/// Span of the grid on the side face; defaults to `d`.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub depth:    Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub faces:    Option<DetailFaces>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub tone:     Option<DetailTone>,
	/// How far the glazing sits behind the facade; non-zero carves the wall.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub recess:   Option<f64>,
}

/// `Scene3DPart.mesh`: `sculta` triangles relative to the part's base centre
/// (`x`, `y`, `z`), Y up. Flat xyz arrays and counter-clockwise indices.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MeshPayload {
	#[serde(default)]
	pub positions: Vec<f32>,
	#[serde(default)]
	pub normals:   Vec<f32>,
	#[serde(default)]
	pub indices:   Vec<u32>,
}

fn default_material() -> String {
	"stone".to_string()
}

/// One scene part (scene3d.ts ~438-510).
///
/// Position convention: `x`/`z` are the footprint centre and **`y` is the
/// base** (the part spans `y..y+h`). `rot` is in **degrees** about X, Y, Z.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scene3DPart {
	#[serde(default)]
	pub tag:        String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub label:      Option<String>,
	#[serde(default)]
	pub shape:      Shape,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub mesh:       Option<MeshPayload>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub top_width:  Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub sides:      Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub high:       Option<WedgeHigh>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub lift:       Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub profile:    Option<DomeProfile>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub chamfer:    Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub text:       Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub text_color: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub background: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub host:       Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub free:       Option<bool>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub rot:        Option<[f64; 3]>,
	#[serde(default)]
	pub x:          f64,
	#[serde(default)]
	pub y:          f64,
	#[serde(default)]
	pub z:          f64,
	#[serde(default)]
	pub w:          f64,
	#[serde(default)]
	pub h:          f64,
	#[serde(default)]
	pub d:          f64,
	#[serde(default = "default_material")]
	pub material:   String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub color:      Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub detail:     Option<Detail>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub ground:     Option<bool>,
}

impl Scene3DPart {
	/// `part.free === true`.
	pub fn is_free(&self) -> bool {
		self.free == Some(true)
	}
}

/// The `details` object every scene3d tool call returns (scene3d.ts ~512-518).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scene3DDetails {
	#[serde(default)]
	pub parts:    Vec<Scene3DPart>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub path:     Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub cells:    Option<u32>,
	/// Views rendered when `emit` was called with preview=true.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub previews: Option<Vec<String>>,
}

/// Parse scene3d `details` out of a tool result.
///
/// Accepts either the `details` object itself (`{ parts, ... }`) or a whole
/// tool result that carries it (`{ content, details: { parts, ... } }`).
/// Tolerant: a part that fails to parse is skipped, a non-integer `cells` is
/// truncated, non-string previews are dropped. Returns `None` only when there
/// is no `parts` array at all.
pub fn details_from_value(v: &Value) -> Option<Scene3DDetails> {
	let obj = v.as_object()?;
	let details = if obj.get("parts").is_some_and(Value::is_array) {
		obj
	} else {
		obj.get("details")?.as_object()?
	};
	let parts = details
		.get("parts")?
		.as_array()?
		.iter()
		.filter_map(|p| serde_json::from_value::<Scene3DPart>(p.clone()).ok())
		.collect();
	let path = details
		.get("path")
		.and_then(Value::as_str)
		.map(str::to_string);
	let cells = details
		.get("cells")
		.and_then(Value::as_f64)
		.filter(|c| c.is_finite() && *c >= 0.0)
		.map(|c| c.min(u32::MAX as f64) as u32);
	let previews = details
		.get("previews")
		.and_then(Value::as_array)
		.map(|list| {
			list
				.iter()
				.filter_map(Value::as_str)
				.map(str::to_string)
				.collect()
		});
	Some(Scene3DDetails { parts, path, cells, previews })
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;

	fn sample() -> Value {
		json!({
			 "content": [{ "type": "text", "text": "emitted 4 parts" }],
			 "details": {
				  "parts": [
						{
							 "tag": "tower_base", "label": "base", "shape": "box",
							 "x": 0, "y": 0, "z": 0, "w": 20, "h": 6, "d": 14,
							 "material": "stone",
							 "detail": { "rows": 2, "cols": 5, "faces": "corner", "tone": "lit", "recess": 0.3 }
						},
						{
							 "tag": "tower_tier1", "shape": "frustum", "topWidth": 10, "sides": 6,
							 "x": 0, "y": 6, "z": 0, "w": 14, "h": 30, "d": 14,
							 "material": "glass", "host": "tower_base"
						},
						{
							 "tag": "tower_cap", "shape": "dome", "profile": "onion",
							 "x": 0, "y": 36, "z": 0, "w": 8, "h": 6, "d": 8, "material": "metal"
						},
						{
							 "tag": "shop_sign", "shape": "sign", "text": "CAFE",
							 "textColor": "#ffeeaa", "background": "#202020",
							 "x": 3, "y": 2, "z": 7.1, "w": 4, "h": 1, "d": 0.1,
							 "material": "accent", "color": "#c0705a", "rot": [0, 15, 0]
						},
						{ "tag": "broken", "shape": "box", "x": "not a number" },
						{
							 "tag": "ramp", "shape": "wedge", "high": "back", "lift": 0.2,
							 "x": -12, "y": 0, "z": 0, "w": 3, "h": 1, "d": 5,
							 "material": "stone", "free": true, "ground": false
						}
				  ],
				  "path": "/tmp/scene.html",
				  "cells": 12,
				  "previews": ["/tmp/a.png", 3, "/tmp/b.png"]
			 }
		})
	}

	#[test]
	fn parses_realistic_result() {
		let details = details_from_value(&sample()).expect("details");
		assert_eq!(details.parts.len(), 5, "the malformed part is skipped");
		assert_eq!(details.path.as_deref(), Some("/tmp/scene.html"));
		assert_eq!(details.cells, Some(12));
		assert_eq!(details.previews.as_deref().unwrap(), ["/tmp/a.png", "/tmp/b.png"]);
		let base = &details.parts[0];
		assert_eq!(base.shape, Shape::Box);
		let detail = base.detail.as_ref().unwrap();
		assert_eq!((detail.rows, detail.cols), (2.0, 5.0));
		assert_eq!(detail.faces, Some(DetailFaces::Corner));
		assert_eq!(detail.recess, Some(0.3));
		let tier = &details.parts[1];
		assert_eq!((tier.top_width, tier.sides), (Some(10.0), Some(6.0)));
		assert_eq!(tier.host.as_deref(), Some("tower_base"));
		assert_eq!(details.parts[2].profile, Some(DomeProfile::Onion));
		let sign = &details.parts[3];
		assert_eq!(sign.text_color.as_deref(), Some("#ffeeaa"));
		assert_eq!(sign.rot, Some([0.0, 15.0, 0.0]));
		let ramp = &details.parts[4];
		assert_eq!(ramp.high, Some(WedgeHigh::Back));
		assert!(ramp.is_free());
	}

	#[test]
	fn accepts_bare_details_and_missing_fields() {
		let v = json!({ "parts": [{ "tag": "a", "shape": "spaceship" }] });
		let details = details_from_value(&v).unwrap();
		let part = &details.parts[0];
		assert_eq!(part.shape, Shape::Other);
		assert_eq!(part.material, "stone");
		assert_eq!(part.w, 0.0);
		assert!(details.path.is_none() && details.cells.is_none() && details.previews.is_none());
		assert!(details_from_value(&json!({ "content": [] })).is_none());
		assert!(details_from_value(&json!(3)).is_none());
	}

	#[test]
	fn serialises_camel_case_without_nulls() {
		let part = Scene3DPart {
			tag: "t".into(),
			top_width: Some(2.0),
			text_color: Some("#fff".into()),
			material: "stone".into(),
			..Default::default()
		};
		let v = serde_json::to_value(&part).unwrap();
		assert_eq!(v["topWidth"], 2.0);
		assert_eq!(v["textColor"], "#fff");
		assert!(v.get("label").is_none());
		let back: Scene3DPart = serde_json::from_value(v).unwrap();
		assert_eq!(back, part);
	}
}
