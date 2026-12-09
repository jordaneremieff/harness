/**
 * The read-only Pillars view of one agent in the Agent app (docs/conventions/agent-views.md): the
 * corpus inventory the agent's host reads, filtered by a search, and the exact source of the
 * selected entry, page by page. Every request goes through the `pillars` command with the shapes of
 * view-protocol.ts. It runs no judgment and changes no corpus. Evaluating this module registers
 * nothing and starts no request.
 */

import { type PillarsViewRequest, readViewAnswer } from "./view-protocol.ts";
import type { AccessError, AccessPage } from "./access.ts";
import type { BrowserEntry } from "./inventory.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface AgentViewHost {
	readonly target: { readonly id: string; readonly label: string };
	readonly signal: AbortSignal;
	request(data: JsonValue, signal?: AbortSignal): Promise<{ text: string; data?: JsonValue }>;
	notify(text: string, kind?: "info" | "success" | "warning" | "error"): void;
}

/** Entries whose title, resource, type or index statement holds every search word. */
export function matchingEntries(entries: readonly BrowserEntry[], query: string): BrowserEntry[] {
	const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
	return entries.filter((entry) => {
		const text = `${entry.title} ${entry.resource} ${entry.type} ${entry.index}`.toLowerCase();
		return words.every((word) => text.includes(word));
	});
}

/** The words for a page that could not be read. */
export function accessErrorText(error: AccessError): string {
	if (error.code === "source_changed") return "The source changed while it was read. Read it again from the start.";
	if (error.code === "source_unavailable") return error.message ?? "The source is unavailable on this host.";
	return error.message ?? "The host refused the read.";
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (cls) node.className = cls;
	return node;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function mount(root: HTMLElement, host: AgentViewHost): () => void {
	const state = { entries: [] as BrowserEntry[], selected: undefined as string | undefined };
	const ask = async (request: PillarsViewRequest) =>
		readViewAnswer(request, (await host.request(request as JsonValue)).data);
	const find = element("input");
	find.type = "search";
	find.placeholder = "Find an entry";
	find.setAttribute("aria-label", "Find a Pillars entry");
	const toolbar = element("div", undefined, "view-toolbar");
	toolbar.append(find);
	const list = element("ol", undefined, "view-list");
	list.setAttribute("role", "listbox");
	const note = element("p", "Reading the inventory…", "view-empty");
	const detail = element("div", undefined, "view-detail");
	detail.hidden = true;
	root.append(toolbar, list, note, detail);

	const renderList = () => {
		const shown = matchingEntries(state.entries, find.value);
		list.replaceChildren(
			...shown.map((entry) => {
				const item = element("li", undefined, "view-item");
				item.setAttribute("role", "option");
				item.setAttribute("aria-selected", String(entry.resource === state.selected));
				item.append(
					element("p", entry.title),
					element("p", `${entry.type} · ${entry.resource} · ${entry.index}`, "view-meta"),
				);
				item.addEventListener("click", () => void open(entry));
				return item;
			}),
		);
		note.textContent = shown.length ? "" : state.entries.length ? "No entry matches." : "The inventory is empty.";
	};
	/** Show the text read so far and, while the source continues, the button that reads its next page. */
	const showPage = (entry: BrowserEntry, text: string, page: AccessPage) => {
		const nodes: HTMLElement[] = [
			element("strong", entry.title),
			element(
				"p",
				`${entry.resource} · ${page.bodyBytes} bytes · digest ${page.referenceBodyDigest.slice(0, 12)}`,
				"view-meta",
			),
			element("pre", text, "view-text"),
		];
		const next = page.nextOffset;
		if (next !== undefined) {
			const more = element("button", "Read the next page");
			more.type = "button";
			more.addEventListener("click", () => void read(entry, text, next, page.referenceBodyDigest));
			nodes.push(more);
		}
		detail.replaceChildren(...nodes);
		detail.hidden = false;
	};
	const read = async (entry: BrowserEntry, before: string, offset?: number, digest?: string) => {
		try {
			const answer = await ask({
				op: "read",
				resource: entry.resource,
				...(offset === undefined ? {} : { offset }),
				...(digest === undefined ? {} : { referenceBodyDigest: digest }),
			});
			if (answer.op !== "read" || state.selected !== entry.resource) return;
			if (answer.page.schema === "pillars-source-error") {
				detail.replaceChildren(element("strong", entry.title), element("p", accessErrorText(answer.page), "view-meta"));
				detail.hidden = false;
				return;
			}
			showPage(entry, before + answer.page.text, answer.page);
		} catch (error) {
			if (!host.signal.aborted) host.notify(errorText(error), "error");
		}
	};
	const open = (entry: BrowserEntry) => {
		state.selected = entry.resource;
		renderList();
		return read(entry, "");
	};
	find.addEventListener("input", renderList);
	ask({ op: "inventory" })
		.then((answer) => {
			if (answer.op !== "inventory") return;
			state.entries = answer.entries;
			renderList();
		})
		.catch((error) => {
			if (!host.signal.aborted) note.textContent = errorText(error);
		});
	return () => root.replaceChildren();
}

export function agentView() {
	return { version: 1 as const, title: "Pillars", mount };
}
