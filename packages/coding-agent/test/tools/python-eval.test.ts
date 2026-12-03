import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "@rabid/coding-agent/async";
import { Settings } from "@rabid/coding-agent/config/settings";
import { namespaceSessionId } from "@rabid/coding-agent/eval/py/index";
import { disposeAllKernelSessions, executePython } from "@rabid/coding-agent/eval/py/executor";
import type { AgentToolResult } from "@rabid/agent-core";
import type { ToolSession } from "@rabid/coding-agent/tools";
import { type } from "@rabid/schema";
import { createTools, resolveBuiltinToolPlan } from "@rabid/coding-agent/tools";
import {
	composePythonEvalCell,
	PythonEvalTool,
	type PythonEvalParams,
	pythonEvalSchema,
} from "@rabid/coding-agent/tools/python-eval";
import { TempDir } from "@rabid/utils";

const SHOULD_RUN = Bun.env.RABID_PYTHON_INTEGRATION === "1";

describe("python_eval cell composition", () => {
	it("loads the whole file when load is set", () => {
		expect(composePythonEvalCell({ file: "crawler.py", load: true })).toBe(
			`await __omp_magic_async("load", "'crawler.py'")`,
		);
	});

	it("patches named blocks through the runner magic entry point", () => {
		expect(composePythonEvalCell({ file: "/tmp/a/crawler.py", names: ["parse", "fetch"] })).toBe(
			`print(__omp_magic("patch", "'/tmp/a/crawler.py' 'parse' 'fetch'"))`,
		);
	});

	it("patches changed blocks when names are omitted", () => {
		expect(composePythonEvalCell({ file: "/tmp/crawler.py" })).toBe(
			`print(__omp_magic("patch", "'/tmp/crawler.py'"))`,
		);
	});

	it("quotes embedded single quotes for the kernel's shlex split", () => {
		expect(composePythonEvalCell({ file: "/tmp/it's.py", names: ["it's"] })).toBe(
			String.raw`print(__omp_magic("patch", "'/tmp/it'\\''s.py' 'it'\\''s'"))`,
		);
	});

	it("appends code after the file step", () => {
		expect(composePythonEvalCell({ file: "c.py", names: ["parse"], code: "resume()" })).toBe(
			`print(__omp_magic("patch", "'c.py' 'parse'"))\nresume()`,
		);
	});
});

describe("python_eval registration", () => {
	it("is planned with the other builtins when the Python backend is enabled", async () => {
		const plan = await resolveBuiltinToolPlan(makeSession("/tmp", "plan-enabled"));
		expect(plan.names).toContain("python_eval");
	});

	it("constructs a tool whose description advertises the hot-patch workflow", async () => {
		const tools = await createTools(makeSession("/tmp", "plan-description"));
		const tool = tools.find(candidate => candidate.name === "python_eval");
		expect(tool).toBeDefined();
		expect(tool?.description).toContain("persistent Python console");
		expect(tool?.description).toContain("Do not park the process");
		expect(tool?.parameters).toBeDefined();
		expect(pythonEvalSchema({ file: "crawler.py", names: ["parse"] })).not.toBeInstanceOf(type.errors);
	});

	it("is absent when the Python backend is disabled", async () => {
		const previous = Bun.env.RABID_PY;
		Bun.env.RABID_PY = "0";
		try {
			const plan = await resolveBuiltinToolPlan(makeSession("/tmp", "plan-disabled"));
			expect(plan.names).not.toContain("python_eval");
		} finally {
			if (previous === undefined) delete Bun.env.RABID_PY;
			else Bun.env.RABID_PY = previous;
		}
	});
});

const CRAWLER_V1 = [
	"pages = ['p1', 'p2']",
	"fetches = 1",
	"def fetch():",
	"    return ['p1', 'p2']",
	"def parse(items):",
	"    return [item.upper() for item in items] + ['BUG']",
].join("\n");

const CRAWLER_V2 = CRAWLER_V1.replace(" + ['BUG']", "");

function resultText(result: AgentToolResult<unknown>): string {
	const texts: string[] = [];
	for (const block of result.content) if (block.type === "text") texts.push(block.text);
	return texts.join("\n");
}

function makeSession(cwd: string, sessionId: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		skipPythonPreflight: true,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getEvalSessionId: () => sessionId,
	};
}

describe.skipIf(!SHOULD_RUN)("python_eval hot patching", () => {
	afterEach(async () => {
		await disposeAllKernelSessions();
	});

	it("re-executes the edited block, keeps the run's state, and survives a bad patch", async () => {
		using tempDir = TempDir.createSync("@python-eval-patch-");
		const file = path.join(tempDir.path(), "crawler.py");
		await Bun.write(file, CRAWLER_V1);
		const sessionId = `python-eval-${crypto.randomUUID()}`;
		const tool = new PythonEvalTool(makeSession(tempDir.path(), sessionId));
		const run = async (params: PythonEvalParams) => await tool.execute("call", params);

		const loaded = await run({ file, load: true, code: "print('pages', pages)" });
		expect(loaded.isError).toBeFalsy();
		expect(resultText(loaded)).toContain("pages ['p1', 'p2']");

		await Bun.write(file, CRAWLER_V2);
		const patched = await run({ file });
		expect(patched.isError).toBeFalsy();
		expect(resultText(patched)).toContain("patched: parse");
		expect(resultText(patched)).toContain("unchanged: fetch");
		// `pages`/`fetches` came from the original load and were not re-executed.
		expect(resultText(patched)).not.toContain("patched: pages");

		const resumed = await run({ file, names: ["parse"], code: "print('parsed', parse(pages))" });
		expect(resumed.isError).toBeFalsy();
		expect(resultText(resumed)).toContain("parsed ['P1', 'P2']");

		const stateKept = await run({ code: "print('alive', pages, fetches)" });
		expect(resultText(stateKept)).toContain("alive ['p1', 'p2'] 1");

		const missing = await run({ file, names: ["nope"] });
		expect(missing.isError).toBe(true);
		expect(resultText(missing)).toContain("No top-level block 'nope'");
		expect(resultText(missing)).toContain("Available:");

		const afterError = await run({ code: "print('still alive', fetches)" });
		expect(afterError.isError).toBeFalsy();
		expect(resultText(afterError)).toContain("still alive 1");
	}, 60_000);

	it("steers a running cell with set/get instead of waiting for it", async () => {
		using tempDir = TempDir.createSync("@python-eval-live-");
		const raw = `python-eval-live-${crypto.randomUUID()}`;
		const tool = new PythonEvalTool(makeSession(tempDir.path(), raw));
		const cell = executePython(
			[
				"import time",
				"STEP = 'a'",
				"seen = []",
				"for _ in range(15):",
				"    seen.append(STEP)",
				"    time.sleep(0.1)",
				"print('done', seen.count('a'), seen.count('b'), STEP)",
			].join("\n"),
			{ cwd: tempDir.path(), sessionId: namespaceSessionId(raw) },
		);
		await new Promise(resolve => setTimeout(resolve, 350));

		const written = await tool.execute("call", { set: { STEP: "b" } });
		expect(resultText(written)).toContain("bound STEP");
		const read = await tool.execute("call", { get: ["STEP", "seen"] });
		expect(resultText(read)).toContain('"STEP": "b"');

		const result = await cell;
		expect(result.exitCode).toBe(0);
		expect(result.output).toMatch(/done \d+ [1-9]\d* b/);
	}, 60_000);

	it("reports code nothing consumed instead of hanging forever", async () => {
		using tempDir = TempDir.createSync("@python-eval-live-idle-");
		const raw = `python-eval-live-idle-${crypto.randomUUID()}`;
		const tool = new PythonEvalTool(makeSession(tempDir.path(), raw));
		const warm = await executePython("idle = True", {
			cwd: tempDir.path(),
			sessionId: namespaceSessionId(raw),
		});
		expect(warm.exitCode).toBe(0);
		await expect(tool.execute("call", { live: "X = 1", wait: 1 })).rejects.toThrow(/live_eval\(\)/);
	}, 30_000);

	it("rejects live control mixed with a run, and stop with no run", async () => {
		const tool = new PythonEvalTool(makeSession("/tmp", "control-mix"));
		await expect(tool.execute("call", { set: { A: 1 }, code: "print(1)" })).rejects.toThrow(/cannot also/);
		await expect(tool.execute("call", { stop: true })).rejects.toThrow(/No `python_eval` run/);
	});

	it("returns control from a long run, then sets and stops it", async () => {
		using tempDir = TempDir.createSync("@python-eval-bg-");
		const manager = new AsyncJobManager({});
		const session: ToolSession = {
			...makeSession(tempDir.path(), `python-eval-bg-${crypto.randomUUID()}`),
			asyncJobManager: manager,
			getAgentId: () => "python-eval-test",
		};
		const tool = new PythonEvalTool(session);

		const started = await tool.execute("call", {
			code: [
				"import time",
				"STEP = 'a'",
				"results = []",
				"for _ in range(150):",
				"    live_eval()",
				"    results.append(STEP)",
				"    time.sleep(0.1)",
				"print('done', len(results))",
			].join("\n"),
			title: "long run",
		});
		expect(started.details?.async?.state).toBe("running");
		expect(started.details?.async?.jobId).toBeDefined();
		expect(resultText(started)).toContain("Backgrounded as job");

		await expect(tool.execute("call", { code: "print(1)" })).rejects.toThrow(/still live.*STEP/s);
		await expect(tool.execute("call", { reset: true })).rejects.toThrow(/still live/);

		// The agent's code string runs inside the live loop and its output comes back.
		const expression = await tool.execute("call", { live: "STEP" });
		expect(resultText(expression)).toContain("'a'");

		const printed = await tool.execute("call", { live: "print('now', STEP)" });
		expect(resultText(printed)).toContain("now a");

		const edited = await tool.execute("call", { live: "STEP = 'b'" });
		expect(resultText(edited)).toContain("(no output)");

		const failed = await tool.execute("call", { live: "1/0" });
		expect(resultText(failed)).toContain("ZeroDivisionError");

		await new Promise(resolve => setTimeout(resolve, 300));
		const read = await tool.execute("call", { get: ["STEP", "results"] });
		expect(resultText(read)).toContain('"STEP": "b"');
		expect(resultText(read)).toContain('"b"');

		const stopped = await tool.execute("call", { stop: true });
		expect(resultText(stopped)).toContain("stopped");
		expect(resultText(stopped)).toContain("console keeps:");
		expect(resultText(stopped)).toContain("STEP");

		// The kernel is free again and every variable survived: no reset needed.
		const after = await tool.execute("call", { code: "print('alive', STEP)" });
		expect(resultText(after)).toContain("alive b");
	}, 60_000);

	it("shares its kernel with eval", async () => {
		using tempDir = TempDir.createSync("@python-eval-shared-");
		const file = path.join(tempDir.path(), "crawler.py");
		await Bun.write(file, CRAWLER_V1);
		const sessionId = `python-eval-shared-${crypto.randomUUID()}`;
		const tool = new PythonEvalTool(makeSession(tempDir.path(), sessionId));

		const loaded = await tool.execute("call", { file, load: true });
		expect(loaded.isError).toBeFalsy();

		const kernelSessionId = namespaceSessionId(sessionId);
		const fromEval = await executePython("print('eval sees', pages)", {
			cwd: tempDir.path(),
			sessionId: kernelSessionId,
		});
		expect(fromEval.exitCode).toBe(0);
		expect(fromEval.output).toContain("eval sees ['p1', 'p2']");

		const evalDefined = await executePython("marker = 41", { cwd: tempDir.path(), sessionId: kernelSessionId });
		expect(evalDefined.exitCode).toBe(0);

		const fromTool = await tool.execute("call", { code: "print('tool sees', marker + 1)" });
		expect(resultText(fromTool)).toContain("tool sees 42");
	}, 60_000);
});
