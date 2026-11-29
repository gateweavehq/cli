import { link, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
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

/** A lock older than this is taken for one whose run ended without removing it. */
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists, it is only someone else's.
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
 * One run of a command at a time: an exclusive lock file beside the record. A second run is
 * refused in words. A lock whose process has ended on this machine, or that is hours old, is stale:
 * it is moved aside and checked to be the one judged stale before it is removed, so two runs that
 * both find it stale cannot remove a lock a third has just taken. Returns the release.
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
	const busy = (held: Holder | null) =>
		new CliError(
			"requirement",
			"run-in-progress",
			`Another \`gateweave ${command.replaceAll("-", " ")}\` is running${held ? ` (process ${held.pid} on ${held.host}, since ${held.startedAt})` : ""}. Two at once could both make ID's pairwise secret or both register Track, so this one stops; nothing was changed. Run it again when the other has finished. If none is running, remove ${path}.`,
		);

	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const handle = await open(path, "wx", 0o600);
			try {
				await handle.writeFile(mine);
			} finally {
				await handle.close();
			}
			return async () => {
				// Only its own lock: one a later run took after this one's was cleared stays.
				const now = await readFile(path, "utf8").catch(() => null);
				if (now === mine) await rm(path, { force: true });
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new CliError(
					"requirement",
					"lock-unwritable",
					`Could not take the lock ${path} (${(error as NodeJS.ErrnoException).code ?? "error"}).`,
				);
			}
		}
		const text = await readFile(path, "utf8").catch(() => null);
		if (text === null) continue; // Removed meanwhile: try again.
		const held = holderOf(text);
		const age = await stat(path).then(
			(found) => Date.now() - found.mtimeMs,
			() => 0,
		);
		const ended = held !== null && held.host === hostname() && !isAlive(held.pid);
		// A lock that cannot be read is one being written: it is stale only once it is old.
		if (!ended && age < STALE_AFTER_MS) throw busy(held);
		const aside = `${path}.stale-${process.pid}-${Date.now()}`;
		try {
			await rename(path, aside);
		} catch {
			continue; // Another run moved it first.
		}
		const moved = await readFile(aside, "utf8").catch(() => null);
		if (moved !== text) {
			// A live lock was taken between the read and the move: put it back, never remove it.
			await link(aside, path).catch(() => undefined);
			await rm(aside, { force: true });
			throw busy(holderOf(moved ?? ""));
		}
		await rm(aside, { force: true });
	}
	throw busy(null);
}
