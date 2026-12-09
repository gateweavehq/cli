import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { test } from "node:test";
import { PACKED_SMOKE_COMMANDS } from "../scripts/release.mjs";
import { main } from "../src/main.ts";
import { fakeSystem } from "./fake.ts";

test("--version prints the version in package.json and nothing else", async () => {
	const { sys, output, home } = fakeSystem();
	try {
		const code = await main(["--version"], sys);
		const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		assert.equal(code, 0);
		assert.equal(output.out, `${manifest.version}\n`);
		assert.equal(output.err, "");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("every release-smoke command is accepted by the command line", async () => {
	for (const command of PACKED_SMOKE_COMMANDS) {
		const { sys, output, home } = fakeSystem();
		try {
			const code = await main([...command.split(" "), "--help"], sys);
			assert.equal(code, 0);
			assert.equal(output.out, "");
			assert.ok(output.err.startsWith(`Usage: gateweave ${command} [options]\n`));
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}
});

test("an unlisted command is rejected before command help is chosen", async () => {
	const { sys, output, home } = fakeSystem();
	try {
		const code = await main(["doctor", "all", "--help"], sys);
		assert.equal(code, 2);
		assert.equal(output.out, "");
		assert.match(output.err, /^gateweave: This version knows these commands:/);
		assert.doesNotMatch(output.err, /Usage: gateweave doctor all/);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
