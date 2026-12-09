/**
 * The read-only Policy view of one agent in the Agent app (docs/conventions/agent-views.md): the
 * rules its host enforces with their fire counts, the recent activity, a rule's explanation and
 * state, and the named data list. Every request goes through the `policy` command with the shapes
 * of view-protocol.ts. It changes nothing: policy changes go through the agent in chat.
 * Evaluating this module registers nothing and starts no request.
 */

import { type PolicyViewAnswer, type PolicyViewRequest, readViewAnswer } from "./view-protocol.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface AgentViewHost {
	readonly target: { readonly id: string; readonly label: string };
	readonly signal: AbortSignal;
	request(data: JsonValue, signal?: AbortSignal): Promise<{ text: string; data?: JsonValue }>;
	notify(text: string, kind?: "info" | "success" | "warning" | "error"): void;
}

type Load = Extract<PolicyViewAnswer, { op: "load" }>;

/** One rule row: its id, provenance, state and fire count. */
export interface PolicyRow {
	readonly id: string;
	readonly title: string;
	readonly meta: string;
	readonly tone: "ok" | "warn" | "err" | "accent";
	readonly state: string;
}

type RuleRecord = Load["snapshot"]["records"][number][1];

function ruleState(record: RuleRecord): string {
	if (record.definition.state === "retired") return "retired";
	return record.override?.state === "disabled" ? "disabled" : "active";
}

function ruleTone(record: RuleRecord, state: string): PolicyRow["tone"] {
	if (!record.matcherAvailable || record.staleOverride) return "err";
	return state === "active" ? "ok" : "warn";
}

function ruleRow(id: string, record: RuleRecord, fires: number, partial: boolean): PolicyRow {
	const effect = record.override?.effect ?? record.definition.effect;
	const state = ruleState(record);
	const flags = [
		record.source.kind,
		typeof effect === "string" ? effect : undefined,
		record.override ? "overridden" : undefined,
		record.staleOverride ? "stale override" : undefined,
		record.matcherAvailable ? undefined : "matcher unavailable",
		`${fires} fires${partial ? " (partial)" : ""}`,
	].filter(Boolean);
	return {
		id,
		title: record.definition.purpose || id,
		meta: `${id} · ${flags.join(" · ")}`,
		tone: ruleTone(record, state),
		state,
	};
}

/** Rules in id order with what the operator needs to scan them. */
export function policyRows(answer: Pick<Load, "snapshot" | "fireSummary">): PolicyRow[] {
	const fires = new Map(answer.fireSummary.fires);
	return answer.snapshot.records
		.map(([id, record]) => ruleRow(id, record, fires.get(id) ?? 0, answer.fireSummary.partial))
		.sort((a, b) => a.id.localeCompare(b.id));
}

/** One line per recent activity record, newest first. */
export function activityLines(answer: Pick<Load, "activity">): string[] {
	return [...answer.activity.records].reverse().map((record) => {
		const outcome = record.blocked ? "blocked" : record.error ? "error" : (record.outcome ?? "allowed");
		const classes = record.classes.length ? ` · ${record.classes.join(", ")}` : "";
		return `${record.at} · ${record.tool} · ${outcome}${classes}${record.model ? ` · ${record.model}` : ""}`;
	});
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (cls) node.className = cls;
	return node;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function button(text: string, run: () => void): HTMLButtonElement {
	const node = element("button", text);
	node.type = "button";
	node.addEventListener("click", run);
	return node;
}

function mount(root: HTMLElement, host: AgentViewHost): () => void {
	const ask = async (request: PolicyViewRequest): Promise<PolicyViewAnswer> =>
		readViewAnswer(request, (await host.request(request as JsonValue)).data);
	const state = { load: undefined as Load | undefined, selected: undefined as string | undefined, section: "rules" };
	const sections = element("div", undefined, "view-toolbar");
	const body = element("div");
	body.style.display = "grid";
	body.style.gap = "10px";
	const detail = element("div", undefined, "view-detail");
	detail.hidden = true;
	root.append(sections, body, detail);

	const showText = (title: string, text: string) => {
		detail.replaceChildren(element("strong", title), element("pre", text, "view-text"));
		detail.hidden = false;
	};
	const inspect = (view: "state" | "explain", id?: string) =>
		ask({ op: "inspect", view, ...(id === undefined ? {} : { id }) })
			.then((answer) => {
				if (answer.op === "inspect")
					showText(id ? `${view === "explain" ? "Explain" : "State"} · ${id}` : "State", answer.text);
			})
			.catch((error) => host.notify(errorText(error), "error"));
	const renderRules = (load: Load) => {
		const list = element("ol", undefined, "view-list");
		for (const row of policyRows(load)) {
			const item = element("li", undefined, "view-item");
			item.setAttribute("aria-selected", String(row.id === state.selected));
			const badge = element("span", row.state, "badge");
			badge.dataset.tone = row.tone;
			const head = element("p");
			head.append(badge, document.createTextNode(` ${row.title}`));
			item.append(head, element("p", row.meta, "view-meta"));
			item.addEventListener("click", () => {
				state.selected = row.id;
				render();
				void inspect("explain", row.id);
			});
			list.append(item);
		}
		const health = load.snapshot.health as { status?: string; reason?: string } | undefined;
		body.replaceChildren(
			element(
				"p",
				`${load.snapshot.records.length} rules · ${load.snapshot.pending.length} pending proposals${health?.status && health.status !== "ok" ? ` · store ${health.status}` : ""}`,
				"view-meta",
			),
			list,
		);
	};
	const renderActivity = (load: Load) => {
		const lines = activityLines(load);
		const limits = [
			load.activity.partial ? "partial" : "",
			load.activity.recordLimited ? "record limit" : "",
			load.activity.byteLimited ? "byte limit" : "",
		].filter(Boolean);
		body.replaceChildren(
			element("p", `${lines.length} recent records${limits.length ? ` · ${limits.join(", ")}` : ""}`, "view-meta"),
			element("pre", lines.join("\n") || "No recent activity.", "view-text"),
		);
	};
	const renderData = (load: Load) => {
		const args = element("input");
		args.placeholder = "list, or show <name>";
		args.value = "list";
		args.setAttribute("aria-label", "Data arguments");
		const run = () =>
			ask({ op: "data", args: args.value.trim() || "list" })
				.then((answer) => {
					if (answer.op === "data") showText("Data", answer.outcome);
				})
				.catch((error) => host.notify(errorText(error), "error"));
		args.addEventListener("keydown", (event) => {
			if (event.key === "Enter") void run();
		});
		const bar = element("div", undefined, "view-toolbar");
		bar.append(
			args,
			button("Read", () => void run()),
		);
		body.replaceChildren(element("p", `${load.snapshot.data.length} named data sets`, "view-meta"), bar);
	};
	const render = () => {
		const load = state.load;
		if (!load) return;
		for (const node of sections.querySelectorAll("button"))
			node.setAttribute("aria-pressed", String(node.dataset.section === state.section));
		if (state.section === "rules") renderRules(load);
		else if (state.section === "activity") renderActivity(load);
		else renderData(load);
	};
	for (const [section, label] of [
		["rules", "Rules"],
		["activity", "Activity"],
		["data", "Data"],
	] as const) {
		const node = button(label, () => {
			state.section = section;
			detail.hidden = true;
			render();
		});
		node.dataset.section = section;
		sections.append(node);
	}
	sections.append(
		button("State", () => void inspect("state")),
		button("Refresh", () => void load()),
	);
	const load = () => {
		body.replaceChildren(element("p", "Reading the agent's policy…", "view-empty"));
		return ask({ op: "load" })
			.then((answer) => {
				if (answer.op !== "load") return;
				state.load = answer;
				render();
			})
			.catch((error) => {
				if (!host.signal.aborted) body.replaceChildren(element("p", errorText(error), "view-empty"));
			});
	};
	void load();
	return () => root.replaceChildren();
}

export function agentView() {
	return { version: 1 as const, title: "Policy", mount };
}
