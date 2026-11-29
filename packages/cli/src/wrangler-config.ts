import { applyEdits, type JSONPath, modify, parse } from "jsonc-parser";
import { PRODUCTS, type ProductDescription, type ProductKey } from "./products.ts";

export interface ProductNames {
	worker: string;
	database: string;
	/** Written for an update, so the release binds to the database that is already there. */
	databaseId?: string | null;
	/** Null runs the product without its optional file bucket. */
	bucket: string | null;
	/** Null when the product has no queue. */
	queue?: string | null;
}

export type TrackNames = ProductNames;

interface TopLevel {
	name?: unknown;
	d1_databases?: { binding?: string }[];
	r2_buckets?: { binding?: string }[];
	queues?: {
		producers?: { binding?: string; queue?: string }[];
		consumers?: { queue?: string }[];
	};
}

// Without formatting options an edit touches only the value it changes (or the lines it removes),
// so the rest of the product's file stays byte for byte.
const edit = (text: string, path: JSONPath, value: string | undefined) =>
	applyEdits(text, modify(text, path, value, {}));

/**
 * Writes the chosen names into the top level of the release's `wrangler.jsonc`, using the product's
 * resource descriptions. Comments and every environment below stay as they are.
 */
export function nameProduct(
	source: string,
	product: ProductDescription,
	names: ProductNames,
): string {
	const config = parse(source) as TopLevel;
	const database =
		config.d1_databases?.findIndex(({ binding }) => binding === product.database.binding) ?? -1;
	if (typeof config.name !== "string" || database < 0) {
		throw new Error('wrangler.jsonc has no top-level "name" or D1 binding');
	}
	let text = edit(source, ["name"], names.worker);
	text = edit(text, ["d1_databases", database, product.database.nameKey], names.database);
	if (names.databaseId) {
		text = edit(text, ["d1_databases", database, product.database.idKey], names.databaseId);
	}

	if (product.bucket) {
		if (names.bucket === null) return edit(text, ["r2_buckets"], undefined);
		const bucket =
			config.r2_buckets?.findIndex(({ binding }) => binding === product.bucket?.binding) ?? -1;
		if (bucket < 0)
			throw new Error(`wrangler.jsonc has no R2 bucket bound as "${product.bucket.binding}"`);
		text = edit(text, ["r2_buckets", bucket, "bucket_name"], names.bucket);
	}

	if (product.queue) {
		if (!names.queue) throw new Error(`${product.label} needs a queue name`);
		const producer =
			config.queues?.producers?.findIndex(({ binding }) => binding === product.queue?.binding) ??
			-1;
		if (producer < 0) {
			throw new Error(`wrangler.jsonc has no queue producer bound as "${product.queue.binding}"`);
		}
		const original = config.queues?.producers?.[producer]?.queue;
		text = edit(text, ["queues", "producers", producer, "queue"], names.queue);
		const consumer = config.queues?.consumers?.findIndex(({ queue }) => queue === original) ?? -1;
		if (consumer < 0) throw new Error("wrangler.jsonc has no consumer for the product's queue");
		text = edit(text, ["queues", "consumers", consumer, "queue"], names.queue);
	}
	return text;
}

/** Writes Track's chosen names, and removes `r2_buckets` when attachments are off. */
export function nameTrack(source: string, names: ProductNames): string {
	return nameProduct(source, PRODUCTS.track, names);
}

/** Writes ID's chosen names. */
export function nameId(source: string, names: ProductNames): string {
	return nameProduct(source, PRODUCTS.id, names);
}

export function productOf(key: ProductKey): ProductDescription {
	return PRODUCTS[key];
}
