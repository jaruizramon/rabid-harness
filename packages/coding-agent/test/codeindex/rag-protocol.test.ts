import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CodeIndex } from "../../src/codeindex/indexer";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { RagProtocolHandler } from "../../src/internal-urls/rag-protocol";

let root: string;
let dbPath: string;
let index: CodeIndex;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "rag-protocol-test-"));
	dbPath = path.join(root, ".index", "rag.sqlite");
	await Bun.write(
		path.join(root, "src", "tools.ts"),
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
	index = await CodeIndex.open({ root, dbPath });
});

afterEach(async () => {
	index.close();
	await fs.rm(root, { recursive: true, force: true });
});

function handler(): RagProtocolHandler {
	return new RagProtocolHandler(async () => index);
}

describe("RagProtocolHandler", () => {
	test("find returns compact hits and a chunk read returns the body", async () => {
		const found = await handler().resolve(parseInternalUrl("rag://find/parseToolArgs"), { cwd: root });
		expect(found.content).toContain("src/tools.ts:1-3");
		expect(found.content).toContain("parseToolArgs");
		const id = /id=([a-z0-9]+)/.exec(found.content)?.[1];
		expect(id).toBeDefined();

		const chunk = await handler().resolve(parseInternalUrl(`rag://chunk/${id}`), { cwd: root });
		expect(chunk.content).toContain("# src/tools.ts:1-3");
		expect(chunk.content).toContain("input.split");
	});

	test("symbol lookup is exact-first", async () => {
		const found = await handler().resolve(parseInternalUrl("rag://symbol/buildToolArgs"), { cwd: root });
		expect(found.content).toContain("buildToolArgs");
		expect(found.content).toContain("src/tools.ts:5-7");
	});

	test("outline lists file symbols in order", async () => {
		const outline = await handler().resolve(parseInternalUrl("rag://outline/src/tools.ts"), { cwd: root });
		expect(outline.content).toContain("parseToolArgs");
		expect(outline.content).toContain("buildToolArgs");
		expect(outline.content.indexOf("parseToolArgs")).toBeLessThan(outline.content.indexOf("buildToolArgs"));
	});

	test("a missing query surfaces an actionable error", async () => {
		await expect(handler().resolve(parseInternalUrl("rag://find"), { cwd: root })).rejects.toThrow(
			"rag://find requires a query",
		);
	});
});
