/**
 * Native Pi Durable form of the stash extension.
 *
 * The ordinary entrypoint emits one contribution; the agent session host
 * installs the extension returned by `create(host)` beside its built-in tools.
 * The external stash store and its artifacts stay the single source of truth;
 * this module supplies the native tools, capacity guidance, distillation task,
 * and agent commands over that store.
 */
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { awaitWithContext, withCancel, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Message, Models } from "@earendil-works/pi-ai";
import type { Static } from "@earendil-works/pi-schema";
import type { AgentSessionServices } from "@earendil-works/pi-coding-agent";
import { calculateContextTokens, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type * as Durable from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { publishSettings, readSettings, settings, type SettingsBus } from "./settings.ts";
import {
	CAPACITY_NOTICE_HEADER,
	capacityConfig,
	capacityDirectiveLines,
	band,
	continuityTools,
	effectiveCheckpointPercent,
	gate,
	gateState,
	gateStatus,
	piAutoThreshold,
	type GateState,
	type Measure,
} from "./capacity.ts";
import {
	buildDistillPrompt,
	DISTILL_SYSTEM_PROMPT,
	type DistillPayload,
	parseDistillPayload,
	prepareDistillSource,
} from "./distill.ts";
import { resumeCommand } from "./format.ts";
import { artifactId, collectionDirectory, collectionFilter, collectionId } from "./collection.ts";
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
import {
	captureBranch,
	captureHint,
	type DistillInput,
	type IndependentCommandLaunch,
	launchCreation,
	readDistillInput,
	readWriterExecution,
	type WriterExecution,
} from "./launch.ts";
import { emptyListText, ListOutputSchema, recentListResult, searchListText } from "./list-result.ts";
import {
	CompleteParams,
	EditParams,
	ListParams,
	PreviewParams,
	ReadParams,
	RotateParams,
	WriteParams,
} from "./params.ts";
import { buildPickupMessage } from "./pickup.ts";
import { leaveReceipt } from "./receipt.ts";
import { PreviewOutputSchema, previewResult } from "./preview.ts";
import { readStashResult } from "./read-result.ts";
import {
	closeNotice,
	mergeRedactionReports,
	type RedactionReport,
	redactionNotice,
	redactPayloadWithReport,
	redactSecretsWithReport,
} from "./redact.ts";
import { searchStashes } from "./search.ts";
import { loadArchive, loadRecent, loadSelectedPreview } from "./browser-views.ts";
import { readPanelRequest, type StashPanelAnswer, type StashPanelRequest } from "./panel-protocol.ts";
import {
	editStash,
	listStashes,
	planStashPublication,
	type StashPublication,
	readStash,
	resolveStash,
	resolveStoreDir,
	rotateStash,
	type StashEntry,
	transitionStash,
	writeReplayableStash,
} from "./store.ts";
import { boundedOutput, sanitizeTerminalText } from "./text.ts";
import {
	budgetAction,
	budgetNotice,
	budgetStatus,
	conversationCost,
	type BudgetCost,
	type SessionBudget,
} from "./budget.ts";

/** What the host supplies to one Durable extension instance. */
export interface StashDurableHost {
	readonly durable: typeof Durable;
	readonly services: AgentSessionServices;
	readonly cwd: string;
	readonly agentDir: string;
	readonly storageId: string;
	readonly harness: Durable.Harness;
	readonly launchIndependent: IndependentCommandLaunch;
	readonly signal: AbortSignal;
	/** Register a shutdown cleanup; the host awaits it after aborting the signal. */
	onClose(dispose: () => void | Promise<void>): void;
	readonly inventory: StashDurableInventory;
}

interface StashDurableInventory {
	readonly contributions: readonly {
		readonly name: string;
		readonly source: string;
		readonly commands: readonly { readonly name: string; readonly description: string }[];
	}[];
	readonly ordinaryOnly: readonly string[];
}

interface StashDurableCommand {
	readonly name: string;
	readonly description: string;
	run(call: StashDurableCommandCall): Promise<string | { text: string; data?: JsonValue }>;
}

interface StashDurableCommandCall {
	readonly args: string;
	readonly data?: JsonValue;
	readonly conversation: Durable.Conversation;
	/** The host's open Harness, for task-level control such as abortTask(). */
	readonly harness: Durable.Harness;
	readonly context: Context;
	readonly host: StashDurableHost;
	/** Unique per invocation and stable across retries of the same invocation. */
	readonly invocationId: string;
}

export interface StashDurableContribution {
	readonly name: string;
	readonly source: string;
	/** Presentation-only module the standalone Agent terminal imports locally; see docs/conventions/tool-display.md. */
	readonly display?: { readonly version: 1; readonly entry: string; readonly export: string };
	/** The browser module for the attached terminal and the command that serves it; see docs/conventions/operator-panels.md. */
	readonly panel?: {
		readonly version: 1;
		readonly entry: string;
		readonly export: "operatorPanel";
		readonly command: string;
	};
	create(host: StashDurableHost): Durable.Extension;
	readonly commands?: readonly StashDurableCommand[];
}

const safe = (value: string) => sanitizeTerminalText(value).text;
const safeLine = (value: string) => safe(value).replace(/\n/g, "↵");

/** Copy tool details into JSON-closed values without undefined-valued keys. */
function jsonDetails(value: unknown): Durable.JsonObject {
	return JSON.parse(JSON.stringify(value)) as Durable.JsonObject;
}

function readFailure(result: Extract<Awaited<ReturnType<typeof readStash>>, { ok: false }>): Error {
	const candidates = result.candidates?.length ? ` Candidates: ${result.candidates.map(safeLine).join(", ")}.` : "";
	return new Error(`${safeLine(result.error)}.${candidates}`);
}

async function withStashTarget<T>(
	handovers: string,
	id: string,
	signal: AbortSignal | undefined,
	change: (dir: string, id: string) => Promise<T>,
): Promise<T> {
	if (signal?.aborted) throw new Error("stash lifecycle change cancelled");
	const target = await resolveStash(handovers, id, signal);
	if ("error" in target) throw readFailure(target);
	return withFileMutationQueue(target.path, async () => {
		if (signal?.aborted) throw new Error("stash lifecycle change cancelled");
		return change(handovers, target.id);
	});
}

async function checkpointDirectory(directory: string, handovers: string): Promise<string> {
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

/** Current git branch through the call's environment; absent when unavailable. */
async function gitBranch(env: ExecutionEnv | undefined, context: Context): Promise<string | undefined> {
	if (!env) return undefined;
	let output = "";
	try {
		const result = await env.exec(
			"git branch --show-current",
			{
				cwd: env.cwd,
				onOutput: (chunk: string) => {
					if (output.length < 4096) output += chunk.slice(0, 4096 - output.length);
				},
			},
			context,
		);
		if (!result.ok || result.value.exitCode !== 0) return undefined;
	} catch {
		return undefined;
	}
	const branch = output.trim().split("\n")[0]?.trim();
	return branch ? branch : undefined;
}

/** Text content of a model message, ignoring non-text parts. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const part of content) {
		if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part) {
			const value = (part as { text?: unknown }).text;
			if (typeof value === "string") text += value;
		}
	}
	return text;
}

// ─── Capacity guidance ──────────────────────────────────────────────────────

type CapacityDocState = { episode: number };

interface CapacityEstimate {
	estimatedTokens: number;
	intakeTokens: number;
	contextWindow?: number;
	/** Which observation supplied estimatedTokens. */
	source: "reported_usage" | "request_text";
}

interface CapacityLatches {
	checkpoint: boolean;
	decision: boolean;
}

/** Total context tokens from provider usage, matching Pi's context-token calculation. */
function usageContextTokens(usage: AssistantMessage["usage"] | undefined): number {
	if (!usage) return 0;
	return usage.totalTokens > 0 ? usage.totalTokens : usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** Newest assistant usage Pi accepts: completed, non-error, and non-zero. */
function reportedUsageFor(messages: readonly Message[]): { message: AssistantMessage; index: number } | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		if (message.stopReason === "aborted" || message.stopReason === "error") continue;
		if (usageContextTokens(message.usage) <= 0) continue;
		return { message, index };
	}
	return undefined;
}

function modelContextWindow(
	model: { readonly provider: string; readonly modelId: string } | undefined,
	models: Models,
): number | undefined {
	return model === undefined ? undefined : providerContextWindow(model.provider, model.modelId, models);
}

function providerContextWindow(provider: string, modelId: string, models: Models): number | undefined {
	const found = models.getModel(provider, modelId);
	return found && found.contextWindow > 0 ? found.contextWindow : undefined;
}

/**
 * Estimate context use the way Pi's host does: the newest accepted assistant
 * usage plus a text estimate for the messages after it. Without accepted usage,
 * the whole request text is the estimate. The context window comes from
 * `host.services.modelRuntime` for the usage's model, the stored agent model,
 * or the newest assistant's model.
 */
function estimateContext(
	messages: readonly Message[],
	models: Models,
	agentModel: { readonly provider: string; readonly modelId: string } | undefined,
): CapacityEstimate {
	let totalChars = 0;
	let intakeChars = 0;
	for (const message of messages) {
		const length = contentText(message.content).length;
		totalChars += length;
		if (message.role === "user" || message.role === "toolResult") intakeChars += length;
	}
	const reported = reportedUsageFor(messages);
	let contextWindow = reported
		? providerContextWindow(reported.message.provider, reported.message.model, models)
		: undefined;
	contextWindow ??= modelContextWindow(agentModel, models);
	for (let index = messages.length - 1; contextWindow === undefined && index >= 0; index--) {
		const message = messages[index];
		if (message?.role === "assistant") contextWindow = providerContextWindow(message.provider, message.model, models);
	}
	const intakeTokens = Math.ceil(intakeChars / 4);
	if (!reported) {
		return { estimatedTokens: Math.ceil(totalChars / 4), intakeTokens, contextWindow, source: "request_text" };
	}
	let trailingChars = 0;
	for (let index = reported.index + 1; index < messages.length; index++)
		trailingChars += contentText(messages[index]?.content).length;
	return {
		estimatedTokens: usageContextTokens(reported.message.usage) + Math.ceil(trailingChars / 4),
		intakeTokens,
		contextWindow,
		source: "reported_usage",
	};
}

function scanCapacityNotices(messages: readonly Message[], episode: number, conversation: string): CapacityLatches {
	const prefix = `[stash-capacity e=${episode} c=${conversation}`;
	const latches: CapacityLatches = { checkpoint: false, decision: false };
	for (const message of messages) {
		const text = contentText(message.content);
		let index = text.indexOf(prefix);
		while (index >= 0) {
			const end = text.indexOf("]", index);
			if (end < 0) break;
			const tokens = text.slice(index + 1, end).split(/\s+/);
			if (tokens.includes("checkpoint")) latches.checkpoint = true;
			if (tokens.includes("decision")) latches.decision = true;
			index = text.indexOf(prefix, end + 1);
		}
	}
	return latches;
}

function capacityRequest(
	estimate: CapacityEstimate,
	latches: CapacityLatches,
	config: ReturnType<typeof capacityConfig>,
): CapacityLatches {
	if (estimate.contextWindow !== undefined) {
		const percent = (estimate.estimatedTokens / estimate.contextWindow) * 100;
		return {
			checkpoint: !latches.checkpoint && percent >= config.checkpointPercent,
			decision: !latches.decision && percent >= config.decisionPercent,
		};
	}
	const overBudget = config.intakeTokenBudget !== undefined && estimate.intakeTokens >= config.intakeTokenBudget;
	return {
		checkpoint: !latches.checkpoint && overBudget,
		decision: !latches.decision && overBudget,
	};
}

function capacityObservation(estimate: CapacityEstimate): string {
	if (estimate.contextWindow !== undefined) {
		const percent = (estimate.estimatedTokens / estimate.contextWindow) * 100;
		const total = `${percent.toFixed(1)}% (${formatCount(estimate.estimatedTokens)} tokens of ${formatCount(estimate.contextWindow)})`;
		return estimate.source === "reported_usage"
			? `The newest reported assistant usage plus an estimate for later messages gives ${total}. This is not a live provider reading or a safe remaining budget.`
			: `No accepted assistant usage is available. Request text estimates context use at ${total}. This is an estimate, not a provider count or a safe remaining budget.`;
	}
	return `Current context use is unknown. Estimated text intake reached ${formatCount(estimate.intakeTokens)} tokens (text characters / 4, not a context percentage).`;
}

function formatCount(value: number): string {
	if (value < 1000) return `${value}`;
	if (value < 1_000_000) return `${Math.round(value / 100) / 10}k`;
	return `${Math.round(value / 100_000) / 10}M`;
}

function capacityNoticeText(
	estimate: CapacityEstimate,
	request: CapacityLatches,
	episode: number,
	conversation: string,
	stopPercent: number,
): string {
	const marker = `[stash-capacity e=${episode} c=${conversation}${request.checkpoint ? " checkpoint" : ""}${request.decision ? " decision" : ""}]`;
	return [
		CAPACITY_NOTICE_HEADER,
		capacityObservation(estimate),
		...capacityDirectiveLines(request.checkpoint, request.decision, stopPercent),
		marker,
	].join("\n\n");
}

// ─── Independent creation ──────────────────────────────────────────────────

type DistillReceipt = {
	status: "completed" | "failed" | "skipped" | "invalid" | "aborted";
	id?: string;
	path?: string;
	title?: string;
	message?: string;
	redactions: RedactionReport;
};

type DistillReceiptState = { invocationId?: string; taskId?: number; last?: DistillReceipt };
type CapturedCreation = { input?: Durable.JsonObject };

type DistillTaskState =
	| { phase: "generate"; attempt: number }
	| {
			phase: "write";
			plan?: StashPublication;
			payload: DistillPayload;
			redactions: RedactionReport;
			createdAtMs: number;
	  };

function sourceLocator(host: StashDurableHost, conversationId: Durable.ConversationId): string {
	return conversationId === host.durable.ROOT_CONVERSATION_ID ? host.storageId : `${host.storageId}:${conversationId}`;
}

function unexecuted(diagnostics: readonly { code?: string }[] | undefined): boolean {
	return (
		diagnostics?.some(
			(diagnostic) =>
				diagnostic.code === "blocked" ||
				diagnostic.code === "tool_unavailable" ||
				diagnostic.code === "invalid_arguments",
		) === true
	);
}

type NativeGateRead = { through?: Durable.EntryId };

async function refusedNativeRound(
	host: StashDurableHost,
	results: readonly Durable.EntryId[],
	api: Durable.HookApi,
	context: Context,
): Promise<boolean> {
	if (results.length === 0) return false;
	for (const id of results) {
		const entry = await capacityRead(context, (bounded) => api.entry(host.durable.ToolResultEntry, id, bounded));
		if (!entry || !unexecuted(entry.data.diagnostics)) return false;
	}
	return true;
}

async function restoreNativeRefusals(
	state: GateState,
	host: StashDurableHost,
	api: Durable.HookApi,
	context: Context,
): Promise<void> {
	const blockedRounds = state.blockedRounds;
	state.blockedRounds = 0;
	if (blockedRounds === 0 || state.released) return;
	const live = await api.snapshot(host.durable.LiveDoc, api.conversationId, context);
	checkCapacityCancellation(context);
	if (live?.run && live.run.turns > 0) state.blockedRounds = blockedRounds;
}

function nativeMeasure(host: StashDurableHost, message: AssistantMessage): Measure {
	const window = providerContextWindow(message.provider, message.model, host.services.modelRuntime);
	const tokens = calculateContextTokens(message.usage);
	return window && Number.isFinite(tokens) && tokens > 0
		? { kind: "known", tokens, contextWindow: window, percent: (tokens / window) * 100 }
		: { kind: "unknown" };
}

function observeNativeGateBoundary(states: Map<string, GateState>, key: string, entry: Durable.EntryRecord): void {
	if (entry.kind !== "pi.compaction" && entry.kind !== "pi.reset") return;
	const current = states.get(key);
	if (current?.episode !== undefined && current.episode !== null && Number(current.episode) >= Number(entry.id)) return;
	gateState(states, key, String(entry.id));
}

/** Read only the unexamined interval, once per response, under one deadline. */
async function refreshNativeGate(
	states: Map<string, GateState>,
	read: NativeGateRead,
	measure: Measure,
	api: Durable.HookApi,
	parent: Context,
): Promise<void> {
	const key = String(api.conversationId);
	const complete = await capacityRead(parent, async (context) => {
		const tail = (await api.entries({ order: "descending" }, 1, undefined, context)).items[0];
		checkCapacityCancellation(context);
		if (!tail) return true;
		if (read.through === undefined) {
			read.through = tail.id;
			return true;
		}
		let cursor: Durable.Cursor | undefined;
		const minEntryId = (Number(read.through) + 1) as Durable.EntryId;
		for (let visited = 0; visited < 4096; visited += 16) {
			const page = await api.entries({ order: "ascending", minEntryId, maxEntryId: tail.id }, 16, cursor, context);
			checkCapacityCancellation(context);
			for (const entry of page.items) {
				observeNativeGateBoundary(states, key, entry);
				read.through = entry.id;
			}
			if (!page.next) return true;
			cursor = page.next;
		}
		return false;
	});
	const state = states.get(key);
	if (state) state.measure = complete ? measure : { kind: "unknown" };
}

function compactionLeadText(config: ReturnType<typeof capacityConfig>, threshold: number | undefined): string {
	const checkpoint = effectiveCheckpointPercent(config, threshold);
	return threshold !== undefined && checkpoint < config.checkpointPercent
		? `Pi automatic compaction starts at ${threshold.toFixed(1)}%; the effective checkpoint threshold is ${checkpoint.toFixed(1)}%.`
		: "";
}

const CAPACITY_READ_TIMEOUT_MS = 500;

function checkCapacityCancellation(context: Context): void {
	context.abortSignal?.throwIfAborted();
}

async function capacityRead<T>(parent: Context, read: (context: Context) => Promise<T>): Promise<T | undefined> {
	const child = withCancel(parent);
	const timer = setTimeout(
		() => child.cancel(new Error("Stash capacity read deadline reached")),
		CAPACITY_READ_TIMEOUT_MS,
	);
	try {
		return await awaitWithContext(read(child.context), child.context);
	} catch (error) {
		if (parent.abortSignal?.aborted) throw error;
		return undefined;
	} finally {
		clearTimeout(timer);
		child.cancel();
	}
}

// ─── Commands ───────────────────────────────────────────────────────────────

interface StashBinding {
	readonly storeDir: string;
	readonly gates: Map<string, GateState>;
	readonly budgetDoc: Durable.ConversationDocToken<{ budget: SessionBudget | null }>;
	readonly releaseObservers: WeakSet<Durable.Harness>;
	readonly bus: SettingsBus;
	readonly capacityDoc: Durable.ConversationDocToken<CapacityDocState>;
	readonly receiptDoc: Durable.ConversationDocToken<DistillReceiptState>;
	readonly launchDoc: Durable.ConversationDocFamilyToken<CapturedCreation, null>;
	createDistillTask(
		tx: Durable.Tx,
		conversationId: Durable.ConversationId,
		input: DistillInput,
	): Promise<Durable.TaskId>;
}

const bindings = new WeakMap<StashDurableHost, StashBinding>();

const STASH_DURABLE_USAGE = [
	"/stash — session-continuity handovers (Durable)",
	"",
	"Create:",
	"  /stash new <hint>           create an independent Durable handover; find it through stash_list",
	"",
	"Retrieve & manage:",
	"  /stash get <id> [note]      activate a handover and queue it as the next message",
	"  /stash complete <id> <out>  close an open or active stash with a concrete outcome",
	"  /stash release <id>         return an active stash to open",
	"  /stash reopen <id>          return a closed stash to open",
	"  /stash rotate <id>          archive a stale stash (recoverable)",
	"  /stash capacity [reset|release] inspect requests, reset notices, or lift the gate",
	"  /stash budget [<context-tokens> <cost-usd>|off] select or inspect notice budgets",
	"  /stash help                 show this usage",
	"",
	"  <id> may be a full stash id or a unique prefix.",
].join("\n");

function bindingOrThrow(host: StashDurableHost): StashBinding {
	const binding = bindings.get(host);
	if (!binding) throw new Error("The stash Durable extension is not installed for this host.");
	return binding;
}

async function runStashCommand(call: StashDurableCommandCall): Promise<string | { text: string; data: JsonValue }> {
	const binding = bindingOrThrow(call.host);
	const parts = call.args.trim().split(/\s+/).filter(Boolean);
	// The browser sends structured data with no verb; `new` carries its own structured distill input.
	if (call.data !== undefined && parts.length === 0) return browserAnswer(binding, call);
	const verb = parts[0];
	switch (verb) {
		case "new":
			return await startDistillCommand(binding, call, parts);
		case "get":
			return await pickupCommand(binding, call, parts);
		case "complete":
			return await completeCommand(binding, call.context, parts);
		case "release":
		case "reopen":
		case "rotate":
			return await lifecycleCommand(binding, call.context, verb, parts);
		case "capacity":
			return await capacityCommand(binding, call.conversation, call.context, call.host, call.harness, parts);
		case "budget": {
			const action = budgetAction(parts.slice(1));
			const id = call.conversation.id;
			const budget =
				action.kind === "status"
					? (await call.harness.snapshot(binding.budgetDoc, id, call.context))?.budget
					: await call.conversation.commit(async (tx) => {
							const value = action.kind === "set" ? action.budget : null;
							(await tx.doc(binding.budgetDoc, id)).budget = value;
							return value;
						}, call.context);
			if (!budget) return budgetStatus(undefined, "command");
			const observation = await capacityRead(call.context, async (context) => {
				const view = await call.conversation.context(context);
				checkCapacityCancellation(context);
				const cost = conversationCost(
					await call.harness.snapshot(call.host.durable.UsageDoc, call.conversation.id, context),
				);
				checkCapacityCancellation(context);
				return { estimate: estimateContext(view.messages, call.host.services.modelRuntime, undefined), cost };
			});
			const cost: BudgetCost = observation?.cost ?? {
				kind: "unavailable",
				reason: "the conversation usage counter is unavailable",
			};
			return [
				budgetStatus(budget, "command"),
				budgetNotice(
					budget,
					observation
						? { kind: "request_estimate", tokens: observation.estimate.estimatedTokens }
						: { kind: "unavailable" },
					cost,
				),
			].join("\n");
		}
		case "help":
		case undefined:
			return STASH_DURABLE_USAGE;
		default:
			throw new Error(`Unknown /stash action "${safeLine(verb ?? "")}". Use /stash help.`);
	}
}

const CREATION_DIAGNOSTIC_BYTES = 1024;

function creationDiagnostic(value: string, input: RedactionReport) {
	const scanned = redactSecretsWithReport(value);
	const redactions = mergeRedactionReports(input, scanned.report);
	let text = safe(scanned.text);
	if (Buffer.byteLength(text) > CREATION_DIAGNOSTIC_BYTES) {
		const marker = " [diagnostic truncated]";
		const limit = CREATION_DIAGNOSTIC_BYTES - Buffer.byteLength(marker);
		let bytes = 0;
		let end = 0;
		for (const char of text) {
			bytes += Buffer.byteLength(char);
			if (bytes > limit) break;
			end += char.length;
		}
		text = text.slice(0, end) + marker;
	}
	return { redactions, message: [text, redactionNotice(redactions)].filter(Boolean).join("\n") };
}

function creationError(error: unknown, input: RedactionReport, prefix = ""): Error {
	return new Error(
		creationDiagnostic(prefix + (error instanceof Error ? error.message : String(error)), input).message,
	);
}

function generationError(reason: string, detail?: JsonValue): Error {
	return new Error(typeof detail === "string" && detail ? `${reason}: ${detail}` : reason);
}

/** Capture on the caller; structured input admits work only in the independent root. */
async function startDistillCommand(
	binding: StashBinding,
	call: StashDurableCommandCall,
	parts: string[],
): Promise<string> {
	if (call.data !== undefined) {
		const input = readDistillInput(call.data);
		const taskId = await call.conversation
			.commit(async (tx) => {
				const receipt = await tx.doc(binding.receiptDoc, call.conversation.id);
				if (receipt.invocationId !== undefined) {
					if (receipt.invocationId !== call.invocationId)
						throw new Error("This stash worker already owns another invocation.");
					return receipt.taskId;
				}
				await call.host.durable.configure(tx, call.conversation.id, {
					extensions: [],
					tools: [],
					instructions: DISTILL_SYSTEM_PROMPT,
				});
				const id = await binding.createDistillTask(tx, call.conversation.id, input);
				receipt.invocationId = call.invocationId;
				receipt.taskId = id;
				return id;
			}, call.context)
			.catch((error: unknown) => {
				throw creationError(error, input.redactions);
			});
		return `Stash creation admitted as task ${taskId}.${input.redactions.count ? `\n${redactionNotice(input.redactions)}` : ""}`;
	}
	const hint = parts.slice(1).join(" ").trim();
	if (!hint) throw new Error("Usage: /stash new <hint>");
	if (typeof call.host.launchIndependent !== "function")
		throw new Error("Stash creation requires an independent Durable host provider.");
	const { input, execution } = await captureNativeCreation(binding, call, hint);
	try {
		await launchCreation(call.host.launchIndependent, input, call.invocationId, execution);
	} catch (error) {
		throw creationError(error, input.redactions);
	}
	return redactionNotice(input.redactions);
}

function retainedWriterExecution(value: JsonValue): WriterExecution {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid retained stash writer settings.");
	const { model, thinkingLevel: storedLevel } = value;
	const thinkingLevel = settings.fields.writerThinkingLevel.choices.find((level) => level === storedLevel);
	if (
		(model !== undefined && typeof model !== "string") ||
		(storedLevel !== undefined && thinkingLevel === undefined) ||
		(model === undefined && thinkingLevel === undefined)
	)
		throw new Error("Invalid retained stash writer settings.");
	return { ...(model === undefined ? {} : { model }), ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
}

function matchingCreation(saved: Durable.JsonObject, hintDigest: string) {
	const execution = saved.execution === undefined ? undefined : retainedWriterExecution(saved.execution);
	const input = readDistillInput(execution === undefined ? saved : saved.source);
	if (input.hintDigest !== hintDigest) throw new Error("This stash invocation already owns a different hint.");
	return { input, execution };
}

/** Command retries retain the first snapshot, including after an uncertain admission response. */
async function captureNativeCreation(binding: StashBinding, call: StashDurableCommandCall, hint: string) {
	const capturedHint = captureHint(hint);
	let redactions = capturedHint.redactions;
	try {
		const saved = await call.harness.snapshot(binding.launchDoc, call.conversation.id, call.invocationId, call.context);
		if (saved?.input) return matchingCreation(saved.input, capturedHint.hintDigest);
		const execution = readWriterExecution({ agentDir: call.host.agentDir });
		const source = prepareDistillSource({
			entries: [{ messages: (await call.conversation.context(call.context)).messages }],
		});
		redactions = mergeRedactionReports(source.redactions, capturedHint.redactions);
		const agent = await call.conversation.agent(call.context);
		const project = agent.cwd ?? call.host.cwd;
		const sessionId = sourceLocator(call.host, call.conversation.id);
		const storeDir = resolve(project, binding.storeDir);
		const branch = await captureBranch(project, call.context.abortSignal);
		const input = jsonDetails({
			...source,
			...capturedHint,
			redactions,
			project,
			sessionId,
			storeDir,
			...(branch ? { branch } : {}),
		});
		return await call.conversation.commit(async (tx) => {
			const doc = await tx.doc(binding.launchDoc, call.conversation.id, call.invocationId, null);
			// An older source reader must refuse an explicit capture rather than dispatch the workspace default.
			doc.input ??= execution === undefined ? input : { source: input, execution };
			return matchingCreation(doc.input, capturedHint.hintDigest);
		}, call.context);
	} catch (error) {
		throw creationError(error, redactions, "Could not capture stash input: ");
	}
}

async function pickupCommand(binding: StashBinding, call: StashDurableCommandCall, parts: string[]): Promise<string> {
	const id = parts[1];
	if (!id) throw new Error("Usage: /stash get <id> [note]");
	return pickupStash(binding, call, id, parts.slice(2).join(" ").trim() || undefined);
}

/** Activate one record and queue its handover as the bound conversation's next input; the invocation keys the submission. */
async function pickupStash(
	binding: StashBinding,
	call: StashDurableCommandCall,
	id: string,
	note: string | undefined,
): Promise<string> {
	const { conversation, context, invocationId } = call;
	const activated = await withStashTarget(binding.storeDir, id, context.abortSignal, (dir, targetId) =>
		transitionStash(dir, targetId, { action: "activate" }, undefined, context.abortSignal),
	);
	const agent = await conversation.agent(context);
	const message = buildPickupMessage(activated.id, activated.content, {
		currentCwd: agent.cwd,
		note,
		activatedAt: activated.changed ? undefined : activated.meta.activatedAt,
	});
	// The invocation identity is the durable submission key: a retry of this
	// invocation reuses its submission, while a second identical invocation
	// (a new id) is a new request.
	const submission = await conversation.submit(
		{ type: "input", content: message, whenBusy: "followUp", requestId: `stash-pickup:${invocationId}` },
		context,
	);
	return `Stash ${activated.id} is active and queued for pickup (submission ${submission.id}).`;
}

async function completeCommand(binding: StashBinding, context: Context, parts: string[]): Promise<string> {
	const id = parts[1];
	const outcome = parts.slice(2).join(" ");
	if (!id || !outcome) throw new Error("Usage: /stash complete <id> <concrete outcome>");
	return closeStash(binding, context, id, outcome);
}

async function closeStash(
	binding: StashBinding,
	context: Context,
	id: string,
	outcome: string,
	audience: "command" | "panel" = "command",
): Promise<string> {
	const transitioned = await withStashTarget(binding.storeDir, id, context.abortSignal, (dir, targetId) =>
		transitionStash(dir, targetId, { action: "close", outcome }, undefined, context.abortSignal),
	);
	const safety = transitioned.redactions.count ? `\n${redactionNotice(transitioned.redactions)}` : "";
	if (audience === "panel") return closeNotice(transitioned.id, transitioned.redactions) + safety;
	return `Closed stash ${transitioned.id}.\nOutcome: ${safeLine(transitioned.meta.outcome ?? outcome.trim())}${safety}`;
}

async function lifecycleCommand(
	binding: StashBinding,
	context: Context,
	verb: "release" | "reopen" | "rotate",
	parts: string[],
): Promise<string> {
	const id = parts[1];
	if (!id || parts.length !== 2) throw new Error(`Usage: /stash ${verb} <id>`);
	return changeStash(binding, context, verb, id);
}

async function changeStash(
	binding: StashBinding,
	context: Context,
	verb: "release" | "reopen" | "rotate",
	id: string,
): Promise<string> {
	if (verb === "rotate") {
		const rotated = await withStashTarget(binding.storeDir, id, context.abortSignal, (dir, targetId) =>
			rotateStash(dir, targetId, context.abortSignal),
		);
		return `Rotated stash ${rotated.id} to the stash archive.`;
	}
	const transitioned = await withStashTarget(binding.storeDir, id, context.abortSignal, (dir, targetId) =>
		transitionStash(dir, targetId, { action: verb }, undefined, context.abortSignal),
	);
	return verb === "release" ? `Released stash ${transitioned.id} back to open.` : `Reopened stash ${transitioned.id}.`;
}

/** The attached browser's requests: views and entries as data, effects as receipts; each effect is one deliberate control. */
async function browserAnswer(
	binding: StashBinding,
	call: StashDurableCommandCall,
): Promise<{ text: string; data: JsonValue }> {
	const request = readPanelRequest(call.data);
	const signal = call.context.abortSignal;
	const answer = await browserRequestAnswer(binding, call, request, signal);
	const text =
		"view" in answer
			? `${answer.view.entries.length}${answer.view.hasMore ? "+" : ""} ${answer.view.scope} stashes`
			: "entry" in answer
				? `stash ${answer.entry.meta.id}`
				: answer.text;
	return { text, data: JSON.parse(JSON.stringify(answer)) as JsonValue };
}

async function browserRequestAnswer(
	binding: StashBinding,
	call: StashDurableCommandCall,
	request: StashPanelRequest,
	signal: AbortSignal | undefined,
): Promise<StashPanelAnswer> {
	switch (request.op) {
		case "recent":
			return { op: "recent", view: await loadRecent(binding.storeDir, signal) };
		case "archive":
			return {
				op: "archive",
				view: await loadArchive(binding.storeDir, request.query, request.cursor, undefined, signal),
			};
		case "preview": {
			const located = await resolveStash(binding.storeDir, request.id, signal);
			if ("error" in located) throw readFailure(located);
			return {
				op: "preview",
				entry: await loadSelectedPreview(binding.storeDir, { meta: { id: located.id } } as StashEntry, signal),
			};
		}
		case "pickup":
			return { op: "pickup", id: request.id, text: await pickupStash(binding, call, request.id, request.note) };
		case "close":
			return {
				op: "close",
				id: request.id,
				text: await closeStash(binding, call.context, request.id, request.outcome, "panel"),
			};
		case "release":
		case "reopen":
		case "rotate":
			return { op: request.op, id: request.id, text: await changeStash(binding, call.context, request.op, request.id) };
	}
}

function observeReleaseBoundaries(binding: StashBinding, harness: Durable.Harness, host: StashDurableHost): void {
	if (binding.releaseObservers.has(harness)) return;
	const observation = harness.observeCommits({
		advance: (publication) => {
			for (const change of publication.changes) {
				if (change.type !== "entry" || (change.value.kind !== "pi.compaction" && change.value.kind !== "pi.reset"))
					continue;
				const key = String(change.value.conversationId);
				const current = binding.gates.get(key);
				if (current && (current.episode === null || Number(current.episode) < change.value.id)) {
					gateState(binding.gates, key, String(change.value.id));
				}
			}
		},
		end: () => {},
	});
	binding.releaseObservers.add(harness);
	host.onClose(() => observation.detach());
}

async function capacityCommand(
	binding: StashBinding,
	conversation: Durable.Conversation,
	context: Context,
	host: StashDurableHost,
	harness: Durable.Harness,
	parts: string[],
): Promise<string> {
	if (parts.length > 2 || (parts[1] !== undefined && parts[1] !== "reset" && parts[1] !== "release")) {
		throw new Error("Usage: /stash capacity [reset|release]");
	}
	let config: ReturnType<typeof capacityConfig>;
	try {
		config = capacityConfig(readSettings({ agentDir: host.agentDir }).values);
	} catch (error) {
		throw new Error(error instanceof Error ? error.message : String(error));
	}
	if (parts[1] === "release") {
		observeReleaseBoundaries(binding, harness, host);
		const released = await capacityRead(context, (bounded) =>
			conversation.commit(async (tx) => {
				const marker = await tx.latestHeadMarker(conversation.id);
				checkCapacityCancellation(bounded);
				gateState(binding.gates, String(conversation.id), marker ? String(marker.id) : null).released = true;
				return true;
			}, bounded),
		);
		if (!released) throw new Error("Stash capacity release could not read the current context boundary.");
		return "Stash stop and decision round released until the next compaction in this session. Reload restores them.";
	}
	if (parts[1] === "reset") {
		const episode = await conversation.commit(async (tx) => {
			const doc = await tx.doc(binding.capacityDoc, conversation.id);
			doc.episode += 1;
			return doc.episode;
		}, context);
		return [
			`Stash capacity episode reset to ${episode}.`,
			`Thresholds: checkpoint ${config.checkpointPercent}%; continuity decision ${config.decisionPercent}%.`,
			"Old notices in the context no longer latch; a new crossing can issue one request each.",
		].join("\n");
	}
	const view = await conversation.context(context);
	const agent = await conversation.agent(context);
	const episode = await conversation.commit(
		async (tx) => (await tx.doc(binding.capacityDoc, conversation.id)).episode,
		context,
	);
	const estimate = estimateContext(view.messages, host.services.modelRuntime, agent.model);
	const latches = scanCapacityNotices(view.messages, episode, String(conversation.id));
	const state = binding.gates.get(String(conversation.id)) ?? gateState(binding.gates, String(conversation.id), null);
	const model = agent.model && host.services.modelRuntime.getModel(agent.model.provider, agent.model.modelId);
	const threshold = piAutoThreshold(host.services.settingsManager.getCompactionSettings(model), model);
	return [
		gateStatus(state, config, continuityTools(binding.bus), threshold),
		`Stash capacity: ${config.enabled ? "enabled" : "disabled"}.`,
		`Thresholds: checkpoint ${config.checkpointPercent}%; continuity decision ${config.decisionPercent}%.`,
		config.enabled ? `${capacityObservation(estimate)}` : "Capacity observation is disabled by stash.capacity.",
		`Episode ${episode} notices in the active context: checkpoint ${latches.checkpoint}; decision ${latches.decision}.`,
		`Estimated text intake: ${formatCount(estimate.intakeTokens)} tokens; configured budget: ${config.intakeTokenBudget ?? "none"}.`,
		"Requests do not prove a checkpoint was saved. /stash capacity reset explicitly starts a new episode.",
	].join("\n");
}

// ─── Contribution ───────────────────────────────────────────────────────────

type ListToolParams = Static<typeof ListParams>;

async function searchListResult(
	storeDir: string,
	params: ListToolParams & { query: string },
	signal: AbortSignal | undefined,
) {
	const page = await searchStashes(storeDir, params, signal);
	const data = jsonDetails({ ...page });
	return {
		output: [{ type: "text" as const, text: searchListText(page) }],
		structuredOutput: data,
		details: data,
	};
}

async function recentListResultFor(storeDir: string, params: ListToolParams, signal?: AbortSignal) {
	const limit = params.limit ?? 10;
	const entries = await listStashes(storeDir, { limit, tag: params.tag, state: params.state }, signal);
	const result = recentListResult(entries, limit, emptyListText(params.tag, params.state), params.collection);
	return {
		output: result.content,
		structuredOutput: jsonDetails(result.structuredContent),
		details: jsonDetails(result.details ?? {}),
		...(result.isError === undefined ? {} : { isError: result.isError }),
	};
}

function listErrorResult(error: unknown, signal: AbortSignal | undefined) {
	if (signal?.aborted) throw error;
	const text = boundedOutput(error instanceof Error ? error.message : String(error)).text;
	return {
		output: [{ type: "text" as const, text }],
		structuredOutput: {
			kind: "error",
			error: Array.from(safe(text)).slice(0, 1024).join(""),
			coverage: { complete: false },
			nextCursor: null,
		},
		isError: true,
	};
}

/** Build the contribution the ordinary factory emits. */
export function stashDurableContribution(
	source: string,
	bus: SettingsBus,
	disposeFactorySettings: () => void,
): StashDurableContribution {
	return {
		name: "stash",
		source,
		display: { version: 1, entry: "./display.ts", export: "toolDisplay" },
		panel: { version: 1, entry: "./operator-panel.ts", export: "operatorPanel", command: "stash" },
		create(host) {
			disposeFactorySettings();
			const publicationOptions = {
				agentDir: host.agentDir,
			};
			const dispose = publishSettings(bus, publicationOptions);
			host.onClose(dispose);
			return createStashDurableExtension(host, bus);
		},
		commands: [
			{
				name: "stash",
				description:
					"Create, get, complete, release, reopen, rotate, or inspect stashed efforts; the attached browser sends structured requests",
				run: runStashCommand,
			},
		],
	};
}

async function writeMetadata(
	host: StashDurableHost,
	api: Durable.ToolExecutionApi<Durable.JsonObject>,
	context: Context,
) {
	const agent = await api.agent(context);
	return {
		project: api.env?.cwd ?? agent.cwd ?? host.cwd,
		branch: await gitBranch(api.env, context),
		sessionId: sourceLocator(host, api.conversationId),
	};
}

async function publicationPlan(
	host: StashDurableHost,
	storeDir: string,
	params: Static<typeof WriteParams>,
	api: Durable.ToolExecutionApi<Durable.JsonObject>,
	context: Context,
): Promise<StashPublication> {
	const plan = await api.memo<StashPublication>("stash.publication", context);
	const pending = await api.memo<{ createdAtMs: number }>("stash.write", context);
	if (plan) return plan;
	if (pending)
		throw new Error(
			`Unsupported pending timestamp-only publication (${pending.createdAtMs}). This resumed attempt made no new publication. The earlier outcome, original destination and artifact identity are unknown. Inspect the retained result and original destination/archive before creating a new write. Reuse an existing artifact when its identity is established. This refusal settles the task; switching source does not resume it.`,
		);
	const metadata = await writeMetadata(host, api, context);
	const destination = params.checkpoint
		? await checkpointDirectory(readSettings({ agentDir: host.agentDir }).values.checkpointDir, storeDir)
		: storeDir;
	return api.memo(
		"stash.publication",
		planStashPublication(destination, { ...params, ...metadata }, new Date(api.now()), params.checkpoint),
		context,
	);
}

/** Build the native Durable extension for one session host. */
function createStashDurableExtension(host: StashDurableHost, bus: SettingsBus): Durable.Extension {
	let capacityErrorReported = false;
	const readCapacityConfig = (report = false) => {
		const values = readSettings({ agentDir: host.agentDir }).values;
		try {
			return capacityConfig(values);
		} catch (error) {
			if (report && !capacityErrorReported) {
				capacityErrorReported = true;
				throw error;
			}
			return capacityConfig({ ...values, capacity: false });
		}
	};
	const gates = new Map<string, GateState>();
	const gateReads = new Map<string, NativeGateRead>();
	const currentGate = (api: Durable.HookApi) =>
		gates.get(String(api.conversationId)) ?? gateState(gates, String(api.conversationId), null);
	host.onClose(() => {
		gates.clear();
		gateReads.clear();
		bindings.delete(host);
	});
	const storeDir = resolveStoreDir(process.env, host.agentDir);

	const budgetDoc = host.durable.defineDoc<{ budget: SessionBudget | null }>({
		kind: "stash.budget",
		version: 1,
		checkpointWhen: () => true,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: () => ({ budget: null }),
	});
	const capacityDoc = host.durable.defineDoc<CapacityDocState>({
		kind: "stash.capacity",
		version: 1,
		checkpointWhen: () => false,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: () => ({ episode: 1 }),
	});
	// Compaction can change the active context without replacing the generation task.
	const capacityMemoBoundary = async (api: Durable.HookApi, context: Context) => {
		const doc = await api.snapshot(capacityDoc, api.conversationId, context);
		checkCapacityCancellation(context);
		const marker = await host.harness.commit((tx) => tx.latestHeadMarker(api.conversationId), context);
		checkCapacityCancellation(context);
		const episode = doc?.episode ?? 1;
		const name = `stash:capacity:${episode}:${marker?.id ?? 0}`;
		return { episode, name };
	};
	const launchDoc = host.durable.defineDocFamily<CapturedCreation, null>({
		kind: "stash.launch",
		version: 1,
		checkpointWhen: () => false,
		family: true,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: () => ({}),
	});
	const receiptDoc = host.durable.defineDoc<DistillReceiptState>({
		kind: "stash.distill",
		version: 2,
		checkpointWhen: () => false,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: () => ({}),
	});

	const writeTool = host.durable.defineTool<typeof WriteParams, Durable.JsonObject>({
		name: "stash_write",
		description: STASH_WRITE_DESCRIPTION,
		parameters: WriteParams,
		replay: "safe",
		execute: async (params, api, context) => {
			try {
				const plan = await publicationPlan(host, storeDir, params, api, context);
				const { record, path, redactions, archived } = await writeReplayableStash(plan);
				if (plan.checkpoint) {
					const id = collectionId(record.id, "checkpoints");
					return {
						output: [
							{
								type: "text" as const,
								text: `Saved working checkpoint "${safeLine(record.title)}" as ${id}.${redactions.count ? `\n${redactionNotice(redactions)}` : ""}`,
							},
						],
						details: { id, path, checkpoint: true, redactions },
					};
				}
				const text = [
					`Stashed "${safeLine(record.title)}" as ${record.id}`,
					...(archived
						? [safeLine(path), "", "The original artifact is archived; its current body and state are preserved."]
						: ["Resume in a new session:", `  ${resumeCommand(record.id)}`]),
					...(redactions.count ? [redactionNotice(redactions)] : []),
				].join("\n");
				return {
					output: [{ type: "text" as const, text }],
					details: jsonDetails({ id: record.id, path, state: record.state, archived, redactions }),
				};
			} catch (error) {
				throw new Error(`stash_write failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		},
	});

	const previewTool = host.durable.defineTool<typeof WriteParams, Durable.JsonObject>({
		name: "stash_preview",
		description: STASH_PREVIEW_DESCRIPTION,
		parameters: PreviewParams,
		structuredOutputSchema: PreviewOutputSchema,
		replay: "safe",
		execute: async (params, api, context) => {
			const metadata = await writeMetadata(host, api, context);
			context.abortSignal?.throwIfAborted();
			const result = previewResult({ ...params, ...metadata });
			return {
				output: result.content,
				details: jsonDetails(result.details),
				structuredOutput: result.structuredContent,
			};
		},
	});

	const listTool = host.durable.defineTool<typeof ListParams, Durable.JsonObject>({
		name: "stash_list",
		description: STASH_LIST_DESCRIPTION,
		parameters: ListParams,
		structuredOutputSchema: ListOutputSchema,
		replay: "safe",
		execute: async (params, _api, context) => {
			try {
				collectionFilter(params.collection, params.state);
				const directory = await collectionDirectory(host.agentDir, params.collection, storeDir);
				const query = params.query;
				if (query !== undefined) return await searchListResult(directory, { ...params, query }, context.abortSignal);
				if (params.cursor !== undefined)
					throw new Error("cursor requires query; repeat the original query and filters");
				return await recentListResultFor(directory, params, context.abortSignal);
			} catch (error) {
				return listErrorResult(error, context.abortSignal);
			}
		},
	});

	const readTool = host.durable.defineTool<typeof ReadParams, Durable.JsonObject>({
		name: "stash_read",
		description: STASH_READ_DESCRIPTION,
		parameters: ReadParams,
		replay: "safe",
		execute: async (params, _api, context) => {
			const id = artifactId(params.id, params.collection);
			const directory = await collectionDirectory(host.agentDir, params.collection, storeDir);
			const result = await readStash(directory, id, context.abortSignal);
			if ("error" in result) throw readFailure(result);
			const read = readStashResult(result, params.collection);
			return { output: read.content, details: jsonDetails(read.details) };
		},
	});

	const editTool = host.durable.defineTool<typeof EditParams, Durable.JsonObject>({
		name: "stash_edit",
		description: STASH_EDIT_DESCRIPTION,
		parameters: EditParams,
		replay: "unsafe",
		executionMode: "sequential" as const,
		execute: async (params, _api, context) => {
			const result = await withStashTarget(storeDir, params.id, context.abortSignal, (dir, targetId) =>
				editStash(dir, targetId, params, context.abortSignal),
			);
			return {
				output: [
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
				details: jsonDetails({
					id: result.id,
					path: result.path,
					state: result.meta.state,
					digest: result.digest,
					changed: result.changed,
					redactions: result.redactions,
				}),
			};
		},
	});

	const completeTool = host.durable.defineTool<typeof CompleteParams, Durable.JsonObject>({
		name: "stash_complete",
		description: STASH_COMPLETE_DESCRIPTION,
		parameters: CompleteParams,
		replay: "unsafe",
		executionMode: "sequential" as const,
		execute: async (params, _api, context) => {
			const transitioned = await withStashTarget(storeDir, params.id, context.abortSignal, (dir, targetId) =>
				transitionStash(dir, targetId, { action: "close", outcome: params.outcome }, undefined, context.abortSignal),
			);
			return {
				output: [
					{
						type: "text" as const,
						text: `Closed stash ${transitioned.id}.\nOutcome: ${safeLine(transitioned.meta.outcome ?? params.outcome.trim())}${transitioned.redactions.count ? `\n${redactionNotice(transitioned.redactions)}` : ""}`,
					},
				],
				details: jsonDetails({
					id: transitioned.id,
					path: transitioned.path,
					state: transitioned.meta.state,
					closedAt: transitioned.meta.closedAt,
					outcome: transitioned.meta.outcome,
					redactions: transitioned.redactions,
				}),
			};
		},
	});

	const rotateTool = host.durable.defineTool<typeof RotateParams, Durable.JsonObject>({
		name: "stash_rotate",
		description: STASH_ROTATE_DESCRIPTION,
		parameters: RotateParams,
		replay: "unsafe",
		executionMode: "sequential" as const,
		execute: async (params, _api, context) => {
			const rotated = await withStashTarget(storeDir, params.id, context.abortSignal, (dir, targetId) =>
				rotateStash(dir, targetId, context.abortSignal),
			);
			return {
				output: [{ type: "text" as const, text: `Rotated stash ${rotated.id} to the stash archive.` }],
				details: jsonDetails({ id: rotated.id, state: rotated.state, archivePath: rotated.archivePath }),
			};
		},
	});

	async function distillAnswer(
		runtime: Durable.TaskRuntime<DistillInput, DistillTaskState, DistillReceipt, object>,
		context: Context,
		content: string,
		attempt: number,
	): Promise<string> {
		const conversation = await runtime.conversation(runtime.conversationId, context);
		if (!conversation) throw new Error("The stash worker conversation is unavailable.");
		const submission = await conversation.submit(
			{ type: "input", content, requestId: `stash:${runtime.taskId}:${attempt}` },
			context,
		);
		const settled = await submission.wait(context);
		if (settled.status === "unanswered")
			throw generationError(`Native stash generation ended without an answer (${settled.reason})`, settled.detail);
		if (settled.type !== "input" || settled.answer === undefined)
			throw new Error("Native stash generation ended without an answer.");
		const entry = await runtime.entry(host.durable.AssistantEntry, settled.answer, context);
		const response = entry?.model?.find((message) => message.role === "assistant");
		if (!response) throw new Error("The native stash answer has no assistant message.");
		if (response.stopReason !== "stop")
			throw generationError(
				`Native stash generation ended with stop reason ${response.stopReason}`,
				response.errorMessage,
			);
		return response.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("");
	}

	const distillTask = host.durable.defineTask<DistillInput, DistillTaskState, DistillReceipt>({
		name: "stash.distill",
		version: 2,
		initial: () => ({ phase: "generate", attempt: 0 }),
		phases: {
			generate: async (task, runtime, context) => {
				try {
					const attempt = task.state.checkpoint.attempt;
					const content =
						attempt === 0
							? buildDistillPrompt(task.input.hint, task.input.transcript, task.input.artifacts)
							: "FORMAT CORRECTION: Retry the same handover using the required JSON fields and no surrounding prose, or SKIP_STASH. Escape newlines and quotes inside JSON strings.";
					const parsed = parseDistillPayload(await distillAnswer(runtime, context, content, attempt));
					switch (parsed.kind) {
						case "skip":
							await finishDistill(task, runtime, context, {
								status: "skipped",
								message: "No content to preserve.",
								redactions: task.input.redactions,
							});
							return;
						case "invalid":
							if (attempt === 0) {
								await runtime.commit(
									() => ({ status: "running", checkpoint: { phase: "generate", attempt: 1 } }),
									context,
								);
							} else {
								await finishDistill(task, runtime, context, {
									status: "invalid",
									message: parsed.error,
									redactions: task.input.redactions,
								});
							}
							return;
						case "payload": {
							const scanned = redactPayloadWithReport({
								...parsed.payload,
								project: task.input.project,
								branch: task.input.branch,
								sessionId: task.input.sessionId,
							});
							const redactions = mergeRedactionReports(task.input.redactions, scanned.report);
							const notice = redactionNotice(redactions);
							const plan = planStashPublication(
								task.input.storeDir,
								{
									...scanned.payload,
									summary: `${scanned.payload.summary}${notice ? `\n\n## Redaction notice\n\n${notice}` : ""}`,
								},
								new Date(runtime.now()),
								false,
								task.input.handoverLink,
							);
							await runtime.commit(
								() => ({
									status: "running",
									checkpoint: {
										phase: "write",
										plan,
										payload: scanned.payload,
										redactions,
										createdAtMs: plan.createdAtMs,
									},
								}),
								context,
							);
						}
					}
				} catch (error) {
					if (runtime.signal.aborted) throw error;
					await finishDistill(task, runtime, context, {
						status: "failed",
						message: error instanceof Error ? error.message : String(error),
						redactions: task.input.redactions,
					});
				}
			},
			write: async (task, runtime, context) => {
				const state = task.state.checkpoint;
				const redactions = state.redactions;
				try {
					if (!state.plan)
						throw new Error(
							`Unsupported pending distillation publication at ${task.input.storeDir} (${state.createdAtMs}). This resumed attempt made no new publication. The earlier outcome and artifact identity are unknown. Inspect the retained result, captured destination ${task.input.storeDir} and its .trash archive before creating a new write. Reuse an existing artifact when its identity is established. This refusal settles the task; switching source does not resume it.`,
						);
					const { record, path, redactions: published } = await writeReplayableStash(state.plan);
					await finishDistill(task, runtime, context, {
						status: "completed",
						id: record.id,
						path,
						title: record.title,
						redactions: mergeRedactionReports(redactions, published),
					});
				} catch (error) {
					if (runtime.signal.aborted) throw error;
					await finishDistill(task, runtime, context, {
						status: "failed",
						message: `Stash publication failed: ${error instanceof Error ? error.message : String(error)}`,
						redactions,
					});
				}
			},
		},
		abort: async (task, runtime, context) => {
			const checkpoint = task.state.checkpoint;
			await finishDistill(task, runtime, context, {
				status: "aborted",
				redactions: checkpoint.phase === "write" ? checkpoint.redactions : task.input.redactions,
			});
		},
	});

	async function finishDistill(
		task: { readonly input: DistillInput },
		runtime: Durable.TaskRuntime<DistillInput, DistillTaskState, DistillReceipt, object>,
		context: Context,
		receipt: DistillReceipt,
	): Promise<void> {
		const { message, redactions } = creationDiagnostic(receipt.message ?? "", receipt.redactions);
		receipt = { ...receipt, redactions, ...(message ? { message } : {}) };
		await runtime.commit(async (tx) => {
			const admitted = await tx.doc(receiptDoc, runtime.conversationId);
			admitted.last = receipt;
			await tx.appendEntry(runtime.conversationId, { kind: "stash.creation", data: jsonDetails(receipt) });
			// The calling session shows this copy. A failed copy leaves the entry above as the only record.
			if (admitted.invocationId !== undefined)
				await leaveReceipt(task.input.storeDir, admitted.invocationId, receipt).catch((error: unknown) =>
					runtime.report(error),
				);
			return {
				status: "terminal",
				outcome:
					receipt.status === "aborted"
						? { status: "aborted" }
						: receipt.status === "failed"
							? { status: "failed", error: { message: receipt.message ?? "Stash creation failed." } }
							: { status: "completed", result: receipt },
			};
		}, context);
	}

	bindings.set(host, {
		storeDir,
		gates,
		budgetDoc,
		releaseObservers: new WeakSet(),
		bus,
		capacityDoc,
		receiptDoc,
		launchDoc,
		createDistillTask: (tx, conversationId, input) =>
			tx.createTask(distillTask, input, { ownership: { kind: "conversation" }, conversationId, background: true }),
	});

	return host.durable.defineExtension({
		name: "stash",
		sections: [host.durable.section("stash", () => STASH_WRITE_GUIDANCE)],
		tools: [writeTool, previewTool, listTool, readTool, editTool, completeTool, rotateTool],
		hooks: [
			host.durable.hook(host.durable.ToolTask, {
				beforeTool: async (call, api) => {
					const config = readCapacityConfig();
					if (!config.enabled) return undefined;
					const state = currentGate(api);
					const decision = gate({
						measure: state.measure ?? { kind: "unknown" },
						toolName: call.name,
						args: call.arguments,
						config,
						declared: continuityTools(bus),
						released: state.released,
						decisionRoundOpen: !state.decisionRoundUsed,
						blockedRounds: state.blockedRounds,
					});
					if (decision.kind === "block") {
						if (band(state.measure ?? { kind: "unknown" }, config) === "decision") state.decisionRoundOpen = true;
						return { block: decision.reason };
					}
					return undefined;
				},
				afterTool: async (_call, result, api) => {
					const config = readCapacityConfig();
					if (!config.enabled) return undefined;
					const state = currentGate(api);
					if (
						result.diagnostics?.some((diagnostic) => diagnostic.code === "aborted" || diagnostic.code === "abandoned")
					)
						state.blockedRounds = 0;
					if (
						config.enabled &&
						!state.released &&
						band(state.measure ?? { kind: "unknown" }, config) === "stop" &&
						state.blockedRounds >= 2 &&
						unexecuted(result.diagnostics)
					) {
						return { ...result, control: { ...result.control, terminate: true } };
					}
					return undefined;
				},
			}),
			host.durable.hook(host.durable.GenerationTask, {
				afterTools: async (_assistant, results, api, context) => {
					const config = readCapacityConfig();
					if (!config.enabled) return undefined;
					const state = currentGate(api);
					const currentBand = band(state.measure ?? { kind: "unknown" }, config);
					const countResults = currentBand === "stop" || state.decisionRoundOpen;
					state.decisionRoundOpen = false;
					if (currentBand === "decision") state.decisionRoundUsed = true;
					if (state.released || !countResults) {
						state.blockedRounds = 0;
						return undefined;
					}
					state.blockedRounds = (await refusedNativeRound(host, results, api, context)) ? state.blockedRounds + 1 : 0;
					return undefined;
				},

				afterResponse: async (message, api, context) => {
					const config = readCapacityConfig();
					if (!config.enabled) return;
					const key = String(api.conversationId);
					const state = currentGate(api);
					const measure = nativeMeasure(host, message);
					state.measure = measure;
					if (band(measure, config) === "normal") return;
					const read = gateReads.get(key) ?? {};
					gateReads.set(key, read);
					await refreshNativeGate(gates, read, measure, api, context);
				},
				beforeRequest: async (request, api, parent) => {
					// Configuration errors reach Pi's hook reporter; only usage reads fail open.
					const config = readCapacityConfig(true);
					if (!config.enabled) return undefined;
					return capacityRead(parent, async (context) => {
						const state = currentGate(api);
						state.decisionRoundOpen = false;
						await restoreNativeRefusals(state, host, api, context);
						const conversation = String(api.conversationId);
						const { episode, name } = await capacityMemoBoundary(api, context);
						const pending = await api.memo<string>(name, context);
						checkCapacityCancellation(context);
						if (pending !== undefined) return undefined;
						const latches = scanCapacityNotices(request.messages, episode, conversation);
						const agent = await api.snapshot(host.durable.AgentDoc, api.conversationId, context);
						checkCapacityCancellation(context);
						const estimate = estimateContext(request.messages, host.services.modelRuntime, agent?.model);
						const model =
							agent?.model && host.services.modelRuntime.getModel(agent.model.provider, agent.model.modelId);
						const threshold = piAutoThreshold(host.services.settingsManager.getCompactionSettings(model), model);
						const crossing = capacityRequest(estimate, latches, {
							...config,
							checkpointPercent: effectiveCheckpointPercent(config, threshold),
						});
						if (!crossing.checkpoint && !crossing.decision) return undefined;
						await api.memo(
							name,
							[
								capacityNoticeText(estimate, crossing, episode, conversation, config.stopPercent),
								compactionLeadText(config, threshold),
							]
								.filter(Boolean)
								.join("\n"),
							context,
						);
						return undefined;
					});
				},
				onYield: async (_answer: AssistantMessage, api, parent) =>
					capacityRead(parent, async (context) => {
						if (!readCapacityConfig().enabled) return undefined;
						const { name } = await capacityMemoBoundary(api, context);
						const pending = await api.memo<string>(name, context);
						checkCapacityCancellation(context);
						if (pending === undefined) return undefined;
						return { kind: "continue" as const, continue: pending };
					}),
			}),
		],
		tasks: [distillTask],
	});
}
