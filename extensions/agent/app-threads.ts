/**
 * Peer threads for the Agent app: the list, one thread's frame, members and exchange, and the
 * operator's posts. Every read and post goes through the collaboration owner's own route
 * (`manager.collaborate`) as the session that opened the app, and every answer is checked against
 * the owner's shape before the page sees it.
 */
import { randomUUID } from "node:crypto";
import type { CollaborationPage, CollaborationSummary } from "./collaboration-contract.ts";
import { receiptSequence, threadDiscovery, threadPage, type Collaborate, type ThreadDiscovery } from "./thread-data.ts";

/** Discovery pages of the global list, storages followed for omitted threads, and pages per storage. */
const MAX_PAGES = 64;
const MAX_SOURCES = 16;
const MAX_SOURCE_PAGES = 8;
/** Wake choices one post carries at most; the owner refuses more. */
const MAX_NOTIFY = 16;

export interface AppThreadList {
	readonly threads: CollaborationSummary[];
	/** What the read did not reach, in plain words; absent when it covered every thread. */
	readonly gap?: string;
}

export interface AppThreadPage {
	readonly thread: CollaborationPage["thread"];
	readonly events: CollaborationPage["events"];
	readonly nextBefore: number | null;
	readonly pending: number;
	readonly complete: boolean;
	/** Display names of the members and senders the app knows. */
	readonly names: Record<string, string>;
	/** The session that opened the app, which posts as the operator; a post never wakes its own sender. */
	readonly self: string;
}

interface Coverage {
	complete: boolean;
	omitted: number;
	unavailable: number;
	sourcesUnavailable: Set<string>;
	sourcesSkipped: Set<string>;
	bounded: boolean;
	stalled: boolean;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function gap(read: Coverage): string | undefined {
	const parts: string[] = [];
	if (read.sourcesUnavailable.size)
		parts.push(`${plural(read.sourcesUnavailable.size, "source storage is", "source storages are")} unavailable`);
	if (read.sourcesSkipped.size)
		parts.push(`${plural(read.sourcesSkipped.size, "source storage was", "source storages were")} not read`);
	if (read.omitted) parts.push(`${plural(read.omitted, "thread is", "threads are")} omitted`);
	if (read.unavailable) parts.push(`${plural(read.unavailable, "record is", "records are")} unavailable`);
	if (read.bounded) parts.push("the page limit is reached");
	if (read.stalled) parts.push("a repeated page cursor stopped the read");
	if (!parts.length && !read.complete) parts.push("the read is incomplete");
	return parts.length ? `Some threads are not listed: ${parts.join(", ")}.` : undefined;
}

function text(value: unknown, name: string, max: number): string {
	if (typeof value !== "string" || !value) throw new Error(`The ${name} is missing.`);
	if (value.length > max) throw new Error(`The ${name} is too long.`);
	return value;
}

/** Record one discovery page: its threads, what it covered and the storages that hold omitted threads. */
function absorb(
	result: ThreadDiscovery,
	sessionId: string | undefined,
	page: number,
	found: Map<string, CollaborationSummary>,
	sources: Map<string, number>,
	coverage: Coverage,
): void {
	for (const item of result.items) found.set(item.id, item);
	// Every page of the global list repeats the figures of the whole catalogue; a storage page reports its own.
	if (sessionId !== undefined || page === 0) {
		coverage.omitted += result.coverage.omitted;
		coverage.unavailable += result.coverage.unavailable ?? 0;
	}
	for (const source of result.sources ?? []) {
		if (source.unavailable) coverage.sourcesUnavailable.add(source.sessionId);
		else if (sessionId === undefined && source.omitted > 0) sources.set(source.sessionId, source.omitted);
	}
}

export class AppThreads {
	/** One request identity per unconfirmed post content, so a retry of the same post is kept once. */
	private readonly requests = new Map<string, string>();
	private readonly collaborate: Collaborate;
	private readonly nameFor: (id: string) => string | undefined;
	private readonly self: string;

	constructor(collaborate: Collaborate, nameFor: (id: string) => string | undefined, self: string) {
		this.collaborate = collaborate;
		this.nameFor = nameFor;
		this.self = self;
	}

	/** Every discovery page, then the storages that reported omitted threads, within fixed bounds. */
	async list(): Promise<AppThreadList> {
		const found = new Map<string, CollaborationSummary>();
		const sources = new Map<string, number>();
		const coverage: Coverage = {
			complete: true,
			omitted: 0,
			unavailable: 0,
			sourcesUnavailable: new Set(),
			sourcesSkipped: new Set(),
			bounded: false,
			stalled: false,
		};
		await this.pages(undefined, MAX_PAGES, found, sources, coverage);
		const pending = [...sources];
		for (const [sessionId] of pending.slice(MAX_SOURCES)) coverage.sourcesSkipped.add(sessionId);
		for (const [sessionId, omitted] of pending.slice(0, MAX_SOURCES)) {
			// The storage's own read covers the threads the global list omitted for it.
			coverage.omitted = Math.max(0, coverage.omitted - omitted);
			await this.pages(sessionId, MAX_SOURCE_PAGES, found, sources, coverage);
		}
		const threads = [...found.values()].sort(
			(a, b) => Number(a.closed) - Number(b.closed) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
		);
		const missing = gap(coverage);
		return { threads, ...(missing ? { gap: missing } : {}) };
	}

	private async pages(
		sessionId: string | undefined,
		limit: number,
		found: Map<string, CollaborationSummary>,
		sources: Map<string, number>,
		coverage: Coverage,
	): Promise<void> {
		let cursor: string | undefined;
		for (let page = 0; page < limit; page++) {
			const result = await this.collaborate({
				action: "list",
				...(sessionId ? { sessionId } : {}),
				...(cursor ? { cursor } : {}),
			});
			if (!threadDiscovery(result)) throw new Error("The host returned an invalid thread list.");
			absorb(result, sessionId, page, found, sources, coverage);
			if (!result.nextCursor) {
				coverage.complete &&= result.coverage.complete;
				return;
			}
			if (result.nextCursor === cursor) {
				coverage.stalled = true;
				return;
			}
			cursor = result.nextCursor;
			if (page + 1 >= limit) coverage.bounded = true;
		}
	}

	/** The newest page of one thread, or the page before `before`. */
	async read(threadIdValue: unknown, before?: unknown): Promise<AppThreadPage> {
		const threadId = text(threadIdValue, "thread identity", 256);
		if (before !== undefined && (!Number.isSafeInteger(before) || (before as number) < 1))
			throw new Error("The thread position is invalid.");
		const result = await this.collaborate({ action: "read", threadId, ...(before ? { before } : {}) });
		if (!threadPage(result) || result.thread.id !== threadId)
			throw new Error("The host returned an invalid thread page.");
		const names: Record<string, string> = {};
		for (const id of new Set([
			...result.thread.members.map((member) => member.identity),
			...result.events.map((event) => event.sender),
			result.thread.creator,
		])) {
			const name = this.nameFor(id);
			if (name && name !== id) names[id] = name;
		}
		return {
			thread: result.thread,
			events: result.events,
			nextBefore: result.nextBefore,
			pending: result.pending,
			complete: result.coverage.complete,
			names,
			self: this.self,
		};
	}

	/** Post as the operator through the opening session. A retry of the same unconfirmed post reuses its request. */
	async post(input: unknown): Promise<{ sequence: number; text: string }> {
		const value = (input ?? {}) as Record<string, unknown>;
		const threadId = text(value.threadId, "thread identity", 256);
		const message = text(typeof value.message === "string" ? value.message.trim() : value.message, "message", 24_000);
		const chosen = value.notify === undefined ? [] : value.notify;
		if (
			!Array.isArray(chosen) ||
			chosen.length > MAX_NOTIFY ||
			!chosen.every((item) => typeof item === "string" && item && item.length <= 256)
		)
			throw new Error(`Wake at most ${MAX_NOTIFY} members.`);
		const notify = (chosen as string[]).filter((identity) => identity !== this.self);
		const replyTo = value.replyTo;
		if (replyTo !== undefined && (!Number.isSafeInteger(replyTo) || (replyTo as number) < 1))
			throw new Error("The reply target is invalid.");
		const key = JSON.stringify([threadId, message, notify, replyTo ?? null]);
		const requestId = this.requests.get(key) ?? randomUUID();
		this.requests.set(key, requestId);
		const result = await this.collaborate({
			action: "post",
			threadId,
			message,
			notify,
			...(replyTo ? { replyTo } : {}),
			origin: "operator",
			requestId,
		});
		const sequence = receiptSequence(result, threadId);
		this.requests.delete(key);
		const woke = notify.length ? ` It wakes ${plural(notify.length, "member", "members")}.` : "";
		return { sequence, text: `Posted.${woke}` };
	}
}
