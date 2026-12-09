import { parseArgs } from "node:util";
import { COMMAND_LIST, COMMANDS } from "./commands.js";
import { connectIdTrack, describeConnect } from "./connect.ts";
import {
	type DeployTrackResult,
	deployId,
	deployTrack,
	withoutCredentials,
} from "./deploy-track.ts";
import { type DoctorTrackResult, doctorId, doctorTrack } from "./doctor-track.ts";
import { CliError } from "./errors.ts";
import { PRODUCTS } from "./products.ts";
import type { System } from "./system.ts";
import { type UpdateTrackResult, updateId, updateTrack } from "./update-track.ts";
import { version } from "./version.ts";

const USAGE = `Usage: gateweave deploy track [options]

Deploys Gateweave Track into your own Cloudflare account from a release, checks it from outside
and says what it created. It shows the account and everything it will create, and waits for a yes.

Options:
  --name <name>       Names the Worker, the D1 database and the R2 bucket (<name>-files).
                      Default: gateweave-track
  --release <vX.Y.Z>  A release of Track. Default: the newest.
  --account <id>      The Cloudflare account, when the sign-in reaches several.
                      Default: CLOUDFLARE_ACCOUNT_ID.
  --no-attachments    Deploy without the R2 bucket: attached files are off.
  --no-account-name   Print only the Cloudflare account id, never its name.
  --yes               Create without asking. Needed when there is no terminal.
  --json              Print the result, or the failure, as one JSON object on stdout.
  --help              Show this.
  --version           Print the version.
`;

const UPDATE_USAGE = `Usage: gateweave update track [options]

Brings a Track deployment to a newer release, keeping the names of its Worker, database and bucket.
It shows the account, both releases, the migrations and the release notes it finds, and waits for a yes.

Options:
  --name <name>       The record's Worker. Default: gateweave-track
  --to <vX.Y.Z>       The release to reach. Default: the newest.
  --account <id>      The Cloudflare account, when the sign-in reaches several.
                      Default: CLOUDFLARE_ACCOUNT_ID.
  --from <vX.Y.Z>     The present release of a deployment this tool did not record.
  --worker <name>     The existing Worker of such a deployment.
  --database <name>   Its existing D1 database.
  --bucket <name>     Its existing R2 bucket, or use --no-attachments.
  --no-attachments    The deployment has no R2 bucket.
  --yes               Update without asking. Needed when there is no terminal.
  --json              Print the result, or the failure, as one JSON object on stdout.
  --help              Show this.
`;

const DOCTOR_USAGE = `Usage: gateweave doctor track [options]

Says what is wrong with a Track deployment, in words. It reads and changes nothing in your
Cloudflare account, and never shows a secret's value.

It works from the record \`gateweave deploy track\` keeps or, for a deployment made another way (the
Deploy button, a clone), from --name and --url.

Options:
  --name <name>       The Worker, and the D1 database of the same name. Default: gateweave-track
  --url <address>     The address to check from outside. Default: the record's.
  --account <id>      The Cloudflare account, when the sign-in reaches several.
                      Default: CLOUDFLARE_ACCOUNT_ID.
  --json              Print the findings as a JSON array on stdout.
  --help              Show this.

Each finding is ok, warn or fail. The exit code is 1 when there is a fail, else 0.
`;

const CONNECT_USAGE = `Usage: gateweave connect id track [options]

Connects a Track deployment to an ID deployment, so Track signs people in through ID. It turns on
ID's OpenID Connect provider, registers Track with ID's own apps:add and gives Track the client.
It shows both deployments and every setting it will set, by name, and waits for a yes.

Options:
  --id-url <address>        ID's address, which becomes the issuer for good. Default: the record's.
  --track-url <address>     Track's address, for its redirect URIs. Default: the record's.
  --keep-secret-at <path>   Writes OIDC_PAIRWISE_SECRET, the one value you must keep, to this new
                            file outside the working directory. Without it the value is shown once
                            on the terminal. Needed with --json, and without a terminal.
  --id-name <name>          The recorded ID Worker, when the account has several.
  --track-name <name>       The recorded Track Worker, when the account has several.
  --account <id>            The Cloudflare account, when the sign-in reaches several.
                            Default: CLOUDFLARE_ACCOUNT_ID.
  --no-account-name         Print only the Cloudflare account id, never its name. Addresses
                            are still shown, so an account named after its workers.dev
                            subdomain shows through a workers.dev address.
  --yes                     Make the changes without asking. Needed when there is no terminal.
  --json                    Print the result, or the failure, as one JSON object on stdout.
  --help                    Show this.
`;

/** The options only `connect id track` takes. */
const CONNECT_ONLY = ["id-url", "track-url", "keep-secret-at", "id-name", "track-name"];

function deployUsage(product: (typeof PRODUCTS)[keyof typeof PRODUCTS]): string {
	if (product.key === "track") return USAGE;
	return `Usage: gateweave deploy id [options]

Deploys Gateweave ID into your own Cloudflare account from a release, checks it from outside
and says what it created. It shows the account and everything it will create, and waits for a yes.

Options:
  --name <name>       Names the Worker, the D1 database and the logout Queue (<name>-logouts).
                      Default: gateweave-id
  --release <vX.Y.Z>  A release of ID. Default: the newest.
  --account <id>      The Cloudflare account, when the sign-in reaches several.
                      Default: CLOUDFLARE_ACCOUNT_ID.
  --no-account-name   Print only the Cloudflare account id, never its name.
  --yes               Create without asking. Needed when there is no terminal.
  --json              Print the result, or the failure, as one JSON object on stdout.
  --help              Show this.
  --version           Print the version.
`;
}

function updateUsage(product: (typeof PRODUCTS)[keyof typeof PRODUCTS]): string {
	if (product.key === "track") return UPDATE_USAGE;
	return `Usage: gateweave update id [options]

Brings an ID deployment to a newer release, keeping the names of its Worker, database and queue.
It shows the account, both releases, the migrations and the release notes it finds, and waits for a yes.

Options:
  --name <name>       The record's Worker. Default: gateweave-id
  --to <vX.Y.Z>       The release to reach. Default: the newest.
  --account <id>      The Cloudflare account, when the sign-in reaches several.
                      Default: CLOUDFLARE_ACCOUNT_ID.
  --from <vX.Y.Z>     The present release of a deployment this tool did not record.
  --worker <name>     The existing Worker of such a deployment.
  --database <name>   Its existing D1 database.
  --queue <name>      Its existing logout Queue.
  --yes               Update without asking. Needed when there is no terminal.
  --json              Print the result, or the failure, as one JSON object on stdout.
  --help              Show this.
`;
}

function doctorUsage(product: (typeof PRODUCTS)[keyof typeof PRODUCTS]): string {
	if (product.key === "track") return DOCTOR_USAGE;
	return `Usage: gateweave doctor id [options]

Says what is wrong with an ID deployment, in words. It reads and changes nothing in your
Cloudflare account, and never shows a secret's value.

Options:
  --name <name>       The Worker, and the D1 database of the same name. Default: gateweave-id
  --url <address>     The address to check from outside. Default: the record's.
  --account <id>      The Cloudflare account, when the sign-in reaches several.
                      Default: CLOUDFLARE_ACCOUNT_ID.
  --json              Print the findings as a JSON array on stdout.
  --help              Show this.

Each finding is ok, warn or fail. The exit code is 1 when there is a fail, else 0.
`;
}

// Worker and bucket names allow lowercase letters, digits and dashes; the bucket adds "-files"
// and must stay within 63 characters.
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,55}[a-z0-9])?$/;

function describe(result: DeployTrackResult): string {
	const account = result.account.name ?? `account ${result.account.id}`;
	const lines = [
		`${PRODUCTS[result.product].label} ${result.release} is ${result.deployedNow ? "deployed" : "already deployed"} in ${account}.`,
		"",
		`  Address              ${result.address}`,
		`  Worker               ${result.worker}`,
		`  D1 database          ${result.database.name}  (${result.database.id ?? "id unknown"})`,
		`  R2 bucket            ${result.bucket ?? "none: attachments off"}`,
		...(result.product === "id" ? [`  Queue                ${result.queue}`] : []),
		`  Durable Objects      ${result.durableObjects.join(", ")}`,
		`  Secret               ${PRODUCTS[result.product].generatedSecret} is set; its value is never shown.`,
		"",
		...result.checks.map((check) => `  ok  ${check.name}`),
		"",
		`Next: ${result.next}`,
	];
	return `${lines.join("\n")}\n`;
}

function describeUpdate(result: UpdateTrackResult): string {
	if (!result.updatedNow) {
		// A deployment this tool did not make, already at the release given with --from, is returned
		// before anything is looked up: it has no address and no database id.
		const given = result.address === null && result.database.id === null;
		const done =
			result.checks.length > 0
				? `The checks from outside ran and all ${result.checks.length} passed.`
				: "No checks from outside were run.";
		const lines = [
			given
				? `${PRODUCTS[result.product].label} ${result.to} is already the release of ${result.worker}, as given with --from; nothing was deployed or checked.`
				: `${PRODUCTS[result.product].label} ${result.to} is already deployed on ${result.worker}; nothing was deployed. ${done}`,
			...(result.checks.length > 0
				? ["", ...result.checks.map((check) => `  ok  ${check.name}`)]
				: []),
		];
		return `${lines.join("\n")}\n`;
	}
	const lines = [
		`${PRODUCTS[result.product].label} is updated from ${result.from} to ${result.to} in ${result.account.name}.`,
		"",
		`  Address              ${result.address}`,
		`  Worker               ${result.worker}  (kept)`,
		`  D1 database          ${result.database.name}  (${result.database.id ?? "id unknown"}; kept)`,
		...(result.product === "track"
			? [`  R2 bucket            ${result.bucket ?? "none: attachments off"}  (kept)`]
			: [`  Queue                ${result.queue}  (kept)`]),
		`  Migrations           ${result.migrations.length ? result.migrations.join(", ") : "none"}`,
		"",
		...result.checks.map((check) => `  ok  ${check.name}`),
	];
	return `${lines.join("\n")}\n`;
}

const MARK = { ok: "ok  ", warn: "WARN", fail: "FAIL" } as const;

function describeDoctor(result: DoctorTrackResult, label = "Track"): string {
	const lines = [`${label} in ${result.account.name} (${result.account.id}):`, ""];
	for (const { status, message, fix } of result.findings) {
		lines.push(`  ${MARK[status]}  ${message}`);
		if (fix) lines.push(`        Fix: ${fix}`);
	}
	const count = (status: string) =>
		result.findings.filter((found) => found.status === status).length;
	lines.push("", `${count("fail")} to fix, ${count("warn")} to look at, ${count("ok")} fine.`);
	return `${lines.join("\n")}\n`;
}

/** Runs the command line and returns its exit code. */
export async function main(argv: string[], sys: System): Promise<number> {
	let json = argv.includes("--json");
	const fail = (error: CliError): number => {
		// Whatever address a reason holds, read or given, goes without a name and password.
		const reason = withoutCredentials(error.message);
		if (json) sys.out(`${JSON.stringify({ ok: false, code: error.code, reason })}\n`);
		else sys.err(`gateweave: ${reason}\n`);
		return error.exitCode;
	};

	try {
		let parsed: ReturnType<typeof parse>;
		try {
			parsed = parse(argv);
		} catch (error) {
			throw new CliError("usage", "usage", `${(error as Error).message}\n\n${USAGE}`);
		}
		const { values, positionals } = parsed;
		json = values.json === true;
		const command = positionals.join(" ");
		const commandSpec = COMMANDS.find((known) => known.name === command);
		const connect = commandSpec?.kind === "connect";
		const doctor = commandSpec?.kind === "doctor";
		const update = commandSpec?.kind === "update";
		const product = commandSpec?.product === "id" ? PRODUCTS.id : PRODUCTS.track;
		const deployProduct = commandSpec?.kind === "deploy" ? product : undefined;
		if (values.version) {
			sys.out(`${version()}\n`);
			return 0;
		}
		const usageOf = () => {
			if (connect) return CONNECT_USAGE;
			if (doctor) return doctorUsage(product);
			return update ? updateUsage(product) : deployUsage(product);
		};
		if (!commandSpec && (command !== "" || !values.help)) {
			throw new CliError(
				"usage",
				"usage",
				`This version knows these commands: ${COMMAND_LIST.map((known) => `\`gateweave ${known}\``)
					.join(", ")
					.replace(/, ([^,]*)$/, " and $1")}.\n\n${USAGE}`,
			);
		}
		if (values.help) {
			sys.err(usageOf());
			return 0;
		}
		if (!commandSpec) {
			throw new CliError("usage", "usage", USAGE);
		}
		// Another command's options are refused, not ignored, so a typo cannot pass for a choice.
		const connectForeign = [
			"name",
			"url",
			"release",
			"to",
			"from",
			"worker",
			"database",
			"bucket",
			"queue",
			"no-attachments",
		];
		const foreignOptions = connect
			? connectForeign
			: doctor
				? [
						...CONNECT_ONLY,
						"release",
						"no-attachments",
						"no-account-name",
						"yes",
						"to",
						"from",
						"worker",
						"database",
						"bucket",
						"queue",
					]
				: update
					? [
							...CONNECT_ONLY,
							"url",
							"release",
							"no-account-name",
							...(product.key === "track" ? ["queue"] : ["bucket", "no-attachments"]),
						]
					: [...CONNECT_ONLY, "url", "to", "from", "worker", "database", "bucket", "queue"];
		const foreign = foreignOptions.filter(
			(option) => values[option as keyof typeof values] !== undefined,
		);
		if (foreign.length > 0) {
			throw new CliError(
				"usage",
				"usage",
				`\`gateweave ${command}\` has no option --${foreign[0]}.\n\n${usageOf()}`,
			);
		}
		// Node prints what it hands a child, the environment with the Cloudflare API token included,
		// once NODE_DEBUG names child_process. It reads NODE_DEBUG as it starts, so it cannot be
		// unset from here: the run stops instead.
		if (
			Object.entries(sys.env).some(([key, value]) => key.toUpperCase() === "NODE_DEBUG" && value)
		) {
			throw new CliError(
				"requirement",
				"node-debug-set",
				"NODE_DEBUG is set, which makes Node print what this tool hands the programs it starts, the Cloudflare API token included. Run it again without NODE_DEBUG.",
			);
		}
		for (const option of ["id-name", "track-name"] as const) {
			const given = values[option];
			if (given !== undefined && !NAME.test(given)) {
				throw new CliError(
					"usage",
					"bad-name",
					`"${given}" given with --${option} cannot name a Worker: use lowercase letters, digits and dashes.`,
				);
			}
		}
		if (connect) {
			const result = await connectIdTrack(sys, {
				idUrl: values["id-url"],
				trackUrl: values["track-url"],
				keepSecretAt: values["keep-secret-at"],
				idName: values["id-name"],
				trackName: values["track-name"],
				account: values.account,
				accountName: values["no-account-name"] !== true,
				yes: values.yes === true,
				json,
			});
			sys.out(json ? `${JSON.stringify(result)}\n` : describeConnect(result));
			return 0;
		}
		const name = values.name ?? product.defaultName;
		if (!NAME.test(name)) {
			throw new CliError(
				"usage",
				"bad-name",
				`"${name}" cannot name a Worker and a bucket: use lowercase letters, digits and dashes, at most 57 characters, not starting or ending with a dash.`,
			);
		}
		if (doctor) {
			if (values.url !== undefined && !/^https?:\/\/[^\s/]+/.test(values.url)) {
				// A value with an @ may hold a name and password, so it is not repeated.
				throw new CliError(
					"usage",
					"bad-url",
					`${values.url.includes("@") ? "--url" : `"${values.url}"`} is not an address: use https://<host>.`,
				);
			}
			const found = await (commandSpec.product === "id" ? doctorId : doctorTrack)(sys, {
				name,
				account: values.account,
				url: values.url,
			});
			sys.out(json ? `${JSON.stringify(found.findings)}\n` : describeDoctor(found, product.label));
			return found.findings.some(({ status }) => status === "fail") ? 1 : 0;
		}
		if (update) {
			const result = await (commandSpec.product === "id" ? updateId : updateTrack)(sys, {
				name,
				to: values.to,
				account: values.account,
				yes: values.yes === true,
				from: values.from,
				worker: values.worker,
				database: values.database,
				bucket: values.bucket,
				queue: values.queue,
				attachments: values["no-attachments"] !== true,
			});
			sys.out(json ? `${JSON.stringify(result)}\n` : describeUpdate(result));
			return 0;
		}
		if (!deployProduct) throw new Error(`The command ${commandSpec.name} has no implementation.`);
		const result = await (commandSpec.product === "id" ? deployId : deployTrack)(sys, {
			name,
			release: values.release,
			account: values.account,
			attachments: values["no-attachments"] !== true,
			yes: values.yes === true,
			accountName: values["no-account-name"] !== true,
		});
		sys.out(json ? `${JSON.stringify(result)}\n` : describe(result));
		return 0;
	} catch (error) {
		if (error instanceof CliError) return fail(error);
		return fail(new CliError("unexpected", "unexpected", (error as Error).message));
	}
}

function parse(argv: string[]) {
	return parseArgs({
		args: argv,
		allowPositionals: true,
		strict: true,
		options: {
			name: { type: "string" },
			url: { type: "string" },
			release: { type: "string" },
			to: { type: "string" },
			from: { type: "string" },
			worker: { type: "string" },
			database: { type: "string" },
			bucket: { type: "string" },
			queue: { type: "string" },
			account: { type: "string" },
			"id-url": { type: "string" },
			"track-url": { type: "string" },
			"keep-secret-at": { type: "string" },
			"id-name": { type: "string" },
			"track-name": { type: "string" },
			"no-attachments": { type: "boolean" },
			"no-account-name": { type: "boolean" },
			yes: { type: "boolean", short: "y" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
			version: { type: "boolean" },
		},
	});
}
