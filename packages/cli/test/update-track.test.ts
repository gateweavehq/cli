import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { parse } from "jsonc-parser";
import { CHECK_NAMES } from "../src/checks.ts";
import { main } from "../src/main.ts";
import { cacheDir } from "../src/paths.ts";
import { recordPath } from "../src/record.ts";
import { type Call, type FakeOptions, fakeSystem, RELEASE } from "./fake.ts";

const homes: string[] = [];
after(() => {
	for (const home of homes) rmSync(home, { recursive: true, force: true });
});

const line = (call: Call) => call.argv.join(" ");
const changingDeploy = (call: Call) => line(call).includes("run deploy");
const clone = (call: Call) => line(call).includes(" clone ");

async function deployAt(release: string, name: string, fake = fakeSystem()) {
	homes.push(fake.home);
	const code = await main(
		["deploy", "track", "--name", name, "--release", release, "--yes", "--json"],
		fake.sys,
	);
	assert.equal(code, 0, fake.output.err);
	fake.calls.length = 0;
	fake.events.length = 0;
	fake.output.out = "";
	fake.output.err = "";
	return fake;
}

async function update(fake: ReturnType<typeof fakeSystem>, args: string[]) {
	const code = await main(["update", "track", ...args], fake.sys);
	const result =
		args.includes("--json") && fake.output.out ? JSON.parse(fake.output.out) : undefined;
	return { code, result };
}

describe("gateweave update track", () => {
	test("updates a deployment, keeping its names and database id in the target config", async () => {
		const name = "gwcli-s5-a1b2c3";
		const pending: string[] = [];
		const fake = await deployAt("v0.49.0", name, fakeSystem({ pending }));
		pending.push("0041_update.sql");
		const { code, result } = await update(fake, ["--name", name, "--yes", "--json"]);
		assert.equal(code, 0, fake.output.err);
		assert.equal(result.from, "v0.49.0");
		assert.equal(result.to, RELEASE);
		assert.equal(result.updatedNow, true);
		assert.deepEqual(result.migrations, ["0041_update.sql"]);
		assert.deepEqual(
			result.checks,
			CHECK_NAMES.map((name) => ({ name, ok: true, detail: "passed" })),
		);

		const target = join(cacheDir(fake.sys), "track", `${RELEASE}-${name}`);
		const config = parse(readFileSync(join(target, "wrangler.jsonc"), "utf8"));
		assert.equal(config.name, name);
		assert.equal(config.d1_databases[0].database_name, name);
		assert.equal(config.d1_databases[0].database_id, `uuid-${name}`);
		assert.equal(config.r2_buckets[0].bucket_name, `${name}-files`);
		assert.equal(config.env.cloud.name, "gateweave-track");

		const [record] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(record.release, RELEASE);
		assert.equal(record.databaseId, `uuid-${name}`);
	});

	test("the plan names both releases, the migrations and the release notes before the yes", async () => {
		const name = "gwcli-s5-b1b2c3";
		const pending: string[] = [];
		const fake = await deployAt(
			"v0.49.0",
			name,
			fakeSystem({ pending, interactive: true, answer: false }),
		);
		pending.push("0041_update.sql");
		const { code } = await update(fake, ["--name", name]);
		assert.equal(code, 7);
		const yes = fake.events.indexOf("confirm");
		assert.ok(yes > 0);
		assert.ok(!fake.calls.some(changingDeploy), "nothing that deploys runs when the answer is no");
		assert.ok(fake.calls.some(clone), "the target is fetched to read its migrations and notes");
		for (const text of [
			"v0.49.0 -> v0.50.0",
			"0041_update.sql",
			"[0.50.0]",
			"The update's notes.",
		]) {
			assert.ok(fake.output.err.includes(text), text);
		}
	});

	test("nothing that deploys runs before the yes", async () => {
		const name = "gwcli-s5-c1b2c3";
		const fake = await deployAt("v0.49.0", name, fakeSystem({ interactive: true, answer: true }));
		const { code } = await update(fake, ["--name", name]);
		assert.equal(code, 0);
		const yes = fake.events.indexOf("confirm");
		const deployIndex = fake.calls.findIndex(changingDeploy);
		assert.ok(yes > 0);
		assert.ok(deployIndex > 0);
		const beforeYes = fake.events.slice(0, yes).filter((event) => event.startsWith("run ")).length;
		assert.ok(deployIndex >= beforeYes, "the first deploy runs only after the yes");
	});

	test("lists pending files without creating a missing migrations ledger", async () => {
		const name = "gwcli-s5-123abc";
		const fake = await deployAt(
			"v0.49.0",
			name,
			fakeSystem({ migrationsTable: false, interactive: true, answer: false }),
		);
		const { code } = await update(fake, ["--name", name]);
		assert.equal(code, 7);
		assert.match(fake.output.err, /0000_init\.sql/);
		assert.ok(!fake.cloud.migrationsTableCreated);
		assert.ok(!fake.calls.some(changingDeploy));
	});

	test("checks that the confirmed resources are still in place before deploying", async () => {
		const name = "gwcli-s5-456def";
		const fake = await deployAt("v0.49.0", name, fakeSystem({ interactive: true }));
		fake.sys.confirm = async () => {
			fake.cloud.buckets.delete(`${name}-files`);
			return true;
		};
		const { result } = await update(fake, ["--name", name, "--json"]);
		assert.equal(result.code, "resources-changed");
		assert.ok(!fake.calls.some(changingDeploy));
	});

	test("refuses a release older than the deployed one and runs nothing", async () => {
		const name = "gwcli-s5-d1b2c3";
		const fake = await deployAt(RELEASE, name);
		const { code, result } = await update(fake, [
			"--name",
			name,
			"--to",
			"v0.49.0",
			"--yes",
			"--json",
		]);
		assert.equal(code, 2);
		assert.equal(result.ok, false);
		assert.equal(result.code, "older-release");
		assert.match(result.reason, /append-only/);
		assert.ok(!fake.calls.some(clone));
		assert.ok(!fake.calls.some(changingDeploy));
	});

	test("the same release does nothing and exits zero", async () => {
		const name = "gwcli-s5-e1b2c3";
		const fake = await deployAt(RELEASE, name);
		const { code, result } = await update(fake, ["--name", name, "--yes", "--json"]);
		assert.equal(code, 0);
		assert.equal(result.updatedNow, false);
		assert.equal(result.to, RELEASE);
		assert.ok(!fake.calls.some(clone));
		assert.ok(!fake.calls.some(changingDeploy));
		assert.ok(!fake.events.includes("confirm"));
	});

	test("retries the checks after a successful deploy without deploying twice", async () => {
		const name = "gwcli-s5-789abc";
		const fake = await deployAt("v0.49.0", name);
		const fetch = fake.sys.fetch;
		fake.sys.fetch = (url, request) =>
			new URL(url).pathname === "/login"
				? Promise.resolve({ status: 503, headers: {}, text: "" })
				: fetch(url, request);
		const first = await update(fake, ["--name", name, "--yes", "--json"]);
		assert.equal(first.result.code, "checks-failed");
		assert.equal(fake.calls.filter(changingDeploy).length, 1);
		fake.sys.fetch = fetch;
		fake.output.out = "";
		const second = await update(fake, ["--name", name, "--yes", "--json"]);
		assert.equal(second.code, 0);
		assert.equal(second.result.updatedNow, false);
		assert.equal(second.result.checks.length, CHECK_NAMES.length);
		assert.equal(fake.calls.filter(changingDeploy).length, 1);
	});

	test("updates an unrecorded deployment only when its resources and release are named", async () => {
		const name = "gwcli-s5-f1b2c3";
		const fake = fakeSystem({
			workers: [name],
			databases: [name],
			buckets: [`${name}-files`],
			pending: ["0041_update.sql"],
		});
		homes.push(fake.home);
		const missing = await update(fake, [
			"--name",
			name,
			"--worker",
			name,
			"--database",
			name,
			"--bucket",
			`${name}-files`,
			"--yes",
			"--json",
		]);
		assert.equal(missing.code, 2);
		assert.equal(missing.result.code, "current-release-required");
		assert.match(missing.result.reason, /update-copy\.mjs/);
		fake.output.out = "";
		const done = await update(fake, [
			"--name",
			name,
			"--worker",
			name,
			"--database",
			name,
			"--bucket",
			`${name}-files`,
			"--from",
			"v0.49.0",
			"--yes",
			"--json",
		]);
		assert.equal(done.code, 0, fake.output.err);
		assert.equal(done.result.workerCreated, undefined);
		assert.equal(done.result.updatedNow, true);
		const [remembered] = JSON.parse(readFileSync(recordPath(fake.sys), "utf8")).deployments;
		assert.equal(remembered.external, true);
		fake.output.out = "";
		await main(["deploy", "track", "--name", name, "--yes", "--json"], fake.sys);
		assert.equal(JSON.parse(fake.output.out).code, "name-taken");
	});

	test("works on a cache that does not exist yet: a first update of an unrecorded deployment", async () => {
		const name = "gwcli-s5-0a1b2c";
		const fake = fakeSystem({
			workers: [name],
			databases: [name],
			buckets: [`${name}-files`],
		});
		homes.push(fake.home);
		assert.equal(existsSync(cacheDir(fake.sys)), false);
		const { code, result } = await update(fake, [
			"--name",
			name,
			"--worker",
			name,
			"--database",
			name,
			"--bucket",
			`${name}-files`,
			"--from",
			"v0.49.0",
			"--yes",
			"--json",
		]);
		assert.equal(code, 0, fake.output.err);
		assert.equal(result.updatedNow, true);
		assert.ok(fake.calls.some((call) => line(call).includes("ls-remote")));
	});

	test("works after the cache was cleared", async () => {
		const name = "gwcli-s5-1a2b3c";
		const fake = await deployAt("v0.49.0", name);
		rmSync(cacheDir(fake.sys), { recursive: true, force: true });
		const { code, result } = await update(fake, ["--name", name, "--yes", "--json"]);
		assert.equal(code, 0, fake.output.err);
		assert.equal(result.updatedNow, true);
		assert.ok(fake.calls.some((call) => line(call).includes("ls-remote")));
	});

	test("a failed update deploy never streams a Cloudflare token", async () => {
		const token = "cf-token-0123456789abcdef";
		const behavior: FakeOptions = { env: { CLOUDFLARE_API_TOKEN: token } };
		const name = "gwcli-s5-secret1";
		const fake = await deployAt("v0.49.0", name, fakeSystem(behavior));
		behavior.deployError = `Authentication failed; credential ${token} expired.`;
		const { code, result } = await update(fake, ["--name", name, "--yes", "--json"]);
		assert.equal(code, 8);
		assert.equal(result.code, "deploy-failed");
		const shown = fake.output.out + fake.output.err;
		assert.equal(shown.includes(token), false);
		assert.match(shown, /\[secret\]/);
	});

	test("the help does not claim the command keeps secrets", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["update", "track", "--help"], fake.sys), 0);
		assert.match(fake.output.err, /keeping the names of its Worker, database and bucket\./);
		assert.doesNotMatch(fake.output.err, /secrets/);
	});

	test("says nothing was deployed, and that the retried checks passed", async () => {
		const name = "gwcli-s5-2a3b4c";
		const fake = await deployAt("v0.49.0", name);
		const fetch = fake.sys.fetch;
		fake.sys.fetch = (url, request) =>
			new URL(url).pathname === "/login"
				? Promise.resolve({ status: 503, headers: {}, text: "" })
				: fetch(url, request);
		assert.equal(
			(await update(fake, ["--name", name, "--yes", "--json"])).result.code,
			"checks-failed",
		);
		fake.sys.fetch = fetch;
		fake.output.out = "";
		const code = await main(["update", "track", "--name", name, "--yes"], fake.sys);
		assert.equal(code, 0, fake.output.err);
		assert.match(fake.output.out, /nothing was deployed/);
		assert.match(fake.output.out, new RegExp(`all ${CHECK_NAMES.length} passed`));
		assert.doesNotMatch(fake.output.out, /nothing was run/);
		assert.doesNotMatch(fake.output.out, /again/);
		for (const checkName of CHECK_NAMES) assert.match(fake.output.out, new RegExp(checkName));
	});

	test("says that no checks ran when the deployment was already current", async () => {
		const name = "gwcli-s5-3a4b5c";
		const fake = await deployAt(RELEASE, name);
		const code = await main(["update", "track", "--name", name, "--yes"], fake.sys);
		assert.equal(code, 0, fake.output.err);
		assert.match(fake.output.out, /nothing was deployed/);
		assert.match(fake.output.out, /No checks from outside were run/);
		assert.doesNotMatch(fake.output.out, /nothing was run/);
	});

	test("asks to update, not to create, and says nothing was changed when answered no", async () => {
		const name = "gwcli-s5-4a5b6c";
		const fake = await deployAt("v0.49.0", name, fakeSystem({ interactive: true, answer: false }));
		const { code, result } = await update(fake, ["--name", name, "--json"]);
		assert.equal(code, 7);
		assert.deepEqual(fake.questions, ["Update it? [y/N] "]);
		assert.equal(result.reason, "Nothing was changed.");
		assert.ok(!fake.calls.some(changingDeploy));
	});

	test("says nothing was changed when there is no terminal to ask on", async () => {
		const name = "gwcli-s5-5a6b7c";
		const fake = await deployAt("v0.49.0", name);
		const { code, result } = await update(fake, ["--name", name, "--json"]);
		assert.equal(code, 7);
		assert.equal(result.code, "no-terminal");
		assert.match(result.reason, /^Nothing was changed: there is no terminal/);
		assert.ok(!fake.calls.some(changingDeploy));
	});

	test("an old Node is refused before the cache is made", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		fake.sys.nodeVersion = "20.11.0";
		const { code, result } = await update(fake, ["--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "node-too-old");
		assert.equal(existsSync(cacheDir(fake.sys)), false);
		assert.equal(fake.calls.length, 0);
	});

	test("does not say an unrecorded Worker is deployed when it was never looked up", async () => {
		const name = "gwcli-s5-6a7b8c";
		const fake = fakeSystem();
		homes.push(fake.home);
		const code = await main(
			[
				"update",
				"track",
				"--name",
				name,
				"--worker",
				name,
				"--database",
				name,
				"--bucket",
				`${name}-files`,
				"--from",
				RELEASE,
				"--yes",
			],
			fake.sys,
		);
		assert.equal(code, 0, fake.output.err);
		assert.match(fake.output.out, /already the release of .*as given with --from/);
		assert.match(fake.output.out, /nothing was deployed or checked/);
		assert.doesNotMatch(fake.output.out, /already deployed/);
		assert.doesNotMatch(fake.output.err, /already deployed/);
		assert.ok(!fake.calls.some(changingDeploy));
	});

	for (const flag of ["--from", "--worker", "--database", "--bucket"]) {
		test(`${flag}= with an empty value still counts as given for a recorded deployment`, async () => {
			const name = "gwcli-s5-e1b2c3";
			const fake = await deployAt("v0.49.0", name);
			const { code, result } = await update(fake, ["--name", name, `${flag}=`, "--yes", "--json"]);
			assert.equal(code, 2);
			assert.equal(result.code, "usage");
			assert.ok(!fake.calls.some(changingDeploy));
		});
	}

	test("an address that only starts like a workers.dev address is not taken from the deploy output", async () => {
		const name = "gwcli-s5-a2b2c3";
		const fake = fakeSystem({
			workers: [name],
			databases: [name],
			buckets: [`${name}-files`],
		});
		homes.push(fake.home);
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			return args.includes("deploy") && args.includes("run")
				? {
						...result,
						stdout: `${result.stdout.trimEnd()}.example.org
`,
					}
				: result;
		};
		const { code, result } = await update(fake, [
			"--name",
			name,
			"--worker",
			name,
			"--database",
			name,
			"--bucket",
			`${name}-files`,
			"--from",
			"v0.49.0",
			"--yes",
			"--json",
		]);
		assert.equal(code, 9);
		assert.equal(result.code, "address-unknown");
	});

	test("the help says the release notes it finds, not all of them", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["update", "track", "--help"], fake.sys), 0);
		assert.match(fake.output.err, /the migrations and the release notes it finds, and waits/);
	});

	test("a migration query answer that cannot be read is named, not quoted", async () => {
		const name = "gwcli-s5-9a8b7c";
		const fake = await deployAt("v0.49.0", name);
		const run = fake.sys.run;
		fake.sys.run = async (command, uses, options) =>
			uses.includes("d1") && uses.includes("execute")
				? { status: 0, stdout: "[holder@example.invalid", stderr: "" }
				: run(command, uses, options);
		const { code, result } = await update(fake, ["--name", name, "--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "migrations-unreadable");
		assert.match(result.reason, /Wrangler's answer could not be read/);
		assert.doesNotMatch(
			fake.output.out + fake.output.err,
			/holder@example\.invalid|Unexpected token/,
		);
		assert.ok(!fake.calls.some(changingDeploy));
	});

	test("an address after a ( inside another URL's path is not taken by update track", async () => {
		const name = "gwcli-s5-par0t0";
		const fake = await deployAt("v0.49.0", name);
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			return args.includes("run") && args.includes("deploy")
				? {
						...result,
						stdout: result.stdout.replace(
							/ {2}https:\/\/\S+/,
							`  https://other.example/x(https://${name}.x.workers.dev/`,
						),
					}
				: result;
		};
		const { code, result } = await update(fake, ["--name", name, "--yes", "--json"]);
		assert.equal(code, 0, fake.output.err);
		assert.equal(result.address, `https://${name}.rehearsal.workers.dev`);
	});

	test("update track streams the deploy's output without a secret or an email address", async () => {
		const name = "gwcli-s5-str0t0";
		const options: FakeOptions = {};
		const fake = await deployAt("v0.49.0", name, fakeSystem(options));
		options.deployError = "denied for holder@example.invalid, BETTER_AUTH_SECRET=hunter2hunter2\n";
		const { code } = await update(fake, ["--name", name, "--yes", "--json"]);
		assert.equal(code, 8);
		assert.doesNotMatch(
			fake.output.err + fake.output.out,
			/holder@example\.invalid|hunter2hunter2/,
		);
		assert.match(fake.output.err, /denied for \[email\], BETTER_AUTH_SECRET=\[secret\]/);
	});

	test("update track has no --queue", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["update", "track", "--queue", "x", "--json"], fake.sys), 2);
		assert.match(JSON.parse(fake.output.out).reason, /has no option --queue/);
	});
});

describe("gateweave update id", () => {
	async function updateId(fake: ReturnType<typeof fakeSystem>, args: string[]) {
		const code = await main(["update", "id", ...args], fake.sys);
		const result =
			args.includes("--json") && fake.output.out ? JSON.parse(fake.output.out) : undefined;
		return { code, result };
	}

	test("keeps the recorded queue in the target config", async () => {
		const name = "gwcli-s5-id-queue";
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(
			await main(["deploy", "id", "--name", name, "--release", "v0.49.0", "--yes"], fake.sys),
			0,
			fake.output.err,
		);
		fake.output.out = "";
		fake.output.err = "";
		const code = await main(["update", "id", "--name", name, "--yes"], fake.sys);
		assert.equal(code, 0, fake.output.err);
		const target = join(cacheDir(fake.sys), "id", `${RELEASE}-${name}`);
		const config = parse(readFileSync(join(target, "wrangler.jsonc"), "utf8"));
		assert.equal(config.queues.producers[0].queue, `${name}-logouts`);
		assert.equal(config.queues.consumers[0].queue, `${name}-logouts`);
	});

	test("--help shows update id usage, not Track's", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["update", "id", "--help"], fake.sys), 0);
		assert.match(fake.output.err, /gateweave update id/);
		assert.match(fake.output.err, /Default: gateweave-id/);
		assert.doesNotMatch(fake.output.err, /--no-attachments/);
	});

	async function deployedId(name: string) {
		const fake = fakeSystem({ pending: [] });
		homes.push(fake.home);
		assert.equal(
			await main(["deploy", "id", "--name", name, "--release", "v0.49.0", "--yes"], fake.sys),
			0,
			fake.output.err,
		);
		fake.output.out = "";
		fake.output.err = "";
		fake.calls.length = 0;
		return fake;
	}

	for (const flag of ["--from", "--worker", "--database"]) {
		test(`update id: ${flag}= with an empty value still counts as given for a recorded deployment`, async () => {
			const name = "gwcli-s5-ide0";
			const fake = await deployedId(name);
			const code = await main(
				["update", "id", "--name", name, `${flag}=`, "--yes", "--json"],
				fake.sys,
			);
			assert.equal(code, 2);
			assert.equal(JSON.parse(fake.output.out).code, "usage");
			assert.ok(!fake.calls.some(changingDeploy));
		});
	}

	test("update id does not take an address that only starts like a workers.dev address", async () => {
		const name = "gwcli-s5-ida0";
		const fake = await deployedId(name);
		// The record keeps the address of the first deploy, so the update must not fall back to a
		// lookalike: it is a release deploy's own output that is read.
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			return args.includes("run") && args.includes("deploy")
				? {
						...result,
						stdout: result.stdout.replace(
							/ {2}https:\/\/\S+/,
							"  https://example.org/go/https://gwcli-s5-ida0.x.workers.dev/",
						),
					}
				: result;
		};
		const code = await main(["update", "id", "--name", name, "--yes", "--json"], fake.sys);
		assert.equal(code, 0, fake.output.err);
		const result = JSON.parse(fake.output.out);
		assert.equal(result.address, `https://${name}.rehearsal.workers.dev`);
		assert.ok(!JSON.stringify(result).includes("example.org"));
	});

	test("update id reports a migration answer it cannot read without quoting it", async () => {
		const name = "gwcli-s5-idm0";
		const fake = await deployedId(name);
		const run = fake.sys.run;
		fake.sys.run = async (command, uses, options) =>
			uses.includes("d1") && uses.includes("execute")
				? { status: 0, stdout: "[holder@example.invalid", stderr: "" }
				: run(command, uses, options);
		const code = await main(["update", "id", "--name", name, "--yes", "--json"], fake.sys);
		assert.equal(code, 3);
		const result = JSON.parse(fake.output.out);
		assert.equal(result.code, "migrations-unreadable");
		assert.doesNotMatch(
			fake.output.out + fake.output.err,
			/holder@example\.invalid|Unexpected token/,
		);
		assert.ok(!fake.calls.some(changingDeploy));
	});

	async function deployedIdWith(name: string, options: FakeOptions) {
		const fake = fakeSystem(options);
		homes.push(fake.home);
		assert.equal(
			await main(["deploy", "id", "--name", name, "--release", "v0.49.0", "--yes"], fake.sys),
			0,
			fake.output.err,
		);
		fake.output.out = "";
		fake.output.err = "";
		fake.calls.length = 0;
		return fake;
	}

	test("an address after a ( inside another URL's path is not taken by update id", async () => {
		const name = "gwcli-s5-par0id";
		const fake = await deployedId(name);
		const run = fake.sys.run;
		fake.sys.run = async (command, args, options) => {
			const result = await run(command, args, options);
			return args.includes("run") && args.includes("deploy")
				? {
						...result,
						stdout: result.stdout.replace(
							/ {2}https:\/\/\S+/,
							`  https://other.example/x(https://${name}.x.workers.dev/`,
						),
					}
				: result;
		};
		const code = await main(["update", "id", "--name", name, "--yes", "--json"], fake.sys);
		assert.equal(code, 0, fake.output.err);
		assert.equal(JSON.parse(fake.output.out).address, `https://${name}.rehearsal.workers.dev`);
	});

	test("update id streams the deploy's output without a secret or an email address", async () => {
		const name = "gwcli-s5-str0id";
		const options: FakeOptions = {};
		const fake = await deployedIdWith(name, options);
		options.deployError = "denied for holder@example.invalid, BETTER_AUTH_SECRET=hunter2hunter2\n";
		const code = await main(["update", "id", "--name", name, "--yes", "--json"], fake.sys);
		assert.equal(code, 8);
		assert.doesNotMatch(
			fake.output.err + fake.output.out,
			/holder@example\.invalid|hunter2hunter2/,
		);
		assert.match(fake.output.err, /denied for \[email\], BETTER_AUTH_SECRET=\[secret\]/);
	});

	test("update id's queue lookup reason hides an email and a token in the --json reason", async () => {
		const name = "gwcli-s5-que0id";
		const token = "cf-test-token-1234567890";
		const options: FakeOptions = { env: { CLOUDFLARE_API_TOKEN: token } };
		const fake = await deployedIdWith(name, options);
		options.queueLookupError = `denied for holder@example.invalid with ${token}`;
		const code = await main(["update", "id", "--name", name, "--yes", "--json"], fake.sys);
		assert.equal(code, 3);
		const result = JSON.parse(fake.output.out);
		assert.equal(result.code, "lookup-failed");
		assert.match(result.reason, /denied for \[email\] with \[secret\]/);
		assert.doesNotMatch(fake.output.out + fake.output.err, /holder@example\.invalid|cf-test-token/);
		assert.ok(!fake.calls.some(changingDeploy));
	});

	describe("for a deployment this tool did not record", () => {
		const name = "gwcli-s5-unrec";
		const resources = () => ({
			workers: [name],
			databases: [name],
			queues: ["custom-queue"],
		});
		const flags = ["--name", name, "--worker", name, "--database", name, "--from", "v0.49.0"];

		test("asks for the queue, not for a bucket, and names the queue it is given", async () => {
			const fake = fakeSystem(resources());
			homes.push(fake.home);
			const asked = await updateId(fake, [...flags, "--yes", "--json"]);
			assert.equal(asked.code, 2);
			assert.equal(asked.result.code, "unrecorded-deployment");
			assert.match(asked.result.reason, /--worker, --database and --queue/);
			assert.doesNotMatch(asked.result.reason, /--bucket|--no-attachments|update-copy/);

			fake.output.out = "";
			const done = await updateId(fake, [...flags, "--queue", "custom-queue", "--yes", "--json"]);
			assert.equal(done.code, 0, fake.output.err);
			assert.equal(done.result.queue, "custom-queue");
			assert.equal(done.result.bucket, null);
			const target = join(cacheDir(fake.sys), "id", `${RELEASE}-${name}`);
			const config = parse(readFileSync(join(target, "wrangler.jsonc"), "utf8"));
			assert.equal(config.queues.producers[0].queue, "custom-queue");
			assert.equal(config.queues.consumers[0].queue, "custom-queue");
		});

		test("a queue that does not exist stops it before anything deploys", async () => {
			const fake = fakeSystem({ workers: [name], databases: [name] });
			homes.push(fake.home);
			const { code, result } = await updateId(fake, [
				...flags,
				"--queue",
				"custom-queue",
				"--yes",
				"--json",
			]);
			assert.equal(code, 3);
			assert.equal(result.code, "queue-missing");
			assert.ok(!fake.calls.some(changingDeploy));
		});

		test("an answer about another queue is unreadable, exit 3", async () => {
			const fake = fakeSystem(resources());
			homes.push(fake.home);
			const run = fake.sys.run;
			fake.sys.run = async (command, args, options) =>
				args.includes("queues") && args.includes("info")
					? { status: 0, stdout: "Queue Name: other\nQueue ID: abc123def456\n", stderr: "" }
					: run(command, args, options);
			const { code, result } = await updateId(fake, [
				...flags,
				"--queue",
				"custom-queue",
				"--yes",
				"--json",
			]);
			assert.equal(code, 3);
			assert.equal(result.code, "lookup-failed");
			assert.ok(!fake.calls.some(changingDeploy));
		});

		for (const id of ["undefined", "A".repeat(32), "a".repeat(31)]) {
			test(`a queue id of ${id.slice(0, 12)} is unreadable, exit 3, and nothing deploys`, async () => {
				const fake = fakeSystem(resources());
				homes.push(fake.home);
				const run = fake.sys.run;
				fake.sys.run = async (command, args, options) =>
					args.includes("queues") && args.includes("info")
						? {
								status: 0,
								stdout: `Queue Name: custom-queue\nQueue ID: ${id}\n`,
								stderr: "",
							}
						: run(command, args, options);
				const { code, result } = await updateId(fake, [
					...flags,
					"--queue",
					"custom-queue",
					"--yes",
					"--json",
				]);
				assert.equal(code, 3);
				assert.equal(result.code, "lookup-failed");
				assert.ok(!fake.calls.some(changingDeploy));
				assert.ok(!existsSync(recordPath(fake.sys)));
			});
		}

		test("an empty --queue is not a queue", async () => {
			const fake = fakeSystem(resources());
			homes.push(fake.home);
			const { code, result } = await updateId(fake, [...flags, "--queue=", "--yes", "--json"]);
			assert.equal(code, 2);
			assert.equal(result.code, "unrecorded-deployment");
		});
	});

	test("update id refuses --queue for a deployment that has a record", async () => {
		const name = "gwcli-s5-rec0id";
		const fake = await deployedId(name);
		const { code, result } = await updateId(fake, [
			"--name",
			name,
			"--queue",
			"custom-queue",
			"--yes",
			"--json",
		]);
		assert.equal(code, 2);
		assert.equal(result.code, "usage");
		assert.match(result.reason, /--queue/);
		assert.ok(!fake.calls.some(changingDeploy));
	});

	test("update id has no --bucket, and its help lists --queue and the notes it finds", async () => {
		const fake = fakeSystem();
		homes.push(fake.home);
		assert.equal(await main(["update", "id", "--bucket", "x", "--json"], fake.sys), 2);
		assert.match(JSON.parse(fake.output.out).reason, /has no option --bucket/);
		fake.output.err = "";
		assert.equal(await main(["update", "id", "--help"], fake.sys), 0);
		assert.match(fake.output.err, /--queue <name>/);
		assert.match(fake.output.err, /the migrations and the release notes it finds, and waits/);
	});
});
