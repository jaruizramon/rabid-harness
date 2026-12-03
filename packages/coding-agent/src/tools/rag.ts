/**
 * `rag` — summon the local knowledge index as a map, before writing code.
 *
 * One call answers "what does the corpus know about this topic, and where": which
 * collections cover it, how many chunks each, and the ids and titles of the best hits
 * with a one-line snippet. The agent reads the index, then opens the one chunk it needs
 * with `id`, instead of guessing keywords and pasting a wall of text into context.
 *
 * The corpus and its CLI live outside this repo (`~/rag`, FTS5 index 3.2M chunks), so the
 * tool shells out to `rag.py` and names the missing path when the index is absent. It is
 * read-only and offline.
 */
import { homedir } from "node:os";

import { type } from "@rabid/schema";
import type { AgentTool, AgentToolResult } from "@rabid/agent-core";
import { prompt } from "@rabid/utils";

import ragDescription from "../prompts/tools/rag.md" with { type: "text" };

const MAX_LIMIT = 20;
const DEFAULT_LIMIT = 10;
const MAX_CHUNK_CHARS = 6_000;
const MAX_CODE_CHARS = 3_000;
const SNIPPET_CHARS = 140;

const ragSchema = type({
	"query?": type("string").describe('topic keywords, e.g. "tokio runtime features" or "sqlx sqlite pool"'),
	"collection?": type("string").describe(
		'restrict to one collection: ui, rust, blender, architecture, anatomy, spatial, gamedev, diagrams, oldweb, qa; default "auto"',
	),
	"source?": type("string").describe('restrict to one source, e.g. "rust-base", "rust-crates", "ui-base"'),
	"kind?": type("string").describe(
		"restrict to knowledge, doc, code or qa; omit on the first query (a layout question is knowledge, not code)",
	),
	"limit?": type("number").describe(`index entries to show, 1-${MAX_LIMIT} (default ${DEFAULT_LIMIT})`),
	"id?": type("number").describe("open the full chunk with this id (from a previous index)"),
});

type RagParams = typeof ragSchema.infer;

export interface RagHit {
	readonly id: number;
	readonly collection: string;
	readonly source: string;
	readonly kind: string;
	readonly title: string;
	readonly snippet: string;
	readonly score: number;
}

export interface RagToolDetails {
	readonly mode: "index" | "chunk" | "collections";
	readonly total: number;
	readonly collections: Readonly<Record<string, number>>;
	readonly hits: readonly RagHit[];
}

interface CliResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly code: number;
}

function scriptPath(): string {
	return process.env.RABID_RAG_SCRIPT ?? `${homedir()}/rag/index/rag.py`;
}

async function runCli(args: string[], signal?: AbortSignal): Promise<CliResult> {
	const script = scriptPath();
	if (!(await Bun.file(script).exists())) {
		throw new Error(
			`no RAG index at ${script}; build it with ~/rag/venv/bin/python ~/rag/index/build.py ` +
				"(or set RABID_RAG_SCRIPT to the rag.py path)",
		);
	}
	const argv = [
		process.env.RABID_RAG_PYTHON ?? "python3",
		script,
		...(process.env.RABID_RAG_DB === undefined ? [] : ["--db", process.env.RABID_RAG_DB]),
		...args,
	];
	const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const onAbort = () => proc.kill();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		return { stdout, stderr, code: await proc.exited };
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

function parseJson<T>(result: CliResult, what: string): T {
	if (result.code !== 0) {
		const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
		throw new Error(`${what} failed: ${detail}`);
	}
	try {
		return JSON.parse(result.stdout) as T;
	} catch {
		throw new Error(`${what} returned no JSON: ${result.stdout.slice(0, 200).trim()}`);
	}
}

/** FTS snippets carry ⟦highlight⟧ markers and newlines; the index needs one line. */
function plainSnippet(raw: string): string {
	const text = raw
		.replace(/[⟦⟧]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS - 1)}…` : text;
}

function collectionLine(counts: Readonly<Record<string, number>>): string {
	return Object.entries(counts)
		.sort((a, b) => b[1] - a[1])
		.map(([collection, count]) => `${collection} (${count})`)
		.join(", ");
}

export class RagTool implements AgentTool<typeof ragSchema, RagToolDetails> {
	readonly name = "rag";
	readonly approval = "read" as const;
	readonly label = "RAG";
	readonly summary = "Index the local knowledge base for a topic, then open the chunk you need";
	readonly description: string;
	readonly parameters = ragSchema;
	readonly strict = true;
	readonly concurrency = "shared";
	// The model must reach for this before writing unfamiliar code; a discoverable tool
	// stays out of sight exactly when it matters.
	readonly loadMode = "essential";

	constructor() {
		this.description = prompt.render(ragDescription);
	}

	async execute(
		_toolCallId: string,
		params: RagParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<RagToolDetails>> {
		try {
			if (params.id !== undefined) return await this.#open(params.id, signal);
			if (params.query === undefined || params.query.trim() === "") return await this.#collections(signal);
			return await this.#search(params, signal);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				content: [{ type: "text", text: `rag: ${message}` }],
				details: { mode: "index", total: 0, collections: {}, hits: [] },
				isError: true,
			};
		}
	}

	async #search(params: RagParams, signal?: AbortSignal): Promise<AgentToolResult<RagToolDetails>> {
		const collection = params.collection?.trim() || "auto";
		const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(params.limit ?? DEFAULT_LIMIT)));
		const args = ["search", collection, params.query!.trim(), "-k", String(limit), "--json"];
		if (params.source) args.push("--source", params.source.trim());
		if (params.kind) args.push("--kind", params.kind.trim());
		const result = parseJson<{
			results?: {
				id: number;
				collection: string;
				source: string;
				kind: string;
				title?: string;
				snip?: string;
				score?: number;
			}[];
			took_ms?: number;
			relaxed?: string | null;
		}>(await runCli(args, signal), "rag search");

		const hits: RagHit[] = (result.results ?? []).map(row => ({
			id: row.id,
			collection: row.collection,
			source: row.source,
			kind: row.kind,
			title: (row.title ?? "").slice(0, 120),
			snippet: plainSnippet(row.snip ?? ""),
			score: row.score ?? 0,
		}));
		const counts: Record<string, number> = {};
		for (const hit of hits) counts[hit.collection] = (counts[hit.collection] ?? 0) + 1;

		if (hits.length === 0) {
			return {
				content: [
					{
						type: "text",
						text:
							`rag: no chunk matches "${params.query!.trim()}"${params.collection ? ` in ${params.collection}` : ""}.\n` +
							"Try fewer, plainer keywords; drop collection/source; or call rag with no query to list collections.",
					},
				],
				details: { mode: "index", total: 0, collections: {}, hits: [] },
			};
		}

		const lines = [
			`rag index: "${params.query!.trim()}" · ${hits.length} hit${hits.length === 1 ? "" : "s"} · ` +
				`${collectionLine(counts)}${result.relaxed ? ` · relaxed ${result.relaxed}` : ""}`,
		];
		hits.forEach((hit, index) => {
			lines.push(
				`${index + 1}. #${hit.id} [${hit.collection}/${hit.source}/${hit.kind}] ${hit.title}` +
					(hit.snippet ? `\n   ${hit.snippet}` : ""),
			);
		});
		lines.push(
			`open a chunk: rag id=<n> · narrow: collection="..." or source="..." · ` + `no query lists every collection`,
		);

		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: { mode: "index", total: hits.length, collections: counts, hits },
		};
	}

	async #open(id: number, signal?: AbortSignal): Promise<AgentToolResult<RagToolDetails>> {
		const chunk = parseJson<{
			id?: number;
			collection?: string;
			source?: string;
			kind?: string;
			title?: string;
			text?: string;
			code?: string;
			url?: string;
			license?: string;
			meta?: string;
		}>(await runCli(["get", String(id)], signal), "rag get");
		if (chunk.id === undefined) throw new Error(`no chunk #${id}; take an id from a rag index call`);

		const header = `rag chunk #${chunk.id} [${chunk.collection}/${chunk.source}/${chunk.kind}] ${chunk.title ?? ""}`;
		const body = (chunk.text ?? "").trim().slice(0, MAX_CHUNK_CHARS);
		const code = (chunk.code ?? "").trim().slice(0, MAX_CODE_CHARS);
		const lines = [header];
		if (chunk.url || chunk.license) lines.push(`${chunk.url ?? ""}${chunk.license ? ` (${chunk.license})` : ""}`);
		if (body) lines.push("", body);
		if (code) lines.push("", "```", code, "```");
		if (!body && !code) lines.push("", "(this chunk has no text)");

		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: {
				mode: "chunk",
				total: 1,
				collections: { [chunk.collection ?? "unknown"]: 1 },
				hits: [
					{
						id: chunk.id,
						collection: chunk.collection ?? "",
						source: chunk.source ?? "",
						kind: chunk.kind ?? "",
						title: chunk.title ?? "",
						snippet: "",
						score: 0,
					},
				],
			},
		};
	}

	async #collections(signal?: AbortSignal): Promise<AgentToolResult<RagToolDetails>> {
		const stats = parseJson<{
			chunks?: number;
			collections?: { collection: string; n: number }[];
			sources?: { source: string; n: number }[];
		}>(await runCli(["stats"], signal), "rag stats");
		const collections = stats.collections ?? [];
		const counts: Record<string, number> = {};
		for (const row of collections) counts[row.collection] = row.n;
		const lines = [
			`rag: ${stats.chunks ?? 0} chunks across ${collections.length} collections`,
			...collections.map(row => `  ${row.collection}: ${row.n} chunks`),
			"",
			'call rag query="<topic keywords>" to see the index; collection="<name>" narrows it',
		];
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: { mode: "collections", total: stats.chunks ?? 0, collections: counts, hits: [] },
		};
	}
}
