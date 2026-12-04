import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import { buildSystemPrompt } from "@rabid/coding-agent/system-prompt";

const EMPTY_TREE = { rootPath: "", rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] };

async function render(lean: boolean): Promise<string> {
	const { systemPrompt } = await buildSystemPrompt({
		cwd: os.tmpdir(),
		contextFiles: [],
		skills: [],
		rules: [],
		toolNames: ["read", "edit", "write", "task"],
		xdevTools: [{ name: "lsp", summary: "language server" }],
		xdevDocs: "## Additional devices (index; docs on demand)",
		lean,
		workspaceTree: EMPTY_TREE,
	});
	return systemPrompt.join("\n\n");
}

describe("lean system prompt", () => {
	it("drops UI craft, delegation and the long workflow but keeps tool rules and the xd:// index", async () => {
		const full = await render(false);
		const lean = await render(true);
		expect(full).toContain("§ UI Craft");
		expect(full).toContain("# Delegation");
		expect(lean).not.toContain("§ UI Craft");
		expect(lean).not.toContain("# Delegation");
		expect(lean).toContain("# Specialized Tools");
		expect(lean).toContain("## Additional devices (index; docs on demand)");
		expect(lean).toContain("# 5. Verify");
		expect(lean.length).toBeLessThan(full.length * 0.6);
	});
});
