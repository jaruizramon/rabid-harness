import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { sharedBrowserProfileDirForTest } from "@rabid/coding-agent/tools/browser/shared-daemon";

describe("shared browser profile dir", () => {
	it("keeps a snap Chromium profile outside the hidden broker runtime dir", () => {
		const dir = sharedBrowserProfileDirForTest("/home/user/project", "omp.browser.headless", "/snap/bin/chromium");
		// Snap confinement denies dot-paths under $HOME, including the broker runtime dir.
		expect(dir.startsWith(path.join(os.homedir(), "snap", "chromium", "common", "rabid-browser"))).toBe(true);
		expect(dir).not.toContain("/.rabid/");
		expect(dir).not.toContain("/.omp/");
		expect(dir.endsWith(".profile")).toBe(true);
	});

	it("keeps a normal Chromium on the project broker runtime dir", () => {
		const dir = sharedBrowserProfileDirForTest(
			"/home/user/project",
			"omp.browser.headless",
			"/usr/bin/google-chrome",
		);
		expect(dir).toContain("daemons");
		expect(dir.endsWith("omp.browser.headless.profile")).toBe(true);
	});
});
