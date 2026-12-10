import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Version of the native reader's `--pane` mode that this slice runs. */
export const PANE_MODE = 2;
/** A live launch requires an exact match between the reader and its host. */
export const PANE_PROTOCOL = 5;

/** Version of pinned open-request intake in pane mode. */
const PANE_OPEN_REQUEST = 1;
/** Version of the native pane's direct `--revision` and `--digest` inputs. */
export const PANE_REVISION = 1;
/** Version of the explicit native editor launch input. */
export const EDITOR_OPEN = 2;
/** Version of the native project launch: `--project` with a root and an optional file or comparison. */
export const PROJECT_OPEN = 1;
export type EditorOpenIntent = "scratchpad" | "file" | "edit" | "copy";

const BUILD_REMEDY = "Build it with node extensions/markdown/native/build.mts.";

type PaneCommand = { show: string[] } | { showUnavailable: string };

/** An Explorer section that a pane can open on at launch. */
export type PaneExplorer = "files" | "library";

/** At most one initial tab subject (a stored document or an absolute Markdown file), plus an optional Explorer section. */
export type PaneSubject =
	| { document: string; pin?: { revision: number; digest: string }; file?: never; explorer?: PaneExplorer }
	| { file: string; document?: never; pin?: never; explorer?: PaneExplorer }
	| { explorer?: PaneExplorer; document?: never; file?: never; pin?: never };

function manifest(path: string): Record<string, unknown> | undefined {
	let build: unknown;
	try {
		const info = lstatSync(join(path, "Contents", "Resources", "build.json"));
		if (!info.isFile() || info.size > 16384) return undefined;
		build = JSON.parse(readFileSync(join(path, "Contents", "Resources", "build.json"), "utf8"));
	} catch {
		return undefined;
	}
	return typeof build === "object" && build !== null ? (build as Record<string, unknown>) : undefined;
}

function paneSubjectArguments(build: Record<string, unknown>, subject: PaneSubject): PaneCommand {
	if (subject.explorer !== undefined && subject.explorer !== "files" && subject.explorer !== "library")
		return { showUnavailable: "An Explorer launch section must be files or library." };
	if (subject.document !== undefined && subject.file !== undefined)
		return { showUnavailable: "A pane launch takes at most one subject: a stored document or a Markdown file." };
	if (subject.pin !== undefined && subject.document === undefined)
		return { showUnavailable: "A revision pin requires a stored document." };
	const extra = subject.explorer !== undefined ? ["--explorer", subject.explorer] : [];
	if (subject.file !== undefined) {
		if (!isAbsolute(subject.file))
			return { showUnavailable: "A file launch requires an absolute file path. No reader was started." };
		return { show: [...extra, "--file", subject.file] };
	}
	if (subject.document === undefined) return { show: extra };
	if (!subject.pin) return { show: [...extra, subject.document] };
	if (build.paneRevision !== PANE_REVISION)
		return { showUnavailable: `The installed reader app cannot open an exact revision in a pane. ${BUILD_REMEDY}` };
	return {
		show: [...extra, subject.document, "--revision", String(subject.pin.revision), "--digest", subject.pin.digest],
	};
}

/**
 * The command that opens a native reader pane over the terminal pane that runs it, rooted at the
 * folder its Explorer shows, with an optional stored document or Markdown file tab and starting
 * Explorer section. The installed app must declare contract 1 and pane mode 2 in its `build.json`;
 * otherwise the result names the reason and the build command instead of a command. A pinned
 * command requires support for the exact revision and digest.
 */
export function paneCommand(
	app: string | undefined,
	store: string,
	root: string,
	subject: PaneSubject = {},
): PaneCommand {
	if (!app) return { showUnavailable: `No reader app is configured. ${BUILD_REMEDY}` };
	const build = manifest(app);
	if (!build) return { showUnavailable: `The reader app is not installed at ${app}. ${BUILD_REMEDY}` };
	if (build.contract !== 1 || build.pane !== PANE_MODE)
		return { showUnavailable: `The installed reader app cannot show documents in a pane. ${BUILD_REMEDY}` };
	const tail = paneSubjectArguments(build, subject);
	if ("showUnavailable" in tail) return tail;
	return {
		show: [join(app, "Contents", "MacOS", "MarkdownReader"), "--pane", "--store", store, "--root", root, ...tail.show],
	};
}

/** Opens a revision selected in an existing pinned request file. */
export function paneRequestCommand(app: string, root: string, request: string): PaneCommand {
	const build = manifest(app);
	if (!build) return { showUnavailable: `The reader app is not installed. ${BUILD_REMEDY}` };
	if (build.contract !== 1 || build.pane !== PANE_MODE || build.paneOpenRequest !== PANE_OPEN_REQUEST)
		return { showUnavailable: `The reader app cannot accept a pinned request in a pane. ${BUILD_REMEDY}` };
	return { show: [join(app, "Contents", "MacOS", "MarkdownReader"), "--pane", "--root", root, request] };
}

/** Only a compatible installed app accepts an explicit editor action. Source content never supplies a command. */
export function editorCommand(
	app: string,
	store: string,
	root: string,
	intent: EditorOpenIntent,
	input?: string,
	origin?: unknown,
): PaneCommand {
	const build = manifest(app);
	if (!build) return { showUnavailable: `The editor app is missing or incomplete. ${BUILD_REMEDY}` };
	if (build.contract !== 1 || build.editorOpen !== EDITOR_OPEN || build.pane !== PANE_MODE)
		return { showUnavailable: `The installed app cannot open an editor in a pane. ${BUILD_REMEDY}` };
	if ((intent === "scratchpad") !== (input === undefined))
		return { showUnavailable: "Scratchpad takes no input; file, edit and copy require an explicit input." };
	const show = [
		join(app, "Contents", "MacOS", "MarkdownReader"),
		"--editor",
		"--surface",
		"pane",
		"--store",
		store,
		"--root",
		root,
		"--intent",
		intent,
	];
	if (origin !== undefined && origin !== null) {
		const value = JSON.stringify(origin);
		if (Buffer.byteLength(value) > 8192)
			return { showUnavailable: "The terminal return context exceeds the input limit." };
		show.push("--origin", value);
	}
	if (input !== undefined) show.push(input);
	return { show };
}

/** The installed app must declare project launches in its build.json; any other app refuses them with the build remedy. */
export function projectCommand(app: string, store: string, subject: string[], origin?: unknown): PaneCommand {
	const build = manifest(app);
	if (!build) return { showUnavailable: `The reader app is missing or incomplete. ${BUILD_REMEDY}` };
	if (build.contract !== 1 || build.projectOpen !== PROJECT_OPEN || build.pane !== PANE_MODE)
		return { showUnavailable: `The installed reader app cannot show a project. ${BUILD_REMEDY}` };
	const show = [join(app, "Contents", "MacOS", "MarkdownReader"), "--project", "--surface", "pane", "--store", store];
	if (origin !== undefined && origin !== null) {
		const value = JSON.stringify(origin);
		if (Buffer.byteLength(value) > 8192)
			return { showUnavailable: "The terminal return context exceeds the input limit." };
		show.push("--origin", value);
	}
	return { show: [...show, ...subject] };
}
