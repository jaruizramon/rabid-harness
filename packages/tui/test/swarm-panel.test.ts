import { beforeAll, describe, expect, it } from "bun:test";
import type { TUI } from "@rabid/tui";
import type { SwarmBudgets } from "@rabid/tui/overlays/swarm-budgets";
import { SwarmPanel } from "@rabid/tui/overlays/swarm-panel";
import { initTheme } from "@rabid/tui/theme";

beforeAll(async () => {
	await initTheme();
});

const MODELS = [
	{ selector: "llama-rabid/qwen3", provider: "llama-rabid", id: "qwen3" },
	{ selector: "anthropic/claude", provider: "anthropic", id: "claude", contextWindow: 8192 },
] as const;

const DEFAULT_BUDGETS: SwarmBudgets = { context: 32_768, thinking: 4_096, answer: 4_096 };

function harness(options: { selected?: string[]; prompt?: string } = {}) {
	const runs: Array<{ prompt: string; selectors: string[]; budgets: SwarmBudgets }> = [];
	let aborts = 0;
	let closes = 0;
	const tui = { terminal: { rows: 30 }, requestRender: () => {} } as unknown as TUI;
	const panel = new SwarmPanel({
		tui,
		models: [...MODELS],
		selected: options.selected ?? ["llama-rabid/qwen3"],
		prompt: options.prompt ?? "",
		onRun: (prompt, selectors, budgets) => runs.push({ prompt, selectors, budgets }),
		onAbort: () => {
			aborts += 1;
		},
		onClose: () => {
			closes += 1;
		},
	});
	const screen = () => Bun.stripANSI(panel.render(100).join("\n"));
	return { panel, runs, screen, aborts: () => aborts, closes: () => closes };
}

describe("SwarmPanel", () => {
	it("runs the prompt against the checked models with default budgets", () => {
		const { panel, runs } = harness({ prompt: "summarize the repo" });
		panel.handleInput("\r");
		expect(runs).toEqual([
			{ prompt: "summarize the repo", selectors: ["llama-rabid/qwen3"], budgets: DEFAULT_BUDGETS },
		]);
	});

	it("toggles model selection with Space and refuses an empty run", () => {
		const { panel, runs } = harness({ prompt: "compare" });
		panel.handleInput("\t");
		panel.handleInput(" ");
		panel.handleInput("\r");
		expect(runs).toEqual([]);
		expect(Bun.stripANSI(panel.render(100).join("\n"))).toContain("Select at least one model");
		panel.handleInput(" ");
		panel.handleInput("\r");
		expect(runs).toEqual([{ prompt: "compare", selectors: ["llama-rabid/qwen3"], budgets: DEFAULT_BUDGETS }]);
	});

	it("streams each answer and marks it done", () => {
		const { panel, screen } = harness();
		panel.startRun(["llama-rabid/qwen3", "anthropic/claude"]);
		panel.appendDelta("llama-rabid/qwen3", "local answer");
		panel.appendDelta("anthropic/claude", "hosted answer");
		panel.finishResult("llama-rabid/qwen3", "done");
		panel.finishResult("anthropic/claude", "done");
		panel.finishRun();
		const text = screen();
		expect(text).toContain("local answer");
		expect(text).toContain("hosted answer");
		expect(text).toContain("llama-rabid/qwen3");
		expect(text).toContain("anthropic/claude");
	});

	it("aborts on Esc while running and closes on Esc when settled", () => {
		const { panel, aborts, closes } = harness();
		panel.startRun(["llama-rabid/qwen3"]);
		panel.handleInput("\x1b");
		expect(aborts()).toBe(1);
		expect(closes()).toBe(0);
		panel.markAborted();
		panel.handleInput("\x1b");
		expect(closes()).toBe(1);
	});

	it("reports a failed model without losing other answers", () => {
		const { panel, screen } = harness();
		panel.startRun(["llama-rabid/qwen3", "anthropic/claude"]);
		panel.appendDelta("llama-rabid/qwen3", "still fine");
		panel.finishResult("anthropic/claude", "error", "HTTP 503");
		panel.finishRun();
		const text = screen();
		expect(text).toContain("still fine");
		expect(text).toContain("HTTP 503");
		expect(text).toContain("error");
	});

	it("shows the checklist when Tab reaches it after a finished run", () => {
		const { panel, screen } = harness();
		panel.startRun(["llama-rabid/qwen3"]);
		panel.finishResult("llama-rabid/qwen3", "done");
		panel.finishRun();
		// results → prompt → models
		panel.handleInput("\t");
		panel.handleInput("\t");
		const text = screen();
		expect(text).toContain("Space toggle");
		expect(text).toContain("[x] llama-rabid/qwen3");
	});

	it("shows the budgets and cycles them with c/t/o", () => {
		const { panel, runs, screen } = harness({ prompt: "budget" });
		expect(screen()).toContain("ctx 32k/32k · think 4k · out 4k");
		panel.handleInput("\t"); // models
		panel.handleInput("t"); // thinking 4k → 8k
		panel.handleInput("c"); // context 32k → 16k
		panel.handleInput("o"); // answer 4k → 8k
		panel.handleInput("\r");
		// The chosen context (16k) minus thinking (8k) and the prompt reserve
		// leaves 8064 answer tokens.
		expect(runs[0]?.budgets).toEqual({ context: 16_384, thinking: 8_192, answer: 8_064 });
	});

	it("refits budgets to the smallest selected window", () => {
		const { panel, runs, screen } = harness({ prompt: "mixed" });
		panel.handleInput("\t"); // models, cursor 0
		panel.handleInput("\x1b[B"); // down → anthropic
		panel.handleInput(" "); // check anthropic (8k window)
		expect(screen()).toContain("ctx 8k/8k");
		panel.handleInput("\r");
		expect(runs[0]?.budgets.context).toBe(8_192);
		expect(runs[0]?.budgets.thinking).toBe(4_096);
	});
});
