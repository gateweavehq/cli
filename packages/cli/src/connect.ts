import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, type FileHandle, lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isAgent } from "./agent.ts";
import {
	type CheckResult,
	confirmsTrackResource,
	discoveredIssuer,
	ID_PROVIDER_NAME,
	providerButtons,
} from "./checks.ts";
import {
	type Account,
	chooseAccount,
	confirm,
	json,
	outputGuard,
	plain,
	withoutCredentials,
} from "./deploy-track.ts";
import {
	databaseId,
	ensureCheckout,
	type Finding,
	idProviderFindings,
	readRegistrations,
	trackSignInFindings,
} from "./doctor-track.ts";
import { CliError } from "./errors.ts";
import { takeLock } from "./lock.ts";
import { cacheDir, npxCli } from "./paths.ts";
import { PRODUCTS, type ProductKey } from "./products.ts";
import {
	type ConnectionStep,
	type DeploymentRecord,
	findConnections,
	listRecords,
	saveConnection,
} from "./record.ts";
import {
	backchannelLogoutUri,
	callbackUri,
	readTrackRegistrations,
	sqlString,
	TRACK_APP,
	trackRegistrationSql,
} from "./registration.ts";
import { type Pins, readPins, releaseTags } from "./release.ts";
import { PROCESS_TIMEOUTS, type RunResult, type System } from "./system.ts";

export interface ConnectOptions {
	/** ID's address, which becomes the issuer. Default: the record's. */
	idUrl?: string;
	/** Track's address, which the redirect URIs are built on. Default: the record's. */
	trackUrl?: string;
	/** Where to write OIDC_PAIRWISE_SECRET when this run makes it. Never inside the working directory. */
	keepSecretAt?: string;
	/** The recorded ID Worker, when the account holds more than one, or the one recorded external. */
	idName?: string;
	/** The recorded Track Worker, when the account holds more than one, or the one recorded external. */
	trackName?: string;
	account?: string;
	/** Whether the account's name may appear in the output. */
	accountName: boolean;
	yes: boolean;
	json: boolean;
}

export interface ConnectSetting {
	product: ProductKey;
	worker: string;
	name: string;
	/** False when it was already set and this run left it alone. */
	setNow: boolean;
	shown: false;
}

export interface ConnectResult {
	ok: true;
	/** The name only when --no-account-name was not given. */
	account: { id: string; name?: string };
	id: { worker: string; address: string; issuer: string };
	track: { worker: string; address: string };
	/** What ID gave Track. Not a secret; the client secret is never part of the result. */
	clientId: string;
	registeredNow: boolean;
	/** False when an earlier run had connected them and this one only checked. */
	changedNow: boolean;
	settings: ConnectSetting[];
	pairwiseSecret: { generatedNow: boolean; keptAt: string | null; shownOnTerminal: boolean };
	warnings: string[];
	checks: CheckResult[];
}

/** The name Track is registered under, as in ID's own example. */
const APP_NAME = "Gateweave Track";

const PAIRWISE = "OIDC_PAIRWISE_SECRET";
const TRACK_OIDC = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] as const;
const STRICTLY_PUBLIC = "global_fetch_strictly_public";

/**
 * All that ID's `apps:add` prints when it registers an app (apps/web/scripts/add-app.ts): three
 * lines and nothing else. Its client ids are 24 random bytes and its secrets 32, both base64url,
 * the secret behind ID's prefix. Anything else, a line more or a value of another shape, is not
 * read at all, so a secret can never be taken for the client id.
 */
const APPS_ADD_OUTPUT = new RegExp(
	`^Registered ${APP_NAME}\\. The secret is shown this once, and only its hash is kept\\.\\nclient id: {5}([A-Za-z0-9_-]{32})\\nclient secret: (gwid_cs_[A-Za-z0-9_-]{43})\\n?$`,
);

/**
 * An address as the origin it names. Anything after the host would make a different issuer and
 * different redirect URIs, so a path, a query or a name and password is refused, not dropped. A
 * value that may hold a password is never repeated.
 */
export function originOf(value: string, what: string): string {
	let url: URL | null = null;
	try {
		url = new URL(value);
	} catch {
		url = null;
	}
	if (url && (url.username !== "" || url.password !== "")) {
		throw new CliError(
			"usage",
			"bad-url",
			`${what} holds a name or a password. It is not repeated here; give the address alone: https://<host>, with nothing after the host.`,
		);
	}
	if (
		url?.protocol !== "https:" ||
		url.search !== "" ||
		url.hash !== "" ||
		url.pathname !== "/" ||
		!/^[a-z0-9.-]+(?::\d+)?$/.test(url.host)
	) {
		throw new CliError(
			"usage",
			"bad-url",
			`${what}${value.includes("@") ? "" : ` "${value}"`} is not an address: use https://<host>, with nothing after the host.`,
		);
	}
	return url.origin;
}

/**
 * One argument as the person's shell takes it back unchanged, quoted only when it needs it. Off
 * Windows, POSIX single quotes, each "'" written '\''. On Windows, where the shell may be
 * PowerShell or cmd, double quotes, which both read; a name there cannot hold '"'.
 */
export function shellArg(value: string, platform: string): string {
	const windows = platform === "win32";
	if (value !== "" && (windows ? /^[A-Za-z0-9_+=:./\\-]+$/ : /^[A-Za-z0-9_+=:./-]+$/).test(value)) {
		return value;
	}
	return windows ? `"${value.replaceAll('"', '""')}"` : `'${value.replaceAll("'", "'\\''")}'`;
}

/** Whether this Node runs a `.ts` file as ID's `apps:add` does (`node scripts/add-app.ts`). */
export function stripsTypes(version: string): boolean {
	const [major = 0, minor = 0] = version.split(".").map(Number);
	return major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
}

function inside(base: string, target: string): boolean {
	const rel = relative(base, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The file OIDC_PAIRWISE_SECRET is kept in. It must be outside the working directory, so it cannot
 * be committed with a project, in a folder that exists, and new: a kept secret is never overwritten.
 * Checked here for the plan, and again where it is opened.
 */
interface KeepPath {
	path: string;
	/** Where its folder really was when the plan was shown. The file is written there or nowhere. */
	folder: string;
}

async function keepPath(sys: System, given: string): Promise<KeepPath> {
	const cwd = resolve(sys.cwd ?? process.cwd());
	const path = resolve(cwd, given);
	let folder: string;
	try {
		folder = await realpath(dirname(path));
	} catch {
		throw new CliError(
			"usage",
			"keep-path-folder-missing",
			`The folder of --keep-secret-at, ${dirname(path)}, does not exist.`,
		);
	}
	const realCwd = await realpath(cwd).catch(() => cwd);
	if (inside(cwd, path) || inside(realCwd, folder)) {
		throw new CliError(
			"usage",
			"keep-path-inside",
			`--keep-secret-at must be outside the folder you run this from (${cwd}), so the secret cannot end up in a project or a commit. Choose a path elsewhere, such as in your home folder.`,
		);
	}
	const taken = await lstat(path).then(
		() => true,
		() => false,
	);
	if (taken) {
		throw new CliError(
			"usage",
			"keep-path-exists",
			`${path} already exists. This tool never overwrites a file that may hold a kept secret; choose a new path.`,
		);
	}
	return { path, folder };
}

const sameFile = (a: Stats, b: Stats) => a.ino === b.ino && a.dev === b.dev;

/**
 * Writes the value a person is to keep. The file is made new (never through a link in its last
 * part, never over a file), readable by its owner alone; then, opened, it is looked for again
 * where its folder really is now. That must be the folder the plan checked: a link in the path
 * retargeted since, into the working directory or anywhere else, is refused, and nothing is
 * written in the new place.
 */
async function writeKept(sys: System, keep: KeepPath, value: string): Promise<void> {
	const { path } = keep;
	const cwd = resolve(sys.cwd ?? process.cwd());
	const realCwd = await realpath(cwd).catch(() => cwd);
	const flags =
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
	let handle: FileHandle;
	try {
		handle = await (sys.openNew ?? open)(path, flags, 0o600);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		throw code === "EEXIST"
			? new CliError(
					"usage",
					"keep-path-exists",
					`${path} appeared after the plan was shown. This tool never overwrites a file that may hold a kept secret. Nothing was set on ID for ${PAIRWISE}; run again with a new path.`,
				)
			: new CliError(
					"requirement",
					"keep-path-unwritable",
					`Could not write ${path} (${code ?? "error"}). Nothing was set on ID for ${PAIRWISE}.`,
				);
	}
	let opened: Stats | null = null;
	let written = false;
	try {
		opened = await handle.stat();
		const folder = await realpath(dirname(path));
		const there = await lstat(join(folder, basename(path)));
		const same = there.isFile() && sameFile(there, opened);
		if (!same || folder !== keep.folder || inside(cwd, folder) || inside(realCwd, folder)) {
			throw new CliError(
				"usage",
				"keep-path-moved",
				`${path} no longer leads where it was checked to: its folder changed after the plan, and now leads ${inside(realCwd, folder) || inside(cwd, folder) ? "inside the folder you run this from" : `to ${folder}, not ${keep.folder}`}. Nothing was written to it, and nothing was set on ID for ${PAIRWISE}. Choose a path in a folder nobody else changes.`,
			);
		}
		await handle.writeFile(`${value}\n`);
		if (sys.platform !== "win32") await handle.chmod(0o600);
		await handle.sync();
		written = true;
	} finally {
		await handle.close();
		if (!written && opened) {
			// The empty file this run made goes again, wherever its folder now leads.
			const now = await lstat(path).catch(() => null);
			if (now && sameFile(now, opened)) await rm(path, { force: true });
		}
	}
}

async function exists(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false,
	);
}

/**
 * The recorded deployment of a product in the account: the one named, or the only one this tool
 * deployed. A deployment `update` recorded without having made it is used only when named.
 */
async function pickRecord(
	sys: System,
	accountId: string,
	accountLabel: string,
	key: ProductKey,
	name: string | undefined,
): Promise<DeploymentRecord> {
	const records = (await listRecords(sys, accountId, key)).filter(
		(record) => record.steps.includes("deployed") || record.external === true,
	);
	const option = key === "id" ? "--id-name" : "--track-name";
	const label = PRODUCTS[key].label;
	if (name !== undefined) {
		const named = records.find(({ worker }) => worker === name);
		if (named) return named;
		throw new CliError(
			"requirement",
			"not-recorded",
			`This tool has no record of a ${label} deployment named ${name} in ${accountLabel}. Deploy it with \`gateweave deploy ${key} --name ${name}\` first.`,
		);
	}
	const [only, ...more] = records;
	if (!only) {
		throw new CliError(
			"requirement",
			"not-recorded",
			`This tool has no record of a ${label} deployment in ${accountLabel}. Deploy one with \`gateweave deploy ${key}\` first.`,
		);
	}
	if (more.length > 0) {
		throw new CliError(
			"usage",
			"deployment-ambiguous",
			`${accountLabel} holds several ${label} deployments: ${records.map(({ worker }) => worker).join(", ")}. Choose one with ${option} <name>.`,
		);
	}
	if (only.external === true) {
		throw new CliError(
			"usage",
			"deployment-not-named",
			`The only ${label} deployment on record, ${only.worker}, is one this tool did not make (\`gateweave update\` recorded it). It is changed only when named: run again with ${option} ${only.worker}.`,
		);
	}
	return only;
}

function lastLine(text: string): string {
	return (
		plain(text)
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean)
			.at(-1) ?? ""
	);
}

async function waitFor<T>(
	sys: System,
	withinMs: number,
	attempt: () => Promise<T>,
	done: (value: T) => boolean,
): Promise<T> {
	const deadline = sys.now() + withinMs;
	for (;;) {
		const value = await attempt();
		if (done(value) || sys.now() >= deadline) return value;
		await sys.sleep(5_000);
	}
}

/** A binding of the deployed Worker: a secret, a text variable, or anything else by its type. */
interface Binding {
	type: string;
	/** A text variable's value. Secrets have none: Cloudflare never shows one back. */
	text?: string;
}

/** What a deployed Worker has, as its deployed version says: every binding, and its flags. */
interface Deployed {
	bindings: Map<string, Binding>;
	flags: string[];
}

/**
 * Connects a Track deployment to an ID deployment, so Track signs people in through ID: turns on
 * ID's provider, registers Track with ID's own `apps:add`, and gives Track the result.
 */
export async function connectIdTrack(sys: System, options: ConnectOptions): Promise<ConnectResult> {
	// What can be refused before anything is asked of Cloudflare.
	const idGiven = options.idUrl !== undefined ? originOf(options.idUrl, "--id-url") : null;
	const trackGiven =
		options.trackUrl !== undefined ? originOf(options.trackUrl, "--track-url") : null;
	const nodeMajor = Number(sys.nodeVersion.split(".")[0]);
	if (nodeMajor < 22) {
		throw new CliError(
			"requirement",
			"node-too-old",
			`Node ${sys.nodeVersion} is too old: use Node 22 or newer.`,
		);
	}
	// One run at a time: two could both make the pairwise secret, or both register Track.
	const release = await takeLock(sys, "connect-id-track");
	try {
		return await connect(sys, options, idGiven, trackGiven);
	} finally {
		await release();
	}
}

async function connect(
	sys: System,
	options: ConnectOptions,
	idGiven: string | null,
	trackGiven: string | null,
): Promise<ConnectResult> {
	const said: string[] = [];
	const say = (line = "") => {
		said.push(line);
		sys.err(`${withoutCredentials(line)}\n`);
	};
	// The command to run again: with the names and addresses given, as a bare rerun would not
	// pick an external deployment or the same addresses.
	const rerun = `\`${[
		"gateweave connect id track",
		...(options.account ? ["--account", options.account] : []),
		...(options.idName ? ["--id-name", options.idName] : []),
		...(options.trackName ? ["--track-name", options.trackName] : []),
		...(idGiven ? ["--id-url", idGiven] : []),
		...(trackGiven ? ["--track-url", trackGiven] : []),
		...(options.accountName ? [] : ["--no-account-name"]),
		// The path as given: it is where a value is kept, not a value.
		...(options.keepSecretAt !== undefined ? ["--keep-secret-at", options.keepSecretAt] : []),
		...(options.yes ? ["--yes"] : []),
		...(options.json ? ["--json"] : []),
	]
		.map((arg, index) => (index === 0 ? arg : shellArg(arg, sys.platform)))
		.join(" ")}\``;
	const npx = npxCli(sys);
	const cache = cacheDir(sys);
	await mkdir(cache, { recursive: true });

	const git = await sys.run("git", ["--version"], {
		cwd: cache,
		env: sys.env,
		...PROCESS_TIMEOUTS.version,
	});
	if (git.status !== 0) {
		throw new CliError("requirement", "git-missing", "git is not installed or not on the PATH.");
	}
	const npxVersion = await sys.run(sys.execPath, [npx, "--version"], {
		cwd: cache,
		env: sys.env,
		...PROCESS_TIMEOUTS.version,
	});
	if (npxVersion.status !== 0) {
		throw new CliError(
			"requirement",
			"npx-missing",
			`npm's npx was not found next to this Node (${npx}). Install Node with npm.`,
		);
	}

	// The shared output filter: the API token and Wrangler's sign-in from the start, and below, what
	// this run generates and what ID's apps:add returns. Everything shown passes through it. The
	// account's name is shown unless --no-account-name keeps it out, as in deploy.
	const showName = options.accountName;
	const reachable: { accounts: Account[] } = { accounts: [] };
	const hiddenNames = () => (showName ? [] : reachable.accounts.map(({ name }) => name));
	const guard = await outputGuard(sys, hiddenNames);
	const { hide } = guard;

	const latest = (await releaseTags(sys, cache, PRODUCTS.id, hide))[0];
	if (!latest) {
		throw new CliError("requirement", "release-not-found", "ID has no release tag yet.");
	}
	const latestPins = await readPins(sys, latest, PRODUCTS.id);
	let env: Record<string, string | undefined> = sys.env;
	const wranglerAt =
		(pins: Pins) =>
		(args: string[], cwd = cache, input?: string): Promise<RunResult> =>
			sys.run(sys.execPath, [npx, "--yes", `wrangler@${pins.wrangler}`, ...args], {
				cwd,
				env,
				...(input === undefined ? PROCESS_TIMEOUTS.listing : { ...PROCESS_TIMEOUTS.deploy, input }),
			});
	const account = await chooseAccount(
		sys,
		(args) => wranglerAt(latestPins)(args),
		latestPins,
		options.account,
		showName,
		reachable,
	);
	env = { ...sys.env, CLOUDFLARE_ACCOUNT_ID: account.id };
	const accountLabel = showName
		? `the Cloudflare account ${account.name} (${account.id})`
		: `the Cloudflare account ${account.id}`;

	const idRecord = await pickRecord(sys, account.id, accountLabel, "id", options.idName);
	const trackRecord = await pickRecord(sys, account.id, accountLabel, "track", options.trackName);
	const idPins = await readPins(sys, idRecord.release, PRODUCTS.id);
	const trackPins = await readPins(sys, trackRecord.release, PRODUCTS.track);
	const idWrangler = wranglerAt(idPins);
	const trackWrangler = wranglerAt(trackPins);
	const recordedAddress = (record: DeploymentRecord, option: string): string => {
		if (!record.address) {
			throw new CliError(
				"requirement",
				"address-unknown",
				`The record of ${record.worker} has no address. Give it with ${option} https://<host>.`,
			);
		}
		return originOf(record.address, `The recorded address of ${record.worker}`);
	};
	let idAddress = idGiven ?? recordedAddress(idRecord, "--id-url");
	const trackAddress = trackGiven ?? recordedAddress(trackRecord, "--track-url");

	// Looks, changing nothing. A look that fails stops the run: a setting it could not see is never
	// taken for one that is not there.
	const unseen = (worker: string, why: string) =>
		new CliError(
			"requirement",
			"lookup-failed",
			`Could not read the settings of ${worker}: ${why}. This tool sets only what it has seen is not set. Nothing was changed.`,
		);
	const listSecrets = async (
		wrangler: ReturnType<typeof wranglerAt>,
		worker: string,
	): Promise<Set<string>> => {
		const listed = await wrangler(["secret", "list", "--name", worker, "--format", "json"]);
		if (listed.status !== 0) {
			if (/Worker ".+" not found/.test(plain(listed.stderr + listed.stdout))) {
				throw new CliError(
					"requirement",
					"worker-missing",
					`The Worker ${worker} is not in ${accountLabel} any more. Nothing was changed.`,
				);
			}
			throw unseen(worker, `Wrangler's secret list failed (${hide(lastLine(listed.stderr))})`);
		}
		try {
			return new Set(json<{ name: string }[]>(listed.stdout).map(({ name }) => name));
		} catch {
			throw unseen(worker, "Wrangler's secret list was not JSON");
		}
	};
	// The secrets, and from the deployed version every binding: text variables show only there.
	const readDeployed = async (
		wrangler: ReturnType<typeof wranglerAt>,
		worker: string,
	): Promise<Deployed> => {
		const secrets = await listSecrets(wrangler, worker);
		const status = await wrangler(["deployments", "status", "--name", worker, "--json"]);
		if (status.status !== 0) {
			throw unseen(
				worker,
				`Wrangler's deployments status failed (${hide(lastLine(status.stderr))})`,
			);
		}
		let versions: string[];
		try {
			const latestDeployment = json<{ versions?: { version_id?: unknown }[] }>(status.stdout);
			versions = (latestDeployment.versions ?? []).map(({ version_id }) => String(version_id));
		} catch {
			throw unseen(worker, "Wrangler's deployments status was not JSON");
		}
		const [version, ...others] = versions;
		if (!version || !/^[0-9a-f][0-9a-f-]{7,63}$/i.test(version)) {
			throw unseen(worker, "its deployment names no version");
		}
		if (others.length > 0) {
			throw new CliError(
				"requirement",
				"gradual-deployment",
				`${worker} is in a gradual deployment across ${versions.length} versions, so which settings it has depends on the request. Finish it with \`npx wrangler versions deploy\`, then run this again. Nothing was changed.`,
			);
		}
		const view = await wrangler(["versions", "view", version, "--name", worker, "--json"]);
		if (view.status !== 0) {
			throw unseen(worker, `Wrangler's versions view failed (${hide(lastLine(view.stderr))})`);
		}
		let deployed: Deployed;
		try {
			const read = json<{
				resources?: {
					bindings?: { type?: unknown; name?: unknown; text?: unknown }[];
					script_runtime?: { compatibility_flags?: unknown };
				};
			}>(view.stdout);
			const bindings = read.resources?.bindings;
			if (!Array.isArray(bindings)) throw new Error("no bindings");
			const flags = read.resources?.script_runtime?.compatibility_flags ?? [];
			if (!Array.isArray(flags)) throw new Error("no flags");
			deployed = {
				bindings: new Map(
					bindings.map(({ type, name, text }) => [
						String(name),
						{ type: String(type), ...(typeof text === "string" ? { text } : {}) },
					]),
				),
				flags: flags.map(String),
			};
		} catch {
			throw unseen(worker, "Wrangler's versions view could not be read");
		}
		// Two listings that disagree are not proof of either.
		for (const name of secrets) {
			if (deployed.bindings.get(name)?.type !== "secret_text") {
				throw unseen(worker, `its secret ${name} is not in the deployed version`);
			}
		}
		return deployed;
	};
	const idDeployed = await readDeployed(idWrangler, idRecord.worker);
	const trackDeployed = await readDeployed(trackWrangler, trackRecord.worker);
	/** How a setting is held: "secret", "text", another binding's type, or undefined when absent. */
	const held = (deployed: Deployed, name: string): string | undefined => {
		const binding = deployed.bindings.get(name);
		if (!binding) return undefined;
		if (binding.type === "secret_text") return "secret";
		if (binding.type === "plain_text") return "text";
		return binding.type;
	};
	const textOf = (deployed: Deployed, name: string) => deployed.bindings.get(name)?.text;
	for (const [deployed, worker, names] of [
		[idDeployed, idRecord.worker, ["BETTER_AUTH_URL", PAIRWISE]],
		[trackDeployed, trackRecord.worker, [...TRACK_OIDC, "OIDC_PROVIDER_NAME", "BETTER_AUTH_URL"]],
	] as const) {
		for (const name of names) {
			const how = held(deployed, name);
			if (how !== undefined && how !== "secret" && how !== "text") {
				throw new CliError(
					"requirement",
					"name-in-use",
					`${worker} has a ${how} binding named ${name}, where its guide has a setting. This tool replaces nothing; rename or remove that binding, then run again. Nothing was changed.`,
				);
			}
		}
	}

	// The issuer. ID's BETTER_AUTH_URL names it; while that and OIDC_PAIRWISE_SECRET are both set,
	// the provider also answers with it. A text variable shows its value; a secret does not.
	const idUrlSet = held(idDeployed, "BETTER_AUTH_URL") !== undefined;
	const pairwiseSet = held(idDeployed, PAIRWISE) !== undefined;
	let issuerBefore: string | null = null;
	if (idUrlSet && pairwiseSet) {
		issuerBefore = await discoveredIssuer(sys, idAddress);
		if (issuerBefore === null) {
			throw new CliError(
				"requirement",
				"provider-unreachable",
				`ID's BETTER_AUTH_URL and ${PAIRWISE} are both set, but ${idAddress}/.well-known/openid-configuration did not answer, so ID's issuer could not be seen. If ID answers at another address, run again with --id-url. Nothing was changed.`,
			);
		}
	} else {
		const text = textOf(idDeployed, "BETTER_AUTH_URL");
		if (text !== undefined) {
			try {
				issuerBefore = new URL(text).origin;
			} catch {
				throw new CliError(
					"requirement",
					"issuer-unreadable",
					`ID's BETTER_AUTH_URL is a text variable that is not an address, so its issuer cannot be told. Nothing was changed.`,
				);
			}
		}
	}
	let adoptedIssuer = false;
	if (issuerBefore !== null && issuerBefore !== idAddress) {
		if (idGiven) {
			throw new CliError(
				"requirement",
				"issuer-differs",
				`ID's issuer is ${issuerBefore}, not ${idGiven}. An issuer cannot change once any app has signed anyone in, so Track has to name that one: run again with --id-url ${issuerBefore}, or without --id-url. Nothing was changed.`,
			);
		}
		idAddress = originOf(issuerBefore, "ID's issuer");
		adoptedIssuer = true;
	}
	const trackUrlHeld = held(trackDeployed, "BETTER_AUTH_URL");
	if (trackUrlHeld === "secret" && !(await confirmsTrackResource(sys, trackAddress))) {
		throw new CliError(
			"requirement",
			"track-address-unverified",
			`Track's BETTER_AUTH_URL on ${trackRecord.worker} is a secret, and its public OAuth resource metadata did not confirm ${trackAddress}/mcp. Verify the value through Track's deployment configuration and make sure its OAuth resource metadata is reachable at the address people use. Then run ${rerun} again with --track-url if that address differs. Nothing was changed.`,
		);
	}
	const trackUrlText = textOf(trackDeployed, "BETTER_AUTH_URL");
	if (trackUrlText !== undefined && originOrNull(trackUrlText) !== trackAddress) {
		throw new CliError(
			"requirement",
			"track-address-differs",
			`Track's BETTER_AUTH_URL is ${trackUrlText}, not ${trackAddress}. Track builds its sign-in addresses on it, so it has to be the address registered with ID: run again with --track-url set to it. Nothing was changed.`,
		);
	}

	// ID's database, by name in the account, and the one the record names.
	const idDatabaseId = await databaseId(
		(pins, args) => wranglerAt(pins)(args),
		idPins,
		idRecord.database,
		hide,
	);
	if (idDatabaseId === null) {
		throw new CliError(
			"requirement",
			"database-missing",
			`ID's D1 database ${idRecord.database} is not in ${accountLabel}, so Track cannot be registered with ID. Nothing was changed.`,
		);
	}
	if (idRecord.databaseId && idRecord.databaseId !== idDatabaseId) {
		throw new CliError(
			"requirement",
			"database-differs",
			`ID's D1 database ${idRecord.database} is ${idDatabaseId} now, not ${idRecord.databaseId} as recorded: it was made again. Look at it before anything is registered in it. Nothing was changed.`,
		);
	}
	const idNames = {
		worker: idRecord.worker,
		database: idRecord.database,
		databaseId: idDatabaseId,
		bucket: null,
		queue: idRecord.queue ?? `${idRecord.worker}${PRODUCTS.id.queue?.suffix ?? ""}`,
	};
	const checkout = await ensureCheckout(sys, idRecord.release, idNames, PRODUCTS.id);
	if (!checkout) {
		throw new CliError(
			"requirement",
			"release-unreadable",
			`Could not fetch ID ${idRecord.release} into the cache, where its apps:add runs.`,
		);
	}
	const redirectUri = callbackUri(trackAddress);
	const logoutUri = backchannelLogoutUri(trackAddress);

	// One fixed query on ID's own database: the first-party apps registered as Track with Track's
	// redirect URI. The address in it is an origin checked above, and quoted besides.
	const lookup = await idWrangler(
		["d1", "execute", "DB", "--remote", "--json", "--command", trackRegistrationSql(redirectUri)],
		checkout,
	);
	if (lookup.status !== 0) {
		throw new CliError(
			"requirement",
			"lookup-failed",
			`Could not read the apps registered with ID ${idRecord.worker}: ${hide(lastLine(lookup.stderr))}. Nothing was changed.`,
		);
	}
	const registered = readTrackRegistrations(lookup.stdout);
	if (registered === null) {
		throw new CliError(
			"requirement",
			"lookup-failed",
			`Could not read the apps registered with ID ${idRecord.worker}: Wrangler's answer could not be read. Nothing was changed.`,
		);
	}

	const connections = await findConnections(sys, account.id, {
		idWorker: idRecord.worker,
		trackWorker: trackRecord.worker,
	});
	const previous = connections[0];
	const trackHas = (name: string) => held(trackDeployed, name) !== undefined;
	const deleteOnTrack = (name: string) =>
		held(trackDeployed, name) === "text"
			? `remove ${name} from the vars in Track's configuration and deploy it`
			: `npx wrangler@${trackPins.wrangler} secret delete ${name} --name ${trackRecord.worker}`;
	/** The steps that start the connection again from nothing, ending in a run that works. */
	const startAgain = (clientId: string, onTrack: readonly string[]) =>
		`remove the registration from ID, in ${checkout}: npx wrangler@${idPins.wrangler} d1 execute DB --remote --command "DELETE FROM oauth_client WHERE client_id = ${sqlString(clientId)}"${onTrack.length ? `; remove ${onTrack.join(", ")} from Track: ${onTrack.map(deleteOnTrack).join("; ")}` : ""}; then run ${rerun} again, which registers Track anew.`;
	const recovery = (clientId: string, onTrack: readonly string[], unproven: readonly string[]) =>
		`ID shows a client secret once and keeps only its hash, so it cannot be read back. If you still have it, set it on Track (npx wrangler@${trackPins.wrangler} secret put OIDC_CLIENT_SECRET --name ${trackRecord.worker}, which asks for the value)${unproven.length ? `, remove ${unproven.join(" and ")}, which cannot be shown to be this registration's (${unproven.map(deleteOnTrack).join("; ")}),` : ""} and run ${rerun} again, which sets what is missing. If not, ${startAgain(clientId, onTrack)}`;

	if (registered.length > 1) {
		throw new CliError(
			"requirement",
			"registered-twice",
			`Track's redirect URI ${redirectUri} is registered with ID ${idRecord.worker} more than once (client ids ${registered.map(({ clientId }) => clientId).join(", ")}). This tool cannot tell which one Track holds the secret of. Remove the ones Track does not use, then run it again. Nothing was changed.`,
		);
	}
	const [registration] = registered;
	if (registration && registration.logoutUri !== logoutUri) {
		throw new CliError(
			"requirement",
			"registration-logout-unverified",
			`Track's registration with ID ${idRecord.worker} (client id ${registration.clientId}) does not have the expected back-channel logout URI ${logoutUri}. In ID's database ${idRecord.database}, correct backchannel_logout_uri on that registration to the expected URI, then run ${rerun} again. Nothing was changed.`,
		);
	}
	const existingClient = registration?.clientId ?? null;
	const trackHeld = TRACK_OIDC.filter(trackHas);
	const wantedIssuer = issuerBefore ?? idAddress;
	/** What Track's setting must be to belong to the registration ID has. */
	const expected = (name: string) =>
		name === "OIDC_CLIENT_ID" ? existingClient : name === "OIDC_ISSUER" ? wantedIssuer : null;
	/**
	 * Whether Track's setting is shown to belong to that registration: a text variable with the
	 * value it must have, or a secret this tool's record shows it set, confirmed, for this client.
	 * Anything else, a secret nobody can read or a value that differs, is not taken for it.
	 */
	const proven = (name: string) =>
		name === "OIDC_CLIENT_SECRET" ||
		(held(trackDeployed, name) === "text"
			? textOf(trackDeployed, name) === expected(name)
			: previous?.clientId === existingClient && previous.trackSet?.includes(name) === true);
	const unproven = existingClient === null ? [] : trackHeld.filter((name) => !proven(name));
	if (existingClient && !trackHas("OIDC_CLIENT_SECRET")) {
		throw new CliError(
			"requirement",
			"registered-without-secret",
			`Track ${trackRecord.worker} is already registered with ID ${idRecord.worker} (client id ${existingClient}), but Track's OIDC_CLIENT_SECRET is not set. This tool never registers Track a second time. ${recovery(existingClient, trackHeld, unproven)} Nothing was changed.`,
		);
	}
	if (existingClient) {
		// What Track holds must be this registration: the record says which client it was given, and
		// a text variable shows its value. A secret cannot be read, so a record that disagrees stops.
		const idText = textOf(trackDeployed, "OIDC_CLIENT_ID");
		const issuerText = textOf(trackDeployed, "OIDC_ISSUER");
		const differs =
			previous?.clientId && previous.clientId !== existingClient
				? `this tool gave Track the client id ${previous.clientId}, as its record says`
				: idText !== undefined && idText !== existingClient
					? `Track's OIDC_CLIENT_ID is ${idText}`
					: issuerText !== undefined && issuerText !== wantedIssuer
						? `Track's OIDC_ISSUER is ${issuerText}, not ${wantedIssuer}`
						: null;
		if (differs) {
			throw new CliError(
				"requirement",
				"client-differs",
				`ID has Track ${trackRecord.worker} registered as client id ${existingClient}, but ${differs}. Which client Track signs in with cannot be told, so nothing is changed. To start again, ${startAgain(existingClient, trackHeld)}`,
			);
		}
		// OIDC_CLIENT_ID or OIDC_ISSUER that this tool did not set, as its record shows, may name
		// another client: a setting that cannot be read is not taken for this registration's.
		const notOurs = unproven;
		if (notOurs.length > 0) {
			throw new CliError(
				"requirement",
				"track-settings-not-ours",
				`ID has Track ${trackRecord.worker} registered as client id ${existingClient}, but Track holds ${notOurs.join(" and ")} as ${notOurs.length === 1 ? "a secret" : "secrets"} this tool's record does not show it set${notOurs.some((name) => previous?.trackPending?.includes(name)) ? " (it tried to, but the put was never confirmed)" : ""}, so which client Track signs in with cannot be told. Nothing was changed. To start again, ${startAgain(existingClient, trackHeld)}`,
			);
		}
	}
	const register = existingClient === null;
	if (register) {
		if (trackHeld.length > 0) {
			throw new CliError(
				"requirement",
				"track-has-provider",
				`Track ${trackRecord.worker} already has ${trackHeld.join(", ")} set, but ID ${idRecord.worker} has no app registered as Track for ${redirectUri}: Track signs in through another provider, or its registration was removed. This tool replaces no setting. To connect it to ID instead, remove those first (${trackHeld.map(deleteOnTrack).join("; ")}), then run ${rerun} again. Nothing was changed.`,
			);
		}
		if (!stripsTypes(sys.nodeVersion)) {
			throw new CliError(
				"requirement",
				"node-too-old",
				`ID's apps:add is a TypeScript file that Node runs as it is from 22.18 (or 23.6); this is Node ${sys.nodeVersion}.`,
			);
		}
		if (!(await exists(join(checkout, "apps", "web", "scripts", "add-app.ts")))) {
			throw new CliError(
				"requirement",
				"apps-add-missing",
				`ID ${idRecord.release} has no apps:add to register Track with. Update ID first: gateweave update id --name ${idRecord.worker}`,
			);
		}
	}

	// The name on Track's button, which the checks look for exactly: the one this run sets, the text
	// variable's, or the one this tool set before. A secret set by someone else cannot be read.
	const nameHeld = held(trackDeployed, "OIDC_PROVIDER_NAME");
	const providerName =
		nameHeld === undefined
			? ID_PROVIDER_NAME
			: nameHeld === "text"
				? (textOf(trackDeployed, "OIDC_PROVIDER_NAME") ?? "")
				: (previous?.providerName ?? null);
	if (providerName === null || providerName === "") {
		throw new CliError(
			"requirement",
			"provider-name-unknown",
			`Track's OIDC_PROVIDER_NAME is set as a secret this tool did not set, and a secret cannot be read back, so the check that Track's sign-in page shows ID's button could not be made. Remove it (${deleteOnTrack("OIDC_PROVIDER_NAME")}) to have this tool set it to "${ID_PROVIDER_NAME}", or make it a text variable in Track's configuration; then run ${rerun} again. Nothing was changed.`,
		);
	}

	interface Planned {
		product: ProductKey;
		worker: string;
		name: string;
		value: string;
		/** How it is held already, or undefined when this run sets it. */
		held: string | undefined;
	}
	const generate = !pairwiseSet;
	// The keep path counts only when this run makes the value. Decided first, so a run that makes
	// nothing never refuses a path, such as the file an earlier run wrote.
	const keepAt =
		generate && options.keepSecretAt !== undefined
			? await keepPath(sys, options.keepSecretAt)
			: null;
	const idPlan: Planned[] = [
		{
			product: "id",
			worker: idRecord.worker,
			name: "BETTER_AUTH_URL",
			value: idAddress,
			held: held(idDeployed, "BETTER_AUTH_URL"),
		},
		{
			product: "id",
			worker: idRecord.worker,
			name: PAIRWISE,
			value: keepAt
				? `generated here, kept at ${keepAt.path}, never shown`
				: "generated here and shown once on this terminal, before it is set, for you to keep",
			held: held(idDeployed, PAIRWISE),
		},
	];
	const trackPlan: Planned[] = [
		{
			product: "track",
			worker: trackRecord.worker,
			name: "OIDC_CLIENT_SECRET",
			value: "from the registration, never shown",
			held: held(trackDeployed, "OIDC_CLIENT_SECRET"),
		},
		{
			product: "track",
			worker: trackRecord.worker,
			name: "OIDC_CLIENT_ID",
			value: existingClient ?? "from the registration",
			held: held(trackDeployed, "OIDC_CLIENT_ID"),
		},
		{
			product: "track",
			worker: trackRecord.worker,
			name: "OIDC_ISSUER",
			value: idAddress,
			held: held(trackDeployed, "OIDC_ISSUER"),
		},
		{
			product: "track",
			worker: trackRecord.worker,
			name: "OIDC_PROVIDER_NAME",
			value: ID_PROVIDER_NAME,
			held: nameHeld,
		},
		{
			product: "track",
			worker: trackRecord.worker,
			name: "BETTER_AUTH_URL",
			value: `${trackAddress} (this also turns MCP on)`,
			held: trackUrlHeld,
		},
	];
	const plan = [...idPlan, ...trackPlan];
	const changing = register || plan.some((item) => item.held === undefined);

	// The value a person must keep goes to a file outside the working directory, or to a terminal
	// they are looking at: never into --json, and never into a log that stderr may be. When it is
	// set already, nothing is made, and --json needs no file.
	if (generate && !keepAt && (options.json || isAgent(sys.env) || !sys.interactive)) {
		throw new CliError(
			"usage",
			"keep-path-needed",
			`ID's ${PAIRWISE} is not set, and this run would make it: a value you must keep, as losing it gives everyone a new id in every app. ${options.json ? "With --json it is never printed" : isAgent(sys.env) ? "With NO_DNA it is never printed" : "Without a terminal it would land in a log"}, so give a file to keep it in, outside this folder: --keep-secret-at <path>. Nothing was changed.`,
		);
	}

	const warnings: string[] = [];
	if (!idUrlSet) {
		warnings.push(
			`The issuer, ID's BETTER_AUTH_URL (${idAddress}), can never change once any app has signed anyone in: apps compare it, and passkeys are bound to it for good. Choose the address people will always use.`,
		);
	}
	const onWorkersDev = (address: string) => new URL(address).hostname.endsWith(".workers.dev");
	if (onWorkersDev(idAddress)) {
		warnings.push(
			`The issuer ${idAddress} is a workers.dev address, and it can never change once any app has signed anyone in. To give ID a domain of its own later, every app would have to be connected again. If you mean to have one, add a Custom Domain to ${idRecord.worker} first and run this with --id-url.`,
		);
	}
	// A Worker reaches another on workers.dev only with this flag, and it is the calling Worker's
	// that counts: Track calls ID to sign people in, and ID calls Track to sign them out.
	// Each direction is told from its own Worker's flag alone, so one warning never speaks for the
	// other direction.
	const customDomains =
		"https://developers.cloudflare.com/workers/configuration/routing/custom-domains/";
	if (onWorkersDev(idAddress) && !trackDeployed.flags.includes(STRICTLY_PUBLIC)) {
		warnings.push(
			`Track (${trackRecord.worker}) does not have ${STRICTLY_PUBLIC} in its compatibility_flags, so it cannot reach ID on workers.dev: sign-in through ID fails with Cloudflare's error 1042. A Custom Domain on ID is the setup that works: ${customDomains}`,
		);
	}
	if (onWorkersDev(trackAddress) && !idDeployed.flags.includes(STRICTLY_PUBLIC)) {
		warnings.push(
			`ID (${idRecord.worker}) does not have ${STRICTLY_PUBLIC} in its compatibility_flags, so its back-channel logout cannot reach Track on workers.dev: signing out of ID does not end Track's sessions. A Custom Domain on Track is the setup that works: ${customDomains}`,
		);
	}

	// The plan.
	const planFrom = said.length;
	const state = (item: Planned) =>
		item.held === undefined
			? "set now"
			: `already set${item.held === "text" ? " as a text variable" : ""}; left as it is`;
	const line = (item: Planned) =>
		`    ${item.name.padEnd(22)} ${item.held === undefined ? `${item.value}  ` : ""}(${state(item)})`;
	say(`Connect Track to ID in ${accountLabel}, so Track signs people in through ID:`);
	say(
		`  ID                   ${idRecord.worker}  at ${idAddress}  (ID ${idRecord.release}${adoptedIssuer ? "; the address is ID's issuer" : ""})`,
	);
	say(
		`  Track                ${trackRecord.worker}  at ${trackAddress}  (Track ${trackRecord.release})`,
	);
	say();
	say(`  On ID (${idRecord.worker}):`);
	for (const item of idPlan) say(line(item));
	say();
	if (register) {
		say(
			`  Register Track with ID, with ID's own apps:add, in ID's D1 database ${idRecord.database} (${idDatabaseId}):`,
		);
		say(`    app                    ${TRACK_APP} ("${APP_NAME}")`);
		say(`    redirect URI           ${redirectUri}`);
		say(`    back-channel logout    ${logoutUri}`);
	} else {
		say(
			`  Track is already registered with ID (client id ${existingClient}, in ID's D1 database ${idRecord.database}); nothing is registered.`,
		);
	}
	say();
	say(`  On Track (${trackRecord.worker}):`);
	for (const item of trackPlan) say(line(item));
	say();
	for (const warning of warnings) say(`  Warning: ${warning}`);
	if (warnings.length > 0) say();
	if (!generate && options.keepSecretAt !== undefined)
		say(`  ${PAIRWISE} is already set, so --keep-secret-at is not used and nothing is written.`);

	// "checked" is earned again by this run's own checks.
	let steps: ConnectionStep[] = (previous?.steps ?? []).filter((step) => step !== "checked");
	// The Track settings this tool set, for this client: what doctor may say this tool gave Track.
	const sameClient = existingClient !== null && previous?.clientId === existingClient;
	let trackSet: string[] = sameClient ? (previous.trackSet ?? []) : [];
	// The ones tried and not confirmed: a put whose answer was lost. They make no claim.
	let trackPending: string[] = sameClient ? (previous.trackPending ?? []) : [];
	let clientId = existingClient;
	const save = async () => {
		try {
			await saveConnection(sys, {
				kind: "id-track",
				accountId: account.id,
				idWorker: idRecord.worker,
				trackWorker: trackRecord.worker,
				issuer: idAddress,
				trackAddress,
				providerName,
				clientId,
				trackSet,
				trackPending,
				steps,
				updatedAt: new Date(sys.now()).toISOString(),
			});
		} catch (error) {
			if (error instanceof CliError) throw error;
			throw new CliError(
				"requirement",
				"record-unwritable",
				`The record of connections could not be written (${(error as NodeJS.ErrnoException).code ?? "error"}). What was set stays; run the command again once the record can be written.`,
			);
		}
	};
	const addStep = (step: ConnectionStep) => {
		if (!steps.includes(step)) steps = [...steps, step];
	};

	const settings: ConnectSetting[] = plan.map(({ product, worker, name, held: was }) => ({
		product,
		worker,
		name,
		setNow: was === undefined,
		shown: false,
	}));
	let generatedNow = false;
	let shownOnTerminal = false;
	let keptAt: string | null = null;
	/** A record save that failed after ID registered Track; it is tried again at the end. */
	let recordFailure: CliError | null = null;
	let issuer = idAddress;

	const put = async (
		wrangler: ReturnType<typeof wranglerAt>,
		worker: string,
		name: string,
		value: string,
	): Promise<{ done: boolean; detail: string }> => {
		const result = await wrangler(["secret", "put", name, "--name", worker], cache, value);
		const done =
			result.status === 0 && plain(result.stdout).includes(`Success! Uploaded secret ${name}`);
		return {
			done,
			detail: hide(lastLine(result.stderr) || lastLine(result.stdout) || `exit ${result.status}`),
		};
	};
	/**
	 * Whether a setting is on the Worker now: true, false, or null when the listing failed. A put
	 * whose answer was lost may still have been taken, so a failed listing proves nothing either way.
	 */
	const listedNow = (
		wrangler: ReturnType<typeof wranglerAt>,
		worker: string,
		name: string,
	): Promise<boolean | null> =>
		listSecrets(wrangler, worker).then(
			(names) => names.has(name),
			() => null,
		);
	/** Saves the record, best effort: a failure is told, and tried again, at the end. */
	const saveQuietly = async () => {
		recordFailure = await save().then(
			() => null,
			(error: CliError) => error,
		);
	};
	// A Track setting is pending while its put is tried, and this tool's only once confirmed:
	// the put succeeded, or Track's list shows it. A failed put leaves no claim.
	const trying = async (name: string) => {
		trackPending = [...new Set([...trackPending, name])];
		await saveQuietly();
	};
	const confirmed = async (name: string) => {
		trackPending = trackPending.filter((other) => other !== name);
		trackSet = [...new Set([...trackSet, name])];
		await saveQuietly();
	};
	const putOrStop = async (
		item: Planned,
		wrangler: ReturnType<typeof wranglerAt>,
		value: string,
	) => {
		if (item.product === "track") await trying(item.name);
		const { done, detail } = await put(wrangler, item.worker, item.name, value);
		if (!done && (await listedNow(wrangler, item.worker, item.name)) !== true) {
			throw new CliError(
				"deploy-failed",
				"secret-put-failed",
				`Could not set ${item.name} on ${item.worker}: ${detail}. Run ${rerun} to finish; what is set stays, and nothing is registered twice.`,
			);
		}
		if (item.product === "track") await confirmed(item.name);
		say(`  set ${item.name} on ${item.worker}`);
	};

	if (!changing) {
		say("An earlier run connected these already; nothing will be changed. Checking them.");
	} else {
		await confirm(sys, options.yes, "connect", {
			account: accountLabel,
			accountId: account.id,
			lines: said.slice(planFrom),
		});

		// ID's provider first: nothing can be registered against an issuer that does not answer.
		const idUrl = idPlan[0];
		if (idUrl && idUrl.held === undefined) await putOrStop(idUrl, idWrangler, idAddress);
		if (generate) {
			const value = Buffer.from((sys.random ?? randomBytes)(48)).toString("base64");
			guard.remember(value);
			generatedNow = true;
			// Kept before it is set, so a value that reached ID is never one nobody kept.
			if (keepAt) {
				await writeKept(sys, keepAt, value);
			} else {
				shownOnTerminal = true;
				say();
				say(
					`  Keep this value now, in your password manager. It is ${PAIRWISE}, shown this once and never again: Cloudflare cannot show it back, and losing or changing it gives everyone a new id in every app. It is set on ID next.`,
				);
				say();
				say(`      ${value}`);
				say();
			}
			// From here the file is never removed: once a put was tried, the value may be on ID.
			const kept = keepAt ? keepAt.path : "the value shown above";
			const { done, detail } = await put(idWrangler, idRecord.worker, PAIRWISE, value);
			const listed = done ? true : await listedNow(idWrangler, idRecord.worker, PAIRWISE);
			if (listed === null) {
				throw new CliError(
					"deploy-failed",
					"secret-put-unknown",
					`Setting ${PAIRWISE} on ${idRecord.worker} failed (${detail}), and listing its secrets afterwards failed too, so whether ID has the value is unknown: it may be set. Keep ${kept}, and run ${rerun}: it looks again, and makes no new value if ID has this one.`,
				);
			}
			if (!listed) {
				throw new CliError(
					"deploy-failed",
					"secret-put-failed",
					`Could not set ${PAIRWISE} on ${idRecord.worker}: ${detail}. ID's list of secrets shows it is not set, so ${kept} holds a value ID does not have. ${keepAt ? `This tool does not remove it; delete it yourself, and run ${rerun} with a new --keep-secret-at path.` : `Do not keep it, and run ${rerun}.`} The next run makes a new one.`,
				);
			}
			say(`  set ${PAIRWISE} on ${idRecord.worker}`);
			if (keepAt) {
				keptAt = keepAt.path;
				say(
					`  Keep ${keepAt.path}: it holds ${PAIRWISE}, the one value of this connection you must keep. Move it into your password manager. Losing or changing it gives everyone a new id in every app, and Cloudflare cannot show it again.`,
				);
			} else {
				say(`  The value shown above is set on ID now; it is the one to keep.`);
			}
		}

		const discovered = await waitFor(
			sys,
			60_000,
			() => discoveredIssuer(sys, idAddress),
			(found) => found !== null,
		);
		if (discovered === null) {
			throw new CliError(
				"checks-failed",
				"provider-off",
				`ID's settings are set, but ${idAddress}/.well-known/openid-configuration does not answer, so Track was not registered. Wait a minute and run ${rerun} again.`,
			);
		}
		if (discovered !== idAddress) {
			throw new CliError(
				"requirement",
				"issuer-differs",
				`ID's issuer is ${discovered}, not ${idAddress}: its BETTER_AUTH_URL was set before. Track has to name that issuer, so run again with --id-url ${discovered}. Nothing was registered.`,
			);
		}
		issuer = discovered;

		let clientSecret: string | null = null;
		if (register) {
			const install = await sys.run(
				sys.execPath,
				[npx, "--yes", `pnpm@${idPins.pnpm}`, "install", "--frozen-lockfile"],
				{
					cwd: checkout,
					env: sys.env,
					stream: true,
					streamFilter: guard.stream(hiddenNames()),
					...PROCESS_TIMEOUTS.install,
				},
			);
			if (install.status !== 0) {
				throw new CliError(
					"deploy-failed",
					"install-failed",
					`Installing ID ${idRecord.release}'s dependencies failed; pnpm's output is above. Nothing was registered; run the command again.`,
				);
			}
			say("Registering Track with ID (ID's apps:add)");
			// Its output is kept in memory only, never streamed or repeated: it holds the client secret.
			// It is the package's own script (`apps:add` is `node scripts/add-app.ts`), started with
			// this Node and no shell, so no value here is parsed as a command.
			const added = await sys.run(
				sys.execPath,
				[
					join("scripts", "add-app.ts"),
					"--app",
					TRACK_APP,
					"--name",
					APP_NAME,
					"--redirect-uri",
					redirectUri,
					"--backchannel-logout-uri",
					logoutUri,
				],
				{ cwd: join(checkout, "apps", "web"), env, ...PROCESS_TIMEOUTS.deploy },
			);
			// Whatever looks like a secret is hidden from everything shown after, read or not.
			for (const match of plain(`${added.stdout}\n${added.stderr}`).matchAll(
				/client secret:\s*(\S+)|(gwid_cs_[A-Za-z0-9_-]+)/gi,
			)) {
				const found = match[1] ?? match[2];
				if (found) guard.remember(found);
			}
			const where = `To see why, check that Wrangler reaches ID's database: in ${join(checkout, "apps", "web")}, run npx wrangler@${idPins.wrangler} d1 execute DB --remote --command "SELECT 1".`;
			if (added.status !== 0) {
				const failure = added.timeout
					? `timed out (${added.timeout})`
					: `stopped (exit ${added.status})`;
				const cleanup =
					added.cleanup === "unconfirmed"
						? " A child process may still be running. Confirm the process tree has stopped before retrying."
						: "";
				throw new CliError(
					"deploy-failed",
					"register-failed",
					`ID's apps:add ${failure}, and Track was given nothing.${cleanup} What it printed is not shown, as it may hold the client secret. ${where} Then run ${rerun} again: it first looks whether Track was registered.`,
				);
			}
			const output = APPS_ADD_OUTPUT.exec(added.stdout.replace(/\r\n/g, "\n"));
			const [, givenId, givenSecret] = output ?? [];
			if (!givenId || !givenSecret || givenId.startsWith("gwid_cs_")) {
				throw new CliError(
					"deploy-failed",
					"register-output-unreadable",
					`ID's apps:add finished, but what it printed was not the three lines this tool reads, so Track was given nothing. None of it is shown, as it may hold the client secret. If Track was registered, the next run says so and how to recover.`,
				);
			}
			clientId = givenId;
			clientSecret = givenSecret;
			// On record before Track is given anything: a rerun then knows the client, never its secret.
			addStep("registered");
			recordFailure = await save().then(
				() => null,
				(error: CliError) => error,
			);
			say(
				`  registered Track with ID: client id ${clientId}; its secret goes to Track and is never shown`,
			);
		}

		if (clientId === null) throw new Error("no client id");
		const values: Record<string, string> = {
			OIDC_CLIENT_ID: clientId,
			OIDC_ISSUER: issuer,
			OIDC_PROVIDER_NAME: ID_PROVIDER_NAME,
			BETTER_AUTH_URL: trackAddress,
		};
		for (const item of trackPlan) {
			if (item.held !== undefined) continue;
			if (item.name === "OIDC_CLIENT_SECRET") {
				if (clientSecret === null) throw new Error("no client secret");
				// First, and tried again: it lives only in this run's memory until Track has it.
				await trying(item.name);
				let listed: boolean | null = false;
				let detail = "";
				for (let attempt = 0; attempt < 3 && listed !== true; attempt++) {
					if (attempt > 0) await sys.sleep(5_000);
					const tried = await put(trackWrangler, item.worker, item.name, clientSecret);
					detail = tried.detail;
					listed = tried.done ? true : await listedNow(trackWrangler, item.worker, item.name);
				}
				if (listed !== true) {
					// The secret lived only in this run's memory, so the registration it belongs to has to go.
					throw new CliError(
						"deploy-failed",
						"client-secret-not-set",
						`Track was registered with ID (client id ${clientId}), but OIDC_CLIENT_SECRET could not be set on ${item.worker} in three tries: ${detail}.${listed === null ? ` Listing Track's secrets failed too, so it may be set after all: run ${rerun} first, which finishes if Track has it.` : ""} The client secret is gone with this run, so the registration needs cleaning up: ${startAgain(clientId, [])}`,
					);
				}
				await confirmed(item.name);
				say(`  set ${item.name} on ${item.worker}`);
				continue;
			}
			const value = values[item.name];
			if (value === undefined) throw new Error(`no value for ${item.name}`);
			await putOrStop(item, trackWrangler, value);
		}
		addStep("connected");
		await save();
		if (recordFailure) say(`  The record could be written only now: ${recordFailure.message}`);
	}
	if (clientId === null) throw new Error("no client id");
	if (!changing) {
		issuer = issuerBefore ?? idAddress;
		addStep("connected");
	}

	// The checks: ID's provider from outside, Track's button by its exact name, and what doctor says
	// of both, ID's database included.
	say(`Checking the connection from outside (up to two minutes while the new settings come up)`);
	const checks: CheckResult[] = [];
	const finalIssuer = await waitFor(
		sys,
		60_000,
		() => discoveredIssuer(sys, idAddress),
		(found) => found === issuer,
	);
	checks.push({
		name: `ID's /.well-known/openid-configuration answers with the issuer ${issuer}`,
		ok: finalIssuer === issuer,
		detail:
			finalIssuer === issuer ? "passed" : finalIssuer ? `answered ${finalIssuer}` : "no answer",
	});
	const buttons = await waitFor(
		sys,
		120_000,
		() => providerButtons(sys, trackAddress),
		(found) => found?.includes(providerName) === true,
	);
	const buttonOk = buttons?.includes(providerName) === true;
	checks.push({
		name: `Track's sign-in page shows "Continue with ${providerName}"`,
		ok: buttonOk,
		detail: buttonOk ? "passed" : buttons ? "the button is not there" : "the page did not answer",
	});
	await save();
	const connectedNow = await findConnections(sys, account.id, {
		idWorker: idRecord.worker,
		trackWorker: trackRecord.worker,
	});
	const doctorSays = (product: ProductKey, findings: Finding[]) =>
		findings.map(
			(finding): CheckResult => ({
				name: `doctor ${product}: ${finding.message.replace(/\.$/, "")}`,
				ok: finding.status === "ok",
				detail: finding.status === "ok" ? "passed" : (finding.fix ?? finding.status),
			}),
		);
	// Set is set, as a secret or as a text variable: the variables do not change here.
	const setOn = async (
		wrangler: ReturnType<typeof wranglerAt>,
		worker: string,
		deployed: Deployed,
	) =>
		new Set([
			...(await listSecrets(wrangler, worker)),
			...[...deployed.bindings]
				.filter(([, { type }]) => type === "plain_text")
				.map(([name]) => name),
		]);
	checks.push(
		...doctorSays(
			"id",
			await idProviderFindings(
				sys,
				await setOn(idWrangler, idRecord.worker, idDeployed),
				idAddress,
				connectedNow,
				await readRegistrations((args, cwd) => idWrangler(args, cwd), checkout, connectedNow),
			),
		),
		...doctorSays(
			"track",
			await trackSignInFindings(
				sys,
				await setOn(trackWrangler, trackRecord.worker, trackDeployed),
				trackAddress,
				connectedNow,
			),
		),
	);
	for (const check of checks)
		say(`  ${check.ok ? "ok  " : "FAIL"}  ${check.name}: ${check.detail}`);
	const failed = checks.filter(({ ok }) => !ok);
	if (failed.length > 0) {
		throw new CliError(
			"checks-failed",
			"checks-failed",
			`Track and ID are set up, but ${failed.map(({ name, detail }) => `${name} (${detail})`).join("; ")}. Run \`gateweave doctor track\` and \`gateweave doctor id\` for more.`,
		);
	}
	addStep("checked");
	await save();

	return {
		ok: true,
		account: showName ? { id: account.id, name: account.name } : { id: account.id },
		id: { worker: idRecord.worker, address: idAddress, issuer },
		track: { worker: trackRecord.worker, address: trackAddress },
		clientId,
		registeredNow: register,
		changedNow: changing,
		settings,
		pairwiseSecret: { generatedNow, keptAt, shownOnTerminal },
		warnings,
		checks,
	};
}

function originOrNull(value: string): string | null {
	try {
		return new URL(value).origin;
	} catch {
		return null;
	}
}

/** The result in words. It names settings and never holds a secret's value. */
export function describeConnect(result: ConnectResult): string {
	const now = result.settings.filter(({ setNow }) => setNow);
	const kept = result.settings.filter(({ setNow }) => !setNow);
	const list = (items: ConnectSetting[]) =>
		items.length
			? items.map(({ product, name }) => `${PRODUCTS[product].label} ${name}`).join(", ")
			: "none";
	const secret = result.pairwiseSecret;
	const lines = [
		result.changedNow
			? `Track (${result.track.worker}) signs people in through ID (${result.id.worker}) now.`
			: `Track (${result.track.worker}) was already connected to ID (${result.id.worker}); nothing was changed.`,
		"",
		`  Issuer               ${result.id.issuer}`,
		`  Track                ${result.track.address}`,
		`  Client id            ${result.clientId}${result.registeredNow ? "  (registered now)" : ""}`,
		`  Set now              ${list(now)}`,
		`  Left as they were    ${list(kept)}`,
		`  ${PAIRWISE.padEnd(20)} ${secret.generatedNow ? (secret.keptAt ? `generated; kept at ${secret.keptAt}, the only value to keep` : "generated; shown once above, the only value to keep") : "already set; left as it is"}`,
		"",
		...result.checks.map((check) => `  ok  ${check.name}`),
		...(result.warnings.length
			? ["", ...result.warnings.map((warning) => `Warning: ${warning}`)]
			: []),
	];
	return `${lines.join("\n")}\n`;
}
