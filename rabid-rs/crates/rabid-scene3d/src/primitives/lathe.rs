use std::f64::consts::{PI, TAU};

use super::path::Path;
use crate::mesh::MeshData;

/// three.js `LatheGeometry(points, segments)`: the (x, y) profile swept about
/// +Y, full turn, smooth normals averaged from adjacent profile edges.
///
/// One deliberate difference: three.js leaves the last profile point's normal
/// unnormalised (it reuses the raw edge vector). We normalise it; the shader
/// normalises it anyway, so shading is unchanged.
pub fn lathe_geometry(points: &[[f64; 2]], segments: u32) -> MeshData {
	let mut m = MeshData::default();
	let n = points.len();
	if n < 2 || segments == 0 {
		return m;
	}
	let mut init: Vec<[f64; 2]> = Vec::with_capacity(n);
	let mut prev = [0.0, 0.0];
	let unit = |v: [f64; 2]| {
		let len = (v[0] * v[0] + v[1] * v[1]).sqrt();
		if len == 0.0 {
			v
		} else {
			[v[0] / len, v[1] / len]
		}
	};
	for j in 0..n {
		if j == 0 {
			let (dx, dy) = (points[1][0] - points[0][0], points[1][1] - points[0][1]);
			prev = [dy, -dx];
			init.push(unit(prev));
		} else if j == n - 1 {
			init.push(unit(prev));
		} else {
			let (dx, dy) = (points[j + 1][0] - points[j][0], points[j + 1][1] - points[j][1]);
			let cur = [dy, -dx];
			init.push(unit([cur[0] + prev[0], cur[1] + prev[1]]));
			prev = cur;
		}
	}
	let inverse = 1.0 / segments as f64;
	for i in 0..=segments {
		let phi = i as f64 * inverse * TAU;
		let (sin, cos) = phi.sin_cos();
		for j in 0..n {
			let p = [points[j][0] * sin, points[j][1], points[j][0] * cos];
			let nn = [init[j][0] * sin, init[j][1], init[j][0] * cos];
			m.push(p, nn, [i as f64 / segments as f64, j as f64 / (n - 1) as f64]);
		}
	}
	let n = n as u32;
	for i in 0..segments {
		for j in 0..n - 1 {
			let base = j + i * n;
			let (a, b, c, d) = (base, base + n, base + n + 1, base + 1);
			m.tri(a, b, d);
			m.tri(c, d, b);
		}
	}
	m
}

/// three.js r160 `CapsuleGeometry(radius, length, capSegments,
/// radialSegments)`: a lathe of two quarter arcs joined by a straight side.
pub fn capsule_geometry(
	radius: f64,
	length: f64,
	cap_segments: u32,
	radial_segments: u32,
) -> MeshData {
	let mut path = Path::default();
	path.absarc([0.0, -length / 2.0], radius, PI * 1.5, 0.0);
	path.absarc([0.0, length / 2.0], radius, 0.0, PI * 0.5);
	lathe_geometry(&path.get_points(cap_segments), radial_segments)
}
