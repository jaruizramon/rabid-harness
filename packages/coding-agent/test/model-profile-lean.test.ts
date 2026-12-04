import { describe, expect, it } from "bun:test";
import { Settings } from "@rabid/coding-agent/config/settings";
import { resolvePromptLean } from "@rabid/coding-agent/rabid/model-profile-settings";
import { normalizeModelProfiles } from "@rabid/coding-agent/rabid/model-profiles";

const local = { provider: "llama-rabid", id: "qwen3-14b" };
const cloud = { provider: "anthropic", id: "claude-sonnet-5-5" };

describe("profile lean flag", () => {
	it("overrides prompt.lean for the matching model only", () => {
		const settings = Settings.isolated({ profiles: { "llama-rabid/*": { lean: true } } });
		expect(resolvePromptLean(settings, local)).toBe(true);
		expect(resolvePromptLean(settings, cloud)).toBe(false);
	});

	it("lets a profile opt a model out of a global lean prompt", () => {
		const settings = Settings.isolated({
			prompt: { lean: true },
			profiles: { "anthropic/*": { lean: false } },
		});
		expect(resolvePromptLean(settings, cloud)).toBe(false);
		expect(resolvePromptLean(settings, local)).toBe(true);
	});

	it("rejects a non-boolean lean", () => {
		expect(() => normalizeModelProfiles({ "llama-rabid/*": { lean: "yes" } })).toThrow(/lean/);
	});
});
