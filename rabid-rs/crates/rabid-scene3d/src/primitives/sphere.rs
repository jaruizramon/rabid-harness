use std::f64::consts::{PI, TAU};

use crate::mesh::{MeshData, normalize};

/// three.js `SphereGeometry(radius, widthSegments, heightSegments)`, full
/// sphere, smooth normals, degenerate pole triangles skipped exactly as
/// three.js does.
pub fn sphere_geometry(radius: f64, width_segments: u32, height_segments: u32) -> MeshData {
	let mut m = MeshData::default();
	let mut grid: Vec<Vec<u32>> = Vec::new();
	for iy in 0..=height_segments {
		let v = iy as f64 / height_segments as f64;
		let u_offset = if iy == 0 {
			0.5 / width_segments as f64
		} else if iy == height_segments {
			-0.5 / width_segments as f64
		} else {
			0.0
		};
		let mut row = Vec::new();
		for ix in 0..=width_segments {
			let u = ix as f64 / width_segments as f64;
			let p = [
				-radius * (u * TAU).cos() * (v * PI).sin(),
				radius * (v * PI).cos(),
				radius * (u * TAU).sin() * (v * PI).sin(),
			];
			row.push(m.push(p, normalize(p), [u + u_offset, 1.0 - v]));
		}
		grid.push(row);
	}
	for iy in 0..height_segments as usize {
		for ix in 0..width_segments as usize {
			let a = grid[iy][ix + 1];
			let b = grid[iy][ix];
			let c = grid[iy + 1][ix];
			let d = grid[iy + 1][ix + 1];
			if iy != 0 {
				m.tri(a, b, d);
			}
			if iy != height_segments as usize - 1 {
				m.tri(b, c, d);
			}
		}
	}
	m
}
