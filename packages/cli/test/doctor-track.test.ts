import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { CHECK_IDS } from "../src/checks.ts";
import { type Finding, SIGN_UP_QUERY } from "../src/doctor-track.ts";
import { main } from "../src/main.ts";
import { cacheDir } from "../src/paths.ts";
import { type FakeOptions, fakeSystem, RELEASE, readsOnly } from "./fake.ts";

const homes: string[] = [];
after(() => {
	for (const home of homes) rmSync(home, { recursive: true, force: true });
});

type Fake = ReturnType<typeof fakeSystem>;

/** Deploys on the fake first, so there is a record, as after a real `gateweave deploy track`. */
async function deployed(options: FakeOptions = {}, args: string[] = []): Promise<Fake> {
	const fake = fakeSystem(options);
	homes.push(fake.home);
	assert.equal(await main(["deploy", "track", "--yes", ...args], fake.sys), 0);
	fake.output.out = "";
	fake.output.err = "";
	fake.calls.length = 0;
	return fake;
}

async function doctor(fake: Fake, args: string[] = []) {
	fake.output.out = "";
	const code = await main(["doctor", "track", "--json", ...args], fake.sys);
	const findings = JSON.parse(fake.output.out) as Finding[];
	const by = (id: string) => findings.find((finding) => finding.id === id);
	return { code, findings, by, ...fake };
}

function fresh(options: FakeOptions = {}): Fake {
	const fake = fakeSystem(options);
	homes.push(fake.home);
	return fake;
}

const statuses = (findings: Finding[]) =>
	Object.fromEntries(findings.map(({ id, status }) => [id, status]));

const OUTSIDE_OK = Object.fromEntries(CHECK_IDS.map((id) => [`outside-${id}`, "ok"]));

describe("gateweave doctor track, on a deployment this tool made", () => {
	test("a new deployment: the release is current, sign-up open and no account are warnings", async () => {
		const { code, findings, by } = await doctor(await deployed());
		assert.equal(code, 0);
		assert.deepEqual(statuses(findings), {
			worker: "ok",
			"secret-better-auth-secret": "ok",
			release: "ok",
			migrations: "ok",
			"sign-up": "warn",
			"first-account": "warn",
			mcp: "warn",
			...OUTSIDE_OK,
		});
		assert.match(by("worker")?.message ?? "", /Rehearsal \(a1b2c3\)/);
		assert.match(by("first-account")?.message ?? "", /first owns/);
		assert.match(by("mcp")?.fix ?? "", /secret put BETTER_AUTH_URL --name gateweave-track/);
		for (const finding of findings) {
			assert.ok(finding.message.length > 0);
			assert.ok(finding.status === "ok" || finding.fix);
		}
	});

	test("a release older than the newest is a warning that names both", async () => {
		const { code, by } = await doctor(await deployed({}, ["--release", "v0.49.0"]));
		assert.equal(code, 0);
		assert.equal(by("release")?.status, "warn");
		assert.match(by("release")?.message ?? "", /v0\.49\.0 is older than v0\.50\.0/);
	});

	test("a missing required secret is a fail that names it and the fix, and exits 1", async () => {
		const fake = await deployed();
		fake.cloud.secrets.set("gateweave-track", new Set());
		const { code, by } = await doctor(fake);
		assert.equal(code, 1);
		assert.equal(by("secret-better-auth-secret")?.status, "fail");
		assert.match(by("secret-better-auth-secret")?.message ?? "", /BETTER_AUTH_SECRET is not set/);
		assert.match(
			by("secret-better-auth-secret")?.fix ?? "",
			/wrangler@4\.166\.0 secret put BETTER_AUTH_SECRET --name gateweave-track/,
		);
	});

	test("a Worker that is gone is one fail, and the rest is not tried", async () => {
		const fake = await deployed();
		fake.cloud.workers.clear();
		const { code, findings } = await doctor(fake);
		assert.equal(code, 1);
		assert.deepEqual(statuses(findings), { worker: "fail" });
		assert.match(findings[0]?.fix ?? "", /gateweave deploy track --name gateweave-track/);
	});

	test("migrations not applied yet are a fail that lists them", async () => {
		const fake = await deployed({ pending: ["0017_workspace_deletion.sql", "0018_x.sql"] });
		const { code, by } = await doctor(fake);
		assert.equal(code, 1);
		assert.equal(by("migrations")?.status, "fail");
		assert.match(
			by("migrations")?.message ?? "",
			/2 migrations.*0017_workspace_deletion\.sql, 0018_x\.sql/,
		);
	});

	test("reads the migrations in the checkout the deploy made, with the deployment's names", async () => {
		const fake = await deployed({}, ["--name", "gwcli-s2-a1b2c3"]);
		const { calls } = await doctor(fake, ["--name", "gwcli-s2-a1b2c3"]);
		const list = calls.find((call) => call.argv.includes("migrations"));
		assert.match(list?.cwd ?? "", /v0\.50\.0-gwcli-s2-a1b2c3$/);
		assert.equal(calls.filter((call) => call.argv.includes("clone")).length, 0);
	});

	test("a checkout left half written by a cut-short deploy is renamed before it is read", async () => {
		const fake = await deployed({}, ["--name", "gwcli-s2-a1b2c3"]);
		// The deploy writes the names last: put Track's own, as a run cut short at install leaves them.
		const checkout = join(cacheDir(fake.sys), "track", `${RELEASE}-gwcli-s2-a1b2c3`);
		writeFileSync(
			join(checkout, "wrangler.jsonc"),
			readFileSync(new URL("./fixtures/wrangler.jsonc", import.meta.url), "utf8"),
		);
		fake.cloud.databases.set("gateweave-track", "uuid-someone-elses");
		const { code, calls } = await doctor(fake, ["--name", "gwcli-s2-a1b2c3"]);
		assert.equal(code, 0);
		assert.match(readFileSync(join(checkout, "wrangler.jsonc"), "utf8"), /"gwcli-s2-a1b2c3"/);
		assert.doesNotMatch(
			readFileSync(join(checkout, "wrangler.jsonc"), "utf8"),
			/"database_name": "gateweave-track"/,
		);
		assert.ok(calls.some((call) => call.argv.includes("execute")));
	});

	test("a database deleted by hand is a fail", async () => {
		const fake = await deployed();
		fake.cloud.databases.clear();
		const { code, by } = await doctor(fake);
		assert.equal(code, 1);
		assert.equal(by("migrations")?.status, "fail");
		assert.match(by("migrations")?.message ?? "", /no D1 database named gateweave-track/);
	});

	test("takes the address from the record, and --url overrides it", async () => {
		const fake = await deployed();
		await doctor(fake);
		assert.ok(
			fake.events.some((event) =>
				event.includes("https://gateweave-track.rehearsal.workers.dev/login"),
			),
		);
		fake.events.length = 0;
		await doctor(fake, ["--url", "https://track.example.com"]);
		assert.ok(fake.events.some((event) => event.includes("https://track.example.com/login")));
		assert.ok(!fake.events.some((event) => event.includes("rehearsal.workers.dev")));
	});
});

describe("gateweave doctor track, on a deployment this tool did not make", () => {
	const existing = {
		workers: ["legacy-track"],
		databases: ["legacy-track"],
	} satisfies FakeOptions;
	const args = ["--name", "legacy-track", "--url", "https://legacy-track.someone.workers.dev"];

	test("works from --name and --url alone, and says the release cannot be known", async () => {
		const { code, findings, by, calls } = await doctor(fresh(existing), args);
		assert.equal(code, 0);
		assert.deepEqual(statuses(findings), {
			worker: "ok",
			"secret-better-auth-secret": "ok",
			release: "warn",
			migrations: "ok",
			"sign-up": "warn",
			"first-account": "warn",
			mcp: "warn",
			...OUTSIDE_OK,
		});
		assert.match(by("release")?.message ?? "", /unknown.*newest is v0\.50\.0/);
		// With no record to say where its files are, the newest release is fetched into the cache.
		const clone = calls.find((call) => call.argv.includes("clone"));
		assert.ok(clone?.argv.includes(RELEASE));
	});

	test("migrations are measured against the newest release and only warn", async () => {
		const { code, by } = await doctor(fresh({ ...existing, pending: ["0018_x.sql"] }), args);
		assert.equal(code, 0);
		assert.equal(by("migrations")?.status, "warn");
		assert.match(by("migrations")?.message ?? "", /0018_x\.sql.*older one/);
	});

	test("no D1 database of that name is a warning, not a guess", async () => {
		const { code, by } = await doctor(fresh({ workers: ["legacy-track"] }), args);
		assert.equal(code, 0);
		assert.equal(by("migrations")?.status, "warn");
		assert.equal(by("sign-up"), undefined);
	});

	test("a database without the migrations table is a warning, and is not asked to list", async () => {
		const fake = fresh({ ...existing, migrationsTable: false });
		const { code, by, calls } = await doctor(fake, args);
		assert.equal(code, 0);
		assert.equal(by("migrations")?.status, "warn");
		assert.match(by("migrations")?.message ?? "", /no migrations table/);
		// Listing would create the table in a database doctor did not make.
		assert.equal(calls.filter((call) => call.argv.includes("migrations")).length, 0);
		assert.equal(fake.cloud.migrationsTableCreated, false);
	});

	test("when the database cannot be read, migrations are not listed and it says so", async () => {
		const { code, by, calls } = await doctor(fresh({ ...existing, signUpQueryFails: true }), args);
		assert.equal(code, 0);
		assert.equal(by("migrations")?.status, "warn");
		assert.match(by("migrations")?.message ?? "", /could not be told.*could not be read/);
		assert.equal(calls.filter((call) => call.argv.includes("migrations")).length, 0);
	});

	test("a failing migrations list is a warning that says it could not be told", async () => {
		const { code, by } = await doctor(fresh({ ...existing, migrationsListFails: true }), args);
		assert.equal(code, 0);
		assert.equal(by("migrations")?.status, "warn");
		assert.match(by("migrations")?.message ?? "", /could not be told/);
	});

	test("a release that cannot be cloned is a warning for the migrations and the sign-up", async () => {
		const { code, by } = await doctor(fresh({ ...existing, cloneFails: true }), args);
		assert.equal(code, 0);
		assert.equal(by("migrations")?.status, "warn");
		assert.match(by("migrations")?.message ?? "", /could not be fetched/);
		assert.equal(by("sign-up")?.status, "warn");
	});

	test("without an address nothing is checked from outside, and it says so", async () => {
		const { code, by } = await doctor(fresh(existing), ["--name", "legacy-track"]);
		assert.equal(code, 0);
		assert.equal(by("outside")?.status, "warn");
		assert.match(by("outside")?.fix ?? "", /--url/);
	});

	test("a missing Worker is a fail", async () => {
		const { code, findings } = await doctor(fresh(), args);
		assert.equal(code, 1);
		assert.deepEqual(statuses(findings), { worker: "fail" });
	});

	test("a secret the release requires and the Worker lacks is a fail", async () => {
		const { code, by } = await doctor(
			fresh({ ...existing, secrets: { "legacy-track": [] } }),
			args,
		);
		assert.equal(code, 1);
		assert.equal(by("secret-better-auth-secret")?.status, "fail");
	});
});

describe("what doctor does not quote", () => {
	const args = ["--name", "legacy-track", "--url", "https://legacy-track.someone.workers.dev"];
	const existing = { workers: ["legacy-track"], databases: ["legacy-track"] } satisfies FakeOptions;
	const LEAK = /holder@example\.invalid|Unexpected token/;

	test("a D1 listing that cannot be read is named as such, not quoted", async () => {
		const fake = fresh(existing);
		const run = fake.sys.run;
		fake.sys.run = async (command, uses, options) =>
			uses.includes("d1") && uses.includes("list")
				? { status: 0, stdout: "[holder@example.invalid", stderr: "" }
				: run(command, uses, options);
		const code = await main(["doctor", "track", "--json", ...args], fake.sys);
		assert.equal(code, 3);
		const failure = JSON.parse(fake.output.out);
		assert.equal(failure.code, "lookup-failed");
		assert.match(failure.reason, /Wrangler's listing could not be read/);
		assert.doesNotMatch(fake.output.out + fake.output.err, LEAK);
	});

	test("a D1 listing of null entries is an unreadable listing", async () => {
		const fake = fresh(existing);
		const run = fake.sys.run;
		fake.sys.run = async (command, uses, options) =>
			uses.includes("d1") && uses.includes("list")
				? { status: 0, stdout: "[null]", stderr: "" }
				: run(command, uses, options);
		const code = await main(["doctor", "track", "--json", ...args], fake.sys);
		assert.equal(code, 3);
		assert.match(JSON.parse(fake.output.out).reason, /listing could not be read/);
	});

	test("an answer of the database query that cannot be read is named, not quoted", async () => {
		const fake = fresh(existing);
		const run = fake.sys.run;
		fake.sys.run = async (command, uses, options) =>
			uses.includes("d1") && uses.includes("execute") && uses.includes(SIGN_UP_QUERY)
				? { status: 0, stdout: "[holder@example.invalid", stderr: "" }
				: run(command, uses, options);
		const { by } = await doctor(fake, args);
		assert.match(by("sign-up")?.message ?? "", /Wrangler's answer could not be read/);
		assert.doesNotMatch(fake.output.out + fake.output.err, LEAK);
	});
});

describe("sign-up and MCP", () => {
	const existing = { workers: ["legacy-track"], databases: ["legacy-track"] };
	const args = ["--name", "legacy-track", "--url", "https://legacy-track.someone.workers.dev"];

	test("by invitation: the sign-in page says so, and sign-up is not read from the database", async () => {
		const { by, calls } = await doctor(
			fresh({
				...existing,
				respond: {
					"/login": {
						status: 200,
						headers: {},
						text: "<title>Gateweave Track</title><p>This server takes new accounts by invitation.</p>",
					},
				},
			}),
			args,
		);
		assert.equal(by("sign-up")?.status, "ok");
		assert.equal(by("first-account"), undefined);
		// The one fixed query still runs, for the migrations table, but only once.
		assert.equal(calls.filter((call) => call.argv.includes("execute")).length, 1);
	});

	test("by invitation, read from the database", async () => {
		const { by } = await doctor(
			fresh({ ...existing, deployment: { signUp: "closed", hasAccounts: true } }),
			args,
		);
		assert.equal(by("sign-up")?.status, "ok");
		assert.equal(by("first-account"), undefined);
	});

	test("open with accounts: sign-up is a warning and there is no first-account finding", async () => {
		const { code, by } = await doctor(
			fresh({ ...existing, deployment: { signUp: "open", hasAccounts: true } }),
			args,
		);
		assert.equal(code, 0);
		assert.equal(by("sign-up")?.status, "warn");
		assert.match(by("sign-up")?.fix ?? "", /self-hosting\.md#who-may-sign-up/);
		assert.equal(by("first-account"), undefined);
	});

	test("a closed server with no account yet is still a first-account warning", async () => {
		const { by } = await doctor(
			fresh({ ...existing, deployment: { signUp: null, hasAccounts: false } }),
			args,
		);
		assert.equal(by("sign-up")?.status, "ok");
		assert.equal(by("first-account")?.status, "warn");
	});

	test("a database that cannot be read is an unknown, not a pass", async () => {
		const { code, by } = await doctor(fresh({ ...existing, signUpQueryFails: true }), args);
		assert.equal(code, 0);
		assert.equal(by("sign-up")?.status, "warn");
		assert.match(by("sign-up")?.message ?? "", /could not be told.*no such table/);
	});

	test("BETTER_AUTH_URL among the secrets means MCP is on", async () => {
		const { by } = await doctor(
			fresh({
				...existing,
				secrets: { "legacy-track": ["BETTER_AUTH_SECRET", "BETTER_AUTH_URL"] },
			}),
			args,
		);
		assert.equal(by("mcp")?.status, "ok");
	});

	test("BETTER_AUTH_URL as a text variable shows in the endpoint's answer", async () => {
		const { by } = await doctor(
			fresh({
				...existing,
				respond: {
					"/mcp": { status: 401, headers: { "www-authenticate": "Bearer realm=x" }, text: "" },
				},
			}),
			args,
		);
		assert.equal(by("mcp")?.status, "ok");
	});
});

describe("the checks from outside", () => {
	const existing = { workers: ["legacy-track"], databases: ["legacy-track"] };
	const args = ["--name", "legacy-track", "--url", "https://legacy-track.someone.workers.dev"];

	test("a failing check is a fail with the same words the deploy uses, and exits 1", async () => {
		const { code, by } = await doctor(
			fresh({
				...existing,
				respond: { "/api/sync/deploy-check/snapshot": { status: 200, headers: {}, text: "" } },
			}),
			args,
		);
		assert.equal(code, 1);
		assert.equal(by("outside-sync-gateway")?.status, "fail");
		assert.match(by("outside-sync-gateway")?.message ?? "", /sync gateway.*answered 200, not 401/);
	});

	test("each is tried once: doctor does not wait for an address to come up", async () => {
		const fake = fresh({ ...existing, slowStart: 100 });
		const { code, findings } = await doctor(fake, args);
		assert.equal(code, 1);
		// The MCP check accepts a 404, so the three others are the ones that fail.
		assert.deepEqual(
			findings.filter(({ id }) => id.startsWith("outside-")).map(({ status }) => status),
			["fail", "fail", "fail", "ok"],
		);
		assert.ok(!fake.events.some((event) => event.startsWith("sleep")));
	});
});

describe("what doctor never does", () => {
	test("only reading commands reach Cloudflare, on a recorded and on a foreign deployment", async () => {
		const recorded = await deployed();
		const foreign = fresh({ workers: ["legacy-track"], databases: ["legacy-track"] });
		await doctor(recorded);
		await doctor(foreign, [
			"--name",
			"legacy-track",
			"--url",
			"https://legacy-track.x.workers.dev",
		]);
		for (const { calls } of [recorded, foreign]) {
			assert.ok(calls.length > 0);
			const wrangler = calls.filter((call) => / wrangler@/.test(call.argv.join(" ")));
			assert.ok(wrangler.length > 0);
			// Every Wrangler command is one of: whoami, secret list, d1 list, d1 migrations list, and
			// the one fixed d1 execute.
			assert.deepEqual(
				wrangler.filter((call) => !readsOnly(call)),
				[],
			);
			assert.ok(
				wrangler.every((call) => call.argv.some((arg) => ["whoami", "secret", "d1"].includes(arg))),
			);
			for (const call of wrangler) {
				const text = call.argv.join(" ");
				assert.doesNotMatch(
					text,
					/secret (put|delete|bulk)|d1 (create|delete)|migrations apply|r2 |\bdeploy\b|versions|--file|--secrets-file/,
				);
				if (text.includes(" execute ")) assert.equal(call.argv.at(-1), SIGN_UP_QUERY);
			}
			// Nothing is installed or built; the only other program is git, to fetch a release.
			assert.ok(calls.every((call) => !call.argv.join(" ").includes("pnpm@")));
			const others = calls.filter((call) => !readsOnly(call) && !wrangler.includes(call));
			assert.ok(others.every((call) => call.argv[0] === "git" && call.argv.includes("clone")));
		}
	});

	test("the one query is a single fixed SELECT", () => {
		assert.match(SIGN_UP_QUERY, /^SELECT /);
		assert.doesNotMatch(
			SIGN_UP_QUERY,
			/;|\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA)\b/i,
		);
	});

	test("changes no record and no file it did not need: the record is the one the deploy wrote", async () => {
		const fake = await deployed();
		const { readFileSync } = await import("node:fs");
		const { recordPath } = await import("../src/record.ts");
		const before = readFileSync(recordPath(fake.sys), "utf8");
		await doctor(fake);
		assert.equal(readFileSync(recordPath(fake.sys), "utf8"), before);
	});

	test("a Wrangler failure never prints the API token", async () => {
		const token = "cf-token-0123456789abcdef";
		const fake = fresh({
			workers: ["legacy-track"],
			databases: ["legacy-track"],
			secretListError: `Authentication failed; credential ${token} expired.`,
			env: { CLOUDFLARE_API_TOKEN: token },
		});
		const code = await main(["doctor", "track", "--name", "legacy-track", "--json"], fake.sys);
		assert.equal(code, 3);
		const shown = fake.output.out + fake.output.err;
		assert.equal(shown.includes(token), false);
		assert.match(shown, /\[secret\]/);
	});

	test("prints names and never a token or a value", async () => {
		const fake = await deployed({ env: { CLOUDFLARE_API_TOKEN: "cf-token-0123456789abcdef" } });
		for (const args of [[], ["--url", "https://x.example.com"]]) {
			fake.output.out = "";
			fake.output.err = "";
			await main(["doctor", "track", ...args], fake.sys);
			assert.doesNotMatch(fake.output.out + fake.output.err, /cf-token-0123456789abcdef/);
		}
	});
});

describe("usage and stops", () => {
	test("prints words for people without --json, with the fix under each finding", async () => {
		const fake = await deployed();
		const code = await main(["doctor", "track"], fake.sys);
		assert.equal(code, 0);
		assert.match(fake.output.out, /^Track in Rehearsal \(a1b2c3\):/);
		assert.match(fake.output.out, /WARN {2}Sign-up is open/);
		assert.match(fake.output.out, /Fix: /);
		assert.match(fake.output.out, /0 to fix, 3 to look at, 8 fine\./);
	});

	test("refuses the options of the other command", async () => {
		const fake = fresh();
		assert.equal(await main(["doctor", "track", "--release", "v0.49.0", "--json"], fake.sys), 2);
		assert.equal(JSON.parse(fake.output.out).code, "usage");
		const other = fresh();
		assert.equal(
			await main(["deploy", "track", "--url", "https://x.example.com", "--yes"], other.sys),
			2,
		);
		assert.equal(other.calls.length, 0);
	});

	test("refuses an address that is not one", async () => {
		const fake = fresh();
		assert.equal(
			await main(["doctor", "track", "--url", "track.example.com", "--json"], fake.sys),
			2,
		);
		assert.equal(JSON.parse(fake.output.out).code, "bad-url");
	});

	test("a sign-in that is missing stops it with exit 3, a choice of accounts with exit 4", async () => {
		const out = fresh({ signedIn: false });
		assert.equal(await main(["doctor", "track", "--json"], out.sys), 3);
		const several = fresh({
			accounts: [
				{ id: "a1", name: "One" },
				{ id: "a2", name: "Two" },
			],
		});
		assert.equal(await main(["doctor", "track", "--json"], several.sys), 4);
	});

	test("--help shows the doctor's usage", async () => {
		const fake = fresh();
		assert.equal(await main(["doctor", "track", "--help"], fake.sys), 0);
		assert.match(fake.output.err, /Usage: gateweave doctor track/);
		assert.equal(fake.calls.length, 0);
	});
});

describe("gateweave doctor id", () => {
	test("uses ID's outside check ids on a recorded deployment", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["deploy", "id", "--yes"], fake.sys), 0);
		fake.output.out = "";
		const code = await main(["doctor", "id", "--json"], fake.sys);
		assert.equal(code, 0, fake.output.err);
		const findings = JSON.parse(fake.output.out) as Finding[];
		assert.equal(findings.find(({ id }) => id === "outside-sign-up-page")?.status, "ok");
		assert.equal(findings.find(({ id }) => id === "outside-accounts")?.status, "ok");
		assert.equal(
			findings.find(({ id }) => id === "outside-sign-in-page"),
			undefined,
		);
		assert.equal(findings.find(({ id }) => id === "mcp")?.message, "MCP is not checked for id.");
	});

	test("checks an unrecorded Worker without a record's queue and fixes say deploy id", async () => {
		const fake = fresh({
			workers: ["orphan-id"],
			databases: ["orphan-id"],
			secrets: { "orphan-id": ["BETTER_AUTH_SECRET"] },
		});
		fake.output.out = "";
		const code = await main(
			["doctor", "id", "--json", "--name", "orphan-id", "--url", "https://orphan-id.example.com"],
			fake.sys,
		);
		assert.equal(code, 0, fake.output.err);
		const findings = JSON.parse(fake.output.out) as Finding[];
		const migrations = findings.find(({ id }) => id === "migrations");
		assert.ok(migrations);
		assert.doesNotMatch(migrations?.fix ?? "", /deploy track/);
		assert.equal(findings.find(({ id }) => id === "outside-sign-up-page")?.status, "ok");
	});

	test("a missing D1 for a recorded ID deployment is fixed with deploy id", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["deploy", "id", "--yes"], fake.sys), 0);
		fake.cloud.databases.delete("gateweave-id");
		fake.output.out = "";
		const code = await main(["doctor", "id", "--json"], fake.sys);
		assert.equal(code, 1, fake.output.err);
		const findings = JSON.parse(fake.output.out) as Finding[];
		assert.match(findings.find(({ id }) => id === "migrations")?.fix ?? "", /deploy id/);
	});

	test("human output calls the deployment ID and help is ID's", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["deploy", "id", "--yes"], fake.sys), 0);
		fake.output.out = "";
		fake.output.err = "";
		assert.equal(await main(["doctor", "id"], fake.sys), 0);
		assert.match(fake.output.out, /^ID in Rehearsal/);
		assert.equal(await main(["doctor", "id", "--help"], fake.sys), 0);
		assert.match(fake.output.err, /gateweave doctor id/);
		assert.match(fake.output.err, /Default: gateweave-id/);
	});

	for (const [text, why] of [
		["[null]", "an entry that is null"],
		["[holder@example.invalid", "text that does not parse"],
	] as const) {
		test(`doctor id: a D1 listing with ${why} is unreadable, exit 3, and is not quoted`, async () => {
			const fake = fakeSystem();
			homes.push(fake.home);
			assert.equal(await main(["deploy", "id", "--yes"], fake.sys), 0);
			const run = fake.sys.run;
			fake.sys.run = async (command, uses, options) =>
				uses.includes("d1") && uses.includes("list")
					? { status: 0, stdout: text, stderr: "" }
					: run(command, uses, options);
			fake.output.out = "";
			const code = await main(["doctor", "id", "--json"], fake.sys);
			assert.equal(code, 3);
			assert.match(JSON.parse(fake.output.out).reason, /listing could not be read/);
			assert.doesNotMatch(
				fake.output.out + fake.output.err,
				/holder@example\.invalid|Unexpected token/,
			);
		});
	}

	test("doctor id: a database answer it cannot read is named, not quoted", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["deploy", "id", "--yes"], fake.sys), 0);
		const run = fake.sys.run;
		fake.sys.run = async (command, uses, options) =>
			uses.includes("d1") && uses.includes("execute") && uses.includes(SIGN_UP_QUERY)
				? { status: 0, stdout: "[holder@example.invalid", stderr: "" }
				: run(command, uses, options);
		fake.output.out = "";
		await main(["doctor", "id", "--json"], fake.sys);
		const findings = JSON.parse(fake.output.out) as Finding[];
		assert.match(
			findings.find(({ id }) => id === "sign-up")?.message ?? "",
			/Wrangler's answer could not be read/,
		);
		assert.doesNotMatch(
			fake.output.out + fake.output.err,
			/holder@example\.invalid|Unexpected token/,
		);
	});

	for (const product of ["track", "id"] as const) {
		test(`doctor ${product}: an email or a token in Wrangler's own words is hidden`, async () => {
			const token = "cf-test-token-1234567890";
			const fake = fakeSystem({ env: { CLOUDFLARE_API_TOKEN: token } });
			homes.push(fake.home);
			assert.equal(await main(["deploy", product, "--yes"], fake.sys), 0);
			const run = fake.sys.run;
			const failing = (words: string[], stderr: string) => {
				const before = fake.sys.run;
				fake.sys.run = async (command, uses, options) =>
					words.every((word) => uses.includes(word))
						? { status: 1, stdout: "", stderr }
						: before(command, uses, options);
			};
			// The Worker lookup.
			failing(["secret", "list"], `denied for holder@example.invalid with ${token}`);
			fake.output.out = "";
			assert.equal(await main(["doctor", product, "--json"], fake.sys), 3);
			assert.match(JSON.parse(fake.output.out).reason, /denied for \[email\] with \[secret\]/);
			fake.sys.run = run;

			// The database listing.
			failing(["d1", "list"], "refused holder@example.invalid");
			fake.output.out = "";
			assert.equal(await main(["doctor", product, "--json"], fake.sys), 3);
			assert.match(JSON.parse(fake.output.out).reason, /refused \[email\]/);
			fake.sys.run = run;

			// The database read, which only becomes a finding.
			failing(["d1", "execute"], "no access for holder@example.invalid");
			fake.output.out = "";
			await main(["doctor", product, "--json"], fake.sys);
			assert.doesNotMatch(fake.output.out + fake.output.err, /holder@example\.invalid/);
			assert.match(fake.output.out, /no access for \[email\]/);
			fake.sys.run = run;

			// The migrations list.
			failing(["d1", "migrations"], "no list for holder@example.invalid");
			fake.output.out = "";
			await main(["doctor", product, "--json"], fake.sys);
			assert.doesNotMatch(fake.output.out + fake.output.err, /holder@example\.invalid/);
			assert.match(fake.output.out, /no list for \[email\]/);
		});

		test(`doctor ${product}: an email before a colour reset is not taken for an SSH remote`, async () => {
			const fake = fakeSystem();
			homes.push(fake.home);
			assert.equal(await main(["deploy", product, "--yes"], fake.sys), 0);
			const run = fake.sys.run;
			fake.sys.run = async (command, uses, options) =>
				uses.includes("secret") && uses.includes("list")
					? {
							status: 1,
							stdout: "",
							stderr: "\u001b[31mfailed for holder@example.invalid:\u001b[0m denied",
						}
					: run(command, uses, options);
			fake.output.out = "";
			assert.equal(await main(["doctor", product, "--json"], fake.sys), 3);
			assert.doesNotMatch(fake.output.out + fake.output.err, /holder@example\.invalid/);
			assert.match(JSON.parse(fake.output.out).reason, /failed for \[email\]/);
		});
	}
});
