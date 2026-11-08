import { describe, expect, it } from "bun:test";
import { isFullyQualifiedPath, stripWindowsExtendedLengthPathPrefix, windowsPathToWslMount } from "../src/path";

describe("stripWindowsExtendedLengthPathPrefix", () => {
	it("removes drive and UNC extended-length prefixes on Windows", () => {
		expect(stripWindowsExtendedLengthPathPrefix("\\\\?\\C:\\Users\\Shi Xin\\rabid.exe", "win32")).toBe(
			"C:\\Users\\Shi Xin\\rabid.exe",
		);
		expect(stripWindowsExtendedLengthPathPrefix("\\\\?\\UNC\\server\\share\\rabid.exe", "win32")).toBe(
			"\\\\server\\share\\rabid.exe",
		);
	});

	it("leaves non-Windows paths unchanged", () => {
		const path = "\\\\?\\C:\\Users\\Shi Xin\\rabid.exe";
		expect(stripWindowsExtendedLengthPathPrefix(path, "linux")).toBe(path);
	});
});

describe("windowsPathToWslMount", () => {
	it("clamps parent traversal at the Windows drive root", () => {
		expect(windowsPathToWslMount("C:\\..\\Windows\\x")).toBe("/mnt/c/Windows/x");
	});

	it("rejects paths without an absolute Windows drive", () => {
		expect(windowsPathToWslMount("/home/me/file.txt")).toBeUndefined();
	});
});

describe("isFullyQualifiedPath", () => {
	it("identifies fully qualified Windows paths across platforms", () => {
		expect(isFullyQualifiedPath("C:\\rabid\\bin\\rabid.exe", "win32")).toBe(true);
		expect(isFullyQualifiedPath("c:/rabid/bin/rabid.exe", "win32")).toBe(true);
		expect(isFullyQualifiedPath("\\\\server\\share\\rabid.exe", "win32")).toBe(true);
		expect(isFullyQualifiedPath("//server/share/rabid.exe", "win32")).toBe(true);
		expect(isFullyQualifiedPath("C:rabid", "win32")).toBe(false);
		expect(isFullyQualifiedPath(".\\rabid", "win32")).toBe(false);
		expect(isFullyQualifiedPath("\\bin\\rabid", "win32")).toBe(false);
		expect(isFullyQualifiedPath("/bin/rabid", "win32")).toBe(false);
		expect(isFullyQualifiedPath("//", "win32")).toBe(false);
		expect(isFullyQualifiedPath("\\\\", "win32")).toBe(false);
	});

	it("identifies absolute POSIX paths", () => {
		expect(isFullyQualifiedPath("/usr/local/bin/rabid", "darwin")).toBe(true);
		expect(isFullyQualifiedPath("/usr/local/bin/rabid", "linux")).toBe(true);
		expect(isFullyQualifiedPath("./rabid", "darwin")).toBe(false);
		expect(isFullyQualifiedPath("rabid", "linux")).toBe(false);
	});
});
