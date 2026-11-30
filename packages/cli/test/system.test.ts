import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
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
