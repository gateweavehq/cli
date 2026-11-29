import { parse } from "jsonc-parser";
import { CliError } from "./errors.ts";
import { PRODUCTS, type ProductDescription } from "./products.ts";
import type { System } from "./system.ts";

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
): Promise<string[]> {
	const result = await sys.run("git", ["ls-remote", "--tags", "--refs", product.repository], {
		cwd,
		env: sys.env,
	});
	if (result.status !== 0) {
		throw new CliError(
			"requirement",
			"release-unreachable",
			`Could not list ${product.label}'s releases from ${product.repository}: ${result.stderr.trim()}`,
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

/** A release's manifest. Text that is not a JSON object is a release this tool cannot read. */
function manifest<T extends object>(text: string, release: string, path: string): T {
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as T;
	} catch {
		// Reported below, as it is when the JSON parses but is not an object.
	}
	throw new CliError(
		"requirement",
		"release-unreadable",
		`Could not read ${path} of Track ${release}: it is not valid JSON.`,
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
	const config = parse(wranglerConfig) as {
		durable_objects?: { bindings?: { class_name?: string }[] };
		secrets?: { required?: unknown };
	};
	const durableObjects = (config.durable_objects?.bindings ?? [])
		.map(({ class_name }) => class_name)
		.filter((name): name is string => typeof name === "string");
	const required = config.secrets?.required;
	const requiredSecrets = Array.isArray(required)
		? required.filter((name): name is string => typeof name === "string")
		: [];
	const root = manifest<{ packageManager?: string; engines?: { node?: string } }>(
		rootManifest,
		release,
		"package.json",
	);
	const web = manifest<{ devDependencies?: Record<string, string> }>(
		webManifest,
		release,
		"apps/web/package.json",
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
