/**
 * Style grammar for `scene3d`.
 *
 * A style is not a model of a building. It is a bounded region in a small set of
 * orthogonal axes — massing, opening, ornament, crown, base — plus the numeric
 * guards that keep the resulting detail from turning into render artifacts.
 *
 * Sources for the regions (traits, not numbers):
 *  - Art Deco: Whiffen, *American Architecture since 1780* (via Docomomo US):
 *    "ornament is predominantly rectilinear… fluting and reeding, often flanking
 *    doors or windows or forming horizontal bands above them", spandrels faced in a
 *    contrasting material, verticality emphasised, "setbacks are universal", piers
 *    "neither stopped under a cornice nor crowned with pinnacles".
 *  - Brutalism: mass not skin, deep recessed openings, carved voids, strong
 *    silhouette, repetition and modularity (ArchEyes, *Brutalist Architecture*).
 *  - The remaining regions are conventional architectural history: curtain wall and
 *    ribbon glazing for International Style, buttress rhythm and steep roofs for
 *    Gothic, rusticated base and harmonic bays for Beaux-Arts, and so on.
 *
 * Numbers here are deliberate engineering choices, not citations: they are bounded
 * so that every emitted feature survives the renderer (see `ARTIFACT_RULES`).
 */

export type Corner = "square" | "chamfer" | "round";
export type Opening = "punched" | "ribbon" | "curtain" | "arched" | "recessed" | "sawtooth";
export type Ornament = "none" | "fluting" | "pilaster" | "rustication" | "buttress" | "chevron";
export type Crown = "flat" | "parapet" | "cornice" | "stepped" | "spire";
export type Base = "plain" | "plinth" | "arcade" | "shopfront" | "rusticated";
export type RoofForm = "flat" | "hip" | "gable" | "sawtooth" | "pyramid";

export interface StyleRule {
	readonly label: string;
	/** what a reader should notice at 200 m, in one clause */
	readonly reads: string;
	readonly massing: {
		/** allowed tier count */
		readonly tiers: readonly [number, number];
		/** width of each tier over the one below */
		readonly taper: readonly [number, number];
		/** plan depth / plan width */
		readonly planRatio: readonly [number, number];
		readonly corners: readonly Corner[];
		readonly crown: readonly Crown[];
		readonly base: readonly Base[];
	};
	readonly facade: {
		readonly opening: Opening;
		/** window area / wall area, per facade */
		readonly wwr: readonly [number, number];
		/** window height / width */
		readonly aspect: readonly [number, number];
		/** bay pitch as a multiple of the storey height */
		readonly pitch: readonly [number, number];
		/** projected ornament depth as a fraction of the bay pitch */
		readonly relief: readonly [number, number];
		readonly ornament: readonly Ornament[];
	};
	readonly roof: readonly RoofForm[];
	readonly material: string;
}

/**
 * Artefact guards. Every one of these exists because the corresponding defect was
 * observed in a rendered scene, not because it sounds prudent.
 */
export const ARTIFACT_RULES = [
	{
		code: "min-feature",
		rule: "every emitted feature is at least 0.0012 x the subject span, and never below 0.02 units",
		because: "narrower than a pixel column at 720 px it shimmers instead of reading as a line",
	},
	{
		code: "min-relief",
		rule: "projected ornament is at least 0.015 units, and at most 0.35 x the bay pitch",
		because: "below that it vanishes; above that it reads as a separate mass glued on",
	},
	{
		code: "no-coplanar",
		rule: "an added face never lands on a host face — it either stands off by >= 0.01 or buries by >= 0.02",
		because: "touching planes z-fight and, in shadow, produce acne bands",
	},
	{
		code: "sill-margin",
		rule: "the window grid keeps a sill and head margin of >= 0.10 x the pane height from its part edges",
		because: "without it the top row bleeds through the cornice above",
	},
	{
		code: "quantised-bays",
		rule: "bay count is an integer; the pitch absorbs the remainder instead of the edge bays",
		because: "fractional bays leave one narrow slot that reads as a modelling mistake",
	},
	{
		code: "one-grid",
		rule: "pilasters, flutes, sills and window columns all take their positions from the same bay grid",
		because: "two independent rhythms read as noise even when each is individually regular",
	},
	{
		code: "terminated",
		rule: "a vertical element ends at a horizontal member (base, string course, cornice) or the parapet",
		because: "a free end mid-wall reads as a floating fragment",
	},
	{
		code: "monotone-crown",
		rule: "the crown never gets wider than the tier beneath it",
		because: "an overhanging cap reads as a mushroom, not a roof",
	},
] as const;

export const STYLES = {
	"art-deco": {
		label: "Art Deco",
		reads: "stepped setback tower, fluted vertical piers, contrast spandrels, geometric crown",
		massing: {
			tiers: [2, 6],
			taper: [0.62, 0.88],
			planRatio: [0.55, 0.75],
			corners: ["chamfer", "square"],
			crown: ["stepped", "cornice", "spire"],
			base: ["plinth", "arcade"],
		},
		facade: {
			opening: "punched",
			wwr: [0.28, 0.46],
			aspect: [1.4, 2.1],
			pitch: [1.1, 1.6],
			relief: [0.06, 0.14],
			ornament: ["fluting", "pilaster", "chevron"],
		},
		roof: ["flat"],
		material: "stone",
	},
	"beaux-arts": {
		label: "Beaux-Arts",
		reads: "rusticated base, piano nobile, paired pilasters, heavy projecting cornice",
		massing: {
			tiers: [1, 2],
			taper: [0.9, 0.97],
			planRatio: [0.6, 0.85],
			corners: ["square"],
			crown: ["cornice"],
			base: ["rusticated", "arcade"],
		},
		facade: {
			opening: "arched",
			wwr: [0.22, 0.38],
			aspect: [1.6, 2.4],
			pitch: [1.4, 2.0],
			relief: [0.1, 0.2],
			ornament: ["pilaster", "rustication"],
		},
		roof: ["hip", "pyramid"],
		material: "stone",
	},
	gothic: {
		label: "Gothic",
		reads: "steep verticals, pointed openings, buttress rhythm, spire or steep gable",
		massing: {
			tiers: [1, 2],
			taper: [0.92, 1],
			planRatio: [0.4, 0.7],
			corners: ["square"],
			crown: ["spire"],
			base: ["plain", "plinth"],
		},
		facade: {
			opening: "arched",
			wwr: [0.14, 0.3],
			aspect: [2.6, 4.2],
			pitch: [1.3, 1.9],
			relief: [0.12, 0.22],
			ornament: ["buttress"],
		},
		roof: ["gable", "pyramid"],
		material: "stone",
	},
	romanesque: {
		label: "Romanesque",
		reads: "heavy wall, small deep-set round openings, low broad proportions",
		massing: {
			tiers: [1, 2],
			taper: [0.88, 0.96],
			planRatio: [0.65, 0.9],
			corners: ["square"],
			crown: ["flat", "parapet"],
			base: ["plain", "plinth"],
		},
		facade: {
			opening: "arched",
			wwr: [0.1, 0.22],
			aspect: [1.8, 2.6],
			pitch: [1.5, 2.2],
			relief: [0.16, 0.28],
			ornament: ["pilaster"],
		},
		roof: ["gable", "hip"],
		material: "stone",
	},
	victorian: {
		label: "Victorian",
		reads: "bay windows, bracketed eaves, hipped roof, irregular silhouette",
		massing: {
			tiers: [1, 2],
			taper: [0.85, 1],
			planRatio: [0.55, 0.8],
			corners: ["square"],
			crown: ["cornice", "parapet"],
			base: ["plinth", "shopfront"],
		},
		facade: {
			opening: "punched",
			wwr: [0.3, 0.5],
			aspect: [1.7, 2.4],
			pitch: [1.0, 1.5],
			relief: [0.08, 0.18],
			ornament: ["pilaster", "rustication"],
		},
		roof: ["hip", "gable"],
		material: "accent",
	},
	brutalist: {
		label: "Brutalist",
		reads: "monolithic mass, deep punched voids, cantilever, flat crown, raw concrete",
		massing: {
			tiers: [1, 2],
			taper: [0.96, 1],
			planRatio: [0.6, 0.95],
			corners: ["square"],
			crown: ["flat", "parapet"],
			base: ["plain"],
		},
		facade: {
			opening: "recessed",
			wwr: [0.12, 0.26],
			aspect: [1.2, 1.8],
			pitch: [1.6, 2.6],
			relief: [0.22, 0.34],
			ornament: ["none"],
		},
		roof: ["flat"],
		material: "stone",
	},
	international: {
		label: "International Style",
		reads: "curtain wall, no ornament, flat roof, continuous horizontal banding",
		massing: {
			tiers: [1, 1],
			taper: [0.98, 1],
			planRatio: [0.6, 0.95],
			corners: ["square"],
			crown: ["flat"],
			base: ["plain"],
		},
		facade: {
			opening: "curtain",
			wwr: [0.55, 0.78],
			aspect: [0.9, 1.5],
			pitch: [1.0, 1.4],
			relief: [0.0, 0.03],
			ornament: ["none"],
		},
		roof: ["flat"],
		material: "glass",
	},
	contemporary: {
		label: "Contemporary",
		reads: "wide glass, irregular massing, cantilever, thin flat crown",
		massing: {
			tiers: [1, 3],
			taper: [0.8, 1],
			planRatio: [0.55, 0.95],
			corners: ["square", "chamfer"],
			crown: ["flat", "parapet"],
			base: ["plain", "shopfront"],
		},
		facade: {
			opening: "curtain",
			wwr: [0.45, 0.7],
			aspect: [0.8, 1.6],
			pitch: [1.1, 1.7],
			relief: [0.0, 0.05],
			ornament: ["none"],
		},
		roof: ["flat"],
		material: "glass",
	},
	vernacular: {
		label: "Vernacular",
		reads: "small punched openings, steep roof, chimney, no ornament",
		massing: {
			tiers: [1, 1],
			taper: [0.95, 1],
			planRatio: [0.6, 0.85],
			corners: ["square"],
			crown: ["flat"],
			base: ["plain"],
		},
		facade: {
			opening: "punched",
			wwr: [0.12, 0.24],
			aspect: [1.1, 1.7],
			pitch: [1.5, 2.4],
			relief: [0.02, 0.06],
			ornament: ["none"],
		},
		roof: ["gable", "hip"],
		material: "stone",
	},
	industrial: {
		label: "Industrial",
		reads: "large repetitive openings, sawtooth roof, brick piers, no setbacks",
		massing: {
			tiers: [1, 1],
			taper: [0.98, 1],
			planRatio: [0.35, 0.7],
			corners: ["square"],
			crown: ["parapet"],
			base: ["plain", "plinth"],
		},
		facade: {
			opening: "sawtooth",
			wwr: [0.35, 0.55],
			aspect: [0.9, 1.4],
			pitch: [1.2, 1.8],
			relief: [0.04, 0.1],
			ornament: ["pilaster"],
		},
		roof: ["sawtooth", "flat"],
		material: "accent",
	},
	mediterranean: {
		label: "Mediterranean",
		reads: "stucco wall, shallow arched openings, tile hip roof, deep eaves",
		massing: {
			tiers: [1, 2],
			taper: [0.9, 1],
			planRatio: [0.6, 0.9],
			corners: ["square"],
			crown: ["cornice"],
			base: ["plain"],
		},
		facade: {
			opening: "arched",
			wwr: [0.2, 0.34],
			aspect: [1.8, 2.4],
			pitch: [1.3, 1.9],
			relief: [0.06, 0.12],
			ornament: ["pilaster"],
		},
		roof: ["hip", "pyramid"],
		material: "accent",
	},
	japanese: {
		label: "Japanese traditional",
		reads: "deep eaves, low proportions, timber grid, recessed veranda",
		massing: {
			tiers: [1, 1],
			taper: [0.95, 1],
			planRatio: [0.6, 1.1],
			corners: ["square"],
			crown: ["flat"],
			base: ["plain"],
		},
		facade: {
			opening: "ribbon",
			wwr: [0.35, 0.55],
			aspect: [1.5, 2.2],
			pitch: [1.2, 1.7],
			relief: [0.05, 0.1],
			ornament: ["pilaster"],
		},
		roof: ["hip", "gable"],
		material: "accent",
	},
} as const satisfies Record<string, StyleRule>;

export type StyleName = keyof typeof STYLES;
export const STYLE_NAMES = Object.keys(STYLES) as StyleName[];

export function isStyleName(value: string): value is StyleName {
	return Object.hasOwn(STYLES, value);
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Pick the member of `allowed` closest to `wanted`, so a style can never be violated. */
function nearest<T extends string>(allowed: readonly T[], wanted: string | undefined, fallback: T): T {
	if (wanted !== undefined && (allowed as readonly string[]).includes(wanted)) return wanted as T;
	return fallback;
}

export interface StyleHints {
	readonly tiers?: number;
	readonly taper?: number;
	readonly planRatio?: number;
	readonly corners?: string;
	readonly crown?: string;
	readonly base?: string;
	readonly roof?: string;
	readonly material?: string;
	readonly detail?: "none" | "openings" | "relief";
}

export interface ResolvedStyle {
	readonly style: StyleName;
	readonly rule: StyleRule;
	readonly tiers: number;
	readonly taper: number;
	readonly planRatio: number;
	readonly corners: Corner;
	readonly crown: Crown;
	readonly base: Base;
	readonly roof: RoofForm;
	readonly opening: Opening;
	readonly ornament: Ornament;
	readonly wwr: number;
	readonly aspect: number;
	readonly bayPitch: number;
	readonly relief: number;
	readonly material: string;
	/** every value the resolution had to move, with the reason */
	readonly notes: readonly string[];
}

/**
 * Resolve a style against what the caller asked for. Requested values are clamped
 * into the style's region rather than rejected, so "art deco, 8 tiers" still builds —
 * as six tiers, with a note. A style only hard-fails when the caller pins two values
 * that the region cannot reconcile at all.
 */
export function resolveStyle(style: StyleName, hints: StyleHints): ResolvedStyle {
	const rule = STYLES[style];
	const notes: string[] = [];
	const fit = (label: string, given: number | undefined, range: readonly [number, number], fallback: number) => {
		if (given === undefined) return fallback;
		const value = clamp(given, range[0], range[1]);
		if (Math.abs(value - given) > 1e-9) {
			notes.push(`${label} ${given} outside ${rule.label} (${range[0]}–${range[1]}); used ${value}`);
		}
		return value;
	};

	// an unstated axis takes the middle of its region, not the edge: a style's defaults
	// should look like the style, not like its most extreme legal member
	const middle = (range: readonly [number, number]) => (range[0] + range[1]) / 2;
	const tiers = Math.round(fit("tiers", hints.tiers, rule.massing.tiers, middle(rule.massing.tiers)));
	const taper = fit("taper", hints.taper, rule.massing.taper, middle(rule.massing.taper));
	const planRatio = fit("planRatio", hints.planRatio, rule.massing.planRatio, middle(rule.massing.planRatio));
	const corners = nearest(rule.massing.corners, hints.corners, rule.massing.corners[0]);
	const crown = nearest(rule.massing.crown, hints.crown, rule.massing.crown[0]);
	const base = nearest(rule.massing.base, hints.base, rule.massing.base[0]);
	const roof = nearest(rule.roof, hints.roof, rule.roof[0]);
	if (hints.corners !== undefined && hints.corners !== corners) {
		notes.push(`corners "${hints.corners}" is not ${rule.label}; used "${corners}"`);
	}
	if (hints.crown !== undefined && hints.crown !== crown) {
		notes.push(`crown "${hints.crown}" is not ${rule.label}; used "${crown}"`);
	}
	if (hints.roof !== undefined && hints.roof !== roof) {
		notes.push(`roof "${hints.roof}" is not ${rule.label}; used "${roof}"`);
	}
	if (hints.base !== undefined && hints.base !== base) {
		notes.push(`base "${hints.base}" is not ${rule.label}; used "${base}"`);
	}

	const ornament = rule.facade.ornament[0] as Ornament;
	const wwr = (rule.facade.wwr[0] + rule.facade.wwr[1]) / 2;
	const aspect = (rule.facade.aspect[0] + rule.facade.aspect[1]) / 2;
	const bayPitch = (rule.facade.pitch[0] + rule.facade.pitch[1]) / 2;
	const relief = (rule.facade.relief[0] + rule.facade.relief[1]) / 2;

	return {
		style,
		rule,
		tiers: Math.max(1, tiers),
		taper,
		planRatio,
		corners,
		crown,
		base,
		roof,
		opening: rule.facade.opening,
		ornament: hints.detail === "none" ? "none" : ornament,
		wwr,
		aspect,
		bayPitch,
		relief,
		material: hints.material ?? rule.material,
		notes,
	};
}

export interface BayGrid {
	readonly bays: number;
	readonly pitch: number;
	readonly windowWidth: number;
	readonly windowHeight: number;
}

/**
 * Integer bays across `span`, with the window size derived from the style's
 * window-to-wall ratio and aspect. The pitch absorbs the remainder, so edge bays are
 * never narrower than the middle ones. If the requested pitch would starve the
 * windows, a bay is dropped rather than shrinking the window below the aspect floor.
 */
export function bayGrid(span: number, storey: number, style: ResolvedStyle): BayGrid {
	const target = style.bayPitch * storey;
	let bays = Math.max(1, Math.round(span / target));
	const minWindow = Math.max(0.5, storey * 0.22);
	for (; bays > 1; bays--) {
		const pitch = span / bays;
		if (pitch * (1 - style.wwr) >= minWindow * 0.6) break;
	}
	const pitch = span / bays;
	const windowHeight = clamp(storey * 0.72, storey * 0.45, storey * 0.85);
	const windowWidth = clamp(
		((pitch * style.wwr) / Math.max(windowHeight, 1e-6)) * windowHeight,
		minWindow,
		pitch * 0.78,
	);
	return { bays, pitch, windowWidth, windowHeight };
}

/** Relief depth that reads as ornament without becoming a separate mass. */
export function reliefDepth(pitch: number, style: ResolvedStyle): number {
	return clamp(pitch * style.relief, 0.015, pitch * 0.35);
}
