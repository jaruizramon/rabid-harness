use std::f64::consts::TAU;

use crate::mesh::{MeshData, normalize};

/// three.js `CylinderGeometry(radiusTop, radiusBottom, height, radialSegments)`
/// with one height segment, closed ends, full sweep. Smooth side normals that
/// follow the slope; flat caps (omitted when their radius is 0).
pub fn cylinder_geometry(
	radius_top: f64,
	radius_bottom: f64,
	height: f64,
	radial: u32,
) -> MeshData {
	let mut m = MeshData::default();
	let half = height / 2.0;
	let height_segments = 1u32;
	let slope = (radius_bottom - radius_top) / height;
	let mut grid: Vec<Vec<u32>> = Vec::new();
	for y in 0..=height_segments {
		let v = y as f64 / height_segments as f64;
		let radius = v * (radius_bottom - radius_top) + radius_top;
		let mut row = Vec::new();
		for x in 0..=radial {
			let u = x as f64 / radial as f64;
			let (sin, cos) = (u * TAU).sin_cos();
			let p = [radius * sin, -v * height + half, radius * cos];
			let n = normalize([sin, slope, cos]);
			row.push(m.push(p, n, [u, 1.0 - v]));
		}
		grid.push(row);
	}
	for x in 0..radial as usize {
		for y in 0..height_segments as usize {
			let a = grid[y][x];
			let b = grid[y + 1][x];
			let c = grid[y + 1][x + 1];
			let d = grid[y][x + 1];
			if radius_top > 0.0 || y != 0 {
				m.tri(a, b, d);
			}
			if radius_bottom > 0.0 || y != height_segments as usize - 1 {
				m.tri(b, c, d);
			}
		}
	}
	if radius_top > 0.0 {
		cap(&mut m, true, radius_top, half, radial);
	}
	if radius_bottom > 0.0 {
		cap(&mut m, false, radius_bottom, half, radial);
	}
	m
}

fn cap(m: &mut MeshData, top: bool, radius: f64, half: f64, radial: u32) {
	let sign = if top { 1.0 } else { -1.0 };
	let center_start = m.positions.len() as u32;
	for _ in 1..=radial {
		m.push([0.0, half * sign, 0.0], [0.0, sign, 0.0], [0.5, 0.5]);
	}
	let center_end = m.positions.len() as u32;
	for x in 0..=radial {
		let u = x as f64 / radial as f64;
		let (sin, cos) = (u * TAU).sin_cos();
		m.push([radius * sin, half * sign, radius * cos], [0.0, sign, 0.0], [
			cos * 0.5 + 0.5,
			sin * 0.5 * sign + 0.5,
		]);
	}
	for x in 0..radial {
		let c = center_start + x;
		let i = center_end + x;
		if top {
			m.tri(i, i + 1, c);
		} else {
			m.tri(i + 1, i, c);
		}
	}
}

/// three.js `ConeGeometry(radius, height, radialSegments)` = a cylinder with a
/// zero top radius.
pub fn cone_geometry(radius: f64, height: f64, radial: u32) -> MeshData {
	cylinder_geometry(0.0, radius, height, radial)
}
