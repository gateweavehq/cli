import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isAgent } from "./agent.ts";
import { type CheckResult, checkFromOutside } from "./checks.ts";
import { CliError } from "./errors.ts";
import { cacheDir, npxCli } from "./paths.ts";
import { PRODUCTS, type ProductDescription, type ProductKey } from "./products.ts";
import { findRecord, type Step, saveRecord } from "./record.ts";
import { chooseRelease, type Pins, readPins } from "./release.ts";
import { PROCESS_TIMEOUTS, type RunOptions, type RunResult, type System } from "./system.ts";
import { nameProduct, type ProductNames } from "./wrangler-config.ts";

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
	product: ProductKey;
	release: string;
	account: { id: string; name?: string };
	address: string;
	worker: string;
	database: { name: string; id: string | null };
	bucket: string | null;
	queue?: string | null;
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
	return deployProduct(sys, PRODUCTS.track, options);
}

export async function deployId(
	sys: System,
	options: DeployTrackOptions,
): Promise<DeployTrackResult> {
	return deployProduct(sys, PRODUCTS.id, options);
}

/** The creations Wrangler's provision output proves, wherever in the deploy output they appeared. */
export function creationsInDeployOutput(
	output: string,
	names: ProductNames,
	product: ProductDescription,
): { database: boolean; bucket: boolean; queue: boolean } {
	const lines = plain(output).split(/\r?\n/);
	// Wrangler announces the name before making the request and prints the binding's success
	// on the next line after it returns. Require both before using a listing to fill in the id.
	const database = lines.some(
		(line, index) =>
			line === `🌀 Creating new D1 Database "${names.database}"...` &&
			lines[index + 1] === "✨ DB provisioned 🎉",
	);
	const bucket =
		names.bucket !== null &&
		lines.includes(`Created the R2 bucket ${names.bucket} for attached files.`);
	const queue =
		names.queue !== null &&
		product.queue !== null &&
		lines.some(
			(line, index) =>
				line === `🌀 Creating new Queue "${names.queue}"...` &&
				lines[index + 1] === `✨ ${product.queue?.binding} provisioned 🎉`,
		);
	return { database, bucket, queue };
}

/** Refuse a deploy whose Wrangler major has no recorded output transcript in the tests. */
export function requireTranscribedWrangler(pins: Pins): void {
	if (!pins.wrangler.startsWith("4.")) {
		throw new CliError(
			"requirement",
			"wrangler-untranscribed",
			`${pins.wrangler ? `Wrangler ${pins.wrangler}` : "This release's Wrangler"} has no recorded deploy-output transcript, so resource ownership could not be proven safely. Update this CLI before deploying that release.`,
		);
	}
}

export async function deployProduct(
	sys: System,
	product: ProductDescription,
	options: DeployTrackOptions,
): Promise<DeployTrackResult> {
	const said: string[] = [];
	const say = (line = "") => {
		said.push(line);
		sys.err(`${line}\n`);
	};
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

	let release = await chooseRelease(sys, cache, options.release, product);
	let pins = await readPins(sys, release, product);
	requireTranscribedWrangler(pins);
	if (nodeMajor < pins.nodeMajor) {
		throw new CliError(
			"requirement",
			"node-too-old",
			`${product.label} ${release} needs Node ${pins.nodeMajor} or newer; this is Node ${sys.nodeVersion}.`,
		);
	}

	const secretValues = await localSecretValues(sys);
	let env: Record<string, string | undefined> = sys.env;
	// Wrangler's output is parsed as it is: a name taken out of it first could change what a
	// lookup says. Only text that is printed or reported goes through `hide`.
	const wrangler = (args: string[]): Promise<RunResult> =>
		sys.run(sys.execPath, [npx, "--yes", `wrangler@${pins.wrangler}`, ...args], {
			cwd: cache,
			env,
			...PROCESS_TIMEOUTS.listing,
		});

	const showAccountName = options.accountName;
	const reachable: { accounts: Account[] } = { accounts: [] };
	// What is printed or reported never holds a secret, and holds an account name only when allowed.
	const hide = (text: string): string =>
		hideSensitive(
			text,
			showAccountName ? [] : reachable.accounts.map(({ name }) => name),
			secretValues,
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
			streamFilter: sensitiveStreamFilter(showAccountName ? [] : accountNames, secretValues),
		});
	const accountLabel = showAccountName
		? `account ${account.name} (${account.id})`
		: `account ${account.id}`;
	env = { ...sys.env, CLOUDFLARE_ACCOUNT_ID: account.id };

	const names: ProductNames = {
		worker: options.name,
		database: options.name,
		bucket:
			product.bucket && options.attachments ? `${options.name}${product.bucket.suffix}` : null,
		queue: product.queue ? `${options.name}${product.queue.suffix}` : null,
	};
	let record = await findRecord(sys, account.id, names.worker, product.key);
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
				`${names.worker} was deployed by this tool at ${product.label} ${record.release}. To move it to another release, run \`gateweave update ${product.key}\`.`,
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
			pins = await readPins(sys, release, product);
			requireTranscribedWrangler(pins);
		}
	}

	const finishedDeploy = record?.steps.includes("deployed") === true;
	const createdOrLegacy = (created: boolean | undefined) =>
		created === true || (created === undefined && finishedDeploy);
	const ours = (field: "worker" | "database" | "bucket" | "queue", name: string | null) => {
		if (name === null || record?.[field] !== name || record.external) return false;
		// Records written before a deploy reached a resource do not claim it: an interrupted run
		// leaves only an intention, and someone else may have made the resource since. Records
		// written before these flags existed did not write false: a completed one is accepted when
		// its resource details still agree, while an explicit false stays unclaimed.
		if (field === "worker") return createdOrLegacy(record.workerCreated);
		if (field === "bucket") return createdOrLegacy(record.bucketCreated);
		if (field === "queue") return Boolean(record.queueId && record.queueId === existing.queueId);
		return record.databaseId !== null && record.databaseId === existing.databaseId;
	};
	// A database is matched by its id: one deleted by hand and made again under the same name by
	// someone else is not ours.
	const databaseOurs = ours("database", names.database);
	const taken: string[] = [];
	if (existing.worker && !ours("worker", names.worker)) taken.push(`the Worker ${names.worker}`);
	if (existing.databaseId && !databaseOurs) taken.push(`the D1 database ${names.database}`);
	if (existing.bucket && !ours("bucket", names.bucket)) taken.push(`the R2 bucket ${names.bucket}`);
	if (existing.queueId && !ours("queue", names.queue ?? null))
		taken.push(`the Queue ${names.queue}`);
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
	const planFrom = said.length;
	say(`Deploy ${product.label} ${release} into the Cloudflare ${accountLabel}:`);
	say(`  Worker               ${names.worker}  (${state(existing.worker)})`);
	say(`  D1 database          ${names.database}  (${state(existing.databaseId !== null)})`);
	if (product.bucket) {
		say(
			names.bucket
				? `  R2 bucket            ${names.bucket}  (${state(existing.bucket)})`
				: "  R2 bucket            none: attachments off",
		);
	}
	if (product.queue) {
		say(`  Queue                ${names.queue}  (${state(existing.queueId !== null)})`);
	}
	say(`  Durable Objects      ${pins.durableObjects.join(", ")}`);
	say(
		`  Secret               ${product.generatedSecret}  (generated by ${product.label}'s deploy, never shown)`,
	);
	say();

	let steps: Step[] = record?.steps ?? [];
	let address = record?.address ?? null;
	let databaseId = existing.databaseId;
	let workerCreated = createdOrLegacy(record?.workerCreated);
	let bucketCreated = createdOrLegacy(record?.bucketCreated);
	let queueId = existing.queueId;

	const save = () =>
		saveRecord(sys, {
			product: product.key,
			accountId: account.id,
			accountName: account.name,
			release,
			worker: names.worker,
			workerCreated,
			database: names.database,
			databaseId,
			bucket: names.bucket,
			bucketCreated,
			queue: names.queue ?? null,
			queueId,
			address,
			steps,
			updatedAt: new Date(sys.now()).toISOString(),
		});

	if (deployedBefore) {
		say("An earlier run deployed this already; nothing will be created. Checking it.");
	} else {
		await confirm(sys, options.yes, "create", {
			account: accountLabel,
			accountId: account.id,
			lines: said.slice(planFrom),
		});
		// Recorded before anything exists, so a run cut short is recognised as this tool's.
		await save();

		const checkout = join(cache, product.key, `${release}-${names.worker}`);
		await fetchRelease(sys, runStream, npx, pins, release, checkout, names, product);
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
		if (beforeDeploy.queueId && beforeDeploy.queueId !== existing.queueId) {
			appeared.push(`the Queue ${names.queue}`);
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
		const queueWasMissing = names.queue !== null && !beforeDeploy.queueId;

		say(`Running ${product.label}'s own deploy (pnpm run deploy) in ${checkout}`);
		const deploy = await runStream(
			sys.execPath,
			[npx, "--yes", `pnpm@${pins.pnpm}`, "run", "deploy"],
			{ cwd: checkout, env, ...PROCESS_TIMEOUTS.deploy },
		);
		const output = plain(`${deploy.stdout}\n${deploy.stderr}`);
		const made = creationsInDeployOutput(output, names, product);
		if (deploy.status !== 0) {
			// A failed deploy can stop after creating only some resources. Only output that names a
			// newly created resource is evidence: "Uploaded" is printed for an update too, and a Worker
			// has no creation line to distinguish it from one another actor made during the attempt.
			await lookUp(wrangler, names, { r2Unknown: true, redact: hide }).then(
				(found) => {
					if (databaseWasMissing && made.database) databaseId = found.databaseId;
					bucketCreated ||= bucketWasMissing && made.bucket;
					if (queueWasMissing && made.queue) queueId = found.queueId;
				},
				() => undefined,
			);
			await save();
			throw new CliError(
				"deploy-failed",
				"deploy-failed",
				`${product.label}'s deploy stopped (exit ${deploy.status}); its output is above. Rerun the command to reuse resources with verified ownership. If the name is taken, choose another with --name.`,
			);
		}
		address = workersDevAddress(output, names.worker) ?? address;
		// A successful deploy is creation evidence only for what was missing immediately before it.
		// In particular, a brief R2 listing failure afterwards cannot take away proof already made.
		const found = await lookUp(wrangler, names, { r2Unknown: true, redact: hide });
		if (databaseWasMissing && made.database) databaseId = found.databaseId;
		workerCreated ||= workerWasMissing && found.worker;
		bucketCreated ||= bucketWasMissing && made.bucket;
		if (queueWasMissing && made.queue) queueId = found.queueId;
		steps = addStep(steps, "deployed");
		await save();

		const unverified: string[] = [];
		if (databaseWasMissing && found.databaseId && !made.database) {
			unverified.push(`the D1 database ${names.database}`);
		}
		if (bucketWasMissing && found.bucket && !made.bucket) {
			unverified.push(`the R2 bucket ${names.bucket}`);
		}
		if (queueWasMissing && found.queueId && !made.queue) {
			unverified.push(`the Queue ${names.queue}`);
		}
		if (unverified.length > 0) {
			throw new CliError(
				"checks-failed",
				"creation-unverified",
				`${product.label} deployed, but ${unverified.join(", ")} appeared without creation evidence in this invocation. The record leaves ${unverified.length === 1 ? "it" : "them"} unclaimed, so this tool will not reuse or change ${unverified.length === 1 ? "it" : "them"}. Leave the unclaimed resources in place. Use a different name with --name, or have the verified owner review the creation evidence in Cloudflare and decide the recovery before running again.`,
			);
		}
	}

	if (names.queue && !queueId) {
		throw new CliError(
			"checks-failed",
			"queue-unverified",
			`The deploy finished, but creation of Queue ${names.queue} could not be verified. Check the deployed bindings before reusing the name.`,
		);
	}

	if (!address) {
		throw new CliError(
			"checks-failed",
			"address-unknown",
			`${product.label} is deployed, but its workers.dev address was not found in Wrangler's output, so it was not checked. Turn on workers.dev for ${names.worker} in the dashboard and run the command again.`,
		);
	}

	say(`Checking ${address} from outside (up to two minutes while it comes up)`);
	const checks = await checkFromOutside(sys, address, 120_000, product);
	for (const check of checks)
		say(`  ${check.ok ? "ok  " : "FAIL"}  ${check.name}: ${check.detail}`);
	const failed = checks.filter(({ ok }) => !ok);
	if (failed.length > 0) {
		throw new CliError(
			"checks-failed",
			"checks-failed",
			`${product.label} is deployed at ${address}, but ${failed.map(({ name, detail }) => `${name} (${detail})`).join("; ")}.`,
		);
	}
	steps = addStep(steps, "checked");
	await save();

	return {
		ok: true,
		product: product.key,
		release,
		account: showAccountName ? account : { id: account.id },
		address,
		worker: names.worker,
		database: { name: names.database, id: databaseId },
		bucket: names.bucket,
		...(product.queue ? { queue: names.queue ?? null } : {}),
		durableObjects: pins.durableObjects,
		secrets: [{ name: product.generatedSecret, set: true, shown: false }],
		deployedNow: !deployedBefore,
		checks,
		next: product.nextStep
			.replaceAll("{address}", address)
			.replaceAll("{wrangler}", pins.wrangler)
			.replaceAll("{worker}", names.worker)
			.replaceAll("{secret}", product.generatedSecret),
	};
}

/**
 * The Worker's workers.dev address in Wrangler's output. It must be a whole URL: the host ends at
 * `.workers.dev`, so `https://<worker>.<sub>.workers.dev.example.org` is another site's address.
 */
export function workersDevAddress(output: string, worker: string): string | null {
	const escaped = worker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// Both ends are anchored: the URL starts the text or follows a space, a quote, `(` or `<`. A `(`
	// or `<` that sits inside another URL (`https://other.example/x(https://...`) does not count, so
	// no match may follow a `://` earlier in the same word. A word runs from the last whitespace; a
	// quote is a boundary only where it opens the word, so an apostrophe inside a path does not
	// start a new one.
	const pattern = new RegExp(
		`(?<=^|[\\s"'(<])https://${escaped}\\.[a-z0-9-]+\\.workers\\.dev(?=$|[/\\s"'])`,
		"g",
	);
	const text = plain(output);
	for (const match of text.matchAll(pattern)) {
		const before = text.slice(0, match.index);
		const word = before.slice(before.search(/\S*$/)).replace(/^["']+/, "");
		if (!word.includes("://")) return match[0];
	}
	return null;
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
	if (whoami.timeout) {
		throw new CliError(
			"requirement",
			"wrangler-unresponsive",
			`Wrangler did not answer while checking the Cloudflare sign-in (${whoami.timeout} timeout).`,
		);
	}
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
	// Whoami's names are Wrangler's text, and a name may hold anything, a token included. The names
	// themselves may show (that is --no-account-name's business), but never a secret.
	const secrets = await localSecretValues(sys);
	const safe = (text: string) => hideSecrets(text, secrets);
	const list = safe(
		accounts.map(({ id, name }) => (showNames ? `  ${name}  ${id}` : `  ${id}`)).join("\n"),
	);
	// The account that travels on is shown in plans, errors and records, so its name is clean too.
	const named = (account: Account): Account => ({ id: account.id, name: safe(account.name) });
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
					? safe(`The account ${id} is not one this sign-in reaches. It reaches:\n${list}`)
					: `No account this sign-in reaches matches the given ${given}. It reaches:\n${list}`,
			);
		}
		return named(account);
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
	return named(only);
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
		// `user@host:path` and `scheme://user@host` are remotes, not addresses: leave them alone. A
		// colour code after the address or after the colon is not a path: what counts is the next
		// visible character.
		new RegExp(
			`(?<![A-Za-z0-9._%+-]|://)${colour}[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}(?!${colour}(?:[A-Za-z0-9-]|\\.[A-Za-z0-9]|:${colour}[^\\s:${ansi}]))`,
			"g",
		),
		"[email]",
	);
	return replaceNames(
		withoutEmails,
		longestFirst.filter((name) => !name.includes("@")),
	);
}

const REDACTED = "[secret]";

/**
 * Takes the name and password out of every address in a text, so `https://user:pass@host` reads
 * `https://host`. Every message passes through it: an address read from a Worker's settings or
 * from a child's output can hold them as well as one a person typed.
 */
export function withoutCredentials(text: string): string {
	// Every "://" on its own, whatever comes before it: its span runs to the next "/", "?",
	// "#", white space or the end, and everything up to the span's last "@" is userinfo,
	// whatever a password holds. The "//" of an address right after ends the span before it.
	let clean = "";
	let from = 0;
	for (let at = text.indexOf("://"); at >= 0; at = text.indexOf("://", at + 3)) {
		const start = at + 3;
		let stop = start;
		while (stop < text.length && !/[\s/?#]/.test(text[stop] ?? "")) stop++;
		const cut = text.lastIndexOf("@", stop - 1);
		if (cut >= start) {
			clean += text.slice(from, start);
			from = cut + 1;
		}
	}
	return clean + text.slice(from);
}

/** Hides exact secret values and secret assignments in child output or an error message. */
export function hideSecrets(text: string, values: readonly string[]): string {
	let clean = withoutCredentials(text);
	for (const value of new Set(values.filter((secret) => secret.length >= 8))) {
		clean = clean.replaceAll(value, REDACTED);
	}
	// Formatted JSON can place a quoted value on the next line. An unquoted value must start
	// on the assignment's line so a separate message below an empty assignment stays visible.
	const key =
		"(?:BETTER_AUTH_SECRET|OIDC_PAIRWISE_SECRET|OIDC_CLIENT_SECRET|(?:oauth|api|refresh)_token|client[ _]secret)";
	const quoted = new RegExp(
		`(${key}["']?\\s*[:=]\\s*)(["'])(?:\\\\.|(?!\\2)[^\\\\\\r\\n])*(\\2)?`,
		"gi",
	);
	const unquoted = new RegExp(`(${key}["']?[ \\t]*[:=][ \\t]*)[^"'\\s,}]+`, "gi");
	return (
		clean
			.replace(
				quoted,
				(_match, before: string, quote: string, end?: string) =>
					`${before}${quote}${REDACTED}${end ?? ""}`,
			)
			.replace(unquoted, `$1${REDACTED}`)
			.replace(/(Authorization:\s*Bearer\s+)\S+/gi, `$1${REDACTED}`)
			// The prefix ID gives every client secret, so one this run has not learned yet is caught.
			.replace(/gwid_cs_[A-Za-z0-9_-]+/g, REDACTED)
	);
}

export function hideSensitive(
	text: string,
	names: readonly string[],
	secrets: readonly string[],
): string {
	return hideSecrets(hideAccountNames(text, names), secrets);
}

/**
 * What a command shows of a child's output: secrets and email addresses always, account names when
 * `names` returns them. `update` and `doctor` print the account name by design, so they pass none.
 */
export async function outputGuard(sys: System, names: () => readonly string[] = () => []) {
	const secrets = await localSecretValues(sys);
	return {
		hide: (text: string): string => hideSensitive(text, names(), secrets),
		stream: (hidden: readonly string[] = []) => sensitiveStreamFilter(hidden, secrets),
		/**
		 * Adds a value this run made or was handed, such as a generated secret or one a child printed,
		 * so everything shown after, a child's echo included, hides it too.
		 */
		remember: (value: string): void => {
			if (value.length >= 8 && !secrets.includes(value)) secrets.push(value);
		},
	};
}

/**
 * The folders where Wrangler keeps a sign-in, one `<profile>.toml` per profile. Wrangler's own rule
 * is: the legacy `~/.wrangler` when that folder exists, otherwise `.wrangler` in its XDG config
 * folder (`%APPDATA%\xdg.config` on Windows, `~/Library/Preferences` on macOS, `~/.config` on
 * Linux, each replaced by `XDG_CONFIG_HOME` when that is set). Both are read, so whichever one the
 * installed Wrangler chose is covered. That is a superset of Wrangler's rule on purpose: these
 * folders are read only to learn values to hide, and hiding a value from a sign-in Wrangler no
 * longer uses costs nothing, while missing the one it uses would print a token.
 */
function wranglerConfigFolders(sys: System): string[] {
	const set = (name: string) => sys.env[name] || undefined;
	const xdg =
		set("XDG_CONFIG_HOME") ??
		(sys.platform === "darwin"
			? join(sys.homedir, "Library", "Preferences")
			: sys.platform === "win32"
				? join(set("APPDATA") ?? join(sys.homedir, "AppData", "Roaming"), "xdg.config")
				: join(sys.homedir, ".config"));
	return [...new Set([join(sys.homedir, ".wrangler", "config"), join(xdg, ".wrangler", "config")])];
}

/** Exact sensitive values this run knows. They are read only to keep them out of output. */
export async function localSecretValues(sys: System): Promise<string[]> {
	const values = [sys.env.CLOUDFLARE_API_TOKEN, sys.env.CLOUDFLARE_AUTH_TOKEN].filter(
		(value): value is string => typeof value === "string" && value.length >= 8,
	);
	for (const folder of wranglerConfigFolders(sys)) {
		let files: string[];
		try {
			files = (await readdir(folder)).filter((name) => name.endsWith(".toml")).sort();
		} catch {
			continue; // No such folder: this Wrangler keeps its sign-in elsewhere.
		}
		for (const file of files) {
			try {
				const config = await readFile(join(folder, file), "utf8");
				for (const match of config.matchAll(
					/^\s*(?:oauth|api|refresh)_token\s*=\s*["']([^"']+)["']/gm,
				)) {
					if (match[1]) values.push(match[1]);
				}
			} catch {
				// Unreadable: skipped, and nothing of it is shown.
			}
		}
	}
	return values;
}

/** Waits for complete diagnostic lines, including names, addresses and secrets split across chunks. */
export function sensitiveStreamFilter(
	names: readonly string[],
	secrets: readonly string[],
): (stream: "stdout" | "stderr", chunk: string, flush?: boolean) => string {
	const needles = [...names, ...secrets.filter((secret) => secret.length >= 8)];
	const longest = Math.max(0, ...needles.map((name) => name.length - 1));
	const pending = { stdout: "", stderr: "" };
	const prefixLength = (text: string) => {
		for (let length = Math.min(longest, text.length); length > 0; length--) {
			const tail = text.slice(-length);
			if (needles.some((name) => name.startsWith(tail))) return length;
		}
		return 0;
	};
	return (stream: "stdout" | "stderr", chunk: string, flush = false): string => {
		const text = pending[stream] + chunk;
		if (flush) {
			pending[stream] = "";
			return hideSensitive(text, names, secrets);
		}
		const complete = text.slice(0, text.lastIndexOf("\n") + 1);
		const cut = complete.length - prefixLength(complete);
		pending[stream] = text.slice(cut);
		return hideSensitive(text.slice(0, cut), names, secrets);
	};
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
	names: ProductNames,
	{
		r2Unknown = false,
		redact = (text) => text,
	}: { r2Unknown?: boolean; redact?: (text: string) => string } = {},
): Promise<{
	worker: boolean;
	databaseId: string | null;
	bucket: boolean;
	bucketUnknown: boolean;
	queueId: string | null;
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
			return { worker, databaseId, bucket: false, bucketUnknown: true, queueId: null };
		}
		// There is no JSON form of this list, and Wrangler colours its labels when colour is forced.
		const listed = [...plain(r2.stdout).matchAll(/^name:\s+(\S+)\s*$/gm)].map((match) => match[1]);
		bucket = listed.includes(names.bucket);
	}

	let queueId: string | null = null;
	if (names.queue) {
		// The Wrangler list is paginated and formatted for people. An exact lookup uses the name
		// filter on the API and also gives us the id needed to recognize the same queue on a retry.
		const queue = await wrangler(["queues", "info", names.queue]);
		if (queue.status === 0) {
			// Spaces and tabs only after a label: a newline would read the next label as its value. The
			// answer must be about the queue asked for, and its id must be what Cloudflare issues: 32
			// lowercase hex digits. Anything else (a placeholder such as `undefined`) is not read.
			const answer = plain(queue.stdout);
			const named = /^Queue Name:[ \t]+(\S+)[ \t]*$/m.exec(answer)?.[1];
			const id = /^Queue ID:[ \t]+([0-9a-f]{32})[ \t]*$/m.exec(answer)?.[1];
			if (named === names.queue && id) queueId = id;
		}
		const missing =
			queue.status !== 0 &&
			plain(queue.stderr + queue.stdout).includes(`Queue "${names.queue}" does not exist.`);
		if (!queueId && !missing) {
			throw new CliError(
				"requirement",
				"lookup-failed",
				`Could not verify Queue ${names.queue}: ${redact(queue.stderr.trim()) || "Wrangler did not return a queue id."}`,
			);
		}
	}
	return { worker, databaseId, bucket, bucketUnknown: false, queueId };
}

const CONFIRMATION = {
	create: { question: "Create these? [y/N] ", nothing: "Nothing was created" },
	update: { question: "Update it? [y/N] ", nothing: "Nothing was changed" },
	connect: { question: "Make these changes? [y/N] ", nothing: "Nothing was changed" },
} as const;

/** What a caller that cannot be asked is told, so it can show the plan to whoever decides. */
export interface ConfirmPlan {
	account: string;
	accountId: string;
	/** The plan's lines, exactly as shown on stderr. */
	lines: string[];
}

/**
 * Asks for the yes the plan above waits for; `operation` words the question and the refusal. Only
 * `--yes` stands for a yes: NO_DNA means nobody can be asked, so it stops with the plan instead.
 */
export async function confirm(
	sys: System,
	yes: boolean,
	operation: keyof typeof CONFIRMATION = "create",
	plan?: ConfirmPlan,
): Promise<void> {
	if (yes) return;
	const words = CONFIRMATION[operation];
	if (isAgent(sys.env)) {
		throw new CliError(
			"not-confirmed",
			"needs-confirmation",
			`${words.nothing}: NO_DNA is set, so nobody is asked. Show the plan to the person you act for and, once they agree, run the command again with --yes.`,
			plan
				? {
						account: plan.account,
						accountId: plan.accountId,
						plan: plan.lines.map(withoutCredentials),
						rerun: "Run the same command again with --yes added.",
					}
				: {},
		);
	}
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
	names: ProductNames,
	product: ProductDescription = PRODUCTS.track,
): Promise<void> {
	const cache = join(checkout, "..");
	await mkdir(cache, { recursive: true });
	// A checkout left by a run cut short may be half written; start it again.
	await rm(checkout, { recursive: true, force: true });
	sys.err(`Fetching ${product.label} ${release} into ${checkout}\n`);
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
			product.repository,
			checkout,
		],
		{ cwd: cache, env: sys.env, ...PROCESS_TIMEOUTS.clone },
	);
	if (clone.status !== 0) {
		throw new CliError(
			"deploy-failed",
			"fetch-failed",
			`Could not clone ${product.label} ${release}.`,
		);
	}
	const install = await runStream(
		sys.execPath,
		[npx, "--yes", `pnpm@${pins.pnpm}`, "install", "--frozen-lockfile"],
		{ cwd: checkout, env: sys.env, ...PROCESS_TIMEOUTS.install },
	);
	if (install.status !== 0) {
		throw new CliError(
			"deploy-failed",
			"install-failed",
			`Installing ${product.label} ${release}'s dependencies failed; pnpm's output is above.`,
		);
	}
	const config = join(checkout, "wrangler.jsonc");
	await writeFile(config, nameProduct(await readFile(config, "utf8"), product, names));
}
