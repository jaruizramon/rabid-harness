/**
 * `python_eval` — run a Python file in the retained kernel, then steer it live.
 *
 * `eval` already keeps Python state, but a file-backed run has to be re-sent
 * after every fix: the whole file executes again, re-fetching pages, re-opening
 * sessions, re-spending minutes. This tool makes the *file* the unit of work,
 * and a long run returns control instead of blocking the turn.
 *
 * Three operations, in the order a crawl uses them:
 * - `file` / `load`: start the run (forced auto-background, so a long crawl
 *   returns a job id instead of pinning the agent for the whole crawl).
 * - `set` / `get`: write and read namespace globals while the run continues.
 *   These are kernel control frames, not cells, so they don't queue behind the
 *   running loop — the agent changes the string the loop reads, nothing else.
 * - `stop`: cancel the run without wiping the kernel.
 *
 * `names` still re-executes selected top-level blocks of an edited file, for
 * fixes that are code rather than a value. Execution, streaming, backgrounding,
 * and output artifacts are delegated to {@link EvalTool}; this is a workflow
 * face, not a second runtime.
 */
import { type } from "@rabid/schema";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@rabid/agent-core";
import type { EvalToolDetails } from "@rabid/tui/tools/eval";
import { ToolError } from "@rabid/tui/tools/tool-errors";
import { isRecord, prompt } from "@rabid/utils";

import pythonEvalDescription from "../prompts/tools/python-eval.md" with { type: "text" };
import type { ToolSession } from ".";
import { listPythonBindings, readPythonBindings, setPythonBindings } from "../eval/py/executor";
import { resolvePythonKernelIdentity } from "../eval/py";
import { EvalTool, type EvalToolParams } from "./eval";
import { resolveEvalBackends } from "./eval-backends";
import { resolveEvalScriptPath } from "../eval/input";
import { throwIfAborted } from "./tool-errors";

const MAX_GET_NAMES = 32;
const MAX_SET_KEYS = 32;
const MAX_CONTROL_PREVIEW_CHARS = 4_000;
const MAX_LIVE_OUTPUT_CHARS = 8_000;
/** Return control quickly: a crawl outlives this, a quick cell does not. */
const RUN_BACKGROUND_THRESHOLD_MS = 3_000;

export const pythonEvalSchema = type({
	"file?": type("string").describe("Python file to load or patch, relative to the session cwd or an internal URL"),
	"names?": type("string")
		.array()
		.atMostLength(64)
		.describe("Top-level blocks to re-execute; omit to re-execute only definitions changed since the last call"),
	"load?": type("boolean").describe("Execute the whole file first (top to bottom), including its __main__ guard"),
	"code?": type("string").describe(
		"Python typed into the persistent console (same interpreter and objects); returns when it finishes",
	),
	"live?": type("string").describe(
		"Python typed into a live run; the loop executes it at its next live_eval() and returns stdout, a trailing expression value, or the traceback",
	),
	"wait?": type("number").describe("Seconds to wait for the live run to apply `live` (default 30)"),
	"set?": type({ "[string]": "unknown" }).describe(
		'Namespace globals written while the run continues, e.g. {"PAGE": "https://…page2"}',
	),
	"get?": type("string")
		.array()
		.atMostLength(MAX_GET_NAMES)
		.describe("Namespace globals to read while the run continues"),
	"stop?": type("boolean").describe("Cancel the run started by this tool"),
	"reset?": type("boolean").describe("Restart the Python kernel before running (clears all state)"),
	"timeout?": type("number").describe("Cell deadline in seconds; 0 disables it"),
	"title?": type("string").describe("Short transcript label"),
});
export type PythonEvalParams = typeof pythonEvalSchema.infer;

/**
 * Build the single Python cell that performs the file step. The `%patch` call
 * goes through `__omp_magic` directly — the same entry point the runner's magic
 * transformer emits — so no source-level rewriting is involved and the JSON
 * literal cannot break out of the generated statement. Arguments are quoted for
 * the kernel's `shlex.split` (single quotes, `'\''` for embedded quotes).
 */
export function composePythonEvalCell(params: {
	file?: string;
	names?: readonly string[];
	load?: boolean;
	code?: string;
}): string {
	const lines: string[] = [];
	if (params.file !== undefined) {
		const quoted = [params.file, ...(params.names ?? [])].map(value => `'${value.replace(/'/g, `'\\''`)}'`);
		lines.push(
			params.load === true
				? `await __omp_magic_async("load", ${JSON.stringify(quoted[0])})`
				: `print(__omp_magic("patch", ${JSON.stringify(quoted.join(" "))}))`,
		);
	}
	if (params.code !== undefined && params.code !== "") lines.push(params.code);
	return lines.join("\n");
}

function validateParams(params: PythonEvalParams): void {
	const file = params.file?.trim();
	const names = params.names ?? [];
	const control = [
		params.set !== undefined,
		params.get !== undefined,
		params.live !== undefined,
		params.stop === true,
	].filter(Boolean).length;
	if (control > 1) {
		throw new ToolError("Use one live-control operation per call: `set`, `get`, or `stop`.");
	}
	if (control === 1) {
		if (file || names.length > 0 || params.load === true || params.code?.trim() || params.reset === true) {
			throw new ToolError(
				"Live-control calls (`set`/`get`/`stop`) cannot also load, patch, reset, or run code; the run is already in flight.",
			);
		}
		if (params.live !== undefined && params.wait !== undefined && (params.wait < 1 || params.wait > 300)) {
			throw new ToolError("`wait` is seconds in 1..300.");
		}
		if (params.set !== undefined && Object.keys(params.set).length > MAX_SET_KEYS) {
			throw new ToolError(`\`set\` accepts at most ${MAX_SET_KEYS} bindings per call.`);
		}
		return;
	}
	if (!file && names.length > 0) {
		throw new ToolError("`names` requires `file`: it selects top-level blocks of a Python file.");
	}
	if (!file && params.load === true) {
		throw new ToolError("`load` requires `file`.");
	}
	if (file && params.load === true && names.length > 0) {
		throw new ToolError("Use either `load: true` (whole file) or `names` (selected blocks), not both.");
	}
	if (!file && !params.code?.trim() && params.reset !== true) {
		throw new ToolError("Provide `file` (run or patch), `code` (run a cell), or `set`/`get`/`stop` for a live run.");
	}
}

function trimLiveOutput(text: string): string {
	if (text.length <= MAX_LIVE_OUTPUT_CHARS) return text;
	const half = MAX_LIVE_OUTPUT_CHARS / 2;
	return `${text.slice(0, half)}\n[…${text.length - MAX_LIVE_OUTPUT_CHARS}ch elided…]\n${text.slice(-half)}`;
}

function formatNames(names: readonly string[]): string {
	if (names.length === 0) return "(none yet)";
	return names.length > 12 ? `${names.slice(0, 12).join(", ")}, …` : names.join(", ");
}

function renderBindings(values: Record<string, unknown>, missing: string[]): string {
	const text = JSON.stringify(values, null, 2) ?? "{}";
	const body =
		text.length > MAX_CONTROL_PREVIEW_CHARS
			? `${text.slice(0, MAX_CONTROL_PREVIEW_CHARS)}\n[…${text.length - MAX_CONTROL_PREVIEW_CHARS}ch elided]`
			: text;
	return missing.length > 0 ? `${body}\nmissing: ${missing.join(", ")}` : body;
}

export class PythonEvalTool implements AgentTool<typeof pythonEvalSchema, EvalToolDetails | undefined> {
	readonly name = "python_eval";
	readonly label = "Python";
	readonly summary =
		"Run a Python file in the live kernel, steer it with live values, and re-execute one edited block";
	readonly description = prompt.render(pythonEvalDescription);
	readonly parameters = pythonEvalSchema;
	readonly strict = true;
	readonly concurrency = "exclusive";
	// Top-level: reaching for this instead of `bash python script.py` is the
	// whole point, and `tools.xdev` would otherwise hide it behind `write`.
	readonly loadMode = "essential";
	readonly intent = (args: Partial<PythonEvalParams>): string | undefined => {
		if (args.live !== undefined) return "python live";
		if (args.set !== undefined) return "python set";
		if (args.get !== undefined) return "python get";
		if (args.stop === true) return "python stop";
		const file = typeof args.file === "string" ? args.file.split(/[\\/]/).pop() : undefined;
		return file ? `python ${file}` : "python";
	};

	readonly #eval: EvalTool;
	readonly #session: ToolSession;
	/** Last backgrounded run, so `stop` does not need the agent to track job ids. */
	#lastJobId: string | undefined;

	constructor(session: ToolSession) {
		this.#session = session;
		// Long runs must not pin the turn: background after a short grace so the
		// agent can `set` the next page while the loop keeps going.
		this.#eval = new EvalTool(session, {
			autoBackground: { enabled: true, thresholdMs: RUN_BACKGROUND_THRESHOLD_MS },
		});
	}

	/** Python-only tool: absent when this session's eval backend disables it. */
	static createIf(session: ToolSession): PythonEvalTool | null {
		return resolveEvalBackends(session).python ? new PythonEvalTool(session) : null;
	}

	async execute(
		toolCallId: string,
		params: PythonEvalParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<EvalToolDetails | undefined>> {
		const validated = pythonEvalSchema(params);
		if (validated instanceof type.errors) {
			throw new ToolError(`Validation failed for tool "python_eval": ${validated.summary}`);
		}
		validateParams(validated);
		throwIfAborted(signal);

		const identity = resolvePythonKernelIdentity(this.#session);

		if (validated.stop === true) {
			const jobId = this.#lastJobId;
			if (!jobId) throw new ToolError("No `python_eval` run recorded in this session to stop.");
			const cancelled = this.#session.asyncJobManager?.cancel(jobId) ?? false;
			this.#lastJobId = undefined;
			const kept = await listPythonBindings(identity, 2_000).catch(() => []);
			const state = `console keeps: ${formatNames(kept)}. Continue from those objects with \`code\`; do not re-create them.`;
			return {
				content: [
					{
						type: "text",
						text: cancelled ? `stopped ${jobId}; ${state}` : `${jobId} is not running; ${state}`,
					},
				],
				details: undefined,
			};
		}

		// `stop` already returned above; only set/get remain as control calls.
		if (validated.live !== undefined) {
			const requestId = crypto.randomUUID();
			await setPythonBindings(identity, {
				__omp_live_request__: { id: requestId, code: validated.live },
			});
			const waitSeconds = Math.min(300, Math.max(1, validated.wait ?? 30));
			const deadlineMs = Date.now() + waitSeconds * 1000;
			let applied: Record<string, unknown> | undefined;
			while (Date.now() < deadlineMs) {
				throwIfAborted(signal);
				const { values } = await readPythonBindings(identity, ["__omp_live_result__"]);
				const candidate = values.__omp_live_result__;
				if (isRecord(candidate) && candidate.id === requestId) {
					applied = candidate;
					break;
				}
				await new Promise(resolve => setTimeout(resolve, 100));
			}
			if (!applied) {
				// Do not leave a late request to fire after the agent gave up.
				const pending = await readPythonBindings(identity, ["__omp_live_request__"]);
				const request = pending.values.__omp_live_request__;
				if (isRecord(request) && request.id === requestId) {
					await setPythonBindings(identity, { __omp_live_request__: null }).catch(() => undefined);
				}
				throw new ToolError(
					`The live run did not apply the code within ${waitSeconds}s. Is \`live_eval()\` called once per loop iteration?`,
				);
			}
			const output = typeof applied.output === "string" ? applied.output.trimEnd() : "";
			const error = typeof applied.error === "string" ? applied.error : "";
			const durationMs = typeof applied.durationMs === "number" ? applied.durationMs : undefined;
			const body = trimLiveOutput([output, error].filter(Boolean).join("\n")) || "(no output)";
			const note = durationMs === undefined ? "" : `\n\n[live run: ${durationMs} ms]`;
			return { content: [{ type: "text", text: body + note }], details: undefined };
		}

		// `stop` and `live` already returned above; only set/get remain as control calls.
		const isControl = validated.set !== undefined || validated.get !== undefined;
		if (!isControl && this.#lastJobId) {
			// The exact failure this tool exists to stop: the agent queues another
			// cell (or resets) behind a live run instead of steering it.
			const running = this.#session.asyncJobManager?.getJob(this.#lastJobId);
			if (running?.status === "running") {
				const kept = await listPythonBindings(identity, 2_000).catch(() => []);
				throw new ToolError(
					`A run is still live (${this.#lastJobId}); console keeps: ${formatNames(kept)}. ` +
						"Type into it with `live` (the running cell must call `live_eval()`), or `stop` and continue from those objects — do not re-create them.",
				);
			}
		}

		if (validated.set !== undefined || validated.get !== undefined) {
			const identity = resolvePythonKernelIdentity(this.#session);
			if (validated.set !== undefined) {
				const { applied, ignored } = await setPythonBindings(identity, validated.set);
				const bound = applied.length > 0 ? `bound ${applied.join(", ")}` : "bound nothing";
				return {
					content: [
						{
							type: "text",
							text: ignored.length > 0 ? `${bound}; ignored ${ignored.join(", ")}` : bound,
						},
					],
					details: undefined,
				};
			}
			const { values, missing } = await readPythonBindings(identity, validated.get ?? []);
			return { content: [{ type: "text", text: renderBindings(values, missing) }], details: undefined };
		}

		// Resolve host-side so path aliases and internal URLs work and a missing
		// file fails before a kernel round trip. The kernel re-reads the file, so
		// edits made after this resolution are still picked up.
		const file = validated.file?.trim()
			? await resolveEvalScriptPath(validated.file.trim(), this.#session)
			: undefined;

		const cell: EvalToolParams = {
			language: "py",
			code: composePythonEvalCell({ ...validated, file }),
			...(validated.title === undefined ? {} : { title: validated.title }),
			...(validated.timeout === undefined ? {} : { timeout: validated.timeout }),
			...(validated.reset === true ? { reset: true } : {}),
		};
		const result = await this.#eval.execute(toolCallId, cell, signal, onUpdate, ctx);
		const jobId = result.details?.async?.jobId;
		if (typeof jobId === "string") this.#lastJobId = jobId;
		return result;
	}
}
