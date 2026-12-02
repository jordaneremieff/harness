import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	linkSync,
	mkdirSync,
	openSync,
	readSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { arr, int, lit, nul, obj, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { COLLABORATION_THREAD_ID } from "./collaboration-contract.ts";
import { hasRecognizedCredential } from "./primary-observation.ts";

export const OPERATOR_ORIGINAL_MARK = "agent.operator-original";
const TEXT_BYTES = 128 * 1024;
const ORIGINAL_BYTES = 6 * TEXT_BYTES + 512; // A control character can take six bytes in JSON.
const MANIFEST_BYTES = 64 * 1024;
const SNAPSHOT_ENTRIES = 128;
const PAGE_TEXT_BYTES = 16 * 1024;
const PAGE_ENTRIES = 32;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const ASK = "harness:operator-ask";
const CAPTURE = "harness:handover-capture";
const PICKUP = "harness:handover-pickup";

const sourceSchema = union([lit("interactive"), lit("markdown-ask")]);
const count = int({ minimum: 0 });
const askSchema = obj({ id: str(), part: count });
const cursorSchema = obj({ snapshotId: str(), index: count, offset: count });
const omissionsSchema = obj({
	limit: count,
	oversize: count,
	credentials: count,
	invalidText: count,
	unavailable: count,
});
const coverageSchema = obj({ selected: count, retained: count, omitted: omissionsSchema });
export const OperatorSnapshotOutputSchema = obj({
	view: lit("operator"),
	sessionId: str(),
	snapshotId: str(),
	capturedAt: str(),
	entries: arr(
		obj({
			id: str(),
			source: sourceSchema,
			ask: opt(askSchema),
			recordedAt: str(),
			text: str(),
			offset: count,
			nextOffset: union([count, nul()]),
		}),
	),
	coverage: coverageSchema,
	unavailable: arr(str()),
	nextCursor: opt(cursorSchema),
});
export const OPERATOR_SNAPSHOT_GUIDANCE =
	"For exact operator-source text use view: operator, the handover's exact sessionId and snapshotId, and any nextCursor as cursor. Use limit 1–32. Join fragments of the same entry ID in offset order. The interactive source labels a Pi input event, not a physical key press. Provenance identifies the source, not current authority.";

type Page = Static<typeof OperatorSnapshotOutputSchema>;
type Source = Static<typeof sourceSchema>;
type AskPart = Static<typeof askSchema>;
type Cursor = Static<typeof cursorSchema>;
type Coverage = Static<typeof coverageSchema>;
type Omission = Exclude<keyof Coverage["omitted"], "limit">;
type Receipt = { sessionId: string; snapshotId: string };
type Mark = { sessionId: string; id: string; digest: string } | { sessionId: string; id: string; omission: Omission };
type Reference = { id: string; markerId: string; digest: string };
type Manifest = Receipt & {
	version: 1;
	capturedAt: string;
	leaf: string | null;
	threadId?: string;
	entries: Reference[];
	coverage: Coverage;
};
type Original = {
	version: 1;
	sessionId: string;
	id: string;
	source: Source;
	ask?: AskPart;
	recordedAt: string;
} & ({ text: string } | { omission: Omission });
type CarryThread = { predecessorId: string; successorId: string; handoverId: string; threadId: string };

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
function uuid(value: unknown): value is string {
	return typeof value === "string" && value.length === 36 && UUID.test(value);
}
function thread(value: unknown): value is string {
	return typeof value === "string" && COLLABORATION_THREAD_ID.exec(value)?.[0] === value;
}
function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function timestamp(value: unknown): value is string {
	return typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value));
}
function wellFormed(text: string): boolean {
	return !/[\uD800-\uDFFF]/u.test(text); // Unicode mode matches a surrogate only when it is unpaired.
}
function sha256(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}
function askRecordId(sessionId: string, ask: AskPart): string {
	const token = sha256(JSON.stringify([sessionId, ask.id, ask.part]));
	return `${token.slice(0, 8)}-${token.slice(8, 12)}-${token.slice(12, 16)}-${token.slice(16, 20)}-${token.slice(20, 32)}`;
}
function parseAsk(value: unknown): AskPart | undefined {
	const row = record(value);
	if (row && typeof row.id === "string" && row.id.length === 36 && uuid(row.id.toLowerCase()) && nonnegative(row.part))
		return { id: row.id.toLowerCase(), part: row.part };
	return undefined;
}
function digest(value: unknown): value is string {
	return typeof value === "string" && value.length === 64 && /^[a-f0-9]+$/u.test(value);
}
function omission(value: unknown): value is Omission {
	return value === "oversize" || value === "credentials" || value === "invalidText" || value === "unavailable";
}
function reference(value: unknown): value is Reference {
	const row = record(value);
	return (
		row !== undefined &&
		uuid(row.id) &&
		typeof row.markerId === "string" &&
		row.markerId.length <= 36 &&
		digest(row.digest)
	);
}
function coverage(value: unknown): value is Coverage {
	const row = record(value);
	const omitted = record(row?.omitted);
	return (
		row !== undefined &&
		Object.keys(row).length === 3 &&
		nonnegative(row.selected) &&
		nonnegative(row.retained) &&
		omitted !== undefined &&
		Object.keys(omitted).length === 5 &&
		nonnegative(omitted.limit) &&
		nonnegative(omitted.oversize) &&
		nonnegative(omitted.credentials) &&
		nonnegative(omitted.invalidText) &&
		nonnegative(omitted.unavailable) &&
		row.selected ===
			row.retained + omitted.limit + omitted.oversize + omitted.credentials + omitted.invalidText + omitted.unavailable
	);
}
function receipt(value: unknown): Receipt | undefined {
	const row = record(value);
	return row && uuid(row.sessionId) && uuid(row.snapshotId)
		? { sessionId: row.sessionId, snapshotId: row.snapshotId }
		: undefined;
}
function privateFile(root: string, sessionId: string, kind: "originals" | "snapshots", id: string): string {
	return join(root, "operator-provenance", sessionId, kind, `${id}.json`);
}
function publish(file: string, value: string): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const temporary = join(dirname(file), `${randomUUID()}.tmp`);
	const fd = openSync(temporary, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, value);
		} finally {
			closeSync(fd);
		}
		linkSync(temporary, file); // Atomic and never replaces a published record.
	} finally {
		rmSync(temporary);
	}
}
function readBounded(file: string, maximum: number): Buffer {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maximum) throw new Error("Invalid operator provenance file");
		const bytes = Buffer.alloc(stat.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const size = readSync(fd, bytes, offset, bytes.length - offset, null);
			if (size === 0) break;
			offset += size;
		}
		if (offset !== stat.size) throw new Error("Operator provenance file changed during read");
		return bytes.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}
function parseOriginal(bytes: Buffer, sessionId: string, id: string): Original | undefined {
	const row = record(JSON.parse(bytes.toString("utf8")));
	if (
		row?.version !== 1 ||
		row.sessionId !== sessionId ||
		row.id !== id ||
		!timestamp(row.recordedAt) ||
		(row.source !== "interactive" && row.source !== "markdown-ask")
	)
		return undefined;
	const ask = parseAsk(row.ask);
	if (row.source === "markdown-ask" ? ask === undefined || askRecordId(sessionId, ask) !== id : row.ask !== undefined)
		return undefined;
	const fields = {
		version: 1 as const,
		sessionId,
		id,
		source: row.source as Source,
		recordedAt: row.recordedAt,
		...(ask ? { ask } : {}),
	};
	if (omission(row.omission) && row.text === undefined) return { ...fields, omission: row.omission };
	if (
		typeof row.text === "string" &&
		row.omission === undefined &&
		wellFormed(row.text) &&
		Buffer.byteLength(row.text) <= TEXT_BYTES
	)
		return { ...fields, text: row.text };
	return undefined;
}
function textOmission(text: string): Omission | undefined {
	if (text.length > TEXT_BYTES || Buffer.byteLength(text) > TEXT_BYTES) return "oversize";
	if (!wellFormed(text)) return "invalidText";
	return hasRecognizedCredential(text) ? "credentials" : undefined;
}
function originalMark(original: Original, bytes: string | Buffer): Mark {
	const { sessionId, id } = original;
	return "omission" in original
		? { sessionId, id, omission: original.omission }
		: { sessionId, id, digest: sha256(bytes) };
}
function retryOriginal(path: string, original: Original): Mark | undefined {
	const { sessionId, id, ask } = original;
	if (!ask) return undefined;
	const bytes = readBounded(path, ORIGINAL_BYTES);
	const previous = parseOriginal(bytes, sessionId, id);
	if (previous?.ask?.id !== ask.id || previous.ask.part !== ask.part) return undefined;
	// Reuse of a part ID never replaces its original or reveals omitted text.
	if ("text" in previous && (!("text" in original) || previous.text !== original.text)) return undefined;
	return originalMark(previous, bytes);
}
function retainOriginal(root: string, sessionId: string, text: string, ask?: AskPart): Mark | undefined {
	const id = ask === undefined ? randomUUID() : askRecordId(sessionId, ask);
	const source: Source = ask === undefined ? "interactive" : "markdown-ask";
	const base = {
		version: 1 as const,
		sessionId,
		id,
		source,
		recordedAt: new Date().toISOString(),
		...(ask ? { ask } : {}),
	};
	const rejected = textOmission(text);
	const original: Original = rejected === undefined ? { ...base, text } : { ...base, omission: rejected };
	const published = JSON.stringify(original);
	const path = privateFile(root, sessionId, "originals", id);
	try {
		publish(path, published);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return retryOriginal(path, original);
		return { sessionId, id, omission: "unavailable" };
	}
	return originalMark(original, published);
}
function branchMark(entry: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number], sessionId: string) {
	if (entry.type !== "custom" || entry.customType !== OPERATOR_ORIGINAL_MARK) return undefined;
	const mark = record(entry.data);
	// Forks copy entries into new sessions. A marker remains evidence only for its originating session.
	if (mark?.sessionId !== sessionId || !uuid(mark.id)) return undefined;
	return { id: mark.id, omission: mark.omission, digest: mark.digest };
}
function freeze(
	root: string,
	session: ExtensionContext["sessionManager"],
	sessionId: string,
	threadId: string | undefined,
): Receipt {
	const omissions: Coverage["omitted"] = { limit: 0, oversize: 0, credentials: 0, invalidText: 0, unavailable: 0 };
	const markers = new Set<string>();
	const entries: Reference[] = [];
	for (const entry of session.getBranch()) {
		const mark = branchMark(entry, sessionId);
		if (!mark || markers.has(mark.id)) continue;
		markers.add(mark.id);
		if (omission(mark.omission)) omissions[mark.omission]++;
		else if (digest(mark.digest)) {
			if (entries.length === SNAPSHOT_ENTRIES) {
				entries.splice(1, 1); // Preserve the opening original and make room for the latest original.
				omissions.limit++;
			}
			entries.push({ id: mark.id, markerId: entry.id, digest: mark.digest });
		} else omissions.unavailable++;
	}
	const source = { sessionId, snapshotId: randomUUID() };
	const manifest: Manifest = {
		version: 1,
		...source,
		capturedAt: new Date().toISOString(),
		leaf: session.getLeafId(),
		...(threadId === undefined ? {} : { threadId }),
		entries,
		coverage: { selected: markers.size, retained: entries.length, omitted: omissions },
	};
	publish(privateFile(root, sessionId, "snapshots", source.snapshotId), JSON.stringify(manifest));
	return source;
}
function loadManifest(root: string, source: Receipt): Manifest {
	try {
		const { sessionId, snapshotId } = source;
		const path = privateFile(root, sessionId, "snapshots", snapshotId);
		const manifest = record(JSON.parse(readBounded(path, MANIFEST_BYTES).toString("utf8")));
		if (
			manifest?.version === 1 &&
			manifest.sessionId === sessionId &&
			manifest.snapshotId === snapshotId &&
			timestamp(manifest.capturedAt) &&
			(manifest.leaf === null || (typeof manifest.leaf === "string" && manifest.leaf.length <= 36)) &&
			(manifest.threadId === undefined || thread(manifest.threadId)) &&
			Array.isArray(manifest.entries) &&
			manifest.entries.length <= SNAPSHOT_ENTRIES &&
			manifest.entries.every(reference) &&
			coverage(manifest.coverage) &&
			manifest.coverage.retained === manifest.entries.length
		)
			return manifest as Manifest;
	} catch {
		// The tool never returns a path or parsing detail from the private store.
	}
	throw new Error("Operator snapshot is unavailable for this session and receipt");
}
function loadOriginal(root: string, sessionId: string, ref: Reference): (Original & { text: string }) | undefined {
	try {
		const bytes = readBounded(privateFile(root, sessionId, "originals", ref.id), ORIGINAL_BYTES);
		const original = sha256(bytes) === ref.digest ? parseOriginal(bytes, sessionId, ref.id) : undefined;
		return original && "text" in original ? original : undefined;
	} catch {
		return undefined;
	}
}
function cursorPosition(value: unknown, manifest: Manifest): Cursor {
	if (value === undefined) return { snapshotId: manifest.snapshotId, index: 0, offset: 0 };
	const row = record(value);
	if (
		!row ||
		Object.keys(row).length !== 3 ||
		row.snapshotId !== manifest.snapshotId ||
		!nonnegative(row.index) ||
		row.index >= manifest.entries.length ||
		!nonnegative(row.offset) ||
		row.offset >= TEXT_BYTES
	)
		throw new Error("Invalid cursor for this operator snapshot");
	return { snapshotId: manifest.snapshotId, index: row.index, offset: row.offset };
}
function fragment(text: string, offset: number, budget: number): { text: string; bytes: number } {
	let end = offset;
	let bytes = 0;
	for (const point of text.slice(offset)) {
		const width = Buffer.byteLength(JSON.stringify(point)) - 2;
		if (bytes + width > budget) break;
		bytes += width;
		end += point.length;
	}
	return { text: text.slice(offset, end), bytes };
}

/** Read only the receipt's manifest and its direct records. No session lookup or transcript scan. */
export function inspectOperatorSnapshot(root: string, input: Record<string, unknown>, signal?: AbortSignal): Page {
	if (Object.keys(input).some((key) => !["view", "sessionId", "snapshotId", "cursor", "limit"].includes(key)))
		throw new Error("Operator view accepts only sessionId, snapshotId, cursor and limit");
	const source = receipt(input);
	if (!source) throw new Error("Operator view requires the exact handover sessionId and snapshotId");
	const limit = input.limit === undefined ? PAGE_ENTRIES : input.limit;
	if (!nonnegative(limit) || limit === 0 || limit > PAGE_ENTRIES)
		throw new Error(`Operator view limit must be between 1 and ${PAGE_ENTRIES}`);
	signal?.throwIfAborted();
	const manifest = loadManifest(root, source);
	return snapshotPage(root, manifest, cursorPosition(input.cursor, manifest), limit, signal);
}
function entryFragment(original: Original & { text: string }, offset: number, remaining: number) {
	const { text, id, recordedAt, source, ask } = original;
	if (offset >= text.length || /[\uDC00-\uDFFF]/u.test(text.charAt(offset)))
		throw new Error("Invalid text offset for this operator snapshot");
	const part = fragment(text, offset, remaining);
	const end = offset + part.text.length;
	return {
		bytes: part.bytes,
		entry: {
			id,
			source,
			...(ask ? { ask } : {}),
			recordedAt,
			text: part.text,
			offset,
			nextOffset: end < text.length ? end : null,
		},
	};
}
function snapshotPage(root: string, manifest: Manifest, start: Cursor, limit: number, signal?: AbortSignal): Page {
	const { sessionId, snapshotId, capturedAt, coverage, entries } = manifest;
	const page: Page = { view: "operator", sessionId, snapshotId, capturedAt, coverage, entries: [], unavailable: [] };
	let { index, offset } = start;
	let remaining = PAGE_TEXT_BYTES;
	const end = Math.min(index + limit, entries.length);
	for (const ref of entries.slice(index, end)) {
		signal?.throwIfAborted();
		if (remaining === 0) break;
		const original = loadOriginal(root, sessionId, ref);
		const part = original === undefined ? undefined : entryFragment(original, offset, remaining);
		if (part === undefined) page.unavailable.push(ref.id);
		else {
			if (part.bytes === 0) break;
			page.entries.push(part.entry);
			remaining -= part.bytes;
			if (part.entry.nextOffset !== null) {
				offset = part.entry.nextOffset;
				break;
			}
		}
		index++;
		offset = 0;
	}
	if (index < entries.length) page.nextCursor = { snapshotId, index, offset };
	return page;
}

/** The trusted Pi event bus is the cross-extension boundary. No tool writes these events. */
export function registerOperatorProvenance(
	pi: Pick<ExtensionAPI, "on" | "events" | "appendEntry">,
	root: () => string,
	carryThread: (input: CarryThread) => Promise<unknown>,
): { bind(ctx: ExtensionContext): void; clear(): void } {
	let active: { ctx: ExtensionContext; id: string } | undefined;
	const matched = (value: unknown) => {
		const event = record(value);
		return active &&
			event?.version === 1 &&
			event.sessionId === active.id &&
			active.ctx.sessionManager.getSessionId() === active.id
			? { ...active, event }
			: undefined;
	};
	const mark = (sessionId: string, text: string, ctx: ExtensionContext, ask?: AskPart) => {
		try {
			const saved = retainOriginal(root(), sessionId, text, ask);
			if (saved !== undefined) {
				pi.appendEntry(OPERATOR_ORIGINAL_MARK, saved);
				return;
			}
		} catch {
			// Do not include errors that name private paths or contain input text.
		}
		ctx.ui.notify("Operator provenance could not record this input", "warning");
	};
	pi.on("input", (event, ctx) => {
		if (ctx.mode !== "tui" || event.source !== "interactive" || !event.text.trim()) return;
		const id = ctx.sessionManager.getSessionId();
		if (id !== active?.id || active.ctx.sessionManager.getSessionId() !== id) return;
		// This event marks ingress on the selected branch, not the eventual queue placement or a transcript message.
		mark(id, event.text, ctx);
	});
	pi.events.on(ASK, (value) => {
		const bound = matched(value);
		if (!bound || typeof bound.event.text !== "string" || !bound.event.text.trim()) return;
		const ask = parseAsk(bound.event);
		if (ask) mark(bound.id, bound.event.text, bound.ctx, ask);
	});
	pi.events.on(CAPTURE, (value) => {
		const bound = matched(value);
		if (!bound || typeof bound.event.accept !== "function") return;
		const { event, ctx, id } = bound;
		const { threadId } = event;
		if (threadId !== undefined && !thread(threadId)) return;
		try {
			(event.accept as (source: Receipt) => void)(freeze(root(), ctx.sessionManager, id, threadId));
		} catch {
			ctx.ui.notify("Handover operator snapshot is unavailable", "warning");
		}
	});
	pi.events.on(PICKUP, async (value) => {
		const bound = matched(value);
		if (!bound) return;
		const { event, ctx, id } = bound;
		const source = receipt(event.operatorSource);
		const { handoverId, threadId } = event;
		if (
			!source ||
			source.sessionId === id ||
			typeof handoverId !== "string" ||
			!handoverId.trim() ||
			handoverId.length > 200 ||
			(threadId !== undefined && !thread(threadId))
		)
			return;
		try {
			if (loadManifest(root(), source).threadId !== threadId) throw new Error("Pickup thread differs from capture");
			if (threadId !== undefined)
				await carryThread({ predecessorId: source.sessionId, successorId: id, handoverId, threadId });
		} catch {
			ctx.ui.notify("Handover provenance or thread carryover could not be verified", "warning");
		}
	});
	return {
		bind(ctx) {
			const id = ctx.sessionManager.getSessionId();
			active = ctx.mode === "tui" && uuid(id) ? { ctx, id } : undefined;
		},
		clear() {
			active = undefined;
		},
	};
}
