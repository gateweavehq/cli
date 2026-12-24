import { EXIT, EXIT_MEANINGS } from "./errors.ts";

/**
 * Each command and its options, once. The help text (`--help`) and the machine-readable catalogue
 * (`gateweave help --json`) are both made from this, so they cannot say different things.
 */
interface OptionSpec {
	/** With its dashes: `--name`. */
	flag: string;
	/** The value's placeholder, as the help shows it: `<name>`. Absent for a switch. */
	arg?: string;
	short?: string;
	/** What it is when not given, in words. */
	default?: string;
	/** The environment variable that stands for it when not given. */
	env?: string;
	/** The help's lines, as they are printed beside the option. */
	description: string[];
}

export interface CommandSpec {
	name: string;
	/** The one-line purpose, for the catalogue. */
	summary: string;
	/** The help's text above the options, after the usage line. */
	intro: string;
	/** The help's text below the options. */
	outro?: string;
	/** The width of the column that holds the options' names. */
	column: number;
	options: OptionSpec[];
}

const ACCOUNT: OptionSpec = {
	flag: "--account",
	arg: "<id>",
	env: "CLOUDFLARE_ACCOUNT_ID",
	description: [
		"The Cloudflare account, when the sign-in reaches several.",
		"Default: CLOUDFLARE_ACCOUNT_ID.",
	],
};
const NO_ACCOUNT_NAME: OptionSpec = {
	flag: "--no-account-name",
	description: ["Print only the Cloudflare account id, never its name."],
};
const NO_ATTACHMENTS: OptionSpec = {
	flag: "--no-attachments",
	description: ["Deploy without the R2 bucket: attached files are off."],
};
const yes = (verb: string): OptionSpec => ({
	flag: "--yes",
	short: "-y",
	description: [`${verb} without asking. Needed when there is no terminal.`],
});
const JSON_RESULT: OptionSpec = {
	flag: "--json",
	description: ["Print the result, or the failure, as one JSON object on stdout."],
};
const NO_JSON: OptionSpec = {
	flag: "--no-json",
	description: ["Print text even when NO_DNA is set, which makes --json the default."],
};
const HELP: OptionSpec = { flag: "--help", short: "-h", description: ["Show this."] };
const VERSION: OptionSpec = { flag: "--version", description: ["Print the version."] };
const NAME_WORKER: OptionSpec = {
	flag: "--name",
	arg: "<name>",
	description: ["The record's Worker. Default: gateweave-track"],
	default: "gateweave-track",
};
const FROM: OptionSpec = {
	flag: "--from",
	arg: "<vX.Y.Z>",
	description: ["The present release of a deployment this tool did not record."],
};
const WORKER: OptionSpec = {
	flag: "--worker",
	arg: "<name>",
	description: ["The existing Worker of such a deployment."],
};
const DATABASE: OptionSpec = {
	flag: "--database",
	arg: "<name>",
	description: ["Its existing D1 database."],
};
const TO: OptionSpec = {
	flag: "--to",
	arg: "<vX.Y.Z>",
	description: ["The release to reach. Default: the newest."],
	default: "the newest release",
};
const RELEASE = (product: string): OptionSpec => ({
	flag: "--release",
	arg: "<vX.Y.Z>",
	description: [`A release of ${product}. Default: the newest.`],
	default: "the newest release",
});

const deployIntro = (label: string) =>
	`Deploys Gateweave ${label} into your own Cloudflare account from a release, checks it from outside
and says what it created. It shows the account and everything it will create, and waits for a yes.`;
const updateIntro = (label: string, kept: string) =>
	`Brings ${label} deployment to a newer release, keeping the names of its ${kept}.
It shows the account, both releases, the migrations and the release notes it finds, and waits for a yes.`;
const doctorOutro =
	"Each finding is ok, warn or fail. The exit code is 1 when there is a fail, else 0.";

const doctorOptions = (defaultName: string): OptionSpec[] => [
	{
		flag: "--name",
		arg: "<name>",
		description: [`The Worker, and the D1 database of the same name. Default: ${defaultName}`],
		default: defaultName,
	},
	{
		flag: "--url",
		arg: "<address>",
		description: ["The address to check from outside. Default: the record's."],
		default: "the record's address",
	},
	ACCOUNT,
	{ flag: "--json", description: ["Print the findings as a JSON array on stdout."] },
	NO_JSON,
	HELP,
];

export const COMMAND_SPECS: readonly CommandSpec[] = [
	{
		name: "deploy track",
		summary: "Deploy Track into your Cloudflare account and check it from outside.",
		intro: deployIntro("Track"),
		column: 20,
		options: [
			{
				flag: "--name",
				arg: "<name>",
				description: [
					"Names the Worker, the D1 database and the R2 bucket (<name>-files).",
					"Default: gateweave-track",
				],
				default: "gateweave-track",
			},
			RELEASE("Track"),
			ACCOUNT,
			NO_ATTACHMENTS,
			NO_ACCOUNT_NAME,
			yes("Create"),
			JSON_RESULT,
			NO_JSON,
			HELP,
			VERSION,
		],
	},
	{
		name: "deploy id",
		summary: "Deploy ID into your Cloudflare account and check it from outside.",
		intro: deployIntro("ID"),
		column: 20,
		options: [
			{
				flag: "--name",
				arg: "<name>",
				description: [
					"Names the Worker, the D1 database and the logout Queue (<name>-logouts).",
					"Default: gateweave-id",
				],
				default: "gateweave-id",
			},
			RELEASE("ID"),
			ACCOUNT,
			NO_ACCOUNT_NAME,
			yes("Create"),
			JSON_RESULT,
			NO_JSON,
			HELP,
			VERSION,
		],
	},
	{
		name: "doctor track",
		summary: "Say what is wrong with a Track deployment, in words. Changes nothing.",
		intro: `Says what is wrong with a Track deployment, in words. It reads and changes nothing in your
Cloudflare account, and never shows a secret's value.

It works from the record \`gateweave deploy track\` keeps or, for a deployment made another way (the
Deploy button, a clone), from --name and --url.`,
		outro: doctorOutro,
		column: 20,
		options: doctorOptions("gateweave-track"),
	},
	{
		name: "doctor id",
		summary: "Say what is wrong with an ID deployment, in words. Changes nothing.",
		intro: `Says what is wrong with an ID deployment, in words. It reads and changes nothing in your
Cloudflare account, and never shows a secret's value.`,
		outro: doctorOutro,
		column: 20,
		options: doctorOptions("gateweave-id"),
	},
	{
		name: "update track",
		summary: "Bring a Track deployment to a newer release, keeping its names.",
		intro: updateIntro("a Track", "Worker, database and bucket"),
		column: 20,
		options: [
			NAME_WORKER,
			TO,
			ACCOUNT,
			FROM,
			WORKER,
			DATABASE,
			{
				flag: "--bucket",
				arg: "<name>",
				description: ["Its existing R2 bucket, or use --no-attachments."],
			},
			{ flag: "--no-attachments", description: ["The deployment has no R2 bucket."] },
			yes("Update"),
			JSON_RESULT,
			NO_JSON,
			HELP,
		],
	},
	{
		name: "update id",
		summary: "Bring an ID deployment to a newer release, keeping its names.",
		intro: updateIntro("an ID", "Worker, database and queue"),
		column: 20,
		options: [
			{
				...NAME_WORKER,
				default: "gateweave-id",
				description: ["The record's Worker. Default: gateweave-id"],
			},
			TO,
			ACCOUNT,
			FROM,
			WORKER,
			DATABASE,
			{ flag: "--queue", arg: "<name>", description: ["Its existing logout Queue."] },
			yes("Update"),
			JSON_RESULT,
			NO_JSON,
			HELP,
		],
	},
	{
		name: "connect id track",
		summary: "Connect a Track deployment to an ID deployment, so Track signs people in through ID.",
		intro: `Connects a Track deployment to an ID deployment, so Track signs people in through ID. It turns on
ID's OpenID Connect provider, registers Track with ID's own apps:add and gives Track the client.
It shows both deployments and every setting it will set, by name, and waits for a yes.`,
		column: 26,
		options: [
			{
				flag: "--id-url",
				arg: "<address>",
				default: "the record's address",
				description: ["ID's address, which becomes the issuer for good. Default: the record's."],
			},
			{
				flag: "--track-url",
				arg: "<address>",
				default: "the record's address",
				description: ["Track's address, for its redirect URIs. Default: the record's."],
			},
			{
				flag: "--keep-secret-at",
				arg: "<path>",
				description: [
					"Writes OIDC_PAIRWISE_SECRET, the one value you must keep, to this new",
					"file outside the working directory. Without it the value is shown once",
					"on the terminal. Needed with --json, and without a terminal.",
				],
			},
			{
				flag: "--id-name",
				arg: "<name>",
				description: ["The recorded ID Worker, when the account has several."],
			},
			{
				flag: "--track-name",
				arg: "<name>",
				description: ["The recorded Track Worker, when the account has several."],
			},
			{
				...ACCOUNT,
				description: [
					"The Cloudflare account, when the sign-in reaches several.",
					"Default: CLOUDFLARE_ACCOUNT_ID.",
				],
			},
			{
				flag: "--no-account-name",
				description: [
					"Print only the Cloudflare account id, never its name. Addresses",
					"are still shown, so an account named after its workers.dev",
					"subdomain shows through a workers.dev address.",
				],
			},
			yes("Make the changes"),
			JSON_RESULT,
			NO_JSON,
			HELP,
		],
	},
];

function optionLabel(option: OptionSpec): string {
	return option.arg ? `${option.flag} ${option.arg}` : option.flag;
}

/** The text `--help` prints for a command. */
export function usageOf(name: string): string {
	const spec = COMMAND_SPECS.find((known) => known.name === name);
	if (!spec) throw new Error(`No usage for ${name}.`);
	const lines = spec.options.flatMap((option) =>
		option.description.map((text, index) => {
			const label = index === 0 ? optionLabel(option) : "";
			return `  ${label.padEnd(spec.column)}${text}`.trimEnd();
		}),
	);
	return `Usage: gateweave ${spec.name} [options]

${spec.intro}

Options:
${lines.join("\n")}
${spec.outro ? `\n${spec.outro}\n` : ""}`;
}

/**
 * What `gateweave help`, `gateweave --help` and a bare `gateweave` print: every command with its
 * summary, so nobody takes the first command for the whole tool.
 */
export function commandListText(): string {
	const column = Math.max(...COMMAND_SPECS.map((spec) => spec.name.length)) + 3;
	const rows = COMMAND_SPECS.map((spec) => `  ${spec.name.padEnd(column)}${spec.summary}`);
	return `Usage: gateweave <command> [options]

Commands:
${rows.join("\n")}

Run \`gateweave <command> --help\` for one command's options, or \`gateweave help --json\` for all of them as JSON.
`;
}

/** What `gateweave help --json` prints: everything an agent needs to call this tool. */
export function catalogue(version: string, only?: string) {
	const specs = only ? COMMAND_SPECS.filter((spec) => spec.name === only) : COMMAND_SPECS;
	return {
		ok: true as const,
		name: "gateweave",
		version,
		commands: specs.map((spec) => ({
			name: spec.name,
			summary: spec.summary,
			options: spec.options.map((option) => ({
				flag: option.flag,
				short: option.short ?? null,
				value: option.arg ?? null,
				default: option.default ?? null,
				env: option.env ?? null,
				description: option.description.join(" "),
			})),
		})),
		environment: [
			{
				name: "NO_DNA",
				description:
					"Set and not empty: JSON output by default, never a question, errors as JSON on stderr. Never stands for --yes.",
			},
			{
				name: "NO_COLOR",
				description: "Set and not empty: no colours, here or in the programs this starts.",
			},
			{
				name: "CLOUDFLARE_ACCOUNT_ID",
				description: "The Cloudflare account, when --account is not given.",
			},
		],
		exitCodes: [
			{ code: 0, name: "success", meaning: "Done, or already done" },
			...Object.entries(EXIT).map(([kind, code]) => ({
				code,
				name: kind,
				meaning: EXIT_MEANINGS[kind as keyof typeof EXIT],
			})),
		],
	};
}
