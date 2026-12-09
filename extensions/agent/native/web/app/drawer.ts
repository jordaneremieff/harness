import type { AppView } from "../../../app-views.ts";
import type { AppDetails, AppReading, AppResultCall, AppTasks, AppWorkItem } from "../../../app-work.ts";
import { call, el, id, message } from "./dom.ts";

/**
 * The drawer's tabs: the agent's facts, its declared work with final reports, its live task graph,
 * and one tab per view that another extension registers for the agent (docs/conventions/agent-views.md).
 */
export type DrawerTab = "details" | "work" | "tasks" | `view:${string}`;

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** What a view module gets from the page; the convention states the same shape. */
interface AgentViewHost {
	readonly target: { readonly id: string; readonly label: string };
	readonly signal: AbortSignal;
	request(data: JsonValue, signal?: AbortSignal): Promise<{ text: string; data?: JsonValue }>;
	notify(text: string, kind?: "info" | "success" | "warning" | "error"): void;
	openPane(argv: readonly string[]): Promise<{ readonly opened: boolean; readonly text: string }>;
}

interface AgentViewModule {
	readonly version: 1;
	readonly title: string;
	mount(root: HTMLElement, host: AgentViewHost): (() => void) | undefined;
}

/** What the drawer reads from the page. */
export interface DrawerHost {
	selected(): string | undefined;
	/** Open another agent, such as a dependency's producer or a task's conversation. */
	open(sessionId: string): void;
}

const drawer = id("drawer");
const body = id("drawer-body");
const note = id("drawer-note");
const toggle = id("drawer-toggle");

/** Details and work reread at most this often while the conversation changes. */
const REREAD_MS = 3000;

const state = {
	host: undefined as (DrawerHost & { label(): string }) | undefined,
	tab: "details" as DrawerTab,
	details: undefined as AppDetails | undefined,
	tasks: undefined as AppTasks | undefined,
	reading: undefined as { title: string; reading?: AppReading; error?: string } | undefined,
	lastRead: 0,
	timer: undefined as ReturnType<typeof setTimeout> | undefined,
	/** Bumped on each agent change, so a late answer for another agent is dropped. */
	epoch: 0,
	views: [] as AppView[],
	viewsNote: "",
	/** The mounted view: its abort and its own cleanup. */
	mounted: undefined as { token: string; controller: AbortController; cleanup?: () => void } | undefined,
};

export function setDrawerHost(host: DrawerHost & { label(): string }): void {
	state.host = host;
}

/** Open the drawer on `tab`. Reading never starts a host. */
export function openDrawer(tab: DrawerTab = state.tab): void {
	drawer.hidden = false;
	toggle.setAttribute("aria-expanded", "true");
	document.body.dataset.drawer = "open";
	showTab(tab);
}

/** Close the drawer; answers whether it was open, so Escape stops here. */
export function closeDrawer(): boolean {
	if (drawer.hidden) return false;
	drawer.hidden = true;
	toggle.setAttribute("aria-expanded", "false");
	delete document.body.dataset.drawer;
	stopTasks();
	unmount();
	return true;
}

/** Escape leaves a reading first, then closes the drawer. */
export function escapeDrawer(): boolean {
	if (!drawer.hidden && state.reading) {
		state.reading = undefined;
		render();
		return true;
	}
	return closeDrawer();
}

/** Another agent opened: forget what the drawer read and read again if it is open. */
export function agentChanged(): void {
	state.epoch++;
	state.details = undefined;
	state.tasks = undefined;
	state.reading = undefined;
	stopTasks();
	unmount();
	state.views = [];
	state.viewsNote = "";
	renderTabs();
	id("work-count").textContent = "";
	if (!drawer.hidden) showTab(state.tab);
}

/** The conversation changed: details and work reread at a bounded rate while they show. */
export function conversationChanged(): void {
	if (drawer.hidden || state.tab === "tasks" || state.reading) return;
	if (state.timer) return;
	const wait = Math.max(0, state.lastRead + REREAD_MS - Date.now());
	state.timer = setTimeout(() => {
		state.timer = undefined;
		void readDetails();
	}, wait);
}

export function showTab(tab: DrawerTab): void {
	state.tab = tab;
	state.reading = undefined;
	note.textContent = "";
	unmount();
	if (!state.views.length && !state.viewsNote) void readViews();
	renderTabs();
	if (tab.startsWith("view:")) {
		stopTasks();
		void mount(tab.slice("view:".length));
		return;
	}
	if (tab === "tasks") void readTasks();
	else {
		stopTasks();
		if (!state.details) void readDetails();
	}
	render();
}

async function readDetails(): Promise<void> {
	const sessionId = state.host?.selected();
	if (!sessionId) return;
	const epoch = state.epoch;
	state.lastRead = Date.now();
	if (!state.details) note.textContent = "Reading…";
	try {
		const details = (await call("details", { sessionId })) as AppDetails;
		if (epoch !== state.epoch) return;
		state.details = details;
		note.textContent = "";
		const open = details.work.filter((item) => item.open).length;
		id("work-count").textContent = open ? String(open) : "";
	} catch (error) {
		if (epoch === state.epoch) note.textContent = `The agent's status could not be read: ${message(error)}`;
	}
	render();
}

async function readTasks(): Promise<void> {
	const sessionId = state.host?.selected();
	if (!sessionId) return;
	const epoch = state.epoch;
	try {
		const tasks = (await call("task-graph", { sessionId })) as AppTasks;
		if (epoch === state.epoch && state.tab === "tasks") setTasks(tasks);
	} catch (error) {
		if (epoch === state.epoch) note.textContent = `The task graph could not be read: ${message(error)}`;
	}
}

let tasksAttached = false;
function stopTasks(): void {
	if (!tasksAttached) return;
	tasksAttached = false;
	void call("task-graph-stop").catch(() => {});
}

/** A live task graph from the backend, for the agent the drawer shows. */
export function setTasks(tasks: AppTasks): void {
	if (tasks.sessionId !== state.host?.selected() || drawer.hidden || state.tab !== "tasks") return;
	tasksAttached = true;
	state.tasks = tasks;
	render();
}

function time(at: number): string {
	return new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function render(): void {
	if (drawer.hidden || state.tab.startsWith("view:")) return;
	if (state.reading) renderReading();
	else if (state.tab === "details") renderDetails();
	else if (state.tab === "work") renderWork();
	else renderTasks();
}

function renderDetails(): void {
	const details = state.details;
	if (!details) {
		body.replaceChildren();
		return;
	}
	const list = el("dl", undefined, "facts");
	for (const [label, value] of details.facts) list.append(el("dt", label), el("dd", value));
	body.replaceChildren(list);
}

function badge(text: string, tone: string): HTMLSpanElement {
	const node = el("span", text, "badge");
	node.dataset.tone = tone;
	return node;
}

function linkButton(text: string, run: () => void): HTMLButtonElement {
	const button = el("button", text, "link");
	button.type = "button";
	button.addEventListener("click", run);
	return button;
}

function workNode(item: AppWorkItem): HTMLLIElement {
	const node = el("li", undefined, "work");
	const head = el("div", undefined, "work-head");
	head.append(badge(item.state, item.tone));
	if (item.arrived) head.append(el("span", item.arrived, "work-meta"));
	head.append(el("span", time(item.report?.at ?? item.updatedAt), "work-meta"));
	node.append(head, el("p", item.note, "work-note"), el("p", item.meaning, "work-meaning"));
	const facts = el("dl", undefined, "facts small");
	for (const [label, value] of [
		["Request", item.requestId],
		["Requester", `${item.requester} (${item.origin})`],
		["Reply recipient", item.replyTo],
		["Declared", time(item.declaredAt)],
	] as const)
		facts.append(el("dt", label), el("dd", value));
	node.append(facts);
	if (item.dependencies.length) {
		const list = el("ul", undefined, "deps");
		for (const dependency of item.dependencies) {
			const row = el("li", undefined, "dep");
			row.append(
				badge(dependency.label, dependency.tone),
				el("span", `${dependency.sessionId} #${dependency.submissionId}`, "dep-id"),
			);
			row.title = dependency.meaning;
			row.append(
				linkButton(
					"Read result",
					() => void read(`Result of ${dependency.sessionId} #${dependency.submissionId}`, dependency.read),
				),
				linkButton("Open agent", () => state.host?.open(dependency.sessionId)),
			);
			list.append(row);
		}
		node.append(el("h3", "Dependencies"), list);
	} else if (item.open)
		node.append(el("p", "No dependency: no result wakes this work. The agent completes it itself.", "work-meaning"));
	if (item.report) {
		const report = item.report;
		node.append(
			el("h3", "Final report"),
			el("p", report.delivery, "work-meaning"),
			linkButton("Read the final report", () => void read(`Final report ${report.requestId}`, report.read)),
		);
	}
	return node;
}

function renderWork(): void {
	const details = state.details;
	if (!details) {
		body.replaceChildren();
		return;
	}
	const nodes: HTMLElement[] = [];
	if (!details.work.length) nodes.push(el("p", "No declared work is open or retained for this agent.", "drawer-empty"));
	else {
		const list = el("ol", undefined, "work-list");
		list.append(...details.work.map(workNode));
		nodes.push(list);
	}
	if (details.unreadable)
		nodes.push(el("p", `${details.unreadable} work items have a shape this app cannot read.`, "drawer-empty"));
	body.replaceChildren(...nodes);
}

function taskNode(task: AppTasks["tasks"][number]): HTMLLIElement {
	const row = el("li", undefined, "task");
	row.style.setProperty("--depth", String(task.depth));
	const head = el("div", undefined, "task-head");
	head.append(
		el("b", `#${task.id}`),
		el("span", task.kind, "task-kind"),
		badge(task.state, task.abortRequested ? "warn" : "muted"),
	);
	if (task.background) head.append(el("span", "background", "task-kind"));
	if (task.abortRequested) head.append(el("span", "abort requested", "task-kind warn"));
	row.append(head);
	for (const owned of task.conversations) {
		const identity = owned.identity;
		row.append(
			identity ? linkButton(owned.label, () => state.host?.open(identity)) : el("span", owned.label, "task-kind"),
		);
	}
	return row;
}

function renderTasks(): void {
	const tasks = state.tasks;
	note.textContent = tasks ? `Task graph · ${tasks.coverage}` : "Reading the live task graph…";
	if (!tasks) {
		body.replaceChildren();
		return;
	}
	if (!tasks.tasks.length) {
		body.replaceChildren(el("p", tasks.empty ?? "", "drawer-empty"));
		return;
	}
	const list = el("ol", undefined, "task-list");
	list.append(...tasks.tasks.map(taskNode));
	body.replaceChildren(list);
}

/** The tab row: the drawer's own tabs, then one per extension view of the agent. */
function renderTabs(): void {
	for (const name of ["details", "work", "tasks"] as const)
		id(`tab-${name}`).setAttribute("aria-selected", String(name === state.tab));
	const row = id("drawer-tabs");
	for (const old of row.querySelectorAll("[data-view]")) old.remove();
	const end = row.querySelector(".rail-end");
	for (const view of state.views) {
		const tab = el("button", view.title);
		tab.type = "button";
		tab.setAttribute("role", "tab");
		tab.dataset.view = view.token;
		tab.title = `The ${view.contribution} extension's view of this agent`;
		tab.setAttribute("aria-selected", String(state.tab === `view:${view.token}`));
		tab.addEventListener("click", () => showTab(`view:${view.token}`));
		row.insertBefore(tab, end);
	}
	revealSelectedTab();
}

/** Keep the selected tab in view, also after the window or its text size changes. */
function revealSelectedTab(): void {
	id("drawer-tabs")
		.querySelector<HTMLElement>("[aria-selected=true]")
		?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** The views the agent's running host advertises; reading them never starts the host. */
async function readViews(): Promise<void> {
	const sessionId = state.host?.selected();
	if (!sessionId) return;
	const epoch = state.epoch;
	try {
		const answer = (await call("views", { sessionId })) as { views: AppView[]; note?: string };
		if (epoch !== state.epoch) return;
		state.views = answer.views;
		state.viewsNote = answer.note ?? (answer.views.length ? "" : "none");
	} catch (error) {
		if (epoch === state.epoch) state.viewsNote = message(error);
	}
	renderTabs();
}

function unmount(): void {
	const mounted = state.mounted;
	state.mounted = undefined;
	if (!mounted) return;
	mounted.controller.abort();
	try {
		mounted.cleanup?.();
	} catch {
		// A view's cleanup fault costs only that view.
	}
}

/** Load one view's module from its owner and mount it in the drawer; its fault costs only its tab. */
async function mount(token: string): Promise<void> {
	const view = state.views.find((candidate) => candidate.token === token);
	const sessionId = state.host?.selected();
	if (!view || !sessionId) return;
	const controller = new AbortController();
	state.mounted = { token, controller };
	const root = el("div", undefined, "agent-view");
	root.dataset.contribution = view.contribution;
	body.replaceChildren(root);
	note.textContent = `Loading the ${view.title} view…`;
	try {
		const loaded = (await import(view.url)) as { agentView?: () => AgentViewModule };
		if (controller.signal.aborted) return;
		const module = loaded.agentView?.();
		if (module?.version !== 1 || typeof module.mount !== "function")
			throw new Error(`The ${view.contribution} extension's view has another shape.`);
		note.textContent = "";
		const host: AgentViewHost = {
			target: { id: sessionId, label: state.host?.label() ?? sessionId },
			signal: controller.signal,
			request: async (data, signal) => {
				const live = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
				live.throwIfAborted();
				const answer = (await call("view-request", { token, data })) as { text: string; data?: JsonValue };
				live.throwIfAborted();
				return answer;
			},
			openPane: async (argv) => {
				controller.signal.throwIfAborted();
				return (await call("view-pane", { token, argv: [...argv] })) as { opened: boolean; text: string };
			},
			notify: (text, kind = "info") => {
				if (controller.signal.aborted) return;
				note.textContent = text;
				note.dataset.kind = kind;
			},
		};
		const cleanup = module.mount(root, host);
		if (state.mounted?.controller === controller && typeof cleanup === "function") state.mounted.cleanup = cleanup;
	} catch (error) {
		if (controller.signal.aborted) return;
		note.textContent = "";
		body.replaceChildren(el("p", `The ${view.title} view could not open: ${message(error)}`, "drawer-empty error"));
	}
}

/** Read one answer or final report into the drawer, following its continuations. */
async function read(title: string, request: AppResultCall): Promise<void> {
	const epoch = state.epoch;
	state.reading = { title };
	render();
	try {
		const reading = (await call("result", { call: request })) as AppReading;
		if (epoch !== state.epoch || state.reading?.title !== title) return;
		state.reading = { title, reading };
	} catch (error) {
		if (epoch !== state.epoch || state.reading?.title !== title) return;
		state.reading = { title, error: message(error) };
	}
	render();
}

function renderReading(): void {
	const current = state.reading;
	if (!current) return;
	const nodes: HTMLElement[] = [
		linkButton(`← Back to ${state.tab === "work" ? "Work" : "the drawer"}`, () => escapeDrawer()),
		el("h3", current.title),
	];
	const reading = current.reading;
	if (current.error) nodes.push(el("p", current.error, "drawer-empty error"));
	else if (!reading) nodes.push(el("p", "Reading…", "drawer-empty"));
	else {
		for (const line of reading.heading) nodes.push(el("p", line, "work-meaning"));
		if (reading.text) nodes.push(el("pre", reading.text, "reading"));
		if (reading.progress) nodes.push(el("p", reading.progress, "drawer-empty"));
		const more = reading.more;
		if (more) nodes.push(linkButton("Read the rest", () => void read(`${current.title} (continued)`, more)));
		const report = reading.report;
		if (report) nodes.push(linkButton("Read its final report", () => void read("Final report", report)));
	}
	note.textContent = "";
	body.replaceChildren(...nodes);
	body.scrollTop = 0;
}

toggle.addEventListener("click", () => (drawer.hidden ? openDrawer() : closeDrawer()));
new ResizeObserver(() => {
	if (!drawer.hidden) revealSelectedTab();
}).observe(id("drawer-tabs"));
id("drawer-close").addEventListener("click", () => closeDrawer());
for (const tab of ["details", "work", "tasks"] as const) id(`tab-${tab}`).addEventListener("click", () => showTab(tab));

/** The check script's view of the drawer. */
export function drawerState() {
	return {
		open: !drawer.hidden,
		tab: state.tab,
		note: note.textContent,
		text: body.innerText,
		work: state.details?.work.map((item) => item.state) ?? [],
		tasks: state.tasks?.tasks.map((task) => task.id) ?? [],
		views: state.views.map((view) => view.title),
		reading: state.reading?.reading?.text,
	};
}
