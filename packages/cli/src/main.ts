import { parseArgs } from "node:util";
import { isAgent } from "./agent.ts";
import { catalogue, commandListText, usageOf as usageText } from "./catalogue.ts";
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

/** The options only `connect id track` takes. */
const CONNECT_ONLY = ["id-url", "track-url", "keep-secret-at", "id-name", "track-name"];

const usageFor = (command: string) => usageText(command);

/**
 * The help to show next to a usage error: the usage of the command the arguments name, or the
 * list of every command when they name none. It used to be deploy track's help whatever was
 * typed, which made one command look like the whole tool.
 */
function usageForArgs(argv: string[]): string {
	const named = COMMANDS.find(({ name }) => {
		const words = name.split(" ");
		return argv.some((_, start) => words.every((word, offset) => argv[start + offset] === word));
	});
	return named ? usageFor(named.name) : commandListText();
}

// Cloudflare resource names allow lowercase letters, digits and dashes and stay within 63
// characters. A deployment's base name must leave room for the longest suffix its product adds.
const NAME_SHAPE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const RESOURCE_NAME_LIMIT = 63;

function isWorkerName(name: string): boolean {
	return NAME_SHAPE.test(name) && name.length <= RESOURCE_NAME_LIMIT;
}

function deploymentNameLimit(product: (typeof PRODUCTS)[keyof typeof PRODUCTS]): number {
	const suffix = Math.max(product.bucket?.suffix.length ?? 0, product.queue?.suffix.length ?? 0);
	return RESOURCE_NAME_LIMIT - suffix;
}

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
	// NO_DNA makes JSON the default; an explicit --json or --no-json wins over it.
	const agent = isAgent(sys.env);
	let json = argv.includes("--json") || (agent && !argv.includes("--no-json"));
	const fail = (error: CliError): number => {
		// Whatever address a reason holds, read or given, goes without a name and password.
		const reason = withoutCredentials(error.message);
		if (json) {
			// stdout keeps the object it always had, with any details a program can act on added.
			// stderr gets the same object as one line, the last line of it.
			const body = `${JSON.stringify({ ok: false, code: error.code, reason, ...error.details })}\n`;
			sys.out(body);
			sys.err(body);
		} else sys.err(`gateweave: ${reason}\n`);
		return error.exitCode;
	};

	try {
		let parsed: ReturnType<typeof parse>;
		try {
			parsed = parse(argv);
		} catch (error) {
			throw new CliError("usage", "usage", `${(error as Error).message}\n\n${usageForArgs(argv)}`);
		}
		const { values, positionals } = parsed;
		if (values.json && values["no-json"]) {
			throw new CliError("usage", "usage", "--json and --no-json cannot be given together.");
		}
		json = values.json === true || (agent && values["no-json"] !== true);
		if (positionals[0] === "help") {
			const target = positionals.slice(1).join(" ");
			const known = target === "" ? undefined : COMMANDS.find(({ name }) => name === target);
			if (target !== "" && !known) {
				throw new CliError(
					"usage",
					"usage",
					`\`gateweave ${target}\` is not a command: ${COMMAND_LIST.join(", ")}.`,
				);
			}
			if (json) sys.out(`${JSON.stringify(catalogue(version(), known?.name))}\n`);
			// The list goes to stdout, so `gateweave help | less` shows it.
			else if (!known) sys.out(commandListText());
			else sys.err(usageFor(known.name));
			return 0;
		}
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
			return usageFor(commandSpec?.name ?? "deploy track");
		};
		// `gateweave`, `gateweave --help`: the same command list as `gateweave help`. Only output
		// options may come with it; anything else without a command is a mistake, said below.
		const onlyOutputOptions = Object.keys(values).every((option) =>
			["help", "json", "no-json"].includes(option),
		);
		if (command === "" && onlyOutputOptions) {
			sys.out(json ? `${JSON.stringify(catalogue(version()))}\n` : commandListText());
			return 0;
		}
		if (command === "") {
			throw new CliError("usage", "usage", `Options need a command.\n\n${commandListText()}`);
		}
		if (!commandSpec) {
			throw new CliError(
				"usage",
				"usage",
				`This version knows these commands: ${COMMAND_LIST.map((known) => `\`gateweave ${known}\``)
					.join(", ")
					.replace(
						/, ([^,]*)$/,
						" and $1",
					)}.\nRun \`gateweave help\` for what each one does, or \`gateweave <command> --help\` for its options.`,
			);
		}
		if (values.help) {
			// The catalogue holds the same options as the text, so an agent reads it instead.
			if (json) sys.out(`${JSON.stringify(catalogue(version(), commandSpec?.name))}\n`);
			// One command's help stays on stderr, unlike the command list (stdout since 0.3.1):
			// 0.3.0 shipped it there, so scripts may rely on it, and the packed-package check in
			// packages/cli/scripts/release.mjs fails when it moves. Moving it is an output change
			// for CHANGELOG.md.
			else sys.err(usageOf());
			return 0;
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
					: [
							...CONNECT_ONLY,
							"url",
							"to",
							"from",
							"worker",
							"database",
							"bucket",
							"queue",
							// ID has no R2 bucket, so deploy id has nothing for --no-attachments to mean.
							...(product.key === "id" ? ["no-attachments"] : []),
						];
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
			if (given !== undefined && !isWorkerName(given)) {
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
		const nameLimit = deploymentNameLimit(product);
		if (!isWorkerName(name) || name.length > nameLimit) {
			const limitingResource = product.key === "id" ? "logout Queue" : "files bucket";
			throw new CliError(
				"usage",
				"bad-name",
				`"${name}" cannot name a Worker and its ${limitingResource}: use lowercase letters, digits and dashes, at most ${nameLimit} characters for ${product.label}, not starting or ending with a dash.`,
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
			"no-json": { type: "boolean" },
			help: { type: "boolean", short: "h" },
			version: { type: "boolean" },
		},
	});
}
