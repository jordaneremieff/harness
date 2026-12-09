import type { AppRosterView } from "../../../app-roster.ts";
import type { AppConversation } from "../../../app-conversation.ts";
import type { AppRoute } from "../../../app-window.ts";
import type { AppTasks } from "../../../app-work.ts";
import type { NewAgentDefaults, NewAgentModel } from "../../../new-agent.ts";
import * as agents from "./agents.ts";
import * as controls from "./controls.ts";
import * as drawer from "./drawer.ts";
import * as efforts from "./efforts.ts";
import * as threads from "./threads.ts";
import { call, check, el, host, id, message } from "./dom.ts";

type BackendEvent =
	| { event: "agents"; agents: AppRosterView }
	| { event: "conversation"; conversation: AppConversation }
	| { event: "conversation-error"; sessionId: string; error: string }
	| { event: "route"; route: AppRoute }
	| { event: "tasks"; tasks: AppTasks }
	| { event: "protocol-error"; error: string };

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const START = [
	{ value: "message", label: "Message", note: "Your words go to the agent as written." },
	{ value: "task", label: "Task brief", note: "A brief with an objective, a done-when and a report." },
	{ value: "lead", label: "Lead", note: "A brief for an agent that owns the whole result and may delegate." },
	{ value: "review", label: "Review", note: "A brief for an independent review of evidence." },
	{ value: "partner", label: "Partner", note: "A brief for a peer that may challenge the framing." },
	{ value: "handoff", label: "Handoff", note: "A brief that hands over existing work." },
];

const form = id<HTMLFormElement>("form");
const task = id<HTMLTextAreaElement>("task");
const status = id<HTMLParagraphElement>("status");
const submit = id<HTMLButtonElement>("submit");
const text = (name: string) => id<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(name);
const state = { start: "message", label: "", model: "", level: "", provider: "", find: "" };
let defaults: NewAgentDefaults | undefined;
let busy = false;
let ended = false;
/** Why the backend ended, kept for whichever view shows next. */
let endedText = "";
let closing = false;
let armedClose = false;
let previewTimer: ReturnType<typeof setTimeout> | undefined;
let previewGeneration = 0;

function setStatus(value: string, kind: "" | "error" | "success" = ""): void {
	status.textContent = value;
	status.className = `status ${kind}`.trim();
}

function values(): Record<string, string> {
	return {
		task: task.value,
		start: state.start,
		endCondition: state.start === "message" ? "" : text("endCondition").value,
		result: state.start === "message" ? "" : text("result").value,
		label: state.label,
		model: state.model,
		thinkingLevel: state.level,
		name: text("name").value,
		handle: text("handle").value,
		role: text("role").value,
		cwd: text("cwd").value,
		trust: text("trust").value,
	};
}

/** One radio group of buttons; arrows move the choice as in a native radio group. */
function radios(
	container: HTMLElement,
	items: readonly { value: string; build: (button: HTMLButtonElement) => void }[],
	current: string,
	cls: string,
	choose: (value: string) => void,
): void {
	container.replaceChildren();
	const buttons = items.map((item) => {
		const button = el("button", undefined, cls);
		button.type = "button";
		button.setAttribute("role", "radio");
		button.dataset.value = item.value;
		item.build(button);
		const chosen = item.value === current;
		button.setAttribute("aria-checked", String(chosen));
		button.tabIndex = chosen ? 0 : -1;
		button.addEventListener("click", () => {
			const focused = document.activeElement === button;
			choose(item.value);
			// The group renders anew; the chosen button keeps the keyboard focus the old one had.
			if (focused) container.querySelector<HTMLButtonElement>(`[data-value="${CSS.escape(item.value)}"]`)?.focus();
		});
		container.append(button);
		return button;
	});
	if (!buttons.some((button) => button.tabIndex === 0) && buttons[0]) buttons[0].tabIndex = 0;
	container.onkeydown = (event) => {
		const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
		if (!step) return;
		const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
		const next = buttons[(index + step + buttons.length) % buttons.length];
		if (!next) return;
		event.preventDefault();
		choose(next.dataset.value ?? "");
		container.querySelector<HTMLButtonElement>(`[data-value="${CSS.escape(next.dataset.value ?? "")}"]`)?.focus();
	};
}

function options(select: HTMLSelectElement, items: readonly { value: string; label: string }[], current: string): void {
	select.replaceChildren(
		...items.map((item) => {
			const option = el("option", item.label);
			option.value = item.value;
			return option;
		}),
	);
	select.value = current;
}

function renderStart(): void {
	options(id<HTMLSelectElement>("start"), START, state.start);
	id("brief").hidden = state.start === "message";
	id("start-note").textContent =
		state.start === "message" ? "" : (START.find((item) => item.value === state.start)?.note ?? "");
}

function labelLine(model: string, level?: string): string {
	return [model.slice(model.indexOf("/") + 1), level].filter(Boolean).join(" · ");
}

function renderLabels(): void {
	if (!defaults) return;
	options(
		id<HTMLSelectElement>("label"),
		[
			{ value: "", label: defaults.modelRequired ? "None: choose a model" : "None: the workspace's model" },
			...defaults.labels.map((label) => ({
				value: label.name,
				label: `${label.name} (${labelLine(label.model, label.thinkingLevel)})`,
			})),
		],
		state.label,
	);
}

const providerOf = (identity: string) => identity.slice(0, identity.indexOf("/"));

function renderProviders(): void {
	const select = id<HTMLSelectElement>("provider");
	const providers = [...new Set((defaults?.models ?? []).map((model) => providerOf(model.identity)))].sort();
	select.replaceChildren(
		...["", ...providers].map((provider) => {
			const option = el("option", provider || "Any provider");
			option.value = provider;
			return option;
		}),
	);
	select.value = state.provider;
}

function matches(model: NewAgentModel): boolean {
	if (state.provider && providerOf(model.identity) !== state.provider) return false;
	const terms = state.find.toLowerCase().split(/\s+/u).filter(Boolean);
	const haystack = `${model.identity} ${model.name ?? ""}`.toLowerCase();
	return terms.every((term) => haystack.includes(term));
}

function renderModels(): void {
	const container = id("models");
	const models = (defaults?.models ?? []).filter(matches).sort((a, b) => a.identity.localeCompare(b.identity));
	// A choice the list no longer shows is not kept: Start uses only what the operator can see.
	if (state.model && !models.some((model) => model.identity === state.model)) {
		state.model = "";
		renderLevels();
		changed();
	}
	const items = [
		{ value: "", build: (button: HTMLButtonElement) => button.append(el("code", "From the label")) },
		...models.map((model) => ({
			value: model.identity,
			build: (button: HTMLButtonElement) => {
				button.append(el("code", model.identity));
				if (model.name && model.name !== model.identity) button.append(el("span", model.name));
				if (model.excluded) button.append(el("span", `${model.excluded}: starts only on your choice`, "advice"));
				for (const note of guidance(model)) button.append(el("span", note, "guidance"));
			},
		})),
	];
	radios(container, items, state.model, "model", (value) => {
		state.model = value;
		renderModels();
		renderLevels();
		changed();
	});
	if (!models.length) container.append(el("p", "No model matches.", "empty"));
}

function renderLevels(): void {
	const model = defaults?.models?.find((entry) => entry.identity === state.model);
	const levels = model?.levels?.length ? model.levels : LEVELS;
	if (state.level && !levels.includes(state.level)) state.level = "";
	radios(
		id("levels"),
		[
			{ value: "", build: (button) => (button.textContent = "From label") },
			...levels.map((level) => ({ value: level, build: (button: HTMLButtonElement) => (button.textContent = level) })),
		],
		state.level,
		"chip",
		(value) => {
			state.level = value;
			renderLevels();
			changed();
		},
	);
}

/** The machine settings' notes on a model and on its provider. */
function guidance(model: NewAgentModel): string[] {
	return [
		model.notes,
		model.providerNotes ? `${providerOf(model.identity)}: ${model.providerNotes}` : undefined,
	].filter((note): note is string => Boolean(note));
}

/** The guidance of the model the form would start with: the chosen model, else the label's model. */
function renderChoiceNote(): void {
	const label = defaults?.labels.find((entry) => entry.name === state.label);
	const identity = state.model || label?.model;
	const model = defaults?.models?.find((entry) => entry.identity === identity);
	id("choice-note").textContent = model ? guidance(model).join(" · ") : "";
}

function changed(): void {
	renderChoiceNote();
	armedClose = false;
	if (previewTimer) clearTimeout(previewTimer);
	previewTimer = setTimeout(() => void preview(), 120);
}

async function preview(): Promise<void> {
	if (!defaults) return;
	const generation = ++previewGeneration;
	try {
		const result = (await call("preview", { values: values() })) as { runsAs: string; problem?: string };
		if (generation !== previewGeneration) return;
		id("runs").textContent = result.runsAs;
		if (busy || ended) return;
		setStatus(result.problem ?? "", result.problem ? "error" : "");
		revealPlace(result.problem);
	} catch (error) {
		if (generation === previewGeneration && !ended) setStatus(message(error), "error");
	}
}

/** A directory or trust problem opens the section that holds those fields. */
function revealPlace(problem: string | undefined): void {
	if (problem && /^(Directory|Trust|Handle):/u.test(problem)) id<HTMLDetailsElement>("advanced").open = true;
}

async function start(): Promise<void> {
	if (busy || !defaults || closing) return;
	busy = true;
	submit.disabled = true;
	setStatus("Starting the agent…");
	// The page shows what this start carried, even if the fields change while it runs.
	const startedWith = { task: task.value, name: text("name").value };
	try {
		const result = (await call("start", { values: values() })) as {
			sessionId?: string;
			text: string;
			unconfirmed?: boolean;
		};
		showStarted(result, startedWith);
	} catch (error) {
		if (!ended) setStatus(message(error), "error");
		revealPlace(message(error));
	} finally {
		busy = false;
		submit.disabled = !defaults || ended;
	}
}

/** The backend ended: the window says so and stops offering actions that need it. */
function showEnded(reason: string): void {
	ended = true;
	defaults = undefined;
	submit.disabled = true;
	const text = `${reason} Close this window and run /agent again; your agents keep working.`;
	endedText = text;
	const banner = id("ended");
	banner.textContent = text;
	banner.hidden = false;
	agents.ended();
	threads.ended();
	efforts.ended();
	setStatus(text, "error");
}

/** After a start, the window holds the new agent's page, and the form is empty again. */
function showStarted(
	result: { sessionId?: string; text: string; unconfirmed?: boolean },
	sent: { task: string; name: string },
): void {
	if (!result.sessionId) {
		setStatus(result.text, "success");
		return;
	}
	resetForm();
	if (result.unconfirmed) agents.keepDraft(result.sessionId, sent.task);
	route({ view: "agent", sessionId: result.sessionId });
	id("receipt").textContent = result.text;
}

/** Back to an empty form: every field at its default. */
function resetForm(): void {
	for (const name of ["name", "handle", "role", "endCondition", "result", "find"]) text(name).value = "";
	text("cwd").value = defaults?.cwd ?? text("cwd").value;
	text("trust").value = "ask";
	Object.assign(state, { start: "message", label: "", model: "", level: "", provider: "", find: "" });
	if (defaults) {
		renderStart();
		renderLabels();
		renderProviders();
		renderModels();
		renderLevels();
	}
	task.value = "";
	if (ended) setStatus(endedText, "error");
	else setStatus("");
	changed();
}

type Area = "agents" | "threads" | "efforts" | "new";

function showArea(area: Area): void {
	armedClose = false;
	if (area !== "agents") controls.closeSheet();
	const was = document.body.dataset.area;
	document.body.dataset.area = area;
	for (const name of ["agents", "threads", "efforts", "new"] as const)
		id(`nav-${name}`).toggleAttribute("aria-current", area === name);
	if (was === "threads" && area !== "threads") threads.hide();
	if (was === "efforts" && area !== "efforts") efforts.hide();
	if (area === "threads" || area === "efforts") {
		const shown = area === "threads" ? threads : efforts;
		id("create").hidden = true;
		id("session").hidden = true;
		id("empty").hidden = true;
		document.body.dataset.pane = shown.selected() ? "page" : "list";
		shown.show();
		return;
	}
	if (area === "new") {
		id("create").hidden = false;
		id("session").hidden = true;
		id("empty").hidden = true;
		document.body.dataset.pane = "page";
		task.focus();
		return;
	}
	id("create").hidden = true;
	showPage(agents.selected() ? "session" : "empty");
	if (!agents.selected()) document.body.dataset.pane = "list";
}

function showPage(page: "session" | "empty"): void {
	if (document.body.dataset.area !== "agents") return;
	id("session").hidden = page !== "session";
	id("empty").hidden = page !== "empty";
}

/** Where the window goes: from the opening command, a later /agent, or a start. */
function route(next: AppRoute): void {
	if (next.view === "new") showArea("new");
	else if (next.view === "efforts") showArea("efforts");
	else if (next.view === "threads") {
		showArea("threads");
		if (next.threadId) threads.select(next.threadId);
	} else if (next.view === "agent") {
		showArea("agents");
		agents.select(next.sessionId, next.sheet);
	} else showArea("agents");
}

agents.agentHooks.showPage = showPage;
agents.agentHooks.onSelect = () => {
	if (document.body.dataset.area !== "agents") showArea("agents");
};
threads.threadHooks.openAgent = (sessionId) => route({ view: "agent", sessionId });
efforts.effortHooks.openAgent = (sessionId) => route({ view: "agent", sessionId });
efforts.effortHooks.openThread = (threadId) => route({ view: "threads", ...(threadId ? { threadId } : {}) });

/** True when any field of the form differs from its default. */
function formDraft(): boolean {
	const now = values();
	return (
		Object.entries(now).some(
			([key, value]) => key !== "cwd" && key !== "trust" && key !== "start" && value.trim() !== "",
		) ||
		now.start !== "message" ||
		now.trust !== "ask" ||
		(defaults !== undefined && now.cwd !== defaults.cwd)
	);
}

async function close(): Promise<void> {
	if (closing) return;
	closing = true;
	try {
		await call("close");
	} catch {
		closing = false;
	}
}

/** Where an area's short receipts show. */
function receiptOf(area: string | undefined): string {
	return area === "threads" ? "thread-receipt" : area === "efforts" ? "effort-receipt" : "receipt";
}

/** What Escape closes inside an area before it reaches the window: a drawer or the frame, then Find. */
function escapeArea(area: string | undefined): boolean {
	if (area === "agents") return drawer.escapeDrawer() || agents.escapeFind();
	if (area === "threads") return threads.closeFrame() || threads.escapeFind();
	return false;
}

/** Escape clears Find, then closes when nothing is typed; with text typed, a second Escape closes. */
let lastEscape = 0;
function cancel(): void {
	// The page's Escape key and the window's cancel action can both report one key press.
	if (performance.now() - lastEscape < 150) return;
	lastEscape = performance.now();
	if (controls.escapeControls()) return;
	const area = document.body.dataset.area;
	if (escapeArea(area)) return;
	const creating = area === "new";
	const draft = creating ? formDraft() : agents.hasDraft() || threads.hasDraft() || efforts.hasDraft();
	if (!draft || armedClose) {
		void close();
		return;
	}
	armedClose = true;
	if (creating) setStatus("Press Esc again to close and discard this form.");
	else id(receiptOf(area)).textContent = "Press Esc again to close. Your agents keep working.";
}

function backendEvent(value: BackendEvent): void {
	if (value.event === "agents") agents.setRoster(value.agents);
	else if (value.event === "conversation") agents.setConversation(value.conversation);
	else if (value.event === "conversation-error") agents.conversationError(value.sessionId, value.error);
	else if (value.event === "route") route(value.route);
	else if (value.event === "tasks") drawer.setTasks(value.tasks);
	else if (document.body.dataset.area === "new") setStatus(`A request failed: ${value.error}`, "error");
	else id(receiptOf(document.body.dataset.area)).textContent = `A request failed: ${value.error}`;
}

host.agentEvent = (event) => {
	if (event.type === "cancel") cancel();
	else if (event.type === "backend") backendEvent(JSON.parse(event.json) as BackendEvent);
	else if (event.type === "disconnected") showEnded(event.reason);
};

async function init(): Promise<void> {
	let first: AppRoute = { view: "agents" };
	try {
		const result = (await call("init")) as { defaults: NewAgentDefaults; route?: AppRoute; remembered?: string };
		if (result.route?.view !== "agent") agents.setRemembered(result.remembered);
		defaults = result.defaults;
		controls.setDefaults(result.defaults);
		first = result.route ?? first;
		// The folder chip names the folder; its full path is the tooltip and the Directory field.
		id("where").textContent = defaults.cwd.split("/").filter(Boolean).at(-1) ?? defaults.cwd;
		id("where").title = defaults.cwd;
		text("cwd").value = defaults.cwd;
		renderStart();
		renderLabels();
		renderProviders();
		renderModels();
		renderLevels();
		submit.disabled = false;
		void preview();
	} catch (error) {
		setStatus(message(error), "error");
	}
	route(first);
	await agents.loadAgents();
	document.documentElement.dataset.ready = "true";
	if (!check) await call("ready").catch(() => undefined);
}

form.addEventListener("input", (event) => {
	const target = event.target as HTMLElement;
	if (target.id === "find") {
		state.find = (target as HTMLInputElement).value;
		renderModels();
		return;
	}
	changed();
});
id<HTMLSelectElement>("start").addEventListener("change", (event) => {
	state.start = (event.target as HTMLSelectElement).value;
	renderStart();
	changed();
});
id<HTMLSelectElement>("label").addEventListener("change", (event) => {
	state.label = (event.target as HTMLSelectElement).value;
	changed();
});
id<HTMLSelectElement>("provider").addEventListener("change", (event) => {
	state.provider = (event.target as HTMLSelectElement).value;
	renderModels();
	changed();
});
form.addEventListener("change", (event) => {
	if ((event.target as HTMLElement).id === "trust") changed();
});
form.addEventListener("submit", (event) => event.preventDefault());
submit.addEventListener("click", () => void start());
id("close").addEventListener("click", () => void close());
id("nav-agents").addEventListener("click", () => showArea("agents"));
id("nav-threads").addEventListener("click", () => showArea("threads"));
id("nav-efforts").addEventListener("click", () => showArea("efforts"));
id("nav-new").addEventListener("click", () => showArea("new"));
id("message").addEventListener("input", () => (armedClose = false));
/** Window keys: ⌘1 Agents, ⌘2 Threads, ⌘3 Efforts, ⌘N New agent, ⌘F Find, ⌘↩ Start in creation, Escape back or close. */
const commandKeys: Record<string, () => void> = {
	"1": () => showArea("agents"),
	"2": () => showArea("threads"),
	"3": () => showArea("efforts"),
	i: () => {
		if (document.body.dataset.area === "threads") {
			if (threads.selected()) threads.toggleFrame();
			return;
		}
		if (document.body.dataset.area !== "agents" || !agents.selected()) return;
		if (!drawer.closeDrawer()) drawer.openDrawer();
	},
	n: () => showArea("new"),
	f: () => {
		if (document.body.dataset.area === "threads") {
			threads.focusFind();
			return;
		}
		showArea("agents");
		agents.focusFind();
	},
};
document.addEventListener("keydown", (event) => {
	const command = event.metaKey || event.ctrlKey;
	const action = command ? commandKeys[event.key.toLowerCase()] : undefined;
	if (event.key === "Enter" && command && document.body.dataset.area === "new") {
		event.preventDefault();
		void start();
	} else if (action) {
		event.preventDefault();
		action();
	} else if (event.key === "Escape") {
		event.preventDefault();
		cancel();
	}
});

if (check)
	host.__agentCheck = {
		values,
		set(name: string, value: string) {
			const field = text(name);
			field.value = value;
			field.dispatchEvent(new Event("input", { bubbles: true }));
		},
		choose(group: "start" | "labels" | "models" | "levels", value: string) {
			if (group === "start" || group === "labels") {
				const select = id<HTMLSelectElement>(group === "start" ? "start" : "label");
				select.value = value;
				select.dispatchEvent(new Event("change", { bubbles: true }));
				return;
			}
			id<HTMLDetailsElement>("advanced").open = true;
			id(group)
				.querySelector<HTMLButtonElement>(`[data-value="${CSS.escape(value)}"]`)
				?.click();
		},
		find(value: string) {
			const field = text("find");
			field.value = value;
			field.dispatchEvent(new Event("input", { bubbles: true }));
		},
		preview,
		start,
		status: () => ({ text: status.textContent, kind: status.className }),
		runs: () => id("runs").textContent,
		snapshot: (name: string) => call("checkSnapshot", { name }),
		route,
		area: () => document.body.dataset.area,
		agents: agents.state,
		select: agents.select,
		filters: agents.setFilters,
		earlier: agents.earlier,
		thinking: agents.setThinking,
		conversation: () => agents.state().conversation,
		send: async (value: string, steer = false) => {
			id<HTMLTextAreaElement>("message").value = value;
			id(steer ? "mode-steer" : "mode-follow").click();
			return agents.send();
		},
		stop: agents.stop,
		controls: controls.controlsState,
		sheet: (name: controls.Sheet) => controls.openSheet(name),
		more: () => controls.openMore(id("more-controls")),
		messageMenu: (itemId: string) =>
			document.querySelector<HTMLButtonElement>(`[data-item="${CSS.escape(itemId)}"] .item-menu`)?.click(),
		menuChoose: (label: string) =>
			[...document.querySelectorAll<HTMLButtonElement>("#menu .menu-item")]
				.find((node) => node.firstElementChild?.textContent === label)
				?.click(),
		sheetSet: (name: string, value: string) => {
			const node = document.querySelector<HTMLInputElement>(`#sheet #${CSS.escape(name)}`);
			if (!node) throw new Error(`No sheet field ${name}`);
			node.value = value;
			node.dispatchEvent(new Event(node.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
		},
		sheetText: () => document.getElementById("sheet")?.innerText ?? "",
		sheetSubmit: async () => {
			document.querySelector<HTMLFormElement>("#sheet form")?.requestSubmit();
			for (
				let wait = 0;
				wait < 100 && document.querySelector("#sheet .sheet-status")?.textContent === "Working…";
				wait++
			)
				await new Promise((resolve) => setTimeout(resolve, 20));
			return { ...controls.controlsState(), receipt: id("receipt").textContent };
		},
		escape: cancel,
		drawer: (tab?: drawer.DrawerTab) => drawer.openDrawer(tab),
		drawerState: drawer.drawerState,
		drawerClick: (label: string) =>
			[...document.querySelectorAll<HTMLButtonElement>("#drawer-body button")]
				.find((node) => node.textContent === label)
				?.click(),
		back: agents.backToList,
		threads: threads.state,
		thread: (threadId: string) => threads.select(threadId),
		threadDraft: threads.setDraft,
		threadWake: threads.wake,
		threadReply: threads.reply,
		threadPost: threads.post,
		threadEarlier: threads.earlier,
		threadFrame: threads.toggleFrame,
		threadBack: threads.backToList,
		efforts: efforts.state,
		effort: (effortId: string) => efforts.select(effortId),
		effortObserve: efforts.observe,
		effortDraft: efforts.setDraft,
		effortSend: efforts.send,
		effortBack: efforts.backToList,
	};

void init();
