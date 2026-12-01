import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export type StreamFilter = (stream: "stdout" | "stderr", chunk: string, flush?: boolean) => string;

export interface RunOptions {
	cwd: string;
	env?: Record<string, string | undefined>;
	/** Copies the child's output to stderr as it comes, besides returning it. */
	stream?: boolean;
	/** Filters streamed output before it reaches this process's stderr. */
	streamFilter?: StreamFilter;
	/** Kill the child when it writes nothing for this long. */
	idleTimeoutMs?: number;
	/** Kill the child after this long altogether. */
	timeoutMs?: number;
}

/** Why a child was stopped rather than left to answer. */
export type RunTimeout = "idle" | "overall";

export interface RunResult {
	status: number;
	stdout: string;
	stderr: string;
	timeout?: RunTimeout;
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
}

export function realSystem(): System {
	return {
		run(command, args, options) {
			return new Promise((resolve) => {
				const child = spawn(command, args, {
					cwd: options.cwd,
					env: options.env ?? process.env,
					shell: false,
					// Nothing a child asks can be answered: this tool asks its one question itself.
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
					// A group of its own lets a Unix timeout kill npx's grandchildren too.
					detached: process.platform !== "win32",
				});
				let stdout = "";
				let stderr = "";
				let timeout: RunTimeout | undefined;
				let settled = false;
				let idleTimer: NodeJS.Timeout | undefined;
				let overallTimer: NodeJS.Timeout | undefined;
				let forceTimer: NodeJS.Timeout | undefined;
				const clearTimers = () => {
					if (idleTimer) clearTimeout(idleTimer);
					if (overallTimer) clearTimeout(overallTimer);
					if (forceTimer) clearTimeout(forceTimer);
				};
				const finish = (result: RunResult) => {
					if (settled) return;
					settled = true;
					clearTimers();
					clearCancellation();
					resolve(result);
				};
				const noteTimeout = (kind: RunTimeout) => {
					const limit = kind === "idle" ? options.idleTimeoutMs : options.timeoutMs;
					const reason =
						kind === "idle"
							? `${command} produced no output for ${limit} ms; stopping it.`
							: `${command} ran for ${limit} ms; stopping it.`;
					stderr = `${stderr}${stderr.endsWith("\n") || stderr === "" ? "" : "\n"}${reason}\n`;
					if (options.stream) {
						process.stderr.write(options.streamFilter?.("stderr", `${reason}\n`) ?? `${reason}\n`);
					}
				};
				const stopTree = (kind: RunTimeout) => {
					if (timeout || settled) return;
					timeout = kind;
					noteTimeout(kind);
					if (process.platform === "win32") {
						if (child.pid) {
							// npx starts grandchildren, and only taskkill's tree walk reaches them on Windows.
							const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
								stdio: "ignore",
								windowsHide: true,
							});
							const direct = () => {
								child.kill("SIGKILL");
							};
							killer.on("error", direct);
							killer.on("close", (code) => {
								if (code !== 0) direct();
							});
						}
					} else if (child.pid) {
						try {
							process.kill(-child.pid, "SIGTERM");
						} catch {
							child.kill("SIGTERM");
						}
					}
					// Cleanup itself is bounded too: even a taskkill that cannot start or a Unix process
					// group that ignores TERM cannot leave this promise waiting for close forever.
					forceTimer = setTimeout(() => {
						try {
							if (process.platform === "win32") child.kill("SIGKILL");
							else if (child.pid) process.kill(-child.pid, "SIGKILL");
						} catch {
							// The child is already gone.
						}
					}, 2_000);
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
							if (process.platform === "win32") child.kill(signal);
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
					flush();
					finish({
						status: timeout ? (timeout === "idle" ? -2 : -3) : (code ?? -1),
						stdout,
						stderr,
						...(timeout ? { timeout } : {}),
					});
				});
			});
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
		interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
		async confirm(question) {
			const rl = createInterface({ input: process.stdin, output: process.stderr });
			try {
				const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
				return /^y(es)?$/i.test(answer.trim());
			} finally {
				rl.close();
			}
		},
		env: process.env,
		platform: process.platform,
		homedir: homedir(),
		execPath: process.execPath,
		nodeVersion: process.versions.node,
		sleep: (ms) => delay(ms),
		now: () => Date.now(),
	};
}
