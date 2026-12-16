//! The slice of three.js `Path`/`CurvePath` that `Shape` outlines and
//! `CapsuleGeometry` need: line and arc curves, `absarc`, `closePath`, and
//! `getPoints` with its consecutive-duplicate removal (exact equality).

use std::f64::consts::TAU;

#[derive(Clone, Copy, Debug)]
pub(crate) enum Curve {
	Line([f64; 2], [f64; 2]),
	/// EllipseCurve with equal radii, counter-clockwise, no rotation.
	Arc {
		center: [f64; 2],
		radius: f64,
		start:  f64,
		end:    f64,
	},
}

impl Curve {
	fn point(&self, t: f64) -> [f64; 2] {
		match *self {
			Curve::Line(a, b) => {
				if t == 1.0 {
					b
				} else {
					[(b[0] - a[0]) * t + a[0], (b[1] - a[1]) * t + a[1]]
				}
			},
			Curve::Arc { center, radius, start, end } => {
				let mut delta = end - start;
				let same = delta.abs() < f64::EPSILON;
				while delta < 0.0 {
					delta += TAU;
				}
				while delta > TAU {
					delta -= TAU;
				}
				if delta < f64::EPSILON {
					delta = if same { 0.0 } else { TAU };
				}
				let angle = start + t * delta;
				[center[0] + radius * angle.cos(), center[1] + radius * angle.sin()]
			},
		}
	}

	fn points(&self, divisions: u32) -> Vec<[f64; 2]> {
		(0..=divisions)
			.map(|d| self.point(d as f64 / divisions as f64))
			.collect()
	}
}

#[derive(Default, Debug)]
pub(crate) struct Path {
	curves:  Vec<Curve>,
	current: [f64; 2],
}

impl Path {
	pub fn move_to(&mut self, p: [f64; 2]) {
		self.current = p;
	}

	pub fn line_to(&mut self, p: [f64; 2]) {
		self.curves.push(Curve::Line(self.current, p));
		self.current = p;
	}

	pub fn absarc(&mut self, center: [f64; 2], radius: f64, start: f64, end: f64) {
		let curve = Curve::Arc { center, radius, start, end };
		if !self.curves.is_empty() {
			let first = curve.point(0.0);
			if first != self.current {
				self.line_to(first);
			}
		}
		self.curves.push(curve);
		self.current = curve.point(1.0);
	}

	pub fn close_path(&mut self) {
		let (Some(first), Some(last)) = (self.curves.first(), self.curves.last()) else {
			return;
		};
		let start = first.point(0.0);
		let end = last.point(1.0);
		if start != end {
			self.curves.push(Curve::Line(end, start));
		}
	}

	/// `CurvePath.getPoints(divisions)`.
	pub fn get_points(&self, divisions: u32) -> Vec<[f64; 2]> {
		let mut out: Vec<[f64; 2]> = Vec::new();
		for curve in &self.curves {
			let resolution = match curve {
				Curve::Arc { .. } => divisions * 2,
				Curve::Line(..) => 1,
			};
			for p in curve.points(resolution) {
				if out.last() == Some(&p) {
					continue;
				}
				out.push(p);
			}
		}
		out
	}
}
