/**
 * `rabid web`: an unsandboxed browser front end for the harness.
 *
 * One Bun HTTP server serves a static single-page client plus:
 *   - `/api/*`  JSON endpoints (workers, past sessions, file browser)
 *   - `/ws/:id` a WebSocket that is a transparent bridge to one `--mode rpc-ui` child
 *
 * Nothing here interprets agent semantics: the browser speaks the RPC protocol
 * documented in `docs/rpc.md` directly, so every command the TUI/RPC host can
 * issue is reachable from the page.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { VERSION } from "@rabid/utils/dirs";
import { resolveBundledHtmlAssetPath } from "../export/html";
import highlightJsPath from "../export/html/vendor/highlight.min.js" with { type: "file" };
import markedJsPath from "../export/html/vendor/marked.min.js" with { type: "file" };
import toolViewsJsPath from "../export/html/tool-views.generated.js" with { type: "file" };
import tiempoRomanPath from "./client/fonts/tiempo-text-roman.woff2" with { type: "file" };
import tiempoItalicPath from "./client/fonts/tiempo-text-italic.woff2" with { type: "file" };
import pxVgaPath from "./client/fonts/px-ibm-vga8.ttf" with { type: "file" };
import { webExportThemeVars } from "../export/html/web-palette";
import { SessionManager } from "../session/session-manager";
import { Authenticator, loadOrCreateToken } from "./auth";
import appCssPath from "./client/web-client.css" with { type: "file" };
import appJsPath from "./client/web-client.js" with { type: "file" };
import iconPath from "./client/web-icon.svg" with { type: "file" };
import indexHtmlPath from "./client/web-client.html" with { type: "file" };
import manifestPath from "./client/web-manifest.webmanifest" with { type: "file" };
import { type WebWorker, type WorkerSink, type WorkerSpec, WorkerRegistry } from "./worker";

export interface WebServerOptions {
	host: string;
	port: number;
	/** Working directory offered as the default for new sessions. */
	cwd: string;
	token?: string;
	tlsCert?: string;
	tlsKey?: string;
}

export interface RunningWebServer {
	url: string;
	port: number;
	token: string;
	tokenFile?: string;
	secure: boolean;
	stop(): Promise<void>;
}

interface SocketData {
	worker: WebWorker;
	since: number;
	detach?: () => void;
}

/** Sockets whose send buffer exceeds this drop streaming snapshots (the next one supersedes them). */
const WS_BACKPRESSURE_BYTES = 1 << 20;
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const MAX_TEXT_VIEW_BYTES = 2 * 1024 * 1024;
const CSRF_HEADER = "x-rabid-web";
/**
 * The page renders model output, so scripts are restricted to our own files: even a markdown
 * escaping bug cannot become script execution with the operator's cookie.
 */
const PAGE_CSP =
	"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; " +
	"font-src 'self'; media-src 'self' blob:; connect-src 'self' ws: wss:; manifest-src 'self'; base-uri 'none'; " +
	"form-action 'self'; frame-ancestors 'none'";

const localAsset = (value: string): string => resolveBundledHtmlAssetPath(value, import.meta.dir);

const STATIC_ASSETS: Record<string, { file: () => string; type: string }> = {
	"/": { file: () => localAsset(indexHtmlPath as unknown as string), type: "text/html; charset=utf-8" },
	"/app.js": { file: () => localAsset(appJsPath as unknown as string), type: "text/javascript; charset=utf-8" },
	"/app.css": { file: () => localAsset(appCssPath as unknown as string), type: "text/css; charset=utf-8" },
	"/icon.svg": { file: () => localAsset(iconPath as unknown as string), type: "image/svg+xml" },
	"/fonts/tiempos-text-roman.woff2": { file: () => localAsset(tiempoRomanPath as unknown as string), type: "font/woff2" },
	"/fonts/tiempos-text-italic.woff2": { file: () => localAsset(tiempoItalicPath as unknown as string), type: "font/woff2" },
	"/fonts/px-ibm-vga8.ttf": { file: () => localAsset(pxVgaPath as unknown as string), type: "font/ttf" },
	"/manifest.webmanifest": {
		file: () => localAsset(manifestPath as unknown as string),
		type: "application/manifest+json",
	},
	"/vendor/marked.js": {
		file: () => localAsset(markedJsPath as unknown as string),
		type: "text/javascript; charset=utf-8",
	},
	"/vendor/highlight.js": {
		file: () => localAsset(highlightJsPath as unknown as string),
		type: "text/javascript; charset=utf-8",
	},
	"/vendor/tool-views.js": {
		file: () => localAsset(toolViewsJsPath as unknown as string),
		type: "text/javascript; charset=utf-8",
	},
};

function paletteCss(): string {
	return `:root { color-scheme: dark; ${webExportThemeVars("dark")} }\n@media (prefers-color-scheme: light) { :root { color-scheme: light; ${webExportThemeVars("light")} } }\n:root[data-theme="dark"] { color-scheme: dark; ${webExportThemeVars("dark")} }\n:root[data-theme="light"] { color-scheme: light; ${webExportThemeVars("light")} }\n`;
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
	});
}

function fail(status: number, error: string): Response {
	return json({ error }, status);
}

function expandHome(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	return p;
}

/** Resolve a user-supplied absolute path; relative paths are rejected rather than guessed. */
function resolveUserPath(raw: string | null): string | undefined {
	if (!raw) return undefined;
	const expanded = expandHome(raw);
	return path.isAbsolute(expanded) ? path.resolve(expanded) : undefined;
}

/** Content types that may execute script in our origin are never served inline. */
const INLINE_SAFE = /^(image\/(png|jpe?g|gif|webp|avif|bmp)|application\/pdf|text\/plain|audio\/|video\/)/;

async function serveFile(file: string, download: boolean): Promise<Response> {
	const stat = await fs.promises.stat(file).catch(() => undefined);
	if (!stat?.isFile()) return fail(404, "not a file");
	const blob = Bun.file(file);
	const declared = blob.type.split(";")[0] ?? "";
	const inline =
		!download && (INLINE_SAFE.test(declared) || declared.startsWith("text/") || declared === "application/json");
	const type =
		inline && declared.startsWith("text/") ? "text/plain; charset=utf-8" : declared || "application/octet-stream";
	return new Response(blob, {
		headers: {
			"content-type": type,
			"content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
			"x-content-type-options": "nosniff",
			"content-security-policy":
				"sandbox; default-src 'none'; img-src data: 'self'; media-src 'self'; style-src 'unsafe-inline'",
			"cache-control": "no-store",
		},
	});
}

interface DirEntry {
	name: string;
	type: "dir" | "file" | "link" | "other";
	size: number;
	mtime: number;
}

async function listDirectory(dir: string): Promise<Response> {
	let names: fs.Dirent[];
	try {
		names = await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (error) {
		return fail(400, error instanceof Error ? error.message : String(error));
	}
	const entries = await Promise.all(
		names.map(async (dirent): Promise<DirEntry> => {
			const full = path.join(dir, dirent.name);
			const stat = await fs.promises.stat(full).catch(() => undefined);
			const type: DirEntry["type"] = stat?.isDirectory()
				? "dir"
				: stat?.isFile()
					? "file"
					: dirent.isSymbolicLink()
						? "link"
						: "other";
			return { name: dirent.name, type, size: stat?.size ?? 0, mtime: stat?.mtimeMs ?? 0 };
		}),
	);
	entries.sort((a, b) => (a.type === "dir" ? 0 : 1) - (b.type === "dir" ? 0 : 1) || a.name.localeCompare(b.name));
	const parent = path.dirname(dir);
	return json({ path: dir, parent: parent === dir ? null : parent, entries });
}

async function handleFs(request: Request, url: URL): Promise<Response> {
	const target = resolveUserPath(url.searchParams.get("path"));
	if (!target) return fail(400, "`path` must be absolute");
	const op = url.pathname.slice("/api/fs/".length);
	if (op === "list" && request.method === "GET") return listDirectory(target);
	if (op === "raw" && request.method === "GET") return serveFile(target, url.searchParams.get("download") === "1");
	if (op === "text" && request.method === "GET") {
		const stat = await fs.promises.stat(target).catch(() => undefined);
		if (!stat?.isFile()) return fail(404, "not a file");
		if (stat.size > MAX_TEXT_VIEW_BYTES) return fail(413, `file larger than ${MAX_TEXT_VIEW_BYTES} bytes`);
		const bytes = await Bun.file(target).bytes();
		if (bytes.includes(0)) return fail(415, "binary file");
		return json({ path: target, size: stat.size, mtime: stat.mtimeMs, text: new TextDecoder().decode(bytes) });
	}
	if (op === "raw" && request.method === "PUT") {
		const declared = Number(request.headers.get("content-length") ?? "0");
		if (declared > MAX_UPLOAD_BYTES) return fail(413, "upload too large");
		const parent = await fs.promises.stat(path.dirname(target)).catch(() => undefined);
		if (!parent?.isDirectory()) return fail(400, "parent directory does not exist");
		// Write beside the target and rename so an interrupted upload never truncates an existing file.
		const temp = `${target}.rabid-upload-${process.pid}`;
		try {
			await Bun.write(temp, request);
			await fs.promises.rename(temp, target);
		} catch (error) {
			await fs.promises.rm(temp, { force: true });
			return fail(500, error instanceof Error ? error.message : String(error));
		}
		return json({ path: target, size: (await fs.promises.stat(target)).size });
	}
	if (op === "mkdir" && request.method === "POST") {
		await fs.promises.mkdir(target, { recursive: true });
		return json({ path: target });
	}
	return fail(404, "unknown fs operation");
}

async function listSessions(url: URL): Promise<Response> {
	const cwd = resolveUserPath(url.searchParams.get("cwd"));
	const limit = Math.min(Number(url.searchParams.get("limit") ?? "200") || 200, 1000);
	const infos = cwd ? await SessionManager.list(cwd) : await SessionManager.listAll();
	const sessions = infos
		.slice()
		.sort((a, b) => b.modified.getTime() - a.modified.getTime())
		.slice(0, limit)
		.map(info => ({
			path: info.path,
			id: info.id,
			cwd: info.cwd,
			title: info.title,
			modified: info.modified.getTime(),
			created: info.created.getTime(),
			messageCount: info.messageCount,
			firstMessage: info.firstMessage.slice(0, 200),
			status: info.status,
			parent: info.parentSessionPath,
		}));
	return json({ sessions });
}

function parseWorkerSpec(body: unknown, defaultCwd: string): WorkerSpec | string {
	if (typeof body !== "object" || body === null) return "body must be an object";
	const input = body as Record<string, unknown>;
	const cwd = typeof input.cwd === "string" && input.cwd ? resolveUserPath(input.cwd) : defaultCwd;
	if (!cwd) return "`cwd` must be an absolute path";
	let isDir = false;
	try {
		isDir = fs.statSync(cwd).isDirectory();
	} catch {
		// reported below
	}
	if (!isDir) return `cwd is not a directory: ${cwd}`;
	const spec: WorkerSpec = { cwd };
	if (typeof input.resume === "string" && input.resume) spec.resume = input.resume;
	if (input.continue === true) spec.continue = true;
	if (typeof input.model === "string" && input.model) spec.model = input.model;
	if (input.approvalMode === "always-ask" || input.approvalMode === "write" || input.approvalMode === "yolo")
		spec.approvalMode = input.approvalMode;
	if (Array.isArray(input.args)) {
		if (!input.args.every((arg): arg is string => typeof arg === "string")) return "`args` must be strings";
		spec.args = input.args;
	}
	return spec;
}

function originMatchesHost(request: Request): boolean {
	const origin = request.headers.get("origin");
	if (!origin) return true;
	try {
		return new URL(origin).host === request.headers.get("host");
	} catch {
		return false;
	}
}

export async function startWebServer(options: WebServerOptions): Promise<RunningWebServer> {
	const { token, file: tokenFile } = loadOrCreateToken(options.token);
	const auth = new Authenticator(token);
	const registry = new WorkerRegistry();
	const secure = Boolean(options.tlsCert && options.tlsKey);
	const palette = paletteCss();

	const server = Bun.serve<SocketData>({
		hostname: options.host,
		port: options.port,
		idleTimeout: 0,
		tls: secure ? { cert: Bun.file(options.tlsCert!), key: Bun.file(options.tlsKey!) } : undefined,
		async fetch(request, srv) {
			const url = new URL(request.url);
			const ip = srv.requestIP(request)?.address ?? "unknown";

			if (url.pathname === "/palette.css") {
				return new Response(palette, {
					headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache" },
				});
			}

			// One-shot link: `/?token=…` sets the cookie and strips the secret from the address bar.
			if (url.pathname === "/" && url.searchParams.has("token")) {
				if (!auth.checkToken(ip, url.searchParams.get("token") ?? "")) {
					return new Response("Invalid or locked-out token.", { status: 401 });
				}
				return new Response(null, {
					status: 302,
					headers: { location: "/", "set-cookie": auth.setCookieHeader(secure), "cache-control": "no-store" },
				});
			}

			const asset = STATIC_ASSETS[url.pathname];
			if (asset && request.method === "GET") {
				return new Response(Bun.file(asset.file()), {
					headers: {
						"content-type": asset.type,
						"cache-control": "no-cache",
						"referrer-policy": "no-referrer",
						"x-content-type-options": "nosniff",
						"content-security-policy": PAGE_CSP,
					},
				});
			}

			if (url.pathname === "/api/login" && request.method === "POST") {
				if (!request.headers.has(CSRF_HEADER)) return fail(400, "missing client header");
				const body = (await request.json().catch(() => ({}))) as { token?: unknown };
				const wait = auth.lockedFor(ip);
				if (wait > 0) return fail(429, `too many attempts; retry in ${wait}s`);
				if (typeof body.token !== "string" || !auth.checkToken(ip, body.token)) return fail(401, "invalid token");
				return json({ ok: true }, 200, { "set-cookie": auth.setCookieHeader(secure) });
			}

			if (!auth.isAuthorized(request)) return fail(401, "unauthorized");

			if (url.pathname.startsWith("/ws/")) {
				if (!originMatchesHost(request)) return fail(403, "cross-origin websocket refused");
				const worker = registry.get(url.pathname.slice("/ws/".length));
				if (!worker) return fail(404, "no such worker");
				// No `since` = first connect: skip replaying notices from before this client existed.
				const sinceParam = url.searchParams.get("since");
				const since = sinceParam === null ? Number.POSITIVE_INFINITY : Number(sinceParam) || 0;
				if (srv.upgrade(request, { data: { worker, since } })) return undefined;
				return fail(400, "websocket upgrade required");
			}

			if (!url.pathname.startsWith("/api/")) return fail(404, "not found");
			if (request.method !== "GET" && !request.headers.has(CSRF_HEADER)) return fail(400, "missing client header");

			try {
				if (url.pathname === "/api/info" && request.method === "GET") {
					return json({
						version: VERSION,
						host: os.hostname(),
						home: os.homedir(),
						cwd: options.cwd,
						platform: process.platform,
					});
				}
				if (url.pathname === "/api/workers" && request.method === "GET") return json({ workers: registry.list() });
				if (url.pathname === "/api/workers" && request.method === "POST") {
					const spec = parseWorkerSpec(await request.json().catch(() => null), options.cwd);
					if (typeof spec === "string") return fail(400, spec);
					try {
						const worker = await registry.create(spec);
						return json({ worker: worker.summary() }, 201);
					} catch (error) {
						return fail(500, error instanceof Error ? error.message : String(error));
					}
				}
				const workerMatch = /^\/api\/workers\/([^/]+)$/.exec(url.pathname);
				if (workerMatch && request.method === "DELETE") {
					return (await registry.remove(workerMatch[1]!)) ? json({ ok: true }) : fail(404, "no such worker");
				}
				if (url.pathname === "/api/sessions" && request.method === "GET") return await listSessions(url);
				if (url.pathname.startsWith("/api/fs/")) return await handleFs(request, url);
			} catch (error) {
				return fail(500, error instanceof Error ? error.message : String(error));
			}
			return fail(404, "not found");
		},
		websocket: {
			maxPayloadLength: 4 * 1024 * 1024,
			open(ws) {
				const { worker, since } = ws.data;
				const sink: WorkerSink = {
					send(payload, droppable) {
						if (droppable && ws.getBufferedAmount() > WS_BACKPRESSURE_BYTES) return true;
						return ws.send(payload) !== 0;
					},
				};
				ws.send(worker.hello(since));
				ws.data.detach = worker.attach(sink);
			},
			message(ws, message) {
				const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
				const error = ws.data.worker.forward(raw);
				if (error) ws.send(JSON.stringify({ type: "web_error", error }));
			},
			close(ws) {
				ws.data.detach?.();
			},
		},
	});

	const scheme = secure ? "https" : "http";
	return {
		url: `${scheme}://${options.host === "0.0.0.0" ? "localhost" : options.host}:${server.port}`,
		port: server.port ?? options.port,
		token,
		tokenFile,
		secure,
		async stop() {
			await server.stop(true);
			await registry.stopAll();
		},
	};
}
