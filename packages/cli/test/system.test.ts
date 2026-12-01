import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { realSystem } from "../src/system.ts";

test("a child that never answers is stopped instead of waiting forever", async () => {
	const sys = realSystem();
	const started = Date.now();
	const result = await sys.run(sys.execPath, ["-e", "setInterval(() => {}, 1000)"], {
		cwd: tmpdir(),
		env: sys.env,
		idleTimeoutMs: 100,
		timeoutMs: 5_000,
	});
	assert.equal(result.timeout, "idle");
	assert.equal(result.status, -2);
	assert.match(result.stderr, /produced no output/);
	assert.ok(Date.now() - started < 4_000);
});

test("a child that never finishes is stopped at its overall limit", async () => {
	const sys = realSystem();
	const result = await sys.run(sys.execPath, ["-e", "setInterval(() => console.log('tick'), 10)"], {
		cwd: tmpdir(),
		env: sys.env,
		idleTimeoutMs: 5_000,
		timeoutMs: 120,
	});
	assert.equal(result.timeout, "overall");
	assert.equal(result.status, -3);
	assert.match(result.stderr, /ran for 120 ms/);
	assert.match(result.stdout, /tick/);
});

test("CLI cancellation reaches a detached child process group", {
	skip: process.platform === "win32",
}, async () => {
	const sys = realSystem();
	const directory = mkdtempSync(join(tmpdir(), "gateweave-cancel-"));
	const pidFile = join(directory, "child.pid");
	const parentFile = join(directory, "parent.mjs");
	const childCode = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
	writeFileSync(
		parentFile,
		`import { realSystem } from ${JSON.stringify(pathToFileURL(new URL("../src/system.ts", import.meta.url).pathname).href)};\n` +
			`const sys = realSystem();\n` +
			`void sys.run(sys.execPath, ["-e", ${JSON.stringify(childCode)}], { cwd: ${JSON.stringify(directory)}, env: sys.env });\n` +
			`setTimeout(() => process.kill(process.pid, "SIGINT"), 150);\n`,
	);
	const parent = spawnSync(sys.execPath, [parentFile], { encoding: "utf8" });
	assert.equal(parent.signal, "SIGINT");
	const childPid = Number(readFileSync(pidFile, "utf8"));
	assert.ok(childPid > 0);
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.throws(() => process.kill(childPid, 0), /ESRCH/);
});

test("a failed Windows tree cleanup is still bounded", async () => {
	const sys = realSystem();
	const directory = mkdtempSync(join(tmpdir(), "gateweave-cleanup-"));
	const bin = join(directory, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "taskkill"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	const parentFile = join(directory, "parent.mjs");
	writeFileSync(
		parentFile,
		`import { realSystem } from ${JSON.stringify(pathToFileURL(new URL("../src/system.ts", import.meta.url).pathname).href)};\n` +
			`Object.defineProperty(process, "platform", { value: "win32" });\n` +
			`const sys = realSystem();\n` +
			`const result = await sys.run(sys.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: ${JSON.stringify(directory)}, env: { ...sys.env, PATH: ${JSON.stringify(bin)} }, idleTimeoutMs: 80 });\n` +
			`console.log(JSON.stringify({ timeout: result.timeout, status: result.status }));\n`,
	);
	const started = Date.now();
	const parent = spawnSync(sys.execPath, [parentFile], { encoding: "utf8", timeout: 8_000 });
	assert.equal(parent.status, 0, parent.stderr);
	assert.match(parent.stdout, /"timeout":"idle"/);
	assert.ok(Date.now() - started < 6_000);
});
