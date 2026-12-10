/**
 * The clipboard view of one agent in the Agent app (docs/conventions/agent-views.md): the host
 * clipboard history that the agent's host keeps, with archive search, a preview, and Restore. Every
 * request goes through the `clipboard` contribution command with the shapes of view-protocol.ts.
 * Evaluating this module registers nothing and opens no store.
 */

import { type ClipboardViewAnswer, type ClipboardViewRequest, readViewAnswer } from "./view-protocol.ts";
import type { ClipboardEntry } from "./store.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface AgentViewHost {
	readonly target: { readonly id: string; readonly label: string };
	readonly signal: AbortSignal;
	request(data: JsonValue, signal?: AbortSignal): Promise<{ text: string; data?: JsonValue }>;
	notify(text: string, kind?: "info" | "success" | "warning" | "error"): void;
}

/** One row of the list: a recent entry or a search match, keyed by its archive identity. */
export interface ClipboardRow {
	readonly id: string;
	readonly archiveDate?: string;
	readonly title: string;
	readonly meta: string;
}

/** A local, readable time of an ISO timestamp. */
function when(timestamp: string): string {
	const date = new Date(timestamp);
	return Number.isNaN(date.getTime())
		? timestamp
		: date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

const size = (lines: number, chars: number) => `${lines} ${lines === 1 ? "line" : "lines"} · ${chars} chars`;

/** List rows of an answer, newest first as the owner returns them. */
export function clipboardRows(answer: ClipboardViewAnswer): ClipboardRow[] {
	if (answer.op === "recent")
		return answer.entries.map((entry) => ({
			id: entry.id,
			...(entry.archiveDate === undefined ? {} : { archiveDate: entry.archiveDate }),
			title: entry.label ?? entry.preview,
			meta: `${when(entry.timestamp)} · ${size(entry.lines, entry.chars)}`,
		}));
	if (answer.op === "search")
		return answer.page.matches.map((match) => ({
			id: match.id,
			archiveDate: match.date,
			title: match.label ?? match.match.excerpt,
			meta: `${when(match.timestamp)} · ${size(match.lines, match.chars)} · matched ${match.match.field}`,
		}));
	return [];
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const key = (row: { id: string; archiveDate?: string }) => ({
	id: row.id,
	...(row.archiveDate ? { archiveDate: row.archiveDate } : {}),
});

/** The outcome of a restore in the words the view shows. */
export function restoreOutcome(answer: ClipboardViewAnswer): { text: string; kind: "success" | "error" } {
	if (answer.op === "restore" && answer.ok) return { text: "Restored to the host's clipboard.", kind: "success" };
	return { text: answer.op === "restore" && !answer.ok ? answer.error : "Restore failed.", kind: "error" };
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (cls) node.className = cls;
	return node;
}

function mount(root: HTMLElement, host: AgentViewHost): () => void {
	const state = {
		rows: [] as ClipboardRow[],
		selected: undefined as string | undefined,
		more: false,
		cursor: undefined as string | undefined,
	};
	const ask = async (request: ClipboardViewRequest): Promise<ClipboardViewAnswer> =>
		readViewAnswer(request, (await host.request(request as JsonValue)).data);
	const find = element("input");
	find.type = "search";
	find.placeholder = "Search the archive";
	find.setAttribute("aria-label", "Search the clipboard archive");
	const recent = element("button", "Recent");
	recent.type = "button";
	const toolbar = element("div", undefined, "view-toolbar");
	toolbar.append(find, recent);
	const list = element("ol", undefined, "view-list");
	list.setAttribute("role", "listbox");
	const note = element("p", "Reading the clipboard history…", "view-empty");
	const more = element("button", "Search further");
	more.type = "button";
	more.hidden = true;
	const detail = element("div", undefined, "view-detail");
	detail.hidden = true;
	root.append(toolbar, list, note, more, detail);

	const rowKey = (row: ClipboardRow) => `${row.archiveDate ?? ""}/${row.id}`;
	const renderList = () => {
		list.replaceChildren(
			...state.rows.map((row) => {
				const item = element("li", undefined, "view-item");
				item.setAttribute("role", "option");
				item.setAttribute("aria-selected", String(state.selected === rowKey(row)));
				item.append(element("p", row.title), element("p", row.meta, "view-meta"));
				item.addEventListener("click", () => void open(row));
				return item;
			}),
		);
		note.textContent = state.rows.length ? "" : "No entries.";
		more.hidden = !state.more;
	};
	const showEntry = (entry: ClipboardEntry) => {
		const restore = element("button", "Restore to the clipboard", "primary");
		restore.type = "button";
		restore.addEventListener("click", () => {
			restore.disabled = true;
			ask({ op: "restore", ...key(entry) })
				.then((answer) => {
					const outcome = restoreOutcome(answer);
					host.notify(outcome.text, outcome.kind);
				})
				.catch((error) => host.notify(errorText(error), "error"))
				.finally(() => {
					restore.disabled = false;
				});
		});
		const actions = element("div", undefined, "view-actions");
		actions.append(restore);
		detail.replaceChildren(
			element("strong", entry.label ?? "Clipboard entry"),
			element(
				"p",
				`${when(entry.timestamp)} · ${size(entry.lines, entry.chars)}${entry.contentTruncated ? " · shown in part" : ""}`,
				"view-meta",
			),
			element("pre", entry.content, "view-text"),
			actions,
		);
		detail.hidden = false;
	};
	const open = async (row: ClipboardRow) => {
		state.selected = rowKey(row);
		renderList();
		try {
			const answer = await ask({ op: "preview", ...key(row) });
			if (answer.op === "preview" && state.selected === rowKey(row)) showEntry(answer.entry);
		} catch (error) {
			if (!host.signal.aborted) host.notify(errorText(error), "error");
		}
	};
	const show = (answer: ClipboardViewAnswer, append: boolean) => {
		const rows = clipboardRows(answer);
		const page = answer.op === "search" ? answer.page : undefined;
		state.rows = append ? [...state.rows, ...rows] : rows;
		state.more = page?.hasMore === true;
		state.cursor = page?.nextCursor ?? undefined;
		renderList();
	};
	const load = (request: ClipboardViewRequest, append = false) => {
		if (!append) note.textContent = "Reading…";
		return ask(request)
			.then((answer) => show(answer, append))
			.catch((error) => {
				if (!host.signal.aborted) note.textContent = errorText(error);
			});
	};
	find.addEventListener("keydown", (event) => {
		if (event.key !== "Enter") return;
		const query = find.value.trim();
		void load(query ? { op: "search", query } : { op: "recent" });
	});
	recent.addEventListener("click", () => {
		find.value = "";
		void load({ op: "recent" });
	});
	more.addEventListener("click", () => {
		const query = find.value.trim();
		if (query && state.cursor) void load({ op: "search", query, cursor: state.cursor }, true);
	});
	void load({ op: "recent" });
	return () => root.replaceChildren();
}

export function agentView() {
	return { version: 1 as const, title: "Clipboard", mount };
}
