/**
 * `scene3d` — build a parametric 3D scene without asking the model to reason
 * about geometry.
 *
 * The model names a piece and a few numbers; this tool owns every derived
 * quantity. `massing` produces a tapered stack with real stacking heights,
 * `windows` computes the pitch of a facade grid, `cornice` sizes its overhang
 * from the host, `door` checks it fits, `mast` places itself on the host's top
 * face. Nothing here reads the clock or a random source, so the same call
 * sequence always yields byte-identical geometry.
 *
 * State is per session and lives in a WeakMap, so a tool re-instantiation
 * between turns cannot silently drop the scratchpad.
 */
import { type } from "@rabid/schema";
import type { AgentTool, AgentToolResult } from "@rabid/agent-core";
import { prompt } from "@rabid/utils";

import scene3dDescription from "../prompts/tools/scene3d.md" with { type: "text" };
import type { ToolSession } from "../sdk";

const MAX_TIERS = 8;
const MIN_TIERS = 3;
const MAX_CELLS = 600;
const MAX_PARTS = 240;

const Op = type(
	'"massing" | "windows" | "cornice" | "door" | "mast" | "building" | "figure" | "part" | "view" | "validate" | "reset" | "emit"',
);
const Build = type('"slim" | "regular" | "heavy"');
const Shape = type('"box" | "sphere" | "capsule" | "cone" | "frustum"');
const Material = type('"stone" | "glass" | "metal" | "window" | "accent"');

const scene3dSchema = type({
	op: Op,
	"build?": Build.describe("figure: limb and torso thickness"),
	"storeys?": type("number").describe("building: number of storeys, 1-4"),
	"storeyHeight?": type("number").describe("building: floor-to-floor, default 2.8"),
	"wallThickness?": type("number").describe("building: wall thickness, default 0.14"),
	"cutaway?": type("boolean").describe(
		"building: remove the front and right walls and the ceilings (default false — a closed house)",
	),
	"roof?": type('"flat" | "hip" | "gable"').describe("building: roof form, default hip"),
	"stairs?": type("boolean").describe("building: emit a stair between storeys (default true)"),
	"windowSpacing?": type("number").describe("building: target distance between window centres, default 2.4"),
	"bays?": type("number").describe("building: window bays per facade, overriding windowSpacing"),
	"fingers?": type("boolean").describe("figure: emit phalanges (default true)"),
	"face?": type("boolean").describe("figure: emit eyes, nose and ears (default true)"),
	"tiers?": type("number").describe(`stacked tiers, ${MIN_TIERS}-${MAX_TIERS}`),
	"baseWidth?": type("number").describe("width of the lowest tier, in scene units"),
	"taper?": type("number").describe("width of each tier over the one below, 0.6-0.95"),
	"totalHeight?": type("number").describe("height of the whole stack"),
	"material?": Material.describe("surface family; accent uses `color`"),
	"color?": type("string").describe("hex colour, used when material is accent"),
	"on?": type("string").describe("tag of the part this piece attaches to"),
	"mount?": type('"top" | "bottom" | "left" | "right" | "front" | "back"').describe(
		"which face of `on` this part attaches to (default top)",
	),
	"align?": type('"center" | "bottom"').describe(
		"side mounts: anchor the part's centre (default) or its bottom face at `at`",
	),
	"at?": type("number").describe("0-1 position along that face; for left/right/front/back it is the height fraction"),
	"rows?": type("number").describe("window rows"),
	"cols?": type("number").describe("window columns"),
	"height?": type("number").describe("figure: total height (default 8); cornice/door/mast: piece height"),
	"width?": type("number").describe("piece width (door, mast)"),
	"overhang?": type("number").describe("cornice overhang past the host face"),
	"tag?": type("string").describe("part tag, required for op=part"),
	"shape?": Shape.describe("box (default), sphere, capsule, cone, frustum"),
	"topWidth?": type("number").describe("frustum: width of the top face; defaults to w"),
	"rotX?": type("number").describe("rotation about X in degrees (pitched roofs, ramps)"),
	"rotZ?": type("number").describe("rotation about Z in degrees"),
	"detail?": type('"none" | "openings" | "relief"').describe(
		"building: facade detail budget — openings only, or openings plus pilasters, sills and string courses",
	),
	"x?": type("number").describe("part centre x"),
	"y?": type("number").describe("part bottom-face height"),
	"z?": type("number").describe("part centre z"),
	"w?": type("number").describe("part width (diameter for round shapes); building: footprint width"),
	"h?": type("number").describe("part height"),
	"d?": type("number").describe("part depth (girth for capsule/cone); building: footprint depth"),
	"path?": type("string").describe("where to write the html on emit (default scene3d.html)"),
});

type Scene3DParams = typeof scene3dSchema.infer;

export interface Scene3DPart {
	readonly tag: string;
	readonly shape: "box" | "cylinder" | "sphere" | "capsule" | "cone" | "frustum";
	readonly topWidth?: number;
	readonly host?: string;
	readonly rot?: readonly [number, number, number];
	readonly x: number;
	readonly y: number;
	readonly z: number;
	readonly w: number;
	readonly h: number;
	readonly d: number;
	readonly material: string;
	readonly color?: string;
	readonly detail?: { rows: number; cols: number };
}

export interface Scene3DDetails {
	readonly parts: readonly Scene3DPart[];
	readonly path?: string;
	readonly cells?: number;
}

interface SceneState {
	parts: Scene3DPart[];
}

const SCENES = new WeakMap<ToolSession, SceneState>();

function stateFor(session: ToolSession): SceneState {
	let state = SCENES.get(session);
	if (!state) {
		state = { parts: [] };
		SCENES.set(session, state);
	}
	return state;
}

function finite(value: number | undefined, name: string, fallback: number): number {
	const resolved = value ?? fallback;
	if (!Number.isFinite(resolved)) throw new Error(`${name} must be a finite number`);
	return resolved;
}

function byTag(parts: readonly Scene3DPart[], tag: string | undefined): Scene3DPart {
	if (tag === undefined) throw new Error("`on` is required for this piece");
	const host = parts.find(part => part.tag === tag);
	if (!host) {
		const known = parts.map(part => part.tag).join(", ") || "(none yet)";
		throw new Error(`no part named "${tag}"; existing: ${known}`);
	}
	return host;
}

/** Lower tiers carry more height, so the shaft dominates as in real setback towers. */
function tierWeights(tiers: number): number[] {
	return Array.from({ length: tiers }, (_, index) => 1 + (tiers - 1 - index) * 0.35);
}

function buildMassing(state: SceneState, params: Scene3DParams): string {
	if (state.parts.length > 0) throw new Error("massing already built; place pieces or reset");
	const tiers = Math.trunc(finite(params.tiers, "tiers", 6));
	const base = finite(params.baseWidth, "baseWidth", 200);
	const taper = finite(params.taper, "taper", 0.8);
	const total = finite(params.totalHeight, "totalHeight", 1000);
	if (tiers < MIN_TIERS || tiers > MAX_TIERS) throw new Error(`tiers must be ${MIN_TIERS}-${MAX_TIERS}`);
	if (taper < 0.6 || taper > 0.95) throw new Error("taper must be 0.6-0.95");
	if (base < 20 || base > 600) throw new Error("baseWidth must be 20-600");
	if (total < 100 || total > 5000) throw new Error("totalHeight must be 100-5000");

	const material = params.material ?? "stone";
	const weights = tierWeights(tiers);
	const scale = total / weights.reduce((sum, weight) => sum + weight, 0);
	let y = 0;
	const rows: string[] = [];
	for (let index = 0; index < tiers; index++) {
		const w = base * taper ** index;
		const h = weights[index]! * scale;
		const tag = `tier${index + 1}`;
		const host = index === 0 ? undefined : `tier${index}`;
		state.parts.push({
			tag,
			shape: "box",
			x: 0,
			y,
			z: 0,
			w,
			h,
			d: w * 0.62,
			material,
			...(host ? { host } : {}),
		});
		rows.push(`${tag}  w=${w.toFixed(1)}  y=${y.toFixed(1)}  h=${h.toFixed(1)}  top=${(y + h).toFixed(1)}`);
		y += h;
	}
	return [`massing: ${tiers} tiers, total height ${y.toFixed(1)}`, ...rows].join("\n");
}

function addWindows(state: SceneState, params: Scene3DParams): string {
	const host = byTag(state.parts, params.on);
	const rows = Math.trunc(finite(params.rows, "rows", 0));
	const cols = Math.trunc(finite(params.cols, "cols", 0));
	if (rows < 1 || cols < 1) throw new Error("rows and cols must be >= 1");
	if (rows * cols > MAX_CELLS) throw new Error(`window grid exceeds ${MAX_CELLS} cells`);
	const updated: Scene3DPart = { ...host, detail: { rows, cols } };
	state.parts[state.parts.indexOf(host)] = updated;
	const pitchX = host.w / cols;
	const pitchY = host.h / rows;
	return [
		`windows on ${host.tag}: ${rows}x${cols} = ${rows * cols} cells`,
		`pitch ${pitchX.toFixed(2)} x ${pitchY.toFixed(2)} units (computed; the renderer expands the grid)`,
	].join("\n");
}

function addCornice(state: SceneState, params: Scene3DParams): string {
	const host = byTag(state.parts, params.on);
	const height = finite(params.height, "height", Math.min(host.h * 0.1, 12));
	const overhang = finite(params.overhang, "overhang", Math.min(host.w * 0.05, 8));
	if (height <= 0 || height > host.h) throw new Error("cornice height must fit inside the host");
	if (overhang < 0 || overhang > host.w * 0.4) throw new Error("overhang must be 0-40% of the host width");
	const tag = `cornice_${host.tag}`;
	state.parts.push({
		tag,
		shape: "box",
		x: host.x,
		y: host.y + host.h - height,
		z: host.z,
		w: host.w + overhang * 2,
		h: height,
		d: host.d + overhang * 2,
		material: params.material ?? "stone",
		host: host.tag,
	});
	return `${tag}: ${(host.w + overhang * 2).toFixed(1)} wide at y=${(host.y + host.h - height).toFixed(1)}`;
}

function addDoor(state: SceneState, params: Scene3DParams): string {
	const host = byTag(state.parts, params.on);
	if (Math.abs(host.y) > 1e-6) throw new Error("a door attaches to a part that starts on the ground");
	const width = finite(params.width, "width", host.w * 0.18);
	const height = finite(params.height, "height", Math.min(host.h * 0.45, 40));
	if (width <= 0 || width > host.w * 0.8) throw new Error("door width must fit inside the host");
	if (height <= 0 || height > host.h * 0.9) throw new Error("door height must fit inside the host");
	const tag = `door_${host.tag}`;
	state.parts.push({
		tag,
		shape: "box",
		x: host.x,
		y: 0,
		z: host.z + host.d / 2,
		w: width,
		h: height,
		d: 2,
		material: "accent",
		color: params.color ?? "#20262e",
	});
	return `${tag}: ${width.toFixed(1)} x ${height.toFixed(1)} on the ground`;
}

function addMast(state: SceneState, params: Scene3DParams): string {
	const host = byTag(state.parts, params.on);
	const height = finite(params.height, "height", 120);
	const width = finite(params.width, "width", 6);
	if (height <= 0 || height > 2000) throw new Error("mast height must be 0-2000");
	if (width <= 0 || width > host.w * 0.35) throw new Error("mast width must be at most 35% of the host width");
	const top = host.y + host.h;
	const tag = `mast_${host.tag}`;
	state.parts.push({
		tag,
		shape: "cylinder",
		x: host.x,
		y: top,
		z: host.z,
		w: width,
		h: height,
		d: width,
		material: params.material ?? "metal",
		host: host.tag,
	});
	return `${tag}: rises from y=${top.toFixed(1)} to ${(top + height).toFixed(1)}`;
}

/** A whole human body from the 8-head canon. Every ratio lives here, not in the model. */
function buildFigure(state: SceneState, params: Scene3DParams): string {
	if (state.parts.some(part => part.tag.startsWith("figure"))) {
		throw new Error("a figure already exists; reset first");
	}
	const H = finite(params.height, "height", 8);
	if (H < 2 || H > 400) throw new Error("height must be 2-400");
	const girth = params.build === "slim" ? 0.86 : params.build === "heavy" ? 1.18 : 1;
	const material = params.material ?? "stone";
	const hu = H / 8; // head unit
	const push = (
		tag: string,
		shape: Scene3DPart["shape"],
		x: number,
		y: number,
		z: number,
		w: number,
		h: number,
		d: number,
		host?: string,
		mat = material,
	) => {
		state.parts.push({ tag, shape, x, y, z, w, h, d, material: mat, ...(host ? { host } : {}) });
	};

	// heights, bottom-up, normalised so the figure spans exactly H
	const seg = [0.0625, 0.25, 0.25, 0.125, 0.2, 0.0375, 0.125];
	const scale = 1 / seg.reduce((a, b) => a + b, 0);
	const [footH, shinH, thighH, pelvisH, chestH, neckH, headH] = seg.map(v => v * scale * H);

	const legX = 0.3 * hu < 0.02 ? 0.02 : 0.3 * hu * girth;
	const chestTop = 1.9 * hu * girth;
	const shoulderX = chestTop / 2 + (0.5 * hu * girth) / 2;

	let y = 0;
	// feet
	push("figure_foot_l", "box", -legX, y, 0.15 * hu, 0.55 * hu * girth, footH, 1.0 * hu);
	push("figure_foot_r", "box", legX, y, 0.15 * hu, 0.55 * hu * girth, footH, 1.0 * hu);
	y += footH;
	// shins + knees
	push("figure_shin_l", "capsule", -legX, y, 0, 0.62 * hu * girth, shinH, 0.62 * hu * girth, "figure_foot_l");
	push("figure_shin_r", "capsule", legX, y, 0, 0.62 * hu * girth, shinH, 0.62 * hu * girth, "figure_foot_r");
	push(
		"figure_knee_l",
		"sphere",
		-legX,
		y + shinH - 0.3 * hu,
		0,
		0.62 * hu * girth,
		0.6 * hu,
		0.62 * hu * girth,
		"figure_shin_l",
	);
	push(
		"figure_knee_r",
		"sphere",
		legX,
		y + shinH - 0.3 * hu,
		0,
		0.62 * hu * girth,
		0.6 * hu,
		0.62 * hu * girth,
		"figure_shin_r",
	);
	y += shinH;
	// thighs
	push("figure_thigh_l", "capsule", -legX, y, 0, 0.85 * hu * girth, thighH, 0.85 * hu * girth, "figure_knee_l");
	push("figure_thigh_r", "capsule", legX, y, 0, 0.85 * hu * girth, thighH, 0.85 * hu * girth, "figure_knee_r");
	y += thighH;
	// pelvis, chest, neck, head
	push("figure_pelvis", "frustum", 0, y, 0, 1.2 * hu * girth, pelvisH, 0.78 * hu, "figure_thigh_l");
	(state.parts.at(-1) as { topWidth?: number }).topWidth = 1.35 * hu * girth;
	y += pelvisH;
	// ribcage tapers gently; a separate shoulder bar carries the width so the torso
	// does not read as a fan
	push("figure_chest", "frustum", 0, y, 0, 1.2 * hu * girth, chestH, 0.85 * hu, "figure_pelvis");
	(state.parts.at(-1) as { topWidth?: number }).topWidth = 1.45 * hu * girth;
	push("figure_shoulders", "box", 0, y + chestH - 0.42 * hu, 0, chestTop, 0.42 * hu, 0.8 * hu, "figure_chest");
	y += chestH;
	push("figure_neck", "capsule", 0, y, 0, 0.38 * hu, neckH, 0.38 * hu, "figure_chest");
	y += neckH;
	push("figure_head", "sphere", 0, y, 0, 0.9 * hu, headH, 0.95 * hu, "figure_neck");

	// arms, hanging from the shoulders
	const shoulderY = y - neckH - chestH * 0.08;
	const upperH = 1.5 * hu;
	const foreH = 1.15 * hu;
	const palmH = 0.55 * hu;
	for (const side of [-1, 1] as const) {
		const s = side === -1 ? "l" : "r";
		push(
			`figure_shoulder_${s}`,
			"sphere",
			side * shoulderX,
			shoulderY,
			0,
			0.55 * hu * girth,
			0.55 * hu,
			0.55 * hu * girth,
			"figure_shoulders",
		);
		push(
			`figure_upperarm_${s}`,
			"capsule",
			side * shoulderX,
			shoulderY - upperH + 0.25 * hu,
			0,
			0.5 * hu * girth,
			upperH,
			0.5 * hu * girth,
			`figure_shoulder_${s}`,
		);
		push(
			`figure_forearm_${s}`,
			"capsule",
			side * shoulderX,
			shoulderY - upperH - foreH + 0.35 * hu,
			0,
			0.42 * hu * girth,
			foreH,
			0.42 * hu * girth,
			`figure_upperarm_${s}`,
		);
		const palmY = shoulderY - upperH - foreH + 0.35 * hu;
		push(
			`figure_palm_${s}`,
			"box",
			side * shoulderX,
			palmY - palmH,
			0,
			0.5 * hu * girth,
			palmH,
			0.18 * hu,
			`figure_forearm_${s}`,
		);

		if (params.fingers !== false) {
			const pitch = (0.5 * hu * girth) / 4.5;
			for (let f = 0; f < 4; f++) {
				const fx = side * shoulderX - 2.5 * pitch + (f + 0.5) * pitch;
				let fy = palmY - palmH;
				const lengths = [0.22, 0.16, 0.12];
				for (let p = 0; p < 3; p++) {
					const fh = lengths[p]! * hu;
					const tag = `figure_finger_${s}${f}_${p}`;
					push(
						tag,
						"capsule",
						fx,
						fy - fh,
						0,
						pitch * 0.62,
						fh,
						pitch * 0.62,
						p === 0 ? `figure_palm_${s}` : `figure_finger_${s}${f}_${p - 1}`,
					);
					fy -= fh;
				}
			}
			const thumbX = side * (shoulderX + 0.3 * hu);
			push(
				`figure_thumb_${s}_0`,
				"capsule",
				thumbX,
				palmY - palmH * 0.4,
				0.05 * hu,
				pitch * 0.7,
				0.16 * hu,
				pitch * 0.7,
				`figure_palm_${s}`,
			);
			push(
				`figure_thumb_${s}_1`,
				"capsule",
				thumbX,
				palmY - palmH * 0.4 - 0.16 * hu,
				0.05 * hu,
				pitch * 0.65,
				0.12 * hu,
				pitch * 0.65,
				`figure_thumb_${s}_0`,
			);
		}
	}

	// face
	if (params.face !== false) {
		const headY = y;
		const faceZ = 0.45 * hu;
		push(
			"figure_eye_l",
			"sphere",
			-0.18 * hu,
			headY + 0.5 * headH,
			faceZ,
			0.16 * hu,
			0.16 * hu,
			0.1 * hu,
			"figure_head",
			"accent",
		);
		push(
			"figure_eye_r",
			"sphere",
			0.18 * hu,
			headY + 0.5 * headH,
			faceZ,
			0.16 * hu,
			0.16 * hu,
			0.1 * hu,
			"figure_head",
			"accent",
		);
		push(
			"figure_nose",
			"cone",
			0,
			headY + 0.38 * headH,
			faceZ + 0.04 * hu,
			0.2 * hu,
			0.28 * hu,
			0.2 * hu,
			"figure_head",
		);
		push("figure_ear_l", "sphere", -0.45 * hu, headY + 0.5 * headH, 0, 0.12 * hu, 0.2 * hu, 0.12 * hu, "figure_head");
		push("figure_ear_r", "sphere", 0.45 * hu, headY + 0.5 * headH, 0, 0.12 * hu, 0.2 * hu, 0.12 * hu, "figure_head");
	}

	const tags = state.parts.filter(part => part.tag.startsWith("figure")).map(part => part.tag);
	return [
		`figure: ${tags.length} parts, ${H.toFixed(2)} tall, build=${params.build ?? "regular"}, ` +
			`fingers=${params.fingers !== false}, face=${params.face !== false}`,
		`head ${headH.toFixed(2)}, chest ${chestH.toFixed(2)}, pelvis ${pelvisH.toFixed(2)}, ` +
			`thigh ${thighH.toFixed(2)}, shin ${shinH.toFixed(2)}`,
	].join("\n");
}


/** A house shell from architectural dimensions: slabs split around openings, walls, stair. */
function buildBuilding(state: SceneState, params: Scene3DParams): string {
	if (state.parts.some(part => part.tag.startsWith("b_"))) {
		throw new Error("a building already exists; reset first");
	}
	const W = finite(params.w, "w", 10);
	const D = finite(params.d, "d", 8);
	const storeys = Math.trunc(finite(params.storeys, "storeys", 2));
	const sh = finite(params.storeyHeight, "storeyHeight", 2.8);
	const t = finite(params.wallThickness, "wallThickness", 0.14);
	if (W < 3 || W > 200) throw new Error("footprint width must be 3-200");
	if (D < 3 || D > 200) throw new Error("footprint depth must be 3-200");
	if (storeys < 1 || storeys > 4) throw new Error("storeys must be 1-4");
	if (sh < 2 || sh > 6) throw new Error("storeyHeight must be 2-6");
	if (t < 0.08 || t > 0.5) throw new Error("wallThickness must be 0.08-0.5");
	if (params.height !== undefined) {
		const implied = storeys * sh;
		const given = finite(params.height, "height", implied);
		if (Math.abs(given - implied) > Math.max(0.6, implied * 0.15)) {
			throw new Error(
				`height ${given} contradicts ${storeys} storeys at ${sh} m (${implied} m). ` +
					"Omit height and let the storeys decide it.",
			);
		}
	}

	const cutaway = params.cutaway === true;
	const roof: "flat" | "hip" | "gable" =
		params.roof === "flat" ? "flat" : params.roof === "gable" ? "gable" : "hip";
	const detail: "none" | "openings" | "relief" =
		params.detail === "none" ? "none" : params.detail === "relief" ? "relief" : "openings";
	const stairs = params.stairs !== false;
	const spacing = finite(params.windowSpacing, "windowSpacing", 2.4);
	const wallMat = params.material ?? "stone";
	const SLAB = 0.2;
	const foundTop = 0.3;
	const level = (i: number) => foundTop + SLAB + i * sh; // floor surface of storey i
	const totalH = foundTop + SLAB + storeys * sh;

	const push = (
		tag: string,
		x: number,
		y: number,
		z: number,
		w: number,
		h: number,
		d: number,
		host?: string,
		mat = wallMat,
	) => {
		if (w <= 0.01 || h <= 0.01 || d <= 0.01) return;
		state.parts.push({ tag, shape: "box", x, y, z, w, h, d, material: mat, ...(host ? { host } : {}) });
	};

	/** Emit a slab as up to four pieces around a rectangular opening. */
	const slabWithHole = (
		tag: string,
		y: number,
		hole: { x0: number; x1: number; z0: number; z1: number } | undefined,
		host: string,
	) => {
		const x0 = -W / 2;
		const x1 = W / 2;
		const z0 = -D / 2;
		const z1 = D / 2;
		if (!hole) {
			push(tag, 0, y, 0, W, SLAB, D, host);
			return;
		}
		const hx0 = Math.max(x0, Math.min(hole.x0, x1));
		const hx1 = Math.max(x0, Math.min(hole.x1, x1));
		const hz0 = Math.max(z0, Math.min(hole.z0, z1));
		const hz1 = Math.max(z0, Math.min(hole.z1, z1));
		// strip behind the opening, then in front of it, then the two flanks beside it
		push(`${tag}_a`, 0, y, (z0 + hz0) / 2, W, SLAB, hz0 - z0, host);
		push(`${tag}_b`, 0, y, (hz1 + z1) / 2, W, SLAB, z1 - hz1, host);
		push(`${tag}_c`, (x0 + hx0) / 2, y, (hz0 + hz1) / 2, hx0 - x0, SLAB, hz1 - hz0, host);
		push(`${tag}_d`, (hx1 + x1) / 2, y, (hz0 + hz1) / 2, x1 - hx1, SLAB, hz1 - hz0, host);
	};

	const risers = Math.max(10, Math.round(sh / 0.18));
	const rise = sh / risers;
	// keep the flight inside the footprint: 1.2 m approach at the foot, 1.2 m clear at the head
	const maxRun = Math.max((D - 2.4) / risers, 0.2);
	const run = Math.min(0.28, maxRun);
	const sx = cutaway ? W / 2 - 1.1 : -W / 2 + 1.1;
	const zStart = D / 2 - 1.2;
	const zEnd = zStart - risers * run;
	const stairHole = stairs
		? { x0: sx - 0.65, x1: sx + 0.65, z0: Math.min(zStart, zEnd) - 0.3, z1: zStart + 0.3 }
		: undefined;

	push("b_foundation", 0, 0, 0, W + 0.4, foundTop, D + 0.4, undefined, "stone");

	for (let i = 0; i < storeys; i++) {
		const floorY = level(i);
		const slabTag = `b_slab_${i + 1}`;
		// the ground slab is solid; upper slabs carry the stairwell
		slabWithHole(slabTag, floorY - SLAB, i === 0 ? undefined : stairHole, i === 0 ? "b_foundation" : `b_slab_${i}`);

		const wallH = sh;
		push(`b_wall_n_${i + 1}`, 0, floorY, -D / 2 + t / 2, W, wallH, t, slabTag);
		push(`b_wall_w_${i + 1}`, -W / 2 + t / 2, floorY, 0, t, wallH, D, slabTag);
		if (!cutaway) {
			push(`b_wall_s_${i + 1}`, 0, floorY, D / 2 - t / 2, W, wallH, t, slabTag);
			push(`b_wall_e_${i + 1}`, W / 2 - t / 2, floorY, 0, t, wallH, D, slabTag);
		}

		// interior partitions, kept clear of the stairwell
		const partX = cutaway ? -W * 0.18 : W * 0.18;
		push(`b_part_x_${i + 1}`, partX, floorY, 0, W * 0.55, wallH, t * 0.8, slabTag);
		push(`b_part_z_${i + 1}`, -W * 0.22, floorY, 0, t * 0.8, wallH, D * 0.6, slabTag);

		const bays = Math.trunc(finite(params.bays, "bays", 0));
		const count = bays > 0 ? Math.min(12, Math.max(1, bays)) : Math.max(1, Math.round(W / spacing));
		const countW = bays > 0 ? Math.min(12, Math.max(1, bays)) : Math.max(1, Math.round(D / spacing));
		const winW = Math.min((W / count) * 0.45, 1.4);
		const winD = Math.min((D / countW) * 0.45, 1.4);
		// openings sit in the wall thickness and break the outer face, so they read on every facade
		const pane = (tag: string, x: number, z: number, w: number, dep: number, host: string) =>
			push(tag, x, floorY + 0.9, z, w, 1.2, dep, host, "glass");

		for (let k = 0; k < count && detail !== "none"; k++) {
			const cx = -W / 2 + (W / count) * (k + 0.5);
			pane(`b_win_n_${i + 1}_${k + 1}`, cx, -D / 2 + t / 2, winW, t * 1.6, `b_wall_n_${i + 1}`);
			if (!cutaway) {
				pane(`b_win_s_${i + 1}_${k + 1}`, cx, D / 2 - t / 2, winW, t * 1.6, `b_wall_s_${i + 1}`);
			}
		}
		for (let k = 0; k < countW && detail !== "none"; k++) {
			const cz = -D / 2 + (D / countW) * (k + 0.5);
			pane(`b_win_w_${i + 1}_${k + 1}`, -W / 2 + t / 2, cz, t * 1.6, winD, `b_wall_w_${i + 1}`);
			if (!cutaway) {
				pane(`b_win_e_${i + 1}_${k + 1}`, W / 2 - t / 2, cz, t * 1.6, winD, `b_wall_e_${i + 1}`);
			}
		}
		if (detail === "relief") {
			const bandTop = floorY + wallH - 0.14;
			// string course along each kept facade
			push(`b_band_n_${i + 1}`, 0, bandTop, -D / 2, W, 0.14, t * 1.5, `b_wall_n_${i + 1}`, "stone");
			push(`b_band_w_${i + 1}`, -W / 2, bandTop, 0, t * 1.5, 0.14, D, `b_wall_w_${i + 1}`, "stone");
			if (!cutaway) {
				push(`b_band_s_${i + 1}`, 0, bandTop, D / 2, W, 0.14, t * 1.5, `b_wall_s_${i + 1}`, "stone");
				push(`b_band_e_${i + 1}`, W / 2, bandTop, 0, t * 1.5, 0.14, D, `b_wall_e_${i + 1}`, "stone");
			}
			// pilasters on the bay boundaries, projecting past the wall face
			for (let k = 0; k <= count; k++) {
				const px = -W / 2 + (W / count) * k;
				push(`b_pil_n_${i + 1}_${k}`, px, floorY, -D / 2, 0.12, wallH, t * 1.6, `b_wall_n_${i + 1}`, "stone");
				if (!cutaway) {
					push(`b_pil_s_${i + 1}_${k}`, px, floorY, D / 2, 0.12, wallH, t * 1.6, `b_wall_s_${i + 1}`, "stone");
				}
			}
			for (let k = 0; k <= countW; k++) {
				const pz = -D / 2 + (D / countW) * k;
				push(`b_pil_w_${i + 1}_${k}`, -W / 2, floorY, pz, t * 1.6, wallH, 0.12, `b_wall_w_${i + 1}`, "stone");
				if (!cutaway) {
					push(`b_pil_e_${i + 1}_${k}`, W / 2, floorY, pz, t * 1.6, wallH, 0.12, `b_wall_e_${i + 1}`, "stone");
				}
			}
			// sills under every opening
			for (let k = 0; k < count; k++) {
				const cx = -W / 2 + (W / count) * (k + 0.5);
				push(`b_sill_n_${i + 1}_${k + 1}`, cx, floorY + 0.84, -D / 2, winW + 0.16, 0.08, t * 1.6, `b_wall_n_${i + 1}`, "stone");
				if (!cutaway) {
					push(`b_sill_s_${i + 1}_${k + 1}`, cx, floorY + 0.84, D / 2, winW + 0.16, 0.08, t * 1.6, `b_wall_s_${i + 1}`, "stone");
				}
			}
		}
		// entrance: front facade when the house is closed, west facade in a cutaway
		if (i === 0) {
			if (cutaway) {
				push("b_entry", -W / 2 + t / 2, floorY, D * 0.28, t * 1.8, 2.03, 0.95, "b_wall_w_1", "accent");
			} else {
				push("b_entry", -W * 0.22, floorY, D / 2 - t / 2, 1.0, 2.03, t * 1.8, "b_wall_s_1", "accent");
			}
		}
		push(`b_door_${i + 1}`, -W * 0.22, floorY, 0, t * 0.9, 2.03, 0.81, `b_part_z_${i + 1}`, "accent");

		if (stairs && i < storeys - 1) {
			for (let r = 1; r <= risers; r++) {
				push(
					`b_stair_${i + 1}_${r}`,
					sx,
					floorY + (r - 1) * rise,
					zStart - r * run,
					1.0,
					rise,
					0.26,
					r === 1 ? slabTag : `b_stair_${i + 1}_${r - 1}`,
					"accent",
				);
			}
		}
	}

	const topTag = `b_slab_${storeys}`;
	if (cutaway) {
		push("b_parapet_n", 0, level(storeys), -D / 2, W + 0.3, 0.45, 0.3, topTag, "stone");
		push("b_parapet_s", 0, level(storeys), D / 2, W + 0.3, 0.45, 0.3, topTag, "stone");
		push("b_parapet_w", -W / 2, level(storeys), 0, 0.3, 0.45, D + 0.3, topTag, "stone");
	} else if (roof === "gable") {
		// two slabs meeting at a ridge along X; each is rotated so its inner edge is the ridge
		const over = 0.45;
		const run = D / 2 + over;
		const rise = Math.min(2.6, (D / 2) * 0.62);
		const L = Math.hypot(run, rise);
		const theta = (Math.atan2(rise, run) * 180) / Math.PI;
		const eave = level(storeys);
		for (const side of [1, -1] as const) {
			const partner = side === 1 ? "n" : "s";
			state.parts.push({
				tag: `b_gable_${partner}`,
				shape: "box",
				x: 0,
				y: eave + rise / 2 - 0.06,
				z: (side * run) / 2,
				w: W + over * 2,
				h: 0.14,
				d: L,
				material: "stone",
				host: topTag,
				rot: [side * theta, 0, 0],
			});
		}
		// ridge cap closes the seam at the cross point
		push("b_ridge", 0, eave + rise - 0.06, 0, W + over * 2, 0.14, 0.3, topTag, "stone");
	} else if (roof === "hip") {
		// four stepped rings: reads as a hipped roof without needing rotated geometry
		const roofH = Math.min(2.2, Math.min(W, D) * 0.28);
		const steps = 4;
		for (let k = 0; k < steps; k++) {
			const f = 1 - k / steps;
			const sh2 = roofH / steps;
			push(
				`b_roof_${k + 1}`,
				0,
				level(storeys) + k * sh2,
				0,
				(W + 0.8) * f,
				sh2,
				(D + 0.8) * f,
				k === 0 ? topTag : `b_roof_${k}`,
				"stone",
			);
		}
	} else {
		push("b_roof", 0, level(storeys), 0, W + 0.6, 0.25, D + 0.6, topTag, "stone");
	}

	const made = state.parts.filter(part => part.tag.startsWith("b_"));
	const stairNote = stairs ? `${risers} risers at ${rise.toFixed(3)} m, stairwell cut in upper slabs` : "no stair";
	return [
		`building: ${made.length} parts, ${W} x ${D}, ${storeys} storey(s), ${totalH.toFixed(2)} m tall, ` +
			`roof=${roof}, cutaway=${cutaway}`,
		`walls ${t} thick, floor levels ${Array.from({ length: storeys }, (_, i) => level(i).toFixed(2)).join(", ")}, ` +
			stairNote,
	].join("\n");
}

function addPart(state: SceneState, params: Scene3DParams): string {
	const tag = params.tag?.trim();
	if (!tag) throw new Error("tag is required for op=part");
	if (state.parts.some(part => part.tag === tag)) throw new Error(`part "${tag}" already exists`);
	const w = finite(params.w, "w", 0);
	const h = finite(params.h, "h", 0);
	const d = finite(params.d, "d", 0);
	if (w <= 0 || h <= 0 || d <= 0) throw new Error("w, h and d must be positive");
	const shape = params.shape ?? "box";
	const host = params.on === undefined ? undefined : byTag(state.parts, params.on);
	const mount = params.mount ?? "top";
	const at = Math.min(1, Math.max(0, finite(params.at, "at", 0.5)));
	let px = finite(params.x, "x", 0);
	let py = finite(params.y, "y", 0);
	let pz = finite(params.z, "z", 0);
	if (host) {
		px = host.x;
		py = host.y + host.h;
		pz = host.z;
		switch (mount) {
			case "bottom":
				py = host.y - h;
				break;
			case "left":
				px = host.x - (host.w + w) / 2;
				py = host.y + host.h * at - (params.align === "bottom" ? 0 : h / 2);
				break;
			case "right":
				px = host.x + (host.w + w) / 2;
				py = host.y + host.h * at - (params.align === "bottom" ? 0 : h / 2);
				break;
			case "front":
				pz = host.z + (host.d + d) / 2;
				py = host.y + host.h * at - (params.align === "bottom" ? 0 : h / 2);
				break;
			case "back":
				pz = host.z - (host.d + d) / 2;
				py = host.y + host.h * at - (params.align === "bottom" ? 0 : h / 2);
				break;
		}
	}
	const part: Scene3DPart = {
		tag,
		shape,
		x: px,
		y: py,
		z: pz,
		w,
		h,
		d,
		material: params.material ?? "stone",
		...(host ? { host: host.tag } : {}),
	};
	const topWidth = shape === "frustum" ? finite(params.topWidth, "topWidth", w) : undefined;
	if (topWidth !== undefined && (topWidth <= 0 || topWidth > w * 4)) {
		throw new Error("topWidth must be positive and at most 4x the base width");
	}
	const rx = params.rotX !== undefined ? finite(params.rotX, "rotX", 0) : undefined;
	const rz = params.rotZ !== undefined ? finite(params.rotZ, "rotZ", 0) : undefined;
	const rot = rx !== undefined || rz !== undefined ? ([rx ?? 0, 0, rz ?? 0] as const) : undefined;
	const record: Scene3DPart = {
		...part,
		...(topWidth !== undefined ? { topWidth } : {}),
		...(rot ? { rot } : {}),
	};
	if (params.color !== undefined) {
		state.parts.push({ ...record, color: params.color });
	} else {
		state.parts.push(record);
	}
	const taperNote = topWidth !== undefined ? ` top=${topWidth.toFixed(1)}` : "";
	return `${tag}: ${shape} ${w.toFixed(1)}x${h.toFixed(1)}x${d.toFixed(1)}${taperNote} at y=${part.y.toFixed(1)}`;
}

/** Every part either rests on the ground or names the part it is attached to. */
function unparentedParts(parts: readonly Scene3DPart[]): string[] {
	return parts.filter(part => part.host === undefined && part.y > 1e-3).map(part => part.tag);
}

export interface SceneProblem {
	readonly code:
		| "unparented"
		| "degenerate"
		| "occluder"
		| "below-ground"
		| "no-ground"
		| "camera-inside"
		| "stair-blocked";
	readonly parts: readonly string[];
	readonly message: string;
}

function boxOf(part: Scene3DPart) {
	return {
		x0: part.x - part.w / 2,
		x1: part.x + part.w / 2,
		y0: part.y,
		y1: part.y + part.h,
		z0: part.z - part.d / 2,
		z1: part.z + part.d / 2,
	};
}

function contains(part: Scene3DPart, point: [number, number, number], pad = 0.02): boolean {
	const b = boxOf(part);
	return (
		point[0] > b.x0 + pad &&
		point[0] < b.x1 - pad &&
		point[1] > b.y0 + pad &&
		point[1] < b.y1 - pad &&
		point[2] > b.z0 + pad &&
		point[2] < b.z1 - pad
	);
}

/** Deterministic coherence checks. Nothing here judges taste — only structural contradictions. */
function validateScene(parts: readonly Scene3DPart[]): SceneProblem[] {
	const problems: SceneProblem[] = [];
	const tags = (list: readonly Scene3DPart[]) => list.map(part => part.tag);

	const degenerate = parts.filter(part => part.w <= 0 || part.h <= 0 || part.d <= 0);
	if (degenerate.length > 0) {
		problems.push({
			code: "degenerate",
			parts: tags(degenerate),
			message: "zero or negative dimension",
		});
	}

	const unparented = unparentedParts(parts);
	if (unparented.length > 0) {
		problems.push({
			code: "unparented",
			parts: unparented,
			message: "above y=0 but attached to nothing",
		});
	}

	if (parts.length > 0) {
		const lowest = Math.min(...parts.map(part => part.y));
		if (lowest > 1e-3) {
			problems.push({ code: "no-ground", parts: [], message: "nothing sits on y = 0" });
		}
		const below = parts.filter(part => part.y < -1e-3);
		if (below.length > 0) {
			problems.push({
				code: "below-ground",
				parts: tags(below),
				message: "geometry extends below the ground plane",
			});
		}

		// A slab that covers the whole footprint near the top hides the interior from any
		// outside camera — the cutaway/roof contradiction.
		const maxX = Math.max(...parts.map(part => boxOf(part).x1));
		const minX = Math.min(...parts.map(part => boxOf(part).x0));
		const maxZ = Math.max(...parts.map(part => boxOf(part).z1));
		const minZ = Math.min(...parts.map(part => boxOf(part).z0));
		const top = Math.max(...parts.map(part => part.y + part.h));
		const spanX = maxX - minX;
		const spanZ = maxZ - minZ;
		// a roof is supposed to cover; only an untagged slab over a cutaway is a defect
		const roofTags = parts
			.filter(part => /roof|parapet/i.test(part.tag))
			.reduce((sum, part) => sum + part.w * part.d, 0);
		const occluders = parts.filter(part => {
			if (/roof|parapet/i.test(part.tag)) return false;
			if (roofTags > spanX * spanZ * 0.3) return false;
			const b = boxOf(part);
			const coversX = b.x1 - b.x0 >= spanX * 0.9;
			const coversZ = b.z1 - b.z0 >= spanZ * 0.9;
			return coversX && coversZ && part.y > (top - part.h) * 0.6 && part.h <= Math.max(spanX, spanZ) * 0.2;
		});
		if (occluders.length > 0) {
			problems.push({
				code: "occluder",
				parts: tags(occluders),
				message: "spans the whole footprint near the top and will hide the interior; omit it for a cutaway view",
			});
		}

		// a stair that arrives under a solid slab is a path to nowhere
		const stair = parts.filter(part => part.tag.includes("stair"));
		if (stair.length > 0) {
			const top = stair.reduce((a, b) => (a.y + a.h >= b.y + b.h ? a : b));
			const landing: [number, number, number] = [top.x, top.y + top.h + 0.05, top.z];
			const blocked = parts.filter(part => part !== top && contains(part, landing, 0.0));
			if (blocked.length > 0) {
				problems.push({
					code: "stair-blocked",
					parts: tags(blocked),
					message: `the stair arrives under ${blocked.map(p => p.tag).join(", ")}; cut a stairwell opening in that slab`,
				});
			}
		}

		const eye = defaultEye(parts);
		const inside = parts.filter(part => contains(part, eye));
		if (inside.length > 0) {
			problems.push({
				code: "camera-inside",
				parts: tags(inside),
				message: "the default camera eye is inside this part",
			});
		}
	}

	return problems;
}

/** Default eye before pushing it out of any solid. */
function defaultEye(parts: readonly Scene3DPart[]): [number, number, number] {
	const minX = Math.min(...parts.map(part => boxOf(part).x0));
	const maxX = Math.max(...parts.map(part => boxOf(part).x1));
	const minY = Math.min(...parts.map(part => part.y));
	const maxY = Math.max(...parts.map(part => part.y + part.h));
	const minZ = Math.min(...parts.map(part => boxOf(part).z0));
	const maxZ = Math.max(...parts.map(part => boxOf(part).z1));
	const cx = (minX + maxX) / 2;
	const cy = (minY + maxY) / 2;
	const cz = (minZ + maxZ) / 2;
	const r = Math.max(maxX - minX, maxY - minY, maxZ - minZ) || 1;
	return [cx + r * 1.6, cy + r * 0.8, cz + r * 2.0];
}

/** Camera position fitted to the subject's bounding sphere and kept outside every part. */
function frameCamera(parts: readonly Scene3DPart[]): [number, number, number] {
	const xs = parts.map(part => part.x);
	const ys = parts.map(part => part.y + part.h / 2);
	const zs = parts.map(part => part.z);
	const minX = Math.min(...parts.map(part => boxOf(part).x0));
	const maxX = Math.max(...parts.map(part => boxOf(part).x1));
	const minY = Math.min(...parts.map(part => part.y));
	const maxY = Math.max(...parts.map(part => part.y + part.h));
	const minZ = Math.min(...parts.map(part => boxOf(part).z0));
	const maxZ = Math.max(...parts.map(part => boxOf(part).z1));
	const centre: [number, number, number] = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
	const sx = maxX - minX;
	const sy = maxY - minY;
	const sz = maxZ - minZ;
	const radius = Math.max(0.5 * Math.hypot(sx, sy, sz), 1);
	const fov = (34 * Math.PI) / 180;
	const dist = (radius / Math.sin(fov / 2)) * 1.12;
	const dir: [number, number, number] = [0.55, 0.22, 0.81];
	const len = Math.hypot(...dir);
	let eye: [number, number, number] = [
		centre[0] + (dir[0] / len) * dist,
		centre[1] + (dir[1] / len) * dist,
		centre[2] + (dir[2] / len) * dist,
	];
	for (let step = 0; step < 40; step++) {
		if (!parts.some(part => contains(part, eye))) break;
		eye = [eye[0] * 1.15, eye[1] * 1.05, eye[2] * 1.15];
	}
	return eye;
}

function summarise(state: SceneState): string {
	if (state.parts.length === 0) return "scene3d: the scratchpad is empty";
	const lines = state.parts.map(part => {
		const detail = part.detail ? `  windows ${part.detail.rows}x${part.detail.cols}` : "";
		return (
			`${part.tag}  ${part.shape}  x=${part.x.toFixed(1)} y=${part.y.toFixed(1)} z=${part.z.toFixed(1)}` +
			`  w=${part.w.toFixed(1)} h=${part.h.toFixed(1)} d=${part.d.toFixed(1)}  ${part.material}${detail}`
		);
	});
	return [`scene3d: ${state.parts.length} parts`, ...lines].join("\n");
}

/** Cheap syntax validation of the generated scene script; returns an error string or null. */
function checkScript(source: string): string | null {
	const start = source.indexOf("window.__scene3d_start = function () {");
	const end = source.lastIndexOf("};");
	if (start === -1 || end <= start) return "generated scene script is missing its entry point";
	const body = source.slice(start + "window.__scene3d_start = function () {".length, end);
	try {
		new Function(body);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return null;
}

function html(state: SceneState): string {
	const eye = state.parts.length > 0 ? frameCamera(state.parts) : [0, 0, 0];
	// pick a canvas that matches the subject: a tower gets a portrait frame
	const bounds = state.parts.reduce(
		(acc, part) => {
			const b = boxOf(part);
			return {
				x0: Math.min(acc.x0, b.x0), x1: Math.max(acc.x1, b.x1),
				y0: Math.min(acc.y0, b.y0), y1: Math.max(acc.y1, b.y1),
				z0: Math.min(acc.z0, b.z0), z1: Math.max(acc.z1, b.z1),
			};
		},
		{ x0: 0, x1: 1, y0: 0, y1: 1, z0: 0, z1: 1 },
	);
	const spanY = bounds.y1 - bounds.y0;
	const spanXZ = Math.max(bounds.x1 - bounds.x0, bounds.z1 - bounds.z0);
	const portrait = spanY > 1.45 * spanXZ;
	const vw = portrait ? 720 : 960;
	const vh = portrait ? 960 : 600;
	const geometry: string[] = [];
	for (const part of state.parts) {
		const material =
			part.material === "accent"
				? `new THREE.MeshStandardMaterial({color:${JSON.stringify(part.color ?? "#c0705a")},roughness:0.6,metalness:0.15})`
				: part.material === "window"
					? "windowMat"
					: part.material === "glass"
						? "new THREE.MeshStandardMaterial({color:0x8fb6d9,roughness:0.16,metalness:0.65})"
						: part.material === "metal"
							? "new THREE.MeshStandardMaterial({color:0xc2c9d2,roughness:0.32,metalness:0.9})"
							: "new THREE.MeshStandardMaterial({color:0xd9d5cc,roughness:0.88,metalness:0.02})";
		const cx = part.x.toFixed(3);
		const cy = (part.y + part.h / 2).toFixed(3);
		const cz = part.z.toFixed(3);
		const w = part.w;
		const h = part.h;
		const d = part.d;
		const girthScale = d / w;
		switch (part.shape) {
			case "cylinder": {
				const r = w / 2;
				geometry.push(
					`add(new THREE.CylinderGeometry(${r.toFixed(3)},${r.toFixed(3)},${h.toFixed(3)},24),${material},${cx},${cy},${cz},null,null);`,
				);
				break;
			}
			case "sphere":
				geometry.push(
					`add(new THREE.SphereGeometry(0.5,24,16),${material},${cx},${cy},${cz},[${w.toFixed(3)},${h.toFixed(3)},${d.toFixed(3)}],null);`,
				);
				break;
			case "capsule": {
				const r = w / 2;
				const body = Math.max(h - w, 0.01);
				geometry.push(
					`add(new THREE.CapsuleGeometry(${r.toFixed(3)},${body.toFixed(3)},8,16),${material},${cx},${cy},${cz},[1,1,${girthScale.toFixed(3)}],null);`,
				);
				break;
			}
			case "cone":
				geometry.push(
					`add(new THREE.ConeGeometry(${(w / 2).toFixed(3)},${h.toFixed(3)},24),${material},${cx},${cy},${cz},[1,1,${girthScale.toFixed(3)}],null);`,
				);
				break;
			case "frustum": {
				const bottom = w / Math.SQRT2;
				const top = (part.topWidth ?? w) / Math.SQRT2;
				geometry.push(
					`add(new THREE.CylinderGeometry(${top.toFixed(3)},${bottom.toFixed(3)},${h.toFixed(3)},4),${material},${cx},${cy},${cz},[1,1,${girthScale.toFixed(3)}],[0,${(Math.PI / 4).toFixed(4)},0]);`,
				);
				break;
			}
			default:
				geometry.push(
					`add(new THREE.BoxGeometry(${w.toFixed(3)},${h.toFixed(3)},${d.toFixed(3)}),${material},${cx},${cy},${cz},null,${part.rot ? `[${part.rot.map(v => ((v * Math.PI) / 180).toFixed(4)).join(",")}]` : "null"});`,
				);
		}
		if (!part.detail) continue;
		const { rows, cols } = part.detail;
		const pitchX = part.w / cols;
		// leave a sill margin at the bottom and a head margin at the top so the grid
		// never bleeds through a cornice or the slab above
		const margin = Math.min(1.6, part.h * 0.12);
		const usableH = Math.max(part.h - margin * 2, 0.4);
		const pitchY = usableH / rows;
		for (let row = 0; row < rows; row++) {
			for (let col = 0; col < cols; col++) {
				const x = part.x - part.w / 2 + col * pitchX + pitchX / 2;
				const y = part.y + margin + row * pitchY + pitchY * 0.45;
				const z = part.z + part.d / 2 + 0.02;
				geometry.push(
					`add(new THREE.BoxGeometry(${(pitchX * 0.52).toFixed(3)},${(pitchY * 0.5).toFixed(3)},${(part.d * 0.04).toFixed(3)}),windowMat,${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)},null,null);`,
				);
			}
		}
	}

	return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;background:#0a0e17}</style></head>
<body>
<script>
// three.js is loaded defensively: a local copy first (works offline), then three CDNs.
// If every source fails the page says so instead of rendering a blank canvas.
(function () {
	const sources = [
		"three.min.js",
		"https://unpkg.com/three@0.160.0/build/three.min.js",
		"https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js",
		"https://cdnjs.cloudflare.com/ajax/libs/three.js/0.160.0/three.min.js",
	];
	let i = 0;
	function next() {
		if (i >= sources.length) {
			document.body.innerHTML =
				'<pre style="color:#ff8a8a;font:13px ui-monospace,monospace;padding:24px;white-space:pre-wrap">' +
				"three.js could not be loaded. Place three.min.js next to this file, or open it with network access. " +
				"Tried: " + sources.join(", ") + "</pre>";
			return;
		}
		const s = document.createElement("script");
		s.src = sources[i++];
		s.onload = () => window.__scene3d_start && window.__scene3d_start();
		s.onerror = next;
		document.head.appendChild(s);
	}
	next();
})();
</script>
<script>
window.__scene3d_start = function () {
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1220);
const camera = new THREE.PerspectiveCamera(34, ${vw}/${vh}, 0.5, 40000);
const renderer = new THREE.WebGLRenderer({antialias:true});
renderer.setSize(${vw}, ${vh});
renderer.shadowMap.enabled = true;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.appendChild(renderer.domElement);

scene.add(new THREE.HemisphereLight(0xbcd4ff, 0x1a2230, 1.15));
const key = new THREE.DirectionalLight(0xfff2d8, 2.4);
key.castShadow = true;
key.shadow.bias = -0.0004;
key.shadow.normalBias = 0.03;
scene.add(key);
const rim = new THREE.DirectionalLight(0x7fa8ff, 1.1);
rim.position.set(-900, 600, -800);
scene.add(rim);

const ground = new THREE.Mesh(new THREE.PlaneGeometry(9000, 9000),
  new THREE.MeshStandardMaterial({color:0x1b2330, roughness:0.95}));
ground.rotation.x = -Math.PI/2; ground.receiveShadow = true; scene.add(ground);

const windowMat = new THREE.MeshStandardMaterial(
  {color:0xffd27a, emissive:0xffb347, emissiveIntensity:1.15, roughness:0.4});
const boxes = [];
function add(g, m, x, y, z, scale, rot){
  const mesh = new THREE.Mesh(g, m);
  mesh.position.set(x, y, z);
  if (scale) mesh.scale.set(scale[0], scale[1], scale[2]);
  if (rot) mesh.rotation.set(rot[0], rot[1], rot[2]);
  mesh.castShadow = true; mesh.receiveShadow = true;
  scene.add(mesh); boxes.push(mesh);
}
${geometry.join("\n")}
const bbox = new THREE.Box3();
boxes.forEach(b => bbox.expandByObject(b));
const c = bbox.getCenter(new THREE.Vector3());
const s = bbox.getSize(new THREE.Vector3());
const r = Math.max(s.x, s.y, s.z);
scene.fog = new THREE.Fog(0x0b1220, r * 3.4, r * 11);
key.position.set(r * 1.1, r * 2.2, r * 1.4);
key.shadow.mapSize.set(2048, 2048);
key.shadow.camera.left = -r * 1.3; key.shadow.camera.right = r * 1.3;
key.shadow.camera.top = r * 1.3; key.shadow.camera.bottom = -r * 0.4;
key.shadow.camera.updateProjectionMatrix();
ground.position.y = bbox.min.y - 0.01;
// eye computed in TS: guaranteed outside every part, so a large box cannot swallow the camera
camera.position.set(${eye[0].toFixed(3)}, ${eye[1].toFixed(3)}, ${eye[2].toFixed(3)});
camera.lookAt(c.x, c.y + s.y * 0.03, c.z);
renderer.render(scene, camera);
};
</script></body></html>
`;
}

export class Scene3DTool implements AgentTool<typeof scene3dSchema, Scene3DDetails> {
	readonly name = "scene3d";
	readonly approval = "write" as const;
	readonly label = "Scene3D";
	readonly summary = "Build a parametric 3D scene; the tool computes every derived dimension";
	readonly description: string;
	readonly parameters = scene3dSchema;
	readonly concurrency = "exclusive";
	readonly strict = true;
	readonly loadMode = "discoverable";

	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(scene3dDescription);
	}

	async execute(
		_toolCallId: string,
		params: Scene3DParams,
		_signal?: AbortSignal,
	): Promise<AgentToolResult<Scene3DDetails>> {
		const state = stateFor(this.session);
		try {
			let text: string;
			switch (params.op) {
				case "massing":
					text = buildMassing(state, params);
					break;
				case "windows":
					text = addWindows(state, params);
					break;
				case "cornice":
					text = addCornice(state, params);
					break;
				case "door":
					text = addDoor(state, params);
					break;
				case "mast":
					text = addMast(state, params);
					break;
				case "building":
					text = buildBuilding(state, params);
					break;
				case "figure":
					text = buildFigure(state, params);
					break;
				case "part":
					text = addPart(state, params);
					break;
				case "view":
					text = summarise(state);
					break;
				case "validate": {
					const problems = validateScene(state.parts);
					if (problems.length === 0) {
						text = `scene3d: ${state.parts.length} parts, no structural problems`;
						break;
					}
					text = [
						`scene3d: ${problems.length} problem${problems.length === 1 ? "" : "s"}`,
						...problems.map(
							problem =>
								`  ${problem.code}: ${problem.message}` +
								(problem.parts.length > 0 ? ` (${problem.parts.join(", ")})` : ""),
						),
					].join("\n");
					break;
				}
				case "reset":
					state.parts = [];
					text = "scene3d: scratchpad cleared";
					break;
				case "emit": {
					if (state.parts.length === 0) throw new Error("nothing to emit; build a scene first");
					const problems = validateScene(state.parts);
					const blocker = problems.find(
						problem => problem.code === "stair-blocked" || problem.code === "degenerate",
					);
					if (blocker) {
						throw new Error(
							`refusing to emit — ${blocker.code}: ${blocker.message}` +
								(blocker.parts.length > 0 ? ` (${blocker.parts.join(", ")})` : ""),
						);
					}
					const loose = unparentedParts(state.parts);
					if (loose.length > 0) {
						throw new Error(
							`${loose.length} part(s) are attached to nothing: ${loose.join(", ")}. ` +
								'Give each one `on: "<tag>"` and, for a limb or a face feature, ' +
								'`mount: "left" | "right" | "front" | "back" | "bottom"`, or place it on y = 0.',
						);
					}
					const path = params.path?.trim() || "scene3d.html";
					const source = html(state);
					const syntaxError = checkScript(source);
					if (syntaxError) {
						throw new Error(`generated scene script does not parse: ${syntaxError}`);
					}
					await Bun.write(path, source);
					text =
						`scene3d: wrote ${state.parts.length} parts to ${path}` +
						(problems.length > 0
							? `\nvalidate: ${problems.length} warning(s)\n` +
								problems
									.map(problem => `  ${problem.code}: ${problem.message}`)
									.join("\n")
							: "\nvalidate: no structural problems");
					return {
						content: [{ type: "text", text }],
						details: { parts: state.parts, path },
					};
				}
			}
			if (state.parts.length > MAX_PARTS) throw new Error(`scene exceeds ${MAX_PARTS} parts`);
			if (params.op === "building" || params.op === "figure" || params.op === "massing") {
				text = `${text}\nnext: keep adding pieces, then call scene3d op="emit" — the scene is not written until emit returns a path`;
			}
			return { content: [{ type: "text", text }], details: { parts: state.parts } };
		} catch (error) {
			return {
				content: [
					{
						type: "text",
						text: `scene3d: ${error instanceof Error ? error.message : String(error)}`,
					},
				],
				details: { parts: state.parts },
				isError: true,
			};
		}
	}
}
