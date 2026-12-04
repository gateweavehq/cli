import { mkdir, open, readFile, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { CliError } from "./errors.ts";
import { configDir } from "./paths.ts";
import type { System } from "./system.ts";

interface Holder {
	pid: number;
	host: string;
	startedAt: string;
}

/** Whether a process of this machine is running. EPERM: it is, only someone else's. */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function holderOf(text: string): Holder | null {
	try {
		const held = JSON.parse(text) as Partial<Holder>;
		return typeof held.pid === "number" &&
			typeof held.host === "string" &&
			typeof held.startedAt === "string"
			? (held as Holder)
			: null;
	} catch {
		return null;
	}
}

/**
 * One run of a command at a time: an exclusive lock file beside the record. A lock that is there
 * is never cleared by this tool, however old, and whether or not its process still runs: a run
 * stops, says who holds it, and leaves the file to the person, who alone can tell that no run is
 * going. Returns the release, which removes only this run's own lock.
 */
export async function takeLock(sys: System, command: string): Promise<() => Promise<void>> {
	const dir = configDir(sys);
	await mkdir(dir, { recursive: true });
	const path = join(dir, `${command}.lock`);
	const mine = JSON.stringify({
		pid: process.pid,
		host: hostname(),
		startedAt: new Date(Date.now()).toISOString(),
	} satisfies Holder);
	try {
		const handle = await open(path, "wx", 0o600);
		try {
			await handle.writeFile(mine);
		} finally {
			await handle.close();
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EEXIST") {
			throw new CliError(
				"requirement",
				"lock-unwritable",
				`Could not take the lock ${path} (${code ?? "error"}).`,
			);
		}
		const held = holderOf((await readFile(path, "utf8").catch(() => null)) ?? "");
		const who = held
			? `It was taken by process ${held.pid} on ${held.host}, at ${held.startedAt}; ${
					held.host !== hostname()
						? "that is another machine, so whether it still runs cannot be told here"
						: isAlive(held.pid)
							? "a process with that id is running on this machine now"
							: "no process with that id is running on this machine now"
				}.`
			: "Who took it cannot be read from it.";
		throw new CliError(
			"requirement",
			"run-in-progress",
			`Another \`gateweave ${command.replaceAll("-", " ")}\` may be running: its lock ${path} is there. ${who} Two at once could both make ID's pairwise secret or both register Track, so this one stops; nothing was changed. This tool never removes a lock it did not take. Delete ${path} yourself only once you are sure no such run is going, then run this again.`,
		);
	}
	return async () => {
		// Only its own lock: a file someone replaced meanwhile stays.
		const now = await readFile(path, "utf8").catch(() => null);
		if (now === mine) await rm(path, { force: true });
	};
}
