import type { AppConversation, AppItem } from "../../../app-conversation.ts";
import type { NewAgentDefaults, NewAgentModel } from "../../../new-agent.ts";

type Reply = { ok: boolean; result?: unknown; error?: string };
type Event = { type: "backend"; json: string } | { type: "disconnected"; reason: string } | { type: "cancel" };
type BackendEvent =
	| { event: "conversation"; conversation: AppConversation }
	| { event: "conversation-error"; sessionId: string; error: string }
	| { event: "protocol-error"; error: string };
type Handler = { postMessage: (value: unknown) => Promise<unknown> };

const host = window as Window & {
	webkit?: { messageHandlers?: { agent?: Handler } };
	agentEvent?: (event: Event) => void;
	__agentCheck?: unknown;
};
const check = new URLSearchParams(location.search).has("check");
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const START = [
	{ value: "message", label: "Message", note: "Your words go to the agent as written." },
	{ value: "task", label: "Task brief", note: "A brief with an objective, a done-when and a report." },
	{ value: "lead", label: "Lead", note: "A brief for an agent that owns the whole result and may delegate." },
	{ value: "review", label: "Review", note: "A brief for an independent review of evidence." },
	{ value: "partner", label: "Partner", note: "A brief for a peer that may challenge the framing." },
	{ value: "handoff", label: "Handoff", note: "A brief that hands over existing work." },
];

function id<T extends HTMLElement>(name: string): T {
	const node = document.getElementById(name);
	if (!node) throw new Error(`Missing page element: ${name}`);
	return node as T;
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (cls) node.className = cls;
	return node;
}
function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function call(op: string, payload: Record<string, unknown> = {}): Promise<unknown> {
	const handler = host.webkit?.messageHandlers?.agent;
	if (!handler) throw new Error("Open this window with /agent new in Pi.");
	const reply = await handler.postMessage({ op, body: JSON.stringify(payload) });
	const parsed = JSON.parse(String(reply)) as Reply;
	if (!parsed.ok) throw new Error(parsed.error ?? "The request failed.");
	return parsed.result;
}

const form = id<HTMLFormElement>("form");
const task = id<HTMLTextAreaElement>("task");
const status = id<HTMLParagraphElement>("status");
const submit = id<HTMLButtonElement>("submit");
const text = (name: string) => id<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(name);
const state = { start: "message", preset: "", model: "", level: "", provider: "", find: "" };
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
		preset: state.preset,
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

function presetLine(model: string, level?: string): string {
	return [model.slice(model.indexOf("/") + 1), level].filter(Boolean).join(" · ");
}

function renderPresets(): void {
	if (!defaults) return;
	const fallback = defaults.presets.find((preset) => preset.name === defaults?.preset);
	options(
		id<HTMLSelectElement>("preset"),
		[
			{
				value: "",
				label: fallback
					? `Default: ${fallback.name} (${presetLine(fallback.model, fallback.thinkingLevel)})`
					: "Default: the workspace's model",
			},
			...defaults.presets.map((preset) => ({
				value: preset.name,
				label: `${preset.name} (${presetLine(preset.model, preset.thinkingLevel)})`,
			})),
		],
		state.preset,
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
		{ value: "", build: (button: HTMLButtonElement) => button.append(el("code", "From the preset")) },
		...models.map((model) => ({
			value: model.identity,
			build: (button: HTMLButtonElement) => {
				button.append(el("code", model.identity));
				if (model.name && model.name !== model.identity) button.append(el("span", model.name));
				if (model.excluded) button.append(el("span", `advice: ${model.excluded}`, "advice"));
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
			{ value: "", build: (button) => (button.textContent = "From preset") },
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

function changed(): void {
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

let watching: string | undefined;
let sending = false;
let lastConversation: AppConversation | undefined;
const transcript = id<HTMLOListElement>("transcript");
const messageBox = id<HTMLTextAreaElement>("message");

/** After a start, the window holds the new agent's conversation. */
function showStarted(
	result: { sessionId?: string; text: string; unconfirmed?: boolean },
	sent: { task: string; name: string },
): void {
	if (!result.sessionId) {
		setStatus(result.text, "success");
		return;
	}
	form.hidden = true;
	submit.hidden = true;
	id("session").hidden = false;
	document.body.dataset.view = "session";
	id("title").textContent = "Agent";
	id("receipt").textContent = result.text;
	id("agent-name").textContent = sent.name.trim() || sent.task.trim().split("\n")[0] || "New agent";
	id("agent-model").textContent = result.sessionId;
	id("agent-state").textContent = "";
	delete id("agent-state").dataset.busy;
	watching = result.sessionId;
	if (result.unconfirmed) messageBox.value = sent.task;
	transcript.replaceChildren(el("li", "Opening the conversation…", "earlier"));
	messageBox.focus();
	void call("watch", { sessionId: result.sessionId }).catch((error) => {
		id("receipt").textContent = `The conversation could not be read: ${message(error)}`;
	});
}

function itemNode(item: AppItem): HTMLLIElement {
	const node = el("li", undefined, `item ${item.role}${item.live ? " live" : ""}${item.error ? " error" : ""}`);
	if (item.role === "tool")
		node.append(el("b", item.name ?? "tool"), document.createTextNode(item.text ? ` ${item.text}` : ""));
	else if (item.role === "result")
		node.textContent = `${item.name ? `${item.name} → ` : ""}${item.text || "(no output)"}`;
	else node.textContent = item.text;
	node.dataset.key = `${item.id}\u0000${node.className}\u0000${node.textContent}`;
	return node;
}

function keyed(node: HTMLLIElement): HTMLLIElement {
	node.dataset.key = `note\u0000${node.textContent}`;
	return node;
}

/** Unchanged items keep their nodes, so a selection survives while the agent writes. */
function reconcile(nodes: HTMLLIElement[]): void {
	const old = new Map<string, Element>();
	for (const child of [...transcript.children]) {
		const key = (child as HTMLElement).dataset.key;
		if (key) old.set(key, child);
	}
	const next = nodes.map((node) => (node.dataset.key && old.get(node.dataset.key)) || node);
	if (next.length === transcript.children.length && next.every((node, index) => transcript.children[index] === node))
		return;
	transcript.replaceChildren(...next);
}

function renderConversation(conversation: AppConversation): void {
	if (ended || conversation.sessionId !== watching) return;
	lastConversation = conversation;
	const atEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
	const nodes: HTMLLIElement[] = conversation.items.map(itemNode);
	if (conversation.earlier) nodes.unshift(keyed(el("li", "Earlier messages are in /agent.", "earlier")));
	if (!conversation.items.length) nodes.push(keyed(el("li", "No messages yet.", "earlier")));
	reconcile(nodes);
	if (atEnd) transcript.scrollTop = transcript.scrollHeight;
	if (conversation.name) id("agent-name").textContent = conversation.name;
	if (conversation.model) id("agent-model").textContent = `${conversation.model} · ${watching}`;
	else if (!id("agent-model").textContent) id("agent-model").textContent = watching ?? "";
	const state = id("agent-state");
	const live = conversation.availability === "live";
	state.dataset.busy = String(conversation.busy === true);
	state.dataset.live = String(live);
	state.textContent = [
		conversation.blocked ?? (conversation.busy ? "Working" : live ? "Idle" : "Not live; sending restarts it"),
		conversation.queued ? `${conversation.queued} queued` : "",
	]
		.filter(Boolean)
		.join(" · ");
	id<HTMLButtonElement>("stop").disabled = conversation.busy !== true || ended;
}

/** The backend ended: the view says so and stops offering actions that need it. */
function showEnded(reason: string): void {
	ended = true;
	defaults = undefined;
	submit.disabled = true;
	const text = `${reason} Close this window and run /agent new again; the agent keeps working.`;
	endedText = text;
	if (form.hidden) {
		id("receipt").textContent = text;
		const state = id("agent-state");
		state.dataset.busy = "false";
		state.dataset.ended = "true";
		state.textContent = "Disconnected";
		id<HTMLButtonElement>("send").disabled = true;
		id<HTMLButtonElement>("stop").disabled = true;
	} else setStatus(text, "error");
}

async function sendMessage(): Promise<void> {
	if (!watching || sending || ended || !messageBox.value.trim()) return;
	sending = true;
	const button = id<HTMLButtonElement>("send");
	button.disabled = true;
	const steer = id<HTMLInputElement>("steer").checked;
	const draft = messageBox.value;
	try {
		const result = (await call("send", {
			sessionId: watching,
			text: draft,
			mode: steer ? "steer" : "followUp",
		})) as { text: string };
		// Text typed while the message was on its way stays in the box.
		if (messageBox.value === draft) messageBox.value = "";
		id("receipt").textContent = result.text;
	} catch (error) {
		id("receipt").textContent = `Not sent; your message stays here. ${message(error)}`;
	} finally {
		sending = false;
		button.disabled = ended;
		messageBox.focus();
	}
}

async function stopWork(): Promise<void> {
	if (!watching) return;
	try {
		const result = (await call("stop", { sessionId: watching })) as { text: string };
		id("receipt").textContent = result.text;
	} catch (error) {
		id("receipt").textContent = message(error);
	}
}

/** Back to an empty form: every field at its default, and the old conversation no longer read. */
function another(): void {
	if (watching && !ended) void call("unwatch").catch(() => undefined);
	form.hidden = false;
	submit.hidden = false;
	id("session").hidden = true;
	delete document.body.dataset.view;
	id("title").textContent = "New agent";
	id("agent-model").textContent = "";
	watching = undefined;
	lastConversation = undefined;
	for (const name of ["name", "handle", "role", "endCondition", "result", "find"]) text(name).value = "";
	text("cwd").value = defaults?.cwd ?? text("cwd").value;
	text("trust").value = "ask";
	id<HTMLInputElement>("steer").checked = false;
	Object.assign(state, { start: "message", preset: "", model: "", level: "", provider: "", find: "" });
	if (defaults) {
		renderStart();
		renderPresets();
		renderProviders();
		renderModels();
		renderLevels();
	}
	task.value = "";
	messageBox.value = "";
	if (ended) setStatus(endedText, "error");
	else setStatus("");
	task.focus();
	changed();
}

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

/** Escape closes at once when nothing is typed; with a task typed, a second Escape closes. */
let lastEscape = 0;
function cancel(): void {
	// The page's Escape key and the window's cancel action can both report one key press.
	if (performance.now() - lastEscape < 150) return;
	lastEscape = performance.now();
	const draft = form.hidden ? messageBox.value.trim() !== "" : formDraft();
	if (!draft || armedClose) {
		void close();
		return;
	}
	armedClose = true;
	if (form.hidden) id("receipt").textContent = "Press Esc again to close. The agent keeps working.";
	else setStatus("Press Esc again to close and discard this form.");
}

host.agentEvent = (event) => {
	if (event.type === "cancel") cancel();
	else if (event.type === "backend") {
		const value = JSON.parse(event.json) as BackendEvent;
		if (value.event === "conversation") renderConversation(value.conversation);
		else if (value.event === "conversation-error" && value.sessionId === watching)
			id("receipt").textContent = `The conversation could not be read: ${value.error}`;
		else if (value.event === "protocol-error") {
			if (form.hidden) id("receipt").textContent = `A request failed: ${value.error}`;
			else setStatus(`A request failed: ${value.error}`, "error");
		}
	} else if (event.type === "disconnected") showEnded(event.reason);
};

async function init(): Promise<void> {
	try {
		const result = (await call("init")) as { defaults: NewAgentDefaults };
		defaults = result.defaults;
		// The folder chip names the folder; its full path is the tooltip and the Directory field.
		id("where").textContent = defaults.cwd.split("/").filter(Boolean).at(-1) ?? defaults.cwd;
		id("where").title = defaults.cwd;
		text("cwd").value = defaults.cwd;
		renderStart();
		renderPresets();
		renderProviders();
		renderModels();
		renderLevels();
		submit.disabled = false;
		await preview();
	} catch (error) {
		setStatus(message(error), "error");
	} finally {
		document.documentElement.dataset.ready = "true";
		if (!check) await call("ready").catch(() => undefined);
		task.focus();
	}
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
id<HTMLSelectElement>("preset").addEventListener("change", (event) => {
	state.preset = (event.target as HTMLSelectElement).value;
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
id("another").addEventListener("click", another);
id("send").addEventListener("click", () => void sendMessage());
id("stop").addEventListener("click", () => void stopWork());
messageBox.addEventListener("input", () => (armedClose = false));
document.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
		event.preventDefault();
		void (form.hidden ? sendMessage() : start());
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
		choose(group: "start" | "presets" | "models" | "levels", value: string) {
			if (group === "start" || group === "presets") {
				const select = id<HTMLSelectElement>(group === "start" ? "start" : "preset");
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
		started: () => !id("session").hidden,
		conversation: () => lastConversation,
		send: async (value: string, steer = false) => {
			messageBox.value = value;
			id<HTMLInputElement>("steer").checked = steer;
			await sendMessage();
			return id("receipt").textContent;
		},
		stop: stopWork,
		runs: () => id("runs").textContent,
		snapshot: (name: string) => call("checkSnapshot", { name }),
	};

void init();
