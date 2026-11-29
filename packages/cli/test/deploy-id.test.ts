import assert from "node:assert/strict";
import { rmSync } from "node:fs";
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
});
