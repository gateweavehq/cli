import { randomBytes } from "node:crypto";
import { access, chmod, lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	type CheckResult,
	discoveredIssuer,
	ID_PROVIDER_NAME,
	mcpIsOn,
	providerButtons,
} from "./checks.ts";
import { chooseAccount, confirm, json, outputGuard, plain } from "./deploy-track.ts";
import {
	ensureCheckout,
	type Finding,
	idProviderFindings,
	trackSignInFindings,
} from "./doctor-track.ts";
import { CliError } from "./errors.ts";
import { cacheDir, npxCli } from "./paths.ts";
import { PRODUCTS, type ProductKey } from "./products.ts";
import {
	type ConnectionStep,
	type DeploymentRecord,
	findConnections,
	listRecords,
	saveConnection,
} from "./record.ts";
import { type Pins, readPins, releaseTags } from "./release.ts";
import type { RunResult, System } from "./system.ts";

export interface ConnectOptions {
	/** ID's address, which becomes the issuer. Default: the record's. */
	idUrl?: string;
	/** Track's address, which the redirect URIs are built on. Default: the record's. */
	trackUrl?: string;
	/** Where to write OIDC_PAIRWISE_SECRET when this run makes it. Never inside the working directory. */
	keepSecretAt?: string;
	/** The recorded ID Worker, when the account holds more than one. */
	idName?: string;
	/** The recorded Track Worker, when the account holds more than one. */
	trackName?: string;
	account?: string;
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
	account: { id: string; name: string };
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

/** The app id and name Track is registered under, as in ID's own example. */
const APP = { id: "track", name: "Gateweave Track" } as const;

const PAIRWISE = "OIDC_PAIRWISE_SECRET";
const TRACK_OIDC = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] as const;

/**
 * The two lines of ID's `apps:add` that carry the result (apps/web/scripts/add-app.ts). Its client
 * ids are 24 random bytes and its secrets 32, both base64url; the secret carries ID's prefix.
 */
const CLIENT_ID_LINE = /^client id:\s+([A-Za-z0-9_-]{16,})$/;
const CLIENT_SECRET_LINE = /^client secret:\s+(gwid_cs_[A-Za-z0-9_-]{32,})$/;

/**
 * An address as the origin it names. Anything after the host would make a different issuer and
 * different redirect URIs, so a path, a query or a name and password is refused, not dropped.
 */
export function originOf(value: string, what: string): string {
	let url: URL | null = null;
	try {
		url = new URL(value);
	} catch {
		url = null;
	}
	if (
		url?.protocol !== "https:" ||
		url.username !== "" ||
		url.password !== "" ||
		url.search !== "" ||
		url.hash !== "" ||
		url.pathname !== "/" ||
		!/^[a-z0-9.-]+(?::\d+)?$/.test(url.host)
	) {
		throw new CliError(
			"usage",
			"bad-url",
			`${what} "${value}" is not an address: use https://<host>, with nothing after the host.`,
		);
	}
	return url.origin;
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
 */
async function keepPath(sys: System, given: string): Promise<string> {
	const cwd = resolve(sys.cwd ?? process.cwd());
	const path = resolve(cwd, given);
	let real: string;
	try {
		real = join(await realpath(dirname(path)), basename(path));
	} catch {
		throw new CliError(
			"usage",
			"keep-path-folder-missing",
			`The folder of --keep-secret-at, ${dirname(path)}, does not exist.`,
		);
	}
	const realCwd = await realpath(cwd).catch(() => cwd);
	if (inside(cwd, path) || inside(realCwd, real)) {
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
	return path;
}

async function exists(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false,
	);
}

/** The recorded deployment of a product in the account: the one named, or the only one. */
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

/**
 * Connects a Track deployment to an ID deployment, so Track signs people in through ID: turns on
 * ID's provider, registers Track with ID's own `apps:add`, and gives Track the result.
 */
export async function connectIdTrack(sys: System, options: ConnectOptions): Promise<ConnectResult> {
	const say = (line = "") => sys.err(`${line}\n`);
	const npx = npxCli(sys);
	const cache = cacheDir(sys);
	await mkdir(cache, { recursive: true });

	// What can be refused before anything is asked of Cloudflare.
	const idGiven = options.idUrl !== undefined ? originOf(options.idUrl, "--id-url") : null;
	const trackGiven =
		options.trackUrl !== undefined ? originOf(options.trackUrl, "--track-url") : null;
	const keepAt =
		options.keepSecretAt !== undefined ? await keepPath(sys, options.keepSecretAt) : null;

	const nodeMajor = Number(sys.nodeVersion.split(".")[0]);
	if (nodeMajor < 22) {
		throw new CliError(
			"requirement",
			"node-too-old",
			`Node ${sys.nodeVersion} is too old: use Node 22 or newer.`,
		);
	}
	const git = await sys.run("git", ["--version"], { cwd: cache, env: sys.env });
	if (git.status !== 0) {
		throw new CliError("requirement", "git-missing", "git is not installed or not on the PATH.");
	}
	const npxVersion = await sys.run(sys.execPath, [npx, "--version"], { cwd: cache, env: sys.env });
	if (npxVersion.status !== 0) {
		throw new CliError(
			"requirement",
			"npx-missing",
			`npm's npx was not found next to this Node (${npx}). Install Node with npm.`,
		);
	}

	// The shared output filter: the API token and Wrangler's sign-in from the start, and below, what
	// this run generates and what ID's apps:add returns. Everything shown passes through it. The
	// account name is shown by design, as in doctor.
	const guard = await outputGuard(sys);
	const { hide } = guard;

	const latest = (await releaseTags(sys, cache, PRODUCTS.id))[0];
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
				...(input === undefined ? {} : { input }),
			});
	const account = await chooseAccount(
		sys,
		(args) => wranglerAt(latestPins)(args),
		latestPins,
		options.account,
	);
	env = { ...sys.env, CLOUDFLARE_ACCOUNT_ID: account.id };
	const accountLabel = `the Cloudflare account ${account.name} (${account.id})`;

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

	// Looks, changing nothing.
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
			throw new CliError(
				"requirement",
				"lookup-failed",
				`Could not list the secrets of ${worker}: ${hide(lastLine(listed.stderr))}`,
			);
		}
		try {
			return new Set(json<{ name: string }[]>(listed.stdout).map(({ name }) => name));
		} catch {
			throw new CliError(
				"requirement",
				"lookup-failed",
				`Could not read the secrets of ${worker}: Wrangler's list was not JSON.`,
			);
		}
	};
	const idSecrets = await listSecrets(idWrangler, idRecord.worker);
	const trackSecrets = await listSecrets(trackWrangler, trackRecord.worker);

	// While BETTER_AUTH_URL and OIDC_PAIRWISE_SECRET are both set, the provider answers with its
	// issuer. Either may be a text variable, which the list of secrets does not show.
	const issuerBefore = await discoveredIssuer(sys, idAddress);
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
	const idUrlSet = issuerBefore !== null || idSecrets.has("BETTER_AUTH_URL");
	const pairwiseSet = issuerBefore !== null || idSecrets.has(PAIRWISE);

	const idNames = {
		worker: idRecord.worker,
		database: idRecord.database,
		databaseId: idRecord.databaseId,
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
	const redirectUri = `${trackAddress}/api/auth/callback/oidc`;
	const logoutUri = `${trackAddress}/api/auth/backchannel-logout/oidc`;

	// One fixed query on ID's own database: the first-party apps registered with Track's redirect URI.
	// The address in it is an origin checked above, so it holds no quote. json_quote matches the
	// whole URI as apps:add stores it, in a JSON list, so a longer URI on the same host does not count.
	const lookup = await idWrangler(
		[
			"d1",
			"execute",
			"DB",
			"--remote",
			"--json",
			"--command",
			`SELECT client_id FROM oauth_client WHERE reference_id IS NULL AND instr(redirect_uris, json_quote('${redirectUri}'))`,
		],
		checkout,
	);
	if (lookup.status !== 0) {
		throw new CliError(
			"requirement",
			"lookup-failed",
			`Could not read the apps registered with ID ${idRecord.worker}: ${hide(lastLine(lookup.stderr))}`,
		);
	}
	let registered: string[];
	try {
		const answer = json<{ results?: { client_id?: unknown }[] }[]>(lookup.stdout);
		const rows = answer[0]?.results;
		if (!Array.isArray(rows)) throw new Error("no results");
		registered = rows.map(({ client_id }) => String(client_id));
	} catch {
		throw new CliError(
			"requirement",
			"lookup-failed",
			`Could not read the apps registered with ID ${idRecord.worker}: Wrangler's answer could not be read.`,
		);
	}

	const connections = await findConnections(sys, account.id, {
		idWorker: idRecord.worker,
		trackWorker: trackRecord.worker,
	});
	const previous = connections[0];
	const buttonsBefore = await providerButtons(sys, trackAddress);
	// Track shows the button only once all three are set, text variables included.
	const trackShowsProvider = (buttonsBefore?.length ?? 0) > 0;
	const trackHas = (name: string) =>
		trackSecrets.has(name) ||
		(trackShowsProvider && (TRACK_OIDC as readonly string[]).includes(name));

	if (registered.length > 1) {
		throw new CliError(
			"requirement",
			"registered-twice",
			`Track's redirect URI ${redirectUri} is registered with ID ${idRecord.worker} more than once (client ids ${registered.join(", ")}). This tool cannot tell which one Track holds the secret of. Remove the ones Track does not use, then run it again. Nothing was changed.`,
		);
	}
	const existingClient = registered[0] ?? null;
	const recovery = (clientId: string) =>
		`ID shows a client secret once and keeps only its hash, so it cannot be read back. If you still have it, set it on Track: npx wrangler@${trackPins.wrangler} secret put OIDC_CLIENT_SECRET --name ${trackRecord.worker} (it asks for the value). If not, remove the registration from ID, in ${checkout}: npx wrangler@${idPins.wrangler} d1 execute DB --remote --command "DELETE FROM oauth_client WHERE client_id = '${clientId}'", then run \`gateweave connect id track\` again.`;
	if (existingClient && !trackHas("OIDC_CLIENT_SECRET")) {
		throw new CliError(
			"requirement",
			"registered-without-secret",
			`Track ${trackRecord.worker} is already registered with ID ${idRecord.worker} (client id ${existingClient}), but Track's OIDC_CLIENT_SECRET is not set. This tool never registers Track a second time. ${recovery(existingClient)} Nothing was changed.`,
		);
	}
	const register = existingClient === null;
	if (register) {
		const held = TRACK_OIDC.filter(trackHas);
		if (held.length > 0) {
			throw new CliError(
				"requirement",
				"track-has-provider",
				`Track ${trackRecord.worker} already has ${held.join(", ")} set, but ID ${idRecord.worker} has no app registered for ${redirectUri}: Track signs in through another provider, or its registration was removed. This tool replaces no secret. To connect it to ID instead, delete those first (npx wrangler@${trackPins.wrangler} secret delete <name> --name ${trackRecord.worker}), then run it again. Nothing was changed.`,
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
	if (previous?.clientId && existingClient && previous.clientId !== existingClient) {
		say(
			`Note: ID's registration for Track has the client id ${existingClient}, not ${previous.clientId} as recorded; it is left as it is.`,
		);
	}

	const trackMcpOn = trackSecrets.has("BETTER_AUTH_URL")
		? true
		: (await mcpIsOn(sys, trackAddress)) === true;
	const clientIdKnown = existingClient;
	interface Planned {
		product: ProductKey;
		worker: string;
		name: string;
		value: string;
		set: boolean;
	}
	const idPlan: Planned[] = [
		{
			product: "id",
			worker: idRecord.worker,
			name: "BETTER_AUTH_URL",
			value: idAddress,
			set: idUrlSet,
		},
		{
			product: "id",
			worker: idRecord.worker,
			name: PAIRWISE,
			value: keepAt
				? `generated here, kept at ${keepAt}, never shown`
				: "generated here and shown once on this terminal, for you to keep",
			set: pairwiseSet,
		},
	];
	const trackPlan: Planned[] = [
		{
			product: "track",
			worker: trackRecord.worker,
			name: "OIDC_CLIENT_SECRET",
			value: "from the registration, never shown",
			set: !register,
		},
		{
			product: "track",
			worker: trackRecord.worker,
			name: "OIDC_CLIENT_ID",
			value: clientIdKnown ?? "from the registration",
			set: !register && trackHas("OIDC_CLIENT_ID"),
		},
		{
			product: "track",
			worker: trackRecord.worker,
			name: "OIDC_ISSUER",
			value: idAddress,
			set: !register && trackHas("OIDC_ISSUER"),
		},
		{
			product: "track",
			worker: trackRecord.worker,
			name: "OIDC_PROVIDER_NAME",
			value: ID_PROVIDER_NAME,
			set: trackSecrets.has("OIDC_PROVIDER_NAME") || (trackShowsProvider && !register),
		},
		{
			product: "track",
			worker: trackRecord.worker,
			name: "BETTER_AUTH_URL",
			value: `${trackAddress} (this also turns MCP on)`,
			set: trackMcpOn,
		},
	];
	const plan = [...idPlan, ...trackPlan];
	const toChange = plan.filter(({ set }) => !set);
	const changing = register || toChange.length > 0;

	// The value a person must keep goes to a file outside the working directory, or to a terminal
	// they are looking at: never into --json, and never into a log that stderr may be.
	if (!pairwiseSet && !keepAt && (options.json || !sys.interactive)) {
		throw new CliError(
			"usage",
			"keep-path-needed",
			`ID's ${PAIRWISE} is not set, and this run would make it: a value you must keep, as losing it gives everyone a new id in every app. ${options.json ? "With --json it is never printed" : "Without a terminal it would land in a log"}, so give a file to keep it in, outside this folder: --keep-secret-at <path>. Nothing was changed.`,
		);
	}

	const warnings: string[] = [];
	if (!idUrlSet) {
		warnings.push(
			`The issuer, ID's BETTER_AUTH_URL (${idAddress}), can never change once any app has signed anyone in: apps compare it, and passkeys are bound to it for good. Choose the address people will always use.`,
		);
	}
	const onWorkersDev = [idAddress, trackAddress].filter((address) =>
		new URL(address).hostname.endsWith(".workers.dev"),
	);
	if (onWorkersDev.length > 0) {
		if (new URL(idAddress).hostname.endsWith(".workers.dev")) {
			warnings.push(
				`The issuer ${idAddress} is a workers.dev address, and it can never change once any app has signed anyone in. To give ID a domain of its own later, every app would have to be connected again. If you mean to have one, add a Custom Domain to ${idRecord.worker} first and run this with --id-url.`,
			);
		}
		warnings.push(
			"Two Workers on workers.dev cannot reach each other unless each has global_fetch_strictly_public in its compatibility_flags: Track's sign-in through ID then fails with Cloudflare's error 1042, and ID's back-channel logout cannot reach Track, so signing out of ID does not end Track's sessions. A Custom Domain on each Worker is the setup that works: https://developers.cloudflare.com/workers/configuration/routing/custom-domains/",
		);
	}

	// The plan.
	const state = (item: Planned) => (item.set ? "already set; left as it is" : "set now");
	say(`Connect Track to ID in ${accountLabel}, so Track signs people in through ID:`);
	say(
		`  ID                   ${idRecord.worker}  at ${idAddress}  (ID ${idRecord.release}${adoptedIssuer ? "; the address is ID's issuer" : ""})`,
	);
	say(
		`  Track                ${trackRecord.worker}  at ${trackAddress}  (Track ${trackRecord.release})`,
	);
	say();
	say(`  On ID (${idRecord.worker}):`);
	for (const item of idPlan)
		say(`    ${item.name.padEnd(22)} ${item.set ? "" : `${item.value}  `}(${state(item)})`);
	say();
	if (register) {
		say("  Register Track with ID, with ID's own apps:add, on ID's database:");
		say(`    app                    ${APP.id} ("${APP.name}")`);
		say(`    redirect URI           ${redirectUri}`);
		say(`    back-channel logout    ${logoutUri}`);
	} else {
		say(
			`  Track is already registered with ID (client id ${existingClient}); nothing is registered.`,
		);
	}
	say();
	say(`  On Track (${trackRecord.worker}):`);
	for (const item of trackPlan)
		say(`    ${item.name.padEnd(22)} ${item.set ? "" : `${item.value}  `}(${state(item)})`);
	say();
	for (const warning of warnings) say(`  Warning: ${warning}`);
	if (warnings.length > 0) say();
	if (keepAt && pairwiseSet)
		say(`  ${PAIRWISE} is already set, so nothing is written to ${keepAt}.`);

	// "checked" is earned again by this run's own checks.
	let steps: ConnectionStep[] = (previous?.steps ?? []).filter((step) => step !== "checked");
	let clientId = existingClient;
	const providerName = trackPlan.find(({ name }) => name === "OIDC_PROVIDER_NAME")?.set
		? (previous?.providerName ?? null)
		: ID_PROVIDER_NAME;
	const save = () =>
		saveConnection(sys, {
			kind: "id-track",
			accountId: account.id,
			idWorker: idRecord.worker,
			trackWorker: trackRecord.worker,
			issuer: idAddress,
			trackAddress,
			providerName,
			clientId,
			steps,
			updatedAt: new Date(sys.now()).toISOString(),
		});
	const addStep = (step: ConnectionStep) => {
		if (!steps.includes(step)) steps = [...steps, step];
	};

	const settings: ConnectSetting[] = plan.map(({ product, worker, name, set }) => ({
		product,
		worker,
		name,
		setNow: !set,
		shown: false,
	}));
	let generatedNow = false;
	let shownOnTerminal = false;
	let keptAt: string | null = null;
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
	const putOrStop = async (
		item: Planned,
		wrangler: ReturnType<typeof wranglerAt>,
		value: string,
	) => {
		const { done, detail } = await put(wrangler, item.worker, item.name, value);
		if (!done) {
			throw new CliError(
				"deploy-failed",
				"secret-put-failed",
				`Could not set ${item.name} on ${item.worker}: ${detail}. Run the command again to finish; what is set stays.`,
			);
		}
		say(`  set ${item.name} on ${item.worker}`);
	};

	if (!changing) {
		say("An earlier run connected these already; nothing will be changed. Checking them.");
	} else {
		await confirm(sys, options.yes, "connect");

		// ID's provider first: nothing can be registered against an issuer that does not answer.
		const idUrl = idPlan[0];
		if (idUrl && !idUrl.set) await putOrStop(idUrl, idWrangler, idAddress);
		if (!pairwiseSet) {
			const value = Buffer.from((sys.random ?? randomBytes)(48)).toString("base64");
			guard.remember(value);
			generatedNow = true;
			if (keepAt) {
				// Written before it is set, so a value that reached ID is never one nobody kept.
				try {
					// New only (wx), and readable by its owner alone where the system has file modes.
					await (sys.writeFile ?? writeFile)(keepAt, `${value}\n`, { flag: "wx", mode: 0o600 });
					if (sys.platform !== "win32") await chmod(keepAt, 0o600);
				} catch (error) {
					throw new CliError(
						"requirement",
						"keep-path-unwritable",
						`Could not write ${keepAt} (${(error as NodeJS.ErrnoException).code ?? "error"}). Nothing was set on ID for ${PAIRWISE}.`,
					);
				}
			}
			let { done, detail } = await put(idWrangler, idRecord.worker, PAIRWISE, value);
			// A failure can come after Cloudflare took the value. Then it is the one to keep.
			if (!done) done = (await listSecrets(idWrangler, idRecord.worker)).has(PAIRWISE);
			if (!done) {
				if (keepAt) await rm(keepAt, { force: true });
				detail = detail || "Wrangler failed";
				throw new CliError(
					"deploy-failed",
					"secret-put-failed",
					`Could not set ${PAIRWISE} on ${idRecord.worker}: ${detail}. ${keepAt ? `${keepAt} was removed again, as it held a value that was never set. ` : ""}Run the command again.`,
				);
			}
			say(`  set ${PAIRWISE} on ${idRecord.worker}`);
			if (keepAt) {
				keptAt = keepAt;
				say(
					`  Keep ${keepAt}: it holds ${PAIRWISE}, the one value of this connection you must keep. Move it into your password manager. Losing or changing it gives everyone a new id in every app, and Cloudflare cannot show it again.`,
				);
			} else {
				shownOnTerminal = true;
				say();
				say(
					`  Keep this value now, in your password manager. It is ${PAIRWISE}, shown this once and never again: Cloudflare cannot show it back, and losing or changing it gives everyone a new id in every app.`,
				);
				say();
				say(`      ${value}`);
				say();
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
				`ID's settings are set, but ${idAddress}/.well-known/openid-configuration does not answer, so Track was not registered. Wait a minute and run the command again.`,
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
					streamFilter: guard.stream(),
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
			// Its output is kept in memory only, never streamed: it holds the client secret. It is the
			// package's own script (`apps:add` is `node scripts/add-app.ts`), started with this Node and
			// no shell, so no value here is parsed as a command.
			const added = await sys.run(
				sys.execPath,
				[
					join("scripts", "add-app.ts"),
					"--app",
					APP.id,
					"--name",
					APP.name,
					"--redirect-uri",
					redirectUri,
					"--backchannel-logout-uri",
					logoutUri,
				],
				{ cwd: join(checkout, "apps", "web"), env },
			);
			const captured = `${added.stdout}\n${added.stderr}`;
			for (const match of plain(captured).matchAll(
				/client secret:\s*(\S+)|(gwid_cs_[A-Za-z0-9_-]+)/gi,
			)) {
				const found = match[1] ?? match[2];
				if (found) guard.remember(found);
			}
			const lines = plain(added.stdout)
				.split(/\r?\n/)
				.map((line) => line.trim());
			const ids = lines.flatMap((line) => CLIENT_ID_LINE.exec(line)?.[1] ?? []);
			const secrets = lines.flatMap((line) => CLIENT_SECRET_LINE.exec(line)?.[1] ?? []);
			const holdsSecret = /client secret|gwid_cs_/i.test(captured);
			if (added.status !== 0 && !holdsSecret) {
				throw new CliError(
					"deploy-failed",
					"register-failed",
					`ID's apps:add stopped (exit ${added.status}): ${hide(lastLine(added.stderr)) || "no reason given"}. Run the command again; it first looks whether Track was registered.`,
				);
			}
			if (added.status !== 0 || ids.length !== 1 || secrets.length !== 1) {
				throw new CliError(
					"deploy-failed",
					"register-output-unreadable",
					`ID's apps:add ${added.status === 0 ? "finished" : `stopped (exit ${added.status})`}, but its output was not the two lines this tool reads (\`client id:\` and \`client secret:\`). None of it is shown, as it may hold the secret, and Track was given nothing. If Track was registered, the next run says so and how to recover.`,
				);
			}
			clientId = ids[0] ?? null;
			clientSecret = secrets[0] ?? null;
			addStep("registered");
			await save();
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
			if (item.set) continue;
			if (item.name === "OIDC_CLIENT_SECRET") {
				if (clientSecret === null) throw new Error("no client secret");
				// First, as it lives only in this run's memory until Track has it.
				const { done, detail } = await put(trackWrangler, item.worker, item.name, clientSecret);
				if (!done) {
					throw new CliError(
						"deploy-failed",
						"client-secret-not-set",
						`Track was registered with ID (client id ${clientId}), but OIDC_CLIENT_SECRET could not be set on ${item.worker}: ${detail}. ${recovery(clientId)}`,
					);
				}
				say(`  set ${item.name} on ${item.worker}`);
				continue;
			}
			const value = values[item.name];
			if (value === undefined) throw new Error(`no value for ${item.name}`);
			await putOrStop(item, trackWrangler, value);
		}
		addStep("connected");
		await save();
	}
	if (clientId === null) throw new Error("no client id");
	if (!changing) {
		issuer = issuerBefore ?? idAddress;
		addStep("connected");
	}

	// The checks: ID's provider from outside, Track's button, and what doctor says of both.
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
	const wantedButton = providerName;
	const buttons = await waitFor(
		sys,
		120_000,
		() => providerButtons(sys, trackAddress),
		(found) => (found ? (wantedButton ? found.includes(wantedButton) : found.length > 0) : false),
	);
	const buttonOk = buttons
		? wantedButton
			? buttons.includes(wantedButton)
			: buttons.length > 0
		: false;
	checks.push({
		name: `Track's sign-in page shows "Continue with ${wantedButton ?? "…"}"`,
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
	checks.push(
		...doctorSays(
			"id",
			await idProviderFindings(
				sys,
				await listSecrets(idWrangler, idRecord.worker),
				idAddress,
				connectedNow,
			),
		),
		...doctorSays(
			"track",
			await trackSignInFindings(
				sys,
				await listSecrets(trackWrangler, trackRecord.worker),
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
			`Track and ID are connected, but ${failed.map(({ name, detail }) => `${name} (${detail})`).join("; ")}. Run \`gateweave doctor track\` and \`gateweave doctor id\` for more.`,
		);
	}
	addStep("checked");
	await save();

	return {
		ok: true,
		account: { id: account.id, name: account.name },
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
