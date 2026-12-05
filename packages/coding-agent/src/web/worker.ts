/**
 * One `rabid --mode rpc-ui` child process owned by the web server.
 *
 * The worker is a transparent JSONL bridge: browser commands go to the child's
 * stdin untouched, child frames (after protocol-v2 chunk reassembly) are fanned
 * out to every attached socket. The child outlives any socket, so a phone that
 * backgrounds the tab does not interrupt the agent; a reconnecting client gets
 * {@link WebWorker.hello} (pending dialogs + recent notices) and re-reads state
 * with ordinary RPC commands.
 */
import { isRecord, ptree, readLines } from "@rabid/utils";
import { MAX_RPC_FRAME_BYTES, RpcFrameDecoder } from "../modes/rpc/rpc-frame";
import type { RpcAgentProcess } from "../modes/rpc/rpc-client";

/** Frame types worth replaying to a client that missed them while disconnected. */
const RECENT_TYPES = new Set(["notice", "command_output", "prompt_result", "irc_message", "session_settled"]);
const RECENT_LIMIT = 100;
/** Request ids with this prefix belong to the server; their responses never reach clients. */
const INTERNAL_PREFIX = "web:";

export interface WorkerSpec {
	cwd: string;
	/** Session file (or id) passed to `--resume`. */
	resume?: string;
	/** Continue the newest session of `cwd` (`--continue`). */
	continue?: boolean;
	model?: string;
	approvalMode?: "always-ask" | "write" | "yolo";
	/** Extra CLI args appended verbatim after the generated ones. */
	args?: string[];
}

export interface WorkerSummary {
	id: string;
	cwd: string;
	status: "starting" | "ready" | "exited";
	createdAt: number;
	lastActivity: number;
	streaming: boolean;
	title?: string;
	sessionFile?: string;
	sessionId?: string;
	model?: string;
	exitCode?: number;
	error?: string;
	clients: number;
}

export interface WorkerSink {
	/** Receives one already-serialized JSON frame. Return false when the sink is gone. */
	send(json: string, droppable: boolean): boolean;
}

/** Command that launches this same CLI in a child process. */
export function resolveCliCommand(): string[] {
	if (process.env.RABID_COMPILED === "true") return [process.execPath];
	const entry = Bun.main || process.argv[1];
	return [process.execPath, entry];
}

export class WebWorker {
	readonly id = crypto.randomUUID().slice(0, 8);
	readonly createdAt = Date.now();
	#status: WorkerSummary["status"] = "starting";
	#lastActivity = Date.now();
	#streaming = false;
	#title?: string;
	#sessionFile?: string;
	#sessionId?: string;
	#model?: string;
	#exitCode?: number;
	#error?: string;
	#child?: RpcAgentProcess;
	#sinks = new Set<WorkerSink>();
	#pendingUi = new Map<string, string>();
	#recent: Array<{ seq: number; json: string }> = [];
	#seq = 0;
	#reqId = 0;
	#internal = new Map<string, (frame: Record<string, unknown>) => void>();
	#stateTimer?: ReturnType<typeof setTimeout>;
	readonly ready: Promise<void>;

	constructor(
		readonly spec: WorkerSpec,
		private readonly onChange: () => void,
	) {
		this.ready = this.#start();
		// Startup failures are surfaced through summary().error; nobody awaits `ready`.
		this.ready.catch(() => {});
	}

	get status(): WorkerSummary["status"] {
		return this.#status;
	}

	summary(): WorkerSummary {
		return {
			id: this.id,
			cwd: this.spec.cwd,
			status: this.#status,
			createdAt: this.createdAt,
			lastActivity: this.#lastActivity,
			streaming: this.#streaming,
			title: this.#title,
			sessionFile: this.#sessionFile,
			sessionId: this.#sessionId,
			model: this.#model,
			exitCode: this.#exitCode,
			error: this.#error,
			clients: this.#sinks.size,
		};
	}

	/** First frame for a (re)connecting socket. */
	hello(since: number): string {
		return JSON.stringify({
			type: "web_hello",
			worker: this.summary(),
			seq: this.#seq,
			pendingUi: [...this.#pendingUi.values()].map(json => JSON.parse(json) as unknown),
			recent: this.#recent.filter(entry => entry.seq > since).map(entry => JSON.parse(entry.json) as unknown),
		});
	}

	attach(sink: WorkerSink): () => void {
		this.#sinks.add(sink);
		this.onChange();
		return () => {
			this.#sinks.delete(sink);
			this.onChange();
		};
	}

	/** Forward one client frame (a JSON object) to the agent. Returns an error string on rejection. */
	forward(raw: string): string | undefined {
		if (this.#status === "exited" || !this.#child) return "agent process has exited";
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return "frame is not valid JSON";
		}
		if (!isRecord(parsed) || typeof parsed.type !== "string") return "frame must be an object with a string `type`";
		if (typeof parsed.id === "string" && parsed.id.startsWith(INTERNAL_PREFIX)) return "reserved request id";
		// Re-serialize: guarantees a single physical line whatever whitespace the client sent.
		const line = `${JSON.stringify(parsed)}\n`;
		if (Buffer.byteLength(line) > MAX_RPC_FRAME_BYTES)
			return `frame exceeds the ${MAX_RPC_FRAME_BYTES}-byte RPC limit (downscale attachments)`;
		if (parsed.type === "extension_ui_response" && typeof parsed.id === "string") this.#pendingUi.delete(parsed.id);
		this.#lastActivity = Date.now();
		this.#child.stdin.write(line);
		return undefined;
	}

	async stop(): Promise<void> {
		clearTimeout(this.#stateTimer);
		const child = this.#child;
		if (!child || this.#status === "exited") return;
		try {
			child.kill(undefined, 1500);
		} catch {
			// already gone
		}
		await child.exited.then(
			() => {},
			() => {},
		);
	}

	async #start(): Promise<void> {
		const { spec } = this;
		const args = ["--mode", "rpc-ui"];
		if (spec.resume) args.push("--resume", spec.resume);
		else if (spec.continue) args.push("--continue");
		if (spec.model) args.push("--model", spec.model);
		if (spec.approvalMode) args.push("--approval-mode", spec.approvalMode);
		if (spec.args) args.push(...spec.args);

		const child = ptree.spawn([...resolveCliCommand(), ...args], {
			cwd: spec.cwd,
			env: { ...Bun.env },
			stdin: "pipe",
		});
		this.#child = child;

		const { promise: ready, resolve: readyOk, reject: readyFail } = Promise.withResolvers<void>();
		let readySeen = false;
		const decoder = new RpcFrameDecoder();
		const text = new TextDecoder();

		void (async () => {
			try {
				for await (const bytes of readLines(child.stdout)) {
					const line = text.decode(bytes);
					if (!line.trim()) continue;
					let parsed: unknown;
					try {
						parsed = JSON.parse(line);
					} catch {
						continue;
					}
					if (!readySeen && isRecord(parsed) && parsed.type === "ready") {
						readySeen = true;
						readyOk();
						continue;
					}
					const frame = decoder.push(parsed);
					if (!frame) continue;
					// Chunked frames were rebuilt from parts; plain frames keep their original text.
					this.#onFrame(frame as Record<string, unknown>, frame === parsed ? line : JSON.stringify(frame));
				}
			} catch (error) {
				this.#error = error instanceof Error ? error.message : String(error);
			}
		})();

		void child.exited.then(
			code => this.#onExit(code, readySeen, readyFail),
			() => this.#onExit(-1, readySeen, readyFail),
		);

		const timeout = setTimeout(() => {
			if (!readySeen) readyFail(new Error(`agent did not become ready within 60s. stderr: ${child.peekStderr()}`));
		}, 60_000);

		try {
			await ready;
			const negotiated = await this.request({ type: "negotiate_protocol", protocolVersion: 2 });
			if (!negotiated.success) throw new Error(`protocol negotiation failed: ${String(negotiated.error)}`);
			this.#status = "ready";
			await this.refreshState();
			this.onChange();
		} catch (error) {
			this.#error = error instanceof Error ? error.message : String(error);
			this.#status = "exited";
			this.onChange();
			void this.stop();
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	}

	#onExit(code: number, readySeen: boolean, readyFail: (error: Error) => void): void {
		if (this.#status === "exited") return;
		const stderr = this.#child?.peekStderr().trim();
		this.#status = "exited";
		this.#streaming = false;
		this.#exitCode = code;
		if (code !== 0 && stderr) this.#error = stderr.slice(-2000);
		if (!readySeen) readyFail(new Error(this.#error ?? `agent exited with code ${code}`));
		for (const resolve of this.#internal.values()) resolve({ success: false, error: "agent exited" });
		this.#internal.clear();
		this.#pendingUi.clear();
		this.#broadcast(JSON.stringify({ type: "web_exit", code, error: this.#error }), false);
		this.onChange();
	}

	/** Server-originated RPC call; the response is consumed here and never forwarded. */
	request(command: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
		const id = `${INTERNAL_PREFIX}${++this.#reqId}`;
		const child = this.#child;
		if (!child) return Promise.resolve({ success: false, error: "not started" });
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		const timer = setTimeout(() => {
			this.#internal.delete(id);
			resolve({ success: false, error: `${String(command.type)} timed out` });
		}, timeoutMs);
		this.#internal.set(id, frame => {
			clearTimeout(timer);
			resolve(frame);
		});
		child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		return promise;
	}

	/** Pull title / model / session identity from `get_state` for the worker list. */
	async refreshState(): Promise<void> {
		if (this.#status !== "ready") return;
		const response = await this.request({ type: "get_state" });
		const data = response.data;
		if (!response.success || !isRecord(data)) return;
		this.#streaming = data.isStreaming === true;
		this.#title = typeof data.sessionName === "string" ? data.sessionName : undefined;
		this.#sessionFile = typeof data.sessionFile === "string" ? data.sessionFile : undefined;
		this.#sessionId = typeof data.sessionId === "string" ? data.sessionId : undefined;
		const model = data.model;
		this.#model = isRecord(model) && typeof model.id === "string" ? model.id : undefined;
		this.onChange();
	}

	#scheduleStateRefresh(): void {
		clearTimeout(this.#stateTimer);
		this.#stateTimer = setTimeout(() => void this.refreshState(), 400);
	}

	#onFrame(frame: Record<string, unknown>, json: string): void {
		const type = frame.type;
		if (type === "response" && typeof frame.id === "string" && frame.id.startsWith(INTERNAL_PREFIX)) {
			const waiter = this.#internal.get(frame.id);
			this.#internal.delete(frame.id);
			waiter?.(frame);
			return;
		}
		this.#lastActivity = Date.now();
		switch (type) {
			case "agent_start":
				this.#streaming = true;
				this.onChange();
				break;
			case "agent_end":
			case "session_info_update":
			case "model_changed":
			case "config_update":
				if (type === "agent_end") this.#streaming = false;
				this.#scheduleStateRefresh();
				break;
			case "extension_ui_request": {
				const id = frame.id;
				if (typeof id === "string") {
					const method = frame.method;
					if (method === "cancel" && typeof frame.targetId === "string") this.#pendingUi.delete(frame.targetId);
					else if (
						method === "select" ||
						method === "confirm" ||
						method === "input" ||
						method === "editor" ||
						method === "ask"
					)
						this.#pendingUi.set(id, json);
				}
				break;
			}
			default:
		}
		let wire = json;
		if (typeof type === "string" && RECENT_TYPES.has(type)) {
			const seq = ++this.#seq;
			wire = `{"s":${seq},"f":${json}}`;
			this.#recent.push({ seq, json });
			if (this.#recent.length > RECENT_LIMIT) this.#recent.shift();
		}
		this.#broadcast(
			wire,
			type === "message_update" || type === "tool_execution_update" || type === "tool_stream_update",
		);
	}

	#broadcast(json: string, droppable: boolean): void {
		for (const sink of this.#sinks) {
			if (!sink.send(json, droppable)) this.#sinks.delete(sink);
		}
	}
}

/** Owns every worker; fires `onChange` whenever the visible worker list may have changed. */
export class WorkerRegistry {
	#workers = new Map<string, WebWorker>();
	#listeners = new Set<() => void>();

	list(): WorkerSummary[] {
		return [...this.#workers.values()]
			.map(worker => worker.summary())
			.sort((a, b) => b.lastActivity - a.lastActivity);
	}

	get(id: string): WebWorker | undefined {
		return this.#workers.get(id);
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async create(spec: WorkerSpec): Promise<WebWorker> {
		const worker = new WebWorker(spec, () => {
			for (const listener of this.#listeners) listener();
		});
		this.#workers.set(worker.id, worker);
		try {
			await worker.ready;
		} catch (error) {
			this.#workers.delete(worker.id);
			throw error;
		}
		// A resumed session supersedes the dead process that used to own it.
		const file = worker.summary().sessionFile;
		if (file) {
			for (const [id, other] of this.#workers) {
				if (id !== worker.id && other.status === "exited" && other.summary().sessionFile === file)
					this.#workers.delete(id);
			}
		}
		return worker;
	}

	async remove(id: string): Promise<boolean> {
		const worker = this.#workers.get(id);
		if (!worker) return false;
		this.#workers.delete(id);
		await worker.stop();
		for (const listener of this.#listeners) listener();
		return true;
	}

	async stopAll(): Promise<void> {
		const all = [...this.#workers.values()];
		this.#workers.clear();
		await Promise.all(all.map(worker => worker.stop()));
	}
}
