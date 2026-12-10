import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createBriefTool } from "./brief-tool.ts";
import { MARKDOWN_USAGE, markdownCompletions, markdownHelp } from "./commands.ts";
import { toolDisplay } from "./display.ts";
import { documentsFolderSync, installDocumentsFolder } from "./documents-folder.ts";
import { markdownContribution } from "./durable.ts";
import type { Frame } from "./frame.ts";
import { ordinaryLive } from "./live-host.ts";
import type { LiveConfig } from "./live-protocol.ts";
import { createLiveTool, createLocalShow } from "./live-tool.ts";
import type { MarkdownOperations, MarkdownScope, MarkdownViewState } from "./operator-view.ts";
import { paneInventory } from "./pane-state.ts";
import { coverageText, createPublishTool, fileSnapshotInput, referenceSummary } from "./publish.ts";
import { createReadTool } from "./read.ts";
import { checkReader, type UpdateReporter, updateNow } from "./reader-update.ts";
import { type ResponseSnapshot, readOrdinary, recentOrdinary } from "./responses.ts";
import type { OperatorPanes, RevealLevel } from "./reveal.ts";
import { matchesKey, stripTerminalSequences, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { publishSettings, readSettings } from "./settings.ts";
import { MarkdownStore } from "./store.ts";
import { terminalResponse, terminalRevision } from "./terminal-source.ts";
import { writingOptions } from "./writing-config.ts";

type Connection = () => Promise<LiveConfig | undefined>;

const OWNER = fileURLToPath(import.meta.url);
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
/** Every ordinary entry point uses the same action functions as the view. */
export function ordinaryOperations(
	ctx: ExtensionContext,
	lifecycle: () => AbortSignal,
	connection?: Connection,
	level?: (level: RevealLevel) => void,
	used?: (document: { id: string; title: string }) => void,
	findLive?: () => Promise<OperatorPanes | undefined>,
): MarkdownOperations {
	const source = ctx.sessionManager;
	const sessionId = source.getSessionId();
	const root = localSettings().dir;
	// Operator commands navigate the pane this conversation already shows; a file show resolves from cwd.
	const route = { cwd: ctx.cwd, ...(findLive && { panes: findLive }) };
	let cutoff = source.getLeafId();
	const check = (signal: AbortSignal) => {
		signal.throwIfAborted();
		if (source.getSessionId() !== sessionId) throw new Error("The current session changed.");
	};
	return {
		...(findLive && {
			listLive: async (viewSignal: AbortSignal) => {
				const signal = AbortSignal.any([viewSignal, lifecycle()]);
				check(signal);
				const bridge = await findLive();
				check(signal);
				return bridge?.list() ?? [];
			},
		}),
		load: async (scope, viewSignal) => {
			const signal = AbortSignal.any([viewSignal, lifecycle()]);
			check(signal);
			if (scope === "recent") {
				const recent = recentOrdinary(source);
				cutoff = recent.cutoff;
				return {
					rows: recent.rows.map((response) => ({ kind: "response", response })),
					coverage: `${recent.rows.length} response${recent.rows.length === 1 ? "" : "s"} · ${recent.visited} entries visited · stop: ${recent.stop} · previews only`,
				};
			}
			const page = await new MarkdownStore(root).list({ kind: "published" });
			check(signal);
			const rows = page.documents;
			return {
				rows: rows.map((document) => ({ kind: "document", document, root })),
				coverage: `${rows.length} document${rows.length === 1 ? "" : "s"} · ${page.scanned} scanned${page.bounded ? " · scan limit reached" : ""}${page.unreadable ? ` · ${page.unreadable} unreadable, not listed` : ""}`,
			};
		},
		readHere: async (row, viewSignal) => {
			const signal = AbortSignal.any([viewSignal, lifecycle()]);
			check(signal);
			const result =
				row.kind === "response"
					? terminalResponse(readOrdinary(source, row.response.entryId, cutoff))
					: await terminalRevision(root, row.document, signal);
			check(signal);
			return result;
		},
		read: async (row, viewSignal) => {
			const signal = AbortSignal.any([viewSignal, lifecycle()]);
			check(signal);
			const response = row.kind === "response" ? readOrdinary(source, row.response.entryId, cutoff) : undefined;
			const id = row.kind === "document" ? row.document.id : undefined;
			const reveal = await import("./reveal.ts");
			check(signal);
			const live = await connection?.();
			check(signal);
			const result = await (response
				? reveal.openResponse(response, signal, ctx.mode === "tui", live, undefined, route)
				: reveal.openStored(root, id ?? "", signal, {
						gui: ctx.mode === "tui",
						live,
						...route,
						...(row.kind === "document"
							? { pin: { revision: row.document.revision, digest: row.document.digest } }
							: {}),
						used,
					}));
			check(signal);
			return result;
		},
		latest: async (viewSignal) => {
			const signal = AbortSignal.any([viewSignal, lifecycle()]);
			check(signal);
			const response = latest(ctx);
			const reveal = await import("./reveal.ts");
			check(signal);
			const live = await connection?.();
			check(signal);
			const result = await reveal.openResponse(response, signal, ctx.mode === "tui", live, level, route);
			check(signal);
			return result;
		},
		newScratchpad: async (viewSignal) => {
			const signal = AbortSignal.any([viewSignal, lifecycle()]);
			check(signal);
			if (ctx.mode !== "tui") throw new Error("Open New scratchpad in the Markdown operator view or native app.");
			const reveal = await import("./reveal.ts");
			check(signal);
			const live = await connection?.();
			check(signal);
			return reveal.openScratchpad(signal, { live, level, ...route });
		},
		edit: async (row, viewSignal, copy = false) => {
			const signal = AbortSignal.any([viewSignal, lifecycle()]);
			check(signal);
			if (ctx.mode !== "tui") throw new Error("Open Edit in the Markdown operator view or native app.");
			const response = row.kind === "response" ? readOrdinary(source, row.response.entryId, cutoff) : undefined;
			const reveal = await import("./reveal.ts");
			check(signal);
			const live = await connection?.();
			check(signal);
			if (response) return reveal.openEditorResponse(response, signal, { live, ...route });
			if (row.kind !== "document") throw new Error("Select a retained response or document.");
			return reveal.openEditorStored(root, row.document.id, copy ? "copy" : "edit", signal, {
				live,
				...route,
				pin: { revision: row.document.revision, digest: row.document.digest },
				used,
			});
		},
	};
}
function notice(ctx: ExtensionContext, text: string, level: RevealLevel = "info"): void {
	ctx.ui.notify(ctx.mode === "tui" ? reportText(text).replace(/\s+/gu, " ").trim() : text, level);
}
async function noticeError(ctx: ExtensionContext, error: unknown, track: (frame: Frame | undefined) => void) {
	if (ctx.mode !== "tui") return notice(ctx, clean(error), "error");
	const cause = error instanceof Error ? error.message : String(error);
	if (cause.includes("\n")) await showReport(ctx, "Markdown command", cause, track);
	else notice(ctx, `Markdown: ${cause}`, "error");
}
function reportText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/\r\n/g, "\n")
		.replace(/[\p{Cc}\p{Cf}]/gu, (char) => (char === "\n" ? char : char === "\t" ? "   " : ""));
}
async function showReport(
	ctx: ExtensionContext,
	title: string,
	text: string,
	track: (frame: Frame | undefined) => void,
) {
	if (ctx.mode !== "tui") return notice(ctx, text);
	const { openFrame } = await import("./frame.ts");
	const report = reportText(text);
	await openFrame(
		ctx,
		(host) => {
			let offset = 0;
			let height = 1;
			return {
				title,
				render(width, rows) {
					height = Math.max(1, rows);
					const lines = report.split("\n").flatMap((row) => wrapTextWithAnsi(row, Math.max(1, width)));
					offset = Math.min(offset, Math.max(0, lines.length - height));
					return lines.slice(offset, offset + height);
				},
				handleInput(input) {
					const keys = [
						["up", -1],
						["down", 1],
						["pageUp", -height],
						["pageDown", height],
					] as const;
					const step = keys.find(([key]) => matchesKey(input, key))?.[1];
					if (!step) return false;
					offset = Math.max(0, offset + step);
					host.requestRender();
					return true;
				},
				keys: () => [
					{ keys: ["up", "down"], label: "scroll" },
					{ keys: ["pageUp", "pageDown"], label: "page" },
				],
			};
		},
		track,
	);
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
	operations: MarkdownOperations,
	connection?: Connection,
	level?: (level: RevealLevel) => void,
	used?: (document: { id: string; title: string }) => void,
	route: { cwd: string; panes?: () => Promise<OperatorPanes | undefined> } = { cwd: ctx.cwd },
): Promise<string> {
	if (!value) return operations.latest(signal);
	if (value === "new") return operations.newScratchpad(signal);
	if (value === "library") return openLibraryCommand(ctx, signal, connection, level, route);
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
	if (ctx.mode !== "tui")
		throw new Error("Use the Markdown operator view or native app to edit. No editor was opened.");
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
	const states = new Map<string, MarkdownViewState>();
	const lifecycle = ordinaryLifecycle(pi);
	const updateReader = readerUpdates(pi);
	const live = ordinaryLive(pi);
	const connectionFor = (ctx: ExtensionContext): Connection | undefined =>
		ctx.mode === "tui" ? () => live.connection(ctx) : undefined;
	const stopSettings = publishSettings(pi.events, { agentDir: getAgentDir() });
	let frame: Frame | undefined;
	let opening = false;
	pi.on("session_shutdown", () => {
		frame?.close();
		stopSettings();
	});
	pi.events.emit("durable:contribution", markdownContribution(OWNER, pi.events, stopSettings));
	const stateFor = (ctx: ExtensionContext): MarkdownViewState => {
		const id = ctx.sessionManager.getSessionId();
		let state = states.get(id);
		if (!state) {
			state = { scope: "recent", query: "" };
			states.set(id, state);
		}
		return state;
	};
	const browse = async (
		scope: MarkdownScope | undefined,
		ctx: ExtensionContext,
		operations: MarkdownOperations,
		signal: AbortSignal,
	) => {
		if (ctx.mode !== "tui" && scope) {
			stateFor(ctx).scope = scope;
			const list = await operations.load(scope, signal);
			notice(
				ctx,
				[
					list.coverage,
					...list.rows.map((row) =>
						row.kind === "response"
							? `${row.response.entryId}: ${clean(row.response.preview)}`
							: `${row.document.id}: ${clean(row.document.title)}`,
					),
				].join("\n"),
			);
			return;
		}
		if (opening || signal.aborted) return;
		opening = true;
		let browser: Frame | undefined;
		const close = () => browser?.close();
		signal.addEventListener("abort", close, { once: true });
		try {
			const [{ openFrame }, module] = await Promise.all([import("./frame.ts"), import("./operator-view.ts")]);
			if (signal.aborted) return;
			const state = stateFor(ctx);
			if (scope && state.scope !== scope) {
				state.scope = scope;
				state.selected = undefined;
			}
			await openFrame(
				ctx,
				(host) => module.markdownView(host, operations, state),
				(current) => {
					browser = current;
					frame = current;
				},
			);
		} finally {
			signal.removeEventListener("abort", close);
			opening = false;
		}
	};
	const runSelection = async (value: string, ctx: ExtensionContext, signal: AbortSignal, directLatest: boolean) => {
		const connection = connectionFor(ctx);
		let level: RevealLevel = "info";
		const observe = (value: RevealLevel) => {
			level = value;
		};
		// Other extensions learn which stored documents this session opened.
		const sessionId = ctx.sessionManager.getSessionId();
		const used = (document: { id: string; title: string }) => workReference(sessionId, document);
		const operations = ordinaryOperations(
			ctx,
			lifecycle,
			connection,
			observe,
			used,
			ctx.mode === "tui" ? () => live.find(ctx) : undefined,
		);
		const scope = value === "recent" || value === "published" ? value : undefined;
		if (scope || (!value && ctx.mode === "tui" && !directLatest)) {
			await browse(scope, ctx, operations, signal);
			return;
		}
		const route = {
			cwd: ctx.cwd,
			...(ctx.mode === "tui" && { panes: () => live.find(ctx) }),
		};
		const result = await readSelection(value, ctx, signal, operations, connection, observe, used, route);
		if (!signal.aborted) notice(ctx, result, level);
	};
	const action = async (args: string, ctx: ExtensionContext, directLatest = false) => {
		const signal = lifecycle();
		try {
			const input = args.trim();
			if (input === "help" || input.startsWith("help ")) {
				await showReport(ctx, "Markdown help", markdownHelp(input.slice(4).trim()), (current) => {
					frame = current;
				});
				return;
			}
			if (input === "update") {
				await updateReader(ctx);
				return;
			}
			await runSelection(input, ctx, signal, directLatest);
		} catch (error) {
			if (signal.aborted) return;
			await noticeError(ctx, error, (current) => {
				frame = current;
			});
		}
	};
	pi.registerCommand("markdown", {
		description: "Browse responses, publications and live panes; use new, edit, copy, file, library, update or help",
		getArgumentCompletions: markdownCompletions,
		handler: action,
	});
	pi.registerShortcut("ctrl+alt+r", {
		description: "Read the latest assistant response in Markdown",
		handler: (ctx) => action("", ctx, true),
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
