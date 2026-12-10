import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { createBriefTool } from "./brief-tool.ts";
import { MARKDOWN_USAGE, markdownCompletions, markdownHelp } from "./commands.ts";
import { toolDisplay } from "./display.ts";
import { documentsFolderSync, installDocumentsFolder } from "./documents-folder.ts";
import { markdownContribution } from "./durable.ts";
import { ordinaryLive } from "./live-host.ts";
import type { LiveConfig } from "./live-protocol.ts";
import { createLiveTool, createLocalShow } from "./live-tool.ts";
import { paneInventory } from "./pane-state.ts";
import { coverageText, createPublishTool, fileSnapshotInput, referenceSummary } from "./publish.ts";
import { createReadTool } from "./read.ts";
import { checkReader, type UpdateReporter, updateNow } from "./reader-update.ts";
import { type ResponseSnapshot, readOrdinary, recentOrdinary } from "./responses.ts";
import type { OperatorPanes, RevealLevel } from "./reveal.ts";
import { publishSettings, readSettings } from "./settings.ts";
import { MarkdownStore } from "./store.ts";
import { writingOptions } from "./writing-config.ts";

type Connection = () => Promise<LiveConfig | undefined>;

const OWNER = fileURLToPath(import.meta.url);
/** Published documents that stay in the Inbox this long without a new revision move to Trash. */
const INBOX_DAYS = 14;
const localSettings = () => readSettings({ agentDir: getAgentDir() }).values;
const clean = (error: unknown) =>
	(error instanceof Error ? error.message : String(error)).replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 500);
function latest(ctx: ExtensionContext): ResponseSnapshot {
	const recent = recentOrdinary(ctx.sessionManager, { results: 1 });
	const row = recent.rows[0];
	if (!row) throw new Error(`No retained assistant response with text was found (stop: ${recent.stop}).`);
	return readOrdinary(ctx.sessionManager, row.entryId, recent.cutoff);
}
export function ordinaryLifecycle(pi: Pick<ExtensionAPI, "on">): () => AbortSignal {
	let controller = new AbortController();
	const withdraw = () => {
		controller.abort();
		controller = new AbortController();
	};
	pi.on("session_before_switch", withdraw);
	pi.on("session_before_fork", withdraw);
	pi.on("session_before_tree", withdraw);
	pi.on("session_shutdown", withdraw);
	return () => controller.signal;
}
type Route = { cwd: string; panes?: () => Promise<OperatorPanes | undefined> };
async function readLatest(
	ctx: ExtensionContext,
	signal: AbortSignal,
	route: Route,
	connection?: Connection,
	level?: (level: RevealLevel) => void,
): Promise<string> {
	const response = latest(ctx);
	const reveal = await import("./reveal.ts");
	signal.throwIfAborted();
	const live = await connection?.();
	signal.throwIfAborted();
	return reveal.openResponse(response, signal, ctx.mode === "tui", live, level, route);
}
async function openScratchpad(
	ctx: ExtensionContext,
	signal: AbortSignal,
	route: Route,
	connection?: Connection,
	level?: (level: RevealLevel) => void,
): Promise<string> {
	if (ctx.mode !== "tui") throw new Error("A scratchpad opens from the interactive terminal. No reader was opened.");
	const reveal = await import("./reveal.ts");
	signal.throwIfAborted();
	const live = await connection?.();
	signal.throwIfAborted();
	return reveal.openScratchpad(signal, { live, level, ...route });
}
function reportText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/\r\n/g, "\n")
		.replace(/[\p{Cc}\p{Cf}]/gu, (char) => (char === "\n" ? char : char === "\t" ? "   " : ""));
}
function notice(ctx: ExtensionContext, text: string, level: RevealLevel = "info"): void {
	ctx.ui.notify(ctx.mode === "tui" ? reportText(text).replace(/\s+/gu, " ").trim() : text, level);
}
/**
 * Keeps the reader app in step with the loaded harness. Each interactive start or reload on macOS
 * checks the installed app once; /markdown update installs on request. An update runs on after
 * this session ends; only this session's notices and footer status stop.
 */
export function readerUpdates(
	pi: Pick<ExtensionAPI, "on">,
	check: typeof checkReader = checkReader,
	update: typeof updateNow = updateNow,
): (ctx: ExtensionContext) => Promise<void> {
	const session = new AbortController();
	pi.on("session_shutdown", (_event, ctx) => {
		session.abort();
		ctx.ui.setStatus("markdown", undefined);
	});
	const reporter = (ctx: ExtensionContext): UpdateReporter => ({
		notify: (text, error) => {
			if (!session.signal.aborted) notice(ctx, text, error === "warning" ? "warning" : error ? "error" : "info");
		},
		status: (text) => {
			if (!session.signal.aborted) ctx.ui.setStatus("markdown", text);
		},
		active: () => !session.signal.aborted,
	});
	pi.on("session_start", (event, ctx) => {
		if ((event.reason !== "startup" && event.reason !== "reload") || ctx.mode !== "tui") return;
		const settings = localSettings();
		const report = reporter(ctx);
		void check({ app: settings.app, store: settings.dir, reporter: report }).catch((error) =>
			report.notify(`The Markdown reader app check failed: ${clean(error)}`, true),
		);
	});
	return (ctx) => {
		const settings = localSettings();
		return update({ app: settings.app, store: settings.dir, reporter: reporter(ctx) });
	};
}
/** A leading `~` names the home directory, as in a shell path. */
const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);
async function openFile(
	ctx: ExtensionContext,
	path: string,
	signal: AbortSignal,
	connection?: Connection,
	level?: (level: RevealLevel) => void,
	route: { cwd: string; panes?: () => Promise<OperatorPanes | undefined> } = { cwd: ctx.cwd },
): Promise<string> {
	if (!path) throw new Error(markdownHelp("file"));
	const settings = localSettings();
	const input = await fileSnapshotInput(expandHome(path), { cwd: ctx.cwd, app: settings.app });
	signal.throwIfAborted();
	const reveal = await import("./reveal.ts");
	signal.throwIfAborted();
	const live = await connection?.();
	signal.throwIfAborted();
	let coverage: string | undefined;
	const notice = reveal.revealNotice(
		await reveal.materializeAndReveal(
			async () => {
				const store = new MarkdownStore(settings.dir);
				const result = await store.snapshot(`file\0${input.contentOrigin.path}`, "file", input);
				coverage = coverageText(referenceSummary(result.revision.references), "file");
				signal.throwIfAborted();
				const identity = await store.initialise();
				signal.throwIfAborted();
				return {
					root: settings.dir,
					storeId: identity.storeId,
					documentId: result.document.id,
					title: result.document.title,
					revision: result.revision.revision,
					digest: result.revision.digest,
					newlySaved: !result.replayed,
				};
			},
			signal,
			{ gui: ctx.mode === "tui", live, ...route },
		),
		level,
	);
	return coverage ? `${notice} ${coverage}` : notice;
}
async function readSelection(
	value: string,
	ctx: ExtensionContext,
	signal: AbortSignal,
	connection?: Connection,
	level?: (level: RevealLevel) => void,
	used?: (document: { id: string; title: string }) => void,
	route: Route = { cwd: ctx.cwd },
): Promise<string> {
	if (value === "latest") return readLatest(ctx, signal, route, connection, level);
	if (value === "new") return openScratchpad(ctx, signal, route, connection, level);
	if (!value || value === "library") return openLibraryCommand(ctx, signal, connection, level, route);
	if (value === "edit" || value === "copy" || value.startsWith("edit ") || value.startsWith("copy "))
		return editSelection(value, ctx, signal, connection, level, used, route);
	if (/^(files|changes)(\s|$)/u.test(value)) return openProjectCommand(value, ctx, signal, connection, level, route);
	if (value === "file" || value.startsWith("file "))
		return openFile(
			ctx,
			value
				.slice(4)
				.trim()
				.replace(/^"(.*)"$/u, "$1"),
			signal,
			connection,
			level,
			route,
		);
	if (!/^md-[0-9a-f]{1,20}$/u.test(value)) throw new Error(MARKDOWN_USAGE);
	const reveal = await import("./reveal.ts");
	signal.throwIfAborted();
	const live = await connection?.();
	signal.throwIfAborted();
	return reveal.openStored(localSettings().dir, value, signal, {
		gui: ctx.mode === "tui",
		live,
		level,
		...route,
		used,
	});
}
async function openLibraryCommand(
	ctx: ExtensionContext,
	signal: AbortSignal,
	connection?: Connection,
	level?: (level: RevealLevel) => void,
	route: { cwd: string; panes?: () => Promise<OperatorPanes | undefined> } = { cwd: ctx.cwd },
): Promise<string> {
	if (ctx.mode !== "tui") throw new Error("The Library opens from the interactive terminal. No reader was opened.");
	const reveal = await import("./reveal.ts");
	const live = await connection?.();
	signal.throwIfAborted();
	return reveal.openLibrary(signal, { live, level, ...route });
}
async function openProjectCommand(
	value: string,
	ctx: ExtensionContext,
	signal: AbortSignal,
	connection?: Connection,
	level?: (level: RevealLevel) => void,
	route: { cwd: string; panes?: () => Promise<OperatorPanes | undefined> } = { cwd: ctx.cwd },
): Promise<string> {
	if (ctx.mode !== "tui") throw new Error("Project views open from the interactive terminal. No reader was opened.");
	const view = value.startsWith("files") ? "files" : "changes";
	const project = await import("./project.ts");
	const request = await project.commandRequest(view, value.slice(view.length), ctx.cwd, expandHome, signal);
	const subject = await project.projectSubject(request);
	const reveal = await import("./reveal.ts");
	const live = await connection?.();
	signal.throwIfAborted();
	return reveal.openProject(subject, signal, { live, level, ...route });
}
async function editSelection(
	value: string,
	ctx: ExtensionContext,
	signal: AbortSignal,
	connection?: Connection,
	level?: (level: RevealLevel) => void,
	used?: (document: { id: string; title: string }) => void,
	route: { cwd: string; panes?: () => Promise<OperatorPanes | undefined> } = { cwd: ctx.cwd },
): Promise<string> {
	if (ctx.mode !== "tui") throw new Error("The editor opens from the interactive terminal. No editor was opened.");
	const copy = value === "copy" || value.startsWith("copy ");
	const selected = value.slice(4).trim();
	const reveal = await import("./reveal.ts");
	const live = await connection?.();
	signal.throwIfAborted();
	if (!copy && selected.startsWith("file ")) {
		const path = selected
			.slice(5)
			.trim()
			.replace(/^"(.*)"$/u, "$1");
		if (!path) throw new Error(markdownHelp("edit"));
		return reveal.openEditorFile(resolve(ctx.cwd, expandHome(path)), signal, { live, level, ...route });
	}
	if (!/^md-[0-9a-f]{3,20}$/u.test(selected)) throw new Error(markdownHelp(copy ? "copy" : "edit"));
	return reveal.openEditorStored(localSettings().dir, selected, copy ? "copy" : "edit", signal, {
		live,
		level,
		...route,
		used,
	});
}
export default function markdown(pi: ExtensionAPI): void {
	const lifecycle = ordinaryLifecycle(pi);
	const updateReader = readerUpdates(pi);
	const live = ordinaryLive(pi);
	const connectionFor = (ctx: ExtensionContext): Connection | undefined =>
		ctx.mode === "tui" ? () => live.connection(ctx) : undefined;
	const stopSettings = publishSettings(pi.events, { agentDir: getAgentDir() });
	pi.on("session_shutdown", () => stopSettings());
	pi.on("session_start", (event) => {
		if (event.reason !== "startup") return;
		void new MarkdownStore(localSettings().dir).expireInbox(INBOX_DAYS).catch(() => {
			// Expiry runs again at the next start; a failed move leaves the document in the Inbox.
		});
	});
	pi.events.emit("durable:contribution", markdownContribution(OWNER, pi.events, stopSettings));
	const runSelection = async (value: string, ctx: ExtensionContext, signal: AbortSignal) => {
		const connection = connectionFor(ctx);
		let level: RevealLevel = "info";
		const observe = (value: RevealLevel) => {
			level = value;
		};
		// Other extensions learn which stored documents this session opened.
		const sessionId = ctx.sessionManager.getSessionId();
		const used = (document: { id: string; title: string }) => workReference(sessionId, document);
		const route = {
			cwd: ctx.cwd,
			...(ctx.mode === "tui" && { panes: () => live.find(ctx) }),
		};
		const result = await readSelection(value, ctx, signal, connection, observe, used, route);
		if (!signal.aborted) notice(ctx, result, level);
	};
	const action = async (args: string, ctx: ExtensionContext) => {
		const signal = lifecycle();
		try {
			const input = args.trim();
			if (input === "help" || input.startsWith("help ")) {
				ctx.ui.notify(markdownHelp(input.slice(4).trim()), "info");
				return;
			}
			if (input === "update") {
				await updateReader(ctx);
				return;
			}
			await runSelection(input, ctx, signal);
		} catch (error) {
			if (!signal.aborted) notice(ctx, clean(error), "error");
		}
	};
	pi.registerCommand("markdown", {
		description: "Open the Library, the latest response, a document, a file or a project in the reader; see help",
		getArgumentCompletions: markdownCompletions,
		handler: action,
	});
	pi.registerShortcut("ctrl+alt+r", {
		description: "Read the latest assistant response in Markdown",
		handler: (ctx) => action("latest", ctx),
	});
	installDocumentsFolder(pi);
	const agentDir = getAgentDir();
	const snapshot = readSettings({ agentDir });
	const { dir, app, agentPane } = snapshot.values;
	const writing = writingOptions(agentDir, snapshot);
	const store = new MarkdownStore(dir);
	// Other extensions learn which stored documents this session used (docs/conventions/work-references.md).
	const workReference = (sessionId: string, document: { id: string; title: string }) => {
		try {
			pi.events.emit("harness:work-reference", {
				version: 1,
				sessionId,
				kind: "document",
				id: document.id,
				...(document.title.trim() ? { title: document.title.trim() } : {}),
			});
		} catch {
			// Reporting is advisory; the document operation already succeeded.
		}
	};
	const showOptions = { store, app, connection: live.connection, lifecycle, workReference };
	pi.registerTool(createBriefTool(writing));
	pi.registerTool(
		createPublishTool({
			writing,
			store,
			app,
			panes: async (ctx) => paneInventory(await live.find(ctx)),
			show: createLocalShow(live.find, showOptions),
			pane: agentPane,
			// Tools register while the extension loads, in the directory the session starts in.
			documentsFolder: documentsFolderSync(process.cwd()),
			workReference,
		}),
	);
	pi.registerTool(createReadTool({ store, workReference }));
	pi.registerTool(createLiveTool(live.find, showOptions));
	const publishDisplay = () => pi.events.emit("harness:tool-display:publish", toolDisplay());
	pi.events.on("harness:tool-display:request", (request) => {
		if (typeof request === "object" && request !== null && "version" in request && request.version === 1)
			publishDisplay();
	});
	publishDisplay();
}
