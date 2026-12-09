import type { AppCommand, AppControlResult, AppTimer } from "../../../app-controls.ts";
import type { AppItem } from "../../../app-conversation.ts";
import type { NewAgentDefaults, NewAgentModel } from "../../../new-agent.ts";
import type { AgentProfile } from "../../../profile-schema.ts";
import { call, el, id, message } from "./dom.ts";

/** Sheets a route or the More menu opens on the agent's page. */
export type Sheet = "configure" | "profile" | "compact" | "reset" | "command" | "schedule" | "timers" | "release";

/** What the controls read from the agent's page. */
export interface ControlsHost {
	/** The agent the page shows, with its listed model and name. */
	current(): { sessionId: string; title: string; name?: string; model?: string; level?: string } | undefined;
	/** Show an outcome under the message box. */
	notice(text: string): void;
	/** Open another agent, such as a new branch. */
	open(sessionId: string): void;
}

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

const layer = id("sheet-layer");
const sheetNode = id("sheet");
const menu = id("menu");

const state = {
	defaults: undefined as NewAgentDefaults | undefined,
	host: undefined as ControlsHost | undefined,
	/** The agent and sheet open now; late answers for another are dropped. */
	open: undefined as { sessionId: string; name: string } | undefined,
	/** Profile text the operator typed and has not saved, by agent. */
	profileDrafts: new Map<string, { role?: string; expertise?: string; revision?: string }>(),
	busy: false,
	menuFocus: undefined as HTMLElement | undefined,
};

export function setControlsHost(host: ControlsHost, defaults?: NewAgentDefaults): void {
	state.host = host;
	if (defaults) state.defaults = defaults;
}

export function setDefaults(defaults: NewAgentDefaults): void {
	state.defaults = defaults;
}

// ---------------------------------------------------------------- menus

interface MenuEntry {
	readonly label: string;
	readonly hint?: string;
	readonly danger?: boolean;
	run(): void;
}

/** A menu below `anchor`. Escape or a click elsewhere closes it; it never runs anything by itself. */
function openMenu(anchor: HTMLElement, entries: readonly MenuEntry[]): void {
	closeMenu();
	menu.replaceChildren(
		...entries.map((entry) => {
			const button = el("button", undefined, entry.danger ? "menu-item danger" : "menu-item");
			button.type = "button";
			button.setAttribute("role", "menuitem");
			button.append(el("span", entry.label));
			if (entry.hint) button.append(el("span", entry.hint, "menu-hint"));
			button.addEventListener("click", () => {
				closeMenu();
				entry.run();
			});
			return button;
		}),
	);
	const box = anchor.getBoundingClientRect();
	menu.hidden = false;
	const width = menu.offsetWidth;
	menu.style.left = `${Math.max(8, Math.min(box.right - width, innerWidth - width - 8))}px`;
	const below = box.bottom + 4;
	menu.style.top = `${below + menu.offsetHeight > innerHeight - 8 ? Math.max(8, box.top - menu.offsetHeight - 4) : below}px`;
	state.menuFocus = anchor;
	anchor.setAttribute("aria-expanded", "true");
	menu.querySelector<HTMLButtonElement>("button")?.focus();
}

function closeMenu(): boolean {
	if (menu.hidden) return false;
	menu.hidden = true;
	state.menuFocus?.setAttribute("aria-expanded", "false");
	state.menuFocus?.focus();
	state.menuFocus = undefined;
	return true;
}

/** The page's More menu: the agent's settings, then its context and host controls. */
export function openMore(anchor: HTMLElement): void {
	openMenu(anchor, [
		{ label: "Configure…", hint: "name, label, model, reasoning", run: () => openSheet("configure") },
		{ label: "Profile…", hint: "role and expertise", run: () => openSheet("profile") },
		{ label: "Compact…", run: () => openSheet("compact") },
		{ label: "Reset context…", run: () => openSheet("reset") },
		{ label: "Run command…", run: () => openSheet("command") },
		{ label: "Schedule message…", run: () => openSheet("schedule") },
		{ label: "Scheduled messages…", run: () => openSheet("timers") },
		{ label: "Release host…", danger: true, run: () => openSheet("release") },
	]);
}

/** A message's menu: fork from it, or rewind to before one of the operator's messages. */
export function openMessageMenu(anchor: HTMLElement, item: AppItem): void {
	if (!item.entry) return;
	const entry = item.entry;
	openMenu(anchor, [
		{ label: "Fork from here…", hint: "a new idle branch", run: () => branchSheet("fork", entry, item.text) },
		...(item.role === "user"
			? [
					{
						label: "Rewind before this…",
						hint: "a branch that redoes it",
						run: () => branchSheet("rewind", entry, item.text),
					},
				]
			: []),
	]);
}

// ---------------------------------------------------------------- sheet frame

interface Frame {
	readonly body: HTMLElement;
	readonly status: HTMLElement;
	readonly submit: HTMLButtonElement;
	readonly sessionId: string;
	/** True while this sheet is still the one open for its agent. */
	live(): boolean;
}

/** Open an empty sheet titled for the current agent; Cancel and Escape close it and send nothing. */
function frame(title: string, action: string, intro: string, danger = false): Frame | undefined {
	const current = state.host?.current();
	if (!current) return undefined;
	closeMenu();
	const opened = { sessionId: current.sessionId, name: title };
	state.open = opened;
	state.busy = false;
	const head = el("header", undefined, "sheet-head");
	head.append(el("h2", title), el("span", current.title, "sheet-target"));
	const body = el("div", undefined, "sheet-body");
	if (intro) body.append(el("p", intro, "sheet-intro"));
	const status = el("p", "", "sheet-status");
	status.setAttribute("role", "status");
	const cancel = el("button", "Cancel");
	cancel.type = "button";
	cancel.addEventListener("click", () => closeSheet());
	const submit = el("button", action, danger ? "primary danger" : "primary");
	submit.type = "submit";
	const foot = el("footer", undefined, "sheet-foot");
	foot.append(status, cancel, submit);
	const form = el("form");
	form.noValidate = true;
	form.append(head, body, foot);
	sheetNode.replaceChildren(form);
	layer.hidden = false;
	document.body.dataset.sheet = title;
	return {
		body,
		status,
		submit,
		sessionId: current.sessionId,
		live: () => state.open === opened && !layer.hidden,
	};
}

/** Close the open sheet. Answers whether one was open, so Escape stops here. */
export function closeSheet(): boolean {
	if (layer.hidden) return false;
	layer.hidden = true;
	state.open = undefined;
	sheetNode.replaceChildren();
	delete document.body.dataset.sheet;
	return true;
}

/** Escape closes a menu, then a sheet; it never stops work. */
export function escapeControls(): boolean {
	return closeMenu() || closeSheet();
}

function field(label: string, control: HTMLElement, note?: string): HTMLLabelElement {
	const node = el("label", undefined, "field");
	node.append(el("span", label, "label"), control);
	if (note) node.append(el("span", note, "note"));
	return node;
}

function area(value = "", rows = 4, placeholder = ""): HTMLTextAreaElement {
	const node = el("textarea");
	node.rows = rows;
	node.value = value;
	node.placeholder = placeholder;
	return node;
}

function input(value = "", placeholder = ""): HTMLInputElement {
	const node = el("input");
	node.type = "text";
	node.value = value;
	node.placeholder = placeholder;
	node.spellcheck = false;
	return node;
}

function select(options: ReadonlyArray<{ value: string; label: string }>, value = ""): HTMLSelectElement {
	const node = el("select");
	for (const option of options) {
		const item = el("option", option.label);
		item.value = option.value;
		node.append(item);
	}
	node.value = value;
	return node;
}

/**
 * Run one submit: the button waits, a refusal keeps every field and shows the reason, and an
 * answer for a sheet that closed or moved to another agent is dropped.
 */
function submitting(sheet: Frame, run: () => Promise<boolean | undefined>): void {
	sheet.submit.closest("form")?.addEventListener("submit", (event) => {
		event.preventDefault();
		if (state.busy) return;
		state.busy = true;
		sheet.submit.disabled = true;
		sheet.status.className = "sheet-status";
		sheet.status.textContent = "Working…";
		void run()
			.then((keep) => {
				if (!sheet.live()) return;
				if (!keep) closeSheet();
			})
			.catch((error) => {
				if (!sheet.live()) return;
				sheet.status.className = "sheet-status error";
				sheet.status.textContent = message(error);
			})
			.finally(() => {
				state.busy = false;
				if (sheet.live()) {
					sheet.submit.disabled = false;
					if (sheet.status.textContent === "Working…") sheet.status.textContent = "";
				}
			});
	});
}

async function control(sheet: Frame, action: string, values: Record<string, unknown>): Promise<AppControlResult> {
	const result = (await call("control", { sessionId: sheet.sessionId, action, input: values })) as AppControlResult;
	// A new branch opens first, so the outcome shows on its page.
	if (result.sessionId && result.sessionId !== sheet.sessionId) state.host?.open(result.sessionId);
	// A command's output shows in its sheet, not under the message box.
	if (result.kind !== "read") state.host?.notice(result.text);
	return result;
}

// ---------------------------------------------------------------- sheets

export function openSheet(name: Sheet): void {
	if (name === "configure") configureSheet();
	else if (name === "profile") profileSheet();
	else if (name === "compact" || name === "reset") contextSheet(name === "reset");
	else if (name === "command") commandSheet();
	else if (name === "schedule") scheduleSheet();
	else if (name === "timers") timersSheet();
	else releaseSheet();
}

const modelLabel = (model: NewAgentModel) =>
	`${model.identity}${model.name && model.name !== model.identity ? ` · ${model.name}` : ""}${model.excluded ? " · excluded" : ""}`;

/** Name, label, model and reasoning of an idle agent; only changed fields are sent. */
function configureSheet(): void {
	const current = state.host?.current();
	const sheet = frame(
		"Configure",
		"Apply",
		"Changes apply together to an idle agent. Pi clamps reasoning to the model. If the agent is working, nothing changes and your fields stay.",
	);
	if (!sheet || !current) return;
	const defaults = state.defaults;
	const models = [...(defaults?.models ?? [])].sort((a, b) => a.identity.localeCompare(b.identity));
	const name = input(current.name ?? "", "blank clears the name");
	const label = select([
		{ value: "", label: "Keep the current model" },
		...(defaults?.labels ?? []).map((entry) => ({
			value: entry.name,
			label: `${entry.name} (${entry.model.slice(entry.model.indexOf("/") + 1)}${entry.thinkingLevel ? ` · ${entry.thinkingLevel}` : ""})`,
		})),
	]);
	label.id = "configure-label";
	const model = select([
		{ value: "", label: current.model ? `Current: ${current.model}` : "Keep the current model" },
		...models.map((entry) => ({ value: entry.identity, label: modelLabel(entry) })),
	]);
	model.id = "configure-model";
	const level = select([
		{ value: "", label: current.level ? `Current: ${current.level}` : "Keep the current reasoning" },
		...LEVELS.map((value) => ({ value, label: value })),
	]);
	level.id = "configure-level";
	const guidance = el("p", "", "note guidance");
	guidance.id = "configure-note";
	const runs = el("p", "", "runs");
	runs.id = "configure-runs";
	const effective = () => {
		const chosen = defaults?.labels.find((entry) => entry.name === label.value);
		const identity = model.value || chosen?.model || current.model || "";
		const reasoning = level.value || (model.value ? "" : chosen?.thinkingLevel) || current.level || "";
		return { identity, reasoning, entry: models.find((entry) => entry.identity === identity), chosen };
	};
	const update = () => {
		const { identity, reasoning, entry } = effective();
		const notes = [
			entry?.excluded ? `Excluded: ${entry.excluded}. It runs on your choice.` : "",
			entry?.notes ?? "",
			entry?.providerNotes ?? "",
		]
			.filter(Boolean)
			.join(" ");
		guidance.textContent = notes;
		guidance.classList.toggle("warn", Boolean(entry?.excluded));
		runs.replaceChildren(
			el("span", "Runs as "),
			el("code", [identity || "the current model", reasoning].filter(Boolean).join(" · ")),
		);
	};
	// A label names its own model, so a label and an explicit model never apply together.
	label.addEventListener("change", () => {
		if (label.value) model.value = "";
		update();
	});
	model.addEventListener("change", () => {
		if (model.value) label.value = "";
		update();
	});
	level.addEventListener("change", update);
	update();
	sheet.body.append(
		field("Name", name),
		field("Label", label, "A label sets the model and reasoning together; choosing a model clears it."),
		field("Model", model),
		field("Reasoning", level),
		guidance,
		runs,
	);
	submitting(sheet, async () => {
		const values: Record<string, unknown> = {};
		if (name.value !== (current.name ?? "")) values.name = name.value;
		if (label.value) values.label = label.value;
		if (model.value) values.model = model.value;
		if (level.value) values.thinkingLevel = level.value;
		if (!Object.keys(values).length) throw new Error("Nothing changed; edit a field or Cancel.");
		if ((label.value || model.value) && effective().entry?.excluded) values.override = true;
		await control(sheet, "configure", values);
		return false;
	});
	name.focus();
}

/** Identity facts and the editable role and expertise, saved against the revision read. */
function profileSheet(): void {
	const sheet = frame("Profile", "Save", "Saved expertise is evidence for the agent, not a fresh instruction.");
	if (!sheet) return;
	sheet.submit.disabled = true;
	sheet.status.textContent = "Reading the profile…";
	void (call("profile", { sessionId: sheet.sessionId }) as Promise<AgentProfile>)
		.then((profile) => {
			if (!sheet.live()) return;
			sheet.status.textContent = "";
			sheet.submit.disabled = false;
			showProfile(sheet, profile);
		})
		.catch((error) => {
			if (!sheet.live()) return;
			sheet.status.className = "sheet-status error";
			sheet.status.textContent = `The profile could not be read: ${message(error)}`;
		});
}

function showProfile(sheet: Frame, profile: AgentProfile): void {
	const draft = state.profileDrafts.get(sheet.sessionId) ?? {};
	let revision = draft.revision ?? profile.revision;
	let saved = { role: profile.role, expertise: profile.expertise };
	const facts = el("dl", undefined, "facts");
	const fact = (term: string, value: string | null | undefined) => {
		if (!value) return;
		facts.append(el("dt", term), el("dd", value));
	};
	fact("Handle", profile.handle ? `@${profile.handle}` : undefined);
	fact("Name", profile.name);
	fact("Model", profile.model ? `${profile.model.provider}/${profile.model.modelId}` : undefined);
	fact("Reasoning", profile.thinkingLevel);
	fact("Directory", profile.cwd);
	fact("Creator", profile.creator ? `${profile.creator} (provenance, not a reply route)` : undefined);
	fact("Host", profile.live ? "running" : "not running");
	fact("Open requests", profile.requests.length ? String(profile.requests.length) : undefined);
	const role = area(draft.role ?? profile.role, 3, "What the agent is for");
	role.id = "profile-role";
	const expertise = area(draft.expertise ?? profile.expertise, 8, "What the agent has learned, with sources");
	expertise.id = "profile-expertise";
	const keep = () =>
		state.profileDrafts.set(sheet.sessionId, {
			...(role.value !== saved.role ? { role: role.value } : {}),
			...(expertise.value !== saved.expertise ? { expertise: expertise.value } : {}),
			revision,
		});
	role.addEventListener("input", keep);
	expertise.addEventListener("input", keep);
	sheet.body.append(facts, field("Role", role), field("Expertise", expertise));
	if (draft.revision && draft.revision !== profile.revision)
		sheet.status.textContent = "The profile changed since you wrote this draft. Save replaces the saved text.";
	submitting(sheet, async () => {
		const values: Record<string, unknown> = { expectedRevision: revision };
		if (role.value !== saved.role) values.role = role.value;
		if (expertise.value !== saved.expertise) values.expertise = expertise.value;
		const answer = (await call("profile-save", { sessionId: sheet.sessionId, input: values })) as {
			outcome: "applied" | "conflict";
			profile: AgentProfile;
		};
		if (answer.outcome === "conflict") {
			revision = answer.profile.revision;
			saved = { role: answer.profile.role, expertise: answer.profile.expertise };
			keep();
			throw new Error("Someone saved the profile after you opened it. Your text stays; Save again to replace theirs.");
		}
		state.profileDrafts.delete(sheet.sessionId);
		state.host?.notice("Saved the profile.");
		return false;
	});
}

function contextSheet(reset: boolean): void {
	const sheet = reset
		? frame(
				"Reset context",
				"Reset context",
				"A new context starts at the next boundary. History, files, settings and timers stay. No new turn starts.",
				true,
			)
		: frame(
				"Compact",
				"Compact",
				"Compaction summarises the context at the next boundary. Active work and queued input continue.",
			);
	if (!sheet) return;
	const text = area("", 4, "Optional");
	text.id = "context-text";
	sheet.body.append(field(reset ? "Handoff" : "Instructions", text));
	submitting(sheet, async () => {
		const value = text.value.trim();
		await control(sheet, reset ? "reset" : "compact", value ? { [reset ? "handoff" : "instructions"]: value } : {});
		return false;
	});
	text.focus();
}

/** A native command of the agent's host. A host that is not running lists none; the name is typed. */
function commandSheet(): void {
	const sheet = frame("Run command", "Run", "The command runs with this agent's authority.");
	if (!sheet) return;
	const slot = el("div");
	const args = input("", "optional");
	args.id = "command-args";
	const output = el("pre", "", "sheet-output");
	output.hidden = true;
	sheet.body.append(slot, field("Arguments", args), output);
	let name: HTMLInputElement | HTMLSelectElement = input("", "command name");
	name.id = "command-name";
	slot.append(field("Command", name, "Reading the host's commands…"));
	void (call("commands", { sessionId: sheet.sessionId }) as Promise<{ commands: AppCommand[] | null }>)
		.then(({ commands }) => {
			if (!sheet.live()) return;
			if (!commands) {
				slot.replaceChildren(
					field("Command", name, "The host is not running, so it lists no commands. Type the name."),
				);
				return;
			}
			const typed = name.value;
			name = select(
				commands.map((command) => ({
					value: command.name,
					label: command.description ? `${command.name} · ${command.description}` : command.name,
				})),
				typed,
			);
			name.id = "command-name";
			slot.replaceChildren(field("Command", name));
		})
		.catch(() => {
			if (sheet.live())
				slot.replaceChildren(field("Command", name, "The host's commands could not be read. Type the name."));
		});
	submitting(sheet, async () => {
		const result = await control(sheet, "command", { name: name.value.trim(), args: args.value });
		output.textContent = result.text;
		output.hidden = false;
		sheet.submit.textContent = "Run again";
		return true;
	});
	name.focus();
}

function localInput(at: number): string {
	const date = new Date(at);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function scheduleSheet(): void {
	const sheet = frame(
		"Schedule message",
		"Schedule",
		"The message reaches the agent at the time you choose, while its host runs then.",
	);
	if (!sheet) return;
	const text = area("", 4, "The message");
	text.id = "schedule-message";
	const when = el("input");
	when.type = "datetime-local";
	when.id = "schedule-at";
	when.value = localInput(Date.now() + 30 * 60_000);
	const mode = select(
		[
			{ value: "followUp", label: "New work, read when current work allows" },
			{ value: "steer", label: "Correction, read at the next step" },
		],
		"followUp",
	);
	mode.id = "schedule-mode";
	sheet.body.append(field("Message", text), field("Deliver at", when), field("If busy", mode));
	submitting(sheet, async () => {
		if (!text.value.trim()) throw new Error("Write the message first.");
		const at = new Date(when.value);
		if (!when.value || Number.isNaN(at.getTime())) throw new Error("Choose a date and time.");
		if (at.getTime() <= Date.now()) throw new Error("Choose a time in the future.");
		await control(sheet, "schedule", { message: text.value, deliverAt: at.toISOString(), mode: mode.value });
		return false;
	});
	text.focus();
}

function timersSheet(): void {
	const sheet = frame("Scheduled messages", "Close", "");
	if (!sheet) return;
	sheet.submit.closest("footer")?.querySelector("button:not(.primary)")?.remove();
	const listNode = el("ol", undefined, "timers");
	sheet.body.append(listNode);
	sheet.status.textContent = "Reading scheduled messages…";
	const render = (timers: readonly AppTimer[]) => {
		sheet.status.textContent = timers.length ? "" : "No scheduled messages.";
		listNode.replaceChildren(
			...timers.map((timer) => {
				const row = el("li", undefined, "timer");
				const when = new Date(timer.deadline).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
				const head = el("div", undefined, "timer-head");
				head.append(
					el("strong", when),
					el("span", `${timer.status} · ${timer.mode === "steer" ? "correction" : "follow-up"}`, "timer-state"),
				);
				row.append(head, el("p", timer.preview, "timer-text"));
				if (timer.status === "pending") {
					const cancel = el("button", "Cancel this message", "danger");
					cancel.type = "button";
					cancel.addEventListener("click", () => {
						cancel.disabled = true;
						void control(sheet, "timer-cancel", { timerId: timer.timerId })
							.then(load)
							.catch((error) => {
								cancel.disabled = false;
								if (sheet.live()) sheet.status.textContent = message(error);
							});
					});
					row.append(cancel);
				}
				return row;
			}),
		);
	};
	const load = () =>
		(call("timers", { sessionId: sheet.sessionId }) as Promise<AppTimer[]>)
			.then((timers) => {
				if (sheet.live()) render(timers);
			})
			.catch((error) => {
				if (sheet.live()) sheet.status.textContent = `Scheduled messages could not be read: ${message(error)}`;
			});
	void load();
	submitting(sheet, async () => false);
}

function releaseSheet(): void {
	const sheet = frame(
		"Release host",
		"Release host",
		"Release asks the agent's host to retire once it has nothing left to do. The conversation, its history and its timers stay, and the next message starts the host again.",
		true,
	);
	if (!sheet) return;
	submitting(sheet, async () => {
		await control(sheet, "release", {});
		return false;
	});
	sheet.submit.focus();
}

function branchSheet(kind: "fork" | "rewind", entryId: string, excerpt: string): void {
	const rewind = kind === "rewind";
	const sheet = rewind
		? frame(
				"Rewind",
				"Rewind",
				"A new branch starts before this message and does your correction instead. The source conversation stays; files do not roll back.",
				true,
			)
		: frame("Fork", "Fork", "A new idle branch starts from this message. The source conversation is unchanged.");
	if (!sheet) return;
	const quote = el("blockquote", excerpt.length > 600 ? `${excerpt.slice(0, 599)}…` : excerpt, "sheet-quote");
	sheet.body.append(quote);
	const correction = area("", 4, "What the new branch should do instead");
	correction.id = "rewind-correction";
	if (rewind) sheet.body.append(field("Correction", correction));
	submitting(sheet, async () => {
		if (rewind && !correction.value.trim()) throw new Error("Write the correction first.");
		await control(sheet, kind, rewind ? { entryId, correction: correction.value } : { entryId });
		return false;
	});
	(rewind ? correction : sheet.submit).focus();
}

layer.addEventListener("mousedown", (event) => {
	if (event.target === layer && !state.busy) closeSheet();
});
document.addEventListener("mousedown", (event) => {
	if (!menu.hidden && !menu.contains(event.target as Node)) closeMenu();
});
menu.addEventListener("keydown", (event) => {
	const items = [...menu.querySelectorAll<HTMLButtonElement>("button")];
	const index = items.indexOf(document.activeElement as HTMLButtonElement);
	if (event.key === "ArrowDown" || event.key === "ArrowUp") {
		event.preventDefault();
		items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
	}
});

/** The check script's view of the controls. */
export function controlsState() {
	return {
		sheet: layer.hidden ? undefined : document.body.dataset.sheet,
		status: sheetNode.querySelector(".sheet-status")?.textContent ?? "",
		menu: menu.hidden
			? []
			: [...menu.querySelectorAll(".menu-item > span:first-child")].map((node) => node.textContent),
	};
}
