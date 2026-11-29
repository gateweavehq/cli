import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { parse } from "jsonc-parser";
import { hideSecrets } from "../src/deploy-track.ts";
import { main } from "../src/main.ts";
import { recordPath } from "../src/record.ts";
import type { HttpRequest, RunOptions } from "../src/system.ts";
import { type FakeOptions, fakeSystem, readsOnly, WRANGLER } from "./fake.ts";

// Known fake secrets. Each must reach only what the test allows, and nothing else.
const PAIRWISE_BYTES = Buffer.from("pairwise-bytes-known-to-this-test-only-0123456789").subarray(
	0,
	48,
);
const PAIRWISE = PAIRWISE_BYTES.toString("base64");
const CLIENT_ID = "dGVzdC1jbGllbnQtaWQtMDEyMzQ1Njc4OQ";
const CLIENT_SECRET = "gwid_cs_c2VjcmV0LW9mLXRoZS10ZXN0LWNsaWVudC0wMTIzNDU2Nzg5";
const API_TOKEN = "api-token-known-to-this-test-0123456789";
const OAUTH_TOKEN = "oauth-token-known-to-this-test-abcdefghij";
const SECRETS = { PAIRWISE, CLIENT_SECRET, API_TOKEN, OAUTH_TOKEN };

const ID = "https://gateweave-id.rehearsal.workers.dev";
const TRACK = "https://gateweave-track.rehearsal.workers.dev";
const ADD_APP = join("scripts", "add-app.ts");

const cleanup: string[] = [];
after(() => {
	for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

interface ConnectFakeOptions extends FakeOptions {
	/** Secrets each Worker has besides BETTER_AUTH_SECRET. */
	idSecrets?: string[];
	trackSecrets?: string[];
	/** Client ids already registered in ID for Track's redirect URI. */
	registered?: string[];
	/** Replaces what the fake apps:add prints. */
	appsAddOutput?: string;
	/** A `secret put` of this name fails, echoing its value and the tokens on stderr. */
	failPut?: string;
}

/**
 * Two deployments made by this tool in the fake account, ID and Track, and a fake that also knows
 * `wrangler secret put`, ID's apps:add, the registration query and the provider's two pages.
 */
async function connectFake(options: ConnectFakeOptions = {}) {
	const fake = fakeSystem({ ...options, env: { CLOUDFLARE_API_TOKEN: API_TOKEN, ...options.env } });
	cleanup.push(fake.home);
	const work = mkdtempSync(join(tmpdir(), "gateweave-connect-work-"));
	const keepDir = mkdtempSync(join(tmpdir(), "gateweave-connect-keep-"));
	cleanup.push(work, keepDir);
	const wranglerConfig = join(fake.home, ".wrangler", "config");
	mkdirSync(wranglerConfig, { recursive: true });
	const oauthFile = join(wranglerConfig, "default.toml");
	writeFileSync(
		oauthFile,
		`oauth_token = "${OAUTH_TOKEN}"\nrefresh_token = "refresh-0123456789"\n`,
	);

	const puts: { worker: string; name: string; input: string | undefined }[] = [];
	const appsAdd: { args: string[]; cwd: string }[] = [];
	const registrations = [...(options.registered ?? [])];
	let randomCalls = 0;
	/** Each file written for a person to keep, with the options the write asked for. */
	const kept: { path: string; options: { flag: string; mode: number } }[] = [];
	const secretsOf = (worker: string) => {
		let set = fake.cloud.secrets.get(worker);
		if (!set) {
			set = new Set(["BETTER_AUTH_SECRET"]);
			fake.cloud.secrets.set(worker, set);
		}
		return set;
	};

	const inner = fake.sys.run;
	fake.sys.run = async (command: string, args: string[], runOptions: RunOptions) => {
		const record = () =>
			fake.calls.push({
				argv: [command, ...args],
				cwd: runOptions.cwd,
				accountId: runOptions.env?.CLOUDFLARE_ACCOUNT_ID,
			});
		const at = args.indexOf(`wrangler@${WRANGLER}`);
		const rest = at >= 0 ? args.slice(at + 1) : [];
		if (command === fake.sys.execPath && rest[0] === "secret" && rest[1] === "put") {
			record();
			const name = rest[2] ?? "";
			const worker = rest[rest.indexOf("--name") + 1] ?? "";
			puts.push({ worker, name, input: runOptions.input });
			if (options.failPut === name) {
				return {
					status: 1,
					stdout: "",
					stderr: `✘ [ERROR] A request to the Cloudflare API failed: the body ${runOptions.input} was sent with ${API_TOKEN} and ${OAUTH_TOKEN}\n`,
				};
			}
			secretsOf(worker).add(name);
			return {
				status: 0,
				stdout: `🌀 Creating the secret for the Worker "${worker}"\n✨ Success! Uploaded secret ${name}\n`,
				stderr: "",
			};
		}
		if (
			command === fake.sys.execPath &&
			rest[0] === "d1" &&
			rest[1] === "execute" &&
			rest.join(" ").includes("oauth_client")
		) {
			record();
			// It runs in ID's checkout, whose wrangler.jsonc must name ID's database.
			const config = parse(readFileSync(join(runOptions.cwd, "wrangler.jsonc"), "utf8")) as {
				d1_databases: { database_name: string; database_id?: string }[];
			};
			assert.equal(config.d1_databases[0]?.database_name, "gateweave-id");
			assert.equal(config.d1_databases[0]?.database_id, "uuid-gateweave-id");
			return {
				status: 0,
				stdout: JSON.stringify([
					{ results: registrations.map((id) => ({ client_id: id })), success: true, meta: {} },
				]),
				stderr: "",
			};
		}
		if (command === fake.sys.execPath && args[0] === ADD_APP) {
			record();
			appsAdd.push({ args, cwd: runOptions.cwd });
			// ID's script runs in apps/web and reaches the database through the checkout's config.
			const config = readFileSync(join(runOptions.cwd, "..", "..", "wrangler.jsonc"), "utf8");
			assert.match(config, /"database_name": "gateweave-id"/);
			assert.equal(runOptions.stream, undefined);
			if (options.appsAddOutput !== undefined) {
				registrations.push(CLIENT_ID);
				return { status: 0, stdout: options.appsAddOutput, stderr: "" };
			}
			registrations.push(CLIENT_ID);
			return {
				status: 0,
				stdout: `Registered Gateweave Track. The secret is shown this once, and only its hash is kept.\nclient id:     ${CLIENT_ID}\nclient secret: ${CLIENT_SECRET}\n`,
				stderr: "",
			};
		}
		const result = await inner(command, args, runOptions);
		if (
			command === "git" &&
			args.includes("clone") &&
			args.includes("https://github.com/gateweavehq/id.git")
		) {
			const scripts = join(args.at(-1) ?? "", "apps", "web", "scripts");
			mkdirSync(scripts, { recursive: true });
			writeFileSync(join(scripts, "add-app.ts"), "// ID's apps:add\n");
		}
		return result;
	};

	const innerFetch = fake.sys.fetch;
	fake.sys.fetch = async (url: string, request: HttpRequest = {}) => {
		const { pathname, origin } = new URL(url);
		if (pathname === "/.well-known/openid-configuration") {
			fake.events.push(`fetch GET ${url}`);
			const id = secretsOf("gateweave-id");
			return id.has("BETTER_AUTH_URL") && id.has("OIDC_PAIRWISE_SECRET")
				? { status: 200, headers: {}, text: JSON.stringify({ issuer: origin }) }
				: { status: 404, headers: {}, text: "" };
		}
		if (pathname === "/login" && !url.startsWith(ID)) {
			fake.events.push(`fetch GET ${url}`);
			const track = secretsOf("gateweave-track");
			const on = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"].every((name) =>
				track.has(name),
			);
			return {
				status: 200,
				headers: {},
				text: `<html><head><title>Gateweave Track</title></head><body>${on ? "<button>Continue with Gateweave ID</button>" : ""}</body></html>`,
			};
		}
		return innerFetch(url, request);
	};

	fake.sys.cwd = work;
	fake.sys.writeFile = async (path, data, writeOptions) => {
		kept.push({ path, options: writeOptions });
		await writeFile(path, data, writeOptions);
	};
	fake.sys.random = (bytes: number) => {
		randomCalls++;
		assert.equal(bytes, 48);
		return new Uint8Array(PAIRWISE_BYTES);
	};

	assert.equal(await main(["deploy", "id", "--yes"], fake.sys), 0);
	assert.equal(await main(["deploy", "track", "--yes"], fake.sys), 0);
	for (const name of options.idSecrets ?? []) secretsOf("gateweave-id").add(name);
	for (const name of options.trackSecrets ?? []) secretsOf("gateweave-track").add(name);
	fake.output.out = "";
	fake.output.err = "";
	const callsBefore = fake.calls.length;
	const tmpBefore = new Set(readdirSync(tmpdir()));

	async function connect(args: string[]) {
		fake.output.out = "";
		fake.output.err = "";
		const code = await main(["connect", "id", "track", ...args], fake.sys);
		const result =
			args.includes("--json") && fake.output.out ? JSON.parse(fake.output.out) : undefined;
		return { code, result, out: fake.output.out, err: fake.output.err };
	}

	/** Every file this run could have written to, outside the one the test allows. */
	function writtenFiles(allowed: readonly string[] = []): string[] {
		const files: string[] = [];
		const walk = (dir: string) => {
			let entries: string[];
			try {
				entries = readdirSync(dir);
			} catch {
				return;
			}
			for (const entry of entries) {
				const path = join(dir, entry);
				try {
					const stat = lstatSync(path);
					if (stat.isDirectory()) walk(path);
					else if (stat.isFile()) files.push(path);
				} catch {
					// Another test file removed it meanwhile.
				}
			}
		};
		walk(work);
		walk(fake.home);
		for (const entry of readdirSync(tmpdir())) {
			if (!tmpBefore.has(entry)) walk(join(tmpdir(), entry));
		}
		const skip = new Set([oauthFile, ...allowed].map((path) => resolve(path)));
		return files.filter((path) => !skip.has(resolve(path)));
	}

	return {
		fake,
		work,
		keepDir,
		puts,
		appsAdd,
		registrations,
		connect,
		writtenFiles,
		randomCalls: () => randomCalls,
		kept,
		newCalls: () => fake.calls.slice(callsBefore),
	};
}

function leaked(text: string, which: Record<string, string> = SECRETS): string[] {
	return Object.entries(which)
		.filter(([, value]) => text.includes(value))
		.map(([name]) => name);
}

function leakedInFiles(files: string[], which: Record<string, string> = SECRETS): string[] {
	const found: string[] = [];
	for (const file of files) {
		let text: string;
		try {
			text = readFileSync(file, "latin1");
		} catch {
			continue;
		}
		for (const name of leaked(text, which)) found.push(`${name} in ${file}`);
	}
	return found;
}

describe("gateweave connect id track", () => {
	test("the shared filter hides ID's client secret line, its prefix and OIDC secret assignments", () => {
		assert.equal(hideSecrets("client secret: abcdefghijkl", []), "client secret: [secret]");
		assert.equal(hideSecrets(`{"client_secret": "zz zz"}`, []), `{"client_secret": "[secret]"}`);
		assert.equal(hideSecrets("OIDC_CLIENT_SECRET=xyz123", []), "OIDC_CLIENT_SECRET=[secret]");
		assert.equal(
			hideSecrets('OIDC_PAIRWISE_SECRET: "a b c"', []),
			'OIDC_PAIRWISE_SECRET: "[secret]"',
		);
		assert.equal(hideSecrets("see gwid_cs_abcDEF-_1 here", []), "see [secret] here");
	});

	test("the secrets reach only the stdin of secret put and the --keep-secret-at file", async () => {
		const run = await connectFake();
		const keep = join(run.keepDir, "pairwise.txt");
		const { code, result, out, err } = await run.connect([
			"--keep-secret-at",
			keep,
			"--yes",
			"--json",
		]);
		assert.equal(code, 0, err);
		assert.equal(result.ok, true);
		assert.equal(result.clientId, CLIENT_ID);
		assert.equal(result.registeredNow, true);
		assert.deepEqual(result.id, { worker: "gateweave-id", address: ID, issuer: ID });
		assert.deepEqual(result.track, { worker: "gateweave-track", address: TRACK });
		assert.deepEqual(result.pairwiseSecret, {
			generatedNow: true,
			keptAt: keep,
			shownOnTerminal: false,
		});
		assert.ok(result.checks.length >= 4);
		assert.ok(result.checks.every((check: { ok: boolean }) => check.ok));

		// Where each value went: the generated one to ID, the registration's to Track, on stdin.
		assert.deepEqual(
			run.puts.map(({ worker, name }) => `${worker} ${name}`),
			[
				"gateweave-id BETTER_AUTH_URL",
				"gateweave-id OIDC_PAIRWISE_SECRET",
				"gateweave-track OIDC_CLIENT_SECRET",
				"gateweave-track OIDC_CLIENT_ID",
				"gateweave-track OIDC_ISSUER",
				"gateweave-track OIDC_PROVIDER_NAME",
				"gateweave-track BETTER_AUTH_URL",
			],
		);
		const input = (name: string) => run.puts.find((put) => put.name === name)?.input;
		assert.equal(input("OIDC_PAIRWISE_SECRET"), PAIRWISE);
		assert.equal(input("OIDC_CLIENT_SECRET"), CLIENT_SECRET);
		assert.equal(input("OIDC_CLIENT_ID"), CLIENT_ID);
		assert.equal(input("OIDC_ISSUER"), ID);
		assert.equal(input("OIDC_PROVIDER_NAME"), "Gateweave ID");
		assert.deepEqual(
			run.puts.filter((put) => leaked(put.input ?? "").length > 0).map(({ name }) => name),
			["OIDC_PAIRWISE_SECRET", "OIDC_CLIENT_SECRET"],
		);
		assert.equal(readFileSync(keep, "utf8"), `${PAIRWISE}\n`);
		// Asked for on every platform: new only, and readable by its owner alone. Where the system
		// keeps modes, the file has it.
		assert.deepEqual(run.kept, [{ path: keep, options: { flag: "wx", mode: 0o600 } }]);
		if (process.platform !== "win32") assert.equal(statSync(keep).mode & 0o777, 0o600);

		// Nowhere else: not the screen, not --json, not the record, not a file, not an argument.
		assert.deepEqual(leaked(out), []);
		assert.deepEqual(leaked(err), []);
		assert.deepEqual(leaked(readFileSync(recordPath(run.fake.sys), "utf8")), []);
		assert.deepEqual(leakedInFiles(run.writtenFiles([keep])), []);
		assert.deepEqual(
			run.fake.calls.filter(({ argv }) => leaked(argv.join(" ")).length > 0),
			[],
		);

		// Registered with ID's own apps:add, the redirect and back-channel logout URIs on Track.
		assert.equal(run.appsAdd.length, 1);
		assert.deepEqual(run.appsAdd[0]?.args, [
			ADD_APP,
			"--app",
			"track",
			"--name",
			"Gateweave Track",
			"--redirect-uri",
			`${TRACK}/api/auth/callback/oidc`,
			"--backchannel-logout-uri",
			`${TRACK}/api/auth/backchannel-logout/oidc`,
		]);
		assert.match(run.appsAdd[0]?.cwd ?? "", /[\\/]id[\\/]v0\.50\.0-gateweave-id[\\/]apps[\\/]web$/);

		// The record keeps the client id, never a secret.
		const file = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8"));
		assert.equal(file.deployments.length, 2);
		assert.deepEqual(
			file.connections.map(({ clientId, steps }: { clientId: string; steps: string[] }) => ({
				clientId,
				steps,
			})),
			[{ clientId: CLIENT_ID, steps: ["registered", "connected", "checked"] }],
		);
	});

	test("without --keep-secret-at, a terminal shows the pairwise secret once, with words to keep it", async () => {
		const run = await connectFake({ interactive: true, answer: true });
		const { code, out, err } = await run.connect([]);
		assert.equal(code, 0, err);
		assert.equal(err.split(PAIRWISE).length - 1, 1);
		assert.match(err, /Keep this value now, in your password manager/);
		assert.match(err, /gives everyone a new id in every app/);
		assert.deepEqual(leaked(out), []);
		assert.deepEqual(leaked(err, { CLIENT_SECRET, API_TOKEN, OAUTH_TOKEN }), []);
		assert.deepEqual(leakedInFiles(run.writtenFiles()), []);
		assert.deepEqual(run.fake.questions, ["Make these changes? [y/N] "]);
		assert.match(out, /signs people in through ID \(gateweave-id\) now/);
	});

	test("a second run registers nothing again and replaces no secret", async () => {
		const run = await connectFake();
		const keep = join(run.keepDir, "pairwise.txt");
		assert.equal((await run.connect(["--keep-secret-at", keep, "--yes"])).code, 0);
		const puts = run.puts.length;
		const second = await run.connect(["--yes", "--json"]);
		assert.equal(second.code, 0, second.err);
		assert.equal(second.result.changedNow, false);
		assert.equal(second.result.registeredNow, false);
		assert.equal(second.result.clientId, CLIENT_ID);
		assert.equal(run.appsAdd.length, 1);
		assert.equal(run.puts.length, puts);
		assert.equal(run.randomCalls(), 1);
		assert.equal(run.registrations.length, 1);
		assert.match(second.err, /An earlier run connected these already; nothing will be changed/);
	});

	test("apps:add output in another form stops, and nothing it printed is shown", async () => {
		for (const output of [
			`Registered Gateweave Track.\nclient id ${CLIENT_ID}\nclient secret ${CLIENT_SECRET}\n`,
			`Registered Gateweave Track.\nclient id:     ${CLIENT_ID}\nclient secret: plain-secret-without-its-prefix-0123456789\n`,
			`Registered Gateweave Track.\nclient id:     ${CLIENT_ID}\nclient secret: ${CLIENT_SECRET}\nclient secret: ${CLIENT_SECRET}\n`,
		]) {
			const run = await connectFake({ appsAddOutput: output });
			const keep = join(run.keepDir, "pairwise.txt");
			const { code, result, out, err } = await run.connect([
				"--keep-secret-at",
				keep,
				"--yes",
				"--json",
			]);
			assert.equal(code, 8);
			assert.equal(result.code, "register-output-unreadable");
			for (const text of [out, err]) {
				assert.doesNotMatch(text, /Registered Gateweave Track/);
				assert.ok(!text.includes(CLIENT_ID), "the captured client id is not shown");
				assert.ok(!text.includes("plain-secret-without-its-prefix"));
				assert.deepEqual(leaked(text), []);
			}
			assert.deepEqual(
				run.puts.filter(({ worker }) => worker === "gateweave-track"),
				[],
				"Track is given nothing",
			);
			assert.deepEqual(leakedInFiles(run.writtenFiles([keep])), []);
		}
	});

	test("settings already set are left alone", async () => {
		const run = await connectFake({
			idSecrets: ["BETTER_AUTH_URL", "OIDC_PAIRWISE_SECRET"],
			trackSecrets: ["BETTER_AUTH_URL", "OIDC_PROVIDER_NAME"],
		});
		// No pairwise secret is made, so --json needs no file to keep one in.
		const { code, result, err } = await run.connect(["--yes", "--json"]);
		assert.equal(code, 0, err);
		assert.deepEqual(
			run.puts.map(({ worker, name }) => `${worker} ${name}`),
			[
				"gateweave-track OIDC_CLIENT_SECRET",
				"gateweave-track OIDC_CLIENT_ID",
				"gateweave-track OIDC_ISSUER",
			],
		);
		assert.equal(run.randomCalls(), 0);
		assert.equal(result.pairwiseSecret.generatedNow, false);
		assert.deepEqual(
			result.settings
				.filter(({ setNow }: { setNow: boolean }) => !setNow)
				.map(({ product, name }: { product: string; name: string }) => `${product} ${name}`),
			[
				"id BETTER_AUTH_URL",
				"id OIDC_PAIRWISE_SECRET",
				"track OIDC_PROVIDER_NAME",
				"track BETTER_AUTH_URL",
			],
		);
		assert.match(err, /OIDC_PAIRWISE_SECRET\s+\(already set; left as it is\)/);
		assert.match(err, /OIDC_PROVIDER_NAME\s+\(already set; left as it is\)/);
		assert.doesNotMatch(err, /issuer, ID's BETTER_AUTH_URL .* can never change/);
	});

	test("the plan names both deployments, both addresses and every setting, and waits", async () => {
		const run = await connectFake();
		const { code, err } = await run.connect(["--keep-secret-at", join(run.keepDir, "k")]);
		assert.equal(code, 7);
		for (const text of [
			/Connect Track to ID in the Cloudflare account Rehearsal \(a1b2c3\)/,
			/ID\s+gateweave-id\s+at https:\/\/gateweave-id\.rehearsal\.workers\.dev/,
			/Track\s+gateweave-track\s+at https:\/\/gateweave-track\.rehearsal\.workers\.dev/,
			/On ID \(gateweave-id\):\n\s+BETTER_AUTH_URL\s+https:\/\/gateweave-id\.rehearsal\.workers\.dev\s+\(set now\)/,
			/OIDC_PAIRWISE_SECRET\s+generated here, kept at .*k, never shown\s+\(set now\)/,
			/redirect URI\s+https:\/\/gateweave-track\.rehearsal\.workers\.dev\/api\/auth\/callback\/oidc/,
			/back-channel logout\s+https:\/\/gateweave-track\.rehearsal\.workers\.dev\/api\/auth\/backchannel-logout\/oidc/,
			/OIDC_CLIENT_SECRET\s+from the registration, never shown\s+\(set now\)/,
			/OIDC_CLIENT_ID\s+from the registration\s+\(set now\)/,
			/OIDC_ISSUER\s+https:\/\/gateweave-id\.rehearsal\.workers\.dev\s+\(set now\)/,
			/OIDC_PROVIDER_NAME\s+Gateweave ID\s+\(set now\)/,
			/On Track \(gateweave-track\):[\s\S]*BETTER_AUTH_URL\s+https:\/\/gateweave-track\.rehearsal\.workers\.dev \(this also turns MCP on\)\s+\(set now\)/,
			/Nothing was changed: there is no terminal/,
		]) {
			assert.match(err, text);
		}
		// Before the yes it only read: listings, the one SELECT, outside pages, and the release cache.
		const changes = run
			.newCalls()
			.filter((call) => !readsOnly(call) && !call.argv.includes("clone"));
		assert.deepEqual(changes, []);
		assert.deepEqual(run.puts, []);
		assert.equal(run.appsAdd.length, 0);
		assert.ok(!existsSync(join(run.keepDir, "k")));
	});

	test("on workers.dev the plan warns about the issuer and about Workers that cannot reach each other", async () => {
		const run = await connectFake();
		const { code, err } = await run.connect(["--keep-secret-at", join(run.keepDir, "k")]);
		assert.equal(code, 7);
		assert.match(
			err,
			/Warning: The issuer, ID's BETTER_AUTH_URL \(https:\/\/gateweave-id\.rehearsal\.workers\.dev\), can never change once any app has signed anyone in/,
		);
		assert.match(
			err,
			/Warning: The issuer https:\/\/gateweave-id\.rehearsal\.workers\.dev is a workers\.dev address/,
		);
		assert.match(
			err,
			/Two Workers on workers\.dev cannot reach each other unless each has global_fetch_strictly_public/,
		);
		assert.match(err, /ID's back-channel logout cannot reach Track/);
		assert.match(err, /A Custom Domain on each Worker is the setup that works/);

		const custom = await connectFake();
		const own = await custom.connect([
			"--id-url",
			"https://id.example.com",
			"--track-url",
			"https://track.example.com",
			"--keep-secret-at",
			join(custom.keepDir, "k"),
		]);
		assert.equal(own.code, 7);
		assert.match(own.err, /can never change once any app has signed anyone in/);
		assert.doesNotMatch(own.err, /workers\.dev/);
		assert.match(
			own.err,
			/redirect URI\s+https:\/\/track\.example\.com\/api\/auth\/callback\/oidc/,
		);
	});

	test("--json without --keep-secret-at refuses, as does a run with no terminal", async () => {
		const run = await connectFake();
		const { code, result, err } = await run.connect(["--yes", "--json"]);
		assert.equal(code, 2);
		assert.equal(result.ok, false);
		assert.equal(result.code, "keep-path-needed");
		assert.match(result.reason, /With --json it is never printed/);
		assert.deepEqual(leaked(err), []);
		const plain = await run.connect(["--yes"]);
		assert.equal(plain.code, 2);
		assert.match(plain.err, /Without a terminal it would land in a log/);
		assert.deepEqual(run.puts, []);
		assert.equal(run.randomCalls(), 0);
	});

	test("a --keep-secret-at path inside the working directory is refused before anything runs", async () => {
		const run = await connectFake();
		for (const path of [
			join(run.work, "pairwise.txt"),
			"pairwise.txt",
			join("..", "x", "..", run.work.split(/[\\/]/).at(-1) ?? "", "k"),
		]) {
			const { code, result } = await run.connect(["--keep-secret-at", path, "--yes", "--json"]);
			assert.equal(code, 2, path);
			assert.equal(result.code, "keep-path-inside", path);
		}
		assert.deepEqual(run.newCalls(), []);
		assert.deepEqual(readdirSync(run.work), []);
	});

	test("a --keep-secret-at file that exists is never overwritten", async () => {
		const run = await connectFake();
		const keep = join(run.keepDir, "kept.txt");
		writeFileSync(keep, "a value someone kept\n");
		const { code, result } = await run.connect(["--keep-secret-at", keep, "--yes", "--json"]);
		assert.equal(code, 2);
		assert.equal(result.code, "keep-path-exists");
		assert.equal(readFileSync(keep, "utf8"), "a value someone kept\n");
	});

	test("Track registered in ID without Track's secret stops, says how to recover and registers nothing", async () => {
		const run = await connectFake({ registered: [CLIENT_ID] });
		const { code, result } = await run.connect([
			"--keep-secret-at",
			join(run.keepDir, "k"),
			"--yes",
			"--json",
		]);
		assert.equal(code, 3);
		assert.equal(result.code, "registered-without-secret");
		assert.match(result.reason, /never registers Track a second time/);
		assert.match(result.reason, /secret put OIDC_CLIENT_SECRET --name gateweave-track/);
		assert.match(
			result.reason,
			new RegExp(`DELETE FROM oauth_client WHERE client_id = '${CLIENT_ID}'`),
		);
		assert.equal(run.appsAdd.length, 0);
		assert.deepEqual(run.puts, []);
	});

	test("a Track that already has another provider's client is not changed", async () => {
		const run = await connectFake({
			trackSecrets: ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"],
		});
		const { code, result } = await run.connect([
			"--keep-secret-at",
			join(run.keepDir, "k"),
			"--yes",
			"--json",
		]);
		assert.equal(code, 3);
		assert.equal(result.code, "track-has-provider");
		assert.match(result.reason, /replaces no secret/);
		assert.equal(run.appsAdd.length, 0);
		assert.deepEqual(run.puts, []);
	});

	test("a child process that echoes a secret or a token is filtered", async () => {
		const run = await connectFake({ failPut: "OIDC_CLIENT_SECRET" });
		const keep = join(run.keepDir, "pairwise.txt");
		const { code, result, out, err } = await run.connect([
			"--keep-secret-at",
			keep,
			"--yes",
			"--json",
		]);
		assert.equal(code, 8);
		assert.equal(result.code, "client-secret-not-set");
		assert.match(result.reason, /the body \[secret\] was sent with \[secret\] and \[secret\]/);
		assert.match(result.reason, /DELETE FROM oauth_client/);
		assert.deepEqual(leaked(out), []);
		assert.deepEqual(leaked(err), []);
		const [connection] = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8")).connections;
		assert.equal(connection.clientId, CLIENT_ID);
		assert.deepEqual(connection.steps, ["registered"]);
		assert.deepEqual(leakedInFiles(run.writtenFiles([keep])), []);

		// The generated value, echoed by a failed put, is filtered too, and its file goes again.
		const pairwise = await connectFake({ failPut: "OIDC_PAIRWISE_SECRET" });
		const kept = join(pairwise.keepDir, "pairwise.txt");
		const failed = await pairwise.connect(["--keep-secret-at", kept, "--yes", "--json"]);
		assert.equal(failed.code, 8);
		assert.equal(failed.result.code, "secret-put-failed");
		assert.match(failed.result.reason, /the body \[secret\] was sent/);
		assert.deepEqual(leaked(failed.out), []);
		assert.deepEqual(leaked(failed.err), []);
		assert.ok(!existsSync(kept), "a value that was never set is not left to be kept");
		assert.equal(pairwise.appsAdd.length, 0);
	});

	test("doctor reports the connection on both sides", async () => {
		const run = await connectFake();
		assert.equal(
			(await run.connect(["--keep-secret-at", join(run.keepDir, "k"), "--yes"])).code,
			0,
		);
		const findings = async (product: string) => {
			run.fake.output.out = "";
			await main(["doctor", product, "--json"], run.fake.sys);
			return JSON.parse(run.fake.output.out) as { id: string; status: string; message: string }[];
		};
		const track = (await findings("track")).find(({ id }) => id === "sign-in-provider");
		assert.equal(track?.status, "ok");
		assert.match(
			track?.message ?? "",
			new RegExp(
				`through ID gateweave-id \\(${ID.replaceAll(".", "\\.")}, client id ${CLIENT_ID}\\)`,
			),
		);
		const id = (await findings("id")).find(({ id: found }) => found === "oidc-provider");
		assert.equal(id?.status, "ok");
		assert.match(
			id?.message ?? "",
			/with the issuer https:\/\/gateweave-id\.rehearsal\.workers\.dev/,
		);
		assert.match(
			id?.message ?? "",
			new RegExp(`Track gateweave-track \\(client id ${CLIENT_ID}\\)`),
		);

		// Half a setup is a fail, with the command that finishes it.
		run.fake.cloud.secrets.get("gateweave-track")?.delete("OIDC_CLIENT_SECRET");
		const half = (await findings("track")).find(({ id: found }) => found === "sign-in-provider");
		assert.equal(half?.status, "fail");
		assert.match(half?.message ?? "", /OIDC_CLIENT_SECRET is not set/);
	});

	test("options of other commands are refused, and the new options only belong to connect", async () => {
		const run = await connectFake();
		assert.equal((await run.connect(["--name", "x"])).code, 2);
		assert.equal((await run.connect(["--id-url", "http://id.example.com"])).code, 2);
		assert.equal((await run.connect(["--id-url", "https://id.example.com/path"])).code, 2);
		assert.equal(
			await main(["deploy", "track", "--id-url", "https://id.example.com"], run.fake.sys),
			2,
		);
		assert.equal(await main(["doctor", "id", "--keep-secret-at", "x"], run.fake.sys), 2);
		assert.deepEqual(run.newCalls(), []);
	});
});
