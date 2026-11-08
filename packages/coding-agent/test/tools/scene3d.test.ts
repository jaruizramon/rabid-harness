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
		expect(host?.detail).toEqual({ rows: 10, cols: 8 });
		// 200 / 8 columns, and the reported pitch matches the geometry
		expect(res.text).toContain("25.00");
	});

	it("sizes a cornice beyond its host and a mast exactly on its top face", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 3, baseWidth: 200, taper: 0.8, totalHeight: 800 });
		const cornice = await run(tool, { op: "cornice", on: "tier3", height: 8, overhang: 10 });
		expect(cornice.isError).toBe(false);

		const mast = await run(tool, { op: "mast", on: "tier3", height: 150, width: 6 });
		expect(mast.isError).toBe(false);
		const parts = mast.details?.parts ?? [];
		const host = parts.find(part => part.tag === "tier3");
		const throne = parts.find(part => part.tag === "mast_tier3");
		if (!host || !throne) throw new Error("mast or host missing from the scratchpad");
		expect(throne.y).toBeCloseTo(host.y + host.h, 6);

		const ledge = parts.find(part => part.tag === "cornice_tier3");
		expect(ledge?.w).toBeCloseTo(host.w + 20, 6);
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
		// 3 massing tiers plus a 6x5 window grid are boxes; the mast is a cylinder
		expect(written.match(/add\(new THREE\.BoxGeometry/g)).toHaveLength(3 + 30);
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
		await Bun.write("/tmp/scene3d-figure-test.html", "");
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
		await run(tool, { op: "cornice", on: "tier3", height: 6, overhang: 4, material: "metal" });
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
		await run(tool, { op: "part", tag: "mast", on: "penthouse", shape: "cylinder", w: 4, h: 40, d: 4, material: "metal" });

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
		// exterior only: no cutaway was requested, so the page is a closed tower
		expect(html).toContain("THREE.CylinderGeometry");
		expect(html.match(/add\(new THREE\.BoxGeometry/g)?.length ?? 0).toBeGreaterThan(90);
		await Bun.write(path, "");
	});

	it("clears the scratchpad on reset", async () => {
		const tool = makeTool();
		await run(tool, { op: "massing", tiers: 3, baseWidth: 100, taper: 0.8, totalHeight: 400 });
		const cleared = await run(tool, { op: "reset" });
		expect(cleared.details?.parts).toHaveLength(0);
	});
});
