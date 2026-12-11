import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { catalogue } from "../src/catalogue.ts";
import { cell, referenceMarkdown } from "../src/reference.ts";

const page = referenceMarkdown("0.0.0");
const data = catalogue("0.0.0");

/** The text of one command's section, up to the next `## ` heading. */
function section(title: string): string {
	const start = page.indexOf(`\n## ${title}\n`);
	assert.notEqual(start, -1, `no section ${title}`);
	const rest = page.slice(start + 1);
	const end = rest.indexOf("\n## ", 1);
	return end === -1 ? rest : rest.slice(0, end);
}

/** The trimmed cells of each table row in some text. */
const rowsOf = (text: string) =>
	text
		.split("\n")
		.filter((line) => line.startsWith("| "))
		.map((line) =>
			line
				.slice(2, -2)
				.split(" | ")
				.map((value) => value.trim()),
		);

describe("command reference", () => {
	test("has a section per command, in catalogue order", () => {
		const headings = [...page.matchAll(/^## gateweave (.+)$/gm)].map((match) => match[1]);
		assert.deepEqual(
			headings,
			data.commands.map((command) => command.name),
		);
	});

	test("lists every option in its own command's table", () => {
		for (const command of data.commands) {
			const flags = rowsOf(section(`gateweave ${command.name}`)).map((row) => row[0]);
			for (const option of command.options) {
				assert.ok(flags.includes(`\`${option.flag}\``), `${command.name} ${option.flag}`);
			}
		}
	});

	test("shows an option's environment variable", () => {
		const row = rowsOf(section("gateweave deploy track")).find(
			(cells) => cells[0] === "`--account`",
		);
		assert.equal(row?.[4], "`CLOUDFLARE_ACCOUNT_ID`");
	});

	test("shows a dash where an option has no default", () => {
		const row = rowsOf(section("gateweave deploy track")).find((cells) => cells[0] === "`--json`");
		assert.equal(row?.[3], "—");
	});

	test("puts the version in the intro and nowhere else fixed", () => {
		assert.match(page.split("\n")[2] ?? "", /Version 0\.0\.0\.$/);
		const other = referenceMarkdown("9.9.9");
		assert.notEqual(other, page);
		assert.match(other.split("\n")[2] ?? "", /Version 9\.9\.9\.$/);
	});

	test("has every exit code and NO_DNA", () => {
		const exits = rowsOf(section("Exit codes"));
		for (const entry of data.exitCodes) {
			assert.ok(
				exits.some((row) => row[0] === String(entry.code) && row[1] === `\`${entry.name}\``),
				entry.name,
			);
		}
		assert.ok(rowsOf(section("Environment variables")).some((row) => row[0] === "`NO_DNA`"));
	});

	test("escapes a pipe and angle brackets in a cell", () => {
		assert.equal(cell("a | b"), "a \\| b");
		assert.equal(cell("<name>-files"), "&lt;name&gt;-files");
		assert.equal(cell("`<id>` and `a|b`"), "`<id>` and `a\\|b`");
	});

	test("ends with exactly one newline", () => {
		assert.ok(page.endsWith("\n"));
		assert.ok(!page.endsWith("\n\n"));
	});

	test("the committed docs/reference.md is not stale", () => {
		const { version } = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		);
		const committed = readFileSync(new URL("../../../docs/reference.md", import.meta.url), "utf8");
		assert.equal(committed, referenceMarkdown(String(version)), "run `pnpm reference`");
	});
});
