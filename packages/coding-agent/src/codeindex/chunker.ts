/**
 * Structural chunker.
 *
 * A file is cut at top-level declaration boundaries found on comment- and
 * string-masked lines. Oversized containers are split at their members; files
 * with no recognisable declarations fall back to overlapping line windows.
 * The chunk's line range is always a verbatim slice of the source, so a hit can
 * be re-read from disk and compared byte-for-byte.
 */
import { type Declaration, languageForPath, type LanguageSpec } from "./languages";
import { scanLines, type ScanLine } from "./scanner";
import type { CodeChunk } from "./types";

/** Chunking knobs, bounded to keep one hit small enough to be worth sending. */
export interface ChunkOptions {
	/** Split a chunk longer than this many lines. Default 160. */
	maxLines?: number;
	/** Merge a chunk shorter than this into its neighbor. Default 5. */
	minLines?: number;
	/** Window size for files without declarations. Default 60. */
	windowLines?: number;
	/** Window overlap. Default 12. */
	windowOverlap?: number;
}

const MAX_SIGNATURE_CHARS = 160;

const DEFAULTS: Required<ChunkOptions> = {
	maxLines: 160,
	minLines: 5,
	windowLines: 60,
	windowOverlap: 12,
};

/** Container kinds whose members become their own chunks when oversized. */
const CONTAINER_KINDS: Record<string, true> = {
	class: true,
	interface: true,
	impl: true,
	struct: true,
	trait: true,
	namespace: true,
	module: true,
	object: true,
	enum: true,
};

interface Boundary {
	/** 0-based index into the scanned lines. */
	line: number;
	declaration: Declaration;
}

/** Stable chunk id: path + start line + symbol path. */
export function chunkId(path: string, startLine: number, symbolPath: string | null): string {
	return Bun.hash(`${path}\u0000${startLine}\u0000${symbolPath ?? ""}`).toString(36);
}

function signatureOf(lines: readonly string[], startLine: number, endLine: number): string {
	for (let index = startLine - 1; index < endLine; index++) {
		const text = lines[index].trim();
		if (text) return text.replace(/\s*\{$/, "").slice(0, MAX_SIGNATURE_CHARS);
	}
	return "";
}

function makeChunk(
	path: string,
	lines: readonly string[],
	startLine: number,
	endLine: number,
	kind: string,
	symbol: string | null,
	symbolPath: string | null,
): CodeChunk {
	let lastLine = endLine;
	while (lastLine > startLine && lines[lastLine - 1].trim() === "") lastLine--;
	const body = lines.slice(startLine - 1, lastLine).join("\n");
	return {
		id: chunkId(path, startLine, symbolPath),
		path,
		startLine,
		endLine: lastLine,
		kind,
		symbol,
		symbolPath,
		signature: signatureOf(lines, startLine, lastLine),
		body,
		tokenCount: Math.max(1, Math.ceil(body.length / 4)),
	};
}

function collectBoundaries(scan: readonly ScanLine[], spec: LanguageSpec): Boundary[] {
	const boundaries: Boundary[] = [];
	for (let index = 0; index < scan.length; index++) {
		const line = scan[index];
		const atTop = spec.family === "brace" ? line.startDepth === 0 : line.indent === 0;
		if (!atTop) continue;
		const declaration = spec.declaration(line.masked, 0);
		if (declaration) boundaries.push({ line: index, declaration });
	}
	return boundaries;
}

function collectMembers(
	chunk: CodeChunk,
	scan: readonly ScanLine[],
	spec: LanguageSpec,
): Array<{ line: number; declaration: Declaration }> {
	const members: Array<{ line: number; declaration: Declaration }> = [];
	const depth = spec.family === "brace" ? 1 : 0;
	const baseIndent = scan[chunk.startLine - 1]?.indent ?? 0;
	for (let index = chunk.startLine; index < chunk.endLine; index++) {
		const line = scan[index];
		if (spec.family === "brace" ? line.startDepth !== depth : line.indent <= baseIndent) continue;
		const declaration = spec.declaration(line.masked, depth);
		if (declaration) members.push({ line: index, declaration });
	}
	return members;
}

function splitAtGaps(
	chunk: CodeChunk,
	scan: readonly ScanLine[],
	lines: readonly string[],
	options: Required<ChunkOptions>,
): CodeChunk[] {
	const out: CodeChunk[] = [];
	let start = chunk.startLine;
	while (start <= chunk.endLine) {
		const remaining = chunk.endLine - start + 1;
		if (remaining <= options.maxLines) {
			out.push(makeChunk(chunk.path, lines, start, chunk.endLine, chunk.kind, chunk.symbol, chunk.symbolPath));
			break;
		}
		const hardEnd = Math.min(chunk.endLine, start + options.maxLines - 1);
		let cut = hardEnd;
		for (let line = hardEnd; line > start + Math.floor(options.maxLines / 2); line--) {
			if (!scan[line - 1]?.masked.trim()) {
				cut = line;
				break;
			}
		}
		out.push(makeChunk(chunk.path, lines, start, cut, chunk.kind, chunk.symbol, chunk.symbolPath));
		start = cut + 1;
	}
	return out;
}

function splitAtMembers(
	chunk: CodeChunk,
	members: ReadonlyArray<{ line: number; declaration: Declaration }>,
	scan: readonly ScanLine[],
	lines: readonly string[],
	options: Required<ChunkOptions>,
): CodeChunk[] {
	const out: CodeChunk[] = [];
	const firstMemberLine = members[0].line;
	if (firstMemberLine >= chunk.startLine) {
		out.push(
			makeChunk(chunk.path, lines, chunk.startLine, firstMemberLine, chunk.kind, chunk.symbol, chunk.symbolPath),
		);
	}
	for (let index = 0; index < members.length; index++) {
		const member = members[index];
		const startLine = member.line + 1;
		const endLine = index + 1 < members.length ? members[index + 1].line : chunk.endLine;
		const symbolPath = chunk.symbolPath ? `${chunk.symbolPath}.${member.declaration.name}` : member.declaration.name;
		const piece = makeChunk(
			chunk.path,
			lines,
			startLine,
			endLine,
			member.declaration.kind,
			member.declaration.name,
			symbolPath,
		);
		if (endLine - startLine + 1 > options.maxLines) {
			out.push(...splitAtGaps(piece, scan, lines, options));
			continue;
		}
		out.push(piece);
	}
	return out;
}

const CONTAINER_SPLIT_LINES = 60;

function splitOversized(
	chunk: CodeChunk,
	scan: readonly ScanLine[],
	lines: readonly string[],
	options: Required<ChunkOptions>,
): CodeChunk[] {
	const length = chunk.endLine - chunk.startLine + 1;
	const container = CONTAINER_KINDS[chunk.kind] === true;
	if (length <= options.maxLines && !(container && length > CONTAINER_SPLIT_LINES)) return [chunk];
	if (container) {
		const spec = languageForPath(chunk.path);
		if (spec) {
			const members = collectMembers(chunk, scan, spec);
			if (members.length >= 2) return splitAtMembers(chunk, members, scan, lines, options);
		}
	}
	return splitAtGaps(chunk, scan, lines, options);
}

function mergeTiny(chunks: CodeChunk[], lines: readonly string[], options: Required<ChunkOptions>): CodeChunk[] {
	if (chunks.length <= 1) return chunks;
	const out: CodeChunk[] = [];
	for (const chunk of chunks) {
		const previous = out[out.length - 1];
		const mergeable = chunk.kind === "preamble" || chunk.kind === "window";
		if (previous && mergeable && chunk.endLine - chunk.startLine + 1 < options.minLines) {
			out[out.length - 1] = makeChunk(
				chunk.path,
				lines,
				previous.startLine,
				chunk.endLine,
				previous.kind,
				previous.symbol,
				previous.symbolPath,
			);
			continue;
		}
		out.push(chunk);
	}
	const last = out[out.length - 1];
	const lastMergeable = last.kind === "preamble" || last.kind === "window";
	if (out.length > 1 && lastMergeable && last.endLine - last.startLine + 1 < options.minLines) {
		const previous = out[out.length - 2];
		out[out.length - 2] = makeChunk(
			last.path,
			lines,
			previous.startLine,
			last.endLine,
			previous.kind,
			previous.symbol,
			previous.symbolPath,
		);
		out.pop();
	}
	return out;
}

function windowChunks(path: string, lines: readonly string[], options: Required<ChunkOptions>): CodeChunk[] {
	const step = Math.max(1, options.windowLines - options.windowOverlap);
	const out: CodeChunk[] = [];
	for (let startLine = 1; startLine <= lines.length; startLine += step) {
		const endLine = Math.min(lines.length, startLine + options.windowLines - 1);
		out.push(makeChunk(path, lines, startLine, endLine, "window", null, null));
		if (endLine === lines.length) break;
	}
	return out;
}

/** Chunk one file. Returns [] for unsupported paths or empty content. */
export function chunkSource(path: string, content: string, options: ChunkOptions = {}): CodeChunk[] {
	const spec = languageForPath(path);
	if (!spec || content.length === 0) return [];
	const resolved: Required<ChunkOptions> = { ...DEFAULTS, ...options };
	const lines = content.split("\n");
	if (lines.length > 1 && lines[0].endsWith("\r")) {
		for (let index = 0; index < lines.length; index++) lines[index] = lines[index].replace(/\r$/, "");
	}
	const scan = scanLines(lines, spec);
	const boundaries = collectBoundaries(scan, spec);
	if (boundaries.length === 0) return windowChunks(path, lines, resolved);

	const chunks: CodeChunk[] = [];
	const firstBoundary = boundaries[0];
	if (firstBoundary.line > 0) {
		const preamble = makeChunk(path, lines, 1, firstBoundary.line, "preamble", null, null);
		if (preamble.body.trim()) chunks.push(preamble);
	}
	for (let index = 0; index < boundaries.length; index++) {
		const boundary = boundaries[index];
		const startLine = boundary.line + 1;
		const endLine = index + 1 < boundaries.length ? boundaries[index + 1].line : lines.length;
		const chunk = makeChunk(
			path,
			lines,
			startLine,
			endLine,
			boundary.declaration.kind,
			boundary.declaration.name,
			boundary.declaration.name,
		);
		chunks.push(...splitOversized(chunk, scan, lines, resolved));
	}
	return mergeTiny(chunks, lines, resolved);
}
