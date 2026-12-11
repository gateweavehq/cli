// Writes docs/reference.md from the command catalogue, the same one `--help` is made from.
//
//   pnpm reference         writes the file
//   pnpm reference:check   exits 1 when the file is not what the catalogue gives, and writes nothing
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { referenceMarkdown } from "../src/reference.ts";

const root = new URL("../../../", import.meta.url);
const target = new URL("docs/reference.md", root);
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const wanted = referenceMarkdown(String(version));

if (process.argv.includes("--check")) {
	const present = existsSync(target) ? readFileSync(target, "utf8") : null;
	if (present !== wanted) {
		console.error("docs/reference.md is out of date: run `pnpm reference` and commit the result.");
		process.exit(1);
	}
} else {
	mkdirSync(dirname(fileURLToPath(target)), { recursive: true });
	writeFileSync(target, wanted);
}
