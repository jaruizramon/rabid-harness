import { describe, expect, test } from "bun:test";
import { chunkSource } from "../../src/codeindex/chunker";
import { languageForPath } from "../../src/codeindex/languages";

function bodyOf(source: string, chunk: { startLine: number; endLine: number }): string {
	const lines = source.split("\n");
	return lines.slice(chunk.startLine - 1, chunk.endLine).join("\n");
}

describe("chunkSource", () => {
	test("splits a TypeScript file at top-level declarations", () => {
		const source = [
			'import type { Stats } from "node:fs";',
			"",
			"const DEFAULT_LIMIT = 8;",
			"",
			"export function parseToolArgs(input: string): string[] {",
			"\treturn input.split(/\\s+/);",
			"}",
			"",
			"export class ToolIndex {",
			"\tprivate readonly items = new Map<string, string>();",
			"",
			"\tadd(name: string): void {",
			"\t\tthis.items.set(name, name);",
			"\t}",
			"",
			"\tget(name: string): string | undefined {",
			"\t\treturn this.items.get(name);",
			"\t}",
			"}",
		].join("\n");

		const chunks = chunkSource("src/tools/index.ts", source);
		const parse = chunks.find(chunk => chunk.symbol === "parseToolArgs");
		const toolIndex = chunks.find(chunk => chunk.symbol === "ToolIndex");

		expect(parse?.kind).toBe("function");
		expect(parse?.startLine).toBe(5);
		expect(parse?.endLine).toBe(7);
		expect(toolIndex?.kind).toBe("class");
		expect(toolIndex?.body).toContain("add(name: string)");
		expect(toolIndex?.body).toContain("get(name: string)");
		for (const chunk of chunks) {
			expect(chunk.body).toBe(bodyOf(source, chunk));
		}
	});

	test("a template literal with braces does not break depth tracking", () => {
		const source = [
			"export function outer(): string {",
			// oxlint-disable-next-line eslint/no-template-curly-in-string -- fixture text
			"\tconst value = `${JSON.stringify({ a: 1 })}`;",
			"\treturn value;",
			"}",
			"",
			"export function inner(): number {",
			"\treturn 1;",
			"}",
		].join("\n");

		const chunks = chunkSource("src/example.ts", source);
		expect(chunks.map(chunk => chunk.symbol)).toEqual(["outer", "inner"]);
		expect(chunks[0].endLine).toBe(4);
	});

	test("splits an oversized class at its members", () => {
		const lines = ["export class Big {"];
		for (let index = 0; index < 40; index++) {
			lines.push(`\tmethod${index}(): number {`, `\t\treturn ${index};`, "\t}", "");
		}
		lines.push("}");
		const chunks = chunkSource("src/big.ts", lines.join("\n"), { maxLines: 30 });
		const methods = chunks.filter(chunk => chunk.kind === "method");
		expect(methods.length).toBe(40);
		expect(methods[0].symbolPath).toBe("Big.method0");
		expect(chunks[0].kind).toBe("class");
		expect(chunks[0].endLine).toBe(1);
	});

	test("Python functions split on top-level defs", () => {
		const source = [
			"import os",
			"",
			"def parse(value):",
			"    return value.strip()",
			"",
			"class ToolIndex:",
			"    def add(self, name):",
			"        self.name = name",
			"",
			"def trailing():",
			"    return 1",
		].join("\n");

		const chunks = chunkSource("src/example.py", source);
		expect(chunks.map(chunk => chunk.symbol).filter(Boolean)).toEqual(["parse", "ToolIndex", "trailing"]);
		expect(chunks.find(chunk => chunk.symbol === "parse")?.startLine).toBe(3);
	});

	test("supported languages without declarations fall back to overlapping windows", () => {
		const source = Array.from({ length: 130 }, (_, index) => `int value_${index + 1};`).join("\n");
		const chunks = chunkSource("src/example.c", source);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks.every(chunk => chunk.kind === "window")).toBe(true);
		for (const chunk of chunks) {
			expect(chunk.body).toBe(bodyOf(source, chunk));
		}
	});

	test("language detection covers the primary code extensions", () => {
		expect(languageForPath("a/b/c.ts")?.id).toBe("typescript");
		expect(languageForPath("a/b/c.rs")?.id).toBe("rust");
		expect(languageForPath("a/b/c.py")?.id).toBe("python");
		expect(languageForPath("a/b/c.go")?.id).toBe("go");
		expect(languageForPath("a/b/c.txt")).toBeUndefined();
	});
});
