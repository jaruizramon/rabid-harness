use std::f64::consts::PI;

use crate::mesh::{MeshData, normalize};

/// three.js `IcosahedronGeometry(radius, detail)` (via `PolyhedronGeometry`):
/// non-indexed (sequential indices), smooth normals for detail > 0, flat for 0,
/// uvs with the same seam corrections.
pub fn icosahedron_geometry(radius: f64, detail: u32) -> MeshData {
	let t = (1.0 + 5f64.sqrt()) / 2.0;
	#[rustfmt::skip]
    let vertices: [[f64; 3]; 12] = [
        [-1.0, t, 0.0], [1.0, t, 0.0], [-1.0, -t, 0.0], [1.0, -t, 0.0],
        [0.0, -1.0, t], [0.0, 1.0, t], [0.0, -1.0, -t], [0.0, 1.0, -t],
        [t, 0.0, -1.0], [t, 0.0, 1.0], [-t, 0.0, -1.0], [-t, 0.0, 1.0],
    ];
	#[rustfmt::skip]
    let indices: [usize; 60] = [
        0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11,
        1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
        3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9,
        4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1,
    ];
	let lerp =
		|a: [f64; 3], b: [f64; 3], alpha: f64| [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * alpha);

	// subdivide
	let mut buffer: Vec<[f64; 3]> = Vec::new();
	for face in indices.chunks(3) {
		let (a, b, c) = (vertices[face[0]], vertices[face[1]], vertices[face[2]]);
		let cols = detail as usize + 1;
		let mut v: Vec<Vec<[f64; 3]>> = Vec::new();
		for i in 0..=cols {
			let aj = lerp(a, c, i as f64 / cols as f64);
			let bj = lerp(b, c, i as f64 / cols as f64);
			let rows = cols - i;
			let mut row = Vec::new();
			for j in 0..=rows {
				if j == 0 && i == cols {
					row.push(aj);
				} else {
					row.push(lerp(aj, bj, j as f64 / rows as f64));
				}
			}
			v.push(row);
		}
		for i in 0..cols {
			for j in 0..(2 * (cols - i) - 1) {
				let k = j / 2;
				if j % 2 == 0 {
					buffer.extend([v[i][k + 1], v[i + 1][k], v[i][k]]);
				} else {
					buffer.extend([v[i][k + 1], v[i + 1][k + 1], v[i + 1][k]]);
				}
			}
		}
	}
	// applyRadius
	for p in &mut buffer {
		*p = normalize(*p).map(|c| c * radius);
	}
	// generateUVs
	let azimuth = |p: [f64; 3]| p[2].atan2(-p[0]);
	let inclination = |p: [f64; 3]| (-p[1]).atan2((p[0] * p[0] + p[2] * p[2]).sqrt());
	let mut uvs: Vec<[f64; 2]> = buffer
		.iter()
		.map(|&p| [azimuth(p) / 2.0 / PI + 0.5, 1.0 - (inclination(p) / PI + 0.5)])
		.collect();
	// correctUVs
	for (tri, uv) in buffer.chunks(3).zip(uvs.chunks_mut(3)) {
		let centroid = [0, 1, 2].map(|i| (tri[0][i] + tri[1][i] + tri[2][i]) / 3.0);
		let azi = azimuth(centroid);
		for (p, uv) in tri.iter().zip(uv.iter_mut()) {
			if azi < 0.0 && uv[0] == 1.0 {
				uv[0] -= 1.0;
			}
			if p[0] == 0.0 && p[2] == 0.0 {
				uv[0] = azi / 2.0 / PI + 0.5;
			}
		}
	}
	// correctSeam
	for uv in uvs.chunks_mut(3) {
		let xs = [uv[0][0], uv[1][0], uv[2][0]];
		let max = xs.iter().copied().fold(f64::MIN, f64::max);
		let min = xs.iter().copied().fold(f64::MAX, f64::min);
		if max > 0.9 && min < 0.1 {
			for u in uv.iter_mut() {
				if u[0] < 0.2 {
					u[0] += 1.0;
				}
			}
		}
	}
	let mut m = MeshData::default();
	for (tri, uv) in buffer.chunks(3).zip(uvs.chunks(3)) {
		let flat = if detail == 0 {
			let f = |p: [f64; 3]| p.map(|c| c as f32 as f64);
			let (a, b, c) = (f(tri[0]), f(tri[1]), f(tri[2]));
			Some(normalize(crate::mesh::cross(crate::mesh::sub(c, b), crate::mesh::sub(a, b))))
		} else {
			None
		};
		for (p, t) in tri.iter().zip(uv) {
			let n = flat.unwrap_or_else(|| normalize(p.map(|c| c as f32 as f64)));
			let i = m.push(*p, n, *t);
			m.indices.push(i);
		}
	}
	m
}
