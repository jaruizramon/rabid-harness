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

const Op = type('"massing" | "windows" | "cornice" | "door" | "mast" | "figure" | "part" | "view" | "reset" | "emit"');
const Build = type('"slim" | "regular" | "heavy"');
const Shape = type('"box" | "sphere" | "capsule" | "cone" | "frustum"');
const Material = type('"stone" | "glass" | "metal" | "window" | "accent"');

const scene3dSchema = type({
	op: Op,
	"build?": Build.describe("figure: limb and torso thickness"),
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
	"at?": type("number").describe("0-1 position along that face; for left/right/front/back it is the height fraction"),
	"rows?": type("number").describe("window rows"),
	"cols?": type("number").describe("window columns"),
	"height?": type("number").describe("figure: total height (default 8); cornice/door/mast: piece height"),
	"width?": type("number").describe("piece width (door, mast)"),
	"overhang?": type("number").describe("cornice overhang past the host face"),
	"tag?": type("string").describe("part tag, required for op=part"),
	"shape?": Shape.describe("box (default), sphere, capsule, cone, frustum"),
	"topWidth?": type("number").describe("frustum: width of the top face; defaults to w"),
	"x?": type("number").describe("part centre x"),
	"y?": type("number").describe("part bottom-face height"),
	"z?": type("number").describe("part centre z"),
	"w?": type("number").describe("part width (diameter for round shapes)"),
	"h?": type("number").describe("part height"),
	"d?": type("number").describe("part depth (girth for capsule/cone)"),
	"path?": type("string").describe("where to write the html on emit (default scene3d.html)"),
});

type Scene3DParams = typeof scene3dSchema.infer;

export interface Scene3DPart {
	readonly tag: string;
	readonly shape: "box" | "cylinder" | "sphere" | "capsule" | "cone" | "frustum";
	readonly topWidth?: number;
	readonly host?: string;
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
				py = host.y + host.h * at - h / 2;
				break;
			case "right":
				px = host.x + (host.w + w) / 2;
				py = host.y + host.h * at - h / 2;
				break;
			case "front":
				pz = host.z + (host.d + d) / 2;
				py = host.y + host.h * at - h / 2;
				break;
			case "back":
				pz = host.z - (host.d + d) / 2;
				py = host.y + host.h * at - h / 2;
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
	const record: Scene3DPart = { ...part, ...(topWidth !== undefined ? { topWidth } : {}) };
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

function html(state: SceneState): string {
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
					`add(new THREE.CylinderGeometry(${r.toFixed(3)},${r.toFixed(3)},${h.toFixed(3)},24),${material},${cx},${cy},${cz});`,
				);
				break;
			}
			case "sphere":
				geometry.push(
					`add(new THREE.SphereGeometry(0.5,24,16),${material},${cx},${cy},${cz},${w.toFixed(3)},${h.toFixed(3)},${d.toFixed(3)});`,
				);
				break;
			case "capsule": {
				const r = w / 2;
				const body = Math.max(h - w, 0.01);
				geometry.push(
					`add(new THREE.CapsuleGeometry(${r.toFixed(3)},${body.toFixed(3)},8,16),${material},${cx},${cy},${cz},1,1,${girthScale.toFixed(3)});`,
				);
				break;
			}
			case "cone":
				geometry.push(
					`add(new THREE.ConeGeometry(${(w / 2).toFixed(3)},${h.toFixed(3)},24),${material},${cx},${cy},${cz},1,1,${girthScale.toFixed(3)});`,
				);
				break;
			case "frustum": {
				const bottom = w / Math.SQRT2;
				const top = (part.topWidth ?? w) / Math.SQRT2;
				geometry.push(
					`add(new THREE.CylinderGeometry(${top.toFixed(3)},${bottom.toFixed(3)},${h.toFixed(3)},4),${material},${cx},${cy},${cz},1,1,${girthScale.toFixed(3)},${(Math.PI / 4).toFixed(4)});`,
				);
				break;
			}
			default:
				geometry.push(
					`add(new THREE.BoxGeometry(${w.toFixed(3)},${h.toFixed(3)},${d.toFixed(3)}),${material},${cx},${cy},${cz});`,
				);
		}
		if (!part.detail) continue;
		const { rows, cols } = part.detail;
		const pitchX = part.w / cols;
		const pitchY = part.h / rows;
		for (let row = 0; row < rows; row++) {
			for (let col = 0; col < cols; col++) {
				const x = part.x - part.w / 2 + col * pitchX + pitchX / 2;
				const y = part.y + row * pitchY + pitchY * 0.45;
				const z = part.z + part.d / 2;
				geometry.push(
					`add(new THREE.BoxGeometry(${(pitchX * 0.52).toFixed(3)},${(pitchY * 0.5).toFixed(3)},${(part.d * 0.04).toFixed(3)}),windowMat,${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)});`,
				);
			}
		}
	}

	return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;background:#0a0e17}</style></head>
<body>
<script src="https://unpkg.com/three@0.160.0/build/three.min.js"></script>
<script>
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1220);
const camera = new THREE.PerspectiveCamera(34, 960/600, 1, 20000);
const renderer = new THREE.WebGLRenderer({antialias:true});
renderer.setSize(960, 600);
renderer.shadowMap.enabled = true;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.appendChild(renderer.domElement);

scene.add(new THREE.HemisphereLight(0xbcd4ff, 0x1a2230, 1.15));
const key = new THREE.DirectionalLight(0xfff2d8, 2.4);
key.castShadow = true;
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
function add(g, m, x, y, z, sx, sy, sz, ry){
  const mesh = new THREE.Mesh(g, m);
  mesh.position.set(x, y, z);
  if (sx !== undefined) mesh.scale.set(sx, sy, sz);
  if (ry !== undefined) mesh.rotation.y = ry;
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
key.shadow.camera.left = -r * 1.3; key.shadow.camera.right = r * 1.3;
key.shadow.camera.top = r * 1.3; key.shadow.camera.bottom = -r * 0.4;
key.shadow.camera.updateProjectionMatrix();
ground.position.y = bbox.min.y - 0.01;
const dist = r * 1.75;
camera.position.set(c.x + dist * 0.62, c.y + dist * 0.30, c.z + dist * 0.78);
camera.lookAt(c.x, c.y + s.y * 0.03, c.z);
renderer.render(scene, camera);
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
				case "figure":
					text = buildFigure(state, params);
					break;
				case "part":
					text = addPart(state, params);
					break;
				case "view":
					text = summarise(state);
					break;
				case "reset":
					state.parts = [];
					text = "scene3d: scratchpad cleared";
					break;
				case "emit": {
					if (state.parts.length === 0) throw new Error("nothing to emit; build a scene first");
					const loose = unparentedParts(state.parts);
					if (loose.length > 0) {
						throw new Error(
							`${loose.length} part(s) are attached to nothing: ${loose.join(", ")}. ` +
								'Give each one `on: "<tag>"` and, for a limb or a face feature, ' +
								'`mount: "left" | "right" | "front" | "back" | "bottom"`, or place it on y = 0.',
						);
					}
					const path = params.path?.trim() || "scene3d.html";
					await Bun.write(path, html(state));
					text = `scene3d: wrote ${state.parts.length} parts to ${path}`;
					return {
						content: [{ type: "text", text }],
						details: { parts: state.parts, path },
					};
				}
			}
			if (state.parts.length > MAX_PARTS) throw new Error(`scene exceeds ${MAX_PARTS} parts`);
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
