/**
 * Line scanners that give the chunker two things per line: a masked copy with
 * comments and string bodies blanked, and (for brace languages) the brace depth
 * at line start. Masking is what makes declaration matching safe — a `function`
 * keyword inside a string or comment must not open a chunk.
 */
import type { LanguageSpec } from "./languages";

/** One scanned source line. */
export interface ScanLine {
	/** Original text. */
	text: string;
	/** Same length as `text`, with comment/string bytes replaced by spaces. */
	masked: string;
	/** Leading whitespace width (tabs count as four columns). */
	indent: number;
	/** Brace depth before this line (0 for indent/end-keyword families). */
	startDepth: number;
	/** Brace depth after this line. */
	endDepth: number;
}

type Mode = "code" | "line" | "block" | "single" | "double" | "template";

interface Frame {
	/** Brace depth within this code frame. */
	depth: number;
	/** True for the `{ … }` portion of a template literal's `${…}`. */
	templateExpr: boolean;
}

function indentWidth(line: string): number {
	let width = 0;
	for (const char of line) {
		if (char === " ") width++;
		else if (char === "\t") width += 4;
		else break;
	}
	return width;
}

/** Scan a brace-delimited language, tracking `${…}` inside template literals. */
export function scanBrace(lines: readonly string[], spec: LanguageSpec): ScanLine[] {
	const frames: Frame[] = [{ depth: 0, templateExpr: false }];
	let mode: Mode = "code";
	let quote = "";
	const out: ScanLine[] = [];

	for (const text of lines) {
		const startDepth = frames[0].depth;
		let masked = "";
		for (let i = 0; i < text.length; i++) {
			const char = text[i];
			const next = text[i + 1];

			if (mode === "line") {
				masked += " ";
				continue;
			}
			if (mode === "block") {
				masked += " ";
				if (char === "*" && next === "/") {
					mode = "code";
					masked += " ";
					i++;
				}
				continue;
			}
			if (mode === "single" || mode === "double") {
				masked += " ";
				if (char === "\\") {
					masked += " ";
					i++;
				} else if (char === quote) {
					mode = "code";
				}
				continue;
			}
			if (mode === "template") {
				masked += " ";
				if (char === "\\") {
					masked += " ";
					i++;
				} else if (char === "`") {
					mode = "code";
				} else if (char === "$" && next === "{") {
					masked += " ";
					i++;
					frames.push({ depth: 0, templateExpr: true });
					mode = "code";
				}
				continue;
			}

			if (char === "/" && next === "/") {
				masked += "  ";
				i++;
				mode = "line";
				continue;
			}
			if (char === "/" && next === "*") {
				masked += "  ";
				i++;
				mode = "block";
				continue;
			}
			if (char === "'") {
				// Rust lifetimes (`'a`) are not string delimiters.
				if (spec.id === "rust" && /[A-Za-z_]/.test(next ?? "") && text[i + 2] !== "'") {
					masked += " ";
					continue;
				}
				mode = "single";
				quote = "'";
				masked += " ";
				continue;
			}
			if (char === '"') {
				mode = "double";
				quote = '"';
				masked += " ";
				continue;
			}
			if (char === "`") {
				mode = "template";
				masked += " ";
				continue;
			}
			if (char === "{") {
				frames[frames.length - 1].depth++;
				masked += "{";
				continue;
			}
			if (char === "}") {
				const top = frames[frames.length - 1];
				if (top.depth === 0 && top.templateExpr && frames.length > 1) {
					frames.pop();
					mode = "template";
					masked += " ";
					continue;
				}
				top.depth = Math.max(0, top.depth - 1);
				masked += "}";
				continue;
			}
			masked += char;
		}
		if (mode === "line") mode = "code";
		out.push({ text, masked, indent: indentWidth(text), startDepth, endDepth: frames[0].depth });
	}
	return out;
}

/**
 * Scan an indentation- or end-keyword-delimited language. Block depth is not
 * modeled: chunk boundaries come from top-level declaration lines only, so
 * masking is the whole job here.
 */
export function scanIndentLike(lines: readonly string[], spec: LanguageSpec): ScanLine[] {
	const lineComments = spec.lineComments.length > 0 ? spec.lineComments : ["#"];
	let triple: string | null = null;
	const out: ScanLine[] = [];

	for (const text of lines) {
		let masked = "";
		for (let i = 0; i < text.length; i++) {
			const char = text[i];
			const rest = text.slice(i);

			if (triple) {
				if (rest.startsWith(triple)) {
					masked += "   ";
					i += 2;
					triple = null;
				} else {
					masked += " ";
				}
				continue;
			}

			const comment = lineComments.find(marker => rest.startsWith(marker));
			if (comment) {
				masked += " ".repeat(text.length - i);
				break;
			}
			if (rest.startsWith('"""') || rest.startsWith("'''")) {
				triple = rest.slice(0, 3);
				masked += "   ";
				i += 2;
				continue;
			}
			if (char === '"' || char === "'") {
				const quote = char;
				masked += " ";
				i++;
				while (i < text.length) {
					masked += " ";
					if (text[i] === "\\") {
						masked += " ";
						i += 2;
						continue;
					}
					if (text[i] === quote) {
						i++;
						break;
					}
					i++;
				}
				i--;
				continue;
			}
			masked += char;
		}
		out.push({ text, masked, indent: indentWidth(text), startDepth: 0, endDepth: 0 });
	}
	return out;
}

/** Scan lines with the family-appropriate scanner. */
export function scanLines(lines: readonly string[], spec: LanguageSpec): ScanLine[] {
	return spec.family === "brace" ? scanBrace(lines, spec) : scanIndentLike(lines, spec);
}
