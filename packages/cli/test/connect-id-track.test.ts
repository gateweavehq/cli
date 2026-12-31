import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { parse } from "jsonc-parser";
import { decodeEntities } from "../src/checks.ts";
import { shellArg } from "../src/connect.ts";
import { hideSecrets, withoutCredentials } from "../src/deploy-track.ts";
import { main } from "../src/main.ts";
import { cacheDir, configDir } from "../src/paths.ts";
import { type ConnectionRecord, recordPath, saveConnection, saveRecord } from "../src/record.ts";
import { backchannelLogoutUri } from "../src/registration.ts";
import {
	type HttpRequest,
	type HttpResponse,
	PROCESS_TIMEOUTS,
	type RunOptions,
	runProcess,
} from "../src/system.ts";
import { type FakeOptions, fakeSystem, readsOnly, WRANGLER } from "./fake.ts";

// Known fake secrets, in the shapes ID makes them. Each must reach only what the test allows.
const PAIRWISE_BYTES = Buffer.from("pairwise-bytes-known-to-this-test-only-0123456789").subarray(
	0,
	48,
);
const PAIRWISE = PAIRWISE_BYTES.toString("base64");
const CLIENT_ID = Buffer.from("test-client-id-012345678").toString("base64url");
const OTHER_CLIENT_ID = Buffer.from("another-client-id-987654").toString("base64url");
const CLIENT_SECRET = `gwid_cs_${Buffer.from("secret-of-the-test-client-012345").toString("base64url")}`;
const API_TOKEN = "api-token-known-to-this-test-0123456789";
const OAUTH_TOKEN = "oauth-token-known-to-this-test-abcdefghij";
const SECRETS = { PAIRWISE, CLIENT_SECRET, API_TOKEN, OAUTH_TOKEN };
/** In Wrangler's deployment JSON, which is read and never shown. */
const AUTHOR_EMAIL = "deployment-author@example.com";

const ID = "https://gateweave-id.rehearsal.workers.dev";
const TRACK = "https://gateweave-track.rehearsal.workers.dev";
const RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const ADD_APP = join("scripts", "add-app.ts");
const STRICT = "global_fetch_strictly_public";
const LOCK = "connect-id-track.lock";

const cleanup: string[] = [];
after(() => {
	for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

interface ConnectFakeOptions extends FakeOptions {
	/** Secrets each Worker has besides BETTER_AUTH_SECRET. */
	idSecrets?: string[];
	trackSecrets?: string[];
	/** Text variables of each Worker, by name. */
	idVars?: Record<string, string>;
	trackVars?: Record<string, string>;
	/** Other bindings of Track, by name and type. */
	trackBindings?: Record<string, string>;
	/** Each Worker's compatibility flags. Default: Track has global_fetch_strictly_public, ID not. */
	idFlags?: string[];
	trackFlags?: string[];
	/** Client ids already registered in ID for Track's redirect URI. */
	registered?: string[];
	/** Overrides the registration lookup with a failed or unreadable response. */
	registrationFailure?: "command" | "json";
	/** Replaces what the fake apps:add prints, and its status and stderr. */
	appsAdd?: { stdout: string; status?: number; stderr?: string };
	/** The client id ID keeps for the app apps:add registers. Default: CLIENT_ID. */
	registerAs?: string;
	/** A `secret put` of this name fails, echoing its value and the tokens on stderr. */
	failPut?: string;
	/** Makes this look fail. */
	failLook?: "deployments" | "versions";
	/** A secret the secret list shows and the deployed version does not. */
	missingFromVersion?: string;
	/** How many versions the deployment spreads over. */
	versions?: number;
	/** ID's discovery never answers. */
	discoveryDown?: boolean;
	/** A button Track's sign-in page shows whatever is set. */
	extraButton?: string;
	/** The name on Track's provider button, instead of the one set. */
	buttonName?: string;
}

/**
 * Two deployments made by this tool in the fake account, ID and Track, and a fake that also knows
 * `wrangler secret put`, the deployed version's bindings, ID's apps:add, the registration query and
 * the two pages the checks read.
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

	const state = {
		failPut: options.failPut,
		beforeOpen: undefined as (() => void) | undefined,
		/** A put of this name is taken by Cloudflare, but its answer is lost: Wrangler fails. */
		lostPut: undefined as string | undefined,
		/** Every `secret list` after a put of this name fails. */
		failListAfter: undefined as string | undefined,
		listFails: false,
		resourceProof: undefined as HttpResponse | undefined,
	};
	const puts: {
		worker: string;
		name: string;
		input: string | undefined;
		errBefore: string;
		/** The record file as it was when this put ran, or null. */
		recordBefore: string | null;
	}[] = [];
	const appsAdd: { args: string[]; cwd: string }[] = [];
	const registrations = [...(options.registered ?? [])];
	const logoutUris = new Map<string, unknown>(
		registrations.map((id) => [id, backchannelLogoutUri(TRACK)]),
	);
	/** What each put set, so the pages show what Track was given. */
	const values = new Map<string, string>();
	const vars: Record<string, Record<string, string>> = {
		"gateweave-id": { ...options.idVars },
		"gateweave-track": { ...options.trackVars },
	};
	let randomCalls = 0;
	/** Each file opened for a person to keep, with the flags and mode asked for. */
	const kept: { path: string; flags: number; mode: number }[] = [];
	const secretsOf = (worker: string) => {
		let set = fake.cloud.secrets.get(worker);
		if (!set) {
			set = new Set(["BETTER_AUTH_SECRET"]);
			fake.cloud.secrets.set(worker, set);
		}
		return set;
	};
	const setting = (worker: string, name: string) =>
		vars[worker]?.[name] ?? (secretsOf(worker).has(name) ? values.get(`${worker} ${name}`) : null);
	const isSet = (worker: string, name: string) =>
		vars[worker]?.[name] !== undefined || secretsOf(worker).has(name);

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
		const worker = rest[rest.indexOf("--name") + 1] ?? "";
		if (
			command === fake.sys.execPath &&
			rest[0] === "secret" &&
			rest[1] === "list" &&
			state.listFails
		) {
			record();
			return {
				status: 1,
				stdout: "",
				stderr: "✘ [ERROR] A request to the Cloudflare API failed.\n",
			};
		}
		if (command === fake.sys.execPath && rest[0] === "secret" && rest[1] === "put") {
			record();
			const name = rest[2] ?? "";
			puts.push({
				worker,
				name,
				input: runOptions.input,
				errBefore: fake.output.err,
				recordBefore: existsSync(recordPath(fake.sys))
					? readFileSync(recordPath(fake.sys), "utf8")
					: null,
			});
			if (state.failListAfter === name) state.listFails = true;
			if (state.lostPut === name) {
				secretsOf(worker).add(name);
				values.set(`${worker} ${name}`, runOptions.input ?? "");
				return { status: 1, stdout: "", stderr: "✘ [ERROR] The connection was reset.\n" };
			}
			if (state.failPut === name) {
				return {
					status: 1,
					stdout: "",
					stderr: `✘ [ERROR] A request to the Cloudflare API failed: the body ${runOptions.input} was sent with ${API_TOKEN} and ${OAUTH_TOKEN}\n`,
				};
			}
			secretsOf(worker).add(name);
			values.set(`${worker} ${name}`, runOptions.input ?? "");
			return {
				status: 0,
				stdout: `🌀 Creating the secret for the Worker "${worker}"\n✨ Success! Uploaded secret ${name}\n`,
				stderr: "",
			};
		}
		if (command === fake.sys.execPath && rest[0] === "deployments" && rest[1] === "status") {
			record();
			if (options.failLook === "deployments") {
				return {
					status: 1,
					stdout: "",
					stderr: "✘ [ERROR] A request to the Cloudflare API failed.\n",
				};
			}
			const versions = Array.from({ length: options.versions ?? 1 }, (_, index) => ({
				version_id: `0000000${index}-aaaa-bbbb-cccc-${worker.length.toString().padStart(12, "0")}`,
				percentage: 100 / (options.versions ?? 1),
			}));
			return {
				status: 0,
				stdout: JSON.stringify({ id: "d1", author_email: AUTHOR_EMAIL, versions }),
				stderr: "",
			};
		}
		if (command === fake.sys.execPath && rest[0] === "versions" && rest[1] === "view") {
			record();
			if (options.failLook === "versions") {
				return {
					status: 1,
					stdout: "",
					stderr: "✘ [ERROR] A request to the Cloudflare API failed.\n",
				};
			}
			const flags =
				worker === "gateweave-track" ? (options.trackFlags ?? [STRICT]) : (options.idFlags ?? []);
			const bindings = [
				{ type: "d1", name: "DB", id: `uuid-${worker}` },
				...[...secretsOf(worker)]
					.filter((name) => name !== options.missingFromVersion)
					.map((name) => ({ type: "secret_text", name })),
				...Object.entries(vars[worker] ?? {}).map(([name, text]) => ({
					type: "plain_text",
					name,
					text,
				})),
				...Object.entries(worker === "gateweave-track" ? (options.trackBindings ?? {}) : {}).map(
					([name, type]) => ({ type, name }),
				),
			];
			return {
				status: 0,
				stdout: JSON.stringify({
					id: rest[2],
					metadata: { author_email: AUTHOR_EMAIL },
					resources: {
						bindings,
						script_runtime: { compatibility_date: "2026-01-01", compatibility_flags: flags },
					},
				}),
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
			if (options.registrationFailure === "command") {
				return { status: 1, stdout: "", stderr: `D1 lookup failed with ${API_TOKEN}` };
			}
			if (options.registrationFailure === "json") {
				return { status: 0, stdout: "unreadable", stderr: "" };
			}
			return {
				status: 0,
				stdout: JSON.stringify([
					{
						results: registrations.map((id) => ({
							client_id: id,
							backchannel_logout_uri: logoutUris.get(id),
						})),
						success: true,
						meta: {},
					},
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
			const id = options.registerAs ?? CLIENT_ID;
			registrations.push(id);
			logoutUris.set(id, args[args.indexOf("--backchannel-logout-uri") + 1]);
			if (options.appsAdd !== undefined) {
				return {
					status: options.appsAdd.status ?? 0,
					stdout: options.appsAdd.stdout,
					stderr: options.appsAdd.stderr ?? "",
				};
			}
			return {
				status: 0,
				stdout: `Registered Gateweave Track. The secret is shown this once, and only its hash is kept.\nclient id:     ${CLIENT_ID}\nclient secret: ${CLIENT_SECRET}\n`,
				stderr: "(node) ExperimentalWarning: Type Stripping is an experimental feature\n",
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
			return !options.discoveryDown &&
				isSet("gateweave-id", "BETTER_AUTH_URL") &&
				isSet("gateweave-id", "OIDC_PAIRWISE_SECRET")
				? { status: 200, headers: {}, text: JSON.stringify({ issuer: origin }) }
				: { status: 404, headers: {}, text: "" };
		}
		if (pathname === RESOURCE_PATH) {
			assert.deepEqual(request, { method: "GET" });
			fake.events.push(`fetch GET ${url}`);
			if (state.resourceProof) return state.resourceProof;
			const pinned = setting("gateweave-track", "BETTER_AUTH_URL");
			return pinned
				? {
						status: 200,
						headers: {},
						text: JSON.stringify({ resource: new URL("/mcp", pinned).href }),
					}
				: { status: 404, headers: {}, text: "" };
		}
		if (pathname === "/login" && !url.startsWith(ID) && !url.startsWith("https://id.")) {
			fake.events.push(`fetch GET ${url}`);
			const track = "gateweave-track";
			const on = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"].every((name) =>
				isSet(track, name),
			);
			const name = options.buttonName ?? setting(track, "OIDC_PROVIDER_NAME") ?? "single sign-on";
			const issuer = setting(track, "OIDC_ISSUER");
			const buttons = [
				...(on ? [`<button>Continue with ${name}</button>`] : []),
				...(options.extraButton ? [`<button>Continue with ${options.extraButton}</button>`] : []),
			].join("");
			return {
				status: 200,
				headers: {
					"content-security-policy": `default-src 'none'; img-src 'self' data: blob: https://avatars.githubusercontent.com${issuer ? ` ${new URL(issuer).origin}` : ""}; font-src 'self'`,
				},
				text: `<html><head><title>Gateweave Track</title></head><body>${buttons}</body></html>`,
			};
		}
		return innerFetch(url, request);
	};

	fake.sys.cwd = work;
	fake.sys.openNew = async (path, flags, mode) => {
		kept.push({ path, flags, mode });
		state.beforeOpen?.();
		return open(path, flags, mode);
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

	/** Every file this run could have written to, outside the ones the test allows. */
	function writtenFiles(allowed: readonly string[] = []): string[] {
		const files: string[] = [];
		const visit = (path: string) => {
			let stat: ReturnType<typeof lstatSync>;
			try {
				stat = lstatSync(path);
			} catch {
				return; // Another test file removed it meanwhile.
			}
			if (stat.isFile()) {
				files.push(path);
				return;
			}
			if (!stat.isDirectory()) return;
			let entries: string[] = [];
			try {
				entries = readdirSync(path);
			} catch {
				return;
			}
			for (const entry of entries) visit(join(path, entry));
		};
		visit(work);
		visit(fake.home);
		// The OS temp folder: new folders, and new files at its top level too.
		for (const entry of readdirSync(tmpdir())) {
			if (!tmpBefore.has(entry)) visit(join(tmpdir(), entry));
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
		logoutUris,
		values,
		vars,
		state,
		connect,
		writtenFiles,
		randomCalls: () => randomCalls,
		kept,
		newCalls: () => fake.calls.slice(callsBefore),
		changes: () =>
			fake.calls
				.slice(callsBefore)
				.filter((call) => !readsOnly(call) && !call.argv.includes("clone")),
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

/** A folder link that needs no rights on Windows: a junction there, a symlink elsewhere. */
function linkFolder(target: string, path: string) {
	symlinkSync(target, path, "junction");
}

function unlinkFolder(path: string) {
	try {
		unlinkSync(path);
	} catch {
		rmdirSync(path);
	}
}

const keepArgs = (run: { keepDir: string }, name = "pairwise.txt") => [
	"--keep-secret-at",
	join(run.keepDir, name),
];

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
		assert.deepEqual(result.account, { id: "a1b2c3", name: "Rehearsal" });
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
		// Asked for on every platform: made new, never through a link in its last part, readable by
		// its owner alone. Where the system keeps modes, the file has it.
		assert.equal(run.kept.length, 1);
		const [opened] = run.kept;
		assert.equal(opened?.path, keep);
		assert.equal(opened?.mode, 0o600);
		for (const flag of [constants.O_CREAT, constants.O_EXCL, constants.O_WRONLY]) {
			assert.equal((opened?.flags ?? 0) & flag, flag);
		}
		if (constants.O_NOFOLLOW !== undefined) {
			assert.equal((opened?.flags ?? 0) & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
		}
		if (process.platform !== "win32") assert.equal(statSync(keep).mode & 0o777, 0o600);

		// Nowhere else: not the screen, not --json, not the record, not a file, not an argument.
		assert.deepEqual(leaked(out), []);
		assert.deepEqual(leaked(err), []);
		assert.ok(!`${out}${err}`.includes(AUTHOR_EMAIL));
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

		// The record keeps the client id, never a secret, and the lock is gone again.
		const file = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8"));
		assert.equal(file.deployments.length, 2);
		assert.deepEqual(
			file.connections.map(({ clientId, steps }: { clientId: string; steps: string[] }) => ({
				clientId,
				steps,
			})),
			[{ clientId: CLIENT_ID, steps: ["registered", "connected", "checked"] }],
		);
		assert.ok(!existsSync(join(configDir(run.fake.sys), LOCK)));
	});

	test("--no-account-name keeps the account's name out of the plan, the errors and --json", async () => {
		const name = "owner@example.com's Account";
		const run = await connectFake({ accounts: [{ id: "a1b2c3", name }] });
		const { code, result, out, err } = await run.connect([
			...keepArgs(run),
			"--no-account-name",
			"--yes",
			"--json",
		]);
		assert.equal(code, 0, err);
		assert.deepEqual(result.account, { id: "a1b2c3" });
		assert.match(err, /Connect Track to ID in the Cloudflare account a1b2c3, so/);
		for (const text of [out, err]) {
			assert.ok(!text.includes("owner@example.com"), text);
			assert.ok(!text.includes(name));
		}
		// An error that names the account names it by id alone.
		const again = await connectFake({ accounts: [{ id: "a1b2c3", name }] });
		const failed = await again.connect(["--no-account-name", "--id-name", "nope", "--json"]);
		assert.equal(failed.code, 3);
		assert.match(failed.result.reason, /in the Cloudflare account a1b2c3\./);
		assert.ok(!`${failed.out}${failed.err}`.includes("owner@example.com"));
	});

	test("without --keep-secret-at, a terminal shows the pairwise secret once, before it is set", async () => {
		const run = await connectFake({ interactive: true, answer: true });
		const { code, out, err } = await run.connect([]);
		assert.equal(code, 0, err);
		assert.equal(err.split(PAIRWISE).length - 1, 1);
		assert.match(err, /Keep this value now, in your password manager/);
		assert.match(err, /gives everyone a new id in every app/);
		// On the screen before ID has it, so a run cut short after the put leaves a copy.
		const pairwisePut = run.puts.find(({ name }) => name === "OIDC_PAIRWISE_SECRET");
		assert.ok(pairwisePut?.errBefore.includes(PAIRWISE));
		assert.deepEqual(leaked(out), []);
		assert.deepEqual(leaked(err, { CLIENT_SECRET, API_TOKEN, OAUTH_TOKEN }), []);
		assert.deepEqual(leakedInFiles(run.writtenFiles()), []);
		assert.deepEqual(run.fake.questions, ["Make these changes? [y/N] "]);
		assert.match(out, /signs people in through ID \(gateweave-id\) now/);
	});

	test("an exact rerun checks the Track URL it first put as a secret and changes nothing", async () => {
		const run = await connectFake();
		const keep = join(run.keepDir, "pairwise.txt");
		const args = ["--keep-secret-at", keep, "--yes", "--json"];
		const first = await run.connect(args);
		assert.equal(first.code, 0, first.err);
		assert.equal(first.result.registeredNow, true);
		assert.equal(run.values.get("gateweave-track BETTER_AUTH_URL"), TRACK);
		assert.equal(run.fake.cloud.secrets.get("gateweave-track")?.has("BETTER_AUTH_URL"), true);
		assert.equal(run.fake.events.includes(`fetch GET ${TRACK}${RESOURCE_PATH}`), false);
		const puts = run.puts.length;
		// The same command again: the file it wrote exists, and nothing is made to go in it.
		const second = await run.connect(args);
		assert.equal(second.code, 0, second.err);
		assert.equal(second.result.changedNow, false);
		assert.equal(second.result.registeredNow, false);
		assert.equal(second.result.clientId, CLIENT_ID);
		assert.equal(second.result.pairwiseSecret.keptAt, null);
		assert.equal(run.appsAdd.length, 1);
		assert.equal(run.puts.length, puts);
		assert.equal(run.randomCalls(), 1);
		assert.equal(run.registrations.length, 1);
		assert.equal(
			run.fake.events.filter((event) => event === `fetch GET ${TRACK}${RESOURCE_PATH}`).length,
			1,
		);
		assert.equal(readFileSync(keep, "utf8"), `${PAIRWISE}\n`);
		assert.match(second.err, /An earlier run connected these already; nothing will be changed/);
		assert.match(
			second.err,
			/OIDC_PAIRWISE_SECRET is already set, so --keep-secret-at is not used/,
		);
	});

	test("apps:add output in any other form stops, and nothing it printed is shown", async () => {
		const tooLong = `${CLIENT_ID}xy`;
		const secretAsId = `gwid_cs_${"a".repeat(24)}`;
		for (const output of [
			`Registered Gateweave Track.\nclient id ${CLIENT_ID}\nclient secret ${CLIENT_SECRET}\n`,
			`Registered Gateweave Track. The secret is shown this once, and only its hash is kept.\nclient id:     ${CLIENT_ID}\nclient secret: plain-secret-without-its-prefix-0123456789\n`,
			`Registered Gateweave Track. The secret is shown this once, and only its hash is kept.\nclient id:     ${CLIENT_ID}\nclient secret: ${CLIENT_SECRET}\nclient secret: ${CLIENT_SECRET}\n`,
			`Registered Gateweave Track. The secret is shown this once, and only its hash is kept.\nclient id:     ${CLIENT_ID}\nclient secret: ${CLIENT_SECRET}\nextra: something else\n`,
			`Registered Gateweave Track. The secret is shown this once, and only its hash is kept.\nclient id:     ${tooLong}\nclient secret: ${CLIENT_SECRET}\n`,
			`Registered Gateweave Track. The secret is shown this once, and only its hash is kept.\nclient id:     ${secretAsId}\nclient secret: ${CLIENT_SECRET}\n`,
		]) {
			const run = await connectFake({ appsAdd: { stdout: output } });
			const { code, result, out, err } = await run.connect([...keepArgs(run), "--yes", "--json"]);
			assert.equal(code, 8, output);
			assert.equal(result.code, "register-output-unreadable");
			for (const text of [out, err]) {
				assert.doesNotMatch(text, /Registered Gateweave Track/);
				for (const value of [CLIENT_ID, tooLong, secretAsId, "plain-secret-without-its-prefix"]) {
					assert.ok(!text.includes(value), "nothing captured is shown");
				}
				assert.deepEqual(leaked(text), []);
			}
			assert.deepEqual(
				run.puts.filter(({ worker }) => worker === "gateweave-track"),
				[],
				"Track is given nothing",
			);
			assert.ok(!readFileSync(recordPath(run.fake.sys), "utf8").includes(secretAsId));
			assert.deepEqual(leakedInFiles(run.writtenFiles([join(run.keepDir, "pairwise.txt")])), []);
		}
	});

	test("apps:add stopping says where to look and repeats none of its output", async () => {
		const run = await connectFake({
			appsAdd: {
				status: 1,
				stdout: "",
				stderr: "✘ [ERROR] D1 said no: detail-from-the-child-0123 and plain-secret-zz-0123456789\n",
			},
		});
		const { code, result, out, err } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 8);
		assert.equal(result.code, "register-failed");
		assert.match(result.reason, /exit 1/);
		assert.match(result.reason, /d1 execute DB --remote --command "SELECT 1"/);
		for (const text of [out, err]) {
			assert.ok(!text.includes("detail-from-the-child"));
			assert.ok(!text.includes("plain-secret-zz"));
		}
		assert.deepEqual(
			run.puts.filter(({ worker }) => worker === "gateweave-track"),
			[],
		);
	});

	test("every connect child uses its category's process timeouts", async () => {
		const run = await connectFake();
		rmSync(join(cacheDir(run.fake.sys), "id"), { recursive: true });
		const inner = run.fake.sys.run;
		const seen = new Set<keyof typeof PROCESS_TIMEOUTS>();
		run.fake.sys.run = (command, args, options) => {
			let category: keyof typeof PROCESS_TIMEOUTS = "listing";
			if (args.includes("--version")) category = "version";
			else if (args.includes("clone")) category = "clone";
			else if (args.includes("install")) category = "install";
			else if (args[0] === ADD_APP || options.input !== undefined) category = "deploy";
			seen.add(category);
			assert.equal(options.timeoutMs, PROCESS_TIMEOUTS[category].timeoutMs, args.join(" "));
			assert.equal(options.idleTimeoutMs, PROCESS_TIMEOUTS[category].idleTimeoutMs, args.join(" "));
			return inner(command, args, options);
		};
		const { code, err } = await run.connect([...keepArgs(run), "--yes"]);
		assert.equal(code, 0, err);
		assert.deepEqual(seen, new Set(Object.keys(PROCESS_TIMEOUTS)));
	});

	test("a hung apps:add is stopped without exposing its output or registering twice on retry", async () => {
		const run = await connectFake();
		const inner = run.fake.sys.run;
		run.fake.sys.run = async (command, args, options) => {
			if (args[0] !== ADD_APP) return inner(command, args, options);
			assert.equal(options.timeoutMs, PROCESS_TIMEOUTS.deploy.timeoutMs);
			assert.equal(options.idleTimeoutMs, PROCESS_TIMEOUTS.deploy.idleTimeoutMs);
			assert.equal(options.stream, undefined);
			// The registration may have landed before the subprocess stopped responding.
			await inner(command, args, options);
			const stopped = await runProcess(
				process.execPath,
				[
					"-e",
					"console.log(process.env.FAKE_SECRET); console.error(process.env.FAKE_TOKEN); setInterval(() => {}, 1000)",
				],
				{
					...options,
					env: { FAKE_SECRET: CLIENT_SECRET, FAKE_TOKEN: API_TOKEN },
					idleTimeoutMs: 0,
					timeoutMs: 1_000,
					// Wait for the real Windows tree cleanup before checking the retry.
					cleanupTimeoutMs: process.platform === "win32" ? 20_000 : undefined,
				},
			);
			assert.equal(stopped.timeout, "overall");
			assert.equal(stopped.cleanup, "confirmed");
			assert.match(stopped.stdout, /gwid_cs_/);
			assert.ok(stopped.stderr.includes(API_TOKEN));
			return stopped;
		};
		const first = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(first.code, 8, first.err);
		assert.equal(first.result.code, "register-failed");
		assert.match(first.result.reason, /timed out \(overall\)/);
		assert.deepEqual(leaked(first.out + first.err), []);
		assert.ok(!run.puts.some(({ worker }) => worker === "gateweave-track"));
		assert.ok(!existsSync(join(configDir(run.fake.sys), LOCK)));
		const second = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(second.result.code, "registered-without-secret");
		assert.equal(run.appsAdd.length, 1);
		assert.equal(run.registrations.length, 1);
	});

	test("settings already set are left alone, text variables included, and their values used", async () => {
		const run = await connectFake({
			idSecrets: ["OIDC_PAIRWISE_SECRET"],
			idVars: { BETTER_AUTH_URL: ID },
			trackVars: { BETTER_AUTH_URL: TRACK, OIDC_PROVIDER_NAME: "Acme Sign-in" },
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
		assert.match(err, /BETTER_AUTH_URL\s+\(already set as a text variable; left as it is\)/);
		assert.match(err, /OIDC_PAIRWISE_SECRET\s+\(already set; left as it is\)/);
		assert.match(err, /OIDC_PROVIDER_NAME\s+\(already set as a text variable; left as it is\)/);
		assert.doesNotMatch(err, /issuer, ID's BETTER_AUTH_URL .* can never change/);
		// The button is looked for by the text variable's name.
		assert.ok(
			result.checks.some(({ name }: { name: string }) =>
				name.includes('"Continue with Acme Sign-in"'),
			),
		);
	});

	test("ID's BETTER_AUTH_URL as a text variable names the issuer, before anything changes", async () => {
		const run = await connectFake({ idVars: { BETTER_AUTH_URL: "https://id.example.com" } });
		const given = await run.connect(["--id-url", ID, ...keepArgs(run), "--yes", "--json"]);
		assert.equal(given.code, 3);
		assert.equal(given.result.code, "issuer-differs");
		assert.deepEqual(run.changes(), []);
	});

	test("a setting held by another kind of binding stops the run, and replaces nothing", async () => {
		const run = await connectFake({ trackBindings: { OIDC_ISSUER: "kv_namespace" } });
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "name-in-use");
		assert.deepEqual(run.changes(), []);
	});

	test("Track's BETTER_AUTH_URL as a text variable for another address stops the run", async () => {
		const run = await connectFake({
			trackVars: { BETTER_AUTH_URL: "https://elsewhere.example.com" },
		});
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "track-address-differs");
		assert.deepEqual(run.changes(), []);
	});

	test("first connect verifies an existing secret Track URL without replacing it", async () => {
		const run = await connectFake({ trackSecrets: ["BETTER_AUTH_URL"] });
		run.values.set("gateweave-track BETTER_AUTH_URL", TRACK);
		const { code, result, err } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 0, err);
		assert.equal(result.registeredNow, true);
		assert.equal(run.appsAdd.length, 1);
		assert.ok(run.fake.events.includes(`fetch GET ${TRACK}${RESOURCE_PATH}`));
		assert.ok(
			!run.puts.some(
				({ worker, name }) => worker === "gateweave-track" && name === "BETTER_AUTH_URL",
			),
		);
	});

	test("unproven secret Track URLs stop before writes on first connect and reruns", async () => {
		const hiddenUrl = "https://private-track-address.example.com";
		const failures: [string, HttpResponse | undefined][] = [
			["other origin", undefined],
			[
				"other path",
				{ status: 200, headers: {}, text: JSON.stringify({ resource: `${TRACK}/mcp/` }) },
			],
			["missing endpoint", { status: 404, headers: {}, text: "" }],
			["missing resource", { status: 200, headers: {}, text: "{}" }],
			["malformed", { status: 200, headers: {}, text: `not JSON: ${hiddenUrl}` }],
			[
				"redirected",
				{
					status: 302,
					headers: { location: hiddenUrl },
					text: JSON.stringify({ resource: `${TRACK}/mcp` }),
				},
			],
		];
		for (const rerun of [false, true]) {
			for (const [kind, response] of failures) {
				const run = await connectFake({ trackSecrets: rerun ? [] : ["BETTER_AUTH_URL"] });
				const args = [...keepArgs(run), "--yes", "--json"];
				if (rerun) {
					const first = await run.connect(args);
					assert.equal(first.code, 0, first.err);
				}
				run.values.set("gateweave-track BETTER_AUTH_URL", hiddenUrl);
				run.state.resourceProof = response;
				const changes = run.changes().length;
				const random = run.randomCalls();
				const record = readFileSync(recordPath(run.fake.sys), "utf8");
				const before = run.fake.events.length;
				const { code, result, out, err } = await run.connect(args);
				assert.equal(code, 3, `${kind} on ${rerun ? "rerun" : "first run"}: ${err}`);
				assert.equal(result.code, "track-address-unverified");
				assert.match(result.reason, /verify the value through Track's deployment configuration/i);
				assert.match(result.reason, /public OAuth resource metadata did not confirm/);
				assert.match(result.reason, /Nothing was changed/);
				assert.equal(run.changes().length, changes);
				assert.equal(run.randomCalls(), random);
				assert.equal(readFileSync(recordPath(run.fake.sys), "utf8"), record);
				const events = run.fake.events.slice(before);
				assert.equal(
					events.filter((event) => event === `fetch GET ${TRACK}${RESOURCE_PATH}`).length,
					1,
				);
				assert.ok(!events.some((event) => event.includes(hiddenUrl)));
				assert.deepEqual(leaked(out + err, { ...SECRETS, hiddenUrl }), []);
			}
		}
	});

	test("a look that fails, or listings that disagree, stop the run: nothing unseen counts as absent", async () => {
		const looks: [ConnectFakeOptions, string][] = [
			[{ failLook: "deployments" }, "lookup-failed"],
			[{ failLook: "versions" }, "lookup-failed"],
			[{ missingFromVersion: "BETTER_AUTH_SECRET" }, "lookup-failed"],
			[{ versions: 2 }, "gradual-deployment"],
			[
				{ idSecrets: ["BETTER_AUTH_URL", "OIDC_PAIRWISE_SECRET"], discoveryDown: true },
				"provider-unreachable",
			],
		];
		for (const [fakeOptions, code] of looks) {
			const run = await connectFake(fakeOptions);
			const {
				code: exit,
				result,
				out,
				err,
			} = await run.connect([...keepArgs(run), "--yes", "--json"]);
			assert.equal(exit, 3, JSON.stringify(fakeOptions));
			assert.equal(result.code, code);
			assert.match(result.reason, /Nothing was changed/);
			assert.deepEqual(run.changes(), []);
			assert.ok(!`${out}${err}`.includes(AUTHOR_EMAIL));
		}
	});

	test("the plan names both deployments, ID's database and every setting, and waits", async () => {
		const run = await connectFake();
		const { code, err } = await run.connect(keepArgs(run, "k"));
		assert.equal(code, 7);
		for (const text of [
			/Connect Track to ID in the Cloudflare account Rehearsal \(a1b2c3\)/,
			/ID\s+gateweave-id\s+at https:\/\/gateweave-id\.rehearsal\.workers\.dev/,
			/Track\s+gateweave-track\s+at https:\/\/gateweave-track\.rehearsal\.workers\.dev/,
			/On ID \(gateweave-id\):\n\s+BETTER_AUTH_URL\s+https:\/\/gateweave-id\.rehearsal\.workers\.dev\s+\(set now\)/,
			/OIDC_PAIRWISE_SECRET\s+generated here, kept at .*k, never shown\s+\(set now\)/,
			/Register Track with ID, with ID's own apps:add, in ID's D1 database gateweave-id \(uuid-gateweave-id\):/,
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
		assert.deepEqual(run.changes(), []);
		assert.deepEqual(run.puts, []);
		assert.equal(run.appsAdd.length, 0);
		assert.ok(!existsSync(join(run.keepDir, "k")));
	});

	test("a deployment recorded as not made by this tool is used only when named", async () => {
		const run = await connectFake();
		const file = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8"));
		for (const deployment of file.deployments) {
			if (deployment.product === "id") deployment.external = true;
		}
		writeFileSync(recordPath(run.fake.sys), JSON.stringify(file));
		const silent = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(silent.code, 2);
		assert.equal(silent.result.code, "deployment-not-named");
		assert.match(silent.result.reason, /--id-name gateweave-id/);
		assert.deepEqual(run.changes(), []);
		const named = await run.connect([
			...keepArgs(run),
			"--id-name",
			"gateweave-id",
			"--yes",
			"--json",
		]);
		assert.equal(named.code, 0, named.err);
	});

	test("ID's database is checked against the record before anything is registered in it", async () => {
		const run = await connectFake();
		const file = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8"));
		for (const deployment of file.deployments) {
			if (deployment.product === "id") deployment.databaseId = "uuid-from-before";
		}
		writeFileSync(recordPath(run.fake.sys), JSON.stringify(file));
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "database-differs");
		assert.deepEqual(run.changes(), []);
	});

	test("the workers.dev warning names the Worker that calls the other and lacks the flag", async () => {
		// As released: Track has global_fetch_strictly_public, ID does not.
		const run = await connectFake();
		const { code, err } = await run.connect(keepArgs(run, "k"));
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
			/ID \(gateweave-id\) does not have global_fetch_strictly_public in its compatibility_flags, so its back-channel logout cannot reach Track on workers\.dev/,
		);
		assert.doesNotMatch(err, /sign-in through ID fails/);
		assert.doesNotMatch(err, /Sign-in works/);

		// Neither Worker has the flag: each direction is told once, and nothing says the other works.
		const bare = await connectFake({ trackFlags: [] });
		const without = await bare.connect(keepArgs(bare, "k"));
		assert.match(
			without.err,
			/Track \(gateweave-track\) does not have global_fetch_strictly_public in its compatibility_flags, so it cannot reach ID on workers\.dev: sign-in through ID fails/,
		);
		assert.match(
			without.err,
			/ID \(gateweave-id\) does not have global_fetch_strictly_public in its compatibility_flags, so its back-channel logout cannot reach Track/,
		);
		assert.doesNotMatch(without.err, /Sign-in works|sign-in works/);

		// Only ID has it: sign-in fails, and back-channel logout is not warned about.
		const idOnly = await connectFake({ trackFlags: [], idFlags: [STRICT] });
		const fromId = await idOnly.connect(keepArgs(idOnly, "k"));
		assert.match(fromId.err, /sign-in through ID fails/);
		assert.doesNotMatch(fromId.err, /back-channel logout cannot reach/);

		const custom = await connectFake();
		const own = await custom.connect([
			"--id-url",
			"https://id.example.com",
			"--track-url",
			"https://track.example.com",
			...keepArgs(custom, "k"),
		]);
		assert.equal(own.code, 7);
		assert.match(own.err, /can never change once any app has signed anyone in/);
		assert.doesNotMatch(own.err, /workers\.dev/);
		assert.match(
			own.err,
			/redirect URI\s+https:\/\/track\.example\.com\/api\/auth\/callback\/oidc/,
		);
	});

	test("--json without --keep-secret-at refuses while the secret is to be made, as does no terminal", async () => {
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

	test("a --keep-secret-at path inside the working directory is refused before anything changes", async () => {
		const run = await connectFake();
		// Into the working directory through a folder link: only the real path shows it.
		const linked = join(run.keepDir, "looks-outside");
		linkFolder(run.work, linked);
		for (const path of [
			join(run.work, "pairwise.txt"),
			"pairwise.txt",
			join("..", "x", "..", run.work.split(/[\\/]/).at(-1) ?? "", "k"),
			join(linked, "pairwise.txt"),
		]) {
			const { code, result } = await run.connect(["--keep-secret-at", path, "--yes", "--json"]);
			assert.equal(code, 2, path);
			assert.equal(result.code, "keep-path-inside", path);
		}
		assert.deepEqual(run.changes(), []);
		assert.deepEqual(readdirSync(run.work), []);
	});

	test("a folder changed after the plan cannot carry the kept secret into the working directory", async () => {
		const run = await connectFake();
		const outside = join(run.keepDir, "real");
		mkdirSync(outside);
		const folder = join(run.keepDir, "folder");
		linkFolder(outside, folder);
		// Between the plan and the write, the folder is pointed into the working directory.
		run.state.beforeOpen = () => {
			unlinkFolder(folder);
			linkFolder(run.work, folder);
		};
		const { code, result, out, err } = await run.connect([
			"--keep-secret-at",
			join(folder, "pairwise.txt"),
			"--yes",
			"--json",
		]);
		assert.equal(code, 2);
		assert.equal(result.code, "keep-path-moved");
		assert.deepEqual(readdirSync(run.work), [], "nothing is left in the working directory");
		assert.ok(!run.puts.some(({ name }) => name === "OIDC_PAIRWISE_SECRET"));
		assert.deepEqual(leaked(out), []);
		assert.deepEqual(leaked(err), []);
		assert.deepEqual(leakedInFiles(run.writtenFiles()), []);
	});

	test("a --keep-secret-at file that exists, or a link in its place, is never overwritten", async () => {
		const run = await connectFake();
		const keep = join(run.keepDir, "kept.txt");
		writeFileSync(keep, "a value someone kept\n");
		const { code, result } = await run.connect(["--keep-secret-at", keep, "--yes", "--json"]);
		assert.equal(code, 2);
		assert.equal(result.code, "keep-path-exists");
		assert.equal(readFileSync(keep, "utf8"), "a value someone kept\n");
		const link = join(run.keepDir, "a-link");
		linkFolder(join(run.keepDir, "nowhere"), link);
		const linked = await run.connect(["--keep-secret-at", link, "--yes", "--json"]);
		assert.equal(linked.code, 2);
		assert.equal(linked.result.code, "keep-path-exists");
		// A file that appears after the plan is refused where it is opened.
		const late = join(run.keepDir, "late.txt");
		run.state.beforeOpen = () => writeFileSync(late, "someone else's\n");
		const raced = await run.connect(["--keep-secret-at", late, "--yes", "--json"]);
		assert.equal(raced.code, 2);
		assert.equal(raced.result.code, "keep-path-exists");
		assert.equal(readFileSync(late, "utf8"), "someone else's\n");
		assert.ok(!run.puts.some(({ name }) => name === "OIDC_PAIRWISE_SECRET"));
	});

	test("Track registered in ID without Track's secret stops, with steps that end in a run that works", async () => {
		const run = await connectFake({
			registered: [CLIENT_ID],
			trackSecrets: ["OIDC_ISSUER", "OIDC_CLIENT_ID"],
		});
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "registered-without-secret");
		assert.match(result.reason, /never registers Track a second time/);
		assert.match(result.reason, /secret put OIDC_CLIENT_SECRET --name gateweave-track/);
		assert.match(
			result.reason,
			new RegExp(`DELETE FROM oauth_client WHERE client_id = '${CLIENT_ID}'`),
		);
		assert.match(result.reason, /secret delete OIDC_ISSUER --name gateweave-track/);
		assert.match(result.reason, /secret delete OIDC_CLIENT_ID --name gateweave-track/);
		assert.equal(run.appsAdd.length, 0);
		assert.deepEqual(run.puts, []);

		// Doing what it says, then running again, connects them.
		run.registrations.splice(0);
		const track = run.fake.cloud.secrets.get("gateweave-track");
		track?.delete("OIDC_ISSUER");
		track?.delete("OIDC_CLIENT_ID");
		const again = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(again.code, 0, again.err);
		assert.equal(again.result.registeredNow, true);
	});

	test("an existing registration must prove the exact back-channel logout URI before any writes", async () => {
		const logoutUri = backchannelLogoutUri(TRACK);
		for (const uri of [undefined, null, 7, "invalid", `${logoutUri}/`]) {
			const run = await connectFake({
				registered: [CLIENT_ID],
				trackSecrets: ["OIDC_CLIENT_SECRET"],
			});
			run.logoutUris.set(CLIENT_ID, uri);
			const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
			assert.equal(code, 3, String(uri));
			assert.equal(result.code, "registration-logout-unverified");
			assert.ok(result.reason.includes(CLIENT_ID));
			assert.ok(result.reason.includes(logoutUri));
			assert.match(result.reason, /correct backchannel_logout_uri.*then run/);
			assert.deepEqual(run.changes(), []);
			assert.equal(run.randomCalls(), 0);

			run.logoutUris.set(CLIENT_ID, logoutUri);
			const fixed = await run.connect([...keepArgs(run), "--yes", "--json"]);
			assert.equal(fixed.code, 0, fixed.err);
			assert.equal(fixed.result.registeredNow, false);
			assert.deepEqual(run.registrations, [CLIENT_ID]);
		}
	});

	test("a failed registration lookup never counts as an absent registration", async () => {
		for (const registrationFailure of ["command", "json"] as const) {
			const run = await connectFake({ registrationFailure });
			const { code, result, out, err } = await run.connect([...keepArgs(run), "--yes", "--json"]);
			assert.equal(code, 3);
			assert.equal(result.code, "lookup-failed");
			assert.deepEqual(run.changes(), []);
			assert.deepEqual(leaked(out + err), []);
		}
	});

	test("a visible button is not taken for Track's settings", async () => {
		const run = await connectFake({ registered: [CLIENT_ID], extraButton: "single sign-on" });
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "registered-without-secret");
	});

	test("an OIDC_PROVIDER_NAME secret this tool did not set stops before anything changes", async () => {
		const run = await connectFake({ trackSecrets: ["OIDC_PROVIDER_NAME"] });
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "provider-name-unknown");
		assert.match(result.reason, /secret delete OIDC_PROVIDER_NAME --name gateweave-track/);
		assert.deepEqual(run.changes(), []);
	});

	test("the button check needs the exact provider name", async () => {
		const run = await connectFake({ buttonName: "Someone Else" });
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 9);
		assert.equal(result.code, "checks-failed");
		assert.match(result.reason, /shows "Continue with Gateweave ID" \(the button is not there\)/);
	});

	test("a registration that differs from the one Track was given stops, with steps to start again", async () => {
		const run = await connectFake({ trackVars: { BETTER_AUTH_URL: TRACK } });
		assert.equal((await run.connect([...keepArgs(run), "--yes"])).code, 0);
		run.registrations.splice(0, 1, OTHER_CLIENT_ID);
		run.logoutUris.set(OTHER_CLIENT_ID, backchannelLogoutUri(TRACK));
		const { code, result } = await run.connect(["--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "client-differs");
		assert.match(result.reason, new RegExp(`registered as client id ${OTHER_CLIENT_ID}`));
		assert.match(result.reason, new RegExp(`gave Track the client id ${CLIENT_ID}`));
		assert.match(result.reason, new RegExp(`client_id = '${OTHER_CLIENT_ID}'`));
		assert.match(result.reason, /secret delete OIDC_CLIENT_SECRET --name gateweave-track/);
		assert.equal(run.appsAdd.length, 1);
	});

	test("a Track that already has another provider's client is not changed", async () => {
		const run = await connectFake({
			trackSecrets: ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"],
		});
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "track-has-provider");
		assert.match(result.reason, /replaces no setting/);
		assert.equal(run.appsAdd.length, 0);
		assert.deepEqual(run.puts, []);
	});

	test("a child process that echoes a secret or a token is filtered, and the client secret is tried again", async () => {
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
		assert.match(result.reason, /in three tries/);
		assert.match(
			result.reason,
			/The client secret is gone with this run, so the registration needs cleaning up: remove the registration from ID/,
		);
		assert.ok(
			result.reason.includes(
				`then run \`gateweave connect id track --keep-secret-at ${shellArg(keep, process.platform)} --yes --json\` again, which registers`,
			),
			result.reason,
		);
		assert.equal(run.puts.filter(({ name }) => name === "OIDC_CLIENT_SECRET").length, 3);
		assert.deepEqual(leaked(out), []);
		assert.deepEqual(leaked(err), []);
		const [connection] = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8")).connections;
		assert.equal(connection.clientId, CLIENT_ID);
		assert.deepEqual(connection.steps, ["registered"]);
		assert.deepEqual(leakedInFiles(run.writtenFiles([keep])), []);

		// The generated value, echoed by a failed put, is filtered too. ID's list shows it is not set;
		// even so its file stays, as only the person removes a file that held a secret.
		const pairwise = await connectFake({ failPut: "OIDC_PAIRWISE_SECRET" });
		const kept = join(pairwise.keepDir, "pairwise.txt");
		const failed = await pairwise.connect(["--keep-secret-at", kept, "--yes", "--json"]);
		assert.equal(failed.code, 8);
		assert.equal(failed.result.code, "secret-put-failed");
		assert.match(failed.result.reason, /the body \[secret\] was sent/);
		assert.match(failed.result.reason, /ID's list of secrets shows it is not set/);
		assert.match(failed.result.reason, /This tool does not remove it; delete it yourself/);
		assert.deepEqual(leaked(failed.out), []);
		assert.deepEqual(leaked(failed.err), []);
		assert.ok(existsSync(kept), "the file is never removed once the put was tried");
		assert.equal(pairwise.appsAdd.length, 0);
		// The rerun, with a new path, makes a new value and finishes.
		pairwise.state.failPut = undefined;
		const again = join(pairwise.keepDir, "pairwise-2.txt");
		const rerun = await pairwise.connect(["--keep-secret-at", again, "--yes", "--json"]);
		assert.equal(rerun.code, 0, rerun.err);
		assert.equal(pairwise.randomCalls(), 2);
	});

	test("a run cut short after the registration is finished by the next, without registering again", async () => {
		const run = await connectFake({ failPut: "OIDC_ISSUER" });
		const first = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(first.code, 8);
		assert.equal(first.result.code, "secret-put-failed");
		// The client id was on record before Track was given anything; no secret ever is.
		const recorded = readFileSync(recordPath(run.fake.sys), "utf8");
		const [connection] = JSON.parse(recorded).connections;
		assert.equal(connection.clientId, CLIENT_ID);
		assert.deepEqual(connection.steps, ["registered"]);
		assert.deepEqual(leaked(recorded), []);

		run.state.failPut = undefined;
		const before = run.puts.length;
		const second = await run.connect(["--yes", "--json"]);
		assert.equal(second.code, 0, second.err);
		assert.equal(second.result.registeredNow, false);
		assert.equal(run.appsAdd.length, 1);
		assert.equal(run.randomCalls(), 1);
		assert.deepEqual(
			run.puts.slice(before).map(({ name }) => name),
			["OIDC_ISSUER", "OIDC_PROVIDER_NAME", "BETTER_AUTH_URL"],
		);
	});

	test("a put whose answer is lost, with no listing after it, keeps the file and says the value may be set", async () => {
		const run = await connectFake();
		run.state.lostPut = "OIDC_PAIRWISE_SECRET";
		run.state.failListAfter = "OIDC_PAIRWISE_SECRET";
		const keep = join(run.keepDir, "pairwise.txt");
		const first = await run.connect(["--keep-secret-at", keep, "--yes", "--json"]);
		assert.equal(first.code, 8);
		assert.equal(first.result.code, "secret-put-unknown");
		assert.match(first.result.reason, /whether ID has the value is unknown: it may be set/);
		assert.ok(first.result.reason.includes(`Keep ${keep}`));
		assert.equal(readFileSync(keep, "utf8"), `${PAIRWISE}\n`, "the only copy stays");
		assert.deepEqual(leaked(first.out), []);
		assert.deepEqual(leaked(first.err), []);
		assert.equal(run.appsAdd.length, 0);

		// The rerun sees ID has it, makes nothing new, and finishes with the kept value.
		run.state.lostPut = undefined;
		run.state.failListAfter = undefined;
		run.state.listFails = false;
		const second = await run.connect(["--keep-secret-at", keep, "--yes", "--json"]);
		assert.equal(second.code, 0, second.err);
		assert.equal(run.randomCalls(), 1);
		assert.equal(run.values.get("gateweave-id OIDC_PAIRWISE_SECRET"), PAIRWISE);
		assert.equal(readFileSync(keep, "utf8"), `${PAIRWISE}\n`);

		// A lost answer whose listing shows the value is a put that worked.
		const listed = await connectFake();
		listed.state.lostPut = "OIDC_PAIRWISE_SECRET";
		const kept = await listed.connect([...keepArgs(listed), "--yes", "--json"]);
		assert.equal(kept.code, 0, kept.err);
	});

	test("a lock that is there is never cleared: the run says who holds it and stops", async () => {
		const run = await connectFake();
		const lock = join(configDir(run.fake.sys), LOCK);
		mkdirSync(configDir(run.fake.sys), { recursive: true });
		const ended = spawnSync(process.execPath, ["-e", ""]).pid;
		const cases: [Record<string, unknown>, RegExp][] = [
			[
				{ pid: process.pid, host: hostname(), startedAt: "2026-01-02T03:04:05.000Z" },
				/a process with that id is running on this machine now/,
			],
			[
				{ pid: ended, host: hostname(), startedAt: "2026-01-02T03:04:05.000Z" },
				/no process with that id is running on this machine now/,
			],
			[
				{ pid: ended, host: `not-${hostname()}`, startedAt: "2026-01-02T03:04:05.000Z" },
				/that is another machine, so whether it still runs cannot be told here/,
			],
		];
		for (const [holder, alive] of cases) {
			const text = JSON.stringify(holder);
			writeFileSync(lock, text);
			// Days old: age clears nothing.
			const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
			utimesSync(lock, old, old);
			const busy = await run.connect([...keepArgs(run), "--yes", "--json"]);
			assert.equal(busy.code, 3);
			assert.equal(busy.result.code, "run-in-progress");
			assert.ok(busy.result.reason.includes(lock), "the lock's path");
			assert.match(busy.result.reason, new RegExp(`process ${holder.pid}`));
			assert.match(busy.result.reason, /at 2026-01-02T03:04:05\.000Z/);
			assert.match(busy.result.reason, alive);
			assert.match(busy.result.reason, /only once you are sure no such run is going/);
			assert.equal(readFileSync(lock, "utf8"), text, "the lock stays as it was");
			assert.deepEqual(run.newCalls(), []);
		}
		assert.deepEqual(
			readdirSync(configDir(run.fake.sys)).filter((name) => name.includes(".lock")),
			[LOCK],
		);
		// Removed by the person, the next run goes, and removes its own lock.
		rmSync(lock);
		const after = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(after.code, 0, after.err);
		assert.ok(!existsSync(lock));
	});

	test("Track's OIDC_CLIENT_ID or OIDC_ISSUER that this tool did not set stops before any change", async () => {
		for (const held of [["OIDC_CLIENT_ID"], ["OIDC_ISSUER"], ["OIDC_ISSUER", "OIDC_CLIENT_ID"]]) {
			const run = await connectFake({
				registered: [CLIENT_ID],
				trackSecrets: ["OIDC_CLIENT_SECRET", ...held],
			});
			const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
			assert.equal(code, 3, held.join());
			assert.equal(result.code, "track-settings-not-ours");
			assert.match(
				result.reason,
				new RegExp(
					`Track holds ${held.join(" and ")} as (a secret|secrets) this tool's record does not show it set`,
				),
			);
			assert.match(result.reason, /Nothing was changed/);
			// The same steps as for a registration without its secret.
			assert.match(
				result.reason,
				new RegExp(`DELETE FROM oauth_client WHERE client_id = '${CLIENT_ID}'`),
			);
			for (const name of ["OIDC_CLIENT_SECRET", ...held]) {
				assert.match(result.reason, new RegExp(`secret delete ${name} --name gateweave-track`));
			}
			assert.deepEqual(run.changes(), []);
		}
		// One the record shows this tool set is its own: a rerun goes on.
		const ours = await connectFake({ trackVars: { BETTER_AUTH_URL: TRACK } });
		assert.equal((await ours.connect([...keepArgs(ours), "--yes"])).code, 0);
		const again = await ours.connect(["--yes", "--json"]);
		assert.equal(again.code, 0, again.err);
		// A record of this client that does not name the setting is not enough.
		const file = JSON.parse(readFileSync(recordPath(ours.fake.sys), "utf8"));
		assert.equal(file.connections[0].clientId, CLIENT_ID);
		file.connections[0].trackSet = file.connections[0].trackSet.filter(
			(name: string) => name !== "OIDC_ISSUER",
		);
		writeFileSync(recordPath(ours.fake.sys), JSON.stringify(file));
		const unnamed = await ours.connect(["--yes", "--json"]);
		assert.equal(unnamed.code, 3);
		assert.equal(unnamed.result.code, "track-settings-not-ours");
		assert.match(unnamed.result.reason, /Track holds OIDC_ISSUER as a secret this tool's record/);
	});

	test("a text OIDC_ISSUER is compared whole with the issuer, its path included", async () => {
		for (const issuer of [`${ID}/wrong`, `${ID}/`, "https://elsewhere.example.com"]) {
			const run = await connectFake({
				registered: [CLIENT_ID],
				trackSecrets: ["OIDC_CLIENT_SECRET"],
				trackVars: { OIDC_ISSUER: issuer },
			});
			const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
			assert.equal(code, 3, issuer);
			assert.equal(result.code, "client-differs");
			assert.ok(result.reason.includes(`Track's OIDC_ISSUER is ${issuer}, not ${ID}`));
			assert.deepEqual(run.changes(), []);
		}
	});

	test("an address read from a Worker is repeated without its name and password", async () => {
		const run = await connectFake({
			trackVars: { BETTER_AUTH_URL: "https://admin:pa55word-zz@elsewhere.example.com" },
		});
		const json = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(json.code, 3);
		assert.equal(json.result.code, "track-address-differs");
		assert.ok(
			json.result.reason.includes("Track's BETTER_AUTH_URL is https://elsewhere.example.com,"),
		);
		const plainRun = await run.connect([...keepArgs(run), "--yes"]);
		for (const text of [json.out, json.err, plainRun.out, plainRun.err]) {
			assert.ok(!text.includes("pa55word"), "no password");
			assert.ok(!text.includes("admin"), "no name");
		}
		assert.equal(
			withoutCredentials(
				"at https://u:p@a.example.com/x and http://u@b.example.com, not mailto:u@c.example.com",
			),
			"at https://a.example.com/x and http://b.example.com, not mailto:u@c.example.com",
		);
	});

	test("Track's button is read as the page shows it, character references decoded", async () => {
		const run = await connectFake({
			trackVars: { OIDC_PROVIDER_NAME: "Acme & Co" },
			buttonName: "Acme &amp; Co",
		});
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 0, JSON.stringify(result));
		assert.equal(
			decodeEntities("&lt;b&gt; &quot;A&quot; &#39;B&#39; &#x26; &#38; &amp;lt; &nbsp; &#0;"),
			`<b> "A" 'B' & & &lt; &nbsp; &#0;`,
		);
	});

	test("apps:add output is read as captured: control characters are not stripped first", async () => {
		const lines = `Registered Gateweave Track. The secret is shown this once, and only its hash is kept.\nclient id:     ${CLIENT_ID}\nclient secret: ${CLIENT_SECRET}\n`;
		for (const output of [
			`\u001b[32m${lines}`,
			lines.replace("client id:", "client\u001b[0m id:"),
		]) {
			const run = await connectFake({ appsAdd: { stdout: output } });
			const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
			assert.equal(code, 8);
			assert.equal(result.code, "register-output-unreadable");
			assert.deepEqual(
				run.puts.filter(({ worker }) => worker === "gateweave-track"),
				[],
			);
		}
		// Windows line endings are the same output.
		const crlf = await connectFake({ appsAdd: { stdout: lines.replaceAll("\n", "\r\n") } });
		assert.equal((await crlf.connect([...keepArgs(crlf), "--yes", "--json"])).code, 0);
		// ID's random ids can start with "gwid_"; only the secret's own prefix is refused as an id.
		const gwid = `gwid_${CLIENT_ID.slice(5)}`;
		const lucky = await connectFake({
			appsAdd: { stdout: lines.replace(CLIENT_ID, gwid) },
			registerAs: gwid,
		});
		const taken = await lucky.connect([...keepArgs(lucky), "--yes", "--json"]);
		assert.equal(taken.code, 0, taken.err);
		assert.equal(taken.result.clientId, gwid);
	});

	test("a folder link retargeted after the plan, to another folder outside, is refused", async () => {
		const run = await connectFake();
		const first = join(run.keepDir, "first");
		const second = join(run.keepDir, "second");
		mkdirSync(first);
		mkdirSync(second);
		const folder = join(run.keepDir, "folder");
		linkFolder(first, folder);
		run.state.beforeOpen = () => {
			unlinkFolder(folder);
			linkFolder(second, folder);
		};
		const { code, result, out, err } = await run.connect([
			"--keep-secret-at",
			join(folder, "pairwise.txt"),
			"--yes",
			"--json",
		]);
		assert.equal(code, 2);
		assert.equal(result.code, "keep-path-moved");
		assert.deepEqual(readdirSync(second), [], "nothing is written in the new place");
		assert.deepEqual(readdirSync(first), []);
		assert.ok(!run.puts.some(({ name }) => name === "OIDC_PAIRWISE_SECRET"));
		assert.deepEqual(leaked(out), []);
		assert.deepEqual(leaked(err), []);
	});

	test("the rerun a message gives repeats the names and addresses given", async () => {
		const run = await connectFake({ registered: [CLIENT_ID] });
		const { code, result } = await run.connect([
			"--id-name",
			"gateweave-id",
			"--track-name",
			"gateweave-track",
			"--id-url",
			ID,
			"--track-url",
			TRACK,
			"--no-account-name",
			...keepArgs(run),
			"--yes",
			"--json",
		]);
		assert.equal(code, 3);
		assert.equal(result.code, "registered-without-secret");
		const rerun = `\`gateweave connect id track --id-name gateweave-id --track-name gateweave-track --id-url ${ID} --track-url ${TRACK} --no-account-name --keep-secret-at ${shellArg(keepArgs(run)[1] ?? "", process.platform)} --yes --json\``;
		assert.ok(
			result.reason.includes(`and run ${rerun} again, which sets what is missing. If not,`),
			result.reason,
		);
		assert.ok(result.reason.includes(`then run ${rerun} again, which registers Track anew`));
	});

	test("the record holds the client id before Track's first secret is put", async () => {
		const run = await connectFake();
		const { code, err } = await run.connect([...keepArgs(run), "--yes"]);
		assert.equal(code, 0, err);
		const onTrack = run.puts.filter(({ worker }) => worker === "gateweave-track");
		assert.equal(onTrack[0]?.name, "OIDC_CLIENT_SECRET");
		const before = JSON.parse(onTrack[0]?.recordBefore ?? "{}") as {
			connections?: { clientId: string; steps: string[] }[];
		};
		assert.equal(before.connections?.[0]?.clientId, CLIENT_ID);
		assert.deepEqual(before.connections?.[0]?.steps, ["registered"]);
		// Each setting is on record as tried before its put, and as this tool's only once confirmed.
		for (const put of onTrack) {
			const record = JSON.parse(put.recordBefore ?? "{}") as {
				connections?: { trackSet?: string[]; trackPending?: string[] }[];
			};
			assert.ok(record.connections?.[0]?.trackPending?.includes(put.name), put.name);
			assert.ok(!record.connections?.[0]?.trackSet?.includes(put.name), put.name);
		}
		const [after] = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8")).connections;
		assert.deepEqual(after.trackPending, []);
		assert.deepEqual([...after.trackSet].sort(), onTrack.map(({ name }) => name).sort());
	});

	test("a Track setting whose put failed is not this tool's, and makes no claim", async () => {
		const run = await connectFake({ failPut: "OIDC_CLIENT_ID" });
		const first = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(first.code, 8);
		assert.equal(first.result.code, "secret-put-failed");
		const [connection] = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8")).connections;
		assert.ok(!connection.trackSet.includes("OIDC_CLIENT_ID"));
		assert.deepEqual(connection.trackPending, ["OIDC_CLIENT_ID"]);
		assert.ok(connection.trackSet.includes("OIDC_CLIENT_SECRET"), "the confirmed one is");

		// Someone sets a client id of their own meanwhile: it is not taken for this tool's.
		run.fake.cloud.secrets.get("gateweave-track")?.add("OIDC_CLIENT_ID");
		run.values.set("gateweave-track OIDC_CLIENT_ID", OTHER_CLIENT_ID);
		run.state.failPut = undefined;
		const second = await run.connect(["--yes", "--json"]);
		assert.equal(second.code, 3);
		assert.equal(second.result.code, "track-settings-not-ours");
		assert.match(second.result.reason, /it tried to, but the put was never confirmed/);
		run.fake.output.out = "";
		await main(["doctor", "track", "--json"], run.fake.sys);
		assert.doesNotMatch(run.fake.output.out, /this tool gave it/);

		// OIDC_CLIENT_SECRET follows the same rule.
		const secret = await connectFake({ failPut: "OIDC_CLIENT_SECRET" });
		const failed = await secret.connect([...keepArgs(secret), "--yes", "--json"]);
		assert.equal(failed.result.code, "client-secret-not-set");
		const [record] = JSON.parse(readFileSync(recordPath(secret.fake.sys), "utf8")).connections;
		assert.deepEqual(record.trackSet, []);
		assert.deepEqual(record.trackPending, ["OIDC_CLIENT_SECRET"]);
	});

	test("a password with an apostrophe, a colon or an at sign is still taken out of an address", async () => {
		assert.equal(
			withoutCredentials("is https://ad'min:pa'ss:w@rd@track.example.com/x?y#z, not that"),
			"is https://track.example.com/x?y#z, not that",
		);
		assert.equal(
			withoutCredentials("'https://u:p@a.example.com' and https://b.example.com/@c"),
			"'https://a.example.com' and https://b.example.com/@c",
		);
		const run = await connectFake({
			trackVars: { BETTER_AUTH_URL: "https://ad'min:pa'ss:w@rd-zz@elsewhere.example.com" },
		});
		const json = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(json.result.code, "track-address-differs");
		assert.ok(
			json.result.reason.includes("Track's BETTER_AUTH_URL is https://elsewhere.example.com,"),
		);
		const plainRun = await run.connect([...keepArgs(run), "--yes"]);
		for (const text of [json.out, json.err, plainRun.out, plainRun.err]) {
			assert.ok(!text.includes("pa'ss"), "no password");
			assert.ok(!text.includes("ad'min"), "no name");
			assert.ok(!text.includes("rd-zz"), "no part of the password");
		}
	});

	test("two addresses with no space between them each lose their name and password", () => {
		for (const between of [",", ";", ""]) {
			assert.equal(
				withoutCredentials(`https://a:p1@x.example${between}https://b:p2@y.example/z`),
				`https://x.example${between}https://y.example/z`,
			);
		}
		// Digits right before the next address: a port, with no scheme boundary to find.
		assert.equal(
			withoutCredentials("https://a:p1@x.example:8443https://b:p2@y.example"),
			"https://x.example:8443https://y.example",
		);
		assert.equal(withoutCredentials("x://u:p@h 9://v:q@k"), "x://h 9://k");
		const both = withoutCredentials("was https://a:p1@x.example,http://b:p'2@y.example, then");
		assert.ok(!both.includes("p1") && !both.includes("p'2"), both);
		assert.equal(
			withoutCredentials("no address here, a@b and c://d"),
			"no address here, a@b and c://d",
		);
	});

	test("the printed command quotes each argument for the shell, and only where needed", async () => {
		// POSIX: single quotes, each "'" written '\''.
		assert.equal(shellArg("/home/me/pairwise.txt", "linux"), "/home/me/pairwise.txt");
		assert.equal(shellArg("/home/me/O'Brien.txt", "linux"), "'/home/me/O'\\''Brien.txt'");
		assert.equal(shellArg("/home/me/my keep.txt", "darwin"), "'/home/me/my keep.txt'");
		assert.equal(shellArg("C:\\keep\\a.txt", "linux"), "'C:\\keep\\a.txt'");
		assert.equal(shellArg("$HOME/a`b`", "linux"), "'$HOME/a`b`'");
		// Windows: double quotes, which PowerShell and cmd both read.
		assert.equal(shellArg("C:\\keep\\pairwise.txt", "win32"), "C:\\keep\\pairwise.txt");
		assert.equal(shellArg("C:\\keep\\O'Brien.txt", "win32"), '"C:\\keep\\O\'Brien.txt"');
		assert.equal(shellArg("C:\\my keep\\a.txt", "win32"), '"C:\\my keep\\a.txt"');
		assert.equal(shellArg("a,b", "win32"), '"a,b"');
		// A POSIX shell, where there is one, gives each quoted argument back unchanged.
		for (const value of ["/tmp/O'Brien.txt", "it's 'quoted'", "a b\tc", '$x `y` \\z "w" ;&|']) {
			const echoed = spawnSync("sh", ["-c", `printf %s ${shellArg(value, "linux")}`], {
				encoding: "utf8",
			});
			if (echoed.error) break;
			assert.equal(echoed.stdout, value);
		}

		// The rerun a stop prints quotes the keep path for this system.
		const run = await connectFake({ registered: [CLIENT_ID] });
		const keep = join(run.keepDir, "O'Brien.txt");
		const { result } = await run.connect(["--keep-secret-at", keep, "--yes", "--json"]);
		assert.equal(result.code, "registered-without-secret");
		const quoted =
			process.platform === "win32" ? `"${keep}"` : `'${keep.replaceAll("'", "'\\''")}'`;
		assert.ok(
			result.reason.includes(
				`\`gateweave connect id track --keep-secret-at ${quoted} --yes --json\``,
			),
			result.reason,
		);
	});

	test("restoring a known client secret, as the stop advises, lets the rerun finish", async () => {
		// Track's client id and issuer as secrets nobody can read: the advice names them to remove.
		const secrets = await connectFake({
			registered: [CLIENT_ID],
			trackSecrets: ["OIDC_ISSUER", "OIDC_CLIENT_ID"],
		});
		const stopped = await secrets.connect([...keepArgs(secrets), "--yes", "--json"]);
		assert.equal(stopped.result.code, "registered-without-secret");
		assert.match(
			stopped.result.reason,
			/secret put OIDC_CLIENT_SECRET --name gateweave-track, which asks for the value\), remove OIDC_ISSUER and OIDC_CLIENT_ID, which cannot be shown to be this registration's \(.*secret delete OIDC_ISSUER --name gateweave-track; .*secret delete OIDC_CLIENT_ID --name gateweave-track\), and run/,
		);
		const track = secrets.fake.cloud.secrets.get("gateweave-track");
		track?.add("OIDC_CLIENT_SECRET");
		secrets.values.set("gateweave-track OIDC_CLIENT_SECRET", CLIENT_SECRET);
		track?.delete("OIDC_ISSUER");
		track?.delete("OIDC_CLIENT_ID");
		const restored = await secrets.connect([...keepArgs(secrets), "--yes", "--json"]);
		assert.equal(restored.code, 0, restored.err);
		assert.equal(restored.result.registeredNow, false);
		assert.equal(secrets.appsAdd.length, 0);

		// As text variables that match ID's registration, they are consistent and stay.
		const texts = await connectFake({
			registered: [CLIENT_ID],
			trackVars: { OIDC_CLIENT_ID: CLIENT_ID, OIDC_ISSUER: ID },
		});
		const told = await texts.connect([...keepArgs(texts), "--yes", "--json"]);
		assert.equal(told.result.code, "registered-without-secret");
		assert.doesNotMatch(told.result.reason, /cannot be shown to be this registration's/);
		texts.fake.cloud.secrets.get("gateweave-track")?.add("OIDC_CLIENT_SECRET");
		texts.values.set("gateweave-track OIDC_CLIENT_SECRET", CLIENT_SECRET);
		const finished = await texts.connect([...keepArgs(texts), "--yes", "--json"]);
		assert.equal(finished.code, 0, finished.err);
		assert.equal(texts.appsAdd.length, 0);
		assert.ok(
			!texts.puts.some(({ name }) => name === "OIDC_CLIENT_ID" || name === "OIDC_ISSUER"),
			"the matching text variables are left as they are",
		);

		// A text variable that differs is named too, and stops the run while it is there.
		const wrong = await connectFake({
			registered: [CLIENT_ID],
			trackVars: { OIDC_ISSUER: `${ID}/wrong` },
		});
		const named = await wrong.connect([...keepArgs(wrong), "--yes", "--json"]);
		assert.match(named.result.reason, /remove OIDC_ISSUER, which cannot be shown/);
	});

	test("an address with a name and password in it is refused without repeating it", async () => {
		const run = await connectFake();
		for (const args of [
			["--id-url", "https://admin:pa55word-zz@id.example.com"],
			["--track-url", "https://admin:pa55word-zz@bad host"],
			["--track-url", "https://track'example.com"],
		]) {
			const { code, out, err } = await run.connect([...args, "--json"]);
			assert.equal(code, 2, args.join(" "));
			assert.ok(!`${out}${err}`.includes("pa55word-zz"));
		}
		run.fake.output.out = "";
		assert.equal(
			await main(["doctor", "track", "--url", "admin:pa55word-zz@x", "--json"], run.fake.sys),
			2,
		);
		assert.ok(!`${run.fake.output.out}${run.fake.output.err}`.includes("pa55word-zz"));
		assert.deepEqual(run.newCalls(), []);
	});

	test("NODE_DEBUG stops every command before it starts anything", async () => {
		const run = await connectFake();
		run.fake.sys.env.NODE_DEBUG = "child_process";
		const { code, result } = await run.connect([...keepArgs(run), "--yes", "--json"]);
		assert.equal(code, 3);
		assert.equal(result.code, "node-debug-set");
		assert.equal(await main(["doctor", "track"], run.fake.sys), 3);
		assert.deepEqual(run.newCalls(), []);
	});

	test("the record keeps only its known fields, whatever is handed to it", async () => {
		const run = await connectFake();
		await saveConnection(run.fake.sys, {
			kind: "id-track",
			accountId: "a1b2c3",
			idWorker: "x-id",
			trackWorker: "x-track",
			issuer: ID,
			trackAddress: TRACK,
			providerName: "Gateweave ID",
			clientId: CLIENT_ID,
			steps: ["registered"],
			updatedAt: "now",
			clientSecret: CLIENT_SECRET,
			pairwiseSecret: PAIRWISE,
		} as ConnectionRecord);
		const file = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8"));
		const [deployment] = file.deployments;
		await saveRecord(run.fake.sys, { ...deployment, worker: "y", secret: API_TOKEN });
		const text = readFileSync(recordPath(run.fake.sys), "utf8");
		assert.deepEqual(leaked(text), []);
		assert.doesNotMatch(text, /clientSecret|pairwiseSecret|"secret"/);
	});

	test("doctor reports what it can see of the connection on both sides, and what it cannot", async () => {
		const run = await connectFake();
		assert.equal(
			(
				await run.connect([
					"--id-url",
					"https://id.example.com",
					"--track-url",
					"https://track.example.com",
					...keepArgs(run, "k"),
					"--yes",
				])
			).code,
			0,
		);
		const findings = async (product: string) => {
			run.fake.output.out = "";
			run.fake.events.length = 0;
			await main(["doctor", product, "--json"], run.fake.sys);
			return JSON.parse(run.fake.output.out) as { id: string; status: string; message: string }[];
		};
		const track = (await findings("track")).find(({ id }) => id === "sign-in-provider");
		// At the address the connection was made on, not only the deployment's.
		assert.ok(run.fake.events.includes("fetch GET https://track.example.com/login"));
		assert.equal(track?.status, "ok");
		assert.match(track?.message ?? "", /shows "Continue with Gateweave ID"/);
		assert.match(track?.message ?? "", /Track names the issuer https:\/\/id\.example\.com/);
		assert.match(track?.message ?? "", /a secret, which cannot be read back/);
		assert.doesNotMatch(track?.message ?? "", /connected/);
		assert.ok((track?.message ?? "").includes(`this tool gave it ${CLIENT_ID}`));
		// A record that does not show this tool set OIDC_CLIENT_ID makes no such claim.
		const file = JSON.parse(readFileSync(recordPath(run.fake.sys), "utf8"));
		const saved = file.connections[0].trackSet;
		file.connections[0].trackSet = saved.filter((name: string) => name !== "OIDC_CLIENT_ID");
		writeFileSync(recordPath(run.fake.sys), JSON.stringify(file));
		const unclaimed = (await findings("track")).find(({ id }) => id === "sign-in-provider");
		assert.doesNotMatch(unclaimed?.message ?? "", /this tool gave it/);
		assert.match(unclaimed?.message ?? "", /this tool's record does not show it set/);
		file.connections[0].trackSet = saved;
		writeFileSync(recordPath(run.fake.sys), JSON.stringify(file));
		const id = (await findings("id")).find(({ id: found }) => found === "oidc-provider");
		assert.ok(
			run.fake.events.includes("fetch GET https://id.example.com/.well-known/openid-configuration"),
		);
		assert.equal(id?.status, "ok");
		assert.match(id?.message ?? "", /with the issuer https:\/\/id\.example\.com/);
		assert.match(
			id?.message ?? "",
			new RegExp(`Track gateweave-track is registered, as client id ${CLIENT_ID}`),
		);

		// ID's database has another client for Track: doctor id says so.
		run.registrations.splice(0, 1, OTHER_CLIENT_ID);
		const other = (await findings("id")).find(({ id: found }) => found === "oidc-provider");
		assert.equal(other?.status, "fail");
		assert.match(
			other?.message ?? "",
			new RegExp(`registered as client id ${OTHER_CLIENT_ID}, not ${CLIENT_ID}`),
		);
		run.registrations.splice(0, 1, CLIENT_ID);

		// Track names another issuer: doctor track says so.
		run.values.set("gateweave-track OIDC_ISSUER", "https://other.example.com");
		const moved = (await findings("track")).find(({ id: found }) => found === "sign-in-provider");
		assert.equal(moved?.status, "fail");
		assert.match(
			moved?.message ?? "",
			/names the issuer https:\/\/other\.example\.com, not https:\/\/id\.example\.com/,
		);
		run.values.set("gateweave-track OIDC_ISSUER", "https://id.example.com");

		// A button with another name is not ID's.
		run.values.set("gateweave-track OIDC_PROVIDER_NAME", "Someone Else");
		const renamed = (await findings("track")).find(({ id: found }) => found === "sign-in-provider");
		assert.equal(renamed?.status, "fail");
		assert.match(renamed?.message ?? "", /shows no "Continue with Gateweave ID" button/);
		run.values.set("gateweave-track OIDC_PROVIDER_NAME", "Gateweave ID");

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
		assert.equal(await main(["doctor", "id", "--no-account-name"], run.fake.sys), 2);
		assert.deepEqual(run.newCalls(), []);
	});
});
