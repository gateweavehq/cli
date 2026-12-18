import { type ChildProcess, spawn } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { isAgent, plainEnv } from "./agent.ts";

export type StreamFilter = (stream: "stdout" | "stderr", chunk: string, flush?: boolean) => string;

export interface RunOptions {
	cwd: string;
	env?: Record<string, string | undefined>;
	/** Copies the child's output to stderr as it comes, besides returning it. */
	stream?: boolean;
	/** Filters streamed output before it reaches this process's stderr. */
	streamFilter?: StreamFilter;
	/**
	 * Written to the child's stdin, which is then closed. A secret travels this way only: never in
	 * an argument, which other users of the machine can read from the process list.
	 */
	input?: string;
	/** Kill the child when it writes nothing for this long. */
	idleTimeoutMs?: number;
	/** Kill the child after this long altogether. */
	timeoutMs?: number;
	/** How long cleanup may take before the child is reported as unconfirmed. */
	cleanupTimeoutMs?: number;
}

/** Why a child was stopped rather than left to answer. */
export type RunTimeout = "idle" | "overall";

export interface RunResult {
	status: number;
	stdout: string;
	stderr: string;
	timeout?: RunTimeout;
	/** For a timed-out child, whether its end was observed or only cleanup was attempted. */
	cleanup?: "confirmed" | "unconfirmed";
}

/** Process limits by kind of work: quick answers stay short; installs and deploys may be long. */
export const PROCESS_TIMEOUTS = {
	version: { idleTimeoutMs: 10_000, timeoutMs: 30_000 },
	listing: { idleTimeoutMs: 15_000, timeoutMs: 60_000 },
	clone: { idleTimeoutMs: 30_000, timeoutMs: 5 * 60_000 },
	install: { idleTimeoutMs: 2 * 60_000, timeoutMs: 20 * 60_000 },
	deploy: { idleTimeoutMs: 2 * 60_000, timeoutMs: 30 * 60_000 },
} as const;

export interface HttpResponse {
	status: number;
	headers: Record<string, string>;
	text: string;
}

export interface HttpRequest {
	method?: string;
	headers?: Record<string, string>;
	body?: string;
}

/**
 * Everything the commands do to the world outside the process, in one place, so tests can put a
 * fake in its stead that records each call and answers with canned output.
 */
export interface System {
	/** Starts a program without a shell, its arguments as an array. */
	run(command: string, args: string[], options: RunOptions): Promise<RunResult>;
	fetch(url: string, request?: HttpRequest): Promise<HttpResponse>;
	/** The result: the only thing that goes to stdout. */
	out(text: string): void;
	/** Progress, the plan and the product's own output. */
	err(text: string): void;
	/** Whether a person can answer a question on this terminal. */
	interactive: boolean;
	confirm(question: string): Promise<boolean>;
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	homedir: string;
	execPath: string;
	nodeVersion: string;
	sleep(ms: number): Promise<void>;
	now(): number;
	/** The folder the command was started in. A value a person must keep is never written there. */
	cwd?: string;
	/** Random bytes for a secret this tool makes itself; node:crypto's when unset. Tests set it. */
	random?: (bytes: number) => Uint8Array;
	/**
	 * Opens a new file a person is to keep; node:fs's `open` when unset. Tests wrap it to see the
	 * flags and the mode asked for, which Windows does not keep.
	 */
	openNew?: (path: string, flags: number, mode: number) => Promise<FileHandle>;
}

/**
 * What a child is started with: the given environment without the two settings that make a child
 * write what it is handed where this tool cannot filter it. NODE_DEBUG has Node print a process's
 * internals, the environment of what it starts included; WRANGLER_LOG_SANITIZE=false has Wrangler
 * keep request bodies, such as a secret's value, in its log file. Without it, Wrangler sanitises.
 */
export function childEnv(
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	// Windows matches names in any case, so they are compared in one. A child is also told not to
	// colour its output when this tool's caller asked for none.
	return Object.fromEntries(
		Object.entries(plainEnv(env)).filter(
			([name]) => !["NODE_DEBUG", "WRANGLER_LOG_SANITIZE"].includes(name.toUpperCase()),
		),
	);
}

const DEFAULT_CLEANUP_TIMEOUT_MS = 2_000;

type SpawnProcess = typeof spawn;

/**
 * One child process with bounded output and cleanup, separated from the rest of the system so a
 * test can give it a process that never closes. Cleanup failure is an outcome, not a hang.
 */
export function runProcess(
	command: string,
	args: string[],
	options: RunOptions,
	spawnProcess: SpawnProcess = spawn,
	platform: NodeJS.Platform = process.platform,
): Promise<RunResult> {
	return new Promise((resolve) => {
		const common = {
			cwd: options.cwd,
			env: childEnv(options.env ?? process.env),
			shell: false,
			windowsHide: true,
			// A group of its own lets a Unix timeout kill npx's grandchildren too.
			detached: platform !== "win32",
		} as const;
		// A child receives only the explicitly supplied input. Interactive prompts can read no input.
		const child =
			options.input === undefined
				? spawnProcess(command, args, { ...common, stdio: ["ignore", "pipe", "pipe"] })
				: spawnProcess(command, args, { ...common, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timeout: RunTimeout | undefined;
		let settled = false;
		let idleTimer: NodeJS.Timeout | undefined;
		let overallTimer: NodeJS.Timeout | undefined;
		let forceTimer: NodeJS.Timeout | undefined;
		let killer: ChildProcess | undefined;
		let treeCleanup: "pending" | "confirmed" | "failed" | undefined;
		let closeDuringCleanup: { code: number | null } | undefined;
		const clearTimers = () => {
			if (idleTimer) clearTimeout(idleTimer);
			if (overallTimer) clearTimeout(overallTimer);
			if (forceTimer) clearTimeout(forceTimer);
		};
		const releaseKiller = () => {
			if (!killer) return;
			killer.removeAllListeners();
			killer.unref();
			killer = undefined;
		};
		const releaseProcess = () => {
			releaseKiller();
			child.stdout.removeAllListeners();
			child.stderr.removeAllListeners();
			child.removeAllListeners();
			child.stdin?.destroy();
			child.stdout.destroy();
			child.stderr.destroy();
			child.unref();
		};
		const finish = (result: RunResult, release = false) => {
			if (settled) return;
			settled = true;
			clearTimers();
			clearCancellation();
			if (release) releaseProcess();
			resolve(result);
		};
		const writeReason = (reason: string) => {
			stderr = `${stderr}${stderr.endsWith("\n") || stderr === "" ? "" : "\n"}${reason}\n`;
			if (options.stream) {
				process.stderr.write(options.streamFilter?.("stderr", `${reason}\n`) ?? `${reason}\n`);
			}
		};
		const noteTimeout = (kind: RunTimeout) => {
			const limit = kind === "idle" ? options.idleTimeoutMs : options.timeoutMs;
			writeReason(
				kind === "idle"
					? `${command} produced no output for ${limit} ms; stopping it.`
					: `${command} ran for ${limit} ms; stopping it.`,
			);
		};
		function finishClose(code: number | null) {
			flush();
			const unconfirmedTree =
				timeout !== undefined && platform === "win32" && treeCleanup !== "confirmed";
			if (unconfirmedTree) {
				writeReason(
					`${command} did not confirm that its process tree stopped; a descendant may still be running. Check the deployment before retrying.`,
				);
			}
			finish(
				{
					status: timeout ? (timeout === "idle" ? -2 : -3) : (code ?? -1),
					stdout,
					stderr,
					...(timeout
						? {
								timeout,
								cleanup: unconfirmedTree ? ("unconfirmed" as const) : ("confirmed" as const),
							}
						: {}),
				},
				unconfirmedTree,
			);
		}

		const unconfirmed = () => {
			writeReason(
				`${command} did not confirm that it stopped; it may still be running. Check the deployment before retrying.`,
			);
			finish(
				{
					status: timeout === "idle" ? -2 : -3,
					stdout,
					stderr,
					...(timeout ? { timeout } : {}),
					cleanup: "unconfirmed",
				},
				true,
			);
		};
		const stopTree = (kind: RunTimeout) => {
			if (timeout || settled) return;
			timeout = kind;
			noteTimeout(kind);
			if (platform === "win32") {
				treeCleanup = "pending";
				if (child.pid) {
					// npx starts grandchildren, and only taskkill's tree walk reaches them on Windows.
					killer = spawnProcess("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
						stdio: "ignore",
						windowsHide: true,
					});
					const direct = () => {
						if (!settled) child.kill("SIGKILL");
					};
					const cleanupDone = (failed: boolean) => {
						treeCleanup = failed ? "failed" : "confirmed";
						if (failed) direct();
						releaseKiller();
						if (closeDuringCleanup) finishClose(closeDuringCleanup.code);
					};
					killer.on("error", () => cleanupDone(true));
					killer.on("close", (code) => cleanupDone(code !== 0));
				}
			} else if (child.pid) {
				try {
					process.kill(-child.pid, "SIGTERM");
				} catch {
					child.kill("SIGTERM");
				}
			}
			// The grace deadline settles even when no close event arrives. A kill attempt is not
			// confirmation; the caller must check what the half-finished process leaves behind.
			forceTimer = setTimeout(() => {
				try {
					if (platform === "win32") child.kill("SIGKILL");
					else if (child.pid) process.kill(-child.pid, "SIGKILL");
				} catch {
					// The child is already gone, or this final cleanup attempt failed too.
				}
				unconfirmed();
			}, options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS);
			forceTimer.unref();
		};
		const resetIdle = () => {
			if (!options.idleTimeoutMs) return;
			if (idleTimer) clearTimeout(idleTimer);
			idleTimer = setTimeout(() => stopTree("idle"), options.idleTimeoutMs);
			idleTimer.unref();
		};
		const cancel = (signal: "SIGINT" | "SIGTERM") => {
			if (child.pid) {
				try {
					if (platform === "win32") child.kill(signal);
					else process.kill(-child.pid, signal);
				} catch {
					// The child is already gone.
				}
			}
			process.removeListener(signal, cancel);
			process.kill(process.pid, signal);
		};
		process.once("SIGINT", cancel);
		process.once("SIGTERM", cancel);
		const clearCancellation = () => {
			process.removeListener("SIGINT", cancel);
			process.removeListener("SIGTERM", cancel);
		};
		if (options.timeoutMs) {
			overallTimer = setTimeout(() => stopTree("overall"), options.timeoutMs);
			overallTimer.unref();
		}
		resetIdle();
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			resetIdle();
			stdout += chunk;
			if (options.stream) {
				process.stderr.write(options.streamFilter?.("stdout", chunk) ?? chunk);
			}
		});
		child.stderr.on("data", (chunk: string) => {
			resetIdle();
			stderr += chunk;
			if (options.stream) {
				process.stderr.write(options.streamFilter?.("stderr", chunk) ?? chunk);
			}
		});
		const flush = () => {
			if (!options.stream || !options.streamFilter) return;
			for (const stream of ["stdout", "stderr"] as const) {
				process.stderr.write(options.streamFilter(stream, "", true));
			}
		};
		child.on("error", (error) => {
			flush();
			finish({ status: -1, stdout, stderr: String(error) });
		});
		child.on("close", (code) => {
			if (timeout && platform === "win32" && treeCleanup === "pending" && !settled) {
				closeDuringCleanup = { code };
				return;
			}
			finishClose(code);
		});
		if (options.input !== undefined && child.stdin) {
			// A child may exit or time out before it reads stdin.
			child.stdin.on("error", () => undefined);
			child.stdin.end(options.input);
		}
	});
}

export async function confirm(
	question: string,
	input: Readable,
	output: Writable,
): Promise<boolean> {
	if (input.readableEnded || input.destroyed) return false;
	const rl = createInterface({ input, output });
	try {
		const answer = await new Promise<string>((resolve) => {
			// At EOF readline closes without calling the question callback.
			rl.once("close", () => resolve(""));
			rl.question(question, resolve);
		});
		return /^y(es)?$/i.test(answer.trim());
	} finally {
		rl.close();
	}
}

export function realSystem(): System {
	return {
		run(command, args, options) {
			return runProcess(command, args, options);
		},
		async fetch(url, request = {}) {
			const response = await fetch(url, {
				method: request.method ?? "GET",
				headers: request.headers,
				body: request.body,
				redirect: "manual",
				signal: AbortSignal.timeout(15_000),
			});
			return {
				status: response.status,
				headers: Object.fromEntries(response.headers),
				text: await response.text(),
			};
		},
		out: (text) => process.stdout.write(text),
		err: (text) => process.stderr.write(text),
		// NO_DNA means nobody is there to answer, whatever the terminal is.
		interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY) && !isAgent(process.env),
		confirm: (question) => confirm(question, process.stdin, process.stderr),
		env: process.env,
		platform: process.platform,
		homedir: homedir(),
		execPath: process.execPath,
		nodeVersion: process.versions.node,
		sleep: (ms) => delay(ms),
		now: () => Date.now(),
		cwd: process.cwd(),
	};
}
