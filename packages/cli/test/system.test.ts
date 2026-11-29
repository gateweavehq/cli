import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { childEnv, realSystem } from "../src/system.ts";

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

const SECRET = "a-secret-handed-on-stdin-0123456789";

test("realSystem().run hands a value to the child on stdin, never as an argument", async () => {
	const sys = realSystem();
	const result = await sys.run(process.execPath, ["-e", ECHO, "--", "one"], {
		cwd: tmpdir(),
		env: { ...process.env, GATEWEAVE_TEST_KEPT: "yes" },
		input: SECRET,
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
