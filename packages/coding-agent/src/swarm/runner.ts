/**
 * One swarm run: the same prompt against several models, concurrently.
 *
 * Shared by the `Alt+S` panel (streams into the UI) and the `swarm` tool
 * (collects answers for the transcript), so both paths send byte-identical
 * requests. Every request is one-shot: no tools, no session history, and
 * nothing is written to the agent session.
 */
import { type ApiKey, type Model, streamSimple } from "@rabid/ai";
import { Effort } from "@rabid/catalog/effort";
import { clampThinkingLevelForModel } from "@rabid/catalog/model-thinking";
import { sanitizeErrorLine } from "@rabid/tui/chrome/error-block";

/** Default output cap per answer. */
export const SWARM_MAX_ANSWER_TOKENS = 4096;

export interface SwarmTarget {
	readonly selector: string;
	readonly model: Model;
}

export type SwarmAnswerStatus = "done" | "error" | "aborted";

export interface SwarmAnswer {
	readonly selector: string;
	readonly status: SwarmAnswerStatus;
	readonly text: string;
	readonly error?: string;
}

export interface RunSwarmOptions {
	readonly prompt: string;
	readonly targets: readonly SwarmTarget[];
	readonly sessionId: string;
	readonly resolveAuth: (model: Model) => ApiKey;
	readonly signal: AbortSignal;
	readonly maxTokens?: number;
	/** Thinking-token budget; 0 disables reasoning. Omit to leave the model default. */
	readonly thinkingBudget?: number;
	/** Called for every streamed text delta, in arrival order. */
	readonly onDelta?: (selector: string, delta: string) => void;
	/** Inference entry point; injectable for tests. */
	readonly stream?: typeof streamSimple;
}

/** Run every target concurrently; results keep the target order. */
export async function runSwarm(options: RunSwarmOptions): Promise<SwarmAnswer[]> {
	const streamFn = options.stream ?? streamSimple;
	return Promise.all(
		options.targets.map(target => {
			const selector = target.selector;
			const signal = options.signal;
			return (async (): Promise<SwarmAnswer> => {
				let text = "";
				// A custom token budget travels as the effort's budget. Clamp the
				// requested effort to one the model advertises (deepseek offers
				// low/high/max, for example); models that reason with no effort
				// ladder keep the default effort so llama.cpp still receives the
				// reasoning-budget field. Non-reasoning models omit it entirely.
				const hasEffortLadder = (target.model.thinking?.efforts?.length ?? 0) > 0;
				const effort =
					options.thinkingBudget !== undefined && options.thinkingBudget > 0
						? hasEffortLadder
							? clampThinkingLevelForModel(target.model, Effort.Medium)
							: target.model.reasoning && target.model.thinking === undefined
								? Effort.Medium
								: undefined
						: undefined;
				try {
					const stream = streamFn(
						target.model,
						{
							messages: [
								{
									role: "user",
									content: [{ type: "text", text: options.prompt }],
									timestamp: Date.now(),
								},
							],
						},
						{
							apiKey: options.resolveAuth(target.model),
							sessionId: options.sessionId,
							signal,
							maxTokens: options.maxTokens ?? SWARM_MAX_ANSWER_TOKENS,
							...(options.thinkingBudget === undefined
								? {}
								: options.thinkingBudget > 0
									? effort
										? {
												reasoning: effort,
												thinkingBudgets: { [effort]: options.thinkingBudget },
											}
										: {}
									: { disableReasoning: true }),
						},
					);
					for await (const event of stream) {
						if (signal.aborted) break;
						if (event.type === "text_delta") {
							text += event.delta;
							options.onDelta?.(selector, event.delta);
							continue;
						}
						if (event.type === "error") {
							return {
								selector,
								status: "error",
								text,
								error: sanitizeErrorLine(new Error(event.error.errorMessage ?? event.reason)),
							};
						}
						if (event.type === "done") {
							if (!text) {
								text = event.message.content
									.filter((part): part is { type: "text"; text: string } => part.type === "text")
									.map(part => part.text)
									.join("");
								if (text) options.onDelta?.(selector, text);
							}
							break;
						}
					}
					if (signal.aborted) return { selector, status: "aborted", text };
					if (!text.trim()) return { selector, status: "error", text, error: "Empty answer" };
					return { selector, status: "done", text };
				} catch (error) {
					if (signal.aborted) return { selector, status: "aborted", text };
					return { selector, status: "error", text, error: sanitizeErrorLine(error) };
				}
			})();
		}),
	);
}
