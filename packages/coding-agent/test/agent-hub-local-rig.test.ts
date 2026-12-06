import { describe, expect, it } from "bun:test";
import { countLocalAgents, localRigNotice } from "@rabid/tui/overlays/agent-hub-local";
import type { AgentRecordLike } from "@rabid/tui/overlays/agent-hub-types";
import { activeModel, type LlamaManagerState, LOCAL_PROVIDERS, localSlotSummary } from "../src/rabid/llama-manager";

const isLocal = (provider: string): boolean => LOCAL_PROVIDERS.includes(provider);

async function liveSnapshot(slots?: number) {
	const fixture = (await Bun.file(`${import.meta.dir}/fixtures/llama-manager-state-2slots.json`).json()) as LlamaManagerState;
	const model = activeModel(fixture)!;
	const summary = localSlotSummary(model);
	return { model: model.id, slots: slots ?? summary?.slots, busy: summary?.busy ?? undefined };
}

function agent(id: string, status: AgentRecordLike["status"], resolvedModel: string, live = true): AgentRecordLike {
	return {
		id,
		displayName: id,
		kind: "sub",
		status,
		session: live ? ({ model: undefined } as unknown as AgentRecordLike["session"]) : null,
		sessionFile: null,
		createdAt: 0,
		lastActivity: 0,
		history: { resolvedModel },
	};
}

describe("agent hub local rig line", () => {
	it("counts local agents by provider and running or parked-with-session state", () => {
		const refs = [
			agent("a", "running", "llama-rabid/qwen4-35b-a3b-uncensored"),
			agent("b", "running", "anthropic/claude-opus-4-5"),
			agent("c", "parked", "local-llama/x"),
			agent("d", "parked", "llama-rabid/x", false),
			agent("e", "idle", "llama-rabid/x"),
		];
		expect(countLocalAgents(refs, () => undefined, isLocal)).toEqual({ running: 1, live: 2 });
	});

	it("shows the plain line with the live manager's two idle slots", async () => {
		expect(localRigNotice(await liveSnapshot(), { running: 1, live: 2 })).toEqual({
			text: "local: qwen4-35b-a3b-uncensored · 2 slots · 0 busy · 2 local agents",
			warn: false,
		});
	});

	it("warns when running local agents exceed the slots", async () => {
		expect(localRigNotice(await liveSnapshot(1), { running: 2, live: 2 })).toEqual({
			text: "local: qwen4-35b-a3b-uncensored · 2 local agents share 1 slot — they run one at a time",
			warn: true,
		});
		expect(localRigNotice(await liveSnapshot(2), { running: 3, live: 3 })?.text).toContain("only 2 run at once");
	});

	it("shows nothing without a loaded local model, without local agents, and omits unknown slot data", async () => {
		expect(localRigNotice(undefined, { running: 1, live: 1 })).toBeUndefined();
		expect(localRigNotice(await liveSnapshot(), { running: 0, live: 0 })).toBeUndefined();
		const notice = localRigNotice({ model: "m", slots: undefined, busy: undefined }, { running: 2, live: 2 });
		expect(notice).toEqual({ text: "local: m · 2 local agents", warn: false });
	});
});

describe("agent hub renders the local rig line", () => {
	it("warns in the roster header when two running local agents share the live manager's slots", async () => {
		const { AgentHubOverlayComponent } = await import("@rabid/tui/overlays/agent-hub");
		const { SessionObserverRegistry } = await import("@rabid/tui/overlays/session-observer-registry");
		const { initTheme } = await import("@rabid/tui/theme");
		const { IrcBus } = await import("../src/irc/bus");
		const { AgentRegistry } = await import("../src/registry/agent-registry");
		const { createAgentHubRuntime } = await import("../src/modes/agent-hub-runtime");
		const { Settings } = await import("../src/config/settings");
		await initTheme();
		const snapshot = await liveSnapshot(1);
		const agents = new AgentRegistry();
		for (const id of ["A", "B"]) {
			agents.register({
				id,
				displayName: id,
				kind: "sub",
				status: "running",
				session: { model: { provider: "llama-rabid", id: snapshot.model } } as never,
			});
		}
		const hub = new AgentHubOverlayComponent({
			...createAgentHubRuntime({ settings: Settings.isolated(), registry: agents }),
			observers: new SessionObserverRegistry(),
			hubKeys: [],
			onDone: () => {},
			requestRender: () => {},
			registry: agents,
			irc: new IrcBus(agents),
			manageActivityLive: false,
			localRig: { poll: async () => snapshot, isLocalProvider: isLocal },
		});
		try {
			await Bun.sleep(20);
			const text = Bun.stripANSI(hub.render(220).join("\n"));
			expect(text).toContain("2 local agents share 1 slot — they run one at a time");
		} finally {
			hub.dispose();
		}
	});
});
