import { type ParseError, parse } from "jsonc-parser";
import { CliError } from "./errors.ts";
import { PRODUCTS, type ProductDescription } from "./products.ts";
import { PROCESS_TIMEOUTS, type System } from "./system.ts";

export const TRACK_REPOSITORY = PRODUCTS.track.repository;

const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

export function compareTags(a: string, b: string): number {
	const pa = RELEASE_TAG.exec(a)?.slice(1).map(Number) ?? [];
	const pb = RELEASE_TAG.exec(b)?.slice(1).map(Number) ?? [];
	for (let i = 0; i < 3; i++) {
		const difference = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

/** The release tags of the product, newest first, read with `git ls-remote`. */
export async function releaseTags(
	sys: System,
	cwd: string,
	product: ProductDescription = PRODUCTS.track,
	hide: (text: string) => string = (text) => text,
): Promise<string[]> {
	const result = await sys.run("git", ["ls-remote", "--tags", "--refs", product.repository], {
		cwd,
		env: sys.env,
		...PROCESS_TIMEOUTS.listing,
	});
	if (result.status !== 0) {
		throw new CliError(
			"requirement",
			"release-unreachable",
			`Could not list ${product.label}'s releases from ${product.repository}: ${hide(result.stderr.trim())}`,
		);
	}
	return result.stdout
		.split("\n")
		.map((line) => line.split("refs/tags/")[1]?.trim() ?? "")
		.filter((tag) => RELEASE_TAG.test(tag))
		.sort((a, b) => compareTags(b, a));
}

export async function chooseRelease(
	sys: System,
	cwd: string,
	wanted: string | undefined,
	product: ProductDescription = PRODUCTS.track,
): Promise<string> {
	const tags = await releaseTags(sys, cwd, product);
	if (wanted) {
		if (!tags.includes(wanted)) {
			throw new CliError(
				"usage",
				"release-not-found",
				`${product.label} has no release ${wanted}. The newest is ${tags[0] ?? "unknown"}.`,
			);
		}
		return wanted;
	}
	const latest = tags[0];
	if (!latest) {
		throw new CliError(
			"requirement",
			"release-not-found",
			`${product.label} has no release tag yet.`,
		);
	}
	return latest;
}

export interface Pins {
	/** The pnpm version from `packageManager`, such as `12.4.2`. */
	pnpm: string;
	/** The Wrangler version the release deploys with. */
	wrangler: string;
	/** The oldest Node major the release accepts. */
	nodeMajor: number;
	/** The Durable Object classes its top-level `wrangler.jsonc` binds. */
	durableObjects: string[];
	/** The secrets its `wrangler.jsonc` lists under `secrets.required`. */
	requiredSecrets: string[];
}

async function rawFile(
	sys: System,
	release: string,
	path: string,
	product: ProductDescription,
): Promise<string> {
	const url = `${product.rawBase}/${release}/${path}`;
	const response = await sys.fetch(url);
	if (response.status !== 200) {
		throw new CliError(
			"requirement",
			"release-unreadable",
			`Could not read ${path} of ${product.label} ${release} (HTTP ${response.status}).`,
		);
	}
	return response.text;
}

/**
 * A release's file as an object. Text that does not parse, or parses to something other than an
 * object (`null`, a list, a number), is a release this tool cannot read.
 */
function readObject<T extends object>(
	text: string,
	release: string,
	path: string,
	label: string,
	{ comments = false }: { comments?: boolean } = {},
): T {
	let value: unknown;
	try {
		const errors: ParseError[] = [];
		value = comments ? parse(text, errors, { allowTrailingComma: true }) : JSON.parse(text);
		if (errors.length > 0) value = undefined;
	} catch {
		value = undefined;
	}
	if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as T;
	throw new CliError(
		"requirement",
		"release-unreadable",
		`Could not read ${path} of ${label} ${release}: it is not a JSON object.`,
	);
}

/**
 * The versions the release itself names, so the tool runs the same pnpm and Wrangler the product
 * was tested with instead of holding versions of its own.
 */
export async function readPins(
	sys: System,
	release: string,
	product: ProductDescription = PRODUCTS.track,
): Promise<Pins> {
	const [rootManifest, webManifest, workspace, wranglerConfig] = await Promise.all([
		rawFile(sys, release, "package.json", product),
		rawFile(sys, release, "apps/web/package.json", product),
		rawFile(sys, release, "pnpm-workspace.yaml", product),
		rawFile(sys, release, "wrangler.jsonc", product),
	]);
	const config = readObject<{
		durable_objects?: { bindings?: { class_name?: string }[] };
		secrets?: { required?: unknown };
	}>(wranglerConfig, release, "wrangler.jsonc", product.label, { comments: true });
	// When the field is there, every entry must be an object that names its class: that is what is
	// read from it. Absent is an empty list, as before.
	const durable: unknown = config.durable_objects;
	const present = typeof durable === "object" && durable !== null && "bindings" in durable;
	const bindings: unknown = present ? (durable as { bindings: unknown }).bindings : [];
	if (
		!Array.isArray(bindings) ||
		bindings.some(
			(binding) =>
				typeof binding !== "object" ||
				binding === null ||
				Array.isArray(binding) ||
				typeof (binding as { class_name?: unknown }).class_name !== "string",
		)
	) {
		throw new CliError(
			"requirement",
			"release-unreadable",
			`Could not read wrangler.jsonc of ${product.label} ${release}: its Durable Object bindings are not a list of objects that each name a class.`,
		);
	}
	const durableObjects = (bindings as { class_name: string }[]).map(({ class_name }) => class_name);
	const required = config.secrets?.required;
	const requiredSecrets = Array.isArray(required)
		? required.filter((name): name is string => typeof name === "string")
		: [];
	const root = readObject<{ packageManager?: string; engines?: { node?: string } }>(
		rootManifest,
		release,
		"package.json",
		product.label,
	);
	const web = readObject<{ devDependencies?: Record<string, string> }>(
		webManifest,
		release,
		"apps/web/package.json",
		product.label,
	);

	const pnpm = /^pnpm@(\d+\.\d+\.\d+)/.exec(root.packageManager ?? "")?.[1];
	let wrangler = web.devDependencies?.wrangler;
	if (wrangler === "catalog:") {
		wrangler = /^catalog:\s*\n(?:[ \t]+.*\n)*?[ \t]+wrangler:\s*"?([\d.]+)"?/m.exec(workspace)?.[1];
	}
	const nodeMajor = Number(/>=\s*(\d+)/.exec(root.engines?.node ?? "")?.[1] ?? 22);
	if (!pnpm || !wrangler || !/^\d+\.\d+\.\d+$/.test(wrangler)) {
		throw new CliError(
			"requirement",
			"release-unreadable",
			`${product.label} ${release} does not name an exact pnpm and Wrangler version.`,
		);
	}
	return { pnpm, wrangler, nodeMajor, durableObjects, requiredSecrets };
}
