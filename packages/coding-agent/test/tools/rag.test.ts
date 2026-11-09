import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RagTool } from "@rabid/coding-agent/tools/rag";

const FAKE = `#!/bin/sh
case "$2" in
  search)
    cat <<'JSON'
{"query":"topic","collection":"auto","relaxed":"and","took_ms":2,"results":[
 {"id":11,"collection":"rust","source":"rust-crates","kind":"doc","title":"tokio 1.54.1","snip":"⟦tokio⟧ features rt-multi-thread macros","score":9.5},
 {"id":12,"collection":"ui","source":"ui-base","kind":"knowledge","title":"Forms","snip":"Label above the ⟦field⟧","score":7.1}
]}
JSON
    ;;
  get)
    cat <<'JSON'
{"id":11,"collection":"rust","source":"rust-crates","kind":"doc","title":"tokio 1.54.1","text":"Features list.","code":"tokio = { features = [\\"macros\\"] }","url":"crates/tokio.md","license":"public"}
JSON
    ;;
  stats)
    cat <<'JSON'
{"chunks":3229678,"collections":[{"collection":"ui","n":8},{"collection":"rust","n":87}]}
JSON
    ;;
  *) echo "unexpected $@" >&2; exit 1 ;;
esac
`;

let dir = "";
let tool: RagTool;
const original = { script: process.env.RABID_RAG_SCRIPT, python: process.env.RABID_RAG_PYTHON };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "rag-tool-"));
	const fake = join(dir, "fake-rag");
	writeFileSync(fake, FAKE);
	chmodSync(fake, 0o755);
	const script = join(dir, "rag.py");
	writeFileSync(script, "# placeholder; the fake python above answers\n");
	process.env.RABID_RAG_PYTHON = fake;
	process.env.RABID_RAG_SCRIPT = script;
	tool = new RagTool();
});

afterEach(() => {
	process.env.RABID_RAG_SCRIPT = original.script;
	process.env.RABID_RAG_PYTHON = original.python;
	rmSync(dir, { recursive: true, force: true });
});

describe("rag tool", () => {
	it("returns an index of which collections cover the topic", async () => {
		const result = await tool.execute("call", { query: "tokio runtime features" });
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("rag index:");
		expect(text).toContain("rust (1)");
		expect(text).toContain("ui (1)");
		expect(text).toContain("#11");
		expect(text).toContain("tokio 1.54.1");
		// highlight markers are stripped, the snippet stays one line
		expect(text).not.toContain("⟦");
		expect(result.details?.total).toBe(2);
		expect(result.details?.hits[0]?.id).toBe(11);
	});

	it("opens one chunk by id", async () => {
		const result = await tool.execute("call", { id: 11 });
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("rag chunk #11");
		expect(text).toContain("Features list.");
		expect(text).toContain("macros");
		expect(result.details?.mode).toBe("chunk");
	});

	it("lists collections when no query is given", async () => {
		const result = await tool.execute("call", {});
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("3229678 chunks");
		expect(text).toContain("ui: 8 chunks");
		expect(text).toContain("rust: 87 chunks");
		expect(result.details?.mode).toBe("collections");
	});

	it("names the missing index instead of failing silently", async () => {
		process.env.RABID_RAG_SCRIPT = join(dir, "absent.py");
		const result = await new RagTool().execute("call", { query: "rust" });
		expect(result.isError).toBe(true);
		expect((result.content[0] as { text: string }).text).toContain("no RAG index");
	});
});
