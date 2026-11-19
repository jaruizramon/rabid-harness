/**
 * In-memory prompt history: a bounded, FIFO ring buffer that provides a
 * drop-in replacement for {@link HistoryStorage} when `history.storageMode`
 * is `"ram"`.  No SQLite file is touched; prompts survive only for the
 * lifetime of the process (or until the user explicitly saves to disk).
 */

import type { HistoryEntry, HistoryFilter } from "./history-storage";

const DEFAULT_CAPACITY = 200;
const MAX_DISPLAY_LIMIT = 1000;

interface RamRow {
	id: number;
	prompt: string;
	created_at: number;
	cwd?: string;
	sessionId?: string;
	useCount: number;
}

/**
 * Normalize the same way the disk storage does so that ram/disk entries
 * compare identically (CRLF→LF, per-line trailing-space strip, outer trim).
 */
function normalizePrompt(prompt: string): string {
	return prompt
		.replace(/\r\n?/g, "\n")
		.replace(/[^\S\n]+\n/g, "\n")
		.trim();
}

/**
 * Lightweight fuzzy match: every token from `query` appears as a substring
 * in `prompt` (case-insensitive).  Adequate for a RAM buffer where the
 * entire dataset fits in a single array scan.
 */
function tokenSubstringMatch(query: string, prompt: string): boolean {
	const tokens = query
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(tok => tok.length > 0);
	if (tokens.length === 0) return false;
	const lower = prompt.toLowerCase();
	return tokens.every(tok => lower.includes(tok));
}

export class InMemoryHistoryStorage {
	#rows: RamRow[] = [];
	#nextId = 1;

	/**
	 * Maximum entries the ring buffer keeps.  When full the oldest entry is
	 * dropped to make room.
	 */
	readonly capacity: number;

	constructor(capacity: number = DEFAULT_CAPACITY) {
		this.capacity = Math.min(capacity, MAX_DISPLAY_LIMIT);
	}

	/** Add a prompt (idempotent on normalized text; bumps useCount). */
	async add(prompt: string, cwd?: string, sessionId?: string): Promise<void> {
		const trimmed = normalizePrompt(prompt);
		if (!trimmed) return;

		// Deduplicate on normalized prompt text; bump useCount for resubmissions.
		const existing = this.#rows.find(r => r.prompt === trimmed);
		if (existing) {
			existing.useCount++;
			existing.created_at = Math.floor(Date.now() / 1000);
			if (cwd) existing.cwd = cwd;
			if (sessionId) existing.sessionId = sessionId;
			// Move to front (most-recent-first).
			this.#rows.splice(this.#rows.indexOf(existing), 1);
			this.#rows.unshift(existing);
			return;
		}

		// Insert at front; trim if over capacity.
		this.#rows.unshift({
			id: this.#nextId++,
			prompt: trimmed,
			created_at: Math.floor(Date.now() / 1000),
			cwd,
			sessionId,
			useCount: 1,
		});
		if (this.#rows.length > this.capacity) {
			this.#rows.pop();
		}
	}

	/** Return recent entries (most recent first), bounded and filtered. */
	getRecent(limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = Math.max(0, Math.min(Math.floor(limit) || MAX_DISPLAY_LIMIT, MAX_DISPLAY_LIMIT));
		if (safeLimit === 0) return [];

		let filtered = this.#rows;
		if (filter.cwd) filtered = filtered.filter(r => r.cwd === filter.cwd);
		if (filter.sessionId) filtered = filtered.filter(r => r.sessionId === filter.sessionId);
		return filtered.slice(0, safeLimit).map(row => ({
			id: row.id,
			prompt: row.prompt,
			created_at: row.created_at,
			cwd: row.cwd,
			sessionId: row.sessionId,
			useCount: row.useCount,
		}));
	}

	/** Fuzzy-search entries whose tokens all appear as substrings in `prompt`. */
	search(query: string, limit: number, _filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = Math.max(0, Math.min(Math.floor(limit) || MAX_DISPLAY_LIMIT, MAX_DISPLAY_LIMIT));
		if (safeLimit === 0) return [];

		const matches = this.#rows.filter(r => tokenSubstringMatch(query, r.prompt));
		return matches.slice(0, safeLimit).map(row => ({
			id: row.id,
			prompt: row.prompt,
			created_at: row.created_at,
			cwd: row.cwd,
			sessionId: row.sessionId,
			useCount: row.useCount,
		}));
	}

	/** Session IDs whose stored prompts match `query`, de-duplicated. */
	matchingSessionIds(query: string, limit: number = 500): string[] {
		const seen = new Set<string>();
		const ids: string[] = [];
		for (const entry of this.search(query, limit)) {
			if (entry.sessionId && !seen.has(entry.sessionId)) {
				seen.add(entry.sessionId);
				ids.push(entry.sessionId);
			}
		}
		return ids;
	}

	/**
	 * Export all prompts for disk persistence.  Returns rows ordered by
	 * recency so the caller can batch-write to the disk store.
	 */
	exportRows(): RamRow[] {
		return [...this.#rows];
	}

	/** Whether the buffer holds any data (used to prompt the user on exit). */
	isEmpty(): boolean {
		return this.#rows.length === 0;
	}
}
