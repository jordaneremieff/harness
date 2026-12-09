/**
 * The Jobs view of one agent in the Agent app (docs/conventions/agent-views.md): the agent's
 * background commands, open first, with the selected job's output and Cancel for a queued or
 * running job. Every request goes through the `jobs` command with the shapes of view-protocol.ts.
 * Evaluating this module registers nothing and starts no request.
 */

import {
	type ViewJob,
	type ViewOutput,
	type ViewRequest,
	type ViewSnapshot,
	viewText,
	readViewCancel,
	readViewOutput,
	readViewSnapshot,
} from "./view-protocol.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface AgentViewHost {
	readonly target: { readonly id: string; readonly label: string };
	readonly signal: AbortSignal;
	request(data: JsonValue, signal?: AbortSignal): Promise<{ text: string; data?: JsonValue }>;
	notify(text: string, kind?: "info" | "success" | "warning" | "error"): void;
}

const OPEN_STATES = new Set<ViewJob["state"]>(["Queued", "Running", "Stopping"]);

/** The badge tone of a job state. */
export function jobTone(state: ViewJob["state"]): "accent" | "ok" | "warn" | "err" {
	if (OPEN_STATES.has(state)) return "accent";
	if (state === "Succeeded") return "ok";
	if (state === "Cancelled" || state === "Timed out") return "warn";
	return "err";
}

/** A job's facts in one line: its age or duration and its exit. */
export function jobFacts(job: ViewJob, now: number): string {
	const seconds = (from: number, to: number) => Math.max(0, Math.round((to - from) / 1000));
	const span =
		job.startedAt === undefined
			? "not started"
			: job.endedAt === undefined
				? `running ${seconds(job.startedAt, now)}s`
				: `ran ${seconds(job.startedAt, job.endedAt)}s`;
	const exit = job.exitCode === undefined || job.exitCode === null ? "" : ` · exit ${job.exitCode}`;
	return `#${job.id} · ${span}${exit}${job.cwd ? ` · ${job.cwd}` : ""}`;
}

/** Whether Cancel applies: a queued or running job; a stopping one is already on its way out. */
export const cancellable = (job: ViewJob) => job.state === "Queued" || job.state === "Running";

/** Merge a page into the jobs read so far; an older page appends, a fresh one replaces. */
export function mergeJobs(current: readonly ViewJob[], page: ViewSnapshot, older: boolean): ViewJob[] {
	if (!older) return page.jobs;
	const known = new Set(current.map((job) => job.id));
	return [...current, ...page.jobs.filter((job) => !known.has(job.id))];
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (cls) node.className = cls;
	return node;
}

const errorText = (error: unknown) => viewText(error instanceof Error ? error.message : String(error), 240);

function badge(state: ViewJob["state"]): HTMLSpanElement {
	const node = element("span", state, "badge");
	node.dataset.tone = jobTone(state);
	return node;
}

function mount(root: HTMLElement, host: AgentViewHost): () => void {
	const state = {
		jobs: [] as ViewJob[],
		next: undefined as ViewSnapshot["next"],
		selected: undefined as number | undefined,
		observedAt: Date.now(),
	};
	const ask = async (request: ViewRequest) => (await host.request(request as JsonValue)).data;
	const refresh = element("button", "Refresh");
	refresh.type = "button";
	const toolbar = element("div", undefined, "view-toolbar");
	toolbar.append(refresh);
	const list = element("ol", undefined, "view-list");
	list.setAttribute("role", "listbox");
	const note = element("p", "Reading the agent's jobs…", "view-empty");
	const older = element("button", "Older jobs");
	older.type = "button";
	older.hidden = true;
	const detail = element("div", undefined, "view-detail");
	detail.hidden = true;
	root.append(toolbar, list, note, older, detail);

	const renderList = () => {
		list.replaceChildren(
			...state.jobs.map((job) => {
				const item = element("li", undefined, "view-item");
				item.setAttribute("role", "option");
				item.setAttribute("aria-selected", String(job.id === state.selected));
				const head = element("p");
				head.append(badge(job.state), document.createTextNode(` ${job.command}`));
				item.append(head, element("p", jobFacts(job, state.observedAt), "view-meta"));
				item.addEventListener("click", () => void open(job.id));
				return item;
			}),
		);
		note.textContent = state.jobs.length ? "" : "This agent has no jobs.";
		older.hidden = state.next === undefined;
	};
	const showOutput = (job: ViewJob, output: ViewOutput | undefined, reading: string) => {
		const actions = element("div", undefined, "view-actions");
		if (cancellable(job)) {
			const cancel = element("button", "Cancel this job", "danger");
			cancel.type = "button";
			cancel.addEventListener("click", () => void cancelJob(job.id, cancel));
			actions.append(cancel);
		}
		const text = output
			? output.available
				? `${output.omitted ? `… earlier output omitted (${output.outputBytes} bytes in all)\n` : ""}${output.text || "(no output)"}`
				: "Output is unavailable for this job."
			: reading;
		detail.replaceChildren(
			element("strong", job.command),
			element(
				"p",
				`${job.state} · ${jobFacts(job, state.observedAt)}${job.error ? ` · ${job.error}` : ""}`,
				"view-meta",
			),
			element("pre", text, "view-text"),
			actions,
		);
		detail.hidden = false;
	};
	const open = async (id: number) => {
		state.selected = id;
		renderList();
		const job = state.jobs.find((candidate) => candidate.id === id);
		if (!job) return;
		showOutput(job, undefined, "Reading output…");
		try {
			const output = readViewOutput(await ask({ op: "output", id }));
			if (state.selected === id) showOutput(output.job, output, "");
		} catch (error) {
			if (!host.signal.aborted && state.selected === id) showOutput(job, undefined, errorText(error));
		}
	};
	const cancelJob = async (id: number, button: HTMLButtonElement) => {
		button.disabled = true;
		try {
			const { job } = readViewCancel(await ask({ op: "cancel", id }));
			state.jobs = state.jobs.map((candidate) => (candidate.id === id ? job : candidate));
			host.notify(`Cancel requested for job #${id}.`, "success");
			renderList();
			if (state.selected === id) showOutput(job, undefined, "Cancel requested. Refresh shows its end.");
		} catch (error) {
			button.disabled = false;
			host.notify(errorText(error), "error");
		}
	};
	const load = async (more: boolean) => {
		if (!more) note.textContent = "Reading…";
		try {
			const data = await ask(more && state.next ? { op: "list", cursor: state.next } : { op: "list" });
			const page = readViewSnapshot(data, more);
			state.jobs = mergeJobs(state.jobs, page, more);
			state.next = page.next;
			state.observedAt = page.observedAt;
			renderList();
			if (page.openIncomplete) host.notify("More jobs are open than one page shows.", "info");
		} catch (error) {
			if (!host.signal.aborted) note.textContent = errorText(error);
		}
	};
	refresh.addEventListener("click", () => void load(false));
	older.addEventListener("click", () => void load(true));
	void load(false);
	return () => root.replaceChildren();
}

export function agentView() {
	return { version: 1 as const, title: "Jobs", mount };
}
