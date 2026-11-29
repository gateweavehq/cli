import { spawn } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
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
	/**
	 * Written to the child's stdin, which is then closed. A secret travels this way only: never in
	 * an argument, which other users of the machine can read from the process list.
	 */
	input?: string;
}

export interface RunResult {
	status: number;
	stdout: string;
	stderr: string;
}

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
	// Windows matches names in any case, so they are compared in one.
	return Object.fromEntries(
		Object.entries(env).filter(
			([name]) => !["NODE_DEBUG", "WRANGLER_LOG_SANITIZE"].includes(name.toUpperCase()),
		),
	);
}

export function realSystem(): System {
	return {
		run(command, args, options) {
			return new Promise((resolve) => {
				const common = {
					cwd: options.cwd,
					env: childEnv(options.env ?? process.env),
					shell: false,
					windowsHide: true,
				} as const;
				// Nothing a child asks can be answered: this tool asks its one question itself. Only a
				// value given as input reaches its stdin.
				const child =
					options.input === undefined
						? spawn(command, args, { ...common, stdio: ["ignore", "pipe", "pipe"] })
						: spawn(command, args, { ...common, stdio: ["pipe", "pipe", "pipe"] });
				let stdout = "";
				let stderr = "";
				if (options.input !== undefined && child.stdin) {
					// A child that exits before reading its stdin must not take this process down with EPIPE.
					child.stdin.on("error", () => undefined);
					child.stdin.end(options.input);
				}
				child.stdout.setEncoding("utf8");
				child.stderr.setEncoding("utf8");
				child.stdout.on("data", (chunk: string) => {
					stdout += chunk;
					if (options.stream) {
						process.stderr.write(options.streamFilter?.("stdout", chunk) ?? chunk);
					}
				});
				child.stderr.on("data", (chunk: string) => {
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
					resolve({ status: -1, stdout, stderr: String(error) });
				});
				child.on("close", (code) => {
					flush();
					resolve({ status: code ?? -1, stdout, stderr });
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
		cwd: process.cwd(),
	};
}
