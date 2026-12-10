import { arr, int, lit, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import type { LiveBridge } from "./live-bridge.ts";
import { withLiveShow } from "./live-launch.ts";
import type { LiveAction, LiveConfig } from "./live-protocol.ts";
import { paneCommand, projectCommand } from "./pane-command.ts";
import { LaunchSchema, PaneViewSchema, paneInventory } from "./pane-state.ts";
import {
	compareWord,
	defaultProjectRoot,
	type ProjectRequest,
	type ProjectSubject,
	projectArguments,
	projectSubject,
	resolveMarkdownFile,
} from "./project.ts";
import type { MarkdownStore } from "./store.ts";

export const ShowOutcomes = [
	obj({ status: lit("navigated"), workspace: str(), document: str(), handle: str(), view: PaneViewSchema }),
	obj({ status: lit("pending"), pending: arr(LaunchSchema), message: str() }),
	obj({
		status: lit("launch"),
		project: obj({ root: str(), view: str() }),
		argv: arr(str()),
		launchId: str(),
		expiresAt: int(),
		message: str(),
	}),
	obj({
		status: lit("launch"),
		documentId: str(),
		revision: opt(int()),
		argv: arr(str()),
		launchId: str(),
		expiresAt: int(),
		message: str(),
	}),
	obj({
		status: lit("launch"),
		file: str(),
		root: str(),
		argv: arr(str()),
		launchId: str(),
		expiresAt: int(),
		message: str(),
	}),
] as const;
/** Every result of a show: a confirmed navigation, an outstanding launch, a one-use launch offer or a refusal. */
export const ShowResultSchema = union([
	...ShowOutcomes,
	obj({ status: oneOf(["stale", "busy", "closed", "error", "uncertain"]), message: str() }),
]);
export type ShowResult = Static<typeof ShowResultSchema>;
export type ShowInput = {
	document?: string;
	file?: string;
	revision?: number;
	handle?: string;
	project?: ProjectRequest;
};

export interface ShowOptions {
	store: MarkdownStore;
	/** The session directory: a relative file show resolves from it, and it names the Explorer root. */
	cwd: string;
	app?: string;
	connection: () => Promise<LiveConfig>;
	checkRoute?: () => void;
}

const UNCERTAIN =
	" List panes to check the displayed view. Do not repeat the command or launch a replacement automatically.";

/** A stored document, a Markdown file or a project opens in the conversation's one agent pane. */
export async function showStored(
	bridge: LiveBridge | undefined,
	input: ShowInput,
	options: ShowOptions | undefined,
	signal?: AbortSignal,
) {
	if (!options)
		return { status: "error", message: "This host has no live show route. The saved document remains available." };
	if (input.project) return showProject(bridge, input, input.project, options, signal);
	if (input.file !== undefined) return showFile(bridge, input, input.file, options, signal);
	if (!input.document || !/^md-[a-f0-9]{20}$/u.test(input.document))
		return { status: "error", message: "Use the full stored document ID from markdown_read or markdown_publish." };
	const { store } = options;
	const identity = await store.identity();
	if (!identity) return { status: "error", message: "The Markdown store is absent. No pane was changed." };
	const selected = await store.get(input.document, input.revision);
	const documentId = selected.document.id;
	const pin =
		input.revision === undefined
			? undefined
			: { revision: selected.revision.revision, digest: selected.revision.digest };
	signal?.throwIfAborted();
	options.checkRoute?.();
	const selection = selectPane(paneInventory(bridge), input.handle);
	if (selection.status === "new") return offerLaunch(options, documentId, pin, signal);
	if (selection.status !== "reuse") return selection;
	if (!bridge) return { status: "closed", message: "The exact conversation is no longer available." };
	const same = selection.pane.view.storeId === identity.storeId && selection.pane.view.documentId === documentId;
	const current = !pin && same ? { currentRevision: selected.revision.revision } : undefined;
	// Navigation success comes from the rendered page, even if inventory already names this document.
	const result = await bridge.execute(
		selection.pane.handle,
		{ op: "navigate", storeId: identity.storeId, documentId, ...pin, ...current },
		signal,
	);
	if (result.status === "uncertain") return { ...result, message: `${result.message}${UNCERTAIN}` };
	return result;
}

/** A Markdown file anywhere on disk opens as a document tab, and the Explorer shows the session's root. */
async function showFile(
	bridge: LiveBridge | undefined,
	input: ShowInput,
	path: string,
	options: ShowOptions,
	signal?: AbortSignal,
) {
	if (input.document !== undefined || input.revision !== undefined)
		return { status: "error", message: "Show either a Markdown file or a stored document, not both." };
	let file: string;
	try {
		file = await resolveMarkdownFile(path, options.cwd);
	} catch (error) {
		return { status: "error", message: error instanceof Error ? error.message : String(error) };
	}
	signal?.throwIfAborted();
	const root = await defaultProjectRoot(options.cwd, signal);
	signal?.throwIfAborted();
	options.checkRoute?.();
	const selection = selectPane(paneInventory(bridge), input.handle);
	if (selection.status === "new") return offerFileLaunch(options, root, file, signal);
	if (selection.status !== "reuse") return selection;
	if (!bridge) return { status: "closed", message: "The exact conversation is no longer available." };
	const result = await bridge.execute(selection.pane.handle, { op: "navigate", file, root }, signal);
	if (result.status === "uncertain") return { ...result, message: `${result.message}${UNCERTAIN}` };
	return result;
}

/**
 * A project request opens one of four things in the agent's one pane: a comparison tab, a document
 * tab for a Markdown file, a code tab for any other file, or the Explorer rooted at the folder.
 */
async function showProject(
	bridge: LiveBridge | undefined,
	input: ShowInput,
	request: ProjectRequest,
	options: ShowOptions,
	signal?: AbortSignal,
) {
	if (input.document !== undefined || input.revision !== undefined || input.file !== undefined)
		return { status: "error", message: "Show one of a stored document, a Markdown file or a project." };
	let subject: ProjectSubject;
	try {
		subject = await projectSubject(request);
	} catch (error) {
		return { status: "error", message: error instanceof Error ? error.message : String(error) };
	}
	signal?.throwIfAborted();
	options.checkRoute?.();
	const selection = selectPane(paneInventory(bridge), input.handle);
	if (selection.status === "new") return offerProjectLaunch(options, subject, signal);
	if (selection.status !== "reuse") return selection;
	if (!bridge) return { status: "closed", message: "The exact conversation is no longer available." };
	const result = await bridge.execute(selection.pane.handle, projectNavigation(subject), signal);
	if (result.status === "uncertain") return { ...result, message: `${result.message}${UNCERTAIN}` };
	return result;
}

/** The navigate command for a resolved project subject; the reader decides which tab it makes. */
export function projectNavigation(subject: ProjectSubject): LiveAction {
	return {
		op: "navigate",
		project: {
			root: subject.root,
			view: subject.view,
			...(subject.path !== undefined && { path: subject.path }),
			...(subject.line !== undefined && { line: subject.line }),
			...(subject.compare && { compare: compareWord(subject.compare) }),
		},
	};
}

async function offerProjectLaunch(
	{ store, app, connection }: ShowOptions,
	subject: ProjectSubject,
	signal?: AbortSignal,
) {
	if (!app) return { status: "error", message: "No reader app is configured." };
	const command = projectCommand(app, store.root, projectArguments(subject));
	if ("showUnavailable" in command) return { status: "error", message: command.showUnavailable };
	const launch = await withLiveShow(
		{ show: command.show } as { show?: string[]; showUnavailable?: string },
		app,
		connection,
		signal,
	);
	if (!launch.show || !launch.launchId || !launch.expiresAt)
		return {
			status: "error",
			message: launch.showUnavailable ?? "No live launch was reserved. Check the pane list before requesting a launch.",
		};
	return {
		status: "launch",
		project: { root: subject.root, view: subject.view },
		launchId: launch.launchId,
		expiresAt: launch.expiresAt,
		argv: launch.show,
		message: `Run this exact one-use argv as the program of a new pane, with no target, before ${new Date(launch.expiresAt).toISOString()}, and set the pane to close when its program ends. This offer does not confirm startup or display. Use list to confirm the project; do not start a second pane.`,
	};
}

type Inventory = ReturnType<typeof paneInventory>;
type Selection =
	| { status: "new" }
	| { status: "reuse"; pane: Inventory["panes"][number] }
	| { status: "pending"; pending: Inventory["pending"]; message: string }
	| { status: "busy" | "closed" | "error"; message: string };
/**
 * One agent pane per conversation: a connected agent pane always takes the show, an outstanding
 * agent launch holds the place of a pane that is starting, and only a conversation without either
 * receives a launch offer.
 */
function selectPane(inventory: Inventory, handle?: string): Selection {
	const eligible = inventory.panes.filter((pane) => pane.origin === "agent");
	if (handle === undefined && eligible.length > 1)
		return {
			status: "busy",
			message: "More than one agent pane is connected. List panes and specify its exact handle.",
		};
	const pane = handle === undefined ? eligible[0] : inventory.panes.find((item) => item.handle === handle);
	if (handle !== undefined && !pane)
		return {
			status: "closed",
			message:
				"That exact handle is not connected to this conversation. No other pane was selected. Use list to check its state.",
		};
	if (pane?.origin === "operator")
		return {
			status: "error",
			message: "This is an operator pane. Only an agent pane from this conversation accepts show.",
		};
	if (pane) return { status: "reuse", pane };
	const pending = inventory.pending.filter((launch) => launch.origin === "agent");
	if (pending.length)
		return {
			status: "pending",
			pending,
			message:
				"An agent launch is outstanding. An offer is not a started pane. Use list to check for a connected handle; do not open another pane.",
		};
	return { status: "new" };
}

async function offerLaunch(
	{ store, app, cwd, connection }: ShowOptions,
	documentId: string,
	pin: { revision: number; digest: string } | undefined,
	signal?: AbortSignal,
) {
	if (!app) return { status: "error", message: "No reader app is configured." };
	const root = await defaultProjectRoot(cwd, signal);
	signal?.throwIfAborted();
	const command = paneCommand(app, store.root, root, { document: documentId, ...(pin && { pin }) });
	if ("showUnavailable" in command) return { status: "error", message: command.showUnavailable };
	const target = { documentId, ...(pin && { revision: pin.revision }) };
	const offer: typeof target & { show?: string[]; showUnavailable?: string } = { ...target, show: command.show };
	const launch = await withLiveShow(offer, app, connection, signal);
	if (!launch.show || !launch.launchId || !launch.expiresAt)
		return {
			status: "error",
			message: launch.showUnavailable ?? "No live launch was reserved. Check the pane list before requesting a launch.",
		};
	return {
		status: "launch",
		...target,
		launchId: launch.launchId,
		expiresAt: launch.expiresAt,
		argv: launch.show,
		message: `Run this exact one-use argv as the program of a new pane, with no target, before ${new Date(launch.expiresAt).toISOString()}, and set the pane to close when its program ends. This offer does not confirm startup or display. Use list to confirm the document and revision; do not start a second pane.`,
	};
}

async function offerFileLaunch(
	{ store, app, connection }: ShowOptions,
	root: string,
	file: string,
	signal?: AbortSignal,
) {
	if (!app) return { status: "error", message: "No reader app is configured." };
	const command = paneCommand(app, store.root, root, { file });
	if ("showUnavailable" in command) return { status: "error", message: command.showUnavailable };
	const launch = await withLiveShow(
		{ show: command.show } as { show?: string[]; showUnavailable?: string },
		app,
		connection,
		signal,
	);
	if (!launch.show || !launch.launchId || !launch.expiresAt)
		return {
			status: "error",
			message: launch.showUnavailable ?? "No live launch was reserved. Check the pane list before requesting a launch.",
		};
	return {
		status: "launch",
		file,
		root,
		launchId: launch.launchId,
		expiresAt: launch.expiresAt,
		argv: launch.show,
		message: `Run this exact one-use argv as the program of a new pane, with no target, before ${new Date(launch.expiresAt).toISOString()}, and set the pane to close when its program ends. This offer does not confirm startup or display. Use list to confirm the file; do not start a second pane.`,
	};
}
