import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	checkFromOutside,
	checkIdsFor,
	discoveredIssuer,
	mcpIsOn,
	pagePolicyIssuers,
	providerButtons,
} from "./checks.ts";
import {
	type Account,
	chooseAccount,
	json,
	outputGuard,
	plain,
	readDatabases,
} from "./deploy-track.ts";
import { CliError } from "./errors.ts";
import { cacheDir, npxCli } from "./paths.ts";
import { PRODUCTS, type ProductDescription } from "./products.ts";
import {
	type ConnectionRecord,
	type DeploymentRecord,
	findConnections,
	findRecord,
} from "./record.ts";
import { callbackUri, readClientIds, trackRegistrationSql } from "./registration.ts";
import { compareTags, type Pins, readPins, releaseTags } from "./release.ts";
import { PROCESS_TIMEOUTS, type RunResult, type System } from "./system.ts";
import { nameProduct, type ProductNames } from "./wrangler-config.ts";

export type Status = "ok" | "warn" | "fail";

export interface Finding {
	/** Stable, for scripts: it does not change with the wording. */
	id: string;
	status: Status;
	/** One sentence. */
	message: string;
	/** A command or a link, or null when there is nothing to do. */
	fix: string | null;
}

export interface DoctorTrackOptions {
	name: string;
	account?: string;
	/** The address to look at from outside; the record's, when there is one. */
	url?: string;
}

export interface DoctorTrackResult {
	account: Account;
	/** Whether this tool deployed it and still has the record. */
	recorded: boolean;
	findings: Finding[];
}

const selfHosting = (product: ProductDescription) =>
	`${product.repository.replace(/\.git$/, "")}/blob/main/docs/self-hosting.md`;
const signUpDocs = (product: ProductDescription) => `${selfHosting(product)}#who-may-sign-up`;

/**
 * The one query doctor runs against the deployment's own database. It reads two facts the sign-up
 * pages do not show from outside, and whether Wrangler's migrations table exists: `d1 migrations
 * list` creates that table when it is missing, so doctor asks first and only lists when it is
 * there. The query is the same on every run: nothing a person typed goes into it.
 */
export const SIGN_UP_QUERY =
	"SELECT (SELECT sign_up FROM deployment WHERE id = 1) AS sign_up, EXISTS (SELECT 1 FROM user WHERE email NOT LIKE '%@agents.invalid') AS has_accounts, EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations') AS has_migrations_table";

interface DatabaseRow {
	sign_up: string | null;
	has_accounts: number;
	has_migrations_table: number;
}

/** What the fixed query found, or why it could not be asked. */
type DatabaseRead = { row: DatabaseRow } | { error: string };

/** What Track's login page says while its owner has closed sign-up. */
const CLOSED_SIGN_UP = /takes new accounts by invitation/i;

function secretFix(
	pins: Pins,
	worker: string,
	secret: string,
	product: ProductDescription,
): string {
	const put = `npx wrangler@${pins.wrangler} secret put ${secret} --name ${worker}`;
	return secret === "BETTER_AUTH_SECRET"
		? `${put} (a long random value, for example from \`openssl rand -base64 32\`; setting a new one signs everyone out), or see ${selfHosting(product)}`
		: `${put}, or see ${selfHosting(product)}`;
}

/**
 * Looks at a Track deployment and says what is wrong with it. Everything it runs reads: Wrangler's
 * `whoami`, `secret list`, `d1 list`, `d1 migrations list` and the one fixed `d1 execute` above,
 * plus plain requests to the address. It writes only the cache, to have the release's migrations.
 */
export async function doctorTrack(
	sys: System,
	options: DoctorTrackOptions,
): Promise<DoctorTrackResult> {
	return doctorProduct(sys, PRODUCTS.track, options);
}

export async function doctorId(
	sys: System,
	options: DoctorTrackOptions,
): Promise<DoctorTrackResult> {
	return doctorProduct(sys, PRODUCTS.id, options);
}

export async function doctorProduct(
	sys: System,
	product: ProductDescription,
	options: DoctorTrackOptions,
): Promise<DoctorTrackResult> {
	const npx = npxCli(sys);
	const cache = cacheDir(sys);
	await mkdir(cache, { recursive: true });

	// Without a release there is no Wrangler version to run, so nothing can be looked at.
	const tags = await releaseTags(sys, cache, product);
	const latest = tags[0];
	if (!latest) {
		throw new CliError(
			"requirement",
			"release-not-found",
			`${product.label} has no release tag yet.`,
		);
	}
	const latestPins = await readPins(sys, latest, product);

	let env: Record<string, string | undefined> = sys.env;
	const wrangler = (pins: Pins, args: string[], cwd = cache): Promise<RunResult> =>
		sys.run(sys.execPath, [npx, "--yes", `wrangler@${pins.wrangler}`, ...args], {
			cwd,
			env,
			...PROCESS_TIMEOUTS.listing,
		});

	const account = await chooseAccount(
		sys,
		(args) => wrangler(latestPins, args),
		latestPins,
		options.account,
	);
	env = { ...sys.env, CLOUDFLARE_ACCOUNT_ID: account.id };
	// The account name is shown by design; Wrangler's own words are not shown with a secret or an
	// email address in them.
	const { hide } = await outputGuard(sys);

	const record = await findRecord(sys, account.id, options.name, product.key);
	const worker = record?.worker ?? options.name;
	const findings: Finding[] = [];
	const finish = (): DoctorTrackResult => ({ account, recorded: record !== undefined, findings });

	// The Worker, through its list of secrets, which is also the list this tool checks.
	const listed = await wrangler(latestPins, [
		"secret",
		"list",
		"--name",
		worker,
		"--format",
		"json",
	]);
	if (listed.status !== 0) {
		if (!/Worker ".+" not found/.test(plain(listed.stderr + listed.stdout))) {
			throw new CliError(
				"requirement",
				"lookup-failed",
				`Could not tell whether the Worker ${worker} exists: ${hide(listed.stderr.trim())}`,
			);
		}
		findings.push({
			id: "worker",
			status: "fail",
			message: `There is no Worker ${worker} in the Cloudflare account ${account.name} (${account.id}).`,
			fix: `Check --name and --account, or deploy it: gateweave deploy ${product.key} --name ${worker}`,
		});
		return finish();
	}
	findings.push({
		id: "worker",
		status: "ok",
		message: `The Worker ${worker} exists in the Cloudflare account ${account.name} (${account.id}).`,
		fix: null,
	});
	let secrets: Set<string>;
	try {
		secrets = new Set(json<{ name: string }[]>(listed.stdout).map(({ name }) => name));
	} catch {
		throw new CliError(
			"requirement",
			"lookup-failed",
			`Could not read the secrets of ${worker}: Wrangler's list was not JSON.`,
		);
	}

	// The release this deployment runs, when known: the record's. Otherwise the newest stands in
	// for what to read the required secrets and the migrations from.
	const release = record?.release ?? latest;
	const pins = release === latest ? latestPins : await readPins(sys, release, product);

	for (const secret of pins.requiredSecrets) {
		const set = secrets.has(secret);
		findings.push({
			id: `secret-${secret.toLowerCase().replaceAll("_", "-")}`,
			status: set ? "ok" : "fail",
			message: set
				? `The secret ${secret} is set.`
				: `The secret ${secret} is not set on ${worker}, which ${product.label} ${release} requires.`,
			fix: set ? null : secretFix(pins, worker, secret, product),
		});
	}

	findings.push(releaseFinding(record, latest, product));

	const names = {
		worker,
		database: record?.database ?? options.name,
		bucket: record?.bucket ?? null,
		queue: record?.queue ?? (product.queue ? `${worker}${product.queue.suffix}` : null),
	};
	const address = options.url ?? record?.address ?? null;
	const connections = await findConnections(
		sys,
		account.id,
		product.key === "track" ? { trackWorker: worker } : { idWorker: worker },
	);
	let registrations: Registrations = new Map();

	const database = await databaseId(wrangler, latestPins, names.database, hide);
	if (database === null) {
		findings.push({
			id: "migrations",
			status: record ? "fail" : "warn",
			message: `There is no D1 database named ${names.database} in the account, so its migrations and sign-up could not be read.`,
			fix: record
				? `Run gateweave deploy ${product.key} --name ${worker} again to finish the deployment, or see ${selfHosting(product)}`
				: `Name the Worker and its D1 database alike, or see ${selfHosting(product)}`,
		});
	} else {
		const checkout = await ensureCheckout(sys, release, names, product);
		const read = await readDatabase(wrangler, pins, checkout, hide);
		findings.push(
			await migrationsFinding(
				wrangler,
				pins,
				checkout,
				release,
				record !== undefined,
				read,
				product,
				hide,
			),
		);
		findings.push(...(await signUpFindings(sys, read, address, product)));
		if (product.key === "id" && checkout) {
			registrations = await readRegistrations(
				(args, cwd) => wrangler(pins, args, cwd),
				checkout,
				connections,
			);
		}
	}

	findings.push(
		product.key === "track"
			? await mcpFinding(sys, pins, worker, secrets, address)
			: { id: "mcp", status: "ok", message: "MCP is not checked for id.", fix: null },
	);
	findings.push(
		...(product.key === "track"
			? await trackSignInFindings(sys, secrets, address, connections)
			: await idProviderFindings(sys, secrets, address, connections, registrations)),
	);
	findings.push(...(await outsideFindings(sys, address, product)));
	return finish();
}

const TRACK_OIDC = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] as const;

/** What ID's database says of each Track a recorded connection names: its client ids, or null. */
export type Registrations = Map<string, string[] | null>;

/** Runs the one registration query for each recorded connection, in ID's checkout. */
export async function readRegistrations(
	run: (args: string[], cwd: string) => Promise<RunResult>,
	checkout: string,
	connections: readonly ConnectionRecord[],
): Promise<Registrations> {
	const found: Registrations = new Map();
	for (const connection of connections) {
		const sql = trackRegistrationSql(callbackUri(connection.trackAddress));
		const answer = await run(
			["d1", "execute", "DB", "--remote", "--json", "--command", sql],
			checkout,
		);
		found.set(connection.trackWorker, answer.status === 0 ? readClientIds(answer.stdout) : null);
	}
	return found;
}

const worst = (statuses: Status[]): Status =>
	statuses.includes("fail") ? "fail" : statuses.includes("warn") ? "warn" : "ok";

/**
 * Whether Track signs people in through an OpenID Connect provider. Said only when Track has one of
 * its settings or `gateweave connect id track` connected it, so a Track without one is not told off.
 * For a recorded connection it looks at the address the connection was made on, and says what it
 * can see from outside (the button by its exact name, the issuer in the page's policy) and what it
 * cannot: the client id Track holds is a secret.
 */
export async function trackSignInFindings(
	sys: System,
	secrets: Set<string>,
	address: string | null,
	connections: readonly ConnectionRecord[],
): Promise<Finding[]> {
	const connection = connections.find(({ steps }) => steps.includes("connected"));
	const set = TRACK_OIDC.filter((name) => secrets.has(name));
	if (set.length === 0 && !connection) return [];
	const at = connection?.trackAddress ?? address;
	const fix = `Run gateweave connect id track, or see ${selfHosting(PRODUCTS.track)}`;
	const finding = (status: Status, message: string, fixWith: string | null = fix): Finding[] => [
		{ id: "sign-in-provider", status, message, fix: status === "ok" ? null : fixWith },
	];
	const signIn = connection
		? `Sign-in through ID ${connection.idWorker} (${connection.issuer})`
		: "Sign-in through an OpenID Connect provider";
	// A setting may be a text variable, which the list of secrets does not show; the page does.
	const buttons = at ? await providerButtons(sys, at) : null;
	const wanted = connection ? connection.providerName : null;
	const shown =
		buttons !== null &&
		(connection ? wanted !== null && buttons.includes(wanted) : buttons.length > 0);
	const missing = TRACK_OIDC.filter((name) => !secrets.has(name));
	if (missing.length > 0 && !shown) {
		return finding(
			"fail",
			`${signIn} is set up only in part: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set, so the sign-in page has no button for it.`,
		);
	}
	if (!at) {
		return connection
			? finding(
					"warn",
					`${signIn}: its settings are set, but the address is unknown, so nothing was seen from outside.`,
					"Run again with --url https://<host>",
				)
			: finding(
					"ok",
					`${signIn} is set up (OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are set).`,
				);
	}
	if (buttons === null) {
		return finding(
			"warn",
			`${signIn}: its settings are set, but the sign-in page did not answer, so its button was not seen.`,
			`Open ${at}/login; if the Worker was just changed, wait a minute and run again.`,
		);
	}
	if (connection && wanted === null) {
		return finding(
			"warn",
			`${signIn}: which button on the sign-in page is ID's cannot be told, as the provider's name is not on record.`,
			"Run gateweave connect id track, which says how to give Track a name it can check.",
		);
	}
	if (!shown) {
		return finding(
			"fail",
			`${signIn}: the settings are set, but the sign-in page shows no "Continue with ${wanted ?? "…"}" button.`,
		);
	}
	if (!connection) {
		return finding("ok", `${signIn} is set up, and the sign-in page shows its button.`);
	}
	// Track names the issuer in its page's policy, the one place OIDC_ISSUER shows from outside.
	const issuers = await pagePolicyIssuers(sys, at);
	// Only a value this tool's record shows it set is said to come from it.
	const unread =
		connection.clientId && connection.trackSet?.includes("OIDC_CLIENT_ID")
			? `The client id Track holds is a secret, which cannot be read back; this tool gave it ${connection.clientId}, and \`gateweave doctor id\` checks that ID still has that one.`
			: "The client id Track holds is a secret this tool's record does not show it set, so which client Track signs in as cannot be told here.";
	if (issuers === null) {
		return finding(
			"warn",
			`${signIn}: the sign-in page shows "Continue with ${wanted}", but which issuer Track names could not be seen, as the page sent no policy naming one. ${unread}`,
			`Open ${at}/login; Track names its issuer in the page's Content-Security-Policy from v0.29.5.`,
		);
	}
	if (!issuers.includes(connection.issuer)) {
		return finding(
			"fail",
			`${signIn}: the sign-in page shows "Continue with ${wanted}", but Track names ${issuers.length ? `the issuer ${issuers.join(", ")}` : "no issuer"}, not ${connection.issuer}, so its button does not lead to this ID.`,
		);
	}
	return finding(
		"ok",
		`${signIn} is set up: the sign-in page shows "Continue with ${wanted}", and Track names the issuer ${connection.issuer}. ${unread}`,
	);
}

/**
 * Whether ID's OpenID Connect provider is on, and whether ID still has each Track this tool
 * connected, as its database shows. Said only when OIDC_PAIRWISE_SECRET is set or a connection is
 * recorded. It asks the provider at the address a connection was made with: the issuer.
 */
export async function idProviderFindings(
	sys: System,
	secrets: Set<string>,
	address: string | null,
	connections: readonly ConnectionRecord[],
	registrations: Registrations = new Map(),
): Promise<Finding[]> {
	const connected = connections.filter(({ steps }) => steps.includes("connected"));
	if (!secrets.has("OIDC_PAIRWISE_SECRET") && connected.length === 0) return [];
	const at = connected[0]?.issuer ?? address;
	const fix = `Run gateweave connect id track, or see ${selfHosting(PRODUCTS.id)}#turning-on-the-provider`;
	if (!at) {
		return [
			{
				id: "oidc-provider",
				status: "warn",
				message:
					"Whether the OpenID Connect provider is on could not be told: the address is unknown.",
				fix: "Run again with --url https://<name>.<subdomain>.workers.dev",
			},
		];
	}
	const issuer = await discoveredIssuer(sys, at);
	if (issuer === null) {
		const missing = ["BETTER_AUTH_URL", "OIDC_PAIRWISE_SECRET"].filter(
			(name) => !secrets.has(name),
		);
		return [
			{
				id: "oidc-provider",
				status: "fail",
				message: `The OpenID Connect provider is off: ${at}/.well-known/openid-configuration does not answer${missing.length ? `, and ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set` : ""}. No app can sign anyone in.`,
				fix,
			},
		];
	}
	const stale = connected.filter((connection) => connection.issuer !== issuer);
	if (stale.length > 0) {
		return [
			{
				id: "oidc-provider",
				status: "fail",
				message: `The OpenID Connect provider answers with the issuer ${issuer}, but ${stale.map(({ trackWorker, issuer: was }) => `Track ${trackWorker} was connected to ${was}`).join(", ")}. Sign-in from there fails.`,
				fix: `An issuer cannot change once an app has signed anyone in; set ID's BETTER_AUTH_URL back, or see ${selfHosting(PRODUCTS.id)}#turning-on-the-provider`,
			},
		];
	}
	// What ID's own database says of each Track: proof, where the record alone is only a claim.
	const seen = connected.map(({ trackWorker, clientId }): { status: Status; text: string } => {
		const ids = registrations.get(trackWorker);
		if (!ids) {
			return {
				status: "warn",
				text: `whether Track ${trackWorker} is still registered could not be read from ID's database`,
			};
		}
		if (ids.length === 0) {
			return {
				status: "fail",
				text: `Track ${trackWorker} is not registered any more (this tool registered it as client id ${clientId})`,
			};
		}
		if (ids.length > 1) {
			return {
				status: "fail",
				text: `Track ${trackWorker} is registered ${ids.length} times (client ids ${ids.join(", ")})`,
			};
		}
		return ids[0] === clientId
			? { status: "ok", text: `Track ${trackWorker} is registered, as client id ${clientId}` }
			: {
					status: "fail",
					text: `Track ${trackWorker} is registered as client id ${ids[0]}, not ${clientId}, the one this tool gave Track`,
				};
	});
	const status = worst(seen.map((item) => item.status));
	return [
		{
			id: "oidc-provider",
			status,
			message: `The OpenID Connect provider is on, with the issuer ${issuer}.${seen.length ? ` In ID's database: ${seen.map(({ text }) => text).join("; ")}.` : ""}`,
			fix: status === "ok" ? null : fix,
		},
	];
}

function releaseFinding(
	record: DeploymentRecord | undefined,
	latest: string,
	product: ProductDescription,
): Finding {
	if (!record) {
		return {
			id: "release",
			status: "warn",
			message: `The release is unknown: this tool did not deploy it, and a deployment does not say which release it runs. The newest is ${latest}.`,
			fix: `Compare it with the release you deployed from: ${product.repository.replace(/\.git$/, "")}/releases`,
		};
	}
	if (compareTags(record.release, latest) < 0) {
		return {
			id: "release",
			status: "warn",
			message: `${product.label} ${record.release} is older than ${latest}.`,
			fix: `Read what changed at ${product.repository.replace(/\.git$/, "")}/releases and update when it suits you.`,
		};
	}
	return {
		id: "release",
		status: "ok",
		message: `${product.label} ${record.release} is the newest release.`,
		fix: null,
	};
}

export async function databaseId(
	wrangler: (pins: Pins, args: string[]) => Promise<RunResult>,
	pins: Pins,
	name: string,
	hide: (text: string) => string,
): Promise<string | null> {
	const listed = await wrangler(pins, ["d1", "list", "--json"]);
	if (listed.status !== 0) {
		throw new CliError(
			"requirement",
			"lookup-failed",
			`Could not list the account's D1 databases: ${hide(listed.stderr.trim())}`,
		);
	}
	const databases = readDatabases(listed.stdout);
	if (!databases) {
		throw new CliError(
			"requirement",
			"lookup-failed",
			"Could not list the account's D1 databases: Wrangler's listing could not be read.",
		);
	}
	return databases.find((db) => db.name === name)?.uuid ?? null;
}

/**
 * The release's own files in the cache, with the deployment's names in `wrangler.jsonc`, which
 * Wrangler needs to find the migrations and the database. A checkout the deploy made is reused,
 * and its names are written again. Null when it cannot be had.
 */
export async function ensureCheckout(
	sys: System,
	release: string,
	names: ProductNames,
	product: ProductDescription,
): Promise<string | null> {
	const parent = join(cacheDir(sys), product.key);
	const checkout = join(parent, `${release}-${names.worker}`);
	const config = join(checkout, "wrangler.jsonc");
	let present = false;
	try {
		await access(config);
		present = true;
	} catch {
		// Not there yet.
	}
	if (!present) {
		if (!(await cloneRelease(sys, parent, release, checkout, product))) return null;
	}
	// Written again every time: a deploy cut short before it named the checkout leaves Track's own
	// database name in the file, and Wrangler would then read some other deployment's database.
	try {
		await writeFile(config, nameProduct(await readFile(config, "utf8"), product, names));
	} catch {
		return null;
	}
	return checkout;
}

async function cloneRelease(
	sys: System,
	parent: string,
	release: string,
	checkout: string,
	product: ProductDescription,
): Promise<boolean> {
	await mkdir(parent, { recursive: true });
	const clone = await sys.run(
		"git",
		[
			"-c",
			"advice.detachedHead=false",
			"clone",
			"--depth",
			"1",
			"--branch",
			release,
			product.repository,
			checkout,
		],
		{ cwd: parent, env: sys.env, ...PROCESS_TIMEOUTS.clone },
	);
	return clone.status === 0;
}

async function migrationsFinding(
	wrangler: (pins: Pins, args: string[], cwd?: string) => Promise<RunResult>,
	pins: Pins,
	checkout: string | null,
	release: string,
	recorded: boolean,
	read: DatabaseRead,
	product: ProductDescription,
	hide: (text: string) => string,
): Promise<Finding> {
	const unknown = (why: string): Finding => ({
		id: "migrations",
		status: "warn",
		message: `Whether migrations are waiting could not be told: ${why}`,
		fix: `Run npx wrangler@${pins.wrangler} d1 migrations list DB --remote in a checkout of ${product.label} ${release}, or see ${selfHosting(product)}`,
	});
	if (!checkout) return unknown(`${product.label} ${release} could not be fetched.`);
	if ("error" in read) return unknown(`the database could not be read (${read.error}).`);
	if (!read.row.has_migrations_table) {
		// `d1 migrations list` would create the table, which doctor must not do to a database that
		// may not even be Track's.
		return {
			id: "migrations",
			status: "warn",
			message: `The database has no migrations table, so no migration of ${product.label} ${release} has been applied through Wrangler (or it is not Track's database).`,
			fix: `${product.label}'s own deploy applies them: run \`pnpm run deploy\` in a checkout of the release, or see ${selfHosting(product)}`,
		};
	}
	const listed = await wrangler(pins, ["d1", "migrations", "list", "DB", "--remote"], checkout);
	const output = plain(listed.stdout + listed.stderr);
	if (listed.status !== 0) {
		return unknown(hide(output.trim().split("\n").at(-1) ?? "Wrangler failed."));
	}
	if (/No migrations to apply/i.test(output)) {
		return {
			id: "migrations",
			status: "ok",
			message: `Every migration of ${product.label} ${release} is applied.`,
			fix: null,
		};
	}
	if (!/Migrations to be applied/i.test(output))
		return unknown("Wrangler's answer was not understood.");
	const waiting = [...output.matchAll(/\b\d{4}_[\w-]+\.sql\b/g)].map((match) => match[0]);
	const count = waiting.length;
	// Without a record the release is the newest, which a deployment of an older one may lack.
	return {
		id: "migrations",
		status: recorded ? "fail" : "warn",
		message: `${count === 1 ? "One migration is" : `${count} migrations are`} not applied to the database yet (${waiting.join(", ")}).${recorded ? "" : ` That is measured against ${release}, the newest, and is expected if this deployment runs an older one.`}`,
		fix: `${product.label}'s own deploy applies them before new code goes live: run \`pnpm run deploy\` in a checkout of the release, or see ${selfHosting(product)}`,
	};
}

/** The fixed query, once, for the migrations table check and the sign-up facts. */
async function readDatabase(
	wrangler: (pins: Pins, args: string[], cwd?: string) => Promise<RunResult>,
	pins: Pins,
	checkout: string | null,
	hide: (text: string) => string,
): Promise<DatabaseRead> {
	if (!checkout) return { error: "the release's files could not be fetched" };
	const read = await wrangler(
		pins,
		["d1", "execute", "DB", "--remote", "--json", "--command", SIGN_UP_QUERY],
		checkout,
	);
	if (read.status !== 0) {
		return { error: hide(String(plain(read.stderr).trim().split("\n").at(-1))) };
	}
	let answer: unknown;
	try {
		answer = json(read.stdout);
	} catch {
		// JSON.parse quotes a piece of the text in its message; the reader is told only what failed.
		return { error: "Wrangler's answer could not be read" };
	}
	const first: unknown = Array.isArray(answer) ? answer[0] : undefined;
	const row = (first as { results?: DatabaseRow[] } | null | undefined)?.results?.[0];
	return row ? { row } : { error: "the answer had no row" };
}

/** Whether sign-up is open or by invitation, and whether any account exists yet. */
async function signUpFindings(
	sys: System,
	read: DatabaseRead,
	address: string | null,
	product: ProductDescription,
): Promise<Finding[]> {
	const open: Finding = {
		id: "sign-up",
		status: "warn",
		message: "Sign-up is open: anyone who can reach the address can make an account.",
		fix: `To take accounts by invitation only, the owner chooses it under "This server" on their account page: ${signUpDocs(product)}`,
	};
	const invitation: Finding = {
		id: "sign-up",
		status: "ok",
		message: "Sign-up is by invitation.",
		fix: null,
	};

	// The sign-in page says so while sign-up is closed: nothing more to ask then.
	if (address) {
		try {
			const page = await sys.fetch(new URL("/login", address).href);
			if (page.status === 200 && CLOSED_SIGN_UP.test(page.text)) return [invitation];
		} catch {
			// Not reachable from outside: the database is asked instead.
		}
	}

	const unknown = (why: string): Finding[] => [
		{
			id: "sign-up",
			status: "warn",
			message: `Whether sign-up is open could not be told: ${why}`,
			fix: signUpDocs(product),
		},
	];
	if ("error" in read) return unknown(`the database could not be read (${read.error}).`);
	const { row } = read;

	const findings = [row.sign_up === "open" ? open : invitation];
	if (!row.has_accounts) {
		findings.push({
			id: "first-account",
			status: "warn",
			message: "No account exists yet: whoever opens the address first owns this server.",
			fix: "Open the address now and create the first account.",
		});
	}
	return findings;
}

async function mcpFinding(
	sys: System,
	pins: Pins,
	worker: string,
	secrets: Set<string>,
	address: string | null,
): Promise<Finding> {
	const off: Finding = {
		id: "mcp",
		status: "warn",
		message: "BETTER_AUTH_URL is not set, so MCP is off.",
		fix: `npx wrangler@${pins.wrangler} secret put BETTER_AUTH_URL --name ${worker} (the address people use, such as ${address ?? "https://track.example.com"})`,
	};
	if (secrets.has("BETTER_AUTH_URL")) {
		return { id: "mcp", status: "ok", message: "BETTER_AUTH_URL is set, so MCP is on.", fix: null };
	}
	// It may be a text variable, which the secret list does not show: ask the endpoint.
	if (address && (await mcpIsOn(sys, address))) {
		return { id: "mcp", status: "ok", message: "MCP answers: BETTER_AUTH_URL is set.", fix: null };
	}
	return off;
}

/** The checks `gateweave deploy track` ends with, one finding each, tried once. */
async function outsideFindings(
	sys: System,
	address: string | null,
	product: ProductDescription,
): Promise<Finding[]> {
	if (!address) {
		return [
			{
				id: "outside",
				status: "warn",
				message: "The address is unknown, so nothing was checked from outside.",
				fix: "Run again with --url https://<name>.<subdomain>.workers.dev",
			},
		];
	}
	const results = await checkFromOutside(sys, address, 0, product);
	return results.map((result, index) => ({
		id: `outside-${checkIdsFor(product)[index]}`,
		status: result.ok ? "ok" : "fail",
		message: result.ok
			? `From outside, ${result.name}.`
			: `From outside, ${result.name} failed: ${result.detail}.`,
		fix: result.ok
			? null
			: `Open ${address} and see ${selfHosting(product)}; if the Worker was just deployed, wait a minute and run again.`,
	}));
}
