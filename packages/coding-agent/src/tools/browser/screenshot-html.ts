/**
 * Render a local HTML file to PNG screenshots through the harness's Chromium.
 *
 * The page is served from a short-lived loopback server rooted at its own
 * directory, so relative CSS/JS/image references resolve and a snap-confined
 * Chromium never needs `file://` access. One screenshot at a time: each launch
 * owns a browser process and profile.
 *
 * Evaluation for the scene hooks goes through a CDP session, not
 * `page.evaluate`: the harness's stealth patch deliberately runs page functions
 * in an isolated world, so `page.evaluate("window.x")` cannot see the page's own
 * globals. `Runtime.evaluate` without a context id targets the main world.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CDPSession, Page } from "puppeteer-core";
import { launchHeadlessBrowser, removeUserDataDir } from "./launch";

export interface HtmlScreenshotOptions {
	readonly width?: number;
	readonly height?: number;
	readonly timeoutMs?: number;
	/** Camera presets understood by the page (`__scene3d_view`); omit for the page's own view. */
	readonly views?: readonly string[];
}

export interface HtmlScreenshot {
	readonly view: string;
	readonly png: Uint8Array;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 900;
const DEFAULT_TIMEOUT_MS = 20_000;
/** A scene page sets `__scene3d_started` once its geometry is on screen; non-scene pages never do. */
const SCENE_START_TIMEOUT_MS = 8_000;
const RAF_WAIT = "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))";

let screenshotQueue: Promise<unknown> = Promise.resolve();

function serializeScreenshot<T>(task: () => Promise<T>): Promise<T> {
	const next = screenshotQueue.then(task, task);
	screenshotQueue = next.catch(() => undefined);
	return next;
}

/** A loopback static server rooted at `root`, for the page and its relative assets. */
function serveDirectory(root: string): { readonly url: string; stop(): void } {
	const rootPath = path.resolve(root);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			let relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
			if (relative.length === 0) relative = "index.html";
			const target = path.resolve(rootPath, relative);
			if (target !== rootPath && !target.startsWith(`${rootPath}${path.sep}`)) {
				return new Response("Forbidden", { status: 403 });
			}
			try {
				const real = await fs.realpath(target);
				if (real !== rootPath && !real.startsWith(`${rootPath}${path.sep}`)) {
					return new Response("Forbidden", { status: 403 });
				}
				const stat = await fs.stat(real);
				if (!stat.isFile()) return new Response("Not found", { status: 404 });
				return new Response(Bun.file(real));
			} catch {
				return new Response("Not found", { status: 404 });
			}
		},
	});
	return { url: server.url.href, stop: () => server.stop(true) };
}

/** Evaluate an expression in the page's main world. */
async function evaluateMain(client: CDPSession, expression: string, awaitPromise = false): Promise<unknown> {
	const result = await client.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
	if (result.exceptionDetails) {
		throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
	}
	return result.result?.value;
}

/** Wait until a scene page has built its geometry, then let two frames paint. */
async function waitForScene(client: CDPSession): Promise<boolean> {
	const isScene = await evaluateMain(client, "typeof globalThis.__scene3d_start === 'function'");
	if (isScene === true) {
		const deadline = Date.now() + SCENE_START_TIMEOUT_MS;
		let started = false;
		while (!started && Date.now() < deadline) {
			started = (await evaluateMain(client, "globalThis.__scene3d_started === true")) === true;
			if (!started) await Bun.sleep(50);
		}
		// Capturing anyway would return the page background as a "rendered" preview.
		if (!started) {
			const webgl = await evaluateMain(
				client,
				"(() => { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); })()",
			);
			throw new Error(
				webgl === false
					? "the scene did not start: WebGL is unavailable in the headless browser"
					: `the scene did not start within ${SCENE_START_TIMEOUT_MS / 1000}s`,
			);
		}
	}
	await evaluateMain(client, RAF_WAIT, true);
	return isScene === true;
}

/** Capture the WebGL canvas on a scene page; the viewport everywhere else. */
async function capture(page: Page, canvasOnly: boolean): Promise<Uint8Array> {
	if (canvasOnly) {
		const canvas = await page.$("canvas");
		if (canvas) return await canvas.screenshot({ type: "png" });
	}
	return await page.screenshot({ type: "png", fullPage: false });
}

/** Screenshot one HTML file, optionally switching the page through camera presets first. */
export async function screenshotHtmlFile(
	htmlPath: string,
	options: HtmlScreenshotOptions = {},
): Promise<HtmlScreenshot[]> {
	const absolute = path.resolve(htmlPath);
	const views = options.views?.length ? options.views : ["default"];
	const width = options.width ?? DEFAULT_WIDTH;
	const height = options.height ?? DEFAULT_HEIGHT;
	const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	return serializeScreenshot(async () => {
		const server = serveDirectory(path.dirname(absolute));
		const { browser, userDataDir } = await launchHeadlessBrowser({
			headless: true,
			viewport: { width, height, deviceScaleFactor: 1 },
			// Headless Chrome for Testing on a GPU-less path no longer falls back to software
			// WebGL on its own; without this a three.js page never creates its renderer.
			args: ["--enable-unsafe-swiftshader"],
		});
		try {
			const page = await browser.newPage();
			page.setDefaultTimeout(timeout);
			const client = await page.createCDPSession();
			await page.goto(`${server.url}${encodeURIComponent(path.basename(absolute))}`, {
				waitUntil: "load",
				timeout,
			});
			const isScene = await waitForScene(client);
			const shots: HtmlScreenshot[] = [];
			for (const view of views) {
				if (view !== "default") {
					await evaluateMain(
						client,
						`(() => { const f = globalThis.__scene3d_view; if (typeof f === "function") f(${JSON.stringify(view)}); return true; })()`,
					);
					await evaluateMain(client, RAF_WAIT, true);
				}
				shots.push({ view, png: await capture(page, isScene) });
			}
			return shots;
		} finally {
			await browser.close().catch(() => undefined);
			if (userDataDir) await removeUserDataDir(userDataDir);
			server.stop();
		}
	});
}
