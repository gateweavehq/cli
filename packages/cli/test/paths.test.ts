import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { cacheDir, configDir } from "../src/paths.ts";
import type { System } from "../src/system.ts";

const homedir = join("/home", "tester");

function system(platform: System["platform"], env: System["env"] = {}): System {
	return { platform, env, homedir } as System;
}

test("Windows keeps deployment records and releases in their respective app data folders", () => {
	const sys = system("win32", { APPDATA: "/roaming", LOCALAPPDATA: "/local" });
	assert.equal(configDir(sys), join("/roaming", "gateweave"));
	assert.equal(cacheDir(sys), join("/local", "gateweave", "cache"));
});

test("Windows defaults both folders to the home directory when app data is unset", () => {
	const sys = system("win32");
	assert.equal(configDir(sys), join(homedir, "AppData", "Roaming", "gateweave"));
	assert.equal(cacheDir(sys), join(homedir, "AppData", "Local", "gateweave", "cache"));
});

test("an empty APPDATA keeps deployment records under the Windows home directory", () => {
	const sys = system("win32", { APPDATA: "", LOCALAPPDATA: "/local" });
	assert.equal(configDir(sys), join(homedir, "AppData", "Roaming", "gateweave"));
	assert.equal(cacheDir(sys), join("/local", "gateweave", "cache"));
});

test("an empty LOCALAPPDATA keeps release checkouts under the Windows home directory", () => {
	const sys = system("win32", { APPDATA: "/roaming", LOCALAPPDATA: "" });
	assert.equal(configDir(sys), join("/roaming", "gateweave"));
	assert.equal(cacheDir(sys), join(homedir, "AppData", "Local", "gateweave", "cache"));
});

test("macOS honors XDG for records and always uses Library/Caches for releases", () => {
	const sys = system("darwin", { XDG_CONFIG_HOME: "/config", XDG_CACHE_HOME: "/cache" });
	assert.equal(configDir(sys), join("/config", "gateweave"));
	assert.equal(cacheDir(sys), join(homedir, "Library", "Caches", "gateweave"));
});

test("Linux honors explicit XDG directories", () => {
	const sys = system("linux", { XDG_CONFIG_HOME: "/config", XDG_CACHE_HOME: "/cache" });
	assert.equal(configDir(sys), join("/config", "gateweave"));
	assert.equal(cacheDir(sys), join("/cache", "gateweave"));
});

test("Linux falls back to the home directory for unset or empty XDG directories", () => {
	for (const env of [{}, { XDG_CONFIG_HOME: "", XDG_CACHE_HOME: "" }]) {
		const sys = system("linux", env);
		assert.equal(configDir(sys), join(homedir, ".config", "gateweave"));
		assert.equal(cacheDir(sys), join(homedir, ".cache", "gateweave"));
	}
});
