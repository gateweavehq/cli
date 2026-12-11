import { catalogue } from "./catalogue.ts";

const EMPTY = "—";

/**
 * Text for a table cell. A pipe would end the cell, and `<` or `>` outside a code span would be
 * read as HTML, so those are escaped; inside a code span only the pipe needs it.
 */
export function cell(text: string): string {
	const parts = text.replace(/\r?\n/g, " ").split("`");
	return parts
		.map((part, index) =>
			index % 2 === 1
				? part.replace(/\|/g, "\\|")
				: part.replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
		)
		.join("`");
}

const code = (text: string) => `\`${text.replace(/\|/g, "\\|")}\``;
const orEmpty = (text: string | null, wrap = false) =>
	text ? (wrap ? code(text) : cell(text)) : EMPTY;

const anchorOf = (heading: string) =>
	heading
		.toLowerCase()
		.replace(/[^a-z0-9 -]/g, "")
		.replace(/ /g, "-");

/**
 * A table with its columns padded to the widest cell, the way Biome formats Markdown, so that
 * `pnpm format` leaves the generated page as it is.
 */
function table(head: string[], rows: string[][]): string[] {
	const widths = head.map((title, column) =>
		Math.max(3, title.length, ...rows.map((row) => row[column]?.length ?? 0)),
	);
	const line = (cells: string[]) =>
		`| ${cells.map((text, column) => text.padEnd(widths[column] ?? 0)).join(" | ")} |`;
	return [
		line(head),
		`| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`,
		...rows.map(line),
	];
}

/** The command reference page, made only from the catalogue that `--help` is made from. */
export function referenceMarkdown(version: string): string {
	const data = catalogue(version);
	const lines: string[] = [
		"# Command reference",
		"",
		`Every command and option of the \`gateweave\` command line, generated from the same catalogue as \`--help\` and \`gateweave help --json\`. Version ${version}.`,
		"",
		"## For agents",
		"",
		"- Set `NO_DNA=1`: output is JSON by default and nobody is asked a question.",
		"- Read `gateweave help --json` for this catalogue as JSON.",
		"- `--json` prints one JSON object.",
		"- With `NO_DNA` set, errors are JSON on stderr.",
		"- `--yes` is never assumed: show the plan to the person you act for first.",
		"",
		"See [For AI agents](../README.md#for-ai-agents-no_dna) in the README.",
		"",
		...table(
			["Command", "What it does"],
			data.commands.map((command) => [
				`[${code(`gateweave ${command.name}`)}](#${anchorOf(`gateweave ${command.name}`)})`,
				cell(command.summary),
			]),
		),
		"",
	];

	for (const command of data.commands) {
		lines.push(
			`## gateweave ${command.name}`,
			"",
			cell(command.summary),
			"",
			"```sh",
			`gateweave ${command.name} [options]`,
			"```",
			"",
			...table(
				["Flag", "Short", "Value", "Default", "Env var", "Description"],
				command.options.map((option) => [
					code(option.flag),
					orEmpty(option.short, true),
					orEmpty(option.value, true),
					orEmpty(option.default),
					orEmpty(option.env, true),
					cell(option.description),
				]),
			),
			"",
		);
	}

	lines.push(
		"## Environment variables",
		"",
		...table(
			["Name", "Meaning"],
			data.environment.map((entry) => [code(entry.name), cell(entry.description)]),
		),
		"",
		"## Exit codes",
		"",
		...table(
			["Code", "Name", "Meaning"],
			data.exitCodes.map((entry) => [String(entry.code), code(entry.name), cell(entry.meaning)]),
		),
	);

	return `${lines.join("\n")}\n`;
}
