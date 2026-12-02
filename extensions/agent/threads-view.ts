import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type KeybindingsManager,
	Markdown,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type Control, actionControl, menuControl } from "./key-row.ts";
import { TextField } from "./view-fields.ts";
import { HitMap } from "./view-hits.ts";
import { keyInput, keyMatches, keyText } from "./view-keys.ts";
import type { Action } from "./view-model.ts";
import { AgentComposer } from "./agent-composer.ts";
import type { CollaborationEvent, CollaborationPage, CollaborationSummary } from "./collaboration-contract.ts";
import { fitLine, highlightRow, readingGeometry } from "./dashboard-layout.ts";
import { dashboardTime } from "./dashboard-time.ts";
import {
	type Collaborate,
	memberDeclarationLines,
	plainThreadText,
	receiptSequence,
	type ThreadDiscovery,
	type ThreadDraft,
	type ThreadsState,
	threadDiscovery,
	threadPage,
} from "./thread-data.ts";

export interface ThreadsViewOptions {
	tui: TUI;
	theme: Theme;
	keys: KeybindingsManager;
	state: ThreadsState;
	collaborate: Collaborate;
	/** A display name for a participant identity; the identity itself when no name is known. */
	nameFor(id: string): string;
	/** The author's model and thinking level, already painted, when the agent list knows them. */
	modelFor?(id: string): string | undefined;
	exactTime(): boolean;
	toggleTime(): void;
	/** Show a participant's conversation. */
	openParticipant?(id: string): void;
	redraw(): void;
	/** Escape from the list: leave the Threads view. */
	onExit(): void;
}

type Region = "list" | "find" | "exchange" | "composer";
type Panel = "exchange" | "members" | "details" | "replies";
/** The focus whose keys the footer describes. */
type Focus = "list" | "find" | "exchange" | "members" | "details" | "replies" | "composer";

/** One thread's loaded exchange: the newest page and every earlier page read since. */
interface ThreadRead {
	page: CollaborationPage;
	events: CollaborationEvent[];
	nextBefore: number | null;
}

/** Discovery pages read per refresh, and scoped storages followed after them. Both bound one refresh. */
const MAX_PAGES = 64;
const MAX_SOURCES = 16;
const MAX_SOURCE_PAGES = 8;
/** A roster notice rereads the selected thread at once; the whole discovery at most this often. */
const DISCOVERY_INTERVAL_MS = 10_000;
/** A post longer than this many rendered lines opens as a preview of PREVIEW_LINES lines. */
const LONG_POST_LINES = 40;
const PREVIEW_LINES = 24;
/** Maximum purpose rows in the reading header. */
const PURPOSE_ROWS = 2;
/** Rows a thread's title takes in the list before it is shortened. */
const TITLE_ROWS = 2;

/** One rendered exchange entry: its rows, the row that toggles a long post, and its post header row. */
interface EventRows {
	readonly lines: string[];
	readonly toggle?: number;
	readonly header?: number;
}

/** A reading position in the exchange: the document top, or one event and a row inside it. */
type ExchangeAnchor = "document" | { sequence: number; offset: number };

/** What one discovery read covered: its own pages, the sources it followed and where it stopped. */
interface DiscoveryRead {
	complete: boolean;
	visited: number;
	omitted: number;
	unavailable: number;
	/** Source storages the read could not include, and those it stopped before following. */
	sourcesUnavailable: Set<string>;
	sourcesSkipped: Set<string>;
	/** A page bound or a repeated cursor stopped the read before the owner ran out of pages. */
	bounded: boolean;
	stalled: boolean;
}

/** Where one event sits in the exchange document. */
interface ExchangeSpan {
	readonly start: number;
	readonly end: number;
	readonly header: number | undefined;
	readonly toggle: number | undefined;
	readonly event: CollaborationEvent;
}

/** The exchange's place on screen and its first document row. */
interface ExchangeArea {
	readonly x0: number;
	readonly y0: number;
	readonly width: number;
	readonly height: number;
	readonly start: number;
}

/** Structural events read as one muted line; their payload belongs to Details or Members. */
const STRUCTURAL_EVENTS: Record<string, string> = {
	create: "created the thread",
	revise: "revised the frame",
	join: "joined",
	leave: "left",
	close: "closed the thread",
};

const oneLine = (text: string) => plainThreadText(text).replace(/\s+/g, " ").trim();
/** Whether one event can be the target of a reply; structural events carry no post header. */
const replyable = (event: CollaborationEvent) => !(event.kind in STRUCTURAL_EVENTS);
const emptyDiscovery = (): DiscoveryRead => ({
	complete: true,
	visited: 0,
	omitted: 0,
	unavailable: 0,
	sourcesUnavailable: new Set(),
	sourcesSkipped: new Set(),
	bounded: false,
	stalled: false,
});
/** Clip with one ellipsis character; the generic line fit must never add its own three dots. */
/** Card colours of a post: a header bar over a body in Pi's neutral block colour. */
const CARD_HEADER = "selectedBg";
const CARD_BODY = "toolPendingBg";
/** Columns of padding inside a card, at the left and right of its text. */
const CARD_PADDING = 3;
/**
 * One row split at half height between two card colours, so a card's padding is half a row; undefined
 * is the terminal's own background. A colour the escape does not name as a background keeps a full row.
 */
function halfRow(
	theme: Theme,
	upper: typeof CARD_HEADER | typeof CARD_BODY | undefined,
	lower: typeof CARD_HEADER | typeof CARD_BODY | undefined,
	width: number,
): string {
	const foreground = (token: typeof CARD_HEADER | typeof CARD_BODY) => {
		const sequence = theme.getBgAnsi(token);
		const match = /^\x1b\[(\d+)((?:;\d+)*)m$/u.exec(sequence);
		const code = match ? Number(match[1]) : Number.NaN;
		if (code === 48) return `\x1b[38${match?.[2] ?? ""}m`;
		if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) return `\x1b[${code - 10}m`;
		return undefined;
	};
	const run = (glyph: string, colour: string | undefined, background = "") =>
		colour ? `${colour}${background}${glyph.repeat(width)}\x1b[39;49m` : undefined;
	if (upper && lower) return run("▀", foreground(upper), theme.getBgAnsi(lower)) ?? theme.bg(lower, " ".repeat(width));
	if (upper) return run("▀", foreground(upper)) ?? theme.bg(upper, " ".repeat(width));
	if (lower) return run("▄", foreground(lower)) ?? theme.bg(lower, " ".repeat(width));
	return " ".repeat(width);
}

/** Cards span the reading width, so every post lines up with the next. */
function cardWidth(width: number): number {
	return Math.max(10, readingGeometry(width).textWidth);
}
const clip = (text: string, width: number) => truncateToWidth(text, Math.max(1, width), "…");
const reason = (error: unknown) => oneLine(String(error instanceof Error ? error.message : error));
const bySequence = (a: CollaborationEvent, b: CollaborationEvent) => a.sequence - b.sequence;

/** The newest page merged with events already read; earlier pages stay reachable. */
function mergeNewest(previous: ThreadRead | undefined, page: CollaborationPage): ThreadRead {
	const events = new Map<number, CollaborationEvent>();
	for (const event of previous?.events ?? []) events.set(event.sequence, event);
	for (const event of page.events) events.set(event.sequence, event);
	const last = previous?.events.at(-1)?.sequence ?? 0;
	const joined = Boolean(previous) && page.events.some((event) => event.sequence <= last);
	return {
		page,
		events: [...events.values()].sort(bySequence),
		nextBefore: joined && previous ? previous.nextBefore : page.nextBefore,
	};
}

/**
 * Threads as a two-pane view: every thread on the left, newest first with open threads leading,
 * and the selected thread's exchange on the right with a composer for posting. Discovery reads
 * every page on its own; the operator never pages through storages. Reading is passive; only the
 * labelled Send posts, and a closed thread refuses posting.
 */
export class ThreadsView {
	private readonly options: ThreadsViewOptions;
	private readonly hits = new HitMap();
	private readonly find = new TextField("Find");
	private readonly composer: AgentComposer;
	private readonly threads = new Map<string, CollaborationSummary>();
	private readonly reads = new Map<string, ThreadRead>();
	private readonly earlierReads = new Set<string>();
	private region: Region = "list";
	private panel: Panel = "exchange";
	/** The last render showed both panes; a narrow window shows the pane that holds focus. */
	private wide = false;
	private loading = false;
	private loadedOnce = false;
	private again = false;
	private discoveredAt = 0;
	private generation = 0;
	private readGeneration = 0;
	/** Read failures, kept with the thread whose read failed. */
	private readonly readErrors = new Map<string, string>();
	/** The newest read started for each thread, so an older result cannot report over it. */
	private readonly readAt = new Map<string, number>();
	private listError?: string;
	private notice?: { text: string; kind: "info" | "success" | "warning" | "error" };
	/** A post result per thread, kept with the thread whose draft it describes. */
	private readonly receipts = new Map<string, { text: string; kind: "info" | "success" | "warning" | "error" }>();
	private listScroll = 0;
	private listReveal = true;
	/** The closed-thread disclosure is view-local: expanded and keyboard-focused. */
	private closedExpanded = false;
	private closedFocused = false;
	/** Derived lines, keyed by content signature, width and display state (spec 4.5). */
	private listCache?: {
		key: string;
		value: { lines: string[]; blocks: Array<{ id: string; start: number; size: number }>; disclosure?: number };
	};
	private exchangeCache?: {
		key: string;
		lines: Map<number, EventRows>;
		/** The assembled rows of an unchanged exchange; a frame without a change returns them. */
		document?: { lines: string[]; spans: ExchangeSpan[] };
	};
	/** The distinct senders and the sequences of the loaded events, read once for each loaded range. */
	private exchangeEvents?: {
		events: readonly CollaborationEvent[];
		first: number | undefined;
		last: number | undefined;
		senders: string[];
		sequences: string;
	};
	/** Long posts the operator opened or closed against the view's default; Ctrl+O flips the default. */
	private readonly postChoices = new Set<string>();
	private postsOpen = false;
	/** The top visible exchange row, kept by event so a rebuilt document does not move the reader. */
	private exchangeTop?: ExchangeAnchor;
	/** The window follows the newest post: opening a thread and End show its start, and a new post moves there. */
	private exchangeFollow = true;
	/** The last render's exchange geometry, for scroll steps and anchor capture. */
	private exchangeSpans: readonly ExchangeSpan[] = [];
	private exchangeStart = 0;
	private exchangeMax = 0;
	private detailsOffset = 0;
	/** The selected member row of the Members panel and the first row its viewport shows. */
	private memberIndex = 0;
	private memberStart = 0;
	private memberRows = 1;
	/** The chosen post of the reply panel and the first row its viewport shows. */
	private replyIndex = 0;
	private replyStart = 0;
	private replyRows = 1;
	/** Facts of the last completed discovery; absent before the first one. */
	private discovery?: DiscoveryRead;
	/** A thread opened from elsewhere (a related effort's contact thread) returns there on Escape. */
	private direct = false;
	private disposed = false;
	private readonly mainAuthorIds = new Map<string, string>();

	constructor(options: ThreadsViewOptions) {
		this.options = options;
		this.composer = new AgentComposer({
			tui: options.tui,
			theme: options.theme,
			keys: options.keys,
			onSubmit: (text) => void this.post(text),
			onEscape: () => {
				this.region = "exchange";
				this.options.redraw();
			},
			onChange: (text) => {
				const draft = this.draft();
				if (draft && draft.text !== text) {
					draft.text = text;
					draft.revision++;
				}
			},
		});
	}

	/** A thread's title from discovery or a read page, when this view has seen it. */
	title(id: string): string | undefined {
		return this.threads.get(id)?.title ?? this.reads.get(id)?.page.thread.title;
	}

	/** Every title that `title` can return. A holder that drew a title elsewhere compares two marks. */
	titleMark(): string {
		let mark = "";
		for (const [id, thread] of this.threads) mark += `${id}\u0000${thread.title}\u0001`;
		for (const [id, read] of this.reads)
			if (!this.threads.has(id)) mark += `${id}\u0000${read.page.thread.title}\u0001`;
		return mark;
	}

	/** Show the view: read every thread, and open one thread when asked. */
	open(threadId?: string): void {
		this.direct = Boolean(threadId);
		this.panel = "exchange";
		this.memberIndex = 0;
		this.memberStart = 0;
		this.replyIndex = 0;
		this.replyStart = 0;
		this.exchangeTop = undefined;
		this.exchangeFollow = true;
		if (threadId) this.select(threadId);
		else if (this.options.state.selected) this.select(this.options.state.selected);
		this.region = threadId ? "exchange" : "list";
		void this.discover(true);
	}

	/** Reread the selected thread now and the thread list when the last read is old enough. */
	async refresh(): Promise<void> {
		const selected = this.options.state.selected;
		if (selected) void this.readThread(selected);
		await this.discover(false);
	}

	/** Read the selected thread and the whole thread list again on request. */
	private retry(): void {
		this.listError = undefined;
		const selected = this.options.state.selected;
		if (selected) void this.readThread(selected);
		void this.discover(true);
	}

	// --- data -----------------------------------------------------------------

	private sorted(): CollaborationSummary[] {
		const terms = oneLine(this.find.value).toLocaleLowerCase().split(" ").filter(Boolean);
		return [...this.threads.values()]
			.filter((thread) => {
				if (!terms.length) return true;
				const text = `${thread.title} ${thread.purpose ?? ""}`.toLocaleLowerCase();
				return terms.every((term) => text.includes(term));
			})
			.sort((a, b) => Number(a.closed) - Number(b.closed) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
	}

	private async call(input: Record<string, unknown>): Promise<unknown> {
		return this.options.collaborate(input);
	}

	/** Read every discovery page, then the storages that reported omitted threads. */
	private async discover(force: boolean): Promise<void> {
		if (this.disposed || (!force && Date.now() - this.discoveredAt < DISCOVERY_INTERVAL_MS)) return;
		if (this.loading) {
			this.again = true;
			return;
		}
		this.loading = true;
		const generation = ++this.generation;
		const facts = emptyDiscovery();
		try {
			const found = await this.collect(generation, facts);
			if (!found || !this.current(generation)) return;
			this.threads.clear();
			for (const [id, thread] of found) this.threads.set(id, thread);
			this.listError = undefined;
			this.discovery = facts;
			this.discoveredAt = Date.now();
		} catch (error) {
			if (this.current(generation)) this.listError = `Threads could not be read: ${reason(error)}`;
		} finally {
			this.discovered();
		}
	}

	private async collect(
		generation: number,
		facts: DiscoveryRead,
	): Promise<Map<string, CollaborationSummary> | undefined> {
		const found = new Map<string, CollaborationSummary>();
		const sources = new Map<string, number>();
		await this.pages(generation, undefined, MAX_PAGES, found, sources, facts);
		if (!this.current(generation)) return undefined;
		const pending = [...sources.keys()];
		for (const sessionId of pending.slice(MAX_SOURCES)) facts.sourcesSkipped.add(sessionId);
		for (const sessionId of pending.slice(0, MAX_SOURCES)) {
			if (!this.current(generation)) return undefined;
			await this.pages(generation, sessionId, MAX_SOURCE_PAGES, found, sources, facts);
		}
		return found;
	}

	private discovered(): void {
		this.loading = false;
		this.loadedOnce = true;
		if (this.disposed) return;
		// The newest thread is shown at once; reading it is passive.
		const first = this.sorted()[0];
		if (!this.options.state.selected && first) this.select(first.id);
		this.options.redraw();
		if (!this.again) return;
		this.again = false;
		void this.discover(true);
	}

	private async pages(
		generation: number,
		sessionId: string | undefined,
		limit: number,
		found: Map<string, CollaborationSummary>,
		sources: Map<string, number>,
		facts: DiscoveryRead,
	): Promise<void> {
		let cursor: string | undefined;
		for (let page = 0; page < limit; page++) {
			const result = await this.call({
				action: "list",
				...(sessionId ? { sessionId } : {}),
				...(cursor ? { cursor } : {}),
			});
			if (!this.current(generation)) return;
			if (!threadDiscovery(result)) throw new Error("the host returned an invalid thread list");
			this.absorb(result, sessionId === undefined, found, sources);
			this.cover(facts, result, sessionId === undefined, page);
			if (!result.nextCursor) return;
			// A repeated cursor cannot advance; the read is partial and must say so.
			if (result.nextCursor === cursor) {
				facts.stalled = true;
				return;
			}
			cursor = result.nextCursor;
			if (page + 1 >= limit) facts.bounded = true;
		}
	}

	/**
	 * Record what one page covered and which of its sources it could not read. Every page of a global
	 * read repeats the figures of the whole catalog, so a later page adds none; a page of one storage
	 * reports its own step. Only the last page of a read says whether the read was complete.
	 */
	private cover(facts: DiscoveryRead, discovery: ThreadDiscovery, global: boolean, page: number): void {
		if (!global || page === 0) {
			facts.visited += discovery.coverage.visited;
			facts.omitted += discovery.coverage.omitted;
			facts.unavailable += discovery.coverage.unavailable ?? 0;
		}
		if (!discovery.nextCursor) facts.complete &&= discovery.coverage.complete;
		for (const source of discovery.sources ?? [])
			if (source.unavailable) facts.sourcesUnavailable.add(source.sessionId);
	}

	private absorb(
		discovery: ThreadDiscovery,
		root: boolean,
		found: Map<string, CollaborationSummary>,
		sources: Map<string, number>,
	): void {
		for (const item of discovery.items) found.set(item.id, item);
		if (root)
			for (const source of discovery.sources ?? [])
				if (source.omitted > 0 && !source.unavailable) sources.set(source.sessionId, source.omitted);
		// The first discovery shows each page as it arrives, so a long read never looks empty.
		if (this.loadedOnce) return;
		for (const [id, thread] of found) this.threads.set(id, thread);
		this.options.redraw();
	}

	private current(generation: number): boolean {
		return !this.disposed && generation === this.generation;
	}

	private select(threadId: string): void {
		if (this.options.state.selected !== threadId) {
			if (this.options.state.selected) this.direct = false;
			this.options.state.selected = threadId;
			this.exchangeTop = undefined;
			this.exchangeFollow = true;
			this.exchangeStart = 0;
			this.detailsOffset = 0;
			this.memberIndex = 0;
			this.memberStart = 0;
			this.replyIndex = 0;
			this.replyStart = 0;
			this.panel = "exchange";
			this.notice = undefined;
		}
		// Opening a closed thread reveals the closed group; it stays expanded until collapsed.
		if (this.threads.get(threadId)?.closed) this.closedExpanded = true;
		this.closedFocused = false;
		this.listReveal = true;
		void this.readThread(threadId);
	}

	/** Read the newest page of a thread, keeping earlier pages already read. */
	private async readThread(threadId: string): Promise<void> {
		const generation = ++this.readGeneration;
		this.readAt.set(threadId, generation);
		const current = () =>
			!this.disposed && generation === this.readGeneration && this.options.state.selected === threadId;
		try {
			const result = await this.call({ action: "read", threadId });
			if (!current()) return;
			if (!threadPage(result) || result.thread.id !== threadId)
				throw new Error("the host returned an invalid thread page");
			this.reads.set(threadId, mergeNewest(this.reads.get(threadId), result));
			this.notice = undefined;
			this.readErrors.delete(threadId);
			const summary = this.threads.get(threadId);
			if (summary)
				this.threads.set(threadId, {
					...summary,
					updatedAt: result.thread.updatedAt,
					closed: result.thread.closed,
					members: result.thread.members.length,
				});
		} catch (error) {
			// A failure belongs to the thread it read, even after the operator moves elsewhere.
			if (!this.disposed && this.readAt.get(threadId) === generation)
				this.readErrors.set(threadId, `The thread could not be read: ${reason(error)}`);
		} finally {
			if (!this.disposed) this.options.redraw();
		}
	}

	/** Read the page before the earliest loaded event. */
	private async earlier(): Promise<void> {
		const threadId = this.options.state.selected;
		const read = threadId ? this.reads.get(threadId) : undefined;
		if (!threadId || !read?.nextBefore || this.earlierReads.has(threadId)) return;
		const before = read.nextBefore;
		this.earlierReads.add(threadId);
		try {
			const result = await this.call({ action: "read", threadId, before });
			const current = this.reads.get(threadId);
			if (this.disposed || this.options.state.selected !== threadId || current?.nextBefore !== before) return;
			if (!threadPage(result) || result.thread.id !== threadId)
				throw new Error("the host returned an invalid thread page");
			const known = new Set(current.events.map((event) => event.sequence));
			current.events = [...result.events.filter((event) => !known.has(event.sequence)), ...current.events].sort(
				bySequence,
			);
			current.nextBefore = result.nextBefore;
			this.notice = undefined;
			this.readErrors.delete(threadId);
		} catch (error) {
			if (!this.disposed && this.reads.get(threadId)?.nextBefore === before)
				this.readErrors.set(threadId, `Earlier messages could not be read: ${reason(error)}`);
		} finally {
			this.earlierReads.delete(threadId);
			if (!this.disposed) this.options.redraw();
		}
	}

	private draft(): ThreadDraft | undefined {
		const id = this.options.state.selected;
		if (!id) return undefined;
		let draft = this.options.state.drafts.get(id);
		if (!draft) {
			draft = { text: "", revision: 0, notify: [], pending: false };
			this.options.state.drafts.set(id, draft);
		}
		return draft;
	}

	private selectedRead(): ThreadRead | undefined {
		const id = this.options.state.selected;
		return id ? this.reads.get(id) : undefined;
	}

	private canPost(): boolean {
		const read = this.selectedRead();
		return Boolean(read && !read.page.thread.closed);
	}

	/** Post the draft. An uncertain retry of the same content reuses its request ID. */
	private async post(message: string): Promise<void> {
		const draft = this.draft();
		const threadId = this.options.state.selected;
		if (!draft || !threadId || draft.pending || !message.trim()) return;
		if (!this.canPost()) {
			this.receipts.set(threadId, { text: "This thread is closed; posting is off.", kind: "warning" });
			this.options.redraw();
			return;
		}
		const revision = draft.revision;
		const content = JSON.stringify([revision, message, draft.notify, draft.replyTo ?? null]);
		if (draft.request?.content !== content) draft.request = { id: randomUUID(), content };
		draft.pending = true;
		this.receipts.set(threadId, { text: "Posting…", kind: "info" });
		this.options.redraw();
		try {
			const result = await this.call({
				action: "post",
				threadId,
				message,
				notify: [...draft.notify],
				...(draft.replyTo ? { replyTo: draft.replyTo } : {}),
				origin: "operator",
				requestId: draft.request.id,
			});
			receiptSequence(result, threadId);
			this.posted(draft, revision, threadId);
		} catch (error) {
			// The result belongs to the thread that sent it, never to whichever thread is showing.
			this.receipts.set(threadId, {
				text: `The post was not confirmed: ${reason(error)}. Your draft stays; Send retries it once.`,
				kind: "error",
			});
		} finally {
			draft.pending = false;
			if (!this.disposed) this.options.redraw();
		}
	}

	/** A retained post clears the draft it carried; a newer draft revision stays untouched. */
	private posted(draft: ThreadDraft, revision: number, threadId: string): void {
		draft.request = undefined;
		if (draft.revision === revision) {
			draft.text = "";
			draft.notify = [];
			draft.replyTo = undefined;
			draft.revision++;
		}
		this.receipts.set(threadId, { text: "Posted.", kind: "success" });
		if (this.disposed || this.options.state.selected !== threadId) return;
		this.composer.setText(draft.text);
		this.exchangeTop = undefined;
		this.exchangeFollow = true;
		void this.readThread(threadId);
	}

	/** Mark or clear the exact post the next message answers; the composer keeps the draft. */
	private replyTo(event: CollaborationEvent): void {
		const draft = this.draft();
		if (!draft || !this.canPost()) return;
		draft.replyTo = draft.replyTo === event.sequence ? undefined : event.sequence;
		draft.revision++;
		this.panel = "exchange";
		this.region = "composer";
	}

	private toggleNotify(identity: string): void {
		const draft = this.draft();
		if (!draft) return;
		if (draft.notify.includes(identity)) draft.notify = draft.notify.filter((item) => item !== identity);
		else if (draft.notify.length < 16) draft.notify.push(identity);
		else return;
		draft.revision++;
	}

	private name(id: string): string {
		const name = oneLine(this.options.nameFor(id));
		if (name && name !== id) return name;
		if (id.includes(":")) return "Agent";
		const short = this.mainAuthorIds.get(id);
		return short ? `Main session ${short}` : "Main session";
	}

	/** Resolve ambiguity once per render, including display names that changed since the last read. */
	private resolveMainAuthors(): void {
		const authors = new Set(
			this.selectedRead()
				?.events.filter(replyable)
				.map((event) => event.sender) ?? [],
		);
		const unknown = [...authors].filter((id) => {
			const name = oneLine(this.options.nameFor(id));
			return !id.includes(":") && (!name || name === id);
		});
		this.mainAuthorIds.clear();
		if (unknown.length < 2) return;
		for (const id of unknown) {
			let length = 8;
			while (length < id.length && unknown.some((other) => other !== id && other.startsWith(id.slice(0, length))))
				length++;
			this.mainAuthorIds.set(id, id.slice(0, length));
		}
	}

	/** The role the thread's own frame names for a participant. */
	private role(id: string): string {
		const thread = this.selectedRead()?.page.thread;
		return thread && thread.integrator === id ? "lead" : "";
	}

	/** Whether one long post shows in full: the view default, flipped by the operator's choice for that post. */
	private postOpen(key: string): boolean {
		return this.postsOpen !== this.postChoices.has(key);
	}

	private togglePost(key: string): void {
		if (this.postChoices.has(key)) this.postChoices.delete(key);
		else this.postChoices.add(key);
		this.exchangeCache = undefined;
		this.holdExchangeTop();
	}

	/** Ctrl+O opens or closes every long post in the view. */
	private toggleAllPosts(): void {
		this.postsOpen = !this.postsOpen;
		this.postChoices.clear();
		this.exchangeCache = undefined;
		this.holdExchangeTop();
	}

	/** Turn the current top row into an event anchor, so a rebuilt document keeps it in place. */
	private holdExchangeTop(): void {
		this.exchangeFollow = false;
		this.exchangeTop = this.exchangeSpot(this.exchangeStart);
	}

	// --- input ----------------------------------------------------------------

	handleInput(data: string): void {
		if (this.disposed) return;
		if (this.region === "find") this.findInput(data);
		else if (this.region === "composer") this.composerKey(data);
		else if (matchesKey(data, "escape")) this.leaveFocus();
		else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) this.traverse(matchesKey(data, "shift+tab"));
		else if (!this.actionKey(data)) this.focusInput(data);
		this.options.redraw();
	}

	/** Tab moves focus; every other key goes to the message field. */
	private composerKey(data: string): void {
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) this.traverse(matchesKey(data, "shift+tab"));
		else this.composerInput(data);
	}

	private focusInput(data: string): void {
		if (this.region === "exchange") {
			if (this.panel === "members") this.membersInput(data);
			else if (this.panel === "details") this.detailsInput(data);
			else if (this.panel === "replies") this.repliesInput(data);
			else this.exchangeInput(data);
		} else this.listInput(data);
	}

	/** The focus whose keys the footer describes. */
	private focus(): Focus {
		if (this.region === "find" || this.region === "composer") return this.region;
		if (this.region === "list") return "list";
		return this.panel;
	}

	/** Every action of this view, re-read at each render and each invocation. */
	private actions(): Action[] {
		const missing = this.options.state.selected ? undefined : "No thread is selected";
		const closed = missing ?? (this.canPost() ? undefined : "This thread is closed; posting is off.");
		const expand = this.options.keys.getKeys("app.tools.expand")[0] ?? "ctrl+o";
		return [
			{
				id: "members",
				label: this.panel === "members" ? "Exchange" : "Members",
				key: "m",
				disabled: missing,
				run: () => this.showPanel("members"),
			},
			{
				id: "details",
				label: this.panel === "details" ? "Exchange" : "Details",
				key: "d",
				disabled: missing,
				run: () => this.showPanel("details"),
			},
			{
				id: "replies",
				label: this.panel === "replies" ? "Exchange" : "Reply",
				key: "r",
				disabled: closed,
				run: () => this.showPanel("replies"),
			},
			{
				id: "posts",
				label: this.postsOpen ? "Close posts" : "Open posts",
				key: expand,
				run: () => this.toggleAllPosts(),
			},
			{
				id: "write",
				label: "Write",
				key: "enter",
				disabled: closed,
				run: () => {
					this.region = "composer";
				},
			},
			{ id: "wake", label: "Wake on post", key: "space", disabled: closed, run: () => this.toggleSelectedMember() },
			{
				id: "retry",
				label: this.retryNeeded() ? "Retry read" : "Read again",
				short: this.retryNeeded() ? "retry" : "read again",
				key: "ctrl+r",
				run: () => this.retry(),
			},
		];
	}

	/** The action ids whose key the footer shows in this focus. */
	private shownActions(focus: Focus): string[] {
		if (focus === "list") return ["replies"];
		if (focus === "members") return ["wake", "members"];
		if (focus === "details") return ["details"];
		if (focus === "replies") return ["replies"];
		if (focus === "exchange") return ["write", "replies"];
		return [];
	}

	private actionKey(data: string): boolean {
		const focus = this.focus();
		const available =
			focus === "list" || focus === "exchange"
				? ["members", "details", "replies", "posts", "retry", ...(focus === "exchange" ? ["write"] : [])]
				: this.shownActions(focus);
		const action = this.actions().find(
			(item) => available.includes(item.id) && item.key !== undefined && keyMatches(data, item.key),
		);
		if (!action) return false;
		this.invoke(action.id);
		return true;
	}

	/** Run one action by identity; a disabled action keeps its control and explains itself. */
	private invoke(id: string): void {
		const action = this.actions().find((item) => item.id === id);
		if (!action) return;
		if (action.disabled) {
			this.notice = { text: action.disabled, kind: "warning" };
			return;
		}
		action.run();
	}

	/** True while a text field has focus: printable keys are text, never action keys. */
	editing(): boolean {
		return this.region === "find" || this.region === "composer";
	}

	/** Whether a read failed or stopped early, so More offers a retry. */
	private retryNeeded(): boolean {
		return Boolean(this.listError) || this.partial() || this.readErrors.size > 0;
	}

	/**
	 * The footer for the current focus: navigation keys first, then actions on the selection, then view
	 * keys, and the way out last. `menu` lists entries only the More menu shows.
	 */
	footer(): { controls: Control[]; menu: Control[] } {
		const focus = this.focus();
		const controls = this.focusHints(focus);
		const menu: Control[] = [];
		for (const id of this.shownActions(focus)) {
			const action = this.actions().find((item) => item.id === id);
			if (!action) continue;
			const item = this.controlFor(id, 1);
			if (item) controls.push(item);
		}
		if (focus === "list" || focus === "exchange") {
			menu.push(...this.readingMenu(focus));
			controls.push(this.hint("find", ["/"], "find", 2));
		}
		controls.push(this.hint("escape", ["escape"], this.escapeLabel(focus), 0));
		return { controls, menu };
	}

	/** Secondary reading controls stay available without crowding the footer. */
	private readingMenu(focus: "list" | "exchange"): Control[] {
		const menu = this.actions()
			.filter((action) => ["members", "details", "posts", "retry"].includes(action.id))
			.map((action) => menuControl(action, (chosen) => this.invoke(chosen)));
		menu.push(this.hint("tab", ["tab"], "focus", 3));
		if (focus === "exchange")
			menu.push(
				this.hint("page", ["pageUp", "pageDown"], "page", 2),
				this.hint("earlier", ["home"], "earlier", 2),
				this.hint("latest", ["end"], "latest", 2),
			);
		return menu;
	}

	/** The keys this focus handles itself, in footer order. */
	private focusHints(focus: Focus): Control[] {
		switch (focus) {
			case "list":
				return [this.hint("select", ["up", "down"], "select", 0), this.hint("open", ["enter"], "read", 1)];
			case "find":
				return [this.hint("select", ["up", "down"], "select", 0), this.hint("done", ["enter"], "done", 1)];
			case "exchange":
				return [this.hint("scroll", ["up", "down"], "scroll", 0)];
			case "members":
				return [
					this.hint("choose", ["up", "down"], "choose", 0),
					this.hint("open-member", ["enter"], "open conversation", 1),
				];
			case "details":
				return [this.hint("scroll", ["up", "down"], "scroll", 0), this.hint("page", ["pageUp", "pageDown"], "page", 2)];
			case "replies":
				return [this.hint("choose", ["up", "down"], "choose", 0), this.hint("mark", ["enter"], "reply", 1)];
			case "composer":
				return [
					this.hint("post", ["enter"], "send", 1),
					{ id: "newline", keys: this.newlineKeys(), label: "newline", priority: 2, run: (key) => this.sendHint(key) },
				];
		}
	}

	/** One key the view handles itself; a click sends exactly that key. */
	private hint(id: string, keys: string[], label: string, priority: number): Control {
		return { id, keys, label, priority, run: (key) => this.sendHint(key) };
	}

	/** Send one footer key; a key with no terminal form says so and sends nothing. */
	private sendHint(key: string): void {
		const input = keyInput(key);
		if (input === undefined) {
			this.notice = { text: `The ${keyText(key)} key has no clickable form here.`, kind: "warning" };
			return;
		}
		this.handleInput(input);
	}

	private controlFor(id: string, priority: number): Control | undefined {
		const action = this.actions().find((item) => item.id === id);
		return action ? actionControl(action, (chosen) => this.invoke(chosen), priority) : undefined;
	}

	/** The keys the resolved newline binding accepts, as the composer footer shows them. */
	private newlineKeys(): string[] {
		const keys = this.options.keys.getKeys("tui.input.newLine");
		return keys.length ? [...keys] : ["shift+enter", "ctrl+j"];
	}

	/** What Escape does in this focus. */
	private escapeLabel(focus: Focus): string {
		if (focus === "find") return this.find.value ? "clear" : "list";
		if (focus === "list") return this.find.value ? "clear" : "close";
		if (focus === "members" || focus === "details" || focus === "replies") return "exchange";
		if (focus === "composer") return "exchange";
		// A thread opened from another surface returns there; otherwise Escape goes back to the list.
		return this.direct ? "back" : "list";
	}

	private regions(): Region[] {
		const order: Region[] = ["list"];
		if (this.options.state.selected) order.push("exchange");
		if (this.canPost() && this.panel === "exchange") order.push("composer");
		return order;
	}

	private showPanel(panel: Panel): void {
		this.panel = this.panel === panel ? "exchange" : panel;
		this.region = "exchange";
		this.detailsOffset = 0;
		this.memberIndex = 0;
		this.memberStart = 0;
		if (this.panel === "replies") {
			const current = this.draft()?.replyTo;
			const at = current === undefined ? -1 : this.replyTargets().findIndex((event) => event.sequence === current);
			this.replyIndex = Math.max(0, at);
			this.replyStart = 0;
		}
	}

	/** Members: Up and Down choose, Enter opens the conversation, Space ticks a wake for the next post. */
	private membersInput(data: string): void {
		const members = this.selectedRead()?.page.thread.members ?? [];
		if (matchesKey(data, "up")) this.memberMove(-1, members.length);
		else if (matchesKey(data, "down")) this.memberMove(1, members.length);
		else if (matchesKey(data, "home")) this.memberMove(-members.length, members.length);
		else if (matchesKey(data, "end")) this.memberMove(members.length, members.length);
		else if (matchesKey(data, "enter")) {
			const member = members[this.memberIndex];
			if (member) this.options.openParticipant?.(member.identity);
		}
	}

	private memberMove(delta: number, count: number): void {
		this.memberIndex = Math.max(0, Math.min(Math.max(0, count - 1), this.memberIndex + delta));
		this.revealMember(count);
	}

	/** Keep the chosen member inside the rows the Members pane shows. */
	private revealMember(count: number): void {
		const maxStart = Math.max(0, count - this.memberRows);
		this.memberStart = Math.max(0, Math.min(this.memberStart, maxStart));
		if (this.memberIndex < this.memberStart) this.memberStart = this.memberIndex;
		else if (this.memberIndex >= this.memberStart + this.memberRows)
			this.memberStart = this.memberIndex - this.memberRows + 1;
		this.memberStart = Math.max(0, Math.min(this.memberStart, maxStart));
	}

	/** The posts a reply can name, newest first. */
	private replyTargets(): CollaborationEvent[] {
		return [...(this.selectedRead()?.events ?? [])].reverse().filter(replyable);
	}

	/** Replies: Up and Down choose a post, Enter marks or clears it as the reply target. */
	private repliesInput(data: string): void {
		const targets = this.replyTargets();
		if (matchesKey(data, "up")) this.replyMove(-1, targets.length);
		else if (matchesKey(data, "down")) this.replyMove(1, targets.length);
		else if (matchesKey(data, "home")) this.replyMove(-targets.length, targets.length);
		else if (matchesKey(data, "end")) this.replyMove(targets.length, targets.length);
		else if (matchesKey(data, "enter")) {
			const event = targets[this.replyIndex];
			if (event) this.replyTo(event);
		}
	}

	private replyMove(delta: number, count: number): void {
		this.replyIndex = Math.max(0, Math.min(Math.max(0, count - 1), this.replyIndex + delta));
		this.revealReply(count);
	}

	private revealReply(count: number): void {
		const maxStart = Math.max(0, count - this.replyRows);
		this.replyStart = Math.max(0, Math.min(this.replyStart, maxStart));
		if (this.replyIndex < this.replyStart) this.replyStart = this.replyIndex;
		else if (this.replyIndex >= this.replyStart + this.replyRows)
			this.replyStart = this.replyIndex - this.replyRows + 1;
		this.replyStart = Math.max(0, Math.min(this.replyStart, maxStart));
	}

	private toggleSelectedMember(): void {
		const member = (this.selectedRead()?.page.thread.members ?? [])[this.memberIndex];
		if (member) this.toggleNotify(member.identity);
	}

	private traverse(backward: boolean): void {
		const order = this.regions();
		const index = Math.max(0, order.indexOf(this.region));
		this.region = order[(index + (backward ? order.length - 1 : 1)) % order.length] ?? "list";
	}

	private composerInput(data: string): void {
		if (!this.canPost()) {
			this.region = "exchange";
			return;
		}
		this.composer.handleInput(data);
	}

	/** Escape in the list, the exchange or a panel; the footer names the outcome this produces. */
	private leaveFocus(): void {
		if (this.region === "list") this.listEscape();
		else this.exchangeEscape();
	}

	private exchangeInput(data: string): void {
		const page = Math.max(1, this.options.tui.terminal.rows - 10);
		if (keyMatches(data, "/")) this.focusFind();
		else if (matchesKey(data, "up")) this.scroll(1);
		else if (matchesKey(data, "down")) this.scroll(-1);
		else if (matchesKey(data, "pageUp")) this.scroll(page);
		else if (matchesKey(data, "pageDown")) this.scroll(-page);
		else if (matchesKey(data, "home")) {
			this.exchangeTop = "document";
			this.exchangeFollow = false;
			this.exchangeStart = 0;
			void this.earlier();
		} else if (matchesKey(data, "end")) this.showLatest();
	}

	/**
	 * End and the `lines below` row: follow the newest post, which shows it from its top with every
	 * complete post before it that fits. A window already inside the newest post, or already at its top
	 * while the post runs past the window, goes to the last row instead.
	 */
	private showLatest(): void {
		const newest = this.newestTop(this.exchangeSpans);
		const following = this.exchangeFollow || this.exchangeStart === this.latestStart(this.exchangeSpans);
		const toEnd =
			newest === undefined ||
			this.exchangeStart > newest ||
			(following && this.exchangeStart >= newest && this.exchangeMax > newest);
		this.exchangeTop = undefined;
		this.exchangeFollow = !toEnd;
		this.exchangeStart = toEnd ? this.exchangeMax : this.latestStart(this.exchangeSpans);
	}

	/** The first row of the newest post's card, with the blank row above it; undefined without a post. */
	private newestTop(spans: readonly ExchangeSpan[]): number | undefined {
		const newest = spans.findLast((span) => span.header !== undefined);
		return newest ? Math.max(0, newest.start - 1) : undefined;
	}

	private detailsInput(data: string): void {
		const page = Math.max(1, this.options.tui.terminal.rows - 10);
		if (matchesKey(data, "up")) this.scroll(1);
		else if (matchesKey(data, "down")) this.scroll(-1);
		else if (matchesKey(data, "pageUp")) this.scroll(page);
		else if (matchesKey(data, "pageDown")) this.scroll(-page);
	}

	private exchangeEscape(): void {
		if (this.panel !== "exchange") this.panel = "exchange";
		else if (this.direct) {
			this.direct = false;
			this.options.onExit();
		} else this.region = "list";
	}

	private scroll(lines: number): void {
		if (this.panel === "details") this.detailsOffset = Math.max(0, this.detailsOffset - lines);
		else this.scrollExchange(lines);
	}

	/** Move the exchange top by `lines` rows; a negative count moves toward the newest line. */
	private scrollExchange(lines: number): void {
		// A window that already shows the newest row stays where it is.
		if (lines < 0 && this.exchangeStart >= this.exchangeMax) return;
		const start = Math.max(0, Math.min(this.exchangeMax, this.exchangeStart - lines));
		this.exchangeStart = start;
		this.exchangeFollow = false;
		this.exchangeTop = start >= this.exchangeMax ? undefined : this.exchangeSpot(start);
		if (start === 0 && lines > 0) void this.earlier();
	}

	/**
	 * Where the window starts while it follows the latest post: at the top of the earliest post from which
	 * every later post fits, so no post shows without its author; at the newest post's own top when even
	 * that post is taller than the window; at the document's top when everything fits.
	 */
	private latestStart(spans: readonly ExchangeSpan[]): number {
		if (this.exchangeMax === 0) return 0;
		const tops = spans.filter((span) => span.header !== undefined).map((span) => Math.max(0, span.start - 1));
		const newest = tops.at(-1);
		if (newest === undefined) return this.exchangeMax;
		return tops.find((top) => top >= this.exchangeMax) ?? newest;
	}

	/** The reading anchor for the exchange row at `start`: the document top, or the event and row inside it. */
	private exchangeSpot(start: number): ExchangeAnchor {
		if (start <= 0) return "document";
		const span = this.exchangeSpans.find((item) => start < item.end);
		if (!span) {
			const last = this.exchangeSpans.at(-1);
			return last ? { sequence: last.event.sequence, offset: start - last.start } : "document";
		}
		return { sequence: span.event.sequence, offset: start - span.start };
	}

	/** The exchange row an anchor names in the current document; absent follows the newest line. */
	private exchangeRow(anchor: ExchangeAnchor | undefined): number {
		if (!anchor) return this.exchangeMax;
		if (anchor === "document") return 0;
		const span = this.exchangeSpans.find((item) => item.event.sequence === anchor.sequence);
		return span ? Math.max(0, Math.min(this.exchangeMax, span.start + anchor.offset)) : this.exchangeMax;
	}

	private listInput(data: string): void {
		if (matchesKey(data, "enter")) this.listEnter();
		else if (keyMatches(data, "/")) this.focusFind();
		else this.listMove(data);
	}
	/** `/` puts the cursor in Find; typing there filters, and Enter keeps the filter and returns to the list. */
	private focusFind(): void {
		this.region = "find";
		this.closedFocused = false;
	}

	private findInput(data: string): void {
		if (matchesKey(data, "escape")) this.findEscape();
		else if (matchesKey(data, "enter")) this.region = "list";
		else if (matchesKey(data, "up") || matchesKey(data, "down")) this.listMove(data);
		else {
			this.find.handleInput(data);
			this.closedFocused = false;
			this.listScroll = 0;
			this.listReveal = true;
		}
	}

	/** Escape clears the filter first; with an empty field it returns to the list. */
	private findEscape(): void {
		if (this.find.value) this.listEscape();
		else this.region = "list";
	}

	/**
	 * Arrow, page, Home and End keys move through open threads, the closed disclosure and, when it
	 * is expanded, the closed threads. Reading the selected thread is passive.
	 */
	private listMove(data: string): boolean {
		const targets = this.listTargets();
		if (!targets.length) return false;
		const current = this.closedFocused
			? targets.findIndex((target) => target.closed)
			: targets.findIndex((target) => target.id === this.options.state.selected);
		const moves: Array<[Parameters<typeof matchesKey>[1], number]> = [
			["up", -1],
			["down", 1],
			["pageUp", -8],
			["pageDown", 8],
			["home", -Number.MAX_SAFE_INTEGER],
			["end", Number.MAX_SAFE_INTEGER],
		];
		const move = moves.find(([key]) => matchesKey(data, key));
		if (!move) return false;
		const next = targets[Math.max(0, Math.min(targets.length - 1, Math.max(0, current) + move[1]))];
		if (!next) return false;
		if (next.closed) this.closedFocused = true;
		else if (next.id) this.select(next.id);
		return true;
	}

	/** The navigable list targets in visual order; Find reveals open and closed matches together. */
	private listTargets(): Array<{ id?: string; closed?: boolean }> {
		const rows = this.sorted();
		if (this.find.value.trim()) return rows.map((row) => ({ id: row.id }));
		const open = rows.filter((row) => !row.closed);
		const closed = rows.filter((row) => row.closed);
		const targets: Array<{ id?: string; closed?: boolean }> = open.map((row) => ({ id: row.id }));
		if (closed.length) targets.push({ closed: true });
		if (this.closedExpanded) for (const row of closed) targets.push({ id: row.id });
		return targets;
	}

	private listEscape(): void {
		if (!this.find.value) {
			this.options.onExit();
			return;
		}
		this.find.value = "";
		this.closedFocused = false;
		this.listScroll = 0;
	}

	private listEnter(): void {
		if (this.closedFocused) {
			this.closedExpanded = !this.closedExpanded;
			this.listReveal = true;
			return;
		}
		const first = this.sorted()[0];
		if (!this.options.state.selected && first) this.select(first.id);
		const selected = Boolean(this.options.state.selected);
		this.region = selected ? "exchange" : "list";
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed) return undefined;
		const result = this.hits.handle(event);
		if (result) this.options.redraw();
		return result;
	}

	// --- render ---------------------------------------------------------------

	/** The view below the dashboard heading: the list and the selected thread. */
	render(width: number, height: number, listWidth: number): string[] {
		this.hits.begin(width, height);
		this.resolveMainAuthors();
		const bodyHeight = Math.max(1, height);
		const wide = width >= 100 && listWidth > 0;
		this.wide = wide;
		let body: string[];
		if (wide) {
			// The same split as the Agents tab: the divider sits at column `listWidth` in every tab.
			const list = this.renderList(0, listWidth - 1, bodyHeight);
			const pane = this.renderThread(listWidth + 1, width - listWidth - 1, bodyHeight);
			const divider = this.options.theme.fg(this.region === "list" ? "accent" : "borderMuted", "│");
			body = Array.from(
				{ length: bodyHeight },
				(_, row) => fitLine(list[row] ?? "", listWidth) + divider + fitLine(pane[row] ?? "", width - listWidth - 1),
			);
		} else if (this.threadShown()) body = this.renderThread(0, width, bodyHeight, true);
		else body = this.renderList(0, width, bodyHeight);
		return body.map((line) => fitLine(line, width));
	}

	/** In a narrow window the pane that holds focus is the one that shows. */
	private threadShown(): boolean {
		return this.region === "exchange" || this.region === "composer";
	}

	private renderList(x0: number, width: number, height: number): string[] {
		const theme = this.options.theme;
		this.find.focused = this.region === "find";
		const findLine = this.find.render(width, theme, 0, "/ Find");
		this.hits.add({
			x: x0,
			y: 0,
			width,
			height: 1,
			click: (event) => {
				this.find.handleMouse(event, 0);
				this.focusFind();
			},
		});
		const rows = this.sorted();
		const room = Math.max(1, height - 2);
		const { lines, blocks, disclosure } = this.listLines(rows, width);
		this.revealSelection(blocks, room, disclosure);
		this.listScroll = Math.max(0, Math.min(this.listScroll, Math.max(0, lines.length - room)));
		for (const block of blocks) {
			const top = block.start - this.listScroll;
			if (top + block.size <= 0 || top >= room) continue;
			this.hits.add({
				x: x0,
				y: 1 + Math.max(0, top),
				width,
				height: Math.min(room, top + block.size) - Math.max(0, top),
				click: () => {
					this.select(block.id);
					this.region = this.wide ? "list" : "exchange";
				},
			});
			const summary = this.threads.get(block.id);
			if (summary) {
				const time = this.threadBlock(summary, width);
				const y = 1 + top + time.timeLine;
				if (y >= 1 && y < 1 + room && time.timeWidth > 0)
					this.hits.add({
						x: x0 + time.timeX,
						y,
						width: time.timeWidth,
						height: 1,
						click: () => {
							this.options.toggleTime();
						},
					});
			}
		}
		if (disclosure !== undefined) {
			const top = disclosure - this.listScroll;
			if (top >= 0 && top < room)
				this.hits.add({
					x: x0,
					y: 1 + top,
					width,
					height: 1,
					click: () => {
						this.closedExpanded = !this.closedExpanded;
						this.closedFocused = false;
						this.listReveal = true;
					},
				});
		}
		this.hits.add({
			x: x0,
			y: 1,
			width,
			height: room,
			wheel: (delta) => {
				this.listScroll = Math.max(0, this.listScroll + delta);
			},
		});
		const visible = lines.slice(this.listScroll, this.listScroll + room);
		return [
			findLine,
			...Array.from({ length: room }, (_, row) => visible[row] ?? ""),
			this.listFooter(rows.length, width),
		].map((line) => fitLine(line, width));
	}

	/** Open threads first, then the closed disclosure and its expanded group. Find reveals every match. */
	private listLines(
		rows: readonly CollaborationSummary[],
		width: number,
	): { lines: string[]; blocks: Array<{ id: string; start: number; size: number }>; disclosure?: number } {
		const key = this.listKey(rows, width);
		if (this.listCache?.key === key) return this.listCache.value;
		const lines: string[] = [];
		const blocks: Array<{ id: string; start: number; size: number }> = [];
		const searching = Boolean(this.find.value.trim());
		const open = rows.filter((row) => !row.closed);
		const closed = rows.filter((row) => row.closed);
		const visible = searching ? rows : [...open, ...(this.closedExpanded ? closed : [])];
		let disclosure: number | undefined;
		for (const row of visible) {
			const block = this.threadBlock(row, width).lines;
			blocks.push({ id: row.id, start: lines.length, size: block.length });
			lines.push(...block);
			if (!searching && closed.length && row === open.at(-1)) {
				lines.push("");
				disclosure = lines.length;
				lines.push(this.closedDisclosure(closed.length, width));
			}
		}
		if (!searching && !open.length && closed.length) {
			disclosure = lines.length;
			lines.push(this.closedDisclosure(closed.length, width));
		}
		const value = { lines, blocks, disclosure };
		this.listCache = { key, value };
		return value;
	}

	/** Content, width, selection, disclosure, Find, exact time and the relative-time minute. */
	private listKey(rows: readonly CollaborationSummary[], width: number): string {
		const contents = rows
			.map((row) => `${row.id}:${row.updatedAt}:${row.closed}:${row.members}:${row.title}:${row.purpose}`)
			.join("|");
		return [
			contents,
			width,
			this.options.state.selected,
			this.closedExpanded,
			this.closedFocused,
			this.find.value,
			this.options.exactTime(),
			Math.floor(Date.now() / 60_000),
		].join("#");
	}

	/** One muted disclosure row for the closed group; accent while it owns keyboard focus. */
	private closedDisclosure(count: number, width: number): string {
		const theme = this.options.theme;
		const text = ` ${this.closedExpanded ? "▾" : "▸"} Closed · ${count}`;
		if (!this.closedFocused) return theme.fg("muted", text);
		return theme.bg("selectedBg", fitLine(theme.fg("accent", text), width));
	}

	/** After a selection change the list scrolls just enough to show the selected thread or the disclosure. */
	private revealSelection(
		blocks: ReadonlyArray<{ id: string; start: number; size: number }>,
		room: number,
		disclosure?: number,
	): void {
		if (!this.listReveal) return;
		const selected =
			this.closedFocused && disclosure !== undefined
				? { start: disclosure, size: 1 }
				: blocks.find((block) => block.id === this.options.state.selected);
		if (!selected) return;
		if (selected.start < this.listScroll) this.listScroll = Math.max(0, selected.start - 1);
		else if (selected.start + selected.size > this.listScroll + room)
			this.listScroll = selected.start + selected.size - room;
		this.listReveal = false;
	}

	private listFooter(count: number, width: number): string {
		const theme = this.options.theme;
		if (this.listError) return theme.fg("warning", clip(this.listError, width));
		const partial = this.partial();
		// A refresh of usable data keeps the count row it already showed; only the first read says it is reading.
		if (count) return theme.fg("muted", clip(`${count} thread${count === 1 ? "" : "s"}`, width));
		if (!this.loadedOnce) return theme.fg("muted", "Reading threads…");
		if (this.find.value) return theme.fg("muted", clip(`No thread matches “${oneLine(this.find.value)}”.`, width));
		if (partial) return theme.fg("warning", clip("No threads found; some could not be read", width));
		return theme.fg("muted", "No threads yet.");
	}

	/** Whether the last discovery stopped before it covered every thread and source. */
	private partial(): boolean {
		const read = this.discovery;
		if (!read) return false;
		const covered = read.complete && !read.bounded && !read.stalled && !read.omitted && !read.unavailable;
		return !covered || read.sourcesUnavailable.size > 0 || read.sourcesSkipped.size > 0;
	}

	/** What the last discovery did not reach, in plain words. */
	private readGap(): string {
		const read = this.discovery;
		if (!read) return "";
		const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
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
		return parts.join(", ");
	}

	/**
	 * One quiet block per thread: the state mark and the title, wrapped onto a second row when it is
	 * long; then the members and the age of its latest activity. The exchange's header carries the purpose.
	 */
	private threadBlock(
		row: CollaborationSummary,
		width: number,
	): { lines: string[]; timeLine: number; timeX: number; timeWidth: number } {
		const theme = this.options.theme;
		const chosen = row.id === this.options.state.selected && !this.closedFocused;
		const rail = chosen ? theme.fg("accent", "▌") : " ";
		const room = Math.max(1, width - 4);
		const words = wrapTextWithAnsi(oneLine(row.title) || "Untitled thread", room);
		const titleRows = words.length > TITLE_ROWS ? words.slice(0, TITLE_ROWS) : words;
		if (words.length > TITLE_ROWS) {
			const rest = words.slice(TITLE_ROWS - 1).join(" ");
			titleRows[TITLE_ROWS - 1] = truncateToWidth(rest, room, "…");
		}
		const paint = (text: string) =>
			chosen ? theme.bold(theme.fg("text", text)) : theme.fg(row.closed ? "muted" : "text", text);
		const mark = theme.fg(row.closed ? "dim" : "success", row.closed ? "○" : "●");
		const lines = titleRows.map((text, index) => `${rail} ${index === 0 ? mark : " "} ${paint(text)}`);
		const members = `${row.members} member${row.members === 1 ? "" : "s"} · `;
		const time = dashboardTime(row.updatedAt, this.options.exactTime());
		const timeWidth = Math.min(visibleWidth(time), Math.max(0, room - visibleWidth(members)));
		lines.push(
			`${rail}   ${theme.fg("dim", truncateToWidth(members, room, ""))}${theme.fg("dim", truncateToWidth(time, timeWidth, ""))}`,
		);
		return {
			lines: lines.map((line) => (chosen ? highlightRow(line, width, 2, theme) : fitLine(line, width))),
			timeLine: lines.length - 1,
			timeX: 4 + visibleWidth(members),
			timeWidth,
		};
	}

	private renderThread(x0: number, width: number, height: number, narrow = false): string[] {
		const id = this.options.state.selected;
		if (!id) return this.emptyThread(width, height);
		const read = this.reads.get(id);
		const summary = this.threads.get(id);
		const closed = read?.page.thread.closed ?? summary?.closed ?? false;
		const header = this.threadHeader(read, summary, x0, width, narrow, closed);
		const composer =
			this.panel === "exchange" && this.composerShown() ? this.renderComposer(width, height, closed) : [];
		const middleHeight = Math.max(1, height - header.length - composer.length);
		const middle = this.threadMiddle(read, x0, header.length, width, middleHeight);
		if (composer.length && !closed) this.composerHits(x0, header.length + middleHeight, width, composer.length);
		return [...header, ...Array.from({ length: middleHeight }, (_, row) => middle[row] ?? ""), ...composer].slice(
			0,
			height,
		);
	}

	/**
	 * The thread header: the full title, then the state and counts, then the purpose. A title too long
	 * for one row wraps onto a second. Commands belong to the footer.
	 */
	private threadHeader(
		read: ThreadRead | undefined,
		summary: CollaborationSummary | undefined,
		x0: number,
		width: number,
		narrow: boolean,
		closed: boolean,
	): string[] {
		const theme = this.options.theme;
		const back = narrow ? "‹ Threads " : "";
		if (narrow)
			this.hits.add({
				x: x0,
				y: 0,
				width: visibleWidth(back),
				height: 1,
				click: () => {
					this.region = "list";
				},
			});
		const thread = read?.page.thread;
		const title = oneLine(thread?.title ?? summary?.title ?? "Thread");
		const members = thread?.members.length ?? summary?.members ?? 0;
		const id = this.options.state.selected ?? "";
		const lead = `${theme.fg("accent", back)} `;
		const leadWidth = visibleWidth(lead);
		const titleRoom = Math.max(1, width - leadWidth - 1);
		const rows = wrapTextWithAnsi(title, titleRoom);
		const header = [`${lead}${theme.bold(theme.fg("text", rows[0] ?? ""))}`];
		const rest = rows.length > 1 ? clip(rows.slice(1).join(" "), titleRoom) : "";
		if (rest) header.push(`${" ".repeat(leadWidth)}${theme.bold(theme.fg("text", rest))}`);
		const facts = this.headerFacts(id, closed, members);
		header.push(theme.fg(facts.colour, ` ${facts.text}`));
		const purpose = oneLine(thread?.purpose ?? summary?.purpose ?? "");
		if (purpose) header.push(...this.purposeRows(purpose, width));
		// A rule separates the header from the exchange.
		header.push(theme.fg("borderMuted", "─".repeat(Math.max(1, width))));
		return header;
	}

	/** The header's state line: a view notice, this thread's read failure, or its own facts. */
	private headerFacts(
		id: string,
		closed: boolean,
		members: number,
	): { text: string; colour: "error" | "warning" | "muted" } {
		if (this.notice) {
			const colour = this.notice.kind === "error" ? "error" : this.notice.kind === "warning" ? "warning" : "muted";
			return { text: oneLine(this.notice.text), colour };
		}
		const failure = this.readErrors.get(id);
		if (failure) return { text: failure, colour: "error" };
		return { text: this.threadFacts(closed, members), colour: "muted" };
	}

	/** Thread state and members in one short muted line. */
	private threadFacts(closed: boolean, members: number): string {
		return [closed ? "Closed" : "Open", `${members} member${members === 1 ? "" : "s"}`].join(" · ");
	}

	/** The purpose in at most two muted rows at the reading width. */
	private purposeRows(purpose: string, width: number): string[] {
		const theme = this.options.theme;
		const room = Math.max(1, Math.min(readingGeometry(width).textWidth, width - 2));
		const rows = wrapTextWithAnsi(purpose, room);
		if (rows.length > PURPOSE_ROWS) {
			const more = "…";
			rows.length = PURPOSE_ROWS;
			rows[PURPOSE_ROWS - 1] =
				`${truncateToWidth(rows[PURPOSE_ROWS - 1] ?? "", Math.max(1, room - visibleWidth(more) - 1), "")} ${more}`;
		}
		return rows.map((row) => theme.fg("muted", ` ${row}`));
	}

	private threadMiddle(read: ThreadRead | undefined, x0: number, y0: number, width: number, height: number): string[] {
		if (!read) return [this.options.theme.fg("muted", " Reading the thread…")];
		if (this.panel === "members") return this.renderMembers(read, x0, y0, width, height);
		if (this.panel === "details") return this.renderDetails(read, x0, y0, width, height);
		if (this.panel === "replies") return this.renderReplies(x0, y0, width, height);
		return this.renderExchange(read, x0, y0, width, height);
	}

	private emptyThread(width: number, height: number): string[] {
		const theme = this.options.theme;
		const partial = this.partial();
		let detail: string;
		if (this.listError) detail = this.listError;
		else if (!this.loadedOnce) detail = "Reading threads…";
		else if (this.threads.size)
			detail = partial
				? `Select a thread in the list to read it. The thread list is partial: ${this.readGap()}; press ctrl+r to read it again.`
				: "Select a thread in the list to read it.";
		else if (partial)
			detail = `No threads in the pages read. The read is partial: ${this.readGap()}; press ctrl+r to read the list again.`;
		else
			detail = this.find.value
				? "No thread matches Find."
				: "No threads yet. Agents create threads when they collaborate.";
		const rows = wrapTextWithAnsi(detail, Math.max(1, width - 1));
		const colour = this.listError || partial ? "warning" : "muted";
		const lines = [
			` ${theme.bold(clip("No thread selected", width - 1))}`,
			"",
			...rows.map((row) => theme.fg(colour, ` ${row}`)),
		];
		return Array.from({ length: height }, (_, row) => lines[row] ?? "");
	}

	/**
	 * The exchange, newest at the bottom. Scrolling to the top reads one earlier page.
	 * The reader's top row is kept by event, so a refresh or an opened post
	 * never moves it; a window that already follows the newest line keeps following. While the view sits
	 * above the newest line, the last row says how far below it is; a window that starts inside a post
	 * names that post on its first row.
	 */
	private renderExchange(read: ThreadRead, x0: number, y0: number, width: number, height: number): string[] {
		const { lines, spans } = this.exchangeDocument(read, width);
		this.exchangeSpans = spans;
		this.exchangeMax = Math.max(0, lines.length - height);
		const start = this.exchangeFollow ? this.latestStart(spans) : this.exchangeRow(this.exchangeTop);
		this.exchangeStart = start;
		const visible = lines.slice(start, start + height);
		if (start === 0 && read.nextBefore)
			this.hits.add({ x: x0, y: y0, width, height: 1, click: () => void this.earlier() });
		const area = { x0, y0, width, height, start };
		this.postHits(spans, area);
		this.exchangeEdges(visible, lines.length, area);
		this.hits.add({
			x: x0,
			y: y0,
			width,
			height,
			wheel: (delta) => {
				this.scrollExchange(-delta);
			},
		});
		if (!this.exchangeFollow) this.exchangeTop = start >= this.exchangeMax ? undefined : this.exchangeSpot(start);
		return visible.map((line) => fitLine(line, width));
	}

	/** Every exchange row, oldest first, and where each event's rows, header and long-post control sit. */
	private exchangeDocument(read: ThreadRead, width: number): { lines: string[]; spans: ExchangeSpan[] } {
		const theme = this.options.theme;
		const pad = " ".repeat(readingGeometry(width).margin);
		const first = theme.fg("muted", `${pad}${read.nextBefore ? "↑ Earlier posts" : "Start of the thread"}`);
		const lines = [first];
		const spans: ExchangeSpan[] = [];
		const cacheKey = this.exchangeKey(read, width);
		if (this.exchangeCache?.key !== cacheKey) this.exchangeCache = { key: cacheKey, lines: new Map() };
		if (this.exchangeCache.document) return this.exchangeCache.document;
		const cache = this.exchangeCache.lines;
		for (const event of read.events) {
			lines.push("");
			const start = lines.length;
			const rendered = cache.get(event.sequence) ?? this.eventLines(event, width);
			cache.set(event.sequence, rendered);
			lines.push(...rendered.lines);
			spans.push({
				start,
				end: lines.length,
				event,
				header: rendered.header === undefined ? undefined : start + rendered.header,
				toggle: rendered.toggle === undefined ? undefined : start + rendered.toggle,
			});
		}
		if (!read.events.length) lines.push("", theme.fg("muted", `${pad}No messages yet.`));
		lines.push("");
		this.exchangeCache.document = { lines, spans };
		return this.exchangeCache.document;
	}

	/** A click on a post's header replies to it; a click on a long post's control opens or closes it. */
	private postHits(spans: readonly ExchangeSpan[], area: ExchangeArea): void {
		const row = (line: number | undefined) => (line === undefined ? -1 : line - area.start);
		for (const span of spans) {
			const header = row(span.header);
			if (header >= 0 && header < area.height) {
				this.hits.add({
					x: area.x0,
					y: area.y0 + header,
					width: area.width,
					height: 1,
					click: () => {
						this.replyTo(span.event);
					},
				});
				const { margin } = readingGeometry(area.width);
				const timeWidth = visibleWidth(dashboardTime(span.event.at, this.options.exactTime()));
				this.hits.add({
					x: area.x0 + margin + cardWidth(area.width) - CARD_PADDING - timeWidth,
					y: area.y0 + header,
					width: timeWidth,
					height: 1,
					click: () => {
						this.options.toggleTime();
					},
				});
			}
			const toggle = row(span.toggle);
			if (toggle >= 0 && toggle < area.height)
				this.hits.add({
					x: area.x0,
					y: area.y0 + toggle,
					width: area.width,
					height: 1,
					click: () => {
						this.togglePost(`${this.options.state.selected ?? ""}#${span.event.sequence}`);
					},
				});
		}
	}

	/**
	 * The window's edges: a first row inside a post names the post it continues and a click shows its
	 * header; a last row above the newest line says how far below it is and a click returns there.
	 */
	private exchangeEdges(visible: string[], total: number, area: ExchangeArea): void {
		const theme = this.options.theme;
		if (area.height <= 2) return;
		const pad = " ".repeat(readingGeometry(area.width).margin);
		const below = total - (area.start + area.height);
		if (below <= 0) return;
		visible[area.height - 1] = theme.fg(
			"muted",
			`${pad}↓ ${below} line${below === 1 ? "" : "s"} below · End shows the latest`,
		);
		this.hits.add({
			x: area.x0,
			y: area.y0 + area.height - 1,
			width: area.width,
			height: 1,
			click: () => {
				this.showLatest();
			},
		});
	}

	/**
	 * One entry. Contributions and carried authority show their full post; structural events show one
	 * muted line so the frame and member contributions stay out of the exchange.
	 */
	private eventLines(event: CollaborationEvent, width: number): EventRows {
		// A close keeps its muted state line and shows why the thread ended as post text.
		if (event.kind === "close") {
			const body = this.postBody(event, width);
			return {
				lines: [...(this.structuralEventLine(event, width) ?? []), ...body.lines],
				...(body.toggle === undefined ? {} : { toggle: body.toggle + 1 }),
			};
		}
		const structural = this.structuralEventLine(event, width);
		return structural ? { lines: structural } : this.postLines(event, width);
	}

	/** A create, revise, join, leave or close event as one muted line. */
	private structuralEventLine(event: CollaborationEvent, width: number): string[] | undefined {
		const label = STRUCTURAL_EVENTS[event.kind];
		if (!label) return undefined;
		const { margin, textWidth } = readingGeometry(width);
		const time = dashboardTime(event.at, this.options.exactTime());
		const text = `${this.name(event.sender)} ${label} · ${time}`;
		return [this.options.theme.fg("muted", `${" ".repeat(margin)}${clip(text, textWidth)}`)];
	}

	/**
	 * A post is a card at the reading width: a header bar with a padding row above and below, the bold
	 * author, the frame's lead label and the time on its first line and the author's model below, then
	 * the Markdown body on the card colour and one padding row. A blank row in the terminal's own colour
	 * separates one card from the next.
	 */
	private postLines(event: CollaborationEvent, width: number): EventRows {
		const { margin } = readingGeometry(width);
		const pad = " ".repeat(margin);
		const card = cardWidth(width);
		const lines = this.cardHeader(event, card).map((line) => `${pad}${line}`);
		const body = this.postBody(event, width);
		const toggle = body.toggle === undefined ? undefined : lines.length + body.toggle;
		lines.push(...body.lines, `${pad}${halfRow(this.options.theme, CARD_BODY, undefined, card)}`);
		return { lines, header: 1, ...(toggle === undefined ? {} : { toggle }) };
	}

	/** The card's header bar rows: padding, author with lead label and time, the model when known, padding. */
	private cardHeader(event: CollaborationEvent, card: number): string[] {
		const theme = this.options.theme;
		const bar = (text: string, used: number) => theme.bg(CARD_HEADER, `${text}${" ".repeat(Math.max(0, card - used))}`);
		const time = dashboardTime(event.at, this.options.exactTime());
		// The operator's own posts name the operator, and the session they were posted through as a tag.
		const operator = event.origin === "operator";
		const role = [operator ? `via ${this.name(event.sender)}` : "", this.role(event.sender)]
			.filter(Boolean)
			.join(" · ");
		const right = `${time}${" ".repeat(CARD_PADDING)}`;
		const room = Math.max(1, card - visibleWidth(right) - CARD_PADDING - 1);
		const name = truncateToWidth(operator ? "You" : this.name(event.sender), room, "…", false);
		let first = `${" ".repeat(CARD_PADDING)}${theme.bold(theme.fg("accent", name))}`;
		let used = CARD_PADDING + visibleWidth(name);
		const roleWidth = visibleWidth(role);
		if (role && used + 3 + roleWidth <= room + CARD_PADDING) {
			first += `${theme.fg("muted", " · ")}${theme.fg("muted", role)}`;
			used += 3 + roleWidth;
		}
		first += `${" ".repeat(Math.max(1, card - used - visibleWidth(right)))}${theme.fg("muted", right)}`;
		const rows = [halfRow(theme, undefined, CARD_HEADER, card), theme.bg(CARD_HEADER, first)];
		const model = operator ? undefined : this.options.modelFor?.(event.sender);
		if (model && visibleWidth(model) <= card - 2 * CARD_PADDING)
			rows.push(bar(`${" ".repeat(CARD_PADDING)}${model}`, CARD_PADDING + visibleWidth(model)));
		rows.push(halfRow(theme, CARD_HEADER, CARD_BODY, card));
		return rows;
	}

	/**
	 * The post as Markdown at the shared reading width. A long post opens as a preview with a row that
	 * shows the rest; the stored message itself is never changed.
	 */
	private postBody(event: CollaborationEvent, width: number): EventRows {
		const theme = this.options.theme;
		const { margin } = readingGeometry(width);
		const pad = " ".repeat(margin);
		const card = cardWidth(width);
		const text = plainThreadText(event.message).trim();
		if (!text) return { lines: [] };
		// The Markdown pads and colours its own background, so each row is a full-width part of the card.
		const rendered = new Markdown(text, CARD_PADDING, 0, getMarkdownTheme(), {
			color: (value) => theme.fg("text", value),
			bgColor: (value) => theme.bg(CARD_BODY, value),
		}).render(card);
		const blank = (line: string) => stripVTControlCharacters(line).trim() === "";
		let first = rendered.findIndex((line) => !blank(line));
		let end = rendered.length;
		while (end > first && blank(rendered[end - 1] ?? "")) end--;
		if (first < 0) first = end;
		const body = rendered.slice(first, end).map((line) => `${pad}${line}`);
		if (body.length <= LONG_POST_LINES) return { lines: body };
		const open = this.postOpen(`${this.options.state.selected ?? ""}#${event.sequence}`);
		const shown = open ? body : body.slice(0, PREVIEW_LINES);
		const control = open ? `▴ Show less` : `▸ ${body.length - PREVIEW_LINES} more lines`;
		const controlRow = theme.bg(
			CARD_BODY,
			`${" ".repeat(CARD_PADDING)}${theme.fg("accent", control)}${" ".repeat(Math.max(0, card - CARD_PADDING - visibleWidth(control)))}`,
		);
		return { lines: [...shown, `${pad}${controlRow}`], toggle: shown.length };
	}

	/** The distinct senders and the sequences of the loaded events; a loaded range is read once. */
	private loadedEvents(read: ThreadRead): { senders: string[]; sequences: string } {
		const events = read.events;
		const first = events[0]?.sequence;
		const last = events.at(-1)?.sequence;
		const known = this.exchangeEvents;
		if (known?.events === events && known.first === first && known.last === last && known.sequences.length > 0)
			return known;
		this.exchangeEvents = {
			events,
			first,
			last,
			senders: [...new Set(events.map((event) => event.sender))],
			sequences: `${events.length}:${events.map((event) => event.sequence).join(",")}`,
		};
		return this.exchangeEvents;
	}

	/** Event identities, the earlier-page mark, width, lead, names, post disclosure, exact time and the minute. */
	private exchangeKey(read: ThreadRead, width: number): string {
		const { senders, sequences } = this.loadedEvents(read);
		const names = senders
			.map((sender) => `${sender}=${this.name(sender)}:${this.options.modelFor?.(sender) ?? ""}`)
			.join("|");
		return [
			read.page.thread.id,
			read.page.thread.integrator,
			width,
			this.options.exactTime(),
			names,
			this.postsOpen,
			[...this.postChoices].join(","),
			Math.floor(Date.now() / 60_000),
			read.nextBefore ? "earlier" : "start",
			sequences,
		].join("#");
	}

	private renderMembers(read: ThreadRead, x0: number, y0: number, width: number, height: number): string[] {
		const theme = this.options.theme;
		const draft = this.draft();
		const members = read.page.thread.members;
		this.memberIndex = Math.max(0, Math.min(members.length - 1, this.memberIndex));
		const preambleRows = this.canPost() ? 2 : 1;
		this.memberRows = Math.max(1, Math.floor((Math.max(1, height) - preambleRows) / 2));
		this.revealMember(members.length);
		const position = members.length > this.memberRows ? ` · ${this.memberIndex + 1} of ${members.length}` : "";
		const lines = [
			theme.fg("muted", `${clip(` Click a name to open its conversation.${position}`, width - 1)}`),
			...(this.canPost() ? [theme.fg("muted", " Ticked members wake on your next post.")] : []),
		];
		members.slice(this.memberStart, this.memberStart + this.memberRows).forEach((member, offset) => {
			const index = this.memberStart + offset;
			const ticked = draft?.notify.includes(member.identity) ? "[x]" : "[ ]";
			const y = lines.length;
			const box = this.canPost() ? `${ticked} ` : "";
			const marker = this.region === "exchange" && index === this.memberIndex ? theme.fg("accent", "›") : " ";
			lines.push(
				`${marker}${theme.fg("accent", box)}${theme.bold(clip(this.name(member.identity), width - 3 - visibleWidth(box)))}`,
			);
			lines.push(
				theme.fg(
					"muted",
					`     ${truncateToWidth(oneLine(member.contribution) || "No contribution declared", Math.max(1, width - 6), "…")}`,
				),
			);
			if (y < height) {
				if (box)
					this.hits.add({
						x: x0 + 1,
						y: y0 + y,
						width: 4,
						height: 1,
						click: () => {
							this.memberIndex = index;
							this.toggleNotify(member.identity);
						},
					});
				this.hits.add({
					x: x0 + 1 + visibleWidth(box),
					y: y0 + y,
					width: Math.max(1, width - 1 - visibleWidth(box)),
					height: 1,
					click: () => {
						this.memberIndex = index;
						this.options.openParticipant?.(member.identity);
					},
				});
			}
		});
		if (!members.length) lines.push(theme.fg("muted", " No members recorded in this read."));
		this.hits.add({ x: x0, y: y0, width, height, wheel: (delta) => this.memberMove(delta, members.length) });
		return Array.from({ length: height }, (_, row) => lines[row] ?? "").map((line) => fitLine(line, width));
	}

	/** The reply chooser: every post newest first; Enter marks or clears the exact reply target. */
	private renderReplies(x0: number, y0: number, width: number, height: number): string[] {
		const theme = this.options.theme;
		const targets = this.replyTargets();
		const preamble = [
			theme.fg("muted", " Choose the post your next message answers."),
			theme.fg("muted", " Enter marks or clears it; your draft stays."),
		];
		const room = Math.max(1, height - preamble.length);
		this.replyRows = room;
		this.replyIndex = Math.max(0, Math.min(Math.max(0, targets.length - 1), this.replyIndex));
		this.revealReply(targets.length);
		const current = this.draft()?.replyTo;
		const lines = [...preamble];
		const rows = targets.slice(this.replyStart, this.replyStart + room);
		rows.forEach((event, offset) => {
			const index = this.replyStart + offset;
			const chosen = index === this.replyIndex;
			const marked = event.sequence === current;
			const text = `${marked ? "●" : "○"} #${event.sequence} ${this.name(event.sender)} · ${clip(oneLine(event.message) || "No text", Math.max(1, width - 16))}`;
			const row = `${chosen ? theme.fg("accent", "›") : " "} ${theme.fg(marked ? "accent" : "text", text)}${marked ? theme.fg("accent", " replying") : ""}`;
			lines.push(chosen ? theme.bg("selectedBg", fitLine(row, width)) : fitLine(row, width));
			this.hits.add({
				x: x0,
				y: y0 + preamble.length + offset,
				width,
				height: 1,
				click: () => {
					this.replyIndex = index;
					this.replyTo(event);
				},
			});
		});
		if (!targets.length) lines.push(theme.fg("muted", " No posts to reply to yet."));
		this.hits.add({ x: x0, y: y0, width, height, wheel: (delta) => this.replyMove(delta, targets.length) });
		return Array.from({ length: height }, (_, row) => lines[row] ?? "").map((line) => fitLine(line, width));
	}

	private renderDetails(read: ThreadRead, x0: number, y0: number, width: number, height: number): string[] {
		const theme = this.options.theme;
		const thread = read.page.thread;
		const field = (label: string, value: string | undefined): string[] =>
			value === undefined
				? []
				: [
						theme.fg("muted", ` ${label}`),
						...wrapTextWithAnsi(plainThreadText(value).trim(), Math.max(1, width - 3)).map((line) => `   ${line}`),
						"",
					];
		const lines = [
			...field("Purpose", thread.purpose),
			...field("Operator direction (as carried)", thread.authority),
			...field("Source", thread.source),
			...field("Restrictions", thread.restrictions),
			...field("Acceptance", thread.acceptance),
			...field("Integrator", thread.integrator === undefined ? undefined : this.name(thread.integrator)),
			...field(
				"Created by",
				`${this.name(thread.creator)} · ${dashboardTime(thread.createdAt, this.options.exactTime())}`,
			),
			...memberDeclarationLines(thread, (id) => this.name(id)).map((line, index) =>
				index === 0 ? theme.fg("muted", ` ${line}`) : `   ${line}`,
			),
		].flatMap((line) => (visibleWidth(line) > width ? wrapTextWithAnsi(line, width) : [line]));
		this.detailsOffset = Math.max(0, Math.min(this.detailsOffset, Math.max(0, lines.length - height)));
		this.hits.add({
			x: x0,
			y: y0,
			width,
			height,
			wheel: (delta) => {
				this.detailsOffset = Math.max(0, this.detailsOffset + delta);
			},
		});
		return lines.slice(this.detailsOffset, this.detailsOffset + height).map((line) => fitLine(line, width));
	}

	/** The post field shows while it has focus, holds a draft or posts one; Enter or a reply opens it. */
	private composerShown(): boolean {
		const draft = this.options.state.selected ? this.options.state.drafts.get(this.options.state.selected) : undefined;
		return (
			this.region === "composer" || Boolean(draft?.pending) || Boolean(draft?.text.trim()) || Boolean(draft?.replyTo)
		);
	}

	private renderComposer(width: number, height: number, closed: boolean): string[] {
		const theme = this.options.theme;
		if (closed) return [theme.fg("muted", " This thread is closed; posting is off.")];
		const draft = this.draft();
		if (draft && this.composer.getText() !== draft.text) this.composer.setText(draft.text);
		this.composer.focused = this.region === "composer";
		this.composer.limitRows(Math.max(5, Math.floor(height / 3)));
		const title = oneLine(this.selectedRead()?.page.thread.title ?? "thread");
		const parts: string[] = [];
		if (draft?.replyTo) parts.push(`reply to #${draft.replyTo}`);
		if (draft?.notify.length) parts.push(`wakes ${draft.notify.length}`);
		const caption = `Post to ${title}`;
		const receipt = this.options.state.selected ? this.receipts.get(this.options.state.selected) : undefined;
		return this.composer.render(width, caption, parts.join(" · "), draft?.pending ? "Posting…" : (receipt?.text ?? ""));
	}

	/** The composer takes focus on a click; the footer's `enter post` control posts the draft. */
	private composerHits(x0: number, y0: number, width: number, rows: number): void {
		this.hits.add({
			x: x0,
			y: y0,
			width,
			height: rows,
			click: (event) => {
				this.region = "composer";
				return this.composer.handleMouse({ ...event, width, height: rows }) ?? { handled: true, focus: true };
			},
		});
	}

	invalidate(): void {
		this.hits.clear();
		this.listCache = undefined;
		this.exchangeCache = undefined;
		this.composer.invalidate();
	}

	dispose(): void {
		this.disposed = true;
		this.generation++;
		this.readGeneration++;
		this.listCache = undefined;
		this.exchangeCache = undefined;
	}
}
