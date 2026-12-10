import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	isToolCallEventType,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";

/** A repository as git reports it: its main worktree, and the worktree of the session directory. */
export interface RepositoryRoots {
	main: string;
	toplevel: string;
}
export interface WriteTarget {
	cwd: string;
	path: string;
	roots: RepositoryRoots;
}

const GIT = "/usr/bin/git";
const TIMEOUT_MS = 2000;
const GIT_ENV = {
	PATH: "/usr/bin:/bin",
	GIT_OPTIONAL_LOCKS: "0",
	GIT_TERMINAL_PROMPT: "0",
	LC_ALL: "C",
};
const gitArguments = (cwd: string) => [
	"--no-pager",
	"-c",
	"core.fsmonitor=false",
	"-C",
	cwd,
	"rev-parse",
	"--path-format=absolute",
	"--git-common-dir",
	"--show-toplevel",
];
/** One resolution per session directory: a later write reuses it instead of calling git again. */
const resolutions = new Map<string, Promise<RepositoryRoots | undefined>>();
const folders = new Map<string, Promise<string | undefined>>();
function rootsFor(cwd: string, signal?: AbortSignal): Promise<RepositoryRoots | undefined> {
	let roots = resolutions.get(cwd);
	if (!roots) {
		roots = repositoryRoots(cwd, signal).catch(() => undefined);
		resolutions.set(cwd, roots);
	}
	return roots;
}

/** The folder of working Markdown documents in a repository root, listed in Explorer > Library > Repository. */
export function documentsFolder(root: string): string {
	return join(root, CONFIG_DIR_NAME, "markdown");
}

/**
 * Reads both roots from one read-only git call. The main worktree is the parent of a common
 * directory named `.git`; otherwise, as in a submodule, it is the session's own worktree.
 */
function rootsFrom(output: string): RepositoryRoots | undefined {
	const [common, top] = output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (!common || !top || !isAbsolute(common) || !isAbsolute(top)) return undefined;
	return { main: basename(common) === ".git" ? dirname(common) : top, toplevel: top };
}
/** The roots of the repository that holds the directory, or nothing when it holds none. */
export async function repositoryRoots(cwd: string, signal?: AbortSignal): Promise<RepositoryRoots | undefined> {
	const deadline = AbortSignal.timeout(TIMEOUT_MS);
	const output = await new Promise<string | undefined>((done) => {
		execFile(
			GIT,
			gitArguments(cwd),
			{
				timeout: TIMEOUT_MS,
				maxBuffer: 16384,
				signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
				env: GIT_ENV,
			},
			(error, stdout) => done(error ? undefined : stdout),
		);
	});
	return output === undefined ? undefined : rootsFrom(output);
}
/** The same roots for a caller that cannot await, such as text built while an extension loads. */
export function repositoryRootsSync(cwd: string): RepositoryRoots | undefined {
	try {
		return rootsFrom(
			execFileSync(GIT, gitArguments(cwd), {
				timeout: TIMEOUT_MS,
				maxBuffer: 16384,
				env: GIT_ENV,
				stdio: ["ignore", "pipe", "ignore"],
			}).toString(),
		);
	} catch {
		return undefined;
	}
}

/** The canonical form of a path whose deepest existing ancestor is resolved through every link. */
export function canonicalPath(path: string): string {
	const absolute = resolve(path);
	const rest: string[] = [];
	for (let current = absolute; ; ) {
		try {
			return join(realpathSync(current), ...rest.reverse());
		} catch {
			const parent = dirname(current);
			if (parent === current) return absolute;
			rest.push(basename(current));
			current = parent;
		}
	}
}

/** Whether a canonical path is the folder or lies inside it. */
export function insideFolder(folder: string, path: string): boolean {
	return path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);
}

/**
 * The repository documents folder of a session directory, resolved once per process and directory.
 * The caller's abort signal ends the git call; a failed resolution reports no folder.
 */
export function documentsFolderFor(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
	let folder = folders.get(cwd);
	if (!folder) {
		folder = rootsFor(cwd, signal).then((roots) => (roots ? documentsFolder(roots.main) : undefined));
		folders.set(cwd, folder);
	}
	return folder;
}

/** The folder for a caller that cannot await; a directory outside a repository has none. */
export function documentsFolderSync(cwd: string): string | undefined {
	const roots = repositoryRootsSync(cwd);
	return roots ? documentsFolder(roots.main) : undefined;
}

function createFolder(folder: string): boolean {
	try {
		if (realpathSync(folder) === folder) return true;
	} catch {
		// The folder does not exist yet.
	}
	try {
		mkdirSync(folder, { recursive: true });
		return realpathSync(folder) === folder;
	} catch {
		return false;
	}
}

function writeIgnoreFile(folder: string): void {
	try {
		writeFileSync(join(folder, ".gitignore"), "*\n", { flag: "wx" });
	} catch {
		// An existing ignore file is never overwritten or edited.
	}
}

/**
 * Creates the repository documents folder, its ignore file and the target's own folder ahead of a
 * write that names a path inside the folder. A path outside it, a path that reaches it through a
 * symbolic link, and a folder that cannot be created leave the file system unchanged.
 */
export function prepareDocumentsFolder({ cwd, path, roots }: WriteTarget): string | undefined {
	const target = canonicalPath(resolve(cwd, path));
	const folder = [documentsFolder(roots.main), documentsFolder(roots.toplevel)].find((candidate) =>
		insideFolder(candidate, target),
	);
	if (!folder) return undefined;
	if (!createFolder(folder)) return undefined;
	const parent = dirname(target);
	if (parent !== folder && insideFolder(folder, parent) && !createFolder(parent)) return undefined;
	writeIgnoreFile(folder);
	return folder;
}

/**
 * Runs before the built-in write tool: a write inside the repository documents folder gets the
 * folder and its ignore file, and every other write is left alone. Root resolution happens once
 * per session directory and is bounded by the git call's own deadline; on failure this does nothing.
 */
export function installDocumentsFolder(pi: Pick<ExtensionAPI, "on">): void {
	pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext) => {
		if (!isToolCallEventType("write", event)) return;
		const path = event.input.path;
		if (typeof path !== "string" || !path) return;
		try {
			const roots = await rootsFor(ctx.cwd, ctx.signal);
			if (roots) prepareDocumentsFolder({ cwd: ctx.cwd, path, roots });
		} catch {
			// A folder that cannot be resolved or created leaves the write to the tool.
		}
	});
}
