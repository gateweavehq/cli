import assert from "node:assert/strict";
import { test } from "node:test";
import {
	backchannelLogoutUri,
	callbackUri,
	readClientIds,
	sqlString,
	trackRegistrationSql,
} from "../src/registration.ts";

// The query runs on D1, which is SQLite. node:sqlite (Node 22.5 and later) runs the very text this
// tool sends, against the columns of ID's oauth_client that it reads.
type Database = {
	exec(sql: string): void;
	prepare(sql: string): { all(): unknown[] };
};
let open: (() => Database) | null = null;
let missing = "";
try {
	const { DatabaseSync } = await import("node:sqlite");
	open = () => new DatabaseSync(":memory:") as unknown as Database;
} catch (error) {
	missing = `node:sqlite is not in Node ${process.versions.node}: ${(error as Error).message}`;
}

/** The columns of ID's `oauth_client` (migrations/0001) the query reads, as ID declares them. */
const SCHEMA = `CREATE TABLE oauth_client (
	id text PRIMARY KEY NOT NULL,
	client_id text NOT NULL,
	redirect_uris text NOT NULL,
	backchannel_logout_uri text,
	reference_id text,
	metadata text
)`;

/** A row as ID's apps:add writes it: the URIs as a JSON list, the app id in the metadata. */
function insert(
	db: Database,
	row: {
		clientId: string;
		uris: string[];
		logoutUri?: string;
		app?: string;
		workspace?: string;
		metadata?: string;
	},
) {
	const metadata =
		row.metadata ??
		JSON.stringify(
			row.workspace ? { app: row.clientId, workspace: row.workspace } : { app: row.app },
		);
	db.exec(
		`INSERT INTO "oauth_client" ("id", "client_id", "redirect_uris", "backchannel_logout_uri", "reference_id", "metadata") VALUES (${[
			sqlString(`row-${row.clientId}`),
			sqlString(row.clientId),
			sqlString(JSON.stringify(row.uris)),
			row.logoutUri ? sqlString(row.logoutUri) : "NULL",
			row.workspace ? sqlString(row.workspace) : "NULL",
			sqlString(metadata),
		].join(", ")});`,
	);
}

function lookup(db: Database, trackAddress: string): string[] {
	return db
		.prepare(trackRegistrationSql(callbackUri(trackAddress)))
		.all()
		.map((row) => (row as { client_id: string }).client_id);
}

const TRACK = "https://track.example.com";

test("the registration query finds Track's own row and nothing else", {
	skip: open ? false : missing,
}, () => {
	const db = (open as () => Database)();
	db.exec(SCHEMA);
	// Nothing registered: nothing found.
	assert.deepEqual(lookup(db, TRACK), []);
	insert(db, { clientId: "track-client", app: "track", uris: [callbackUri(TRACK)] });
	// Another first-party app with the same callback is not Track.
	insert(db, { clientId: "other-app", app: "wiki", uris: [callbackUri(TRACK)] });
	// A workspace's own app with the same callback is not Track either.
	insert(db, { clientId: "workspace-app", workspace: "org-1", uris: [callbackUri(TRACK)] });
	// A longer URI on the same host is another URI.
	insert(db, {
		clientId: "longer-uri",
		app: "track",
		uris: [`${callbackUri(TRACK)}/more`, `${TRACK}/api/auth/callback/oidcx`],
	});
	// A row whose metadata is not JSON is passed over, and does not fail the query.
	insert(db, { clientId: "broken", uris: [callbackUri(TRACK)], metadata: "{not json" });
	assert.deepEqual(lookup(db, TRACK), ["track-client"]);
	// Another Track elsewhere is not this one.
	assert.deepEqual(lookup(db, "https://track.other.example.com"), []);
});

test("the registration query returns matching rows even without a logout URI", {
	skip: open ? false : missing,
}, () => {
	const db = (open as () => Database)();
	db.exec(SCHEMA);
	const logoutUri = backchannelLogoutUri(TRACK);
	insert(db, { clientId: "first", app: "track", uris: [callbackUri(TRACK)], logoutUri });
	insert(db, { clientId: "second", app: "track", uris: [callbackUri(TRACK)] });
	const rows = db.prepare(`${trackRegistrationSql(callbackUri(TRACK))} ORDER BY client_id`).all();
	assert.deepEqual(
		rows.map((row) => ({ ...(row as object) })),
		[
			{ client_id: "first", backchannel_logout_uri: logoutUri },
			{ client_id: "second", backchannel_logout_uri: null },
		],
	);
});

test("the registration query takes an address with quotes as text", {
	skip: open ? false : missing,
}, () => {
	const db = (open as () => Database)();
	db.exec(SCHEMA);
	const quoted = "https://it's.example.com";
	insert(db, { clientId: "quoted", app: "track", uris: [callbackUri(quoted)] });
	insert(db, { clientId: "plain", app: "track", uris: [callbackUri(TRACK)] });
	assert.deepEqual(lookup(db, quoted), ["quoted"]);
	// What would end the string and widen the query finds nothing, and changes nothing.
	assert.deepEqual(lookup(db, "https://x') OR 1=1 OR ('"), []);
	assert.deepEqual(lookup(db, `https://x'; DELETE FROM oauth_client; --`), []);
	assert.deepEqual(lookup(db, TRACK), ["plain"]);
});

test("Wrangler's answer is read as client ids, or not at all", () => {
	assert.deepEqual(readClientIds(JSON.stringify([{ results: [{ client_id: "a" }] }])), ["a"]);
	assert.deepEqual(readClientIds(JSON.stringify([{ results: [] }])), []);
	assert.equal(readClientIds("not json"), null);
	assert.equal(readClientIds(JSON.stringify([{ success: true }])), null);
	assert.equal(readClientIds(JSON.stringify([{ results: [{ client_id: 7 }] }])), null);
});
