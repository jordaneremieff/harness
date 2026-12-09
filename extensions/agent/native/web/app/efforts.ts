import type { AppEffort, AppEffortGroup, AppEffortsView } from "../../../app-efforts.ts";
import { age, call, el, id, message } from "./dom.ts";

const list = id<HTMLOListElement>("effort-list");
const box = id<HTMLTextAreaElement>("effort-message");
const receipt = id("effort-receipt");

const view = {
	read: undefined as AppEffortsView | undefined,
	readError: "",
	loading: false,
	selected: undefined as string | undefined,
	/** Recorded activity per effort, read on request. */
	observations: new Map<string, { text?: string; error?: string; pending?: boolean }>(),
	drafts: new Map<string, string>(),
	sending: false,
	shown: false,
	ended: false,
};

export const effortHooks = {
	openAgent: (_sessionId: string) => {},
	openThread: (_threadId?: string) => {},
};

/** An agent's conversation identity names its storage and conversation; an ordinary Pi session is one UUID. */
const isAgent = (identity: string) => identity.includes(":");

function selectedEffort(): AppEffort | undefined {
	return view.read?.efforts.find((effort) => effort.id === view.selected);
}

function effortNode(effort: AppEffort): HTMLLIElement {
	const node = el("li", undefined, "agent");
	node.dataset.id = effort.id;
	node.setAttribute("role", "option");
	node.setAttribute("aria-selected", String(effort.id === view.selected));
	const head = el("div", undefined, "agent-head");
	const dot = el("span", undefined, "dot");
	dot.dataset.state = effort.live ? "done" : "idle";
	head.append(dot, el("span", effort.title, "agent-title"), el("span", age(effort.updatedAt), "agent-age"));
	const meta = el("div", undefined, "agent-meta");
	meta.append(el("span", effort.relation), el("span", effort.presence));
	node.append(head, meta);
	const purpose = effort.groups[0];
	if (purpose?.label && purpose.text !== effort.title) node.append(el("p", purpose.text, "activity"));
	node.addEventListener("click", () => select(effort.id));
	return node;
}

function threadNode(thread: AppEffortsView["threads"][number]): HTMLLIElement {
	const node = el("li", undefined, "agent effort-thread");
	node.setAttribute("role", "option");
	const head = el("div", undefined, "agent-head");
	head.append(el("span", thread.title, "agent-title"), el("span", age(thread.updatedAt), "agent-age"));
	node.append(head);
	if (thread.purpose) node.append(el("p", thread.purpose, "activity"));
	node.title = "Open in Threads";
	node.addEventListener("click", () => effortHooks.openThread(thread.id));
	return node;
}

function renderList(): void {
	const read = view.read;
	const nodes: HTMLElement[] = (read?.efforts ?? []).map(effortNode);
	if (read?.threads.length) {
		nodes.push(el("li", "Active threads", "list-section"));
		nodes.push(...read.threads.map(threadNode));
	}
	list.replaceChildren(...nodes);
	id("effort-list-note").textContent = view.readError
		? view.readError
		: !read
			? "Reading related efforts…"
			: !read.efforts.length
				? "No related efforts. Efforts relate by folder, repository, shared work and shared topics."
				: read.complete
					? ""
					: "The read is incomplete; Coverage names what it did not reach.";
	id("effort-self").textContent = read?.self ?? "";
	const coverage = id("effort-coverage");
	coverage.replaceChildren(...(read?.coverage ?? []).map((line) => el("p", line)));
	id<HTMLDetailsElement>("effort-coverage-box").hidden = !read;
}

/** Read related efforts again; the bounds stay the same. */
export async function loadEfforts(): Promise<void> {
	if (view.loading || view.ended) return;
	view.loading = true;
	id<HTMLButtonElement>("effort-refresh").disabled = true;
	try {
		view.read = (await call("efforts")) as AppEffortsView;
		view.readError = "";
	} catch (error) {
		view.readError = `Related efforts could not be read: ${message(error)}`;
	} finally {
		view.loading = false;
		id<HTMLButtonElement>("effort-refresh").disabled = false;
	}
	renderList();
	const first = view.read?.efforts[0];
	if (!view.selected && first && view.shown && !window.matchMedia("(max-width: 640px)").matches) select(first.id);
	else if (view.selected) render();
	else showEmpty();
}

function showEmpty(): void {
	if (!view.shown) return;
	id("effort").hidden = true;
	id("effort-empty").hidden = false;
}

export function select(effortId: string): void {
	document.body.dataset.pane = "page";
	if (view.selected !== effortId) {
		saveDraft();
		view.selected = effortId;
		box.value = view.drafts.get(effortId) ?? "";
		receipt.textContent = "";
	}
	for (const node of list.children)
		node.setAttribute("aria-selected", String((node as HTMLElement).dataset.id === effortId));
	render();
}

function saveDraft(): void {
	if (view.selected) view.drafts.set(view.selected, box.value);
}

function groupsNode(groups: readonly AppEffortGroup[]): HTMLElement {
	const body = el("div", undefined, "effort-groups");
	for (const group of groups) {
		const section = el("section", undefined, "effort-group");
		if (group.label) section.append(el("h3", group.label));
		section.append(el("p", group.text, group.label ? "effort-text" : "effort-text lead"));
		body.append(section);
	}
	return body;
}

/** The effort's recorded activity, once Observe read it. */
function observationNodes(effortId: string): HTMLElement[] {
	const observation = view.observations.get(effortId);
	if (!observation) return [];
	const section = el("section", undefined, "effort-group");
	section.append(el("h3", "Recorded activity"));
	if (observation.pending) section.append(el("p", "Reading…", "drawer-empty"));
	else if (observation.error) section.append(el("p", observation.error, "drawer-empty error"));
	else section.append(el("pre", observation.text ?? "", "reading"));
	return [section];
}

function factsNode(effort: AppEffort): HTMLElement {
	const details = el("details", undefined, "effort-details");
	details.append(el("summary", "Session facts"));
	const facts = el("dl", undefined, "facts small");
	for (const fact of effort.facts) facts.append(el("dt", fact.label), el("dd", fact.text));
	details.append(facts);
	return details;
}

function render(): void {
	if (!view.shown) return;
	const effort = selectedEffort();
	if (!effort) {
		// A refresh that no longer lists the selection says so instead of keeping stale facts.
		if (view.selected && view.read) {
			id("effort").hidden = true;
			id("effort-empty").hidden = false;
			id("effort-empty-text").textContent = "The last read no longer lists this effort.";
		}
		return;
	}
	id("effort").hidden = false;
	id("effort-empty").hidden = true;
	id("effort-title").textContent = effort.title;
	const state = id("effort-state");
	state.textContent = effort.presence;
	state.dataset.busy = String(effort.live);
	id("effort-meta").textContent = [
		effort.relation,
		effort.cwd,
		`${effort.activity.toLowerCase()} ${age(effort.updatedAt)} ago`,
	]
		.filter(Boolean)
		.join(" · ");
	const agent = isAgent(effort.id);
	id("effort-observe").hidden = agent;
	id("effort-open").hidden = !agent;
	id("effort-contact").hidden = !effort.contactThread;
	id("effort-body").replaceChildren(groupsNode(effort.groups), ...observationNodes(effort.id), factsNode(effort));
	box.disabled = !effort.live || view.ended;
	box.placeholder = effort.live
		? "Message this effort's session"
		: "Messages go only to an effort whose Pi session is open.";
	id<HTMLButtonElement>("effort-send").disabled = !effort.live || view.sending || view.ended;
}

/** Read the effort's recorded activity; it changes nothing in that session. */
export async function observe(): Promise<void> {
	const effort = selectedEffort();
	if (!effort || isAgent(effort.id)) return;
	view.observations.set(effort.id, { pending: true });
	render();
	try {
		const result = (await call("effort-observe", { sessionId: effort.id })) as { text: string };
		view.observations.set(effort.id, { text: result.text });
	} catch (error) {
		view.observations.set(effort.id, { error: `The activity could not be read: ${message(error)}` });
	}
	if (view.selected === effort.id) render();
}

/** Send the draft as operator input to the effort's session. The draft stays until delivery is confirmed. */
export async function send(): Promise<string> {
	const effort = selectedEffort();
	const text = box.value;
	if (!effort || view.sending || !text.trim()) return receipt.textContent ?? "";
	view.sending = true;
	receipt.textContent = "Sending…";
	render();
	try {
		const result = (await call("effort-message", { sessionId: effort.id, text })) as { text: string };
		if (view.drafts.get(effort.id) === text || box.value === text) {
			view.drafts.set(effort.id, "");
			if (view.selected === effort.id) box.value = "";
		}
		if (view.selected === effort.id) receipt.textContent = result.text;
	} catch (error) {
		if (view.selected === effort.id) receipt.textContent = `The message was not confirmed: ${message(error)}`;
	} finally {
		view.sending = false;
		render();
	}
	return receipt.textContent ?? "";
}

export function show(): void {
	view.shown = true;
	id("effort").hidden = !view.selected;
	id("effort-empty").hidden = Boolean(view.selected);
	if (!view.selected) document.body.dataset.pane = "list";
	void loadEfforts();
}

export function hide(): void {
	view.shown = false;
	saveDraft();
	id("effort").hidden = true;
	id("effort-empty").hidden = true;
}

export function selected(): string | undefined {
	return view.selected;
}

export function backToList(): void {
	document.body.dataset.pane = "list";
	list.focus();
}

export function hasDraft(): boolean {
	return view.shown && box.value.trim() !== "";
}

export function ended(): void {
	view.ended = true;
	render();
}

export function setDraft(text: string): void {
	box.value = text;
	saveDraft();
}

export function state() {
	return {
		efforts: view.read?.efforts.map((effort) => effort.id) ?? [],
		threads: view.read?.threads.map((thread) => thread.id) ?? [],
		selected: view.selected,
		complete: view.read?.complete,
		observation: view.selected ? view.observations.get(view.selected) : undefined,
		receipt: receipt.textContent,
		error: view.readError,
	};
}

box.addEventListener("input", saveDraft);
box.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.isComposing) {
		event.preventDefault();
		void send();
	}
});
list.addEventListener("keydown", (event) => {
	const efforts = view.read?.efforts ?? [];
	if (!efforts.length || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
	event.preventDefault();
	const index = efforts.findIndex((effort) => effort.id === view.selected);
	const next = efforts[Math.max(0, Math.min(efforts.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
	if (next) select(next.id);
	list.focus();
});
id("effort-send").addEventListener("click", () => void send());
id("effort-back").addEventListener("click", backToList);
id("effort-refresh").addEventListener("click", () => void loadEfforts());
id("effort-observe").addEventListener("click", () => void observe());
id("effort-open").addEventListener("click", () => {
	if (view.selected) effortHooks.openAgent(view.selected);
});
id("effort-contact").addEventListener("click", () => {
	const contact = selectedEffort()?.contactThread;
	if (contact) effortHooks.openThread(contact);
});
