import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { parse } from "jsonc-parser";
import { CHECK_NAMES } from "../src/checks.ts";
import {
	accountNameStreamFilter,
	hideAccountNames,
	hideSecrets,
	workersDevAddress,
} from "../src/deploy-track.ts";
import { main } from "../src/main.ts";
import { cacheDir } from "../src/paths.ts";
import { RECORD_FIELDS, recordPath } from "../src/record.ts";
import { readPins } from "../src/release.ts";
import { type Call, type FakeOptions, fakeSystem, PNPM, RELEASE, readsOnly } from "./fake.ts";

const homes: string[] = [];
after(() => {
	for (const home of homes) rmSync(home, { recursive: true, force: true });
});

async function deploy(args: string[], options: FakeOptions = {}, fake = fakeSystem(options)) {
	homes.push(fake.home);
	const code = await main(["deploy", "track", ...args], fake.sys);
	const result = args.includes("--json") ? JSON.parse(fake.output.out) : undefined;
	return { code, result, ...fake };
}

const line = (call: Call) => call.argv.slice(1).join(" ");

describe("gateweave deploy track", () => {
	test("deploys into an empty account through Track's own deploy and says what it made", async () => {
		const { code, result, calls, cloud } = await deploy([
			"--name",
			"gwcli-s1-a1b2c3",
			"--yes",
			"--json",
		]);
		assert.equal(code, 0);
		assert.deepEqual(result, {
			ok: true,
			product: "track",
			release: RELEASE,
			account: { id: "a1b2c3", name: "Rehearsal" },
			address: "https://gwcli-s1-a1b2c3.rehearsal.workers.dev",
			worker: "gwcli-s1-a1b2c3",
			database: { name: "gwcli-s1-a1b2c3", id: "uuid-gwcli-s1-a1b2c3" },
			bucket: "gwcli-s1-a1b2c3-files",
			durableObjects: ["WorkspaceDO", "RateLimiter"],
			secrets: [{ name: "BETTER_AUTH_SECRET", set: true, shown: false }],
			deployedNow: true,
			checks: CHECK_NAMES.map((name) => ({ name, ok: true, detail: "passed" })),
			next: result.next,
		});
		assert.match(result.next, /first account/);
		assert.match(result.next, /BETTER_AUTH_URL/);
		assert.deepEqual([...cloud.workers], ["gwcli-s1-a1b2c3"]);

		// Every Cloudflare call is made in the account shown, after the account was known.
		const cloudflare = calls.filter((call) =>
			/wrangler@\S+ (?!whoami)|pnpm@\S+ run deploy/.test(line(call)),
		);
		assert.ok(cloudflare.length > 0);
		assert.ok(cloudflare.every((call) => call.accountId === "a1b2c3"));
	});

	test("a successful deploy without creation evidence leaves the resources unclaimed", async () => {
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
							!line.includes("Creating new D1 Database") &&
							!line.includes("DB provisioned") &&
							!line.includes("Created the R2 bucket"),
					)
					.join("\n"),
			};
		};
		const name = "gwcli-s1-ev1dnc";
		const { code, result } = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(code, 9);
		assert.equal(result.code, "creation-unverified");
		assert.match(result.reason, /creation evidence in Cloudflare/);
		const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.databaseId, null);
		assert.equal(record.bucketCreated, false);
	});

	for (const [what, claim, create] of [
		[
			"D1 database",
			(record: { databaseId: string | null }) => record.databaseId === null,
			(cloud: ReturnType<typeof fakeSystem>["cloud"], name: string) => {
				cloud.databases.set(name, "someone-elses-uuid");
			},
		],
		[
			"R2 bucket",
			(record: { bucketCreated: boolean }) => record.bucketCreated === false,
			(cloud: ReturnType<typeof fakeSystem>["cloud"], name: string) => {
				cloud.buckets.add(`${name}-files`);
			},
		],
	] as const) {
		test(`an independently created matching ${what} is not recorded as the CLI's`, async () => {
			const fake = fakeSystem();
			const name = `gwcli-s1-${what === "D1 database" ? "d1rac3" : "r2rac3"}`;
			const run = fake.sys.run;
			let injected = false;
			fake.sys.run = async (command, args, options) => {
				if (!injected && args.includes("run") && args.includes("deploy")) {
					injected = true;
					create(fake.cloud, name);
				}
				return run(command, args, options);
			};
			const { code, result } = await deploy(["--name", name, "--yes", "--json"], {}, fake);
			assert.equal(code, 9);
			assert.equal(result.code, "creation-unverified");
			const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
			assert.equal(claim(record), true);
			fake.output.out = "";
			const second = await deploy(["--name", name, "--yes", "--json"], {}, fake);
			assert.equal(second.code, 6);
			assert.equal(second.result.code, "name-taken");
		});
	}

	test("an install that never answers is a deploy failure, not a wait", async () => {
		const { code, result, output } = await deploy(["--yes", "--json"], {
			hangs: ["install --frozen-lockfile"],
		});
		assert.equal(code, 8);
		assert.equal(result.code, "install-failed");
		assert.match(result.reason, /dependencies failed/);
		assert.match(output.err, /produced no output/);
	});

	test("a deploy that never answers is a deploy failure, not a wait", async () => {
		const { code, result, output } = await deploy(["--yes", "--json"], {
			hangs: ["run deploy"],
		});
		assert.equal(code, 8);
		assert.equal(result.code, "deploy-failed");
		assert.match(result.reason, /deploy stopped/);
		assert.match(output.err, /produced no output/);
	});

	test("a sign-in check that never answers is a requirement, not a sign-out", async () => {
		const { code, result } = await deploy(["--yes", "--json"], { hangs: ["whoami"] });
		assert.equal(code, 3);
		assert.equal(result.code, "wrangler-unresponsive");
		assert.match(result.reason, /did not answer while checking/);
	});

	test("the only deploy step is Track's `pnpm run deploy`", async () => {
		const { calls, sys } = await deploy(["--yes", "--json"]);
		const changes = calls.filter((call) => !readsOnly(call));
		assert.deepEqual(
			changes.map((call) =>
				call.argv
					.slice(call.argv[0] === "git" ? 1 : 2)
					.join(" ")
					.replace(join(cacheDir(sys), "track", `${RELEASE}-gateweave-track`), "<cache>"),
			),
			[
				`-c advice.detachedHead=false clone --depth 1 --branch ${RELEASE} https://github.com/gateweavehq/track.git <cache>`,
				`--yes pnpm@${PNPM} install --frozen-lockfile`,
				`--yes pnpm@${PNPM} run deploy`,
			],
		);
		for (const call of calls) {
			const text = line(call);
			assert.doesNotMatch(
				text,
				/wrangler@\S+ (deploy|versions|d1 (create|migrations)|r2 bucket create|secret (put|bulk))/,
			);
			assert.doesNotMatch(text, /--secrets-file/);
		}
	});

	test("writes only the chosen names into the release's wrangler.jsonc", async () => {
		const fake = fakeSystem();
		await deploy(["--name", "gwcli-s1-000001", "--yes"], {}, fake);
		const clone = fake.calls.find((call) => call.argv.includes("clone"));
		const checkout = clone?.argv.at(-1) ?? "";
		const config = parse(readFileSync(join(checkout, "wrangler.jsonc"), "utf8"));
		assert.equal(config.name, "gwcli-s1-000001");
		assert.equal(config.d1_databases[0].database_name, "gwcli-s1-000001");
		assert.equal(config.r2_buckets[0].bucket_name, "gwcli-s1-000001-files");
		assert.equal(config.env.cloud.name, "gateweave-track");
		assert.equal(checkout, join(cacheDir(fake.sys), "track", `${RELEASE}-gwcli-s1-000001`));
		assert.ok(checkout.startsWith(fake.home));
	});

	for (const [what, taken] of [
		["a Worker", { workers: ["gwcli-s1-taken1"] }],
		["a D1 database", { databases: ["gwcli-s1-taken1"] }],
		["an R2 bucket", { buckets: ["gwcli-s1-taken1-files"] }],
	] as const) {
		test(`refuses a name when ${what} of that name exists, before changing anything`, async () => {
			const { code, result, calls, events } = await deploy(
				["--name", "gwcli-s1-taken1", "--yes", "--json"],
				taken,
			);
			assert.equal(code, 6);
			assert.equal(result.ok, false);
			assert.equal(result.code, "name-taken");
			assert.match(result.reason, /gwcli-s1-taken1/);
			assert.ok(calls.length > 0);
			assert.deepEqual(
				calls.filter((call) => !readsOnly(call)),
				[],
			);
			assert.ok(!events.includes("confirm"));
		});
	}

	test("without a terminal and without --yes it stops at once, having changed nothing", async () => {
		const { code, result, calls, events } = await deploy(["--json"], { interactive: false });
		assert.equal(code, 7);
		assert.deepEqual({ ok: result.ok, code: result.code }, { ok: false, code: "no-terminal" });
		assert.deepEqual(
			calls.filter((call) => !readsOnly(call)),
			[],
		);
		assert.ok(!events.includes("confirm"));
		assert.ok(!events.some((event) => event.startsWith("sleep")));
	});

	test("asks before changing anything, and nothing changes before the yes", async () => {
		const { code, events, calls } = await deploy([], { interactive: true, answer: true });
		assert.equal(code, 0);
		const yes = events.indexOf("confirm");
		assert.ok(yes > 0);
		const callsBefore = events.slice(0, yes).filter((event) => event.startsWith("run ")).length;
		assert.ok(callsBefore > 0);
		for (const call of calls.slice(0, callsBefore)) assert.ok(readsOnly(call), line(call));
		assert.ok(
			!readsOnly(calls[callsBefore] as Call),
			"the first call after the yes changes something",
		);
	});

	test("a no changes nothing", async () => {
		const { code, calls, output } = await deploy([], { interactive: true, answer: false });
		assert.equal(code, 7);
		assert.deepEqual(
			calls.filter((call) => !readsOnly(call)),
			[],
		);
		assert.match(output.err, /Nothing was created/);
	});

	test("asks to create, in deploy's own words", async () => {
		const { questions } = await deploy([], { interactive: true, answer: false });
		assert.deepEqual(questions, ["Create these? [y/N] "]);
	});

	test("points a recorded deployment at another release to the update command", async () => {
		const fake = fakeSystem();
		await deploy(["--name", "gwcli-s1-abcd12", "--yes", "--json"], {}, fake);
		fake.output.out = "";
		const { code, result } = await deploy(
			["--name", "gwcli-s1-abcd12", "--release", "v0.49.0", "--yes", "--json"],
			{},
			fake,
		);
		assert.equal(code, 2);
		assert.equal(result.code, "release-differs");
		assert.match(result.reason, /gateweave update track/);
		assert.doesNotMatch(result.reason, /cannot do yet/);
	});

	test("the plan names the account, the release and every resource before the question", async () => {
		const { output } = await deploy(["--name", "gwcli-s1-abcdef"], {
			interactive: true,
			answer: false,
		});
		for (const text of [
			"Rehearsal (a1b2c3)",
			RELEASE,
			"gwcli-s1-abcdef",
			"gwcli-s1-abcdef-files",
			"WorkspaceDO, RateLimiter",
			"BETTER_AUTH_SECRET",
		]) {
			assert.ok(output.err.includes(text), text);
		}
	});

	test("with several accounts and none chosen it stops and lists them", async () => {
		const accounts = [
			{ id: "1111", name: "First" },
			{ id: "2222", name: "Second" },
		];
		const { code, result, calls } = await deploy(["--yes", "--json"], { accounts });
		assert.equal(code, 4);
		assert.equal(result.code, "account-ambiguous");
		assert.match(result.reason, /First\s+1111/);
		assert.match(result.reason, /Second\s+2222/);
		assert.deepEqual(
			calls.filter((call) => !readsOnly(call)),
			[],
		);

		const chosen = await deploy(["--yes", "--json", "--account", "2222"], { accounts });
		assert.equal(chosen.code, 0);
		assert.deepEqual(chosen.result.account, { id: "2222", name: "Second" });
	});

	test("prints the account's id and name and nothing else of Wrangler's record", async () => {
		const raw = {
			id: "a1b2c3",
			name: "owner@example.invalid's Account",
			created_on: "2020-01-01T00:00:00Z",
			type: "standard",
			legacy_flags: { enterprise: false },
			settings: { abuse_contact_email: "owner@example.invalid", enforce_twofactor: false },
		};
		const { code, result } = await deploy(["--yes", "--json"], { accounts: [raw] });
		assert.equal(code, 0);
		assert.deepEqual(result.account, { id: "a1b2c3", name: raw.name });
		assert.doesNotMatch(JSON.stringify(result), /abuse_contact_email|legacy_flags|created_on/);
	});

	test("the streaming filter catches an account name split across chunks", () => {
		const name = "owner@example.invalid's Account";
		const filter = accountNameStreamFilter([name]);
		const split = Math.floor(name.length / 2);
		const streamed =
			filter("stderr", `before ${name.slice(0, split)}`) +
			filter("stderr", `${name.slice(split)} after`) +
			filter("stderr", "", true);
		assert.equal(streamed, "before [account name] after");
	});

	test("the streaming filter redacts an email diagnostic across every chunk boundary", () => {
		const line = "Cloudflare account associated with the email owner@example.invalid\n";
		const expected = "Cloudflare account associated with the email [email]\n";
		for (let split = 0; split <= line.length; split++) {
			const filter = accountNameStreamFilter([]);
			const streamed =
				filter("stderr", line.slice(0, split)) +
				filter("stderr", line.slice(split)) +
				filter("stderr", "", true);
			assert.equal(streamed, expected, `split at ${split}`);
		}
	});

	test("--no-account-name keeps an email-shaped account name out of the output", async () => {
		const account = { id: "a1b2c3", name: "owner@example.invalid's Account" };
		const asJson = await deploy(["--yes", "--json", "--no-account-name"], {
			accounts: [account],
		});
		assert.equal(asJson.code, 0);
		assert.deepEqual(asJson.result.account, { id: "a1b2c3" });
		assert.doesNotMatch(asJson.output.out + asJson.output.err, /owner@example\.invalid/);

		const human = await deploy(["--yes", "--no-account-name"], { accounts: [account] });
		assert.equal(human.code, 0);
		assert.doesNotMatch(human.output.out + human.output.err, /owner@example\.invalid/);
		assert.match(human.output.out + human.output.err, /a1b2c3/);
	});

	test("the output filter hides a coloured OAuth email diagnostic", () => {
		const line =
			"👋 You are logged in with an OAuth Token, associated with the email \u001b[34mperson@example.invalid\u001b[39m.";
		assert.equal(
			hideAccountNames(line, []),
			"👋 You are logged in with an OAuth Token, associated with the email [email]\u001b[39m.",
		);
	});

	test("--no-account-name filters Wrangler's account list and OAuth email in an auth error", async () => {
		const first = { id: "a1b2c3", name: "owner@example.invalid's Account" };
		const second = { id: "d4e5f6", name: "Second Owner" };
		const authError = `✘ [ERROR] Authentication error [code: 10000]

👋 You are logged in with an OAuth Token, associated with the email person@example.invalid.
┌────────────────────────────────────┐
│ ${first.name} │ ${first.id} │
│ ${second.name} │ ${second.id} │
`;
		const { output } = await deploy(["--yes", "--no-account-name", "--account", first.id], {
			accounts: [first, second],
			deployError: authError,
		});
		assert.doesNotMatch(
			output.out + output.err,
			/owner@example\.invalid|person@example\.invalid|Second Owner/,
		);
		assert.match(output.err, /\[account name\]/);
		assert.match(output.err, /associated with the email \[email\]/);
	});

	test("takes the account from CLOUDFLARE_ACCOUNT_ID", async () => {
		const accounts = [
			{ id: "1111", name: "First" },
			{ id: "2222", name: "Second" },
		];
		const { code, result } = await deploy(["--yes", "--json"], {
			accounts,
			env: { CLOUDFLARE_ACCOUNT_ID: "1111" },
		});
		assert.equal(code, 0);
		assert.equal(result.account.name, "First");
	});

	test("says how to sign in when Wrangler is signed out", async () => {
		const { code, result } = await deploy(["--yes", "--json"], { signedIn: false });
		assert.equal(code, 3);
		assert.equal(result.code, "not-signed-in");
		assert.match(result.reason, /wrangler@4\.166\.0 login/);
	});

	test("with R2 off it stops with both ways out", async () => {
		const { code, result, calls } = await deploy(["--yes", "--json"], { r2: "off" });
		assert.equal(code, 5);
		assert.equal(result.code, "r2-off");
		assert.match(result.reason, /turn it on/);
		assert.match(result.reason, /--no-attachments/);
		assert.deepEqual(
			calls.filter((call) => !readsOnly(call)),
			[],
		);
	});

	test("--no-attachments deploys without the bucket", async () => {
		const fake = fakeSystem({ r2: "off" });
		const { code, result, calls } = await deploy(["--no-attachments", "--yes", "--json"], {}, fake);
		assert.equal(code, 0);
		assert.equal(result.bucket, null);
		assert.ok(!calls.some((call) => line(call).includes("r2 bucket")));
		const checkout = calls.find((call) => call.argv.includes("clone"))?.argv.at(-1) ?? "";
		const config = parse(readFileSync(join(checkout, "wrangler.jsonc"), "utf8"));
		assert.equal(config.r2_buckets, undefined);
		assert.equal(config.env.cloud.r2_buckets.length, 1);
	});

	test("leaves the working folder empty", async () => {
		const empty = mkdtempSync(join(tmpdir(), "gateweave-cli-cwd-"));
		const previous = process.cwd();
		process.chdir(empty);
		try {
			const { code, calls } = await deploy(["--yes", "--json"]);
			assert.equal(code, 0);
			assert.ok(calls.every((call) => call.cwd !== empty));
		} finally {
			process.chdir(previous);
		}
		assert.deepEqual(readdirSync(empty), []);
		rmSync(empty, { recursive: true });
	});

	test("keeps a record with names and ids only", async () => {
		const { sys, home } = await deploy(["--name", "gwcli-s1-c0ffee", "--yes"]);
		const path = recordPath(sys);
		assert.ok(path.startsWith(join(home, "config", "gateweave")));
		const text = readFileSync(path, "utf8");
		const [record] = JSON.parse(text).deployments;
		assert.deepEqual(Object.keys(record), RECORD_FIELDS);
		assert.ok(!RECORD_FIELDS.some((field) => /secret|token|password|key/i.test(field)));
		assert.deepEqual(record.steps, ["fetched", "deployed", "checked"]);
		assert.equal(record.databaseId, "uuid-gwcli-s1-c0ffee");
		assert.equal(record.address, "https://gwcli-s1-c0ffee.rehearsal.workers.dev");
	});

	test("a second run recognises its own deployment and creates nothing", async () => {
		const fake = fakeSystem();
		const first = await deploy(["--name", "gwcli-s1-d00d00", "--yes", "--json"], {}, fake);
		assert.equal(first.code, 0);
		fake.calls.length = 0;
		fake.output.out = "";
		const second = await deploy(["--name", "gwcli-s1-d00d00", "--yes", "--json"], {}, fake);
		assert.equal(second.code, 0);
		assert.equal(second.result.deployedNow, false);
		assert.equal(second.result.database.id, "uuid-gwcli-s1-d00d00");
		assert.deepEqual(
			fake.calls.filter((call) => !readsOnly(call)),
			[],
		);
	});

	test("a completed record written before creation flags still resumes", async () => {
		const fake = fakeSystem();
		const name = "gwcli-s1-1egacy";
		const first = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(first.code, 0);
		const file = JSON.parse(readFileSync(recordPath(fake.sys), "utf8"));
		delete file.deployments[0].workerCreated;
		delete file.deployments[0].bucketCreated;
		writeFileSync(recordPath(fake.sys), `${JSON.stringify(file, null, "\t")}\n`);
		fake.calls.length = 0;
		fake.output.out = "";
		const second = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(second.code, 0);
		assert.equal(second.result.deployedNow, false);
		assert.deepEqual(
			fake.calls.filter((call) => !readsOnly(call)),
			[],
		);
	});

	test("a deploy cut short keeps resource creation evidence but cannot claim the Worker", async () => {
		const fake = fakeSystem();
		const run = fake.sys.run;
		let cut = true;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			if (cut && args.includes("deploy") && args.includes("run")) {
				cut = false;
				return { ...result, status: 1 };
			}
			return result;
		};
		const first = await deploy(["--name", "gwcli-s1-0ff0ff", "--yes", "--json"], {}, fake);
		assert.equal(first.code, 8);
		// The database and bucket name their creation in the output. The Worker does not: Uploaded is
		// also what an update prints, so the next run fails safe rather than claim someone else's.
		const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.databaseId, "uuid-gwcli-s1-0ff0ff");
		assert.equal(record.bucketCreated, true);
		assert.equal(record.workerCreated, false);
		fake.output.out = "";
		const second = await deploy(["--name", "gwcli-s1-0ff0ff", "--yes", "--json"], {}, fake);
		assert.equal(second.code, 6);
		assert.equal(second.result.code, "name-taken");
	});

	for (const [what, take] of [
		[
			"Worker",
			(fake: ReturnType<typeof fakeSystem>, name: string) => {
				fake.cloud.workers.add(name);
			},
		],
		[
			"D1 database",
			(fake: ReturnType<typeof fakeSystem>, name: string) => {
				fake.cloud.databases.set(name, "someone-elses-uuid");
			},
		],
		[
			"R2 bucket",
			(fake: ReturnType<typeof fakeSystem>, name: string) => {
				fake.cloud.buckets.add(`${name}-files`);
			},
		],
	] as const) {
		test(`a record saved before creation does not claim someone else's ${what}`, async () => {
			const failing = { cloneFails: true };
			const fake = fakeSystem(failing);
			const name = "gwcli-s1-accede";
			const first = await deploy(["--name", name, "--yes", "--json"], {}, fake);
			assert.equal(first.code, 8);
			const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
			assert.deepEqual(record.steps, []);
			take(fake, name);
			failing.cloneFails = false;
			fake.calls.length = 0;
			fake.output.out = "";
			const second = await deploy(["--name", name, "--yes", "--json"], {}, fake);
			assert.equal(second.code, 6);
			assert.equal(second.result.code, "name-taken");
			assert.deepEqual(
				fake.calls.filter((call) => !readsOnly(call)),
				[],
			);
		});
	}

	test("a failed deploy does not claim a Worker or bucket that only appears in the listing", async () => {
		const fake = fakeSystem({ deployCreates: false });
		const name = "gwcli-s1-eac0de";
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			if (args.includes("deploy") && args.includes("run")) {
				// Someone else creates them while this run is failing; the listing alone is no proof.
				fake.cloud.workers.add(name);
				fake.cloud.buckets.add(`${name}-files`);
				return { status: 1, stdout: `Uploaded ${name}\n`, stderr: "deploy stopped after upload" };
			}
			return run(command, args, options);
		};
		const first = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(first.code, 8);
		const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.workerCreated, false);
		assert.equal(record.bucketCreated, false);
		fake.output.out = "";
		const second = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(second.code, 6);
		assert.equal(second.result.code, "name-taken");
	});

	test("a failed deploy does not claim a D1 database that only appears in the listing", async () => {
		const fake = fakeSystem({ deployCreates: false });
		const name = "gwcli-s1-d1aced";
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			if (args.includes("deploy") && args.includes("run")) {
				fake.cloud.databases.set(name, "someone-elses-uuid");
				return { status: 1, stdout: "", stderr: "deploy stopped before provisioning" };
			}
			return run(command, args, options);
		};
		const first = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(first.code, 8);
		const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.databaseId, null);
		fake.output.out = "";
		const second = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(second.code, 6);
		assert.equal(second.result.code, "name-taken");
	});

	// Each name below is a word Wrangler's own output holds. Redacting before parsing would take the
	// word out of the very line, listing or address the parse looks for.
	const PARSED_BEFORE_REDACTION = [
		{
			name: "Created",
			what: "the line that says a bucket was created, in a deploy that then failed",
			async check() {
				const fake = fakeSystem({ accounts: [{ id: "test-account-1", name: "Created" }] });
				const run = fake.sys.run;
				fake.sys.run = async (command, args, options) => {
					const result = await run(command, args, options);
					return args.includes("run") && args.includes("deploy")
						? { ...result, status: 1 }
						: result;
				};
				const { code } = await deploy(["--yes", "--json", "--no-account-name"], {}, fake);
				assert.equal(code, 8);
				const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
				assert.equal(record.bucketCreated, true);
			},
		},
		{
			name: "provisioned",
			what: "the line that says a database was provisioned",
			async check() {
				const { code, sys } = await deploy(["--yes", "--json", "--no-account-name"], {
					accounts: [{ id: "test-account-1", name: "provisioned" }],
				});
				assert.equal(code, 0);
				const [record] = JSON.parse(readFileSync(recordPath(sys), "utf8")).deployments;
				assert.equal(record.databaseId, "uuid-gateweave-track");
			},
		},
		{
			name: "rehearsal",
			what: "the workers.dev address",
			async check() {
				const { code, result } = await deploy(["--yes", "--json", "--no-account-name"], {
					accounts: [{ id: "test-account-1", name: "rehearsal" }],
				});
				assert.equal(code, 0);
				assert.equal(result.address, "https://gateweave-track.rehearsal.workers.dev");
			},
		},
		{
			name: "uuid",
			what: "the database listing's JSON",
			async check() {
				const { code, sys } = await deploy(["--yes", "--json", "--no-account-name"], {
					accounts: [{ id: "test-account-1", name: "uuid" }],
				});
				assert.equal(code, 0);
				const [record] = JSON.parse(readFileSync(recordPath(sys), "utf8")).deployments;
				assert.equal(record.databaseId, "uuid-gateweave-track");
			},
		},
	];
	for (const { name, what, check } of PARSED_BEFORE_REDACTION) {
		test(`with --no-account-name, an account named ${name} does not change ${what}`, check);
	}

	for (const [what, taken] of [
		["D1 database", { databases: ["gateweave-track"] }],
		["R2 bucket", { buckets: ["gateweave-track-files"] }],
	] as const) {
		test(`--no-account-name still sees an existing ${what} when the account is named gateweave`, async () => {
			const { code, result, calls } = await deploy(["--yes", "--json", "--no-account-name"], {
				accounts: [{ id: "test-account-1", name: "gateweave" }],
				...taken,
			});
			assert.equal(code, 6);
			assert.equal(result.code, "name-taken");
			assert.deepEqual(
				calls.filter((call) => !readsOnly(call)),
				[],
			);
		});
	}

	test("--no-account-name keeps names out of a failed lookup's reason", async () => {
		const fake = fakeSystem({ accounts: [{ id: "test-account-1", name: "Secret Co" }] });
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) =>
			args.includes("d1") && args.includes("list")
				? { status: 1, stdout: "", stderr: "denied for Secret Co" }
				: run(command, args, options);
		const { code, result } = await deploy(["--yes", "--json", "--no-account-name"], {}, fake);
		assert.equal(code, 3);
		assert.equal(result.code, "lookup-failed");
		assert.match(result.reason, /denied for \[account name\]/);
		assert.doesNotMatch(fake.output.out + fake.output.err, /Secret Co/);
	});

	test("--no-account-name does not repeat an --account that is an account name", async () => {
		const account = { id: "test-account-1", name: "account-holder@example.invalid's Account" };
		const { code, result, output } = await deploy(
			["--yes", "--json", "--no-account-name", "--account", account.name],
			{ accounts: [account] },
		);
		assert.equal(code, 4);
		assert.equal(result.code, "account-not-found");
		assert.match(result.reason, /No account this sign-in reaches matches the given --account\./);
		assert.match(result.reason, /test-account-1/);
		assert.doesNotMatch(output.out + output.err, /account-holder@example\.invalid/);
	});

	test("without --no-account-name, an unknown --account is still named in the error", async () => {
		const { code, result } = await deploy(["--yes", "--json", "--account", "zzz"]);
		assert.equal(code, 4);
		assert.match(result.reason, /The account zzz is not one this sign-in reaches/);
	});

	test("an account named email cannot keep the OAuth address on the screen", async () => {
		const line =
			"👋 You are logged in with an OAuth Token, associated with the email signed-in-user@example.invalid.";
		assert.doesNotMatch(hideAccountNames(line, ["email"]), /signed-in-user@example\.invalid/);
		const { output } = await deploy(["--yes", "--no-account-name"], {
			accounts: [{ id: "test-account-1", name: "email" }],
			deployError: `✘ [ERROR] Authentication error [code: 10000]\n\n${line}\n`,
		});
		assert.doesNotMatch(output.out + output.err, /signed-in-user@example\.invalid/);
		assert.match(output.err, /associated with the \[account name\]/);
	});

	test("an address that only starts like a workers.dev address is not taken", async () => {
		const fake = fakeSystem();
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			return args.includes("run") && args.includes("deploy")
				? { ...result, stdout: `${result.stdout.trimEnd()}.example.org\n` }
				: result;
		};
		const { code, result } = await deploy(["--yes", "--json"], {}, fake);
		assert.equal(code, 9);
		assert.equal(result.code, "address-unknown");
	});

	test("workersDevAddress takes a whole URL only", () => {
		const url = "https://gwcli.sub.workers.dev";
		for (const end of ["", "/", "/login", " ", "\n", '"', "'", "\u001b[39m"]) {
			assert.equal(workersDevAddress(`  ${url}${end}`, "gwcli"), url, JSON.stringify(end));
		}
		for (const text of [
			`${url}.example.org`,
			`${url}.example.org/path`,
			`${url}x`,
			`${url}-evil.example`,
			`${url}.`,
		]) {
			assert.equal(workersDevAddress(text, "gwcli"), null, text);
		}
		assert.equal(workersDevAddress(`${url}.example.org then ${url}/`, "gwcli"), url);
		// The dot in a Worker name is a dot, not any character.
		assert.equal(workersDevAddress("https://gwcliXsub.abc.workers.dev", "gwcli.sub"), null);
		assert.equal(
			workersDevAddress("https://gwcli.sub.abc.workers.dev/", "gwcli.sub"),
			"https://gwcli.sub.abc.workers.dev",
		);
		// Nor is an address inside another URL.
		for (const text of [
			`https://example.org/go/${url}/`,
			`https://example.org/?next=${url}`,
			`x${url}`,
		]) {
			assert.equal(workersDevAddress(text, "gwcli"), null, text);
		}
		for (const start of ["(", "<", '"', "'", "	", "Deployed: "]) {
			assert.equal(workersDevAddress(`${start}${url}/`, "gwcli"), url, start);
		}
	});

	for (const [path, text] of [
		["package.json", "{not json"],
		["apps/web/package.json", "<html>moved</html>"],
		["package.json", "null"],
		["wrangler.jsonc", "null"],
		["wrangler.jsonc", '{ "durable_objects": '],
	] as const) {
		test(`unreadable release metadata (${path}: ${text}) is a requirement failure, exit 3`, async () => {
			const fake = fakeSystem();
			const fetch = fake.sys.fetch;
			fake.sys.fetch = async (url, request) =>
				url.endsWith(`/${path}`) ? { status: 200, headers: {}, text } : fetch(url, request);
			const { code, result, calls } = await deploy(["--yes", "--json"], {}, fake);
			assert.equal(code, 3);
			assert.equal(result.code, "release-unreadable");
			assert.match(result.reason, /not a JSON object/);
			assert.ok(result.reason.includes(path));
			assert.deepEqual(
				calls.filter((call) => !readsOnly(call)),
				[],
			);
		});
	}

	test("an address inside another URL's path is not taken", async () => {
		const fake = fakeSystem();
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			return args.includes("run") && args.includes("deploy")
				? {
						...result,
						stdout: `${result.stdout.replace(/ {2}https:\/\/\S+/, "  https://example.org/go/https://gateweave-track.rehearsal.workers.dev/")}`,
					}
				: result;
		};
		const { code, result } = await deploy(["--yes", "--json"], {}, fake);
		assert.equal(code, 9);
		assert.equal(result.code, "address-unknown");
	});

	test("a malformed D1 listing does not quote the raw output in the reason", async () => {
		const account = { id: "test-account-1", name: "holder@example.invalid's Account" };
		for (const args of [
			["--yes", "--json", "--no-account-name"],
			["--yes", "--no-account-name"],
		]) {
			const fake = fakeSystem({ accounts: [account] });
			const run = fake.sys.run;
			fake.sys.run = async (command, uses, options) =>
				uses.includes("d1") && uses.includes("list")
					? { status: 0, stdout: "[holder@example.invalid", stderr: "" }
					: run(command, uses, options);
			const { code } = await deploy(args, {}, fake);
			assert.equal(code, 3);
			const shown = fake.output.out + fake.output.err;
			assert.match(shown, /Wrangler's listing could not be read/);
			assert.doesNotMatch(shown, /holder@example\.invalid|Unexpected token/);
		}
	});

	// Wrangler repeats the email part of an account's name, not the whole name, so a name match
	// cannot be what keeps an address off the screen.
	for (const [what, matches, answer] of [
		["secret list", ["secret", "list"], "failed for holder@example.invalid"],
		["d1 list", ["d1", "list"], "denied for holder@example.invalid"],
		["r2 bucket list", ["r2", "bucket", "list"], "refused holder@example.invalid"],
	] as const) {
		test(`--no-account-name hides every email in the stderr of a failed ${what}, in both outputs`, async () => {
			for (const args of [
				["--yes", "--json", "--no-account-name"],
				["--yes", "--no-account-name"],
			]) {
				const fake = fakeSystem({ accounts: [{ id: "test-account-1", name: "Holder's Account" }] });
				const run = fake.sys.run;
				fake.sys.run = async (command, uses, options) =>
					matches.every((word) => uses.includes(word))
						? { status: 1, stdout: "", stderr: answer }
						: run(command, uses, options);
				const { code } = await deploy(args, {}, fake);
				assert.equal(code, 3);
				const shown = fake.output.out + fake.output.err;
				assert.doesNotMatch(shown, /holder@example\.invalid/, args.join(" "));
				assert.match(shown, /\[email\]/);
			}
		});
	}

	test("hideAccountNames removes any email, and leaves a package and its version alone", () => {
		assert.equal(
			hideAccountNames("a b.c@mail.example.invalid, x@y.invalid.", []),
			"a [email], [email].",
		);
		assert.equal(
			hideAccountNames("npx wrangler@4.166.0 and pnpm@12.4.2 via a@example.invalid in a mail", []),
			"npx wrangler@4.166.0 and pnpm@12.4.2 via [email] in a mail",
		);
		assert.equal(
			hideAccountNames("on \u001b[34mholder@example.invalid\u001b[39m now", []),
			"on [email]\u001b[39m now",
		);
	});

	test("hideAccountNames keeps names and emails from cutting each other in pieces", () => {
		const holder = "holder@example.invalid's Account";
		assert.equal(
			hideAccountNames(`${holder} wrote holder@example.invalid`, [holder]),
			"[account name] wrote [email]",
		);
		// A name that is part of an address must not leave the rest of the address behind.
		assert.equal(
			hideAccountNames("denied for holder@example.invalid", ["example"]),
			"denied for [email]",
		);
	});

	test("the streaming filter hides a bare email across every chunk boundary", () => {
		const line = "denied for holder@example.invalid in the account\n";
		for (let split = 0; split <= line.length; split++) {
			const filter = accountNameStreamFilter(["Holder's Account"]);
			const streamed =
				filter("stderr", line.slice(0, split)) +
				filter("stderr", line.slice(split)) +
				filter("stderr", "", true);
			assert.equal(streamed, "denied for [email] in the account\n", `split at ${split}`);
		}
	});

	test("Track's own deploy output loses a bare email with --no-account-name", async () => {
		const { output } = await deploy(["--yes", "--no-account-name"], {
			accounts: [{ id: "test-account-1", name: "Holder's Account" }],
			deployError: "✘ [ERROR] denied for holder@example.invalid\n",
		});
		assert.doesNotMatch(output.out + output.err, /holder@example\.invalid/);
		assert.match(output.err, /denied for \[email\]/);
	});

	for (const [text, why] of [
		["[null]", "an entry that is null"],
		["[1]", "an entry that is a number"],
		['[["x"]]', "an entry that is a list"],
		['{"name":"x"}', "an object, not a list"],
	] as const) {
		test(`a D1 listing with ${why} is an unreadable listing, exit 3`, async () => {
			const fake = fakeSystem();
			const run = fake.sys.run;
			fake.sys.run = async (command, uses, options) =>
				uses.includes("d1") && uses.includes("list")
					? { status: 0, stdout: text, stderr: "" }
					: run(command, uses, options);
			const { code, result } = await deploy(["--yes", "--json"], {}, fake);
			assert.equal(code, 3);
			assert.equal(result.code, "lookup-failed");
			assert.match(result.reason, /listing could not be read/);
		});
	}

	test("a damaged record of deployments is reported without quoting it", async () => {
		const fake = fakeSystem({
			accounts: [{ id: "test-account-1", name: "holder@example.invalid" }],
		});
		mkdirSync(dirname(recordPath(fake.sys)), { recursive: true });
		writeFileSync(recordPath(fake.sys), "[holder@example.invalid");
		const { code, result } = await deploy(["--yes", "--json", "--no-account-name"], {}, fake);
		assert.equal(code, 3);
		assert.equal(result.code, "record-unreadable");
		assert.doesNotMatch(fake.output.out + fake.output.err, /holder@example\.invalid/);
	});

	test("hideAccountNames leaves SSH remotes alone and still hides an address before a colon", () => {
		for (const remote of [
			"cloning git@github.com:org/repo.git",
			"cloning ssh://git@github.com/org/repo.git",
			"cloning ssh://git@github.com:22/org/repo.git",
		]) {
			assert.equal(hideAccountNames(remote, []), remote);
		}
		assert.equal(
			hideAccountNames("denied for holder@example.invalid: try again", []),
			"denied for [email]: try again",
		);
		assert.equal(hideAccountNames("mail holder@example.invalid.", []), "mail [email].");
	});

	for (const [text, shows] of [
		["BETTER_AUTH_SECRET=generated0123", "BETTER_AUTH_SECRET=[secret]"],
		["BETTER_AUTH_SECRET: generated0123", "BETTER_AUTH_SECRET: [secret]"],
		['BETTER_AUTH_SECRET="generated0123"', 'BETTER_AUTH_SECRET="[secret]"'],
		["BETTER_AUTH_SECRET = 'generated0123'", "BETTER_AUTH_SECRET = '[secret]'"],
		['{"BETTER_AUTH_SECRET":"generated0123"}', '{"BETTER_AUTH_SECRET":"[secret]"}'],
		["oauth_token=abcdef0123", "oauth_token=[secret]"],
		["api_token: abcdef0123", "api_token: [secret]"],
		["refresh_token = abcdef0123", "refresh_token = [secret]"],
		["BETTER_AUTH_SECRET=\nnext line stays", "BETTER_AUTH_SECRET=\nnext line stays"],
		["BETTER_AUTH_SECRET is set", "BETTER_AUTH_SECRET is set"],
	] as const) {
		test(`hideSecrets masks ${JSON.stringify(text)}`, () => {
			assert.equal(hideSecrets(text, []), shows);
		});
	}

	for (const [text, shows] of [
		['BETTER_AUTH_SECRET="correct horse battery staple"', 'BETTER_AUTH_SECRET="[secret]"'],
		[
			'BETTER_AUTH_SECRET: "correct horse battery staple" next',
			'BETTER_AUTH_SECRET: "[secret]" next',
		],
		["api_token='a b c' next", "api_token='[secret]' next"],
		['oauth_token="never closed with spaces', 'oauth_token="[secret]'],
		['refresh_token="a \\" b" tail', 'refresh_token="[secret]" tail'],
		['{"BETTER_AUTH_SECRET": "a b", "other": 1}', '{"BETTER_AUTH_SECRET": "[secret]", "other": 1}'],
		['BETTER_AUTH_SECRET="abc def\nnext line', 'BETTER_AUTH_SECRET="[secret]\nnext line'],
	] as const) {
		test(`hideSecrets masks a quoted value to its closing quote: ${JSON.stringify(text)}`, () => {
			assert.equal(hideSecrets(text, []), shows);
		});
	}

	test("hideSecrets masks values in formatted JSON", () => {
		const text = '{\r\n  "BETTER_AUTH_SECRET"\r\n  :\r\n  "placeholder",\r\n  "other": 1\r\n}';
		const expected = '{\r\n  "BETTER_AUTH_SECRET"\r\n  :\r\n  "[secret]",\r\n  "other": 1\r\n}';
		assert.equal(hideSecrets(text, []), expected);
	});

	test("an email followed by a colour reset is not an SSH remote", () => {
		assert.equal(
			hideAccountNames("failed for \u001b[31mholder@example.invalid:\u001b[0m denied", []),
			"failed for [email]:\u001b[0m denied",
		);
		assert.equal(
			hideAccountNames("failed for holder@example.invalid\u001b[0m: denied", []),
			"failed for [email]\u001b[0m: denied",
		);
		// A remote keeps its path, and a colour code in front of the path does not hide that.
		assert.equal(
			hideAccountNames("cloning git@github.com:\u001b[0morg/repo.git", []),
			"cloning git@github.com:\u001b[0morg/repo.git",
		);
	});

	test("an apostrophe inside a URL's path does not start a new word", () => {
		const url = "https://gwcli.nested.workers.dev";
		for (const text of [
			`https://docs.example/what's-new(${url}/`,
			`https://docs.example/it's(${url}/ and https://docs.example/what's-new<${url}/`,
		]) {
			assert.equal(workersDevAddress(text, "gwcli"), null, text);
		}
		// A quote that opens a word still marks a boundary.
		assert.equal(workersDevAddress(`'${url}/' and "${url}/"`, "gwcli"), url);
		assert.equal(workersDevAddress(`ok: "(${url}/"`, "gwcli"), url);
	});

	test("an address after an apostrophe inside another URL is not taken from a deploy", async () => {
		const fake = fakeSystem();
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			return args.includes("run") && args.includes("deploy")
				? {
						...result,
						stdout: result.stdout.replace(
							/ {2}https:\/\/\S+/,
							"  https://docs.example/what's-new(https://gateweave-track.nested.workers.dev/",
						),
					}
				: result;
		};
		const { code, result } = await deploy(["--yes", "--json"], {}, fake);
		assert.equal(code, 9);
		assert.equal(result.code, "address-unknown");
	});

	test("Durable Object bindings that are absent are still an empty list", async () => {
		for (const text of [
			'{ "name": "x" }',
			'{ "durable_objects": {} }',
			'{ "durable_objects": null }',
		]) {
			const fake = fakeSystem();
			const fetch = fake.sys.fetch;
			fake.sys.fetch = async (url, request) =>
				url.endsWith("/wrangler.jsonc") ? { status: 200, headers: {}, text } : fetch(url, request);
			const pins = await readPins(fake.sys, RELEASE);
			assert.deepEqual(pins.durableObjects, [], text);
		}
	});

	test("account-selection errors never show a secret that an account name holds", async () => {
		const token = "cf-test-token-1234567890";
		const accounts = [
			{ id: "test-account-1", name: `Account ${token}` },
			{ id: "test-account-2", name: "Second" },
		];
		const env = { CLOUDFLARE_API_TOKEN: token };
		const several = await deploy(["--yes", "--json"], { accounts, env });
		assert.equal(several.code, 4);
		assert.equal(several.result.code, "account-ambiguous");
		assert.doesNotMatch(several.result.reason, /cf-test-token-1234567890/);
		assert.match(several.result.reason, /Account \[secret\]/);

		const missing = await deploy(["--yes", "--json", "--account", token], { accounts, env });
		assert.equal(missing.code, 4);
		assert.doesNotMatch(missing.output.out + missing.output.err, /cf-test-token-1234567890/);

		const chosen = await deploy(["--yes", "--json", "--account", "test-account-1"], {
			accounts,
			env,
		});
		assert.equal(chosen.code, 0);
		assert.doesNotMatch(chosen.output.out + chosen.output.err, /cf-test-token-1234567890/);
		assert.equal(chosen.result.account.name, "Account [secret]");
	});

	test("an address after a ( inside another URL's path is not taken", () => {
		const url = "https://gwcli.sub.workers.dev";
		for (const text of [
			`https://other.example/x(${url}/`,
			`see https://other.example/x<${url}/`,
			`"https://other.example/x(${url}"`,
		]) {
			assert.equal(workersDevAddress(text, "gwcli"), null, text);
		}
		for (const text of [`(${url}/`, `<${url}/`, `a "https://other.example/x" (${url}/`]) {
			assert.equal(workersDevAddress(text, "gwcli"), url, text);
		}
		assert.equal(workersDevAddress(`https://other.example/x(${url}/ then ${url}/`, "gwcli"), url);
	});

	test("an address after a ( inside another URL's path is not taken from a deploy", async () => {
		const fake = fakeSystem();
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			return args.includes("run") && args.includes("deploy")
				? {
						...result,
						stdout: result.stdout.replace(
							/ {2}https:\/\/\S+/,
							"  https://other.example/x(https://gateweave-track.rehearsal.workers.dev/",
						),
					}
				: result;
		};
		const { code, result } = await deploy(["--yes", "--json"], {}, fake);
		assert.equal(code, 9);
		assert.equal(result.code, "address-unknown");
	});

	test("a record that cannot be read for another reason is exit 3, without quoting", async () => {
		const fake = fakeSystem();
		// A folder where the file belongs: reading it fails with EISDIR, not with a syntax error.
		mkdirSync(recordPath(fake.sys), { recursive: true });
		const { code, result } = await deploy(["--yes", "--json"], {}, fake);
		assert.equal(code, 3);
		assert.equal(result.code, "record-unreadable");
		assert.doesNotMatch(result.reason, /EISDIR|illegal operation/i);
	});

	for (const [what, text] of [
		["a null binding", '{ "durable_objects": { "bindings": [null] } }'],
		["bindings that are not a list", '{ "durable_objects": { "bindings": 5 } }'],
		["a binding that is not an object", '{ "durable_objects": { "bindings": ["x"] } }'],
		["bindings that are null", '{ "durable_objects": { "bindings": null } }'],
		["a binding that is a list", '{ "durable_objects": { "bindings": [[]] } }'],
		["a binding without a class", '{ "durable_objects": { "bindings": [{ "name": "X" }] } }'],
		[
			"a class that is not a string",
			'{ "durable_objects": { "bindings": [{ "class_name": 5 }] } }',
		],
	] as const) {
		test(`release metadata with ${what} is exit 3`, async () => {
			const fake = fakeSystem();
			const fetch = fake.sys.fetch;
			fake.sys.fetch = async (url, request) =>
				url.endsWith("/wrangler.jsonc") ? { status: 200, headers: {}, text } : fetch(url, request);
			const { code, result } = await deploy(["--yes", "--json"], {}, fake);
			assert.equal(code, 3);
			assert.equal(result.code, "release-unreadable");
			assert.match(result.reason, /Durable Object bindings/);
		});
	}

	// Wrangler keeps its sign-in in `.wrangler/config/<profile>.toml`, under its XDG config folder
	// (or the legacy ~/.wrangler). Every profile there is a secret to keep off the screen.
	const TOKEN = "oauth-token-from-the-config-0123";
	const OTHER = "refresh-token-of-a-second-profile-4567";

	function signedInAt(
		platform: NodeJS.Platform,
		setup: (home: string, env: Record<string, string | undefined>) => string,
		files: Record<string, string>,
		options: FakeOptions = {},
	) {
		const fake = fakeSystem(options);
		fake.sys.platform = platform;
		const folder = setup(fake.home, fake.sys.env);
		mkdirSync(folder, { recursive: true });
		for (const [name, text] of Object.entries(files)) {
			if (text === "[directory]") mkdirSync(join(folder, name), { recursive: true });
			else writeFileSync(join(folder, name), text);
		}
		return fake;
	}

	const LOCATIONS = [
		[
			"Windows, in %APPDATA%\\xdg.config",
			"win32",
			(home: string, env: Record<string, string | undefined>) => {
				env.XDG_CONFIG_HOME = undefined;
				env.APPDATA = join(home, "AppData", "Roaming");
				return join(home, "AppData", "Roaming", "xdg.config", ".wrangler", "config");
			},
		],
		[
			"Linux, in XDG_CONFIG_HOME",
			"linux",
			(home: string, env: Record<string, string | undefined>) => {
				env.XDG_CONFIG_HOME = join(home, "xdg-home");
				return join(home, "xdg-home", ".wrangler", "config");
			},
		],
		[
			"Linux, in ~/.config",
			"linux",
			(home: string, env: Record<string, string | undefined>) => {
				env.XDG_CONFIG_HOME = undefined;
				return join(home, ".config", ".wrangler", "config");
			},
		],
		[
			"macOS, in ~/Library/Preferences",
			"darwin",
			(home: string, env: Record<string, string | undefined>) => {
				env.XDG_CONFIG_HOME = undefined;
				return join(home, "Library", "Preferences", ".wrangler", "config");
			},
		],
	] as const;

	for (const [where, platform, setup] of LOCATIONS) {
		test(`a token kept on ${where} is hidden in streamed output and in a lookup reason`, async () => {
			const files = { "default.toml": `oauth_token = "${TOKEN}"\n` };
			const streamed = signedInAt(platform, setup, files, {
				deployError: `Wrangler failed with ${TOKEN}\n`,
			});
			const failed = await deploy(["--yes", "--json"], {}, streamed);
			assert.equal(failed.code, 8);
			assert.doesNotMatch(streamed.output.out + streamed.output.err, new RegExp(TOKEN));
			assert.match(streamed.output.err, /Wrangler failed with \[secret\]/);

			const looked = signedInAt(platform, setup, files);
			const run = looked.sys.run;
			looked.sys.run = async (command, args, options) =>
				args.includes("d1") && args.includes("list")
					? { status: 1, stdout: "", stderr: `denied for ${TOKEN}` }
					: run(command, args, options);
			const { code, result } = await deploy(["--yes", "--json"], {}, looked);
			assert.equal(code, 3);
			assert.match(result.reason, /denied for \[secret\]/);
			assert.doesNotMatch(looked.output.out + looked.output.err, new RegExp(TOKEN));
		});
	}

	test("every profile file in the folder is read, and an unreadable one is skipped quietly", async () => {
		const [, platform, setup] = LOCATIONS[0];
		const fake = signedInAt(
			platform,
			setup,
			{
				"default.toml": `oauth_token = "${TOKEN}"\n`,
				"work.toml": `api_token = '${OTHER}'\n`,
				"broken.toml": "[directory]",
				"notes.txt": 'oauth_token = "not-a-profile-file-9999"\n',
			},
			{ deployError: `failed with ${TOKEN}, ${OTHER} and not-a-profile-file-9999\n` },
		);
		const { code } = await deploy(["--yes", "--json"], {}, fake);
		assert.equal(code, 8);
		const shown = fake.output.out + fake.output.err;
		assert.doesNotMatch(shown, new RegExp(`${TOKEN}|${OTHER}`));
		assert.match(shown, /failed with \[secret\], \[secret\] and not-a-profile-file-9999/);
		assert.doesNotMatch(shown, /broken\.toml|EISDIR/);
	});

	test("the legacy ~/.wrangler folder is read too, beside the XDG one", async () => {
		const fake = fakeSystem({ deployError: `failed with ${TOKEN} and ${OTHER}\n` });
		fake.sys.platform = "win32";
		fake.sys.env.XDG_CONFIG_HOME = undefined;
		fake.sys.env.APPDATA = join(fake.home, "AppData", "Roaming");
		const legacy = join(fake.home, ".wrangler", "config");
		const xdg = join(fake.home, "AppData", "Roaming", "xdg.config", ".wrangler", "config");
		mkdirSync(legacy, { recursive: true });
		mkdirSync(xdg, { recursive: true });
		writeFileSync(join(legacy, "default.toml"), `oauth_token = "${TOKEN}"\n`);
		writeFileSync(join(xdg, "default.toml"), `refresh_token = "${OTHER}"\n`);
		const { code } = await deploy(["--yes", "--json"], {}, fake);
		assert.equal(code, 8);
		assert.doesNotMatch(fake.output.out + fake.output.err, new RegExp(`${TOKEN}|${OTHER}`));
	});

	test("a missing config folder means no tokens, and the run goes on", async () => {
		const fake = fakeSystem();
		fake.sys.platform = "win32";
		fake.sys.env.XDG_CONFIG_HOME = undefined;
		fake.sys.env.APPDATA = join(fake.home, "AppData", "Roaming");
		const { code } = await deploy(["--yes", "--json"], {}, fake);
		assert.equal(code, 0);
	});

	test("a brief R2 listing failure after a successful deploy does not lose creation evidence", async () => {
		const fake = fakeSystem();
		const name = "gwcli-s1-1157ed";
		const run = fake.sys.run;
		let deployed = false;
		fake.sys.run = async (command, args, options) => {
			if (deployed && args.includes("r2") && args.includes("bucket") && args.includes("list")) {
				return { status: 1, stdout: "", stderr: "temporary R2 listing failure" };
			}
			const result = await run(command, args, options);
			if (args.includes("deploy") && args.includes("run")) deployed = true;
			return result;
		};
		const { code } = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(code, 0);
		const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.databaseId, `uuid-${name}`);
		assert.equal(record.workerCreated, true);
		assert.equal(record.bucketCreated, true);
	});

	test("a Worker that appears before deploy would only be updated, so it is not claimed", async () => {
		const fake = fakeSystem();
		const name = "gwcli-s1-upda7e";
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			if (args.includes("install")) fake.cloud.workers.add(name);
			return result;
		};
		const { code, result, calls } = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(code, 6);
		assert.equal(result.code, "name-taken");
		assert.match(result.reason, /appeared while this run was preparing/);
		assert.ok(
			!calls.some((call) => call.argv.includes("run") && call.argv.includes("deploy")),
			"the deploy never runs, so its Uploaded line cannot be taken as creation evidence",
		);
		const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.workerCreated, false);
	});

	test("a failed deploy keeps its bucket creation proof while the Worker stays unclaimed", async () => {
		const fake = fakeSystem();
		const name = "gwcli-s1-buck37";
		const run = fake.sys.run;
		let failures = 2;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			if (failures > 0 && args.includes("run") && args.includes("deploy")) {
				failures--;
				return { ...result, status: 1 };
			}
			return result;
		};

		const first = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(first.code, 8);
		let [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.workerCreated, false);
		assert.equal(record.bucketCreated, true);

		fake.output.out = "";
		const second = await deploy(["--name", name, "--yes", "--json"], {}, fake);
		assert.equal(second.code, 6);
		assert.equal(second.result.code, "name-taken");
		[record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.workerCreated, false);
		assert.equal(record.bucketCreated, true);
	});

	test("a taken name with a record for another name is still refused", async () => {
		const fake = fakeSystem();
		await deploy(["--name", "gwcli-s1-111111", "--yes"], {}, fake);
		fake.cloud.databases.set("gwcli-s1-222222", "someone-elses");
		fake.calls.length = 0;
		fake.output.out = "";
		const { code } = await deploy(["--name", "gwcli-s1-222222", "--yes", "--json"], {}, fake);
		assert.equal(code, 6);
		assert.deepEqual(
			fake.calls.filter((call) => !readsOnly(call)),
			[],
		);
	});

	/** A first run, then everything it made removed by hand, as there is no remove command. */
	async function deployedThenRemoved(name: string) {
		const fake = fakeSystem();
		const first = await deploy(["--name", name, "--yes"], {}, fake);
		assert.equal(first.code, 0);
		fake.cloud.workers.delete(name);
		fake.cloud.databases.delete(name);
		fake.cloud.buckets.delete(`${name}-files`);
		fake.calls.length = 0;
		fake.output.out = "";
		return fake;
	}

	for (const [what, take] of [
		[
			"D1 database",
			(fake: ReturnType<typeof fakeSystem>, name: string) => {
				fake.cloud.databases.set(name, "someone-elses-uuid");
			},
		],
		[
			"R2 bucket",
			(fake: ReturnType<typeof fakeSystem>, name: string) => {
				fake.cloud.buckets.add(`${name}-files`);
			},
		],
	] as const) {
		test(`after a removal by hand, a record does not claim someone else's ${what} of the same name`, async () => {
			const fake = await deployedThenRemoved("gwcli-s1-5ca1e0");
			take(fake, "gwcli-s1-5ca1e0");
			const { code, result } = await deploy(
				["--name", "gwcli-s1-5ca1e0", "--yes", "--json"],
				{},
				fake,
			);
			assert.equal(code, 6);
			assert.equal(result.code, "name-taken");
			assert.match(result.reason, new RegExp(`the ${what}`));
			assert.deepEqual(
				fake.calls.filter((call) => !readsOnly(call)),
				[],
			);
		});
	}

	test("after a removal by hand with the names still free, it deploys afresh", async () => {
		const fake = await deployedThenRemoved("gwcli-s1-f4e5h0");
		const { code, result } = await deploy(
			["--name", "gwcli-s1-f4e5h0", "--yes", "--json"],
			{},
			fake,
		);
		assert.equal(code, 0);
		assert.equal(result.deployedNow, true);
		assert.match(fake.output.err, /no longer exists; the record is ignored/);
	});

	test("a D1 database with the recorded name but another id is not claimed", async () => {
		const fake = fakeSystem();
		await deploy(["--name", "gwcli-s1-1d1d1d", "--yes"], {}, fake);
		// The Worker stays; the database was deleted and someone else made one of the same name.
		fake.cloud.databases.set("gwcli-s1-1d1d1d", "someone-elses-uuid");
		fake.calls.length = 0;
		fake.output.out = "";
		const { code, result } = await deploy(
			["--name", "gwcli-s1-1d1d1d", "--yes", "--json"],
			{},
			fake,
		);
		assert.equal(code, 6);
		assert.match(result.reason, /the D1 database gwcli-s1-1d1d1d/);
		assert.deepEqual(
			fake.calls.filter((call) => !readsOnly(call)),
			[],
		);
	});

	test("refuses a taken R2 bucket when Wrangler colours its output", async () => {
		const { code, result, calls } = await deploy(["--name", "gwcli-s1-c010e0", "--yes", "--json"], {
			buckets: ["gwcli-s1-c010e0-files"],
			color: true,
		});
		assert.equal(code, 6);
		assert.match(result.reason, /the R2 bucket gwcli-s1-c010e0-files/);
		assert.deepEqual(
			calls.filter((call) => !readsOnly(call)),
			[],
		);
	});

	test("waits for a new address to come up", async () => {
		const { code, events } = await deploy(["--yes", "--json"], { slowStart: 3 });
		assert.equal(code, 0);
		assert.equal(events.filter((event) => event.startsWith("sleep")).length, 3);
	});

	test("reports a failed check by name after two minutes", async () => {
		const { code, result } = await deploy(["--yes", "--json"], {
			respond: { "/api/sync/deploy-check/snapshot": { status: 200, headers: {}, text: "{}" } },
		});
		assert.equal(code, 9);
		assert.equal(result.code, "checks-failed");
		assert.match(
			result.reason,
			/the sync gateway turns away a request without a session \(answered 200/,
		);
	});

	test("rejects a name that cannot name a Worker and a bucket", async () => {
		const { code, result, calls } = await deploy(["--name", "Not_A_Name", "--json"]);
		assert.equal(code, 2);
		assert.equal(result.code, "bad-name");
		assert.deepEqual(calls, []);
	});

	test("keeps Track's bucket-derived name limit at 57 characters", async () => {
		const longest = "a".repeat(57);
		const accepted = await deploy(["--name", longest, "--yes", "--json"]);
		assert.equal(accepted.code, 0);
		assert.equal(accepted.result.bucket, `${longest}-files`);

		const rejected = await deploy(["--name", "a".repeat(58), "--yes", "--json"]);
		assert.equal(rejected.code, 2);
		assert.equal(rejected.result.code, "bad-name");
		assert.match(rejected.result.reason, /at most 57 characters for Track/);
		assert.match(rejected.result.reason, /files bucket/);
		assert.deepEqual(rejected.calls, []);
	});

	test("rejects an unknown release", async () => {
		const { code, result } = await deploy(["--release", "v9.9.9", "--yes", "--json"]);
		assert.equal(code, 2);
		assert.equal(result.code, "release-not-found");
	});

	test("prints nothing on stdout but the result", async () => {
		const fake = fakeSystem();
		await deploy(["--yes"], {}, fake);
		assert.match(fake.output.out, /^Track v0\.50\.0 is deployed in Rehearsal\./);
		assert.ok(!fake.output.out.includes("Fetching"));
		assert.ok(existsSync(recordPath(fake.sys)));
	});
});
