import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { creationsInDeployOutput, requireTranscribedWrangler } from "../src/deploy-track.ts";
import { CliError } from "../src/errors.ts";
import { PRODUCTS } from "../src/products.ts";

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("the tracked Wrangler 4 rehearsal transcript proves Track's database and bucket", () => {
	assert.deepEqual(
		creationsInDeployOutput(
			fixture("wrangler-4-track-deploy.txt"),
			{
				worker: "gateweave-track",
				database: "gateweave-track",
				bucket: "gateweave-track-files",
				queue: null,
			},
			PRODUCTS.track,
		),
		{ database: true, bucket: true, queue: false },
	);
});

test("the tracked Wrangler 4 rehearsal transcript proves ID's database and queue", () => {
	assert.deepEqual(
		creationsInDeployOutput(
			fixture("wrangler-4-id-deploy.txt"),
			{
				worker: "gateweave-id",
				database: "gateweave-id",
				bucket: null,
				queue: "gateweave-id-logouts",
			},
			PRODUCTS.id,
		),
		{ database: true, bucket: false, queue: true },
	);
});

test("provisioning evidence is read when Wrangler writes it to stderr", () => {
	const output = `noise\n🌀 Creating new D1 Database "gateweave-track"...\n✨ DB provisioned 🎉\n`;
	assert.equal(
		creationsInDeployOutput(
			output,
			{
				worker: "gateweave-track",
				database: "gateweave-track",
				bucket: null,
				queue: null,
			},
			PRODUCTS.track,
		).database,
		true,
	);
});

test("a Wrangler major without a recorded transcript is refused before deploy", () => {
	assert.throws(
		() => requireTranscribedWrangler({ ...readPinsLike(), wrangler: "5.0.0" }),
		(error) => error instanceof CliError && error.code === "wrangler-untranscribed",
	);
	assert.doesNotThrow(() => requireTranscribedWrangler(readPinsLike()));
});

function readPinsLike() {
	return {
		pnpm: "12.4.2",
		wrangler: "4.166.0",
		nodeMajor: 22,
		durableObjects: [],
		requiredSecrets: [],
	};
}
