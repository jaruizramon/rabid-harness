/**
 * Webpage thumbnails for the artifact gallery.
 *
 * A browser can render images and SVGs directly, but it cannot show a local
 * HTML file's rendered result inside the gallery without letting the page run
 * on the gallery's origin. Instead, the harness screenshots the page in the
 * same headless Chromium the browser tool uses and serves the PNG. The page is
 * loaded through a short-lived loopback server rooted at its own directory, so
 * relative CSS/JS/image references resolve (and snap-confined Chromium never
 * needs `file://` access).
 *
 * Screenshots are cached per content version under the agent directory;
 * `refresh` bypasses the cache.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir } from "@rabid/utils";
import { screenshotHtmlFile } from "../tools/browser/screenshot-html";
import type { VisualArtifact } from "./collect";

export type WebpagePreview =
	| { readonly status: "ready"; readonly png: Uint8Array; readonly cachePath: string }
	| { readonly status: "error"; readonly message: string };

const SCREENSHOT_WIDTH = 1280;
const SCREENSHOT_HEIGHT = 900;
const PREVIEW_CACHE_DIR = "artifact-previews";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Path of the cached screenshot for `htmlPath` at its current content version. */
async function previewCachePath(htmlPath: string, mtimeMs: number, size: number): Promise<string> {
	const key = Bun.hash(`${await fs.realpath(htmlPath)}:${mtimeMs}:${size}:${SCREENSHOT_WIDTH}x${SCREENSHOT_HEIGHT}`);
	return path.join(getAgentDir(), PREVIEW_CACHE_DIR, `${key.toString(36)}.png`);
}

/** Screenshot `htmlPath` through a loopback server, reusing the cached PNG when possible. */
export async function loadWebpagePreview(artifact: VisualArtifact, refresh = false): Promise<WebpagePreview> {
	try {
		const stat = await fs.stat(artifact.path);
		const cachePath = await previewCachePath(artifact.path, stat.mtimeMs, stat.size);
		if (!refresh) {
			try {
				const cached = await fs.readFile(cachePath);
				if (cached.length > 0) return { status: "ready", png: cached, cachePath };
			} catch {
				// missing cache: render below
			}
		}
		const [shot] = await screenshotHtmlFile(artifact.path, {
			width: SCREENSHOT_WIDTH,
			height: SCREENSHOT_HEIGHT,
		});
		if (!shot) throw new Error("the page produced no screenshot");
		try {
			await Bun.write(cachePath, shot.png);
		} catch {
			// A read-only cache still returns the screenshot.
		}
		return { status: "ready", png: shot.png, cachePath };
	} catch (error) {
		return { status: "error", message: errorMessage(error) };
	}
}
