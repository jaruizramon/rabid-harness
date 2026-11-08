/**
 * Protocol handler for `rag://` — the local code index.
 *
 * URLs:
 * - `rag://find/<query>`     ranked spans for a natural-language or symbol query
 * - `rag://symbol/<name>`    exact/prefix symbol lookup
 * - `rag://chunk/<id>`       one span body (re-verified against the file first)
 * - `rag://outline/<path>`   file symbols in source order
 * - `rag://stats`            index counters
 *
 * One index is opened per real working directory and shared for the process
 * lifetime. The first read may build the index; later reads reuse it.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CodeIndex } from "../codeindex";
import type { SearchHit } from "../codeindex/types";
import ragDoc from "../prompts/internal-urls/rag.md" with { type: "text" };
import type { InternalResource, InternalUrl, ProtocolHandler, ResolveContext, SchemeHost, SchemeSpec } from "./types";

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;

const indices = new Map<string, Promise<CodeIndex>>();

type IndexOpener = (cwd: string) => Promise<CodeIndex>;

const USAGE = [
	"rag:// — local code index",
	"  read rag://find/<query>      ranked code spans",
	"  read rag://symbol/<name>     exact or prefix symbol lookup",
	"  read rag://chunk/<id>        one span body",
	"  read rag://outline/<path>    file symbols",
	"  read rag://stats             index counters",
].join("\n");

async function openIndex(cwd: string): Promise<CodeIndex> {
	const root = await fs.realpath(cwd).catch(() => path.resolve(cwd));
	let pending = indices.get(root);
	if (!pending) {
		pending = CodeIndex.open({ root });
		indices.set(root, pending);
		pending.catch(() => indices.delete(root));
	}
	return pending;
}

function decode(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

function limitFrom(url: InternalUrl): number {
	const raw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
	if (!Number.isFinite(raw)) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.max(1, raw));
}

function text(url: string, content: string): InternalResource {
	return {
		url,
		content,
		contentType: "text/plain",
		size: Buffer.byteLength(content, "utf-8"),
		immutable: false,
	};
}

function formatHits(heading: string, index: CodeIndex, hits: readonly SearchHit[]): string {
	if (hits.length === 0) return `${heading}\nNo hits. Try a symbol name, or read rag://stats to check the index.`;
	const stats = index.statsSnapshot;
	const lines = hits.map(
		(hit, position) =>
			`${position + 1}. ${hit.chunk.path}:${hit.chunk.startLine}-${hit.chunk.endLine}  ${hit.chunk.symbolPath ?? hit.chunk.symbol ?? hit.chunk.kind}  [${hit.chunk.kind}]  id=${hit.chunk.id}`,
	);
	return [
		`${heading} (${stats.chunks.toLocaleString()} chunks / ${stats.files.toLocaleString()} files)`,
		...lines,
		"",
		"read rag://chunk/<id> for a body",
	].join("\n");
}

export class RagProtocolHandler implements ProtocolHandler {
	readonly scheme = "rag";
	readonly spec: SchemeSpec = {
		backing: "virtual",
		selectors: "none",
		immutable: false,
	};
	readonly #open: IndexOpener;

	constructor(open: IndexOpener = openIndex) {
		this.#open = open;
	}

	/** Advertised only when `codeIndex.enabled` is on for the session. */
	promptDoc(host: SchemeHost): string | undefined {
		return host.codeIndexEnabled ? ragDoc.trim() : undefined;
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const cwd = context?.cwd;
		if (!cwd) throw new Error("rag:// requires a session working directory");
		if (context?.signal?.aborted) throw new Error("rag:// read aborted");

		const action = (url.rawHost || url.hostname || "").toLowerCase();
		const argument = decode((url.rawPathname ?? "").replace(/^\/+/, ""));
		const query = (url.searchParams.get("q") ?? argument).trim();
		if (!action) return text(url.href, USAGE);

		const index = await this.#open(cwd);
		if (action === "find" || action === "search") {
			if (!query) throw new Error("rag://find requires a query: read rag://find/<query>");
			const hits = await index.search(query, { limit: limitFrom(url) });
			return text(url.href, formatHits(`rag://find "${query}"`, index, hits));
		}
		if (action === "symbol") {
			if (!query) throw new Error("rag://symbol requires a name: read rag://symbol/<name>");
			const chunks = await index.findSymbol(query, limitFrom(url));
			const hits = chunks.map((chunk, position) => ({ chunk, score: chunks.length - position }));
			return text(url.href, formatHits(`rag://symbol "${query}"`, index, hits));
		}
		if (action === "chunk") {
			if (!query) throw new Error("rag://chunk requires an id: read rag://chunk/<id>");
			const chunk = await index.getChunk(query);
			if (!chunk) throw new Error(`No chunk with id "${query}". Re-run rag://find.`);
			const symbol = chunk.symbolPath ?? chunk.symbol ?? chunk.kind;
			return text(
				url.href,
				`# ${chunk.path}:${chunk.startLine}-${chunk.endLine}  ${symbol} [${chunk.kind}]\n\n${chunk.body}`,
			);
		}
		if (action === "outline") {
			if (!query) throw new Error("rag://outline requires a path: read rag://outline/<path>");
			const chunks = await index.outline(query);
			if (chunks.length === 0) throw new Error(`No indexed symbols in "${query}".`);
			const lines = chunks.map(
				chunk =>
					`${String(chunk.startLine).padStart(5)}-${String(chunk.endLine).padEnd(5)} ${chunk.kind.padEnd(10)} ${chunk.symbolPath ?? ""}`,
			);
			return text(url.href, [`${query} — ${chunks.length} symbols`, ...lines].join("\n"));
		}
		if (action === "stats") {
			const stats = await index.ensureFresh({ maxAgeMs: 10_000 });
			return text(
				url.href,
				[
					`rag://stats ${stats.root}`,
					`  ${stats.files.toLocaleString()} files / ${stats.chunks.toLocaleString()} chunks`,
					`  refreshed in ${stats.durationMs}ms (changed ${stats.indexed}, removed ${stats.removed})`,
					`  db ${stats.dbPath}`,
				].join("\n"),
			);
		}
		return text(url.href, USAGE);
	}
}
