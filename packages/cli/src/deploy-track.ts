import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type CheckResult, checkFromOutside } from "./checks.ts";
import { CliError } from "./errors.ts";
import { cacheDir, npxCli } from "./paths.ts";
import { findRecord, type Step, saveRecord } from "./record.ts";
import { chooseRelease, type Pins, readPins, TRACK_REPOSITORY } from "./release.ts";
import type { RunOptions, RunResult, System } from "./system.ts";
import { nameTrack, type TrackNames } from "./wrangler-config.ts";

export interface DeployTrackOptions {
	name: string;
	release?: string;
	account?: string;
	attachments: boolean;
	yes: boolean;
	/** Whether the account's name may appear in the output. */
	accountName: boolean;
}

export interface DeployTrackResult {
	ok: true;
	product: "track";
	release: string;
	account: { id: string; name?: string };
	address: string;
	worker: string;
	database: { name: string; id: string | null };
	bucket: string | null;
	durableObjects: string[];
	secrets: { name: string; set: true; shown: false }[];
	/** False when an earlier run had already deployed it and this one only checked it. */
	deployedNow: boolean;
	checks: CheckResult[];
	next: string;
}

export interface Account {
	id: string;
	name: string;
}

/** Parses the JSON a command printed, skipping anything before it. */
export function json<T>(text: string): T {
	const start = text.search(/[[{]/);
	if (start < 0) throw new Error("no JSON in the output");
	return JSON.parse(text.slice(start)) as T;
}

function addStep(steps: Step[], step: Step): Step[] {
	return steps.includes(step) ? steps : [...steps, step];
}

export async function deployTrack(
	sys: System,
	options: DeployTrackOptions,
): Promise<DeployTrackResult> {
	const say = (line = "") => sys.err(`${line}\n`);
	const npx = npxCli(sys);
	const cache = cacheDir(sys);
	// Helper commands run in the cache, never in the working directory, so a Wrangler
	// configuration that happens to be there cannot choose the account or the names.
	await mkdir(cache, { recursive: true });

	// Preflight. Everything up to the yes only reads.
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

	let release = await chooseRelease(sys, cache, options.release);
	let pins = await readPins(sys, release);
	if (nodeMajor < pins.nodeMajor) {
		throw new CliError(
			"requirement",
			"node-too-old",
			`Track ${release} needs Node ${pins.nodeMajor} or newer; this is Node ${sys.nodeVersion}.`,
		);
	}

	let env: Record<string, string | undefined> = sys.env;
	// Wrangler's output is parsed as it is: a name taken out of it first could change what a
	// lookup says. Only text that is printed or reported goes through `hide`.
	const wrangler = (args: string[]): Promise<RunResult> =>
		sys.run(sys.execPath, [npx, "--yes", `wrangler@${pins.wrangler}`, ...args], {
			cwd: cache,
			env,
		});

	const showAccountName = options.accountName;
	const reachable: { accounts: Account[] } = { accounts: [] };
	const hide = (text: string): string =>
		showAccountName
			? text
			: hideAccountNames(
					text,
					reachable.accounts.map(({ name }) => name),
				);
	const account = await chooseAccount(
		sys,
		wrangler,
		pins,
		options.account,
		showAccountName,
		reachable,
	);
	const accountNames = reachable.accounts.map(({ name }) => name);
	// Streamed output is redacted for the person as it arrives. The returned output stays raw for
	// parsing creation evidence; this command never prints it itself.
	const runStream = (command: string, args: string[], runOptions: RunOptions) =>
		sys.run(command, args, {
			...runOptions,
			stream: true,
			streamFilter: showAccountName ? undefined : accountNameStreamFilter(accountNames),
		});
	const accountLabel = showAccountName
		? `account ${account.name} (${account.id})`
		: `account ${account.id}`;
	env = { ...sys.env, CLOUDFLARE_ACCOUNT_ID: account.id };

	const names: TrackNames = {
		worker: options.name,
		database: options.name,
		bucket: options.attachments ? `${options.name}-files` : null,
	};
	let record = await findRecord(sys, account.id, names.worker);
	const existing = await lookUp(wrangler, names, { redact: hide });
	if (record?.steps.includes("deployed") && !existing.worker) {
		// The Worker this tool deployed is gone, so its other resources were removed by hand too,
		// and whatever now carries their names was made by someone else.
		say(
			`The record says this tool deployed ${names.worker}, but that Worker no longer exists; the record is ignored.`,
		);
		record = undefined;
	}
	if (record) {
		if (options.release && options.release !== record.release) {
			throw new CliError(
				"usage",
				"release-differs",
				`${names.worker} was deployed by this tool at Track ${record.release}. To move it to another release, run \`gateweave update track\`.`,
			);
		}
		if (record.bucket !== names.bucket) {
			throw new CliError(
				"usage",
				"attachments-differ",
				`${names.worker} was deployed ${record.bucket ? "with" : "without"} attachments. Run the command ${record.bucket ? "without" : "with"} --no-attachments, as the first time.`,
			);
		}
		// A second run finishes the first one's release, not whatever is newest now.
		if (record.release !== release) {
			release = record.release;
			pins = await readPins(sys, release);
		}
	}

	const finishedDeploy = record?.steps.includes("deployed") === true;
	const ours = (field: "worker" | "database" | "bucket", name: string | null) => {
		if (name === null || record?.[field] !== name || record.external) return false;
		// Records written before a deploy reached a resource do not claim it: an interrupted run
		// leaves only an intention, and someone else may have made the resource since.
		if (field === "worker") return record.workerCreated === true || finishedDeploy;
		if (field === "bucket") return record.bucketCreated === true || finishedDeploy;
		return record.databaseId !== null && record.databaseId === existing.databaseId;
	};
	// A database is matched by its id: one deleted by hand and made again under the same name by
	// someone else is not ours.
	const databaseOurs = ours("database", names.database);
	const taken: string[] = [];
	if (existing.worker && !ours("worker", names.worker)) taken.push(`the Worker ${names.worker}`);
	if (existing.databaseId && !databaseOurs) taken.push(`the D1 database ${names.database}`);
	if (existing.bucket && !ours("bucket", names.bucket)) taken.push(`the R2 bucket ${names.bucket}`);
	if (taken.length > 0) {
		throw new CliError(
			"name-taken",
			"name-taken",
			`${taken.join(", ")} already exist${taken.length === 1 ? "s" : ""} in ${accountLabel}, and this tool did not make ${taken.length === 1 ? "it" : "them"}. Nothing was changed. Choose another name with --name.`,
		);
	}

	const deployedBefore = Boolean(record?.steps.includes("deployed") && existing.worker);
	const state = (exists: boolean) => (exists ? "made by an earlier run" : "new");

	// The plan.
	say(`Deploy Track ${release} into the Cloudflare ${accountLabel}:`);
	say(`  Worker               ${names.worker}  (${state(existing.worker)})`);
	say(`  D1 database          ${names.database}  (${state(existing.databaseId !== null)})`);
	say(
		names.bucket
			? `  R2 bucket            ${names.bucket}  (${state(existing.bucket)})`
			: "  R2 bucket            none: attachments off",
	);
	say(`  Durable Objects      ${pins.durableObjects.join(", ")}`);
	say("  Secret               BETTER_AUTH_SECRET  (generated by Track's deploy, never shown)");
	say();

	let steps: Step[] = record?.steps ?? [];
	let address = record?.address ?? null;
	let databaseId = existing.databaseId;
	let workerCreated = record?.workerCreated === true || finishedDeploy;
	let bucketCreated = record?.bucketCreated === true || finishedDeploy;

	const save = () =>
		saveRecord(sys, {
			product: "track",
			accountId: account.id,
			accountName: account.name,
			release,
			worker: names.worker,
			workerCreated,
			database: names.database,
			databaseId,
			bucket: names.bucket,
			bucketCreated,
			address,
			steps,
			updatedAt: new Date(sys.now()).toISOString(),
		});

	if (deployedBefore) {
		say("An earlier run deployed this already; nothing will be created. Checking it.");
	} else {
		await confirm(sys, options.yes);
		// Recorded before anything exists, so a run cut short is recognised as this tool's.
		await save();

		const checkout = join(cache, "track", `${release}-${names.worker}`);
		await fetchRelease(sys, runStream, npx, pins, release, checkout, names);
		steps = addStep(steps, "fetched");
		await save();

		// The first listing was before the person answered and before a long install. Look again
		// immediately before the deploy: a resource that appeared meanwhile is not this run's, and
		// updating it would make Wrangler print the same "Uploaded" line as creating it would.
		const beforeDeploy = await lookUp(wrangler, names, { redact: hide });
		const appeared: string[] = [];
		if (!existing.worker && beforeDeploy.worker) appeared.push(`the Worker ${names.worker}`);
		if (beforeDeploy.databaseId && beforeDeploy.databaseId !== existing.databaseId) {
			appeared.push(`the D1 database ${names.database}`);
		}
		if (names.bucket && !existing.bucket && beforeDeploy.bucket) {
			appeared.push(`the R2 bucket ${names.bucket}`);
		}
		if (appeared.length > 0) {
			throw new CliError(
				"name-taken",
				"name-taken",
				`${appeared.join(", ")} appeared while this run was preparing, and this tool did not make ${appeared.length === 1 ? "it" : "them"}. Nothing was deployed. Choose another name with --name.`,
			);
		}
		const workerWasMissing = !beforeDeploy.worker;
		const databaseWasMissing = !beforeDeploy.databaseId;
		const bucketWasMissing = names.bucket !== null && !beforeDeploy.bucket;

		say(`Running Track's own deploy (pnpm run deploy) in ${checkout}`);
		const deploy = await runStream(
			sys.execPath,
			[npx, "--yes", `pnpm@${pins.pnpm}`, "run", "deploy"],
			{ cwd: checkout, env },
		);
		const output = plain(`${deploy.stdout}\n${deploy.stderr}`);
		const lines = plain(deploy.stdout).split(/\r?\n/);
		// Wrangler announces the name before making the request and prints the binding's success
		// on the next line after it returns. Require both before using a listing to fill in the id.
		const madeDatabase = lines.some(
			(line, index) =>
				line === `🌀 Creating new D1 Database "${names.database}"...` &&
				lines[index + 1] === "✨ DB provisioned 🎉",
		);
		const madeBucket =
			names.bucket !== null &&
			lines.includes(`Created the R2 bucket ${names.bucket} for attached files.`);
		if (deploy.status !== 0) {
			// A failed deploy can stop after creating only some resources. Only output that names a
			// newly created resource is evidence: "Uploaded" is printed for an update too, and a Worker
			// has no creation line to distinguish it from one another actor made during the attempt.
			await lookUp(wrangler, names, { r2Unknown: true, redact: hide }).then(
				(found) => {
					if (databaseWasMissing && madeDatabase) databaseId = found.databaseId;
					bucketCreated ||= bucketWasMissing && madeBucket && found.bucket;
				},
				() => undefined,
			);
			await save();
			throw new CliError(
				"deploy-failed",
				"deploy-failed",
				`Track's deploy stopped (exit ${deploy.status}); its output is above. Rerun the command to reuse resources with verified ownership. If the name is taken, choose another with --name.`,
			);
		}
		address = workersDevAddress(output, names.worker) ?? address;
		// A successful deploy is creation evidence only for what was missing immediately before it.
		// In particular, a brief R2 listing failure afterwards cannot take away proof already made.
		const found = await lookUp(wrangler, names, { r2Unknown: true, redact: hide });
		if (databaseWasMissing && madeDatabase) databaseId = found.databaseId;
		workerCreated ||= workerWasMissing && found.worker;
		bucketCreated ||= bucketWasMissing && (madeBucket || found.bucket);
		steps = addStep(steps, "deployed");
		await save();
	}

	if (!address) {
		throw new CliError(
			"checks-failed",
			"address-unknown",
			`Track is deployed, but its workers.dev address was not found in Wrangler's output, so it was not checked. Turn on workers.dev for ${names.worker} in the dashboard and run the command again.`,
		);
	}

	say(`Checking ${address} from outside (up to two minutes while it comes up)`);
	const checks = await checkFromOutside(sys, address);
	for (const check of checks)
		say(`  ${check.ok ? "ok  " : "FAIL"}  ${check.name}: ${check.detail}`);
	const failed = checks.filter(({ ok }) => !ok);
	if (failed.length > 0) {
		throw new CliError(
			"checks-failed",
			"checks-failed",
			`Track is deployed at ${address}, but ${failed.map(({ name, detail }) => `${name} (${detail})`).join("; ")}.`,
		);
	}
	steps = addStep(steps, "checked");
	await save();

	return {
		ok: true,
		product: "track",
		release,
		account: showAccountName ? account : { id: account.id },
		address,
		worker: names.worker,
		database: { name: names.database, id: databaseId },
		bucket: names.bucket,
		durableObjects: pins.durableObjects,
		secrets: [{ name: "BETTER_AUTH_SECRET", set: true, shown: false }],
		deployedNow: !deployedBefore,
		checks,
		next:
			`Open ${address} now and create the first account: it owns this server. ` +
			`MCP stays off until BETTER_AUTH_URL is set to the address: ` +
			`npx wrangler@${pins.wrangler} secret put BETTER_AUTH_URL --name ${names.worker}`,
	};
}

/**
 * The Worker's workers.dev address in Wrangler's output. It must be a whole URL: the host ends at
 * `.workers.dev`, so `https://<worker>.<sub>.workers.dev.example.org` is another site's address.
 */
export function workersDevAddress(output: string, worker: string): string | null {
	const escaped = worker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// Both ends are anchored: the URL starts the text or follows a space, a quote, `(` or `<`, so one
	// inside another URL's path is not the Worker's address.
	const pattern = new RegExp(
		`(?<=^|[\\s"'(<])https://${escaped}\\.[a-z0-9-]+\\.workers\\.dev(?=$|[/\\s"'])`,
	);
	return pattern.exec(plain(output))?.[0] ?? null;
}

export async function chooseAccount(
	sys: System,
	wrangler: (args: string[]) => Promise<RunResult>,
	pins: Pins,
	wanted: string | undefined,
	showNames = true,
	reachable?: { accounts: Account[] },
): Promise<Account> {
	const whoami = await wrangler(["whoami", "--json"]);
	let accounts: Account[] = [];
	try {
		const user = json<{ loggedIn?: boolean; accounts?: Account[] }>(whoami.stdout);
		if (whoami.status === 0 && user.loggedIn) accounts = user.accounts ?? [];
		else throw new Error("signed out");
		if (reachable) reachable.accounts = accounts.map(pick);
	} catch {
		throw new CliError(
			"requirement",
			"not-signed-in",
			`Wrangler is not signed in to Cloudflare. Run \`npx wrangler@${pins.wrangler} login\`, or set CLOUDFLARE_API_TOKEN.`,
		);
	}
	const list = accounts
		.map(({ id, name }) => (showNames ? `  ${name}  ${id}` : `  ${id}`))
		.join("\n");
	const id = wanted ?? sys.env.CLOUDFLARE_ACCOUNT_ID;
	if (id) {
		const account = accounts.find((candidate) => candidate.id === id);
		if (!account) {
			// What was typed may be an account name, which --no-account-name keeps out of the output.
			const given = wanted === undefined ? "CLOUDFLARE_ACCOUNT_ID" : "--account";
			throw new CliError(
				"account",
				"account-not-found",
				showNames
					? `The account ${id} is not one this sign-in reaches. It reaches:\n${list}`
					: `No account this sign-in reaches matches the given ${given}. It reaches:\n${list}`,
			);
		}
		return pick(account);
	}
	const [only, ...more] = accounts;
	if (!only) throw new CliError("account", "no-account", "This sign-in reaches no account.");
	if (more.length > 0) {
		throw new CliError(
			"account",
			"account-ambiguous",
			`This sign-in reaches several accounts; choose one with --account <id> or CLOUDFLARE_ACCOUNT_ID:\n${list}`,
		);
	}
	return pick(only);
}

/**
 * Wrangler's account record carries settings and often an owner's email address as the name's
 * neighbour; people paste our output into issues, so only the id and the name travel on.
 */
function pick({ id, name }: Account): Account {
	return { id, name };
}

/**
 * Replaces every email address and every known account name in output a person will see. Wrangler
 * repeats an account's name, or only the email part of it, in its errors, so removing emails cannot
 * wait for a name to match.
 */
export function hideAccountNames(text: string, names: readonly string[]): string {
	const ansi = String.fromCharCode(27);
	const colour = `(?:${ansi}\\[[0-9;]*m)*`;
	const longestFirst = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
	const replaceNames = (from: string, which: string[]) =>
		which.reduce((hidden, name) => hidden.split(name).join("[account name]"), from);
	// The order matters. The OAuth diagnostic's address goes first, so an account named `email`
	// cannot rewrite the words the filter looks for. A name that holds an address goes before the
	// address filter, so the filter does not cut it in two. A name without one goes last, so it cannot
	// cut an address (a name such as `example`) into a piece the filter no longer recognises.
	const withoutOAuth = text.replace(
		new RegExp(`(associated with the email\\s+)${colour}[^\\s${ansi}]+@[^\\s${ansi}]+`, "gi"),
		"$1[email]",
	);
	const withoutEmails = replaceNames(
		withoutOAuth,
		longestFirst.filter((name) => name.includes("@")),
	).replace(
		new RegExp(`${colour}[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}`, "g"),
		"[email]",
	);
	return replaceNames(
		withoutEmails,
		longestFirst.filter((name) => !name.includes("@")),
	);
}

/** Waits for complete diagnostic lines, including names and addresses split across chunks. */
export function accountNameStreamFilter(names: readonly string[]) {
	const longest = Math.max(0, ...names.map((name) => name.length - 1));
	const pending = { stdout: "", stderr: "" };
	const prefixLength = (text: string) => {
		for (let length = Math.min(longest, text.length); length > 0; length--) {
			const tail = text.slice(-length);
			if (names.some((name) => name.startsWith(tail))) return length;
		}
		return 0;
	};
	return (stream: "stdout" | "stderr", chunk: string, flush = false): string => {
		const text = pending[stream] + chunk;
		if (flush) {
			pending[stream] = "";
			return hideAccountNames(text, names);
		}
		const complete = text.slice(0, text.lastIndexOf("\n") + 1);
		const cut = complete.length - prefixLength(complete);
		pending[stream] = text.slice(cut);
		return hideAccountNames(text.slice(0, cut), names);
	};
}

/** Wrangler's output without colour codes, so a forced colour cannot hide a name from a match. */
export function plain(text: string): string {
	return stripVTControlCharacters(text);
}

/**
 * The accounts's D1 databases from `wrangler d1 list --json`, or null when the text is not a list of
 * objects. The caller says "could not be read" and nothing more: JSON.parse quotes a piece of the
 * text in its message, and that piece may hold an account name or an email address.
 */
export function readDatabases(stdout: string): { name: string; uuid: string }[] | null {
	try {
		const listed: unknown = json(stdout);
		const objects =
			Array.isArray(listed) &&
			listed.every((entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry));
		return objects ? (listed as { name: string; uuid: string }[]) : null;
	} catch {
		return null;
	}
}

/** Whether each planned name is in use in the account. Only lists; changes nothing. */
export async function lookUp(
	wrangler: (args: string[]) => Promise<RunResult>,
	names: TrackNames,
	{
		r2Unknown = false,
		redact = (text) => text,
	}: { r2Unknown?: boolean; redact?: (text: string) => string } = {},
): Promise<{
	worker: boolean;
	databaseId: string | null;
	bucket: boolean;
	bucketUnknown: boolean;
}> {
	const secrets = await wrangler(["secret", "list", "--name", names.worker, "--format", "json"]);
	const worker = secrets.status === 0;
	if (!worker && !/Worker ".+" not found/.test(plain(secrets.stderr + secrets.stdout))) {
		throw new CliError(
			"requirement",
			"lookup-failed",
			`Could not tell whether the Worker ${names.worker} exists: ${redact(secrets.stderr.trim())}`,
		);
	}

	const d1 = await wrangler(["d1", "list", "--json"]);
	if (d1.status !== 0) {
		throw new CliError(
			"requirement",
			"lookup-failed",
			`Could not list the account's D1 databases: ${redact(d1.stderr.trim())}`,
		);
	}
	const databases = readDatabases(d1.stdout);
	if (!databases) {
		throw new CliError(
			"requirement",
			"lookup-failed",
			"Could not list the account's D1 databases: Wrangler's listing could not be read.",
		);
	}
	const databaseId = databases.find(({ name }) => name === names.database)?.uuid ?? null;

	let bucket = false;
	if (names.bucket) {
		const r2 = await wrangler(["r2", "bucket", "list"]);
		const output = plain(r2.stderr + r2.stdout);
		if (r2.status !== 0 && /enable R2|\[code: 10042\]/.test(output)) {
			throw new CliError(
				"r2-off",
				"r2-off",
				"R2 is off in this Cloudflare account, and Track keeps attached files there. Either turn it on once in the dashboard (R2 Object Storage) and run the command again, or run it with --no-attachments to deploy Track without attachments.",
			);
		}
		if (r2.status !== 0) {
			if (!r2Unknown) {
				throw new CliError(
					"requirement",
					"lookup-failed",
					`Could not list the account's R2 buckets, so the name ${names.bucket} could not be checked: ${redact(r2.stderr.trim())}`,
				);
			}
			return { worker, databaseId, bucket: false, bucketUnknown: true };
		}
		// There is no JSON form of this list, and Wrangler colours its labels when colour is forced.
		const listed = [...plain(r2.stdout).matchAll(/^name:\s+(\S+)\s*$/gm)].map((match) => match[1]);
		bucket = listed.includes(names.bucket);
	}
	return { worker, databaseId, bucket, bucketUnknown: false };
}

const CONFIRMATION = {
	create: { question: "Create these? [y/N] ", nothing: "Nothing was created" },
	update: { question: "Update it? [y/N] ", nothing: "Nothing was changed" },
} as const;

/** Asks for the yes the plan above waits for; `operation` words the question and the refusal. */
export async function confirm(
	sys: System,
	yes: boolean,
	operation: keyof typeof CONFIRMATION = "create",
): Promise<void> {
	if (yes) return;
	const words = CONFIRMATION[operation];
	if (!sys.interactive) {
		throw new CliError(
			"not-confirmed",
			"no-terminal",
			`${words.nothing}: there is no terminal to answer on. Read the plan above and run the command again with --yes.`,
		);
	}
	if (!(await sys.confirm(words.question))) {
		throw new CliError("not-confirmed", "declined", `${words.nothing}.`);
	}
}

/**
 * A shallow clone of the release into the cache, its dependencies as locked, and the chosen names
 * in its `wrangler.jsonc`. Nothing else in the product changes.
 */
export async function fetchRelease(
	sys: System,
	runStream: (command: string, args: string[], options: RunOptions) => Promise<RunResult>,
	npx: string,
	pins: Pins,
	release: string,
	checkout: string,
	names: TrackNames,
): Promise<void> {
	const cache = join(checkout, "..");
	await mkdir(cache, { recursive: true });
	// A checkout left by a run cut short may be half written; start it again.
	await rm(checkout, { recursive: true, force: true });
	sys.err(`Fetching Track ${release} into ${checkout}\n`);
	const clone = await runStream(
		"git",
		[
			"-c",
			"advice.detachedHead=false",
			"clone",
			"--depth",
			"1",
			"--branch",
			release,
			TRACK_REPOSITORY,
			checkout,
		],
		{ cwd: cache, env: sys.env },
	);
	if (clone.status !== 0) {
		throw new CliError("deploy-failed", "fetch-failed", `Could not clone Track ${release}.`);
	}
	const install = await runStream(
		sys.execPath,
		[npx, "--yes", `pnpm@${pins.pnpm}`, "install", "--frozen-lockfile"],
		{ cwd: checkout, env: sys.env },
	);
	if (install.status !== 0) {
		throw new CliError(
			"deploy-failed",
			"install-failed",
			`Installing Track ${release}'s dependencies failed; pnpm's output is above.`,
		);
	}
	const config = join(checkout, "wrangler.jsonc");
	await writeFile(config, nameTrack(await readFile(config, "utf8"), names));
}
