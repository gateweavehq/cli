import { json } from "./deploy-track.ts";

/** The app id Track is registered under with ID's `apps:add`, as in ID's own example. */
export const TRACK_APP = "track";

/** Where ID sends someone back to Track after sign-in, as Track's self-hosting guide names it. */
export function callbackUri(trackAddress: string): string {
	return `${trackAddress}/api/auth/callback/oidc`;
}

/** Where ID tells Track that someone signed out of ID. */
export function backchannelLogoutUri(trackAddress: string): string {
	return `${trackAddress}/api/auth/backchannel-logout/oidc`;
}

/** A text as an SQL string literal, its quotes doubled, as ID's own apps:add writes its values. */
export function sqlString(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The one query this tool runs on ID's database: the first-party apps registered as Track with
 * Track's redirect URI. apps:add stores the URIs as a JSON list and the app id in `metadata`.
 * json_quote makes the whole URI the thing matched, so a longer URI on the same host does not
 * count; the app id keeps another app with the same callback from being taken for Track; and a
 * `metadata` that is not JSON is passed over instead of failing the whole query.
 */
export function trackRegistrationSql(redirectUri: string): string {
	return [
		"SELECT client_id, backchannel_logout_uri FROM oauth_client",
		"WHERE reference_id IS NULL",
		`AND (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.app') END) = ${sqlString(TRACK_APP)}`,
		`AND instr(redirect_uris, json_quote(${sqlString(redirectUri)})) > 0`,
	].join(" ");
}

/** Keep rows with an unproven logout URI so connect cannot mistake them for an empty result. */
export function readTrackRegistrations(
	stdout: string,
): { clientId: string; logoutUri: unknown }[] | null {
	try {
		const answer =
			json<{ results?: { client_id?: unknown; backchannel_logout_uri?: unknown }[] }[]>(stdout);
		const rows = answer[0]?.results;
		if (!Array.isArray(rows)) return null;
		const registrations = [];
		for (const { client_id, backchannel_logout_uri } of rows) {
			if (typeof client_id !== "string") return null;
			registrations.push({ clientId: client_id, logoutUri: backchannel_logout_uri });
		}
		return registrations;
	} catch {
		return null;
	}
}

/** The client ids in Wrangler's `d1 execute --json` answer, or null when it cannot be read. */
export function readClientIds(stdout: string): string[] | null {
	return readTrackRegistrations(stdout)?.map(({ clientId }) => clientId) ?? null;
}
