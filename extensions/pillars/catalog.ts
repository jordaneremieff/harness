import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { defaultCorpusRoot, readSettings, type ReadOptions } from "./settings.ts";
export { defaultCorpusRoot } from "./settings.ts";

export const BODY_BYTES = 1024 * 1024;
const CATALOG_TARGETS = 128;
type ResourceClass = "inventory" | "governance" | "entry";
export interface Resource {
	resourceClass: ResourceClass;
	resourceId: string;
	path: string;
}
export interface Catalog {
	resources: readonly Resource[];
}

/** Read a bounded regular file through one descriptor, without a body cache. */
export async function readBody(path: string, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > BODY_BYTES) throw new Error("source_unavailable");
		const buffer = Buffer.alloc(Math.min(BODY_BYTES + 1, stat.size + 1));
		let used = 0;
		while (used < buffer.length) {
			signal?.throwIfAborted();
			const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
			if (!bytesRead) break;
			used += bytesRead;
		}
		if (used > stat.size || used > BODY_BYTES) throw new Error("source_unavailable");
		return buffer.subarray(0, used);
	} finally {
		await file.close();
	}
}

export function decodeBody(body: Buffer): string {
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
}

export function corpusRoot(options: ReadOptions = { agentDir: getAgentDir() }): string {
	return readSettings(options).values.corpus;
}

const ENTRY_TARGET = /^(?:principle|pattern|heuristic)-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const MAX_TARGETS = 256;

function inventoryTargets(inventory: Buffer): string[] {
	const targets: string[] = [];
	for (const match of decodeBody(inventory).matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
		if (targets.length === MAX_TARGETS) throw new Error("source_unavailable");
		targets.push(match[1]);
	}
	return targets;
}

async function registerEntry(
	root: string,
	target: string,
	resources: Resource[],
	paths: Set<string>,
	ids: Set<string>,
): Promise<void> {
	if (target === "GOVERNANCE.md" || target === "GOVERNANCE-MAINTENANCE.md" || target.startsWith("#")) return;
	if (!ENTRY_TARGET.test(target)) throw new Error("source_unavailable");
	const id = basename(target, ".md");
	if (id.length > 64 || ids.has(id) || resources.length === CATALOG_TARGETS) throw new Error("source_unavailable");
	const path = await realpath(resolve(root, target));
	if (dirname(path) !== root || paths.has(path)) throw new Error("source_unavailable");
	paths.add(path);
	ids.add(id);
	resources.push({ resourceClass: "entry", resourceId: id, path });
}

async function optionalMaintenanceResource(
	root: string,
	signal?: AbortSignal,
): Promise<{ resource: Resource; bytes: number } | undefined> {
	let path: string;
	try {
		path = await realpath(resolve(root, "GOVERNANCE-MAINTENANCE.md"));
	} catch {
		return undefined;
	}
	if (dirname(path) !== root) throw new Error("source_unavailable");
	const body = await readBody(path, signal);
	decodeBody(body);
	return {
		resource: { resourceClass: "governance", resourceId: "governance-maintenance", path },
		bytes: body.length,
	};
}

async function buildCatalog(root: string, inventoryPath: string, inventory: Buffer, signal?: AbortSignal) {
	const governancePath = await realpath(resolve(root, "GOVERNANCE.md"));
	if (dirname(governancePath) !== root) throw new Error("source_unavailable");
	const governance = await readBody(governancePath, signal);
	const maintenance = await optionalMaintenanceResource(root, signal);
	if (inventory.length + governance.length + (maintenance?.bytes ?? 0) > BODY_BYTES)
		throw new Error("source_unavailable");
	decodeBody(governance);
	const resources: Resource[] = [
		{ resourceClass: "inventory", resourceId: "inventory", path: inventoryPath },
		{ resourceClass: "governance", resourceId: "governance", path: governancePath },
		...(maintenance ? [maintenance.resource] : []),
	];
	const paths = new Set(resources.map((resource) => resource.path));
	const ids = new Set(resources.map((resource) => resource.resourceId));
	if (paths.size !== resources.length) throw new Error("source_unavailable");
	const fixedCount = resources.length;
	for (const target of inventoryTargets(inventory)) {
		await registerEntry(root, target, resources, paths, ids);
	}
	if (resources.length === fixedCount) throw new Error("source_unavailable");
	return { resources: Object.freeze(resources.map((resource) => Object.freeze(resource))) };
}

/** A selected live root checks its bounded inventory at lookup; the package catalogue stays fixed. */
export function createCatalogLookup(selected: string, live = selected !== defaultCorpusRoot()) {
	let canonicalRoot: string | undefined;
	let cached: { path: string; digest: string; catalog: Catalog } | undefined;
	async function load(signal?: AbortSignal): Promise<Catalog> {
		signal?.throwIfAborted();
		if (!live && cached) return cached.catalog;
		if (canonicalRoot === undefined) {
			const resolved = await realpath(selected);
			canonicalRoot ??= resolved;
		}
		const root = canonicalRoot;
		const path = await realpath(resolve(root, "README.md"));
		if (dirname(path) !== root) throw new Error("source_unavailable");
		const bytes = await readBody(path, signal);
		const digest = createHash("sha256").update(bytes).digest("hex");
		if (cached?.path === path && cached.digest === digest) return cached.catalog;
		const catalog = await buildCatalog(root, path, bytes, signal);
		signal?.throwIfAborted();
		cached = { path, digest, catalog };
		return catalog;
	}
	return {
		live,
		get current() {
			return cached?.catalog;
		},
		load,
		async lookup(signal?: AbortSignal) {
			try {
				return await load(signal);
			} catch {
				return undefined;
			}
		},
	};
}

export function loadCatalog(signal?: AbortSignal, options?: ReadOptions): Promise<Catalog> {
	return createCatalogLookup(corpusRoot(options)).load(signal);
}

export function resourceById(catalog: Catalog, id: unknown): Resource | undefined {
	return typeof id === "string" ? catalog.resources.find((resource) => resource.resourceId === id) : undefined;
}

export async function resourceByPath(catalog: Catalog, input: unknown, cwd: string): Promise<Resource | undefined> {
	if (typeof input !== "string" || Buffer.byteLength(input) > 4096 || input.includes("\0")) return undefined;
	let value = input.startsWith("@") ? input.slice(1) : input;
	if (value === "~" || value.startsWith("~/")) value = homedir() + value.slice(1);
	const path = resolve(cwd, value);
	const exact = catalog.resources.find((resource) => resource.path === path);
	if (exact) return exact;
	try {
		const canonical = await realpath(path);
		return catalog.resources.find((resource) => resource.path === canonical);
	} catch {
		return undefined;
	}
}
