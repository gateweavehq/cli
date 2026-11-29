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
	},
	id: {
		key: "id",
		label: "ID",
		repository: "https://github.com/gateweavehq/id.git",
		rawBase: "https://raw.githubusercontent.com/gateweavehq/id",
		defaultName: "gateweave-id",
		bucket: null,
		queue: { binding: "LOGOUTS", suffix: "-logouts" },
	},
};

export function productByKey(key: string): ProductDescription | undefined {
	return key === "track" || key === "id" ? PRODUCTS[key] : undefined;
}
