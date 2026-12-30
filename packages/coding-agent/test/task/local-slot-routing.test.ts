import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@rabid/ai";
import type { ModelRegistry } from "@rabid/coding-agent/config/model-registry";
import { Settings } from "@rabid/coding-agent/config/settings";
import * as discoveryModule from "@rabid/coding-agent/task/discovery";
import * as executorModule from "@rabid/coding-agent/task/executor";
import {
	type LocalSlotRoute,
	type LocalSlotRouteRequest,
	routeToLocalSlot,
} from "@rabid/coding-agent/task/local-slot-routing";
import { runStructuredSubagent } from "@rabid/coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@rabid/coding-agent/task/types";
import type { ToolSession } from "@rabid/coding-agent/tools";
import type { SingleResult } from "@rabid/tui/tools/task";

const MUSE = "llama-rabid/muse";
const QWEN = "llama-gpu1/qwen";

function model(provider: string, id: string, baseUrl: string): Model<Api> {
	return { provider, id, name: id, api: "openai-completions", baseUrl, reasoning: true } as unknown as Model<Api>;
}

const muse = model("llama-rabid", "muse", "http://127.0.0.1:8080/v1");
const qwen = model("llama-gpu1", "qwen", "http://127.0.0.1:8113/v1");
const hosted = model("deepseek", "flash", "https://api.deepseek.com/v1");

interface Gpu {
	id: string;
	slots?: number | null;
	slots_requested?: number;
	busy?: number;
	queued?: number;
	status?: string;
}

let gpu0: Gpu | undefined;
let gpu1: Gpu | undefined;
let models: Model<Api>[];
let refreshed: string[];
let onRefresh: () => void;
let manager: ReturnType<typeof Bun.serve>;
let previousManager: string | undefined;
let routes: LocalSlotRoute[];

const registry = {
	getAvailable: () => models,
	refreshDiscoverableProviders: async (ids: Iterable<string>) => {
		refreshed.push(...ids);
		onRefresh();
	},
} as unknown as ModelRegistry;

function state(gpu: Gpu, index: number, port: number) {
	return Response.json({
		server: { up: true, router_port: port, ui_port: 8090 },
		gpu: { target: { index, name: "V100", used_mib: 0, total_mib: 32768, util: 0 } },
		models: [{ engine: "llama", active: true, failed: false, exists: true, status: "loaded", ...gpu }],
	});
}

beforeEach(() => {
	gpu0 = { id: "muse", slots: 1 };
	gpu1 = { id: "qwen", slots: 4, busy: 0, queued: 0 };
	models = [muse, qwen, hosted];
	refreshed = [];
	onRefresh = () => {};
	routes = [];
	manager = Bun.serve({
		port: 0,
		fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/api/state" && gpu0) return state(gpu0, 0, 8080);
			if (pathname === "/gpu1/api/state" && gpu1) return state(gpu1, 1, 8113);
			return Response.json({ ok: false }, { status: 502 });
		},
	});
	previousManager = process.env.RABID_LLAMA_MANAGER;
	process.env.RABID_LLAMA_MANAGER = `http://127.0.0.1:${manager.port}`;
});

afterEach(async () => {
	for (const route of routes) route.release();
	if (previousManager === undefined) delete process.env.RABID_LLAMA_MANAGER;
	else process.env.RABID_LLAMA_MANAGER = previousManager;
	await manager.stop(true);
	vi.restoreAllMocks();
});

async function route(overrides: Partial<LocalSlotRouteRequest> = {}): Promise<LocalSlotRoute | undefined> {
	const placed = await routeToLocalSlot({
		patterns: [MUSE],
		mainModel: muse,
		registry,
		settings: Settings.isolated({}),
		wait: true,
		...overrides,
	});
	if (placed) routes.push(placed);
	return placed;
}

describe("routeToLocalSlot", () => {
	it("keeps the main session's only slot and fills the other GPU, then waits for a release", async () => {
		const first = await Promise.all([route(), route(), route(), route()]);
		expect(first.map(placed => placed?.pattern)).toEqual([QWEN, QWEN, QWEN, QWEN]);

		let settled = false;
		const fifth = route().then(placed => {
			settled = true;
			return placed;
		});
		await Bun.sleep(100);
		expect(settled).toBe(false);
		first[0]!.release();
		first[0]!.release();
		expect((await fifth)?.pattern).toBe(QWEN);

		// The double release above gave back one slot, not two.
		const abort = new AbortController();
		const sixth = route({ signal: abort.signal });
		await Bun.sleep(100);
		abort.abort(new Error("cancelled"));
		await expect(sixth).rejects.toThrow("cancelled");
	});

	it("spreads a batch over both GPUs when the main session's GPU has spare slots", async () => {
		gpu0 = { id: "muse", slots: 3 };
		gpu1 = { id: "qwen", slots: 2 };
		const placed = await Promise.all([route(), route(), route(), route()]);
		expect(placed.map(entry => entry?.pattern).sort()).toEqual([QWEN, QWEN, MUSE, MUSE]);
	});

	it("prefers the session's model on a tie and avoids a GPU busy with other processes", async () => {
		gpu0 = { id: "muse", slots: 3 };
		gpu1 = { id: "qwen", slots: 2 };
		expect((await route())?.pattern).toBe(MUSE);
		gpu0 = { id: "muse", slots: 5, busy: 3, queued: 1 };
		expect((await route())?.pattern).toBe(QWEN);
	});

	it("never blocks a nested spawn, whose parent holds a slot", async () => {
		gpu1 = { id: "qwen", slots: 1 };
		await route();
		expect((await route({ wait: false }))?.pattern).toBe(QWEN);
	});

	it("uses the launch flag when the engine reports no slots (NInfer)", async () => {
		gpu1 = { id: "qwen", slots: null, slots_requested: 2 };
		await Promise.all([route(), route()]);
		const abort = new AbortController();
		const third = route({ signal: abort.signal });
		await Bun.sleep(100);
		abort.abort(new Error("cancelled"));
		await expect(third).rejects.toThrow("cancelled");
	});

	it("rediscovers a GPU's provider when its model was swapped", async () => {
		gpu1 = { id: "qwen-new", slots: 4 };
		onRefresh = () => {
			models = [...models, model("llama-gpu1", "qwen-new", "http://127.0.0.1:8113/v1")];
		};
		expect((await route())?.pattern).toBe("llama-gpu1/qwen-new");
		expect(refreshed).toEqual(["llama-gpu1"]);
	});

	it("keeps an explicit thinking level", async () => {
		expect((await route({ patterns: [`${MUSE}:high`] }))?.pattern).toBe(`${QWEN}:high`);
	});

	it("leaves the spawn alone when there is nothing to route", async () => {
		expect(await route({ patterns: ["deepseek/flash"], mainModel: hosted })).toBeUndefined();
		gpu1 = undefined;
		expect(await route()).toBeUndefined();
		gpu0 = { id: "something-else", slots: 4 };
		expect(await route()).toBeUndefined();
		gpu0 = undefined;
		expect(await route()).toBeUndefined();
	});
});

describe("runStructuredSubagent local slot routing", () => {
	const AGENT: AgentDefinition = {
		name: "worker",
		description: "Test worker",
		systemPrompt: "Work.",
		source: "bundled",
		model: ["@task"],
	};

	async function spawn(options: { settings?: Record<string, unknown>; model?: string } = {}) {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [AGENT], projectAgentsDir: null });
		const run = vi
			.spyOn(executorModule, "runSubprocess")
			.mockImplementation(
				async () =>
					({ index: 0, id: "Child", agent: "worker", exitCode: 0, output: "ok" }) as unknown as SingleResult,
			);
		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated(options.settings ?? {}),
			modelRegistry: registry,
			getActiveModelString: () => MUSE,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [],
			getPlanModeState: () => undefined,
		} as unknown as ToolSession;
		await runStructuredSubagent({
			session,
			invocationKind: "task",
			assignment: "Work.",
			agent: "worker",
			structured: false,
			model: options.model,
		});
		return run.mock.lastCall![0];
	}

	it("routes an inherited model and gives the slot back afterwards", async () => {
		gpu1 = { id: "qwen", slots: 1 };
		// With one usable slot, the second run would hang if the first leaked it.
		for (let i = 0; i < 2; i++) {
			const options = await spawn();
			expect(options.modelOverride).toEqual([QWEN]);
			expect(options.modelRoute).toBe("GPU 1: 1 of 1 slots free");
		}
	});

	it("respects an explicit model, an agent override, a task role, and the off switch", async () => {
		expect((await spawn({ model: MUSE })).modelOverride).toEqual([MUSE]);
		for (const settings of [
			{ "task.agentModelOverrides": { worker: MUSE } },
			{ modelRoles: { task: MUSE } },
			{ "task.localSlotRouting": false },
		]) {
			expect((await spawn({ settings })).modelOverride).toEqual([MUSE]);
		}
	});
});
