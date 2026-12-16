import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { type AuthCredential, AuthStorage, SqliteAuthCredentialStore } from "@rabid/ai/auth-storage";
import { buildAnthropicHeaders } from "@rabid/ai/providers/anthropic";

const subscription: AuthCredential = {
	type: "oauth",
	access: "sk-ant-oat01-test",
	refresh: "refresh",
	expires: Date.now() + 3_600_000,
	email: "user@example.com",
};
const noopLogin = { onAuth() {}, onProgress() {}, onPrompt: async () => "" };

afterEach(() => {
	delete process.env.RABID_BAN_CLAUDE_SUBSCRIPTION;
});

describe("Claude subscription ban (set by the rabid CLI entry)", () => {
	it("hides stored subscription logins, refuses new ones, keeps API keys", async () => {
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		await storage.credentials.set("anthropic", [subscription, { type: "api_key", key: "sk-ant-api03-test" }]);
		expect(storage.credentials.hasOAuth("anthropic")).toBe(true);

		process.env.RABID_BAN_CLAUDE_SUBSCRIPTION = "1";
		expect(storage.credentials.hasOAuth("anthropic")).toBe(false);
		expect(storage.credentials.get("anthropic")).toEqual({ type: "api_key", key: "sk-ant-api03-test" });
		await expect(storage.credentials.set("anthropic", subscription)).rejects.toThrow(/subscription logins are disabled/);
		await expect(storage.oauth.login("anthropic", noopLogin as never)).rejects.toThrow(/subscription logins are disabled/);
	});

	it("refuses a raw subscription token at request time but sends API keys", () => {
		process.env.RABID_BAN_CLAUDE_SUBSCRIPTION = "1";
		expect(() => buildAnthropicHeaders({ apiKey: "sk-ant-oat01-test" } as never)).toThrow(/subscription logins/);
		expect(Object.values(buildAnthropicHeaders({ apiKey: "sk-ant-api03-test" } as never))).toContain("sk-ant-api03-test");
	});
});
