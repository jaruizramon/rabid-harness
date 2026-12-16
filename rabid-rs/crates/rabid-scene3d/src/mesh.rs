//! Mesh buffers, placements and the small amount of linear algebra they need.

/// An indexed triangle list. Front faces wind counter-clockwise (three.js and
/// Bevy convention), positions are in the part's local space unless the
/// owning [`crate::PartMesh`] says otherwise.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MeshData {
	pub positions: Vec<[f32; 3]>,
	pub normals:   Vec<[f32; 3]>,
	pub uvs:       Vec<[f32; 2]>,
	pub indices:   Vec<u32>,
}

/// Axis-aligned bounding box.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Aabb {
	pub min: [f32; 3],
	pub max: [f32; 3],
}

impl Aabb {
	pub fn size(&self) -> [f32; 3] {
		[0, 1, 2].map(|i| self.max[i] - self.min[i])
	}

	pub fn center(&self) -> [f32; 3] {
		[0, 1, 2].map(|i| (self.max[i] + self.min[i]) * 0.5)
	}

	pub fn union(&self, other: &Aabb) -> Aabb {
		Aabb {
			min: [0, 1, 2].map(|i| self.min[i].min(other.min[i])),
			max: [0, 1, 2].map(|i| self.max[i].max(other.max[i])),
		}
	}
}

impl MeshData {
	pub fn vertex_count(&self) -> usize {
		self.positions.len()
	}

	pub fn triangle_count(&self) -> usize {
		self.indices.len() / 3
	}

	pub fn is_empty(&self) -> bool {
		self.indices.is_empty()
	}

	/// Local-space bounds of the vertices (three.js `computeBoundingBox`).
	pub fn aabb(&self) -> Option<Aabb> {
		let first = *self.positions.first()?;
		let mut b = Aabb { min: first, max: first };
		for p in &self.positions {
			for i in 0..3 {
				b.min[i] = b.min[i].min(p[i]);
				b.max[i] = b.max[i].max(p[i]);
			}
		}
		Some(b)
	}

	pub(crate) fn push(&mut self, p: [f64; 3], n: [f64; 3], uv: [f64; 2]) -> u32 {
		let index = self.positions.len() as u32;
		self.positions.push(p.map(|v| v as f32));
		self.normals.push(n.map(|v| v as f32));
		self.uvs.push(uv.map(|v| v as f32));
		index
	}

	pub(crate) fn tri(&mut self, a: u32, b: u32, c: u32) {
		self.indices.extend_from_slice(&[a, b, c]);
	}

	/// Append another mesh, re-basing its indices.
	pub fn append(&mut self, other: &MeshData) {
		let base = self.positions.len() as u32;
		self.positions.extend_from_slice(&other.positions);
		self.normals.extend_from_slice(&other.normals);
		self.uvs.extend_from_slice(&other.uvs);
		self.indices.extend(other.indices.iter().map(|i| i + base));
	}

	/// three.js `BufferGeometry.applyMatrix4` for a rotation + translation:
	/// positions are transformed, normals rotated and re-normalised.
	pub(crate) fn apply_rotation_translation(&mut self, r: &Mat3, t: [f64; 3]) {
		for p in &mut self.positions {
			let v = r.mul_vec(p.map(f64::from));
			*p = [v[0] + t[0], v[1] + t[1], v[2] + t[2]].map(|c| c as f32);
		}
		for n in &mut self.normals {
			*n = normalize(r.mul_vec(n.map(f64::from))).map(|c| c as f32);
		}
	}

	/// Scale and translate positions (normals untouched: only valid for
	/// axis-aligned geometry such as a box, whose normals stay axis-aligned).
	pub(crate) fn scaled_translated(&self, s: [f64; 3], t: [f64; 3]) -> MeshData {
		let mut out = self.clone();
		for p in &mut out.positions {
			*p = [0, 1, 2].map(|i| (f64::from(p[i]) * s[i] + t[i]) as f32);
		}
		out
	}
}

/// How a mesh sits in the world: `T * R * S`, the same composition as three.js
/// `Object3D` and Bevy `Transform`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placement {
	pub translation:        [f32; 3],
	/// Radians, three.js Euler order `'XYZ'`: the matrix is `Rx * Ry * Rz`
	/// (so Z is applied to a vector first). Equivalent to Bevy
	/// `Quat::from_euler(EulerRot::XYZ, x, y, z)`; see
	/// [`Placement::rotation_quat`].
	pub rotation_euler_xyz: [f32; 3],
	pub scale:              [f32; 3],
}

impl Default for Placement {
	fn default() -> Self {
		Self::IDENTITY
	}
}

impl Placement {
	pub const IDENTITY: Placement = Placement {
		translation:        [0.0; 3],
		rotation_euler_xyz: [0.0; 3],
		scale:              [1.0; 3],
	};

	/// Rotation as a quaternion `[x, y, z, w]` (three.js
	/// `Quaternion.setFromEuler`, order XYZ).
	pub fn rotation_quat(&self) -> [f32; 4] {
		let [x, y, z] = self.rotation_euler_xyz.map(|a| f64::from(a) * 0.5);
		let (s1, c1) = x.sin_cos();
		let (s2, c2) = y.sin_cos();
		let (s3, c3) = z.sin_cos();
		[
			s1 * c2 * c3 + c1 * s2 * s3,
			c1 * s2 * c3 - s1 * c2 * s3,
			c1 * c2 * s3 + s1 * s2 * c3,
			c1 * c2 * c3 - s1 * s2 * s3,
		]
		.map(|v| v as f32)
	}

	/// Transform a local point to world space.
	pub fn transform_point(&self, p: [f32; 3]) -> [f32; 3] {
		self.transform_point_f64(p.map(f64::from)).map(|v| v as f32)
	}

	pub(crate) fn transform_point_f64(&self, p: [f64; 3]) -> [f64; 3] {
		let s = self.scale.map(f64::from);
		let r = Mat3::from_euler_xyz(self.rotation_euler_xyz.map(f64::from));
		let v = r.mul_vec([p[0] * s[0], p[1] * s[1], p[2] * s[2]]);
		let t = self.translation.map(f64::from);
		[v[0] + t[0], v[1] + t[1], v[2] + t[2]]
	}

	/// World bounds of a local box: the eight corners transformed and re-boxed
	/// (three.js `Box3.applyMatrix4`, which `Box3.expandByObject` uses).
	pub fn transform_aabb(&self, b: &Aabb) -> Aabb {
		let mut out: Option<Aabb> = None;
		for corner in 0..8 {
			let p = [
				if corner & 1 == 0 { b.min[0] } else { b.max[0] },
				if corner & 2 == 0 { b.min[1] } else { b.max[1] },
				if corner & 4 == 0 { b.min[2] } else { b.max[2] },
			];
			let w = self.transform_point(p);
			let pb = Aabb { min: w, max: w };
			out = Some(out.map_or(pb, |o| o.union(&pb)));
		}
		out.unwrap_or(*b)
	}
}

/// Row-major 3x3 matrix.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Mat3(pub [[f64; 3]; 3]);

impl Mat3 {
	/// three.js `Matrix4.makeRotationFromEuler`, order XYZ.
	pub fn from_euler_xyz([x, y, z]: [f64; 3]) -> Mat3 {
		let (b, a) = x.sin_cos();
		let (d, c) = y.sin_cos();
		let (f, e) = z.sin_cos();
		let (ae, af, be, bf) = (a * e, a * f, b * e, b * f);
		Mat3([[c * e, -c * f, d], [af + be * d, ae - bf * d, -b * c], [
			bf - ae * d,
			be + af * d,
			a * c,
		]])
	}

	/// three.js `Matrix4.makeRotationX`.
	pub fn rotation_x(theta: f64) -> Mat3 {
		let (s, c) = theta.sin_cos();
		Mat3([[1.0, 0.0, 0.0], [0.0, c, -s], [0.0, s, c]])
	}

	/// three.js `Matrix4.makeRotationY`.
	pub fn rotation_y(theta: f64) -> Mat3 {
		let (s, c) = theta.sin_cos();
		Mat3([[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]])
	}

	pub fn identity() -> Mat3 {
		Mat3([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
	}

	pub fn mul_vec(&self, v: [f64; 3]) -> [f64; 3] {
		self
			.0
			.map(|row| row[0] * v[0] + row[1] * v[1] + row[2] * v[2])
	}
}

pub(crate) fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
	[a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

pub(crate) fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
	[a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

pub(crate) fn length(v: [f64; 3]) -> f64 {
	(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt()
}

/// three.js `Vector3.normalize`: a zero vector stays zero.
pub(crate) fn normalize(v: [f64; 3]) -> [f64; 3] {
	let len = length(v);
	if len == 0.0 { v } else { v.map(|c| c / len) }
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn euler_matrix_matches_quaternion() {
		let p = Placement {
			translation:        [1.0, 2.0, 3.0],
			rotation_euler_xyz: [0.3, -0.7, 1.1],
			scale:              [1.0; 3],
		};
		let [qx, qy, qz, qw] = p.rotation_quat().map(f64::from);
		// rotate (1,0,0) with the quaternion and compare to the matrix
		let v = [1.0, 0.5, -2.0];
		let u = [qx, qy, qz];
		let t = cross(u, v).map(|c| c * 2.0);
		let c2 = cross(u, t);
		let rq = [0, 1, 2].map(|i| v[i] + qw * t[i] + c2[i]);
		let rm = Mat3::from_euler_xyz([0.3, -0.7, 1.1]).mul_vec(v);
		for i in 0..3 {
			assert!((rq[i] - rm[i]).abs() < 1e-6, "{rq:?} vs {rm:?}");
		}
	}
}
