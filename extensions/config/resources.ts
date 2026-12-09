import { DefaultPackageManager, type PathMetadata, type ResolvedResource } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isObject } from "./json.ts";
import { type Snapshot, documentSpecs, piManager } from "./catalogue.ts";
import type {
	Change,
	Json,
	ResourceGroup,
	ResourceItem,
	ResourceKind,
	ResourcesView,
	Saved,
	Scope,
} from "./protocol.ts";

export const RESOURCE_KINDS: readonly ResourceKind[] = ["extensions", "skills", "prompts", "themes"];
const KIND_LABELS: Record<ResourceKind, string> = {
	extensions: "Extensions",
	skills: "Skills",
	prompts: "Prompts",
	themes: "Themes",
};
const ITEMS_MAX = 2000;
const BUILTIN_PREFIX = "builtin:";
const FILTER_KEYS = ["extensions", "skills", "prompts", "themes"];

const strip = (entry: string) => (["!", "+", "-"].includes(entry[0]) ? entry.slice(1) : entry);

function home(path: string): string {
	const directory = homedir();
	return path === directory ? "~" : path.startsWith(`${directory}/`) ? `~${path.slice(directory.length)}` : path;
}
function groupLabel(metadata: PathMetadata): string {
	if (metadata.origin === "package") return `${metadata.source} (${metadata.scope})`;
	if (metadata.source === "builtin") return metadata.scope === "user" ? "Built-in" : "Built-in (project override)";
	if (metadata.source === "auto" && metadata.baseDir)
		return metadata.scope === "user" ? `User (${home(metadata.baseDir)}/)` : `Project (${home(metadata.baseDir)}/)`;
	return metadata.scope === "user" ? "User settings" : "Project settings";
}
/** The name Pi's own resource screen shows for one file. */
function resourceName(kind: ResourceKind, path: string): string {
	if (path.startsWith(BUILTIN_PREFIX)) return path.slice(BUILTIN_PREFIX.length);
	const file = basename(path);
	const parent = basename(dirname(path));
	if (kind === "extensions" && parent !== "extensions") return `${parent}/${file}`;
	if (kind === "skills" && file === "SKILL.md") return parent;
	return file;
}
function topBase(scope: "user" | "project", snapshot: Snapshot): string {
	const specs = documentSpecs(snapshot.host);
	return scope === "user" ? snapshot.host.agentDir : dirname(specs["pi-project"].path);
}
/** The pattern that addresses one file in the array or package filter that Pi reads. */
function pattern(resource: ResolvedResource, snapshot: Snapshot) {
	if (resource.metadata.source === "builtin") return resource.path;
	if (resource.metadata.origin === "package")
		return relative(resource.metadata.baseDir ?? dirname(resource.path), resource.path);
	const base =
		resource.metadata.baseDir ?? topBase(resource.metadata.scope === "project" ? "project" : "user", snapshot);
	return relative(base, resource.path);
}
function fileOf(kind: ResourceKind, path: string): ResourceItem["file"] {
	if (path.startsWith(BUILTIN_PREFIX) || !isAbsolute(path)) return undefined;
	try {
		if (!statSync(path).isFile()) return undefined;
	} catch {
		return undefined;
	}
	return { path, markdown: kind === "skills" || kind === "prompts" || path.endsWith(".md") };
}

/**
 * The resources Pi resolves for this host context, through Pi's own package manager and
 * settings manager. Resolution installs nothing: a package that is not installed is reported.
 */
export async function resolveResources(snapshot: Snapshot): Promise<ResourcesView> {
	const { host, reads } = snapshot;
	const manager = piManager(
		host.pi.SettingsManager,
		reads["pi-global"].value,
		reads["pi-project"].value,
		host.projectTrusted,
	);
	const packages = new DefaultPackageManager({
		cwd: host.cwd,
		agentDir: host.agentDir,
		settingsManager: manager,
		builtinExtensions: snapshot.schema.builtins,
		commandOutput: "capture",
	});
	const resolved = await packages.resolve(async () => "skip");
	const groups = new Map<string, ResourceGroup>();
	const items: ResourceItem[] = [];
	for (const kind of RESOURCE_KINDS)
		for (const resource of resolved[kind].slice(0, ITEMS_MAX - items.length))
			items.push(itemOf(kind, resource, groups));
	const limited =
		resolved.extensions.length + resolved.skills.length + resolved.prompts.length + resolved.themes.length >
		items.length;
	const missing = packages.listConfiguredPackages().filter((pkg) => pkg.installedPath === undefined);
	return {
		items,
		home: homedir(),
		groups: [...groups.values()],
		notes: notesFor(snapshot, missing, limited),
		editor: editorState(snapshot),
	};
}

/** One resolved file as the page lists it, with its group added on first sight. */
function itemOf(kind: ResourceKind, resource: ResolvedResource, groups: Map<string, ResourceGroup>): ResourceItem {
	const metadata = resource.metadata;
	const key = `${metadata.origin}:${metadata.scope}:${metadata.source}:${metadata.baseDir ?? ""}`;
	if (!groups.has(key))
		groups.set(key, {
			key,
			label: groupLabel(metadata),
			scope: metadata.scope === "project" ? "project" : "user",
			origin: metadata.origin,
			source: metadata.source,
			...(metadata.baseDir ? { baseDir: metadata.baseDir } : {}),
		});
	return {
		key: `${kind}:${resource.path}`,
		kind,
		path: resource.path,
		name: resourceName(kind, resource.path),
		enabled: resource.enabled,
		group: key,
		/** The settings file that holds the resource and receives its switch. */
		scope: metadata.scope === "project" ? "project" : "global",
		setting: metadata.origin === "package" ? "pi:/packages" : `pi:/${kind}`,
		file: fileOf(kind, resource.path),
	};
}

/** What resolution could not establish, in plain statements. */
function notesFor(snapshot: Snapshot, missing: { source: string; scope: string }[], limited: boolean): string[] {
	const notes: string[] = [];
	if (limited) notes.push(`Config shows the first ${ITEMS_MAX} resources.`);
	if (missing.length)
		notes.push(
			`Pi did not load these packages because they are not installed: ${missing.map((pkg) => `${pkg.source} (${pkg.scope})`).join(", ")}.`,
		);
	if (!snapshot.schema.builtins.length)
		notes.push("The installed settings reference does not name the built-in extensions, so Config lists none.");
	return notes;
}

function entryOf(snapshot: Snapshot, id: string) {
	return snapshot.entries.get(id);
}
function pendingOrSaved(pending: Json | undefined, saved: Saved): Json | undefined {
	return pending ?? (saved.present ? saved.value : undefined);
}

/**
 * The change that switches one resource on or off, written the way Pi's own resource screen
 * writes it: a `+pattern` or `-pattern` entry in the resource list, or in the package's filter.
 * `pending` is the value an unsaved draft of the same setting already holds.
 */
export function resourceChange(
	snapshot: Snapshot,
	item: ResourceItem,
	view: ResourcesView,
	enabled: boolean,
	pending?: Json,
): Change | { problem: string } {
	const metadata = metadataOf(item, view);
	const scope: Scope = item.scope;
	const entry = entryOf(snapshot, item.setting);
	if (!entry) return { problem: "The setting that holds this resource is no longer known." };
	const base = entry.saved[scope] ?? { present: false };
	const mark = (list: string[], target: string) => [
		...list.filter((p) => strip(p) !== target),
		`${enabled ? "+" : "-"}${target}`,
	];
	if (item.setting !== "pi:/packages") {
		const current = pendingOrSaved(pending, base);
		if (current !== undefined && !Array.isArray(current)) return { problem: "The resource list is not an array." };
		const target = pattern({ path: item.path, enabled: item.enabled, metadata }, snapshot);
		return { id: item.setting, scope, action: "set", base, value: mark((current as string[]) ?? [], target) };
	}
	const current = pendingOrSaved(pending, base);
	if (current !== undefined && !Array.isArray(current)) return { problem: "The package list is not an array." };
	const packages = structuredClone((current as Json[]) ?? []);
	const index = packages.findIndex(
		(pkg) => (typeof pkg === "string" ? pkg : isObject(pkg) ? pkg.source : undefined) === metadata.source,
	);
	if (index === -1) return { problem: "The package that holds this resource is no longer configured." };
	if (typeof packages[index] === "string") packages[index] = { source: packages[index] as string };
	const pkg = packages[index] as Record<string, Json>;
	const target = pattern({ path: item.path, enabled: item.enabled, metadata }, snapshot);
	const filters = pkg[item.kind];
	const list = mark(Array.isArray(filters) ? (filters as string[]) : [], target);
	pkg[item.kind] = list;
	if (!FILTER_KEYS.some((key) => pkg[key] !== undefined)) packages[index] = pkg.source as Json;
	return { id: item.setting, scope, action: "set", base, value: packages };
}
/** The metadata of one listed resource, rebuilt from its group. */
function metadataOf(item: ResourceItem, view: ResourcesView): PathMetadata {
	const group = view.groups.find((group) => group.key === item.group);
	return {
		source: group?.source ?? "",
		scope: item.scope === "project" ? "project" : "user",
		origin: group?.origin ?? "top-level",
		...(group?.baseDir ? { baseDir: group.baseDir } : {}),
	};
}

/** Whether the Markdown editor of this installation can open a local file from this host. */
function editorState(snapshot: Snapshot): ResourcesView["editor"] {
	const app = entryOf(snapshot, "harness:/markdown/app")?.resolved.value;
	const store = entryOf(snapshot, "harness:/markdown/dir")?.resolved.value;
	if (typeof app !== "string" || typeof store !== "string")
		return {
			available: false,
			reason: "The Markdown extension is not loaded in this session, so its editor is unknown.",
		};
	const marker = join(app, "Contents", "Resources", "build.json");
	try {
		const build: unknown = JSON.parse(readFileSync(marker, "utf8"));
		if (!isObject(build) || build.editorOpen !== 1)
			return {
				available: false,
				reason: "The installed Markdown reader cannot edit a local file. Build the reader again.",
			};
	} catch {
		return { available: false, reason: `The Markdown reader build record is unreadable: ${marker}` };
	}
	return { available: true, app, store };
}

/**
 * Opens one listed Markdown file in the Markdown editor window, by the launch arguments the
 * reader documents for a local file. Nothing else starts when the editor is unavailable.
 */
export function editorLaunch(snapshot: Snapshot, item: ResourceItem): { argv: string[] } | { problem: string } {
	const editor = editorState(snapshot);
	if (!editor.available) return { problem: editor.reason };
	if (!item.file?.markdown) return { problem: "This resource is not a Markdown file." };
	if (!existsSync(item.file.path)) return { problem: "The file no longer exists." };
	return {
		argv: [
			"/usr/bin/open",
			"-n",
			"-a",
			editor.app,
			"--args",
			"--editor",
			"--surface",
			"window",
			"--store",
			editor.store,
			"--intent",
			"file",
			item.file.path,
		],
	};
}
export { KIND_LABELS };
