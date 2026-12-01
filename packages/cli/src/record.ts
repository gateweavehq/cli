import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CliError } from "./errors.ts";
import { configDir } from "./paths.ts";
import type { System } from "./system.ts";

export const STEPS = ["fetched", "deployed", "checked"] as const;
export type Step = (typeof STEPS)[number];

/**
 * What this tool made, so a second run can tell its own resources from someone else's and finish
 * what is left. It holds names and ids only: there is no field for a secret, and none may be added.
 */
export interface DeploymentRecord {
	product: "track" | "id";
	accountId: string;
	accountName: string;
	release: string;
	worker: string;
	/** True once the Worker was seen after the plan showed its name free. Records before this flag was written omit it. */
	workerCreated?: boolean;
	/** The update command may remember a deployment the person named without claiming its resources. */
	external?: boolean;
	database: string;
	databaseId: string | null;
	bucket: string | null;
	/** True once the bucket was seen after the plan showed its name free. Records before this flag was written omit it. */
	bucketCreated?: boolean;
	queue: string | null;
	/** The queue found after Wrangler reported creating it. Older records have no queue id. */
	queueId?: string | null;
	address: string | null;
	steps: Step[];
	updatedAt: string;
}

export const RECORD_FIELDS: readonly (keyof DeploymentRecord)[] = [
	"product",
	"accountId",
	"accountName",
	"release",
	"worker",
	"workerCreated",
	"external",
	"database",
	"databaseId",
	"bucket",
	"bucketCreated",
	"queue",
	"queueId",
	"address",
	"steps",
	"updatedAt",
];

interface RecordFile {
	version: 1;
	deployments: DeploymentRecord[];
}

export function recordPath(sys: System): string {
	return join(configDir(sys), "deployments.json");
}

async function readAll(sys: System): Promise<RecordFile> {
	try {
		const file = JSON.parse(await readFile(recordPath(sys), "utf8")) as RecordFile;
		return { version: 1, deployments: Array.isArray(file.deployments) ? file.deployments : [] };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, deployments: [] };
		// Whatever else stops the read (a folder in its place, no permission) is the same stop. The
		// error's own text quotes JSON or a path, so it is not passed on.
		throw new CliError(
			"requirement",
			"record-unreadable",
			`The record of deployments, ${recordPath(sys)}, could not be read${error instanceof SyntaxError ? ": it is not valid JSON" : ""}.`,
		);
	}
}

export async function findRecord(
	sys: System,
	accountId: string,
	worker: string,
	product: DeploymentRecord["product"] = "track",
): Promise<DeploymentRecord | undefined> {
	const { deployments } = await readAll(sys);
	return deployments.find(
		(record) =>
			record.product === product && record.accountId === accountId && record.worker === worker,
	);
}

/** Saves a record, keeping only the known fields, so nothing else can slip into the file. */
export async function saveRecord(sys: System, record: DeploymentRecord): Promise<void> {
	const file = await readAll(sys);
	const clean = Object.fromEntries(
		RECORD_FIELDS.map((field) => [
			field,
			field === "external" ? record.external === true : record[field],
		]),
	) as unknown as DeploymentRecord;
	const others = file.deployments.filter(
		(other) =>
			!(
				other.product === clean.product &&
				other.accountId === clean.accountId &&
				other.worker === clean.worker
			),
	);
	const path = recordPath(sys);
	await mkdir(configDir(sys), { recursive: true });
	// Written beside and moved into place, so an interrupted write never leaves half a record.
	await writeFile(
		`${path}.tmp`,
		`${JSON.stringify({ version: 1, deployments: [...others, clean] }, null, "\t")}\n`,
	);
	await rename(`${path}.tmp`, path);
}
