//! The part of three.js `Earcut` (mapbox earcut 2.2.4) a hole-free outline
//! with fewer than 80 points exercises: linked list construction, point
//! filtering and plain ear slicing (no z-order hashing, which earcut only uses
//! above 80 points). If ear slicing stalls on a self-intersecting outline,
//! earcut's last-resort passes (cure local intersections, split) are replaced
//! by a fan over the remaining ring; the emitter only extrudes convex outlines.

#[derive(Clone, Copy)]
struct Node {
	i:    usize,
	x:    f64,
	y:    f64,
	prev: usize,
	next: usize,
}

struct Ring {
	nodes: Vec<Node>,
}

impl Ring {
	fn insert(&mut self, i: usize, x: f64, y: f64, last: Option<usize>) -> usize {
		let id = self.nodes.len();
		match last {
			None => self.nodes.push(Node { i, x, y, prev: id, next: id }),
			Some(last) => {
				let next = self.nodes[last].next;
				self.nodes.push(Node { i, x, y, prev: last, next });
				self.nodes[next].prev = id;
				self.nodes[last].next = id;
			},
		}
		id
	}

	fn remove(&mut self, p: usize) {
		let Node { prev, next, .. } = self.nodes[p];
		self.nodes[next].prev = prev;
		self.nodes[prev].next = next;
	}

	fn equals(&self, a: usize, b: usize) -> bool {
		self.nodes[a].x == self.nodes[b].x && self.nodes[a].y == self.nodes[b].y
	}

	fn area(&self, p: usize, q: usize, r: usize) -> f64 {
		let (p, q, r) = (self.nodes[p], self.nodes[q], self.nodes[r]);
		(q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y)
	}

	fn filter_points(&mut self, start: usize, end: Option<usize>) -> usize {
		let mut end = end.unwrap_or(start);
		let mut p = start;
		loop {
			let mut again = false;
			let (prev, next) = (self.nodes[p].prev, self.nodes[p].next);
			if self.equals(p, next) || self.area(prev, p, next) == 0.0 {
				self.remove(p);
				p = prev;
				end = prev;
				if p == self.nodes[p].next {
					break;
				}
				again = true;
			} else {
				p = next;
			}
			if !(again || p != end) {
				break;
			}
		}
		end
	}

	fn is_ear(&self, ear: usize) -> bool {
		let a = self.nodes[ear].prev;
		let c = self.nodes[ear].next;
		if self.area(a, ear, c) >= 0.0 {
			return false;
		}
		let (na, nb, nc) = (self.nodes[a], self.nodes[ear], self.nodes[c]);
		let x0 = na.x.min(nb.x).min(nc.x);
		let y0 = na.y.min(nb.y).min(nc.y);
		let x1 = na.x.max(nb.x).max(nc.x);
		let y1 = na.y.max(nb.y).max(nc.y);
		let mut p = nc.next;
		while p != a {
			let np = self.nodes[p];
			if np.x >= x0
				&& np.x <= x1
				&& np.y >= y0
				&& np.y <= y1
				&& point_in_triangle(na.x, na.y, nb.x, nb.y, nc.x, nc.y, np.x, np.y)
				&& self.area(np.prev, p, np.next) >= 0.0
			{
				return false;
			}
			p = np.next;
		}
		true
	}

	fn earcut_linked(&mut self, mut ear: usize, out: &mut Vec<usize>, pass: u8) {
		let mut stop = ear;
		while self.nodes[ear].prev != self.nodes[ear].next {
			let prev = self.nodes[ear].prev;
			let next = self.nodes[ear].next;
			if self.is_ear(ear) {
				out.extend([self.nodes[prev].i, self.nodes[ear].i, self.nodes[next].i]);
				self.remove(ear);
				ear = self.nodes[next].next;
				stop = ear;
				continue;
			}
			ear = next;
			if ear == stop {
				if pass == 0 {
					let start = self.filter_points(ear, None);
					self.earcut_linked(start, out, 1);
				} else {
					// fallback for outlines earcut would need its cure/split passes
					// on
					let first = ear;
					let mut p = self.nodes[first].next;
					while self.nodes[p].next != first {
						let q = self.nodes[p].next;
						out.extend([self.nodes[first].i, self.nodes[p].i, self.nodes[q].i]);
						p = q;
					}
				}
				break;
			}
		}
	}
}

#[allow(clippy::too_many_arguments)]
fn point_in_triangle(
	ax: f64,
	ay: f64,
	bx: f64,
	by: f64,
	cx: f64,
	cy: f64,
	px: f64,
	py: f64,
) -> bool {
	(cx - px) * (ay - py) >= (ax - px) * (cy - py)
		&& (ax - px) * (by - py) >= (bx - px) * (ay - py)
		&& (bx - px) * (cy - py) >= (cx - px) * (by - py)
}

/// `Earcut.triangulate(data, [])` for a single outline; returns vertex indices.
pub(crate) fn triangulate(points: &[[f64; 2]]) -> Vec<usize> {
	let mut ring = Ring { nodes: Vec::new() };
	let n = points.len();
	let mut out = Vec::new();
	if n == 0 {
		return out;
	}
	// signedArea in earcut's own convention
	let mut sum = 0.0;
	let mut j = n - 1;
	for i in 0..n {
		sum += (points[j][0] - points[i][0]) * (points[i][1] + points[j][1]);
		j = i;
	}
	let mut last = None;
	if sum > 0.0 {
		for (i, p) in points.iter().enumerate() {
			last = Some(ring.insert(i, p[0], p[1], last));
		}
	} else {
		for (i, p) in points.iter().enumerate().rev() {
			last = Some(ring.insert(i, p[0], p[1], last));
		}
	}
	let Some(mut last) = last else { return out };
	if ring.equals(last, ring.nodes[last].next) {
		ring.remove(last);
		last = ring.nodes[last].next;
	}
	if ring.nodes[last].next == ring.nodes[last].prev {
		return out;
	}
	ring.earcut_linked(last, &mut out, 0);
	out
}
