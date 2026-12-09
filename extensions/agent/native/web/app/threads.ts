import type { AppThreadList, AppThreadPage } from "../../../app-threads.ts";
import type { CollaborationSummary } from "../../../collaboration-contract.ts";
import { age, call, el, id, message } from "./dom.ts";
import { markdown } from "./markdown.ts";

type ThreadEvent = AppThreadPage["events"][number];

/** A post the operator writes in one thread. It stays until the owner retains it. */
interface Draft {
	text: string;
	notify: string[];
	replyTo?: number;
}

/** Events that change the thread rather than add to its exchange; they take no reply. */
const STRUCTURAL: Record<string, string> = {
	create: "created the thread",
	revise: "revised the frame",
	join: "joined",
	leave: "left",
	close: "closed the thread",
};
const FRAME_FIELDS = [
	["purpose", "Purpose"],
	["acceptance", "Acceptance"],
	["restrictions", "Restrictions"],
	["authority", "Carried authority"],
	["source", "Authority source"],
] as const;
/** While Threads shows, the list and the open thread are read again at this interval. */
const REFRESH_MS = 10_000;
const MAX_NOTIFY = 16;

const list = id<HTMLOListElement>("thread-list");
const find = id<HTMLInputElement>("thread-find");
const events = id<HTMLOListElement>("thread-events");
const box = id<HTMLTextAreaElement>("thread-message");
const receipt = id("thread-receipt");
const frame = id("thread-frame");

const view = {
	threads: undefined as AppThreadList | undefined,
	listError: "",
	selected: undefined as string | undefined,
	page: undefined as AppThreadPage | undefined,
	readError: "",
	drafts: new Map<string, Draft>(),
	posting: false,
	loadingEarlier: false,
	shown: false,
	timer: undefined as ReturnType<typeof setInterval> | undefined,
	ended: false,
};

export const threadHooks = { openAgent: (_sessionId: string) => {} };

function draft(): Draft | undefined {
	const threadId = view.selected;
	if (!threadId) return undefined;
	let current = view.drafts.get(threadId);
	if (!current) {
		current = { text: "", notify: [] };
		view.drafts.set(threadId, current);
	}
	return current;
}

function nameOf(identity: string): string {
	const known = view.page?.names[identity];
	if (known) return known;
	if (identity === view.page?.self) return "This session";
	return identity.includes(":") ? `Agent ${identity}` : `Main session ${identity.slice(0, 8)}`;
}

function shown(): CollaborationSummary[] {
	const terms = find.value.toLowerCase().split(/\s+/u).filter(Boolean);
	return (view.threads?.threads ?? []).filter((thread) => {
		const text = `${thread.title} ${thread.purpose}`.toLowerCase();
		return terms.every((term) => text.includes(term));
	});
}

function rowNode(thread: CollaborationSummary): HTMLLIElement {
	const node = el("li", undefined, "agent");
	node.dataset.id = thread.id;
	node.setAttribute("role", "option");
	node.setAttribute("aria-selected", String(thread.id === view.selected));
	const head = el("div", undefined, "agent-head");
	const dot = el("span", undefined, "dot");
	dot.dataset.state = thread.closed ? "closed" : "idle";
	head.append(dot, el("span", thread.title, "agent-title"), el("span", age(thread.updatedAt), "agent-age"));
	const meta = el("div", undefined, "agent-meta");
	meta.append(el("span", thread.closed ? "Closed" : "Open"), el("span", `${thread.members} members`));
	node.append(head, meta);
	if (thread.purpose) node.append(el("p", thread.purpose, "activity"));
	node.addEventListener("click", () => select(thread.id));
	return node;
}

function renderList(): void {
	const rows = shown();
	list.replaceChildren(...rows.map(rowNode));
	const note = view.listError
		? view.listError
		: !view.threads
			? "Reading threads…"
			: !view.threads.threads.length
				? "No peer threads yet. Agents create them with agent_collaborate."
				: !rows.length
					? "No thread matches."
					: (view.threads.gap ?? "");
	id("thread-list-note").textContent = note;
}

/** Read every thread the opening session can see. */
export async function loadThreads(): Promise<void> {
	try {
		view.threads = (await call("threads")) as AppThreadList;
		view.listError = "";
	} catch (error) {
		view.listError = `Threads could not be read: ${message(error)}`;
	}
	renderList();
	// A window wide enough for the list and a thread opens the newest one; a narrow one keeps the list.
	const first = view.threads?.threads[0];
	if (!view.selected && first && view.shown && !window.matchMedia("(max-width: 640px)").matches) select(first.id);
	else if (!view.selected) showEmpty();
}

function showEmpty(): void {
	if (!view.shown) return;
	id("thread").hidden = true;
	id("thread-empty").hidden = false;
}

/** Open one thread: its frame, members and newest exchange. */
export function select(threadId: string): void {
	document.body.dataset.pane = "page";
	if (view.selected !== threadId) {
		saveDraft();
		view.selected = threadId;
		view.page = undefined;
		view.readError = "";
		receipt.textContent = "";
		box.value = draft()?.text ?? "";
		events.dataset.thread = "";
		events.replaceChildren(el("li", "Reading the thread…", "earlier"));
	}
	for (const node of list.children)
		node.setAttribute("aria-selected", String((node as HTMLElement).dataset.id === threadId));
	if (view.shown) {
		id("thread").hidden = false;
		id("thread-empty").hidden = true;
	}
	renderHeader();
	void read(threadId);
}

export function selected(): string | undefined {
	return view.selected;
}

function saveDraft(): void {
	const current = draft();
	if (current) current.text = box.value;
}

async function read(threadId: string): Promise<void> {
	try {
		const page = (await call("thread", { threadId })) as AppThreadPage;
		if (view.selected !== threadId) return;
		// Earlier pages already read stay; the newest page replaces the events it carries.
		const kept = view.page?.thread.id === threadId ? view.page.events : [];
		const newest = new Set(page.events.map((event) => event.sequence));
		const first = page.events[0]?.sequence ?? Number.POSITIVE_INFINITY;
		const earlier = kept.filter((event) => !newest.has(event.sequence) && event.sequence < first);
		const keptBefore = view.page?.thread.id === threadId && earlier.length ? view.page.nextBefore : page.nextBefore;
		view.page = { ...page, events: [...earlier, ...page.events], nextBefore: keptBefore };
		view.readError = "";
	} catch (error) {
		if (view.selected === threadId) view.readError = `The thread could not be read: ${message(error)}`;
	}
	if (view.selected === threadId) render();
}

/** The page before the earliest event read. */
export async function earlier(): Promise<void> {
	const threadId = view.selected;
	const before = view.page?.nextBefore;
	if (!threadId || !before || view.loadingEarlier) return;
	view.loadingEarlier = true;
	try {
		const page = (await call("thread", { threadId, before })) as AppThreadPage;
		if (view.selected !== threadId || !view.page || view.page.nextBefore !== before) return;
		const known = new Set(view.page.events.map((event) => event.sequence));
		view.page = {
			...view.page,
			events: [...page.events.filter((event) => !known.has(event.sequence)), ...view.page.events].sort(
				(a, b) => a.sequence - b.sequence,
			),
			nextBefore: page.nextBefore,
			names: { ...page.names, ...view.page.names },
		};
	} catch (error) {
		receipt.textContent = `Earlier messages could not be read: ${message(error)}`;
	} finally {
		view.loadingEarlier = false;
	}
	render(false);
}

function render(follow = true): void {
	renderHeader();
	renderEvents(follow);
	renderFrame();
	renderComposer();
}

function renderHeader(): void {
	const summary = view.threads?.threads.find((thread) => thread.id === view.selected);
	const thread = view.page?.thread;
	id("thread-title").textContent = thread?.title ?? summary?.title ?? "Thread";
	const closed = thread?.closed ?? summary?.closed ?? false;
	const state = id("thread-state");
	state.textContent = closed ? "Closed" : "Open";
	state.dataset.ended = String(closed);
	const members = thread?.members.length ?? summary?.members ?? 0;
	const updated = thread?.updatedAt ?? summary?.updatedAt;
	id("thread-meta").textContent = [
		`${members} ${members === 1 ? "member" : "members"}`,
		updated ? `updated ${age(updated)} ago` : "",
		thread?.integrator ? `lead ${nameOf(thread.integrator)}` : "",
	]
		.filter(Boolean)
		.join(" · ");
}

function time(at: number): string {
	return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A join, leave, revision or close: one line in the exchange. */
function structuralNode(event: ThreadEvent, label: string): HTMLLIElement {
	const node = el("li", undefined, "item note");
	node.textContent = `${nameOf(event.sender)} ${label} · ${age(event.at)} ago`;
	node.title = time(event.at);
	if (event.kind === "close" && event.message) node.append(el("p", event.message, "post-close"));
	return node;
}

function postHead(event: ThreadEvent): HTMLDivElement {
	const head = el("div", undefined, "post-head");
	const operator = event.origin === "operator";
	const author = el("button", operator ? "You" : nameOf(event.sender), "post-author");
	author.type = "button";
	author.title = `Open ${nameOf(event.sender)} (${event.sender})`;
	author.addEventListener("click", () => threadHooks.openAgent(event.sender));
	head.append(author);
	if (operator && event.sender !== view.page?.self) head.append(el("span", `via ${nameOf(event.sender)}`, "post-meta"));
	if (view.page?.thread.integrator === event.sender) head.append(el("span", "lead", "badge"));
	if (event.kind === "carried-authority") {
		const badge = el("span", "Carried authority", "badge");
		badge.dataset.tone = "warn";
		head.append(badge);
	}
	const when = el("span", `#${event.sequence} · ${age(event.at)} ago`, "post-meta post-time");
	when.title = time(event.at);
	head.append(when);
	return head;
}

/** The post this one answers; a click brings it into view. */
function replyLine(replyTo: number): HTMLButtonElement {
	const target = view.page?.events.find((other) => other.sequence === replyTo);
	const by = target ? ` by ${target.origin === "operator" ? "you" : nameOf(target.sender)}` : "";
	const line = el("button", `↳ Reply to #${replyTo}${by}`, "post-reply link");
	line.type = "button";
	line.addEventListener("click", () =>
		events.querySelector(`[data-sequence="${replyTo}"]`)?.scrollIntoView({ block: "center" }),
	);
	return line;
}

function postFoot(event: ThreadEvent): HTMLDivElement {
	const foot = el("div", undefined, "post-foot");
	if (event.notify.length) foot.append(el("span", `Woke ${event.notify.map(nameOf).join(", ")}`, "post-meta"));
	if (!view.page?.thread.closed) {
		const reply = el("button", draft()?.replyTo === event.sequence ? "Replying" : "Reply", "link");
		reply.type = "button";
		reply.addEventListener("click", () => replyTo(event.sequence));
		foot.append(reply);
	}
	return foot;
}

function eventNode(event: ThreadEvent): HTMLLIElement {
	const structural = STRUCTURAL[event.kind];
	if (structural) return structuralNode(event, structural);
	const node = el("li", undefined, "post");
	node.dataset.sequence = String(event.sequence);
	if (event.origin === "operator") node.classList.add("mine");
	node.append(postHead(event));
	if (event.replyTo !== null) node.append(replyLine(event.replyTo));
	node.append(markdown(event.message, "md post-body"));
	if (event.source) node.append(el("p", `Source: ${event.source}`, "post-meta"));
	node.append(postFoot(event));
	return node;
}

function renderEvents(follow: boolean): void {
	if (view.readError && !view.page) {
		events.replaceChildren(el("li", view.readError, "item note error"));
		return;
	}
	const page = view.page;
	if (!page) return;
	const atEnd = events.scrollHeight - events.scrollTop - events.clientHeight < 40;
	const keep = events.scrollHeight - events.scrollTop;
	const top = events.scrollTop;
	const nodes: HTMLLIElement[] = [];
	if (page.nextBefore !== null) {
		const more = el("li", undefined, "earlier");
		const button = el("button", "Earlier messages", "link");
		button.type = "button";
		button.addEventListener("click", () => void earlier());
		more.append(button);
		nodes.push(more);
	}
	nodes.push(...page.events.map(eventNode));
	if (!page.events.length) nodes.push(el("li", "No messages yet.", "item note"));
	if (view.readError) nodes.push(el("li", view.readError, "item note error"));
	events.replaceChildren(...nodes);
	const fresh = events.dataset.thread !== page.thread.id;
	events.dataset.thread = page.thread.id;
	if (fresh || (follow && atEnd)) events.scrollTop = events.scrollHeight;
	else if (follow) events.scrollTop = top;
	else events.scrollTop = events.scrollHeight - keep;
}

function renderFrame(): void {
	const thread = view.page?.thread;
	const body = id("thread-frame-body");
	if (!thread) {
		body.replaceChildren(el("p", "Reading the frame…", "drawer-empty"));
		return;
	}
	const facts = el("dl", undefined, "facts small");
	const add = (label: string, value: string | undefined) => {
		if (!value) return;
		facts.append(el("dt", label), el("dd", value));
	};
	for (const [key, label] of FRAME_FIELDS) add(label, thread[key]);
	add("Lead", thread.integrator ? nameOf(thread.integrator) : "None named");
	add("Created by", nameOf(thread.creator));
	add("Created", time(thread.createdAt));
	add("Frame revision", String(thread.revision));
	add("Identity", thread.id);
	const nodes: HTMLElement[] = [el("h3", "Frame"), facts, el("h3", "Members")];
	nodes.push(
		el(
			"p",
			thread.closed
				? "Member declarations, not agreement."
				: "Member declarations, not agreement. Tick a member to wake it with your next post.",
			"drawer-empty",
		),
	);
	const members = el("ul", undefined, "members");
	const current = draft();
	for (const member of thread.members) {
		const item = el("li", undefined, "member");
		const label = el("label", undefined, "member-wake");
		const wake = el("input");
		wake.type = "checkbox";
		wake.dataset.identity = member.identity;
		wake.checked = current?.notify.includes(member.identity) ?? false;
		const self = member.identity === view.page?.self;
		wake.disabled = self || thread.closed || (!wake.checked && (current?.notify.length ?? 0) >= MAX_NOTIFY);
		wake.title = self
			? "Your posts go through this session, so they never wake it"
			: "Wake this member with your next post";
		wake.addEventListener("change", () => toggleWake(member.identity));
		const name = el("button", nameOf(member.identity), "post-author");
		name.type = "button";
		name.title = `Open ${member.identity}`;
		name.addEventListener("click", () => threadHooks.openAgent(member.identity));
		label.append(wake);
		item.append(label, name);
		if (thread.integrator === member.identity) item.append(el("span", "lead", "badge"));
		item.append(el("p", member.contribution || "No contribution declared", "member-note"));
		item.append(el("p", `${member.identity} · joined ${age(member.joinedAt)} ago`, "dep-id"));
		members.append(item);
	}
	if (!thread.members.length) members.append(el("li", "No members.", "drawer-empty"));
	nodes.push(members);
	body.replaceChildren(...nodes);
}

function renderComposer(): void {
	const thread = view.page?.thread;
	const current = draft();
	const closed = thread?.closed ?? false;
	box.disabled = closed || view.ended;
	box.placeholder = closed ? "This thread is closed; posting is off." : "Post to the thread";
	id<HTMLButtonElement>("thread-send").disabled = closed || view.posting || view.ended;
	const context = id("thread-context");
	context.replaceChildren();
	if (current?.replyTo !== undefined) {
		const target = view.page?.events.find((event) => event.sequence === current.replyTo);
		const chip = el("button", `Reply to #${current.replyTo}${target ? ` by ${nameOf(target.sender)}` : ""} ×`, "chip");
		chip.type = "button";
		chip.title = "Post without a reply target";
		chip.addEventListener("click", () => replyTo(current.replyTo as number));
		context.append(chip);
	}
	if (current?.notify.length) {
		const chip = el("button", `Wakes ${current.notify.map(nameOf).join(", ")} ×`, "chip");
		chip.type = "button";
		chip.title = "Post without waking anyone";
		chip.addEventListener("click", () => {
			current.notify = [];
			render(false);
		});
		context.append(chip);
	} else if (!closed) {
		const hint = el("span", "Wakes no one", "post-meta");
		hint.title = "Members read the post at their next turn. Tick members under Frame and members to wake them.";
		context.append(hint);
	}
	context.hidden = closed;
}

function replyTo(sequence: number): void {
	const current = draft();
	if (!current || view.page?.thread.closed) return;
	current.replyTo = current.replyTo === sequence ? undefined : sequence;
	render(false);
	box.focus();
}

function toggleWake(identity: string): void {
	const current = draft();
	if (!current) return;
	if (current.notify.includes(identity)) current.notify = current.notify.filter((item) => item !== identity);
	else if (current.notify.length < MAX_NOTIFY) current.notify = [...current.notify, identity];
	render(false);
}

/** Post the draft as the operator. The draft stays until the owner confirms the post. */
export async function post(): Promise<string> {
	const threadId = view.selected;
	const current = draft();
	const text = box.value;
	if (!threadId || !current || view.posting || !text.trim()) return receipt.textContent ?? "";
	current.text = text;
	view.posting = true;
	receipt.textContent = "Posting…";
	renderComposer();
	try {
		const result = (await call("thread-post", {
			input: {
				threadId,
				message: text,
				notify: current.notify,
				...(current.replyTo === undefined ? {} : { replyTo: current.replyTo }),
			},
		})) as { text: string };
		// A draft changed while the post ran stays; the posted one clears.
		if (current.text === text) {
			current.text = "";
			current.notify = [];
			current.replyTo = undefined;
			if (view.selected === threadId) box.value = "";
		}
		if (view.selected === threadId) receipt.textContent = result.text;
		void read(threadId);
	} catch (error) {
		if (view.selected === threadId)
			receipt.textContent = `The post was not confirmed: ${message(error)} Your draft stays; Send retries it once.`;
	} finally {
		view.posting = false;
		if (view.selected === threadId) renderComposer();
	}
	return receipt.textContent ?? "";
}

/** Threads shows: read now, then again at an interval while it stays. */
let framed = false;
export function show(): void {
	view.shown = true;
	// A smaller window lays the frame over the exchange, so it starts closed there.
	if (!framed && window.matchMedia("(max-width: 900px)").matches && !frame.hidden) toggleFrame();
	framed = true;
	id("thread").hidden = !view.selected;
	id("thread-empty").hidden = Boolean(view.selected);
	if (!view.selected) document.body.dataset.pane = "list";
	void refresh();
	view.timer ??= setInterval(() => void refresh(), REFRESH_MS);
}

export function hide(): void {
	view.shown = false;
	saveDraft();
	if (view.timer) clearInterval(view.timer);
	view.timer = undefined;
	id("thread").hidden = true;
	id("thread-empty").hidden = true;
}

async function refresh(): Promise<void> {
	if (view.ended) return;
	if (view.selected) void read(view.selected);
	await loadThreads();
}

export function backToList(): void {
	document.body.dataset.pane = "list";
	list.focus();
}

export function focusFind(): void {
	document.body.dataset.pane = "list";
	find.focus();
	find.select();
}

export function escapeFind(): boolean {
	if (document.activeElement !== find || !find.value) return false;
	find.value = "";
	renderList();
	return true;
}

export function toggleFrame(): void {
	const open = frame.hidden;
	frame.hidden = !open;
	id("thread-frame-toggle").setAttribute("aria-expanded", String(open));
}

export function closeFrame(): boolean {
	if (frame.hidden || !window.matchMedia("(max-width: 900px)").matches) return false;
	toggleFrame();
	return true;
}

export function hasDraft(): boolean {
	return view.shown && box.value.trim() !== "";
}

export function ended(): void {
	view.ended = true;
	if (view.timer) clearInterval(view.timer);
	view.timer = undefined;
	renderComposer();
}

export function state() {
	return {
		threads: view.threads?.threads.map((thread) => thread.id) ?? [],
		gap: view.threads?.gap,
		selected: view.selected,
		events: view.page?.events.map((event) => event.sequence) ?? [],
		nextBefore: view.page?.nextBefore ?? null,
		draft: draft(),
		receipt: receipt.textContent,
		frameOpen: !frame.hidden,
	};
}

export function setDraft(text: string): void {
	box.value = text;
	saveDraft();
}

export const wake = toggleWake;
export const reply = replyTo;

find.addEventListener("input", renderList);
box.addEventListener("input", saveDraft);
box.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.isComposing) {
		event.preventDefault();
		void post();
	}
});
list.addEventListener("keydown", (event) => {
	const rows = shown();
	if (!rows.length || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
	event.preventDefault();
	const index = rows.findIndex((thread) => thread.id === view.selected);
	if (event.key === "Enter") {
		if (view.selected) select(view.selected);
		return;
	}
	const next = rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
	if (next) select(next.id);
	list.focus();
});
id("thread-send").addEventListener("click", () => void post());
id("thread-back").addEventListener("click", backToList);
id("thread-refresh").addEventListener("click", () => void refresh());
id("thread-frame-toggle").addEventListener("click", toggleFrame);
id("thread-frame-close").addEventListener("click", toggleFrame);
