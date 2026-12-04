/**
 * `swarm`: ask several models the same prompt at once.
 *
 * This is the agent-facing twin of the `Alt+S` panel. Before any request goes
 * out the user is asked which models to include — the loaded local llama model,
 * other local presets, and any authenticated provider — because the choice
 * spends the user's VRAM and provider credits. The caller may preselect models
 * (`models`), but the human still confirms in the dialog. Headless sessions
 * have nobody to ask, so they must pass `models` explicitly.
 */
import { type as arkType } from "@rabid/schema";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@rabid/agent-core";
import { prompt } from "@rabid/utils";
import type { streamSimple } from "@rabid/ai";

import type { ExtensionAskDialogQuestion } from "../extensibility/extensions";
import {
	answerPresets,
	contextPresets,
	defaultSwarmBudgets,
	formatTokens,
	normalizeSwarmBudgets,
	parseTokenCount,
	SWARM_MIN_ANSWER,
	swarmBudgetLimits,
	type SwarmBudgets,
	type SwarmBudgetLimits,
	thinkingPresets,
} from "@rabid/tui/overlays/swarm-budgets";
import { isSwarmRunEvent, SWARM_EVENT_CHANNEL } from "../swarm/events";
import { runSwarm, type SwarmAnswer, SWARM_MAX_ANSWER_TOKENS } from "../swarm/runner";
import { preferredSwarmSelector, swarmModelCandidates, type SwarmModelInfo } from "../swarm/models";
import type { ToolSession } from ".";
import swarmDescription from "../prompts/tools/swarm.md" with { type: "text" };

/** Per-answer cap in the tool result, so several answers cannot flood the context window. */
const MAX_RESULT_ANSWER_CHARS = 8_000;

const swarmSchema = arkType({
	prompt: arkType("string").describe("The question to ask every selected model, verbatim"),
	"models?": arkType("string")
		.array()
		.describe("Selectors (`provider/id`) to offer preselected; the user still confirms the final set"),
	"maxTokens?": arkType("number").describe(`Output cap per answer in tokens (default ${SWARM_MAX_ANSWER_TOKENS})`),
});

type SwarmParams = typeof swarmSchema.infer;

export interface SwarmToolAnswer {
	readonly selector: string;
	readonly status: SwarmAnswer["status"];
	readonly text: string;
	readonly error?: string;
}

export interface SwarmToolDetails {
	readonly prompt: string;
	readonly models: readonly string[];
	readonly answers: readonly SwarmToolAnswer[];
}

type AskOutcome =
	| { readonly kind: "selected"; readonly selectors: string[] }
	| { readonly kind: "cancelled" }
	| { readonly kind: "chat" };

function textResult(text: string, details: Partial<SwarmToolDetails> = {}): AgentToolResult<SwarmToolDetails> {
	return { content: [{ type: "text" as const, text }], details: { prompt: "", models: [], answers: [], ...details } };
}

export class SwarmTool implements AgentTool<typeof swarmSchema, SwarmToolDetails> {
	readonly name = "swarm";
	readonly approval = "read" as const;
	readonly label = "Swarm";
	readonly summary = "Ask several models the same prompt at once";
	readonly description: string;
	readonly parameters = swarmSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	/** The model dialog is a single shared UI surface; concurrent calls would fight over it. */
	readonly concurrency = "exclusive";

	constructor(
		private readonly session: ToolSession,
		/** Inference entry point; tests inject a fake stream. */
		private readonly stream?: typeof streamSimple,
	) {
		this.description = prompt.render(swarmDescription);
	}

	static createIf(session: ToolSession): SwarmTool | null {
		return session.modelRegistry ? new SwarmTool(session) : null;
	}

	async execute(
		_toolCallId: string,
		params: SwarmParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<SwarmToolDetails, SwarmParams>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<SwarmToolDetails>> {
		const registry = this.session.modelRegistry;
		if (!registry) return textResult("Error: no model registry is available to the swarm tool.");
		const abort = signal ?? new AbortController().signal;
		const candidates = await swarmModelCandidates(registry, abort);
		if (candidates.length === 0) {
			return textResult("No models are available. Log in to a provider or start llama-server, then retry.");
		}
		const bySelector = new Map(candidates.map(candidate => [candidate.selector, candidate]));
		const requested = params.models ?? [];
		const unknown = requested.filter(selector => !bySelector.has(selector));
		if (unknown.length > 0) {
			const available = candidates.map(candidate => candidate.selector).join(", ");
			return textResult(`Unknown or unavailable models: ${unknown.join(", ")}.\nAvailable: ${available}`);
		}

		const outcome = await this.#askModels(candidates, requested, context, abort);
		if (outcome.kind === "chat") {
			return textResult("The user chose to discuss the swarm instead of picking models; the swarm did not start.");
		}
		if (outcome.kind === "cancelled") {
			return textResult("The user cancelled model selection; the swarm did not start.");
		}
		if (outcome.selectors.length === 0) {
			return textResult(
				"No models were selected; the swarm did not start. In the model dialog, press Space to tick a model, then Enter.",
			);
		}

		const selectedInfos = outcome.selectors.map(selector => bySelector.get(selector)!);
		const baseLimits = swarmBudgetLimits(
			selectedInfos.map(info => ({
				contextWindow: info.contextWindow,
				maxOutputTokens: info.maxOutputTokens,
			})),
		);
		// A caller-supplied cap bounds the answer budget the user can pick.
		const limits: SwarmBudgetLimits = params.maxTokens
			? {
					...baseLimits,
					answer: Math.max(SWARM_MIN_ANSWER, Math.min(baseLimits.answer, params.maxTokens)),
				}
			: baseLimits;
		const defaults = defaultSwarmBudgets(limits);
		const budgetChoice = await this.#askBudgets(limits, defaults, context, abort);
		if (budgetChoice.kind === "chat") {
			return textResult("The user chose to discuss the swarm budgets; the swarm did not start.");
		}
		if (budgetChoice.kind === "cancelled") {
			return textResult("The user cancelled budget selection; the swarm did not start.");
		}
		const budgets = budgetChoice.budgets;

		const targets = outcome.selectors.map(selector => {
			const candidate = bySelector.get(selector)!;
			return { selector, model: candidate.model };
		});
		const sessionId = this.session.getSessionId?.() ?? "swarm";
		// Publish the run so Alt+S can show it live. The panel's Esc sends
		// `abort` back through the same channel; it cancels the agent's run
		// without touching the agent turn itself.
		const bus = this.session.eventBus;
		const runAbort = new AbortController();
		const stopListening = bus?.on(SWARM_EVENT_CHANNEL, data => {
			if (isSwarmRunEvent(data) && data.kind === "abort") runAbort.abort();
		});
		const combinedSignal = AbortSignal.any([abort, runAbort.signal]);
		bus?.emit(SWARM_EVENT_CHANNEL, {
			kind: "start",
			prompt: params.prompt,
			selectors: outcome.selectors,
			budgets,
			models: candidates.map(candidate => ({
				selector: candidate.selector,
				provider: candidate.provider,
				id: candidate.id,
				...(candidate.note ? { note: candidate.note } : {}),
				contextWindow: candidate.contextWindow,
				maxOutputTokens: candidate.maxOutputTokens,
			})),
		});
		try {
			const answers = await runSwarm({
				prompt: params.prompt,
				targets,
				sessionId,
				resolveAuth: model => registry.resolver(model, sessionId),
				signal: combinedSignal,
				maxTokens: budgets.answer,
				thinkingBudget: budgets.thinking,
				onDelta: (selector, delta) => bus?.emit(SWARM_EVENT_CHANNEL, { kind: "delta", selector, delta }),
				...(this.stream ? { stream: this.stream } : {}),
			});
			for (const answer of answers) {
				bus?.emit(SWARM_EVENT_CHANNEL, {
					kind: "answer",
					selector: answer.selector,
					status: answer.status,
					text: answer.text,
					...(answer.error ? { error: answer.error } : {}),
				});
			}
			return this.#formatResult(params.prompt, outcome.selectors, answers, budgets);
		} finally {
			stopListening?.();
			bus?.emit(SWARM_EVENT_CHANNEL, { kind: "finish" });
		}
	}

	/**
	 * Ask which models to run. The dialog lists every candidate: requested
	 * selectors first, then the session/loaded local model, then local presets,
	 * then providers. A host without `askDialog` falls back to a single-model
	 * `select`; without any UI, an explicit `models` argument is the only way.
	 */
	async #askModels(
		candidates: readonly SwarmModelInfo[],
		requested: readonly string[],
		context: AgentToolContext | undefined,
		signal: AbortSignal,
	): Promise<AskOutcome> {
		const ui = context?.ui;
		if (!ui) {
			if (requested.length > 0) return { kind: "selected", selectors: [...requested] };
			return { kind: "cancelled" };
		}
		const preferred = preferredSwarmSelector(candidates, this.session.getActiveModelString?.());
		const ordered = [
			...requested.flatMap(selector => candidates.filter(candidate => candidate.selector === selector)),
			...candidates.filter(candidate => !requested.includes(candidate.selector)),
		];
		// Move the preferred model (session model, else loaded local) ahead of the
		// unordered tail, below any explicitly requested models, so it is one
		// Space away without displacing the caller's picks.
		if (preferred && !requested.includes(preferred)) {
			const index = ordered.findIndex(candidate => candidate.selector === preferred);
			if (index > requested.length) ordered.splice(requested.length, 0, ...ordered.splice(index, 1));
		}
		const options = ordered.map(candidate => ({
			label: candidate.selector,
			description: candidate.description,
		}));
		const recommended = Math.max(
			0,
			options.findIndex(option => option.label === preferred),
		);

		const askDialog = ui.askDialog;
		if (askDialog) {
			// Tick the models the caller named (else the session/loaded-local model)
			// so Enter confirms a sensible set instead of submitting an empty
			// selection; the user can still toggle any row with Space.
			const preselected = requested.length > 0 ? [...requested] : preferred ? [preferred] : [];
			const ask = async (questionText: string): Promise<AskOutcome> => {
				const question: ExtensionAskDialogQuestion = {
					id: "swarm-models",
					question: questionText,
					header: "Swarm models",
					options,
					multi: true,
					recommended,
					preselected,
				};
				const answer = await askDialog([question], { signal });
				if (!answer) return { kind: "cancelled" };
				if (answer.kind === "chat") return { kind: "chat" };
				const selected = answer.results.find(result => result.id === "swarm-models")?.selectedOptions ?? [];
				return {
					kind: "selected",
					selectors: selected.filter(selector => candidates.some(c => c.selector === selector)),
				};
			};
			const first = await ask("Which models should the swarm ask? (Space ticks, Enter starts)");
			if (first.kind !== "selected" || first.selectors.length > 0) return first;
			// Enter submits the ticks; it never selects the highlighted row. A user
			// who highlighted a model and pressed Enter submits nothing, so re-ask
			// once instead of silently starting an empty swarm.
			return ask("No model is ticked yet — press Space to tick one, then Enter. Which models should the swarm ask?");
		}

		const picked = await ui.select("Swarm: pick a model", options, { signal });
		if (picked === undefined) return { kind: "cancelled" };
		return { kind: "selected", selectors: [picked] };
	}

	/**
	 * Ask for the run's token budgets. Limits are computed from the selected
	 * models' windows (the llama manager's configured context for local presets,
	 * else the discovered window) and their output caps; one set applies to the
	 * whole run so answers stay comparable. Without a dialog the defaults are
	 * used (full window, 4k thinking, 4k answer).
	 */
	async #askBudgets(
		limits: SwarmBudgetLimits,
		defaults: SwarmBudgets,
		context: AgentToolContext | undefined,
		signal: AbortSignal,
	): Promise<{ kind: "budgets"; budgets: SwarmBudgets } | { kind: "cancelled" } | { kind: "chat" }> {
		const askDialog = context?.ui?.askDialog;
		if (!askDialog) return { kind: "budgets", budgets: defaults };
		const recommended = (options: readonly number[], value: number) => Math.max(0, options.indexOf(value));
		const contextOptions = contextPresets(limits);
		const thinkingOptions = thinkingPresets(limits);
		const answerOptions = answerPresets(limits);
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "swarm-context",
				header: "Context",
				question: `Context budget for the run (max ${formatTokens(limits.context)} tokens)`,
				options: contextOptions.map(tokens => ({
					label: formatTokens(tokens),
					description: `${tokens.toLocaleString("en-US")} tokens · prompt + thinking + answer`,
				})),
				recommended: recommended(contextOptions, defaults.context),
			},
			{
				id: "swarm-thinking",
				header: "Thinking",
				question: `Thinking tokens per model (max ${formatTokens(limits.thinking)})`,
				options: thinkingOptions.map(tokens => ({
					label: tokens === 0 ? "off" : formatTokens(tokens),
					description:
						tokens === 0
							? "disable reasoning"
							: `${tokens.toLocaleString("en-US")} tokens of reasoning before the answer`,
				})),
				recommended: recommended(thinkingOptions, defaults.thinking),
			},
			{
				id: "swarm-answer",
				header: "Answer",
				question: `Answer tokens per model (max ${formatTokens(limits.answer)})`,
				options: answerOptions.map(tokens => ({
					label: formatTokens(tokens),
					description: `${tokens.toLocaleString("en-US")} tokens of visible answer`,
				})),
				recommended: recommended(answerOptions, defaults.answer),
			},
		];
		const answer = await askDialog(questions, { signal });
		if (!answer) return { kind: "cancelled" };
		if (answer.kind === "chat") return { kind: "chat" };
		const pick = (id: string, fallback: number): number => {
			const result = answer.results.find(item => item.id === id);
			const raw = result?.selectedOptions[0] ?? result?.customInput;
			return raw === undefined ? fallback : (parseTokenCount(raw) ?? fallback);
		};
		return {
			kind: "budgets",
			budgets: normalizeSwarmBudgets(
				{
					context: pick("swarm-context", defaults.context),
					thinking: pick("swarm-thinking", defaults.thinking),
					answer: pick("swarm-answer", defaults.answer),
				},
				limits,
			),
		};
	}

	#formatResult(
		promptText: string,
		selectors: readonly string[],
		answers: readonly SwarmAnswer[],
		budgets: SwarmBudgets,
	): AgentToolResult<SwarmToolDetails> {
		const lines: string[] = [
			`Swarm: ${selectors.length} model${selectors.length === 1 ? "" : "s"} asked` +
				` (ctx ${formatTokens(budgets.context)} · think ${budgets.thinking === 0 ? "off" : formatTokens(budgets.thinking)} · out ${formatTokens(budgets.answer)}).`,
		];
		for (const answer of answers) {
			lines.push("", `## ${answer.selector}`);
			if (answer.status === "aborted") {
				lines.push("(aborted)");
				continue;
			}
			if (answer.status === "error") {
				lines.push(`error: ${answer.error ?? "unknown failure"}`);
				continue;
			}
			const text = answer.text.trim();
			lines.push(
				text.length > MAX_RESULT_ANSWER_CHARS
					? `${text.slice(0, MAX_RESULT_ANSWER_CHARS)}\n… [truncated]`
					: text || "(empty answer)",
			);
		}
		return textResult(lines.join("\n"), {
			prompt: promptText,
			models: [...selectors],
			answers: answers.map(answer => ({
				selector: answer.selector,
				status: answer.status,
				text: answer.text,
				...(answer.error ? { error: answer.error } : {}),
			})),
		});
	}
}
