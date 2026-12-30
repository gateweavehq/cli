import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { cacheDir, configDir } from "../src/paths.ts";
import type { System } from "../src/system.ts";

function sys(platform: string, env: Record<string, string | undefined>, homedir = "/home/x") {
	return { platform, env, homedir } as unknown as System;
}

describe("configDir", () => {
	test("on Windows uses APPDATA, falling back to the home folder when unset or empty", () => {
		assert.equal(
			configDir(sys("win32", { APPDATA: "C:\\\\Users\\\\x\\\\AppData\\\\Roaming" })),
			join("C:\\\\Users\\\\x\\\\AppData\\\\Roaming", "gateweave"),
		);
		assert.equal(
			configDir(sys("win32", {})),
			join("/home/x", "AppData", "Roaming", "gateweave"),
		);
		assert.equal(
			configDir(sys("win32", { APPDATA: "" })),
			join("/home/x", "AppData", "Roaming", "gateweave"),
		);
	});

	test("on Linux uses XDG_CONFIG_HOME, falling back when unset or empty", () => {
		assert.equal(
			configDir(sys("linux", { XDG_CONFIG_HOME: "/xdg" })),
			join("/xdg", "gateweave"),
		);
		assert.equal(configDir(sys("linux", {})), join("/home/x", ".config", "gateweave"));
		assert.equal(
			configDir(sys("linux", { XDG_CONFIG_HOME: "" })),
			join("/home/x", ".config", "gateweave"),
		);
	});
});

describe("cacheDir", () => {
	test("on Windows uses LOCALAPPDATA, falling back to the home folder when unset or empty", () => {
		assert.equal(
			cacheDir(sys("win32", { LOCALAPPDATA: "C:\\\\Users\\\\x\\\\AppData\\\\Local" })),
			join("C:\\\\Users\\\\x\\\\AppData\\\\Local", "gateweave", "cache"),
		);
		assert.equal(
			cacheDir(sys("win32", {})),
			join("/home/x", "AppData", "Local", "gateweave", "cache"),
		);
		assert.equal(
			cacheDir(sys("win32", { LOCALAPPDATA: "" })),
			join("/home/x", "AppData", "Local", "gateweave", "cache"),
		);
	});

	test("on macOS caches in Library/Caches", () => {
		assert.equal(cacheDir(sys("darwin", {})), join("/home/x", "Library", "Caches", "gateweave"));
	});

	test("on Linux uses XDG_CACHE_HOME, falling back when unset or empty", () => {
		assert.equal(cacheDir(sys("linux", { XDG_CACHE_HOME: "/xdg" })), join("/xdg", "gateweave"));
		assert.equal(cacheDir(sys("linux", {})), join("/home/x", ".cache", "gateweave"));
		assert.equal(
			cacheDir(sys("linux", { XDG_CACHE_HOME: "" })),
			join("/home/x", ".cache", "gateweave"),
		);
	});
});
