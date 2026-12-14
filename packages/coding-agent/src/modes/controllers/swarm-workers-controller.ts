/**
 * `/swarm`: the session-side half of the Agent Hub's swarm view.
 *
 * `/swarm [count]` creates that many worker panes. A worker is only a reserved
 * id until its first message: that message becomes the task of a keep-alive
 * `task` subagent (on the model chosen with `/worker-model`, else the task
 * agent's default), so no turn is spent before the user has work for it.
 * Later messages steer or prompt the live worker through the hub, like any
 * subagent. The main session is the orchestrator pane.
 */
import type { AgentMessage } from "@rabid/agent-core";
import { sanitizeErrorLine } from "@rabid/tui/chrome/error-block";
import type { SwarmHost, SwarmOrchestratorSnapshot, SwarmWorkerSlot } from "@rabid/tui/overlays/agent-swarm";
import { logger } from "@rabid/utils";
import { resolveSessionModelSelector } from "../../config/model-resolver";
import { AgentLifecycleManager } from "../../registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "../../registry/agent-registry";
import { reserveStructuredSubagentId, runStructuredSubagent } from "../../task/structured-subagent";
import type { InteractiveModeContext } from "../types";

/** Upper bound for one `/swarm`: every worker is a live model session. */
export const MAX_SWARM_WORKERS = 16;

const SWARM_CONTEXT = [
	"You are a worker in a swarm the user drives from the Agent Hub.",
	"The user messages you directly; the main session (agent id Main) orchestrates the swarm and may message you too.",
	"Later messages continue this conversation: report what you did and wait for the next one.",
].join("\n");

export class SwarmWorkersController implements SwarmHost {
	#slots: SwarmWorkerSlot[] = [];
	/** First turns in flight, until the worker is registered. */
	readonly #starting = new Map<string, Promise<void>>();
	readonly #listeners = new Set<() => void>();
	#unsubscribeSession: (() => void) | undefined;
	/** Token total keyed by the transcript length it was computed at. */
	#tokens = { messages: -1, total: 0 };

	constructor(private readonly ctx: InteractiveModeContext) {}

	/** `/swarm [count]`: ask how many workers when no count was given, then open the swarm view. */
	async start(args: string): Promise<void> {
		let answer: string | undefined = args.trim();
		if (!answer) {
			answer = await this.ctx.showHookInput(
				`How many workers? (1-${MAX_SWARM_WORKERS}; 0 opens the swarm view without adding any)`,
				"4",
			);
			if (answer === undefined) return;
		}
		const count = Number(answer.trim());
		if (!Number.isInteger(count) || count < 0 || count > MAX_SWARM_WORKERS) {
			this.ctx.showError(`/swarm takes a worker count from 0 to ${MAX_SWARM_WORKERS}; got "${answer.trim()}".`);
			return;
		}
		if (count === 0) {
			this.ctx.showAgentHub({ initialView: "swarm" });
			return;
		}
		const toolSession = this.ctx.session.toolSession;
		if (!toolSession) {
			this.ctx.showError("This session cannot spawn subagents, so /swarm is unavailable.");
			return;
		}
		const ids: string[] = [];
		for (let i = 0; i < count; i++) {
			ids.push(await reserveStructuredSubagentId(toolSession, { label: `worker-${this.#slots.length + i + 1}` }));
		}
		this.#slots = [...this.#slots, ...ids.map(id => ({ id, state: "pending" as const }))];
		this.#emit();
		this.ctx.showAgentHub({ initialView: "swarm", focusPane: ids[0] });
	}

	// ========================================================================
	// SwarmHost
	// ========================================================================

	orchestrator(): SwarmOrchestratorSnapshot {
		const session = this.ctx.session;
		const messages: readonly AgentMessage[] = session.agent.state.messages;
		if (this.#tokens.messages !== messages.length) {
			const { tokens } = session.getSessionStats();
			this.#tokens = { messages: messages.length, total: tokens.input + tokens.output };
		}
		const model = session.model;
		return {
			model: model ? `${model.provider}/${model.id}` : undefined,
			running: session.isStreaming,
			messages,
			tokens: this.#tokens.total,
		};
	}

	workers(): readonly SwarmWorkerSlot[] {
		return this.#slots;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		// The orchestrator pane follows the main session's stream only while a view listens.
		this.#unsubscribeSession ??= this.ctx.session.subscribe(() => this.#emit());
		return () => {
			this.#listeners.delete(listener);
			if (this.#listeners.size > 0) return;
			this.#unsubscribeSession?.();
			this.#unsubscribeSession = undefined;
		};
	}

	async sendOrchestrator(text: string): Promise<void> {
		await this.ctx.withLocalSubmission(text, () => this.ctx.session.prompt(text, { streamingBehavior: "steer" }));
	}

	/**
	 * The first message starts the worker and resolves once it is registered
	 * (its pane turns live), not when its first turn ends. A message sent while
	 * it starts waits for that, then steers it like any live agent.
	 */
	async sendWorker(id: string, text: string): Promise<void> {
		const starting = this.#starting.get(id);
		if (starting || this.#slot(id)?.state === "spawned") {
			await starting;
			const session = await AgentLifecycleManager.global().ensureLive(id);
			await session.prompt(text, { streamingBehavior: "steer" });
			return;
		}
		const start = this.#start(id, text);
		this.#starting.set(id, start);
		try {
			await start;
		} finally {
			this.#starting.delete(id);
		}
	}

	async #start(id: string, text: string): Promise<void> {
		const slot = this.#slot(id);
		if (!slot) throw new Error(`${id} is not a swarm worker.`);
		const toolSession = this.ctx.session.toolSession;
		if (!toolSession) throw new Error("This session cannot spawn subagents.");
		this.#update(id, { state: "spawning", error: undefined });

		const registry = AgentRegistry.global();
		const registered = Promise.withResolvers<void>();
		const unsubscribe = registry.onChange(() => {
			if (registry.get(id)) registered.resolve();
		});
		const run = runStructuredSubagent({
			session: toolSession,
			invocationKind: "task",
			assignment: text,
			context: SWARM_CONTEXT,
			agent: "task",
			model: slot.model,
			identity: { id },
			keepAlive: true,
			retainArtifacts: true,
		});
		run.then(
			({ result }) => {
				if (result.exitCode !== 0 && !registry.get(id)) {
					this.#update(id, {
						state: "pending",
						error: result.error ?? result.stderr ?? "Worker failed to start.",
					});
				}
			},
			(error: unknown) => {
				logger.warn("Swarm worker failed", { id, error: String(error) });
				this.#update(id, { state: registry.get(id) ? "spawned" : "pending", error: sanitizeErrorLine(error) });
			},
		);
		try {
			await Promise.race([
				registered.promise,
				run.then(() => {
					if (!registry.get(id)) throw new Error(this.#slot(id)?.error ?? "Worker failed to start.");
				}),
			]);
			this.#update(id, { state: "spawned" });
		} catch (error) {
			this.#update(id, { state: "pending", error: sanitizeErrorLine(error) });
			throw error;
		} finally {
			unsubscribe();
		}
	}

	pickModel(ids: readonly string[], selector: string | undefined, report: (text: string, ok: boolean) => void): void {
		const apply = async (chosen: string) => {
			const resolved = resolveSessionModelSelector(this.ctx.session.modelRegistry, chosen);
			if (!resolved) throw new Error(`Unknown model: ${chosen}`);
			const label = `${resolved.model.provider}/${resolved.model.id}`;
			for (const id of ids) {
				if (id === MAIN_AGENT_ID) {
					await this.ctx.switchSessionModel(resolved.model, resolved.thinkingLevel);
					continue;
				}
				// A worker that has not started takes the model with its first message.
				const slot = this.#slot(id);
				if (slot && slot.state !== "spawned") {
					this.#update(id, { model: label });
					continue;
				}
				const session = await AgentLifecycleManager.global().ensureLive(id);
				await session.setModelTemporary(resolved.model, resolved.thinkingLevel);
				if (slot) this.#update(id, { model: label });
			}
			const target = ids.length === 1 ? ids[0] : `${ids.length} workers`;
			report(`${target} → ${label}`, true);
		};
		const run = (chosen: string) => apply(chosen).catch((error: unknown) => report(sanitizeErrorLine(error), false));
		if (selector) {
			void run(selector);
			return;
		}
		const current = this.#currentModel(ids[0]!);
		this.ctx.showModelSelector({
			selectOnly: {
				currentSelector: current,
				onSelect: run,
				// The picker floats over the hub: hand focus back to it, not the editor.
				restoreFocus: () => this.ctx.showAgentHub(),
			},
		});
	}

	// ========================================================================

	#currentModel(id: string): string | undefined {
		if (id === MAIN_AGENT_ID) return this.orchestrator().model;
		const model = AgentRegistry.global().get(id)?.session?.model;
		return model ? `${model.provider}/${model.id}` : this.#slot(id)?.model;
	}

	#slot(id: string): SwarmWorkerSlot | undefined {
		return this.#slots.find(slot => slot.id === id);
	}

	#update(id: string, patch: Partial<SwarmWorkerSlot>): void {
		this.#slots = this.#slots.map(slot => (slot.id === id ? { ...slot, ...patch } : slot));
		this.#emit();
	}

	#emit(): void {
		for (const listener of this.#listeners) listener();
	}
}
