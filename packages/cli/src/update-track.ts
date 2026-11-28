import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type CheckResult, checkFromOutside } from "./checks.ts";
import { type Account, chooseAccount, confirm, fetchRelease, lookUp } from "./deploy-track.ts";
import { CliError } from "./errors.ts";
import { cacheDir, npxCli } from "./paths.ts";
import { findRecord, saveRecord } from "./record.ts";
import { compareTags, type Pins, readPins, releaseTags } from "./release.ts";
import type { RunOptions, RunResult, System } from "./system.ts";
import type { TrackNames } from "./wrangler-config.ts";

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
	attachments: boolean;
}

export interface UpdateTrackResult {
	ok: true;
	product: "track";
	from: string;
	to: string;
	account: Account;
	address: string | null;
	worker: string;
	database: { name: string; id: string | null };
	bucket: string | null;
	/** False when the deployment was already at the target and nothing ran. */
	updatedNow: boolean;
	migrations: string[];
	checks: CheckResult[];
}

const RELEASE = /^v\d+\.\d+\.\d+$/;

/** The migration names Wrangler's table-shaped list shows, or an empty list when there are none. */
export function pendingMigrations(output: string): string[] {
	return [...output.matchAll(/│\s*([^│]+?)\s*│/g)]
		.map((match) => match[1]?.trim() ?? "")
		.filter((name) => name && name !== "name");
}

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

function migrationList(output: string): string {
	const migrations = pendingMigrations(output);
	return migrations.length === 0 ? "none" : migrations.join(", ");
}

/**
 * Brings a deployment this tool made to a newer release, keeping its names and database id. The
 * product's own deploy applies migrations before the new code goes live.
 */
export async function updateTrack(
	sys: System,
	options: UpdateTrackOptions,
): Promise<UpdateTrackResult> {
	const say = (line = "") => sys.err(`${line}\n`);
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

	const tags = await releaseTags(sys, cache);
	if (tags.length === 0) {
		throw new CliError("requirement", "release-not-found", "Track has no release tag yet.");
	}
	const latest = tags[0] ?? "";
	const target = options.to ? validateRelease(options.to, "--to") : latest;
	if (!tags.includes(target)) {
		throw new CliError(
			"usage",
			"release-not-found",
			`Track has no release ${target}. The newest is ${latest}.`,
		);
	}
	const pins = await readPins(sys, target);
	if (nodeMajor < pins.nodeMajor) {
		throw new CliError(
			"requirement",
			"node-too-old",
			`Track ${target} needs Node ${pins.nodeMajor} or newer; this is Node ${sys.nodeVersion}.`,
		);
	}

	let env: Record<string, string | undefined> = sys.env;
	const wrangler = (pinsFor: Pins, args: string[], cwd = cache): Promise<RunResult> =>
		sys.run(sys.execPath, [npx, "--yes", `wrangler@${pinsFor.wrangler}`, ...args], {
			cwd,
			env,
		});
	const account = await chooseAccount(sys, (args) => wrangler(pins, args), pins, options.account);
	env = { ...sys.env, CLOUDFLARE_ACCOUNT_ID: account.id };

	const record = await findRecord(sys, account.id, options.name);
	let current: string;
	let names: TrackNames;
	let databaseId: string | null;
	let address: string | null;
	if (record) {
		if (options.worker || options.database || options.bucket || options.from) {
			throw new CliError(
				"usage",
				"usage",
				`This deployment already has a record; --worker, --database, --bucket and --from are only for one it did not make.`,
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
		};
	} else {
		if (!options.worker || !options.database || (!options.bucket && options.attachments)) {
			throw new CliError(
				"usage",
				"unrecorded-deployment",
				`This tool has no record of ${options.name}. For a deployment made another way, name its resources with --worker, --database and --bucket (or --no-attachments), and its present release with --from. A copy made with the Deploy button is updated from its own Git copy instead: see scripts/update-copy.mjs in Track's self-hosting guide.`,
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
				`Track has no release ${current}. The newest is ${latest}.`,
			);
		}
		names = {
			worker: options.worker,
			database: options.database,
			bucket: options.attachments ? (options.bucket ?? null) : null,
		};
		databaseId = null;
		address = null;
	}

	const order = compareTags(current, target);
	if (order > 0) {
		throw new CliError(
			"usage",
			"older-release",
			`Track ${current} is newer than ${target}. Migrations are append-only, so nothing was changed.`,
		);
	}
	if (order === 0) {
		say(`Track ${target} is already deployed on ${names.worker}; nothing was run.`);
		return {
			ok: true,
			product: "track",
			from: current,
			to: target,
			account,
			address,
			worker: names.worker,
			database: { name: names.database, id: databaseId },
			bucket: names.bucket,
			updatedNow: false,
			migrations: [],
			checks: [],
		};
	}

	const found = await lookUp((args) => wrangler(pins, args), names);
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

	const runStream = (command: string, args: string[], runOptions: RunOptions) =>
		sys.run(command, args, { ...runOptions, stream: true });
	const checkout = join(cache, "track", `${target}-${names.worker}`);
	// The plan names the migrations and notes, so the target is fetched before the question. That
	// writes only this tool's cache; nothing in the Cloudflare account changes before the yes.
	await fetchRelease(sys, runStream, npx, pins, target, checkout, names);
	const migrations = await wrangler(pins, ["d1", "migrations", "list", "DB", "--remote"], checkout);
	if (migrations.status !== 0) {
		throw new CliError(
			"requirement",
			"migrations-unreadable",
			`Could not list the migrations ${target} would apply: ${migrations.stderr.trim()}`,
		);
	}
	const pending = pendingMigrations(migrations.stdout + migrations.stderr);
	const changelog = await readFile(join(checkout, "CHANGELOG.md"), "utf8").catch(() => "");
	const entries = changelogEntries(changelog, current, target);

	say(`Update Track in the Cloudflare account ${account.name} (${account.id}):`);
	say(`  Release              ${current} -> ${target}`);
	say(`  Worker               ${names.worker}  (kept)`);
	say(`  D1 database          ${names.database}  (${databaseId}; kept)`);
	say(`  R2 bucket            ${names.bucket ?? "none: attachments off"}  (kept)`);
	say(`  Migrations           ${migrationList(migrations.stdout + migrations.stderr)}`);
	if (entries.length > 0) {
		say("  Changes");
		for (const entry of entries) {
			for (const line of entry.split("\n")) say(`    ${line}`);
		}
	}
	say();

	await confirm(sys, options.yes);
	say(`Running Track's own deploy (pnpm run deploy) in ${checkout}`);
	const deploy = await sys.run(sys.execPath, [npx, "--yes", `pnpm@${pins.pnpm}`, "run", "deploy"], {
		cwd: checkout,
		env,
		stream: true,
	});
	if (deploy.status !== 0) {
		throw new CliError(
			"deploy-failed",
			"deploy-failed",
			`Track's deploy stopped (exit ${deploy.status}); its output is above. Run the same command again to finish.`,
		);
	}
	const output = `${deploy.stdout}\n${deploy.stderr}`;
	const pattern = new RegExp(`https://${names.worker}\\.[a-z0-9-]+\\.workers\\.dev`);
	address = pattern.exec(output)?.[0] ?? address;
	if (!address) {
		throw new CliError(
			"checks-failed",
			"address-unknown",
			`Track ${target} is deployed, but its workers.dev address was not found in Wrangler's output, so it was not checked.`,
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
			`Track ${target} is deployed at ${address}, but ${failed.map(({ name, detail }) => `${name} (${detail})`).join("; ")}.`,
		);
	}

	await saveRecord(sys, {
		product: "track",
		accountId: account.id,
		accountName: account.name,
		release: target,
		worker: names.worker,
		workerCreated: record?.workerCreated === true,
		database: names.database,
		databaseId,
		bucket: names.bucket,
		bucketCreated: record?.bucketCreated === true,
		address,
		steps: ["fetched", "deployed", "checked"],
		updatedAt: new Date(sys.now()).toISOString(),
	});

	return {
		ok: true,
		product: "track",
		from: current,
		to: target,
		account,
		address,
		worker: names.worker,
		database: { name: names.database, id: databaseId },
		bucket: names.bucket,
		updatedNow: true,
		migrations: pending,
		checks,
	};
}
