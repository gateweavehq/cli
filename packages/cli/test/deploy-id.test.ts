import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { main } from "../src/main.ts";
import { recordPath } from "../src/record.ts";
import { type FakeOptions, fakeSystem, RELEASE, readsOnly } from "./fake.ts";

const homes: string[] = [];
after(() => {
	for (const home of homes) rmSync(home, { recursive: true, force: true });
});

async function deploy(args: string[], options: FakeOptions = {}, fake = fakeSystem(options)) {
	homes.push(fake.home);
	const code = await main(["deploy", "id", ...args], fake.sys);
	const result =
		args.includes("--json") && fake.output.out ? JSON.parse(fake.output.out) : undefined;
	return { code, result, ...fake };
}

describe("gateweave deploy id", () => {
	test("a successful deploy without creation evidence leaves the database and queue unclaimed", async () => {
		const fake = fakeSystem();
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			if (!args.includes("run") || !args.includes("deploy")) return result;
			return {
				...result,
				stdout: result.stdout
					.split("\n")
					.filter(
						(line) =>
							!line.includes("Creating new Queue") &&
							!line.includes("LOGOUTS provisioned") &&
							!line.includes("Creating new D1 Database") &&
							!line.includes("DB provisioned"),
					)
					.join("\n"),
			};
		};
		const name = "gwcli-s6-ev1dnc";
		const { code, result } = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(code, 9);
		assert.equal(result.code, "creation-unverified");
		assert.match(result.reason, /creation evidence in Cloudflare/);
		const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.databaseId, null);
		assert.equal(record.queueId, null);
	});

	test("an independently created matching queue is not recorded as the CLI's", async () => {
		const fake = fakeSystem();
		const name = "gwcli-s6-q0raced";
		const queue = `${name}-logouts`;
		const run = fake.sys.run;
		let injected = false;
		fake.sys.run = async (command, args, options) => {
			if (!injected && args.includes("run") && args.includes("deploy")) {
				injected = true;
				fake.cloud.queues.add(queue);
			}
			return run(command, args, options);
		};
		const { code, result } = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(code, 9);
		assert.equal(result.code, "creation-unverified");
		const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.queueId, null);
		fake.output.out = "";
		const second = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(second.code, 6);
		assert.equal(second.result.code, "name-taken");
	});

	test("deploys ID and names its Worker, database, queue and Durable Object", async () => {
		const { code, result, cloud } = await deploy(["--name", "gwcli-s6-a1b2c3", "--yes", "--json"]);
		assert.equal(code, 0);
		assert.equal(result.product, "id");
		assert.equal(result.release, RELEASE);
		assert.equal(result.worker, "gwcli-s6-a1b2c3");
		assert.deepEqual(result.database, {
			name: "gwcli-s6-a1b2c3",
			id: "uuid-gwcli-s6-a1b2c3",
		});
		assert.equal(result.queue, "gwcli-s6-a1b2c3-logouts");
		assert.deepEqual(result.durableObjects, ["RateLimiter"]);
		assert.equal(result.address, "https://gwcli-s6-a1b2c3.rehearsal.workers.dev");
		assert.match(
			result.next,
			/Open https:\/\/gwcli-s6-a1b2c3\.rehearsal\.workers\.dev\/signup now/,
		);
		assert.deepEqual([...cloud.queues], ["gwcli-s6-a1b2c3-logouts"]);
	});

	test("the plan lists the queue before anything is created", async () => {
		const { code, output, cloud } = await deploy(["--name", "gwcli-s6-p1an5e"]);
		assert.equal(code, 7);
		assert.match(output.err, /Queue\s+gwcli-s6-p1an5e-logouts/);
		assert.equal(cloud.workers.size, 0);
		assert.equal(cloud.databases.size, 0);
		assert.equal(cloud.queues.size, 0);
	});

	test("a taken queue name is refused before anything is created", async () => {
		const { code, output, cloud } = await deploy(["--name", "gwcli-s6-taken0", "--yes"], {
			queues: ["gwcli-s6-taken0-logouts"],
		});
		assert.equal(code, 6);
		assert.match(output.err, /the Queue gwcli-s6-taken0-logouts already exists/);
		assert.match(output.err, /Nothing was changed/);
		assert.equal(cloud.workers.size, 0);
		assert.equal(cloud.databases.size, 0);
		assert.deepEqual([...cloud.queues], ["gwcli-s6-taken0-logouts"]);
	});

	test("refuses to deploy when the queue lookup cannot verify the name", async () => {
		const { code, output, cloud } = await deploy(["--name", "gwcli-s6-down", "--yes"], {
			queueLookupError: "The Cloudflare API is unavailable.",
		});
		assert.equal(code, 3);
		assert.match(output.err, /Could not verify Queue gwcli-s6-down-logouts/);
		assert.equal(cloud.workers.size, 0);
		assert.equal(cloud.databases.size, 0);
	});

	test("checks an existing deployment again and refuses a queue recreated under the same name", async () => {
		const args = ["--name", "gwcli-s6-rerun", "--yes"];
		const fake = fakeSystem();
		const first = await deploy(args, {}, fake);
		assert.equal(first.code, 0);
		assert.equal(await main(["deploy", "id", ...args], fake.sys), 0);

		fake.cloud.queueIds.set("gwcli-s6-rerun-logouts", "0123456789abcdef0123456789abcdef");
		assert.equal(await main(["deploy", "id", ...args], fake.sys), 6);
		assert.match(fake.output.err, /the Queue gwcli-s6-rerun-logouts already exists/);
		assert.equal(fake.calls.filter(({ argv }) => argv.at(-1) === "deploy").length, 1);
	});

	test("uses gateweave-id as its default name", async () => {
		const { code, result } = await deploy(["--yes", "--json"]);
		assert.equal(code, 0);
		assert.equal(result.worker, "gateweave-id");
		assert.equal(result.queue, "gateweave-id-logouts");
	});

	test("accepts the longest name whose queue fits Cloudflare's limit", async () => {
		const name = "a".repeat(55);
		const { code, result } = await deploy(["--name", name, "--yes", "--json"]);
		assert.equal(code, 0);
		assert.equal(result.queue, `${name}-logouts`);
	});

	test("rejects a name whose queue would exceed Cloudflare's limit before any call", async () => {
		const { code, result, calls } = await deploy(["--name", "a".repeat(56), "--yes", "--json"]);
		assert.equal(code, 2);
		assert.equal(result.code, "bad-name");
		assert.match(result.reason, /at most 55 characters for ID/);
		assert.match(result.reason, /logout Queue/);
		assert.deepEqual(calls, []);
	});

	test("rejects Track's --no-attachments before running commands or making requests", async (t) => {
		const fake = fakeSystem();
		const fetch = t.mock.method(fake.sys, "fetch");
		const { code, result, calls } = await deploy(["--no-attachments", "--json"], {}, fake);
		assert.equal(code, 2);
		assert.equal(result.code, "usage");
		assert.match(result.reason, /has no option --no-attachments/);
		assert.deepEqual(calls, []);
		assert.equal(fetch.mock.callCount(), 0);
	});

	test("uses ID's outside checks and first-owner next step", async () => {
		const { code, result } = await deploy(["--name", "gwcli-s6-check", "--yes", "--json"]);
		assert.equal(code, 0);
		assert.deepEqual(
			result.checks.map((check: { name: string }) => check.name),
			["the sign-up page answers and is ID's", "accounts are looked up"],
		);
		assert.match(result.next, /whoever reaches it first owns it/);
	});

	test("a queue created after the yes is refused before deploy", async () => {
		const { code, output, calls } = await deploy(["--name", "gwcli-s6-race00"], {
			interactive: true,
			answer: true,
			queueAfterConfirm: "gwcli-s6-race00-logouts",
		});
		assert.equal(code, 6);
		assert.match(output.err, /appeared while this run was preparing/);
		assert.equal(calls.filter(({ argv }) => argv.at(-1) === "deploy").length, 0);
	});

	test("a record for ID does not let Track reuse the deployment", async () => {
		const fake = fakeSystem();
		const first = await deploy(["--name", "gwcli-s6-cross", "--yes"], {}, fake);
		assert.equal(first.code, 0);
		const code = await main(["deploy", "track", "--name", "gwcli-s6-cross", "--yes"], fake.sys);
		assert.equal(code, 6);
		assert.match(fake.output.err, /this tool did not make/);
	});

	test("an API token in deploy output is not shown", async () => {
		const token = "cf-test-token-1234567890";
		const { code, output } = await deploy(["--name", "gwcli-s6-leak0", "--yes"], {
			env: { CLOUDFLARE_API_TOKEN: token },
			deployError: `Wrangler failed with token ${token}`,
		});
		assert.equal(code, 8);
		assert.ok(!output.err.includes(token));
		assert.match(output.err, /\[secret\]/);
	});

	test("a generated auth secret assignment in deploy output is not shown", async () => {
		const { code, output } = await deploy(["--name", "gwcli-s6-leak1", "--yes"], {
			deployError: '{"BETTER_AUTH_SECRET":"generated-secret-value"}',
		});
		assert.equal(code, 8);
		assert.ok(!output.err.includes("generated-secret-value"));
	});

	test("Wrangler's OAuth token is not shown in a lookup error or JSON reason", async () => {
		const token = "wrangler-oauth-token-1234567890";
		const fake = fakeSystem({ queueLookupError: `OAuth failure: ${token}` });
		mkdirSync(join(fake.home, ".wrangler", "config"), { recursive: true });
		writeFileSync(
			join(fake.home, ".wrangler", "config", "default.toml"),
			`oauth_token = "${token}"\n`,
		);
		const code = await main(
			["deploy", "id", "--name", "gwcli-s6-leak2", "--yes", "--json"],
			fake.sys,
		);
		assert.equal(code, 3);
		assert.ok(!fake.output.out.includes(token));
		assert.ok(!fake.output.err.includes(token));
		assert.match(fake.output.out, /\[secret\]/);
	});

	test("--help shows deploy id usage, not Track's", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["deploy", "id", "--help"], fake.sys), 0);
		assert.match(fake.output.err, /gateweave deploy id/);
		assert.match(fake.output.err, /Default: gateweave-id/);
		assert.doesNotMatch(fake.output.err, /--no-attachments/);
	});

	// The fixes that keep names, emails and raw text out of Track's paths hold for ID as well.
	const HOLDER = { id: "test-account-1", name: "Holder's Account" };

	test("an address that only starts like a workers.dev address is not taken for ID", async () => {
		for (const [what, change] of [
			["a spoofed host suffix", (text: string) => `${text.trimEnd()}.example.org\n`],
			[
				"an address inside another URL's path",
				(text: string) =>
					text.replace(
						/ {2}https:\/\/\S+/,
						"  https://example.org/go/https://gwcli-s6-addr00.x.workers.dev/",
					),
			],
		] as const) {
			const fake = fakeSystem();
			const run = fake.sys.run;
			fake.sys.run = async (command, args, options) => {
				const result = await run(command, args, options);
				return args.includes("run") && args.includes("deploy")
					? { ...result, stdout: change(result.stdout) }
					: result;
			};
			const { code, result } = await deploy(
				["--name", "gwcli-s6-addr00", "--yes", "--json"],
				{},
				fake,
			);
			assert.equal(code, 9, what);
			assert.equal(result.code, "address-unknown", what);
		}
	});

	for (const [text, why] of [
		["[null]", "an entry that is null"],
		["[holder@example.invalid", "text that does not parse"],
	] as const) {
		test(`a D1 listing with ${why} is unreadable for ID, exit 3, and is not quoted`, async () => {
			for (const args of [
				["--yes", "--json", "--no-account-name"],
				["--yes", "--no-account-name"],
			]) {
				const fake = fakeSystem({ accounts: [HOLDER] });
				const run = fake.sys.run;
				fake.sys.run = async (command, uses, options) =>
					uses.includes("d1") && uses.includes("list")
						? { status: 0, stdout: text, stderr: "" }
						: run(command, uses, options);
				const { code } = await deploy(args, {}, fake);
				assert.equal(code, 3);
				const shown = fake.output.out + fake.output.err;
				assert.match(shown, /listing could not be read/);
				assert.doesNotMatch(shown, /holder@example\.invalid|Unexpected token/);
			}
		});
	}

	test("with --no-account-name, an email in a failed queue lookup is hidden in both outputs", async () => {
		for (const args of [
			["--yes", "--json", "--no-account-name"],
			["--yes", "--no-account-name"],
		]) {
			const { code, output } = await deploy(args, {
				accounts: [HOLDER],
				queueLookupError: "denied for holder@example.invalid",
			});
			assert.equal(code, 3);
			assert.doesNotMatch(output.out + output.err, /holder@example\.invalid/);
			assert.match(
				output.out + output.err,
				/Could not verify Queue gateweave-id-logouts: denied for \[email\]/,
			);
		}
	});

	test("an email in ID's own deploy output is hidden with --no-account-name", async () => {
		const { output } = await deploy(["--yes", "--no-account-name"], {
			accounts: [HOLDER],
			deployError: "✘ [ERROR] denied for holder@example.invalid\n",
		});
		assert.doesNotMatch(output.out + output.err, /holder@example\.invalid/);
		assert.match(output.err, /denied for \[email\]/);
	});

	test("an account named like the queue answer's own words does not change what ID's queue lookup finds", async () => {
		// Redacting before parsing would turn "Queue ID:" or "does not exist." into a name placeholder.
		const taken = await deploy(
			["--name", "gwcli-s6-qid000", "--yes", "--json", "--no-account-name"],
			{
				accounts: [{ id: "test-account-1", name: "Queue ID" }],
				queues: ["gwcli-s6-qid000-logouts"],
			},
		);
		assert.equal(taken.code, 6);
		assert.equal(taken.result.code, "name-taken");

		const free = await deploy(
			["--name", "gwcli-s6-qid001", "--yes", "--json", "--no-account-name"],
			{
				accounts: [{ id: "test-account-1", name: "does not exist" }],
			},
		);
		assert.equal(free.code, 0, free.output.err);
		assert.equal(free.result.queue, "gwcli-s6-qid001-logouts");
	});

	test("an API token in a failed queue lookup stays hidden when the account name may show", async () => {
		const token = "cf-test-token-1234567890";
		const { code, output } = await deploy(["--yes", "--json"], {
			env: { CLOUDFLARE_API_TOKEN: token },
			queueLookupError: `denied for ${token}`,
		});
		assert.equal(code, 3);
		assert.doesNotMatch(output.out + output.err, /cf-test-token-1234567890/);
		assert.match(output.out, /denied for \[secret\]/);
	});

	for (const [path, text] of [
		["package.json", "{not json"],
		["wrangler.jsonc", "null"],
	] as const) {
		test(`unreadable ID release metadata (${path}: ${text}) is exit 3 and names ID`, async () => {
			const fake = fakeSystem();
			const fetch = fake.sys.fetch;
			fake.sys.fetch = async (url, request) =>
				url.endsWith(`/id/${RELEASE}/${path}`)
					? { status: 200, headers: {}, text }
					: fetch(url, request);
			const { code, result, calls } = await deploy(["--yes", "--json"], {}, fake);
			assert.equal(code, 3);
			assert.equal(result.code, "release-unreadable");
			assert.match(result.reason, new RegExp(`Could not read ${path} of ID ${RELEASE}`));
			assert.deepEqual(
				calls.filter((call) => !readsOnly(call)),
				[],
			);
		});
	}

	test("a damaged record of deployments stops deploy id without quoting it", async () => {
		const fake = fakeSystem({ accounts: [HOLDER] });
		mkdirSync(dirname(recordPath(fake.sys)), { recursive: true });
		writeFileSync(recordPath(fake.sys), "[holder@example.invalid");
		const { code, result } = await deploy(["--yes", "--json", "--no-account-name"], {}, fake);
		assert.equal(code, 3);
		assert.equal(result.code, "record-unreadable");
		assert.doesNotMatch(fake.output.out + fake.output.err, /holder@example\.invalid/);
	});

	test("account-selection errors never show a secret that an account name holds, for ID", async () => {
		const token = "cf-test-token-1234567890";
		const { code, result } = await deploy(["--yes", "--json"], {
			accounts: [
				{ id: "test-account-1", name: `Account ${token}` },
				{ id: "test-account-2", name: "Second" },
			],
			env: { CLOUDFLARE_API_TOKEN: token },
		});
		assert.equal(code, 4);
		assert.doesNotMatch(result.reason, /cf-test-token-1234567890/);
		assert.match(result.reason, /Account \[secret\]/);
	});

	test("an address after a ( inside another URL's path is not taken for ID", async () => {
		const fake = fakeSystem();
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			return args.includes("run") && args.includes("deploy")
				? {
						...result,
						stdout: result.stdout.replace(
							/ {2}https:\/\/\S+/,
							"  https://other.example/x(https://gwcli-s6-paren0.rehearsal.workers.dev/",
						),
					}
				: result;
		};
		const { code, result } = await deploy(
			["--name", "gwcli-s6-paren0", "--yes", "--json"],
			{},
			fake,
		);
		assert.equal(code, 9);
		assert.equal(result.code, "address-unknown");
	});

	for (const [what, answer] of [
		["another queue's name", "Queue Name: some-other-queue\nQueue ID: abc123def456\n"],
		["no name at all", "Queue ID: abc123def456\n"],
		[
			"a blank id followed by the next label",
			"Queue Name: gwcli-s6-qread-logouts\nQueue ID:\nCreated On: today\n",
		],
		["an id that is not id-shaped", "Queue Name: gwcli-s6-qread-logouts\nQueue ID: ***\n"],
		["the id undefined", "Queue Name: gwcli-s6-qread-logouts\nQueue ID: undefined\n"],
		["an id of 31 hex digits", `Queue Name: gwcli-s6-qread-logouts\nQueue ID: ${"a".repeat(31)}\n`],
		[
			"an id of upper case hex",
			`Queue Name: gwcli-s6-qread-logouts\nQueue ID: ${"A".repeat(32)}\n`,
		],
		[
			"an id that is a name",
			"Queue Name: gwcli-s6-qread-logouts\nQueue ID: uuid-gwcli-s6-qread-logouts\n",
		],
		["nothing readable", "Something else\n"],
	] as const) {
		test(`a queue answer with ${what} is unreadable, exit 3, not a taken name`, async () => {
			const fake = fakeSystem({ queues: ["gwcli-s6-qread-logouts"] });
			const run = fake.sys.run;
			fake.sys.run = async (command, args, options) =>
				args.includes("queues") && args.includes("info")
					? { status: 0, stdout: answer, stderr: "" }
					: run(command, args, options);
			const { code, result } = await deploy(
				["--name", "gwcli-s6-qread", "--yes", "--json"],
				{},
				fake,
			);
			assert.equal(code, 3);
			assert.equal(result.code, "lookup-failed");
			assert.match(result.reason, /Could not verify Queue gwcli-s6-qread-logouts/);
			assert.equal(fake.calls.filter(({ argv }) => argv.at(-1) === "deploy").length, 0);
		});
	}

	test("a record that cannot be read for another reason is exit 3 for ID too", async () => {
		const fake = fakeSystem();
		mkdirSync(recordPath(fake.sys), { recursive: true });
		const { code, result } = await deploy(["--yes", "--json"], {}, fake);
		assert.equal(code, 3);
		assert.equal(result.code, "record-unreadable");
	});

	for (const [what, text] of [
		["a null binding", '{ "durable_objects": { "bindings": [null] } }'],
		["bindings that are null", '{ "durable_objects": { "bindings": null } }'],
		["a binding that is a list", '{ "durable_objects": { "bindings": [[]] } }'],
	] as const) {
		test(`ID release metadata with ${what} is exit 3`, async () => {
			const fake = fakeSystem();
			const fetch = fake.sys.fetch;
			fake.sys.fetch = async (url, request) =>
				url.endsWith(`/id/${RELEASE}/wrangler.jsonc`)
					? { status: 200, headers: {}, text }
					: fetch(url, request);
			const { code, result } = await deploy(["--yes", "--json"], {}, fake);
			assert.equal(code, 3);
			assert.equal(result.code, "release-unreadable");
			assert.match(result.reason, /of ID /);
		});
	}
});
