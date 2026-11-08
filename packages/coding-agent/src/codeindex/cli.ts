#!/usr/bin/env bun
/**
 * Standalone driver for the code index. Used to build/measure an index without
 * starting an agent session:
 *
 *   bun run src/codeindex/cli.ts index .
 *   bun run src/codeindex/cli.ts search "parse tool arguments"
 *   bun run src/codeindex/cli.ts outline src/tools/index.ts
 *   bun run src/codeindex/cli.ts stats
 */
import * as path from "node:path";
import { CodeIndex } from "./indexer";
import type { CodeChunk, IndexStats, SearchHit } from "./types";

interface ParsedArgs {
	command: string;
	positional: string[];
	flags: Map<string, string>;
}

const VALUE_FLAGS: Record<string, true> = { db: true, root: true, limit: true, glob: true };

function parseArgs(argv: string[]): ParsedArgs {
	const flags = new Map<string, string>();
	const positional: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (!arg.startsWith("--")) {
			positional.push(arg);
			continue;
		}
		const [name, inline] = arg.slice(2).split("=", 2);
		if (inline !== undefined) {
			flags.set(name, inline);
			continue;
		}
		if (name in VALUE_FLAGS && index + 1 < argv.length) {
			flags.set(name, argv[++index]);
			continue;
		}
		flags.set(name, "true");
	}
	return { command: positional.shift() ?? "stats", positional, flags };
}

function resolveRoot(args: ParsedArgs): string {
	const explicit = args.flags.get("root");
	if (explicit) return path.resolve(explicit);
	if (args.command === "index" || args.command === "stats") return path.resolve(args.positional[0] ?? process.cwd());
	return path.resolve(process.cwd());
}

function formatStats(stats: IndexStats): string {
	return [
		`indexed ${stats.files.toLocaleString()} files / ${stats.chunks.toLocaleString()} chunks in ${stats.durationMs}ms`,
		`  changed ${stats.indexed}, unchanged ${stats.unchanged}, removed ${stats.removed}`,
		`  root ${stats.root}`,
		`  db   ${stats.dbPath}`,
	].join("\n");
}

function formatHit(hit: SearchHit, index: number): string {
	const { chunk } = hit;
	const symbol = chunk.symbolPath ?? chunk.symbol ?? chunk.kind;
	return `${String(index).padStart(2)}. ${chunk.path}:${chunk.startLine}-${chunk.endLine}  ${symbol}  [${chunk.kind}]  score=${hit.score.toFixed(2)}  tokens=${chunk.tokenCount}  id=${chunk.id}`;
}

function formatOutline(chunks: readonly CodeChunk[]): string {
	return chunks
		.map(
			chunk =>
				`${String(chunk.startLine).padStart(5)}-${String(chunk.endLine).padEnd(5)} ${chunk.kind.padEnd(10)} ${chunk.symbolPath ?? ""}`,
		)
		.join("\n");
}

const json = (value: unknown): void => {
	console.log(JSON.stringify(value, null, 2));
};

const args = parseArgs(Bun.argv.slice(2));
const root = resolveRoot(args);
const dbPath = args.flags.get("db");
const limit = Number.parseInt(args.flags.get("limit") ?? "8", 10);

try {
	const index = await CodeIndex.open({ root, dbPath });
	try {
		if (args.command === "index") {
			const stats = await index.ensureFresh({ force: true });
			if (args.flags.has("json")) json(stats);
			else console.log(formatStats(stats));
		} else if (args.command === "search") {
			const query = args.positional.join(" ").trim();
			if (!query) throw new Error("search requires a query");
			const started = performance.now();
			const hits = await index.search(query, { limit, pathGlob: args.flags.get("glob") });
			const elapsed = (performance.now() - started).toFixed(1);
			if (args.flags.has("json")) {
				json({ query, elapsedMs: Number(elapsed), hits });
			} else {
				const tokens = hits.reduce((sum, hit) => sum + hit.chunk.tokenCount, 0);
				console.log(`"${query}" -> ${hits.length} hits in ${elapsed}ms (${tokens} tokens)`);
				console.log(hits.map(formatHit).join("\n"));
			}
		} else if (args.command === "outline") {
			const file = args.positional[0];
			if (!file) throw new Error("outline requires a file path");
			const chunks = await index.outline(file);
			if (args.flags.has("json")) json(chunks);
			else console.log(formatOutline(chunks));
		} else if (args.command === "stats") {
			const stats = await index.ensureFresh();
			if (args.flags.has("json")) json(stats);
			else console.log(formatStats(stats));
		} else {
			throw new Error(`Unknown command: ${args.command}`);
		}
	} finally {
		index.close();
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
