import type { AppConversation, AppItem } from "../../../app-conversation.ts";
import type { AppAgentRow, AppRosterView } from "../../../app-roster.ts";
import { closeSheet, openMessageMenu, openMore, openSheet, setControlsHost, type Sheet } from "./controls.ts";
import { age, call, el, id, message } from "./dom.ts";
import { agentChanged, conversationChanged, setDrawerHost } from "./drawer.ts";
import { markdown } from "./markdown.ts";

/** One area of the list: the agents related to the opening session, or every agent. */
type Scope = "related" | "all";

const list = id<HTMLOListElement>("agent-list");
const find = id<HTMLInputElement>("agent-find");
const transcript = id<HTMLOListElement>("transcript");
const messageBox = id<HTMLTextAreaElement>("message");
const receipt = id("receipt");

const view = {
	roster: undefined as AppRosterView | undefined,
	scope: "related" as Scope,
	/** The operator chose the scope; the list no longer falls back to All by itself. */
	scopeChosen: false,
	needs: false,
	working: false,
	selected: undefined as string | undefined,
	conversation: undefined as AppConversation | undefined,
	/** Committed items read so far, by item id; the live tail comes from the latest event alone. */
	committed: new Map<string, AppItem>(),
	before: undefined as number | null | undefined,
	reading: false,
	thinking: false,
	expanded: new Set<string>(),
	steer: false,
	sending: false,
	drafts: new Map<string, string>(),
	ended: false,
};

/** Calls the page makes when an agent opens or the list wants creation. */
export const agentHooks = { showPage: (_page: "session" | "empty") => {}, onSelect: () => {} };

function narrow(): boolean {
	return matchMedia("(max-width: 640px)").matches;
}

function rows(): AppAgentRow[] {
	const all = view.roster?.rows ?? [];
	const related = all.filter((row) => row.related);
	const scoped = view.scope === "related" ? related : all;
	const terms = find.value.toLowerCase().split(/\s+/u).filter(Boolean);
	return scoped.filter(
		(row) =>
			terms.every((term) => row.search.includes(term)) &&
			(!view.needs || row.fault !== undefined) &&
			(!view.working || row.working),
	);
}

function stateDot(node: HTMLElement, state: string, fault: boolean): void {
	node.className = "dot";
	node.dataset.state = fault ? "fault" : state;
}

function rowNode(row: AppAgentRow): HTMLLIElement {
	const node = el("li", undefined, "agent");
	node.setAttribute("role", "option");
	node.dataset.id = row.id;
	node.setAttribute("aria-selected", String(row.id === view.selected));
	const dot = el("span");
	stateDot(dot, row.state, row.fault !== undefined);
	dot.title = row.stateLabel;
	const head = el("div", undefined, "agent-head");
	head.append(dot, el("strong", row.title, "agent-title"), el("time", age(row.modifiedAt), "agent-age"));
	const meta = el("div", undefined, "agent-meta");
	if (row.model) meta.append(el("span", row.model.slice(row.model.indexOf("/") + 1), "model"));
	if (row.level) meta.append(el("span", row.level, "level"));
	meta.append(el("span", row.place, "place"));
	if (row.openWork) meta.append(el("span", `${row.openWork} owed`, "owed"));
	const activity = el("p", row.fault ?? row.activity, row.fault ? "activity fault" : "activity");
	node.append(head, meta, activity);
	for (const label of row.running?.slice(0, 2) ?? []) node.append(el("p", label, "running"));
	if ((row.running?.length ?? 0) > 2) node.append(el("p", `${(row.running?.length ?? 0) - 2} more running`, "running"));
	node.addEventListener("click", () => select(row.id));
	return node;
}

export function renderList(): void {
	const roster = view.roster;
	const all = roster?.rows ?? [];
	const relatedCount = all.filter((row) => row.related).length;
	// Related work leads when there is some; with none, the list shows every agent.
	if (!view.scopeChosen && view.scope === "related" && roster?.related === "ready" && !relatedCount) view.scope = "all";
	for (const [name, scope] of [
		["scope-related", "related"],
		["scope-all", "all"],
	] as const)
		id(name).setAttribute("aria-checked", String(view.scope === scope));
	const scoped = view.scope === "related" ? all.filter((row) => row.related) : all;
	const needs = scoped.filter((row) => row.fault !== undefined).length;
	id("needs-filter-count").textContent = needs ? String(needs) : "";
	id("working-count").textContent = String(scoped.filter((row) => row.working).length || "");
	id("filter-needs").setAttribute("aria-pressed", String(view.needs));
	id("filter-working").setAttribute("aria-pressed", String(view.working));
	const total = all.filter((row) => row.fault !== undefined).length;
	id("needs-count").hidden = !total;
	id("needs-count").textContent = String(total);
	const shown = rows();
	list.replaceChildren(...shown.map(rowNode));
	id("list-note").textContent = listNote(roster, shown.length);
	id("more-agents").hidden = !roster?.more;
	if (view.selected) renderHeader();
}

/** Why the list is empty or incomplete; empty when the rows speak for themselves. */
function listNote(roster: AppRosterView | undefined, shown: number): string {
	if (roster?.error) return roster.error;
	if (!roster) return "Reading agents…";
	const related = view.scope === "related";
	if (related && roster.related === "reading") return "Reading related work…";
	if (related && roster.related === "failed") return "Related work could not be read. All shows every agent.";
	if (shown) return "";
	if (find.value || view.needs || view.working) return "No agent matches.";
	return related ? "No agents related to this session. All shows every agent." : "No agents yet. New agent starts one.";
}

/** The agent this session's window showed last; a cold start opens on it while the roster lists it. */
let remembered: string | undefined;
export function setRemembered(sessionId: string | undefined): void {
	remembered = sessionId;
}

export function setRoster(roster: AppRosterView): void {
	view.roster = roster;
	renderList();
	if (view.selected || document.body.dataset.area !== "agents") return;
	const known = remembered && roster.rows.some((row) => row.id === remembered) ? remembered : undefined;
	remembered = undefined;
	if (known) {
		const row = roster.rows.find((candidate) => candidate.id === known);
		if (row && !row.related) chooseScope("all");
		select(known);
		return;
	}
	if (narrow()) return;
	const first = rows()[0];
	if (first) select(first.id);
	else agentHooks.showPage("empty");
}

export async function loadAgents(): Promise<void> {
	try {
		setRoster((await call("agents")) as AppRosterView);
	} catch (error) {
		id("list-note").textContent = message(error);
	}
}

async function moreAgents(): Promise<void> {
	try {
		setRoster((await call("more")) as AppRosterView);
	} catch (error) {
		id("list-note").textContent = message(error);
	}
}

function chooseScope(scope: Scope): void {
	view.scope = scope;
	view.scopeChosen = true;
	renderList();
}

/** Open one agent's page: its stored conversation, then its live changes. Reading never starts its host. */
export function select(sessionId: string, sheet?: Sheet): void {
	agentHooks.onSelect();
	if (view.selected !== sessionId) closeSheet();
	if (sheet) queueMicrotask(() => openSheet(sheet));
	document.body.dataset.pane = "page";
	if (view.selected === sessionId && view.conversation) {
		agentHooks.showPage("session");
		return;
	}
	if (view.selected) view.drafts.set(view.selected, messageBox.value);
	view.selected = sessionId;
	agentChanged();
	view.conversation = undefined;
	view.committed = new Map();
	view.before = undefined;
	view.expanded = new Set();
	messageBox.value = view.drafts.get(sessionId) ?? "";
	receipt.textContent = "";
	for (const node of list.children)
		node.setAttribute("aria-selected", String((node as HTMLElement).dataset.id === sessionId));
	agentHooks.showPage("session");
	renderHeader();
	transcript.replaceChildren(el("li", "Opening the conversation…", "earlier"));
	if (!view.ended)
		void call("watch", { sessionId }).catch((error) => {
			if (view.selected === sessionId) receipt.textContent = `The conversation could not be read: ${message(error)}`;
		});
}

export function selected(): string | undefined {
	return view.selected;
}

/** The list alone, as a narrow window shows it before a selection. */
export function backToList(): void {
	document.body.dataset.pane = "list";
	list.focus();
}

function facts(): AppAgentRow | undefined {
	return view.roster?.rows.find((row) => row.id === view.selected) ?? view.conversation?.facts;
}

/** The agent's state as the header names it. */
function stateText(conversation: AppConversation | undefined, row: AppAgentRow | undefined): string {
	if (view.ended) return "Disconnected";
	if (conversation?.blocked) return conversation.blocked;
	if (conversation?.busy) return "Working";
	if (conversation?.availability === "live") return "Idle";
	if (conversation && conversation.availability !== "pending") return "Not live";
	return row?.stateLabel ?? "Reading";
}

function renderHeader(): void {
	const row = facts();
	const conversation = view.conversation;
	const live = conversation?.availability === "live";
	id("agent-name").textContent = conversation?.name ?? row?.title ?? view.selected ?? "Agent";
	const model = conversation?.model ?? row?.model;
	id("agent-model").textContent = [model, row?.level].filter(Boolean).join(" · ");
	id("agent-place").textContent = row?.place ?? "";
	id("agent-place").title = row?.cwd ?? "";
	const busy = conversation?.busy === true;
	const state = stateText(conversation, row);
	const badge = id("agent-state");
	badge.textContent = [state, conversation?.queued ? `${conversation.queued} queued` : ""].filter(Boolean).join(" · ");
	badge.dataset.busy = String(busy);
	badge.dataset.ended = String(view.ended);
	stateDot(id("agent-dot"), busy ? "working" : (row?.state ?? "idle"), row?.fault !== undefined);
	const fault = id("fault");
	fault.textContent = row?.fault ?? "";
	fault.hidden = !row?.fault;
	id<HTMLButtonElement>("stop").disabled = !busy || view.ended;
	// Reconnect is for a host that is not live: a stopped one, or one whose observation failed.
	id("reconnect").hidden = view.ended || !conversation || live || conversation.availability === "pending";
	id<HTMLButtonElement>("send").disabled = view.ended || view.sending;
	messageBox.placeholder =
		conversation && !live && conversation.availability !== "pending"
			? "Message the agent; sending starts its host"
			: "Message the agent";
}

function itemNode(item: AppItem): HTMLLIElement {
	const node = el("li", undefined, `item ${item.role}${item.live ? " live" : ""}${item.error ? " error" : ""}`);
	node.dataset.item = item.id;
	if (item.role === "tool" || item.role === "result") stepNode(node, item);
	else if (item.role === "thinking") {
		node.append(el("span", "Thinking", "think-label"), el("p", item.text));
	} else {
		node.append(item.role === "assistant" ? markdown(item.text) : el("span", item.text, "text"));
		if (item.entry) {
			const more = el("button", "⋯", "item-menu");
			more.type = "button";
			more.title = item.role === "user" ? "Fork or rewind from this message" : "Fork from this message";
			more.setAttribute("aria-label", more.title);
			more.setAttribute("aria-haspopup", "menu");
			more.addEventListener("click", (event) => {
				event.stopPropagation();
				openMessageMenu(more, item);
			});
			node.append(more);
		}
	}
	return node;
}

/** A tool call or its result: the name and a one-line excerpt; a click shows all of the excerpt. */
function stepNode(node: HTMLLIElement, item: AppItem): void {
	const head = el("div", undefined, "step-head");
	head.append(el("b", item.name ?? item.role));
	if (item.role === "result") head.append(el("span", item.error ? "failed" : "result", "step-kind"));
	node.append(head, el("pre", item.text || "(no output)", "step-text"));
	node.dataset.family = family(item.name ?? "");
	node.title = "Click to show all of it";
	if (view.expanded.has(item.id)) node.classList.add("open");
	node.addEventListener("click", () => {
		if (document.getSelection()?.toString()) return;
		if (view.expanded.has(item.id)) view.expanded.delete(item.id);
		else view.expanded.add(item.id);
		node.classList.toggle("open");
	});
}

/** Tool families carry colour, as the Workbench does: shell, file, edit, agent, web and the rest. */
function family(name: string): string {
	if (/^(bash|shell|exec|process)/u.test(name)) return "shell";
	if (/^(read|ls|find|grep|glob)/u.test(name)) return "file";
	if (/^(edit|write|patch)/u.test(name)) return "edit";
	if (/^agent_/u.test(name)) return "agent";
	if (/^web_/u.test(name)) return "web";
	return "misc";
}

function key(item: AppItem): number[] {
	const [entry, index] = item.id.split(":");
	return [Number(entry) || 0, Number(index) || 0];
}

function renderTranscript(): void {
	const conversation = view.conversation;
	if (!conversation) return;
	const atEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
	const items = [...view.committed.values()].sort((a, b) => {
		const [x, y] = [key(a), key(b)];
		return x[0] - y[0] || x[1] - y[1];
	});
	const all = [...items, ...conversation.items.filter((item) => item.live)].filter(
		(item) => view.thinking || item.role !== "thinking",
	);
	const nodes: HTMLLIElement[] = [];
	if (view.before !== null && view.before !== undefined) {
		const more = el("li", undefined, "earlier");
		const button = el("button", view.reading ? "Reading earlier messages…" : "Show earlier messages", "link");
		button.type = "button";
		button.disabled = view.reading;
		button.addEventListener("click", () => void earlier());
		more.append(button);
		nodes.push(more);
	} else if (all.length) nodes.push(el("li", "Start of the conversation", "earlier"));
	nodes.push(...all.map(itemNode));
	if (!all.length) nodes.push(el("li", "No messages yet.", "earlier"));
	const top = transcript.scrollTop;
	transcript.replaceChildren(...nodes);
	transcript.scrollTop = atEnd ? transcript.scrollHeight : top;
}

export function setConversation(conversation: AppConversation): void {
	if (conversation.sessionId !== view.selected) return;
	const first = !view.conversation;
	view.conversation = conversation;
	for (const item of conversation.items) if (!item.live) view.committed.set(item.id, item);
	if (first || view.before === undefined) view.before = conversation.before;
	renderHeader();
	renderTranscript();
	conversationChanged();
}

export function conversationError(sessionId: string, error: string): void {
	if (sessionId === view.selected) receipt.textContent = `The conversation could not be read: ${error}`;
}

/** Read one page of earlier messages; the reading position stays where it was. */
export async function earlier(): Promise<void> {
	const sessionId = view.selected;
	if (!sessionId || view.reading || view.before === null || view.before === undefined) return;
	view.reading = true;
	renderTranscript();
	try {
		const page = (await call("earlier", { sessionId, before: view.before })) as {
			items: AppItem[];
			before: number | null;
		};
		if (view.selected !== sessionId) return;
		for (const item of page.items) view.committed.set(item.id, item);
		view.before = page.before;
	} catch (error) {
		if (view.selected === sessionId) receipt.textContent = `Earlier messages could not be read: ${message(error)}`;
	} finally {
		view.reading = false;
		if (view.selected === sessionId) {
			const height = transcript.scrollHeight;
			const top = transcript.scrollTop;
			renderTranscript();
			transcript.scrollTop = top + transcript.scrollHeight - height;
		}
	}
}

function setMode(steer: boolean): void {
	view.steer = steer;
	id("mode-follow").setAttribute("aria-checked", String(!steer));
	id("mode-steer").setAttribute("aria-checked", String(steer));
}

/** Send the message as follow-up or correction. A refused or unconfirmed message stays in the box. */
export async function send(): Promise<string> {
	const sessionId = view.selected;
	const draft = messageBox.value;
	if (!sessionId || view.sending || view.ended || !draft.trim()) return receipt.textContent ?? "";
	view.sending = true;
	renderHeader();
	try {
		const result = (await call("send", {
			sessionId,
			text: draft,
			mode: view.steer ? "steer" : "followUp",
		})) as { text: string };
		// Text typed while the message was on its way stays in the box.
		if (messageBox.value === draft && view.selected === sessionId) messageBox.value = "";
		view.drafts.delete(sessionId);
		receipt.textContent = result.text;
		setMode(false);
	} catch (error) {
		receipt.textContent = `Not confirmed; your message stays here. Check the conversation before you send it again. ${message(error)}`;
	} finally {
		view.sending = false;
		renderHeader();
		messageBox.focus();
	}
	return receipt.textContent ?? "";
}

export async function stop(): Promise<void> {
	if (!view.selected) return;
	try {
		receipt.textContent = ((await call("stop", { sessionId: view.selected })) as { text: string }).text;
	} catch (error) {
		receipt.textContent = message(error);
	}
}

async function reconnect(): Promise<void> {
	if (!view.selected) return;
	const button = id<HTMLButtonElement>("reconnect");
	button.disabled = true;
	try {
		receipt.textContent = ((await call("reconnect", { sessionId: view.selected })) as { text: string }).text;
	} catch (error) {
		receipt.textContent = message(error);
	} finally {
		button.disabled = false;
	}
}

/** Text the operator typed that closing the window would lose. */
export function hasDraft(): boolean {
	return messageBox.value.trim() !== "";
}

/** Put text in one agent's message box, such as a first message whose delivery was not confirmed. */
export function keepDraft(sessionId: string, text: string): void {
	view.drafts.set(sessionId, text);
	if (view.selected === sessionId) messageBox.value = text;
}

export function ended(): void {
	view.ended = true;
	if (view.selected) renderHeader();
}

export function setThinking(on: boolean): void {
	view.thinking = on;
	id<HTMLInputElement>("thinking").checked = on;
	renderTranscript();
}

export function focusFind(): void {
	document.body.dataset.pane = "list";
	find.focus();
	find.select();
}

/** Escape in Find clears it first. Answers whether Escape was used. */
export function escapeFind(): boolean {
	if (document.activeElement !== find || !find.value) return false;
	find.value = "";
	renderList();
	return true;
}

export function state() {
	return {
		selected: view.selected,
		scope: view.scope,
		shown: rows().map((row) => row.id),
		conversation: view.conversation,
		items: [...view.committed.keys()],
		before: view.before,
		receipt: receipt.textContent,
	};
}

export function setFilters(filters: { needs?: boolean; working?: boolean; scope?: Scope; find?: string }): void {
	if (filters.needs !== undefined) view.needs = filters.needs;
	if (filters.working !== undefined) view.working = filters.working;
	if (filters.scope) chooseScope(filters.scope);
	if (filters.find !== undefined) find.value = filters.find;
	renderList();
}

find.addEventListener("input", renderList);
id("scope-related").addEventListener("click", () => chooseScope("related"));
id("scope-all").addEventListener("click", () => chooseScope("all"));
id("filter-needs").addEventListener("click", () => setFilters({ needs: !view.needs }));
id("filter-working").addEventListener("click", () => setFilters({ working: !view.working }));
id("more-agents").addEventListener("click", () => void moreAgents());
id("back").addEventListener("click", backToList);
id("send").addEventListener("click", () => void send());
id("stop").addEventListener("click", () => void stop());
id("reconnect").addEventListener("click", () => void reconnect());
id("more-controls").addEventListener("click", (event) => openMore(event.currentTarget as HTMLElement));
setDrawerHost({
	selected: () => view.selected,
	label: () => view.conversation?.name ?? facts()?.title ?? view.selected ?? "",
	open: (sessionId) => select(sessionId),
});
setControlsHost({
	current: () => {
		const sessionId = view.selected;
		if (!sessionId) return undefined;
		const row = facts();
		const conversation = view.conversation;
		return {
			sessionId,
			title: conversation?.name ?? row?.title ?? sessionId,
			...(conversation?.name ? { name: conversation.name } : {}),
			...((conversation?.model ?? row?.model) ? { model: conversation?.model ?? row?.model } : {}),
			...(row?.level ? { level: row.level } : {}),
		};
	},
	notice: (text) => {
		receipt.textContent = text;
	},
	open: (sessionId) => select(sessionId),
});
id("mode-follow").addEventListener("click", () => setMode(false));
id("mode-steer").addEventListener("click", () => setMode(true));
id<HTMLInputElement>("thinking").addEventListener("change", (event) =>
	setThinking((event.target as HTMLInputElement).checked),
);
messageBox.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.isComposing) {
		event.preventDefault();
		void send();
	}
});
list.addEventListener("keydown", (event) => {
	const shown = rows();
	if (!shown.length || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
	event.preventDefault();
	const index = shown.findIndex((row) => row.id === view.selected);
	if (event.key === "Enter") {
		if (view.selected) messageBox.focus();
		return;
	}
	const next = shown[Math.max(0, Math.min(shown.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
	if (next) {
		select(next.id);
		list.focus();
		list.querySelector(`[data-id="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: "nearest" });
	}
});
// Ages in the list move on by themselves.
setInterval(() => {
	if (view.roster) renderList();
}, 60_000);
