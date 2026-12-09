import { DefaultPackageManager, type PathMetadata, type ResolvedResource } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isObject } from "./json.ts";
import { type Snapshot, documentSpecs, piManager } from "./catalogue.ts";
import type {
	Change,
	Json,
	ResourceDrafts,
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
/**
 * Every form of the target that Pi's exact matching accepts for this file: the written pattern,
 * the absolute path, the path relative to each base Pi matches against and, for a skill's
 * `SKILL.md`, the same forms of its directory.
 */
function targets(resource: ResolvedResource, snapshot: Snapshot): Set<string> {
	if (resource.metadata.source === "builtin") return new Set([resource.path]);
	const bases =
		resource.metadata.origin === "package"
			? [resource.metadata.baseDir ?? dirname(resource.path)]
			: [resource.metadata.scope === "project" ? "project" : "user"].map((scope) =>
					topBase(scope as "user" | "project", snapshot),
				);
	if (resource.metadata.origin !== "package" && resource.metadata.baseDir) bases.push(resource.metadata.baseDir);
	const files = basename(resource.path) === "SKILL.md" ? [resource.path, dirname(resource.path)] : [resource.path];
	const forms = new Set<string>([pattern(resource, snapshot)]);
	for (const file of files) {
		forms.add(file);
		for (const base of bases) forms.add(relative(base, file));
	}
	return forms;
}
const exact = (entry: string) => {
	const target = strip(entry);
	return target.startsWith("./") ? target.slice(2) : target;
};

function fileOf(path: string): ResourceItem["file"] {
	if (path.startsWith(BUILTIN_PREFIX) || !isAbsolute(path)) return undefined;
	try {
		if (!statSync(path).isFile()) return undefined;
	} catch {
		return undefined;
	}
	return { path, markdown: path.endsWith(".md") };
}

/** Pi's resolution over the given settings documents. Packages that need an install are skipped and named. */
async function resolveWith(snapshot: Snapshot, global: unknown, project: unknown) {
	const { host } = snapshot;
	const manager = piManager(host.pi.SettingsManager, global, project, host.projectTrusted);
	const packages = new DefaultPackageManager({
		cwd: host.cwd,
		agentDir: host.agentDir,
		settingsManager: manager,
		builtinExtensions: snapshot.schema.builtins,
		commandOutput: "capture",
	});
	const skipped = new Set<string>();
	const resolved = await packages.resolve(async (source) => {
		skipped.add(source);
		return "skip";
	});
	for (const pkg of packages.listConfiguredPackages()) if (pkg.installedPath === undefined) skipped.add(pkg.source);
	return { resolved, skipped: [...skipped] };
}

const DRAFT_KEYS = new Set(["packages", "extensions", "skills", "prompts", "themes"]);
function overlay(saved: unknown, drafts: Record<string, Json | null> | undefined): unknown {
	if (!drafts) return saved;
	const next: Record<string, unknown> = isObject(saved) ? { ...saved } : {};
	for (const [key, value] of Object.entries(drafts)) {
		if (!DRAFT_KEYS.has(key)) continue;
		if (value === null) delete next[key];
		else next[key] = value;
	}
	return next;
}

/**
 * The resources Pi resolves for this host context from the saved settings files, through Pi's own
 * package manager and settings manager. With drafts, each item also carries whether it loads once
 * the drafts are saved. Resolution installs nothing.
 */
export async function resolveResources(snapshot: Snapshot, drafts?: ResourceDrafts): Promise<ResourcesView> {
	const global = snapshot.reads["pi-global"].value;
	const project = snapshot.reads["pi-project"].value;
	const { resolved, skipped } = await resolveWith(snapshot, global, project);
	const groups = new Map<string, ResourceGroup>();
	const items: ResourceItem[] = [];
	for (const kind of RESOURCE_KINDS)
		for (const resource of resolved[kind].slice(0, ITEMS_MAX - items.length))
			items.push(itemOf(kind, resource, groups));
	const limited =
		resolved.extensions.length + resolved.skills.length + resolved.prompts.length + resolved.themes.length >
		items.length;
	if (drafts && (drafts.global || drafts.project)) {
		const after = await resolveWith(snapshot, overlay(global, drafts.global), overlay(project, drafts.project));
		const enabled = new Map(
			RESOURCE_KINDS.flatMap((kind) =>
				after.resolved[kind].map((resource) => [`${kind}:${resource.path}`, resource.enabled]),
			),
		);
		for (const item of items) item.draft = enabled.get(item.key) ?? false;
	}
	return {
		items,
		home: homedir(),
		groups: [...groups.values()],
		notes: notesFor(snapshot, skipped, limited),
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
		file: fileOf(resource.path),
	};
}

/** What resolution could not establish, in plain statements. */
function notesFor(snapshot: Snapshot, skipped: string[], limited: boolean): string[] {
	const notes: string[] = [];
	if (limited) notes.push(`Config shows the first ${ITEMS_MAX} resources.`);
	if (skipped.length)
		notes.push(
			`These packages are not installed in their configured form, so Config lists none of their resources: ${skipped.join(", ")}. Pi installs a missing npm or git package when it next starts.`,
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
	const resource = { path: item.path, enabled: item.enabled, metadata };
	const target = pattern(resource, snapshot);
	const forms = targets(resource, snapshot);
	// Plain entries name what loads; only override entries for this file are replaced.
	const mark = (list: string[]) => [
		...list.filter((entry) => !(["!", "+", "-"].includes(entry[0]) && forms.has(exact(entry)))),
		`${enabled ? "+" : "-"}${target}`,
	];
	const current = pendingOrSaved(pending, base);
	if (current !== undefined && !Array.isArray(current)) return { problem: "The setting is not an array." };
	if (item.setting !== "pi:/packages")
		return { id: item.setting, scope, action: "set", base, value: mark((current as string[]) ?? []) };
	const packages = structuredClone((current as Json[]) ?? []);
	const index = packages.findIndex(
		(pkg) => (typeof pkg === "string" ? pkg : isObject(pkg) ? pkg.source : undefined) === metadata.source,
	);
	if (index === -1) return { problem: "The package that holds this resource is no longer configured." };
	if (typeof packages[index] === "string") packages[index] = { source: packages[index] as string };
	const pkg = packages[index] as Record<string, Json>;
	const filters = Array.isArray(pkg[item.kind]) ? (pkg[item.kind] as string[]) : undefined;
	// An empty filter loads none of the kind, and a list without plain entries loads all of it,
	// so the first file switched on under an empty filter is named as a plain entry.
	pkg[item.kind] = filters?.length === 0 && enabled ? [target] : mark(filters ?? []);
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

/** Whether the Markdown editor of this installation can open a local file in a Rex pane. */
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
		if (!isObject(build) || build.contract !== 1 || build.editorOpen !== 1 || build.pane !== 1)
			return {
				available: false,
				reason: "The installed Markdown reader cannot edit a local file in a pane. Build the reader again.",
			};
	} catch {
		return { available: false, reason: `The Markdown reader build record is unreadable: ${marker}` };
	}
	return { available: true, app, store };
}

/**
 * The reader command that edits one listed Markdown file in the terminal pane that runs it, by the
 * launch the reader documents for a local file. Nothing starts when the editor is unavailable.
 */
export function editorLaunch(snapshot: Snapshot, item: ResourceItem): { argv: string[] } | { problem: string } {
	const editor = editorState(snapshot);
	if (!editor.available) return { problem: editor.reason };
	if (!item.file?.markdown) return { problem: "This resource is not a Markdown file." };
	if (!existsSync(item.file.path)) return { problem: "The file no longer exists." };
	return {
		argv: [
			join(editor.app, "Contents", "MacOS", "MarkdownReader"),
			"--editor",
			"--surface",
			"pane",
			"--store",
			editor.store,
			"--intent",
			"file",
			item.file.path,
		],
	};
}
export { KIND_LABELS };
