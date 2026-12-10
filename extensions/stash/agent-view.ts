/**
 * The stash view of one agent in the Agent app (docs/conventions/agent-views.md): the handovers the
 * agent's host can read, recent or searched in the archive, with the selected handover's preview and
 * its lifecycle actions. Every request goes through the `stash` command with the shapes of
 * view-protocol.ts. Evaluating this module registers nothing and starts no request.
 */

import { readViewAnswer, type StashViewAnswer, type StashViewRequest } from "./view-protocol.ts";
import type { StashEntry } from "./store.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface AgentViewHost {
	readonly target: { readonly id: string; readonly label: string };
	readonly signal: AbortSignal;
	request(data: JsonValue, signal?: AbortSignal): Promise<{ text: string; data?: JsonValue }>;
	notify(text: string, kind?: "info" | "success" | "warning" | "error"): void;
}

type Effect = "pickup" | "close" | "release" | "reopen" | "rotate";

/** One lifecycle action as its button names it. Pickup and Close take text first. */
export interface StashAction {
	readonly op: Effect;
	readonly label: string;
	readonly danger?: boolean;
	/** The text the action needs: an optional note, or the required outcome. */
	readonly input?: { readonly label: string; readonly required: boolean };
}

/** The actions a handover's state allows; an unknown state allows none. */
export function stashActions(state: StashEntry["meta"]["state"]): StashAction[] {
	if (state === "open")
		return [
			{
				op: "pickup",
				label: "Pick up in this agent",
				input: { label: "Note for the agent (optional)", required: false },
			},
			{ op: "close", label: "Close with an outcome", input: { label: "Outcome", required: true } },
			{ op: "rotate", label: "Move to the trash", danger: true },
		];
	if (state === "active")
		return [
			{ op: "close", label: "Close with an outcome", input: { label: "Outcome", required: true } },
			{ op: "release", label: "Release back to open" },
		];
	if (state === "closed")
		return [
			{ op: "reopen", label: "Reopen" },
			{ op: "rotate", label: "Move to the trash", danger: true },
		];
	return [];
}

/** The request an action sends, with its text when it takes one. */
export function actionRequest(action: StashAction, id: string, text: string): StashViewRequest {
	const value = text.trim();
	if (action.op === "pickup") return { op: "pickup", id, ...(value ? { note: value } : {}) };
	if (action.op === "close") {
		if (!value) throw new Error("Write the outcome first.");
		return { op: "close", id, outcome: value };
	}
	return { op: action.op, id };
}

/** A handover's facts in one line. */
export function stashFacts(entry: StashEntry): string {
	const meta = entry.meta;
	const created = new Date(meta.created);
	const when = Number.isNaN(created.getTime())
		? meta.created
		: created.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
	return [meta.state, when, meta.project, meta.branch, meta.tags.length ? meta.tags.join(", ") : undefined]
		.filter(Boolean)
		.join(" · ");
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (cls) node.className = cls;
	return node;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function mount(root: HTMLElement, host: AgentViewHost): () => void {
	const state = { entries: [] as StashEntry[], selected: undefined as string | undefined, next: null as string | null };
	const ask = async (request: StashViewRequest): Promise<StashViewAnswer> =>
		readViewAnswer(request, (await host.request(request as JsonValue)).data);
	const find = element("input");
	find.type = "search";
	find.placeholder = "Search the archive";
	find.setAttribute("aria-label", "Search the stash archive");
	const recent = element("button", "Recent");
	recent.type = "button";
	const toolbar = element("div", undefined, "view-toolbar");
	toolbar.append(find, recent);
	const list = element("ol", undefined, "view-list");
	list.setAttribute("role", "listbox");
	const note = element("p", "Reading handovers…", "view-empty");
	const more = element("button", "Search further");
	more.type = "button";
	more.hidden = true;
	const detail = element("div", undefined, "view-detail");
	detail.hidden = true;
	root.append(toolbar, list, note, more, detail);

	const renderList = () => {
		list.replaceChildren(
			...state.entries.map((entry) => {
				const item = element("li", undefined, "view-item");
				item.setAttribute("role", "option");
				item.setAttribute("aria-selected", String(entry.meta.id === state.selected));
				item.append(element("p", entry.meta.title), element("p", stashFacts(entry), "view-meta"));
				item.addEventListener("click", () => void open(entry));
				return item;
			}),
		);
		note.textContent = state.entries.length ? "" : "No handovers.";
		more.hidden = state.next === null;
	};
	const actionNode = (entry: StashEntry, action: StashAction) => {
		const box = element("div", undefined, "view-actions");
		const field = action.input ? element("textarea") : undefined;
		if (field && action.input) {
			field.rows = 2;
			field.placeholder = action.input.label;
			field.setAttribute("aria-label", action.input.label);
		}
		const button = element("button", action.label, action.danger ? "danger" : undefined);
		button.type = "button";
		button.addEventListener("click", () => {
			let request: StashViewRequest;
			try {
				request = actionRequest(action, entry.meta.id, field?.value ?? "");
			} catch (error) {
				host.notify(errorText(error), "warning");
				return;
			}
			button.disabled = true;
			ask(request)
				.then((answer) => {
					host.notify("text" in answer ? answer.text : "Done.", "success");
					return load(find.value.trim());
				})
				.catch((error) => host.notify(errorText(error), "error"))
				.finally(() => {
					button.disabled = false;
				});
		});
		if (field) box.append(field);
		box.append(button);
		return box;
	};
	const showEntry = (entry: StashEntry) => {
		const nodes: HTMLElement[] = [element("strong", entry.meta.title), element("p", stashFacts(entry), "view-meta")];
		if (entry.meta.outcome) nodes.push(element("p", `Outcome: ${entry.meta.outcome}`, "view-meta"));
		nodes.push(element("pre", entry.previewError ?? entry.preview ?? "(no body)", "view-text"));
		if (entry.previewTruncated) nodes.push(element("p", "The preview shows the start of the handover.", "view-meta"));
		for (const action of stashActions(entry.meta.state)) nodes.push(actionNode(entry, action));
		detail.replaceChildren(...nodes);
		detail.hidden = false;
	};
	const open = async (entry: StashEntry) => {
		state.selected = entry.meta.id;
		renderList();
		try {
			const answer = await ask({ op: "preview", id: entry.meta.id });
			if (answer.op === "preview" && state.selected === entry.meta.id) showEntry(answer.entry);
		} catch (error) {
			if (!host.signal.aborted) host.notify(errorText(error), "error");
		}
	};
	const show = (answer: StashViewAnswer, more: boolean) => {
		if (answer.op !== "recent" && answer.op !== "archive") return;
		state.entries = more ? [...state.entries, ...answer.view.entries] : answer.view.entries;
		state.next = answer.view.hasMore ? answer.view.nextCursor : null;
		renderList();
		if (answer.view.coverage) host.notify(answer.view.coverage, "info");
	};
	const load = (query: string, cursor?: string) => {
		if (!cursor) note.textContent = "Reading…";
		const request: StashViewRequest = query
			? { op: "archive", query, ...(cursor ? { cursor } : {}) }
			: { op: "recent" };
		return ask(request)
			.then((answer) => show(answer, cursor !== undefined))
			.catch((error) => {
				if (!host.signal.aborted) note.textContent = errorText(error);
			});
	};
	find.addEventListener("keydown", (event) => {
		if (event.key === "Enter") void load(find.value.trim());
	});
	recent.addEventListener("click", () => {
		find.value = "";
		void load("");
	});
	more.addEventListener("click", () => {
		if (state.next) void load(find.value.trim(), state.next);
	});
	void load("");
	return () => root.replaceChildren();
}

export function agentView() {
	return { version: 1 as const, title: "Stash", mount };
}
