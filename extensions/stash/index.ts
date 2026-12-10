/** Session continuity tools plus the interactive /stash pickup workflow. */

import type { Static } from "@earendil-works/pi-schema";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AgentToolResult,
	copyToClipboard,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type TurnEndEvent,
	getAgentDir,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { publishSettings, readSettings } from "./settings.ts";
import { artifactId, collectionDirectory, collectionFilter, collectionId } from "./collection.ts";
import {
	CAPACITY_STATE,
	capacityConfig,
	capacityReset,
	capacityStatus,
	capacityTurnEnd,
	band,
	capacityEpisode,
	continuityTools,
	gate,
	gateState,
	gateStatus,
	measureUsage,
	piAutoThreshold,
	type GateState,
} from "./capacity.ts";
import {
	BUDGET_SELECTION,
	budgetAction,
	budgetContext,
	budgetNotice,
	budgetStatus,
	ORDINARY_COST,
	readBudgetSelection,
	type SessionBudget,
} from "./budget.ts";
import { prepareDistillSource } from "./distill.ts";
import { stashDurableContribution } from "./durable.ts";
import { parseFrontmatter, resumeCommand, stateLabel } from "./format.ts";
import {
	STASH_COMPLETE_DESCRIPTION,
	STASH_EDIT_DESCRIPTION,
	STASH_LIST_DESCRIPTION,
	STASH_PREVIEW_DESCRIPTION,
	STASH_READ_DESCRIPTION,
	STASH_ROTATE_DESCRIPTION,
	STASH_WRITE_DESCRIPTION,
	STASH_WRITE_GUIDANCE,
} from "./guidance.ts";
import { captureHandoverLink, reportHandoverPickup, validThreadId } from "./handover.ts";
import { captureHint, independentLauncher, launchCreation, readWriterExecution } from "./launch.ts";
import { emptyListText, ListOutputSchema, recentListResult, searchListText } from "./list-result.ts";
import { loadArchive, loadRecent, loadSelectedPreview } from "./browser-views.ts";
import type { StashOperations, StashViewState } from "./operator-view.ts";
import {
	CompleteParams,
	EditParams,
	ListParams,
	OrdinaryWriteParams,
	PreviewParams,
	ReadParams,
	RotateParams,
} from "./params.ts";
import { buildPickupMessage } from "./pickup.ts";
import { dropReceipt, RECEIPT_RETENTION_MS, readReceipt, receiptNotice } from "./receipt.ts";
import {
	renderCompleteCall,
	renderCompleteResult,
	renderEditCall,
	renderEditResult,
	renderListCall,
	renderListResult,
	renderPreviewCall,
	renderPreviewResult,
	renderReadCall,
	renderReadResult,
	renderRotateCall,
	renderRotateResult,
	renderWriteCall,
	renderWriteResult,
} from "./presentation.ts";
import { PreviewOutputSchema, previewResult } from "./preview.ts";
import { readStashResult } from "./read-result.ts";
import {
	renderBudgetMessage,
	renderBudgetStatusMessage,
	renderCapacityMessage,
	renderRedactionMessage,
	STASH_MESSAGES,
} from "./message-cards.ts";
import {
	closeNotice,
	mergeRedactionReports,
	type RedactionReport,
	redactionNotice,
	redactSecretsWithReport,
} from "./redact.ts";
import { searchStashes } from "./search.ts";
import {
	editStash,
	listStashes,
	readStash,
	resolveStash,
	resolveStoreDir,
	rotateStash,
	type StashLifecycleChange,
	transitionStash,
	verifyHandoverLink,
	writeStash,
} from "./store.ts";
import { boundedOutput, sanitizeTerminalText } from "./text.ts";

type StashExecutionApi = Pick<ExtensionAPI, "exec">;
type StashMessageApi = Pick<ExtensionAPI, "sendUserMessage"> & Partial<Pick<ExtensionAPI, "events">>;

/**
 * Tell other extensions that this session used a handover, as docs/conventions/work-references.md
 * defines. No consumer is required, and a failed listener never affects the stash operation.
 */
function reportHandover(
	events: Pick<ExtensionAPI, "events">["events"] | undefined,
	sessionId: string | undefined,
	id: string,
	title: string | undefined,
): void {
	if (!events || !sessionId) return;
	try {
		events.emit("harness:work-reference", {
			version: 1,
			sessionId,
			kind: "handover",
			id,
			...(title?.trim() ? { title: title.trim() } : {}),
		});
	} catch {
		// Reporting is advisory; the handover operation already succeeded.
	}
}
type StashExtensionApi = Pick<
	ExtensionAPI,
	| "events"
	| "getSettings"
	| "getCommands"
	| "exec"
	| "registerCommand"
	| "registerMessageRenderer"
	| "registerShortcut"
	| "registerTool"
	| "sendUserMessage"
	| "sendMessage"
	| "on"
	| "appendEntry"
>;

const storeDir = () => resolveStoreDir(process.env, getAgentDir());

async function checkpointDirectory(): Promise<string> {
	const { dir: handovers, checkpointDir: directory } = readSettings({ agentDir: getAgentDir() }).values;
	if (directory === handovers) throw new Error("The checkpoint directory must differ from stash.dir.");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const checkpointPath = await realpath(directory);
	let handoverPath: string | undefined;
	try {
		handoverPath = await realpath(handovers);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	if (checkpointPath === handoverPath) throw new Error("The checkpoint directory must differ from stash.dir.");
	return directory;
}
const safe = (value: string) => sanitizeTerminalText(value).text;
const safeLine = (value: string) => safe(value).replace(/\n/g, "↵");
const noticeSuffix = (report: RedactionReport) => (report.count ? `\n${redactionNotice(report)}` : "");
const notification = (value: string) => safeLine(redactSecretsWithReport(value).text).replace(/\s+/gu, " ").trim();

function notifyCommandRedactions(
	pi: Pick<ExtensionAPI, "sendMessage">,
	ctx: Pick<ExtensionContext, "hasUI">,
	redactions: RedactionReport,
): void {
	if (!redactions.count) return;
	const notice = redactionNotice(redactions);
	pi.sendMessage(
		{ customType: STASH_MESSAGES.redaction, content: notice, display: true, details: { redactions } },
		{ triggerTurn: false },
	);
	// Text print ignores custom messages; stderr is its direct notice transport.
	if (!ctx.hasUI) console.error(notice);
}

async function currentBranch(pi: StashExecutionApi, cwd: string, signal?: AbortSignal): Promise<string | undefined> {
	try {
		const result = await pi.exec("git", ["branch", "--show-current"], { cwd, signal });
		return result.code === 0 ? result.stdout.trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}

function checkWriteCancellation(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error("stash_write cancelled");
}

function currentSessionId(ctx: Pick<ExtensionContext, "sessionManager">): string | undefined {
	try {
		return ctx.sessionManager.getSessionId() ?? process.env.PI_SESSION_ID;
	} catch {
		return process.env.PI_SESSION_ID;
	}
}

class CreationStatus {
	private pending = new Set<symbol>();
	private ui: ExtensionContext["ui"] | undefined;
	closed = false;

	begin(ctx: ExtensionContext): () => void {
		if (this.closed || !ctx.hasUI) return () => {};
		const token = Symbol();
		this.pending.add(token);
		this.ui = ctx.ui;
		this.ui.setStatus("stash", "Starting stash creation…");
		return () => {
			if (!this.pending.delete(token) || this.closed) return;
			if (this.pending.size === 0) {
				this.ui?.setStatus("stash", undefined);
				this.ui = undefined;
			}
		};
	}

	close(): void {
		this.closed = true;
		this.pending.clear();
		this.ui?.setStatus("stash", undefined);
		this.ui = undefined;
	}
}

const CREATION_ENTRY = "stash-creation";
/** The first wait for a writer's receipt. Each later wait doubles, up to the limit. */
const RECEIPT_POLL_MS = 250;
const RECEIPT_POLL_LIMIT_MS = 2000;

type CreationWait = { sessionId: string; storeDir: string; since: number };

/** Shows the receipt of each `/stash new` writer once, in the session that ran the command. */
class CreationReceipts {
	private readonly waits = new Map<string, CreationWait>();
	private readonly pi: Pick<ExtensionAPI, "appendEntry">;
	private ctx: ExtensionContext | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private delay = RECEIPT_POLL_MS;
	private closed = false;

	constructor(pi: Pick<ExtensionAPI, "appendEntry">) {
		this.pi = pi;
	}

	/** Wait again for the receipts that this session recorded and did not show. */
	resume(ctx: ExtensionContext): void {
		const sessionId = currentSessionId(ctx);
		if (!sessionId) return;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== CREATION_ENTRY) continue;
			const data: unknown = entry.data;
			if (data === null || typeof data !== "object" || !("sessionId" in data) || data.sessionId !== sessionId) continue;
			if (!("invocationId" in data) || typeof data.invocationId !== "string") continue;
			if ("storeDir" in data && typeof data.storeDir === "string")
				this.waits.set(data.invocationId, { sessionId, storeDir: data.storeDir, since: Date.parse(entry.timestamp) });
			else this.waits.delete(data.invocationId);
		}
		this.watch(ctx);
	}

	/** Record an admitted writer in its session, then wait for its receipt. */
	expect(ctx: ExtensionContext, sessionId: string, invocationId: string, storeDir: string): void {
		this.pi.appendEntry(CREATION_ENTRY, { sessionId, invocationId, storeDir });
		this.waits.set(invocationId, { sessionId, storeDir, since: Date.now() });
		this.watch(ctx);
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.timer);
		this.waits.clear();
		this.ctx = undefined;
	}

	private watch(ctx: ExtensionContext): void {
		if (this.closed || !ctx.hasUI) return;
		this.ctx = ctx;
		this.delay = RECEIPT_POLL_MS;
		this.schedule();
	}

	private schedule(): void {
		clearTimeout(this.timer);
		if (this.closed || this.waits.size === 0) return;
		// A check that fails ends the waits; it never rejects unhandled in the session's process.
		this.timer = setTimeout(() => void this.poll().catch(() => this.close()), this.delay);
		this.timer.unref();
		this.delay = Math.min(this.delay * 2, RECEIPT_POLL_LIMIT_MS);
	}

	/** The notice for a receipt that arrived or that cannot be read. Undefined while the writer has left none. */
	private async outcome(storeDir: string, invocationId: string): Promise<ReturnType<typeof receiptNotice> | undefined> {
		try {
			const receipt = await readReceipt(storeDir, invocationId);
			return receipt && receiptNotice(receipt);
		} catch (error) {
			return {
				text: `The stash creation outcome is unreadable: ${safeLine(error instanceof Error ? error.message : String(error))}`,
				level: "error",
			};
		}
	}

	private async poll(): Promise<void> {
		for (const [invocationId, wait] of [...this.waits]) {
			const notice = await this.outcome(wait.storeDir, invocationId);
			if (this.closed) return;
			if (!notice) {
				// A wait of this age ends: the writer removes receipts that old unshown.
				if (Date.now() - wait.since > RECEIPT_RETENTION_MS) this.waits.delete(invocationId);
				continue;
			}
			this.waits.delete(invocationId);
			// The record of the showing precedes the removal, so a restart between them shows nothing twice.
			this.pi.appendEntry(CREATION_ENTRY, { sessionId: wait.sessionId, invocationId });
			this.ctx?.ui.notify(notice.text, notice.level);
			await dropReceipt(wait.storeDir, invocationId).catch(() => undefined);
		}
		this.schedule();
	}
}

async function startCreation(
	pi: StashExtensionApi,
	ctx: ExtensionCommandContext,
	hint: string,
	status: CreationStatus,
	receipts: CreationReceipts,
	threadId?: string,
): Promise<void> {
	const finishStatus = status.begin(ctx);
	try {
		// Materialize before the first await; subsequent caller turns cannot alter this source.
		const sessionId = currentSessionId(ctx);
		if (!sessionId) throw new Error("The source session identity is unavailable.");
		const handoverLink = captureHandoverLink(pi.events, sessionId, threadId);
		const source = prepareDistillSource(ctx.sessionManager.buildSessionProjection());
		const capturedHint = captureHint(hint);
		const redactions = mergeRedactionReports(source.redactions, capturedHint.redactions);
		notifyCommandRedactions(pi, ctx, redactions);
		const project = ctx.cwd;
		const destination = resolve(project, storeDir());
		const launch = independentLauncher(pi.events);
		const execution = readWriterExecution({ agentDir: getAgentDir() });
		const invocationId = randomUUID();
		// The writer leaves its receipt in this store, so a store that cannot hold one fails the command here.
		mkdirSync(destination, { recursive: true, mode: 0o700 });
		accessSync(destination, constants.W_OK | constants.X_OK);
		const branch = await currentBranch(pi, project);
		await launchCreation(
			launch,
			{
				...source,
				...capturedHint,
				redactions,
				project,
				sessionId,
				storeDir: destination,
				...(branch ? { branch } : {}),
				...(handoverLink ? { handoverLink } : {}),
			},
			invocationId,
			execution,
		);
		receipts.expect(ctx, sessionId, invocationId, destination);
	} catch (error) {
		if (status.closed && ctx.hasUI) return;
		const scanned = redactSecretsWithReport(error instanceof Error ? error.message : String(error));
		notifyCommandRedactions(pi, ctx, scanned.report);
		const message = `Could not start stash creation: ${safeLine(scanned.text)}`;
		if (ctx.hasUI) ctx.ui.notify(message, "error");
		else throw new Error(message);
	} finally {
		finishStatus();
	}
}

function readFailure(result: Extract<Awaited<ReturnType<typeof readStash>>, { ok: false }>): Error {
	const candidates = result.candidates?.length ? ` Candidates: ${result.candidates.map(safeLine).join(", ")}.` : "";
	return new Error(`${safeLine(result.error)}.${candidates}`);
}

async function withStashTarget<T>(
	id: string,
	signal: AbortSignal | undefined,
	change: (dir: string, id: string) => Promise<T>,
): Promise<T> {
	if (signal?.aborted) throw new Error("stash lifecycle change cancelled");
	const dir = storeDir();
	const target = await resolveStash(dir, id, signal);
	if ("error" in target) throw readFailure(target);
	return withFileMutationQueue(target.path, async () => {
		if (signal?.aborted) throw new Error("stash lifecycle change cancelled");
		return change(dir, target.id);
	});
}

const changeLifecycle = (id: string, change: StashLifecycleChange, signal?: AbortSignal) =>
	withStashTarget(id, signal, (dir, targetId) => transitionStash(dir, targetId, change, undefined, signal));

const rotateLifecycle = (id: string, signal?: AbortSignal) =>
	withStashTarget(id, signal, (dir, targetId) => rotateStash(dir, targetId, signal));

/** Reserved first-token actions exposed by `/stash` autocomplete. */
const STASH_VERBS: ReadonlyArray<{ value: string; label: string; description: string }> = [
	{ value: "new", label: "new", description: "[--thread <id>] <hint> · distill the live session into a new stash" },
	{ value: "get", label: "get", description: "<id> [note] · pick up, optionally with an operator note" },
	{ value: "complete", label: "complete", description: "<id> <outcome> · close an open or active stash" },
	{ value: "release", label: "release", description: "<id> · return an active stash to open" },
	{ value: "reopen", label: "reopen", description: "<id> · return a closed stash to open" },
	{ value: "rotate", label: "rotate", description: "<id> · archive a stale stash (recoverable)" },
	{
		value: "capacity",
		label: "capacity",
		description: "[reset|release] · inspect requests, reset notices, or lift the gate",
	},
	{
		value: "budget",
		label: "budget",
		description: "[<context-tokens> <cost-usd>|off] · select per-conversation notice budgets",
	},
	{ value: "help", label: "help", description: "show /stash usage" },
];

/** Removed retrieval verb. Hard-rejected (never aliased) with the replacement syntax. */
const REMOVED_VERBS: ReadonlyArray<{ verb: string; replacement: string }> = [
	{ verb: "pickup", replacement: "Removed: /stash pickup. Pick up with: /stash get <id>" },
];

/** Full stash id shape. A bare arg matching this is a stale resume string, not a hint. */
const FULL_ID_RE = /^\d{8}T\d{6}Z-[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

const STASH_USAGE = [
	"/stash — session-continuity handovers",
	"",
	"Create:",
	"  /stash new <hint>           distill the live session into a new stash (hint guides it)",
	"  /stash new --thread <id> <hint>  explicitly select a collaboration thread for the handover",
	"",
	"Retrieve & manage:",
	"  /stash                      browse & pick up (TUI panel or RPC list)",
	"  /stash get <id> [note]      pick up a stash; the note amends it at pickup time",
	"  /stash complete <id> <out>  close an open or active stash with a concrete outcome",
	"  /stash release <id>         return an active stash to open (dead-session cleanup)",
	"  /stash reopen <id>          return a closed stash to open",
	"  /stash rotate <id>          archive a stale stash (recoverable)",
	"  /stash capacity [reset|release] inspect requests, reset notices, or lift the gate",
	"  /stash budget [<context-tokens> <cost-usd>|off] select or inspect notice budgets",
	"  /stash help                 show this usage",
	"",
	"  <id> may be a full stash id or a unique prefix.",
	'  On request, launch ["pi", "/stash get <full-id>"] in an owned rex_terminal split at the recorded project directory; verify pickup there.',
	"",
	"Agent tools: stash_write, stash_preview, stash_list, stash_read, stash_edit, stash_complete, stash_rotate.",
].join("\n");

type StashCompletionItem = { value: string; label: string; description: string };

/** Stash-id prefix completion shared by the id-bearing verbs. Returns null on any store error. */
async function stashIdCompletions(
	prefix: string,
	make: (id: string, state: string, title: string) => StashCompletionItem,
): Promise<StashCompletionItem[] | null> {
	try {
		const entries = await listStashes(storeDir(), { limit: 50 });
		const lower = prefix.toLowerCase();
		const matches = entries.filter((entry) => entry.meta.id.toLowerCase().startsWith(lower));
		if (matches.length === 0) return null;
		return matches.map((entry) =>
			make(entry.meta.id, safeLine(stateLabel(entry.meta, entry.previewError !== undefined)), entry.meta.title),
		);
	} catch {
		return null;
	}
}

/**
 * `/stash ` argument autocompletion. Bare text lists actions only. After an
 * id-bearing verb, id prefixes complete. Pi's applyCompletion replaces the whole
 * argument text, so id items re-attach their verb.
 */
async function stashArgumentCompletions(argumentText: string): Promise<StashCompletionItem[] | null> {
	const text = argumentText ?? "";
	if (!text.includes(" ")) {
		const verbs = STASH_VERBS.filter((verb) => verb.value.startsWith(text));
		return verbs.length > 0 ? verbs.map(({ value, label, description }) => ({ value, label, description })) : null;
	}
	const firstSpace = text.indexOf(" ");
	const verb = text.slice(0, firstSpace);
	const tail = text.slice(firstSpace + 1);
	// All id-bearing verbs take one id; a second token means the user is past it
	// (for complete, that token begins the outcome; for get, the operator note).
	if (tail.includes(" ")) return null;
	if (verb === "get" || verb === "complete" || verb === "reopen" || verb === "release" || verb === "rotate") {
		return stashIdCompletions(tail, (id, state, title) => ({
			value: `${verb} ${id}`,
			label: id,
			description: `${state} · ${safeLine(title)}`,
		}));
	}
	return null;
}

/** The wait between checks for an idle session while a pickup is held. */
const PICKUP_POLL_MS = 100;

type WaitingPickup = { id: string; message: string; sent: boolean };

/**
 * Sends pickup messages. Pi returns no receipt for a message that it queues, and it refuses a message
 * during a manual compaction. A pickup for a busy session therefore queues behind the running agent, or
 * waits here and goes to Pi once when the session is idle. The start of its message in the conversation
 * confirms the placement.
 */
class Pickups {
	private readonly pi: StashMessageApi;
	private readonly waiting: WaitingPickup[] = [];
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(pi: StashMessageApi) {
		this.pi = pi;
	}

	get events(): StashMessageApi["events"] {
		return this.pi.events;
	}

	/** Returns true when the session was busy, so the message waits. */
	send(ctx: ExtensionContext, id: string, message: string): boolean {
		if (ctx.isIdle()) {
			this.pi.sendUserMessage(message);
			return false;
		}
		const held = this.waiting.find((pickup) => pickup.id === id && !pickup.sent);
		// A repeated request for a held stash replaces the message, so its newer note is the one sent.
		if (held) held.message = message;
		else if (ctx.signal && !ctx.signal.aborted) {
			this.waiting.push({ id, message, sent: true });
			this.pi.sendUserMessage(message, { deliverAs: "followUp" });
		} else {
			this.waiting.push({ id, message, sent: false });
			this.timer ??= setInterval(() => this.release(ctx), PICKUP_POLL_MS);
			this.timer.unref();
		}
		return true;
	}

	/** The stash whose waiting message started in the conversation. */
	placed(text: string): string | undefined {
		const index = this.waiting.findIndex((pickup) => pickup.sent && pickup.message === text);
		return index < 0 ? undefined : this.waiting.splice(index, 1)[0].id;
	}

	close(): void {
		clearInterval(this.timer);
		this.timer = undefined;
		this.waiting.length = 0;
	}

	private release(ctx: ExtensionContext): void {
		try {
			if (!ctx.isIdle()) return;
			clearInterval(this.timer);
			this.timer = undefined;
			for (const pickup of this.waiting) {
				if (pickup.sent) continue;
				pickup.sent = true;
				// A follow-up joins a run that another prompt starts at the same moment.
				this.pi.sendUserMessage(pickup.message, { deliverAs: "followUp" });
			}
		} catch {
			// The session of this context ended; its pickups end with it.
			this.close();
		}
	}
}

/** Activate a stash and inject its handover as the next user message. Shared by `get` and the browser. */
async function deliverPickup(
	pickups: Pickups,
	ctx: ExtensionContext,
	id: string,
	fail: (message: string) => void,
	note?: string,
): Promise<void> {
	let activated: Awaited<ReturnType<typeof changeLifecycle>>;
	try {
		activated = await changeLifecycle(id, { action: "activate" });
	} catch (error) {
		fail(`Could not activate stash for pickup: ${safeLine(error instanceof Error ? error.message : String(error))}`);
		return;
	}
	try {
		const handoverLink = await verifyHandoverLink(dirname(activated.path), activated.id, activated.content);
		const message = buildPickupMessage(activated.id, activated.content, {
			currentCwd: ctx.cwd,
			note,
			handoverLink,
			// An idempotent repickup means the artifact was already active: the
			// recorded activation belongs to a predecessor this session supersedes.
			activatedAt: activated.changed ? undefined : activated.meta.activatedAt,
		});
		const sessionId = currentSessionId(ctx);
		const busy = pickups.send(ctx, activated.id, message);
		reportHandoverPickup(pickups.events, sessionId, activated.id, handoverLink);
		reportHandover(pickups.events, sessionId, activated.id, activated.meta.title);
		if (busy && ctx.hasUI)
			ctx.ui.notify(
				`Stash ${activated.id} is active. Its pickup goes to the model when the current work ends.`,
				"info",
			);
	} catch (error) {
		fail(
			`Stash ${activated.id} is active, but pickup delivery failed: ${safeLine(error instanceof Error ? error.message : String(error))}`,
		);
	}
}

async function selectAndPickup(
	pickups: Pickups,
	ctx: ExtensionContext,
	entries: Awaited<ReturnType<typeof listStashes>>,
	hasMore: boolean,
	fail: (message: string) => void,
): Promise<void> {
	const choices = entries.map((entry) => {
		const id = entry.meta.id;
		let length = 17;
		while (
			length < id.length &&
			entries.some((other) => other !== entry && other.meta.id.startsWith(id.slice(0, length)))
		) {
			length++;
		}
		return `${safeLine(entry.meta.title)} · ${safeLine(stateLabel(entry.meta, entry.previewError !== undefined))} · ${id.slice(0, length)}`;
	});
	const selected = await ctx.ui.select(hasMore ? "Stashes (newest 200)" : "Stashes", choices);
	const entry = selected === undefined ? undefined : entries[choices.indexOf(selected)];
	if (entry) await deliverPickup(pickups, ctx, entry.meta.id, fail);
}

/**
 * Store operations behind the ordinary browser. Pickup closes the browser first, so the handover
 * arrives in the restored conversation; deliverPickup reports a waiting delivery and failures.
 */
function ordinaryOperations(
	pickups: Pickups,
	ctx: ExtensionContext,
	fail: (message: string) => void,
	copyText?: (text: string) => Promise<void>,
): StashOperations {
	return {
		recent: (signal) => loadRecent(storeDir(), signal),
		archive: (query, cursor, prior, signal) => loadArchive(storeDir(), query, cursor, prior, signal),
		preview: (entry, signal) => loadSelectedPreview(storeDir(), entry, signal),
		pickup: async (id, note, leave) => {
			leave(() => deliverPickup(pickups, ctx, id, fail, note));
			return "";
		},
		close: async (id, outcome) => {
			const transitioned = await changeLifecycle(id, { action: "close", outcome });
			return closeNotice(transitioned.id, transitioned.redactions) + noticeSuffix(transitioned.redactions);
		},
		release: async (id) => `Released stash ${(await changeLifecycle(id, { action: "release" })).id} back to open.`,
		reopen: async (id) => `Reopened stash ${(await changeLifecycle(id, { action: "reopen" })).id}.`,
		rotate: async (id) => `Rotated stash ${(await rotateLifecycle(id)).id} to the stash archive.`,
		copy: (text) => (copyText ?? copyToClipboard)(text),
	};
}

/** Without the interactive terminal a UI picks from the newest records; without any UI the browser refuses. */
async function pickWithoutTerminal(
	pickups: Pickups,
	ctx: ExtensionContext,
	fail: (message: string) => void,
): Promise<void> {
	if (!ctx.hasUI) {
		throw new Error(
			"The interactive stash browser requires TUI mode. Use stash_list to discover ids, /stash get <id> to pick up, /stash new <hint> to create, /stash complete <id> <outcome> to close, /stash reopen <id>, /stash rotate <id> to archive, or /stash help.",
		);
	}
	try {
		const recent = await listStashes(storeDir(), { limit: 201 });
		await selectAndPickup(pickups, ctx, recent.slice(0, 200), recent.length > 200, fail);
	} catch (error) {
		fail(`Could not open stash store: ${safeLine(error instanceof Error ? error.message : String(error))}`);
	}
}

function finishCapacityRound(
	state: GateState,
	event: TurnEndEvent,
	ctx: ExtensionContext,
	config: ReturnType<typeof capacityConfig>,
): void {
	if (event.outcome === "aborted" || ctx.signal?.aborted) state.blockedRounds = 0;
	else {
		state.blockedRounds =
			event.toolResults.length > 0 && event.toolResults.every((result) => state.blockedCalls.has(result.toolCallId))
				? state.blockedRounds + 1
				: 0;
		if (band(state.measure ?? { kind: "unknown" }, config) === "decision") state.decisionRoundUsed = true;
	}
	state.blockedCalls.clear();
	state.decisionRoundOpen = false;
}

function reportCapacityFailure(
	state: GateState,
	event: TurnEndEvent,
	ctx: ExtensionContext,
	config: ReturnType<typeof capacityConfig>,
	threshold?: number,
): void {
	if (!config.enabled || event.outcome !== "error" || state.failureReported || !ctx.hasUI) return;
	const measured = measureUsage(() => ctx.getContextUsage());
	if (measured.kind !== "known" || band(measured, config) !== "stop") return;
	state.failureReported = true;
	ctx.ui.notify(
		`This turn failed at ${measured.percent.toFixed(1)}% context use${threshold === undefined ? "" : ` (auto-compaction threshold ${threshold.toFixed(1)}%)`}; use /compact or start a new session with a handover or checkpoint.`,
		"error",
	);
}

export default function (pi: StashExtensionApi, overrides?: { copyText?: (text: string) => Promise<void> }) {
	const stashNamespace = {
		name: "stash",
		description: "Preview, list, read, edit, complete, and rotate session handovers and checkpoints",
	};
	const registerTool: ExtensionAPI["registerTool"] = (definition) =>
		definition.name === "stash_write"
			? pi.registerTool(definition)
			: pi.registerTool({ ...definition, exposure: "deferred", namespace: stashNamespace });
	const publicationOptions = {
		agentDir: getAgentDir(),
	};
	const disposeSettings = publishSettings(pi.events, publicationOptions);
	const creationStatus = new CreationStatus();
	const receipts = new CreationReceipts(pi);
	const pickups = new Pickups(pi);
	const gates = new Map<string, GateState>();
	const budgets = new Map<string, SessionBudget | undefined>();
	pi.registerMessageRenderer(STASH_MESSAGES.redaction, renderRedactionMessage);
	pi.registerMessageRenderer(STASH_MESSAGES.budget, renderBudgetMessage);
	pi.registerMessageRenderer(STASH_MESSAGES.budgetStatus, renderBudgetStatusMessage);
	pi.registerMessageRenderer(STASH_MESSAGES.capacity, renderCapacityMessage);
	/** The browser shown now, closed at shutdown. */
	let browser: { close(): void } | undefined;
	pi.on("session_shutdown", () => {
		browser?.close();
		gates.clear();
		budgets.clear();
		creationStatus.close();
		receipts.close();
		pickups.close();
		disposeSettings();
	});
	pi.on("session_start", (_event, ctx) => receipts.resume(ctx));
	pi.on("message_start", ({ message }, ctx) => {
		if (message.role !== "user") return;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		const id = pickups.placed(text);
		if (id !== undefined && ctx.hasUI) ctx.ui.notify(`Stash ${id} pickup was delivered.`, "info");
	});
	pi.events.emit(
		"durable:contribution",
		stashDurableContribution(fileURLToPath(import.meta.url), pi.events, disposeSettings),
	);
	const stateFor = (ctx: ExtensionContext) => gateState(gates, ctx.sessionManager.getSessionId(), capacityEpisode(ctx));
	let capacityErrorReported = false;
	pi.on("agent_start", (_event, ctx) => {
		stateFor(ctx).blockedRounds = 0;
	});
	pi.on("turn_start", (_event, ctx) => {
		const state = stateFor(ctx);
		state.measure = undefined;
		state.decisionRoundOpen = !state.decisionRoundUsed;
		state.blockedCalls.clear();
	});
	pi.on("tool_call", (event, ctx) => {
		try {
			const config = capacityConfig(readSettings({ agentDir: getAgentDir() }).values);
			if (!config.enabled) return;
			const state = stateFor(ctx);
			state.measure ??= measureUsage(() => ctx.getContextUsage());
			state.decisionRoundOpen ??= !state.decisionRoundUsed;
			const decision = gate({
				measure: state.measure,
				toolName: event.toolName,
				args: event.input,
				config,
				declared: band(state.measure, config) === "normal" ? new Map() : continuityTools(pi.events),
				released: state.released,
				decisionRoundOpen: state.decisionRoundOpen,
				blockedRounds: state.blockedRounds,
			});
			if (decision.kind === "block") {
				state.blockedCalls.add(event.toolCallId);
				return { block: true, reason: decision.reason, terminate: decision.terminate };
			}
		} catch (error) {
			if (capacityErrorReported) return;
			capacityErrorReported = true;
			throw error;
		}
	});
	pi.on("turn_end", (event, ctx) => {
		try {
			const config = capacityConfig(readSettings({ agentDir: getAgentDir() }).values);
			if (!config.enabled) return;
			const state = stateFor(ctx);
			finishCapacityRound(state, event, ctx, config);
			const threshold = piAutoThreshold(pi.getSettings().compaction, ctx.model);
			reportCapacityFailure(state, event, ctx, config, threshold);
			return capacityTurnEnd(event, ctx, config, threshold);
		} catch (error) {
			if (capacityErrorReported) return;
			capacityErrorReported = true;
			throw error;
		}
	});
	pi.on("turn_end", (event, ctx) => {
		const budget = currentBudget(budgets, ctx.sessionManager);
		if (
			!budget ||
			event.entries.some((entry) => entry.type === "custom_message" && entry.customType === STASH_MESSAGES.budget)
		)
			return;
		const observation = event.entries.some((entry) => entry.type === "compaction")
			? { kind: "unavailable" as const }
			: budgetContext(() => ctx.getContextUsage());
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: STASH_MESSAGES.budget,
					content: budgetNotice(budget, observation, ORDINARY_COST),
					display: true,
					details: { turnEntryId: event.messageEntryId, budget, context: observation, cost: ORDINARY_COST },
				},
			],
		};
	});
	registerTool<typeof OrdinaryWriteParams, Record<string, unknown>>({
		name: "stash_write",
		label: "Stash Write",
		description: STASH_WRITE_DESCRIPTION,
		promptGuidelines: [STASH_WRITE_GUIDANCE],
		parameters: OrdinaryWriteParams,
		renderCall: renderWriteCall,
		renderResult: renderWriteResult,
		async execute(_toolCallId, params: Static<typeof OrdinaryWriteParams>, signal, _onUpdate, ctx) {
			checkWriteCancellation(signal);
			const sessionId = currentSessionId(ctx);
			try {
				const handoverLink = params.checkpoint ? undefined : captureHandoverLink(pi.events, sessionId, params.threadId);
				const branch = await currentBranch(pi, ctx.cwd, signal);
				checkWriteCancellation(signal);
				const destination = params.checkpoint ? await checkpointDirectory() : storeDir();
				checkWriteCancellation(signal);
				const { record, path, redactions } = await writeStash(
					destination,
					{ ...params, project: ctx.cwd, branch, sessionId },
					undefined,
					handoverLink,
				);
				if (params.checkpoint) {
					const id = collectionId(record.id, "checkpoints");
					return {
						content: [
							{
								type: "text" as const,
								text: `Saved working checkpoint "${safeLine(record.title)}" as ${id}.${noticeSuffix(redactions)}`,
							},
						],
						details: { id, path, checkpoint: true, redactions },
					};
				}
				reportHandover(pi.events, sessionId, record.id, record.title);
				const text =
					[
						`Stashed "${safeLine(record.title)}" as ${record.id}`,
						"Resume in a new session:",
						`  ${resumeCommand(record.id)}`,
					].join("\n") + noticeSuffix(redactions);
				return {
					content: [{ type: "text" as const, text }],
					details: { id: record.id, path, state: record.state, redactions },
				};
			} catch (error) {
				throw new Error(`stash_write failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		},
	});

	registerTool<typeof PreviewParams, Record<string, unknown>>({
		name: "stash_preview",
		label: "Stash Preview",
		description: STASH_PREVIEW_DESCRIPTION,
		parameters: PreviewParams,
		outputSchema: PreviewOutputSchema,
		renderCall: renderPreviewCall,
		renderResult: renderPreviewResult,
		async execute(_id, params: Static<typeof PreviewParams>, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const branch = await currentBranch(pi, ctx.cwd, signal);
			signal?.throwIfAborted();
			return previewResult({ ...params, project: ctx.cwd, branch, sessionId: currentSessionId(ctx) });
		},
	});

	registerTool<typeof ListParams, Record<string, unknown>>({
		name: "stash_list",
		label: "Stash List",
		description: STASH_LIST_DESCRIPTION,
		parameters: ListParams,
		outputSchema: ListOutputSchema,
		renderCall: renderListCall,
		renderResult: renderListResult,
		async execute(
			_toolCallId,
			params: Static<typeof ListParams>,
			signal,
		): Promise<AgentToolResult<Record<string, unknown>>> {
			const limit = params.limit ?? 10;
			if (signal?.aborted) throw new Error("stash_list cancelled");
			try {
				collectionFilter(params.collection, params.state);
				const directory = await collectionDirectory(getAgentDir(), params.collection);
				if (params.query !== undefined) {
					const page = await searchStashes(directory, { ...params, query: params.query }, signal);
					return {
						content: [{ type: "text" as const, text: searchListText(page) }],
						details: { ...page },
						structuredContent: { ...page, matches: page.matches.map((match) => ({ ...match })) },
					};
				}
				if (params.cursor !== undefined)
					throw new Error("cursor requires query; repeat the original query and filters");
				const entries = await listStashes(
					directory,
					{
						limit,
						tag: params.tag,
						state: params.state,
					},
					signal,
				);
				return recentListResult(entries, limit, emptyListText(params.tag, params.state), params.collection);
			} catch (error) {
				if (signal?.aborted) throw error;
				const text = boundedOutput(error instanceof Error ? error.message : String(error)).text;
				return {
					content: [{ type: "text" as const, text }],
					details: {},
					isError: true,
					structuredContent: {
						kind: "error",
						error: Array.from(safe(text)).slice(0, 1024).join(""),
						coverage: { complete: false },
						nextCursor: null,
					},
				};
			}
		},
	});

	registerTool<typeof ReadParams, Record<string, unknown>>({
		name: "stash_read",
		label: "Stash Read",
		description: STASH_READ_DESCRIPTION,
		parameters: ReadParams,
		renderCall: renderReadCall,
		renderResult: renderReadResult,
		async execute(_toolCallId, params: Static<typeof ReadParams>, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("stash_read cancelled");
			const id = artifactId(params.id, params.collection);
			const directory = await collectionDirectory(getAgentDir(), params.collection);
			const result = await readStash(directory, id, signal);
			if ("error" in result) throw readFailure(result);
			if (params.collection !== "checkpoints") {
				let title: string | undefined;
				try {
					title = parseFrontmatter(result.content).meta.title;
				} catch {
					title = undefined;
				}
				reportHandover(pi.events, currentSessionId(ctx), result.id, title);
			}
			return readStashResult(result, params.collection);
		},
	});

	registerTool<typeof EditParams, Record<string, unknown>>({
		name: "stash_edit",
		label: "Stash Edit",
		description: STASH_EDIT_DESCRIPTION,
		executionMode: "sequential",
		parameters: EditParams,
		renderCall: renderEditCall,
		renderResult: renderEditResult,
		async execute(_toolCallId, params: Static<typeof EditParams>, signal, _onUpdate, ctx) {
			const result = await withStashTarget(params.id, signal, (dir, targetId) =>
				editStash(dir, targetId, params, signal),
			);
			reportHandover(pi.events, currentSessionId(ctx), result.id, result.meta.title);
			return {
				content: [
					{
						type: "text" as const,
						text: [
							`${result.changed ? "Updated" : "Unchanged"} stash ${result.id}.`,
							`State: ${result.meta.state}.`,
							`Digest: ${result.digest}`,
							...(result.redactions.count ? [redactionNotice(result.redactions)] : []),
						].join("\n"),
					},
				],
				details: {
					id: result.id,
					path: result.path,
					state: result.meta.state,
					digest: result.digest,
					changed: result.changed,
					redactions: result.redactions,
				},
			};
		},
	});

	registerTool<typeof CompleteParams, Record<string, unknown>>({
		name: "stash_complete",
		label: "Stash Complete",
		description: STASH_COMPLETE_DESCRIPTION,
		executionMode: "sequential",
		parameters: CompleteParams,
		renderCall: renderCompleteCall,
		renderResult: renderCompleteResult,
		async execute(_toolCallId, params: Static<typeof CompleteParams>, signal) {
			const transitioned = await changeLifecycle(params.id, { action: "close", outcome: params.outcome }, signal);
			return {
				content: [
					{
						type: "text" as const,
						text: `Closed stash ${transitioned.id}.\nOutcome: ${safeLine(transitioned.meta.outcome ?? params.outcome.trim())}${transitioned.redactions.count ? `\n${redactionNotice(transitioned.redactions)}` : ""}`,
					},
				],
				details: {
					id: transitioned.id,
					path: transitioned.path,
					state: transitioned.meta.state,
					closedAt: transitioned.meta.closedAt,
					outcome: transitioned.meta.outcome,
					redactions: transitioned.redactions,
				},
			};
		},
	});

	registerTool<typeof RotateParams, Record<string, unknown>>({
		name: "stash_rotate",
		label: "Stash Rotate",
		description: STASH_ROTATE_DESCRIPTION,
		executionMode: "sequential",
		parameters: RotateParams,
		renderCall: renderRotateCall,
		renderResult: renderRotateResult,
		async execute(_toolCallId, params: Static<typeof RotateParams>, signal) {
			const rotated = await rotateLifecycle(params.id, signal);
			return {
				content: [{ type: "text" as const, text: `Rotated stash ${rotated.id} to the stash archive.` }],
				details: { id: rotated.id, state: rotated.state, archivePath: rotated.archivePath },
			};
		},
	});

	const failFor = (ctx: ExtensionContext) => (message: string) => {
		if (ctx.hasUI) ctx.ui.notify(notification(message), "error");
		else throw new Error(message);
	};
	/** Browsing position per session, kept while the extension instance lives. */
	const viewStates = new Map<string, StashViewState>();
	/** True while a browser opens or shows; another open request then changes nothing. */
	let opening = false;
	// Opening is a harmless read; pickup and lifecycle changes are labelled actions inside
	// (docs/conventions/operator-panels.md).
	async function openBrowser(ctx: ExtensionContext): Promise<void> {
		if (ctx.mode !== "tui") return pickWithoutTerminal(pickups, ctx, failFor(ctx));
		if (opening) return;
		opening = true;
		try {
			// The frame and the view load when the browser opens, not when this factory runs.
			const [{ openFrame }, module] = await Promise.all([import("./frame.ts"), import("./operator-view.ts")]);
			const view = (host: Parameters<typeof module.stashView>[0]) => {
				const id = ctx.sessionManager.getSessionId();
				const state = viewStates.get(id) ?? module.createStashViewState();
				viewStates.set(id, state);
				return module.stashView(host, ordinaryOperations(pickups, ctx, failFor(ctx), overrides?.copyText), state);
			};
			await openFrame(ctx, view, (frame) => {
				browser = frame;
			});
		} finally {
			opening = false;
		}
	}

	pi.registerCommand("stash", {
		description: "Create, browse, get, complete, release, reopen, or rotate stashed efforts",
		getArgumentCompletions: stashArgumentCompletions,
		handler: (args, ctx) =>
			handleStashCommand(pi, args, ctx, openBrowser, creationStatus, receipts, pickups, gates, budgets),
	});
	pi.registerShortcut("ctrl+alt+s", {
		description: "Open the stash browser",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") return;
			await openBrowser(ctx);
		},
	});
}

async function handleStashCommand(
	pi: StashExtensionApi,
	args: string,
	ctx: ExtensionCommandContext,
	openBrowser: (ctx: ExtensionContext) => Promise<void>,
	creationStatus: CreationStatus,
	receipts: CreationReceipts,
	pickups: Pickups,
	gates: Map<string, GateState>,
	budgets: Map<string, SessionBudget | undefined>,
): Promise<void> {
	const raw = args.trim();
	const parts = raw.split(/\s+/).filter(Boolean);
	const verb = parts[0];
	const fail = (message: string): void => {
		if (ctx.hasUI) ctx.ui.notify(notification(message), "error");
		else throw new Error(message);
	};

	// Removed verbs — hard-rejected with the replacement syntax, never aliased.
	for (const removed of REMOVED_VERBS) {
		if (verb === removed.verb) {
			fail(removed.replacement);
			return;
		}
	}

	switch (verb) {
		case "new":
			return createCommand(pi, ctx, parts, fail, creationStatus, receipts);
		case "help":
			return helpCommand(ctx, parts, fail);
		case "capacity":
			return capacityCommand(pi, ctx, parts, fail, gates);
		case "budget":
			return budgetCommand(pi, ctx, parts, fail, budgets);
		case "get":
			return getCommand(pickups, ctx, parts, fail);
		case "complete":
			return completeCommand(pi, ctx, parts, fail);
		case "release":
		case "rotate":
		case "reopen":
			return lifecycleCommand(ctx, verb, parts, fail);
	}
	if (parts.length === 1 && verb && FULL_ID_RE.test(verb)) {
		fail(`Pick up with: /stash get ${verb}`);
		return;
	}
	if (!verb) return openBrowser(ctx);
	fail(`Unknown /stash action "${safeLine(verb)}"; create with /stash new <hint>, or use /stash help.`);
}

type CommandFailure = (message: string) => void;

function currentBudget(
	cache: Map<string, SessionBudget | undefined>,
	manager: ExtensionContext["sessionManager"],
): SessionBudget | undefined {
	const id = manager.getSessionId();
	if (!cache.has(id)) cache.set(id, readBudgetSelection(manager));
	return cache.get(id);
}

function budgetCommand(
	pi: StashExtensionApi,
	ctx: ExtensionCommandContext,
	parts: string[],
	fail: CommandFailure,
	budgets: Map<string, SessionBudget | undefined>,
): void {
	let action: ReturnType<typeof budgetAction>;
	try {
		action = budgetAction(parts.slice(1));
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
		return;
	}
	if (action.kind !== "status") {
		const sessionId = ctx.sessionManager.getSessionId();
		const budget = action.kind === "set" ? action.budget : null;
		pi.appendEntry(BUDGET_SELECTION, { sessionId, budget });
		budgets.set(sessionId, budget ?? undefined);
	}
	const budget = currentBudget(budgets, ctx.sessionManager);
	const message = budgetStatus(budget);
	pi.sendMessage(
		{
			customType: STASH_MESSAGES.budgetStatus,
			content: message,
			display: true,
			details: budget ? { state: "enabled", budget } : { state: "disabled" },
		},
		{ triggerTurn: false },
	);
	if (!ctx.hasUI) console.error(message);
}

async function capacityCommand(
	pi: StashExtensionApi,
	ctx: ExtensionCommandContext,
	parts: string[],
	fail: CommandFailure,
	gates: Map<string, GateState>,
): Promise<void> {
	if (parts.length > 2 || (parts[1] !== undefined && parts[1] !== "reset" && parts[1] !== "release")) {
		fail("Usage: /stash capacity [reset|release]");
		return;
	}
	let message: string;
	try {
		const config = capacityConfig(readSettings({ agentDir: getAgentDir() }).values);
		if (parts[1] === "reset") pi.appendEntry(CAPACITY_STATE, capacityReset(ctx));
		const state = gateState(gates, ctx.sessionManager.getSessionId(), capacityEpisode(ctx));
		if (parts[1] === "release") state.released = true;
		state.measure = measureUsage(() => ctx.getContextUsage());
		message = [
			parts[1] === "release"
				? "Stash stop and decision round released until the next compaction in this session. Reload restores them."
				: "",
			capacityStatus(ctx, config),
			gateStatus(state, config, continuityTools(pi.events), piAutoThreshold(pi.getSettings().compaction, ctx.model)),
		]
			.filter(Boolean)
			.join("\n");
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
		return;
	}
	await commandReport(ctx, "Stash capacity", message);
}

async function commandReport(ctx: ExtensionContext, title: string, text: string): Promise<void> {
	if (!ctx.hasUI) throw new Error(text);
	if (ctx.mode !== "tui") {
		// RPC exposes notification data but does not implement custom terminal views.
		ctx.ui.notify(text, "info");
		return;
	}
	const [{ openFrame }, { readerView }] = await Promise.all([import("./frame.ts"), import("./view-parts.ts")]);
	await openFrame(ctx, (host) => readerView(title, host, () => text));
}

async function createCommand(
	pi: StashExtensionApi,
	ctx: ExtensionCommandContext,
	parts: string[],
	fail: CommandFailure,
	status: CreationStatus,
	receipts: CreationReceipts,
): Promise<void> {
	const selectsThread = parts[1] === "--thread";
	const threadId = selectsThread ? parts[2] : undefined;
	if (selectsThread && !validThreadId(threadId)) return fail("Usage: /stash new --thread <thread-id> <hint>");
	const hint = parts.slice(selectsThread ? 3 : 1).join(" ");
	if (!hint) return fail("Usage: /stash new <hint> or /stash new --thread <thread-id> <hint>");
	await startCreation(pi, ctx, hint, status, receipts, threadId);
}

async function helpCommand(ctx: ExtensionCommandContext, parts: string[], fail: CommandFailure): Promise<void> {
	if (parts.length !== 1) {
		fail("Usage: /stash help");
		return;
	}
	await commandReport(ctx, "Stash help", STASH_USAGE);
}

async function getCommand(
	pickups: Pickups,
	ctx: ExtensionCommandContext,
	parts: string[],
	fail: CommandFailure,
): Promise<void> {
	const id = parts[1];
	if (!id) {
		fail("Usage: /stash get <id> [note]");
		return;
	}
	// Every token after the id is the operator note: material the operator
	// recalls after the artifact was written, delivered ahead of it.
	const note = parts.slice(2).join(" ").trim() || undefined;
	await deliverPickup(pickups, ctx, id, fail, note);
}

async function completeCommand(
	pi: Pick<ExtensionAPI, "sendMessage">,
	ctx: ExtensionCommandContext,
	parts: string[],
	fail: CommandFailure,
): Promise<void> {
	const id = parts[1];
	const outcome = parts.slice(2).join(" ");
	if (!id || !outcome) {
		fail("Usage: /stash complete <id> <concrete outcome>");
		return;
	}
	try {
		const transitioned = await changeLifecycle(id, { action: "close", outcome });
		if (ctx.hasUI) ctx.ui.notify(closeNotice(transitioned.id, transitioned.redactions), "info");
		notifyCommandRedactions(pi, ctx, transitioned.redactions);
	} catch (error) {
		fail(safeLine(error instanceof Error ? error.message : String(error)));
	}
}

async function lifecycleCommand(
	ctx: ExtensionCommandContext,
	verb: "release" | "rotate" | "reopen",
	parts: string[],
	fail: CommandFailure,
): Promise<void> {
	const id = parts[1];
	if (!id || parts.length !== 2) return fail(`Usage: /stash ${verb} <id>`);
	try {
		let message: string;
		if (verb === "rotate") {
			const rotated = await rotateLifecycle(id);
			message = `Rotated stash ${rotated.id} to the stash archive.`;
		} else {
			const transitioned = await changeLifecycle(id, { action: verb });
			message =
				verb === "release" ? `Released stash ${transitioned.id} back to open.` : `Reopened stash ${transitioned.id}.`;
		}
		if (ctx.hasUI) ctx.ui.notify(message, "info");
	} catch (error) {
		fail(safeLine(error instanceof Error ? error.message : String(error)));
	}
}
