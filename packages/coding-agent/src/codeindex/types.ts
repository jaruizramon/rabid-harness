/** A retrievable source span produced by the code chunker. */
export interface CodeChunk {
	/** Stable, URL-safe id derived from path + start line + symbol path. */
	id: string;
	/** Repository-relative path, forward slashes. */
	path: string;
	/** 1-based inclusive first line. */
	startLine: number;
	/** 1-based inclusive last line. */
	endLine: number;
	/** Structural kind: function, class, method, window, … */
	kind: string;
	/** Declared name (`parseToolArgs`), null for preamble/window chunks. */
	symbol: string | null;
	/** Dotted symbol path (`MCPManager.connect`), null when unnamed. */
	symbolPath: string | null;
	/** First non-empty declaration line, capped for prompt display. */
	signature: string;
	/** Full chunk text. */
	body: string;
	/** Approximate token count (chars / 4). */
	tokenCount: number;
}

/** Persisted per-file bookkeeping row. */
export interface FileRecord {
	path: string;
	lang: string;
	size: number;
	mtimeMs: number;
	contentHash: string;
	chunkCount: number;
	indexedAt: number;
}

/** One ranked search result. */
export interface SearchHit {
	chunk: CodeChunk;
	score: number;
}

/** Counters returned by an index refresh. */
export interface IndexStats {
	root: string;
	dbPath: string;
	files: number;
	chunks: number;
	/** Files read and re-chunked during this refresh. */
	indexed: number;
	/** Files whose stored metadata already matched. */
	unchanged: number;
	/** Files dropped because they disappeared from the walk. */
	removed: number;
	durationMs: number;
}

/** Options accepted by {@link import("./indexer").CodeIndex.open}. */
export interface CodeIndexOptions {
	/** Repository root to index. */
	root: string;
	/** Override the SQLite file location (defaults under the agent dir). */
	dbPath?: string;
	/** Maximum files to index. Default 20 000. */
	maxFiles?: number;
	/** Skip files larger than this many bytes. Default 512 KiB. */
	maxFileBytes?: number;
	/** Abort a long refresh. */
	signal?: AbortSignal;
}

/** Search options. */
export interface SearchOptions {
	limit?: number;
	/** Restrict hits with a Bun glob matched against the relative path. */
	pathGlob?: string;
}
