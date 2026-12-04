import { PRODUCTS, type ProductDescription } from "./products.ts";
import type { HttpResponse, System } from "./system.ts";

export interface CheckResult {
	name: string;
	ok: boolean;
	detail: string;
}

interface Check {
	/** Stable, for the findings of `gateweave doctor`. */
	id: string;
	name: string;
	request(address: string): {
		path: string;
		method?: string;
		headers?: Record<string, string>;
		body?: string;
	};
	/** Null when it passed, else what was wrong. */
	judge(response: HttpResponse): string | null;
}

/**
 * The checks in Track's smoke tests (apps/web/smoke/deployment.spec.ts) that need no browser, made
 * with plain HTTP. They sign in to nothing and change nothing.
 */
const CHECKS: Check[] = [
	{
		id: "sign-in-page",
		name: "the sign-in page answers and is Track's",
		request: () => ({ path: "/login" }),
		judge: ({ status, text }) => {
			if (status !== 200) return `answered ${status}`;
			return /<title>[^<]*Gateweave Track[^<]*<\/title>/.test(text)
				? null
				: "answered 200, but not with Track's sign-in page";
		},
	},
	{
		id: "accounts",
		name: "accounts are looked up",
		request: (address) => ({
			path: "/api/auth/sign-in/email",
			method: "POST",
			headers: { origin: new URL(address).origin, "content-type": "application/json" },
			body: JSON.stringify({
				email: "deploy-check@example.invalid",
				password: "not-a-real-password",
			}),
		}),
		judge: ({ status }) =>
			status === 401 || status === 403 ? null : `answered ${status}, not 401 or 403`,
	},
	{
		id: "sync-gateway",
		name: "the sync gateway turns away a request without a session",
		request: () => ({ path: "/api/sync/deploy-check/snapshot" }),
		judge: ({ status }) => (status === 401 ? null : `answered ${status}, not 401`),
	},
	{
		id: "mcp-endpoint",
		name: "the MCP endpoint turns away a request without a token",
		request: () => ({
			path: "/mcp",
			method: "POST",
			headers: {
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		}),
		// MCP is only there once BETTER_AUTH_URL pins the address; until then it is not found.
		judge: ({ status, headers }) => {
			if (status === 404) return null;
			if (status === 401 && /^Bearer /.test(headers["www-authenticate"] ?? "")) return null;
			return `answered ${status}, not 401 with a Bearer challenge or 404`;
		},
	},
];

const ACCOUNT_CHECK: Check = {
	id: "accounts",
	name: "accounts are looked up",
	request: (address) => ({
		path: "/api/auth/sign-in/email",
		method: "POST",
		headers: { origin: new URL(address).origin, "content-type": "application/json" },
		body: JSON.stringify({
			email: "deploy-check@example.invalid",
			password: "not-a-real-password",
		}),
	}),
	judge: ({ status }) =>
		status === 401 || status === 403 ? null : `answered ${status}, not 401 or 403`,
};

const ID_CHECKS: Check[] = [
	{
		id: "sign-up-page",
		name: "the sign-up page answers and is ID's",
		request: () => ({ path: "/signup" }),
		judge: ({ status, text }) => {
			if (status !== 200) return `answered ${status}`;
			return /<title>[^<]*Gateweave ID[^<]*<\/title>/.test(text)
				? null
				: "answered 200, but not with ID's sign-up page";
		},
	},
	ACCOUNT_CHECK,
];

const IMPLEMENTED_CHECKS = new Map(
	[...CHECKS, ...ID_CHECKS].map((check) => [check.id, check] as const),
);

function checksFor(product: ProductDescription): Check[] {
	return product.outsideChecks.map((id) => {
		const check = IMPLEMENTED_CHECKS.get(id);
		if (!check) throw new Error(`unknown outside check ${id}`);
		return check;
	});
}

export const CHECK_NAMES = CHECKS.map(({ name }) => name);
export const CHECK_IDS = CHECKS.map(({ id }) => id);

export function checkIdsFor(product: ProductDescription): string[] {
	return checksFor(product).map(({ id }) => id);
}

/**
 * Whether `/mcp` is on: it answers 401 with a Bearer challenge once `BETTER_AUTH_URL` pins the
 * address, and 404 before. Null when it answered neither, or not at all.
 */
export async function mcpIsOn(sys: System, address: string): Promise<boolean | null> {
	const check = CHECKS.find(({ id }) => id === "mcp-endpoint");
	if (!check) return null;
	const { path, ...request } = check.request(address);
	try {
		const { status, headers } = await sys.fetch(new URL(path, address).href, request);
		if (status === 404) return false;
		return status === 401 && /^Bearer /.test(headers["www-authenticate"] ?? "") ? true : null;
	} catch {
		return null;
	}
}

/** ID's provider name on Track's button, as in "Continue with Gateweave ID". */
export const ID_PROVIDER_NAME = "Gateweave ID";

/**
 * The issuer in ID's `/.well-known/openid-configuration`, which answers only while BETTER_AUTH_URL
 * and OIDC_PAIRWISE_SECRET are both set. Null when it does not answer with one.
 */
export async function discoveredIssuer(sys: System, address: string): Promise<string | null> {
	try {
		const response = await sys.fetch(new URL("/.well-known/openid-configuration", address).href);
		if (response.status !== 200) return null;
		const issuer = (JSON.parse(response.text) as { issuer?: unknown } | null)?.issuer;
		return typeof issuer === "string" && issuer !== "" ? issuer : null;
	} catch {
		return null;
	}
}

/** Track publishes the MCP resource from BETTER_AUTH_URL in its public OAuth metadata. */
export async function confirmsTrackResource(sys: System, address: string): Promise<boolean> {
	try {
		const response = await sys.fetch(
			new URL("/.well-known/oauth-protected-resource", address).href,
			{
				method: "GET",
			},
		);
		if (response.status !== 200) return false;
		const resource = (JSON.parse(response.text) as { resource?: unknown } | null)?.resource;
		return resource === `${address}/mcp`;
	} catch {
		return false;
	}
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Text as the page shows it: HTML's character references decoded, by name for the five a page
 * escapes text with, and by number. "Acme &amp; Co" reads "Acme & Co". One pass, so "&amp;lt;"
 * is "&lt;", as a browser shows it.
 */
export function decodeEntities(text: string): string {
	return text.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (whole, dec, hex, name) => {
		if (name !== undefined) return ENTITIES[name] ?? whole;
		const code = Number.parseInt(dec ?? hex, dec !== undefined ? 10 : 16);
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

/**
 * The names on the provider buttons of Track's sign-in page, other than GitHub's. Track shows its
 * OpenID Connect button only while OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are all set.
 * Null when the page did not answer.
 */
export async function providerButtons(sys: System, address: string): Promise<string[] | null> {
	try {
		const page = await sys.fetch(new URL("/login", address).href);
		if (page.status !== 200) return null;
		return [...page.text.matchAll(/>\s*Continue with ([^<]+?)\s*</g)]
			.map((match) => decodeEntities(match[1] ?? ""))
			.filter((name) => name !== "" && name !== "GitHub");
	} catch {
		return null;
	}
}

/**
 * The issuer Track names, as its sign-in page's Content-Security-Policy shows it: Track allows
 * pictures from GitHub and from the origin of its OIDC_ISSUER, and from nowhere else. The setting
 * itself is a secret, which cannot be read back; this is how it shows from outside. An empty list
 * when the policy names none, null when the page or its policy could not be had.
 */
export async function pagePolicyIssuers(sys: System, address: string): Promise<string[] | null> {
	try {
		const page = await sys.fetch(new URL("/login", address).href);
		const policy = Object.entries(page.headers).find(
			([name]) => name.toLowerCase() === "content-security-policy",
		)?.[1];
		if (page.status !== 200 || !policy) return null;
		const images = policy
			.split(";")
			.map((directive) => directive.trim().split(/\s+/))
			.find(([name]) => name === "img-src");
		if (!images) return null;
		return images
			.slice(1)
			.filter((source) => /^https?:\/\//.test(source))
			.filter((source) => source !== "https://avatars.githubusercontent.com");
	} catch {
		return null;
	}
}

/**
 * Runs every check against the address, retrying each for up to `withinMs` while a new
 * `workers.dev` address comes up.
 */
export async function checkFromOutside(
	sys: System,
	address: string,
	withinMs = 120_000,
	product: ProductDescription = PRODUCTS.track,
): Promise<CheckResult[]> {
	const deadline = sys.now() + withinMs;
	const results: CheckResult[] = [];
	for (const check of checksFor(product)) {
		const { path, ...request } = check.request(address);
		let problem = "not tried";
		for (;;) {
			try {
				problem = check.judge(await sys.fetch(new URL(path, address).href, request)) ?? "";
			} catch (error) {
				problem = `no answer (${(error as Error).message})`;
			}
			if (problem === "" || sys.now() >= deadline) break;
			await sys.sleep(5_000);
		}
		results.push({ name: check.name, ok: problem === "", detail: problem || "passed" });
	}
	return results;
}
