import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CodeIndex } from "../../src/codeindex/indexer";

let root: string;
let dbPath: string;
let index: CodeIndex | undefined;

async function write(relative: string, content: string): Promise<void> {
	const absolute = path.join(root, relative);
	await fs.mkdir(path.dirname(absolute), { recursive: true });
	await Bun.write(absolute, content);
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "codeindex-test-"));
	dbPath = path.join(root, ".index", "test.sqlite");
});

afterEach(async () => {
	index?.close();
	index = undefined;
	await fs.rm(root, { recursive: true, force: true });
});

describe("CodeIndex", () => {
	test("indexes files and answers symbol queries with exact spans", async () => {
		await write(
			"src/tools.ts",
			[
				"export function parseToolArgs(input: string): string[] {",
				"\treturn input.split(/\\s+/);",
				"}",
				"",
				"export function buildToolArgs(values: string[]): string {",
				"\treturn values.join(' ');",
				"}",
			].join("\n"),
		);
		await write("src/other.ts", "export const unrelated = 1;\n");

		index = await CodeIndex.open({ root, dbPath });
		const stats = await index.ensureFresh({ force: true });
		expect(stats.files).toBe(2);
		expect(stats.chunks).toBeGreaterThanOrEqual(3);

		const hits = await index.search("parseToolArgs", { limit: 3 });
		expect(hits.length).toBeGreaterThan(0);
		expect(hits[0].chunk.symbol).toBe("parseToolArgs");
		expect(hits[0].chunk.path).toBe("src/tools.ts");

		const chunk = await index.getChunk(hits[0].chunk.id);
		expect(chunk?.body).toContain("input.split");
		expect(chunk?.startLine).toBe(1);
		expect(chunk?.endLine).toBe(3);
	});

	test("re-indexes a file whose mtime changed and drops deleted files", async () => {
		await write("src/mutable.ts", "export function beforeChange(): number {\n\treturn 1;\n}\n");
		index = await CodeIndex.open({ root, dbPath });
		await index.ensureFresh({ force: true });

		const before = await index.search("beforeChange", { limit: 2 });
		expect(before[0]?.chunk.symbol).toBe("beforeChange");

		const absolute = path.join(root, "src/mutable.ts");
		await Bun.write(absolute, "export function afterChange(): number {\n\treturn 2;\n}\n");
		const future = new Date(Date.now() + 60_000);
		await fs.utimes(absolute, future, future);

		expect(await index.ensureFileFresh("src/mutable.ts")).toBe(true);
		const after = await index.search("afterChange", { limit: 2 });
		expect(after[0]?.chunk.symbol).toBe("afterChange");
		expect(await index.search("beforeChange", { limit: 2 })).toHaveLength(0);

		await fs.rm(absolute);
		const stats = await index.ensureFresh({ force: true });
		expect(stats.removed).toBe(1);
		expect(stats.files).toBe(0);
	});

	test("a chunk read refreshes its file before returning", async () => {
		await write("src/live.ts", "export function liveValue(): number {\n\treturn 1;\n}\n");
		index = await CodeIndex.open({ root, dbPath });
		await index.ensureFresh({ force: true });
		const [hit] = await index.search("liveValue", { limit: 1 });

		const absolute = path.join(root, "src/live.ts");
		await Bun.write(absolute, "export function liveValue(): number {\n\treturn 42;\n}\n");
		const future = new Date(Date.now() + 60_000);
		await fs.utimes(absolute, future, future);

		const chunk = await index.getChunk(hit.chunk.id);
		expect(chunk?.body).toContain("return 42");
		expect(chunk?.body).not.toContain("return 1;");
	});

	test("outline returns file symbols in source order", async () => {
		await write(
			"src/ordered.ts",
			[
				"export class Outer {",
				"\tfirst(): void {}",
				"\tsecond(): void {}",
				"}",
				"",
				"export function tail(): void {}",
			].join("\n"),
		);
		index = await CodeIndex.open({ root, dbPath });
		await index.ensureFresh({ force: true });

		const outline = await index.outline("src/ordered.ts");
		expect(outline.map(chunk => chunk.symbolPath)).toEqual(["Outer", "tail"]);
	});
});
