import { describe, expect, it } from "bun:test";
import {
	answerPresets,
	contextPresets,
	defaultSwarmBudgets,
	formatTokens,
	normalizeSwarmBudgets,
	parseTokenCount,
	swarmBudgetLimits,
	thinkingPresets,
} from "@rabid/tui/overlays/swarm-budgets";

describe("swarm budgets", () => {
	it("takes the smallest window and output cap across the selected models", () => {
		const limits = swarmBudgetLimits([
			{ contextWindow: 131_072, maxOutputTokens: 16_384 },
			{ contextWindow: 8_192, maxOutputTokens: null },
			{ contextWindow: null, maxOutputTokens: 4_096 },
		]);
		expect(limits.context).toBe(8_192);
		expect(limits.answer).toBe(4_096);
		expect(limits.thinking).toBe(8_192 - 128 - 64);
	});

	it("defaults to the full window with 4k thinking and answer", () => {
		const limits = swarmBudgetLimits([{ contextWindow: 65_536 }]);
		expect(defaultSwarmBudgets(limits)).toEqual({ context: 65_536, thinking: 4_096, answer: 4_096 });
	});

	it("clamps a budget so thinking leaves room for the answer", () => {
		const limits = swarmBudgetLimits([{ contextWindow: 8_192, maxOutputTokens: 4_096 }]);
		const budgets = normalizeSwarmBudgets({ context: 8_192, thinking: 7_000, answer: 4_000 }, limits);
		expect(budgets.context).toBe(8_192);
		expect(budgets.thinking).toBeLessThanOrEqual(8_192 - 128 - 64);
		expect(budgets.answer).toBeLessThanOrEqual(limits.answer);
		expect(budgets.thinking + budgets.answer).toBeLessThanOrEqual(8_192 - 128);
	});

	it("disables thinking when the window cannot hold a valid budget", () => {
		const limits = swarmBudgetLimits([{ contextWindow: 1_024 }]);
		const budgets = normalizeSwarmBudgets({ context: 1_024, thinking: 2_000, answer: 900 }, limits);
		expect(budgets.thinking).toBe(0);
		expect(budgets.answer).toBeGreaterThan(0);
	});

	it("offers context, thinking and answer presets bounded by the limits", () => {
		const limits = swarmBudgetLimits([{ contextWindow: 40_960, maxOutputTokens: 8_192 }]);
		expect(contextPresets(limits)).toEqual([40_960, 16_384, 8_192]);
		expect(thinkingPresets(limits)).toEqual([0, 1_024, 2_048, 4_096, 8_192, 16_384, 32_768, 40_768]);
		expect(answerPresets(limits)).toEqual([512, 1_024, 2_048, 4_096, 8_192]);
	});

	it("parses token counts and labels", () => {
		expect(parseTokenCount("8k")).toBe(8_192);
		expect(parseTokenCount("8,192")).toBe(8_192);
		expect(parseTokenCount("1m")).toBe(1_048_576);
		expect(parseTokenCount("off")).toBe(0);
		expect(parseTokenCount(" 4096 ")).toBe(4_096);
		expect(parseTokenCount("lots")).toBeUndefined();
		expect(formatTokens(4_096)).toBe("4k");
		expect(formatTokens(70_144)).toBe("70,144");
	});
});
