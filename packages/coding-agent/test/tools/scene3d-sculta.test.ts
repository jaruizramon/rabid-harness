/**
 * The GLB reader behind scene3d's `sculta` op. The fixture is real `sculta eval --scene`
 * output for `fixtures/sculta-scene.sculta` (v0.4.6): a group hierarchy, instances placed by
 * node translation and a part deduplicated onto another part's mesh through a node scale.
 */
import { describe, expect, it } from "bun:test";
import { parseScultaGlb } from "@rabid/coding-agent/tools/scene3d-sculta";

const meshes = parseScultaGlb(await Bun.file(`${import.meta.dir}/../fixtures/sculta-scene.glb`).bytes());
const byName = new Map(meshes.map(mesh => [mesh.name, mesh]));

function bounds(positions: Float32Array) {
	const lo = [Infinity, Infinity, Infinity];
	const hi = [-Infinity, -Infinity, -Infinity];
	for (let i = 0; i < positions.length; i += 3) {
		for (let k = 0; k < 3; k++) {
			lo[k] = Math.min(lo[k]!, positions[i + k]!);
			hi[k] = Math.max(hi[k]!, positions[i + k]!);
		}
	}
	return { lo, hi };
}

function expectClose(actual: number[], expected: number[]) {
	actual.forEach((value, k) => expect(value).toBeCloseTo(expected[k]!, 4));
}

describe("parseScultaGlb", () => {
	it("returns one mesh per mesh-bearing node, instances included", () => {
		expect([...byName.keys()].sort()).toEqual(["base", "post_0", "post_1", "top", "wedge", "wedge_m"]);
	});

	it("bakes a scaled node under a group into world space", () => {
		// `top` reuses base's 2x2x0.2 mesh with scale 0.5 on Y under the `frame` group
		const { lo, hi } = bounds(byName.get("top")!.positions);
		expectClose(lo, [-1, 1.1, -1]);
		expectClose(hi, [1, 1.2, 1]);
	});

	it("places instances by their node translation in the Y-up frame", () => {
		// script (x, y, z) = (-0.9, -0.9, 0.6) centre; glTF z is the script's -y
		const { lo, hi } = bounds(byName.get("post_0")!.positions);
		expectClose([(lo[0]! + hi[0]!) / 2, lo[1]!, hi[1]!, (lo[2]! + hi[2]!) / 2], [-0.9, 0.1, 1.1, 0.9]);
	});

	it("keeps unit normals that agree with the triangle winding", () => {
		for (const mesh of meshes) {
			const { positions: p, normals: n, indices } = mesh;
			for (let i = 0; i < n.length; i += 3) expect(Math.hypot(n[i]!, n[i + 1]!, n[i + 2]!)).toBeCloseTo(1, 3);
			for (let t = 0; t < indices.length; t += 3) {
				const [a, b, c] = [indices[t]! * 3, indices[t + 1]! * 3, indices[t + 2]! * 3];
				const u = [p[b]! - p[a]!, p[b + 1]! - p[a + 1]!, p[b + 2]! - p[a + 2]!];
				const v = [p[c]! - p[a]!, p[c + 1]! - p[a + 1]!, p[c + 2]! - p[a + 2]!];
				const face = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
				if (Math.hypot(face[0]!, face[1]!, face[2]!) < 1e-9) continue;
				const sum = [0, 1, 2].map(k => n[a + k]! + n[b + k]! + n[c + k]!);
				expect(face[0]! * sum[0]! + face[1]! * sum[1]! + face[2]! * sum[2]!).toBeGreaterThan(0);
			}
		}
	});

	it("returns the script's material colour as sRGB and none for an unpainted part", () => {
		expect(byName.get("wedge")!.color).toBe("#3366cc");
		expect(byName.get("base")!.color).toBeUndefined();
	});

	it("rejects bytes that are not a glTF binary", () => {
		expect(() => parseScultaGlb(new TextEncoder().encode("not a glb at all, twenty+ bytes"))).toThrow(
			"not a glTF 2.0 binary",
		);
	});
});
