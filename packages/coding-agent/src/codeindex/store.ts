/**
 * SQLite store for the code index.
 *
 * `chunks` holds the verbatim span and its symbol metadata; `chunk_fts` is an
 * external-content FTS5 index kept in sync by triggers. Search is BM25 plus
 * deterministic symbol/path boosts — no embeddings in v1, so a query is a
 * single local SQLite read.
 */
import { Database } from "bun:sqlite";
import type { CodeChunk, FileRecord, SearchHit, SearchOptions } from "./types";

interface ChunkRow {
	id: string;
	path: string;
	start_line: number;
	end_line: number;
	kind: string;
	symbol: string | null;
	symbol_path: string | null;
	signature: string;
	body: string;
	token_count: number;
}

interface ChunkRowWithRank extends ChunkRow {
	rank: number;
}

interface FileRow {
	path: string;
	lang: string;
	size: number;
	mtime_ms: number;
	content_hash: string;
	chunk_count: number;
	indexed_at: number;
}

const CHUNK_COLUMNS = "id, path, start_line, end_line, kind, symbol, symbol_path, signature, body, token_count";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS files (
	path TEXT PRIMARY KEY,
	lang TEXT NOT NULL,
	size INTEGER NOT NULL,
	mtime_ms INTEGER NOT NULL,
	content_hash TEXT NOT NULL,
	chunk_count INTEGER NOT NULL,
	indexed_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS chunks (
	id TEXT PRIMARY KEY,
	path TEXT NOT NULL,
	start_line INTEGER NOT NULL,
	end_line INTEGER NOT NULL,
	kind TEXT NOT NULL,
	symbol TEXT,
	symbol_path TEXT,
	signature TEXT NOT NULL,
	body TEXT NOT NULL,
	token_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS chunks_path_idx ON chunks(path);
CREATE INDEX IF NOT EXISTS chunks_symbol_idx ON chunks(symbol);

CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
	symbol_path,
	signature,
	body,
	content='chunks',
	content_rowid='rowid',
	tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
	INSERT INTO chunk_fts(rowid, symbol_path, signature, body)
	VALUES (new.rowid, new.symbol_path, new.signature, new.body);
END;

CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
	INSERT INTO chunk_fts(chunk_fts, rowid, symbol_path, signature, body)
	VALUES ('delete', old.rowid, old.symbol_path, old.signature, old.body);
END;

CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
	INSERT INTO chunk_fts(chunk_fts, rowid, symbol_path, signature, body)
	VALUES ('delete', old.rowid, old.symbol_path, old.signature, old.body);
	INSERT INTO chunk_fts(rowid, symbol_path, signature, body)
	VALUES (new.rowid, new.symbol_path, new.signature, new.body);
END;
`;

const STOPWORDS: Record<string, true> = {
	a: true,
	an: true,
	and: true,
	are: true,
	as: true,
	at: true,
	be: true,
	by: true,
	do: true,
	does: true,
	for: true,
	from: true,
	how: true,
	in: true,
	is: true,
	it: true,
	of: true,
	on: true,
	or: true,
	that: true,
	the: true,
	this: true,
	to: true,
	what: true,
	when: true,
	where: true,
	which: true,
	why: true,
	with: true,
};

function tokenizeQuery(query: string): string[] {
	const tokens: string[] = [];
	const add = (raw: string): void => {
		const token = raw.toLowerCase();
		if (token.length >= 2 && !(token in STOPWORDS) && !tokens.includes(token)) tokens.push(token);
	};
	for (const word of query.match(/[A-Za-z0-9_$]+/g) ?? []) {
		// Keep the whole identifier first: `fromTools` must match the exact FTS
		// token, while `tools`/`from` also drive the broader pass.
		add(word);
		for (const part of word.split(/_+/)) {
			for (const piece of part.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/\s+/)) add(piece);
		}
	}
	return tokens;
}

function rowToChunk(row: ChunkRow): CodeChunk {
	return {
		id: row.id,
		path: row.path,
		startLine: row.start_line,
		endLine: row.end_line,
		kind: row.kind,
		symbol: row.symbol,
		symbolPath: row.symbol_path,
		signature: row.signature,
		body: row.body,
		tokenCount: row.token_count,
	};
}

/** One open index database. */
export class CodeIndexStore {
	readonly #db: Database;
	readonly #path: string;

	constructor(dbPath: string) {
		this.#path = dbPath;
		this.#db = new Database(dbPath, { create: true });
		this.#db.exec("PRAGMA journal_mode = WAL");
		this.#db.exec("PRAGMA synchronous = NORMAL");
		this.#db.exec("PRAGMA busy_timeout = 5000");
		this.#db.exec(SCHEMA);
	}

	get path(): string {
		return this.#path;
	}

	close(): void {
		this.#db.close();
	}

	getRoot(): string | undefined {
		return this.getMeta("root");
	}

	getMeta(key: string): string | undefined {
		const row = this.#db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
		return row?.value;
	}

	setMeta(key: string, value: string): void {
		this.#db
			.query("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
			.run(key, value);
	}

	getFile(path: string): FileRecord | undefined {
		const row = this.#db
			.query("SELECT path, lang, size, mtime_ms, content_hash, chunk_count, indexed_at FROM files WHERE path = ?")
			.get(path) as FileRow | null;
		if (!row) return undefined;
		return {
			path: row.path,
			lang: row.lang,
			size: row.size,
			mtimeMs: row.mtime_ms,
			contentHash: row.content_hash,
			chunkCount: row.chunk_count,
			indexedAt: row.indexed_at,
		};
	}

	setRoot(root: string): void {
		this.setMeta("root", root);
	}

	/** Drop every indexed row (root changed or the caller asked for a rebuild). */
	reset(): void {
		this.#db.exec("DELETE FROM chunks");
		this.#db.exec("DELETE FROM files");
		this.#db.exec("DELETE FROM meta");
	}

	listFiles(): Map<string, FileRecord> {
		const rows = this.#db
			.query("SELECT path, lang, size, mtime_ms, content_hash, chunk_count, indexed_at FROM files")
			.all() as FileRow[];
		const files = new Map<string, FileRecord>();
		for (const row of rows) {
			files.set(row.path, {
				path: row.path,
				lang: row.lang,
				size: row.size,
				mtimeMs: row.mtime_ms,
				contentHash: row.content_hash,
				chunkCount: row.chunk_count,
				indexedAt: row.indexed_at,
			});
		}
		return files;
	}

	upsertFile(record: FileRecord, chunks: readonly CodeChunk[]): void {
		const write = this.#db.transaction((file: FileRecord, rows: readonly CodeChunk[]) => {
			this.#db.query("DELETE FROM chunks WHERE path = ?").run(file.path);
			const insert = this.#db.query(`INSERT INTO chunks (${CHUNK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
			for (const chunk of rows) {
				insert.run(
					chunk.id,
					chunk.path,
					chunk.startLine,
					chunk.endLine,
					chunk.kind,
					chunk.symbol,
					chunk.symbolPath,
					chunk.signature,
					chunk.body,
					chunk.tokenCount,
				);
			}
			this.#db
				.query(
					`INSERT INTO files (path, lang, size, mtime_ms, content_hash, chunk_count, indexed_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(path) DO UPDATE SET
						lang = excluded.lang,
						size = excluded.size,
						mtime_ms = excluded.mtime_ms,
						content_hash = excluded.content_hash,
						chunk_count = excluded.chunk_count,
						indexed_at = excluded.indexed_at`,
				)
				.run(file.path, file.lang, file.size, file.mtimeMs, file.contentHash, file.chunkCount, file.indexedAt);
		});
		write(record, chunks);
	}

	deleteFile(path: string): void {
		this.#db.query("DELETE FROM chunks WHERE path = ?").run(path);
		this.#db.query("DELETE FROM files WHERE path = ?").run(path);
	}

	getChunk(id: string): CodeChunk | null {
		const row = this.#db.query(`SELECT ${CHUNK_COLUMNS} FROM chunks WHERE id = ?`).get(id) as ChunkRow | null;
		return row ? rowToChunk(row) : null;
	}

	outline(path: string): CodeChunk[] {
		const rows = this.#db
			.query(`SELECT ${CHUNK_COLUMNS} FROM chunks WHERE path = ? ORDER BY start_line ASC, end_line ASC`)
			.all(path) as ChunkRow[];
		return rows.map(rowToChunk);
	}

	/** Best-effort symbol lookup, independent of FTS tokenization. */
	findSymbol(name: string, limit: number): CodeChunk[] {
		const rows = this.#db
			.query(
				`SELECT ${CHUNK_COLUMNS} FROM chunks
				 WHERE lower(symbol) = lower(?)
				    OR lower(symbol_path) = lower(?)
				    OR lower(symbol_path) LIKE lower(?)
				 ORDER BY CASE WHEN lower(symbol) = lower(?) THEN 0 ELSE 1 END, length(symbol_path), start_line
				 LIMIT ?`,
			)
			.all(name, name, `%${name}%`, name, limit) as ChunkRow[];
		return rows.map(rowToChunk);
	}

	search(query: string, options: SearchOptions = {}): SearchHit[] {
		const limit = options.limit ?? 8;
		const tokens = tokenizeQuery(query);
		const candidates = new Map<string, { chunk: CodeChunk; score: number }>();
		const glob = options.pathGlob ? new Bun.Glob(options.pathGlob) : undefined;

		const collect = (chunk: CodeChunk, score: number): void => {
			if (glob && !glob.match(chunk.path)) return;
			const existing = candidates.get(chunk.id);
			if (!existing || score > existing.score) candidates.set(chunk.id, { chunk, score });
		};

		if (tokens.length > 0) {
			const match = tokens.map(token => `"${token.replaceAll('"', '""')}"*`).join(" OR ");
			const rows = this.#db
				.query(
					`SELECT ${CHUNK_COLUMNS.split(", ")
						.map(column => `c.${column}`)
						.join(", ")}, bm25(chunk_fts) AS rank
					 FROM chunk_fts JOIN chunks c ON c.rowid = chunk_fts.rowid
					 WHERE chunk_fts MATCH ?
					 ORDER BY rank
					 LIMIT 200`,
				)
				.all(match) as ChunkRowWithRank[];
			for (const row of rows) collect(rowToChunk(row), -row.rank);
		}

		const trimmed = query.trim();
		if (trimmed) {
			for (const chunk of this.findSymbol(trimmed, 20)) {
				const exact = chunk.symbol?.toLowerCase() === trimmed.toLowerCase();
				collect(chunk, exact ? 10 : 4);
			}
			const likeToken = tokens[0];
			if (likeToken) {
				const rows = this.#db
					.query(
						`SELECT ${CHUNK_COLUMNS} FROM chunks
						 WHERE lower(path) LIKE lower(?) OR lower(signature) LIKE lower(?)
						 LIMIT 40`,
					)
					.all(`%${likeToken}%`, `%${likeToken}%`) as ChunkRow[];
				for (const row of rows) collect(rowToChunk(row), 1);
			}
		}

		const hits: SearchHit[] = [];
		for (const { chunk, score } of candidates.values()) {
			let boosted = score;
			const lowerPath = chunk.path.toLowerCase();
			const lowerSignature = chunk.signature.toLowerCase();
			for (const token of tokens) {
				if (lowerPath.includes(token)) boosted += 1.5;
				if (lowerSignature.includes(token)) boosted += 1;
			}
			hits.push({ chunk, score: boosted });
		}
		hits.sort((a, b) => b.score - a.score || a.chunk.path.localeCompare(b.chunk.path));
		return hits.slice(0, limit);
	}

	stats(): { files: number; chunks: number } {
		const files = this.#db.query("SELECT count(*) AS n FROM files").get() as { n: number };
		const chunks = this.#db.query("SELECT count(*) AS n FROM chunks").get() as { n: number };
		return { files: files.n, chunks: chunks.n };
	}
}
