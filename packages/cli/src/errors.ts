/**
 * Every way a command can stop, with the exit code an agent can act on. The README lists them;
 * keep the two in step.
 */
export const EXIT = {
	unexpected: 1,
	usage: 2,
	requirement: 3,
	account: 4,
	"r2-off": 5,
	"name-taken": 6,
	"not-confirmed": 7,
	"deploy-failed": 8,
	"checks-failed": 9,
} as const;

/** In words, for the catalogue and the README table; keep them in step. */
export const EXIT_MEANINGS: Record<keyof typeof EXIT, string> = {
	unexpected: "Something unexpected, or doctor found a fail; the reason says what",
	usage: "Wrong usage: an unknown command or option, a bad name, a release that does not exist",
	requirement:
		"A requirement is missing: Node, git, npm, a Wrangler sign-in, or a list it could not read",
	account: "The account: several to choose from, or the one named is not reachable",
	"r2-off": "R2 is off in the account: turn it on, or use --no-attachments",
	"name-taken": "A planned name is taken by something this tool did not make; nothing was changed",
	"not-confirmed": "No yes: declined, no terminal, or NO_DNA without --yes; nothing was changed",
	"deploy-failed": "Fetching, installing or the product's own deploy failed",
	"checks-failed": "Deployed, but a check from outside failed, or the address is unknown",
};

export type ErrorKind = keyof typeof EXIT;

/** A stop with a reason in words. `code` is stable for scripts; `reason` is for people. */
export class CliError extends Error {
	readonly kind: ErrorKind;
	readonly code: string;
	/** More for a program to act on, added to the JSON error beside code and reason. */
	readonly details: Record<string, unknown>;

	constructor(
		kind: ErrorKind,
		code: string,
		reason: string,
		details: Record<string, unknown> = {},
	) {
		super(reason);
		this.kind = kind;
		this.code = code;
		this.details = details;
	}

	get exitCode(): number {
		return EXIT[this.kind];
	}
}
