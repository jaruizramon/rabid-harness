/**
 * Live swarm run events carried on the session bus.
 *
 * The `swarm` tool owns the requests, but the user watches them in the same
 * `Alt+S` panel used for client-side swarms. The tool publishes start/delta/
 * answer/finish frames; `InteractiveMode` forwards them to the panel
 * controller, and the panel's abort action publishes `abort` back so Esc can
 * cancel the agent's run.
 */
import type { SwarmBudgets } from "@rabid/tui/overlays/swarm-budgets";
import type { SwarmAnswerStatus } from "./runner";

export const SWARM_EVENT_CHANNEL = "swarm:run";

/** One checklist row, mirroring `SwarmModelChoice` without importing the UI component here. */
export interface SwarmEventModel {
	readonly selector: string;
	readonly provider: string;
	readonly id: string;
	readonly note?: string;
	readonly contextWindow?: number | null;
	readonly maxOutputTokens?: number | null;
}

export type SwarmRunEvent =
	/** A model set was confirmed and its budgets chosen; requests are about to start. */
	| {
			readonly kind: "start";
			readonly prompt: string;
			readonly selectors: readonly string[];
			readonly models: readonly SwarmEventModel[];
			readonly budgets: SwarmBudgets;
	  }
	/** Streamed text for one model. */
	| { readonly kind: "delta"; readonly selector: string; readonly delta: string }
	/** One model settled. */
	| {
			readonly kind: "answer";
			readonly selector: string;
			readonly status: SwarmAnswerStatus;
			readonly text: string;
			readonly error?: string;
	  }
	/** Every request settled. */
	| { readonly kind: "finish" }
	/** The user asked the panel to cancel the agent-owned run. */
	| { readonly kind: "abort" };

const KINDS: Record<string, true> = { start: true, delta: true, answer: true, finish: true, abort: true };

/** Narrow an untyped bus payload before the controller reads it. */
export function isSwarmRunEvent(data: unknown): data is SwarmRunEvent {
	return (
		typeof data === "object" &&
		data !== null &&
		"kind" in data &&
		typeof data.kind === "string" &&
		Object.hasOwn(KINDS, data.kind)
	);
}
