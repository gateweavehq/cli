import assert from "node:assert/strict";
import { type ChildProcess, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { childEnv, confirm, realSystem, runProcess } from "../src/system.ts";

/**
 * runProcess unrefs its timers, so a stuck cleanup never holds the command line open: with a
 * real child, the child's own handle keeps the event loop alive. A fake child has no handle.
 * Node 22's test runner lets the loop end while a test still awaits, so such a test was
 * cancelled there, and every test after it in this file with it. This stands in for the child's
 * handle until the result settles.
 */
async function whileChildRuns<T>(pending: Promise<T>): Promise<T> {
	const handle = setInterval(() => {}, 1_000);
	try {
		return await pending;
	} finally {
		clearInterval(handle);
	}
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("confirmation accepts only y or yes, ignoring case and surrounding spaces", async () => {
	for (const [answer, expected] of [
		["y", true],
		["yes", true],
		["YES", true],
		["  Y  ", true],
		["no", false],
		["", false],
		["yeah", false],
		["yes please", false],
	] as const) {
		const input = new PassThrough();
		input.end(`${answer}\n`);
		assert.equal(await confirm("Continue? ", input, new PassThrough()), expected, answer);
	}
});

test("confirmation declines when input ends without an answer", { timeout: 1_000 }, async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const answer = confirm("Continue? ", input, output);
	input.end();
	assert.equal(await answer, false);
	assert.equal(output.read().toString(), "Continue? ");
});

test("confirmation declines if the input already ended", { timeout: 1_000 }, async () => {
	const input = new PassThrough();
	const end = once(input, "end");
	input.resume();
	input.end();
	await end;
	assert.equal(await confirm("Continue? ", input, new PassThrough()), false);
});

test("a child that never answers is stopped instead of waiting forever", async () => {
	const sys = realSystem();
	// A real taskkill can be slower than the CLI allows. Check the default separately below.
	const windows = process.platform === "win32";
	const started = Date.now();
	const result = await sys.run(sys.execPath, ["-e", "setInterval(() => {}, 1000)"], {
		cwd: tmpdir(),
		env: sys.env,
		idleTimeoutMs: 100,
		timeoutMs: 5_000,
		cleanupTimeoutMs: windows ? 20_000 : undefined,
	});
	assert.equal(result.timeout, "idle");
	assert.equal(result.status, -2);
	assert.match(result.stderr, /produced no output/);
	assert.equal(result.cleanup, "confirmed");
	assert.ok(Date.now() - started < (windows ? 22_000 : 4_000));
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
		`import { existsSync } from "node:fs";\n` +
			`import { realSystem } from ${JSON.stringify(new URL("../src/system.ts", import.meta.url).href)};\n` +
			`const sys = realSystem();\n` +
			`void sys.run(sys.execPath, ["-e", ${JSON.stringify(childCode)}], { cwd: ${JSON.stringify(directory)}, env: sys.env });\n` +
			// Cancel once the child is really running, not after a guessed time: on a slow machine
			// the child had not started yet, and on a fast one the guess only wasted time.
			`const started = setInterval(() => { if (existsSync(${JSON.stringify(pidFile)})) { clearInterval(started); process.kill(process.pid, "SIGINT"); } }, 10);\n`,
	);
	const parent = spawnSync(sys.execPath, [parentFile], { encoding: "utf8", timeout: 10_000 });
	assert.equal(parent.signal, "SIGINT", parent.stderr);
	assert.ok(existsSync(pidFile));
	const childPid = Number(readFileSync(pidFile, "utf8"));
	assert.ok(childPid > 0);
	// The group is stopped as the parent goes; wait for that to be true instead of a fixed 150 ms,
	// which failed on slower machines. The limit only bounds a real failure.
	const deadline = Date.now() + 5_000;
	while (isRunning(childPid) && Date.now() < deadline) await delay(20);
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
		`import { realSystem } from ${JSON.stringify(new URL("../src/system.ts", import.meta.url).href)};\n` +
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

function makeProcess(pid: number) {
	const processObject = new EventEmitter() as ChildProcess & {
		stdout: PassThrough;
		stderr: PassThrough;
		pid: number;
	};
	processObject.stdout = new PassThrough();
	processObject.stderr = new PassThrough();
	processObject.pid = pid;
	processObject.kill = () => false;
	processObject.unref = () => processObject;
	return processObject;
}

for (const [elapsed, expected] of [
	[1_999, "confirmed"],
	[2_000, "unconfirmed"],
] as const) {
	test(`Windows cleanup is ${expected} when taskkill reports success after ${elapsed} ms`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const child = makeProcess(1234);
		const killer = makeProcess(4321);
		const fakeSpawn = ((command: string) => {
			return command === "taskkill" ? killer : child;
		}) as unknown as typeof import("node:child_process").spawn;
		const running = runProcess(
			"stuck",
			[],
			{ cwd: tmpdir(), env: {}, idleTimeoutMs: 20 },
			fakeSpawn,
			"win32",
		);

		t.mock.timers.tick(20);
		child.emit("close", 0);
		t.mock.timers.tick(1_999);
		// The plain string is what the race answers while `running` is still pending.
		// oxlint-disable-next-line typescript/await-thenable
		assert.equal(await Promise.race([running, "pending"]), "pending");
		if (elapsed === 2_000) t.mock.timers.tick(1);
		killer.emit("close", 0);
		const result = await running;
		assert.equal(result.timeout, "idle");
		assert.equal(result.cleanup, expected);
		assert.equal(killer.listenerCount("close"), 0);
		if (expected === "unconfirmed") assert.match(result.stderr, /may still be running/);
		else assert.doesNotMatch(result.stderr, /may still be running/);
	});
}

test("a cleanup that never closes settles as unconfirmed and releases the process", async () => {
	const child = makeProcess(1234);
	const killer = makeProcess(4321);
	const fakeSpawn = ((command: string) => {
		if (command === "taskkill") {
			setImmediate(() => killer.emit("close", 1));
			return killer;
		}
		return child;
	}) as unknown as typeof import("node:child_process").spawn;

	const started = Date.now();
	const result = await whileChildRuns(
		runProcess(
			"stuck",
			[],
			{
				cwd: tmpdir(),
				env: {},
				idleTimeoutMs: 20,
				cleanupTimeoutMs: 30,
			},
			fakeSpawn,
			"win32",
		),
	);

	assert.equal(result.timeout, "idle");
	assert.equal(result.cleanup, "unconfirmed");
	assert.match(result.stderr, /may still be running/);
	assert.match(result.stderr, /Check the deployment before retrying/);
	assert.equal(child.listenerCount("close"), 0);
	assert.equal(child.stdout.listenerCount("data"), 0);
	assert.equal(child.stderr.listenerCount("data"), 0);
	assert.equal(child.stdout.destroyed, true);
	assert.equal(child.stderr.destroyed, true);
	assert.ok(Date.now() - started < 1_000);
});

test("a direct child exit does not confirm a failed Windows tree cleanup", async () => {
	const child = makeProcess(1234);
	const killer = makeProcess(4321);
	const fakeSpawn = ((command: string) => {
		if (command === "taskkill") {
			setImmediate(() => killer.emit("close", 1));
			return killer;
		}
		return child;
	}) as unknown as typeof import("node:child_process").spawn;

	const running = runProcess(
		"stuck",
		[],
		{
			cwd: tmpdir(),
			env: {},
			idleTimeoutMs: 20,
			cleanupTimeoutMs: 100,
		},
		fakeSpawn,
		"win32",
	);
	setTimeout(() => child.emit("close", 0), 35);
	const result = await whileChildRuns(running);

	assert.equal(result.timeout, "idle");
	assert.equal(result.cleanup, "unconfirmed");
	assert.match(result.stderr, /process tree stopped/);
	assert.match(result.stderr, /descendant may still be running/);
});

test("the Windows termination helper is released when the result settles", async () => {
	const sys = realSystem();
	const directory = mkdtempSync(join(tmpdir(), "gateweave-killer-release-"));
	const parentFile = join(directory, "parent.mjs");
	writeFileSync(
		parentFile,
		`import { spawn } from "node:child_process";
` +
			`import { runProcess } from ${JSON.stringify(new URL("../src/system.ts", import.meta.url).href)};
` +
			`const helping = (command, args, options) => command === "taskkill"
` +
			`  ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { ...options, stdio: "ignore" })
` +
			`  : spawn(command, args, options);
` +
			`const result = await runProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: ${JSON.stringify(directory)}, env: {}, idleTimeoutMs: 80, cleanupTimeoutMs: 100 }, helping, "win32");
` +
			`console.log(JSON.stringify({ timeout: result.timeout, cleanup: result.cleanup }));
`,
	);
	const started = Date.now();
	const parent = spawnSync(sys.execPath, [parentFile], { encoding: "utf8", timeout: 3_000 });
	assert.equal(parent.status, 0, parent.stderr);
	assert.match(parent.stdout, /"cleanup":"unconfirmed"/);
	assert.ok(Date.now() - started < 2_000, `parent stayed open for ${Date.now() - started} ms`);
});

/** A tiny child that says what it was given: its arguments, its stdin and three settings. */
const ECHO = `let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
	process.stdout.write(JSON.stringify({
		argv: process.argv.slice(1),
		input,
		debug: process.env.NODE_DEBUG ?? null,
		sanitize: process.env.WRANGLER_LOG_SANITIZE ?? null,
		kept: process.env.GATEWEAVE_TEST_KEPT ?? null,
	}));
});`;

const SECRET = ["synthetic", "stdin", "fixture", "value"].join("-");

test("realSystem().run hands a value to the child on stdin, never as an argument", async () => {
	const sys = realSystem();
	const result = await sys.run(process.execPath, ["-e", ECHO, "--", "one"], {
		cwd: tmpdir(),
		env: { ...process.env, GATEWEAVE_TEST_KEPT: "yes" },
		input: SECRET,
		timeoutMs: 5_000,
	});
	assert.equal(result.status, 0, result.stderr);
	const seen = JSON.parse(result.stdout);
	assert.equal(seen.input, SECRET);
	assert.ok(!seen.argv.some((arg: string) => arg.includes(SECRET)), "not in the process list");
	assert.deepEqual(seen.argv.slice(-1), ["one"]);
	// Without a value, the child's stdin is closed: nothing it asks can be answered.
	const none = JSON.parse(
		(await sys.run(process.execPath, ["-e", ECHO], { cwd: tmpdir(), env: process.env })).stdout,
	);
	assert.equal(none.input, "");
});

test("a child starts without NODE_DEBUG and without WRANGLER_LOG_SANITIZE turned off", async () => {
	const sys = realSystem();
	const result = await sys.run(process.execPath, ["-e", ECHO], {
		cwd: tmpdir(),
		env: {
			...process.env,
			NODE_DEBUG: "gateweave-test-nothing",
			WRANGLER_LOG_SANITIZE: "false",
			GATEWEAVE_TEST_KEPT: "yes",
		},
		input: "",
	});
	const seen = JSON.parse(result.stdout);
	assert.equal(seen.debug, null);
	assert.equal(seen.sanitize, null);
	assert.equal(seen.kept, "yes");
	// In any case: Windows does not tell names apart by case.
	assert.deepEqual(childEnv({ node_debug: "x", Wrangler_Log_Sanitize: "false", PATH: "p" }), {
		PATH: "p",
	});
});
