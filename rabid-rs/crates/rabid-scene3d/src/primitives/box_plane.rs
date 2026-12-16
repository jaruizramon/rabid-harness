use crate::mesh::MeshData;

/// three.js `BoxGeometry(width, height, depth, 1, 1, 1)`: 24 vertices, flat
/// normals per face, faces in the order +X, -X, +Y, -Y, +Z, -Z.
pub fn box_geometry(width: f64, height: f64, depth: f64) -> MeshData {
	let mut m = MeshData::default();
	// buildPlane(u, v, w, udir, vdir, width, height, depth)
	build_plane(&mut m, 2, 1, 0, -1.0, -1.0, depth, height, width);
	build_plane(&mut m, 2, 1, 0, 1.0, -1.0, depth, height, -width);
	build_plane(&mut m, 0, 2, 1, 1.0, 1.0, width, depth, height);
	build_plane(&mut m, 0, 2, 1, 1.0, -1.0, width, depth, -height);
	build_plane(&mut m, 0, 1, 2, 1.0, -1.0, width, height, depth);
	build_plane(&mut m, 0, 1, 2, -1.0, -1.0, width, height, -depth);
	m
}

#[allow(clippy::too_many_arguments)]
fn build_plane(
	m: &mut MeshData,
	u: usize,
	v: usize,
	w: usize,
	udir: f64,
	vdir: f64,
	width: f64,
	height: f64,
	depth: f64,
) {
	let base = m.positions.len() as u32;
	for iy in 0..2 {
		let y = iy as f64 * height - height / 2.0;
		for ix in 0..2 {
			let x = ix as f64 * width - width / 2.0;
			let mut p = [0.0; 3];
			p[u] = x * udir;
			p[v] = y * vdir;
			p[w] = depth / 2.0;
			let mut n = [0.0; 3];
			n[w] = if depth > 0.0 { 1.0 } else { -1.0 };
			m.push(p, n, [ix as f64, 1.0 - iy as f64]);
		}
	}
	let (a, b, c, d) = (base, base + 2, base + 3, base + 1);
	m.tri(a, b, d);
	m.tri(b, c, d);
}

/// three.js `PlaneGeometry(width, height, 1, 1)`: in the XY plane, facing +Z.
pub fn plane_geometry(width: f64, height: f64) -> MeshData {
	let mut m = MeshData::default();
	for iy in 0..2 {
		let y = iy as f64 * height - height / 2.0;
		for ix in 0..2 {
			let x = ix as f64 * width - width / 2.0;
			m.push([x, -y, 0.0], [0.0, 0.0, 1.0], [ix as f64, 1.0 - iy as f64]);
		}
	}
	m.tri(0, 2, 1);
	m.tri(2, 3, 1);
	m
}
