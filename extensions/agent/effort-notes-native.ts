import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId, GenerationHooks } from "@earendil-works/pi-durable";
import type { EffortPrompt } from "./effort-awareness.ts";
import {
	applyChanges,
	EFFORT_STALE_BYTES,
	EFFORT_UPDATE_BUDGET,
	effortDelta,
	formatEffortStale,
	formatEffortUpdate,
	seenInSection,
	seenOf,
	type EffortChange,
	type EffortCoverage,
	type EffortPromptRow,
	type EffortSeen,
} from "./effort-update.ts";

/**
 * Durable form of stable effort awareness. Durable renders sections before every request and stores
 * a changed section as a positional system entry, so the `agent-efforts` section keeps its bytes
 * between window points. The first request of each run reads awareness; later requests read only
 * local main. A change becomes one frozen update note after that request's last message, and the
 * request hook keeps the note at that position on each later request. Notes live in
 * host memory: a host restart or eviction keeps the section, which Durable restores from the
 * transcript, and drops the notes, so the next change is computed against the section alone.
 *
 * A window opens when the section is first written for a conversation and again at a context head,
 * such as a compaction or reset. Inside a window the text never changes: a change too large for one
 * note, or notes that would pass the byte budget, close the window's notices with one stale notice
 * that points at agent_intent read. A host without the request hook cannot place a note, so the
 * window stays closed and the section keeps its text and its pointer. A context head comes from
 * the host's committed transcript, not from the section's presence in `shown`, because a compaction
 * can retain the older system section.
 */

/** A note follows one message of the request, found by role, timestamp and content digest. */
interface Anchor {
	readonly role: Message["role"];
	readonly timestamp: number;
	readonly digest: string;
}
interface Note {
	readonly anchor: Anchor;
	readonly text: string;
	readonly change: EffortChange;
	readonly bytes: number;
	/** This note closed the window's notices. */
	readonly stale?: true;
}
interface Conversation {
	baseline: string;
	baseSeen: EffortSeen;
	notes: Note[];
	/** The run whose first request already decided this conversation's section. */
	decided?: string;
	/** The projection for the next request hook, or just local main within a run. */
	pending?: { rows: readonly EffortPromptRow[]; coverage?: EffortCoverage; only?: "Local main" };
	/** The window's notices are closed; the section keeps its text and points at agent_intent read. */
	stale?: boolean;
	/** The request hook has run for this conversation. */
	hooked?: boolean;
}

const NATIVE_EFFORT_CONVERSATIONS = 256;
const SECTION = "agent-efforts";

function messageDigest(message: Message): string {
	return createHash("sha256").update(JSON.stringify(message)).digest("hex").slice(0, 16);
}

/** The tagged section text Durable shows, without its tags. */
function shownText(shown: Readonly<Record<string, string>>): string | undefined {
	const value = shown[SECTION];
	if (value === undefined) return undefined;
	const open = `<${SECTION}>\n`;
	const close = `\n</${SECTION}>`;
	return value.startsWith(open) && value.endsWith(close) ? value.slice(open.length, -close.length) : value;
}

/** Index of each note's anchor in this request, or -1 when the anchor left the context. */
function anchorIndexes(messages: readonly Message[], notes: readonly Note[]): number[] {
	const stamps = new Set(notes.map((note) => note.anchor.timestamp));
	const candidates = new Map<string, number[]>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role === "system" || !stamps.has(message.timestamp)) continue;
		const key = `${message.role}\u0000${message.timestamp}`;
		const list = candidates.get(key) ?? [];
		list.push(index);
		candidates.set(key, list);
	}
	const digests = new Map<number, string>();
	return notes.map(({ anchor }) => {
		for (const index of candidates.get(`${anchor.role}\u0000${anchor.timestamp}`) ?? []) {
			let digest = digests.get(index);
			if (digest === undefined) {
				digest = messageDigest(messages[index]);
				digests.set(index, digest);
			}
			if (digest === anchor.digest) return index;
		}
		return -1;
	});
}

/**
 * A new host or an evicted conversation keeps the section the transcript already holds. The text of
 * a failed read is a window's section too, so a later working read reports its rows instead of
 * replacing it.
 */
function adoptShown(shown: Readonly<Record<string, string>>): Conversation | undefined {
	const text = shownText(shown);
	return text === undefined ? undefined : { baseline: text, baseSeen: seenInSection(text), notes: [] };
}

function noteMessage(note: Note): Message {
	return { role: "user", content: [{ type: "text", text: note.text }], timestamp: note.anchor.timestamp };
}

export class NativeEffortNotes {
	private readonly conversations = new Map<ConversationId, Conversation>();
	private readonly limit: number;
	constructor(limit = NATIVE_EFFORT_CONVERSATIONS) {
		this.limit = limit;
	}

	private keep(id: ConversationId, state: Conversation): Conversation {
		this.conversations.delete(id);
		this.conversations.set(id, state);
		while (this.conversations.size > this.limit) {
			const oldest = this.conversations.keys().next().value;
			if (oldest === undefined) break;
			this.conversations.delete(oldest);
		}
		return state;
	}

	private seen(state: Conversation): EffortSeen {
		return applyChanges(
			state.baseSeen,
			state.notes.map((note) => note.change),
		);
	}

	/**
	 * The section text of one request. `run` names the current run; within a decided run only
	 * `readMain` runs. `fresh` marks a context head, where the window opens again. `read` resolves
	 * undefined when awareness is unavailable. An established window with no section keeps no
	 * section; a cold reopen adopts the section the transcript shows.
	 */
	async section(
		input: {
			conversationId: ConversationId;
			shown: Readonly<Record<string, string>>;
			run: string | undefined;
			fresh: boolean;
		},
		read: () => Promise<EffortPrompt | undefined>,
		unavailable: string,
		readMain?: () => Promise<readonly EffortPromptRow[]>,
	): Promise<string | undefined> {
		const id = input.conversationId;
		const previous = this.conversations.get(id);
		if (input.fresh) {
			const prompt = await read();
			return this.keep(id, {
				baseline: prompt?.text ?? unavailable,
				baseSeen: seenOf(prompt?.rows ?? []),
				notes: [],
				decided: input.run,
				hooked: previous?.hooked,
			}).baseline;
		}
		const state = previous ?? adoptShown(input.shown);
		if (state === undefined) return undefined;
		if (input.run !== undefined && input.run !== state.decided) {
			state.decided = input.run;
			// A host without the note hook keeps the section and its pointer to agent_intent read.
			if (state.pending !== undefined && !state.hooked) state.stale = true;
			const prompt = state.stale ? undefined : await read();
			state.pending = prompt === undefined ? undefined : { rows: prompt.rows, coverage: prompt.coverage };
		} else if (input.run !== undefined) {
			await this.refreshMain(state, readMain);
		}
		return this.keep(id, state).baseline;
	}

	private async refreshMain(state: Conversation, readMain?: () => Promise<readonly EffortPromptRow[]>): Promise<void> {
		if (readMain && state.hooked && !state.stale && state.pending === undefined)
			state.pending = { rows: await readMain(), only: "Local main" };
	}

	/** Drop notes whose anchor left the context; the notice that closed a window reopens it when lost. */
	private retained(state: Conversation, messages: readonly Message[]): number[] {
		const indexes = anchorIndexes(messages, state.notes);
		if (!indexes.includes(-1)) return indexes;
		const lostStale = state.notes.some((note, index) => indexes[index] < 0 && note.stale === true);
		state.notes = state.notes.filter((_, index) => indexes[index] >= 0);
		if (lostStale) state.stale = false;
		return indexes.filter((index) => index >= 0);
	}

	/** Turn pending rows into one note after the request's last message. */
	private place(state: Conversation, messages: readonly Message[], indexes: number[]): void {
		const pending = state.pending;
		if (pending === undefined) return;
		const last = messages.findLastIndex((message) => message.role !== "system");
		if (last < 0) return;
		state.pending = undefined;
		const delta = effortDelta(this.seen(state), pending.rows, pending);
		if (delta === undefined) return;
		const change = formatEffortUpdate(delta);
		const bytes = state.notes.reduce((sum, note) => sum + note.bytes, 0);
		const stale = change === undefined || bytes + change.bytes + EFFORT_STALE_BYTES > EFFORT_UPDATE_BUDGET;
		const update = stale ? formatEffortStale() : change;
		const anchor = messages[last];
		state.notes.push({
			anchor: { role: anchor.role, timestamp: anchor.timestamp, digest: messageDigest(anchor) },
			text: update.text,
			change: update.change,
			bytes: update.bytes,
			...(stale ? { stale: true } : {}),
		});
		indexes.push(last);
		if (stale) state.stale = true;
	}

	/** The request with every retained note after its anchor. */
	private apply(
		state: Conversation,
		messages: readonly Message[],
		indexes: readonly number[],
	): readonly Message[] | undefined {
		if (state.notes.length === 0) return undefined;
		const after = new Map<number, Message[]>();
		state.notes.forEach((note, index) => {
			const list = after.get(indexes[index]) ?? [];
			list.push(noteMessage(note));
			after.set(indexes[index], list);
		});
		const result: Message[] = [];
		messages.forEach((message, index) => {
			result.push(message);
			for (const note of after.get(index) ?? []) result.push(note);
		});
		return result;
	}

	/**
	 * The request with every retained note after its anchor. A note whose anchor left the context
	 * (compaction, rewind, reset) is no longer seen. Sections render before the hooks of each request,
	 * so the request after a section read turns its rows into a note after the request's last message.
	 */
	request(conversationId: ConversationId, messages: readonly Message[]): readonly Message[] | undefined {
		const state = this.conversations.get(conversationId);
		if (state === undefined) return undefined;
		state.hooked = true;
		const indexes = this.retained(state, messages);
		this.place(state, messages, indexes);
		return this.apply(state, messages, indexes);
	}
}

/**
 * Process-global key shared by the agent contribution, which keeps each conversation's notes, and the
 * host's request hook, which inserts them. The two can load as separate module instances.
 */
const EFFORT_NOTES_KEY = Symbol.for("pi.agent.effort-notes");
type PublishedNotes = Pick<NativeEffortNotes, "request">;

function publishedNotes(): Map<string, PublishedNotes> | undefined {
	const globals = globalThis as unknown as Record<PropertyKey, unknown>;
	if (globals[EFFORT_NOTES_KEY] === undefined) globals[EFFORT_NOTES_KEY] = { version: 1, hosts: new Map() };
	const store = globals[EFFORT_NOTES_KEY] as { version?: unknown; hosts?: unknown } | null;
	return typeof store === "object" && store !== null && store.version === 1 && store.hosts instanceof Map
		? (store.hosts as Map<string, PublishedNotes>)
		: undefined;
}

/** Make one storage's notes available to its host's request hook; the result withdraws them. */
export function publishEffortNotes(storageId: string, notes: PublishedNotes): () => void {
	const hosts = publishedNotes();
	hosts?.set(storageId, notes);
	return () => {
		if (hosts?.get(storageId) === notes) hosts.delete(storageId);
	};
}

/**
 * The request hook that inserts one storage's effort notes. The host installs it after every
 * contribution, beside the route and continuity notes, so no contribution's hook receives an
 * effort note as task input.
 */
export function effortNoteRequestHooks(storageId: string): Partial<GenerationHooks> {
	return {
		beforeRequest(request, api) {
			const messages = publishedNotes()?.get(storageId)?.request(api.conversationId, request.messages);
			return messages === undefined ? undefined : { messages };
		},
	};
}
