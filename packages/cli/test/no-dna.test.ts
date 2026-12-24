import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { after, describe, test } from "node:test";
import { animationAllowed, colorAllowed, isAgent } from "../src/agent.ts";
import { COMMAND_SPECS, catalogue, commandListText, usageOf } from "../src/catalogue.ts";
import { COMMAND_LIST } from "../src/commands.js";
import { confirm } from "../src/deploy-track.ts";
import { EXIT } from "../src/errors.ts";
import { main } from "../src/main.ts";
import { childEnv } from "../src/system.ts";
import { version } from "../src/version.ts";
import { type FakeOptions, fakeSystem, readsOnly } from "./fake.ts";

const homes: string[] = [];
after(() => {
	for (const home of homes) rmSync(home, { recursive: true, force: true });
});

const AGENT = { NO_DNA: "1" };

async function run(argv: string[], options: FakeOptions = {}) {
	const fake = fakeSystem(options);
	homes.push(fake.home);
	const code = await main(argv, fake.sys);
	return { code, ...fake };
}

const lastLine = (text: string) => text.trimEnd().split("\n").at(-1) ?? "";
const changes = (calls: ReturnType<typeof fakeSystem>["calls"]) =>
	calls.filter((call) => !readsOnly(call));

describe("NO_DNA detection", () => {
	test("is on for any value that is not empty, and off when unset or empty", () => {
		assert.equal(isAgent({}), false);
		assert.equal(isAgent({ NO_DNA: undefined }), false);
		assert.equal(isAgent({ NO_DNA: "" }), false);
		for (const value of ["1", "true", "0", "false", "yes", " "]) {
			assert.equal(isAgent({ NO_DNA: value }), true, value);
		}
	});

	test("is separate from CI and NO_COLOR", () => {
		assert.equal(isAgent({ CI: "true" }), false);
		assert.equal(isAgent({ NO_COLOR: "1" }), false);
	});
});

describe("colours and animation", () => {
	test("NO_DNA and NO_COLOR each turn colour off; an empty value does not", () => {
		assert.equal(colorAllowed({}, true), true);
		assert.equal(colorAllowed({}, false), false);
		assert.equal(colorAllowed({ NO_COLOR: "1" }, true), false);
		assert.equal(colorAllowed({ NO_DNA: "1" }, true), false);
		assert.equal(colorAllowed({ NO_COLOR: "", NO_DNA: "" }, true), true);
	});

	test("NO_DNA, CI and a missing terminal turn spinners and redraws off", () => {
		assert.equal(animationAllowed({}, true), true);
		assert.equal(animationAllowed({ NO_DNA: "1" }, true), false);
		assert.equal(animationAllowed({ CI: "true" }, true), false);
		assert.equal(animationAllowed({}, false), false);
	});

	test("a child is told not to colour its output, and forced colour is withdrawn", () => {
		const plain = childEnv({ NO_DNA: "1", FORCE_COLOR: "1", PATH: "p" });
		assert.equal(plain.NO_COLOR, "1");
		assert.equal(plain.FORCE_COLOR, undefined);
		assert.equal(childEnv({ NO_COLOR: "1", FORCE_COLOR: "3" }).FORCE_COLOR, undefined);
		// Without either, the child's environment is left as given.
		const left = childEnv({ FORCE_COLOR: "1", PATH: "p" });
		assert.equal(left.FORCE_COLOR, "1");
		assert.equal(left.NO_COLOR, undefined);
	});
});

describe("NO_DNA output", () => {
	test("JSON is the default, and without NO_DNA the output is text", async () => {
		const agent = await run(["deploy", "track", "--yes"], { env: AGENT });
		assert.equal(agent.code, 0);
		assert.equal(JSON.parse(agent.output.out).ok, true);
		const person = await run(["deploy", "track", "--yes"]);
		assert.equal(person.code, 0);
		assert.match(person.output.out, /is deployed in/);
		assert.throws(() => JSON.parse(person.output.out));
	});

	test("an empty NO_DNA changes nothing", async () => {
		const run1 = await run(["deploy", "track", "--yes"], { env: { NO_DNA: "" } });
		assert.match(run1.output.out, /is deployed in/);
	});

	test("an explicit --no-json brings the text back", async () => {
		const result = await run(["deploy", "track", "--yes", "--no-json"], { env: AGENT });
		assert.equal(result.code, 0);
		assert.match(result.output.out, /is deployed in/);
	});

	test("--json and --no-json together are a usage error", async () => {
		const result = await run(["deploy", "track", "--json", "--no-json"], { env: AGENT });
		assert.equal(result.code, EXIT.usage);
		assert.equal(JSON.parse(result.output.out).code, "usage");
	});

	test("doctor's array and the other commands' objects both follow the default", async () => {
		const result = await run(["doctor", "track"], { env: AGENT });
		assert.ok(Array.isArray(JSON.parse(result.output.out)));
	});
});

describe("NO_DNA never asks and never answers yes", () => {
	test("without --yes it stops with the plan, even where a terminal could be asked", async () => {
		const result = await run(["deploy", "track", "--name", "gwcli-nodna"], {
			env: AGENT,
			interactive: true,
			answer: true,
		});
		assert.equal(result.code, EXIT["not-confirmed"]);
		const error = JSON.parse(result.output.out);
		assert.equal(error.ok, false);
		assert.equal(error.code, "needs-confirmation");
		assert.match(error.reason, /--yes/);
		assert.equal(error.accountId, "a1b2c3");
		assert.match(error.account, /Rehearsal/);
		assert.ok(Array.isArray(error.plan));
		assert.match(error.plan[0], /^Deploy Track /);
		assert.ok(error.plan.some((line: string) => /Worker\s+gwcli-nodna/.test(line)));
		assert.ok(error.plan.some((line: string) => /R2 bucket\s+gwcli-nodna-files/.test(line)));
		// Nothing was asked, and nothing in the account changed.
		assert.ok(!result.events.includes("confirm"));
		assert.deepEqual(changes(result.calls), []);
		assert.equal(result.cloud.workers.size, 0);
	});

	test("NO_DNA with whatever value is not a yes", async () => {
		for (const value of ["yes", "true", "1", "y"]) {
			const result = await run(["deploy", "id"], { env: { NO_DNA: value } });
			assert.equal(result.code, EXIT["not-confirmed"], value);
			assert.equal(JSON.parse(result.output.out).code, "needs-confirmation");
			assert.deepEqual(changes(result.calls), []);
		}
	});

	test("--yes is the only yes: with it the same command goes ahead", async () => {
		const result = await run(["deploy", "track", "--yes", "--name", "gwcli-nodna"], {
			env: AGENT,
			interactive: true,
		});
		assert.equal(result.code, 0);
		assert.ok(result.cloud.workers.has("gwcli-nodna"));
		assert.ok(!result.events.includes("confirm"));
	});

	test("with --no-json the refusal is words on stderr, and still exit 7", async () => {
		const result = await run(["deploy", "track", "--no-json"], { env: AGENT });
		assert.equal(result.code, EXIT["not-confirmed"]);
		assert.equal(result.output.out, "");
		assert.match(result.output.err, /gateweave: Nothing was created: NO_DNA is set/);
	});

	test("update's and connect's questions are refused the same way, with the plan", async () => {
		for (const operation of ["update", "connect"] as const) {
			const fake = fakeSystem({ env: AGENT, interactive: true, answer: true });
			homes.push(fake.home);
			await assert.rejects(
				confirm(fake.sys, false, operation, {
					account: "the Cloudflare account Rehearsal (a1b2c3)",
					accountId: "a1b2c3",
					lines: ["Update Track:", "  Worker  gateweave-track  (kept)"],
				}),
				(error: { code: string; exitCode: number; details: Record<string, unknown> }) => {
					assert.equal(error.code, "needs-confirmation");
					assert.equal(error.exitCode, 7);
					assert.deepEqual(error.details.plan, [
						"Update Track:",
						"  Worker  gateweave-track  (kept)",
					]);
					return true;
				},
			);
			assert.ok(!fake.events.includes("confirm"));
		}
	});

	test("a plan line never carries a name and password", async () => {
		const fake = fakeSystem({ env: AGENT });
		homes.push(fake.home);
		await assert.rejects(
			confirm(fake.sys, false, "connect", {
				account: "x",
				accountId: "a1b2c3",
				lines: ["ID at https://admin:pa55word-zz@id.example.com"],
			}),
			(error: { details: { plan: string[] } }) => {
				assert.doesNotMatch(error.details.plan.join(), /pa55word/);
				return true;
			},
		);
	});

	test("without NO_DNA the old behaviour is kept: a terminal is asked, no terminal is no-terminal", async () => {
		const asked = await run(["deploy", "track"], { interactive: true, answer: true });
		assert.equal(asked.code, 0);
		assert.ok(asked.events.includes("confirm"));
		const none = await run(["deploy", "track", "--json"], { interactive: false });
		assert.equal(JSON.parse(none.output.out).code, "no-terminal");
	});
});

describe("errors on stderr", () => {
	test("under NO_DNA the last line of stderr is the error as JSON, equal to stdout's", async () => {
		const result = await run(["deploy", "track", "--bogus"], { env: AGENT });
		assert.equal(result.code, EXIT.usage);
		const onStdout = JSON.parse(result.output.out);
		const onStderr = JSON.parse(lastLine(result.output.err));
		assert.deepEqual(onStderr, onStdout);
		assert.deepEqual(Object.keys(onStderr).slice(0, 3), ["ok", "code", "reason"]);
		assert.equal(onStderr.ok, false);
		assert.equal(result.output.err.trimEnd().split("\n").at(-1)?.startsWith("{"), true);
	});

	test("with --json alone the same line is written", async () => {
		const result = await run(["deploy", "track", "--json", "--bogus"]);
		assert.deepEqual(JSON.parse(lastLine(result.output.err)), JSON.parse(result.output.out));
	});

	test("without either, stdout stays empty and stderr has words", async () => {
		const result = await run(["deploy", "track", "--bogus"]);
		assert.equal(result.output.out, "");
		assert.match(result.output.err, /^gateweave: /);
	});

	test("the plan's address never shows credentials in the error", async () => {
		const result = await run(["doctor", "track", "--url", "admin:pa55word-zz@x"], { env: AGENT });
		assert.doesNotMatch(result.output.out + result.output.err, /pa55word/);
	});
});

describe("the command catalogue", () => {
	test("`help --json` prints every command, its options and the exit codes", async () => {
		const result = await run(["help", "--json"]);
		assert.equal(result.code, 0);
		const doc = JSON.parse(result.output.out);
		assert.equal(doc.ok, true);
		assert.equal(doc.name, "gateweave");
		assert.equal(doc.version, version());
		assert.deepEqual(
			doc.commands.map((command: { name: string }) => command.name),
			COMMAND_LIST,
		);
		const deploy = doc.commands.find(
			(command: { name: string }) => command.name === "deploy track",
		);
		assert.deepEqual(Object.keys(deploy.options[0]), [
			"flag",
			"short",
			"value",
			"default",
			"env",
			"description",
		]);
		const byFlag = (flag: string) =>
			deploy.options.find((option: { flag: string }) => option.flag === flag);
		assert.equal(byFlag("--yes").short, "-y");
		assert.equal(byFlag("--name").default, "gateweave-track");
		assert.equal(byFlag("--account").env, "CLOUDFLARE_ACCOUNT_ID");
		assert.equal(byFlag("--json").value, null);
		assert.ok(byFlag("--no-json"));
		assert.deepEqual(
			doc.exitCodes.map((entry: { code: number }) => entry.code),
			[0, ...Object.values(EXIT)],
		);
		for (const entry of doc.exitCodes) {
			assert.equal(typeof entry.name, "string");
			assert.ok(entry.meaning.length > 0);
		}
		assert.ok(doc.environment.some((entry: { name: string }) => entry.name === "NO_DNA"));
		assert.deepEqual(result.calls, []);
	});

	test("under NO_DNA `help` and `--help` give the catalogue without --json", async () => {
		const bare = await run(["help"], { env: AGENT });
		assert.equal(JSON.parse(bare.output.out).commands.length, COMMAND_LIST.length);
		const one = await run(["doctor", "id", "--help"], { env: AGENT });
		assert.deepEqual(
			JSON.parse(one.output.out).commands.map((command: { name: string }) => command.name),
			["doctor id"],
		);
		assert.equal(one.output.err, "");
		const text = await run(["doctor", "id", "--help", "--no-json"], { env: AGENT });
		assert.equal(text.output.out, "");
		assert.match(text.output.err, /^Usage: gateweave doctor id/);
	});

	test("`help <command>` and an unknown name", async () => {
		const one = await run(["help", "update", "id", "--json"]);
		assert.equal(JSON.parse(one.output.out).commands[0].name, "update id");
		const bad = await run(["help", "nope", "--json"]);
		assert.equal(bad.code, EXIT.usage);
	});

	test("without --json the command list is text on stdout and one command's help on stderr", async () => {
		const help = await run(["help"]);
		assert.equal(help.code, 0);
		assert.equal(help.output.err, "");
		assert.match(help.output.out, /help --json/);
		const flag = await run(["deploy", "track", "--help"]);
		assert.equal(flag.output.out, "");
		assert.match(flag.output.err, /^Usage: gateweave deploy track \[options\]/);
	});

	test("`gateweave`, `gateweave --help` and `gateweave help` print the same list of every command on stdout", async () => {
		const listed = await run(["help"]);
		assert.equal(listed.output.out, commandListText());
		for (const name of COMMAND_LIST)
			assert.match(listed.output.out, new RegExp(`^  ${name} `, "m"));
		for (const argv of [[], ["--help"], ["-h"], ["--no-json"]]) {
			const result = await run(argv);
			assert.equal(result.code, 0, argv.join(" "));
			assert.equal(result.output.out, listed.output.out, argv.join(" "));
			assert.equal(result.output.err, "", argv.join(" "));
			assert.doesNotMatch(result.output.out, /Usage: gateweave deploy track/, argv.join(" "));
			assert.deepEqual(result.calls, [], argv.join(" "));
		}
	});

	test("with --json or NO_DNA a bare `gateweave` and `--help` give the whole catalogue", async () => {
		for (const [argv, options] of [
			[["--json"], {}],
			[["--help", "--json"], {}],
			[[], { env: AGENT }],
			[["--help"], { env: AGENT }],
		] as const) {
			const result = await run([...argv], options);
			assert.equal(result.code, 0);
			assert.deepEqual(JSON.parse(result.output.out), catalogue(version()));
			assert.equal(result.output.err, "");
		}
	});

	test("an unknown command names every command and leaves out deploy track's help", async () => {
		for (const argv of [["deploy", "tracks"], ["nope"], ["doctor", "all", "--help"]]) {
			const result = await run(argv);
			assert.equal(result.code, EXIT.usage, argv.join(" "));
			assert.equal(result.output.out, "", argv.join(" "));
			assert.match(
				result.output.err,
				/^gateweave: This version knows these commands:/,
				argv.join(" "),
			);
			for (const name of COMMAND_LIST)
				assert.ok(result.output.err.includes(`\`gateweave ${name}\``), name);
			assert.match(result.output.err, /gateweave help/);
			assert.doesNotMatch(result.output.err, /Usage: gateweave deploy track/, argv.join(" "));
		}
	});

	test("an option without a command is a usage error with the command list, not deploy track's help", async () => {
		for (const argv of [["--yes"], ["--bogus"], ["--name", "x"]]) {
			const result = await run(argv);
			assert.equal(result.code, EXIT.usage, argv.join(" "));
			assert.ok(result.output.err.includes("Commands:\n  deploy track "), argv.join(" "));
			assert.doesNotMatch(result.output.err, /Usage: gateweave deploy track/, argv.join(" "));
			assert.deepEqual(result.calls, [], argv.join(" "));
		}
	});

	test("an unknown option after a command shows that command's help", async () => {
		const result = await run(["doctor", "id", "--bogus"]);
		assert.equal(result.code, EXIT.usage);
		assert.match(result.output.err, /Usage: gateweave doctor id \[options\]/);
		assert.doesNotMatch(result.output.err, /Usage: gateweave deploy track/);
	});

	test("the help text and the catalogue are made from the same options", async () => {
		for (const spec of COMMAND_SPECS) {
			const help = (await run([...spec.name.split(" "), "--help"])).output.err;
			assert.equal(help, usageOf(spec.name));
			const entry = catalogue("0.0.0", spec.name).commands[0];
			for (const option of entry?.options ?? []) {
				assert.ok(help.includes(option.flag), `${spec.name} ${option.flag}`);
				if (option.default) {
					assert.ok(
						help.toLowerCase().includes("default:") ||
							// Every default is stated in the option's own words.
							help.includes(option.default),
						`${spec.name} default of ${option.flag}`,
					);
				}
				if (option.env) assert.ok(help.includes(option.env), `${spec.name} ${option.env}`);
			}
		}
	});

	test("every command in the list has a specification, and the reverse", () => {
		assert.deepEqual(
			COMMAND_SPECS.map(({ name }) => name),
			COMMAND_LIST,
		);
	});
});

describe("the README", () => {
	const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");

	test("has an agents section and a row for every exit code", () => {
		assert.match(readme, /^## For AI agents \(NO_DNA\)$/m);
		for (const code of Object.values(EXIT)) {
			assert.match(readme, new RegExp(`^\\| ${code} +\\|`, "m"), `exit code ${code}`);
		}
	});
});
