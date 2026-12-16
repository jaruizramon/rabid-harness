use std::f64::consts::TAU;

use crate::mesh::{MeshData, normalize, sub};

/// three.js `TorusGeometry(radius, tube, radialSegments, tubularSegments)`:
/// ring in the XY plane around the Z axis, smooth normals.
pub fn torus_geometry(radius: f64, tube: f64, radial: u32, tubular: u32) -> MeshData {
	let mut m = MeshData::default();
	for j in 0..=radial {
		for i in 0..=tubular {
			let u = i as f64 / tubular as f64 * TAU;
			let v = j as f64 / radial as f64 * TAU;
			let p = [
				(radius + tube * v.cos()) * u.cos(),
				(radius + tube * v.cos()) * u.sin(),
				tube * v.sin(),
			];
			let center = [radius * u.cos(), radius * u.sin(), 0.0];
			let uv = [i as f64 / tubular as f64, j as f64 / radial as f64];
			m.push(p, normalize(sub(p, center)), uv);
		}
	}
	let stride = tubular + 1;
	for j in 1..=radial {
		for i in 1..=tubular {
			let a = stride * j + i - 1;
			let b = stride * (j - 1) + i - 1;
			let c = stride * (j - 1) + i;
			let d = stride * j + i;
			m.tri(a, b, d);
			m.tri(b, c, d);
		}
	}
	m
}
