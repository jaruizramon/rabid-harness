//! Window grids (`detail`) and recessed facades: scene3d.ts ~4281-4287
//! (recess) and ~4425-4533 (panes and frames).
//!
//! The page draws every pane and frame piece as an instance of a unit box,
//! positioned and scaled by values rounded with `toFixed(3)`. Grids ignore the
//! part's `rot` and shape (a rotated or round part still gets an axis-aligned
//! grid sized from its w/h/d), exactly as the emitter does.

use crate::{
	jsnum::{fx3, js_round},
	materials::{MaterialSpec, frame_material, pane_material},
	types::{DetailFaces, DetailTone, Scene3DPart, Shape},
};

/// One instanced unit box: world-space centre and size.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoxInstance {
	pub center: [f32; 3],
	pub size:   [f32; 3],
}

/// Which wall a face of the grid sits on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FaceAxis {
	/// A wall facing +Z or -Z (spans the part's width).
	Z,
	/// A wall facing +X or -X (spans the part's depth).
	X,
}

/// One clad face of the building.
#[derive(Clone, Debug, PartialEq)]
pub struct FaceGrid {
	pub axis:    FaceAxis,
	/// +1 or -1: which side of the part along `axis`.
	pub sign:    f32,
	/// Columns on this face.
	pub columns: u32,
	/// Panes on this face, row-major from the bottom.
	pub panes:   Vec<BoxInstance>,
	/// Frame pieces on this face (empty unless the wall is recessed).
	pub frames:  Vec<BoxInstance>,
}

/// The full window grid of a part.
#[derive(Clone, Debug, PartialEq)]
pub struct WindowGrid {
	pub rows:           u32,
	pub faces:          Vec<FaceGrid>,
	pub pane_material:  MaterialSpec,
	pub frame_material: MaterialSpec,
}

impl WindowGrid {
	pub fn panes(&self) -> impl Iterator<Item = &BoxInstance> {
		self.faces.iter().flat_map(|f| f.panes.iter())
	}

	pub fn frames(&self) -> impl Iterator<Item = &BoxInstance> {
		self.faces.iter().flat_map(|f| f.frames.iter())
	}
}

/// The recess the emitter applies: only a non-rotated box with `detail.recess`
/// set is carved, clamped to 30% of its smaller footprint side.
pub fn recess_of(part: &Scene3DPart) -> f64 {
	match &part.detail {
		Some(detail) if part.shape == Shape::Box && part.rot.is_none() => detail
			.recess
			.map_or(0.0, |r| r.min(part.w.min(part.d) * 0.3)),
		_ => 0.0,
	}
}

/// Count of iterations of a JS `for (let i = 0; i < n; i++)` with a float
/// bound.
fn js_count(n: f64) -> u32 {
	if n.is_finite() && n > 0.0 {
		n.ceil() as u32
	} else {
		0
	}
}

/// Lay out the window grid of a part, or `None` when it has no `detail`.
pub fn window_grid(part: &Scene3DPart) -> Option<WindowGrid> {
	let detail = part.detail.as_ref()?;
	let recess = recess_of(part);
	let rows = detail.rows;
	let cols = detail.cols;
	let margin = part.h * 0.05;
	let usable_h = (part.h - margin * 2.0).max(0.4);
	let pitch_y = usable_h / rows;
	let win_h = detail
		.window_h
		.unwrap_or(pitch_y * 0.55)
		.min(pitch_y * 0.86);
	let front_span = detail.width.unwrap_or(part.w);
	let side_span = detail.depth.unwrap_or(part.d);
	let front_pitch = front_span / cols;
	let side_cols = js_round(side_span / front_pitch).max(1.0);
	let plate = (part.w.min(part.d) * 0.002).clamp(0.03, 0.08);

	let mut specs = vec![(FaceAxis::Z, 1.0, front_span, cols)];
	if detail.faces != Some(DetailFaces::Front) {
		specs.push((FaceAxis::X, 1.0, side_span, side_cols));
		specs.push((FaceAxis::Z, -1.0, front_span, cols));
		specs.push((FaceAxis::X, -1.0, side_span, side_cols));
	}

	let instance = |c: [f64; 3], s: [f64; 3]| BoxInstance {
		center: c.map(|v| fx3(v) as f32),
		size:   s.map(|v| fx3(v) as f32),
	};

	let mut faces = Vec::new();
	for (axis, sign, span, count) in specs {
		let pitch_x = span / count;
		let win_w = detail
			.window_w
			.unwrap_or(pitch_x * 0.52)
			.min(pitch_x * 0.86);
		let half = if axis == FaceAxis::Z {
			part.d / 2.0
		} else {
			part.w / 2.0
		};
		let pane_offset = half - recess + if recess > 0.0 { 0.02 } else { 0.004 } - plate / 2.0;
		let mut frames = Vec::new();
		let mut push_frame = |along: f64, bottom: f64, height: f64, span: f64, depth: f64| {
			if span <= 0.01 || height <= 0.01 {
				return;
			}
			let centre = half - depth / 2.0;
			frames.push(match axis {
				FaceAxis::Z => {
					instance([part.x + along, bottom + height / 2.0, part.z + sign * centre], [
						span, height, depth,
					])
				},
				FaceAxis::X => {
					instance([part.x + sign * centre, bottom + height / 2.0, part.z + along], [
						depth, height, span,
					])
				},
			});
		};
		let n = js_count(count);
		if recess > 0.0 {
			let gap_x = pitch_x - win_w;
			let gap_y = pitch_y - win_h;
			// `k <= face.count`: the bound is compared as a float
			let mut k = 0u32;
			while (k as f64) <= count {
				let last = (k as f64) == count;
				let width = if k == 0 || last { gap_x / 2.0 } else { gap_x };
				let along = if k == 0 {
					-span / 2.0 + gap_x / 4.0
				} else if last {
					span / 2.0 - gap_x / 4.0
				} else {
					-span / 2.0 + k as f64 * pitch_x
				};
				push_frame(along, part.y, part.h, width, recess);
				k += 1;
			}
			let band_width = span - gap_x;
			let edge_band = margin + gap_y / 2.0;
			push_frame(0.0, part.y, edge_band, band_width, recess);
			let mut k = 1u32;
			while (k as f64) < rows {
				push_frame(
					0.0,
					part.y + margin + k as f64 * pitch_y - gap_y / 2.0,
					gap_y,
					band_width,
					recess,
				);
				k += 1;
			}
			push_frame(0.0, part.y + part.h - edge_band, edge_band, band_width, recess);
		}
		let mut panes = Vec::new();
		for row in 0..js_count(rows) {
			for col in 0..n {
				let along = -span / 2.0 + col as f64 * pitch_x + pitch_x / 2.0;
				let y = part.y + margin + row as f64 * pitch_y + pitch_y / 2.0;
				panes.push(match axis {
					FaceAxis::Z => {
						instance([part.x + along, y, part.z + sign * pane_offset], [win_w, win_h, plate])
					},
					FaceAxis::X => {
						instance([part.x + sign * pane_offset, y, part.z + along], [plate, win_h, win_w])
					},
				});
			}
		}
		faces.push(FaceGrid { axis, sign: sign as f32, columns: n, panes, frames });
	}
	Some(WindowGrid {
		rows: js_count(rows),
		faces,
		pane_material: pane_material(detail.tone == Some(DetailTone::Dark)),
		frame_material: frame_material(&part.material, part.color.as_deref()),
	})
}
