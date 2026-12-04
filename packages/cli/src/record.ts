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

export const CONNECTION_STEPS = ["registered", "connected", "checked"] as const;
export type ConnectionStep = (typeof CONNECTION_STEPS)[number];

/**
 * What `gateweave connect id track` connected: which Track signs in through which ID, and the
 * client id ID gave it. The client id is not a secret. There is no field for the client secret or
 * the pairwise secret, and none may be added.
 */
export interface ConnectionRecord {
	kind: "id-track";
	accountId: string;
	idWorker: string;
	trackWorker: string;
	/** ID's issuer, the origin of its BETTER_AUTH_URL, which Track's OIDC_ISSUER names. */
	issuer: string;
	trackAddress: string;
	/** The OIDC_PROVIDER_NAME this tool set, or null when Track already had one and kept it. */
	providerName: string | null;
	clientId: string | null;
	/**
	 * The Track settings this tool set for that client, by name. Only what is named here may be said
	 * to come from this tool: a secret cannot be read back to tell.
	 */
	trackSet?: string[];
	/** Track settings whose put was tried and never confirmed. They are not this tool's. */
	trackPending?: string[];
	steps: ConnectionStep[];
	updatedAt: string;
}

export const CONNECTION_FIELDS: readonly (keyof ConnectionRecord)[] = [
	"kind",
	"accountId",
	"idWorker",
	"trackWorker",
	"issuer",
	"trackAddress",
	"providerName",
	"clientId",
	"trackSet",
	"trackPending",
	"steps",
	"updatedAt",
];

interface RecordFile {
	version: 1;
	deployments: DeploymentRecord[];
	connections: ConnectionRecord[];
}

export function recordPath(sys: System): string {
	return join(configDir(sys), "deployments.json");
}

async function readAll(sys: System): Promise<RecordFile> {
	try {
		const file = JSON.parse(await readFile(recordPath(sys), "utf8")) as RecordFile;
		return {
			version: 1,
			deployments: Array.isArray(file.deployments) ? file.deployments : [],
			connections: Array.isArray(file.connections) ? file.connections : [],
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { version: 1, deployments: [], connections: [] };
		}
		// Whatever else stops the read (a folder in its place, no permission) is the same stop. The
		// error's own text quotes JSON or a path, so it is not passed on.
		throw new CliError(
			"requirement",
			"record-unreadable",
			`The record of deployments, ${recordPath(sys)}, could not be read${error instanceof SyntaxError ? ": it is not valid JSON" : ""}.`,
		);
	}
}

async function writeAll(sys: System, file: RecordFile): Promise<void> {
	const path = recordPath(sys);
	await mkdir(configDir(sys), { recursive: true });
	// Written beside and moved into place, so an interrupted write never leaves half a record.
	await writeFile(`${path}.tmp`, `${JSON.stringify(file, null, "\t")}\n`);
	await rename(`${path}.tmp`, path);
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

/** Every recorded deployment of a product in an account. */
export async function listRecords(
	sys: System,
	accountId: string,
	product: DeploymentRecord["product"],
): Promise<DeploymentRecord[]> {
	const { deployments } = await readAll(sys);
	return deployments.filter(
		(record) => record.product === product && record.accountId === accountId,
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
	await writeAll(sys, { ...file, deployments: [...others, clean] });
}

/** The recorded connections in an account that name this ID Worker or this Track Worker. */
export async function findConnections(
	sys: System,
	accountId: string,
	match: { idWorker?: string; trackWorker?: string },
): Promise<ConnectionRecord[]> {
	const { connections } = await readAll(sys);
	return connections.filter(
		(connection) =>
			connection.accountId === accountId &&
			(match.idWorker === undefined || connection.idWorker === match.idWorker) &&
			(match.trackWorker === undefined || connection.trackWorker === match.trackWorker),
	);
}

/** Saves a connection, keeping only the known fields, so no secret can slip into the file. */
export async function saveConnection(sys: System, connection: ConnectionRecord): Promise<void> {
	const file = await readAll(sys);
	const clean = Object.fromEntries(
		CONNECTION_FIELDS.map((field) => [field, connection[field]]),
	) as unknown as ConnectionRecord;
	const others = file.connections.filter(
		(other) =>
			!(
				other.accountId === clean.accountId &&
				other.idWorker === clean.idWorker &&
				other.trackWorker === clean.trackWorker
			),
	);
	await writeAll(sys, { ...file, connections: [...others, clean] });
}
