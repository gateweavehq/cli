import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { main } from "../src/main.ts";
import { type FakeOptions, fakeSystem, RELEASE } from "./fake.ts";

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

		fake.cloud.queueIds.set("gwcli-s6-rerun-logouts", "replacement-queue-id");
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
});
