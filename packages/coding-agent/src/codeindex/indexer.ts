/**
 * Incremental index lifecycle.
 *
 * The walk and per-file chunking are local and bounded; a refresh compares
 * `(size, mtime)` from the native walker against the stored row and only reads
 * files that changed. Chunk reads re-stat their file first, so a stale hit is
 * impossible even when a write bypassed the index.
 */
import * as fs from "node:fs/promises";
import type { Stats } from "node:fs";
import * as path from "node:path";
import { FileType, invalidateFsScanCache, listWorkspace } from "@rabid/natives";
import { getAgentDir, isEnoent, logger } from "@rabid/utils";
import { chunkSource } from "./chunker";
import { languageForPath } from "./languages";
import { CodeIndexStore } from "./store";
import type { CodeChunk, CodeIndexOptions, IndexStats, SearchHit, SearchOptions } from "./types";

const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const WALK_TIMEOUT_MS = 30_000;
const FRESH_WINDOW_MS = 2_000;
/** Bump when chunking or schema changes in a way that invalidates stored rows. */
const INDEX_VERSION = 2;

/** `~/.rabid/codeindex/<hash-of-root>.sqlite`, keyed by the real path. */
export function defaultDbPath(root: string): string {
	const hash = Bun.SHA256.hash(root, "hex").slice(0, 16);
	return path.join(getAgentDir(), "codeindex", `${hash}.sqlite`);
}

/** Minified bundles produce one enormous line and no useful declarations. */
function looksMinified(content: string): boolean {
	let maxLine = 0;
	let from = 0;
	while (from < content.length && maxLine < 5_000) {
		const newline = content.indexOf("\n", from);
		const end = newline === -1 ? content.length : newline;
		maxLine = Math.max(maxLine, end - from);
		if (newline === -1) break;
		from = newline + 1;
	}
	return maxLine > 5_000;
}

/** One opened, incrementally maintained code index. */
export class CodeIndex {
	readonly root: string;
	readonly dbPath: string;
	readonly #store: CodeIndexStore;
	readonly #maxFiles: number;
	readonly #maxFileBytes: number;
	#lastRefreshAt = 0;
	#lastStats: IndexStats | undefined;
	#refreshPromise: Promise<IndexStats> | undefined;

	private constructor(root: string, dbPath: string, store: CodeIndexStore, options: CodeIndexOptions) {
		this.root = root;
		this.dbPath = dbPath;
		this.#store = store;
		this.#maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
		this.#maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
		this.#lastRefreshAt = Number(store.getMeta("last_refresh") ?? 0);
	}

	static async open(options: CodeIndexOptions): Promise<CodeIndex> {
		const root = await fs.realpath(options.root).catch(() => path.resolve(options.root));
		const dbPath = options.dbPath ?? defaultDbPath(root);
		await fs.mkdir(path.dirname(dbPath), { recursive: true });
		const store = new CodeIndexStore(dbPath);
		const version = String(INDEX_VERSION);
		if (store.getMeta("version") !== version || store.getRoot() !== root) {
			store.reset();
			store.setMeta("version", version);
			store.setRoot(root);
		}
		return new CodeIndex(root, dbPath, store, options);
	}

	close(): void {
		this.#store.close();
	}

	get statsSnapshot(): IndexStats {
		return (
			this.#lastStats ?? {
				root: this.root,
				dbPath: this.dbPath,
				...this.#store.stats(),
				indexed: 0,
				unchanged: 0,
				removed: 0,
				durationMs: 0,
			}
		);
	}

	/** Refresh the index, reusing a recent walk unless `force` is set. */
	async ensureFresh(options: { force?: boolean; maxAgeMs?: number } = {}): Promise<IndexStats> {
		if (this.#refreshPromise) {
			if (!options.force) return this.#refreshPromise;
			await this.#refreshPromise;
		}
		if (
			!options.force &&
			this.#lastStats &&
			Date.now() - this.#lastRefreshAt < (options.maxAgeMs ?? FRESH_WINDOW_MS)
		) {
			return this.#lastStats;
		}
		const refresh = this.#refresh();
		this.#refreshPromise = refresh;
		try {
			const stats = await refresh;
			this.#lastStats = stats;
			this.#lastRefreshAt = Date.now();
			this.#store.setMeta("last_refresh", String(this.#lastRefreshAt));
			return stats;
		} finally {
			this.#refreshPromise = undefined;
		}
	}

	async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
		await this.ensureFresh({ maxAgeMs: 10_000 });
		return this.#store.search(query, options);
	}

	async findSymbol(name: string, limit = 10): Promise<CodeChunk[]> {
		await this.ensureFresh({ maxAgeMs: 10_000 });
		return this.#store.findSymbol(name, limit);
	}

	/** A chunk body, re-indexed first when its file changed on disk. */
	async getChunk(id: string): Promise<CodeChunk | null> {
		const chunk = this.#store.getChunk(id);
		if (!chunk) return null;
		const changed = await this.ensureFileFresh(chunk.path);
		if (!changed) return chunk;
		const refreshed = this.#store.getChunk(id);
		if (refreshed) return refreshed;
		const outline = this.#store.outline(chunk.path);
		return outline.find(entry => entry.startLine <= chunk.startLine && entry.endLine >= chunk.startLine) ?? null;
	}

	async outline(filePath: string): Promise<CodeChunk[]> {
		const relative = this.#relative(filePath);
		await this.ensureFileFresh(relative);
		return this.#store.outline(relative);
	}

	/** Re-chunk one file when its stat no longer matches the stored row. */
	async ensureFileFresh(filePath: string): Promise<boolean> {
		const relative = this.#relative(filePath);
		let stat: Stats;
		try {
			stat = await fs.stat(path.join(this.root, relative));
		} catch (error) {
			if (isEnoent(error)) {
				this.#store.deleteFile(relative);
				return true;
			}
			throw error;
		}
		if (!stat.isFile() || stat.size > this.#maxFileBytes) {
			this.#store.deleteFile(relative);
			return true;
		}
		const previous = this.#store.getFile(relative);
		const mtimeMs = Math.floor(stat.mtimeMs);
		if (previous && previous.size === stat.size && previous.mtimeMs === mtimeMs) return false;
		await this.#indexFile(relative, stat.size, mtimeMs);
		return true;
	}

	#relative(filePath: string): string {
		const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(this.root, filePath);
		return path.relative(this.root, absolute).replaceAll("\\", "/");
	}

	async #indexFile(relative: string, size: number, mtimeMs: number): Promise<boolean> {
		const spec = languageForPath(relative);
		if (!spec) {
			this.#store.deleteFile(relative);
			return false;
		}
		const content = await Bun.file(path.join(this.root, relative))
			.text()
			.catch(() => null);
		if (content === null || content.includes("\0") || looksMinified(content)) {
			this.#store.deleteFile(relative);
			return false;
		}
		const chunks = chunkSource(relative, content);
		if (chunks.length === 0) {
			this.#store.deleteFile(relative);
			return false;
		}
		this.#store.upsertFile(
			{
				path: relative,
				lang: spec.id,
				size,
				mtimeMs,
				contentHash: Bun.SHA256.hash(content, "hex").slice(0, 32),
				chunkCount: chunks.length,
				indexedAt: Date.now(),
			},
			chunks,
		);
		return true;
	}

	async #refresh(): Promise<IndexStats> {
		const started = performance.now();
		invalidateFsScanCache(this.root);
		const walk = await listWorkspace({
			path: this.root,
			maxDepth: 32,
			hidden: false,
			gitignore: true,
			timeoutMs: WALK_TIMEOUT_MS,
		});
		const existing = this.#store.listFiles();
		const seen = new Set<string>();
		let indexed = 0;
		let unchanged = 0;
		let counted = 0;
		let complete = !walk.truncated;

		for (const entry of walk.entries) {
			if (entry.fileType !== FileType.File) continue;
			if (counted >= this.#maxFiles) {
				complete = false;
				break;
			}
			const relative = entry.path.replaceAll("\\", "/");
			if (!languageForPath(relative)) continue;
			const size = entry.size ?? 0;
			const mtimeMs = Math.floor(entry.mtime ?? 0);
			counted++;
			const previous = existing.get(relative);
			if (previous && previous.size === size && previous.mtimeMs === mtimeMs) {
				unchanged++;
				seen.add(relative);
				continue;
			}
			if (size > this.#maxFileBytes) continue;
			try {
				if (await this.#indexFile(relative, size, mtimeMs)) {
					indexed++;
					seen.add(relative);
				}
			} catch (error) {
				logger.warn("codeindex: file index failed", { path: relative, error: String(error) });
			}
		}

		let removed = 0;
		if (complete) {
			for (const relative of existing.keys()) {
				if (seen.has(relative)) continue;
				this.#store.deleteFile(relative);
				removed++;
			}
		}

		const counts = this.#store.stats();
		return {
			root: this.root,
			dbPath: this.dbPath,
			...counts,
			indexed,
			unchanged,
			removed,
			durationMs: Math.round(performance.now() - started),
		};
	}
}
