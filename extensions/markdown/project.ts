import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

/** What a project view compares. Revisions stay as typed here; native resolves each once to a full id. */
export type ProjectCompare =
	| { kind: "uncommitted" }
	| { kind: "staged" }
	| { kind: "unstaged" }
	| { kind: "commit"; rev: string }
	| { kind: "range"; base: string; head: string }
	| { kind: "branch"; base: string; head: string };

/** A folder shown in the reader: its files, or a comparison of its changes. */
export interface ProjectSubject {
	root: string;
	view: "files" | "changes";
	path?: string;
	line?: number;
	compare?: ProjectCompare;
}

/** The fields an agent or a command supplies before the root is resolved. */
export interface ProjectRequest {
	root: string;
	path?: string;
	line?: number;
	changes?: string;
}

const REV = /^[A-Za-z0-9._/@^~{}-]{1,200}$/u;
const CONTROL = /[\p{Cc}\ud800-\udfff]/u;

/** A revision name is passed to git after `--end-of-options` only; it may never read as an option. */
export function validRevision(value: string): boolean {
	return REV.test(value) && !value.startsWith("-") && !value.includes("..");
}

/**
 * Reads the changes word: uncommitted, staged, unstaged, a revision (that commit against its
 * parent), `base..head` (two trees) or `base...head` (head against the merge base).
 */
export function parseCompare(text: string): ProjectCompare {
	const value = text.trim();
	if (value === "uncommitted" || value === "staged" || value === "unstaged") return { kind: value };
	if (value === "--staged" || value === "--cached") return { kind: "staged" };
	const dots = value.includes("...") ? "..." : value.includes("..") ? ".." : "";
	if (dots) {
		const at = value.indexOf(dots),
			base = value.slice(0, at),
			head = value.slice(at + dots.length);
		if (!validRevision(base) || !validRevision(head)) throw new Error(`Not a revision pair: ${value}`);
		return { kind: dots === "..." ? "branch" : "range", base, head };
	}
	if (!validRevision(value)) throw new Error(`Not a revision: ${value}`);
	return { kind: "commit", rev: value };
}

/** The `--compare` word of the native launch. */
export function compareWord(compare: ProjectCompare): string {
	switch (compare.kind) {
		case "commit":
			return `commit:${compare.rev}`;
		case "range":
			return `range:${compare.base}..${compare.head}`;
		case "branch":
			return `branch:${compare.base}...${compare.head}`;
		default:
			return compare.kind;
	}
}

/** The extensions that open as a document in the reader, in any letter case. */
const MARKDOWN_FILE = /\.(?:md|markdown|mdown|mkd)$/iu;

/** A Markdown file opens as a document tab; every other file opens as source. */
export function markdownFile(path: string): boolean {
	return MARKDOWN_FILE.test(path);
}

/**
 * The canonical path of an existing regular Markdown file, from an absolute path or one relative to
 * the session directory. A show names the file that the person sees and nothing else.
 */
export async function resolveMarkdownFile(path: string, cwd: string): Promise<string> {
	if (typeof path !== "string" || !path || path.length > 4096 || CONTROL.test(path))
		throw new Error("A file show requires a path without control characters.");
	const candidate = isAbsolute(path) ? path : resolve(cwd, path);
	const canonical = await realpath(candidate).catch(() => {
		throw new Error(`The file does not exist: ${path}`);
	});
	if (!(await stat(canonical)).isFile()) throw new Error(`Not a file: ${path}`);
	if (!markdownFile(canonical))
		throw new Error(`Only a Markdown file opens as a document: ${path}. Show its folder as a project instead.`);
	return canonical;
}

/** A root-relative file path: no parent steps, no leading slash, no control characters. */
export function validProjectPath(path: string): boolean {
	if (!path || path.length > 4096 || CONTROL.test(path) || path.startsWith("/")) return false;
	return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** Checks a request and resolves its root to a canonical directory. Nothing is read beyond the root's own status. */
export async function projectSubject(request: ProjectRequest): Promise<ProjectSubject> {
	if (!isAbsolute(request.root) || request.root.length > 4096 || CONTROL.test(request.root))
		throw new Error("A project root must be an absolute folder path.");
	const root = await realpath(request.root).catch(() => {
		throw new Error(`The folder does not exist: ${request.root}`);
	});
	if (!(await stat(root)).isDirectory()) throw new Error(`Not a folder: ${request.root}`);
	if (request.path !== undefined && !validProjectPath(request.path))
		throw new Error("A project path is relative to the root, with no '..' and no leading '/'.");
	if (request.line !== undefined && (!Number.isSafeInteger(request.line) || request.line < 1))
		throw new Error("A line number starts at 1.");
	const changes = request.changes?.trim();
	return {
		root,
		view: changes === undefined ? "files" : "changes",
		...(request.path !== undefined && { path: request.path }),
		...(request.line !== undefined && changes === undefined && { line: request.line }),
		...(changes && { compare: parseCompare(changes) }),
	};
}

/** The project options of the native launch after `--project --surface … --store …`. */
export function projectArguments(subject: ProjectSubject): string[] {
	const argv = ["--root", subject.root, "--view", subject.view];
	if (subject.path !== undefined) argv.push("--path", subject.path);
	if (subject.line !== undefined) argv.push("--line", String(subject.line));
	if (subject.compare) argv.push("--compare", compareWord(subject.compare));
	return argv;
}

/**
 * The folder a command opens when it names none: the top of the git checkout that holds the
 * working directory, else the working directory itself. Git runs with fixed arguments and
 * without fsmonitor or optional locks, so it reads only.
 */
export async function defaultProjectRoot(cwd: string, signal?: AbortSignal): Promise<string> {
	const top = await new Promise<string | undefined>((done) => {
		execFile(
			"/usr/bin/git",
			["--no-pager", "-c", "core.fsmonitor=false", "-C", cwd, "rev-parse", "--show-toplevel"],
			{
				timeout: 5000,
				maxBuffer: 16384,
				signal,
				env: { PATH: "/usr/bin:/bin", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
			},
			(error, stdout) => done(error ? undefined : stdout.trim() || undefined),
		);
	});
	return top && isAbsolute(top) ? top : await realpath(cwd).catch(() => resolve(cwd));
}

/**
 * Reads `/markdown files [dir]` and `/markdown changes [dir] [changes]`. A first word that names
 * an existing folder is the root; otherwise the root is the default and every word is the comparison.
 */
export async function commandRequest(
	view: "files" | "changes",
	words: string,
	cwd: string,
	expandHome: (path: string) => string,
	signal?: AbortSignal,
): Promise<ProjectRequest> {
	const text = words.trim();
	const quoted = /^"([^"]+)"\s*(.*)$/u.exec(text);
	const [first = "", rest = ""] = quoted
		? [quoted[1], quoted[2]]
		: [text.split(/\s+/u)[0] ?? "", text.split(/\s+/u).slice(1).join(" ")];
	let root: string | undefined;
	if (first) {
		const candidate = resolve(cwd, expandHome(first));
		if (
			await stat(candidate)
				.then((s) => s.isDirectory())
				.catch(() => false)
		)
			root = candidate;
	}
	const changes = root ? rest : text;
	if (view === "files" && changes) throw new Error(`Not a folder: ${first}`);
	return {
		root: root ?? (await defaultProjectRoot(cwd, signal)),
		...(view === "changes" && { changes: changes || "" }),
	};
}
