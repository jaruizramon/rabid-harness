/**
 * A `lazy: true` server with a cached tool list mounts those tools without
 * spawning its process; the first start connects it and swaps in live tools.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MCPManager } from "@rabid/coding-agent/mcp/manager";
import type { MCPToolCache } from "@rabid/coding-agent/mcp/tool-cache";
import type { MCPStdioServerConfig, MCPToolDefinition } from "@rabid/coding-agent/mcp/types";
import { removeSyncWithRetries } from "@rabid/utils";
import { MANY_TOOL_COUNT, manyToolName } from "./fixtures/many-tools-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "many-tools-mcp.ts");
const SERVER = "lazyone";

function config(lazy: boolean): MCPStdioServerConfig {
	return { type: "stdio", command: process.execPath, args: [FIXTURE_PATH, "--delay", "0"], lazy };
}

/** Cache that already holds the server's tool list, as a previous session would have left it. */
function cacheWith(tools: MCPToolDefinition[] | null): MCPToolCache {
	return { get: async () => tools, set: async () => {} } as unknown as MCPToolCache;
}

const cachedTools: MCPToolDefinition[] = Array.from({ length: 3 }, (_, index) => ({
	name: manyToolName(index),
	description: "cached",
	inputSchema: { type: "object", properties: {} },
}));

describe("MCP lazy servers", () => {
	let workDir: string;
	let manager: MCPManager | undefined;

	beforeEach(() => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rabid-mcp-lazy-"));
	});

	afterEach(async () => {
		await manager?.disconnectAll();
		removeSyncWithRetries(workDir);
	});

	it("mounts cached tools without connecting, then starts on first use", async () => {
		manager = new MCPManager(workDir, cacheWith(cachedTools));
		await manager.connectServers({ [SERVER]: config(true) }, {});

		expect(manager.getTools().map(tool => tool.name)).toEqual(
			cachedTools.map(tool => `mcp__${SERVER}_${tool.name}`).sort(),
		);
		expect(manager.getConnection(SERVER)).toBeUndefined();
		expect(manager.isLazyPending(SERVER)).toBe(true);
		expect((await manager.waitForStartup(1000)).connected).toEqual([SERVER]);

		const connection = await manager.startLazyServer(SERVER);
		expect(manager.getConnection(SERVER)).toBe(connection);
		expect(manager.isLazyPending(SERVER)).toBe(false);
		// The live tool list replaces the cached one.
		expect(manager.getTools()).toHaveLength(MANY_TOOL_COUNT);
	});

	it("connects at startup when no tool list is cached yet", async () => {
		manager = new MCPManager(workDir, cacheWith(null));
		await manager.connectServers({ [SERVER]: config(true) }, {}, undefined, 0);

		expect(manager.getConnection(SERVER)).toBeDefined();
		expect(manager.isLazyPending(SERVER)).toBe(false);
	});

	it("shares one start between concurrent first calls", async () => {
		manager = new MCPManager(workDir, cacheWith(cachedTools));
		await manager.connectServers({ [SERVER]: config(true) }, {});

		const [a, b] = await Promise.all([manager.startLazyServer(SERVER), manager.startLazyServer(SERVER)]);
		expect(a).toBe(b);
	});
});
