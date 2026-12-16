use super::{earcut, path::Path};
use crate::mesh::{MeshData, cross, normalize, sub};

/// three.js `ExtrudeGeometry(shape, { depth, bevelEnabled: false })` for a
/// `Shape` built as `moveTo(p0); lineTo(p1..); closePath()` (one step, no
/// holes). The outline lies in XY and is extruded along +Z from 0 to `depth`.
///
/// Like three.js the result is non-indexed (sequential indices) with flat
/// per-triangle normals (`computeVertexNormals` on a non-indexed geometry),
/// lids first (bottom then top) and then the side walls, with world-UVs.
pub fn extrude_polygon(outline: &[[f64; 2]], depth: f64) -> MeshData {
	let mut m = MeshData::default();
	if outline.len() < 3 {
		return m;
	}
	let mut path = Path::default();
	path.move_to(outline[0]);
	for p in &outline[1..] {
		path.line_to(*p);
	}
	path.close_path();
	let mut vertices = path.get_points(12);
	// ShapeUtils.isClockWise: signed area < 0
	let n = vertices.len();
	let mut area = 0.0;
	let mut p = n - 1;
	for q in 0..n {
		area += vertices[p][0] * vertices[q][1] - vertices[q][0] * vertices[p][1];
		p = q;
	}
	if area * 0.5 >= 0.0 {
		vertices.reverse();
	}
	// triangulateShape's removeDupEndPts mutates the same array
	if vertices.len() > 2 && vertices.last() == vertices.first() {
		vertices.pop();
	}
	let faces: Vec<[usize; 3]> = earcut::triangulate(&vertices).as_chunks::<3>().0.to_vec();
	let vlen = vertices.len();
	let placeholder: Vec<[f64; 3]> = vertices
		.iter()
		.map(|v| [v[0], v[1], 0.0])
		.chain(vertices.iter().map(|v| [v[0], v[1], depth]))
		.collect();

	let mut tris: Vec<([usize; 3], [[f64; 2]; 3])> = Vec::new();
	let top_uv = |i: usize| [placeholder[i][0], placeholder[i][1]];
	for f in &faces {
		let t = [f[2], f[1], f[0]];
		tris.push((t, t.map(top_uv)));
	}
	for f in &faces {
		let t = [f[0] + vlen, f[1] + vlen, f[2] + vlen];
		tris.push((t, t.map(top_uv)));
	}
	for i in (0..vlen).rev() {
		let j = i;
		let k = if i == 0 { vlen - 1 } else { i - 1 };
		let (a, b, c, d) = (j, k, k + vlen, j + vlen);
		let (pa, pb, pc, pd) = (placeholder[a], placeholder[b], placeholder[c], placeholder[d]);
		let uv = if (pa[1] - pb[1]).abs() < (pa[0] - pb[0]).abs() {
			[pa, pb, pc, pd].map(|p| [p[0], 1.0 - p[2]])
		} else {
			[pa, pb, pc, pd].map(|p| [p[1], 1.0 - p[2]])
		};
		tris.push(([a, b, d], [uv[0], uv[1], uv[3]]));
		tris.push(([b, c, d], [uv[1], uv[2], uv[3]]));
	}
	for (t, uv) in tris {
		// three computes normals from the Float32 positions
		let f = |i: usize| placeholder[i].map(|c| c as f32 as f64);
		let (pa, pb, pc) = (f(t[0]), f(t[1]), f(t[2]));
		let normal = normalize(cross(sub(pc, pb), sub(pa, pb)));
		for (vi, uv) in t.iter().zip(uv) {
			let index = m.push(placeholder[*vi], normal, uv);
			m.indices.push(index);
		}
	}
	m
}
