import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const pinned = `gateweave@${version}`;
const packageSpec = "(gateweave(?:@[0-9A-Za-z.-]+)?)";

const examples: [name: string, line: RegExp][] = [
	[
		"the NO_DNA deploy plan example",
		new RegExp(`^NO_DNA=1 npx ${packageSpec} deploy track --json$`, "m"),
	],
	[
		"the NO_DNA approved deploy example",
		new RegExp(`^NO_DNA=1 npx ${packageSpec} deploy track --yes$`, "m"),
	],
	[
		"the NO_DNA command catalogue example",
		new RegExp(`^NO_DNA=1 npx ${packageSpec} help\\s+# or: gateweave help --json$`, "m"),
	],
	[
		"the one-command catalogue example",
		new RegExp(`^npx ${packageSpec} help update id --json\\s+# one command$`, "m"),
	],
	["the install verification example", new RegExp(`^npx --yes ${packageSpec} --version$`, "m")],
];

test("agent-facing README examples pin the CLI to package.json's version", () => {
	for (const [name, line] of examples) {
		const spec = readme.match(line)?.[1];
		assert.equal(spec, pinned, `${name} should use ${pinned}`);
	}
});
