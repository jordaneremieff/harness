import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Cursor,
	type EntryRecord,
	ProviderDoc,
	ROOT_CONVERSATION_ID,
	type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const PAGE = 128;
const optional = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code === "ENOENT";
const identity = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function inspect(path: string) {
	const stat = await lstat(path, { bigint: true }).catch((e: unknown) => {
		if (!optional(e)) throw e;
		return undefined;
	});
	if (stat && !stat.isFile()) throw new Error();
	return stat;
}

type Part = { path: string; stat?: BigIntStats; file?: FileHandle };
async function assertStable({ path, stat, file }: Part) {
	const current = await inspect(path);
	if ((current && identity(current)) !== (stat && identity(stat))) throw new Error();
	if (file && stat && identity(await file.stat({ bigint: true })) !== identity(stat)) throw new Error();
}

/** Fill `bytes` from `from` to its end, or fail when the file ends early. */
export async function readFully(file: FileHandle, bytes: Buffer, from = 0) {
	for (let at = from; at < bytes.length; ) {
		const { bytesRead } = await file.read(bytes, at, bytes.length - at, at);
		if (bytesRead === 0) throw new Error();
		at += bytesRead;
	}
}

async function copyPart(part: Part, target: string) {
	if (!part.file || !part.stat?.size) return;
	const bytes = Buffer.alloc(Number(part.stat.size));
	await readFully(part.file, bytes);
	await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
}

async function capture(path: string, target: string, maxBytes: number, spend: (bytes: number) => void) {
	const parts: Part[] = ["", "-wal", "-journal"].map((suffix) => ({ path: path + suffix }));
	const [db, wal, journal] = parts;
	try {
		// Record all members before the copy; a change, replacement or appearance invalidates the pair.
		for (const part of parts) part.stat = await inspect(part.path);
		if (!db.stat || db.stat.size < 100n || journal.stat?.size) throw new Error();
		const size = Number(db.stat.size + (wal.stat?.size ?? 0n));
		if (size > maxBytes) throw new Error();
		spend(size);
		for (const part of [db, wal]) {
			if (part.stat)
				part.file = await open(part.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		}
		for (const part of parts) await assertStable(part);
		await copyPart(db, target);
		await copyPart(wal, `${target}-wal`);
		for (const part of parts) await assertStable(part);
		return Boolean(wal.stat?.size);
	} finally {
		await Promise.all(parts.map((part) => part.file?.close()));
	}
}

/** SQLite only recovers, validates and opens the private copy. Its WAL index is rebuilt, never copied. */
async function* withCapture(path: string, source: string, maxBytes: number, spend: (bytes: number) => void) {
	const root = await realpath(tmpdir());
	const rel = relative(await realpath(source), root);
	if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) throw new Error();
	const directory = await mkdtemp(join(root, "field-sqlite-"));
	const target = join(directory, "capture.sqlite");
	try {
		const hasWal = await capture(path, target, maxBytes, spend);
		const validation = new DatabaseSync(target);
		try {
			const rows = validation.prepare("PRAGMA quick_check(1)").all();
			if (rows.length !== 1 || Object.values(rows[0])[0] !== "ok") throw new Error();
			// quick_check alone succeeds if SQLite discards an unreadable WAL in its entirety.
			if (hasWal) {
				const checkpoint = validation.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
				const frames = checkpoint?.log;
				if (checkpoint?.busy !== 0 || typeof frames !== "number" || frames < 1 || checkpoint.checkpointed !== frames)
					throw new Error();
			}
		} finally {
			validation.close();
		}
		const storage = await openNodeSqliteStorage(target);
		try {
			if (!(await storage.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT))) throw new Error();
			yield storage;
		} finally {
			await storage.close(BACKGROUND_CONTEXT);
		}
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
}

type Range = { start: number; end: number };
const inRange = (time: number, range: Range) => time >= range.start && time < range.end;

type Month = { entries: EntryRecord[]; started: boolean; last: number };

/** Append one scan page. False means the month follows this conversation's first contribution. */
function intake(
	month: Month,
	conversationId: ConversationId,
	range: Range,
	page: readonly EntryRecord[],
	visit: () => void,
) {
	for (const entry of page) {
		visit();
		if (entry.conversationId !== conversationId || !Number.isSafeInteger(entry.id) || entry.id <= month.last)
			throw new Error();
		month.last = entry.id;
		for (const message of entry.model ?? []) {
			if (!Number.isSafeInteger(message.timestamp)) throw new Error();
			// ConversationRecord has no creation time; use the first timestamped contribution.
			if (!month.started && !inRange(message.timestamp, range)) return false;
			month.started = true;
		}
		month.entries.push(entry);
	}
	return true;
}

// Same head and range as Pi's raw active transcript, in original entry order, before context edits.
function retainedHead(entries: EntryRecord[]): EntryRecord[] {
	const head = entries.findLast((entry) => entry.head !== undefined);
	if (!head) return entries;
	const start = head.head;
	if (start === undefined || !entries.some((entry) => entry.id === start && entry.id <= head.id)) throw new Error();
	return entries.filter((entry) => entry === head || (entry.id >= start && entry.head === undefined));
}

async function entriesInMonth(storage: Storage, conversationId: ConversationId, range: Range, visit: () => void) {
	const month: Month = { entries: [], started: false, last: 0 };
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanEntries({ conversationId, order: "ascending" }, PAGE, cursor, BACKGROUND_CONTEXT);
		if (!intake(month, conversationId, range, page.items, visit)) return [];
		cursor = page.next;
	} while (cursor);
	return month.started ? retainedHead(month.entries) : [];
}

async function providerSession(storage: Storage, conversationId: ConversationId) {
	const address = { kind: ProviderDoc.definition.kind, scope: { kind: "conversation" as const, conversationId } };
	const record = await storage.findDocument(address, "current", BACKGROUND_CONTEXT);
	const doc = record && (await storage.document(record.id, "current", BACKGROUND_CONTEXT));
	const id = doc?.value.sessionId;
	if (doc?.version !== ProviderDoc.definition.version || typeof id !== "string" || !id) throw new Error();
	return id;
}

type Limits = { bytes: number; entries: number; conversations: number };

async function* storedSessions(storage: Storage, range: Range, limits: Limits) {
	let remainingEntries = limits.entries;
	let remainingConversations = limits.conversations;
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanConversations({}, PAGE, cursor, BACKGROUND_CONTEXT);
		for (const record of page.items) {
			if (--remainingConversations < 0) throw new Error();
			if (record.parent !== undefined) continue;
			const entries = await entriesInMonth(storage, record.id, range, () => {
				if (--remainingEntries < 0) throw new Error();
			});
			if (entries.length > 0) yield { entries, id: await providerSession(storage, record.id) };
		}
		cursor = page.next;
	} while (cursor);
}

export async function* durableSessions(
	path: string,
	source: string,
	range: Range,
	limits: Limits,
	spend: (bytes: number) => void,
) {
	for await (const storage of withCapture(path, source, limits.bytes, spend)) {
		yield* storedSessions(storage, range, limits);
	}
}
