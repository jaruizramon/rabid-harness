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
import { screenshotHtmlFile } from "./browser/screenshot-html";
import {
	type ResolvedStyle,
	type StyleName,
	STYLE_NAMES,
	bayGrid,
	isStyleName,
	reliefDepth,
	resolveStyle,
} from "./scene3d-styles";

const MAX_TIERS = 8;
const MIN_TIERS = 1;
const MAX_CELLS = 600;
/**
 * A generated city is hundreds of small parts, and the model never types them:
 * the cap protects hand-built scenes from runaway batches, not the generator.
 */
const MAX_PARTS = 600;
/** Block-grid limits for `city`: 24 a side is a large district, still one call. */
const MAX_BLOCKS = 24;
/** Scene ceiling for a generated city; the model never types these parts. */
const MAX_CITY_PARTS = 3000;
/** Floor-to-floor used by the city generator: real mid-rise, and the facade pitch follows it. */
const CITY_STOREY = 3.6;
/**
 * A slab laid on the ground is not floating: roads, sidewalks and plinths sit a
 * few centimetres above y = 0 to avoid z-fighting with the renderer's ground
 * plane. Anything within this many scene units of y = 0 counts as grounded.
 */
const GROUND_EPSILON = 0.5;
/** A part named with `on` must touch its host this closely. */
const CONTACT_EPSILON = 0.05;
/** Cornice projection in metres; a 40% rule on a 200 m tower is a 10 m ledge. */
const MAX_CORNICE_OVERHANG = 1.2;

const Op = type(
	'"city" | "massing" | "windows" | "cornice" | "door" | "mast" | "carve" | "slice" | "curve" | "building" | "figure" | "part" | "view" | "validate" | "reset" | "emit"',
);
const Build = type('"slim" | "regular" | "heavy"');
const Shape = type('"box" | "sphere" | "capsule" | "cone" | "frustum" | "wedge" | "dome"');
const Material = type('"stone" | "glass" | "metal" | "window" | "accent"');

/** One entry of a batched `op: "part"` call. Same fields as a single part. */
const PartSpec = type({
	tag: type("string").describe("unique tag for this piece"),
	"shape?": Shape,
	"w?": type("number").describe("width (diameter for round shapes)"),
	"h?": type("number").describe("height; sphere defaults to w"),
	"d?": type("number").describe("depth/girth; round shapes default to w"),
	"x?": type("number").describe("centre x"),
	"y?": type("number").describe("bottom-face height"),
	"z?": type("number").describe("centre z"),
	"on?": type("string").describe("tag of the part this piece attaches to"),
	"mount?": type('"top" | "bottom" | "left" | "right" | "front" | "back"'),
	"align?": type('"center" | "bottom"'),
	"at?": type("number"),
	"material?": Material,
	"color?": type("string"),
	"topWidth?": type("number"),
	"sides?": type("number"),
	"high?": type('"front" | "back" | "left" | "right"'),
	"lift?": type("number"),
	"profile?": type('"onion" | "bell" | "hemisphere" | "ogee" | "pointed"'),
	"rotX?": type("number"),
	"rotY?": type("number"),
	"rotZ?": type("number"),
});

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
	"blocks?": type("number").describe(`city: square grid of blocks per side, 1-${MAX_BLOCKS} (default 4)`),
	"blocksX?": type("number").describe(`city: blocks along x, 1-${MAX_BLOCKS}; overrides the square grid`),
	"blocksZ?": type("number").describe(`city: blocks along z, 1-${MAX_BLOCKS}; overrides the square grid`),
	"blockSize?": type("number").describe("city: block edge in scene units, 30-160 (default 70)"),
	"streetWidth?": type("number").describe("city: street width in scene units, 8-40 (default 18)"),
	"seed?": type("number").describe("city: layout seed; the same seed always builds the same city (default 1)"),
	"parks?": type("number").describe("city: blocks turned into parks, default 1"),
	"density?": type("number").describe("city: share of lots that carry a building, 0.2-1 (default 0.9)"),
	"tiers?": type("number").describe(`stacked tiers, ${MIN_TIERS}-${MAX_TIERS}`),
	"style?": type(
		'"art-deco" | "beaux-arts" | "gothic" | "romanesque" | "victorian" | "brutalist" | "international" | "contemporary" | "vernacular" | "industrial" | "mediterranean" | "japanese"',
	).describe(
		`architectural style; sets tiers, taper, corners, crown, base, roof, opening rhythm and ornament. One of: ${STYLE_NAMES.join(", ")}`,
	),
	"planRatio?": type("number").describe("plan depth over plan width (massing), default 0.62"),
	"corners?": type('"square" | "chamfer" | "round"').describe(
		"massing: vertical edge treatment; a style overrides it",
	),
	"crown?": type('"flat" | "parapet" | "cornice" | "stepped" | "spire"').describe(
		"massing: top treatment; a style overrides it",
	),
	"base?": type('"plain" | "plinth" | "arcade" | "shopfront" | "rusticated"').describe(
		"massing: ground treatment; a style overrides it",
	),
	"sides?": type("number").describe("part: polygon sides for shape=frustum, 3-24 (8 makes a chamfered tower)"),
	"baseWidth?": type("number").describe("width of the lowest tier, in scene units"),
	"taper?": type("number").describe("width of each tier over the one below, 0.6-0.95"),
	"totalHeight?": type("number").describe("height of the whole stack"),
	"material?": Material.describe("surface family; accent uses `color`"),
	"color?": type("string").describe(
		"hex colour (#rrggbb or #rgb), used when material is accent. A 0x-prefixed string is accepted and normalised; anything else is rejected",
	),
	"on?": type("string").describe("tag of the part this piece attaches to"),
	"mount?": type('"top" | "bottom" | "left" | "right" | "front" | "back"').describe(
		"which face of `on` this part attaches to (default top)",
	),
	"align?": type('"center" | "bottom"').describe(
		"side mounts: anchor the part's centre (default) or its bottom face at `at`",
	),
	"at?": type("number").describe("0-1 position along that face; for left/right/front/back it is the height fraction"),
	"side?": type('"front" | "back" | "left" | "right"').describe(
		"carve: which vertical face of `on` the opening is cut into (default front)",
	),
	"bottom?": type("number").describe("carve: distance from the host's base to the opening's bottom (default 30%)"),
	"high?": type('"front" | "back" | "left" | "right"').describe(
		"wedge: side where the ramp is tallest (default front)",
	),
	"lift?": type("number").describe("wedge: height of the low edge above the part's base (default 0)"),
	"profile?": type('"onion" | "bell" | "hemisphere" | "ogee" | "pointed"').describe(
		"dome: revolution profile — onion (bulge then point), bell, hemisphere, ogee or pointed",
	),
	"drop?": type("number").describe("slice/curve: height lost across the ramp or the arc (default 25% of the height)"),
	"angle?": type("number").describe("slice: descent in degrees instead of `drop`"),
	"segments?": type("number").describe("curve: segments along the arc, 2-64"),
	"radius?": type("number").describe("curve: radius of the arc"),
	"sweep?": type("number").describe("curve: arc sweep in degrees, default 90"),
	"start?": type("number").describe("curve: start angle in degrees"),

	"depth?": type("number").describe("carve: how deep the opening cuts; omit to cut through the host"),
	"rows?": type("number").describe("window rows"),
	"cols?": type("number").describe("window columns"),
	"height?": type("number").describe("figure: total height (default 8); cornice/door/mast: piece height"),
	"width?": type("number").describe("piece width (door, mast)"),
	"overhang?": type("number").describe("cornice overhang past the host face"),
	"tag?": type("string").describe(
		"part: unique tag. building/massing/figure: base tag; passing it allows another group and prefixes every generated tag",
	),
	"shape?": Shape.describe("box (default), sphere, capsule, cone, frustum"),
	"topWidth?": type("number").describe("frustum: width of the top face; defaults to w"),
	"rotX?": type("number").describe("rotation about X in degrees (pitched roofs, ramps)"),
	"rotY?": type("number").describe("rotation about Y in degrees (turns the part or a whole building/massing)"),
	"rotZ?": type("number").describe("rotation about Z in degrees"),
	"detail?": type('"none" | "openings" | "relief"').describe(
		"building: facade detail budget — openings only, or openings plus pilasters, sills and string courses",
	),
	"x?": type("number").describe("centre x. Explicit values win over the position derived from `on`"),
	"y?": type("number").describe("bottom-face height (the piece spans y..y+h). Explicit values win over `on`"),
	"z?": type("number").describe("centre z. Explicit values win over the position derived from `on`"),
	"w?": type("number").describe("part width (diameter for round shapes); building: footprint width"),
	"h?": type("number").describe("part height"),
	"d?": type("number").describe("part depth (girth for round shapes); building: footprint depth"),
	"parts?": PartSpec.array()
		.atLeastLength(1)
		.atMostLength(MAX_PARTS)
		.describe("part: batch of pieces; each entry takes the same fields as a single part"),
	"preview?": type("boolean").describe(
		"emit: return street-level and aerial screenshots of the written scene (default false)",
	),
	"path?": type("string").describe("where to write the html on emit (default scene3d.html)"),
});

type Scene3DParams = typeof scene3dSchema.infer;

/**
 * Declared field names. ArkType passes unknown keys through, so a stray `d_z`
 * used to be dropped without an error and the part landed at z=0 — 153 buildings
 * on one line. Rejecting the key is the only honest answer.
 */
const SCHEMA_KEYS: ReadonlySet<string> = new Set(
	Object.keys(
		(scene3dSchema as unknown as { toJsonSchema(): { properties?: Record<string, unknown> } }).toJsonSchema()
			.properties ?? {},
	),
);
const PART_KEYS: ReadonlySet<string> = new Set(
	Object.keys(
		(PartSpec as unknown as { toJsonSchema(): { properties?: Record<string, unknown> } }).toJsonSchema().properties ??
			{},
	),
);

/**
 * Fields each op actually reads. A declared field can still be wrong for the op
 * (`width` belongs to a door, not to a city grid), and ignoring it silently
 * builds the default instead of what was asked for.
 */
const OP_FIELDS: Record<string, ReadonlySet<string>> = {
	city: new Set([
		"op",
		"tag",
		"x",
		"z",
		"blocks",
		"blocksX",
		"blocksZ",
		"blockSize",
		"streetWidth",
		"seed",
		"parks",
		"density",
		"detail",
	]),
	massing: new Set([
		"op",
		"tag",
		"x",
		"z",
		"rotY",
		"style",
		"tiers",
		"taper",
		"planRatio",
		"corners",
		"crown",
		"base",
		"baseWidth",
		"totalHeight",
		"material",
		"detail",
	]),
	building: new Set([
		"op",
		"tag",
		"x",
		"z",
		"rotY",
		"w",
		"d",
		"storeys",
		"storeyHeight",
		"wallThickness",
		"cutaway",
		"roof",
		"stairs",
		"windowSpacing",
		"bays",
		"style",
		"detail",
		"material",
		"height",
		"base",
		"tiers",
	]),
	figure: new Set(["op", "tag", "x", "z", "rotY", "height", "build", "fingers", "face"]),
	part: new Set([
		"op",
		"tag",
		"shape",
		"w",
		"h",
		"d",
		"x",
		"y",
		"z",
		"on",
		"mount",
		"align",
		"at",
		"material",
		"color",
		"topWidth",
		"sides",
		"high",
		"lift",
		"profile",
		"rotX",
		"rotY",
		"rotZ",
		"parts",
	]),
	windows: new Set(["op", "on", "rows", "cols"]),
	cornice: new Set(["op", "on", "height", "overhang", "material"]),
	door: new Set(["op", "on", "width", "height", "color"]),
	mast: new Set(["op", "on", "height", "width", "material"]),
	carve: new Set(["op", "on", "side", "width", "height", "bottom", "depth"]),
	slice: new Set(["op", "on", "side", "drop", "angle"]),
	curve: new Set([
		"op",
		"tag",
		"x",
		"y",
		"z",
		"segments",
		"radius",
		"sweep",
		"start",
		"w",
		"h",
		"d",
		"material",
		"color",
	]),
	emit: new Set(["op", "path", "preview"]),
	view: new Set(["op", "tag"]),
	validate: new Set(["op"]),
	reset: new Set(["op"]),
};

/** Reject a declared field that this op does not read, naming what the op takes. */
function rejectInapplicableFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, op: string): void {
	const extra = Object.keys(value).filter(key => !allowed.has(key));
	if (extra.length === 0) return;
	const valid = [...allowed].filter(key => key !== "op" && value[key] === undefined);
	throw new Error(
		`op=${op}: field${extra.length === 1 ? "" : "s"} ${extra.map(key => `"${key}"`).join(", ")} ` +
			`${extra.length === 1 ? "does" : "do"} not apply; this op takes ${valid.join(", ")}`,
	);
}

/** Reject a field the schema never declared, naming the closest declared one. */
function rejectUnknownFields(value: Record<string, unknown>, known: ReadonlySet<string>, where: string): void {
	const unknown = Object.keys(value).filter(key => !known.has(key));
	if (unknown.length === 0) return;
	const describe = (key: string): string => {
		const suffix = [...known].filter(candidate => key.endsWith(candidate)).sort((a, b) => b.length - a.length)[0];
		const prefix = [...known].filter(candidate => key.startsWith(candidate)).sort((a, b) => b.length - a.length)[0];
		const near = suffix ?? prefix;
		return near === undefined ? `"${key}"` : `"${key}" (did you mean "${near}"?)`;
	};
	throw new Error(`${where}: unknown field${unknown.length === 1 ? "" : "s"} ${unknown.map(describe).join(", ")}`);
}

export interface Scene3DPart {
	readonly tag: string;
	readonly shape: "box" | "cylinder" | "sphere" | "capsule" | "cone" | "frustum" | "chamfered" | "wedge" | "dome";
	readonly topWidth?: number;
	readonly sides?: number;
	/** wedge: the side where the ramp is tallest */
	readonly high?: "front" | "back" | "left" | "right";
	/** wedge: height of the low edge above the part's base */
	readonly lift?: number;
	/** dome: revolution profile */
	readonly profile?: "onion" | "bell" | "hemisphere" | "ogee" | "pointed";
	/** absolute corner cut depth for shape=chamfered */
	readonly chamfer?: number;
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
	readonly detail?: {
		rows: number;
		cols: number;
		windowW?: number;
		windowH?: number;
		/** span of the grid on the front face; defaults to w */
		width?: number;
		/** span of the grid on the side face; defaults to d */
		depth?: number;
		/** front, or both faces the default camera sees */
		faces?: "front" | "corner";
		/** lit openings read as night glazing; dark ones as punched voids */
		tone?: "lit" | "dark";
		/**
		 * How far the glazing sits behind the facade. Non-zero carves the wall into a
		 * recessed core plus a facade frame, so windows are holes rather than boxes
		 * bolted onto the surface.
		 */
		recess?: number;
	};
	/**
	 * A ground surface (road, pad, path, lawn) rather than a modelled feature. Its
	 * thickness is a rendering hint, not a dimension anyone reads, so the sliver
	 * rule skips it.
	 */
	readonly ground?: boolean;
}

export interface Scene3DDetails {
	readonly parts: readonly Scene3DPart[];
	readonly path?: string;
	readonly cells?: number;
	/** Views rendered when `emit` was called with preview=true. */
	readonly previews?: readonly string[];
}

interface SceneState {
	parts: Scene3DPart[];
	/** the resolved style of the current massing, so later pieces keep its proportions */
	style?: ResolvedStyle;
	/** scene part ceiling; `city` raises it for a large grid */
	limit: number;
	/** the file `emit` last wrote, so `view` can report real state after a compaction */
	lastEmit?: { path: string; parts: number };
}

const SCENES = new WeakMap<ToolSession, SceneState>();

function stateFor(session: ToolSession): SceneState {
	let state = SCENES.get(session);
	if (!state) {
		state = { parts: [], limit: MAX_PARTS };
		SCENES.set(session, state);
	}
	return state;
}

function finite(value: number | undefined, name: string, fallback: number): number {
	const resolved = value ?? fallback;
	if (!Number.isFinite(resolved)) throw new Error(`${name} must be a finite number`);
	return resolved;
}

/**
 * three.js `Color` accepts `#rrggbb` and numbers, and renders anything else as
 * white after a console warning. A scene full of `"0x8B7355"` therefore loses its
 * entire palette without failing. Colours are parsed here and always emitted as
 * `#rrggbb`, so an invalid one is a rejected call, not a white city.
 */
function normalizeColor(value: string, name = "color"): string {
	const raw = value.trim();
	const body = raw.startsWith("0x") || raw.startsWith("0X") ? raw.slice(2) : raw.replace(/^#/, "");
	if (!/^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(body)) {
		throw new Error(
			`${name} "${value}" is not a hex colour; use #rrggbb or #rgb (three.js renders anything else as white)`,
		);
	}
	const full =
		body.length === 3
			? body
					.split("")
					.map(digit => digit + digit)
					.join("")
			: body;
	return `#${full.toLowerCase()}`;
}

/**
 * Revolution profiles for domes, normalised to (radius 0-1, height 0-1). A lathe
 * is the only honest way to build a bulbous onion dome; a frustum can only taper.
 */
const DOME_PROFILES: Record<string, readonly (readonly [number, number])[]> = {
	hemisphere: [
		[1, 0],
		[0.98, 0.12],
		[0.92, 0.3],
		[0.8, 0.5],
		[0.62, 0.68],
		[0.42, 0.82],
		[0.22, 0.93],
		[0.08, 0.98],
		[0, 1],
	],
	onion: [
		[0.6, 0],
		[0.85, 0.06],
		[1.02, 0.16],
		[1.12, 0.3],
		[1.08, 0.44],
		[0.92, 0.58],
		[0.66, 0.72],
		[0.4, 0.84],
		[0.18, 0.93],
		[0.05, 0.98],
		[0, 1],
	],
	bell: [
		[0.86, 0],
		[0.98, 0.1],
		[1, 0.22],
		[0.97, 0.36],
		[0.88, 0.52],
		[0.72, 0.68],
		[0.5, 0.82],
		[0.28, 0.92],
		[0.1, 0.98],
		[0, 1],
	],
	ogee: [
		[0.8, 0],
		[0.95, 0.1],
		[1, 0.22],
		[0.94, 0.36],
		[1.01, 0.5],
		[0.95, 0.62],
		[0.7, 0.76],
		[0.4, 0.88],
		[0.14, 0.96],
		[0, 1],
	],
	pointed: [
		[1, 0],
		[0.92, 0.15],
		[0.78, 0.35],
		[0.6, 0.55],
		[0.42, 0.72],
		[0.26, 0.86],
		[0.12, 0.95],
		[0, 1],
	],
};

/** Diffuse colour of a material family; facade frames are tinted with the wall they carry. */
function materialHex(material: string, color: string | undefined): string {
	switch (material) {
		case "accent":
			return color ?? "#c0705a";
		case "glass":
			return "#8fb6d9";
		case "metal":
			return "#c2c9d2";
		case "window":
			return "#ffd27a";
		default:
			return "#d9d5cc";
	}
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

/**
 * Group placement for `building`/`massing`/`figure`: an explicit base tag turns
 * every generated tag into `<base>_<tag>`, and `x`/`z`/`rotY` move the group as
 * a unit. Undefined when the call carries no placement, which keeps every
 * single-subject scene's tags byte-identical to before.
 */
interface GroupPlacement {
	readonly base: string;
	readonly dx: number;
	readonly dz: number;
	readonly rotY: number;
}

function groupPlacement(params: Scene3DParams, fallback: string): GroupPlacement | undefined {
	const tag = params.tag?.trim();
	const dx = params.x === undefined ? undefined : finite(params.x, "x", 0);
	const dz = params.z === undefined ? undefined : finite(params.z, "z", 0);
	const rotY = params.rotY === undefined ? undefined : finite(params.rotY, "rotY", 0);
	if (tag === undefined && dx === undefined && dz === undefined && rotY === undefined) return undefined;
	return {
		base: tag !== undefined && tag.length > 0 ? tag : fallback,
		dx: dx ?? 0,
		dz: dz ?? 0,
		rotY: rotY ?? 0,
	};
}

/** Build a group, then prefix its tags and move/rotate it as one unit. */
function placeGroup(state: SceneState, placement: GroupPlacement | undefined, build: () => string): string {
	if (!placement) return build();
	if (state.parts.some(part => part.tag.startsWith(`${placement.base}_`))) {
		throw new Error(`tag "${placement.base}" is already used; pass a different tag`);
	}
	const styleBefore = state.style;
	const before = state.parts.length;
	let text: string;
	try {
		text = build();
	} catch (error) {
		state.parts.length = before;
		state.style = styleBefore;
		throw error;
	}
	const added = state.parts.splice(before);
	const rename = new Map<string, string>();
	for (const part of added) rename.set(part.tag, `${placement.base}_${part.tag}`);
	const radians = (placement.rotY * Math.PI) / 180;
	const cos = Math.cos(radians);
	const sin = Math.sin(radians);
	for (const part of added) {
		const x = placement.rotY === 0 ? part.x : part.x * cos - part.z * sin;
		const z = placement.rotY === 0 ? part.z : part.x * sin + part.z * cos;
		const rx = part.rot?.[0] ?? 0;
		const ry = (part.rot?.[1] ?? 0) + placement.rotY;
		const rz = part.rot?.[2] ?? 0;
		state.parts.push({
			...part,
			tag: rename.get(part.tag)!,
			...(part.host ? { host: rename.get(part.host) ?? part.host } : {}),
			x: x + placement.dx,
			z: z + placement.dz,
			...(rx !== 0 || ry !== 0 || rz !== 0 ? { rot: [rx, ry, rz] as const } : {}),
		});
	}
	const where =
		`x=${placement.dx.toFixed(1)} z=${placement.dz.toFixed(1)}` +
		(placement.rotY === 0 ? "" : ` rotY=${placement.rotY.toFixed(1)}`);
	return (
		`${text}\nplaced ${added.length} parts at ${where}; ` +
		`every generated tag is prefixed with "${placement.base}_"`
	);
}

/** True when two axis-aligned boxes touch or overlap within `epsilon` on every axis. */
function touches(a: Scene3DPart, b: Scene3DPart, epsilon = CONTACT_EPSILON): boolean {
	const A = boxOf(a);
	const B = boxOf(b);
	return (
		A.x0 <= B.x1 + epsilon &&
		B.x0 <= A.x1 + epsilon &&
		A.y0 <= B.y1 + epsilon &&
		B.y0 <= A.y1 + epsilon &&
		A.z0 <= B.z1 + epsilon &&
		B.z0 <= A.z1 + epsilon
	);
}

/**
 * Dimensions a free-form part needs, per shape. A sphere is not required to
 * repeat its diameter three times; a box is. The error names the missing field
 * so a small model can fix the call instead of guessing.
 */
function partDimensions(
	shape: Scene3DPart["shape"],
	params: Scene3DParams,
): { readonly w: number; readonly h: number; readonly d: number } {
	const w = params.w;
	if (w === undefined || !Number.isFinite(w) || w <= 0) throw new Error("w must be a positive number");
	const h = params.h ?? (shape === "sphere" ? w : undefined);
	if (h === undefined || !Number.isFinite(h) || h <= 0) {
		throw new Error(`h must be a positive number for shape=${shape}`);
	}
	const d =
		params.d ??
		(shape === "sphere" || shape === "capsule" || shape === "cone" || shape === "frustum" || shape === "dome"
			? w
			: undefined);
	if (d === undefined || !Number.isFinite(d) || d <= 0) {
		throw new Error(`d must be a positive number for shape=${shape}`);
	}
	return { w, h, d };
}

function buildMassing(state: SceneState, params: Scene3DParams): string {
	const placement = groupPlacement(params, "tower");
	if (state.parts.length > 0 && !placement) {
		throw new Error("massing already built; pass tag (and x/z) to build another, or use op=part");
	}
	return placeGroup(state, placement, () => buildMassingGroup(state, params));
}

function buildMassingGroup(state: SceneState, params: Scene3DParams): string {
	const style: ResolvedStyle | undefined =
		params.style !== undefined && isStyleName(params.style)
			? resolveStyle(params.style, {
					tiers: params.tiers,
					taper: params.taper,
					planRatio: params.planRatio,
					corners: params.corners,
					crown: params.crown,
					base: params.base,
					material: params.material,
					detail: params.detail,
				})
			: undefined;
	const tiers = Math.trunc(style ? style.tiers : finite(params.tiers, "tiers", 6));
	const base = finite(params.baseWidth, "baseWidth", 200);
	const taper = style ? style.taper : finite(params.taper, "taper", 0.8);
	const total = finite(params.totalHeight, "totalHeight", 1000);
	const planRatio = style ? style.planRatio : finite(params.planRatio, "planRatio", 0.62);
	if (tiers < MIN_TIERS || tiers > MAX_TIERS) throw new Error(`tiers must be ${MIN_TIERS}-${MAX_TIERS}`);
	if (taper < 0.5 || taper > 1) throw new Error("taper must be 0.5-1");
	if (planRatio < 0.25 || planRatio > 1.4) throw new Error("planRatio must be 0.25-1.4");
	if (base < 12 || base > 600) throw new Error("baseWidth must be 12-600");
	if (total < 40 || total > 5000) throw new Error("totalHeight must be 40-5000");

	const material = params.material ?? style?.material ?? "stone";
	if (style) state.style = style;
	// one storey is a tenth of the plan width, so the facade rhythm is scale-free:
	// a 48-wide tower reads as thirty 4.8-unit floors, a 200-wide block as fifty 20-unit ones.
	// The floor never drops below 2.6 units, or a narrow landmark turns into a pinstripe.
	const storey = Math.max(base * 0.1, 2.6);
	const weights = tierWeights(tiers);
	const scale = total / weights.reduce((sum, weight) => sum + weight, 0);
	let y = 0;
	const rows: string[] = [];
	const tiersBuilt: { tag: string; w: number; h: number; y: number; d: number }[] = [];

	// ground treatment: a skirt that is the only thing at street level
	if (style && style.base !== "plain") {
		const skirtH = Math.min(storey * (style.base === "arcade" ? 2 : 1.2), total * 0.12);
		const skirtW = base * 1.04;
		const skirtD = skirtW * planRatio;
		state.parts.push({
			tag: "base_skirt",
			shape: "box",
			x: 0,
			y: 0,
			z: 0,
			w: skirtW,
			h: skirtH,
			d: skirtD,
			material: style.base === "shopfront" ? "glass" : material,
			...(style.base === "arcade" || style.base === "shopfront"
				? {
						detail: {
							rows: 1,
							cols: Math.max(3, Math.round(skirtW / (storey * 1.1))),
							windowH: skirtH * 0.62,
							recess: Math.min(0.18, Math.min(skirtW, skirtD) * 0.02),
						},
					}
				: {}),
		});
		y = skirtH;
		rows.push(`base_skirt (${style.base})  h=${skirtH.toFixed(1)}`);
	}

	for (let index = 0; index < tiers; index++) {
		const w = base * taper ** index;
		const h = weights[index]! * scale;
		const d = w * planRatio;
		const tag = `tier${index + 1}`;
		const host = index === 0 ? (y > 0 ? "base_skirt" : undefined) : `tier${index}`;
		const tierH = h - (index === 0 ? y : 0);
		const tierStoreys = Math.max(1, Math.round(tierH / storey));
		const cut = style?.corners === "chamfer" ? Math.min(w, d) * 0.06 : 0;
		const grid = style ? bayGrid(w - 2 * cut, tierH / tierStoreys, style) : undefined;
		const tone = style?.opening === "recessed" || style?.opening === "sawtooth" ? "dark" : "lit";
		const chamfered = cut > 0;
		state.parts.push({
			tag,
			shape: chamfered ? "chamfered" : "box",
			...(chamfered ? { chamfer: cut } : {}),
			x: 0,
			y,
			z: 0,
			w,
			h: tierH,
			d,
			material,
			...(host ? { host } : {}),
			...(grid
				? {
						detail: {
							rows: tierStoreys,
							cols: grid.bays,
							windowW: grid.windowWidth,
							windowH: grid.windowHeight,
							width: w - 2 * cut,
							depth: d - 2 * cut,
							faces: "corner",
							tone,
							recess: Math.min(0.18, Math.min(w, d) * 0.02),
						},
					}
				: {}),
		});
		rows.push(
			`${tag}  w=${w.toFixed(1)}  y=${y.toFixed(1)}  h=${tierH.toFixed(1)}  top=${(y + tierH).toFixed(1)}` +
				(grid ? `  ·  ${tierStoreys}x${grid.bays} windows already attached` : ""),
		);
		tiersBuilt.push({ tag, w, h: tierH, y, d });
		y += tierH;
	}

	const top = tiersBuilt[tiersBuilt.length - 1]!;
	// vertical ornament on the two visible faces, taking its positions from the same bay
	// grid as the windows so the two rhythms cannot drift apart
	const ornament = style?.ornament;
	if (style && (ornament === "fluting" || ornament === "pilaster" || ornament === "buttress")) {
		const width = ornament === "fluting" ? Math.max(base * 0.012, 0.02) : Math.max(base * 0.04, 0.05);
		for (const tier of tiersBuilt) {
			const storeys = Math.max(1, Math.round(tier.h / storey));
			const cut = Math.min(tier.w, tier.d) * (style.corners === "chamfer" ? 0.06 : 0);
			const flat = tier.w - 2 * cut;
			const sideFlat = tier.d - 2 * cut;
			const grid = bayGrid(flat, tier.h / storeys, style);
			const depth = reliefDepth(grid.pitch, style);
			const projection = depth + 0.04;
			const h = tier.h * (ornament === "buttress" ? 0.98 : 0.94);
			// each face carries as many flutes as the shared pitch fits, and the end ones are
			// inset by half a flute so none hangs off the chamfer cut
			const place = (span: number, count: number, k: number) =>
				Math.max(-span / 2 + width / 2, Math.min(span / 2 - width / 2, -span / 2 + (span / count) * k));
			const sideCount = Math.max(1, Math.round(sideFlat / grid.pitch));
			// ornament runs the full perimeter: a blank face on a fluted tower reads as unfinished
			const runs = [
				{
					tag: "n",
					span: flat,
					count: grid.bays,
					x: (v: number) => v,
					y: () => tier.d / 2 + depth / 2 - 0.02,
					w: width,
					d: projection,
				},
				{
					tag: "s",
					span: flat,
					count: grid.bays,
					x: (v: number) => v,
					y: () => -tier.d / 2 - depth / 2 + 0.02,
					w: width,
					d: projection,
				},
				{
					tag: "e",
					span: sideFlat,
					count: sideCount,
					x: () => tier.w / 2 + depth / 2 - 0.02,
					y: (v: number) => v,
					w: projection,
					d: width,
				},
				{
					tag: "w",
					span: sideFlat,
					count: sideCount,
					x: () => -tier.w / 2 - depth / 2 + 0.02,
					y: (v: number) => v,
					w: projection,
					d: width,
				},
			];
			for (const run of runs) {
				for (let k = 0; k <= run.count; k++) {
					const v = place(run.span, run.count, k);
					state.parts.push({
						tag: `${ornament}_${run.tag}_${tier.tag}_${k}`,
						shape: "box",
						x: run.x(v),
						y: tier.y,
						z: run.y(v),
						w: run.w,
						h,
						d: run.d,
						material,
						host: tier.tag,
					});
				}
			}
		}
	}

	if (style && style.crown !== "flat") {
		const capW = top.w;
		const capD = top.d;
		const capY = top.y + top.h;
		const unit = storey * 0.5;
		if (style.crown === "cornice") {
			const over = capW * 0.05;
			state.parts.push({
				tag: "crown_cornice",
				shape: "box",
				x: 0,
				y: capY - unit,
				z: 0,
				w: capW + over * 2,
				h: unit,
				d: capD + over * 2,
				material,
				host: top.tag,
			});
		} else if (style.crown === "stepped") {
			const steps = [
				{ w: 0.7, h: 0.9 },
				{ w: 0.46, h: 0.7 },
				{ w: 0.26, h: 0.55 },
			];
			let stepY = capY;
			for (const [index, step] of steps.entries()) {
				const sw = capW * step.w;
				state.parts.push({
					tag: `crown_step_${index + 1}`,
					shape: "frustum",
					sides: 8,
					topWidth: sw,
					x: 0,
					y: stepY,
					z: 0,
					w: sw,
					h: unit * step.h,
					d: capD * step.w,
					material,
					host: index === 0 ? top.tag : `crown_step_${index}`,
				});
				stepY += unit * step.h;
			}
		} else if (style.crown === "spire") {
			state.parts.push({
				tag: "crown_spire",
				shape: "frustum",
				sides: 8,
				topWidth: capW * 0.06,
				x: 0,
				y: capY,
				z: 0,
				w: capW * 0.55,
				h: unit * 3,
				d: capD * 0.55,
				material,
				host: top.tag,
			});
		} else {
			const t2 = Math.max(capW * 0.02, 0.03);
			const parapet = [
				{ tag: "n", x: 0, z: -capD / 2 + t2 / 2, w: capW, d: t2 },
				{ tag: "s", x: 0, z: capD / 2 - t2 / 2, w: capW, d: t2 },
				{ tag: "w", x: -capW / 2 + t2 / 2, z: 0, w: t2, d: capD },
				{ tag: "e", x: capW / 2 - t2 / 2, z: 0, w: t2, d: capD },
			];
			for (const piece of parapet) {
				state.parts.push({
					tag: `crown_parapet_${piece.tag}`,
					shape: "box",
					x: piece.x,
					y: capY,
					z: piece.z,
					w: piece.w,
					h: unit,
					d: piece.d,
					material,
					host: top.tag,
				});
			}
		}
	}

	const header = style
		? `massing: ${style.rule.label} — ${style.rule.reads}\n  ${tiers} tier${tiers === 1 ? "" : "s"}, ${planRatio.toFixed(2)} plan ratio, ${style.corners} corners, ${style.crown} crown, ${style.base} base, ${style.opening} openings, ${style.ornament} ornament`
		: `massing: ${tiers} tiers, total height ${y.toFixed(1)}`;
	const notes = style && style.notes.length > 0 ? ["", ...style.notes.map(note => `note: ${note}`)] : [];
	return [header, ...rows, ...notes].join("\n");
}

function addWindows(state: SceneState, params: Scene3DParams): string {
	const host = byTag(state.parts, params.on);
	let rows = Math.trunc(finite(params.rows, "rows", 0));
	let cols = Math.trunc(finite(params.cols, "cols", 0));
	if (rows < 1 || cols < 1) throw new Error("rows and cols must be >= 1");
	const notes: string[] = [];
	// with a style in play, the grid is not free: a pane keeps the style's proportion and a
	// bay keeps the style's pitch, so asking for more cells trades them against coherence
	const style = state.style;
	if (style) {
		const requestedCols = cols;
		const faceWidth = host.detail?.width ?? host.w;
		const pitchTarget = style.bayPitch * (host.h / Math.max(rows, 1));
		cols = Math.max(1, Math.round(faceWidth / pitchTarget));
		if (cols !== requestedCols) {
			notes.push(`cols ${requestedCols} -> ${cols}: ${style.rule.label} bay pitch is ${pitchTarget.toFixed(1)}`);
		}
		const usable = host.h * 0.9;
		const pitchX = faceWidth / cols;
		const winW = Math.min(pitchX * 0.52, pitchX * 0.86);
		const requestedRows = rows;
		rows = Math.max(1, Math.min(60, Math.round(usable / ((winW * style.aspect) / 0.55))));
		if (rows !== requestedRows) {
			notes.push(
				`rows ${requestedRows} -> ${rows}: ${style.rule.label} panes are ${style.aspect.toFixed(1)}:1, ` +
					`so this height fits ${rows} storeys, not ${requestedRows}`,
			);
		}
	}
	if (rows * cols > MAX_CELLS) throw new Error(`window grid exceeds ${MAX_CELLS} cells`);
	const faceWidth = host.detail?.width ?? host.w;
	const updated: Scene3DPart = {
		...host,
		detail: {
			...host.detail,
			rows,
			cols,
			faces: "corner",
			windowW: (faceWidth / cols) * 0.52,
			windowH: host.h * 0.9 * (0.55 / rows),
		},
	};
	state.parts[state.parts.indexOf(host)] = updated;
	const pitchX = faceWidth / cols;
	const pitchY = (host.h * 0.9) / rows;
	return [
		`windows on ${host.tag}: ${rows}x${cols} = ${rows * cols} cells`,
		`pitch ${pitchX.toFixed(2)} x ${pitchY.toFixed(2)} units (computed; the renderer expands the grid)`,
		...notes,
	].join("\n");
}

function addCornice(state: SceneState, params: Scene3DParams): string {
	const host = byTag(state.parts, params.on);
	const height = finite(params.height, "height", Math.min(host.h * 0.1, 12));
	const maxOverhang = Math.min(host.w * 0.4, MAX_CORNICE_OVERHANG);
	const overhang = finite(params.overhang, "overhang", Math.min(host.w * 0.05, MAX_CORNICE_OVERHANG));
	if (height <= 0 || height > host.h) throw new Error("cornice height must fit inside the host");
	if (overhang < 0 || overhang > maxOverhang) {
		throw new Error(`overhang must be 0-${maxOverhang.toFixed(1)} for this host; a cornice is a ledge, not a roof`);
	}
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
		color: normalizeColor(params.color ?? "#20262e"),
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

/** Turn a box into a ramp: its top descends toward `side` by `drop`. */
function slicePart(state: SceneState, params: Scene3DParams): string {
	const host = byTag(state.parts, params.on);
	if (host.shape !== "box" || host.rot) {
		throw new Error(
			`slice needs an unrotated box; "${host.tag}" is a ${host.shape}${host.rot ? " with rotation" : ""}`,
		);
	}
	if (host.detail) throw new Error(`"${host.tag}" carries a window grid; slice a plain part`);
	const side = params.side ?? "front";
	const span = side === "front" || side === "back" ? host.d : host.w;
	const drop =
		params.drop !== undefined
			? finite(params.drop, "drop", 0)
			: params.angle !== undefined
				? Math.tan((Math.min(80, Math.max(1, finite(params.angle, "angle", 30))) * Math.PI) / 180) * span
				: host.h * 0.25;
	if (drop <= 0 || drop >= host.h) {
		throw new Error(`drop must be between 0 and ${host.h.toFixed(1)} for a ${host.h.toFixed(1)}-high host`);
	}
	const high: "front" | "back" | "left" | "right" =
		side === "front" ? "back" : side === "back" ? "front" : side === "left" ? "right" : "left";
	state.parts[state.parts.indexOf(host)] = { ...host, shape: "wedge", high, lift: host.h - drop };
	return (
		`slice: ${host.tag} is now a ramp — ${host.h.toFixed(1)} high on ${high}, ` +
		`${(host.h - drop).toFixed(1)} on ${side} (drop ${drop.toFixed(2)} over ${span.toFixed(1)})`
	);
}

/**
 * An arc of segments around a centre: a curved wall, road, bench run or terrace.
 * Segment length follows the arc, so the joints close without the caller doing
 * trigonometry.
 */
function addCurve(state: SceneState, params: Scene3DParams): string {
	const tag = params.tag?.trim() || "arc";
	if (state.parts.some(part => part.tag.startsWith(`${tag}_`))) {
		throw new Error(`tag "${tag}" is already used; pass a different tag`);
	}
	const segments = Math.max(2, Math.min(64, Math.trunc(finite(params.segments, "segments", 8))));
	const radius = finite(params.radius, "radius", 0);
	if (radius <= 0) throw new Error("radius must be positive for curve");
	const sweep = Math.min(360, Math.max(1, finite(params.sweep, "sweep", 90)));
	const start = finite(params.start, "start", 0);
	const arc = (2 * Math.PI * radius * sweep) / 360;
	// a hair over the arc length so neighbouring segments butt instead of gap
	const length = params.w === undefined ? (arc / segments) * 1.04 : finite(params.w, "w", 0);
	if (length <= 0) throw new Error("w must be positive for curve");
	const h = finite(params.h, "h", 1);
	const d = finite(params.d, "d", Math.max(length * 0.25, 0.2));
	const material = params.material ?? "stone";
	const color = params.color === undefined ? undefined : normalizeColor(params.color);
	const x = finite(params.x, "x", 0);
	const y = finite(params.y, "y", 0);
	const z = finite(params.z, "z", 0);
	const pieces: Scene3DPart[] = [];
	for (let index = 0; index < segments; index++) {
		const theta = start + (sweep * (index + 0.5)) / segments;
		const radians = (theta * Math.PI) / 180;
		pieces.push({
			tag: `${tag}_${index + 1}`,
			shape: "box",
			x: x + radius * Math.cos(radians),
			y,
			z: z + radius * Math.sin(radians),
			w: length,
			h,
			d,
			material,
			...(color !== undefined ? { color } : {}),
			rot: [0, -(90 + theta), 0],
		});
	}
	state.parts.push(...pieces);
	return (
		`curve: ${segments} segments of ${length.toFixed(2)} on r=${radius} (${sweep}°), ` +
		`tags ${tag}_1..${tag}_${segments}`
	);
}

/**
 * Punch a rectangular opening through an unrotated box. The host is replaced by the
 * wall around the hole (plus the slab behind a blind niche), so the opening is empty
 * space — a pane laid on a face is decoration, this is architecture.
 */
function carveOpening(state: SceneState, params: Scene3DParams): string {
	const host = byTag(state.parts, params.on);
	const face = params.side ?? "front";
	if (host.shape !== "box" || host.rot) {
		throw new Error(
			`carve needs an unrotated box; "${host.tag}" is a ${host.shape}${host.rot ? " with rotation" : ""}`,
		);
	}
	if (host.detail) {
		throw new Error(`"${host.tag}" carries a window grid; carve a plain part, then add windows to the pieces`);
	}
	const width = finite(params.width, "width", 0);
	if (width <= 0) throw new Error("width is required for carve");
	const alongSpan = face === "front" || face === "back" ? host.w : host.d;
	const thickness = face === "front" || face === "back" ? host.d : host.w;
	const height = finite(params.height, "height", Math.min(host.h * 0.7, Math.max(width * 1.8, 0.6)));
	const bottom = params.bottom === undefined ? host.h * 0.3 : finite(params.bottom, "bottom", 0);
	const depth = params.depth === undefined ? thickness : finite(params.depth, "depth", thickness);
	const along = Math.min(1, Math.max(0, finite(params.at, "at", 0.5)));
	if (width >= alongSpan) throw new Error(`opening ${width} wide does not fit a ${alongSpan}-wide face`);
	if (height >= host.h) throw new Error(`opening ${height} high does not fit a ${host.h}-high host`);
	if (bottom < 0 || bottom + height > host.h + 1e-6) {
		throw new Error("the opening does not fit between the host's base and head");
	}
	if (depth <= 0 || depth > thickness + 1e-6) throw new Error(`depth must be 0-${thickness}`);
	const clash = state.parts.find(part => part.tag.startsWith(`${host.tag}_cut`));
	if (clash) throw new Error(`"${host.tag}" is already carved (${clash.tag} exists)`);

	const pieces: Scene3DPart[] = [];
	const push = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => {
		if (x1 - x0 <= 0.01 || y1 - y0 <= 0.01 || z1 - z0 <= 0.01) return;
		pieces.push({
			tag: `${host.tag}_cut${pieces.length + 1}`,
			shape: "box",
			x: host.x + (x0 + x1) / 2,
			y: host.y + y0,
			z: host.z + (z0 + z1) / 2,
			w: x1 - x0,
			h: y1 - y0,
			d: z1 - z0,
			material: host.material,
			...(host.color !== undefined ? { color: host.color } : {}),
			...(host.host !== undefined ? { host: host.host } : {}),
		});
	};

	const x0 = -host.w / 2;
	const x1 = host.w / 2;
	const z0 = -host.d / 2;
	const z1 = host.d / 2;
	const centre = face === "front" || face === "back" ? x0 + along * host.w : z0 + along * host.d;
	const hole0 = centre - width / 2;
	const hole1 = centre + width / 2;
	const bottomY = bottom;
	const topY = bottom + height;
	const through = depth >= thickness - 1e-6;

	if (face === "front" || face === "back") {
		const cut0 = face === "front" ? z1 - depth : z0;
		const cut1 = face === "front" ? z1 : z0 + depth;
		push(x0, hole0, 0, host.h, cut0, cut1);
		push(hole1, x1, 0, host.h, cut0, cut1);
		push(hole0, hole1, 0, bottomY, cut0, cut1);
		push(hole0, hole1, topY, host.h, cut0, cut1);
		// a niche keeps the wall behind the opening
		if (!through) {
			if (face === "front") push(x0, x1, 0, host.h, z0, cut0);
			else push(x0, x1, 0, host.h, cut1, z1);
		}
	} else {
		const cut0 = face === "right" ? x1 - depth : x0;
		const cut1 = face === "right" ? x1 : x0 + depth;
		push(cut0, cut1, 0, host.h, z0, hole0);
		push(cut0, cut1, 0, host.h, hole1, z1);
		push(cut0, cut1, 0, bottomY, hole0, hole1);
		push(cut0, cut1, topY, host.h, hole0, hole1);
		if (!through) {
			if (face === "right") push(x0, cut0, 0, host.h, z0, z1);
			else push(cut1, x1, 0, host.h, z0, z1);
		}
	}

	// a piece above the ground is held by whatever piece it touches: the wall around
	// an opening is one structure, not four floating slabs
	const anchored = pieces.map(piece => {
		if (piece.host !== undefined || piece.y <= GROUND_EPSILON) return piece;
		const support = pieces.find(other => other !== piece && touches(other, piece));
		return support ? { ...piece, host: support.tag } : piece;
	});
	// replace the host in place so the scratchpad keeps its order
	state.parts.splice(state.parts.indexOf(host), 1, ...anchored);
	return (
		`carve: ${width.toFixed(1)} x ${height.toFixed(1)} opening on ${face} of ${host.tag}` +
		` (${through ? "through" : `${depth.toFixed(2)} deep`}) -> ${pieces.length} pieces: ` +
		pieces.map(piece => piece.tag).join(", ")
	);
}

/** A whole human body from the 8-head canon. Every ratio lives here, not in the model. */
function buildFigure(state: SceneState, params: Scene3DParams): string {
	const placement = groupPlacement(params, "figure");
	if (!placement && state.parts.some(part => part.tag.startsWith("figure"))) {
		throw new Error("a figure already exists; pass tag (and x/z) to add another, or reset");
	}
	return placeGroup(state, placement, () => buildFigureGroup(state, params));
}

function buildFigureGroup(state: SceneState, params: Scene3DParams): string {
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
	const placement = groupPlacement(params, "building");
	if (!placement && state.parts.some(part => part.tag.startsWith("b_"))) {
		throw new Error("a building already exists; pass tag (and x/z) to add another, or reset");
	}
	return placeGroup(state, placement, () => buildBuildingGroup(state, params));
}

function buildBuildingGroup(state: SceneState, params: Scene3DParams): string {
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

	const style: ResolvedStyle | undefined =
		params.style !== undefined && isStyleName(params.style)
			? resolveStyle(params.style, {
					tiers: params.tiers,
					roof: params.roof,
					base: params.base,
					material: params.material,
					detail: params.detail,
				})
			: undefined;
	const styleRoof = style?.roof === "flat" || style?.roof === "sawtooth" ? "flat" : style ? "hip" : undefined;
	const cutaway = params.cutaway === true;
	const roof: "flat" | "hip" | "gable" =
		params.roof === "flat" ? "flat" : params.roof === "gable" ? "gable" : (styleRoof ?? "hip");
	const detail: "none" | "openings" | "relief" =
		params.detail === "none" ? "none" : params.detail === "relief" ? "relief" : "openings";
	const stairs = params.stairs !== false;
	const spacing = finite(params.windowSpacing, "windowSpacing", 2.4);
	// the style's bay grid decides how many openings a facade carries and how big they are;
	// without a style the old spacing rule applies unchanged
	const gridW = style ? bayGrid(W, sh, style) : undefined;
	const gridD = style ? bayGrid(D, sh, style) : undefined;
	const sillY = gridW ? Math.max(0.55, sh * 0.3) : 0.9;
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
		const inset = 0.01;
		const x0 = -W / 2 + inset;
		const x1 = W / 2 - inset;
		const z0 = -D / 2 + inset;
		const z1 = D / 2 - inset;
		if (!hole) {
			push(tag, 0, y, 0, W - 0.02, SLAB, D - 0.02, host);
			return;
		}
		const hx0 = Math.max(x0, Math.min(hole.x0, x1));
		const hx1 = Math.max(x0, Math.min(hole.x1, x1));
		const hz0 = Math.max(z0, Math.min(hole.z0, z1));
		const hz1 = Math.max(z0, Math.min(hole.z1, z1));
		// strip behind the opening, then in front of it, then the two flanks beside it
		push(`${tag}_a`, 0, y, (z0 + hz0) / 2, x1 - x0, SLAB, hz0 - z0, host);
		push(`${tag}_b`, 0, y, (hz1 + z1) / 2, x1 - x0, SLAB, z1 - hz1, host);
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

	const plinth = style !== undefined && style.base !== "plain" ? 0.35 : 0.2;
	push("b_foundation", 0, 0, 0, W + plinth * 2, foundTop, D + plinth * 2, undefined, "stone");

	for (let i = 0; i < storeys; i++) {
		const floorY = level(i);
		const slabTag = `b_slab_${i + 1}`;
		// the ground slab is solid; upper slabs carry the stairwell
		slabWithHole(slabTag, floorY - SLAB, i === 0 ? undefined : stairHole, i === 0 ? "b_foundation" : `b_slab_${i}`);

		const wallH = sh;
		push(`b_wall_n_${i + 1}`, 0, floorY, -D / 2 + t / 2, W - 2 * t, wallH, t, slabTag);
		push(`b_wall_w_${i + 1}`, -W / 2 + t / 2, floorY, 0, t, wallH, D, slabTag);
		if (!cutaway) {
			push(`b_wall_s_${i + 1}`, 0, floorY, D / 2 - t / 2, W - 2 * t, wallH, t, slabTag);
			push(`b_wall_e_${i + 1}`, W / 2 - t / 2, floorY, 0, t, wallH, D, slabTag);
		}

		// interior partitions, kept clear of the stairwell
		const partX = cutaway ? -W * 0.18 : W * 0.18;
		push(`b_part_x_${i + 1}`, partX, floorY, 0, W * 0.55, wallH, t * 0.8, slabTag);
		push(`b_part_z_${i + 1}`, -W * 0.22, floorY, 0, t * 0.8, wallH, D * 0.6, slabTag);

		const bays = Math.trunc(finite(params.bays, "bays", 0));
		const count = bays > 0 ? Math.min(12, Math.max(1, bays)) : (gridW?.bays ?? Math.max(1, Math.round(W / spacing)));
		const countW = bays > 0 ? Math.min(12, Math.max(1, bays)) : (gridD?.bays ?? Math.max(1, Math.round(D / spacing)));
		const winW = gridW ? Math.min(gridW.windowWidth, (W / count) * 0.8) : Math.min((W / count) * 0.45, 1.4);
		const winD = gridD ? Math.min(gridD.windowWidth, (D / countW) * 0.8) : Math.min((D / countW) * 0.45, 1.4);
		const winH = gridW ? Math.min(gridW.windowHeight, sh - sillY - 0.1) : 1.2;
		// openings sit in the wall thickness and break the outer face, so they read on every facade
		const pane = (tag: string, x: number, z: number, w: number, dep: number, host: string) =>
			push(tag, x, floorY + sillY, z, w, winH, dep, host, "glass");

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
			const pilW = Math.max(0.12, (W / count) * 0.09);
			const pilD = style ? reliefDepth(W / count, style) : t * 0.6;
			for (let k = 0; k <= count; k++) {
				const px = -W / 2 + (W / count) * k;
				push(`b_pil_n_${i + 1}_${k}`, px, floorY, -D / 2, pilW, wallH, t + pilD, `b_wall_n_${i + 1}`, "stone");
				if (!cutaway) {
					push(`b_pil_s_${i + 1}_${k}`, px, floorY, D / 2, pilW, wallH, t + pilD, `b_wall_s_${i + 1}`, "stone");
				}
			}
			for (let k = 0; k <= countW; k++) {
				const pz = -D / 2 + (D / countW) * k;
				push(`b_pil_w_${i + 1}_${k}`, -W / 2, floorY, pz, t + pilD, wallH, pilW, `b_wall_w_${i + 1}`, "stone");
				if (!cutaway) {
					push(`b_pil_e_${i + 1}_${k}`, W / 2, floorY, pz, t + pilD, wallH, pilW, `b_wall_e_${i + 1}`, "stone");
				}
			}
			// sills under every opening
			for (let k = 0; k < count; k++) {
				const cx = -W / 2 + (W / count) * (k + 0.5);
				push(
					`b_sill_n_${i + 1}_${k + 1}`,
					cx,
					floorY + sillY - 0.06,
					-D / 2,
					winW + 0.16,
					0.08,
					t * 1.6,
					`b_wall_n_${i + 1}`,
					"stone",
				);
				if (!cutaway) {
					push(
						`b_sill_s_${i + 1}_${k + 1}`,
						cx,
						floorY + sillY - 0.06,
						D / 2,
						winW + 0.16,
						0.08,
						t * 1.6,
						`b_wall_s_${i + 1}`,
						"stone",
					);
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
		push("b_parapet_n", 0, level(storeys), -D / 2, W - 0.3, 0.45, 0.3, topTag, "stone");
		push("b_parapet_s", 0, level(storeys), D / 2, W - 0.3, 0.45, 0.3, topTag, "stone");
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
	if (params.parts !== undefined) {
		if (params.tag !== undefined || params.shape !== undefined) {
			throw new Error("op=part with `parts` is a batch; put tag and shape on each entry");
		}
		if (state.parts.length + params.parts.length > MAX_PARTS) {
			throw new Error(`scene would exceed ${MAX_PARTS} parts; split the batch`);
		}
		const lines: string[] = [];
		for (const [index, spec] of params.parts.entries()) {
			try {
				rejectUnknownFields(spec as Record<string, unknown>, PART_KEYS, `parts[${index}]`);
				lines.push(addPart(state, { ...params, parts: undefined, ...spec } as Scene3DParams));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`parts[${index}]: ${message}`);
			}
		}
		return lines.join("\n");
	}
	const tag = params.tag?.trim();
	if (!tag) throw new Error("tag is required for op=part");
	if (state.parts.some(part => part.tag === tag)) throw new Error(`part "${tag}" already exists`);
	const shape = params.shape ?? "box";
	const { w, h, d } = partDimensions(shape, params);
	const host = params.on === undefined ? undefined : byTag(state.parts, params.on);
	const mount = params.mount ?? "top";
	const at = Math.min(1, Math.max(0, finite(params.at, "at", 0.5)));
	// Explicit coordinates win per axis; `on` only derives the axes the caller
	// left out. Silently overwriting x/z was what collapsed a whole city to the
	// origin in the HoodWarz session.
	const explicitX = params.x === undefined ? undefined : finite(params.x, "x", 0);
	const explicitY = params.y === undefined ? undefined : finite(params.y, "y", 0);
	const explicitZ = params.z === undefined ? undefined : finite(params.z, "z", 0);
	let px = explicitX ?? 0;
	let py = explicitY ?? 0;
	let pz = explicitZ ?? 0;
	if (host) {
		px = explicitX ?? host.x;
		pz = explicitZ ?? host.z;
		py = explicitY ?? host.y + host.h;
		switch (mount) {
			case "bottom":
				py = explicitY ?? host.y - h;
				break;
			case "left":
				px = explicitX ?? host.x - (host.w + w) / 2;
				py = explicitY ?? host.y + host.h * at - (params.align === "bottom" ? 0 : h / 2);
				break;
			case "right":
				px = explicitX ?? host.x + (host.w + w) / 2;
				py = explicitY ?? host.y + host.h * at - (params.align === "bottom" ? 0 : h / 2);
				break;
			case "front":
				pz = explicitZ ?? host.z + (host.d + d) / 2;
				py = explicitY ?? host.y + host.h * at - (params.align === "bottom" ? 0 : h / 2);
				break;
			case "back":
				pz = explicitZ ?? host.z - (host.d + d) / 2;
				py = explicitY ?? host.y + host.h * at - (params.align === "bottom" ? 0 : h / 2);
				break;
		}
	}
	const topWidth = shape === "frustum" ? finite(params.topWidth, "topWidth", w) : undefined;
	if (topWidth !== undefined && (topWidth <= 0 || topWidth > w * 4)) {
		throw new Error("topWidth must be positive and at most 4x the base width");
	}
	const rx = params.rotX !== undefined ? finite(params.rotX, "rotX", 0) : undefined;
	const ry = params.rotY !== undefined ? finite(params.rotY, "rotY", 0) : undefined;
	const rz = params.rotZ !== undefined ? finite(params.rotZ, "rotZ", 0) : undefined;
	const rot =
		rx !== undefined || ry !== undefined || rz !== undefined ? ([rx ?? 0, ry ?? 0, rz ?? 0] as const) : undefined;
	const record: Scene3DPart = {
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
		...(topWidth !== undefined ? { topWidth } : {}),
		...(rot ? { rot } : {}),
		...(params.color !== undefined ? { color: normalizeColor(params.color) } : {}),
		...(shape === "dome" ? { profile: params.profile ?? "onion" } : {}),
	};
	if (host && !touches(host, record)) {
		const b = boxOf(record);
		const hb = boxOf(host);
		throw new Error(
			`"${tag}" is attached to "${host.tag}" but does not touch it. ` +
				`its box is x=${b.x0.toFixed(2)}..${b.x1.toFixed(2)} y=${b.y0.toFixed(2)}..${b.y1.toFixed(2)} z=${b.z0.toFixed(2)}..${b.z1.toFixed(2)}; ` +
				`host is x=${hb.x0.toFixed(2)}..${hb.x1.toFixed(2)} y=${hb.y0.toFixed(2)}..${hb.y1.toFixed(2)} z=${hb.z0.toFixed(2)}..${hb.z1.toFixed(2)}. ` +
				`Drop the conflicting ${[
					explicitX !== undefined ? "x" : "",
					explicitY !== undefined ? "y" : "",
					explicitZ !== undefined ? "z" : "",
				]
					.filter(Boolean)
					.join("/")} and let \`on\` derive it, or drop \`on\` and place the piece freely.`,
		);
	}
	state.parts.push(record);
	const taperNote = topWidth !== undefined ? ` top=${topWidth.toFixed(1)}` : "";
	return (
		`${tag}: ${shape} ${w.toFixed(1)}x${h.toFixed(1)}x${d.toFixed(1)}${taperNote} ` +
		`at x=${px.toFixed(1)} y=${py.toFixed(1)} z=${pz.toFixed(1)} (y ${py.toFixed(1)}..${(py + h).toFixed(1)})`
	);
}

/* ------------------------------------------------------------------ city ---- */

/** Deterministic PRNG (mulberry32): the same seed must rebuild the same city. */
function mulberry32(seed: number): () => number {
	let value = seed >>> 0;
	return () => {
		value = (value + 0x6d2b79f5) >>> 0;
		let t = value;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

const CITY_DISTRICTS = {
	low: ["vernacular", "victorian", "beaux-arts", "mediterranean"],
	mid: ["beaux-arts", "art-deco", "romanesque", "gothic", "industrial"],
	high: ["art-deco", "international", "contemporary", "brutalist"],
} as const satisfies Record<string, readonly StyleName[]>;

/** Brick and limestone for the perimeter, concrete and stone for the middle ring. */
const BRICK_TONES = ["#8b6f55", "#9b7d63", "#a08d73", "#7a6754", "#8c7b68", "#96755c"];
const CONCRETE_TONES = ["#7d8590", "#8a8f96", "#6f7782", "#95999e"];

interface Lot {
	readonly x: number;
	readonly z: number;
	readonly w: number;
	readonly d: number;
}

/**
 * Whole lots inside one block. `split` lots are separated by an alley, so no two
 * buildings can share a footprint or a wall plane — a block is a block, not one
 * pile of boxes.
 */
function blockLots(size: number, frontage: number, split: number, alley: number): Lot[] {
	const inner = size - frontage * 2;
	if (inner < 8) return [{ x: 0, z: 0, w: Math.max(inner, 3), d: Math.max(inner, 3) }];
	if (split <= 1) return [{ x: 0, z: 0, w: inner, d: inner }];
	const half = (inner - alley) / 2;
	if (half < 4) return [{ x: 0, z: 0, w: inner, d: inner }];
	if (split === 2) {
		const offset = alley / 2 + half / 2;
		return [
			{ x: 0, z: -offset, w: inner, d: half },
			{ x: 0, z: offset, w: inner, d: half },
		];
	}
	const offset = alley / 2 + half / 2;
	return [
		{ x: -offset, z: -offset, w: half, d: half },
		{ x: offset, z: -offset, w: half, d: half },
		{ x: -offset, z: offset, w: half, d: half },
		{ x: offset, z: offset, w: half, d: half },
	];
}

interface CityShell {
	readonly tag: string;
	readonly x: number;
	readonly z: number;
	readonly w: number;
	readonly d: number;
	readonly height: number;
	readonly baseY: number;
	readonly pad: string;
	readonly style: ResolvedStyle;
	/** brick, limestone or concrete for low and mid rise; the style's own cladding on towers */
	readonly material: string;
	readonly color?: string;
}

/**
 * One lot building: a storefront base, then the style's setback tiers with a
 * window grid on all four facades, then a cap that stands off the tier below.
 * Every face that could land on another face is separated by construction.
 */
function addCityShell(state: SceneState, shell: CityShell): number {
	const { style } = shell;
	const baseH = Math.min(4.6, Math.max(CITY_STOREY, shell.height * 0.16));
	const baseCols = Math.max(2, Math.round(shell.w / 4.6));
	const basePitch = shell.w / baseCols;
	state.parts.push({
		tag: `${shell.tag}_base`,
		shape: "box",
		x: shell.x,
		y: shell.baseY,
		z: shell.z,
		w: shell.w * 1.02,
		h: baseH,
		d: shell.d * 1.02,
		material: "glass",
		host: shell.pad,
		detail: {
			rows: 1,
			cols: baseCols,
			windowW: Math.min(basePitch * 0.62, 3.2),
			windowH: baseH * 0.56,
			faces: "corner",
			tone: "lit",
			recess: Math.min(0.16, Math.min(shell.w, shell.d) * 0.02),
		},
	});
	let y = shell.baseY + baseH;
	let w = shell.w;
	let d = shell.d;
	let topW = w;
	let topD = d;
	let host = `${shell.tag}_base`;
	let cells = 0;
	const tiers = Math.max(1, style.tiers);
	const weights = tierWeights(tiers);
	const shaft = Math.max(shell.height - baseH, CITY_STOREY);
	const scale = shaft / weights.reduce((sum, weight) => sum + weight, 0);
	for (let index = 0; index < tiers; index++) {
		const tierH = weights[index]! * scale;
		const rows = Math.max(1, Math.round(tierH / CITY_STOREY));
		const cut = style.corners === "chamfer" ? Math.min(w, d) * 0.05 : 0;
		const grid = bayGrid(w - 2 * cut, tierH / rows, style);
		cells += rows * grid.bays * 4;
		state.parts.push({
			tag: `${shell.tag}_tier${index + 1}`,
			shape: cut > 0 ? "chamfered" : "box",
			...(cut > 0 ? { chamfer: cut } : {}),
			x: shell.x,
			y,
			z: shell.z,
			w,
			h: tierH,
			d,
			material: shell.material,
			...(shell.color !== undefined ? { color: shell.color } : {}),
			host,
			detail: {
				rows,
				cols: grid.bays,
				windowW: grid.windowWidth,
				windowH: grid.windowHeight,
				width: w - 2 * cut,
				depth: d - 2 * cut,
				faces: "corner",
				tone: style.opening === "recessed" || style.opening === "sawtooth" ? "dark" : "lit",
				recess: Math.min(0.18, Math.min(w, d) * 0.02),
			},
		});
		host = `${shell.tag}_tier${index + 1}`;
		topW = w;
		topD = d;
		y += tierH;
		w *= style.taper;
		d *= style.taper;
	}
	// the cap is wider than the tier it sits on, so no two faces share a plane
	const capH = Math.min(1.8, Math.max(0.9, shell.height * 0.025));
	state.parts.push({
		tag: `${shell.tag}_cap`,
		shape: "box",
		x: shell.x,
		y,
		z: shell.z,
		w: topW + 0.6,
		h: capH,
		d: topD + 0.6,
		// the cap is the roof you see from above: it takes the building's cladding,
		// not a pale stone that turns an aerial into a field of white tiles
		material: shell.material,
		...(shell.color !== undefined ? { color: shell.color } : {}),
		host,
	});
	if (shell.height > 60 && style.crown === "spire") {
		state.parts.push({
			tag: `${shell.tag}_spire`,
			shape: "frustum",
			sides: 8,
			topWidth: Math.max(topW * 0.14, 0.4),
			x: shell.x,
			y: y + capH,
			z: shell.z,
			w: Math.max(topW * 0.4, 1),
			h: Math.max(3, shell.height * 0.08),
			d: Math.max(topD * 0.4, 1),
			material: "metal",
			host: `${shell.tag}_cap`,
		});
	}
	return cells;
}

/** Park block: lawn, a cross path whose two arms never share a top plane, trees, benches. */
function addCityPark(
	state: SceneState,
	spec: {
		readonly tag: string;
		readonly x: number;
		readonly z: number;
		readonly size: number;
		readonly rng: () => number;
	},
): number {
	const { tag, x, z, size, rng } = spec;
	state.parts.push({
		tag,
		shape: "box",
		x,
		y: 0,
		z,
		w: size,
		h: 0.3,
		d: size,
		material: "accent",
		color: "#3f7a46",
		ground: true,
	});
	const arm = Math.max(size * 0.34, 5);
	state.parts.push({
		tag: `${tag}_path_x`,
		shape: "box",
		x,
		y: 0.3,
		z,
		w: arm * 2,
		h: 0.08,
		d: 3,
		material: "accent",
		color: "#a79c86",
		ground: true,
	});
	const legLength = arm - 1.5;
	if (legLength > 1) {
		for (const side of [-1, 1] as const) {
			state.parts.push({
				tag: `${tag}_path_z_${side > 0 ? "s" : "n"}`,
				shape: "box",
				x,
				y: 0.3,
				z: z + side * (1.5 + legLength / 2),
				w: 3,
				h: 0.08,
				d: legLength,
				material: "accent",
				color: "#a79c86",
				ground: true,
			});
		}
	}
	let count = 1;
	for (const sx of [-1, 1] as const) {
		for (const sz of [-1, 1] as const) {
			const corner = `${sx > 0 ? "e" : "w"}${sz > 0 ? "s" : "n"}`;
			state.parts.push({
				tag: `${tag}_tree_${corner}`,
				shape: "cone",
				x: x + sx * size * 0.26,
				y: 0.3,
				z: z + sz * size * 0.26,
				w: 2.4,
				h: 7 + rng() * 4,
				d: 2.4,
				material: "accent",
				color: "#2c6b3a",
				host: tag,
			});
			state.parts.push({
				tag: `${tag}_bench_${corner}`,
				shape: "box",
				x: x + sx * size * 0.12,
				y: 0.3,
				z: z + sz * size * 0.12,
				w: 2.6,
				h: 0.9,
				d: 0.9,
				material: "accent",
				color: "#6b4a2f",
				host: tag,
			});
			count += 2;
		}
	}
	return count;
}

/**
 * A whole city in one call: streets, sidewalks, blocks, lots, parks and
 * furniture, with the layout solved here instead of by the model. One lot is one
 * building; blocks vary between four small lots and one landmark; the skyline
 * rises toward the centre. Nothing overlaps, because every building is placed
 * inside its own lot.
 */
function buildCity(state: SceneState, params: Scene3DParams): string {
	const namespace = params.tag?.trim() || "city";
	if (state.parts.some(part => part.tag.startsWith(`${namespace}_`))) {
		throw new Error(`tag "${namespace}" is already used; pass a different tag`);
	}
	const square = Math.trunc(finite(params.blocks, "blocks", 4));
	const blocksX = Math.trunc(finite(params.blocksX, "blocksX", square));
	const blocksZ = Math.trunc(finite(params.blocksZ, "blocksZ", square));
	const blockSize = finite(params.blockSize, "blockSize", 70);
	const streetWidth = finite(params.streetWidth, "streetWidth", 18);
	const seed = Math.trunc(finite(params.seed, "seed", 1));
	const parks = Math.trunc(finite(params.parks, "parks", 1));
	const density = finite(params.density, "density", 0.9);
	if (blocksX < 1 || blocksX > MAX_BLOCKS || blocksZ < 1 || blocksZ > MAX_BLOCKS) {
		throw new Error(`blocksX and blocksZ must be 1-${MAX_BLOCKS}`);
	}
	if (blockSize < 30 || blockSize > 160) throw new Error("blockSize must be 30-160");
	if (streetWidth < 8 || streetWidth > 40) throw new Error("streetWidth must be 8-40");
	const total = blocksX * blocksZ;
	if (parks < 0 || parks > total) throw new Error(`parks must be 0-${total}`);
	if (density < 0.2 || density > 1) throw new Error("density must be 0.2-1");
	const detail: "none" | "openings" | "relief" =
		params.detail === "none" ? "none" : params.detail === "relief" ? "relief" : "openings";
	// a big grid is still one call: its scene cap grows with the plan, up to a ceiling
	// that keeps the emitted page loadable
	const cap = Math.min(MAX_CITY_PARTS, Math.max(MAX_PARTS, total * 18));

	const rng = mulberry32(seed);
	const pitch = blockSize + streetWidth;
	const spanX = blocksX * pitch + streetWidth;
	const spanZ = blocksZ * pitch + streetWidth;
	const originX = finite(params.x, "x", 0);
	const originZ = finite(params.z, "z", 0);
	const halfX = spanX / 2;
	const halfZ = spanZ / 2;
	const streetAtX = (index: number) => -halfX + streetWidth / 2 + index * pitch;
	const streetAtZ = (index: number) => -halfZ + streetWidth / 2 + index * pitch;
	const blockAtX = (index: number) => -halfX + streetWidth + blockSize / 2 + index * pitch;
	const blockAtZ = (index: number) => -halfZ + streetWidth + blockSize / 2 + index * pitch;
	// sidewalk band between curb and building line; alleys keep neighbouring lots apart
	const frontage = Math.max(2.4, blockSize * 0.055);
	const alley = Math.max(2.2, blockSize * 0.04);
	const padTop = 0.24;
	const notes: string[] = [];

	// parks take the blocks closest to the centre, so a small city always has a green heart
	const parkSet = new Set<string>();
	const ranked = Array.from({ length: total }, (_, index) => {
		const i = Math.floor(index / blocksZ);
		const j = index % blocksZ;
		return { i, j, distance: Math.hypot(blockAtX(i), blockAtZ(j)) };
	}).sort((a, b) => a.distance - b.distance || a.i - b.i || a.j - b.j);
	// spread the parks out: two adjacent green blocks read as one plaza, not a city
	for (const entry of ranked) {
		if (parkSet.size >= parks) break;
		const tooClose = [...parkSet].some(key => {
			const [pi, pj] = key.split(",").map(Number);
			return Math.abs(pi! - entry.i) + Math.abs(pj! - entry.j) < 2;
		});
		if (!tooClose) parkSet.add(`${entry.i},${entry.j}`);
	}
	for (const entry of ranked) {
		if (parkSet.size >= parks) break;
		parkSet.add(`${entry.i},${entry.j}`);
	}
	// the tallest building is a decision, not a dice roll: the block nearest the
	// centre that is not a park becomes one whole-block landmark
	const landmark = ranked.find(entry => !parkSet.has(`${entry.i},${entry.j}`));

	// one slab per corridor; the two directions differ by 1 cm so the intersection
	// never carries two coplanar top faces
	for (let index = 0; index <= blocksZ; index++) {
		state.parts.push({
			tag: `${namespace}_street_ew_${index}`,
			shape: "box",
			x: originX,
			y: 0,
			z: originZ + streetAtZ(index),
			// each direction stops 2 cm short of the boundary so the two grids never
			// present coincident end caps at the same plane
			w: spanX - 0.04,
			h: 0.12,
			d: streetWidth,
			material: "accent",
			color: "#343a42",
			ground: true,
		});
	}
	for (let index = 0; index <= blocksX; index++) {
		state.parts.push({
			tag: `${namespace}_street_ns_${index}`,
			shape: "box",
			x: originX + streetAtX(index),
			y: 0,
			z: originZ,
			w: streetWidth,
			h: 0.11,
			d: spanZ - 0.04,
			material: "accent",
			color: "#343a42",
			ground: true,
		});
	}

	let buildings = 0;
	let emptyLots = 0;
	let skippedLots = 0;
	let windowCells = 0;
	let tallest = 0;
	let trees = 0;
	const parkCentres: string[] = [];
	const maxDistance = Math.hypot(halfX, halfZ) || 1;
	// plan lots against the part budget up front: when the grid is large, blocks take
	// fewer lots each instead of leaving a third of the pads bare
	const fixedCost = total + Math.min(parks, total) * 12;
	const affordable = Math.max(1, Math.floor((cap - state.parts.length - fixedCost - 8) / 4.5));
	const lotCap = Math.max(1, Math.min(4, Math.floor(affordable / total)));

	for (let i = 0; i < blocksX; i++) {
		for (let j = 0; j < blocksZ; j++) {
			const x = originX + blockAtX(i);
			const z = originZ + blockAtZ(j);
			const padTag = `${namespace}_block_${i}_${j}`;
			if (parkSet.has(`${i},${j}`)) {
				windowCells += addCityPark(state, { tag: `${padTag}_park`, x, z, size: blockSize, rng });
				parkCentres.push(`(${x.toFixed(0)}, ${z.toFixed(0)})`);
				trees += 4;
				continue;
			}
			state.parts.push({
				tag: padTag,
				shape: "box",
				x,
				y: 0,
				z,
				w: blockSize,
				h: padTop,
				d: blockSize,
				material: "accent",
				color: "#8d9298",
				ground: true,
			});
			// 1 = one landmark, 2 = two lots, 4 = four lots; mostly fine grain, occasionally grand
			const splitChoices = [1, 2, 2, 4, 4, 4];
			const chosen = splitChoices[Math.min(splitChoices.length - 1, Math.floor(rng() * splitChoices.length))]!;
			const isLandmark = landmark !== undefined && landmark.i === i && landmark.j === j;
			const split = isLandmark ? 1 : chosen <= lotCap ? chosen : lotCap >= 2 ? 2 : 1;
			const core = Math.max(0, 1 - Math.hypot(x - originX, z - originZ) / maxDistance);
			for (const [index, lot] of blockLots(blockSize, frontage, split, alley).entries()) {
				if (rng() > density) {
					emptyLots++;
					continue;
				}
				const shrink = 1.2 + rng() * 2.2;
				const w = lot.w - shrink * 2;
				const d = lot.d - shrink * 2;
				if (w < 6 || d < 6) {
					skippedLots++;
					continue;
				}
				if (state.parts.length + 6 > cap) {
					skippedLots++;
					continue;
				}
				const ceiling = 12 + 82 * core ** 1.6;
				// a downtown is towers, not a uniform carpet: skew each lot toward its
				// district's upper range, and let a whole-block lot read as a landmark
				let height = 9 + (ceiling - 9) * (0.3 + 0.7 * rng() ** 0.55);
				if (split === 1) height *= 1.25;
				// the downtown is not allowed to roll low: the core keeps its skyline
				if (core > 0.5) height = Math.max(height, ceiling * 0.5);
				if (isLandmark) height = Math.max(height, ceiling * 0.95);
				height = Math.max(8, Math.round(height / 1.8) * 1.8);
				const pool = height >= 55 ? CITY_DISTRICTS.high : height >= 25 ? CITY_DISTRICTS.mid : CITY_DISTRICTS.low;
				const styleName = pool[Math.min(pool.length - 1, Math.floor(rng() * pool.length))]!;
				const style = resolveStyle(styleName, { tiers: height >= 55 ? 3 : height >= 25 ? 2 : 1, detail });
				// cladding carries the district: brick and limestone on the edges, glass on the core
				const palettes = height >= 55 ? undefined : height >= 26 ? CONCRETE_TONES : BRICK_TONES;
				const material = palettes ? "accent" : style.material;
				const color = palettes
					? palettes[Math.min(palettes.length - 1, Math.floor(rng() * palettes.length))]!
					: undefined;
				windowCells += addCityShell(state, {
					tag: `${padTag}_lot_${index}`,
					x: x + lot.x,
					z: z + lot.z,
					w,
					d,
					height,
					baseY: padTop,
					pad: padTag,
					style,
					material,
					...(color !== undefined ? { color } : {}),
				});
				buildings++;
				tallest = Math.max(tallest, height);
			}
		}
	}

	// street furniture in the sidewalk band, only while the part budget allows
	let lamps = 0;
	for (let i = 0; i < blocksX; i++) {
		for (let j = 0; j < blocksZ; j++) {
			if (parkSet.has(`${i},${j}`) || state.parts.length + 2 > cap) continue;
			const x = originX + blockAtX(i);
			const z = originZ + blockAtZ(j);
			const padTag = `${namespace}_block_${i}_${j}`;
			state.parts.push({
				tag: `${padTag}_lamp`,
				shape: "box",
				x,
				y: padTop,
				z: z + blockSize / 2 - 1.2,
				w: 0.8,
				h: 7,
				d: 0.8,
				material: "metal",
				host: padTag,
			});
			lamps++;
			state.parts.push({
				tag: `${padTag}_tree`,
				shape: "cone",
				x: x - blockSize / 2 + 1.1,
				y: padTop,
				z,
				w: 2.2,
				h: 6 + rng() * 3,
				d: 2.2,
				material: "accent",
				color: "#2f6b3a",
				host: padTag,
			});
			trees++;
		}
	}
	if (skippedLots > 0) notes.push(`${skippedLots} lot(s) left unbuilt: the ${cap}-part budget was reached`);
	state.limit = Math.max(state.limit, cap);

	return [
		`city: ${blocksX}x${blocksZ} blocks · block ${blockSize} · street ${streetWidth} · seed ${seed}`,
		`  ${blocksX + blocksZ + 2} streets, ${total} blocks (${Math.min(parks, total)} park), ` +
			`${buildings} buildings, ${lamps} lamps, ${trees} trees, ${emptyLots} empty lot(s)`,
		`  tallest ${tallest.toFixed(1)}, ${windowCells} window cells (instanced at emit), parts ${state.parts.length}/${cap}`,
		...(parkCentres.length > 0 ? [`  parks at ${parkCentres.join(", ")} — no-build; props only`] : []),
		...notes.map(note => `  note: ${note}`),
	].join("\n");
}

/** Every part either rests on the ground or names the part it is attached to. */
function unparentedParts(parts: readonly Scene3DPart[]): string[] {
	return parts.filter(part => part.host === undefined && part.y > GROUND_EPSILON).map(part => part.tag);
}

export interface SceneProblem {
	readonly code:
		| "unparented"
		| "degenerate"
		| "occluder"
		| "below-ground"
		| "no-ground"
		| "camera-inside"
		| "stair-blocked"
		| "sliver"
		| "coplanar"
		| "duplicate"
		| "overlap";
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

/** Identity of a placed box: two parts with the same key are the same geometry. */
function partKey(part: Scene3DPart): string {
	return [
		part.shape,
		part.x,
		part.y,
		part.z,
		part.w,
		part.h,
		part.d,
		part.topWidth ?? 0,
		part.sides ?? 0,
		part.rot?.join(",") ?? "",
	]
		.map(value => (typeof value === "number" ? value.toFixed(4) : value))
		.join("|");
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
			message: `above y=${GROUND_EPSILON} but attached to nothing`,
		});
	}

	if (parts.length > 0) {
		const lowest = Math.min(...parts.map(part => part.y));
		if (lowest > GROUND_EPSILON) {
			problems.push({
				code: "no-ground",
				parts: [],
				message: `nothing sits within ${GROUND_EPSILON} of y = 0`,
			});
		}
		const below = parts.filter(part => part.y < -GROUND_EPSILON);
		if (below.length > 0) {
			problems.push({
				code: "below-ground",
				parts: tags(below),
				message: "geometry extends more than the ground tolerance below y = 0",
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

		// features narrower than a pixel column shimmer instead of reading as edges
		const span = Math.max(...parts.map(part => Math.max(part.w, part.h, part.d)));
		// a pixel-relative floor scales with the whole scene, which turns a 1 m cornice on
		// a 1.7 km district into a "sliver"; below half a unit is thin at any distance
		const floor = Math.min(Math.max(0.02, span * 0.0012), 0.5);
		// paving is a surface, not a feature: its thickness is never what a viewer reads
		const slivers = parts.filter(
			part =>
				!part.ground &&
				Math.min(part.w, part.h, part.d) < floor &&
				part.shape !== "sphere" &&
				part.shape !== "capsule",
		);
		if (slivers.length > 0) {
			problems.push({
				code: "sliver",
				parts: tags(slivers),
				message: `a dimension below ${floor.toFixed(2)} units will alias at render size; thicken it`,
			});
		}

		// touching planes z-fight: every added face must stand off or bury
		const boxed = parts.filter(part => !part.rot && part.shape !== "sphere" && part.shape !== "capsule");
		const coplanar: string[] = [];
		for (let i = 0; i < boxed.length; i++) {
			const a = boxOf(boxed[i]!);
			for (let j = i + 1; j < boxed.length; j++) {
				const b = boxOf(boxed[j]!);
				const touch = (p: number, q: number) => Math.abs(p - q) <= 1e-6;
				const overlap = (a0: number, a1: number, b0: number, b1: number) =>
					Math.min(a1, b1) - Math.max(a0, b0) > 1e-3;
				const pair = (axis: "x" | "y" | "z", plane: number) =>
					coplanar.push(`${boxed[i]!.tag}/${boxed[j]!.tag} @${axis}=${plane.toFixed(2)}`);
				if (overlap(a.y0, a.y1, b.y0, b.y1) && overlap(a.z0, a.z1, b.z0, b.z1)) {
					if (touch(a.x0, b.x0)) pair("x", a.x0);
					if (touch(a.x1, b.x1)) pair("x", a.x1);
				}
				// shared horizontal planes are the normal stacking joint (opposite normals),
				// so only vertical faces can z-fight
				if (overlap(a.x0, a.x1, b.x0, b.x1) && overlap(a.y0, a.y1, b.y0, b.y1)) {
					if (touch(a.z0, b.z0)) pair("z", a.z0);
					if (touch(a.z1, b.z1)) pair("z", a.z1);
				}
			}
		}
		if (coplanar.length > 0) {
			problems.push({
				code: "coplanar",
				parts: coplanar.slice(0, 8),
				message: "faces touch exactly and will z-fight; stand the piece off by 0.01 or bury it by 0.02",
			});
		}

		// the same box twice is never a design: it doubles the draw and z-fights on every face
		const byKey = new Map<string, string[]>();
		for (const part of parts) {
			const key = partKey(part);
			const group = byKey.get(key);
			if (group) group.push(part.tag);
			else byKey.set(key, [part.tag]);
		}
		const duplicates = [...byKey.values()].filter(group => group.length > 1);
		if (duplicates.length > 0) {
			problems.push({
				code: "duplicate",
				parts: duplicates.flat(),
				message: "identical parts occupy the same coordinates; keep one",
			});
		}

		// two masses in the same volume: a tower buried in a block, a lot built twice.
		// Hosted parts are meant to overlap their host, so ancestry is excluded.
		const hostByTag = new Map(parts.map(part => [part.tag, part.host]));
		const ancestryCache = new Map<string, Set<string>>();
		const ancestryOf = (tag: string): Set<string> => {
			const cached = ancestryCache.get(tag);
			if (cached) return cached;
			const chain = new Set([tag]);
			let host = hostByTag.get(tag);
			while (host !== undefined && !chain.has(host)) {
				chain.add(host);
				host = hostByTag.get(host);
			}
			ancestryCache.set(tag, chain);
			return chain;
		};
		const masses = parts.filter(part => !part.rot && part.w >= 3 && part.d >= 3 && part.h >= 3);
		const collisions: string[] = [];
		for (let i = 0; i < masses.length; i++) {
			const a = masses[i]!;
			const ba = boxOf(a);
			const volumeA = a.w * a.h * a.d;
			for (let j = i + 1; j < masses.length; j++) {
				const b = masses[j]!;
				if (ancestryOf(a.tag).has(b.tag) || ancestryOf(b.tag).has(a.tag)) continue;
				const bb = boxOf(b);
				const dx = Math.min(ba.x1, bb.x1) - Math.max(ba.x0, bb.x0);
				const dy = Math.min(ba.y1, bb.y1) - Math.max(ba.y0, bb.y0);
				const dz = Math.min(ba.z1, bb.z1) - Math.max(ba.z0, bb.z0);
				if (dx <= 0.02 || dy <= 0.02 || dz <= 0.02) continue;
				const shared = dx * dy * dz;
				const smaller = Math.min(volumeA, b.w * b.h * b.d);
				if (shared > smaller * 0.05) collisions.push(`${a.tag}/${b.tag}`);
			}
		}
		if (collisions.length > 0) {
			problems.push({
				code: "overlap",
				parts: collisions.slice(0, 8),
				message: "two buildings occupy the same volume; give each its own lot",
			});
		}

		// a city park is a no-build surface: a mass standing on it is a misplaced lot
		const squatters: string[] = [];
		for (const park of parts.filter(part => part.ground === true && part.tag.endsWith("_park"))) {
			const p = boxOf(park);
			for (const mass of masses) {
				if (mass.host !== undefined || mass.y > p.y1 + 0.5) continue;
				const m = boxOf(mass);
				const dx = Math.min(p.x1, m.x1) - Math.max(p.x0, m.x0);
				const dz = Math.min(p.z1, m.z1) - Math.max(p.z0, m.z0);
				if (dx > 0 && dz > 0 && dx * dz > mass.w * mass.d * 0.3) squatters.push(`${mass.tag}/${park.tag}`);
			}
		}
		if (squatters.length > 0) {
			problems.push({
				code: "overlap",
				parts: squatters.slice(0, 8),
				message: "a mass stands in a park; parks are no-build — place it on a lot or attach it as a prop",
			});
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

function partKind(part: Scene3DPart): string {
	const tag = part.tag;
	if (/_tier\d+$|_base$|_cap$|_spire$/.test(tag)) return "buildings";
	if (/_block_\d+_\d+$/.test(tag)) return "blocks";
	if (tag.endsWith("_park")) return "parks";
	if (/_street_(ew|ns)_\d+$/.test(tag)) return "streets";
	if (tag.endsWith("_lamp")) return "lamps";
	if (/_tree$|_tree_/.test(tag)) return "trees";
	if (/_bench_/.test(tag)) return "benches";
	if (/_path_/.test(tag)) return "paths";
	if (/^b_|_b_/.test(tag)) return "house parts";
	if (/^figure|_figure_/.test(tag)) return "figure parts";
	return "other";
}

/**
 * Compact scene state: counts, bounds and the last emit. A full listing is
 * thousands of lines and ends up as the largest block in the next summary, so
 * the default answers "what is in here?" without spending the context. A tag
 * prefix asks for the matching parts.
 */
function summarise(state: SceneState, filter: string | undefined): string {
	if (state.parts.length === 0) {
		return "scene3d: the scratchpad is empty" + (state.lastEmit ? `; last emit ${state.lastEmit.path}` : "");
	}
	const prefix = filter?.trim();
	if (prefix !== undefined && prefix.length > 0) {
		const matches = state.parts.filter(part => part.tag.startsWith(prefix));
		if (matches.length === 0) return `scene3d: no part tag starts with "${prefix}"`;
		const lines = matches.slice(0, 40).map(part => {
			const detail = part.detail ? `  windows ${part.detail.rows}x${part.detail.cols}` : "";
			return (
				`${part.tag}  ${part.shape}  x=${part.x.toFixed(1)} y=${part.y.toFixed(1)} z=${part.z.toFixed(1)}` +
				`  w=${part.w.toFixed(1)} h=${part.h.toFixed(1)} d=${part.d.toFixed(1)}  ${part.material}${detail}`
			);
		});
		if (matches.length > lines.length) lines.push(`… ${matches.length - lines.length} more`);
		return [`scene3d: ${matches.length} part(s) under "${prefix}"`, ...lines].join("\n");
	}
	const counts = new Map<string, number>();
	let minX = Infinity,
		maxX = -Infinity,
		minY = Infinity,
		maxY = -Infinity,
		minZ = Infinity,
		maxZ = -Infinity;
	for (const part of state.parts) {
		const kind = partKind(part);
		counts.set(kind, (counts.get(kind) ?? 0) + 1);
		minX = Math.min(minX, part.x - part.w / 2);
		maxX = Math.max(maxX, part.x + part.w / 2);
		minY = Math.min(minY, part.y);
		maxY = Math.max(maxY, part.y + part.h);
		minZ = Math.min(minZ, part.z - part.d / 2);
		maxZ = Math.max(maxZ, part.z + part.d / 2);
	}
	const kinds = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([kind, count]) => `${kind} ${count}`);
	return [
		`scene3d: ${state.parts.length} parts · ${(maxY - minY).toFixed(1)} tall · ` +
			`x ${minX.toFixed(0)}..${maxX.toFixed(0)} y ${minY.toFixed(1)}..${maxY.toFixed(1)} z ${minZ.toFixed(0)}..${maxZ.toFixed(0)}`,
		`  ${kinds.join(", ")}`,
		state.lastEmit ? `  last emit: ${state.lastEmit.path} (${state.lastEmit.parts} parts)` : "  not emitted yet",
		'  view with tag="<prefix>" lists matching parts',
	].join("\n");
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
				x0: Math.min(acc.x0, b.x0),
				x1: Math.max(acc.x1, b.x1),
				y0: Math.min(acc.y0, b.y0),
				y1: Math.max(acc.y1, b.y1),
				z0: Math.min(acc.z0, b.z0),
				z1: Math.max(acc.z1, b.z1),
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
	// window grids are thousands of identical boxes: one instanced draw per tone
	// instead of one mesh per pane, which is what makes a detailed city renderable
	const windows = { lit: [] as number[][], dark: [] as number[][] };
	// facade frames (piers and spandrels) are instanced too, one mesh per material
	// family, with a per-instance colour so every building keeps its own cladding
	const frames: Record<string, number[][]> = { stone: [], glass: [], metal: [], accent: [], window: [] };
	const frameColors: string[] = [];
	const frameIndex = new Map<string, number>();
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
		// a tier that asks for a recess is drawn as the core behind the facade; the
		// facade itself comes back as a frame around every opening, so a window is a
		// hole in the wall rather than a box stuck on it
		const recess =
			part.detail?.recess !== undefined && part.shape === "box" && !part.rot
				? Math.min(part.detail.recess, Math.min(w, d) * 0.3)
				: 0;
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
				// a regular n-gon whose flats face the axes: circumradius = (width/2) / cos(pi/n)
				const sides = Math.min(24, Math.max(3, Math.trunc(part.sides ?? 4)));
				const radius = (half: number) => half / Math.cos(Math.PI / sides);
				const bottom = radius(w / 2);
				const top = radius((part.topWidth ?? w) / 2);
				geometry.push(
					`add(new THREE.CylinderGeometry(${top.toFixed(3)},${bottom.toFixed(3)},${h.toFixed(3)},${sides}),${material},${cx},${cy},${cz},[1,1,${girthScale.toFixed(3)}],[0,${(Math.PI / sides).toFixed(4)},0]);`,
				);
				break;
			}
			case "chamfered": {
				const hx = w / 2;
				const hz = d / 2;
				const c = Math.min(part.chamfer ?? Math.min(w, d) * 0.06, Math.min(hx, hz) * 0.8);
				const pts = [
					[hx - c, -hz],
					[hx, -hz + c],
					[hx, hz - c],
					[hx - c, hz],
					[-hx + c, hz],
					[-hx, hz - c],
					[-hx, -hz + c],
					[-hx + c, -hz],
				];
				geometry.push(
					`(function(){const s=new THREE.Shape();const p=${JSON.stringify(pts)};s.moveTo(p[0][0],p[0][1]);for(let i=1;i<p.length;i++)s.lineTo(p[i][0],p[i][1]);s.closePath();const g=new THREE.ExtrudeGeometry(s,{depth:${h.toFixed(3)},bevelEnabled:false});g.rotateX(-Math.PI/2);add(g,${material},${cx},${part.y.toFixed(3)},${cz},null,null);})();`,
				);
				break;
			}
			case "wedge": {
				// a ramp is a right prism: a quad profile in (along, height) extruded
				// across, then turned so its high edge faces `high`
				const high = part.high ?? "front";
				const alongZ = high === "front" || high === "back";
				const span = alongZ ? d : w;
				const across = alongZ ? w : d;
				const low = Math.min(part.lift ?? 0, h * 0.98);
				const pts = [
					[-span / 2, 0],
					[span / 2, 0],
					[span / 2, h],
					[-span / 2, low],
				];
				const turn =
					high === "right" ? 0 : high === "left" ? Math.PI : high === "front" ? -Math.PI / 2 : Math.PI / 2;
				geometry.push(
					`(function(){const s=new THREE.Shape();const p=${JSON.stringify(pts)};s.moveTo(p[0][0],p[0][1]);for(let i=1;i<p.length;i++)s.lineTo(p[i][0],p[i][1]);s.closePath();const g=new THREE.ExtrudeGeometry(s,{depth:${across.toFixed(3)},bevelEnabled:false});g.translate(0,0,${(-across / 2).toFixed(3)});g.rotateY(${turn.toFixed(4)});add(g,${material},${cx},${part.y.toFixed(3)},${cz},null,null);})();`,
				);
				break;
			}
			case "dome": {
				// a solid of revolution: the profile closes at the base, so the dome has a floor
				const profile = DOME_PROFILES[part.profile ?? "onion"] ?? DOME_PROFILES.onion!;
				const widest = Math.max(...profile.map(point => point[0]));
				const sides = Math.min(64, Math.max(8, Math.trunc(part.sides ?? 32)));
				const points = [[0, 0], ...profile.map(([radius, height]) => [(radius / widest) * (w / 2), height * h])];
				geometry.push(
					`(function(){const p=${JSON.stringify(points)}.map(q=>new THREE.Vector2(q[0],q[1]));const g=new THREE.LatheGeometry(p,${sides});add(g,${material},${cx},${part.y.toFixed(3)},${cz},null,null);})();`,
				);
				break;
			}
			default:
				geometry.push(
					`add(new THREE.BoxGeometry(${(w - recess * 2).toFixed(3)},${h.toFixed(3)},${(d - recess * 2).toFixed(3)}),${material},${cx},${cy},${cz},null,${part.rot ? `[${part.rot.map(v => ((v * Math.PI) / 180).toFixed(4)).join(",")}]` : "null"});`,
				);
		}
		if (!part.detail) continue;
		const { rows, cols } = part.detail;
		const panes = part.detail.tone === "dark" ? windows.dark : windows.lit;
		// a scaled margin, not a fixed one: 5% of the part at each end keeps the top row
		// under the cornice on a tower and off the slab on a single storey
		const margin = part.h * 0.05;
		const usableH = Math.max(part.h - margin * 2, 0.4);
		const pitchY = usableH / rows;
		const winH = Math.min(part.detail.windowH ?? pitchY * 0.55, pitchY * 0.86);
		const frontSpan = part.detail.width ?? part.w;
		const sideSpan = part.detail.depth ?? part.d;
		const frontPitch = frontSpan / cols;
		const sideCols = Math.max(1, Math.round(sideSpan / frontPitch));
		// glazing is a plate, never a block: at 3-8 cm no side face can catch the light
		const plate = Math.min(0.08, Math.max(0.03, Math.min(part.w, part.d) * 0.002));
		const frameColor = materialHex(part.material, part.color);
		const frameBucket = frames[part.material] ?? frames.stone!;
		// a building has no back: every facade is clad, or orbiting the model reveals a blank slab
		const faces =
			part.detail.faces === "front"
				? [{ axis: "z" as const, sign: 1, span: frontSpan, count: cols }]
				: [
						{ axis: "z" as const, sign: 1, span: frontSpan, count: cols },
						{ axis: "x" as const, sign: 1, span: sideSpan, count: sideCols },
						{ axis: "z" as const, sign: -1, span: frontSpan, count: cols },
						{ axis: "x" as const, sign: -1, span: sideSpan, count: sideCols },
					];
		for (const face of faces) {
			const pitchX = face.span / face.count;
			const winW = Math.min(part.detail.windowW ?? pitchX * 0.52, pitchX * 0.86);
			const half = face.axis === "z" ? part.d / 2 : part.w / 2;
			// the pane sits inside the reveal when the wall is carved, and flush otherwise
			const paneOffset = half - recess + (recess > 0 ? 0.02 : 0.004) - plate / 2;
			const colorIndex = frameIndex.get(frameColor) ?? frameColors.push(frameColor) - 1;
			frameIndex.set(frameColor, colorIndex);
			const pushFrame = (along: number, bottom: number, height: number, span: number, depth: number) => {
				if (span <= 0.01 || height <= 0.01) return;
				const centre = half - depth / 2;
				frameBucket.push(
					face.axis === "z"
						? [
								Number((part.x + along).toFixed(3)),
								Number((bottom + height / 2).toFixed(3)),
								Number((part.z + face.sign * centre).toFixed(3)),
								Number(span.toFixed(3)),
								Number(height.toFixed(3)),
								Number(depth.toFixed(3)),
								colorIndex,
							]
						: [
								Number((part.x + face.sign * centre).toFixed(3)),
								Number((bottom + height / 2).toFixed(3)),
								Number((part.z + along).toFixed(3)),
								Number(depth.toFixed(3)),
								Number(height.toFixed(3)),
								Number(span.toFixed(3)),
								colorIndex,
							],
				);
			};
			if (recess > 0) {
				// piers stand at every column boundary; spandrels fill every row boundary but
				// only across the window columns, so the two families never share a face
				const gapX = pitchX - winW;
				const gapY = pitchY - winH;
				for (let k = 0; k <= face.count; k++) {
					const width = k === 0 || k === face.count ? gapX / 2 : gapX;
					const along =
						k === 0
							? -face.span / 2 + gapX / 4
							: k === face.count
								? face.span / 2 - gapX / 4
								: -face.span / 2 + k * pitchX;
					pushFrame(along, part.y, part.h, width, recess);
				}
				const bandWidth = face.span - gapX;
				const edgeBand = margin + gapY / 2;
				pushFrame(0, part.y, edgeBand, bandWidth, recess);
				for (let k = 1; k < rows; k++) {
					pushFrame(0, part.y + margin + k * pitchY - gapY / 2, gapY, bandWidth, recess);
				}
				pushFrame(0, part.y + part.h - edgeBand, edgeBand, bandWidth, recess);
			}
			for (let row = 0; row < rows; row++) {
				for (let col = 0; col < face.count; col++) {
					const along = -face.span / 2 + col * pitchX + pitchX / 2;
					const y = part.y + margin + row * pitchY + pitchY / 2;
					if (face.axis === "z") {
						panes.push([
							Number((part.x + along).toFixed(3)),
							Number(y.toFixed(3)),
							Number((part.z + face.sign * paneOffset).toFixed(3)),
							Number(winW.toFixed(3)),
							Number(winH.toFixed(3)),
							Number(plate.toFixed(3)),
						]);
					} else {
						panes.push([
							Number((part.x + face.sign * paneOffset).toFixed(3)),
							Number(y.toFixed(3)),
							Number((part.z + along).toFixed(3)),
							Number(plate.toFixed(3)),
							Number(winH.toFixed(3)),
							Number(winW.toFixed(3)),
						]);
					}
				}
			}
		}
	}

	return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;background:#0a0e17}canvas{display:block}#scene3d-hint{position:fixed;left:14px;bottom:12px;z-index:2;font:12px/1.6 ui-monospace,monospace;color:#93a7c1;background:#0b1220d9;border:1px solid #1e2b3d;border-radius:8px;padding:6px 10px;pointer-events:none;user-select:none}body.capture #scene3d-hint{display:none}</style></head>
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
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.shadowMap.enabled = true;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.appendChild(renderer.domElement);
// the canvas follows the window: a fixed 960x600 left the scene cropped on other screens
function fitRenderer() {
  const width = Math.max(1, window.innerWidth), height = Math.max(1, window.innerHeight);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height);
}
fitRenderer();
window.addEventListener("resize", fitRenderer);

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
const darkGlassMat = new THREE.MeshStandardMaterial(
  {color:0x1b2430, roughness:0.32, metalness:0.55});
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
// window grids are one InstancedMesh per tone: a detailed city stays at two draw calls
// for its glazing instead of one per pane
const litWindows = ${JSON.stringify(windows.lit)};
const darkWindows = ${JSON.stringify(windows.dark)};
// facade frames: the wall that surrounds each opening, one mesh per material family
const frameColors = ${JSON.stringify(frameColors)};
const frameStone = ${JSON.stringify(frames.stone)};
const frameGlass = ${JSON.stringify(frames.glass)};
const frameMetal = ${JSON.stringify(frames.metal)};
const frameAccent = ${JSON.stringify(frames.accent)};
const frameWindow = ${JSON.stringify(frames.window)};
function instanceBoxes(list, material) {
  if (list.length === 0) return;
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), material, list.length);
  const box = new THREE.Object3D();
  for (let index = 0; index < list.length; index++) {
    const pane = list[index];
    box.position.set(pane[0], pane[1], pane[2]);
    box.scale.set(pane[3], pane[4], pane[5]);
    box.updateMatrix();
    mesh.setMatrixAt(index, box.matrix);
  }
  mesh.instanceMatrix.needsUpdate = true;
  mesh.castShadow = true; mesh.receiveShadow = true;
  scene.add(mesh); boxes.push(mesh);
}
instanceBoxes(litWindows, windowMat);
instanceBoxes(darkWindows, darkGlassMat);
const frameMats = {
  stone: new THREE.MeshStandardMaterial({color:0xffffff, roughness:0.88, metalness:0.02}),
  glass: new THREE.MeshStandardMaterial({color:0xffffff, roughness:0.16, metalness:0.65}),
  metal: new THREE.MeshStandardMaterial({color:0xffffff, roughness:0.32, metalness:0.9}),
  accent: new THREE.MeshStandardMaterial({color:0xffffff, roughness:0.6, metalness:0.15}),
  window: new THREE.MeshStandardMaterial({color:0xffffff, roughness:0.4, emissive:0xffb347, emissiveIntensity:0.6})
};
function instanceFrames(list, material) {
  if (list.length === 0) return;
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), material, list.length);
  const box = new THREE.Object3D();
  const tint = new THREE.Color();
  for (let index = 0; index < list.length; index++) {
    const piece = list[index];
    box.position.set(piece[0], piece[1], piece[2]);
    box.scale.set(piece[3], piece[4], piece[5]);
    box.updateMatrix();
    mesh.setMatrixAt(index, box.matrix);
    mesh.setColorAt(index, tint.set(frameColors[piece[6]] || "#ffffff"));
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.castShadow = true; mesh.receiveShadow = true;
  scene.add(mesh); boxes.push(mesh);
}
instanceFrames(frameStone, frameMats.stone);
instanceFrames(frameGlass, frameMats.glass);
instanceFrames(frameMetal, frameMats.metal);
instanceFrames(frameAccent, frameMats.accent);
instanceFrames(frameWindow, frameMats.window);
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
const target = new THREE.Vector3(c.x, c.y + s.y * 0.03, c.z);
camera.lookAt(target);
// orbit with no external dependency: the page must stay a single self-contained file
const orbit = new THREE.Spherical().setFromVector3(camera.position.clone().sub(target));
const home = { theta: orbit.theta, phi: orbit.phi, radius: orbit.radius, targetY: target.y };
// Screenshot presets; the preview renderer calls this before each capture.
globalThis.__scene3d_view = function (view) {
  // preview capture: no controls overlay, and never a pointer-locked camera
  document.body.classList.add("capture");
  if (document.pointerLockElement) document.exitPointerLock();
  mode = "orbit";
  orbit.theta = home.theta;
  orbit.phi = home.phi;
  orbit.radius = home.radius;
  target.y = home.targetY;
  if (view === "aerial") {
    orbit.theta = home.theta + 0.6;
    orbit.phi = 0.62;
    orbit.radius = Math.max(home.radius * 1.3, r * 1.8);
    target.y = c.y;
  } else if (view === "eye") {
    orbit.theta = home.theta + 0.35;
    orbit.radius = Math.max(Math.max(s.x, s.z) * 1.15, 8);
    orbit.phi = Math.PI / 2 - Math.asin(Math.min(0.25, 1.7 / orbit.radius));
    target.y = bbox.min.y + Math.min(s.y * 0.25, 3);
  }
  camera.position.setFromSpherical(orbit).add(target);
  camera.lookAt(target);
};
// two cameras in one page: orbit to judge the whole model, walk to read the street
const hint = document.createElement("div");
hint.id = "scene3d-hint";
hint.textContent = "drag orbit · wheel zoom · click walk (WASD · shift run · esc orbit)";
document.body.appendChild(hint);

let mode = "orbit";
const walk = { pos: camera.position.clone(), yaw: 0, pitch: 0 };
const keys = new Set();
let dragging = false, moved = 0, lastX = 0, lastY = 0;
const canvas = renderer.domElement;
canvas.style.cursor = "grab";

canvas.addEventListener("pointerdown", e => {
  dragging = true; moved = 0; lastX = e.clientX; lastY = e.clientY;
  canvas.style.cursor = "grabbing";
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener("pointerup", () => {
  dragging = false; canvas.style.cursor = "grab";
  // a click, not a drag: motion is what distinguishes the two gestures
  if (moved < 4 && mode === "orbit") canvas.requestPointerLock();
});
canvas.addEventListener("pointermove", e => {
  if (mode === "walk" || !dragging) return;
  moved += Math.abs(e.clientX - lastX) + Math.abs(e.clientY - lastY);
  orbit.theta -= (e.clientX - lastX) * 0.005;
  orbit.phi = Math.max(0.12, Math.min(Math.PI / 2 - 0.02, orbit.phi - (e.clientY - lastY) * 0.005));
  lastX = e.clientX; lastY = e.clientY;
});
canvas.addEventListener("wheel", e => {
  e.preventDefault();
  if (mode !== "orbit") return;
  orbit.radius = Math.max(2, Math.min(r * 12, orbit.radius * Math.pow(1.0015, e.deltaY)));
}, { passive: false });

document.addEventListener("pointerlockchange", () => {
  if (document.pointerLockElement === canvas) {
    mode = "walk";
    walk.pos.copy(camera.position);
    walk.pos.y = bbox.min.y + 1.7;
    const dir = camera.getWorldDirection(new THREE.Vector3());
    walk.yaw = Math.atan2(-dir.x, -dir.z);
    walk.pitch = Math.asin(Math.max(-1, Math.min(1, dir.y)));
    hint.textContent = "WASD walk · shift run · esc back to orbit";
    return;
  }
  if (mode === "walk") {
    mode = "orbit";
    orbit.setFromVector3(camera.position.clone().sub(target));
    orbit.radius = Math.max(orbit.radius, 0.5);
    hint.textContent = "drag orbit · wheel zoom · click walk (WASD · shift run · esc orbit)";
  }
});
document.addEventListener("mousemove", e => {
  if (mode !== "walk") return;
  walk.yaw -= e.movementX * 0.0024;
  walk.pitch = Math.max(-1.45, Math.min(1.45, walk.pitch - e.movementY * 0.0024));
});
window.addEventListener("keydown", e => { keys.add(e.key.toLowerCase()); });
window.addEventListener("keyup", e => { keys.delete(e.key.toLowerCase()); });

globalThis.__scene3d_started = true;
const velocity = new THREE.Vector3();
const forward = new THREE.Vector3();
const right = new THREE.Vector3();
let previous = performance.now();
(function frame(now) {
  const dt = Math.min(0.06, Math.max(0, (now - previous) / 1000));
  previous = now;
  if (mode === "walk") {
    camera.rotation.set(walk.pitch, walk.yaw, 0, "YXZ");
    forward.set(-Math.sin(walk.yaw), 0, -Math.cos(walk.yaw));
    right.set(Math.cos(walk.yaw), 0, -Math.sin(walk.yaw));
    velocity.set(0, 0, 0);
    if (keys.has("w") || keys.has("arrowup")) velocity.add(forward);
    if (keys.has("s") || keys.has("arrowdown")) velocity.sub(forward);
    if (keys.has("d") || keys.has("arrowright")) velocity.add(right);
    if (keys.has("a") || keys.has("arrowleft")) velocity.sub(right);
    if (velocity.lengthSq() > 0) {
      const speed = Math.max(5, r * 0.02) * (keys.has("shift") ? 3 : 1);
      walk.pos.addScaledVector(velocity.normalize(), speed * dt);
    }
    walk.pos.y = Math.max(bbox.min.y + 0.4, Math.min(walk.pos.y, bbox.max.y + Math.max(20, s.y * 0.5)));
    camera.position.copy(walk.pos);
  } else {
    camera.position.setFromSpherical(orbit).add(target);
    camera.lookAt(target);
  }
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
})(performance.now());
};
</script></body></html>
`;
}

export class Scene3DTool implements AgentTool<typeof scene3dSchema, Scene3DDetails> {
	readonly name = "scene3d";
	readonly approval = "write" as const;
	readonly label = "Scene3D";
	readonly summary =
		"Build a 3D scene (city, buildings, figures) as a Three.js page — deterministic layout, facades and windows, no external app";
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
			rejectUnknownFields(params as Record<string, unknown>, SCHEMA_KEYS, `scene3d op=${String(params.op)}`);
			const allowed = OP_FIELDS[params.op];
			if (allowed !== undefined) {
				rejectInapplicableFields(params as Record<string, unknown>, allowed, params.op);
			}
			let text: string;
			switch (params.op) {
				case "city":
					text = buildCity(state, params);
					break;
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
				case "carve":
					text = carveOpening(state, params);
					break;
				case "slice":
					text = slicePart(state, params);
					break;
				case "curve":
					text = addCurve(state, params);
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
					text = summarise(state, params.tag);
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
					state.limit = MAX_PARTS;
					state.lastEmit = undefined;
					text = "scene3d: scratchpad cleared";
					break;
				case "emit": {
					if (state.parts.length === 0) throw new Error("nothing to emit; build a scene first");
					// an exact duplicate is never a design: drop it before anything reads the scene
					const kept = new Map<string, Scene3DPart>();
					const dropped: string[] = [];
					for (const part of state.parts) {
						const key = partKey(part);
						if (kept.has(key)) dropped.push(part.tag);
						else kept.set(key, part);
					}
					if (dropped.length > 0) state.parts = [...kept.values()];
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
								`Give each one \`on: "<tag>"\` (attachment derives only the coordinates you omit), ` +
								`or lower it to y <= ${GROUND_EPSILON} so it rests on the ground.`,
						);
					}
					const path = params.path?.trim() || "scene3d.html";
					const source = html(state);
					const syntaxError = checkScript(source);
					if (syntaxError) {
						throw new Error(`generated scene script does not parse: ${syntaxError}`);
					}
					await Bun.write(path, source);
					state.lastEmit = { path, parts: state.parts.length };
					text =
						`scene3d: wrote ${state.parts.length} parts to ${path}` +
						(problems.length > 0
							? `\nvalidate: ${problems.length} warning(s)\n` +
								problems.map(problem => `  ${problem.code}: ${problem.message}`).join("\n")
							: "\nvalidate: no structural problems") +
						(dropped.length > 0 ? `\ndropped ${dropped.length} duplicate part(s): ${dropped.join(", ")}` : "");
					const content: AgentToolResult<Scene3DDetails>["content"] = [{ type: "text", text }];
					const previews: string[] = [];
					if (params.preview === true) {
						try {
							const shots = await screenshotHtmlFile(path, {
								views: ["eye", "aerial"],
								width: 1280,
								height: 800,
							});
							for (const shot of shots) {
								previews.push(shot.view);
								content.push({
									type: "image",
									data: Buffer.from(shot.png).toString("base64"),
									mimeType: "image/png",
								});
							}
							text += `\npreview: ${previews.join(" + ")} rendered`;
							content[0] = { type: "text", text };
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error);
							text += `\npreview unavailable: ${message}`;
							content[0] = { type: "text", text };
						}
					} else {
						text += `\nnext: verify the render — call emit with preview=true to get eye-level and aerial screenshots`;
						content[0] = { type: "text", text };
					}
					return {
						content,
						details: { parts: state.parts, path, ...(previews.length > 0 ? { previews } : {}) },
					};
				}
			}
			if (state.parts.length > state.limit) throw new Error(`scene exceeds ${state.limit} parts`);
			if (params.op === "building" || params.op === "figure" || params.op === "massing" || params.op === "city") {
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
