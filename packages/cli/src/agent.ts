/**
 * NO_DNA (https://no-dna.org): when the variable is set and not empty, the caller is not a person.
 * Every question this tool could ask is then answered with an error instead, and its output is
 * structured. This is the one place that reads it. It never stands for a yes.
 */
export function isAgent(env: Record<string, string | undefined>): boolean {
	return !!env.NO_DNA;
}

/** NO_COLOR (https://no-color.org) counts when it is set and not empty, as NO_DNA does. */
export function colorAllowed(env: Record<string, string | undefined>, tty: boolean): boolean {
	return tty && !env.NO_COLOR && !isAgent(env) && env.TERM !== "dumb";
}

/**
 * Whether a spinner, a progress bar or any output that redraws a line may be written. Nothing in
 * this tool does so today; anything added later asks here first, so a log or an agent never gets
 * carriage returns.
 */
export function animationAllowed(env: Record<string, string | undefined>, tty: boolean): boolean {
	return tty && !isAgent(env) && !env.CI && env.TERM !== "dumb";
}

/** The settings a child (Wrangler, pnpm) reads to decide on colour, in step with this tool's. */
export function plainEnv(
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	if (!isAgent(env) && !env.NO_COLOR) return env;
	return Object.fromEntries([
		...Object.entries(env).filter(([name]) => !["FORCE_COLOR", "CLICOLOR_FORCE"].includes(name)),
		["NO_COLOR", "1"],
	]);
}
