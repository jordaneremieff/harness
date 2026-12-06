import { type AccessPage, digest } from "./access.ts";

interface TranscriptMessage {
	readonly role?: string;
	readonly toolName?: string;
	readonly toolCallId?: string;
	readonly content?: unknown;
	readonly isError?: boolean;
	readonly stopReason?: string;
}

export interface OrdinaryEntry {
	readonly id?: string;
	readonly parentId?: string | null;
	readonly type?: string;
	readonly targetId?: string;
	readonly message?: TranscriptMessage;
}

export interface AncestrySource {
	getLeafId(): string | null;
	getEntry(id: string): OrdinaryEntry | undefined;
}

export interface DurableEntry {
	readonly id?: number;
	readonly model?: readonly TranscriptMessage[];
	readonly head?: number;
	readonly edits?: readonly { readonly target?: number; readonly action?: string }[];
}

export const MAX_INSPECTED_ENTRIES = 512;
export const MAX_INSPECTED_DURABLE_ENTRIES = 128;

export function isFullInventoryPage(page: AccessPage): boolean {
	return (
		page.schema === "pillars-source" &&
		page.resource === "inventory" &&
		page.offset === 0 &&
		page.endOffset === page.bodyBytes &&
		page.nextOffset === undefined &&
		typeof page.text === "string" &&
		Buffer.byteLength(page.text) === page.bodyBytes &&
		digest(Buffer.from(page.text)) === page.referenceBodyDigest
	);
}

export function isDefaultInventoryRequest(source: unknown): boolean {
	if (typeof source !== "object" || source === null || Array.isArray(source)) return false;
	const keys = Object.keys(source);
	return keys.length === 0 || (keys.length === 1 && keys[0] === "draft");
}

export function repeatInventoryReceipt(page: AccessPage): string {
	return `Pillars inventory unchanged (SHA-256 ${page.referenceBodyDigest}, ${page.bodyBytes} bytes); its body is already in this context. To read the full page explicitly, call pillars with {"resource":"inventory"}.`;
}

/** Identity for the result card and accounting, without a source extent or another copy of the body. */
export function repeatInventoryDetails({ resource, referenceBodyDigest, bodyBytes }: AccessPage) {
	return { resource, referenceBodyDigest, bodyBytes };
}

export function fullInventoryFromContent(content: unknown): AccessPage | undefined {
	if (!Array.isArray(content)) return undefined;
	const text = content.find((block) => block?.type === "text")?.text;
	// The source tool's complete serialised page fits in 32 KiB.
	if (typeof text !== "string" || text.length > 32_768 || !text.includes('"pillars-source"')) return undefined;
	try {
		const page = JSON.parse(text) as AccessPage;
		return page && isFullInventoryPage(page) ? page : undefined;
	} catch {
		return undefined;
	}
}

function sameInventory(page: AccessPage, current: AccessPage): boolean {
	return (
		page.referenceBodyDigest === current.referenceBodyDigest &&
		JSON.stringify(page.resources) === JSON.stringify(current.resources)
	);
}

/** A head begins another window. An edit between the proof and this call makes the proof uncertain. */
function* ordinaryMessages(source: AncestrySource): Generator<TranscriptMessage> {
	let id = source.getLeafId();
	for (let count = 0; id !== null && count < MAX_INSPECTED_ENTRIES; count++) {
		const entry = source.getEntry(id);
		if (!entry || entry.id !== id || entry.type === "compaction" || entry.type === "context_edit") return;
		if (entry.type === "message" && entry.message) yield entry.message;
		id = entry.parentId ?? null;
	}
}

function* durableMessages(entries: readonly DurableEntry[]): Generator<TranscriptMessage> {
	for (const entry of entries.slice(0, MAX_INSPECTED_DURABLE_ENTRIES)) {
		if (entry.id === undefined || entry.head !== undefined || entry.edits?.length) return;
		const messages = entry.model ?? [];
		for (let i = messages.length - 1; i >= 0; i--) yield messages[i];
	}
}

function requested(message: TranscriptMessage, id: string): boolean {
	if (["aborted", "error", "deferred"].includes(message.stopReason ?? "")) return false;
	if (!Array.isArray(message.content)) return false;
	const calls = message.content.filter((block) => block?.type === "toolCall" && block.id === id);
	return calls.length === 1 && calls[0].name === "pillars";
}

/** The nearest assistant must own this result. Durable drops orphans and pairs only the first result for an id. */
function paired(messages: Generator<TranscriptMessage>, id: string): boolean {
	for (const message of messages) {
		if (message.role === "assistant") return requested(message, id);
		if (message.role === "toolResult" && message.toolCallId === id) return false;
	}
	return false;
}

/** Stop at the most recent full result, without reading older unrelated history. */
function alreadyInContext(messages: Generator<TranscriptMessage>, current: AccessPage): boolean {
	for (const message of messages) {
		if (message.role !== "toolResult" || message.toolName !== "pillars" || message.isError) continue;
		const page = fullInventoryFromContent(message.content);
		if (page) return !!message.toolCallId && sameInventory(page, current) && paired(messages, message.toolCallId);
	}
	return false;
}

export function inventoryAlreadyInOrdinaryContext(source: AncestrySource, current: AccessPage): boolean {
	return isFullInventoryPage(current) && alreadyInContext(ordinaryMessages(source), current);
}

export function inventoryAlreadyInDurableEntries(entries: readonly DurableEntry[], current: AccessPage): boolean {
	return isFullInventoryPage(current) && alreadyInContext(durableMessages(entries), current);
}
