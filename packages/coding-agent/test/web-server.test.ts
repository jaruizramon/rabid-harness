import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Authenticator } from "../src/web/auth";
import { type RunningWebServer, startWebServer } from "../src/web/server";

const TOKEN = "test-token-0123456789abcdef";

describe("Authenticator", () => {
	it("accepts the token via bearer header and cookie, rejects others", () => {
		const auth = new Authenticator(TOKEN);
		const bearer = new Request("http://x/api", { headers: { authorization: `Bearer ${TOKEN}` } });
		expect(auth.isAuthorized(bearer)).toBe(true);
		const cookie = auth.setCookieHeader(false).split(";")[0]!;
		expect(auth.isAuthorized(new Request("http://x/api", { headers: { cookie } }))).toBe(true);
		expect(auth.isAuthorized(new Request("http://x/api", { headers: { authorization: "Bearer nope" } }))).toBe(false);
		expect(auth.isAuthorized(new Request("http://x/api"))).toBe(false);
		// The cookie is derived: the raw token is not a valid cookie value.
		expect(auth.isAuthorized(new Request("http://x/api", { headers: { cookie: `rabid_web=${TOKEN}` } }))).toBe(false);
	});

	it("locks an address out after repeated failures, even for the right token", () => {
		const auth = new Authenticator(TOKEN);
		for (let i = 0; i < 8; i++) expect(auth.checkToken("1.2.3.4", "wrong")).toBe(false);
		expect(auth.lockedFor("1.2.3.4")).toBeGreaterThan(0);
		expect(auth.checkToken("1.2.3.4", TOKEN)).toBe(false);
		expect(auth.checkToken("5.6.7.8", TOKEN)).toBe(true);
	});
});

describe("web server HTTP surface", () => {
	let server: RunningWebServer;
	let base: string;
	let dir: string;
	const authed = (init: RequestInit = {}): RequestInit => ({
		...init,
		headers: { authorization: `Bearer ${TOKEN}`, "x-rabid-web": "1", ...(init.headers as Record<string, string>) },
	});

	beforeAll(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "rabid-web-test-"));
		server = await startWebServer({ host: "127.0.0.1", port: 0, cwd: dir, token: TOKEN });
		base = `http://127.0.0.1:${server.port}`;
	});

	afterAll(async () => {
		await server.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("serves the client shell without credentials but protects /api and /ws", async () => {
		expect((await fetch(`${base}/`)).status).toBe(200);
		expect((await fetch(`${base}/api/info`)).status).toBe(401);
		expect((await fetch(`${base}/api/fs/list?path=${dir}`)).status).toBe(401);
		expect((await fetch(`${base}/ws/deadbeef`)).status).toBe(401);
	});

	it("pins the page to its own scripts so rendered model output cannot execute", async () => {
		const res = await fetch(`${base}/`);
		expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
	});

	it("exchanges a one-shot ?token= link for a cookie and strips it from the URL", async () => {
		const res = await fetch(`${base}/?token=${TOKEN}`, { redirect: "manual" });
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/");
		const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
		expect((await fetch(`${base}/api/info`, { headers: { cookie } })).status).toBe(200);
	});

	it("rejects state-changing requests that lack the CSRF header", async () => {
		const res = await fetch(`${base}/api/workers`, {
			method: "POST",
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		expect(res.status).toBe(400);
	});

	it("lists, reads and atomically writes files by absolute path only", async () => {
		expect((await fetch(`${base}/api/fs/list?path=relative/dir`, authed())).status).toBe(400);

		const target = path.join(dir, "note.txt");
		const put = await fetch(
			`${base}/api/fs/raw?path=${encodeURIComponent(target)}`,
			authed({ method: "PUT", body: "hi\n" }),
		);
		expect(put.status).toBe(200);
		expect(fs.readFileSync(target, "utf8")).toBe("hi\n");
		expect(fs.readdirSync(dir)).toEqual(["note.txt"]); // no leftover upload temp file

		const listing = await fetch(`${base}/api/fs/list?path=${encodeURIComponent(dir)}`, authed());
		// Shape owned by listDirectory in src/web/server.ts.
		const list = (await listing.json()) as { entries: { name: string }[] };
		expect(list.entries.map(e => e.name)).toEqual(["note.txt"]);

		const missingParent = path.join(dir, "no", "such", "file.txt");
		const bad = await fetch(
			`${base}/api/fs/raw?path=${encodeURIComponent(missingParent)}`,
			authed({ method: "PUT", body: "x" }),
		);
		expect(bad.status).toBe(400);
	});

	it("never serves user HTML inline as a document", async () => {
		const target = path.join(dir, "evil.html");
		fs.writeFileSync(target, "<script>fetch('/api/workers')</script>");
		const res = await fetch(`${base}/api/fs/raw?path=${encodeURIComponent(target)}`, authed());
		expect(res.headers.get("content-type")).toStartWith("text/plain");
		expect(res.headers.get("content-security-policy")).toContain("sandbox");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	});

	it("refuses a cross-origin websocket upgrade", async () => {
		const res = await fetch(
			`${base}/ws/deadbeef`,
			authed({ headers: { origin: "http://evil.example", upgrade: "websocket", connection: "Upgrade" } }),
		);
		expect(res.status).toBe(403);
	});
});
