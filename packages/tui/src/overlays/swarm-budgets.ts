/**
 * Token budgets for one swarm run: how much context the request may occupy,
 * how much of it may be thinking, and how many tokens the answer may use.
 *
 * Limits come from the selected models' advertised windows (local presets:
 * the llama manager's configured context, else the discovered window) and from
 * every output cap. One budget set applies to the whole run so the answers stay
 * comparable; each value is clamped to the smallest window among the selected
 * models, and thinking always leaves room for a visible answer.
 */

/** Limits derived from the selected models. */
export interface SwarmBudgetLimits {
	/** Total request budget: prompt + thinking + answer. */
	readonly context: number;
	/** Most thinking tokens the window can spare. */
	readonly thinking: number;
	/** Most answer tokens allowed. */
	readonly answer: number;
}

/** The chosen budgets for a run. */
export interface SwarmBudgets {
	readonly context: number;
	/** 0 disables reasoning. */
	readonly thinking: number;
	readonly answer: number;
}

/** Window assumed when a model advertises none. */
export const SWARM_FALLBACK_CONTEXT = 32_768;
/** Smallest context this surface will offer. */
export const SWARM_MIN_CONTEXT = 1_024;
/** Smallest answer this surface will offer. */
export const SWARM_MIN_ANSWER = 64;
/** Room kept for prompt bytes this surface cannot count exactly. */
const PROMPT_RESERVE = 128;
/** Thinking budgets below the Anthropic minimum are invalid, so the low end is 1k. */
export const SWARM_MIN_THINKING = 1_024;
const DEFAULT_ANSWER = 4_096;
const DEFAULT_THINKING = 4_096;

/** Nice token sizes used to build presets. */
const NICE = [512, 1_024, 2_048, 4_096, 8_192, 16_384, 32_768, 65_536, 131_072, 262_144, 524_288, 1_048_576];

function positive(value: number | null | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function clampInt(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.round(value)));
}

/** Largest nice size at or below `value`, else the value itself. */
function niceFloor(value: number): number {
	for (let index = NICE.length - 1; index >= 0; index--) {
		if (NICE[index]! <= value) return NICE[index]!;
	}
	return Math.max(1, Math.floor(value));
}

/** Minimum window across the models; null windows fall back conservatively. */
export function swarmBudgetLimits(
	models: readonly { contextWindow?: number | null; maxOutputTokens?: number | null }[],
): SwarmBudgetLimits {
	const effective = models.length > 0 ? models : [{}];
	const contexts = effective.map(model => positive(model.contextWindow) ?? SWARM_FALLBACK_CONTEXT);
	const context = Math.max(SWARM_MIN_CONTEXT, Math.min(...contexts));
	const thinking = Math.max(0, context - PROMPT_RESERVE - SWARM_MIN_ANSWER);
	const outputs = effective.map(model => positive(model.maxOutputTokens) ?? context);
	const answer = Math.max(SWARM_MIN_ANSWER, Math.min(context - PROMPT_RESERVE, Math.min(...outputs)));
	return { context, thinking, answer };
}

/** Default budgets: full window, 4k thinking (when it fits), 4k answer. */
export function defaultSwarmBudgets(limits: SwarmBudgetLimits): SwarmBudgets {
	const thinking = limits.thinking >= SWARM_MIN_THINKING ? Math.min(DEFAULT_THINKING, limits.thinking) : 0;
	return normalizeSwarmBudgets({ context: limits.context, thinking, answer: DEFAULT_ANSWER }, limits);
}

/** Clamp a budget set so every value fits the limits and the parts sum to the window. */
export function normalizeSwarmBudgets(budget: SwarmBudgets, limits: SwarmBudgetLimits): SwarmBudgets {
	const context = clampInt(budget.context, SWARM_MIN_CONTEXT, limits.context);
	let thinking = clampInt(budget.thinking, 0, Math.min(limits.thinking, context));
	if (thinking > 0 && thinking < SWARM_MIN_THINKING) thinking = Math.min(SWARM_MIN_THINKING, context);
	// Leave room for a visible answer inside the chosen context.
	const room = Math.max(0, context - PROMPT_RESERVE - SWARM_MIN_ANSWER);
	if (thinking > room) thinking = room >= SWARM_MIN_THINKING ? room : 0;
	const answerMax = Math.max(SWARM_MIN_ANSWER, Math.min(limits.answer, context - PROMPT_RESERVE - thinking));
	const answer = clampInt(budget.answer, SWARM_MIN_ANSWER, answerMax);
	return { context, thinking, answer };
}

/** Context choices, largest first. */
export function contextPresets(limits: SwarmBudgetLimits): number[] {
	const half = niceFloor(limits.context / 2);
	const quarter = niceFloor(limits.context / 4);
	return [...new Set([limits.context, half, quarter])].filter(value => value >= SWARM_MIN_CONTEXT);
}

/** Thinking choices, including 0 (off). */
export function thinkingPresets(limits: SwarmBudgetLimits): number[] {
	const sizes = NICE.filter(size => size >= SWARM_MIN_THINKING && size <= limits.thinking);
	if (limits.thinking >= SWARM_MIN_THINKING && !sizes.includes(limits.thinking)) sizes.push(limits.thinking);
	return [0, ...sizes];
}

/** Answer choices. */
export function answerPresets(limits: SwarmBudgetLimits): number[] {
	const sizes = NICE.filter(size => size >= SWARM_MIN_ANSWER && size <= limits.answer);
	if (!sizes.includes(limits.answer)) sizes.push(limits.answer);
	return sizes.length > 0 ? sizes : [SWARM_MIN_ANSWER];
}

/** Human size: `4k`, `70,144`. */
export function formatTokens(tokens: number): string {
	return tokens >= 1_024 && tokens % 1_024 === 0 ? `${tokens / 1_024}k` : tokens.toLocaleString("en-US");
}

/** Parse `4096`, `8k`, `1m`, `off`, `no thinking`; undefined for anything else. */
export function parseTokenCount(text: string): number | undefined {
	const cleaned = text
		.trim()
		.toLowerCase()
		.replaceAll(/[,_\s]/g, "");
	if (cleaned === "" || cleaned === "off" || cleaned === "none" || cleaned === "no") return 0;
	const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(cleaned);
	if (!match) return undefined;
	const factor = match[2] === "k" ? 1_024 : match[2] === "m" ? 1_048_576 : 1;
	return Math.round(Number.parseFloat(match[1]!) * factor);
}
