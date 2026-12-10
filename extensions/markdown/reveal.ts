import { execFile } from "node:child_process";
import { watch } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { liveArguments } from "./live-launch.ts";
import { type LiveAction, type LiveConfig, type LivePane, type LiveResult, PANE_PROTOCOL } from "./live-protocol.ts";
import {
	type EditorOpenIntent,
	editorCommand,
	PANE_MODE,
	paneCommand,
	paneRequestCommand,
	projectCommand,
} from "./pane-command.ts";
import { compareWord, defaultProjectRoot, type ProjectSubject, projectArguments } from "./project.ts";
import { type ResponseSnapshot, responseSnapshotWrite } from "./responses.ts";
import { readSettings } from "./settings.ts";
import { MarkdownStore, type StoredDocument } from "./store.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BUILD_REMEDY = "Run node extensions/markdown/native/build.mts with this client's Markdown app setting.";
/** The reader opens only in a Rex pane; without the invoking Rex terminal it refuses before it writes anything. */
const OUTSIDE_REX = "The Markdown reader opens only in a Rex pane, and this session has no Rex pane to open it beside.";
/** `newlySaved` is true only when this action wrote the revision; otherwise the document already existed. */
interface SavedDocument {
	root: string;
	storeId: string;
	documentId: string;
	title: string;
	revision: number;
	digest: string;
	newlySaved: boolean;
}
/** The revision and digest of a listed row; the adapter opens that revision or nothing. */
interface PinnedRevision {
	revision: number;
	digest: string;
}
type LaunchOrigin = {
	version: 1;
	terminal: "Rex";
	application: { bundleId: "com.superlogical.rex" };
	exact?: Record<string, unknown>;
};
/** The placement receipt is opaque here; the terminal-pane contract owns its fields. */
type PaneDispatch = {
	version: 1;
	outcome: "created" | "stale" | "unavailable" | "uncertain";
	detail: string;
	receipt?: unknown;
};
type RevealOutcome = SavedDocument &
	(
		| { state: "saved" }
		| { state: "accepted" | "not-confirmed"; request: string; pane: PaneDispatch }
		| { state: "navigated"; handle: string }
		| { state: "pane-unavailable" | "pane-uncertain"; request?: string; pane: PaneDispatch }
		| {
				state: "reveal-failed";
				reason: "app-missing" | "app-incompatible";
				remedy: string;
		  }
	);
/** The panes of the live bridge this conversation owns, as far as this module uses them. */
export interface OperatorPanes {
	list(): LivePane[];
	execute(handle: string, action: LiveAction, signal?: AbortSignal): Promise<LiveResult>;
}
export type PaneRoute = () => Promise<OperatorPanes | undefined>;
/**
 * The connected operator pane of this conversation. An operator command acts on the pane the
 * person already shows, and only a conversation without one receives a new pane instead.
 */
async function operatorPane(route?: PaneRoute): Promise<{ panes: OperatorPanes; handle: string } | undefined> {
	const panes = await route?.();
	const operator = panes?.list().filter((pane) => pane.origin === "operator") ?? [];
	const selected = [...operator].sort((a, b) => b.reportedAt - a.reportedAt)[0];
	return panes && selected ? { panes, handle: selected.handle } : undefined;
}
/** A failed navigation keeps its own message: an operator command never falls back to a second pane. */
function navigatedOutcome(saved: SavedDocument, result: LiveResult): RevealOutcome {
	if (result.status === "navigated") return { ...saved, state: "navigated", handle: result.handle };
	const detail = ("message" in result ? result.message : "The pane did not confirm the tab.").slice(0, 256);
	return {
		...saved,
		state: result.status === "uncertain" ? "pane-uncertain" : "pane-unavailable",
		pane: { version: 1, outcome: "unavailable", detail },
	};
}
/** Only tests replace the process runner; callers never supply an executable. */
export interface RevealRuntime {
	acceptanceMs?: number;
	run(
		executable: string,
		args: string[],
		options: { timeout: number; maxBuffer: number; signal?: AbortSignal; input?: string },
	): Promise<{ stdout: string }>;
}
const runtime: RevealRuntime = {
	run: (executable, args, { input, ...options }) =>
		new Promise((resolve, reject) => {
			const child = execFile(
				executable,
				args,
				{ ...options, encoding: "utf8", killSignal: "SIGKILL" },
				(error, stdout) => {
					if (error) reject(error);
					else resolve({ stdout });
				},
			);
			child.stdin?.on("error", () => {});
			child.stdin?.end(input);
		}),
};
export function readLaunchOrigin(value: unknown): LaunchOrigin | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const origin = value as Record<string, unknown>;
	const app = origin.application;
	if (
		origin.version !== 1 ||
		origin.terminal !== "Rex" ||
		typeof app !== "object" ||
		app === null ||
		!("bundleId" in app) ||
		app.bundleId !== "com.superlogical.rex"
	)
		return null;
	if (
		origin.exact !== undefined &&
		(typeof origin.exact !== "object" || origin.exact === null || Array.isArray(origin.exact))
	)
		return null;
	return {
		version: 1,
		terminal: "Rex",
		application: { bundleId: "com.superlogical.rex" },
		...(origin.exact === undefined ? {} : { exact: origin.exact as Record<string, unknown> }),
	};
}
/** Exceeds the helper's own child deadline plus process start, so a slow terminal still yields the helper's result. */
const ORIGIN_TIMEOUT_MS = 4000;
async function captureOrigin(signal: AbortSignal, processRuntime: RevealRuntime): Promise<LaunchOrigin | null> {
	try {
		const result = await processRuntime.run(
			process.execPath,
			[join(PACKAGE_ROOT, "extensions", "rex", "terminal-origin.ts"), "capture"],
			{ timeout: ORIGIN_TIMEOUT_MS, maxBuffer: 8192, signal },
		);
		return readLaunchOrigin(JSON.parse(result.stdout));
	} catch {
		return null;
	}
}
/** An event-based deadline observes request consumption, not rendering or focus. */
export async function waitForAcceptance(request: string, signal: AbortSignal, milliseconds = 5000): Promise<boolean> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const done = (accepted: boolean, error?: unknown) => {
			clearTimeout(timer);
			watcher.close();
			signal.removeEventListener("abort", abort);
			if (error) reject(error);
			else resolve(accepted);
		};
		const inspect = () => {
			void lstat(request).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") done(true);
			});
		};
		const watcher = watch(dirname(request), (_event, name) => {
			if (name === basename(request)) inspect();
		});
		const timer = setTimeout(() => done(false), milliseconds);
		const abort = () => done(false, signal.reason);
		watcher.on("error", () => done(false));
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		else inspect();
	});
}
async function storeIdentity(root: string): Promise<string> {
	try {
		const value = await new MarkdownStore(root).identity();
		if (!value) throw new Error("Store identity is absent.");
		return value.storeId;
	} catch {
		throw new Error("The document store is not readable on this machine. No document transfer route is configured.");
	}
}
function savedDocument(root: string, storeId: string, value: StoredDocument, newlySaved: boolean): SavedDocument {
	return {
		root,
		storeId,
		documentId: value.document.id,
		title: value.document.title,
		revision: value.revision.revision,
		digest: value.revision.digest,
		newlySaved,
	};
}
export async function selectStored(
	root: string,
	id: string,
	expectedStoreId?: string,
	pin?: PinnedRevision,
): Promise<SavedDocument> {
	const storeId = await storeIdentity(root);
	if (expectedStoreId !== undefined && storeId !== expectedStoreId)
		throw new Error("The local store identity differs from the host's store. No document was opened.");
	if (expectedStoreId !== undefined) {
		if (!/^md-[a-f0-9]{20}$/u.test(id)) throw new Error("The published document is not locally available.");
		const directory = await lstat(join(root, "documents", id)).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		if (!directory?.isDirectory()) throw new Error("The published document is not locally available.");
	}
	const value = await new MarkdownStore(root).get(id, pin?.revision);
	if (expectedStoreId !== undefined && value.document.kind !== "published")
		throw new Error("The host identity does not name a published document.");
	if (pin && value.revision.digest !== pin.digest)
		throw new Error("The selected revision differs from the listed one. No document was opened.");
	return savedDocument(root, storeId, value, false);
}
export async function saveResponse(response: ResponseSnapshot, root: string): Promise<SavedDocument> {
	const store = new MarkdownStore(root);
	const { sourceKey, input } = responseSnapshotWrite(response);
	const result = await store.snapshot(sourceKey, "response", input);
	return savedDocument(root, await storeIdentity(root), result, !result.replayed);
}
/** Saving and origin capture overlap; only their completed results reach the open request. */
export async function materializeAndReveal(
	save: () => Promise<SavedDocument>,
	signal: AbortSignal,
	options: { gui: boolean; runtime?: RevealRuntime; live?: LiveConfig; panes?: PaneRoute; cwd?: string },
): Promise<RevealOutcome> {
	signal.throwIfAborted();
	const processRuntime = options.runtime ?? runtime;
	const origin = options.gui ? captureOrigin(signal, processRuntime) : Promise.resolve(null);
	const [saved, launchOrigin] = await Promise.all([save(), origin]);
	signal.throwIfAborted();
	if (!options.gui) return { ...saved, state: "saved" };
	return revealWithOrigin(saved, signal, processRuntime, launchOrigin, options);
}
async function appStatus(app: string, live = false): Promise<"app-missing" | "app-incompatible" | undefined> {
	try {
		const manifest = join(app, "Contents", "Resources", "build.json");
		const stat = await lstat(manifest);
		if (!stat.isFile() || stat.size > 8192) return "app-incompatible";
		const build: unknown = JSON.parse(await readFile(manifest, "utf8"));
		if (typeof build !== "object" || build === null || !("contract" in build) || build.contract !== 1)
			return "app-incompatible";
		if (live && (!("paneProtocol" in build) || build.paneProtocol !== PANE_PROTOCOL)) return "app-incompatible";
		if (!("pane" in build) || build.pane !== PANE_MODE || !("paneOpenRequest" in build) || build.paneOpenRequest !== 1)
			return "app-incompatible";
		return undefined;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? "app-missing" : "app-incompatible";
	}
}
async function dispatchPane(
	app: string,
	root: string,
	request: string,
	origin: LaunchOrigin | null,
	signal: AbortSignal,
	processRuntime: RevealRuntime,
	live: LiveConfig | undefined,
	target: StoredTarget,
): Promise<PaneDispatch> {
	const command = paneRequestCommand(app, root, request);
	if ("showUnavailable" in command) return { version: 1, outcome: "unavailable", detail: command.showUnavailable };
	return launchPane(command.show, origin, signal, processRuntime, live, target);
}
function outsideRex(): PaneDispatch {
	return { version: 1, outcome: "unavailable", detail: OUTSIDE_REX };
}
function outsideRexNotice(level?: (level: RevealLevel) => void): string {
	level?.("warning");
	return OUTSIDE_REX;
}
type StoredTarget = Pick<SavedDocument, "documentId" | "revision">;
function storedTarget({ documentId, revision }: SavedDocument): StoredTarget {
	return { documentId, revision };
}
async function launchPane(
	argv: string[],
	origin: LaunchOrigin | null,
	signal: AbortSignal,
	processRuntime: RevealRuntime,
	live?: LiveConfig,
	target?: StoredTarget,
): Promise<PaneDispatch> {
	signal.throwIfAborted();
	const launch = await liveArguments(argv, live, { origin: "operator", ...target }).catch((error: unknown) => {
		if (signal.aborted) throw error;
		return undefined;
	});
	if (!launch)
		return {
			version: 1,
			outcome: "unavailable",
			detail: "Pi did not reserve the live launch. No Rex pane was requested.",
		};
	if (signal.aborted) {
		await launch.remove();
		signal.throwIfAborted();
	}
	const result = await dispatchPaneArgv(launch.argv, origin, signal, processRuntime);
	if (result.outcome === "unavailable" || result.outcome === "stale") await launch.remove();
	return result;
}
async function dispatchPaneArgv(
	argv: string[],
	origin: LaunchOrigin | null,
	signal: AbortSignal,
	processRuntime: RevealRuntime,
): Promise<PaneDispatch> {
	signal.throwIfAborted();
	try {
		const output = await processRuntime.run(
			process.execPath,
			[join(PACKAGE_ROOT, "extensions", "rex", "terminal-pane.ts"), "split"],
			{
				timeout: 7000,
				maxBuffer: 32768,
				signal,
				input: JSON.stringify({
					version: 1,
					origin,
					argv,
					cwd: process.cwd(),
					placement: { side: "left", share: 0.5 },
				}),
			},
		);
		const value = JSON.parse(output.stdout) as PaneDispatch;
		if (
			value?.version !== 1 ||
			!["created", "stale", "unavailable", "uncertain"].includes(value.outcome) ||
			typeof value.detail !== "string" ||
			value.detail.length > 256 ||
			/[\p{Cc}\p{Cf}]/u.test(value.detail) ||
			(value.outcome === "created" && !value.receipt)
		)
			throw new Error("Invalid pane result.");
		return value;
	} catch {
		return { version: 1, outcome: "uncertain", detail: "Pane creation is unconfirmed. Do not retry automatically." };
	}
}
async function acceptanceOutcome(
	saved: SavedDocument,
	request: string,
	signal: AbortSignal,
	processRuntime: RevealRuntime,
	pane: PaneDispatch,
): Promise<RevealOutcome> {
	try {
		const accepted = await waitForAcceptance(request, signal, processRuntime.acceptanceMs ?? 5000);
		signal.throwIfAborted();
		return { ...saved, state: accepted ? "accepted" : "not-confirmed", request, pane };
	} catch {
		return { ...saved, state: "not-confirmed", request, pane };
	}
}
async function revealWithOrigin(
	saved: SavedDocument,
	signal: AbortSignal,
	processRuntime: RevealRuntime,
	launchOrigin: LaunchOrigin | null,
	options: { live?: LiveConfig; panes?: PaneRoute; cwd?: string },
): Promise<RevealOutcome> {
	signal.throwIfAborted();
	const app = readSettings({ agentDir: getAgentDir() }).values.app;
	const status = await appStatus(app, options.live !== undefined);
	signal.throwIfAborted();
	if (status) return { ...saved, state: "reveal-failed", reason: status, remedy: BUILD_REMEDY };
	const identity = await storeIdentity(saved.root);
	signal.throwIfAborted();
	if (identity !== saved.storeId) throw new Error("The local store identity changed. No document was opened.");
	const store = new MarkdownStore(saved.root);
	const exact = await store.get(saved.documentId, saved.revision);
	signal.throwIfAborted();
	if (exact.revision.digest !== saved.digest)
		throw new Error("The saved revision digest changed. No document was opened.");
	// The person's own pane already shows tabs: the command opens or activates one there.
	const connected = await operatorPane(options.panes);
	if (connected) {
		const result = await connected.panes.execute(
			connected.handle,
			{
				op: "navigate",
				storeId: saved.storeId,
				documentId: saved.documentId,
				revision: saved.revision,
				digest: saved.digest,
			},
			signal,
		);
		return navigatedOutcome(saved, result);
	}
	if (!launchOrigin) return { ...saved, state: "pane-unavailable", pane: outsideRex() };
	const root = await defaultProjectRoot(options.cwd ?? process.cwd(), signal);
	signal.throwIfAborted();
	const request = await store.writeOpenRequest(saved.documentId, saved.revision, launchOrigin);
	const pane = await dispatchPane(
		app,
		root,
		request,
		launchOrigin,
		signal,
		processRuntime,
		options.live,
		storedTarget(saved),
	);
	if (pane.outcome !== "created")
		return { ...saved, state: pane.outcome === "uncertain" ? "pane-uncertain" : "pane-unavailable", request, pane };
	if (signal.aborted) return { ...saved, state: "pane-uncertain", request, pane };
	return acceptanceOutcome(saved, request, signal, processRuntime, pane);
}
export type RevealOptions = {
	runtime?: RevealRuntime;
	live?: LiveConfig;
	level?: (level: RevealLevel) => void;
	/** The live bridge that owns this conversation's operator pane. */
	panes?: PaneRoute;
	/** The session directory: the Explorer root comes from it. */
	cwd?: string;
};
export async function openResponse(
	response: ResponseSnapshot,
	signal: AbortSignal,
	gui = true,
	live?: LiveConfig,
	level?: (level: RevealLevel) => void,
	options: Pick<RevealOptions, "panes" | "cwd"> = {},
): Promise<string> {
	const root = readSettings({ agentDir: getAgentDir() }).values.dir;
	return revealNotice(
		await materializeAndReveal(() => saveResponse(response, root), signal, { gui, live, ...options }),
		level,
	);
}
export async function openStored(
	root: string,
	id: string,
	signal: AbortSignal,
	options: RevealOptions & {
		gui: boolean;
		storeId?: string;
		pin?: PinnedRevision;
		/** Reports the stored document that this open showed or selected. */
		used?: (document: { id: string; title: string }) => void;
	},
): Promise<string> {
	const outcome = await materializeAndReveal(
		() => selectStored(root, id, options.storeId, options.pin),
		signal,
		options,
	);
	if (outcome.state === "accepted" || outcome.state === "saved")
		options.used?.({ id: outcome.documentId, title: outcome.title });
	return revealNotice(outcome, options.level);
}
export type RevealLevel = "info" | "warning" | "error";
type EditorRevealOptions = RevealOptions;
async function launchEditorPane(
	argv: string[],
	origin: LaunchOrigin | null,
	signal: AbortSignal,
	processRuntime: RevealRuntime,
	live?: LiveConfig,
	target?: StoredTarget,
): Promise<string | undefined> {
	const pane = await launchPane(argv, origin, signal, processRuntime, live, target);
	if (pane.outcome === "uncertain" || signal.aborted)
		return "Editor pane creation is unconfirmed. Do not retry automatically.";
	return pane.outcome === "created" ? undefined : pane.detail;
}
type EditorReveal = { accepted: boolean; notice: string };
async function revealEditor(
	root: string,
	intent: EditorOpenIntent,
	input: string | undefined,
	signal: AbortSignal,
	origin: LaunchOrigin | null,
	options: EditorRevealOptions,
	target?: StoredTarget,
): Promise<EditorReveal> {
	const processRuntime = options.runtime ?? runtime;
	signal.throwIfAborted();
	const app = readSettings({ agentDir: getAgentDir() }).values.app;
	if (options.live) {
		const status = await appStatus(app, true);
		signal.throwIfAborted();
		if (status) throw new Error(`The installed app cannot connect to the invoking conversation. ${BUILD_REMEDY}`);
	}
	const explorer = await defaultProjectRoot(options.cwd ?? process.cwd(), signal);
	signal.throwIfAborted();
	const command = editorCommand(
		app,
		root,
		explorer,
		intent,
		input,
		intent === "scratchpad" || intent === "file" ? origin : undefined,
	);
	if ("showUnavailable" in command) throw new Error(command.showUnavailable);
	const notice = await launchEditorPane(command.show, origin, signal, processRuntime, options.live, target);
	if (notice) {
		options.level?.("warning");
		return { accepted: false, notice };
	}
	return editorLaunchNotice(intent, input, signal, processRuntime, options.level);
}
async function editorLaunchNotice(
	intent: EditorOpenIntent,
	input: string | undefined,
	signal: AbortSignal,
	processRuntime: RevealRuntime,
	level?: (level: RevealLevel) => void,
): Promise<EditorReveal> {
	if ((intent === "edit" || intent === "copy") && input) {
		const accepted = await waitForAcceptance(input, signal, processRuntime.acceptanceMs ?? 5000).catch(() => false);
		if (!accepted) level?.("warning");
		return {
			accepted,
			notice: accepted
				? "The Markdown editor accepted the selected revision. Native edits retain private recovery; captured records stay unchanged."
				: "The editor launch was requested; document acceptance is unconfirmed. Do not retry automatically.",
		};
	}
	return {
		accepted: false,
		notice: "Rex created the editor pane. Editor focus and readiness are not yet confirmed.",
	};
}
/** The connected pane opens or activates the tab for the project, and no second pane is opened. */
async function navigateProject(
	connected: { panes: OperatorPanes; handle: string },
	subject: ProjectSubject,
	what: string,
	signal: AbortSignal,
	level?: (level: RevealLevel) => void,
): Promise<string> {
	const result = await connected.panes.execute(
		connected.handle,
		{
			op: "navigate",
			project: {
				root: subject.root,
				view: subject.view,
				...(subject.path !== undefined && { path: subject.path }),
				...(subject.line !== undefined && { line: subject.line }),
				...(subject.compare && { compare: compareWord(subject.compare) }),
			},
		},
		signal,
	);
	if (result.status === "navigated") {
		level?.("info");
		return `The reader confirmed the ${what} tab in your pane.`;
	}
	level?.("warning");
	return `${"message" in result ? result.message : "The pane did not confirm the tab."} No other pane was opened.`;
}
/**
 * Shows a folder's files or changes in the reader: the person's connected pane opens or activates a
 * tab for it, and a conversation without one receives a pane in a split beside the session.
 */
export async function openProject(
	subject: ProjectSubject,
	signal: AbortSignal,
	options: EditorRevealOptions = {},
): Promise<string> {
	const processRuntime = options.runtime ?? runtime;
	signal.throwIfAborted();
	const settings = readSettings({ agentDir: getAgentDir() }).values;
	if (options.live && (await appStatus(settings.app, true)))
		throw new Error(`The installed app cannot connect to the invoking conversation. ${BUILD_REMEDY}`);
	const what = subject.view === "changes" ? "changes" : "files";
	const connected = await operatorPane(options.panes);
	if (connected) return await navigateProject(connected, subject, what, signal, options.level);
	const origin = await captureOrigin(signal, processRuntime);
	if (!origin) return outsideRexNotice(options.level);
	const command = projectCommand(settings.app, settings.dir, projectArguments(subject), origin);
	if ("showUnavailable" in command) throw new Error(command.showUnavailable);
	const notice = await launchEditorPane(command.show, origin, signal, processRuntime, options.live);
	if (notice) {
		options.level?.("warning");
		return notice;
	}
	return `Rex created a reader pane for the project ${what}. Readiness is not yet confirmed.`;
}
/**
 * Shows the Library section of the Explorer: the person's connected pane opens and focuses it in
 * place, and a conversation without one receives a reader pane on Library in a split beside the session.
 */
export async function openLibrary(signal: AbortSignal, options: EditorRevealOptions = {}): Promise<string> {
	const processRuntime = options.runtime ?? runtime;
	signal.throwIfAborted();
	const settings = readSettings({ agentDir: getAgentDir() }).values;
	if (options.live && (await appStatus(settings.app, true)))
		throw new Error(`The installed app cannot connect to the invoking conversation. ${BUILD_REMEDY}`);
	const connected = await operatorPane(options.panes);
	if (connected) {
		const root = await defaultProjectRoot(options.cwd ?? process.cwd(), signal);
		signal.throwIfAborted();
		const result = await connected.panes.execute(
			connected.handle,
			{ op: "navigate", explorer: "library", root },
			signal,
		);
		if (result.status === "navigated") {
			options.level?.("info");
			return "The reader confirmed the Library in your pane.";
		}
		options.level?.("warning");
		return `${"message" in result ? result.message : "The pane did not confirm the Library."} No other pane was opened.`;
	}
	const origin = await captureOrigin(signal, processRuntime);
	if (!origin) return outsideRexNotice(options.level);
	const root = await defaultProjectRoot(options.cwd ?? process.cwd(), signal);
	signal.throwIfAborted();
	const command = paneCommand(settings.app, settings.dir, root, { explorer: "library" });
	if ("showUnavailable" in command) throw new Error(command.showUnavailable);
	const notice = await launchEditorPane(command.show, origin, signal, processRuntime, options.live);
	if (notice) {
		options.level?.("warning");
		return notice;
	}
	return "Rex created a Library pane. Readiness is not yet confirmed.";
}
/** Explicit client-local editor actions; none starts model work or sends conversation text. */
export async function openScratchpad(signal: AbortSignal, options: EditorRevealOptions = {}): Promise<string> {
	signal.throwIfAborted();
	const root = readSettings({ agentDir: getAgentDir() }).values.dir;
	const origin = await captureOrigin(signal, options.runtime ?? runtime);
	if (!origin) return outsideRexNotice(options.level);
	return (await revealEditor(root, "scratchpad", undefined, signal, origin, options)).notice;
}
export async function openEditorFile(
	path: string,
	signal: AbortSignal,
	options: EditorRevealOptions = {},
): Promise<string> {
	signal.throwIfAborted();
	if (!isAbsolute(path) || path.length > 4096 || /[\p{Cc}\ud800-\udfff]/u.test(path))
		throw new Error("Edit file requires an explicit absolute path without control characters.");
	const root = readSettings({ agentDir: getAgentDir() }).values.dir;
	const origin = await captureOrigin(signal, options.runtime ?? runtime);
	if (!origin) return outsideRexNotice(options.level);
	return (await revealEditor(root, "file", path, signal, origin, options)).notice;
}
async function openEditorSelection(
	select: () => Promise<SavedDocument>,
	intent: "edit" | "copy",
	signal: AbortSignal,
	options: EditorRevealOptions,
): Promise<EditorReveal> {
	signal.throwIfAborted();
	const [saved, origin] = await Promise.all([select(), captureOrigin(signal, options.runtime ?? runtime)]);
	signal.throwIfAborted();
	if (!origin) return { accepted: false, notice: outsideRexNotice(options.level) };
	const store = new MarkdownStore(saved.root);
	if ((await store.identity())?.storeId !== saved.storeId)
		throw new Error("The selected store or revision changed. No editor was opened.");
	const current = await store.get(saved.documentId, saved.revision);
	if (current.revision.digest !== saved.digest)
		throw new Error("The selected store or revision changed. No editor was opened.");
	if (intent === "edit" && current.document.kind !== "published")
		throw new Error(`This snapshot is read-only. Use /markdown copy ${saved.documentId} to edit a copy.`);
	signal.throwIfAborted();
	const request = await store.writeOpenRequest(saved.documentId, saved.revision, origin);
	signal.throwIfAborted();
	return revealEditor(saved.root, intent, request, signal, origin, options, storedTarget(saved));
}
export async function openEditorStored(
	root: string,
	id: string,
	intent: "edit" | "copy",
	signal: AbortSignal,
	options: EditorRevealOptions & {
		storeId?: string;
		pin?: PinnedRevision;
		/** Reports the stored document that this editor opened. */
		used?: (document: { id: string; title: string }) => void;
	} = {},
): Promise<string> {
	let selected: SavedDocument | undefined;
	const select = async () => {
		selected = await selectStored(root, id, options.storeId, options.pin);
		return selected;
	};
	const result = await openEditorSelection(select, intent, signal, options);
	if (result.accepted && selected) options.used?.({ id: selected.documentId, title: selected.title });
	return result.notice;
}
export async function openEditorResponse(
	response: ResponseSnapshot,
	signal: AbortSignal,
	options: EditorRevealOptions = {},
): Promise<string> {
	const root = readSettings({ agentDir: getAgentDir() }).values.dir;
	return (await openEditorSelection(() => saveResponse(response, root), "copy", signal, options)).notice;
}
export function revealNotice(outcome: RevealOutcome, level?: (level: RevealLevel) => void): string {
	level?.(
		outcome.state === "saved" || outcome.state === "accepted" || outcome.state === "navigated" ? "info" : "warning",
	);
	const identity = `${outcome.documentId} revision ${outcome.revision}`;
	const saved = outcome.newlySaved ? `Saved ${identity}.` : `Selected ${identity}.`;
	if (outcome.state === "saved") return `${saved} No window was opened.`;
	if (outcome.state === "reveal-failed") {
		const reason = {
			"app-missing": "The reader app is missing",
			"app-incompatible": "The reader app has an incompatible build",
		}[outcome.reason];
		return `${saved} ${reason}. ${outcome.remedy}`;
	}
	if (outcome.state === "navigated") return `${saved} The reader confirmed the tab in your pane.`;
	if (outcome.state === "pane-unavailable") return `${saved} ${outcome.pane.detail}`;
	if (outcome.state === "pane-uncertain")
		return `${saved} Pane creation is unconfirmed. Do not retry automatically or close an unconfirmed pane.`;
	if (outcome.state === "accepted") return `Markdown Reader accepted ${identity}.`;

	return `${saved} Rex confirmed pane creation, but the reader did not confirm acceptance within 5 seconds. Do not retry automatically.`;
}
