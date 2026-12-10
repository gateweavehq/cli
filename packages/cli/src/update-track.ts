import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "jsonc-parser";
import { type CheckResult, checkFromOutside } from "./checks.ts";
import {
	type Account,
	chooseAccount,
	confirm,
	fetchRelease,
	json,
	lookUp,
	outputGuard,
	workersDevAddress,
} from "./deploy-track.ts";
import { CliError } from "./errors.ts";
import { cacheDir, npxCli } from "./paths.ts";
import { PRODUCTS, type ProductDescription, type ProductKey } from "./products.ts";
import { type DeploymentRecord, findRecord, saveRecord } from "./record.ts";
import { compareTags, type Pins, readPins, releaseTags } from "./release.ts";
import { PROCESS_TIMEOUTS, type RunOptions, type RunResult, type System } from "./system.ts";
import type { ProductNames } from "./wrangler-config.ts";

export interface UpdateTrackOptions {
	name: string;
	to?: string;
	account?: string;
	yes: boolean;
	/** The release an unrecorded deployment runs. A record already carries it. */
	from?: string;
	worker?: string;
	database?: string;
	bucket?: string;
	/** The existing Queue of an unrecorded deployment of a product that has one. */
	queue?: string;
	attachments: boolean;
}

export interface UpdateTrackResult {
	ok: true;
	product: ProductKey;
	from: string;
	to: string;
	account: Account;
	address: string | null;
	worker: string;
	database: { name: string; id: string | null };
	bucket: string | null;
	queue?: string | null;
	/** False when the deployment was already at the target and nothing ran. */
	updatedNow: boolean;
	migrations: string[];
	checks: CheckResult[];
}

const RELEASE = /^v\d+\.\d+\.\d+$/;

/** The changelog sections after `from`, up to `to`, newest first. */
export function changelogEntries(text: string, from: string, to: string): string[] {
	const entries: string[] = [];
	const headings = [...text.matchAll(/^## \[(\d+\.\d+\.\d+)\][^\n]*$/gm)];
	for (const [index, heading] of headings.entries()) {
		const tag = `v${heading[1]}`;
		if (compareTags(tag, from) <= 0 || compareTags(tag, to) > 0) continue;
		const end = headings[index + 1]?.index ?? text.length;
		entries.push(text.slice(heading.index, end).trim());
	}
	return entries;
}

function validateRelease(tag: string | undefined, what: string): string {
	if (!tag || !RELEASE.test(tag)) {
		throw new CliError("usage", "bad-release", `${what} takes a release, such as v1.2.3.`);
	}
	return tag;
}

/** Compare the release's migration files with the ledger without creating a missing ledger. */
async function pendingMigrations(
	checkout: string,
	wrangler: (args: string[]) => Promise<RunResult>,
): Promise<string[]> {
	const config = parse(await readFile(join(checkout, "wrangler.jsonc"), "utf8")) as {
		d1_databases?: { binding: string; migrations_dir?: string; migrations_table?: string }[];
	};
	const database = config.d1_databases?.find(({ binding }) => binding === "DB");
	if (!database) throw new Error("Track's DB binding is missing");
	const files = await readdir(join(checkout, database.migrations_dir ?? "migrations"), {
		withFileTypes: true,
	});
	const migrations = files
		.filter((file) => file.isFile() && file.name.endsWith(".sql"))
		.map((file) => file.name)
		.sort();
	const table = database.migrations_table ?? "d1_migrations";
	const query = async (sql: string) => {
		const answer = await wrangler(["d1", "execute", "DB", "--remote", "--json", "--command", sql]);
		if (answer.status !== 0) throw new Error(answer.stderr.trim() || "Wrangler failed");
		let parsed: unknown;
		try {
			parsed = json(answer.stdout);
		} catch {
			// JSON.parse quotes a piece of the text in its message.
			throw new Error("Wrangler's answer could not be read");
		}
		const result = (Array.isArray(parsed) ? parsed[0] : undefined) as
			| { success?: boolean; results?: unknown[] }
			| undefined;
		if (result?.success !== true || !Array.isArray(result.results)) {
			throw new Error("Wrangler did not return migration ledger rows");
		}
		return result.results;
	};
	const [ledger] = (await query(
		`SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '${table.replaceAll("'", "''")}') AS present`,
	)) as { present?: unknown }[];
	if (ledger?.present === 0) return migrations;
	if (ledger?.present !== 1) throw new Error("Wrangler did not report whether the ledger exists");
	const applied = (await query(`SELECT name FROM "${table.replaceAll('"', '""')}"`)) as {
		name?: unknown;
	}[];
	if (applied.some((row) => typeof row?.name !== "string")) {
		throw new Error("Wrangler returned an invalid migration name");
	}
	const names = new Set(applied.map(({ name }) => name));
	return migrations.filter((name) => !names.has(name));
}

async function checkUpdatedDeployment(
	sys: System,
	address: string | null,
	release: string,
	product: ProductDescription,
) {
	if (!address) {
		throw new CliError(
			"checks-failed",
			"address-unknown",
			`${product.label} ${release} is deployed, but its workers.dev address was not found. Use gateweave doctor ${product.key} with --url to check a known address.`,
		);
	}
	sys.err(`Checking ${address} from outside (up to two minutes while it comes up)\n`);
	const checks = await checkFromOutside(sys, address, 120_000, product);
	for (const check of checks)
		sys.err(`  ${check.ok ? "ok  " : "FAIL"}  ${check.name}: ${check.detail}\n`);
	const failed = checks.filter(({ ok }) => !ok);
	if (failed.length > 0) {
		throw new CliError(
			"checks-failed",
			"checks-failed",
			`${product.label} ${release} is deployed at ${address}, but ${failed.map(({ name, detail }) => `${name} (${detail})`).join("; ")}.`,
		);
	}
	return checks;
}

/**
 * Brings a deployment this tool made to a newer release, keeping its names and database id. The
 * product's own deploy applies migrations before the new code goes live.
 */
export async function updateTrack(
	sys: System,
	options: UpdateTrackOptions,
): Promise<UpdateTrackResult> {
	return updateProduct(sys, PRODUCTS.track, options);
}

export async function updateId(
	sys: System,
	options: UpdateTrackOptions,
): Promise<UpdateTrackResult> {
	return updateProduct(sys, PRODUCTS.id, options);
}

export async function updateProduct(
	sys: System,
	product: ProductDescription,
	options: UpdateTrackOptions,
): Promise<UpdateTrackResult> {
	const said: string[] = [];
	const say = (line = "") => {
		said.push(line);
		sys.err(`${line}\n`);
	};
	const npx = npxCli(sys);
	const cache = cacheDir(sys);

	const nodeMajor = Number(sys.nodeVersion.split(".")[0]);
	if (nodeMajor < 22) {
		throw new CliError(
			"requirement",
			"node-too-old",
			`Node ${sys.nodeVersion} is too old: use Node 22 or newer.`,
		);
	}

	// Helper commands run in the cache, which does not exist on a first run or after it was cleared.
	await mkdir(cache, { recursive: true });
	const tags = await releaseTags(sys, cache, product);
	if (tags.length === 0) {
		throw new CliError(
			"requirement",
			"release-not-found",
			`${product.label} has no release tag yet.`,
		);
	}
	const latest = tags[0] ?? "";
	const target = options.to ? validateRelease(options.to, "--to") : latest;
	if (!tags.includes(target)) {
		throw new CliError(
			"usage",
			"release-not-found",
			`${product.label} has no release ${target}. The newest is ${latest}.`,
		);
	}
	const pins = await readPins(sys, target, product);
	if (nodeMajor < pins.nodeMajor) {
		throw new CliError(
			"requirement",
			"node-too-old",
			`${product.label} ${target} needs Node ${pins.nodeMajor} or newer; this is Node ${sys.nodeVersion}.`,
		);
	}

	let env: Record<string, string | undefined> = sys.env;
	const wrangler = (pinsFor: Pins, args: string[], cwd = cache): Promise<RunResult> =>
		sys.run(sys.execPath, [npx, "--yes", `wrangler@${pinsFor.wrangler}`, ...args], {
			cwd,
			env,
			...PROCESS_TIMEOUTS.listing,
		});
	const account = await chooseAccount(sys, (args) => wrangler(pins, args), pins, options.account);
	env = { ...sys.env, CLOUDFLARE_ACCOUNT_ID: account.id };
	// The account name is shown here by design; what Wrangler and the product's deploy print is
	// not shown with a secret or an email address in it.
	const guard = await outputGuard(sys);

	const record = await findRecord(sys, account.id, options.name, product.key);
	let current: string;
	let names: ProductNames;
	let databaseId: string | null;
	let address: string | null;
	if (record) {
		// A flag given with an empty value was still given.
		if (
			options.worker !== undefined ||
			options.database !== undefined ||
			options.bucket !== undefined ||
			options.queue !== undefined ||
			options.from !== undefined
		) {
			throw new CliError(
				"usage",
				"usage",
				`This deployment already has a record; ${product.queue ? "--worker, --database, --queue and --from" : "--worker, --database, --bucket and --from"} are only for one it did not make.`,
			);
		}
		if (!record.steps.includes("deployed")) {
			throw new CliError(
				"requirement",
				"deployment-incomplete",
				`Finish this deployment with gateweave deploy ${product.key} before updating it.`,
			);
		}
		current = record.release;
		databaseId = record.databaseId;
		address = record.address;
		names = {
			worker: record.worker,
			database: record.database,
			databaseId,
			bucket: record.bucket,
			queue: record.queue,
		};
	} else {
		// Only the resources the product has are asked for, each by name: nothing is inferred.
		const { worker, database } = options;
		if (
			!worker ||
			!database ||
			(product.bucket && options.attachments && !options.bucket) ||
			(product.queue && !options.queue)
		) {
			const resources = product.queue
				? "--worker, --database and --queue"
				: "--worker, --database and --bucket (or --no-attachments)";
			throw new CliError(
				"usage",
				"unrecorded-deployment",
				`This tool has no record of ${options.name}. For a deployment made another way, name its resources with ${resources}, and its present release with --from.${product.key === "track" ? " A copy made with the Deploy button is updated from its own Git copy instead: see scripts/update-copy.mjs in Track's self-hosting guide." : ""}`,
			);
		}
		if (!options.from) {
			throw new CliError(
				"usage",
				"current-release-required",
				`Name the release ${options.worker} runs with --from. If this is a copy made with the Deploy button, update it from its own Git copy instead: see scripts/update-copy.mjs in Track's self-hosting guide.`,
			);
		}
		current = validateRelease(options.from, "--from");
		if (!tags.includes(current)) {
			throw new CliError(
				"usage",
				"release-not-found",
				`${product.label} has no release ${current}. The newest is ${latest}.`,
			);
		}
		names = {
			worker: worker,
			database: database,
			bucket: product.bucket && options.attachments ? (options.bucket ?? null) : null,
			queue: product.queue ? (options.queue ?? null) : null,
		};
		databaseId = null;
		address = null;
	}

	const order = compareTags(current, target);
	if (order > 0) {
		throw new CliError(
			"usage",
			"older-release",
			`${product.label} ${current} is newer than ${target}. Migrations are append-only, so nothing was changed.`,
		);
	}
	if (order === 0) {
		let checks: CheckResult[] = [];
		if (record && !record.steps.includes("checked")) {
			checks = await checkUpdatedDeployment(sys, address, target, product);
			await saveRecord(sys, {
				...record,
				steps: [...record.steps, "checked"],
				updatedAt: new Date(sys.now()).toISOString(),
			});
		} else if (record) {
			say(`${product.label} ${target} is already deployed on ${names.worker}.`);
		} else {
			say(
				`${product.label} ${target} is the release given with --from for ${names.worker}; nothing to deploy.`,
			);
		}
		return {
			ok: true,
			product: product.key,
			from: current,
			to: target,
			account,
			address,
			worker: names.worker,
			database: { name: names.database, id: databaseId },
			bucket: names.bucket,
			...(product.queue ? { queue: names.queue ?? null } : {}),
			updatedNow: false,
			migrations: [],
			checks,
		};
	}

	const found = await lookUp((args) => wrangler(pins, args), names, { redact: guard.hide });
	if (!found.worker) {
		throw new CliError(
			"requirement",
			"worker-missing",
			`There is no Worker ${names.worker} in ${account.name} (${account.id}); nothing was changed.`,
		);
	}
	if (!found.databaseId) {
		throw new CliError(
			"requirement",
			"database-missing",
			`There is no D1 database ${names.database} in ${account.name} (${account.id}); nothing was changed.`,
		);
	}
	if (databaseId && found.databaseId !== databaseId) {
		throw new CliError(
			"name-taken",
			"database-changed",
			`The D1 database ${names.database} is not the one this tool deployed; nothing was changed.`,
		);
	}
	databaseId = found.databaseId;
	names = { ...names, databaseId };
	if (names.bucket && !found.bucket) {
		throw new CliError(
			"requirement",
			"bucket-missing",
			`There is no R2 bucket ${names.bucket} in ${account.name} (${account.id}); nothing was changed.`,
		);
	}
	if (names.queue && !found.queueId) {
		throw new CliError(
			"requirement",
			"queue-missing",
			`There is no Queue ${names.queue} in ${account.name} (${account.id}); nothing was changed.`,
		);
	}
	if (record?.queueId && record.queueId !== found.queueId) {
		throw new CliError(
			"name-taken",
			"queue-changed",
			`The Queue ${names.queue} is not the one in the deployment record; nothing was changed.`,
		);
	}

	const runStream = (command: string, args: string[], runOptions: RunOptions) =>
		sys.run(command, args, { ...runOptions, stream: true, streamFilter: guard.stream() });
	const checkout = join(cache, product.key, `${target}-${names.worker}`);
	// The plan names the migrations and notes, so the target is fetched before the question. That
	// writes only this tool's cache; nothing in the Cloudflare account changes before the yes.
	await fetchRelease(sys, runStream, npx, pins, target, checkout, names, product);
	let pending: string[];
	try {
		pending = await pendingMigrations(checkout, (args) => wrangler(pins, args, checkout));
	} catch (error) {
		throw new CliError(
			"requirement",
			"migrations-unreadable",
			`Could not list the migrations ${target} would apply: ${guard.hide((error as Error).message)}`,
		);
	}
	const changelog = await readFile(join(checkout, "CHANGELOG.md"), "utf8").catch(() => "");
	const entries = changelogEntries(changelog, current, target);

	const planFrom = said.length;
	say(`Update ${product.label} in the Cloudflare account ${account.name} (${account.id}):`);
	say(`  Release              ${current} -> ${target}`);
	say(`  Worker               ${names.worker}  (kept)`);
	say(`  D1 database          ${names.database}  (${databaseId}; kept)`);
	if (product.bucket)
		say(`  R2 bucket            ${names.bucket ?? "none: attachments off"}  (kept)`);
	if (product.queue) say(`  Queue                ${names.queue}  (kept)`);
	say(`  Migrations           ${pending.length > 0 ? pending.join(", ") : "none"}`);
	if (entries.length > 0) {
		say("  Changes");
		for (const entry of entries) {
			for (const line of entry.split("\n")) say(`    ${line}`);
		}
	}
	say();

	await confirm(sys, options.yes, "update", {
		account: `the Cloudflare account ${account.name} (${account.id})`,
		accountId: account.id,
		lines: said.slice(planFrom),
	});
	const beforeDeploy = await lookUp((args) => wrangler(pins, args), names, {
		redact: guard.hide,
	});
	if (
		!beforeDeploy.worker ||
		beforeDeploy.databaseId !== databaseId ||
		(names.bucket && !beforeDeploy.bucket) ||
		beforeDeploy.queueId !== found.queueId
	) {
		throw new CliError(
			"requirement",
			"resources-changed",
			"The resources changed after the plan was shown. Run the update again to check them.",
		);
	}
	say(`Running ${product.label}'s own deploy (pnpm run deploy) in ${checkout}`);
	const deploy = await runStream(
		sys.execPath,
		[npx, "--yes", `pnpm@${pins.pnpm}`, "run", "deploy"],
		{
			cwd: checkout,
			env,
			...PROCESS_TIMEOUTS.deploy,
		},
	);
	if (deploy.status !== 0) {
		throw new CliError(
			"deploy-failed",
			"deploy-failed",
			`${product.label}'s deploy stopped (exit ${deploy.status}); its output is above. Run the same command again to finish.`,
		);
	}
	const output = `${deploy.stdout}\n${deploy.stderr}`;
	address = workersDevAddress(output, names.worker) ?? address;
	const deployed: DeploymentRecord = {
		product: product.key,
		accountId: account.id,
		accountName: account.name,
		release: target,
		worker: names.worker,
		workerCreated: record?.workerCreated === true,
		external: !record || record.external === true,
		database: names.database,
		databaseId,
		bucket: names.bucket,
		bucketCreated: record?.bucketCreated === true,
		queue: names.queue ?? null,
		queueId: found.queueId,
		address,
		steps: ["fetched", "deployed"],
		updatedAt: new Date(sys.now()).toISOString(),
	};
	await saveRecord(sys, deployed);
	const checks = await checkUpdatedDeployment(sys, address, target, product);
	await saveRecord(sys, {
		...deployed,
		steps: [...deployed.steps, "checked"],
		updatedAt: new Date(sys.now()).toISOString(),
	});

	return {
		ok: true,
		product: product.key,
		from: current,
		to: target,
		account,
		address,
		worker: names.worker,
		database: { name: names.database, id: databaseId },
		bucket: names.bucket,
		...(product.queue ? { queue: names.queue ?? null } : {}),
		updatedNow: true,
		migrations: pending,
		checks,
	};
}
