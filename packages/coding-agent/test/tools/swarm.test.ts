import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@rabid/agent-core";
import type { AssistantMessage, Model } from "@rabid/ai";
import { Settings } from "@rabid/coding-agent/config/settings";
import type {
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
} from "@rabid/coding-agent/extensibility/extensions";
import type { ModelRegistry } from "@rabid/coding-agent/config/model-registry";
import type { ToolSession } from "@rabid/coding-agent/tools";
import { SwarmTool, type SwarmToolDetails } from "@rabid/coding-agent/tools/swarm";
import { isSwarmRunEvent, SWARM_EVENT_CHANNEL, type SwarmRunEvent } from "@rabid/coding-agent/swarm/events";
import { EventBus } from "@rabid/coding-agent/utils/event-bus";

const LOCAL = {
	provider: "llama-rabid",
	id: "qwen3",
	api: "openai-completions",
	reasoning: true,
	thinking: { efforts: ["low", "medium", "high"] },
} as unknown as Model;
const HOSTED = { provider: "deepseek", id: "flash", api: "openai-completions" } as unknown as Model;
const BROKEN = { provider: "deepseek", id: "broken", api: "openai-completions" } as unknown as Model;

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

/** Manager down: the resident-model probe degrades to an empty set. */
function offlineFetch(): void {
	globalThis.fetch = (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
}

function registryOf(models: readonly Model[]): ModelRegistry {
	return {
		getAvailable: () => [...models],
		resolver: () => "test-key",
	} as unknown as ModelRegistry;
}

function createSession(registry: ModelRegistry, eventBus?: EventBus): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionId: () => "session-1",
		modelRegistry: registry,
		...(eventBus ? { eventBus } : {}),
		settings: Settings.isolated(),
	};
}

type StreamFn = typeof import("@rabid/ai").streamSimple;
type Event = Record<string, unknown>;

/** Fake inference: answers per model id, or throws for ids in `failures`. */
function fakeStream(reply: (model: Model) => string | Error, onOptions?: (options: unknown) => void): StreamFn {
	return ((...args: unknown[]) => {
		const model = args[0] as Model;
		onOptions?.(args[2]);
		const outcome = reply(model);
		return {
			async *[Symbol.asyncIterator](): AsyncGenerator<Event> {
				if (outcome instanceof Error) throw outcome;
				const text = outcome;
				yield { type: "text_delta", contentIndex: 0, delta: text, partial: {} };
				yield {
					type: "done",
					reason: "stop",
					message: { content: [{ type: "text", text }] } as unknown as AssistantMessage,
				};
			},
		};
	}) as unknown as StreamFn;
}

function contextWithDialog(
	answer: ExtensionAskDialogResult | undefined,
	onQuestion?: (questions: ExtensionAskDialogQuestion[]) => void,
): AgentToolContext {
	return contextWithAnswers([answer], onQuestion);
}

/** Ask dialog that answers each call from `answers` in order (undefined = cancel). */
function contextWithAnswers(
	answers: (ExtensionAskDialogResult | undefined)[],
	onQuestion?: (questions: ExtensionAskDialogQuestion[]) => void,
): AgentToolContext {
	let call = 0;
	return {
		hasUI: true,
		ui: {
			askDialog: async (questions: ExtensionAskDialogQuestion[]) => {
				onQuestion?.(questions);
				const answer = answers[Math.min(call, answers.length - 1)];
				call += 1;
				return answer;
			},
		},
	} as unknown as AgentToolContext;
}

function answerFor(all: string[]): ExtensionAskDialogResult {
	return {
		kind: "submit",
		results: [
			{
				id: "swarm-models",
				question: "Which models should the swarm ask?",
				options: all,
				multi: true,
				selectedOptions: all,
			},
		],
	};
}

function textOf(result: AgentToolResult<SwarmToolDetails>): string {
	const block = result.content[0];
	return block?.type === "text" ? block.text : "";
}

async function run(tool: SwarmTool, params: { prompt: string; models?: string[] }, context?: AgentToolContext) {
	return tool.execute("call-1", params, undefined, (() => {}) as AgentToolUpdateCallback, context);
}

describe("SwarmTool", () => {
	it("asks which models to use before sending anything", async () => {
		offlineFetch();
		const tool = new SwarmTool(
			createSession(registryOf([LOCAL, HOSTED])),
			fakeStream(model => `${model.id} ok`),
		);
		const calls: ExtensionAskDialogQuestion[][] = [];
		const context = contextWithAnswers([answerFor(["llama-rabid/qwen3", "deepseek/flash"])], questions => {
			calls.push(questions);
		});
		const result = await run(tool, { prompt: "say hi", models: ["deepseek/flash"] }, context);
		const modelsQuestion = calls[0]?.[0];
		expect(modelsQuestion?.multi).toBe(true);
		// The requested model is offered first and pre-ticked; every candidate follows.
		expect(modelsQuestion?.options.map(option => option.label)).toEqual(["deepseek/flash", "llama-rabid/qwen3"]);
		expect(modelsQuestion?.preselected).toEqual(["deepseek/flash"]);
		// The second dialog asks the token budgets, with limits from the models.
		expect(calls[1]?.map(question => question.id)).toEqual(["swarm-context", "swarm-thinking", "swarm-answer"]);
		expect(calls[1]?.[0]?.question).toContain("max 32k");
		const text = textOf(result);
		expect(text).toContain("2 models asked");
		expect(text).toContain("qwen3 ok");
		expect(text).toContain("flash ok");
		expect(result.details?.models).toEqual(["llama-rabid/qwen3", "deepseek/flash"]);
	});

	it("annotates the resident local model as loaded", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					models: [{ id: "qwen3", status: "loaded" }],
					server: { up: true },
					gpu: {},
				}),
			)) as unknown as typeof fetch;
		const tool = new SwarmTool(
			createSession(registryOf([LOCAL, HOSTED])),
			fakeStream(() => "ok"),
		);
		let asked: ExtensionAskDialogQuestion[] | undefined;
		const result = await run(
			tool,
			{ prompt: "hi" },
			contextWithDialog(undefined, questions => {
				asked = questions;
			}),
		);
		expect(textOf(result)).toContain("cancelled");
		const localOption = asked?.[0]?.options.find(option => option.label === "llama-rabid/qwen3");
		expect(localOption?.description).toContain("loaded");
	});

	it("is cancelled when the user selects nothing", async () => {
		offlineFetch();
		const stream = vi.fn(fakeStream(() => "ok"));
		const tool = new SwarmTool(createSession(registryOf([LOCAL])), stream as unknown as StreamFn);
		const result = await run(tool, { prompt: "hi" }, contextWithDialog(undefined));
		expect(textOf(result)).toContain("cancelled");
		expect(stream).not.toHaveBeenCalled();
	});

	it("re-asks after an empty submit instead of starting an empty swarm", async () => {
		offlineFetch();
		const questions: string[] = [];
		const tool = new SwarmTool(
			createSession(registryOf([LOCAL])),
			fakeStream(model => `${model.id} ok`),
		);
		const context = contextWithAnswers([answerFor([]), answerFor(["llama-rabid/qwen3"])], asked => {
			const question = asked[0]?.question;
			if (question) questions.push(question);
		});
		const result = await run(tool, { prompt: "hi" }, context);
		// models (empty) → models (selected) → budget defaults
		expect(questions).toHaveLength(3);
		expect(questions[1]).toContain("Space");
		expect(textOf(result)).toContain("qwen3 ok");
	});

	it("explains tick-then-Enter when both submissions are empty", async () => {
		offlineFetch();
		const stream = vi.fn(fakeStream(() => "ok"));
		const tool = new SwarmTool(createSession(registryOf([LOCAL])), stream as unknown as StreamFn);
		const result = await run(tool, { prompt: "hi" }, contextWithAnswers([answerFor([]), answerFor([])]));
		expect(textOf(result)).toContain("press Space to tick a model");
		expect(stream).not.toHaveBeenCalled();
	});

	it("passes the chosen budgets to the provider", async () => {
		offlineFetch();
		let options: { reasoning?: string; thinkingBudgets?: Record<string, number>; maxTokens?: number } | undefined;
		const tool = new SwarmTool(
			createSession(registryOf([LOCAL])),
			fakeStream(
				() => "ok",
				raw => {
					options = raw as typeof options;
				},
			),
		);
		const budgetAnswer: ExtensionAskDialogResult = {
			kind: "submit",
			results: [
				{
					id: "swarm-context",
					question: "Context",
					options: [],
					multi: false,
					selectedOptions: ["4k"],
				},
				{
					id: "swarm-thinking",
					question: "Thinking",
					options: [],
					multi: false,
					selectedOptions: ["2k"],
				},
				{
					id: "swarm-answer",
					question: "Answer",
					options: [],
					multi: false,
					selectedOptions: ["1k"],
				},
			],
		};
		const context = contextWithAnswers([answerFor(["llama-rabid/qwen3"]), budgetAnswer]);
		const result = await run(tool, { prompt: "hi" }, context);
		expect(textOf(result)).toContain("ctx 4k · think 2k · out 1k");
		expect(options?.maxTokens).toBe(1_024);
		expect(options?.reasoning).toBe("medium");
		expect(options?.thinkingBudgets?.medium).toBe(2_048);
	});

	it("runs explicitly named models when there is no UI", async () => {
		offlineFetch();
		const tool = new SwarmTool(
			createSession(registryOf([LOCAL, HOSTED])),
			fakeStream(model => `${model.id} answer`),
		);
		const result = await run(tool, { prompt: "hi", models: ["deepseek/flash"] });
		const text = textOf(result);
		expect(text).toContain("flash answer");
		expect(text).not.toContain("qwen3 answer");
	});

	it("refuses an unknown selector and names the available models", async () => {
		offlineFetch();
		const tool = new SwarmTool(
			createSession(registryOf([LOCAL])),
			fakeStream(() => "ok"),
		);
		const result = await run(tool, { prompt: "hi", models: ["nope/missing"] });
		const text = textOf(result);
		expect(text).toContain("Unknown or unavailable models: nope/missing");
		expect(text).toContain("llama-rabid/qwen3");
	});

	it("reports a provider failure beside successful answers", async () => {
		offlineFetch();
		const tool = new SwarmTool(
			createSession(registryOf([LOCAL, BROKEN])),
			fakeStream(model => (model.id === "broken" ? new Error("HTTP 503") : "fine")),
		);
		const result = await run(tool, { prompt: "hi", models: ["llama-rabid/qwen3", "deepseek/broken"] });
		const text = textOf(result);
		expect(text).toContain("## llama-rabid/qwen3\nfine");
		expect(text).toContain("HTTP 503");
	});

	it("publishes the run on the session bus so Alt+S can mirror it", async () => {
		offlineFetch();
		const bus = new EventBus();
		const events: SwarmRunEvent[] = [];
		bus.on(SWARM_EVENT_CHANNEL, data => {
			if (isSwarmRunEvent(data)) events.push(data);
		});
		const tool = new SwarmTool(
			createSession(registryOf([LOCAL]), bus),
			fakeStream(model => `${model.id} ok`),
		);
		await run(tool, { prompt: "hi", models: ["llama-rabid/qwen3"] });
		expect(events.map(event => event.kind)).toEqual(["start", "delta", "answer", "finish"]);
		const start = events[0];
		expect(start?.kind === "start" && start.selectors).toEqual(["llama-rabid/qwen3"]);
		expect(start?.kind === "start" && start.models[0]?.selector).toBe("llama-rabid/qwen3");
		const answer = events.find(event => event.kind === "answer");
		expect(answer?.kind === "answer" && answer.text).toBe("qwen3 ok");
	});

	it("cancels the run when the panel publishes abort", async () => {
		offlineFetch();
		const bus = new EventBus();
		const hanging = ((...args: unknown[]) => {
			const options = args[2] as { signal?: AbortSignal };
			return {
				async *[Symbol.asyncIterator](): AsyncGenerator<Event> {
					await new Promise<void>((_, reject) => {
						const signal = options.signal;
						if (signal?.aborted) return reject(new Error("aborted"));
						signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					});
					yield { type: "done" };
				},
			};
		}) as unknown as StreamFn;
		const tool = new SwarmTool(createSession(registryOf([LOCAL]), bus), hanging);
		const started = new Promise<void>(resolve => {
			bus.on(SWARM_EVENT_CHANNEL, data => {
				if (isSwarmRunEvent(data) && data.kind === "start") resolve();
			});
		});
		const pending = run(tool, { prompt: "hi", models: ["llama-rabid/qwen3"] });
		await started;
		bus.emit(SWARM_EVENT_CHANNEL, { kind: "abort" });
		const text = textOf(await pending);
		expect(text).toContain("(aborted)");
	});
});
