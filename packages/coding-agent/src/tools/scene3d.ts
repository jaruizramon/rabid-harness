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
import { runSculta } from "./scene3d-sculta";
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
/** Triangle budget of one `sculta` call: its meshes ride in every later tool result and the page. */
const MAX_SCULTA_TRIANGLES = 20_000;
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
/** Hosts `radial` can ring: round in plan, so one radius describes the whole copy. */
const ROUND_HOSTS: Record<string, true> = { cylinder: true, frustum: true, cone: true, dome: true, sphere: true };

const Op = type(
	'"city" | "massing" | "windows" | "cornice" | "door" | "mast" | "carve" | "slice" | "curve" | "building" | "figure" | "part" | "sculta" | "view" | "validate" | "groom" | "reset" | "emit"',
);
const Build = type('"slim" | "regular" | "heavy"');
const Shape = type(
	'"box" | "cylinder" | "sphere" | "capsule" | "cone" | "frustum" | "chamfered" | "torus" | "icosahedron" | "sign" | "wedge" | "dome"',
);
const Material = type('"stone" | "glass" | "metal" | "window" | "accent"');

const FREE_DESCRIPTION =
	"part/curve: this piece is its own element of the scene and touches nothing — a hovering platform, a drone, a cloud, a banner strung in mid-air, a distant elevated object. `on` is only for a piece that is physically part of another piece; `free: true` skips that rule and never combines with `on`. A piece whose bottom is at y <= 0.5 needs neither";

/** One entry of a batched `op: "part"` call. Same fields as a single part. */
const PartSpec = type({
	tag: type("string").describe("unique tag for this piece"),
	"label?": type("string").describe(
		"human-readable category: finger, palm, thumb, window, door, frame, wall, roof, …",
	),
	"shape?": Shape,
	"w?": type("number").describe("width (diameter for round shapes)"),
	"h?": type("number").describe("height; sphere defaults to w"),
	"d?": type("number").describe("depth/girth; round shapes default to w"),
	"x?": type("number").describe("centre x"),
	"y?": type("number").describe("bottom-face height"),
	"z?": type("number").describe("centre z"),
	"on?": type("string").describe("tag of the part this piece attaches to"),
	"free?": type("boolean").describe(FREE_DESCRIPTION),
	"mount?": type('"top" | "bottom" | "left" | "right" | "front" | "back"'),
	"align?": type('"center" | "bottom"'),
	"at?": type("number"),
	"material?": Material,
	"color?": type("string"),
	"topWidth?": type("number"),
	"sides?": type("number"),
	"chamfer?": type("number").describe("chamfered: absolute corner cut depth"),
	"text?": type("string").describe("sign: text drawn on the panel (max 80 chars)"),
	"textColor?": type("string").describe("sign: text hex (default white)"),
	"background?": type("string").describe("sign: panel background hex (default near-black)"),
	"high?": type('"front" | "back" | "left" | "right"'),
	"lift?": type("number"),
	"profile?": type('"onion" | "bell" | "hemisphere" | "ogee" | "pointed"'),
	"radial?": type("number").describe(
		"part: copies evenly ringed around a round host; needs on. 2-64 (fins, legs, bolts, columns)",
	),
	"start?": type("number").describe("part radial: angle of the first copy about the host, degrees (default 0)"),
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
	"partitions?": type("boolean").describe(
		"building: add interior partition walls and an interior door (default true for closed, false for cutaway)",
	),
	"roof?": type('"flat" | "hip" | "gable"').describe("building: roof form, default hip"),
	"stairs?": type("boolean").describe("building: emit a stair between storeys (default true)"),
	"windowSpacing?": type("number").describe("building: target distance between window centres, default 2.4"),
	"bays?": type("number").describe("building: window bays per facade, overriding windowSpacing"),
	"fingers?": type("boolean").describe("figure: emit phalanges (default true)"),
	"face?": type("boolean").describe("figure: emit eyes, nose and ears (default true)"),
	"skin?": type("string").describe(
		"figure: skin hex (#rrggbb or #rgb) for head, neck, hands and uncovered limbs; no extra geometry",
	),
	"top?": type("string").describe(
		"figure: shirt/top hex; recolours chest, shoulders and upper arms — never adds a garment solid",
	),
	"trousers?": type("string").describe(
		"figure: trousers/skirt hex; recolours pelvis, thighs, knees and shins, including the crotch",
	),
	"shoes?": type("string").describe("figure: shoe hex for the feet"),
	"sleeves?": type('"short" | "long"').describe(
		"figure: long sleeves recolour the forearms with `top` (default short)",
	),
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
	"sides?": type("number").describe(
		"part: polygon sides for shape=frustum, 3-24 — 4 = box (default), 8 = octagon, 24 ≈ round",
	),
	"baseWidth?": type("number").describe("width of the lowest tier, in scene units"),
	"taper?": type("number").describe("width of each tier over the one below, 0.6-0.95"),
	"totalHeight?": type("number").describe("height of the whole stack"),
	"material?": Material.describe("surface family; accent uses `color`"),
	"color?": type("string").describe(
		"hex colour (#rrggbb or #rgb), used when material is accent. A 0x-prefixed string is accepted and normalised; anything else is rejected",
	),
	"on?": type("string").describe("tag of the part this piece attaches to"),
	"free?": type("boolean").describe(FREE_DESCRIPTION),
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
	"radius?": type("number").describe("curve: arc radius; groom: player clearance radius (default 0.3)"),
	"from?": type("string").describe("groom: anchor tag or label to start the path trace from"),
	"to?": type("string").describe("groom: anchor tag or label to reach"),
	"cell?": type("number").describe("groom: navigation grid cell size in scene units (default 0.25)"),
	"sweep?": type("number").describe("curve: arc sweep in degrees, default 90"),
	"start?": type("number").describe("curve/part radial: start angle in degrees"),

	"depth?": type("number").describe("carve: how deep the opening cuts; omit to cut through the host"),
	"rows?": type("number").describe("window rows"),
	"cols?": type("number").describe("window columns"),
	"height?": type("number").describe("figure: total height (default 8); cornice/door/mast: piece height"),
	"width?": type("number").describe("piece width (door, mast)"),
	"overhang?": type("number").describe("cornice overhang past the host face"),
	"tag?": type("string").describe(
		"part: unique tag. building/massing/figure: base tag; passing it allows another group and prefixes every generated tag",
	),
	"label?": type("string").describe(
		"part: human-readable category: finger, palm, thumb, window, door, frame, wall, roof, …",
	),
	"shape?": Shape.describe(
		"box (default), cylinder, sphere, capsule, cone, frustum (tapered polygon), chamfered, torus, icosahedron, sign (text panel), wedge, dome",
	),
	"topWidth?": type("number").describe(
		"frustum: width of the top face, not a taper fraction; defaults to w (a straight prism); 0 < topWidth <= 4w",
	),
	"chamfer?": type("number").describe("chamfered: absolute corner cut depth"),
	"text?": type("string").describe("sign: text drawn on the panel (max 80 chars)"),
	"textColor?": type("string").describe("sign: text hex (default white)"),
	"background?": type("string").describe("sign: panel background hex (default near-black)"),
	"rotX?": type("number").describe("rotation about X in degrees (pitched roofs, ramps)"),
	"rotY?": type("number").describe("rotation about Y in degrees (turns the part or a whole building/massing)"),
	"rotZ?": type("number").describe("rotation about Z in degrees"),
	"radial?": type("number").describe(
		"part: copies evenly ringed around a round host (`on`); 2-64. Use it for fins, legs, bolts and columns instead of computing x/z by hand",
	),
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
	"code?": type("string").describe(
		"sculta: Sculta-Pipe script (Z up, metres). Every named part becomes a scene part; `_name` parts stay local",
	),
	"preview?": type("boolean").describe(
		"emit: return three-quarter and aerial screenshots of the written scene (default false)",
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
		"partitions",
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
	figure: new Set([
		"op",
		"tag",
		"x",
		"z",
		"rotY",
		"height",
		"build",
		"fingers",
		"face",
		"skin",
		"top",
		"trousers",
		"shoes",
		"sleeves",
	]),
	part: new Set([
		"op",
		"tag",
		"label",
		"shape",
		"w",
		"h",
		"d",
		"x",
		"y",
		"z",
		"on",
		"free",
		"mount",
		"align",
		"at",
		"material",
		"color",
		"topWidth",
		"sides",
		"chamfer",
		"text",
		"textColor",
		"background",
		"high",
		"lift",
		"profile",
		"rotX",
		"rotY",
		"rotZ",
		"radial",
		"start",
		"parts",
	]),
	sculta: new Set(["op", "tag", "label", "code", "x", "y", "z", "on", "free", "material", "color"]),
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
		"free",
	]),
	emit: new Set(["op", "path", "preview"]),
	view: new Set(["op", "tag", "label"]),
	groom: new Set(["op", "from", "to", "radius", "cell"]),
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
	/** Human-readable category (finger, palm, window, door, frame, …), not a unique id. */
	readonly label?: string;
	readonly shape:
		| "box"
		| "cylinder"
		| "sphere"
		| "capsule"
		| "cone"
		| "frustum"
		| "chamfered"
		| "torus"
		| "icosahedron"
		| "sign"
		| "wedge"
		| "dome"
		| "mesh";
	/**
	 * mesh: triangles from the `sculta` op, relative to the part's base centre
	 * (x, y, z), Y up; w/h/d are their bounds. Flat xyz arrays, CCW indices.
	 */
	readonly mesh?: {
		readonly positions: readonly number[];
		readonly normals: readonly number[];
		readonly indices: readonly number[];
	};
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
	/** sign: text and colours */
	readonly text?: string;
	readonly textColor?: string;
	readonly background?: string;
	readonly host?: string;
	/**
	 * An independent element: it deliberately touches nothing, so the attachment
	 * rule and the renderer's ground fit both skip it.
	 */
	readonly free?: boolean;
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
	/** part counts per emitted path, kept across reset so overwriting a scene is visible */
	emits: Map<string, number>;
	/** building used cutaway walls; the eye preview should sit inside */
	interior?: boolean;
}

const SCENES = new WeakMap<ToolSession, SceneState>();

function stateFor(session: ToolSession): SceneState {
	let state = SCENES.get(session);
	if (!state) {
		state = { parts: [], limit: MAX_PARTS, emits: new Map() };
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
/** Two decimals below one unit, so a 0.02 detail never reads as 0.0. */
function fmtDim(value: number): string {
	return value < 1 ? value.toFixed(2) : value.toFixed(1);
}

function partDimensions(
	shape: Scene3DPart["shape"],
	params: Scene3DParams,
): { readonly w: number; readonly h: number; readonly d: number } {
	const w = params.w;
	if (w === undefined || !Number.isFinite(w) || w <= 0) throw new Error("w must be a positive number");
	const h =
		params.h ??
		(shape === "sphere" || shape === "icosahedron"
			? w
			: shape === "torus"
				? Math.max(0.1, w * 0.2)
				: shape === "sign"
					? Math.max(0.2, w * 0.25)
					: undefined);
	if (h === undefined || !Number.isFinite(h) || h <= 0) {
		throw new Error(`h must be a positive number for shape=${shape}`);
	}
	const d =
		params.d ??
		(shape === "sphere" ||
		shape === "capsule" ||
		shape === "cone" ||
		shape === "cylinder" ||
		shape === "frustum" ||
		shape === "dome" ||
		shape === "icosahedron"
			? w
			: shape === "torus"
				? h
				: shape === "sign"
					? 0.05
					: undefined);
	if (d === undefined || !Number.isFinite(d) || d <= 0) {
		throw new Error(`d must be a positive number for shape=${shape}`);
	}
	const minimum = 0.02;
	if (w < minimum || h < minimum || d < minimum) {
		throw new Error(
			`w/h/d must be at least ${minimum} scene units; thin details need 0.05-0.1 to render. ` +
				`Got ${w}x${h}x${d}.`,
		);
	}
	if (shape === "torus" && w <= h + minimum) {
		throw new Error("torus: w is the outer diameter and h is the tube diameter; w must exceed h");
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
	// Width is the measurement a reference image does not hand over: report the silhouette
	// and the compounded setback so a needle can be caught before the render.
	const midShaft = tiersBuilt[Math.floor(tiersBuilt.length / 2)]?.w ?? base;
	const topWidth = tiersBuilt.at(-1)?.w ?? base;
	const aspect = total / midShaft;
	const widthCaution =
		aspect > 12
			? " — check the reference; a shaft this slender reads as a needle unless it is deliberate"
			: topWidth / base < 0.4 && tiers >= 3
				? " — setbacks remove most of the base; check the reference crown/shaft ratio"
				: "";
	const widthLine =
		`width: base ${base.toFixed(1)}, mid-shaft ${midShaft.toFixed(1)}, top ${topWidth.toFixed(1)}` +
		` · height/shaft ${aspect.toFixed(1)}:1${widthCaution}`;
	const notes = style && style.notes.length > 0 ? ["", ...style.notes.map(note => `note: ${note}`)] : [];
	return [header, widthLine, ...rows, ...notes].join("\n");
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
		material:
			params.material === undefined || (params.material === "stone" && params.color !== undefined)
				? "accent"
				: params.material,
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
			...(params.free === true ? { free: true } : {}),
			rot: [0, -(90 + theta), 0],
		});
	}
	state.parts.push(...pieces);
	return (
		`curve: ${segments} segments of ${length.toFixed(2)} on r=${radius} (${sweep}°), ` +
		`tags ${tag}_1..${tag}_${segments}` +
		(params.free === true ? " · free: independent element" : "")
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
			...(host.free ? { free: true } : {}),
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
		if (piece.host !== undefined || piece.free || piece.y <= GROUND_EPSILON) return piece;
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
	// A garment is a colour on the body volume, never a second solid: `top`, `trousers`
	// and `shoes` tint the parts they cover and add no parts. A dressed figure with
	// no explicit `skin` gets a skin tone rather than a stone mannequin.
	const tint = (value: string | undefined): string | undefined =>
		value === undefined ? undefined : normalizeColor(value);
	const top = tint(params.top);
	const trousers = tint(params.trousers);
	const shoes = tint(params.shoes);
	const dressed = top !== undefined || trousers !== undefined || shoes !== undefined;
	const skin = tint(params.skin) ?? (dressed ? "#c98d68" : undefined);
	const sleevesLong = params.sleeves === "long";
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
		color?: string,
		topWidth?: number,
		rot?: readonly [number, number, number],
	) => {
		state.parts.push({
			tag,
			shape,
			x,
			y,
			z,
			w,
			h,
			d,
			material: color === undefined ? mat : "accent",
			...(color === undefined ? {} : { color }),
			...(topWidth === undefined ? {} : { topWidth }),
			...(rot === undefined ? {} : { rot }),
			...(host ? { host } : {}),
		});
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
	push(
		"figure_foot_l",
		"box",
		-legX,
		y,
		0.15 * hu,
		0.55 * hu * girth,
		footH,
		1.0 * hu,
		undefined,
		material,
		shoes ?? skin,
	);
	push(
		"figure_foot_r",
		"box",
		legX,
		y,
		0.15 * hu,
		0.55 * hu * girth,
		footH,
		1.0 * hu,
		undefined,
		material,
		shoes ?? skin,
	);
	y += footH;
	// shins + knees
	push(
		"figure_shin_l",
		"capsule",
		-legX,
		y,
		0,
		0.62 * hu * girth,
		shinH,
		0.62 * hu * girth,
		"figure_foot_l",
		material,
		trousers ?? skin,
	);
	push(
		"figure_shin_r",
		"capsule",
		legX,
		y,
		0,
		0.62 * hu * girth,
		shinH,
		0.62 * hu * girth,
		"figure_foot_r",
		material,
		trousers ?? skin,
	);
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
		material,
		trousers ?? skin,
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
		material,
		trousers ?? skin,
	);
	y += shinH;
	// thighs
	push(
		"figure_thigh_l",
		"capsule",
		-legX,
		y,
		0,
		0.85 * hu * girth,
		thighH,
		0.85 * hu * girth,
		"figure_knee_l",
		material,
		trousers ?? skin,
	);
	push(
		"figure_thigh_r",
		"capsule",
		legX,
		y,
		0,
		0.85 * hu * girth,
		thighH,
		0.85 * hu * girth,
		"figure_knee_r",
		material,
		trousers ?? skin,
	);
	y += thighH;
	// pelvis, chest, neck, head
	push(
		"figure_pelvis",
		"frustum",
		0,
		y,
		0,
		1.2 * hu * girth,
		pelvisH,
		0.78 * hu,
		"figure_thigh_l",
		material,
		trousers ?? skin,
		1.35 * hu * girth,
	);
	y += pelvisH;
	// ribcage tapers gently; a separate shoulder bar carries the width so the torso
	// does not read as a fan
	push(
		"figure_chest",
		"frustum",
		0,
		y,
		0,
		1.2 * hu * girth,
		chestH,
		0.85 * hu,
		"figure_pelvis",
		material,
		top ?? skin,
		1.45 * hu * girth,
	);
	push(
		"figure_shoulders",
		"box",
		0,
		y + chestH - 0.42 * hu,
		0,
		chestTop,
		0.42 * hu,
		0.8 * hu,
		"figure_chest",
		material,
		top ?? skin,
	);
	y += chestH;
	push("figure_neck", "capsule", 0, y, 0, 0.38 * hu, neckH, 0.38 * hu, "figure_chest", material, skin);
	y += neckH;
	push("figure_head", "sphere", 0, y, 0, 0.9 * hu, headH, 0.95 * hu, "figure_neck", material, skin);

	// arms, hanging from the shoulders
	const shoulderY = y - neckH - chestH * 0.08;
	const upperH = 1.5 * hu;
	const foreH = 1.15 * hu;
	const palmH = 0.55 * hu;
	const palmW = 0.46 * hu * girth;
	const palmD = 0.18 * hu;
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
			material,
			top ?? skin,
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
			material,
			top ?? skin,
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
			material,
			sleevesLong ? (top ?? skin) : skin,
		);
		const palmTop = shoulderY - upperH - foreH + 0.35 * hu;
		const palmBottom = palmTop - palmH;
		push(
			`figure_palm_${s}`,
			"capsule",
			side * shoulderX,
			palmBottom,
			0,
			palmW,
			palmH,
			palmD,
			`figure_forearm_${s}`,
			material,
			skin,
		);
		// Palmar muscle masses: a subtle thenar pad at the thumb base and a
		// hypothenar pad at the little-finger base. They are body volumes, not
		// garment solids, and they merge into the capsule palm.
		push(
			`figure_thenar_${s}`,
			"sphere",
			side * (shoulderX + palmW / 2 - 0.06 * hu),
			palmBottom + 0.1 * hu,
			0.045 * hu,
			0.12 * hu,
			0.16 * hu,
			0.1 * hu,
			`figure_palm_${s}`,
			material,
			skin,
		);
		push(
			`figure_hypothenar_${s}`,
			"sphere",
			side * (shoulderX - palmW / 2 + 0.06 * hu),
			palmBottom + 0.12 * hu,
			0.035 * hu,
			0.1 * hu,
			0.14 * hu,
			0.08 * hu,
			`figure_palm_${s}`,
			material,
			skin,
		);
		if (params.fingers !== false) {
			// Knuckle centres run lateral (index, nearest the thumb) to medial (little).
			const pitch = palmW / 4.6;
			const fingerW = pitch * 0.9;
			const middle = 0.45 * hu;
			// A flat palm gives every finger the same root line; an arched knuckle line
			// needs a shaped palm edge, so the builder keeps the roots on the face.
			const fingers = [{ ratio: 0.91 }, { ratio: 1.0 }, { ratio: 0.92 }, { ratio: 0.75 }] as const;
			// proximal : middle : distal — the proximal phalanx is the longest bone
			const phalanx = [0.5, 0.3, 0.2] as const;
			const palmRadius = palmW / 2;
			for (const [f, finger] of fingers.entries()) {
				const dx = (1.5 - f) * pitch;
				const fx = side * (shoulderX + dx);
				const length = middle * finger.ratio;
				// The capsule palm's rounded distal cap is the knuckle arch: an outer
				// finger starts higher on the curve instead of floating off a flat edge.
				const sag = palmRadius - Math.sqrt(Math.max(0, palmRadius * palmRadius - dx * dx));
				let top = palmBottom + sag;
				for (let p = 0; p < 3; p++) {
					const h = length * phalanx[p]!;
					const overlap = 0.03 * hu;
					const partY = top - h + overlap;
					push(
						`figure_finger_${s}${f}_${p}`,
						"capsule",
						fx,
						partY,
						p * 0.008 * hu,
						p === 2 ? fingerW * 1.06 : fingerW,
						h,
						p === 2 ? fingerW * 1.06 : fingerW,
						p === 0 ? `figure_palm_${s}` : `figure_finger_${s}${f}_${p - 1}`,
						material,
						skin,
					);
					top = partY;
				}
			}
			// The thumb is its own digit: two phalanges, 0.72 of the middle finger,
			// rooted on the radial edge and offset forward. Its tip lands at the index MCP.
			const thumbW = fingerW * 1.25;
			const thumbLen = middle * 0.72;
			const prox = thumbLen * 0.58;
			const dist = thumbLen * 0.42;
			const proxAngle = 20;
			const distAngle = 35;
			const rad = (degrees: number) => (degrees * Math.PI) / 180;
			const thumbRootX = side * (shoulderX + palmW / 2 - 0.07 * hu);
			const thumbTopY = palmBottom + 0.12 * hu;
			// `y` is a bottom face, and the mesh rotates about its centre: subtract half
			// the height after placing the rotated top endpoint on the palm.
			const proxCenterY = thumbTopY - (prox / 2) * Math.cos(rad(proxAngle));
			const proxX = thumbRootX + side * (prox / 2) * Math.sin(rad(proxAngle));
			push(
				`figure_thumb_${s}_0`,
				"capsule",
				proxX,
				proxCenterY - prox / 2,
				0.08 * hu,
				thumbW,
				prox,
				thumbW,
				`figure_palm_${s}`,
				material,
				skin,
				undefined,
				[0, 0, side * proxAngle],
			);
			const proxBottomX = thumbRootX + side * prox * Math.sin(rad(proxAngle));
			const proxBottomY = thumbTopY - prox * Math.cos(rad(proxAngle));
			const distCenterY = proxBottomY + 0.015 * hu - (dist / 2) * Math.cos(rad(distAngle));
			const distX = proxBottomX + side * (dist / 2) * Math.sin(rad(distAngle));
			push(
				`figure_thumb_${s}_1`,
				"capsule",
				distX,
				distCenterY - dist / 2,
				0.095 * hu,
				thumbW * 0.9,
				dist,
				thumbW * 0.9,
				`figure_thumb_${s}_0`,
				material,
				skin,
				undefined,
				[0, 0, side * distAngle],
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
			"#2a2f36",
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
			"#2a2f36",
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
			material,
			skin,
		);
		push(
			"figure_ear_l",
			"sphere",
			-0.45 * hu,
			headY + 0.5 * headH,
			0,
			0.12 * hu,
			0.2 * hu,
			0.12 * hu,
			"figure_head",
			material,
			skin,
		);
		push(
			"figure_ear_r",
			"sphere",
			0.45 * hu,
			headY + 0.5 * headH,
			0,
			0.12 * hu,
			0.2 * hu,
			0.12 * hu,
			"figure_head",
			material,
			skin,
		);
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
	if (params.cutaway === true) state.interior = true;
	if (!placement && state.parts.some(part => part.tag.startsWith("b_"))) {
		throw new Error("a building already exists; pass tag (and x/z) to add another, or reset");
	}
	const before = state.parts.length;
	const text = placeGroup(state, placement, () => buildBuildingGroup(state, params));
	// Anchors the furniture needs, read from the placed parts so a moved building reports
	// its real tags and coordinates. A model given only "floor levels" re-derived every y by
	// hand and left the room floating 7-22 cm above its floor.
	const made = state.parts.slice(before);
	const storeys = new Map<string, Scene3DPart[]>();
	for (const part of made) {
		const match = /(^|_)(b_slab_\d+)(_[a-d])?$/.exec(part.tag);
		if (match === null) continue;
		const key = part.tag.slice(0, part.tag.length - (match[3]?.length ?? 0));
		storeys.set(key, [...(storeys.get(key) ?? []), part]);
	}
	const lines = [...storeys.entries()].map(([floor, pieces]) => {
		const top = (pieces[0]!.y + pieces[0]!.h).toFixed(2);
		const host =
			pieces.length === 1
				? `on:"${floor}"`
				: `on: the piece under it (${pieces.map(piece => piece.tag).join(", ")}, around the stairwell)`;
		return `floor ${floor}: top y=${top}; stand furniture with ${host} plus your x/z — y is derived, do not type it`;
	});
	const ground = storeys.values().next().value?.[0];
	if (ground !== undefined && (placement?.rotY ?? 0) === 0) {
		const wall = (side: string) => made.find(part => part.tag.endsWith(`b_wall_${side}_1`));
		const g = boxOf(ground);
		const [n, s, w, e] = [wall("n"), wall("s"), wall("w"), wall("e")];
		const x0 = w ? boxOf(w).x1 : g.x0;
		const x1 = e ? boxOf(e).x0 : g.x1;
		const z0 = n ? boxOf(n).z1 : g.z0;
		const z1 = s ? boxOf(s).z0 : g.z1;
		const open = [s ? "" : "south", e ? "" : "east"].filter(Boolean);
		lines.push(
			`room interior: x ${x0.toFixed(2)}..${x1.toFixed(2)}, z ${z0.toFixed(2)}..${z1.toFixed(2)}` +
				(open.length > 0 ? ` (${open.join(" and ")} open: the floor edge is the limit)` : "") +
				"; keep every footprint inside it",
		);
	}
	return [text, ...lines].join("\n");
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
	const partitions = params.partitions ?? !cutaway;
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

		// interior partitions, kept clear of the stairwell; a cutaway room is open
		if (partitions) {
			const partX = cutaway ? -W * 0.18 : W * 0.18;
			push(`b_part_x_${i + 1}`, partX, floorY, 0, W * 0.55, wallH, t * 0.8, slabTag);
			push(`b_part_z_${i + 1}`, -W * 0.22, floorY, 0, t * 0.8, wallH, D * 0.6, slabTag);
		}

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
		if (partitions) {
			push(`b_door_${i + 1}`, -W * 0.22, floorY, 0, t * 0.9, 2.03, 0.81, `b_part_z_${i + 1}`, "accent");
		}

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
		// only over the walls a cutaway keeps; a south parapet would span the open side in mid-air
		push("b_parapet_n", 0, level(storeys), -D / 2, W - 0.3, 0.45, 0.3, topTag, "stone");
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
		// A batch is one edit: if entry 30 is rejected, entries 0-29 must not survive
		// and turn the retry into a wall of "already exists" errors.
		const snapshot = state.parts.slice();
		for (const [index, spec] of params.parts.entries()) {
			try {
				rejectUnknownFields(spec as Record<string, unknown>, PART_KEYS, `parts[${index}]`);
				lines.push(addPart(state, { ...params, parts: undefined, ...spec } as Scene3DParams));
			} catch (error) {
				state.parts = snapshot;
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`parts[${index}]: ${message} (the batch was rolled back)`);
			}
		}
		return lines.join("\n");
	}
	const tag = params.tag?.trim();
	if (!tag) throw new Error("tag is required for op=part");
	if (state.parts.some(part => part.tag === tag)) throw new Error(`part "${tag}" already exists`);
	const shape = params.shape ?? "box";
	const { w, h, d } = partDimensions(shape, params);
	if (params.free === true && params.on !== undefined) {
		throw new Error(
			`"${tag}" is free (an independent element) but names on:"${params.on}" (a physical attachment). ` +
				"Pick one: drop `on` to place it freely, or drop `free` to attach it.",
		);
	}
	const free = params.free === true;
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
	const label =
		params.label
			?.trim()
			.replace(/[<>\u0000-\u001f]/g, "")
			.slice(0, 60) || undefined;
	const material =
		params.material === undefined || (params.material === "stone" && params.color !== undefined)
			? "accent"
			: params.material;
	// A ring of identical pieces around a shaft is the one placement a small model
	// gets wrong every time: it types sin/cos by hand and buries the piece in the
	// host. The tool owns the radius, the angle and the rotation, so the copies
	// join the host and protrude by their own depth by construction.
	const radialCount = params.radial === undefined ? undefined : Math.trunc(finite(params.radial, "radial", 0));
	if (radialCount !== undefined) {
		if (radialCount < 2 || radialCount > 64) {
			throw new Error("radial must be 2-64: how many copies to ring around the host");
		}
		if (!host) throw new Error('radial needs on: "<host>" — the shaft the copies ring around');
		if (!ROUND_HOSTS[host.shape]) {
			throw new Error(
				`radial needs a round host; "${host.tag}" is a ${host.shape}. On a box, place each side with mount left/right/front/back.`,
			);
		}
		if (explicitX !== undefined || explicitZ !== undefined) {
			throw new Error("radial derives x and z from the host; drop them (y is still yours)");
		}
		if (state.parts.some(part => part.tag.startsWith(`${tag}_`))) {
			throw new Error(`tags ${tag}_1.. already exist; pass a different tag`);
		}
		const startAngle = finite(params.start, "start", 0);
		const ringY = explicitY ?? host.y + host.h * at - (params.align === "bottom" ? 0 : h / 2);
		// the host's radius at the copy's mid-height: a cylinder is w/2, a taper interpolates
		const hostHalfWidth = (height: number): number => {
			const bottom = host.w / 2;
			const top = host.shape === "frustum" ? (host.topWidth ?? host.w) / 2 : host.shape === "cone" ? 0 : bottom;
			const t = host.h > 0 ? Math.min(1, Math.max(0, (height - host.y) / host.h)) : 0;
			return bottom + (top - bottom) * t;
		};
		// 0.01 into the host: a solid joint, not two coplanar faces that z-fight
		const ring = hostHalfWidth(ringY + h / 2) + d / 2 - 0.01;
		const copies: Scene3DPart[] = [];
		for (let index = 0; index < radialCount; index++) {
			const theta = startAngle + (360 * index) / radialCount;
			const radians = (theta * Math.PI) / 180;
			copies.push({
				tag: `${tag}_${index + 1}`,
				shape,
				x: host.x + ring * Math.sin(radians),
				y: ringY,
				z: host.z + ring * Math.cos(radians),
				w,
				h,
				d,
				material,
				...(label ? { label } : {}),
				host: host.tag,
				...(topWidth !== undefined ? { topWidth } : {}),
				rot: [rx ?? 0, theta + (ry ?? 0), rz ?? 0],
				...(params.color !== undefined ? { color: normalizeColor(params.color) } : {}),
				...(shape === "dome" ? { profile: params.profile ?? "onion" } : {}),
			});
		}
		state.parts.push(...copies);
		return (
			`${tag}: ${radialCount} x ${shape} ${fmtDim(w)}x${fmtDim(h)}x${fmtDim(d)} around "${host.tag}" at r=${fmtDim(ring)}, ` +
			`y ${fmtDim(ringY)}..${fmtDim(ringY + h)} — tags ${tag}_1..${tag}_${radialCount}`
		);
	}
	const record: Scene3DPart = {
		tag,
		shape,
		x: px,
		y: py,
		z: pz,
		w,
		h,
		d,
		material,
		...(label ? { label } : {}),
		...(host ? { host: host.tag } : {}),
		...(free ? { free } : {}),
		...(topWidth !== undefined ? { topWidth } : {}),
		...(rot ? { rot } : {}),
		...(params.color !== undefined ? { color: normalizeColor(params.color) } : {}),
		...(shape === "dome" ? { profile: params.profile ?? "onion" } : {}),
		...(shape === "chamfered" && params.chamfer !== undefined ? { chamfer: params.chamfer } : {}),
		...(shape === "sign"
			? {
					text: (params.text ?? "").replace(/[<>]/g, "").slice(0, 80),
					...(params.textColor !== undefined ? { textColor: normalizeColor(params.textColor) } : {}),
					...(params.background !== undefined ? { background: normalizeColor(params.background) } : {}),
				}
			: {}),
	};
	if (host && !touches(host, record)) {
		// Explicit coordinates that miss the host are usually a small model copying a
		// world position onto an attached part. Try the host-derived placement once;
		// valid explicit placements never reach this branch.
		if (explicitX !== undefined || explicitY !== undefined || explicitZ !== undefined) {
			try {
				const derived = addPart(state, { ...params, x: undefined, y: undefined, z: undefined });
				return `${derived} (auto-placed on ${host.tag}; explicit coordinates did not touch the host)`;
			} catch {
				// Fall through to the precise original error.
			}
		}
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
	const taperNote = topWidth !== undefined ? ` top=${fmtDim(topWidth)}` : "";
	return (
		`${tag}${label ? ` [${label}]` : ""}: ${shape} ${fmtDim(w)}x${fmtDim(h)}x${fmtDim(d)}${taperNote} ` +
		`at x=${fmtDim(px)} y=${fmtDim(py)} z=${fmtDim(pz)} (y ${fmtDim(py)}..${fmtDim(py + h)})` +
		(free ? " · free: independent element, attached to nothing by design" : "")
	);
}

/**
 * A Sculta-Pipe script, modelled by the sculta CLI and placed as mesh parts: real
 * booleans, bevels, threads and lofts that no primitive here can express. The
 * script's own coordinates only fix the parts relative to each other; the group's
 * footprint centre lands on x/z (or the host's centre) and its bottom on y (or the
 * host's top, else the ground).
 */
async function addSculpture(state: SceneState, params: Scene3DParams, signal?: AbortSignal): Promise<string> {
	const tag = params.tag?.trim();
	if (!tag) throw new Error("tag is required for op=sculta");
	const code = params.code?.trim();
	if (!code) throw new Error("code is required for op=sculta: a Sculta-Pipe script such as `body = box(1, 1, 1)`");
	if (params.free === true && params.on !== undefined) {
		throw new Error(`"${tag}" is free but names on:"${params.on}"; pick one`);
	}
	const host = params.on === undefined ? undefined : byTag(state.parts, params.on);
	const { meshes, report } = await runSculta(code, signal);
	if (meshes.length === 0) {
		throw new Error(
			"the script exported no part: assign the result to a name (`body = ...`); `_name` parts stay local",
		);
	}
	const triangles = meshes.reduce((sum, mesh) => sum + mesh.indices.length / 3, 0);
	if (triangles > MAX_SCULTA_TRIANGLES) {
		throw new Error(
			`the script made ${triangles} triangles; the budget is ${MAX_SCULTA_TRIANGLES}. Lower segs (cyl/sphere/revolve), subsurf levels or thread turns, or decimate(0.5)`,
		);
	}
	if (state.parts.length + meshes.length > state.limit) {
		throw new Error(`scene would exceed ${state.limit} parts (the script exports ${meshes.length})`);
	}
	const tags = meshes.map(mesh => (meshes.length === 1 ? tag : `${tag}_${mesh.name.replace(/[^A-Za-z0-9_]/g, "_")}`));
	const clash = tags.find(
		(candidate, index) => tags.indexOf(candidate) !== index || state.parts.some(part => part.tag === candidate),
	);
	if (clash !== undefined) throw new Error(`tag "${clash}" is already used; pass a different tag`);

	const bounds = (positions: Float32Array) => {
		const lo = [Infinity, Infinity, Infinity];
		const hi = [-Infinity, -Infinity, -Infinity];
		for (let i = 0; i < positions.length; i += 3) {
			for (let k = 0; k < 3; k++) {
				lo[k] = Math.min(lo[k]!, positions[i + k]!);
				hi[k] = Math.max(hi[k]!, positions[i + k]!);
			}
		}
		return { lo, hi };
	};
	const boxes = meshes.map(mesh => bounds(mesh.positions));
	const groupLo = [0, 1, 2].map(k => Math.min(...boxes.map(box => box.lo[k]!)));
	const groupHi = [0, 1, 2].map(k => Math.max(...boxes.map(box => box.hi[k]!)));
	const px = params.x === undefined ? (host?.x ?? 0) : finite(params.x, "x", 0);
	const py = params.y === undefined ? (host ? host.y + host.h : 0) : finite(params.y, "y", 0);
	const pz = params.z === undefined ? (host?.z ?? 0) : finite(params.z, "z", 0);
	const shift = [px - (groupLo[0]! + groupHi[0]!) / 2, py - groupLo[1]!, pz - (groupLo[2]! + groupHi[2]!) / 2];
	const label =
		params.label
			?.trim()
			.replace(/[<>\u0000-\u001f]/g, "")
			.slice(0, 60) || undefined;
	const color = params.color === undefined ? undefined : normalizeColor(params.color);
	// the lowest part carries the group: it takes `on`/`free`, every other part is hosted on it
	const baseIndex = boxes.reduce((best, box, index) => (box.lo[1]! < boxes[best]!.lo[1]! ? index : best), 0);
	const records = meshes.map((mesh, index): Scene3DPart => {
		const { lo, hi } = boxes[index]!;
		const x = (lo[0]! + hi[0]!) / 2 + shift[0]!;
		const y = lo[1]! + shift[1]!;
		const z = (lo[2]! + hi[2]!) / 2 + shift[2]!;
		const origin = [x - shift[0]!, y - shift[1]!, z - shift[2]!];
		const material =
			params.material === undefined
				? mesh.color !== undefined || color !== undefined
					? "accent"
					: "stone"
				: params.material === "stone" && color !== undefined
					? "accent"
					: params.material;
		const partColor = color ?? (params.material === undefined ? mesh.color : undefined);
		return {
			tag: tags[index]!,
			shape: "mesh",
			x,
			y,
			z,
			w: hi[0]! - lo[0]!,
			h: hi[1]! - lo[1]!,
			d: hi[2]! - lo[2]!,
			material,
			...(partColor !== undefined ? { color: partColor } : {}),
			...(label ? { label } : {}),
			...(index === baseIndex
				? { ...(host ? { host: host.tag } : {}), ...(params.free === true ? { free: true } : {}) }
				: { host: tags[baseIndex]! }),
			mesh: {
				positions: Array.from(mesh.positions, (value, i) => Number((value - origin[i % 3]!).toFixed(4))),
				normals: Array.from(mesh.normals, value => Number(value.toFixed(3))),
				indices: Array.from(mesh.indices),
			},
		};
	});
	const base = records[baseIndex]!;
	if (host && !touches(host, base)) {
		const b = boxOf(base);
		const hb = boxOf(host);
		throw new Error(
			`"${base.tag}" is attached to "${host.tag}" but does not touch it: ` +
				`its box is x=${b.x0.toFixed(2)}..${b.x1.toFixed(2)} y=${b.y0.toFixed(2)}..${b.y1.toFixed(2)} z=${b.z0.toFixed(2)}..${b.z1.toFixed(2)}; ` +
				`host is x=${hb.x0.toFixed(2)}..${hb.x1.toFixed(2)} y=${hb.y0.toFixed(2)}..${hb.y1.toFixed(2)} z=${hb.z0.toFixed(2)}..${hb.z1.toFixed(2)}. ` +
				"Drop the explicit x/y/z and let `on` derive them.",
		);
	}
	state.parts.push(...records);
	const reportLines = report.split("\n");
	return [
		`${tag}: sculta → ${records.length} mesh part${records.length === 1 ? "" : "s"}, ${triangles} triangles`,
		...records.map(
			part =>
				`  ${part.tag}: x=${fmtDim(part.x)} y ${fmtDim(part.y)}..${fmtDim(part.y + part.h)} z=${fmtDim(part.z)} ` +
				`size ${fmtDim(part.w)}x${fmtDim(part.h)}x${fmtDim(part.d)} ${part.material}${part.color ? ` ${part.color}` : ""}` +
				(part.host ? ` on ${part.host}` : part.free ? " free" : ""),
		),
		"sculta report (Z-up script frame):",
		...reportLines.slice(0, 40).map(line => `  ${line}`),
		...(reportLines.length > 40 ? [`  … ${reportLines.length - 40} more lines`] : []),
	].join("\n");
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

/** Every part rests on the ground, names the part it is attached to, or is declared an independent (`free`) element. */
function unparentedParts(parts: readonly Scene3DPart[]): string[] {
	return parts.filter(part => part.host === undefined && !part.free && part.y > GROUND_EPSILON).map(part => part.tag);
}

const FREE_HINT = "if it is a separate element that is meant to touch nothing, pass free:true instead";

/** Actionable attachment hints: name the nearest floor/wall and the exact y to use. */
function unparentedHints(parts: readonly Scene3DPart[]): string[] {
	return parts
		.filter(part => part.host === undefined && !part.free && part.y > GROUND_EPSILON)
		.map(part => {
			const pb = boxOf(part);
			const overlapping = parts.filter(other => {
				if (other === part) return false;
				const ob = boxOf(other);
				return ob.x0 <= pb.x1 && ob.x1 >= pb.x0 && ob.z0 <= pb.z1 && ob.z1 >= pb.z0;
			});
			const floors = overlapping.filter(other => isFloorPart(other)).sort((a, b) => b.y + b.h - (a.y + a.h));
			const wall = overlapping.find(other => {
				const ob = boxOf(other);
				return ob.y0 <= part.y && ob.y1 >= part.y + part.h;
			});
			const floorSupport = floors.find(
				other => other.y + other.h >= part.y - 0.1 && other.y + other.h <= part.y + 0.3,
			);
			if (wall !== undefined && floorSupport === undefined) {
				return `${part.tag}: wall ${wall.tag} spans this height; use on:"${wall.tag}", mount:"front"`;
			}
			const support = floorSupport ?? floors[0];
			if (support !== undefined) {
				const top = support.y + support.h;
				return `${part.tag}: floor ${support.tag} top is y=${fmtDim(top)}; use on:"${support.tag}" or y=${fmtDim(top)}`;
			}
			if (wall !== undefined) {
				return `${part.tag}: wall ${wall.tag} spans this height; use on:"${wall.tag}", mount:"front"`;
			}
			return `${part.tag}: no support; attach with on:"<host>", move its bottom to y<=${GROUND_EPSILON}, or ${FREE_HINT}`;
		});
}

/** A free part whose bottom hovers at most this far above a surface under it was meant to rest on it. */
const NEAR_MISS = 0.5;

interface Hover {
	readonly part: Scene3DPart;
	readonly support: Scene3DPart;
	readonly gap: number;
}

/**
 * Free parts that hover just above a surface they overlap. `free` declares an element that touches
 * nothing — a drone, a distant object — not a plant pot or a table leg 0.2 m over the floor, which is
 * what a model produces when it types absolute `y` for every piece and marks them all free to silence
 * the attachment rule. A part whose bottom sits inside another solid, or that is held beside one
 * reaching lower (a frame on a wall, a leaf in its pot), is carried, not hovering. Rotated parts are
 * skipped: their axis-aligned box is not their footprint.
 */
function hoveringFree(parts: readonly Scene3DPart[], candidates: readonly Scene3DPart[] = parts): Hover[] {
	const hovering: Hover[] = [];
	for (const part of candidates) {
		if (!part.free || part.rot) continue;
		const p = boxOf(part);
		let support: Scene3DPart | undefined;
		let top = -Infinity;
		let carried = false;
		for (const other of parts) {
			if (other === part || other.host === part.tag) continue;
			const o = boxOf(other);
			const overlapsXZ = o.x0 < p.x1 && o.x1 > p.x0 && o.z0 < p.z1 && o.z1 > p.z0;
			const spansBottom = o.y0 < p.y0 - CONTACT_EPSILON && o.y1 > p.y0 + CONTACT_EPSILON;
			if (spansBottom && (overlapsXZ || touches(part, other, 0.01))) {
				carried = true;
				break;
			}
			if (overlapsXZ && o.y1 <= p.y0 + CONTACT_EPSILON && o.y1 > top) {
				top = o.y1;
				support = other;
			}
		}
		const gap = p.y0 - top;
		if (!carried && support !== undefined && gap > CONTACT_EPSILON + 1e-6 && gap <= NEAR_MISS) {
			hovering.push({ part, support, gap });
		}
	}
	return hovering;
}

function hoverReport(hovering: readonly Hover[]): string {
	return (
		`${hovering.length} free part(s) hover just above a surface; \`free\` is for an element that touches nothing, ` +
		"not one that was meant to rest on something:\n" +
		hovering
			.map(({ part, support, gap }) => {
				const top = (support.y + support.h).toFixed(2);
				return `  ${part.tag}: ${gap.toFixed(2)} above ${support.tag} (top y=${top}); use on:"${support.tag}" and omit y and free, or set y=${top}`;
			})
			.join("\n")
	);
}

export interface SceneProblem {
	readonly code:
		| "unparented"
		| "hovering"
		| "hanging"
		| "intersect"
		| "overhang"
		| "degenerate"
		| "occluder"
		| "below-ground"
		| "no-ground"
		| "camera-inside"
		| "stair-blocked"
		| "sliver"
		| "coplanar"
		| "duplicate"
		| "overlap"
		| "slender"
		| "floor-apron";
	readonly parts: readonly string[];
	readonly message: string;
}

interface Box {
	readonly x0: number;
	readonly x1: number;
	readonly y0: number;
	readonly y1: number;
	readonly z0: number;
	readonly z1: number;
}

function boxOf(part: Scene3DPart): Box {
	return {
		x0: part.x - part.w / 2,
		x1: part.x + part.w / 2,
		y0: part.y,
		y1: part.y + part.h,
		z0: part.z - part.d / 2,
		z1: part.z + part.d / 2,
	};
}

function unionBounds(parts: Scene3DPart[]) {
	const boxes = parts.map(boxOf);
	return {
		x0: Math.min(...boxes.map(box => box.x0)),
		x1: Math.max(...boxes.map(box => box.x1)),
		y0: Math.min(...boxes.map(box => box.y0)),
		y1: Math.max(...boxes.map(box => box.y1)),
		z0: Math.min(...boxes.map(box => box.z0)),
		z1: Math.max(...boxes.map(box => box.z1)),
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
		part.mesh?.indices.length ?? 0,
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
			message: `above y=${GROUND_EPSILON} but attached to nothing; attach with on, or ${FREE_HINT}`,
		});
	}

	const hovering = hoveringFree(parts);
	if (hovering.length > 0) {
		problems.push({
			code: "hovering",
			parts: hovering.map(({ part, support, gap }) => `${part.tag} ${gap.toFixed(2)} above ${support.tag}`),
			message:
				"free, but hovers just above a surface it was meant to rest on; attach it with on and omit y and free",
		});
	}

	if (parts.length > 0) {
		// a free element hovers by design, and so does everything hosted on it; only
		// parts rooted elsewhere decide whether the scene has a ground
		const byTagMap = new Map(parts.map(part => [part.tag, part]));
		const rootedInFree = (part: Scene3DPart): boolean => {
			const seen = new Set<string>();
			for (let at: Scene3DPart | undefined = part; at !== undefined && !seen.has(at.tag);) {
				if (at.free) return true;
				seen.add(at.tag);
				at = at.host === undefined ? undefined : byTagMap.get(at.host);
			}
			return false;
		};
		const supported = parts.filter(part => !rootedInFree(part));
		const lowest = supported.length > 0 ? Math.min(...supported.map(part => part.y)) : 0;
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
		// a mesh's bounds are not faces; sculta's own lint reports its contacts
		const boxed = parts.filter(
			part => !part.rot && part.shape !== "sphere" && part.shape !== "capsule" && part.shape !== "mesh",
		);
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

	// A massing whose shaft is far thinner than its height is usually a width error, not a style:
	// height is read from the reference, width is guessed. Warn; let the agent check the reference.
	const towerGroups = new Map<string, Scene3DPart[]>();
	for (const part of parts) {
		const match = /^(.*?)_?tier\d+$/.exec(part.tag);
		if (match === null) continue;
		const key = match[1] ?? "";
		const group = towerGroups.get(key);
		if (group === undefined) towerGroups.set(key, [part]);
		else group.push(part);
	}
	for (const [key, group] of towerGroups) {
		if (group.length < 2) continue;
		const height = Math.max(...group.map(part => part.y + part.h)) - Math.min(...group.map(part => part.y));
		const width = Math.max(...group.map(part => boxOf(part).x1)) - Math.min(...group.map(part => boxOf(part).x0));
		const ratio = height / Math.max(width, 1e-6);
		if (ratio > 12) {
			problems.push({
				code: "slender",
				parts: group.map(part => part.tag),
				message:
					`${key ? `${key}: ` : ""}height/shaft width = ${ratio.toFixed(1)}:1; ` +
					"check the reference width (podium/bays) — a needle is often a width error",
			});
		}
	}

	// An interior floor should be the playable footprint, not a tabletop under the level.
	const isFloor = (part: Scene3DPart): boolean => part.label === "floor" || /(^|_)floor($|_)/.test(part.tag);
	const isWall = (part: Scene3DPart): boolean => part.label === "wall" || /(^|_)wall($|_)/.test(part.tag);
	const floorParts = parts.filter(isFloor);
	const wallParts = parts.filter(isWall);
	if (floorParts.length > 0 && wallParts.length > 0) {
		const floorBox = unionBounds(floorParts);
		const wallBox = unionBounds(wallParts);
		const apron = Math.max(
			wallBox.x0 - floorBox.x0,
			floorBox.x1 - wallBox.x1,
			wallBox.z0 - floorBox.z0,
			floorBox.z1 - wallBox.z1,
		);
		if (apron > 2) {
			problems.push({
				code: "floor-apron",
				parts: floorParts.map(part => part.tag),
				message: `floor extends ${apron.toFixed(1)} m beyond the walls; trim it to a 1–2 m margin`,
			});
		}
	}

	// Pieces of one object share the first tag word (`sofa_arm`, `sofa_frame`; a generator's
	// `b_wall`, `b_slab`) and are built to overlap; pieces of different objects are not.
	const objectOf = new Map(parts.map(part => [part.tag, part.tag.split("_")[0]]));
	const rooms = parts.filter(
		part => !part.ground && (part.label === "floor slab" || isFloor(part) || /(^|_)slab(_|$)/.test(part.tag)),
	);
	if (rooms.length > 0) {
		// Something inside a room that no chain of contact connects to the ground is
		// floating there, whatever `free` says: a lamp standing 8 cm above the floor,
		// a TV above its stand, a pendant under a ceiling that a cutaway removed.
		const index = new Map(parts.map((part, i) => [part.tag, i]));
		const root = parts.map((_, i) => i);
		const find = (i: number): number => {
			while (root[i] !== i) {
				root[i] = root[root[i]!]!;
				i = root[i]!;
			}
			return i;
		};
		for (let i = 0; i < parts.length; i++) {
			for (let j = i + 1; j < parts.length; j++) {
				if (touches(parts[i]!, parts[j]!)) root[find(i)] = find(j);
			}
			const host = parts[i]!.host === undefined ? undefined : index.get(parts[i]!.host!);
			if (host !== undefined) root[find(i)] = find(host);
		}
		const anchored = new Set(parts.filter(part => part.y <= GROUND_EPSILON).map(part => find(index.get(part.tag)!)));
		const lowest = new Map<number, Scene3DPart>();
		for (const [i, part] of parts.entries()) {
			const group = find(i);
			if (anchored.has(group)) continue;
			const p = boxOf(part);
			const inRoom = rooms.some(room => {
				const r = boxOf(room);
				return r.x0 < p.x1 && r.x1 > p.x0 && r.z0 < p.z1 && r.z1 > p.z0 && p.y0 >= r.y1;
			});
			const current = lowest.get(group);
			if (inRoom && (current === undefined || part.y < current.y)) lowest.set(group, part);
		}
		if (lowest.size > 0) {
			problems.push({
				code: "hanging",
				parts: [...lowest.values()].map(part => part.tag),
				message:
					"floats in the room: nothing under or beside it reaches the floor, and whatever rests on it floats too; " +
					"rest it on the surface below (on) or mount it on a wall — a cutaway has no ceiling to hang from",
			});
		}

		// Furniture that runs past the edge of the floor it stands on: through a wall
		// that is not there, or off an open cutaway side.
		const overhangs: string[] = [];
		// one line per object: a bookshelf through a wall is one fix, not one per board
		const overhanging = new Set<string | undefined>();
		for (const part of parts) {
			if (rooms.includes(part) || overhanging.has(objectOf.get(part.tag))) continue;
			const p = boxOf(part);
			const floor = rooms.filter(room => {
				const r = boxOf(room);
				return (
					objectOf.get(room.tag) !== objectOf.get(part.tag) &&
					r.x0 < p.x1 &&
					r.x1 > p.x0 &&
					r.z0 < p.z1 &&
					r.z1 > p.z0 &&
					p.y0 >= r.y1 - CONTACT_EPSILON &&
					p.y0 <= r.y1 + 1
				);
			});
			if (floor.length === 0) continue;
			// split slabs share one top: measure against the whole floor at that height
			const top = Math.max(...floor.map(room => room.y + room.h));
			const level = unionBounds(rooms.filter(room => Math.abs(room.y + room.h - top) <= 0.02));
			const beyond = Math.max(level.x0 - p.x0, p.x1 - level.x1, level.z0 - p.z0, p.z1 - level.z1);
			if (beyond > CONTACT_EPSILON) {
				overhanging.add(objectOf.get(part.tag));
				overhangs.push(`${part.tag} ${beyond.toFixed(2)} past ${floor[0]!.tag}`);
			}
		}
		if (overhangs.length > 0) {
			problems.push({
				code: "overhang",
				parts: overhangs.slice(0, 8),
				message: "runs past the edge of the floor it stands on; move it inside the room",
			});
		}
	}

	// Two different objects passing through each other: a coffee table inside the sofa,
	// a bookshelf through a wall, a frame across a window. A piece wholly inside another
	// (books in a shelf) and the 0.02 bury that hides a joint are not collisions.
	const solids = parts.filter(part => !part.rot && !part.ground);
	const hostOf = new Map(parts.map(part => [part.tag, part.host]));
	const carries = (tag: string, other: string): boolean => {
		const seen = new Set<string>();
		for (let at = hostOf.get(tag); at !== undefined && !seen.has(at); at = hostOf.get(at)) {
			if (at === other) return true;
			seen.add(at);
		}
		return false;
	};
	const inside = (p: Box, q: Box) =>
		p.x0 >= q.x0 - 0.01 &&
		p.x1 <= q.x1 + 0.01 &&
		p.y0 >= q.y0 - 0.01 &&
		p.y1 <= q.y1 + 0.01 &&
		p.z0 >= q.z0 - 0.01 &&
		p.z1 <= q.z1 + 0.01;
	const crossings: string[] = [];
	for (let i = 0; i < solids.length; i++) {
		const a = solids[i]!;
		const A = boxOf(a);
		for (let j = i + 1; j < solids.length; j++) {
			const b = solids[j]!;
			if (objectOf.get(a.tag) === objectOf.get(b.tag) || carries(a.tag, b.tag) || carries(b.tag, a.tag)) continue;
			const B = boxOf(b);
			const dx = Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0);
			const dy = Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0);
			const dz = Math.min(A.z1, B.z1) - Math.max(A.z0, B.z0);
			if (dx <= 0.03 || dy <= 0.03 || dz <= 0.03) continue;
			if (inside(A, B) || inside(B, A)) continue;
			// two walls lapping at a corner share a sliver of their volume; a table in a sofa does not
			if (dx * dy * dz < Math.min(a.w * a.h * a.d, b.w * b.h * b.d) * 0.05) continue;
			crossings.push(`${a.tag}/${b.tag}`);
		}
	}
	if (crossings.length > 0) {
		problems.push({
			code: "intersect",
			parts: crossings.slice(0, 8),
			message: `${crossings.length} pair(s) of different objects pass through each other; move one clear of the other`,
		});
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

type NavAnchor = {
	tag: string;
	label: string;
	x: number;
	z: number;
	y: number;
	part: Scene3DPart;
};

const NAV_ANCHOR_WORDS = [
	"spawn",
	"mid",
	"catwalk",
	"courtyard",
	"path",
	"door",
	"opening",
	"exit",
	"entrance",
] as const;

function isFloorPart(part: Scene3DPart): boolean {
	const text = `${part.label ?? ""} ${part.tag}`.toLowerCase();
	return /(^|[^a-z])floor([^a-z]|$)/.test(text) || /ground/.test(text);
}

function navAnchorOf(part: Scene3DPart): NavAnchor | undefined {
	const source = (part.label ?? part.tag).toLowerCase();
	const label = NAV_ANCHOR_WORDS.find(word => source.includes(word));
	if (label === undefined) return undefined;
	// A room volume anchors at its floor; a platform/pad anchors at its top.
	const y = part.h <= 1 ? part.y + part.h : part.y + 0.1;
	return { tag: part.tag, label, x: part.x, z: part.z, y, part };
}

/**
 * Grooming pass: grid the labelled floor, mark walls/cover as obstacles, BFS from
 * the labelled zones, and report anchors that landed in another component. This
 * catches a doorway that was never carved or a catwalk with no way down.
 */
function groomScene(
	state: SceneState,
	fromQuery?: string,
	toQuery?: string,
	radiusParam?: number,
	cellParam?: number,
): string | undefined {
	const parts = state.parts;
	const floorParts = parts.filter(isFloorPart);
	if (floorParts.length === 0) return undefined;
	const anchors = parts.map(navAnchorOf).filter((anchor): anchor is NavAnchor => anchor !== undefined);
	if (anchors.length === 0) return undefined;

	const floorBox = unionBounds(floorParts);
	const radius = Math.min(3, Math.max(0.05, radiusParam ?? 0.3));
	let cell = Math.min(1, Math.max(0.1, cellParam ?? 0.25));
	const spanX = Math.max(0.1, floorBox.x1 - floorBox.x0);
	const spanZ = Math.max(0.1, floorBox.z1 - floorBox.z0);
	while ((spanX / cell) * (spanZ / cell) > 300_000) cell *= 1.25;
	const cols = Math.max(1, Math.ceil(spanX / cell));
	const rows = Math.max(1, Math.ceil(spanZ / cell));
	const count = cols * rows;
	const x0 = floorBox.x0;
	const z0 = floorBox.z0;

	const cellX = (index: number): number => x0 + ((index % cols) + 0.5) * cell;
	const cellZ = (index: number): number => z0 + (Math.floor(index / cols) + 0.5) * cell;
	const indexAt = (x: number, z: number): number => {
		const col = Math.floor((x - x0) / cell);
		const row = Math.floor((z - z0) / cell);
		if (col < 0 || col >= cols || row < 0 || row >= rows) return -1;
		return row * cols + col;
	};

	// Obstacles are anything above a step that is not a floor, ramp or stair.
	const obstacleParts = parts.filter(part => {
		if (isFloorPart(part)) return false;
		if (part.h <= 0.5 && part.y <= 0.6) return false;
		const text = `${part.label ?? ""} ${part.tag}`.toLowerCase();
		if (/ramp|stair|step|opening/.test(text)) return false;
		return part.y < 1.8 && part.y + part.h > 0.25;
	});
	const blocked = new Uint8Array(count);
	for (const part of obstacleParts) {
		const box = boxOf(part);
		const cx0 = Math.max(0, Math.floor((box.x0 - radius - x0) / cell));
		const cx1 = Math.min(cols - 1, Math.floor((box.x1 + radius - x0) / cell));
		const cz0 = Math.max(0, Math.floor((box.z0 - radius - z0) / cell));
		const cz1 = Math.min(rows - 1, Math.floor((box.z1 + radius - z0) / cell));
		for (let row = cz0; row <= cz1; row++) {
			for (let col = cx0; col <= cx1; col++) blocked[row * cols + col] = 1;
		}
	}

	const floorMasks = floorParts.map(boxOf);
	const walk = new Uint8Array(count);
	let walkable = 0;
	for (let row = 0; row < rows; row++) {
		const z = cellZ(row * cols);
		for (let col = 0; col < cols; col++) {
			const index = row * cols + col;
			if (blocked[index] === 1) continue;
			const x = cellX(index);
			if (!floorMasks.some(box => x >= box.x0 && x <= box.x1 && z >= box.z0 && z <= box.z1)) continue;
			walk[index] = 1;
			walkable += 1;
		}
	}
	if (walkable === 0) return "groom: no walkable floor cells; the floor is covered or missing";

	const component = new Int32Array(count).fill(-1);
	const queue = new Int32Array(count);
	let components = 0;
	for (let start = 0; start < count; start++) {
		if (walk[start] !== 1 || component[start] >= 0) continue;
		let head = 0;
		let tail = 0;
		queue[tail++] = start;
		component[start] = components;
		while (head < tail) {
			const index = queue[head++]!;
			const col = index % cols;
			const row = Math.floor(index / cols);
			if (col > 0) {
				const next = index - 1;
				if (walk[next] === 1 && component[next] < 0) {
					component[next] = components;
					queue[tail++] = next;
				}
			}
			if (col + 1 < cols) {
				const next = index + 1;
				if (walk[next] === 1 && component[next] < 0) {
					component[next] = components;
					queue[tail++] = next;
				}
			}
			if (row > 0) {
				const next = index - cols;
				if (walk[next] === 1 && component[next] < 0) {
					component[next] = components;
					queue[tail++] = next;
				}
			}
			if (row + 1 < rows) {
				const next = index + cols;
				if (walk[next] === 1 && component[next] < 0) {
					component[next] = components;
					queue[tail++] = next;
				}
			}
		}
		components += 1;
	}

	const nearestWalkable = (anchor: NavAnchor): number => {
		const start = indexAt(anchor.x, anchor.z);
		if (start >= 0 && walk[start] === 1) return start;
		const reach = Math.ceil(3 / cell);
		const col = Math.floor((anchor.x - x0) / cell);
		const row = Math.floor((anchor.z - z0) / cell);
		for (let ring = 1; ring <= reach; ring++) {
			for (let dz = -ring; dz <= ring; dz++) {
				for (let dx = -ring; dx <= ring; dx++) {
					if (Math.abs(dx) !== ring && Math.abs(dz) !== ring) continue;
					const c = col + dx;
					const r = row + dz;
					if (c < 0 || c >= cols || r < 0 || r >= rows) continue;
					const index = r * cols + c;
					if (walk[index] === 1) return index;
				}
			}
		}
		return -1;
	};

	const rawObstacleAt = (x: number, z: number): Scene3DPart | undefined =>
		obstacleParts.find(part => {
			const box = boxOf(part);
			return x >= box.x0 && x <= box.x1 && z >= box.z0 && z <= box.z1;
		});

	const anchorCells = anchors.map(anchor => ({ anchor, cell: nearestWalkable(anchor) }));
	const ground = anchorCells.filter(entry => entry.anchor.y <= 1.2);
	const elevated = anchorCells.filter(entry => entry.anchor.y > 1.2);

	let mainComponent = -1;
	const spawnEntry = ground.find(entry => entry.anchor.label === "spawn" && entry.cell >= 0);
	if (spawnEntry) mainComponent = component[spawnEntry.cell]!;
	if (mainComponent < 0) {
		const counts = new Map<number, number>();
		for (let index = 0; index < count; index++) {
			if (component[index] >= 0) counts.set(component[index]!, (counts.get(component[index]!) ?? 0) + 1);
		}
		mainComponent = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1;
	}

	const nearestCellInMain = (x: number, z: number): number => {
		let best = -1;
		let bestDistance = Infinity;
		for (let index = 0; index < count; index++) {
			if (component[index] !== mainComponent) continue;
			const dx = cellX(index) - x;
			const dz = cellZ(index) - z;
			const distance = dx * dx + dz * dz;
			if (distance < bestDistance) {
				bestDistance = distance;
				best = index;
			}
		}
		return best;
	};

	const obstructionBetween = (from: NavAnchor, cellIndex: number): string => {
		const targetX = cellX(cellIndex);
		const targetZ = cellZ(cellIndex);
		for (let step = 1; step <= 30; step++) {
			const t = step / 30;
			const x = from.x + (targetX - from.x) * t;
			const z = from.z + (targetZ - from.z) * t;
			const obstacle = rawObstacleAt(x, z);
			if (obstacle) return `${obstacle.tag} at (${x.toFixed(1)}, ${z.toFixed(1)})`;
		}
		return `a floor gap near (${targetX.toFixed(1)}, ${targetZ.toFixed(1)})`;
	};

	const groundBlocked: string[] = [];
	for (const entry of ground) {
		if (entry.cell < 0) {
			const obstacle = rawObstacleAt(entry.anchor.x, entry.anchor.z);
			groundBlocked.push(
				`${entry.anchor.tag} [${entry.anchor.label}] has no walkable floor` +
					(obstacle ? ` — ${obstacle.tag} covers it` : ""),
			);
			continue;
		}
		const componentId = component[entry.cell]!;
		if (componentId === mainComponent) continue;
		const nearest = nearestCellInMain(entry.anchor.x, entry.anchor.z);
		const obstacle = nearest >= 0 ? obstructionBetween(entry.anchor, nearest) : "the main component";
		groundBlocked.push(
			`${entry.anchor.tag} [${entry.anchor.label}] is in another component — ${obstacle}; carve a 1.0–1.6 m opening or remove the blocker`,
		);
	}

	const verticalBlocked: string[] = [];
	for (const entry of elevated) {
		const access = parts.some(part => {
			const text = `${part.label ?? ""} ${part.tag}`.toLowerCase();
			if (!/ramp|stair|step/.test(text)) return false;
			const box = boxOf(part);
			const anchor = entry.anchor;
			return (
				box.x0 <= anchor.x &&
				box.x1 >= anchor.x &&
				box.z0 <= anchor.z &&
				box.z1 >= anchor.z &&
				part.y <= 1.5 &&
				part.y + part.h >= anchor.y - 0.8
			);
		});
		if (!access) {
			verticalBlocked.push(
				`${entry.anchor.tag} [${entry.anchor.label}] at y=${entry.anchor.y.toFixed(1)} has no ramp/stair to the ground`,
			);
		}
	}

	const findAnchor = (query: string): NavAnchor | undefined => {
		const wanted = query.trim().toLowerCase();
		if (wanted.length === 0) return undefined;
		return (
			anchors.find(anchor => anchor.tag.toLowerCase() === wanted || anchor.label === wanted) ??
			anchors.find(anchor => anchor.tag.toLowerCase().includes(wanted) || anchor.label.includes(wanted))
		);
	};

	if (fromQuery !== undefined && toQuery !== undefined) {
		const from = findAnchor(fromQuery);
		const to = findAnchor(toQuery);
		if (from === undefined || to === undefined) {
			return `groom: no anchor matches ${from === undefined ? `"${fromQuery}"` : `"${toQuery}"`}; label spawn/mid/catwalk/courtyard/path`;
		}
		if (from.y > 1.2 || to.y > 1.2) {
			return `groom: ${from.tag} (y=${from.y.toFixed(1)}) → ${to.tag} (y=${to.y.toFixed(1)}) crosses an elevation; add a ramp/stair and a carved landing`;
		}
		const fromCell = nearestWalkable(from);
		const toCell = nearestWalkable(to);
		if (fromCell < 0 || toCell < 0) return `groom: ${fromCell < 0 ? from.tag : to.tag} is not on a walkable floor`;
		if (component[fromCell] === component[toCell]) {
			return `groom: ${from.tag} → ${to.tag} navigable (${walkable} walkable cells, ${components} component(s))`;
		}
		const obstruction = obstructionBetween(from, toCell);
		return `groom: ${from.tag} → ${to.tag} BLOCKED — ${obstruction}; carve a 1.0–1.6 m opening`;
	}

	const lines = [
		`groom: ${walkable} walkable cells · ${components} component(s) · ` +
			`${ground.length} ground anchor(s)${elevated.length > 0 ? ` · ${elevated.length} elevated` : ""}`,
	];
	if (groundBlocked.length === 0) lines.push("  navigable: all ground anchors are in one component");
	else lines.push(...groundBlocked.map(message => `  blocked: ${message}`));
	if (verticalBlocked.length > 0) lines.push(...verticalBlocked.map(message => `  vertical: ${message}`));
	return lines.join("\n");
}

/** Human-readable category for a generated tag; explicit `label` always wins. */
function labelForTag(tag: string): string | undefined {
	// A placed figure group prefixes every part (`crowd_a_figure_head`), so the
	// category is found wherever `figure_` starts, not only at position 0. The last
	// marker wins: a group tag may itself contain "figure".
	const figureAt = tag.lastIndexOf("figure_");
	if (figureAt >= 0) {
		const figureTag = tag.slice(figureAt);
		if (figureTag.startsWith("figure_finger")) return "finger";
		if (figureTag.startsWith("figure_thumb")) return "thumb";
		if (figureTag.startsWith("figure_palm")) return "palm";
		if (figureTag.startsWith("figure_thenar")) return "thenar";
		if (figureTag.startsWith("figure_hypothenar")) return "hypothenar";
		if (figureTag.startsWith("figure_foot")) return "foot";
		if (figureTag.startsWith("figure_shin")) return "shin";
		if (figureTag.startsWith("figure_knee")) return "knee";
		if (figureTag.startsWith("figure_thigh")) return "thigh";
		if (figureTag.startsWith("figure_pelvis")) return "pelvis";
		if (figureTag.startsWith("figure_chest")) return "chest";
		if (figureTag.startsWith("figure_shoulders")) return "shoulders";
		if (figureTag.startsWith("figure_shoulder_")) return "shoulder";
		if (figureTag.startsWith("figure_upperarm")) return "upper arm";
		if (figureTag.startsWith("figure_forearm")) return "forearm";
		if (figureTag.startsWith("figure_neck")) return "neck";
		if (figureTag.startsWith("figure_head")) return "head";
		if (figureTag.startsWith("figure_eye")) return "eye";
		if (figureTag.startsWith("figure_nose")) return "nose";
		if (figureTag.startsWith("figure_ear")) return "ear";
		return "figure";
	}
	if (/^b_|_b_/.test(tag)) {
		if (tag.includes("door") || tag === "b_entry") return "door";
		if (tag.includes("stair")) return "stair";
		if (tag.includes("slab")) return "floor slab";
		if (tag.includes("wall")) return "wall";
		if (tag.includes("part_x") || tag.includes("part_z") || tag.includes("partition")) return "partition";
		if (tag.includes("roof") || tag.includes("gable") || tag.includes("ridge")) return "roof";
		if (tag.includes("parapet")) return "parapet";
		if (tag.includes("spire")) return "spire";
		if (tag.includes("base")) return "foundation";
		if (tag.includes("tier")) return "tier";
		if (tag.includes("win") || tag.includes("window")) return "window";
		if (tag.includes("frame")) return "frame";
		if (tag.includes("foundation")) return "foundation";
		return "building part";
	}
	if (tag.startsWith("door")) return "door";
	if (tag.startsWith("finger")) return "finger";
	if (tag.startsWith("palm")) return "palm";
	if (tag.startsWith("thumb")) return "thumb";
	if (tag.startsWith("frame")) return "frame";
	if (tag.startsWith("wall")) return "wall";
	if (tag.startsWith("roof")) return "roof";
	if (tag.startsWith("stair")) return "stair";
	if (tag.startsWith("partition")) return "partition";
	if (tag.startsWith("floor") || tag.startsWith("slab")) return "floor slab";
	if (tag.includes("_cut")) return "opening";
	if (tag.includes("ornament")) return "ornament";
	if (/^tier\d+$/.test(tag) || tag.endsWith("_tier")) return "tier";
	if (tag === "base_skirt" || tag.startsWith("base_")) return "base";
	if (tag.startsWith("crown")) return "crown";
	if (tag.startsWith("cornice")) return "cornice";
	if (tag.startsWith("mast")) return "mast";
	if (tag.startsWith("window")) return "window";
	if (tag.includes("_street_")) return "street";
	if (tag.endsWith("_park")) return "park";
	if (/_block_\d+_\d+$/.test(tag)) return "block";
	if (/_lot_/.test(tag)) return "building";
	if (tag.endsWith("_lamp")) return "lamp";
	if (/_tree$|_tree_/.test(tag)) return "tree";
	if (/_bench_/.test(tag)) return "bench";
	if (/_path_/.test(tag)) return "path";
	return undefined;
}

/** Give every generated part a category, leaving an explicit `label` untouched. */
function applyLabels(state: SceneState): void {
	state.parts = state.parts.map(part => {
		if (part.label !== undefined) return part;
		const label = labelForTag(part.tag);
		return label === undefined ? part : { ...part, label };
	});
}

/**
 * Compact scene state: counts, bounds and the last emit. A full listing is
 * thousands of lines and ends up as the largest block in the next summary, so
 * the default answers "what is in here?" without spending the context. A tag
 * prefix asks for the matching parts.
 */
function summarise(state: SceneState, filter: string | undefined, labelFilter?: string): string {
	applyLabels(state);
	if (state.parts.length === 0) {
		return "scene3d: the scratchpad is empty" + (state.lastEmit ? `; last emit ${state.lastEmit.path}` : "");
	}
	const prefix = filter?.trim();
	const label = labelFilter?.trim().toLowerCase();
	if ((prefix !== undefined && prefix.length > 0) || (label !== undefined && label.length > 0)) {
		const matches = state.parts.filter(
			part =>
				(prefix === undefined || prefix.length === 0 || part.tag.startsWith(prefix)) &&
				(label === undefined ||
					label.length === 0 ||
					part.label?.toLowerCase().includes(label) ||
					((label === "window" || label === "frame") && part.detail !== undefined)),
		);
		const what = [prefix ? `tag starts with "${prefix}"` : undefined, label ? `label "${label}"` : undefined]
			.filter(Boolean)
			.join(" and ");
		if (matches.length === 0) return `scene3d: no part has ${what}`;
		const lines = matches.slice(0, 40).map(part => {
			const detail = part.detail ? `  windows ${part.detail.rows}x${part.detail.cols}` : "";
			const named = part.label ? `  [${part.label}]` : "";
			return (
				`${part.tag}${named}  ${part.shape}  x=${fmtDim(part.x)} y=${fmtDim(part.y)} z=${fmtDim(part.z)}` +
				`  w=${fmtDim(part.w)} h=${fmtDim(part.h)} d=${fmtDim(part.d)}  ${part.material}${detail}` +
				(part.free ? "  free" : "")
			);
		});
		if (matches.length > lines.length) lines.push(`… ${matches.length - lines.length} more`);
		return [`scene3d: ${matches.length} part(s) with ${what}`, ...lines].join("\n");
	}
	const counts = new Map<string, number>();
	const labelCounts = new Map<string, number>();
	let minX = Infinity,
		maxX = -Infinity,
		minY = Infinity,
		maxY = -Infinity,
		minZ = Infinity,
		maxZ = -Infinity;
	let windowGrids = 0;
	let freeCount = 0;
	for (const part of state.parts) {
		if (part.free) freeCount += 1;
		const kind = partKind(part);
		counts.set(kind, (counts.get(kind) ?? 0) + 1);
		if (part.label !== undefined) labelCounts.set(part.label, (labelCounts.get(part.label) ?? 0) + 1);
		if (part.detail !== undefined && part.label?.toLowerCase() !== "window") windowGrids += 1;
		minX = Math.min(minX, part.x - part.w / 2);
		maxX = Math.max(maxX, part.x + part.w / 2);
		minY = Math.min(minY, part.y);
		maxY = Math.max(maxY, part.y + part.h);
		minZ = Math.min(minZ, part.z - part.d / 2);
		maxZ = Math.max(maxZ, part.z + part.d / 2);
	}
	if (windowGrids > 0) {
		labelCounts.set("window", (labelCounts.get("window") ?? 0) + windowGrids);
		labelCounts.set("frame", (labelCounts.get("frame") ?? 0) + windowGrids);
	}
	const kinds = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([kind, count]) => `${kind} ${count}`);
	const labels = [...labelCounts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 12)
		.map(([name, count]) => `${name} ${count}`);
	return [
		`scene3d: ${state.parts.length} parts · ${(maxY - minY).toFixed(1)} tall · ` +
			`x ${minX.toFixed(0)}..${maxX.toFixed(0)} y ${minY.toFixed(1)}..${maxY.toFixed(1)} z ${minZ.toFixed(0)}..${maxZ.toFixed(0)}`,
		`  ${kinds.join(", ")}`,
		...(labels.length > 0 ? [`  labels: ${labels.join(", ")}`] : []),
		...(freeCount > 0 ? [`  free (independent, attached to nothing by design): ${freeCount}`] : []),
		state.lastEmit ? `  last emit: ${state.lastEmit.path} (${state.lastEmit.parts} parts)` : "  not emitted yet",
		'  view with tag="<prefix>" or label="finger" lists matching parts',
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
	// A cutaway building's eye preset should sit inside the floor, not on the
	// intact outer wall. Pick the largest floor and look across it.
	const floorParts = state.parts.filter(isFloorPart);
	let insideEye: [number, number, number] | null = null;
	let insideTarget: [number, number, number] | null = null;
	if (state.interior === true && floorParts.length > 0) {
		const floor = [...floorParts].sort((a, b) => b.w * b.d - a.w * a.d)[0]!;
		const fb = boxOf(floor);
		const cx = (fb.x0 + fb.x1) / 2;
		const cz = (fb.z0 + fb.z1) / 2;
		const eyeY = fb.y1 + 1.6;
		insideEye = [cx, eyeY, fb.z1 + Math.max(1.5, (fb.z1 - fb.z0) * 0.35)];
		insideTarget = [cx, eyeY - 0.2, cz];
	}
	// The ground sits under the lowest part. A scene made only of free elements would
	// otherwise set it flush under its lowest hovering object, so it gets y = 0 (or the
	// lowest part, if one dips below).
	const groundY = state.parts.every(part => part.free) ? bounds.y0 : null;
	const spanY = bounds.y1 - bounds.y0;
	const spanXZ = Math.max(bounds.x1 - bounds.x0, bounds.z1 - bounds.z0);
	const portrait = spanY > 1.45 * spanXZ;
	const vw = portrait ? 720 : 960;
	const vh = portrait ? 960 : 600;
	const geometry: string[] = [];
	const labels: { text: string; x: number; y: number; z: number }[] = [];
	// A label overlay is an index, not a billboard: a few per category stay
	// readable where 36 "window" badges would bury the building.
	const labelBudget = new Map<string, number>();
	const addLabel = (text: string, x: number, y: number, z: number): void => {
		const used = labelBudget.get(text) ?? 0;
		if (used >= 4) return;
		labelBudget.set(text, used + 1);
		labels.push({ text, x, y, z });
	};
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
		if (part.label !== undefined) addLabel(part.label, part.x, part.y + part.h / 2, part.z);
		if (part.detail !== undefined) {
			addLabel("window", part.x, part.y + part.h * 0.35, part.z);
			addLabel("frame", part.x, part.y + part.h * 0.65, part.z);
		}
		// a tier that asks for a recess is drawn as the core behind the facade; the
		// facade itself comes back as a frame around every opening, so a window is a
		// hole in the wall rather than a box stuck on it
		const recess =
			part.detail?.recess !== undefined && part.shape === "box" && !part.rot
				? Math.min(part.detail.recess, Math.min(w, d) * 0.3)
				: 0;
		// Rotation was only wired through box parts; a rotated capsule (a thumb) or
		// cylinder silently rendered upright. One helper keeps every shape honest.
		const rotationArg = (part: Scene3DPart, baseY = 0): string => {
			const rx = ((part.rot?.[0] ?? 0) * Math.PI) / 180;
			const ry = ((part.rot?.[1] ?? 0) * Math.PI) / 180 + baseY;
			const rz = ((part.rot?.[2] ?? 0) * Math.PI) / 180;
			if (rx === 0 && ry === 0 && rz === 0) return "null";
			return `[${rx.toFixed(4)},${ry.toFixed(4)},${rz.toFixed(4)}]`;
		};
		switch (part.shape) {
			case "cylinder": {
				const r = w / 2;
				geometry.push(
					`add(new THREE.CylinderGeometry(${r.toFixed(3)},${r.toFixed(3)},${h.toFixed(3)},24),${material},${cx},${cy},${cz},null,${rotationArg(part)});`,
				);
				break;
			}
			case "torus": {
				const tube = h;
				const radius = Math.max((w - tube) / 2, 0.005);
				geometry.push(
					`add(new THREE.TorusGeometry(${radius.toFixed(3)},${(tube / 2).toFixed(3)},16,32),${material},${cx},${cy},${cz},[1,1,${(d / h).toFixed(3)}],${rotationArg(part)});`,
				);
				break;
			}
			case "icosahedron":
				geometry.push(
					`add(new THREE.IcosahedronGeometry(${(w / 2).toFixed(3)},1),${material},${cx},${cy},${cz},[1,${(h / w).toFixed(3)},${(d / w).toFixed(3)}],${rotationArg(part)});`,
				);
				break;
			case "sign": {
				const text = JSON.stringify(part.text ?? "").replace(/</g, "\\u003c");
				const background = JSON.stringify(part.background ?? "#111111");
				const textColor = JSON.stringify(part.textColor ?? part.color ?? "#ffffff");
				const rot = rotationArg(part);
				geometry.push(
					`(function(){const c=document.createElement('canvas');c.width=512;c.height=Math.max(64,Math.round(512*${h.toFixed(3)}/${w.toFixed(3)}));const x=c.getContext('2d');x.fillStyle=${background};x.fillRect(0,0,c.width,c.height);x.fillStyle=${textColor};x.font='bold '+Math.round(c.height*0.55)+'px sans-serif';x.textAlign='center';x.textBaseline='middle';x.fillText(${text},c.width/2,c.height/2,c.width*0.9);` +
						`const t=new THREE.CanvasTexture(c);t.anisotropy=4;const sign=new THREE.Mesh(new THREE.PlaneGeometry(${w.toFixed(3)},${h.toFixed(3)}),new THREE.MeshBasicMaterial({map:t,side:THREE.DoubleSide}));` +
						`const back=new THREE.Mesh(new THREE.BoxGeometry(${w.toFixed(3)},${h.toFixed(3)},${d.toFixed(3)}),${material});back.position.set(${cx},${cy},${cz});` +
						`sign.position.set(${cx},${cy},${(part.z + d / 2 + 0.001).toFixed(3)});` +
						(rot === "null" ? "" : `sign.rotation.set(...${rot});back.rotation.set(...${rot});`) +
						`scene.add(sign);scene.add(back);boxes.push(back);})();`,
				);
				break;
			}
			case "sphere":
				geometry.push(
					`add(new THREE.SphereGeometry(0.5,24,16),${material},${cx},${cy},${cz},[${w.toFixed(3)},${h.toFixed(3)},${d.toFixed(3)}],${rotationArg(part)});`,
				);
				break;
			case "capsule": {
				// CapsuleGeometry is a cylinder of `body` capped by two hemispheres of
				// `r`, so its height is body + 2r. When h < w a full-width cap pair
				// overshoots the declared height (a distal phalanx came out longer than
				// its bone); shrink the caps to h/2 and stretch the cross-section back
				// out to w x d instead. For h >= w this is exactly the old geometry.
				const r = Math.min(w, h) / 2;
				const body = Math.max(h - 2 * r, 0);
				const sx = w / (2 * r);
				const sz = d / (2 * r);
				geometry.push(
					`add(new THREE.CapsuleGeometry(${r.toFixed(3)},${body.toFixed(3)},8,16),${material},${cx},${cy},${cz},[${sx.toFixed(3)},1,${sz.toFixed(3)}],${rotationArg(part)});`,
				);
				break;
			}
			case "cone":
				geometry.push(
					`add(new THREE.ConeGeometry(${(w / 2).toFixed(3)},${h.toFixed(3)},24),${material},${cx},${cy},${cz},[1,1,${girthScale.toFixed(3)}],${rotationArg(part)});`,
				);
				break;
			case "frustum": {
				// a regular n-gon whose flats face the axes: circumradius = (width/2) / cos(pi/n)
				const sides = Math.min(24, Math.max(3, Math.trunc(part.sides ?? 4)));
				const radius = (half: number) => half / Math.cos(Math.PI / sides);
				const bottom = radius(w / 2);
				const top = radius((part.topWidth ?? w) / 2);
				geometry.push(
					`add(new THREE.CylinderGeometry(${top.toFixed(3)},${bottom.toFixed(3)},${h.toFixed(3)},${sides}),${material},${cx},${cy},${cz},[1,1,${girthScale.toFixed(3)}],${rotationArg(part, Math.PI / sides)});`,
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
			case "mesh": {
				// sculta triangles, local to the base centre like the lathe above
				const mesh = part.mesh;
				if (!mesh) throw new Error(`mesh part "${part.tag}" has no triangles`);
				geometry.push(
					`(function(){const g=new THREE.BufferGeometry();g.setAttribute("position",new THREE.Float32BufferAttribute(${JSON.stringify(mesh.positions)},3));g.setAttribute("normal",new THREE.Float32BufferAttribute(${JSON.stringify(mesh.normals)},3));g.setIndex(${JSON.stringify(mesh.indices)});add(g,${material},${part.x.toFixed(4)},${part.y.toFixed(4)},${part.z.toFixed(4)},null,null);})();`,
				);
				break;
			}
			default:
				geometry.push(
					`add(new THREE.BoxGeometry(${(w - recess * 2).toFixed(3)},${h.toFixed(3)},${(d - recess * 2).toFixed(3)}),${material},${cx},${cy},${cz},null,${rotationArg(part)});`,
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
<html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;background:#0a0e17}canvas{display:block}#scene3d-labels{position:fixed;inset:0;pointer-events:none;z-index:3;display:none}#scene3d-labels span{position:absolute;transform:translate(-50%,-50%);font:10px/1.2 ui-monospace,monospace;color:#dff2ff;background:#0b1220d9;border:1px solid #2a3a4d;border-radius:4px;padding:1px 4px;white-space:nowrap}body.capture #scene3d-labels{display:none!important}#scene3d-hint{position:fixed;left:14px;bottom:12px;z-index:2;font:12px/1.6 ui-monospace,monospace;color:#93a7c1;background:#0b1220d9;border:1px solid #1e2b3d;border-radius:8px;padding:6px 10px;pointer-events:none;user-select:none}body.capture #scene3d-hint{display:none}</style></head>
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
const labelData = ${JSON.stringify(labels.slice(0, 400))};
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
ground.position.y = (${groundY === null ? "null" : groundY.toFixed(3)} ?? bbox.min.y) - 0.01;
// eye computed in TS: guaranteed outside every part, so a large box cannot swallow the camera
camera.position.set(${eye[0].toFixed(3)}, ${eye[1].toFixed(3)}, ${eye[2].toFixed(3)});
const target = new THREE.Vector3(c.x, c.y + s.y * 0.03, c.z);
camera.lookAt(target);
// orbit with no external dependency: the page must stay a single self-contained file
const orbit = new THREE.Spherical().setFromVector3(camera.position.clone().sub(target));
const home = { theta: orbit.theta, phi: orbit.phi, radius: orbit.radius, targetY: target.y };
const insideEye = ${insideEye === null ? "null" : JSON.stringify(insideEye).replace(/</g, "\\u003c")};
const insideTarget = ${insideTarget === null ? "null" : JSON.stringify(insideTarget).replace(/</g, "\\u003c")};
// Screenshot presets; the preview renderer calls this before each capture.
globalThis.__scene3d_view = function (view) {
  // preview capture: no controls overlay, and never a pointer-locked camera
  document.body.classList.add("capture");
  if (document.pointerLockElement) document.exitPointerLock();
  mode = "orbit";
  camera.fov = 34;
  camera.updateProjectionMatrix();
  orbit.theta = home.theta;
  orbit.phi = home.phi;
  orbit.radius = home.radius;
  target.y = home.targetY;
  if (view === "aerial") {
    orbit.theta = home.theta + 0.6;
    orbit.phi = 0.62;
    // Frame the whole subject: the old r*1.8 pushed a tall tower so far away
    // the aerial was a speck. home.radius is already the fitted distance.
    orbit.radius = home.radius;
    target.y = c.y;
  } else if (view === "eye") {
    if (insideEye && insideTarget) {
      camera.fov = 55;
      camera.updateProjectionMatrix();
      target.set(insideTarget[0], insideTarget[1], insideTarget[2]);
      orbit.setFromVector3(new THREE.Vector3(insideEye[0], insideEye[1], insideEye[2]).sub(target));
    } else {
      orbit.theta = home.theta + 0.35;
      // A street-level camera placed by footprint alone ends up inside a tower.
      // Stay on the fitted overview distance and lower the angle instead.
      orbit.radius = home.radius;
      orbit.phi = Math.min(1.5, home.phi + 0.12);
      target.y = c.y;
    }
  }
  camera.position.setFromSpherical(orbit).add(target);
  camera.lookAt(target);
};
// two cameras in one page: orbit to judge the whole model, walk to read the street
const hint = document.createElement("div");
hint.id = "scene3d-hint";
hint.textContent = "drag orbit · wheel zoom · click walk (WASD · shift run · esc orbit) · L labels";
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
    hint.textContent = "drag orbit · wheel zoom · click walk (WASD · shift run · esc orbit) · L labels";
  }
});
document.addEventListener("mousemove", e => {
  if (mode !== "walk") return;
  walk.yaw -= e.movementX * 0.0024;
  walk.pitch = Math.max(-1.45, Math.min(1.45, walk.pitch - e.movementY * 0.0024));
});
window.addEventListener("keydown", e => { keys.add(e.key.toLowerCase()); });
window.addEventListener("keyup", e => { keys.delete(e.key.toLowerCase()); });

const labelLayer = document.createElement("div");
labelLayer.id = "scene3d-labels";
document.body.appendChild(labelLayer);
const labelEntries = labelData.map(item => {
  const el = document.createElement("span");
  el.textContent = item.text;
  labelLayer.appendChild(el);
  return { el, pos: new THREE.Vector3(item.x, item.y, item.z) };
});
let labelsOn = false;
const labelVec = new THREE.Vector3();
function updateLabels() {
  if (!labelsOn) return;
  for (const entry of labelEntries) {
    labelVec.copy(entry.pos).project(camera);
    entry.el.style.display = labelVec.z < 1 ? "block" : "none";
    entry.el.style.left = ((labelVec.x * 0.5 + 0.5) * innerWidth).toFixed(1) + "px";
    entry.el.style.top = ((-labelVec.y * 0.5 + 0.5) * innerHeight).toFixed(1) + "px";
  }
}
document.addEventListener("keydown", e => {
  if (e.key.toLowerCase() !== "l" || e.repeat) return;
  labelsOn = !labelsOn;
  labelLayer.style.display = labelsOn ? "block" : "none";
  if (labelsOn) updateLabels();
});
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
		"Build a 3D scene (city, buildings, figures, Sculta CSG parts) as a Three.js page — groom path-checks levels, cylinder for round shafts, frustum is tapered; deterministic layout and facades";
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
		signal?: AbortSignal,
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
				case "part": {
					const before = state.parts.slice();
					text = addPart(state, params);
					// checked after the whole batch, so a support placed later in the same batch counts
					const hovering = hoveringFree(state.parts, state.parts.slice(before.length));
					if (hovering.length > 0) {
						state.parts = before;
						throw new Error(`${hoverReport(hovering)}\n(the batch was rolled back)`);
					}
					break;
				}
				case "sculta": {
					const before = state.parts.slice();
					text = await addSculpture(state, params, signal);
					const hovering = hoveringFree(state.parts, state.parts.slice(before.length));
					if (hovering.length > 0) {
						state.parts = before;
						throw new Error(`${hoverReport(hovering)}\n(the sculpture was not added)`);
					}
					break;
				}
				case "view":
					text = summarise(state, params.tag, params.label);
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
				case "groom": {
					text =
						groomScene(state, params.from, params.to, params.radius, params.cell) ??
						"groom: no floor and navigation anchors; add a floor and label spawn/mid/catwalk/courtyard/path";
					break;
				}
				case "reset":
					state.parts = [];
					state.limit = MAX_PARTS;
					state.lastEmit = undefined;
					state.interior = undefined;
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
						const hints = unparentedHints(state.parts);
						throw new Error(
							`${loose.length} part(s) are attached to nothing: ${loose.join(", ")}.\n` +
								hints.join("\n") +
								`\nEach piece is one of three things: part of another piece (\`on: "<tag>"\`; attachment derives only the coordinates you omit), ` +
								`resting on the renderer ground (y <= ${GROUND_EPSILON}), or its own element of the scene — ` +
								`a hovering platform, a drone, a distant object — which takes \`free: true\` and needs no neighbour.`,
						);
					}
					const hovering = hoveringFree(state.parts);
					if (hovering.length > 0) throw new Error(`refusing to emit — ${hoverReport(hovering)}`);
					applyLabels(state);
					const hasSpawn = state.parts.some(part => navAnchorOf(part)?.label === "spawn");
					const groom = hasSpawn ? groomScene(state) : undefined;
					if (hasSpawn && groom !== undefined && groom.includes("\n  blocked:")) {
						throw new Error(`refusing to emit — groom found a blocked path:\n${groom}`);
					}
					const path = params.path?.trim() || "scene3d.html";
					const previousParts = state.emits.get(path);
					const previouslyExisted = await Bun.file(path).exists();
					const source = html(state);
					const syntaxError = checkScript(source);
					if (syntaxError) {
						throw new Error(`generated scene script does not parse: ${syntaxError}`);
					}
					await Bun.write(path, source);
					state.emits.set(path, state.parts.length);
					state.lastEmit = { path, parts: state.parts.length };
					const overwriteNote =
						previousParts !== undefined && previousParts !== state.parts.length
							? `\nnote: ${path} previously held ${previousParts} parts; overwrote it with ${state.parts.length}. Reset between scenes and use a distinct path per scene.`
							: previousParts === undefined && previouslyExisted
								? `\nnote: overwrote an existing ${path}; use a distinct path per scene.`
								: "";
					text =
						`scene3d: wrote ${state.parts.length} parts to ${path}` +
						(problems.length > 0
							? `\nvalidate: ${problems.length} warning(s)\n` +
								problems
									.map(problem => {
										const named = problem.parts.slice(0, 6).join(", ");
										const more = problem.parts.length > 6 ? `, +${problem.parts.length - 6} more` : "";
										return `  ${problem.code}${named ? ` [${named}${more}]` : ""}: ${problem.message}`;
									})
									.join("\n")
							: "\nvalidate: no structural problems") +
						(dropped.length > 0 ? `\ndropped ${dropped.length} duplicate part(s): ${dropped.join(", ")}` : "") +
						(groom === undefined ? "" : `\n${groom}`) +
						overwriteNote;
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
						text += `\nnext: verify the render — call emit with preview=true to get three-quarter and aerial screenshots`;
						content[0] = { type: "text", text };
					}
					return {
						content,
						details: { parts: state.parts, path, ...(previews.length > 0 ? { previews } : {}) },
					};
				}
			}
			applyLabels(state);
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
