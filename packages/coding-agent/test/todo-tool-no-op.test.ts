/**
 * A status op that changes nothing must fail loudly.
 *
 * `{op:"done", phase}` on an already-completed phase used to return the same
 * "N/N done" success as a real completion. In a stuck 4B session that made the
 * cheapest call in the tool the only one that always succeeded, so the model
 * repeated it until the run was aborted, nineteen times, zero files written.
 * The corrective must also name the next call, because the model it is written
 * for cannot derive one.
 */
import { describe, expect, it } from "bun:test";
import type { TodoPhase } from "@rabid/tui/tools/todo";
import { Settings } from "@rabid/coding-agent/config/settings";
import { TodoTool, type ToolSession } from "@rabid/coding-agent/tools";

function harness(initial: TodoPhase[] = []) {
	let phases = initial;
	const session: ToolSession = {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getTodoPhases: () => phases,
		setTodoPhases: next => {
			phases = next;
		},
	};
	const tool = new TodoTool(session);
	const run = async (params: Parameters<TodoTool["execute"]>[1]) =>
		tool.execute("call", params, undefined, undefined, undefined);
	return { run, phases: () => phases };
}

const PLAN: TodoPhase[] = [
	{
		name: "build",
		tasks: [
			{ content: "write the page", status: "completed" },
			{ content: "verify it renders", status: "pending" },
		],
	},
];

describe("todo no-op status ops", () => {
	it("rejects done on an already-completed task and names the next call", async () => {
		const { run, phases } = harness(PLAN);
		const result = await run({ op: "done", task: "write the page" });
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(result.isError).toBe(true);
		expect(text).toContain('Task "write the page" is already completed; nothing changed.');
		expect(text).toContain('Next open task: "verify it renders"');
		expect(text).toContain('{op:"start", task:"verify it renders"}');
		// The failed batch is discarded: the ledger is unchanged.
		expect(phases()).toEqual(PLAN);
	});

	it("rejects a whole-phase done when every task in it is already closed", async () => {
		const closed: TodoPhase[] = [{ name: "build", tasks: [{ content: "write the page", status: "completed" }] }];
		const { run } = harness(closed);
		const result = await run({ op: "done", phase: "build" });
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(result.isError).toBe(true);
		expect(text).toContain('Phase "build" is already completed; nothing changed.');
		// Nothing is open: the corrective must point at the deliverable, not the ledger.
		expect(text).toContain("the todo list is not the deliverable");
	});

	it("rejects start on the task that is already in progress", async () => {
		const running: TodoPhase[] = [{ name: "build", tasks: [{ content: "write the page", status: "in_progress" }] }];
		const { run } = harness(running);
		const result = await run({ op: "start", task: "write the page" });
		expect(result.isError).toBe(true);
	});

	it("rejects unblock when no targeted task is blocked", async () => {
		const { run } = harness(PLAN);
		const result = await run({ op: "unblock", task: "verify it renders" });
		expect(result.isError).toBe(true);
	});

	it("still completes a real transition", async () => {
		const { run, phases } = harness(PLAN);
		const result = await run({ op: "done", task: "verify it renders" });
		expect(result.isError).toBeUndefined();
		expect(phases()[0]?.tasks[1]?.status).toBe("completed");
	});
});
