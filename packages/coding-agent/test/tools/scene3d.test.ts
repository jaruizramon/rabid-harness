/** `scene3d`: the tool owns every derived dimension, so stacking and pitch are exact. */
import { describe, expect, it } from "bun:test";
import { Scene3DTool } from "@rabid/coding-agent/tools/scene3d";
import type { ToolSession } from "@rabid/coding-agent/sdk";

function makeTool() {
	// State is keyed by session, so one object stands in for a whole agent session.
	return new Scene3DTool({} as ToolSession);
}

async function run(tool: Scene3DTool, params: Record<string, unknown>) {
	const result = await tool.execute("call-1", params as never);
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
	return { text, isError: result.isError === true, details: result.details };
}

describe("scene3d", () => {
	it("stacks tiers contiguously and reaches the requested height", async () => {
		const tool = makeTool();
		const massing = await run(tool, {
			op: "massing",
			tiers: 5,
			baseWidth: 200,
			taper: 0.8,
			totalHeight: 1000,
		});
		expect(massing.isError).toBe(false);

		const parts = massing.details?.parts ?? [];
		expect(parts).toHaveLength(5);
		expect(parts[0]?.y).toBe(0);
		for (let index = 1; index < parts.length; index++) {
			const below = parts[index - 1]!;
			const above = parts[index]!;
			expect(above.y).toBeCloseTo(below.y + below.h, 6);
			// taper is applied to width, so the silhouette narrows by construction
			expect(above.w).toBeLessThan(below.w);
		}
		const last = parts.at(-1);
		expect((last?.y ?? 0) + (last?.h ?? 0)).toBeCloseTo(1000, 6);
	});

	it("refuses a second massing and reports the offending state", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 4, baseWidth: 120, taper: 0.85, totalHeight: 600 });
		const again = await run(tool, { op: "massing", tiers: 4, baseWidth: 120, taper: 0.85, totalHeight: 600 });
		expect(again.isError).toBe(true);
		expect(again.text).toContain("already built");
	});

	it("rejects windows on a part that does not exist", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 3, baseWidth: 100, taper: 0.8, totalHeight: 400 });
		const bad = await run(tool, { op: "windows", on: "penthouse", rows: 4, cols: 6 });
		expect(bad.isError).toBe(true);
		expect(bad.text).toContain("tier1"); // names what does exist
	});

	it("attaches a window grid and reports the computed pitch", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 3, baseWidth: 200, taper: 0.8, totalHeight: 900 });
		const res = await run(tool, { op: "windows", on: "tier1", rows: 10, cols: 8 });
		expect(res.isError).toBe(false);

		const host = res.details?.parts.find(part => part.tag === "tier1");
		expect(host?.detail).toMatchObject({ rows: 10, cols: 8, faces: "corner" });
		// 200 / 8 columns, and the reported pitch matches the geometry
		expect(res.text).toContain("25.00");
	});

	it("sizes a cornice beyond its host and a mast exactly on its top face", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 3, baseWidth: 200, taper: 0.8, totalHeight: 800 });
		const cornice = await run(tool, { op: "cornice", on: "tier3", height: 8, overhang: 1 });
		expect(cornice.isError).toBe(false);
		const tooBig = await run(tool, { op: "cornice", on: "tier3", height: 8, overhang: 10 });
		expect(tooBig.isError).toBe(true);
		expect(tooBig.text).toContain("overhang");

		const mast = await run(tool, { op: "mast", on: "tier3", height: 150, width: 6 });
		expect(mast.isError).toBe(false);
		const parts = mast.details?.parts ?? [];
		const host = parts.find(part => part.tag === "tier3");
		const throne = parts.find(part => part.tag === "mast_tier3");
		if (!host || !throne) throw new Error("mast or host missing from the scratchpad");
		expect(throne.y).toBeCloseTo(host.y + host.h, 6);

		const ledge = parts.find(part => part.tag === "cornice_tier3");
		expect(ledge?.w).toBeCloseTo(host.w + 2, 6);
	});

	it("refuses a door on an elevated part", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 3, baseWidth: 200, taper: 0.8, totalHeight: 800 });
		const bad = await run(tool, { op: "door", on: "tier2" });
		expect(bad.isError).toBe(true);
		expect(bad.text).toContain("ground");
	});

	it("writes a renderable html file on emit", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 3, baseWidth: 200, taper: 0.8, totalHeight: 900 });
		await run(tool, { op: "windows", on: "tier1", rows: 6, cols: 5 });
		await run(tool, { op: "mast", on: "tier3", height: 100, width: 5 });

		const path = `/tmp/scene3d-test-${process.pid}.html`;
		const res = await run(tool, { op: "emit", path });
		expect(res.isError).toBe(false);
		expect(res.details?.path).toBe(path);

		const written = await Bun.file(path).text();
		expect(written).toContain("THREE.Scene");
		// three solid parts and no per-pane meshes: the 6x5 grid on all four facades
		// is 6 rows x (5 front + 3 side + 5 back + 3 side) = 96 instances
		expect(written.match(/add\(new THREE\.BoxGeometry/g)).toHaveLength(3);
		expect(written).toContain("new THREE.InstancedMesh");
		const panes = JSON.parse(/const litWindows = (\[.*?\]);/s.exec(written)![1]!) as number[][];
		expect(panes).toHaveLength(6 * (5 + 3 + 5 + 3));
		expect(written.match(/add\(new THREE\.CylinderGeometry/g)).toHaveLength(1);
		await Bun.write(path, "");
	});

	it("emits the geometry each shape promises", async () => {
		const tool = makeTool();
		// every part rests on the ground so the emit-time float gate is satisfied
		await run(tool, { op: "part", tag: "head", shape: "sphere", x: -4, y: 0, z: 0, w: 1, h: 1.1, d: 0.9 });
		await run(tool, { op: "part", tag: "arm", shape: "capsule", x: -1, y: 0, z: 0, w: 0.4, h: 2, d: 0.4 });
		await run(tool, { op: "part", tag: "nose", shape: "cone", x: 2, y: 0, z: 0, w: 0.25, h: 0.3, d: 0.25 });
		await run(tool, {
			op: "part",
			tag: "torso",
			shape: "frustum",
			topWidth: 1.6,
			x: 5,
			y: 0,
			z: 0,
			w: 2,
			h: 1.6,
			d: 1,
		});

		const path = `/tmp/scene3d-shapes-${process.pid}.html`;
		const res = await run(tool, { op: "emit", path });
		expect(res.isError).toBe(false);
		const html = await Bun.file(path).text();
		expect(html).toContain("THREE.SphereGeometry");
		expect(html).toContain("THREE.CapsuleGeometry");
		expect(html).toContain("THREE.ConeGeometry");
		// frustum is a 4-sided cylinder rotated onto its diagonal
		expect(html).toContain("THREE.CylinderGeometry");
		expect(html).toContain("0.7854");
		await Bun.write(path, "");
	});

	it("keeps a short capsule at its declared height", async () => {
		const tool = makeTool();
		// w wider than h is the distal-phalanx case: the full-width cap pair used to
		// make the mesh taller than the bone it stood for
		const part = await run(tool, {
			op: "part",
			tag: "tip",
			shape: "capsule",
			x: 0,
			y: 0,
			z: 0,
			w: 1,
			h: 0.4,
			d: 1,
		});
		expect(part.isError).toBe(false);

		const path = `/tmp/scene3d-capsule-${process.pid}.html`;
		const res = await run(tool, { op: "emit", path });
		expect(res.isError).toBe(false);
		const html = await Bun.file(path).text();
		const line = html.split("\n").find(candidate => candidate.includes("THREE.CapsuleGeometry"));
		if (line === undefined) throw new Error("capsule geometry is missing from the emitted scene");
		const shape = /CapsuleGeometry\(([\d.]+),([\d.]+),/.exec(line);
		const scale = /\[([\d.]+),([\d.]+),([\d.]+)\],/.exec(line);
		if (!shape || !scale) throw new Error(`unexpected capsule emission: ${line}`);
		const radius = Number(shape[1]);
		const body = Number(shape[2]);
		const sx = Number(scale[1]);
		const sy = Number(scale[2]);
		const sz = Number(scale[3]);
		// body + two hemispherical caps is the capsule's height before scaling
		expect((2 * radius + body) * sy).toBeCloseTo(0.4, 6);
		// the cross-section still fills the declared w x d
		expect(2 * radius * sx).toBeCloseTo(1, 6);
		expect(2 * radius * sz).toBeCloseTo(1, 6);
		await Bun.write(path, "");
	});

	it("keeps a cutaway building open by default", async () => {
		const tool = makeTool();
		const res = await run(tool, {
			op: "building",
			w: 6,
			d: 6,
			storeys: 1,
			storeyHeight: 3.2,
			cutaway: true,
		});
		const parts = res.details?.parts ?? [];
		expect(parts.some(part => part.tag.startsWith("b_part_x"))).toBe(false);
		expect(parts.some(part => part.tag.startsWith("b_part_z"))).toBe(false);
		expect(parts.some(part => part.tag.startsWith("b_door_"))).toBe(false);
	});

	it("grooms the floor and reports a blocked path, then clears it with a carve", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "floor", label: "floor", w: 20, h: 0.2, d: 10, y: 0 });
		await run(tool, { op: "part", tag: "spawn_a", label: "spawn", w: 1, h: 0.1, d: 1, x: -6, y: 0.2 });
		await run(tool, { op: "part", tag: "spawn_b", label: "spawn", w: 1, h: 0.1, d: 1, x: 6, y: 0.2 });
		await run(tool, { op: "part", tag: "divider", label: "wall", w: 1, h: 3, d: 10, x: 0, y: 0.2 });

		const blocked = await run(tool, { op: "groom", from: "spawn_a", to: "spawn_b" });
		expect(blocked.text).toContain("BLOCKED");

		const emit = await run(tool, { op: "emit", path: "/tmp/scene3d-groom-blocked.html" });
		expect(emit.isError).toBe(true);
		expect(emit.text).toContain("groom found a blocked path");

		await run(tool, { op: "carve", on: "divider", side: "right", width: 1.5, height: 2.1, bottom: 0 });
		const open = await run(tool, { op: "groom", from: "spawn_a", to: "spawn_b" });
		expect(open.text).toContain("navigable");
	});

	it("flags a floor that extends past the walls", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "floor", label: "floor", w: 30, h: 0.2, d: 30, y: 0 });
		for (const [tag, x, z, w, d] of [
			["wall_n", 0, -5, 10, 1],
			["wall_s", 0, 5, 10, 1],
			["wall_w", -5, 0, 1, 10],
			["wall_e", 5, 0, 1, 10],
		] as const) {
			await run(tool, { op: "part", tag, label: "wall", w, h: 2, d, x, z, y: 0.2 });
		}
		const res = await run(tool, { op: "validate" });
		expect(res.text).toContain("floor-apron");
	});

	it("rolls back a rejected part batch", async () => {
		const tool = makeTool();
		const res = await run(tool, {
			op: "part",
			parts: [
				{ tag: "good", w: 1, h: 1, d: 1, y: 0 },
				{ tag: "bad", w: -1, h: 1, d: 1, y: 0 },
			],
		});
		expect(res.isError).toBe(true);
		const view = await run(tool, { op: "view" });
		expect(view.text).toContain("scratchpad is empty");
	});

	it("builds torus, icosahedron and sign shapes", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "ring", shape: "torus", w: 2, h: 0.3, d: 0.3, y: 0, material: "metal" });
		await run(tool, { op: "part", tag: "rock", shape: "icosahedron", w: 1, y: 0, material: "stone" });
		await run(tool, {
			op: "part",
			tag: "block",
			shape: "chamfered",
			w: 1,
			h: 1,
			d: 1,
			chamfer: 0.1,
			y: 0,
			material: "stone",
		});
		await run(tool, {
			op: "part",
			tag: "banner",
			shape: "sign",
			w: 2.5,
			h: 0.8,
			d: 0.05,
			y: 0,
			text: "Asmon Gold",
			textColor: "#ffd27a",
			background: "#111111",
		});
		const res = await run(tool, { op: "emit", path: "/tmp/scene3d-shapes-test.html" });
		expect(res.isError).toBe(false);
		const source = await Bun.file("/tmp/scene3d-shapes-test.html").text();
		expect(source).toContain("THREE.TorusGeometry");
		expect(source).toContain("THREE.IcosahedronGeometry");
		expect(source).toContain("THREE.CanvasTexture");
		expect(source).toContain("Asmon Gold");
	});

	it("warns when emit overwrites a scene with a different part count", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "a", w: 1, h: 1, d: 1, y: 0 });
		await run(tool, { op: "emit", path: "/tmp/scene3d-overwrite-test.html" });
		await run(tool, { op: "part", tag: "b", w: 1, h: 1, d: 1, x: 2, y: 0 });
		const second = await run(tool, { op: "emit", path: "/tmp/scene3d-overwrite-test.html" });
		expect(second.text).toContain("previously held 1 parts");
	});

	it("rejects a dimension below the render floor", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "part", tag: "thin", w: 1, h: 0.01, d: 1, y: 0 });
		expect(res.isError).toBe(true);
		expect(res.text).toContain("at least 0.02");
	});

	it("uses a colour with stone as an accent", async () => {
		const tool = makeTool();
		const res = await run(tool, {
			op: "part",
			tag: "painted",
			w: 2,
			h: 1,
			d: 1,
			y: 0,
			material: "stone",
			color: "#c4a882",
		});
		const part = res.details?.parts.find(candidate => candidate.tag === "painted");
		expect(part?.material).toBe("accent");
		expect(part?.color).toBe("#c4a882");
	});

	it("defaults a cylinder's depth to its diameter", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "part", tag: "drum", shape: "cylinder", w: 2, h: 3, y: 0 });
		expect(res.isError).toBe(false);
		expect(res.details?.parts.find(part => part.tag === "drum")?.d).toBe(2);
	});

	it("rejects a frustum whose top face is not a taper", async () => {
		const tool = makeTool();
		const bad = await run(tool, { op: "part", tag: "weird", shape: "frustum", topWidth: 40, w: 2, h: 3, d: 2 });
		expect(bad.isError).toBe(true);
		expect(bad.text).toContain("topWidth");
	});

	it("stacks a part on a host and refuses to emit floating parts", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "torso", shape: "frustum", x: 0, y: 0, z: 0, w: 1.2, h: 1.6, d: 0.7 });
		const stacked = await run(tool, {
			op: "part",
			tag: "head",
			shape: "sphere",
			on: "torso",
			w: 0.9,
			h: 0.9,
			d: 0.9,
		});
		expect(stacked.isError).toBe(false);
		const head = stacked.details?.parts.find(part => part.tag === "head");
		expect(head?.y).toBeCloseTo(1.6, 6);

		await run(tool, { op: "part", tag: "hand", shape: "capsule", x: 4, y: 3, z: 0, w: 0.4, h: 0.6, d: 0.4 });
		const bad = await run(tool, { op: "emit", path: "/tmp/should-not-exist.html" });
		expect(bad.isError).toBe(true);
		expect(bad.text).toContain("attached to nothing");
		expect(bad.text).toContain("free: true");
	});

	it("emits a free element that touches nothing alongside a grounded part", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "house", x: 0, y: 0, z: 0, w: 4, h: 3, d: 4 });
		const drone = await run(tool, {
			op: "part",
			tag: "drone",
			free: true,
			shape: "sphere",
			x: 20,
			y: 12,
			z: 5,
			w: 1,
		});
		expect(drone.isError).toBe(false);
		expect(drone.text).toContain("free");
		expect((await run(tool, { op: "validate" })).text).not.toContain("unparented");

		const path = `/tmp/scene3d-free-${process.pid}.html`;
		const emitted = await run(tool, { op: "emit", path });
		expect(emitted.isError).toBe(false);
		await Bun.write(path, "");
	});

	it("rejects free combined with on, and still refuses a raised part that is neither", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "base", x: 0, y: 0, z: 0, w: 2, h: 1, d: 2 });
		const both = await run(tool, { op: "part", tag: "cap", free: true, on: "base", w: 1, h: 1, d: 1 });
		expect(both.isError).toBe(true);
		expect(both.text).toContain("Pick one");
		expect(both.details?.parts.some(part => part.tag === "cap")).toBe(false);

		await run(tool, { op: "part", tag: "loose", x: 9, y: 5, z: 0, w: 1, h: 1, d: 1 });
		const emitted = await run(tool, { op: "emit", path: "/tmp/should-not-exist-free.html" });
		expect(emitted.isError).toBe(true);
		expect(emitted.text).toContain("loose");
	});

	it("takes free per entry in a batch and on curve pieces, and a scene of only free elements validates and emits", async () => {
		const tool = makeTool();
		const batch = await run(tool, {
			op: "part",
			parts: [
				{ tag: "cloud_a", free: true, shape: "sphere", x: 0, y: 30, z: 0, w: 6 },
				{ tag: "cloud_b", free: true, shape: "sphere", x: 12, y: 34, z: 3, w: 4 },
			],
		});
		expect(batch.isError).toBe(false);
		const arc = await run(tool, { op: "curve", tag: "ring", free: true, radius: 10, y: 20, segments: 6, h: 0.2 });
		expect(arc.isError).toBe(false);
		expect(arc.details?.parts.filter(part => part.tag.startsWith("ring_") && part.free === true)).toHaveLength(6);
		const check = await run(tool, { op: "validate" });
		expect(check.text).not.toContain("unparented");
		expect(check.text).not.toContain("no-ground");

		const path = `/tmp/scene3d-free-only-${process.pid}.html`;
		const emitted = await run(tool, { op: "emit", path });
		expect(emitted.isError).toBe(false);
		await Bun.write(path, "");
	});

	it("rejects a free part hovering just above a surface and rolls the batch back", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "floor", x: 0, y: 0, z: 0, w: 5, h: 0.12, d: 4 });
		const floating = await run(tool, {
			op: "part",
			parts: [
				{ tag: "rug", free: true, x: 0, y: 0.12, z: 0, w: 2, h: 0.02, d: 1.5 },
				{ tag: "pot", free: true, x: 2, y: 0.34, z: 1, w: 0.3, h: 0.3, d: 0.3 },
			],
		});
		expect(floating.isError).toBe(true);
		expect(floating.text).toContain('pot: 0.22 above floor (top y=0.12); use on:"floor"');
		expect(floating.text).not.toContain("rug:");
		expect(floating.details?.parts.map(part => part.tag)).toEqual(["floor"]);

		const resting = await run(tool, { op: "part", tag: "pot", on: "floor", x: 2, z: 1, w: 0.3, h: 0.3, d: 0.3 });
		expect(resting.isError).toBe(false);
		expect(resting.details?.parts.find(part => part.tag === "pot")?.y).toBeCloseTo(0.12, 6);
		// a free element well clear of any surface is still an independent element
		const drone = await run(tool, { op: "part", tag: "drone", free: true, x: 0, y: 3, z: 0, w: 0.4, h: 0.2, d: 0.4 });
		expect(drone.isError).toBe(false);
	});

	it("flags furniture floating in a room, running off the floor, or passing through another object", async () => {
		const tool = makeTool();
		const shell = await run(tool, { op: "building", w: 5, d: 4, storeys: 1, storeyHeight: 3, cutaway: true });
		expect(shell.text).toContain('top y=0.50; stand furniture with on:"b_slab_1"');
		await run(tool, {
			op: "part",
			parts: [
				{ tag: "stand", on: "b_slab_1", x: 2, z: 0, w: 1.6, h: 0.5, d: 0.45 },
				{ tag: "screen", free: true, x: 2, y: 1.6, z: 0, w: 1.2, h: 0.7, d: 0.05 },
				{ tag: "sofa", on: "b_slab_1", x: -0.5, z: 0.8, w: 2, h: 0.8, d: 0.9 },
				{ tag: "table", on: "b_slab_1", x: -0.5, z: 0.2, w: 1.2, h: 0.45, d: 0.6 },
			],
		});
		const res = await run(tool, { op: "validate" });
		expect(res.text).toMatch(/hanging: [^\n]*\(screen\)/);
		expect(res.text).toMatch(/overhang: [^\n]*stand 0\.31 past b_slab_1/);
		expect(res.text).toMatch(/intersect: [^\n]*sofa\/table/);
	});

	it("keeps a cutaway's parapets on the walls it keeps", async () => {
		const tool = makeTool();
		const built = await run(tool, { op: "building", w: 5, d: 4, storeys: 1, storeyHeight: 3, cutaway: true });
		const parts = built.details?.parts ?? [];
		const walls = parts.filter(part => part.tag.startsWith("b_wall_"));
		const parapets = parts.filter(part => part.tag.startsWith("b_parapet"));
		expect(parapets.length).toBeGreaterThan(0);
		for (const parapet of parapets) {
			const overWall = walls.some(
				wall =>
					Math.abs(wall.x - parapet.x) < (wall.w + parapet.w) / 2 &&
					Math.abs(wall.z - parapet.z) < (wall.d + parapet.d) / 2,
			);
			expect(overWall, parapet.tag).toBe(true);
		}
	});

	it("mounts a limb on a side of its host instead of on top", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "torso", x: 0, y: 0, z: 0, w: 2, h: 3, d: 1 });
		const arm = await run(tool, {
			op: "part",
			tag: "arm",
			shape: "capsule",
			on: "torso",
			mount: "left",
			at: 0.85,
			w: 0.4,
			h: 2,
			d: 0.4,
		});
		expect(arm.isError).toBe(false);
		const part = arm.details?.parts.find(p => p.tag === "arm");
		// outside the host on -X, at 85% of the torso height, not above its top face
		expect(part?.x).toBeCloseTo(-1.2, 6);
		expect(part?.y).toBeCloseTo(3 * 0.85 - 1, 6);

		const face = await run(tool, {
			op: "part",
			tag: "nose",
			shape: "cone",
			on: "torso",
			mount: "front",
			at: 0.8,
			w: 0.3,
			h: 0.3,
			d: 0.3,
		});
		const nose = face.details?.parts.find(p => p.tag === "nose");
		expect(nose?.z).toBeCloseTo(0.65, 6);
	});

	it("rings copies around a round host instead of hand-computed coordinates", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "body", shape: "cylinder", w: 0.6, h: 1, y: 0.2 });
		const res = await run(tool, {
			op: "part",
			tag: "fin",
			shape: "box",
			on: "body",
			radial: 4,
			at: 0.1,
			align: "bottom",
			w: 0.28,
			h: 0.45,
			d: 0.14,
		});
		expect(res.isError).toBe(false);
		const fins = (res.details?.parts ?? []).filter(part => part.tag.startsWith("fin_"));
		expect(fins.map(part => part.tag)).toEqual(["fin_1", "fin_2", "fin_3", "fin_4"]);
		// flush on the shaft: host radius + half the fin's depth, sunk 0.01 into it
		const ring = 0.3 + 0.07 - 0.01;
		expect(fins[0]?.x).toBeCloseTo(0, 6);
		expect(fins[0]?.z).toBeCloseTo(ring, 6);
		expect(fins[1]?.x).toBeCloseTo(ring, 6);
		expect(fins[1]?.z).toBeCloseTo(0, 6);
		expect(fins[3]?.x).toBeCloseTo(-ring, 6);
		// the copy turns to face outward, so its depth d is the radial thickness
		expect(fins[1]?.rot?.[1]).toBeCloseTo(90, 6);
		expect(fins[0]?.y).toBeCloseTo(0.3, 6);
		expect(fins[0]?.host).toBe("body");
	});

	it("refuses a radial ring it cannot derive", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "wall", x: 0, y: 0, z: 0, w: 2, h: 2, d: 0.4 });
		await run(tool, { op: "part", tag: "shaft", shape: "cylinder", w: 1, h: 2, y: 0 });

		const noHost = await run(tool, {
			op: "part",
			tag: "bolt",
			shape: "box",
			radial: 6,
			w: 0.1,
			h: 0.1,
			d: 0.1,
			y: 1,
		});
		expect(noHost.isError).toBe(true);
		expect(noHost.text).toContain('on: "<host>"');

		const count = await run(tool, {
			op: "part",
			tag: "bolt",
			shape: "box",
			radial: 1,
			on: "shaft",
			w: 0.1,
			h: 0.1,
			d: 0.1,
		});
		expect(count.isError).toBe(true);
		expect(count.text).toContain("2-64");

		const boxHost = await run(tool, {
			op: "part",
			tag: "bolt",
			shape: "box",
			radial: 6,
			on: "wall",
			w: 0.1,
			h: 0.1,
			d: 0.1,
		});
		expect(boxHost.isError).toBe(true);
		expect(boxHost.text).toContain("round host");

		const explicit = await run(tool, {
			op: "part",
			tag: "bolt",
			shape: "box",
			radial: 3,
			on: "shaft",
			x: 0.4,
			w: 0.1,
			h: 0.1,
			d: 0.1,
		});
		expect(explicit.isError).toBe(true);
		expect(explicit.text).toContain("derives x and z");
	});

	it("names the parts a validate warning is about", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "left_wall", x: -0.5, y: 0, z: 0, w: 1, h: 1, d: 1 });
		await run(tool, { op: "part", tag: "right_wall", x: -0.2, y: 0, z: 0, w: 0.4, h: 1, d: 1 });
		const emitted = await run(tool, { op: "emit", path: "/tmp/scene3d-validate-names.html" });
		expect(emitted.isError).toBe(false);
		expect(emitted.text).toContain("[left_wall/right_wall @x=0.00");
	});

	it("builds a whole figure in one call, bilaterally and attached", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "figure", height: 8 });
		expect(res.isError).toBe(false);

		const parts = res.details?.parts ?? [];
		expect(parts.length).toBeGreaterThan(40);

		// spans the requested height from the ground
		const top = Math.max(...parts.map(part => part.y + part.h));
		expect(top).toBeGreaterThan(7.5);
		expect(top).toBeLessThan(9);

		// bilateral symmetry: every left limb has a right twin
		const tags = new Set(parts.map(part => part.tag));
		const lefts = [...tags].filter(tag => tag.endsWith("_l"));
		expect(lefts.length).toBeGreaterThan(3);
		for (const tag of lefts) expect(tags.has(`${tag.slice(0, -2)}_r`)).toBe(true);

		// the attachment gate accepts it: nothing floats unparented
		const emitted = await run(tool, { op: "emit", path: "/tmp/scene3d-figure-test.html" });
		expect(emitted.isError).toBe(false);
		const html = await Bun.file("/tmp/scene3d-figure-test.html").text();
		expect(html).toContain("THREE.CapsuleGeometry");
		expect(html).toContain("THREE.SphereGeometry");
		expect(html).toContain("const labelData =");
		expect(html).toContain('"finger"');
		expect(html).toContain("scene3d-labels");
		await Bun.write("/tmp/scene3d-figure-test.html", "");
	});

	it("gives the figure graduated fingers and a two-segment thumb", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "figure", height: 8 });
		expect(res.isError).toBe(false);

		const parts = res.details?.parts ?? [];
		const part = (tag: string) => parts.find(candidate => candidate.tag === tag);
		const finger = (fingerIndex: number, phalanx: number) => part(`figure_finger_l${fingerIndex}_${phalanx}`);
		const length = (fingerIndex: number) =>
			[0, 1, 2].reduce((sum, phalanx) => sum + (finger(fingerIndex, phalanx)?.h ?? 0), 0);

		// index, middle, ring, little — the middle is longest, the little shortest
		expect(length(1)).toBeGreaterThan(length(2));
		expect(length(2)).toBeGreaterThan(length(0));
		expect(length(0)).toBeGreaterThan(length(3));
		// the proximal phalanx is the longest, the distal the shortest
		for (let f = 0; f < 4; f++) {
			expect(finger(f, 0)!.h).toBeGreaterThan(finger(f, 1)!.h);
			expect(finger(f, 1)!.h).toBeGreaterThan(finger(f, 2)!.h);
		}
		// the tips form the same arc: middle lowest, then ring, index, little
		const tip = (fingerIndex: number) => finger(fingerIndex, 2)!.y;
		expect(tip(1)).toBeLessThan(tip(2));
		expect(tip(2)).toBeLessThan(tip(0));
		expect(tip(0)).toBeLessThan(tip(3));

		const thumb = parts.filter(candidate => candidate.tag.startsWith("figure_thumb_l"));
		expect(thumb).toHaveLength(2);
		const thumbLength = thumb.reduce((sum, candidate) => sum + candidate.h, 0);
		expect(thumbLength).toBeCloseTo(length(1) * 0.72, 1);
		// the thumb tip descends past the knuckle but stays above the index tip
		expect(thumb[1]!.y).toBeLessThan(part("figure_palm_l")!.y);
		expect(thumb[1]!.y).toBeGreaterThan(tip(0));
	});

	it("recolours a clothed figure and adds no garment parts", async () => {
		const plain = await run(makeTool(), { op: "figure", height: 8 });
		const dressed = await run(makeTool(), {
			op: "figure",
			height: 8,
			skin: "#c98d68",
			top: "#b03a2e",
			trousers: "#33465f",
			shoes: "#20242b",
		});
		expect(dressed.isError).toBe(false);

		const parts = dressed.details?.parts ?? [];
		// clothing is a colour on the body, never a second solid
		expect(parts).toHaveLength(plain.details?.parts.length ?? 0);
		const color = (tag: string) => parts.find(candidate => candidate.tag === tag)?.color;
		expect(color("figure_chest")).toBe("#b03a2e");
		expect(color("figure_shoulders")).toBe("#b03a2e");
		expect(color("figure_upperarm_l")).toBe("#b03a2e");
		expect(color("figure_forearm_l")).toBe("#c98d68");
		expect(color("figure_pelvis")).toBe("#33465f");
		expect(color("figure_thigh_l")).toBe("#33465f");
		expect(color("figure_knee_l")).toBe("#33465f");
		expect(color("figure_shin_l")).toBe("#33465f");
		expect(color("figure_foot_l")).toBe("#20242b");
		expect(color("figure_head")).toBe("#c98d68");
		expect(color("figure_palm_l")).toBe("#c98d68");

		const longSleeves = await run(makeTool(), {
			op: "figure",
			height: 8,
			top: "#b03a2e",
			sleeves: "long",
		});
		expect(longSleeves.details?.parts.find(candidate => candidate.tag === "figure_forearm_l")?.color).toBe("#b03a2e");
	});

	it("labels generated parts and filters by label", async () => {
		const tool = makeTool();
		const figure = await run(tool, { op: "figure", height: 8 });
		const parts = figure.details?.parts ?? [];
		expect(parts.find(part => part.tag === "figure_palm_l")?.label).toBe("palm");
		expect(parts.find(part => part.tag === "figure_finger_l0_0")?.label).toBe("finger");
		expect(parts.find(part => part.tag === "figure_thumb_l_0")?.label).toBe("thumb");

		const view = await run(tool, { op: "view", label: "finger" });
		expect(view.text).toContain('label "finger"');
		expect(view.text).toContain("figure_finger_l0_0");
	});

	it("gives the palm thenar and hypothenar pads in skin", async () => {
		const res = await run(makeTool(), {
			op: "figure",
			height: 8,
			skin: "#c98d68",
			top: "#b03a2e",
			trousers: "#33465f",
		});
		expect(res.isError).toBe(false);
		const parts = res.details?.parts ?? [];
		for (const side of ["l", "r"]) {
			const thenar = parts.find(part => part.tag === `figure_thenar_${side}`);
			const hypothenar = parts.find(part => part.tag === `figure_hypothenar_${side}`);
			expect(thenar?.shape).toBe("sphere");
			expect(hypothenar?.shape).toBe("sphere");
			// pads are body volume, not a sleeve: clothing must not recolour them
			expect(thenar?.color).toBe("#c98d68");
			expect(hypothenar?.color).toBe("#c98d68");
			expect(thenar?.label).toBe("thenar");
			expect(hypothenar?.label).toBe("hypothenar");
		}
	});

	it("sizes the middle-finger phalanges 50/30/20 of the finger", async () => {
		const res = await run(makeTool(), { op: "figure", height: 8 });
		expect(res.isError).toBe(false);
		const parts = res.details?.parts ?? [];
		const phalanx = (index: number) => parts.find(part => part.tag === `figure_finger_l1_${index}`)?.h;
		const [proximal, middle, distal] = [phalanx(0), phalanx(1), phalanx(2)];
		if (proximal === undefined || middle === undefined || distal === undefined) {
			throw new Error("middle finger phalanges are missing");
		}
		const length = proximal + middle + distal;
		expect(proximal).toBeCloseTo(length * 0.5, 6);
		expect(middle).toBeCloseTo(length * 0.3, 6);
		expect(distal).toBeCloseTo(length * 0.2, 6);
		// the middle finger is 0.45 head units long at height 8
		expect(length).toBeCloseTo(0.45, 6);
	});

	it("labels the parts of a placed figure group", async () => {
		const res = await run(makeTool(), { op: "figure", tag: "crowd_a", x: 12, z: -8, height: 8 });
		expect(res.isError).toBe(false);
		const parts = res.details?.parts ?? [];
		expect(parts.find(part => part.tag === "crowd_a_figure_palm_l")?.label).toBe("palm");
		expect(parts.find(part => part.tag === "crowd_a_figure_finger_l0_0")?.label).toBe("finger");
		expect(parts.find(part => part.tag === "crowd_a_figure_thumb_l_0")?.label).toBe("thumb");
		expect(parts.find(part => part.tag === "crowd_a_figure_thenar_l")?.label).toBe("thenar");
	});

	it("labels doors and window grids, and labels an explicit part", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 2, baseWidth: 20, totalHeight: 40 });
		await run(tool, { op: "windows", on: "tier1", rows: 2, cols: 3 });
		const door = await run(tool, { op: "door", on: "tier1" });
		expect(door.details?.parts.find(part => part.tag === "door_tier1")?.label).toBe("door");

		const window = await run(tool, { op: "view", label: "window" });
		expect(window.text).toContain("tier1");
		const frame = await run(tool, { op: "view", label: "frame" });
		expect(frame.text).toContain("tier1");
		const doorView = await run(tool, { op: "view", label: "door" });
		expect(doorView.text).toContain("door_tier1");

		const explicit = await run(tool, {
			op: "part",
			tag: "shop_window",
			label: "window",
			w: 1,
			h: 1,
			d: 0.1,
			y: 0,
		});
		expect(explicit.text).toContain("[window]");
		expect(explicit.details?.parts.find(part => part.tag === "shop_window")?.label).toBe("window");
	});

	it("flags a roof slab over a cutaway and puts the camera outside the building", async () => {
		const tool = makeTool();
		// exterior shell with the front removed
		await run(tool, { op: "part", tag: "back", x: 0, y: 0, z: -5, w: 14, h: 3.2, d: 0.25 });
		await run(tool, { op: "part", tag: "left", x: -7, y: 0, z: 0, w: 0.25, h: 3.2, d: 10 });
		await run(tool, { op: "part", tag: "right", x: 7, y: 0, z: 0, w: 0.25, h: 3.2, d: 10 });
		const clean = await run(tool, { op: "validate" });
		expect(clean.isError).toBe(false);
		expect(clean.text).toContain("no structural problems");

		// now drop a full-footprint ceiling on top: the interior becomes invisible
		await run(tool, { op: "part", tag: "ceiling", x: 0, y: 3.2, z: 0, w: 14, h: 0.15, d: 10 });
		const dirty = await run(tool, { op: "validate" });
		expect(dirty.text).toContain("occluder");
		expect(dirty.text).toContain("ceiling");
	});

	it("reports geometry below the ground plane", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "footing", x: 0, y: -1, z: 0, w: 2, h: 2, d: 2 });
		const res = await run(tool, { op: "validate" });
		expect(res.text).toContain("below-ground");
	});

	it("keeps the emitted eye outside a building that would swallow it", async () => {
		const tool = makeTool();
		// a big hollow-ish block set: the naive eye lands inside the shell
		await run(tool, { op: "part", tag: "shell", x: 0, y: 0, z: 0, w: 40, h: 20, d: 40 });
		await run(tool, { op: "part", tag: "roof", on: "shell", w: 44, h: 1, d: 44 });
		const path = `/tmp/scene3d-frame-${process.pid}.html`;
		const res = await run(tool, { op: "emit", path });
		expect(res.isError).toBe(false);
		const html = await Bun.file(path).text();
		const m = /camera\.position\.set\(([-\d.]+), ([-\d.]+), ([-\d.]+)\)/.exec(html);
		expect(m).not.toBeNull();
		const eye = [Number(m![1]), Number(m![2]), Number(m![3])] as const;
		// outside the 40x20x40 shell on at least one axis
		expect(Math.abs(eye[0]) > 20 || eye[1] < 0 || eye[1] > 21 || Math.abs(eye[2]) > 20).toBe(true);
		await Bun.write(path, "");
	});

	it("flags a stair that arrives under a solid slab", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "slab", x: 0, y: 3, z: 0, w: 10, h: 0.2, d: 10 });
		await run(tool, { op: "part", tag: "stair_1", x: 4, y: 0, z: 0, w: 1, h: 3, d: 0.3 });
		const blocked = await run(tool, { op: "validate" });
		expect(blocked.text).toContain("stair-blocked");
	});

	it("accepts a building whose upper slab has a stairwell", async () => {
		const tool = makeTool();
		const built = await run(tool, {
			op: "building",
			w: 12,
			d: 8,
			storeys: 2,
			storeyHeight: 2.8,
			cutaway: true,
		});
		expect(built.isError).toBe(false);
		const res = await run(tool, { op: "validate" });
		expect(res.text).toContain("no structural problems");
	});

	it("refuses to emit a scene whose stair is blocked by a slab", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "slab", x: 0, y: 3, z: 0, w: 10, h: 0.2, d: 10 });
		await run(tool, { op: "part", tag: "stair_1", x: 4, y: 0, z: 0, w: 1, h: 3, d: 0.3 });
		const res = await run(tool, { op: "emit", path: "/tmp/blocked.html" });
		expect(res.isError).toBe(true);
		expect(res.text).toContain("stair-blocked");
	});

	it("rejects a height that contradicts the storeys", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "building", w: 8, d: 12, storeys: 3, height: 3 });
		expect(res.isError).toBe(true);
		expect(res.text).toContain("contradicts");
	});

	it("builds a gable roof from two rotated slabs meeting at a ridge", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "building", w: 11, d: 8, storeys: 2, roof: "gable" });
		expect(res.isError).toBe(false);
		const parts = res.details?.parts ?? [];
		const slopes = parts.filter(part => part.tag.startsWith("b_gable_"));
		expect(slopes).toHaveLength(2);
		expect(slopes.every(slope => slope.rot && Math.abs(slope.rot[0]) > 10)).toBe(true);
		// the two slopes tilt in opposite directions and share the ridge line at z = 0
		expect(Math.sign(slopes[0]!.rot![0])).toBe(-Math.sign(slopes[1]!.rot![0]));
	});

	it("honours the facade detail budget", async () => {
		const levels = { none: 0, openings: 0, relief: 0 } as Record<string, number>;
		for (const detail of ["none", "openings", "relief"] as const) {
			const tool = makeTool();
			const res = await run(tool, { op: "building", w: 11, d: 8, storeys: 2, detail });
			levels[detail] = (res.details?.parts ?? []).length;
		}
		expect(levels.openings).toBeGreaterThan(levels.none!);
		expect(levels.relief).toBeGreaterThan(levels.openings!);
	});

	it("builds an art deco tower: three tiers, windows on each, roof access, exterior only", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 3, baseWidth: 120, taper: 0.78, totalHeight: 300 });
		for (const tier of ["tier1", "tier2", "tier3"] as const) {
			const res = await run(tool, { op: "windows", on: tier, rows: 5, cols: 6 });
			expect(res.isError).toBe(false);
		}
		await run(tool, { op: "cornice", on: "tier3", height: 6, overhang: 1, material: "metal" });
		// roof access: a bulkhead on the top tier with a door at its base
		await run(tool, {
			op: "part",
			tag: "penthouse",
			on: "tier3",
			shape: "box",
			w: 26,
			h: 18,
			d: 18,
			material: "stone",
		});
		await run(tool, {
			op: "part",
			tag: "penthouse_door",
			on: "penthouse",
			mount: "front",
			at: 0,
			align: "bottom",
			shape: "box",
			w: 5,
			h: 12,
			d: 1,
			material: "accent",
		});
		await run(tool, {
			op: "part",
			tag: "mast",
			on: "penthouse",
			shape: "cylinder",
			w: 4,
			h: 40,
			d: 4,
			material: "metal",
		});

		const view = await run(tool, { op: "view" });
		const parts = view.details?.parts ?? [];
		const tiers = parts.filter(part => part.tag.startsWith("tier")).sort((a, b) => a.y - b.y);
		expect(tiers).toHaveLength(3);
		// three setbacks: each tier narrower than the one below
		for (let i = 1; i < tiers.length; i++) expect(tiers[i]!.w).toBeLessThan(tiers[i - 1]!.w);
		// every tier has a lit window band
		expect(tiers.every(tier => tier.detail && tier.detail.rows * tier.detail.cols >= 12)).toBe(true);

		const top = tiers[2]!;
		const penthouse = parts.find(part => part.tag === "penthouse")!;
		expect(penthouse.y).toBeCloseTo(top.y + top.h, 6);
		// the access door sits on the bulkhead's base, not buried in the roof
		const door = parts.find(part => part.tag === "penthouse_door")!;
		expect(door.y).toBeCloseTo(penthouse.y, 6);
		const mast = parts.find(part => part.tag === "mast")!;
		expect(mast.y).toBeCloseTo(penthouse.y + penthouse.h, 6);

		const check = await run(tool, { op: "validate" });
		expect(check.text).toContain("no structural problems");

		const path = `/tmp/artdeco-${process.pid}.html`;
		const emitted = await run(tool, { op: "emit", path });
		expect(emitted.isError).toBe(false);
		const html = await Bun.file(path).text();
		// exterior only: no cutaway was requested, so the page is a closed tower, and the
		// three window grids are instanced rather than one mesh per pane
		expect(html).toContain("THREE.CylinderGeometry");
		const panes = JSON.parse(/const litWindows = (\[.*?\]);/s.exec(html)![1]!) as number[][];
		expect(panes.length).toBeGreaterThan(90);
		expect(html.match(/add\(new THREE\.BoxGeometry/g)?.length ?? 0).toBeLessThan(10);
		await Bun.write(path, "");
	});

	it("places a figure group", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "figure", tag: "crowd_a", x: 12, z: -8, height: 8 });
		expect(res.isError).toBe(false);
		const parts = res.details?.parts ?? [];
		expect(parts.length).toBeGreaterThan(10);
		expect(parts.every(part => part.tag.startsWith("crowd_a_"))).toBe(true);
		expect(parts.find(part => part.tag === "crowd_a_figure_head")?.x).toBeCloseTo(12, 6);
	});

	it("clears the scratchpad on reset", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 3, baseWidth: 100, taper: 0.8, totalHeight: 400 });
		const cleared = await run(tool, { op: "reset" });
		expect(cleared.details?.parts).toHaveLength(0);
	});

	it("keeps explicit x/z when a part attaches to the ground", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "ground", x: 0, y: 0, z: 0, w: 200, h: 0.2, d: 200 });
		const res = await run(tool, {
			op: "part",
			tag: "brownstone",
			on: "ground",
			x: 15,
			y: 0,
			z: -30,
			w: 6,
			h: 10,
			d: 12,
		});
		expect(res.isError).toBe(false);
		const part = res.details?.parts.find(p => p.tag === "brownstone");
		expect(part?.x).toBe(15);
		expect(part?.z).toBe(-30);
		// the reply exposes the placement instead of only the y value
		expect(res.text).toContain("at x=15.0");
		expect(res.text).toContain("y 0.00..10.0");
	});

	it("auto-places an attached part whose explicit coordinates miss the host", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "ground", x: 0, y: 0, z: 0, w: 100, h: 0.2, d: 100 });
		const res = await run(tool, { op: "part", tag: "canopy", on: "ground", y: 5, w: 3, h: 2, d: 3 });
		expect(res.isError).toBe(false);
		expect(res.text).toContain("auto-placed on ground");
	});

	it("defaults the dimensions a round shape does not distinguish", async () => {
		const tool = makeTool();
		const sphere = await run(tool, { op: "part", tag: "head", shape: "sphere", x: 0, y: 0, z: 0, w: 0.6 });
		expect(sphere.isError).toBe(false);
		const capsule = await run(tool, {
			op: "part",
			tag: "arm",
			shape: "capsule",
			x: 2,
			y: 0,
			z: 0,
			w: 0.3,
			h: 2,
		});
		expect(capsule.isError).toBe(false);
		const parts = capsule.details?.parts ?? [];
		expect(parts.find(p => p.tag === "head")?.d).toBeCloseTo(0.6, 6);
		expect(parts.find(p => p.tag === "arm")?.d).toBeCloseTo(0.3, 6);
	});

	it("treats a slab within the ground tolerance as grounded", async () => {
		const tool = makeTool();
		const sidewalk = await run(tool, {
			op: "part",
			tag: "sidewalk",
			x: 10,
			y: 0.18,
			z: 0,
			w: 4,
			h: 0.08,
			d: 94,
		});
		expect(sidewalk.isError).toBe(false);
		const check = await run(tool, { op: "validate" });
		expect(check.text).not.toContain("unparented");
		const emitted = await run(tool, { op: "emit", path: `/tmp/ground-${process.pid}.html` });
		expect(emitted.isError).toBe(false);
	});

	it("places multiple buildings in one scene", async () => {
		const tool = makeTool();
		const a = await run(tool, { op: "building", tag: "brown_a", x: 15, z: -15, w: 6, d: 12, storeys: 2 });
		expect(a.isError).toBe(false);
		const b = await run(tool, { op: "building", tag: "brown_b", x: -15, z: 20, w: 6, d: 12, storeys: 2 });
		expect(b.isError).toBe(false);
		const parts = b.details?.parts ?? [];
		expect(parts.every(part => part.tag.startsWith("brown_a_") || part.tag.startsWith("brown_b_"))).toBe(true);
		expect(parts.find(part => part.tag === "brown_a_b_foundation")?.x).toBeCloseTo(15, 6);
		expect(parts.find(part => part.tag === "brown_b_b_foundation")?.x).toBeCloseTo(-15, 6);
		const emitted = await run(tool, { op: "emit", path: `/tmp/city-${process.pid}.html` });
		expect(emitted.isError).toBe(false);
	});

	it("places multiple massing groups and remaps their tier tags", async () => {
		const tool = makeTool();
		const a = await run(tool, {
			op: "massing",
			tag: "tower_a",
			x: 10,
			z: -10,
			tiers: 2,
			baseWidth: 100,
			totalHeight: 300,
		});
		expect(a.isError).toBe(false);
		const b = await run(tool, {
			op: "massing",
			tag: "tower_b",
			x: -40,
			z: 30,
			tiers: 2,
			baseWidth: 80,
			totalHeight: 240,
		});
		expect(b.isError).toBe(false);
		const parts = b.details?.parts ?? [];
		const tier = parts.find(part => part.tag === "tower_a_tier1");
		expect(tier?.x).toBeCloseTo(10, 6);
		expect(tier?.z).toBeCloseTo(-10, 6);
		expect(parts.find(part => part.tag === "tower_b_tier1")?.x).toBeCloseTo(-40, 6);
	});

	it("batches several parts in one call", async () => {
		const tool = makeTool();
		const res = await run(tool, {
			op: "part",
			parts: [
				{ tag: "lamp_a", x: 1, y: 0, z: 0, w: 0.3, h: 5, d: 0.3 },
				{ tag: "lamp_b", x: 2, y: 0, z: 0, w: 0.3, h: 5, d: 0.3 },
				{ tag: "lamp_c", x: 3, y: 0, z: 0, w: 0.3, h: 5, d: 0.3 },
			],
		});
		expect(res.isError).toBe(false);
		expect(res.details?.parts).toHaveLength(3);
		expect(res.text.match(/lamp_/g)).toHaveLength(3);
	});

	it("rotates a part about Y", async () => {
		const tool = makeTool();
		const res = await run(tool, {
			op: "part",
			tag: "panel",
			x: 0,
			y: 0,
			z: 0,
			w: 2,
			h: 1,
			d: 0.2,
			rotY: 90,
		});
		expect(res.isError).toBe(false);
		expect(res.details?.parts[0]?.rot).toEqual([0, 90, 0]);
	});

	it("embeds the preview camera presets in the emitted page", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "block", x: 0, y: 0, z: 0, w: 4, h: 6, d: 4 });
		const path = `/tmp/preview-${process.pid}.html`;
		const res = await run(tool, { op: "emit", path });
		const html = await Bun.file(path).text();
		expect(html).toContain("__scene3d_view");
		expect(html).toContain("__scene3d_started");
		expect(res.text).toContain("preview=true");
		await Bun.write(path, "");
	});

	it("carves a real opening through a wall", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "wall", x: 0, y: 0, z: 0, w: 12, h: 4, d: 1 });
		const carved = await run(tool, { op: "carve", on: "wall", width: 2, height: 3, bottom: 0.5 });
		expect(carved.isError).toBe(false);
		const parts = carved.details?.parts ?? [];
		expect(parts.some(part => part.tag === "wall")).toBe(false);
		expect(parts.filter(part => part.tag.startsWith("wall_cut"))).toHaveLength(4);
		// the opening is empty space: no piece spans its rectangle
		const covers = parts.some(
			part => Math.abs(part.x) < 1 && part.y < 3.5 && part.y + part.h > 0.5 && Math.abs(part.z) < 0.5,
		);
		expect(covers).toBe(false);
		const check = await run(tool, { op: "validate" });
		expect(check.text).toContain("no structural problems");
	});

	it("keeps the wall behind a blind niche on every face", async () => {
		for (const side of ["front", "back", "left", "right"] as const) {
			const tool = makeTool();
			await run(tool, { op: "part", tag: "wall", x: 0, y: 0, z: 0, w: 6, h: 4, d: 6 });
			const carved = await run(tool, {
				op: "carve",
				on: "wall",
				width: 2,
				height: 2,
				depth: 0.6,
				side,
			});
			expect(carved.isError).toBe(false);
			const pieces = (carved.details?.parts ?? []).filter(part => part.tag.startsWith("wall_cut"));
			expect(pieces).toHaveLength(5);
			// every piece is a real volume
			expect(pieces.every(piece => piece.w > 0.01 && piece.h > 0.01 && piece.d > 0.01)).toBe(true);
		}
	});

	it("slices a box into a ramp", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "plinth", x: 0, y: 0, z: 0, w: 10, h: 4, d: 20 });
		const sliced = await run(tool, { op: "slice", on: "plinth", side: "front", drop: 3 });
		expect(sliced.isError).toBe(false);
		const ramp = sliced.details?.parts.find(part => part.tag === "plinth");
		expect(ramp?.shape).toBe("wedge");
		expect(ramp?.high).toBe("back");
		expect(ramp?.lift).toBeCloseTo(1, 6);

		const path = `/tmp/ramp-${process.pid}.html`;
		const emitted = await run(tool, { op: "emit", path });
		expect(emitted.isError).toBe(false);
		expect(await Bun.file(path).text()).toContain("THREE.ExtrudeGeometry");
		await Bun.write(path, "");
	});

	it("curves a run of segments along an arc", async () => {
		const tool = makeTool();
		const res = await run(tool, {
			op: "curve",
			tag: "kerb",
			segments: 8,
			radius: 12,
			sweep: 90,
			h: 1,
			d: 1,
			material: "stone",
		});
		expect(res.isError).toBe(false);
		const parts = res.details?.parts ?? [];
		expect(parts).toHaveLength(8);
		for (const part of parts) {
			expect(Math.hypot(part.x, part.z)).toBeCloseTo(12, 3);
			expect(part.rot?.[1]).toBeDefined();
		}
		const check = await run(tool, { op: "validate" });
		expect(check.text).toContain("no structural problems");
	});

	it("builds a dome from a revolution profile, not a taper", async () => {
		const tool = makeTool();
		const res = await run(tool, {
			op: "part",
			tag: "dome",
			shape: "dome",
			profile: "onion",
			x: 0,
			y: 0,
			z: 0,
			w: 20,
			h: 14,
		});
		expect(res.isError).toBe(false);
		const dome = res.details?.parts.find(part => part.tag === "dome");
		expect(dome?.shape).toBe("dome");
		expect(dome?.profile).toBe("onion");

		const path = `/tmp/dome-${process.pid}.html`;
		const emitted = await run(tool, { op: "emit", path });
		expect(emitted.isError).toBe(false);
		const html = await Bun.file(path).text();
		expect(html).toContain("THREE.LatheGeometry");
		// closed at the base: the first profile point is the axis at the part's floor
		expect(html).toContain("[[0,0]");
		// the widest ring is half the requested width
		const points = JSON.parse(/const p=(\[\[.*?\]\])\.map/s.exec(html)![1]!) as number[][];
		expect(Math.max(...points.map(point => point[0]!))).toBeCloseTo(10, 3);
		expect(points.at(-1)![1]).toBeCloseTo(14, 3);
		await Bun.write(path, "");
	});

	it("rejects a field the schema never declared", async () => {
		const tool = makeTool();
		const top = await run(tool, { op: "part", tag: "a", w: 2, h: 2, d: 2, d_z: 5 });
		expect(top.isError).toBe(true);
		expect(top.text).toContain("unknown field");
		expect(top.text).toContain('did you mean "z"');

		const nested = await run(tool, {
			op: "part",
			parts: [{ tag: "b", w: 2, h: 2, d: 2, d_z: 5 }],
		});
		expect(nested.isError).toBe(true);
		expect(nested.text).toContain("parts[0]");
		expect((nested.details?.parts ?? []).length).toBe(0);
	});

	it("rejects a declared field that does not belong to the op", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "city", width: 17, depth: 9 });
		expect(res.isError).toBe(true);
		expect(res.text).toContain("do not apply");
		expect(res.text).toContain("blocksX");
		const ok = await run(tool, { op: "city", blocksX: 5, blocksZ: 2 });
		expect(ok.isError).toBe(false);
	});

	it("reports compact state and the last emit", async () => {
		const tool = makeTool();
		await run(tool, { op: "city", blocks: 2, seed: 1 });
		const view = await run(tool, { op: "view" });
		expect(view.text).toContain("parts");
		expect(view.text).toContain("not emitted yet");
		expect(view.text.split("\n").length).toBeLessThan(6);

		const path = `/tmp/view-${process.pid}.html`;
		await run(tool, { op: "emit", path });
		const after = await run(tool, { op: "view" });
		expect(after.text).toContain(path);

		const tagged = await run(tool, { op: "view", tag: "city_block_0_0" });
		expect(tagged.text).toContain("city_block_0_0");
		await Bun.write(path, "");
	});

	it("normalises a 0x colour and rejects a colour three.js would render white", async () => {
		const tool = makeTool();
		const ok = await run(tool, {
			op: "part",
			tag: "slab",
			x: 0,
			y: 0,
			z: 0,
			w: 4,
			h: 1,
			d: 4,
			material: "accent",
			color: "0x8B7355",
		});
		expect(ok.isError).toBe(false);
		expect(ok.details?.parts[0]?.color).toBe("#8b7355");

		const path = `/tmp/colour-${process.pid}.html`;
		const emitted = await run(tool, { op: "emit", path });
		expect(emitted.isError).toBe(false);
		expect(await Bun.file(path).text()).toContain('color:"#8b7355"');
		await Bun.write(path, "");

		const bad = await run(tool, {
			op: "part",
			tag: "other",
			x: 8,
			y: 0,
			z: 0,
			w: 4,
			h: 1,
			d: 4,
			material: "accent",
			color: "brownish",
		});
		expect(bad.isError).toBe(true);
		expect(bad.text).toContain("hex colour");
	});

	it("builds a coherent city in one call: lots, facades, parks, no overlaps", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "city", blocks: 3, seed: 7 });
		expect(res.isError).toBe(false);
		const parts = res.details?.parts ?? [];
		expect(parts.length).toBeGreaterThan(40);
		expect(parts.length).toBeLessThanOrEqual(600);

		// the tool's own coherence gates agree with the layout
		const check = await run(tool, { op: "validate" });
		expect(check.text).toContain("no structural problems");

		// multiple buildings per block, every one with a facade grid
		const buildings = parts.filter(part => part.tag.endsWith("_tier1"));
		expect(buildings.length).toBeGreaterThan(10);
		expect(buildings.every(part => part.detail !== undefined)).toBe(true);

		// no two buildings share a footprint
		const footprints = buildings.map(part => ({
			x0: part.x - part.w / 2,
			x1: part.x + part.w / 2,
			z0: part.z - part.d / 2,
			z1: part.z + part.d / 2,
		}));
		for (let i = 0; i < footprints.length; i++) {
			for (let j = i + 1; j < footprints.length; j++) {
				const a = footprints[i]!;
				const b = footprints[j]!;
				const overlaps = Math.min(a.x1, b.x1) > Math.max(a.x0, b.x0) && Math.min(a.z1, b.z1) > Math.max(a.z0, b.z0);
				expect(overlaps).toBe(false);
			}
		}

		// the park is a park: ground, trees and benches, no building on it
		expect(parts.some(part => part.tag.endsWith("_park"))).toBe(true);
		expect(parts.some(part => part.tag.includes("_park_tier"))).toBe(false);
		expect(parts.some(part => part.tag.includes("_park_tree_"))).toBe(true);
	});

	it("lays a rectangular grid in one call", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "city", blocksX: 5, blocksZ: 2, seed: 4, parks: 0 });
		expect(res.isError).toBe(false);
		expect(res.text).toContain("5x2");
		const parts = res.details?.parts ?? [];
		const pads = parts.filter(part => /_block_\d+_\d+$/.test(part.tag));
		expect(pads).toHaveLength(10);
		const check = await run(tool, { op: "validate" });
		expect(check.text).toContain("no structural problems");
	});

	it("fits a 17x9 district in one call", async () => {
		const tool = makeTool();
		const res = await run(tool, { op: "city", blocksX: 17, blocksZ: 9, seed: 2, density: 1 });
		expect(res.isError).toBe(false);
		const parts = res.details?.parts ?? [];
		expect(parts.length).toBeGreaterThan(400);
		expect(parts.length).toBeLessThanOrEqual(3000);
		// the grid is complete: every block is a pad or a park
		const pads = parts.filter(part => /_block_\d+_\d+$/.test(part.tag));
		const parks = parts.filter(part => part.tag.endsWith("_park"));
		expect(pads.length + parks.length).toBe(153);
		const check = await run(tool, { op: "validate" });
		expect(check.text).toContain("no structural problems");
	});

	it("rebuilds the same city from the same seed", async () => {
		const fingerprint = (res: {
			details?: { parts?: readonly { tag: string; x: number; z: number; h: number }[] };
		}) =>
			(res.details?.parts ?? []).map(
				part => `${part.tag}@${part.x.toFixed(3)},${part.z.toFixed(3)}h${part.h.toFixed(3)}`,
			);
		const a = await run(makeTool(), { op: "city", blocks: 2, seed: 11 });
		const b = await run(makeTool(), { op: "city", blocks: 2, seed: 11 });
		const c = await run(makeTool(), { op: "city", blocks: 2, seed: 12 });
		expect(fingerprint(a)).toEqual(fingerprint(b));
		expect(fingerprint(a)).not.toEqual(fingerprint(c));
	});

	it("flags two masses in the same volume", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "block", x: 0, y: 0, z: 0, w: 20, h: 30, d: 20 });
		await run(tool, { op: "part", tag: "tower", x: 0, y: 0, z: 0, w: 8, h: 60, d: 8 });
		const res = await run(tool, { op: "validate" });
		expect(res.text).toContain("overlap");
		expect(res.text).toContain("block/tower");
	});

	it("drops an exact duplicate part on emit", async () => {
		const tool = makeTool();
		await run(tool, { op: "part", tag: "slab_a", x: 0, y: 0, z: 0, w: 4, h: 1, d: 4 });
		await run(tool, { op: "part", tag: "slab_b", x: 0, y: 0, z: 0, w: 4, h: 1, d: 4 });
		const check = await run(tool, { op: "validate" });
		expect(check.text).toContain("duplicate");

		const path = `/tmp/duplicate-${process.pid}.html`;
		const res = await run(tool, { op: "emit", path });
		expect(res.isError).toBe(false);
		expect(res.text).toContain("dropped 1 duplicate part");
		expect(res.details?.parts).toHaveLength(1);
		await Bun.write(path, "");
	});

	it("emits a walk camera and instanced glazing", async () => {
		const tool = makeTool();
		await run(tool, { op: "city", blocks: 2, seed: 3 });
		const path = `/tmp/walk-${process.pid}.html`;
		const res = await run(tool, { op: "emit", path });
		expect(res.isError).toBe(false);
		const html = await Bun.file(path).text();
		expect(html).toContain("requestPointerLock");
		expect(html).toContain('keys.has("w")');
		expect(html).toContain("new THREE.InstancedMesh");
		expect(html).toContain("__scene3d_view");
		await Bun.write(path, "");
	});
});
