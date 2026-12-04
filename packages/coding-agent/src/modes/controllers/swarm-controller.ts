/**
 * `Alt+S` swarm: fan one prompt out to several models at once.
 *
 * The panel (`@rabid/tui/overlays/swarm-panel`) owns presentation; this
 * controller owns orchestration. Model inventory and the inference loop are
 * shared with the `swarm` tool (`src/swarm/`), so the panel and the agent send
 * byte-identical requests. Swarm turns never touch the session transcript or
 * the main turn.
 *
 * The agent's `swarm` tool publishes its run on the session bus; this
 * controller mirrors those frames into a panel so the same `Alt+S` view shows
 * the agent's answers while they stream (and Esc cancels that run).
 */
import type { Model } from "@rabid/ai";
import { type OverlayHandle } from "@rabid/tui";
import { sanitizeErrorLine } from "@rabid/tui/chrome/error-block";
import { SwarmPanel, type SwarmModelChoice } from "@rabid/tui/overlays/swarm-panel";
import type { SwarmBudgets } from "@rabid/tui/overlays/swarm-budgets";
import { SWARM_EVENT_CHANNEL, type SwarmRunEvent } from "../../swarm/events";
import { preferredSwarmSelector, swarmModelCandidates } from "../../swarm/models";
import { runSwarm } from "../../swarm/runner";
import type { InteractiveModeContext } from "../types";

export class SwarmController {
	#panel: SwarmPanel | undefined;
	#handle: OverlayHandle | undefined;
	#abort: AbortController | undefined;
	#opening = false;
	#models = new Map<string, Model>();
	#lastPrompt = "";
	#lastSelected: string[] = [];
	#lastBudgets: SwarmBudgets | undefined;
	/** The mounted panel is streaming an agent-owned `swarm` tool run. */
	#mirrored = false;

	constructor(private readonly ctx: InteractiveModeContext) {}

	/** Live frames from the `swarm` tool: mirror the run into an (unmounted) panel. */
	handleToolRunEvent(event: SwarmRunEvent): void {
		if (event.kind === "start") {
			if (this.#panel) {
				// A panel the user is driving stays theirs; one that was never
				// opened is stale (an earlier finished tool run) and is replaced.
				if (this.#handle) return;
				this.#panel.close();
			}
			const panel = new SwarmPanel({
				tui: this.ctx.ui,
				models: event.models.map((model): SwarmModelChoice => ({ ...model })),
				selected: [...event.selectors],
				prompt: event.prompt,
				budgets: event.budgets,
				onRun: (prompt, selectors, budgets) => this.#run(panel, prompt, selectors, budgets),
				onAbort: () => this.#abortMirrored(),
				onClose: () => this.#close(),
			});
			this.#panel = panel;
			this.#mirrored = true;
			this.#lastPrompt = event.prompt;
			this.#lastSelected = [...event.selectors];
			panel.startRun(event.selectors, event.budgets);
			return;
		}
		const panel = this.#panel;
		if (!panel || !this.#mirrored) return;
		switch (event.kind) {
			case "delta":
				panel.appendDelta(event.selector, event.delta);
				break;
			case "answer":
				panel.finishResult(event.selector, event.status, event.error);
				break;
			case "finish":
				panel.finishRun();
				break;
			case "abort":
				break;
		}
	}

	/** Open the panel, or raise it when it is already mounted. */
	async show(): Promise<void> {
		const existing = this.#panel;
		if (existing) {
			this.#mount(existing);
			return;
		}
		if (this.#opening) return;
		this.#opening = true;
		try {
			const candidates = await swarmModelCandidates(this.ctx.session.modelRegistry);
			const current = this.ctx.session.model;
			const sessionSelector = current ? `${current.provider}/${current.id}` : undefined;
			const known = new Set(candidates.map(candidate => candidate.selector));
			let selected = this.#lastSelected.filter(selector => known.has(selector));
			if (selected.length === 0) {
				const preferred = preferredSwarmSelector(candidates, sessionSelector);
				selected = preferred ? [preferred] : [];
			}
			this.#models = new Map(candidates.map(candidate => [candidate.selector, candidate.model]));
			this.#mirrored = false;
			const panel = new SwarmPanel({
				tui: this.ctx.ui,
				models: candidates.map((candidate): SwarmModelChoice => ({
					selector: candidate.selector,
					provider: candidate.provider,
					id: candidate.id,
					...(candidate.note ? { note: candidate.note } : {}),
					contextWindow: candidate.contextWindow,
					maxOutputTokens: candidate.maxOutputTokens,
				})),
				selected,
				prompt: this.#lastPrompt,
				...(this.#lastBudgets ? { budgets: this.#lastBudgets } : {}),
				onRun: (prompt, selectors, budgets) => this.#run(panel, prompt, selectors, budgets),
				onAbort: () => this.#abortRun(panel),
				onClose: () => this.#close(),
			});
			this.#panel = panel;
			this.#mount(panel);
		} catch (error) {
			this.ctx.showError(sanitizeErrorLine(error));
		} finally {
			this.#opening = false;
		}
	}

	#mount(panel: SwarmPanel): void {
		if (this.#handle) {
			this.ctx.ui.setFocus(panel);
			this.ctx.ui.requestRender();
			return;
		}
		this.#handle = this.ctx.ui.showOverlay(panel, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
			fullscreen: true,
		});
		this.ctx.ui.setFocus(panel);
		this.ctx.ui.requestRender();
	}

	/** A model for a panel selector, resolving one the mirror event never carried. */
	#modelFor(selector: string): Model | undefined {
		const cached = this.#models.get(selector);
		if (cached) return cached;
		const found = this.ctx.session.getAvailableModels().find(model => `${model.provider}/${model.id}` === selector);
		if (found) this.#models.set(selector, found);
		return found;
	}

	#run(panel: SwarmPanel, prompt: string, selectors: readonly string[], budgets: SwarmBudgets): void {
		// From here the panel owns a run this controller started, not the tool's.
		this.#mirrored = false;
		this.#lastPrompt = prompt;
		this.#lastSelected = [...selectors];
		this.#abort?.abort();
		const abort = new AbortController();
		this.#abort = abort;
		panel.startRun(selectors, budgets);
		const targets = selectors.flatMap(selector => {
			const model = this.#modelFor(selector);
			return model ? [{ selector, model }] : [];
		});
		for (const selector of selectors) {
			if (!this.#models.has(selector)) panel.finishResult(selector, "error", "Model is no longer available.");
		}
		if (targets.length === 0) {
			panel.finishRun();
			return;
		}
		const sessionId = this.ctx.session.sessionId;
		void runSwarm({
			prompt,
			targets,
			sessionId,
			resolveAuth: model => this.ctx.session.modelRegistry.resolver(model, sessionId),
			signal: abort.signal,
			maxTokens: budgets.answer,
			thinkingBudget: budgets.thinking,
			onDelta: (selector, delta) => panel.appendDelta(selector, delta),
		})
			.then(answers => {
				if (this.#abort !== abort) return;
				this.#abort = undefined;
				for (const answer of answers) {
					panel.finishResult(answer.selector, answer.status, answer.error);
				}
				panel.finishRun();
			})
			.catch(error => {
				if (this.#abort !== abort) return;
				this.#abort = undefined;
				panel.markAborted();
				this.ctx.showError(sanitizeErrorLine(error));
			});
	}

	#abortRun(panel: SwarmPanel): void {
		this.#abort?.abort();
		this.#abort = undefined;
		panel.markAborted();
	}

	/** Esc on a mirrored run: the tool owns the requests, so cancel over the bus. */
	#abortMirrored(): void {
		this.ctx.eventBus?.emit(SWARM_EVENT_CHANNEL, { kind: "abort" });
	}

	#close(): void {
		const panel = this.#panel;
		if (!panel) return;
		this.#abort?.abort();
		this.#abort = undefined;
		this.#lastPrompt = panel.getPrompt();
		this.#lastSelected = panel.getSelectedSelectors();
		this.#lastBudgets = panel.getBudgets();
		this.#mirrored = false;
		panel.close();
		this.#panel = undefined;
		this.#handle?.hide();
		this.#handle = undefined;
		const visible = this.ctx.editorContainer.children[0] ?? this.ctx.editor;
		this.ctx.ui.setFocus(visible);
		this.ctx.ui.requestRender();
	}
}
