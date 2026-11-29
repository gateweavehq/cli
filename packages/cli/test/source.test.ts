import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../src", import.meta.url));

const RANDOM = /randomBytes|randomUUID|getRandomValues/;
const SECRET_PUT = /"secret",\s*"put"/;

/**
 * The exception in invariant 5 of AGENTS.md: `connect` does what both products' self-hosting guides
 * describe by hand, and makes one value, ID's OIDC_PAIRWISE_SECRET. So connect.ts, and no other
 * file, may make a random value and give a value to `wrangler secret put`.
 */
const CONNECTING = new Map([["connect.ts", [RANDOM, SECRET_PUT]]]);

// The product's own deploy does these; the tool holds no copy of that logic.
test("the source never deploys, migrates or makes a secret itself", () => {
	for (const file of readdirSync(src)) {
		const text = readFileSync(join(src, file), "utf8");
		for (const pattern of [
			/["'`]deploy["'`]\s*,\s*["'`]--/,
			/migrations\s+apply|["'`]migrations["'`]\s*,\s*["'`]apply/,
			// Any `d1 migrations <something>` other than `list`: apply, or a subcommand held in a variable.
			/["'`]d1["'`]\s*,\s*["'`]migrations["'`](?!\s*,\s*["'`]list["'`])/,
			/--secrets-file/,
			RANDOM,
			SECRET_PUT,
		]) {
			if (CONNECTING.get(file)?.includes(pattern)) continue;
			assert.doesNotMatch(text, pattern, `${file} matches ${pattern}`);
		}
	}
});

test("only connect.ts makes a secret, and it hands each one to Wrangler on stdin", () => {
	const text = readFileSync(join(src, "connect.ts"), "utf8");
	assert.match(text, RANDOM);
	// Every `secret put` goes through one helper, whose value is the run's input, never an argument.
	assert.equal(text.match(/"secret", "put"/g)?.length, 1);
	assert.match(text, /\["secret", "put", name, "--name", worker\], cache, value\)/);
});
