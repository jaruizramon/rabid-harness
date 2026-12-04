import { describe, expect, it } from "bun:test";
import type { Tool } from "@rabid/coding-agent/tools";
import { isXdevGlob, renderXdevIndex, type XdevState, xdevListing } from "@rabid/coding-agent/tools/xdev";

function device(name: string, extra: Record<string, unknown> = {}): Tool {
	return { name, description: `${name} docs`, ...extra } as unknown as Tool;
}

function stateOf(tools: Tool[], builtIns: string[]): XdevState {
	return {
		tools: new Map(tools.map(tool => [tool.name, tool])),
		mountedNames: new Set(tools.map(tool => tool.name)),
		builtInNames: new Set(builtIns),
		isActive: () => false,
	};
}

function mcp(server: string, tool: string): Tool {
	return device(`mcp__${server}_${tool}`, { mcpServerName: server, mcpToolName: tool });
}

describe("xd:// index", () => {
	const state = stateOf(
		[device("lsp"), device("debug"), mcp("rea", "xrefs"), mcp("rea", "read_bytes"), mcp("gmail", "label-add")],
		["lsp", "debug"],
	);

	it("summarises MCP servers by count and lists built-ins by name only", () => {
		const index = renderXdevIndex(state);
		expect(index).toContain("Built-in: `lsp`, `debug`");
		expect(index).toContain("- MCP rea: 2 tools → `read xd://mcp__rea_*`");
		expect(index).toContain("- MCP gmail: 1 tools → `read xd://mcp__gmail_*`");
		// O(servers): no per-tool line leaks into the prompt.
		expect(index).not.toContain("xrefs");
		expect(index).not.toContain("read_bytes");
	});

	it("filters the device listing by glob and reports the match count", () => {
		const listing = xdevListing(state, "mcp__rea_*");
		expect(listing).toContain("2 of 5 mounted tool devices match.");
		expect(listing).toContain("xd://mcp__rea_xrefs");
		expect(listing).toContain("xd://mcp__rea_read_bytes");
		expect(listing).not.toContain("gmail");
		expect(listing).not.toContain("xd://lsp");
	});

	it("keeps the unfiltered listing complete", () => {
		expect(xdevListing(state)).toContain("5 mounted tool devices.");
	});

	it("treats only names containing * as globs", () => {
		expect(isXdevGlob("mcp__rea_*")).toBe(true);
		expect(isXdevGlob("lsp")).toBe(false);
	});
});
