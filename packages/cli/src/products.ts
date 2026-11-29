export type ProductKey = "track" | "id";

export interface QueueResource {
	/** The producer binding in `wrangler.jsonc`; a consumer names the same queue. */
	binding: string;
	/** Added to the deployment's name. */
	suffix: string;
}

export interface BucketResource {
	binding: string;
	suffix: string;
}

/** What the CLI needs to know about a product, as data rather than a code path per product. */
export interface ProductDescription {
	key: ProductKey;
	label: string;
	repository: string;
	rawBase: string;
	defaultName: string;
	bucket: BucketResource | null;
	queue: QueueResource | null;
	/** The wrangler.jsonc keys that name the two resources every product has. */
	workerNameKey: "name";
	database: { binding: string; nameKey: string; idKey: string };
	/** The secret the product's own deploy generates and never prints. */
	generatedSecret: string;
	/** Placeholders: {address}, {wrangler}, {worker} and {secret}. */
	nextStep: string;
	/** Stable keys of the executable outside checks in checks.ts. */
	outsideChecks: readonly (
		| "sign-in-page"
		| "sign-up-page"
		| "accounts"
		| "sync-gateway"
		| "mcp-endpoint"
	)[];
}

export const PRODUCTS: Record<ProductKey, ProductDescription> = {
	track: {
		key: "track",
		label: "Track",
		repository: "https://github.com/gateweavehq/track.git",
		rawBase: "https://raw.githubusercontent.com/gateweavehq/track",
		defaultName: "gateweave-track",
		bucket: { binding: "FILES", suffix: "-files" },
		queue: null,
		workerNameKey: "name",
		database: { binding: "DB", nameKey: "database_name", idKey: "database_id" },
		generatedSecret: "BETTER_AUTH_SECRET",
		nextStep:
			"Open {address} now and create the first account: it owns this server. " +
			"MCP stays off until BETTER_AUTH_URL is set to the address: " +
			"npx wrangler@{wrangler} secret put BETTER_AUTH_URL --name {worker}",
		outsideChecks: ["sign-in-page", "accounts", "sync-gateway", "mcp-endpoint"],
	},
	id: {
		key: "id",
		label: "ID",
		repository: "https://github.com/gateweavehq/id.git",
		rawBase: "https://raw.githubusercontent.com/gateweavehq/id",
		defaultName: "gateweave-id",
		bucket: null,
		queue: { binding: "LOGOUTS", suffix: "-logouts" },
		workerNameKey: "name",
		database: { binding: "DB", nameKey: "database_name", idKey: "database_id" },
		generatedSecret: "BETTER_AUTH_SECRET",
		nextStep:
			"Open {address}/signup now: until the server has an account, whoever reaches it first owns it.",
		outsideChecks: ["sign-up-page", "accounts"],
	},
};

export function productByKey(key: string): ProductDescription | undefined {
	return key === "track" || key === "id" ? PRODUCTS[key] : undefined;
}
