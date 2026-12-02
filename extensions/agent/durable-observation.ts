/**
 * agent/durable-observation: bounded read projections and cold snapshots over a
 * Pi Durable storage.
 *
 * The projections read public Harness and Storage surfaces: conversation entries,
 * documents, submissions, and task inspections. Entry serialization omits
 * provider signatures, image payloads, and redacted thinking with markers and
 * counts, and exposes offsets and cursors for continuation. Nothing here decodes
 * private SQL.
 *
 * `DurableObservation.open()` captures database/WAL bytes through read-only
 * filesystem handles and opens only the private copy, so a live writer keeps sole
 * ownership of the source. A Session prepares delivery documents on the copy;
 * the final read-only Harness preserves committed tasks without recovery.
 */
import { createHash } from "node:crypto";
import { storageStatusCoverage, storageStatusScanInput } from "./storage-status.ts";
import { AGENT_INPUT_KIND, isInputKind } from "./input-entry.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Message, Models, Usage } from "@earendil-works/pi-ai";
import {
	evidenceEntries,
	trimEvidenceEntries,
	type EvidenceEntries,
	type ModelEvidenceCollector,
} from "./model-evidence.ts";
import {
	createSession,
	AssistantEntry,
	Harness,
	InboxDoc,
	LiveDoc,
	UsageDoc,
	type Conversation,
	type ConversationId,
	type ConversationRecord,
	type ConversationView,
	type Cursor,
	type EntryId,
	type EntryRecord,
	type HarnessOptions,
	type HarnessInspection,
	type LiveState,
	type RunFailure,
	type Storage,
	type SubmissionId,
	type SubmissionRecord,
	type TaskInspection,
	type UsageState,
} from "@earendil-works/pi-durable";
import { openSettledStorage } from "./settled-storage.ts";
import { captureSnapshot } from "./snapshot-capture.ts";
import type {
	AgentConversationEntry,
	AgentConversationSnapshot,
	AgentConversationState,
	AgentConversationSummary,
	DashboardAutoRetry,
	DashboardCompactionFailure,
	DashboardHealth,
} from "./dashboard-types.ts";
import {
	AgentMetaDoc,
	assistantTextOf,
	settleDeliveries,
	type AgentDeliveryState,
	type DeliveryReceipt,
} from "./durable-controls.ts";
import {
	snapshotDeliveryState,
	deliveryState,
	DeliveryStoreDoc,
	latestReceipt,
	migrateDeliveryStore,
	pendingDeliveryPage,
	retainedReceipt,
	receiptReferencePage,
	snapshotReceipt,
} from "./delivery-store.ts";
import type { AnswerContinuation, ReceiptGroup } from "./observation-schema.ts";
import type { ReceiptReferencePage } from "./result-schema.ts";
import { QUIET_INPUT_ENTRY_KIND, stoppedResultStatus } from "./conversation-stop.ts";
import { timerStatusRows } from "./durable-timers.ts";
import { readUnplacedSummary } from "./unplaced-inputs.ts";
import {
	openWorkItems,
	openWorkStatus,
	requestWork,
	type FinalReportFact,
	type FinalReportRead,
	type OpenWorkView,
	type RequestWork,
} from "./open-work.ts";
import { snapshotProviderBlock, snapshotInputProviderBlock, snapshotInputRecovery } from "./provider-block.ts";
import { modelFailureText, PROVIDER_BLOCK_ERROR, type ProviderBlockFact } from "./provider-block-facts.ts";
import type { CommunicationView } from "./communication.ts";
import { captureCommunicationReader, type CapturedCommunicationReader } from "./communication-observation.ts";
import { threadNoticeSummary } from "./thread-notice-display.ts";
import { TASK_SENDER_ENTRY_KIND } from "./task-senders.ts";
import { TASK_HOOK_REPORT_KIND } from "./task-hook-reports.ts";

/** Byte/unit bounds used by every projection in this module. */
export const ENTRY_PREVIEW_UNITS = 1200;
export const ENTRY_PAGE_UNITS = 12000;
/** Answer and final report pages also fit the byte limit for the complete serialized result. */
export const RESULT_PAGE_UNITS = 32_768;
export const RESULT_PAGE_BYTES = 64 * 1024;
export const HISTORY_LIMIT_DEFAULT = 12;
export const HISTORY_LIMIT_MAX = 50;
export const SEARCH_MATCH_LIMIT_DEFAULT = 10;
export const SEARCH_MATCH_LIMIT_MAX = 20;
export const SEARCH_SCAN_LIMIT_DEFAULT = 128;
export const ACTIVITY_TURN_LIMIT_DEFAULT = 4;
export const ACTIVITY_TURN_LIMIT_MAX = 12;
/** Entry and byte bounds for one activity scan page set. */
export const ACTIVITY_SCAN_ENTRIES = 200;
export const ACTIVITY_SCAN_BYTES = 64 * 1024;
/** Whole serialized activity digest bound, metadata and coverage included. */
export const ACTIVITY_DIGEST_BYTES = 8_000;
/** Selection margin covering the finalized coverage.bytes digits and flags. */
const ACTIVITY_DIGEST_SELECT_BYTES = ACTIVITY_DIGEST_BYTES - 64;
/** Running-tool row cap applied only when the full metadata does not fit. */
const ACTIVITY_METADATA_TOOL_LIMIT = 16;

export interface EntryOmissions {
	readonly providerSignatures: number;
	readonly imagePayloads: number;
	readonly redactedThinking: number;
}

export type DurableEntrySource = "user" | "assistant" | "toolResult" | "summary" | "custom";

export interface DurableEntryRow {
	readonly communication?: CommunicationView;
	readonly id: EntryId;
	readonly format?: "compact";
	readonly kind: string;
	readonly source: DurableEntrySource;
	readonly role?: string;
	readonly preview?: { readonly text: string; readonly truncated: boolean };
	readonly text: string;
	readonly truncated: boolean;
	readonly nextOffset: number | null;
	readonly omissions?: EntryOmissions;
	readonly toolCalls?: readonly {
		readonly callId?: string;
		readonly name: string;
		readonly arguments: string;
		readonly truncated: boolean;
	}[];
	readonly toolResults?: readonly {
		readonly callId?: string;
		readonly name: string;
		readonly text: string;
		readonly isError: boolean;
		readonly truncated: boolean;
		readonly durationMs?: number;
	}[];
	readonly omittedParts?: number;
}

export interface DurableInspectParams {
	readonly view?: "activity" | "history" | "branch" | "search" | "exact" | "result";
	readonly conversationId?: ConversationId;
	readonly limit?: number;
	readonly cursor?: Cursor;
	readonly entryId?: EntryId;
	readonly fromId?: EntryId;
	readonly offset?: number;
	readonly query?: string;
	readonly source?: DurableEntrySource;
	readonly submissionId?: SubmissionId;
	readonly requestId?: string;
	readonly operationId?: string;
	readonly receiptCursor?: string;
	/** Result view only: page the retained final report of the selected input's request instead of its answer. */
	readonly finalReport?: boolean;
}

/** Entry kinds a conversation surface never displays. They are not part of the visible transcript. */
const HIDDEN_TRANSCRIPT_KINDS: ReadonlySet<string> = new Set([
	"pi.system",
	"agent.communication",
	TASK_SENDER_ENTRY_KIND,
]);

/** True for an entry kind the transcript surface hides; hidden entries never consume transcript bounds. */
export function isHiddenTranscriptKind(kind: string): boolean {
	return HIDDEN_TRANSCRIPT_KINDS.has(kind);
}

export interface ConversationSummary {
	readonly conversationId: ConversationId;
	readonly identity: string;
	readonly name?: string;
	readonly owner?: string;
	/** First input text, so a manager query can match it without reading entries. */
	readonly firstMessage?: string;
	readonly busy: boolean;
	readonly forkSource?: { readonly conversationId: ConversationId; readonly at: EntryId };
	readonly ownerTaskId?: number;
}

/** Author role of one retained entry's text, when it has one. */
export type DurableTextRole = "user" | "assistant" | "toolResult" | "system";

export interface ConversationStatus extends ConversationSummary {
	/** Declared background work: `work` state, apart from the native input status. */
	readonly openWork?: OpenWorkView[];
	readonly providerBlock?: ProviderBlockFact;
	readonly cwd?: string;
	readonly lastText: string | null;
	/** Author role of `lastText`, so a card can label the retained tail accurately. */
	readonly lastTextRole?: DurableTextRole;
	readonly live: unknown;
	readonly inbox: unknown;
	/** Admitted inputs still queued in the inbox, and the age in milliseconds of the oldest one. */
	readonly unplaced?: number;
	readonly oldest?: number;
	/** Declared work that owes a final report, and the age in milliseconds of its oldest declaration. */
	readonly openWorkCount?: number;
	readonly openWorkOldest?: number;
	/** Clock time in epoch milliseconds at which `oldest` and `openWorkOldest` were measured. */
	readonly ageObservedAt?: number;
	readonly usage?: UsageState;
	readonly agent: {
		readonly model?: { readonly provider: string; readonly modelId: string };
		readonly thinkingLevel: string;
		readonly extensions: readonly string[];
		readonly tools: readonly string[];
		readonly cwd?: string;
		readonly instructions?: string;
	};
	readonly tasks: readonly {
		readonly id: number;
		readonly kind: string;
		readonly status: TaskInspection["state"]["kind"];
		readonly background: boolean;
		readonly owner?: number;
		readonly abortRequested: boolean;
		/** Native wall-clock task lifecycle timestamps, not execution durations. */
		readonly startedAt?: number;
		readonly endedAt?: number;
	}[];
	readonly submissions: readonly {
		readonly id: number;
		readonly type: SubmissionRecord["type"];
		readonly status: SubmissionRecord["status"];
		readonly requestId?: string;
		readonly entryId?: number;
		readonly answerEntryId?: number;
		readonly reason?: string;
	}[];
	/** Bounded pending scheduled inputs for this conversation, nearest deadline first. */
	readonly timers?: readonly {
		readonly id: number;
		readonly target: string;
		readonly deadline: number;
		readonly mode: "followUp" | "steer";
		readonly status: "pending" | "unsettled";
		readonly overdue: boolean;
	}[];
}

const SIGNATURE_MARKER = "[omitted: provider signature]";
const IMAGE_MARKER = "[omitted: image data]";
const REDACTED_MARKER = "[omitted: redacted thinking]";

/** External identity of one conversation in one storage. */
export function durableIdentity(storageId: string, conversationId: ConversationId | undefined): string {
	return conversationId === undefined ? storageId : `${storageId}:${conversationId}`;
}

/** Readable source category of one entry kind. */
export function entrySource(kind: string): DurableEntrySource {
	switch (kind) {
		case AGENT_INPUT_KIND:
		case "pi.user":
			return "user";
		case "pi.assistant":
			return "assistant";
		case "pi.tool-result":
			return "toolResult";
		case "pi.compaction":
			return "summary";
		default:
			return "custom";
	}
}

type OmissionCounts = { providerSignatures: number; imagePayloads: number; redactedThinking: number };

function redactPart(part: unknown, omissions: OmissionCounts): unknown {
	if (part === null || typeof part !== "object") return part;
	const candidate = part as Record<string, unknown>;
	switch (candidate.type) {
		case "text": {
			if (typeof candidate.textSignature !== "string") return part;
			omissions.providerSignatures++;
			return { ...candidate, textSignature: SIGNATURE_MARKER };
		}
		case "toolCall": {
			if (typeof candidate.thoughtSignature !== "string") return part;
			omissions.providerSignatures++;
			return { ...candidate, thoughtSignature: SIGNATURE_MARKER };
		}
		case "thinking": {
			let copy: Record<string, unknown> | undefined;
			if (typeof candidate.thinkingSignature === "string") {
				omissions.providerSignatures++;
				copy = { ...candidate, thinkingSignature: SIGNATURE_MARKER };
			}
			if (candidate.redacted === true) {
				omissions.redactedThinking++;
				copy = { ...(copy ?? candidate), thinking: REDACTED_MARKER };
			}
			return copy ?? part;
		}
		case "image": {
			omissions.imagePayloads++;
			return { ...candidate, data: IMAGE_MARKER };
		}
		default:
			return part;
	}
}

function redactContent(content: unknown, omissions: OmissionCounts): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((part) => redactPart(part, omissions));
}

function routeGuidance(message: Message): string | undefined {
	return message.role === "system" ? (message.sections?.["agent-request-context"] ?? undefined) : undefined;
}

function redactRouteSection(message: Message): Message {
	if (message.role !== "system") return message;
	const text = message.sections?.["agent-request-context"];
	const tag = text?.match(/host route tag is ([a-f0-9]{16})\./u)?.[1];
	if (!tag) return message;
	const redacted = text.replaceAll(tag, "[withheld route tag]");
	return { ...message, sections: { ...message.sections, "agent-request-context": redacted } };
}

function projectMessages(
	model: readonly Message[] | undefined,
	omissions: EntryOmissions,
): readonly Message[] | undefined {
	if (model === undefined) return undefined;
	return model.map((message) => {
		const safe = redactRouteSection(message);
		const content = (safe as { readonly content?: unknown }).content;
		const projected = redactContent(content, omissions);
		return projected === content ? safe : ({ ...safe, content: projected } as Message);
	});
}

/** Redacted JSON serialization of one entry, with omission counts when any apply. */
export function projectEntry(entry: EntryRecord): {
	readonly value: Record<string, unknown>;
	readonly text: string;
	readonly omissions?: EntryOmissions;
} {
	const omissions: EntryOmissions = { providerSignatures: 0, imagePayloads: 0, redactedThinking: 0 };
	const model = projectMessages(entry.model, omissions);
	const value: Record<string, unknown> = model === entry.model ? { ...entry } : { ...entry, model };
	const any = omissions.providerSignatures + omissions.imagePayloads + omissions.redactedThinking > 0;
	return { value, text: JSON.stringify(value), ...(any ? { omissions } : {}) };
}

function searchablePart(part: unknown): string | undefined {
	if (part === null || typeof part !== "object") return undefined;
	const candidate = part as Record<string, unknown>;
	if (candidate.type === "text" && typeof candidate.text === "string") return candidate.text;
	if (candidate.type === "thinking" && candidate.redacted !== true && typeof candidate.thinking === "string")
		return candidate.thinking;
	if (candidate.type === "toolCall" && typeof candidate.name === "string") return candidate.name;
	return undefined;
}

function searchableMessage(message: Message): string[] {
	const parts: string[] = [];
	const content = (message as { readonly content?: unknown }).content;
	if (typeof content === "string") parts.push(content);
	else if (Array.isArray(content)) {
		for (const part of content) {
			const text = searchablePart(part);
			if (text !== undefined) parts.push(text);
		}
	}
	if (message.role === "toolResult" && typeof message.toolName === "string") parts.push(message.toolName);
	return parts;
}

/** Literal searchable text: message text, visible thinking, tool names, and kind. Signatures and images stay out. */
export function searchableText(entry: EntryRecord): string {
	const parts: string[] = [entry.kind];
	for (const message of entry.model ?? []) {
		const safe = redactRouteSection(message);
		parts.push(...searchableMessage(safe));
		const guidance = routeGuidance(safe);
		if (guidance) parts.push(guidance);
	}
	return parts.join("\n");
}

/** UTF-16 fragment that keeps surrogate pairs intact and returns the continuation offset. */
export function fragment(
	text: string,
	offset: number,
	maxUnits: number,
): { readonly text: string; readonly start: number; readonly nextOffset: number | null; readonly truncated: boolean } {
	let start = Math.max(0, Math.min(Number.isFinite(offset) ? Math.trunc(offset) : 0, text.length));
	const first = text.charCodeAt(start);
	const previous = text.charCodeAt(start - 1);
	if (first >= 0xdc00 && first <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) start -= 1;
	let end = Math.min(text.length, start + Math.max(0, maxUnits));
	if (end < text.length && end > start) {
		const code = text.charCodeAt(end - 1);
		if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	}
	return {
		text: text.slice(start, end),
		start,
		nextOffset: end < text.length ? end : null,
		truncated: end < text.length,
	};
}

function entryPreview(entry: EntryRecord): { readonly text: string; readonly truncated: boolean } | undefined {
	const text = (entry.model ?? []).map(textOfMessage).join("\n");
	if (text === "") return undefined;
	const cut = fragment(text, 0, ENTRY_PREVIEW_UNITS);
	return { text: cut.text, truncated: cut.truncated };
}

/** Bounded raw entry for the branch view; exact continues the same serialization. */
function rawEntryRow(entry: EntryRecord, maxUnits = ENTRY_PAGE_UNITS): DurableEntryRow {
	const projected = projectEntry(entry);
	const cut = fragment(projected.text, 0, maxUnits);
	const preview = entryPreview(entry);
	return {
		id: entry.id,
		kind: entry.kind,
		source: entrySource(entry.kind),
		...(entry.model?.[0]?.role === undefined ? {} : { role: entry.model[0].role }),
		...(preview === undefined ? {} : { preview }),
		text: cut.text,
		truncated: cut.truncated,
		nextOffset: cut.nextOffset,
		...(projected.omissions === undefined ? {} : { omissions: projected.omissions }),
	};
}

interface CompactEntryParts {
	remaining: number;
	truncated: boolean;
	text: string[];
	thoughts: string[];
	toolCalls: NonNullable<DurableEntryRow["toolCalls"]>[number][];
	toolResults: NonNullable<DurableEntryRow["toolResults"]>[number][];
	omittedParts: number;
}

function compactExcerpt(
	parts: CompactEntryParts,
	text: string,
	limit = parts.remaining,
): { text: string; truncated: boolean } {
	const budget = Math.min(parts.remaining, limit);
	const cut = fragment(text, 0, budget);
	const marker = cut.truncated && budget >= "[truncated]".length ? "[truncated]" : "";
	const value = cut.truncated ? `${fragment(text, 0, budget - marker.length).text}${marker}` : cut.text;
	parts.remaining = Math.max(0, parts.remaining - value.length);
	parts.truncated ||= cut.truncated;
	return { text: value, truncated: cut.truncated };
}

function compactName(parts: CompactEntryParts, name: string): string {
	const cut = fragment(name, 0, 128);
	parts.truncated ||= cut.truncated;
	return cut.truncated ? `${fragment(name, 0, 116).text}[truncated]` : name;
}

function compactCall(parts: CompactEntryParts, part: Record<string, unknown>): void {
	if (parts.toolCalls.length >= 8) {
		parts.omittedParts++;
		return;
	}
	const name = String(part.name);
	const cut = compactExcerpt(parts, JSON.stringify(part.arguments), 240);
	parts.toolCalls.push({
		...(typeof part.id === "string" ? { callId: compactName(parts, part.id) } : {}),
		name: compactName(parts, name),
		arguments: cut.text,
		truncated: cut.truncated || name.length > 128,
	});
}

function compactPart(parts: CompactEntryParts, value: unknown): void {
	if (value === null || typeof value !== "object") return;
	const part = value as Record<string, unknown>;
	switch (part.type) {
		case "text":
			if (typeof part.text === "string") parts.text.push(part.text);
			break;
		case "thinking":
			if (typeof part.thinking === "string") parts.thoughts.push(`Thinking: ${part.thinking}`);
			break;
		case "image":
			parts.text.push(IMAGE_MARKER);
			break;
		case "toolCall":
			compactCall(parts, part);
			break;
		default:
			parts.omittedParts++;
	}
}

function compactMessage(parts: CompactEntryParts, message: Message): void {
	if (message.role === "toolResult") {
		if (parts.toolResults.length >= 8) {
			parts.omittedParts++;
			return;
		}
		const cut = compactExcerpt(parts, textOfMessage(message));
		parts.toolResults.push({
			...(typeof message.toolCallId === "string" ? { callId: compactName(parts, message.toolCallId) } : {}),
			name: compactName(parts, message.toolName),
			text: cut.text,
			isError: message.isError,
			truncated: cut.truncated || message.toolName.length > 128,
			...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
		});
		return;
	}
	const guidance = routeGuidance(message);
	if (guidance) parts.text.push(guidance);
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") parts.text.push(content);
	else if (Array.isArray(content)) for (const part of content) compactPart(parts, part);
	if (message.role === "assistant" && message.errorMessage) parts.text.push(`Error: ${message.errorMessage}`);
}

/** Readable entry digest. Exact entry reads retain the redacted source JSON. */
export function entryRow(entry: EntryRecord, maxUnits = ENTRY_PREVIEW_UNITS): DurableEntryRow {
	const omissions: EntryOmissions = { providerSignatures: 0, imagePayloads: 0, redactedThinking: 0 };
	const messages = projectMessages(entry.model, omissions) ?? [];
	const units = Math.max(32, Math.min(maxUnits, ENTRY_PREVIEW_UNITS));
	const reservedText = Math.min(
		Math.floor(units / 2),
		messages
			.filter((message) => message.role !== "toolResult")
			.map(textOfMessage)
			.join("\n").length,
	);
	const parts: CompactEntryParts = {
		remaining: units - reservedText,
		truncated: false,
		text: [],
		thoughts: [],
		toolCalls: [],
		toolResults: [],
		omittedParts: 0,
	};
	for (const message of messages) compactMessage(parts, message);
	if (messages.length === 0 && entry.data !== undefined) parts.text.push(JSON.stringify(entry.data));
	parts.remaining += reservedText;
	const readable = compactExcerpt(parts, [...parts.text, ...parts.thoughts].join("\n"));
	const anyOmissions = omissions.providerSignatures + omissions.imagePayloads + omissions.redactedThinking > 0;
	return {
		id: entry.id,
		format: "compact",
		kind: entry.kind,
		source: entrySource(entry.kind),
		...(entry.model?.[0]?.role === undefined ? {} : { role: entry.model[0].role }),
		text: readable.text,
		truncated: parts.truncated || parts.omittedParts > 0,
		nextOffset: null,
		...(parts.toolCalls.length === 0 ? {} : { toolCalls: parts.toolCalls }),
		...(parts.toolResults.length === 0 ? {} : { toolResults: parts.toolResults }),
		...(parts.omittedParts === 0 ? {} : { omittedParts: parts.omittedParts }),
		...(anyOmissions ? { omissions } : {}),
	};
}

function messageTextOf(entry: EntryRecord | undefined): string | null {
	if (!entry) return null;
	const text = (entry.model ?? []).map(textOfMessage).join("\n");
	const cut = fragment(text, 0, ENTRY_PREVIEW_UNITS);
	return cut.text;
}

/** A passive thread notice entry, or an admitted input that carries a notified thread notice. */
function threadNoticeEntry(entry: EntryRecord): boolean {
	if (entry.kind === "agent.thread-notice") return true;
	return (
		entry.kind === AGENT_INPUT_KIND &&
		entry.data !== null &&
		typeof entry.data === "object" &&
		(entry.data as { class?: unknown }).class === "thread-notice"
	);
}

/**
 * The newest entry's text for a status. A thread notice reads as one line about what happened in the thread,
 * built from its verified communication; its model text names identifiers and read calls instead.
 */
async function newestTextOf(
	harness: Harness,
	storageId: string,
	conversation: Conversation,
	entry: EntryRecord | undefined,
	context: Context,
): Promise<string | null> {
	const data = entry?.data;
	if (
		entry?.kind === QUIET_INPUT_ENTRY_KIND &&
		data !== null &&
		typeof data === "object" &&
		"reason" in data &&
		data.reason === "stopped" &&
		"class" in data &&
		(data.class === "result" || data.class === "report")
	)
		return `This stopped conversation kept a ${data.class} as context without a run.`;
	if (entry !== undefined && threadNoticeEntry(entry)) {
		try {
			const [view] = await (await captureCommunicationReader(harness, storageId, conversation, context)).views([entry]);
			if (view?.state === "ready" && view.value.kind === "notice")
				return fragment(threadNoticeSummary(view.value), 0, ENTRY_PREVIEW_UNITS).text;
		} catch {
			/* An unreadable communication keeps the retained model text. */
		}
	}
	return messageTextOf(entry);
}

/** Author role of one entry's retained text: the first model message's role, else its kind. */
function textRoleOf(entry: EntryRecord | undefined): DurableTextRole | undefined {
	if (!entry) return undefined;
	const role = entry.model?.[0]?.role;
	if (role === "user" || role === "assistant" || role === "toolResult" || role === "system") return role;
	switch (entry.kind) {
		case AGENT_INPUT_KIND:
		case "pi.user":
			return "user";
		case "pi.assistant":
			return "assistant";
		case "pi.tool-result":
			return "toolResult";
		case "pi.system":
			return "system";
		default:
			return undefined;
	}
}

function boundedLimit(value: number | undefined, fallback: number, max: number): number {
	if (value === undefined) return fallback;
	if (!Number.isInteger(value) || value < 1)
		throw new RangeError(`limit must be a positive integer, received ${String(value)}`);
	return Math.min(value, max);
}

export type RequestParams = Record<string, unknown>;

/** Shared request parsing for the live host and the cold observation. Every consumer uses these. */
export function requestString(params: RequestParams | undefined, key: string): string | undefined {
	const value = params?.[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new TypeError(`${key} must be a string`);
	return value;
}

export function requestRequiredString(params: RequestParams | undefined, key: string): string {
	const value = requestString(params, key);
	if (value === undefined || value === "") throw new TypeError(`${key} is required`);
	return value;
}

export function requestBoolean(params: RequestParams | undefined, key: string): boolean | undefined {
	const value = params?.[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new TypeError(`${key} must be a boolean`);
	return value;
}

export function requestInteger(params: RequestParams | undefined, key: string): number | undefined {
	const value = params?.[key];
	if (value === undefined) return undefined;
	if (typeof value === "number" && Number.isSafeInteger(value)) return value;
	if (typeof value === "string" && /^-?[0-9]+$/.test(value)) {
		const parsed = Number(value);
		if (Number.isSafeInteger(parsed)) return parsed;
	}
	throw new TypeError(`${key} must be an integer`);
}

/** Positive safe integer from a raw value, such as an array member. */
export function requestPositiveId(value: unknown, key: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	if (typeof value === "string" && /^[0-9]+$/.test(value)) {
		const parsed = Number(value);
		if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
	}
	throw new TypeError(`${key} must be a positive integer`);
}

/** A positive safe integer that must be present. */
export function requestRequiredId(value: unknown, key: string): number {
	const id = requestPositiveId(value, key);
	if (id === undefined) throw new TypeError(`${key} is required`);
	return id;
}

/** Spread one optional parameter under its key only when present. */
export function optionalParam<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
	return value === undefined ? {} : ({ [key]: value } as { [P in K]: V });
}

/** Resolve one conversation target by external identity or native ID; default root. */
export function resolveSessionConversationId(
	storageId: string,
	sessionId: string | undefined,
	conversationId: number | undefined,
): ConversationId {
	if (sessionId !== undefined && conversationId !== undefined)
		throw new TypeError("pass sessionId or conversationId, not both");
	if (conversationId !== undefined) return conversationId as ConversationId;
	if (sessionId === undefined || sessionId === storageId) return 1 as ConversationId;
	const prefix = `${storageId}:`;
	if (sessionId.startsWith(prefix)) {
		const rest = sessionId.slice(prefix.length);
		if (/^[0-9]+$/.test(rest)) {
			const parsed = Number(rest);
			if (Number.isSafeInteger(parsed) && parsed > 0) return parsed as ConversationId;
		}
	}
	throw new Error(`session ${sessionId} does not belong to storage ${storageId}`);
}

/** The receipt-reference cursor and the final-report selector page the result view, never both at once. */
function checkResultPageSelectors(
	view: string | undefined,
	receiptCursor: unknown,
	finalReport: boolean | undefined,
	offset: number | undefined,
): void {
	if (finalReport !== undefined && view !== "result") throw new TypeError("finalReport selects only the result view");
	if (finalReport === true && receiptCursor !== undefined)
		throw new TypeError("finalReport and receiptCursor select different pages");
	if (receiptCursor === undefined) return;
	if (view !== "result") throw new TypeError("receiptCursor selects only the result view");
	if (offset !== undefined) throw new TypeError("receiptCursor and offset select different pages");
	if (typeof receiptCursor !== "string" || receiptCursor.length === 0 || receiptCursor.length > 2048)
		throw new TypeError("receiptCursor must contain 1 to 2048 characters");
}

/** Parse one inspection request into its native parameters. */
export function parseInspectParams(params: RequestParams | undefined): DurableInspectParams {
	const view = requestString(params, "view");
	const requestId = requestString(params, "requestId");
	if (requestId === "") throw new TypeError("requestId must be nonempty");
	const receiptCursor = requestString(params, "receiptCursor");
	const finalReport = requestBoolean(params, "finalReport");
	const offset = requestInteger(params, "offset");
	checkResultPageSelectors(view, receiptCursor, finalReport, offset);
	if (view === "result" && offset !== undefined && offset < 0)
		throw new RangeError("result offset must be a nonnegative safe integer");
	const source = requestString(params, "source");
	const cursor = params?.cursor;
	// A cursor that names its view is checked against the supplied selectors when the inspection reads it.
	const named = typeof cursor === "object" && cursor !== null && Object.hasOwn(cursor, "view");
	if (view === "search" && !named) searchCursor(cursor);
	else if (cursor !== undefined && (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)))
		throw new TypeError("cursor must be an object");
	return {
		...optionalParam("view", view as DurableInspectParams["view"] | undefined),
		...optionalParam("limit", requestInteger(params, "limit")),
		...optionalParam("cursor", cursor as Cursor | undefined),
		...optionalParam("entryId", requestPositiveId(params?.entryId, "entryId") as EntryId | undefined),
		...optionalParam("fromId", requestPositiveId(params?.fromId, "fromId") as EntryId | undefined),
		...optionalParam("offset", offset),
		...optionalParam("receiptCursor", receiptCursor),
		...(finalReport === true ? { finalReport } : {}),
		...optionalParam("query", requestString(params, "query")),
		...optionalParam("source", source as DurableInspectParams["source"] | undefined),
		...optionalParam(
			"submissionId",
			requestPositiveId(params?.submissionId, "submissionId") as SubmissionId | undefined,
		),
		...optionalParam("operationId", requestString(params, "operationId")),
		...optionalParam("requestId", requestId),
	};
}

function parseEntryId(value: unknown): EntryId | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value as EntryId;
	if (typeof value === "string" && /^[0-9]+$/.test(value)) {
		const parsed = Number(value);
		if (Number.isSafeInteger(parsed) && parsed > 0) return parsed as EntryId;
	}
	throw new TypeError(`entry ID must be a positive integer, received ${String(value)}`);
}

async function metaOf(
	harness: Harness,
	conversationId: ConversationId,
	context: Context,
): Promise<{
	readonly name: string | undefined;
	readonly owner: string | undefined;
	readonly firstMessage: string | undefined;
	readonly updatedAt: number | undefined;
}> {
	const meta = await harness.snapshot(AgentMetaDoc, conversationId, context);
	return {
		name: meta?.name ?? undefined,
		owner: meta?.owner ?? undefined,
		firstMessage: meta?.firstMessage ?? undefined,
		updatedAt: meta?.updatedAt ?? undefined,
	};
}

async function conversationSummary(
	harness: Harness,
	storageId: string,
	record: ConversationRecord,
	context: Context,
): Promise<ConversationSummary> {
	const meta = await metaOf(harness, record.id, context);
	const live = await harness.snapshot(LiveDoc, record.id, context);
	return {
		conversationId: record.id,
		identity: durableIdentity(storageId, record.id === 1 ? undefined : record.id),
		...(meta.name === undefined ? {} : { name: meta.name }),
		...(meta.owner === undefined ? {} : { owner: meta.owner }),
		...(meta.firstMessage === undefined ? {} : { firstMessage: meta.firstMessage }),
		busy: live?.run !== undefined,
		...(record.parent === undefined
			? {}
			: { forkSource: { conversationId: record.parent.conversationId, at: record.parent.at } }),
		...(record.owner === undefined ? {} : { ownerTaskId: record.owner.taskId }),
	};
}

export interface DurableListParams {
	readonly limit?: number;
	readonly cursor?: Cursor;
	readonly ownerConversationId?: ConversationId;
	readonly ownerTaskId?: number;
}

export async function readConversationList(
	harness: Harness,
	storageId: string,
	params: DurableListParams,
	context: Context,
): Promise<{ readonly items: readonly ConversationSummary[]; readonly next: Cursor | null }> {
	const limit = boundedLimit(params.limit, 20, 50);
	const page = await harness.commit(
		(tx) =>
			tx.scanConversations(
				{
					...(params.ownerConversationId === undefined ? {} : { ownerConversationId: params.ownerConversationId }),
					...(params.ownerTaskId === undefined ? {} : { ownerTaskId: params.ownerTaskId as never }),
				},
				limit,
				params.cursor,
			),
		context,
	);
	const items: ConversationSummary[] = [];
	for (const record of page.items) items.push(await conversationSummary(harness, storageId, record, context));
	return { items, next: page.next ?? null };
}

function trimTask(task: TaskInspection, frozen: boolean): ConversationStatus["tasks"][number] {
	return {
		id: task.record.id,
		kind: task.record.kind,
		status: frozen && task.record.state.status !== "terminal" ? task.record.state.status : task.state.kind,
		background: task.record.background,
		...(task.record.owner === undefined ? {} : { owner: task.record.owner }),
		abortRequested: task.record.abortRequested,
		...(task.record.startedAt === undefined ? {} : { startedAt: task.record.startedAt }),
		...(task.record.endedAt === undefined ? {} : { endedAt: task.record.endedAt }),
	};
}

function trimSubmission(submission: SubmissionRecord): ConversationStatus["submissions"][number] {
	const base = {
		id: submission.id,
		type: submission.type,
		status: submission.status,
		...(submission.requestId === undefined ? {} : { requestId: submission.requestId }),
	};
	const entry = submission.entry === undefined ? {} : { entryId: submission.entry };
	if (submission.status === "done")
		return { ...base, ...entry, ...(submission.type === "write" ? {} : { answerEntryId: submission.answer }) };
	if (submission.status === "placed") return { ...base, ...entry };
	if (submission.status === "unanswered") return { ...base, ...entry, reason: submission.reason };
	return base;
}

export interface DurableStatusOptions {
	readonly cwd?: string;
	/** Observation time for input ages; the wall clock when absent. */
	readonly now?: number;
}

/** Provider parsing buffers are not part of the public AssistantMessage contract. */
function publicContentPart(part: NonNullable<NonNullable<LiveState["generation"]>["message"]>["content"][number]) {
	if (part.type === "text")
		return {
			type: part.type,
			text: part.text,
			...(part.textSignature === undefined ? {} : { textSignature: part.textSignature }),
		};
	if (part.type === "thinking")
		return {
			type: part.type,
			thinking: part.thinking,
			...(part.thinkingSignature === undefined ? {} : { thinkingSignature: part.thinkingSignature }),
			...(part.redacted === undefined ? {} : { redacted: part.redacted }),
		};
	return {
		type: part.type,
		id: part.id,
		name: part.name,
		arguments: part.arguments,
		...(part.argumentsError === undefined ? {} : { argumentsError: part.argumentsError }),
		...(part.thoughtSignature === undefined ? {} : { thoughtSignature: part.thoughtSignature }),
		...(part.namespace === undefined ? {} : { namespace: part.namespace }),
	};
}

/** Retain public counters without forwarding provider-owned usage metadata. */
function publicUsage(usage: Usage): Usage {
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		...(usage.cacheWrite1h === undefined ? {} : { cacheWrite1h: usage.cacheWrite1h }),
		...(usage.reasoning === undefined ? {} : { reasoning: usage.reasoning }),
		totalTokens: usage.totalTokens,
		cost: {
			input: usage.cost.input,
			output: usage.cost.output,
			cacheRead: usage.cost.cacheRead,
			cacheWrite: usage.cost.cacheWrite,
			total: usage.cost.total,
			...(usage.cost.totalFromProvider === undefined ? {} : { totalFromProvider: usage.cost.totalFromProvider }),
		},
	};
}

function publicUsageState(usage: UsageState): UsageState {
	return {
		models: Object.fromEntries(Object.entries(usage.models).map(([key, value]) => [key, publicUsage(value)])),
		tools: Object.fromEntries(Object.entries(usage.tools).map(([key, value]) => [key, publicUsage(value)])),
	};
}

export function publicLiveState(live: LiveState | undefined): LiveState | null {
	if (live === undefined) return null;
	const projected = { ...live };
	const generation = live.generation;
	const message = generation?.message;
	if (message && generation)
		projected.generation = {
			...generation,
			message: { ...message, content: message.content.map(publicContentPart), usage: publicUsage(message.usage) },
		};
	if (live.nestedTools !== undefined)
		projected.nestedTools = live.nestedTools.map((slot) => {
			const summary = slot.summary;
			return summary?.usage === undefined
				? slot
				: { ...slot, summary: { ...summary, usage: publicUsage(summary.usage) } };
		});
	return projected;
}

export async function readConversationStatus(
	harness: Harness,
	storageId: string,
	conversationId: ConversationId,
	options: DurableStatusOptions,
	context: Context,
): Promise<ConversationStatus | undefined> {
	const record = await harness.commit((tx) => tx.conversation(conversationId), context);
	if (!record) return undefined;
	const summary = await conversationSummary(harness, storageId, record, context);
	const conversation = await harness.conversation(conversationId, context);
	if (!conversation) return undefined;
	const [live, inbox, usage, agent, newest, inspection] = await Promise.all([
		// The newest entry supplies the retained tail text and its author role.
		harness.snapshot(LiveDoc, conversationId, context),
		harness.snapshot(InboxDoc, conversationId, context),
		harness.snapshot(UsageDoc, conversationId, context),
		conversation.agent(context),
		conversation.entries({}, 1, undefined, context),
		harness.inspect(context),
	]);
	const liveTaskIds = new Set(inspection.tasks.map((task) => Number(task.record.id)));
	const backlog = await backlogFacts(harness, conversationId, options.now ?? Date.now(), context);
	const providerBlock = await snapshotProviderBlock(harness, conversationId, context);
	// A status read commits nothing: a transaction read would create the document of a conversation that has none.
	const openWork = await openWorkStatus({ harness, context }, storageId, conversationId);
	return {
		...(openWork.length === 0 ? {} : { openWork }),
		...(providerBlock === undefined ? {} : { providerBlock }),
		...summary,
		...optionalParam("cwd", agent.cwd ?? options.cwd),
		lastText: await newestTextOf(harness, storageId, conversation, newest.items[0], context),
		...(textRoleOf(newest.items[0]) === undefined ? {} : { lastTextRole: textRoleOf(newest.items[0]) }),
		live: publicLiveState(live),
		inbox: inbox ?? null,
		...backlog,
		...(usage === undefined ? {} : { usage: publicUsageState(usage) }),
		agent: {
			...(agent.model === undefined ? {} : { model: { provider: agent.model.provider, modelId: agent.model.modelId } }),
			thinkingLevel: agent.thinkingLevel,
			extensions: agent.extensions.map((extension) => extension.name),
			tools: agent.tools.map((tool) => tool.name),
			...(agent.cwd === undefined ? {} : { cwd: agent.cwd }),
			...(agent.instructions === undefined ? {} : { instructions: agent.instructions }),
		},
		tasks: inspection.tasks
			.filter((task) => task.record.conversationId === conversationId)
			.map((task) => trimTask(task, frozenObservations.has(harness))),
		submissions: inspection.submissions
			.filter((submission) => submission.conversationId === conversationId)
			.map(trimSubmission),
		timers: await timerStatusRows(harness, conversationId, context, liveTaskIds),
	};
}

export async function readUsage(harness: Harness, context: Context): Promise<UsageState> {
	return publicUsageState(await harness.usage(context));
}

/** Bounds of one dashboard snapshot. */
export const SNAPSHOT_ENTRY_LIMIT = 200;
export const SNAPSHOT_BYTE_LIMIT = 64 * 1024;
/** Largest byte bound one caller may request for a transcript page. */
export const SNAPSHOT_BYTE_LIMIT_MAX = 1024 * 1024;

/** The committed active transcript the model sees: the newest head marker, then the entries after its head. */
async function activeEntries(conversation: Conversation, context: Context): Promise<readonly EntryRecord[]> {
	return (await conversation.context(context)).entries;
}

function textOfMessage(message: Message): string {
	const content = (message as { readonly content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) =>
			part !== null &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
				? [(part as { text: string }).text]
				: [],
		)
		.join("");
}

function assistantText(entry: EntryRecord | undefined): string | undefined {
	if (entry?.kind !== "pi.assistant") return undefined;
	const text = (entry.model ?? []).map(textOfMessage).join("");
	return text === "" ? undefined : text;
}

function countToolCalls(entries: readonly EntryRecord[]): number {
	let count = 0;
	for (const entry of entries) {
		for (const message of entry.model ?? []) {
			const content = message.content;
			if (!Array.isArray(content)) continue;
			for (const part of content) if (part.type === "toolCall") count++;
		}
	}
	return count;
}

function usageCost(usage: UsageState | undefined): { readonly cost: number; readonly partial: boolean } {
	if (usage === undefined) return { cost: 0, partial: true };
	let cost = 0;
	for (const bucket of [usage.models, usage.tools]) {
		for (const item of Object.values(bucket)) cost += item.cost.total;
	}
	return { cost, partial: false };
}

function newestTimestamp(entry: EntryRecord | undefined): number | undefined {
	if (!entry) return undefined;
	for (let index = (entry.model?.length ?? 0) - 1; index >= 0; index--) {
		const timestamp = (entry.model?.[index] as { readonly timestamp?: unknown } | undefined)?.timestamp;
		if (typeof timestamp === "number" && Number.isFinite(timestamp)) return timestamp;
	}
	return undefined;
}

/** A newer input without a delivery owner still supersedes an older owned outcome. */
function currentReceipt(
	delivery: AgentDeliveryState | undefined,
	conversationId: ConversationId,
	entries: readonly EntryRecord[],
): DeliveryReceipt | undefined {
	if (!delivery) return undefined;
	let latest: DeliveryReceipt | undefined;
	for (const receipt of Object.values(delivery.receipts)) {
		if (receipt.conversationId !== conversationId) continue;
		if (latest === undefined || receipt.submissionId > latest.submissionId) latest = receipt;
	}
	const newestInput = [...entries].reverse().find((entry) => isInputKind(entry.kind));
	if (latest && newestInput && (latest.entryId === null || latest.entryId < newestInput.id)) return undefined;
	return latest;
}

/**
 * `runFailure` stays in `pi.live` until a later run starts, so an idle
 * conversation with one ended its newest run without an answer. A run cut off
 * at the restart limit is terminal like any other failure: it needs new input.
 */
function dashboardState(
	busy: boolean,
	entries: readonly EntryRecord[],
	receipt: DeliveryReceipt | undefined,
	runFailure?: RunFailure,
): AgentConversationState {
	if (busy) return "working";
	if (entries.length === 0) return "new";
	if (runFailure !== undefined && runFailure.reason !== "nothing_to_answer")
		return runFailure.reason === "aborted" ? "stopped" : "failed";
	if (receipt?.status === "done") return "done";
	if (receipt?.status === "unanswered") return receipt.reason === "aborted" ? "stopped" : "failed";
	return newestEntryState(entries[entries.length - 1]);
}

/** Without a native outcome, the newest retained entry decides the idle state. */
function newestEntryState(newest: EntryRecord | undefined): AgentConversationState {
	if (newest?.kind === "pi.assistant") {
		if (newest.model?.some((message) => message.role === "assistant" && message.stopReason === "aborted"))
			return "stopped";
		if (newest.model?.some((message) => message.role === "assistant" && message.stopReason === "error"))
			return "failed";
		return "done";
	}
	if (newest?.kind === "pi.tool-result") return "interrupted";
	return "idle";
}

export interface DurableDashboardParams {
	readonly conversationId?: ConversationId;
}

export interface DurableDashboardOptions {
	/** Public record reads from the live source or the owned cold snapshot; never a wire field. */
	readonly storage?: Pick<Storage, "scanSubmissions">;
	/** In-process publication collector; never part of a host request or row. */
	readonly modelEvidence?: ModelEvidenceCollector;
	/** Working directory used when a conversation records none. */
	readonly cwd?: string;
	/** Writer ownership of this storage, as the dashboard reports it. */
	readonly owner?: "here" | "unavailable" | "unknown";
	/** Owner detail for refusal guidance, such as a live writer-claim label. */
	readonly ownerLabel?: string;
	/** Live writer: include recovery health, current tool, and turn duration. */
	readonly live?: boolean;
	/** Resolved generation retry ceiling for `autoRetry.maxAttempts`. */
	readonly retryMaxAttempts?: number;
	/** Clock override for tests. */
	readonly now?: number;
	/** Rows of an earlier projection; a conversation outside `changed` is not read again. */
	readonly reuse?: DashboardReuse;
}

/**
 * What one projection keeps of a conversation for the next one. The evidence of all kept conversations of a storage
 * covers no more entries than one collector visits.
 */
export interface ProjectedConversation {
	readonly row: AgentConversationSummary;
	readonly usage: UsageState | undefined;
	readonly evidence: EvidenceEntries;
}

/**
 * Rows that a live host keeps between publications. `changed` names the conversations with a stored change since
 * the rows were read; every other retained row is still what a new read returns, except for ages, which each row
 * dates with `ageObservedAt`. Without `changed` every conversation is read.
 */
export interface DashboardReuse {
	readonly rows: Map<ConversationId, ProjectedConversation>;
	readonly changed?: ReadonlySet<ConversationId>;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A cold reader's empty registry says nothing about the source host's execution availability. */
function blockedTasks(
	inspection: HarnessInspection,
	conversationId: ConversationId,
	frozen = false,
): Array<{ readonly error?: string; readonly reason: string }> {
	if (frozen) return [];
	const result: Array<{ error?: string; reason: string }> = [];
	for (const task of inspection.tasks) {
		if (task.record.conversationId !== conversationId || task.state.kind !== "blocked") continue;
		const state = task.state;
		result.push({ ...(state.error === undefined ? {} : { error: errorMessage(state.error) }), reason: state.reason });
	}
	return result;
}

/**
 * Recovery health from committed live state and blocked tasks: a scheduled
 * provider retry, a compaction failure or retry, and the latest blocked task.
 * Absent when nothing is failing, and never computed for a cold snapshot.
 */
export function dashboardHealth(
	live: LiveState | undefined,
	blocked: readonly { readonly error?: string; readonly reason: string }[],
	now: number,
	retryMaxAttempts: number | undefined,
): DashboardHealth | undefined {
	const failing = live?.compactions?.find((status) => status.retry !== undefined);
	const compactionFailure: DashboardCompactionFailure | undefined =
		failing?.retry !== undefined
			? { trigger: failing.trigger, errorMessage: failing.retry.error, at: new Date(failing.retry.at).toISOString() }
			: live?.compactionFailure === undefined
				? undefined
				: { trigger: live.compactionFailure.trigger, errorMessage: live.compactionFailure.error };
	const retry = live?.generation?.retry;
	const autoRetry: DashboardAutoRetry | undefined =
		retry === undefined || retryMaxAttempts === undefined
			? undefined
			: {
					attempt: live?.generation?.attempt ?? 1,
					maxAttempts: retryMaxAttempts,
					delayMs: Math.max(0, retry.at - now),
					errorMessage: retry.error,
				};
	const lastError = blocked.find((task) => task.error !== undefined)?.error ?? blocked[0]?.reason;
	if (lastError === undefined && compactionFailure === undefined && autoRetry === undefined) return undefined;
	return {
		...(lastError === undefined ? {} : { lastError }),
		...(compactionFailure === undefined ? {} : { compactionFailure }),
		...(autoRetry === undefined ? {} : { autoRetry }),
	};
}

function isToolCallPart(part: unknown, callId: string): part is { readonly arguments: Record<string, unknown> } {
	if (part === null || typeof part !== "object") return false;
	const candidate = part as { readonly type?: unknown; readonly id?: unknown; readonly arguments?: unknown };
	return (
		candidate.type === "toolCall" &&
		candidate.id === callId &&
		candidate.arguments !== undefined &&
		typeof candidate.arguments === "object" &&
		candidate.arguments !== null
	);
}

/** Arguments of one tool call committed in the active transcript. */
function committedToolCallArguments(
	entries: readonly EntryRecord[],
	callId: string,
): Record<string, unknown> | undefined {
	for (const entry of entries) {
		for (const message of entry.model ?? []) {
			const content = (message as { readonly content?: unknown }).content;
			if (!Array.isArray(content)) continue;
			const found = content.find((part) => isToolCallPart(part, callId));
			if (found !== undefined && isToolCallPart(found, callId)) return found.arguments;
		}
	}
	return undefined;
}

/** Arguments of one tool call, from the live partial first and then committed entries. */
function toolCallArguments(
	live: LiveState | undefined,
	entries: readonly EntryRecord[],
	callId: string,
): Record<string, unknown> | undefined {
	for (const part of live?.generation?.message?.content ?? []) {
		if (part.type === "toolCall" && part.id === callId) return part.arguments as Record<string, unknown>;
	}
	return committedToolCallArguments(entries, callId);
}

/** First unresolved tool call of the live round, with its committed argument text. */
function currentTool(
	live: LiveState | undefined,
	entries: readonly EntryRecord[],
): { readonly name: string; readonly argument: string } | undefined {
	const slot = live?.tools?.find((tool) => tool.status !== "done");
	if (slot === undefined) return undefined;
	const args = toolCallArguments(live, entries, slot.callId);
	if (args === undefined) return undefined;
	const argument = JSON.stringify(args);
	return { name: slot.name, argument: argument.length > 200 ? argument.slice(0, 200) : argument };
}

/** Observed span of the latest user turn: the live clock while working, the final message time when settled. */
function turnDuration(entries: readonly EntryRecord[], busy: boolean, now: number): number | undefined {
	let started: number | undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry === undefined || !isInputKind(entry.kind)) continue;
		started = newestTimestamp(entry);
		break;
	}
	if (started === undefined) return undefined;
	const end = busy ? now : newestTimestamp(entries[entries.length - 1]);
	if (end === undefined) return undefined;
	const span = end - started;
	return span >= 0 ? span : undefined;
}

function firstMessageOf(
	meta: { readonly firstMessage: string | undefined },
	entries: readonly EntryRecord[],
): string | undefined {
	if (meta.firstMessage !== undefined) return meta.firstMessage;
	const firstUser = entries.find((entry) => isInputKind(entry.kind));
	if (firstUser === undefined) return undefined;
	return messageTextOf(firstUser) ?? undefined;
}

function latestReplyOf(entries: readonly EntryRecord[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const text = assistantText(entries[index]);
		if (text !== undefined) return text;
	}
	return undefined;
}

/** Why the newest run ended without an answer, as `pi.live.runFailure` records it. */
function runFailureText(failure: RunFailure | undefined): string | undefined {
	if (failure === undefined) return undefined;
	return failure.detail === undefined || failure.detail.trim() === ""
		? failure.reason
		: `${failure.reason}: ${failure.detail}`;
}

async function terminalError(
	harness: Harness,
	receipt: DeliveryReceipt | undefined,
	entries: readonly EntryRecord[],
	context: Context,
	runFailure?: RunFailure,
): Promise<string | undefined> {
	if (receipt) {
		const submission = await harness.submission(receipt.submissionId, context);
		const status = await submission?.status(context);
		if (
			status?.type === "input" &&
			status.status === "unanswered" &&
			typeof status.detail === "string" &&
			status.detail.trim()
		)
			return status.detail;
	}
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (isInputKind(entry.kind)) break;
		for (const message of [...(entry.model ?? [])].reverse()) {
			if (message.role !== "assistant") continue;
			return message.errorMessage || undefined;
		}
	}
	return receipt?.reason ?? runFailureText(runFailure);
}

/** Exact terminal input lookup is bounded; absence and scan exhaustion remain distinct. */
async function dashboardInput(
	storage: Pick<Storage, "scanSubmissions"> | undefined,
	conversationId: ConversationId,
	entryId: EntryId | undefined,
	context: Context,
): Promise<{ submissionId?: SubmissionId; limited: boolean }> {
	if (storage === undefined || entryId === undefined) return { limited: false };
	let cursor: Cursor | undefined;
	for (let page = 0; page < 64; page++) {
		const records = await storage.scanSubmissions({ conversationId, status: "unanswered" }, 64, cursor, context);
		const input = records.items.find(
			(record) => record.type === "input" && record.entry === entryId && record.reason === "model_error",
		);
		if (input !== undefined) return { submissionId: input.id, limited: false };
		if (records.next === undefined) return { limited: false };
		cursor = records.next;
	}
	return { limited: true };
}

/** Native quota text is classification-safe; the display cause belongs to the exact failed input, even after recovery. */
async function dashboardError(
	harness: Harness,
	conversationId: ConversationId,
	state: AgentConversationState,
	receipt: DeliveryReceipt | undefined,
	entries: readonly EntryRecord[],
	storage: Pick<Storage, "scanSubmissions"> | undefined,
	context: Context,
	runFailure?: RunFailure,
): Promise<string | undefined> {
	if (state !== "failed" && state !== "stopped") return undefined;
	const error = await terminalError(harness, receipt, entries, context, runFailure);
	if (state !== "failed" || error !== PROVIDER_BLOCK_ERROR) return error;
	const input =
		receipt === undefined
			? await dashboardInput(
					storage,
					conversationId,
					[...entries].reverse().find((entry) => isInputKind(entry.kind))?.id,
					context,
				)
			: { submissionId: receipt.submissionId, limited: false };
	const block =
		input.submissionId === undefined
			? undefined
			: await snapshotInputProviderBlock(harness, input.submissionId as SubmissionId, context);
	if (block === undefined) return `${error}\n[provider evidence ${input.limited ? "lookup limited" : "unavailable"}]`;
	return `${block.error}${block.errorRedacted ? "\n[provider error redacted]" : ""}${block.errorTruncated ? "\n[provider error truncated]" : ""}`;
}

/** Live-only dashboard fields: recovery health, current tool, and turn duration. */
interface BacklogFacts {
	readonly unplaced: number;
	readonly oldest?: number;
	readonly openWorkCount: number;
	readonly openWorkOldest?: number;
	/** Clock time in epoch milliseconds at which the ages were measured; present with an age. */
	readonly ageObservedAt?: number;
}

/**
 * What a conversation still owes: admitted inputs that are queued, and declared work without a final report, each
 * with the age in milliseconds of its oldest member at `now`.
 */
async function backlogFacts(
	harness: Harness,
	conversationId: ConversationId,
	now: number,
	context: Context,
): Promise<BacklogFacts> {
	const age = (since: number): number => Math.max(0, Math.round(now - since));
	const unplaced = await readUnplacedSummary(harness, conversationId, context);
	// A snapshot read: a commit would create the open-work document of a conversation that has none.
	const open = (await openWorkItems({ harness, context }, conversationId)).map((item) => item.declaredAt);
	return {
		unplaced: unplaced.unplaced,
		...(unplaced.oldestAdmittedAt === undefined ? {} : { oldest: age(unplaced.oldestAdmittedAt) }),
		openWorkCount: open.length,
		...(open.length === 0 ? {} : { openWorkOldest: age(Math.min(...open)) }),
		...(unplaced.oldestAdmittedAt === undefined && open.length === 0 ? {} : { ageObservedAt: Math.round(now) }),
	};
}

async function dashboardLiveExtras(
	harness: Harness,
	record: ConversationRecord,
	live: LiveState | undefined,
	entries: readonly EntryRecord[],
	options: DurableDashboardOptions,
	context: Context,
): Promise<Partial<Pick<AgentConversationSummary, "health" | "currentTool" | "durationMs">>> {
	if (options.live !== true) return {};
	const now = options.now ?? Date.now();
	const health = dashboardHealth(
		live,
		blockedTasks(await harness.inspect(context), record.id, frozenObservations.has(harness)),
		now,
		options.retryMaxAttempts,
	);
	const tool = currentTool(live, entries);
	const duration = turnDuration(entries, live?.run !== undefined, now);
	return {
		...(health === undefined ? {} : { health }),
		...(tool === undefined ? {} : { currentTool: tool }),
		...(duration === undefined ? {} : { durationMs: duration }),
	};
}

async function dashboardSummary(
	harness: Harness,
	storageId: string,
	record: ConversationRecord,
	delivery: AgentDeliveryState | undefined,
	options: DurableDashboardOptions,
	context: Context,
): Promise<AgentConversationSummary> {
	const [meta, live, usage, conversation] = await Promise.all([
		metaOf(harness, record.id, context),
		harness.snapshot(LiveDoc, record.id, context),
		harness.snapshot(UsageDoc, record.id, context),
		harness.conversation(record.id, context),
	]);
	const agent = conversation ? await conversation.agent(context) : undefined;
	const entries = conversation
		? (await activeEntries(conversation, context)).filter(
				(entry) =>
					entry.kind !== "agent.communication" &&
					entry.kind !== TASK_SENDER_ENTRY_KIND &&
					entry.kind !== TASK_HOOK_REPORT_KIND,
			)
		: [];
	const receipt = currentReceipt(delivery, record.id, entries);
	const state = dashboardState(live?.run !== undefined, entries, receipt, live?.runFailure);
	const cost = usageCost(usage);
	const firstMessage = firstMessageOf(meta, entries);
	const replyText = latestReplyOf(entries);
	const liveExtras = await dashboardLiveExtras(harness, record, live, entries, options, context);
	const error = await dashboardError(
		harness,
		record.id,
		state,
		receipt,
		entries,
		options.storage,
		context,
		live?.runFailure,
	);
	const backlog = await backlogFacts(harness, record.id, options.now ?? Date.now(), context);
	const row: AgentConversationSummary = {
		id: durableIdentity(storageId, record.id === 1 ? undefined : record.id),
		storageId,
		...(meta.name === undefined ? {} : { name: meta.name }),
		...(firstMessage === undefined ? {} : { firstMessage }),
		cwd: agent?.cwd ?? options.cwd ?? "",
		...(agent?.model === undefined
			? {}
			: {
					model: { provider: agent.model.provider, modelId: agent.model.modelId, thinkingLevel: agent.thinkingLevel },
				}),
		modifiedAt: newestTimestamp(entries[entries.length - 1]) ?? meta.updatedAt ?? 0,
		owner: options.owner ?? "unavailable",
		...(options.ownerLabel === undefined ? {} : { ownerLabel: options.ownerLabel }),
		state,
		cost: cost.cost,
		partial: cost.partial,
		...(replyText === undefined ? {} : { latestReply: replyText }),
		...(error === undefined ? {} : { error }),
		...liveExtras,
		...backlog,
		toolCalls: countToolCalls(entries),
	};
	observeProjected(options, record.id, row, usage, entries);
	return row;
}

/** Count one conversation that was read, and keep what the next projection reuses. */
function observeProjected(
	options: DurableDashboardOptions,
	id: ConversationId,
	row: AgentConversationSummary,
	usage: UsageState | undefined,
	entries: readonly EntryRecord[],
): void {
	if (!options.modelEvidence && !options.reuse) return;
	// The reduction covers the entries that the collector takes from this conversation, and no more.
	const evidence = evidenceEntries(id, entries, options.modelEvidence?.remainingEntries() ?? 0);
	options.modelEvidence?.observeRetained(row, usage, evidence);
	options.reuse?.rows.set(id, { row, usage, evidence });
}

/**
 * The kept form of one conversation without a stored change, or undefined when the conversation is read again.
 * The collector takes what its limit leaves after the conversations before this one.
 * When they grew, the kept reduction gives up the entries that the collector no longer takes, so the reductions of
 * one storage stay within the limit. When they shrank, the collector takes entries that the kept reduction lacks.
 */
function keptConversation(options: DurableDashboardOptions, id: ConversationId): ProjectedConversation | undefined {
	const reuse = options.reuse;
	if (reuse?.changed === undefined || reuse.changed.has(id)) return undefined;
	const kept = reuse.rows.get(id);
	const window = options.modelEvidence?.remainingEntries() ?? 0;
	if (kept === undefined || kept.evidence.covered < Math.min(kept.evidence.length, window)) return undefined;
	const evidence = trimEvidenceEntries(kept.evidence, window);
	if (evidence === kept.evidence) return kept;
	const trimmed = { ...kept, evidence };
	reuse.rows.set(id, trimmed);
	return trimmed;
}

/** Dashboard roster for this storage: the root, native forks, and child conversations. */
export async function readDashboard(
	harness: Harness,
	storageId: string,
	params: DurableDashboardParams,
	options: DurableDashboardOptions,
	context: Context,
): Promise<readonly AgentConversationSummary[]> {
	const forConversations = async (ids: readonly ConversationId[]): Promise<AgentDeliveryState> => {
		const state: AgentDeliveryState = { intents: [], receipts: {}, reports: [] };
		for (const id of ids) {
			const receipt = await latestReceipt(harness, id, context);
			if (receipt) state.receipts[String(receipt.submissionId)] = receipt;
		}
		return state;
	};
	const conversationId = params.conversationId;
	if (conversationId !== undefined) {
		const record = await harness.commit((tx) => tx.conversation(conversationId), context);
		return record === undefined
			? []
			: [await dashboardSummary(harness, storageId, record, await forConversations([record.id]), options, context)];
	}
	const page = await harness.commit((tx) => tx.scanConversations({}, 200, undefined), context);
	if (options.modelEvidence) options.modelEvidence.value.coverage.conversationsComplete = page.next == null;
	const summaries: AgentConversationSummary[] = [];
	for (const record of page.items) {
		const kept = keptConversation(options, record.id);
		if (kept === undefined) {
			const receipts = await forConversations([record.id]);
			summaries.push(await dashboardSummary(harness, storageId, record, receipts, options, context));
			continue;
		}
		summaries.push(kept.row);
		options.modelEvidence?.observeRetained(kept.row, kept.usage, kept.evidence);
	}
	const reuse = options.reuse;
	if (reuse) {
		const listed = new Set(page.items.map((record) => record.id));
		for (const id of reuse.rows.keys()) if (!listed.has(id)) reuse.rows.delete(id);
	}
	return summaries;
}

export function snapshotEntry(entry: EntryRecord): AgentConversationEntry {
	const data = entry.data;
	const passiveMetadata =
		entry.kind === "agent.thread-notice" &&
		data !== null &&
		typeof data === "object" &&
		!Array.isArray(data) &&
		(data.format === "agent.communication-passive/1" || data.format === "agent.communication-invalid/1");
	return {
		id: String(entry.id),
		kind: entry.kind,
		...(entry.model === undefined ? {} : { model: entry.model }),
		...(data === undefined || passiveMetadata ? {} : { data }),
		...(entry.head === undefined ? {} : { head: String(entry.head) }),
	};
}

function snapshotEntryBytes(entry: EntryRecord): number {
	return Buffer.byteLength(JSON.stringify(snapshotEntry(entry)), "utf8");
}

/** Coverage of one bounded snapshot selection. */
export interface ConversationSnapshotCoverage {
	/** True when the page carries every visible entry the source returned within its scope. */
	readonly complete: boolean;
	readonly entries: number;
	readonly bytes: number;
	/** Hidden kinds met during selection; they never consume the entry or byte bounds. */
	readonly hiddenExcluded: number;
	readonly entryLimitReached: boolean;
	readonly byteLimitReached: boolean;
}

/** One bounded transcript selection over records in newest-first order. */
export interface SnapshotSelection {
	/** Selected entries, oldest first. */
	readonly entries: readonly EntryRecord[];
	readonly partial: boolean;
	/** Pass as `before` to continue strictly older than the oldest selected entry. */
	readonly nextBefore: EntryId | null;
	readonly coverage: ConversationSnapshotCoverage;
}

/**
 * Bound one newest-first record slice to a transcript page. Hidden kinds are
 * excluded before either bound applies, so a large prompt record cannot push
 * the first user input out of the page.
 */
export function selectSnapshotEntries(
	records: readonly EntryRecord[],
	limit = SNAPSHOT_ENTRY_LIMIT,
	maxBytes = SNAPSHOT_BYTE_LIMIT,
): SnapshotSelection {
	const selected: EntryRecord[] = [];
	let entries = 0;
	let bytes = 0;
	let hiddenExcluded = 0;
	let stop: { readonly index: number; readonly reason: "entry" | "byte" } | undefined;
	for (let index = 0; index < records.length; index++) {
		const entry = records[index];
		if (entry === undefined) continue;
		if (isHiddenTranscriptKind(entry.kind)) {
			hiddenExcluded++;
			continue;
		}
		const size = snapshotEntryBytes(entry);
		if (entries >= limit) {
			stop = { index, reason: "entry" };
			break;
		}
		if (entries > 0 && bytes + size > maxBytes) {
			stop = { index, reason: "byte" };
			break;
		}
		entries++;
		bytes += size;
		selected.push(entry);
	}
	// The stop entry is always visible, so a stop always drops older visible
	// entries; hidden records never consume the page.
	const partial = stop !== undefined;
	const ordered = [...selected].reverse();
	const oldest = ordered[0];
	return {
		entries: ordered,
		partial,
		nextBefore: partial && oldest !== undefined ? oldest.id : null,
		coverage: {
			complete: !partial,
			entries,
			bytes,
			hiddenExcluded,
			entryLimitReached: stop?.reason === "entry",
			byteLimitReached: stop?.reason === "byte",
		},
	};
}

/**
 * Bound a native view window to a transcript page. The window holds only the
 * newest entries; when it does not start the transcript (`before` is set), the
 * page reports incomplete coverage and continues older than its oldest entry.
 */
export function selectWindowEntries(
	view: Pick<ConversationView, "entries" | "before">,
	limit = SNAPSHOT_ENTRY_LIMIT,
	maxBytes = SNAPSHOT_BYTE_LIMIT,
): SnapshotSelection {
	const selection = selectSnapshotEntries([...view.entries].reverse(), limit, maxBytes);
	if (selection.partial || view.before === undefined) return selection;
	const oldest = view.entries[0];
	return {
		...selection,
		partial: true,
		nextBefore: oldest === undefined ? ((view.before + 1) as EntryId) : oldest.id,
		coverage: { ...selection.coverage, complete: false },
	};
}

/** Bounds of one history-page read; the source query walks history newest first. */
export const SNAPSHOT_CONTINUATION_PAGE = 64;
export const SNAPSHOT_CONTINUATION_PAGES = 8;

/** Optional bounds and anchor for one transcript page. */
export interface ConversationSnapshotParams {
	/** Return committed entries strictly older than this entry ID. */
	readonly before?: EntryId;
	readonly limit?: number;
	readonly maxBytes?: number;
}

/** One bounded transcript page with its earlier-page anchor. */
export interface ConversationSnapshotPage extends AgentConversationSnapshot {
	/** Pass as `before` to continue strictly older than the oldest entry in `entries`; null at the oldest visible entry. */
	readonly nextBefore: number | null;
	readonly coverage: ConversationSnapshotCoverage;
}

/** Parse one host snapshot request into bounded page parameters. */
export function parseConversationSnapshotParams(params: RequestParams | undefined): ConversationSnapshotParams {
	const limit = requestInteger(params, "limit");
	const maxBytes = requestInteger(params, "maxBytes");
	return {
		...(params?.before === undefined ? {} : { before: requestRequiredId(params.before, "before") as EntryId }),
		...(limit === undefined ? {} : { limit: boundedLimit(limit, SNAPSHOT_ENTRY_LIMIT, SNAPSHOT_ENTRY_LIMIT) }),
		...(maxBytes === undefined
			? {}
			: { maxBytes: boundedLimit(maxBytes, SNAPSHOT_BYTE_LIMIT, SNAPSHOT_BYTE_LIMIT_MAX) }),
	};
}

/** A storage not yet created has no retained entries and no earlier page. */
export function emptyConversationSnapshot(): ConversationSnapshotPage {
	return snapshotPage(selectSnapshotEntries([], SNAPSHOT_ENTRY_LIMIT, SNAPSHOT_BYTE_LIMIT), undefined);
}

function snapshotPage(selection: SnapshotSelection, before: EntryId | undefined): ConversationSnapshotPage {
	const entries = selection.entries.map((entry) => ({
		...snapshotEntry(entry),
		communication: { state: "unresolved" as const },
	}));
	const first = entries[0];
	const last = entries[entries.length - 1];
	const revision =
		first === undefined || last === undefined
			? `${before === undefined ? "empty" : `before-${before}`}`
			: `${first.id}-${last.id}-${entries.length}`;
	return {
		entries,
		partial: selection.partial,
		revision,
		nextBefore: selection.nextBefore,
		coverage: selection.coverage,
	};
}

async function joinedSnapshotPage(
	selection: SnapshotSelection,
	before: EntryId | undefined,
	reader: CapturedCommunicationReader | undefined,
): Promise<ConversationSnapshotPage> {
	const page = snapshotPage(selection, before);
	if (reader === undefined) return page;
	const views = await reader.views(selection.entries);
	const taskSenders = await reader.taskSenders(selection.entries);
	const revision = `${page.revision}:${createHash("sha256")
		.update(JSON.stringify([views, taskSenders]))
		.digest("hex")}`;
	return {
		...page,
		revision,
		...(taskSenders === undefined ? {} : { taskSenders }),
		entries: page.entries.map((entry, index) => ({
			...entry,
			communication: views[index] ?? { state: "unavailable", reason: "limit" },
		})),
	};
}

/**
 * One page from the conversation's fork-aware history, newest first at the
 * source: the newest entries, or the entries strictly older than `before`.
 * Head markers such as compaction summaries sit where they were written.
 */
async function readHistorySnapshot(
	conversation: Conversation,
	before: EntryId | undefined,
	limit: number,
	maxBytes: number,
	context: Context,
	reader?: CapturedCommunicationReader,
): Promise<ConversationSnapshotPage> {
	const collected: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	let sourceComplete = false;
	for (let page = 0; page < SNAPSHOT_CONTINUATION_PAGES; page++) {
		const result = await conversation.entries(
			before === undefined ? {} : { maxEntryId: (before - 1) as EntryId },
			SNAPSHOT_CONTINUATION_PAGE,
			cursor,
			context,
		);
		collected.push(...result.items);
		cursor = result.next;
		if (cursor === undefined) {
			sourceComplete = true;
			break;
		}
		if (selectSnapshotEntries(collected, limit, maxBytes).partial) break;
	}
	const selection = selectSnapshotEntries(collected, limit, maxBytes);
	const page = await joinedSnapshotPage(selection, before, reader);
	if (!selection.partial && !sourceComplete) {
		// The source has more records, but every visible entry in the scanned
		// window fits: report the bound instead of claiming completeness.
		const oldest = collected[collected.length - 1];
		return {
			...page,
			partial: true,
			nextBefore: oldest?.id ?? null,
			coverage: { ...selection.coverage, complete: false },
		};
	}
	return page;
}

/**
 * One bounded, oldest-first transcript page of the conversation's fork-aware
 * history. Without `before` it reads the newest entries; with `before` it
 * continues strictly older. Hidden kinds are excluded before either bound.
 */
export async function readConversationSnapshotPage(
	harness: Harness,
	conversationId: ConversationId,
	params: ConversationSnapshotParams,
	context: Context,
	storageId?: string,
): Promise<ConversationSnapshotPage> {
	const conversation = await harness.conversation(conversationId, context);
	if (!conversation) throw new Error(`conversation ${conversationId} does not exist`);
	const reader =
		storageId === undefined ? undefined : await captureCommunicationReader(harness, storageId, conversation, context);
	return readHistorySnapshot(
		conversation,
		params.before,
		params.limit ?? SNAPSHOT_ENTRY_LIMIT,
		params.maxBytes ?? SNAPSHOT_BYTE_LIMIT,
		context,
		reader,
	);
}

export async function readReceipts(
	harness: Harness,
	ownerId: string | undefined,
	context: Context,
): Promise<readonly DeliveryReceipt[]> {
	if (!frozenObservations.has(harness)) await settleDeliveries(harness, context);
	const state = frozenObservations.has(harness)
		? await snapshotDeliveryState(harness, context, true)
		: await deliveryState(harness, context, true);
	return Object.values(state.receipts).filter((receipt) => ownerId === undefined || receipt.ownerId === ownerId);
}

interface HistoryPage {
	readonly view: "history" | "branch";
	readonly format?: "compact";
	readonly sessionId: string;
	readonly conversationId: ConversationId;
	readonly entries: readonly DurableEntryRow[];
	readonly nextCursor: Cursor | null;
	readonly order: "newestFirst";
	readonly detail: string;
}

function collectHistoryEntries(
	items: readonly EntryRecord[],
	params: DurableInspectParams,
	remaining: number,
	seen: Set<EntryId>,
	readable: boolean,
): { readonly entries: EntryRecord[]; readonly hitLimit: boolean } {
	const entries: EntryRecord[] = [];
	for (const entry of items) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		if (readable && (entry.kind === "agent.communication" || entry.kind === TASK_SENDER_ENTRY_KIND)) continue;
		if (params.source !== undefined && entrySource(entry.kind) !== params.source) continue;
		entries.push(entry);
		if (entries.length >= remaining) return { entries, hitLimit: true };
	}
	return { entries, hitLimit: false };
}

/** Caller selectors and cursors rejected by the inspection owner, not implementation failures. */
export class InspectionRequestError extends TypeError {}

function inspectionEntries(
	conversation: Conversation,
	query: Parameters<Conversation["entries"]>[0],
	limit: number,
	cursor: Cursor | undefined,
	context: Context,
) {
	if (
		cursor !== undefined &&
		(cursor === null ||
			typeof cursor !== "object" ||
			typeof cursor.after !== "number" ||
			!Number.isSafeInteger(cursor.after) ||
			(cursor.order !== undefined && cursor.order !== "ascending" && cursor.order !== "descending"))
	)
		throw new InspectionRequestError(
			"Invalid storage cursor. Pass the nextCursor of the previous page of the same view and conversation unchanged, or omit cursor to start at the newest entries.",
		);
	return conversation.entries(query, limit, cursor, context);
}

async function scanHistory(
	conversation: Conversation,
	params: DurableInspectParams,
	end: EntryId | undefined,
	limit: number,
	context: Context,
	readable: boolean,
): Promise<{ readonly entries: EntryRecord[]; readonly next: Cursor | undefined }> {
	const scanned: EntryRecord[] = [];
	const seen = new Set<EntryId>();
	let cursor = params.cursor;
	let next: Cursor | undefined;
	for (let page = 0; page < 8; page++) {
		const result = await inspectionEntries(
			conversation,
			end === undefined ? {} : { maxEntryId: end },
			limit - scanned.length,
			cursor,
			context,
		);
		const collected = collectHistoryEntries(result.items, params, limit - scanned.length, seen, readable);
		scanned.push(...collected.entries);
		next = result.next;
		if (collected.hitLimit || next === undefined) break;
		cursor = next;
	}
	return { entries: scanned.slice(0, limit), next };
}

async function readHistoryPage(
	harness: Harness,
	storageId: string,
	conversation: Conversation,
	params: DurableInspectParams,
	view: "history" | "branch",
	context: Context,
): Promise<HistoryPage> {
	const reader =
		view === "history" ? await captureCommunicationReader(harness, storageId, conversation, context) : undefined;
	const limit = boundedLimit(params.limit, HISTORY_LIMIT_DEFAULT, HISTORY_LIMIT_MAX);
	const end =
		view === "branch"
			? (parseEntryId(params.fromId ?? params.entryId) ?? (await currentLeaf(conversation, context)))
			: parseEntryId(params.entryId);
	const scanned = await scanHistory(conversation, params, end, limit, context, view === "history");
	const views = await reader?.views(scanned.entries);
	return {
		view,
		...(view === "history" ? { format: "compact" as const } : {}),
		sessionId: durableIdentity(storageId, conversation.id === 1 ? undefined : conversation.id),
		conversationId: conversation.id,
		entries: scanned.entries.map((entry, index) =>
			view === "branch"
				? rawEntryRow(entry)
				: { ...entryRow(entry), communication: views?.[index] ?? { state: "unresolved" } },
		),
		nextCursor: historyCursor(scanned.next, view, params),
		order: "newestFirst",
		detail:
			view === "branch"
				? "Newest first. Redacted JSON; continue with nextCursor or exact entryId and nextOffset."
				: "Newest first. Compact readable entries; continue with nextCursor. Truncated text and tool parts have markers. Use exact with entryId and offset 0 for full retained redacted JSON.",
	};
}

/** The continuation of a history or branch page, with the view and filters of its read. */
function historyCursor(
	next: Cursor | undefined,
	view: "history" | "branch",
	params: DurableInspectParams,
): Cursor | null {
	if (next === undefined) return null;
	const selectors: Record<string, unknown> = { view };
	if (view === "history" && params.source !== undefined) selectors.source = params.source;
	if (params.entryId !== undefined) selectors.entryId = params.entryId;
	if (view === "branch" && params.fromId !== undefined) selectors.fromId = params.fromId;
	return { ...next, ...selectors } as Cursor;
}

async function currentLeaf(conversation: Conversation, context: Context): Promise<EntryId | undefined> {
	return (await conversation.entries({}, 1, undefined, context)).items[0]?.id;
}

interface ExactPage {
	readonly view: "exact";
	readonly sessionId: string;
	readonly conversationId: ConversationId;
	readonly entryId: EntryId;
	readonly offset: number;
	readonly text: string;
	readonly nextOffset: number | null;
	readonly truncated: boolean;
	readonly omissions?: EntryOmissions;
}

/** Why an entry ID does not select an entry of this conversation, and which call reaches the entry. */
async function entryNotVisible(
	harness: Harness,
	storageId: string,
	conversation: Conversation,
	entryId: EntryId,
	context: Context,
): Promise<Error> {
	const stored = await harness.commit((tx) => tx.entry(entryId), context);
	const reason =
		stored === undefined
			? `storage ${storageId} holds no entry ${entryId}. An entry ID is valid only with the sessionId of the conversation whose activity, history or search view returned it; a call without sessionId reads the calling conversation.`
			: stored.conversationId === conversation.id
				? "it is outside the retained history of this conversation."
				: `it belongs to conversation ${stored.conversationId} of this storage. Repeat the call with sessionId ${durableIdentity(storageId, stored.conversationId === 1 ? undefined : stored.conversationId)}.`;
	return new Error(`entry ${entryId} is not visible from conversation ${conversation.id}: ${reason}`);
}

async function readExact(
	harness: Harness,
	storageId: string,
	conversation: Conversation,
	params: DurableInspectParams,
	context: Context,
): Promise<ExactPage> {
	const entryId = parseEntryId(params.entryId);
	if (entryId === undefined) throw new TypeError("exact inspection requires entryId");
	const page = await conversation.entries({ minEntryId: entryId, maxEntryId: entryId }, 1, undefined, context);
	const entry = page.items[0];
	if (entry === undefined || entry.id !== entryId)
		throw await entryNotVisible(harness, storageId, conversation, entryId, context);
	const projected = projectEntry(entry);
	const cut = fragment(projected.text, params.offset ?? 0, ENTRY_PAGE_UNITS);
	return {
		view: "exact",
		sessionId: durableIdentity(storageId, conversation.id === 1 ? undefined : conversation.id),
		conversationId: conversation.id,
		entryId,
		offset: cut.start,
		text: cut.text,
		nextOffset: cut.nextOffset,
		truncated: cut.truncated,
		...(projected.omissions === undefined ? {} : { omissions: projected.omissions }),
	};
}

interface SearchMatch {
	readonly entryId: EntryId;
	readonly kind: string;
	readonly source: DurableEntrySource;
	readonly matchOffset: number;
	readonly excerpt: string;
	readonly excerptText: string;
	readonly truncated: boolean;
}

interface SearchCursor {
	readonly cursor: Cursor | null;
	readonly skip: number;
	readonly scannedBytes: number;
}

interface SearchPage {
	readonly view: "search";
	readonly sessionId: string;
	readonly conversationId: ConversationId;
	readonly matches: readonly SearchMatch[];
	readonly nextCursor: SearchCursor | null;
	readonly coverage: { readonly scannedEntries: number; readonly scannedBytes: number; readonly complete: boolean };
	readonly detail: string;
}

interface SearchScan {
	readonly matches: readonly SearchMatch[];
	readonly nextCursor: SearchCursor | null;
	readonly complete: boolean;
	readonly scannedEntries: number;
	readonly scannedBytes: number;
}

function searchMatch(entry: EntryRecord, text: string, query: string): SearchMatch | undefined {
	const at = text.indexOf(query);
	if (at < 0) return undefined;
	const cut = fragment(text, at, 512);
	return {
		entryId: entry.id,
		kind: entry.kind,
		source: entrySource(entry.kind),
		matchOffset: at,
		excerpt: cut.text,
		excerptText: cut.text,
		truncated: cut.truncated,
	};
}

function scanSearchEntry(
	entry: EntryRecord,
	params: DurableInspectParams,
	query: string,
): { readonly bytes: number; readonly match?: SearchMatch } {
	const text = searchableText(entry);
	const bytes = Buffer.byteLength(text, "utf8");
	if (params.source !== undefined && entrySource(entry.kind) !== params.source) return { bytes };
	const match = searchMatch(entry, text, query);
	return match === undefined ? { bytes } : { bytes, match };
}

interface SearchPageScan {
	readonly scannedEntries: number;
	readonly scannedBytes: number;
	/** Continuation inside this page after a match limit stopped the scan. */
	readonly resume: SearchCursor | null;
}

function scanSearchPage(
	items: readonly EntryRecord[],
	params: DurableInspectParams,
	query: string,
	startSkip: number,
	maxMatches: number,
	budget: number,
	matches: SearchMatch[],
	pageCursor: Cursor | undefined,
	priorBytes: number,
): SearchPageScan {
	let scannedEntries = 0;
	let scannedBytes = 0;
	for (let index = startSkip; index < items.length && scannedEntries < budget; index++) {
		const entry = items[index];
		if (entry === undefined) continue;
		scannedEntries++;
		const scan = scanSearchEntry(entry, params, query);
		scannedBytes += scan.bytes;
		if (scan.match !== undefined) matches.push(scan.match);
		if (matches.length >= maxMatches || scannedEntries >= budget) {
			return {
				scannedEntries,
				scannedBytes,
				resume: { cursor: pageCursor ?? null, skip: index + 1, scannedBytes: priorBytes + scannedBytes },
			};
		}
	}
	return { scannedEntries, scannedBytes, resume: null };
}

function searchCursor(value: unknown): SearchCursor | null {
	if (value === undefined) return null;
	const fail = (): never => {
		throw new InspectionRequestError(
			"Invalid search cursor; pass the complete nextCursor object unchanged as cursor, including cursor, skip, and scannedBytes",
		);
	};
	if (value === null || typeof value !== "object" || Array.isArray(value)) return fail();
	const prior = value as Record<string, unknown>;
	if (
		Object.keys(prior).length !== 3 ||
		!Object.hasOwn(prior, "cursor") ||
		!Number.isSafeInteger(prior.skip) ||
		Number(prior.skip) < 0 ||
		Number(prior.skip) > 32 ||
		!Number.isSafeInteger(prior.scannedBytes) ||
		Number(prior.scannedBytes) < 0
	)
		return fail();
	const cursor = prior.cursor;
	if (
		cursor !== null &&
		(typeof cursor !== "object" ||
			Array.isArray(cursor) ||
			!Number.isSafeInteger((cursor as Cursor).after) ||
			((cursor as Cursor).order !== undefined &&
				(cursor as Cursor).order !== "ascending" &&
				(cursor as Cursor).order !== "descending"))
	)
		return fail();
	return prior as unknown as SearchCursor;
}

async function scanSearch(
	conversation: Conversation,
	params: DurableInspectParams,
	query: string,
	maxMatches: number,
	context: Context,
): Promise<SearchScan> {
	const prior = searchCursor(params.cursor);
	let cursor: Cursor | undefined = prior?.cursor ?? undefined;
	let skip = prior?.skip ?? 0;
	let scannedBytes = 0;
	let scannedEntries = 0;
	const matches: SearchMatch[] = [];
	let complete = false;
	let resume: SearchCursor | null = null;
	while (scannedEntries < SEARCH_SCAN_LIMIT_DEFAULT && matches.length < maxMatches) {
		const pageCursor = cursor;
		const page = await inspectionEntries(
			conversation,
			{},
			Math.min(32, SEARCH_SCAN_LIMIT_DEFAULT - scannedEntries),
			pageCursor,
			context,
		);
		if (page.items.length === 0) {
			complete = true;
			break;
		}
		const pageScan = scanSearchPage(
			page.items,
			params,
			query,
			skip,
			maxMatches,
			SEARCH_SCAN_LIMIT_DEFAULT - scannedEntries,
			matches,
			pageCursor,
			scannedBytes,
		);
		scannedEntries += pageScan.scannedEntries;
		scannedBytes += pageScan.scannedBytes;
		if (pageScan.resume !== null) {
			resume = pageScan.resume;
			break;
		}
		skip = 0;
		cursor = page.next;
		if (cursor === undefined) {
			complete = true;
			break;
		}
	}
	return {
		matches,
		nextCursor: resume ?? (complete ? null : { cursor: cursor ?? null, skip, scannedBytes }),
		complete,
		scannedEntries,
		scannedBytes,
	};
}

async function readSearch(
	storageId: string,
	conversation: Conversation,
	params: DurableInspectParams,
	context: Context,
): Promise<SearchPage> {
	if (params.query === undefined || params.query === "") throw new TypeError("search inspection requires query");
	const maxMatches = boundedLimit(params.limit, SEARCH_MATCH_LIMIT_DEFAULT, SEARCH_MATCH_LIMIT_MAX);
	const scan = await scanSearch(conversation, params, params.query, maxMatches, context);
	return {
		view: "search",
		sessionId: durableIdentity(storageId, conversation.id === 1 ? undefined : conversation.id),
		conversationId: conversation.id,
		matches: scan.matches,
		nextCursor: scan.nextCursor,
		coverage: { scannedEntries: scan.scannedEntries, scannedBytes: scan.scannedBytes, complete: scan.complete },
		detail:
			"Case-sensitive literal match over entry kind, message text, visible thinking, and tool names. Signatures, images, redacted thinking, arguments, and arbitrary data are excluded. Repeat query and nextCursor to continue.",
	};
}

interface TurnRow {
	readonly entries: readonly DurableEntryRow[];
}

/** Owner metadata for the activity view; null and empty fields mean a cold snapshot. */
export interface DurableActivityMetadata {
	/** Who holds the storage writer claim: `here` for the live host, otherwise the caller's classification. */
	readonly owner: "here" | "unavailable" | "unknown";
	/** True only when this process is the live writer; false for a cold snapshot. */
	readonly live: boolean;
	readonly operation: number | null;
	readonly runningTools: readonly {
		readonly toolCallId: string;
		readonly name: string;
		readonly taskId?: number;
		readonly parentToolCallId?: string;
		readonly parentTaskId?: number;
		/** Assistant tool-call commit time; predates execution, so it is not a start time. */
		readonly issuedAt?: string;
		readonly elapsedMs?: number;
		/** Basis of `elapsedMs` when present. */
		readonly elapsedFrom?: "tool-call-entry";
	}[];
	readonly pending: number | null;
	readonly streamedText?: string;
	readonly lastError?: string;
	readonly compactionFailure?: DashboardCompactionFailure;
	readonly autoRetry?: DashboardAutoRetry;
}

interface ActivityPage {
	readonly view: "activity";
	readonly format: "compact";
	readonly sessionId: string;
	readonly conversationId: ConversationId;
	readonly turns: readonly TurnRow[];
	readonly nextCursor: Cursor | null;
	readonly metadata: DurableActivityMetadata;
	readonly coverage: {
		readonly scannedEntries: number;
		readonly scannedBytes: number;
		readonly complete: boolean;
		readonly entryLimitReached: boolean;
		/** The scan stopped at its own byte bound. */
		readonly scanByteLimitReached: boolean;
		/** The digest byte bound dropped rows. */
		readonly byteLimitReached: boolean;
		/** Exact serialized size of this whole page, this field included. */
		readonly bytes: number;
		/** Rows dropped from the digest by the byte bound. */
		readonly omittedEntries: number;
	};
	readonly detail: string;
}

/** Options the live host adds to inspection; a cold snapshot uses the defaults. */
export interface DurableInspectionOptions {
	/** Live writer: include owner metadata derived from LiveDoc and the inbox. */
	readonly live?: boolean;
	/** Writer-claim classification for the activity metadata owner. */
	readonly owner?: "here" | "unavailable" | "unknown";
	readonly retryMaxAttempts?: number;
	readonly now?: number;
}

interface ActivityScan {
	readonly collected: readonly EntryRecord[];
	readonly complete: boolean;
	readonly scannedEntries: number;
	readonly scannedBytes: number;
}

/** Activity continuation cursor: resume strictly older than this entry. */
function activityAfter(cursor: Cursor | undefined): EntryId | undefined {
	const value = cursor?.after;
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? (value as EntryId) : undefined;
}

async function scanActivity(
	conversation: Conversation,
	params: DurableInspectParams,
	turnLimit: number,
	context: Context,
): Promise<ActivityScan> {
	const collected: EntryRecord[] = [];
	const after = activityAfter(params.cursor);
	let cursor: Cursor | undefined = after === undefined ? params.cursor : undefined;
	let complete = false;
	let scannedEntries = 0;
	let scannedBytes = 0;
	// Collect newest-first until one more than the requested turn count or either bound.
	while (scannedEntries < ACTIVITY_SCAN_ENTRIES && scannedBytes < ACTIVITY_SCAN_BYTES) {
		const page = await inspectionEntries(
			conversation,
			after === undefined ? {} : { maxEntryId: (after - 1) as EntryId },
			32,
			cursor,
			context,
		);
		collected.push(...page.items);
		scannedEntries += page.items.length;
		for (const entry of page.items) scannedBytes += Buffer.byteLength(searchableText(entry), "utf8");
		cursor = page.next;
		if (cursor === undefined) {
			complete = true;
			break;
		}
		const users = collected.reduce((count, entry) => count + (isInputKind(entry.kind) ? 1 : 0), 0);
		if (users > turnLimit) break;
	}
	return { collected, complete, scannedEntries, scannedBytes };
}

/** Group oldest-first: every operator or Agent input starts a turn. */
function groupActivityTurns(collected: readonly EntryRecord[]): EntryRecord[][] {
	const turns: EntryRecord[][] = [];
	for (const entry of [...collected].reverse()) {
		let turn = turns[turns.length - 1];
		if (isInputKind(entry.kind) || turn === undefined) {
			turn = [];
			turns.push(turn);
		}
		turn.push(entry);
	}
	return turns;
}

async function activityMetadata(
	harness: Harness,
	conversation: Conversation,
	options: DurableInspectionOptions,
	context: Context,
): Promise<DurableActivityMetadata> {
	if (options.live !== true) {
		return { owner: options.owner ?? "unavailable", live: false, operation: null, runningTools: [], pending: null };
	}
	const live = await harness.snapshot(LiveDoc, conversation.id, context);
	const inbox = await harness.snapshot(InboxDoc, conversation.id, context);
	const now = options.now ?? Date.now();
	const issuedAt = live?.generation?.message?.timestamp;
	// The assistant tool-call timestamp predates execution; it is an issue time, not a start time.
	// A running call without a committed generation message is still real work, listed without times.
	const runningTools = [
		...(live?.tools ?? [])
			.filter((tool) => tool.status !== "done")
			.map((tool) => ({
				toolCallId: tool.callId,
				name: tool.name,
				...(tool.taskId === undefined ? {} : { taskId: tool.taskId }),
				...(issuedAt === undefined
					? {}
					: {
							issuedAt: new Date(issuedAt).toISOString(),
							elapsedMs: Math.max(0, now - issuedAt),
							elapsedFrom: "tool-call-entry" as const,
						}),
			})),
		...(live?.nestedTools ?? [])
			.filter((tool) => tool.status !== "done")
			.map((tool) => ({
				toolCallId: tool.callId,
				name: tool.name,
				taskId: tool.taskId,
				parentToolCallId: tool.parentCallId,
				parentTaskId: tool.parentTaskId,
			})),
	];
	const health = dashboardHealth(
		live,
		blockedTasks(await harness.inspect(context), conversation.id, frozenObservations.has(harness)),
		now,
		options.retryMaxAttempts,
	);
	const streamedText = live?.generation?.message === undefined ? undefined : textOfMessage(live.generation.message);
	return {
		owner: "here",
		live: true,
		operation: live?.run?.taskId ?? null,
		runningTools,
		pending: inbox === undefined ? null : inbox.items.length,
		...(streamedText === undefined || streamedText === "" ? {} : { streamedText }),
		...(health?.lastError === undefined ? {} : { lastError: health.lastError }),
		...(health?.compactionFailure === undefined ? {} : { compactionFailure: health.compactionFailure }),
		...(health?.autoRetry === undefined ? {} : { autoRetry: health.autoRetry }),
	};
}

interface ActivityRow {
	readonly turnIndex: number;
	readonly entryIndex: number;
	readonly failure: boolean;
	readonly row: DurableEntryRow;
}

interface ActivityCoverage {
	scannedEntries: number;
	scannedBytes: number;
	complete: boolean;
	entryLimitReached: boolean;
	scanByteLimitReached: boolean;
	byteLimitReached: boolean;
	bytes: number;
	omittedEntries: number;
	metadataTruncated: boolean;
}

interface ActivityBase {
	readonly view: "activity";
	readonly format: "compact";
	readonly sessionId: string;
	readonly conversationId: ConversationId;
	readonly nextCursor: Cursor | null;
	readonly metadata: DurableActivityMetadata;
	readonly detail: string;
}

interface ActivityDraft extends ActivityBase {
	turns: TurnRow[];
	coverage: ActivityCoverage;
}

const activityBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** Surrogate-safe truncation of one metadata text field. */
function boundMetadataText(value: string, units: number): string {
	if (value.length <= units) return value;
	let end = units;
	const code = value.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	return value.slice(0, end);
}

/** Final marker for an error body that cannot fit even at the smallest bound. */
const ACTIVITY_METADATA_OMISSION = "[omitted: activity metadata exceeded the digest bound]";

/** Shrink the error bodies to one bound; fields stay present. */
function shrinkMetadataErrors(metadata: DurableActivityMetadata, units: number): DurableActivityMetadata {
	return {
		...metadata,
		...(metadata.lastError === undefined ? {} : { lastError: boundMetadataText(metadata.lastError, units) }),
		...(metadata.compactionFailure === undefined
			? {}
			: {
					compactionFailure: {
						...metadata.compactionFailure,
						...(metadata.compactionFailure.errorMessage === undefined
							? {}
							: { errorMessage: boundMetadataText(metadata.compactionFailure.errorMessage, units) }),
					},
				}),
		...(metadata.autoRetry === undefined
			? {}
			: {
					autoRetry: { ...metadata.autoRetry, errorMessage: boundMetadataText(metadata.autoRetry.errorMessage, units) },
				}),
	};
}

/** Replace every error body with the final omission marker. */
function omitMetadataErrors(metadata: DurableActivityMetadata): DurableActivityMetadata {
	return {
		...metadata,
		...(metadata.lastError === undefined ? {} : { lastError: ACTIVITY_METADATA_OMISSION }),
		...(metadata.compactionFailure === undefined
			? {}
			: { compactionFailure: { ...metadata.compactionFailure, errorMessage: ACTIVITY_METADATA_OMISSION } }),
		...(metadata.autoRetry === undefined
			? {}
			: { autoRetry: { ...metadata.autoRetry, errorMessage: ACTIVITY_METADATA_OMISSION } }),
	};
}

/**
 * Shrink metadata until `fits` accepts it. Streaming text shrinks and drops
 * first, then running-tool rows; error bodies shrink last, so `lastError`,
 * `compactionFailure`, and `autoRetry` survive a metadata-only overflow.
 */
export function reduceActivityMetadata(
	metadata: DurableActivityMetadata,
	fits: (candidate: DurableActivityMetadata) => boolean,
): { readonly metadata: DurableActivityMetadata; readonly truncated: boolean } {
	if (fits(metadata)) return { metadata, truncated: false };
	let current = metadata;
	if (current.streamedText !== undefined) {
		current = { ...current, streamedText: boundMetadataText(current.streamedText, 512) };
		if (!fits(current)) {
			const { streamedText: _dropped, ...withoutStream } = current;
			current = withoutStream as DurableActivityMetadata;
		}
	}
	if (current.runningTools.length > ACTIVITY_METADATA_TOOL_LIMIT && !fits(current))
		current = { ...current, runningTools: current.runningTools.slice(0, ACTIVITY_METADATA_TOOL_LIMIT) };
	if (current.runningTools.length > 0 && !fits(current)) current = { ...current, runningTools: [] };
	for (const units of [1024, 256, 64]) {
		if (fits(current)) break;
		current = shrinkMetadataErrors(current, units);
	}
	if (!fits(current)) current = omitMetadataErrors(current);
	return { metadata: current, truncated: true };
}

/** True for an assistant error or abort, or an error tool result. */
function isFailureEntry(entry: EntryRecord): boolean {
	for (const message of entry.model ?? []) {
		if (message.role === "toolResult" && message.isError === true) return true;
		if (
			message.role === "assistant" &&
			(message.stopReason === "error" || message.stopReason === "aborted" || message.errorMessage !== undefined)
		)
			return true;
	}
	return false;
}

/** Rebuild the turn structure newest-first from selected rows in chronological order. */
function activityTurns(rows: readonly ActivityRow[]): TurnRow[] {
	const ordered = [...rows].sort(
		(left, right) => left.turnIndex - right.turnIndex || left.entryIndex - right.entryIndex,
	);
	const turns: { turnIndex: number; entries: DurableEntryRow[] }[] = [];
	for (const row of ordered) {
		let current = turns[turns.length - 1];
		if (current === undefined || current.turnIndex !== row.turnIndex) {
			current = { turnIndex: row.turnIndex, entries: [] };
			turns.push(current);
		}
		current.entries.push(row.row);
	}
	return turns.map((turn) => ({ entries: turn.entries })).reverse();
}

function activityDraft(
	base: ActivityBase,
	scan: ActivityScan,
	rows: readonly ActivityRow[],
	totalRows: number,
	metadataTruncated: boolean,
	hasOlder: boolean,
): ActivityDraft {
	const omittedEntries = totalRows - rows.length;
	return {
		...base,
		turns: activityTurns(rows),
		coverage: {
			scannedEntries: scan.scannedEntries,
			scannedBytes: scan.scannedBytes,
			complete: scan.complete && !hasOlder && omittedEntries === 0 && !metadataTruncated,
			entryLimitReached: scan.scannedEntries >= ACTIVITY_SCAN_ENTRIES,
			scanByteLimitReached: scan.scannedBytes >= ACTIVITY_SCAN_BYTES,
			byteLimitReached: omittedEntries > 0 || metadataTruncated,
			bytes: 0,
			omittedEntries,
			metadataTruncated,
		},
	};
}

/** Set coverage.bytes to the stable size of the whole draft. */
function finalizedActivity(draft: ActivityDraft): ActivityDraft {
	let bytes = 0;
	for (;;) {
		draft.coverage.bytes = bytes;
		const next = activityBytes(draft);
		if (next === bytes) return draft;
		bytes = next;
	}
}

function activityCandidates(groups: readonly (readonly EntryRecord[])[]): ActivityRow[] {
	const candidates: ActivityRow[] = [];
	for (let turnIndex = 0; turnIndex < groups.length; turnIndex++) {
		const entries = groups[turnIndex] ?? [];
		for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
			const entry = entries[entryIndex];
			if (entry === undefined) continue;
			candidates.push({
				turnIndex,
				entryIndex,
				failure: isFailureEntry(entry),
				row: entryRow(entry, ENTRY_PREVIEW_UNITS),
			});
		}
	}
	return candidates;
}

/** Failure rows first, then ordinary rows, each newest-first when it still fits. */
function selectActivityRows(ranked: readonly ActivityRow[], fits: (rows: ActivityRow[]) => boolean): ActivityRow[] {
	const kept: ActivityRow[] = [];
	for (const row of ranked) {
		if (!row.failure) continue;
		const candidate = [...kept, row];
		if (fits(candidate)) kept.push(row);
	}
	for (const row of ranked) {
		if (row.failure) continue;
		const candidate = [...kept, row];
		if (fits(candidate)) kept.push(row);
	}
	return kept;
}

/** Drop the oldest ordinary row, or the oldest row when only failures remain. */
function dropOldestOrdinary(kept: ActivityRow[]): void {
	for (let index = kept.length - 1; index >= 0; index--) {
		const row = kept[index];
		if (row !== undefined && !row.failure) {
			kept.splice(index, 1);
			return;
		}
	}
	kept.pop();
}

/** Finalize and, if the fixed point exceeds the bound, drop rows until it holds. */
function boundedActivity(
	base: ActivityBase,
	scan: ActivityScan,
	candidates: readonly ActivityRow[],
	kept: ActivityRow[],
	metadataTruncated: boolean,
	hasOlder: boolean,
): ActivityDraft {
	let final = finalizedActivity(activityDraft(base, scan, kept, candidates.length, metadataTruncated, hasOlder));
	while (activityBytes(final) > ACTIVITY_DIGEST_BYTES && kept.length > 0) {
		dropOldestOrdinary(kept);
		final = finalizedActivity(activityDraft(base, scan, kept, candidates.length, metadataTruncated, hasOlder));
	}
	return final;
}

async function readActivity(
	harness: Harness,
	storageId: string,
	conversation: Conversation,
	params: DurableInspectParams,
	options: DurableInspectionOptions,
	context: Context,
): Promise<ActivityPage> {
	const reader = await captureCommunicationReader(harness, storageId, conversation, context);
	const turnLimit = boundedLimit(params.limit, ACTIVITY_TURN_LIMIT_DEFAULT, ACTIVITY_TURN_LIMIT_MAX);
	const scan = await scanActivity(conversation, params, turnLimit, context);
	const allGroups = groupActivityTurns(
		scan.collected.filter((entry) => entry.kind !== "agent.communication" && entry.kind !== TASK_SENDER_ENTRY_KIND),
	);
	const groups = allGroups.slice(-turnLimit);
	const candidates = activityCandidates(groups);
	const oldestSelected = groups[0]?.[0] ?? scan.collected[scan.collected.length - 1];
	const hasOlder = allGroups.length > turnLimit || !scan.complete;
	const baseFor = (metadata: DurableActivityMetadata): ActivityBase => ({
		view: "activity",
		format: "compact",
		sessionId: durableIdentity(storageId, conversation.id === 1 ? undefined : conversation.id),
		conversationId: conversation.id,
		nextCursor:
			oldestSelected === undefined || !hasOlder ? null : ({ after: oldestSelected.id, view: "activity" } as Cursor),
		metadata,
		detail:
			"Newest turns first. Compact readable entries; exact with entryId and offset 0 returns retained redacted JSON. Failure rows take priority within the digest bound; nextCursor resumes older turns and unfinished scans only, not rows dropped by the bound. Use history for those rows.",
	});
	// A metadata-only overflow must fit before any row is considered.
	const reduced = reduceActivityMetadata(
		await activityMetadata(harness, conversation, options, context),
		(candidate) =>
			activityBytes(activityDraft(baseFor(candidate), scan, [], candidates.length, false, hasOlder)) <=
			ACTIVITY_DIGEST_SELECT_BYTES,
	);
	const base = baseFor(reduced.metadata);
	const ranked = [...candidates].reverse();
	const kept = selectActivityRows(
		ranked,
		(rows) =>
			activityBytes(activityDraft(base, scan, rows, candidates.length, reduced.truncated, hasOlder)) <=
			ACTIVITY_DIGEST_SELECT_BYTES,
	);
	const result = boundedActivity(base, scan, candidates, kept, reduced.truncated, hasOlder);
	const records = new Map(scan.collected.map((entry) => [entry.id, entry]));
	const rows = result.turns.flatMap((turn) => turn.entries);
	const views = await reader.views(rows.map((row) => records.get(row.id) as EntryRecord));
	let index = 0;
	result.turns = result.turns.map((turn) => ({
		...turn,
		entries: turn.entries.map((row) => ({ ...row, communication: views[index++] ?? { state: "unresolved" } })),
	}));
	return finalizedActivity(result);
}

interface ResultPage {
	readonly view: "result";
	readonly sessionId: string;
	readonly conversationId: ConversationId;
	readonly submissionId?: SubmissionId;
	readonly status: SubmissionRecord["status"] | "unavailable";
	readonly requestId?: string;
	readonly operationId?: string;
	readonly entryId?: EntryId;
	readonly answerEntryId?: EntryId;
	readonly reason?: string;
	readonly answer?: string;
	readonly offset?: number;
	readonly nextOffset?: number | null;
	readonly truncated?: boolean;
	readonly answerContinuation?: AnswerContinuation;
	readonly receiptGroup?: ReceiptGroup;
	readonly work?: ResultWork;
	readonly finalReport?: FinalReportPage;
	readonly finalReportContinuation?: FinalReportRead;
	readonly providerBlock?: ProviderBlockFact;
	readonly recoveryOf?: string;
	readonly usage: UsageState;
}

/**
 * Declared work of the selected request; the final report is separate from the answer. `answer` and
 * `label` mark an existing answer as a state note, so an input without an answer carries neither.
 */
interface ResultWork {
	readonly state: "open" | "closed";
	readonly answer?: "state-note";
	readonly label?: string;
	readonly finalReport?: FinalReportFact;
}
interface FinalReportPage {
	readonly requestId: string;
	readonly ownerId: string;
	readonly status?: FinalReportFact["status"];
	readonly text: string;
	readonly length: number;
	readonly offset: number;
	readonly nextOffset: number | null;
	readonly truncated: boolean;
}

type InputRecord = Extract<SubmissionRecord, { type: "input" }>;

function resultWork(work: RequestWork, record: InputRecord): ResultWork {
	return {
		state: work.work,
		...(record.status === "done" ? { answer: "state-note" as const, label: work.label } : {}),
		...(work.work === "closed" ? { finalReport: work.finalReport } : {}),
	};
}

/**
 * Declared work of the selected input in any status. The close of a work item retains its final report,
 * and that close needs no answer: the input can still be placed, or can end unanswered afterwards.
 */
async function selectedWork(
	harness: Harness,
	storageId: string,
	record: InputRecord,
	context: Context,
): Promise<RequestWork | undefined> {
	if (record.requestId === undefined) return undefined;
	const ownerId = (await snapshotReceipt(harness, record.id, context))?.ownerId;
	return requestWork({ harness, context }, storageId, record.conversationId, {
		requestId: record.requestId,
		submissionId: record.id,
		...(ownerId === undefined ? {} : { ownerId }),
	});
}

function inputEntryIds(record: InputRecord): Pick<ResultPage, "entryId" | "answerEntryId"> {
	return {
		...optionalParam("entryId", record.entry),
		...(record.status === "done" ? { answerEntryId: record.answer } : {}),
	};
}

/**
 * One page of the retained final report; the answer and the receipt group stay on their own pages. The
 * retained report decides the page, and `status` stays the status of the input.
 */
function finalReportPage(
	base: ResultPage,
	record: InputRecord,
	work: RequestWork | undefined,
	offset: number,
): ResultPage {
	const identity = { ...base, ...inputEntryIds(record) };
	const request = `Request ${record.requestId ?? `of submission ${record.id}`}`;
	if (work === undefined)
		throw new InspectionRequestError(
			record.status === "done"
				? `${request} declared no work: its answer is its result, and no final report exists`
				: `${request} has no closed declared work, so no final report exists; its input is ${record.status}`,
		);
	if (work.work === "open")
		return boundedResult({
			...identity,
			work: resultWork(work, record),
			reason: "The declared work of this request is open; its final report does not exist yet",
		});
	const text = work.report?.message;
	if (text === undefined)
		return boundedResult({
			...identity,
			work: resultWork(work, record),
			reason: `Final report ${work.finalReport.requestId} is not retained for ${work.finalReport.ownerId}`,
		});
	if (offset > text.length)
		throw new RangeError(
			`result offset exceeds the retained final report length: the report has ${text.length} units. Continue with the nextOffset of the previous page, or use offset 0 for the first page.`,
		);
	const { requestId, ownerId, status } = work.finalReport;
	const declared = resultWork(work, record);
	return fitResultBody(text, offset, (cut) => ({
		...identity,
		work: declared,
		finalReport: {
			requestId,
			ownerId,
			...(status === undefined ? {} : { status }),
			text: cut.text,
			length: text.length,
			offset: cut.start,
			nextOffset: cut.nextOffset,
			truncated: cut.truncated,
		},
		...(cut.nextOffset === null
			? {}
			: { finalReportContinuation: { ...work.finalReport.read, offset: cut.nextOffset } }),
	}));
}

interface ResultSelection {
	readonly record?: SubmissionRecord;
	readonly operationId?: string;
	readonly reason?: string;
}
async function resultSubmission(
	harness: Harness,
	submissionId: SubmissionId,
	context: Context,
): Promise<SubmissionRecord | undefined> {
	return (await harness.submission(submissionId, context))?.status(context);
}
function verifyResultSelectors(
	record: SubmissionRecord | undefined,
	conversation: Conversation,
	params: DurableInspectParams,
): void {
	if (record === undefined) return;
	if (record.conversationId !== conversation.id)
		throw new InspectionRequestError(
			`durable submission ${record.id} belongs to conversation ${record.conversationId}`,
		);
	if (params.requestId !== undefined && record.requestId !== params.requestId)
		throw new InspectionRequestError("requestId and the other result selectors select different native submissions");
	if (params.entryId !== undefined && (!("entry" in record) || record.entry !== params.entryId))
		throw new InspectionRequestError("entryId does not match the selected native submission");
}
async function operationResult(
	harness: Harness,
	conversation: Conversation,
	params: DurableInspectParams,
	record: SubmissionRecord | undefined,
	context: Context,
): Promise<ResultSelection> {
	if (params.operationId === undefined) return { ...(record === undefined ? {} : { record }) };
	const receipts = await readReceipts(harness, undefined, context);
	const selected = record?.id ?? params.submissionId;
	const matches = (receipt: (typeof receipts)[number]) =>
		receipt.operationId === params.operationId && receipt.conversationId === conversation.id;
	const found = receipts.find(
		(receipt) => matches(receipt) && (selected === undefined || receipt.submissionId === selected),
	);
	if (found !== undefined)
		return {
			record: record ?? (await resultSubmission(harness, found.submissionId, context)),
			operationId: params.operationId,
		};
	if (receipts.some(matches))
		throw new InspectionRequestError("operationId and the other result selectors select different native submissions");
	return { reason: "No retained receipt matches the operationId in this conversation" };
}
async function resultTarget(
	harness: Harness,
	conversation: Conversation,
	params: DurableInspectParams,
	context: Context,
): Promise<ResultSelection> {
	if (params.submissionId === undefined && params.requestId === undefined && params.operationId === undefined)
		throw new TypeError("result inspection requires submissionId, requestId or operationId");
	const requestId = params.requestId;
	let record =
		requestId === undefined
			? undefined
			: await harness.commit((tx) => tx.submissionByRequest(conversation.id, requestId), context);
	if (params.submissionId !== undefined) {
		if (record !== undefined && record.id !== params.submissionId)
			throw new InspectionRequestError("requestId and submissionId select different native submissions");
		record ??= await resultSubmission(harness, params.submissionId, context);
	}
	verifyResultSelectors(record, conversation, params);
	const target = await operationResult(harness, conversation, params, record, context);
	verifyResultSelectors(target.record, conversation, params);
	return target;
}

async function resultAnswer(
	harness: Harness,
	answerEntryId: EntryId,
	context: Context,
): Promise<{ readonly answer?: string; readonly reason?: string }> {
	const answer = await harness.commit((tx) => tx.entry(AssistantEntry, answerEntryId), context);
	return answer === undefined
		? { reason: `durable answer entry ${answerEntryId} is not retained` }
		: { answer: assistantTextOf(answer.model) };
}

function fitsResult(page: ResultPage): boolean {
	return Buffer.byteLength(JSON.stringify(page), "utf8") <= RESULT_PAGE_BYTES;
}

function boundedResult(page: ResultPage): ResultPage {
	if (!fitsResult(page))
		throw new InspectionRequestError(
			`Result identity, body and receipt metadata exceed the ${RESULT_PAGE_BYTES}-byte response limit`,
		);
	return page;
}

interface ResultCut {
	readonly text: string;
	readonly start: number;
	readonly nextOffset: number | null;
	readonly truncated: boolean;
}

function resultBoundary(text: string, index: number): number {
	const before = text.charCodeAt(index - 1);
	const after = text.charCodeAt(index);
	return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? index - 1 : index;
}

function resultCut(text: string, start: number, end: number): ResultCut {
	return {
		text: text.slice(start, end),
		start,
		nextOffset: end < text.length ? end : null,
		truncated: end < text.length,
	};
}

function fitResultBody(text: string, offset: number, draft: (cut: ResultCut) => ResultPage): ResultPage {
	const start = resultBoundary(text, offset);
	const end = resultBoundary(text, Math.min(text.length, start + RESULT_PAGE_UNITS));
	const largest = draft(resultCut(text, start, end));
	if (fitsResult(largest)) return largest;

	// Try the largest cut first: a terminal page can fit even when an earlier cut with a continuation does not.
	// Smaller cuts all include a continuation, so their serialized size grows monotonically with the prefix.
	let low = start + 1;
	let high = end - 1;
	let best: ResultPage | undefined;
	while (low <= high) {
		const mid = Math.floor((low + high) / 2);
		const boundary = resultBoundary(text, mid);
		if (boundary === start) {
			low = mid + 1;
			continue;
		}
		const page = draft(resultCut(text, start, boundary));
		if (fitsResult(page)) {
			best = page;
			low = mid + 1;
		} else high = mid - 1;
	}
	return best ?? boundedResult(largest);
}

async function resultReceiptGroup(
	harness: Harness,
	storageId: string,
	record: SubmissionRecord,
	base: ResultPage,
	cursor: string | undefined,
	context: Context,
): Promise<ReceiptGroup | undefined> {
	let receipt = await snapshotReceipt(harness, record.id, context);
	const continuingAnswer = (base.offset ?? 0) > 0 && receipt !== undefined;
	if (cursor === undefined && !continuingAnswer && !frozenObservations.has(harness)) {
		await settleDeliveries(harness, context, null);
		receipt ??= await snapshotReceipt(harness, record.id, context);
	}
	if (receipt === undefined) {
		if (cursor !== undefined) throw new InspectionRequestError("No retained receipt matches the selected result");
		return undefined;
	}
	return harness.commit(async (tx) => {
		const selected = await retainedReceipt(tx, record.id);
		if (selected === undefined) throw new InspectionRequestError("The selected receipt is no longer retained");
		if (
			selected.conversationId !== record.conversationId ||
			(record.requestId !== undefined && selected.requestId !== record.requestId) ||
			(record.type === "input" && record.status === "done" && selected.answerEntryId !== record.answer)
		)
			throw new InspectionRequestError("The retained receipt disagrees with the selected native submission");
		const group = (page: ReceiptReferencePage): ReceiptGroup => ({
			...page,
			next:
				page.next === null
					? null
					: {
							tool: "agent_inspect",
							view: "result",
							sessionId: base.sessionId,
							submissionId: record.id,
							...optionalParam("requestId", record.requestId),
							receiptCursor: page.next,
						},
		});
		return group(
			await receiptReferencePage(tx, storageId, selected, cursor, (page) =>
				fitsResult({ ...base, receiptGroup: group(page) }),
			),
		);
	}, context);
}

function unavailableResult(
	sessionId: string,
	conversationId: ConversationId,
	params: DurableInspectParams,
	reason: string | undefined,
	usage: UsageState,
): ResultPage {
	if (params.receiptCursor !== undefined)
		throw new InspectionRequestError("No retained receipt matches the selected result");
	return boundedResult({
		view: "result",
		sessionId,
		conversationId,
		status: "unavailable",
		reason: reason ?? "No native submission matches the result selector in this conversation",
		...optionalParam("requestId", params.requestId),
		...optionalParam("submissionId", params.submissionId),
		...optionalParam("operationId", params.operationId),
		usage,
	});
}

async function readResultBody(
	harness: Harness,
	selected: ResultPage,
	record: Extract<SubmissionRecord, { type: "input"; status: "done" }>,
	params: DurableInspectParams,
	context: Context,
	groupFor: (base: ResultPage) => Promise<ReceiptGroup | undefined>,
): Promise<ResultPage> {
	const identity = { ...selected, entryId: record.entry, answerEntryId: record.answer };
	const retained = params.receiptCursor === undefined ? await resultAnswer(harness, record.answer, context) : {};
	const text = retained.answer;
	if (text === undefined) {
		const base = { ...identity, ...retained };
		return boundedResult({ ...base, ...optionalParam("receiptGroup", await groupFor(base)) });
	}
	const offset = params.offset ?? 0;
	if (offset > text.length)
		throw new RangeError(
			`result offset exceeds the retained answer length: the answer has ${text.length} units. Continue with the nextOffset of the previous page, or use offset 0 for the first page.`,
		);
	const draft = (cut: ResultCut): ResultPage => ({
		...identity,
		answer: cut.text,
		offset: cut.start,
		nextOffset: cut.nextOffset,
		truncated: cut.truncated,
		...(cut.nextOffset === null
			? {}
			: {
					answerContinuation: {
						tool: "agent_inspect",
						view: "result",
						sessionId: selected.sessionId,
						submissionId: record.id,
						...optionalParam("requestId", record.requestId),
						offset: cut.nextOffset,
					},
				}),
	});
	// Reserve the shortest intact answer prefix and its continuation before allocating bytes to references.
	const start = resultBoundary(text, offset);
	let end = resultBoundary(text, Math.min(start + 1, text.length));
	if (end === start && start < text.length) end = start + 2;
	const group = optionalParam("receiptGroup", await groupFor(draft(resultCut(text, start, end))));
	return fitResultBody(text, offset, (cut) => ({ ...draft(cut), ...group }));
}

async function readResult(
	harness: Harness,
	storageId: string,
	conversation: Conversation,
	params: DurableInspectParams,
	context: Context,
): Promise<ResultPage> {
	const target = await resultTarget(harness, conversation, params, context);
	const record = target.record;
	const usage = await readUsage(harness, context);
	const sessionId = durableIdentity(storageId, conversation.id === 1 ? undefined : conversation.id);
	if (record === undefined) return unavailableResult(sessionId, conversation.id, params, target.reason, usage);
	const recoveryOf = await snapshotInputRecovery(harness, record.id, context);
	const base = {
		...(recoveryOf === undefined ? {} : { recoveryOf }),
		view: "result" as const,
		sessionId,
		conversationId: conversation.id,
		submissionId: record.id,
		status: record.status,
		...optionalParam("requestId", record.requestId),
		...optionalParam("operationId", target.operationId),
		usage,
	};
	if (record.type !== "input") return otherResult(base, record, params);
	const work = await selectedWork(harness, storageId, record, context);
	if (params.finalReport === true) return finalReportPage(base, record, work, params.offset ?? 0);
	if (record.status === "done" || record.status === "unanswered")
		return settledResult(harness, storageId, base, record, work, params, context);
	if (params.receiptCursor !== undefined)
		throw new InspectionRequestError("receiptCursor requires a settled native input");
	return boundedResult({
		...base,
		...inputEntryIds(record),
		...(work === undefined ? {} : { work: resultWork(work, record) }),
	});
}

/** A submission that is not an input has no answer, receipt group or declared work. */
function otherResult(
	base: ResultPage,
	record: Exclude<SubmissionRecord, { type: "input" }>,
	params: DurableInspectParams,
): ResultPage {
	if (params.receiptCursor !== undefined || params.finalReport === true)
		throw new InspectionRequestError(
			`${params.finalReport === true ? "finalReport" : "receiptCursor"} requires a native input`,
		);
	return boundedResult({ ...base, ...("entry" in record ? optionalParam("entryId", record.entry) : {}) });
}

async function settledResult(
	harness: Harness,
	storageId: string,
	base: ResultPage,
	record: Extract<InputRecord, { status: "done" | "unanswered" }>,
	work: RequestWork | undefined,
	params: DurableInspectParams,
	context: Context,
): Promise<ResultPage> {
	const groupFor = (page: ResultPage) =>
		resultReceiptGroup(harness, storageId, record, page, params.receiptCursor, context);
	const selected = {
		...base,
		...(work === undefined ? {} : { work: resultWork(work, record) }),
	};
	if (record.status === "done") return readResultBody(harness, selected, record, params, context, groupFor);
	const providerBlock = await snapshotInputProviderBlock(harness, record.id, context);
	const page = {
		...selected,
		...(record.entry === undefined ? {} : { entryId: record.entry }),
		reason: modelFailureText(record.reason, record.detail, providerBlock),
		...(providerBlock === undefined ? {} : { providerBlock }),
	};
	return boundedResult({ ...page, ...optionalParam("receiptGroup", await groupFor(page)) });
}

/**
 * The selectors that decide which entries a history, branch or activity page lists. Each page's cursor carries the
 * ones its read used, so a continuation that passes only the cursor reads the same sequence. Search cursors keep their
 * native shape; a search continuation repeats its view and query.
 */
const CARRIED_SELECTORS = ["view", "source", "entryId", "fromId"] as const;
type CarriedSelectors = Pick<DurableInspectParams, (typeof CARRIED_SELECTORS)[number]>;
const CARRIED_VIEWS: readonly unknown[] = ["history", "branch", "activity"];
const ENTRY_SOURCES: readonly unknown[] = ["user", "assistant", "toolResult", "summary", "custom"];

/** A search cursor carries no view; under another view it would read as a malformed storage cursor. */
function refuseUnnamedSearchCursor(params: DurableInspectParams, fields: Record<string, unknown>): void {
	if (params.view !== "search" && Object.hasOwn(fields, "skip") && Object.hasOwn(fields, "scannedBytes"))
		throw new InspectionRequestError(
			'This cursor continues a search. Pass view "search" and the same query with it to read the next page.',
		);
}

const positiveId = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function checkCarriedSelectors(fields: Record<string, unknown>): void {
	if (
		!CARRIED_VIEWS.includes(fields.view) ||
		(fields.source !== undefined && !ENTRY_SOURCES.includes(fields.source)) ||
		[fields.entryId, fields.fromId].some((id) => id !== undefined && !positiveId(id))
	)
		throw new InspectionRequestError(
			"Invalid storage cursor. Pass the nextCursor of the previous page unchanged, or omit cursor to start at the newest entries.",
		);
}

/** A supplied selector continues the cursor's read only when it equals the selector that the cursor carries. */
function checkSuppliedSelector(key: string, supplied: unknown, carried: unknown, view: unknown): void {
	if (supplied === undefined || supplied === carried) return;
	throw new InspectionRequestError(
		carried === undefined
			? `This cursor continues a ${String(view)} read without ${key}. Omit ${key} to read its next page, or omit cursor to start a new read.`
			: `This cursor continues a ${String(view)} read with ${key} ${JSON.stringify(carried)}. Omit ${key} or pass the same value to read its next page.`,
	);
}

/** Apply the selectors that a continuation cursor carries, and pass the readers the native cursor alone. */
function continuedInspection(params: DurableInspectParams): DurableInspectParams {
	const cursor: unknown = params.cursor;
	if (cursor === null || typeof cursor !== "object" || Array.isArray(cursor)) return params;
	const fields = cursor as Record<string, unknown>;
	if (fields.view === undefined) {
		refuseUnnamedSearchCursor(params, fields);
		return params;
	}
	checkCarriedSelectors(fields);
	const native: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(fields))
		if (!(CARRIED_SELECTORS as readonly string[]).includes(key)) native[key] = value;
	const carried: Record<string, unknown> = {};
	for (const key of CARRIED_SELECTORS) {
		checkSuppliedSelector(key, params[key], fields[key], fields.view);
		if (fields[key] !== undefined) carried[key] = fields[key];
	}
	return { ...params, ...(carried as CarriedSelectors), cursor: native as Cursor };
}

/** One bounded inspection over a conversation's committed entries, submissions, and receipts. */
export async function readInspection(
	harness: Harness,
	storageId: string,
	conversation: Conversation,
	supplied: DurableInspectParams,
	context: Context,
	options: DurableInspectionOptions = {},
): Promise<unknown> {
	const params = continuedInspection(supplied);
	const view = params.view ?? "history";
	if (params.requestId !== undefined && view !== "result")
		throw new TypeError("requestId selects only the result view");
	checkResultPageSelectors(view, params.receiptCursor, params.finalReport, params.offset);
	switch (view) {
		case "history":
			return readHistoryPage(harness, storageId, conversation, params, "history", context);
		case "branch":
			return readHistoryPage(harness, storageId, conversation, params, "branch", context);
		case "search":
			return readSearch(storageId, conversation, params, context);
		case "exact":
			return readExact(harness, storageId, conversation, params, context);
		case "activity":
			return readActivity(harness, storageId, conversation, params, options, context);
		case "result":
			if (params.offset !== undefined && (!Number.isSafeInteger(params.offset) || params.offset < 0))
				throw new RangeError("result offset must be a nonnegative safe integer");
			return readResult(harness, storageId, conversation, params, context);
	}
}

export interface DurableObservationOptions {
	readonly storageId: string;
	readonly registry: HarnessOptions["registry"];
	readonly models: Models;
	readonly settings?: HarnessOptions["settings"];
	readonly env?: HarnessOptions["env"];
	readonly onReport?: HarnessOptions["onReport"];
	/** Largest source database (main file plus WAL) a snapshot backup may copy. */
	readonly maxSourceBytes?: number;
	/** Longest a snapshot backup may run before it fails. */
	readonly backupTimeoutMs?: number;
	/** Require a source file instead of an empty observation when requested. */
	readonly requireSourceExists?: boolean;
	/** Scratch must remain outside this retained sessions root, when supplied. */
	readonly sourceRoot?: string;
	/** Absolute cooperative deadline for snapshot capture. */
	readonly deadline?: number;
	/**
	 * Writer-claim classification for dashboard rows. The caller composes this
	 * with `observeClaim`: a live or unknown claim is unavailable, an absent or
	 * dead claim is a readable, claimable storage whose owner is unknown here.
	 * Without it rows report `unavailable`.
	 */
	readonly classifyOwner?: () => { readonly owner: "here" | "unavailable" | "unknown"; readonly label?: string };
}

/** Default source bound for one cold snapshot. */
export const SNAPSHOT_MAX_SOURCE_BYTES = 512 * 1024 * 1024;
/** Default time bound for one cold snapshot backup. */
export const SNAPSHOT_BACKUP_TIMEOUT_MS = 30_000;

/** A filesystem-captured SQLite database/WAL pair. */
export type DurableSnapshotSource = { readonly backupFrom: string };

/** A database whose write-ahead log and journal hold no bytes; the caller proves that state around each read. */
export type DurableSettledSource = { readonly settledFrom: string };

const frozenObservations = new WeakSet<Harness>();

export class DurableObservation {
	readonly harness: Harness;
	readonly storageId: string;
	private readonly storage: Storage;
	private readonly release: () => Promise<void>;
	private readonly absent: boolean;
	private closing?: Promise<void>;
	private readonly classifyOwner: () => { readonly owner: "here" | "unavailable" | "unknown"; readonly label?: string };

	private constructor(
		harness: Harness,
		storage: Storage,
		storageId: string,
		release: () => Promise<void>,
		classifyOwner: () => { readonly owner: "here" | "unavailable" | "unknown"; readonly label?: string },
		absent: boolean,
	) {
		this.harness = harness;
		this.storage = storage;
		this.absent = absent;
		this.storageId = storageId;
		this.release = release;
		this.classifyOwner = classifyOwner;
	}

	static async open(
		options: DurableObservationOptions & DurableSnapshotSource,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<DurableObservation> {
		const copy = await captureSnapshot(options.backupFrom, {
			maxSourceBytes: options.maxSourceBytes ?? SNAPSHOT_MAX_SOURCE_BYTES,
			deadline: options.deadline ?? Date.now() + (options.backupTimeoutMs ?? SNAPSHOT_BACKUP_TIMEOUT_MS),
			signal: context.abortSignal,
			requireExists: options.requireSourceExists,
			sourceRoot: options.sourceRoot,
		});
		let storage = copy.storage;
		const preparation = createSession(storage);
		let harness: Harness;
		try {
			await migrateDeliveryStore(preparation, context);
			await preparation.close(BACKGROUND_CONTEXT);
			storage = await copy.reopen();
			harness = await Harness.open(
				storage,
				{
					readOnly: true,
					models: options.models,
					registry: options.registry,
					...(options.settings === undefined ? {} : { settings: options.settings }),
					...(options.env === undefined ? {} : { env: options.env }),
					...(options.onReport === undefined ? {} : { onReport: options.onReport }),
				},
				context,
			);
		} catch (error) {
			await preparation.close(BACKGROUND_CONTEXT).catch(() => {});
			await storage.close(BACKGROUND_CONTEXT).catch(() => {});
			await copy.cleanup?.().catch(() => {});
			throw error;
		}
		frozenObservations.add(harness);
		const extra = copy.cleanup;
		return new DurableObservation(
			harness,
			storage,
			options.storageId,
			async () => {
				try {
					await harness.close(BACKGROUND_CONTEXT);
				} catch (error) {
					await storage.close(BACKGROUND_CONTEXT).catch(() => {});
					await extra?.().catch(() => {});
					throw error;
				}
				await extra?.();
			},
			options.classifyOwner ?? (() => ({ owner: "unavailable" })),
			copy.absent === true,
		);
	}

	/**
	 * Read a settled database in place, with no copy. The open refuses a storage whose schema or delivery documents
	 * still need preparation, because preparation writes; such a storage is read through a private copy.
	 */
	static async openSettled(
		options: DurableObservationOptions & DurableSettledSource,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<DurableObservation> {
		const storage = await openSettledStorage(options.settledFrom);
		let harness: Harness;
		try {
			harness = await Harness.open(
				storage,
				{
					readOnly: true,
					models: options.models,
					registry: options.registry,
					...(options.settings === undefined ? {} : { settings: options.settings }),
					...(options.env === undefined ? {} : { env: options.env }),
					...(options.onReport === undefined ? {} : { onReport: options.onReport }),
				},
				context,
			);
		} catch (error) {
			await storage.close(BACKGROUND_CONTEXT).catch(() => {});
			throw error;
		}
		const release = async (): Promise<void> => {
			try {
				await harness.close(BACKGROUND_CONTEXT);
			} catch (error) {
				await storage.close(BACKGROUND_CONTEXT).catch(() => {});
				throw error;
			}
		};
		try {
			if (!(await harness.snapshot(DeliveryStoreDoc, context))?.ready)
				throw new Error("The delivery documents of this storage need preparation");
		} catch (error) {
			await release().catch(() => {});
			throw error;
		}
		frozenObservations.add(harness);
		return new DurableObservation(
			harness,
			storage,
			options.storageId,
			release,
			options.classifyOwner ?? (() => ({ owner: "unavailable" })),
			false,
		);
	}

	async conversation(id: ConversationId, context: Context = BACKGROUND_CONTEXT): Promise<Conversation | undefined> {
		return this.harness.conversation(id, context);
	}

	/** External identity of one conversation: the storage ID for the root. */
	identity(conversationId?: ConversationId): string {
		return conversationId === undefined || conversationId === 1
			? this.storageId
			: durableIdentity(this.storageId, conversationId);
	}

	async list(
		params: DurableListParams = {},
		context: Context = BACKGROUND_CONTEXT,
	): Promise<{ readonly items: readonly ConversationSummary[]; readonly next: Cursor | null }> {
		return readConversationList(this.harness, this.storageId, params, context);
	}

	async status(
		conversationId: ConversationId,
		options: DurableStatusOptions = {},
		context: Context = BACKGROUND_CONTEXT,
	): Promise<ConversationStatus | undefined> {
		return readConversationStatus(this.harness, this.storageId, conversationId, options, context);
	}

	async inspect(
		conversation: Conversation,
		params: DurableInspectParams = {},
		context: Context = BACKGROUND_CONTEXT,
	): Promise<unknown> {
		return readInspection(this.harness, this.storageId, conversation, params, context, {
			owner: this.classifyOwner().owner,
		});
	}

	async receipts(ownerId?: string, context: Context = BACKGROUND_CONTEXT): Promise<readonly DeliveryReceipt[]> {
		return readReceipts(this.harness, ownerId, context);
	}

	async dashboard(
		params: DurableDashboardParams = {},
		options: DurableDashboardOptions = {},
		context: Context = BACKGROUND_CONTEXT,
	): Promise<readonly AgentConversationSummary[]> {
		return readDashboard(this.harness, this.storageId, params, { ...options, storage: this.storage }, context);
	}

	async snapshot(
		conversationId: ConversationId,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<ConversationSnapshotPage> {
		if (this.absent) return emptyConversationSnapshot();
		return readConversationSnapshotPage(this.harness, conversationId, {}, context, this.storageId);
	}

	async usage(context: Context = BACKGROUND_CONTEXT): Promise<UsageState> {
		return readUsage(this.harness, context);
	}

	private async target(params: RequestParams | undefined, context: Context): Promise<Conversation> {
		const conversationId = resolveSessionConversationId(
			this.storageId,
			requestString(params, "sessionId"),
			requestPositiveId(params?.conversationId, "conversationId"),
		);
		const conversation = await this.harness.conversation(conversationId, context);
		if (!conversation)
			throw new Error(
				`conversation ${durableIdentity(this.storageId, conversationId === 1 ? undefined : conversationId)} does not exist`,
			);
		return conversation;
	}

	/** Report only retained facts from one page; a cold reader does not recheck recipients or route deliveries. */
	private async parkedReportStatus(context: Context): Promise<{ deliveryError?: string }> {
		const { state } = await pendingDeliveryPage(this.harness, context, undefined, "report");
		const sample = state.reports.find((report) => !report.acknowledged && report.delivery?.state === "parked");
		return sample === undefined
			? {}
			: {
					deliveryError: `Report delivery to ${sample.ownerId} was parked at the last delivery check. The report remains at its source and does not go to another session.`,
				};
	}

	private async requestStatus(params: RequestParams | undefined, context: Context): Promise<unknown> {
		const sessionId = requestString(params, "sessionId");
		const conversationId = requestPositiveId(params?.conversationId, "conversationId");
		const options: DurableStatusOptions = optionalParam("cwd", requestString(params, "cwd"));
		if (params?.view === "storage-page" && (sessionId !== undefined || conversationId !== undefined))
			throw new Error("Storage status does not accept a conversation selector");
		if (sessionId !== undefined || conversationId !== undefined) {
			const conversation = await this.target(params, context);
			const status = await readConversationStatus(this.harness, this.storageId, conversation.id, options, context);
			if (!status) throw new Error(`conversation ${this.identity(conversation.id)} does not exist`);
			const heldResult = await stoppedResultStatus(this.harness, conversation.id, context);
			const parked = await this.parkedReportStatus(context);
			return {
				conversation: status,
				...parked,
				...(heldResult === undefined
					? {}
					: { deliveryError: [heldResult, parked.deliveryError].filter(Boolean).join(" ") }),
			};
		}
		const input = storageStatusScanInput(params, this.storageId);
		const page = await this.harness.commit((tx) => tx.scanConversations({}, input.limit, input.cursor), context);
		const conversations: ConversationStatus[] = [];
		for (const record of page.items) {
			const status = await readConversationStatus(this.harness, this.storageId, record.id, options, context);
			if (status) conversations.push(status);
		}
		return {
			conversations,
			coverage: storageStatusCoverage(this.storageId, input.limit, page.items.length, conversations.length, page.next),
			...(await this.parkedReportStatus(context)),
		};
	}

	private async requestList(params: RequestParams | undefined, context: Context): Promise<unknown> {
		const list: DurableListParams = {
			...optionalParam("limit", requestInteger(params, "limit")),
			...(params?.cursor === undefined ? {} : { cursor: params.cursor as Cursor }),
			...optionalParam(
				"ownerConversationId",
				requestPositiveId(params?.ownerConversationId, "ownerConversationId") as ConversationId | undefined,
			),
			...optionalParam("ownerTaskId", requestInteger(params, "ownerTaskId")),
		};
		return readConversationList(this.harness, this.storageId, list, context);
	}

	private async requestDashboard(params: RequestParams | undefined, context: Context): Promise<unknown> {
		const conversationId = requestPositiveId(params?.conversationId, "conversationId");
		const owner = this.classifyOwner();
		return readDashboard(
			this.harness,
			this.storageId,
			conversationId === undefined ? {} : { conversationId: conversationId as ConversationId },
			{
				storage: this.storage,
				owner: owner.owner,
				...(owner.label === undefined ? {} : { ownerLabel: owner.label }),
				...optionalParam("cwd", requestString(params, "cwd")),
			},
			context,
		);
	}

	private async requestReceipts(params: RequestParams | undefined, context: Context): Promise<unknown> {
		const ownerId = requestRequiredString(params, "ownerId");
		const state = await snapshotDeliveryState(this.harness, context);
		const deliveries = {
			receipts: Object.values(state.receipts).filter((receipt) => receipt.ownerId === ownerId && !receipt.acknowledged),
			reports: state.reports.filter((report) => report.ownerId === ownerId && !report.acknowledged),
		};
		const settled = new Set(Object.keys(state.receipts));
		const pending = state.intents.filter(
			(intent) =>
				intent.ownerId === ownerId && (intent.submissionId === null || !settled.has(String(intent.submissionId))),
		).length;
		const usages = new Map<ConversationId, unknown>();
		const receipts = [];
		for (const receipt of deliveries.receipts) {
			if (!usages.has(receipt.conversationId))
				usages.set(
					receipt.conversationId,
					(await this.harness.snapshot(UsageDoc, receipt.conversationId, context)) ?? null,
				);
			receipts.push({
				...receipt,
				identity: durableIdentity(this.storageId, receipt.conversationId === 1 ? undefined : receipt.conversationId),
				usage: usages.get(receipt.conversationId),
			});
		}
		return { receipts, reports: deliveries.reports, pending };
	}

	/**
	 * The live host's read-only request surface over a cold snapshot: inspect,
	 * status, list, dashboard, snapshot, and receipts. External IDs and parameter
	 * parsing are identical to `DurableHost.request`; write methods reject.
	 */
	async request(method: string, params?: RequestParams, context: Context = BACKGROUND_CONTEXT): Promise<unknown> {
		if (method === "profile-read") {
			const { readProfile } = await import("./profile.ts");
			const conversation = await this.target(params, context);
			return readProfile(this.harness, this.storageId, conversation.id, context, false);
		}
		if (method === "collaboration-read" || method === "collaboration-list") {
			const { readCollaboration, listCollaboration } = await import("./collaboration.ts");
			return method === "collaboration-read"
				? readCollaboration(this.harness, params ?? {}, context)
				: listCollaboration(this.harness, params ?? {}, context);
		}
		switch (method) {
			case "inspect": {
				const conversation = await this.target(params, context);
				return readInspection(this.harness, this.storageId, conversation, parseInspectParams(params), context, {
					owner: this.classifyOwner().owner,
				});
			}
			case "status":
				return this.requestStatus(params, context);
			case "list":
				return this.requestList(params, context);
			case "dashboard":
				return this.requestDashboard(params, context);
			case "snapshot": {
				if (this.absent) {
					resolveSessionConversationId(
						this.storageId,
						requestString(params, "sessionId"),
						requestPositiveId(params?.conversationId, "conversationId"),
					);
					parseConversationSnapshotParams(params);
					return emptyConversationSnapshot();
				}
				const conversation = await this.target(params, context);
				return readConversationSnapshotPage(
					this.harness,
					conversation.id,
					parseConversationSnapshotParams(params),
					context,
					this.storageId,
				);
			}
			case "receipts":
				return this.requestReceipts(params, context);
			default:
				throw new TypeError(`cold observation does not support ${method}`);
		}
	}

	async close(): Promise<void> {
		this.closing ??= this.release();
		await this.closing;
	}
}
