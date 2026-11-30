import type { JsonValue } from "@earendil-works/chord/json";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	SelectList,
	truncateToWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { displayText } from "./completion.ts";
import {
	panelText,
	readPanelCancel,
	readPanelOutput,
	readPanelSnapshot,
	type PanelJob,
	type PanelOutput,
	type PanelRequest,
	type PanelSnapshot,
} from "./panel-protocol.ts";

export const LIST_TICK_MS = 1000;
export const DETAIL_REFRESH_MS = 2000;

type ViewTheme = Pick<Theme, "bold" | "fg">;

interface ViewHost {
	readonly theme: ViewTheme;
	readonly signal: AbortSignal;
	requestRender(): void;
	push(open: (host: ViewHost) => View): void;
}

interface PanelHost extends ViewHost {
	request(data: JsonValue, signal?: AbortSignal): Promise<{ text: string; data?: JsonValue }>;
}

type Action = {
	id: string;
	label: string;
	short?: string;
	key: string;
	primary: boolean;
	tone?: "accent" | "danger";
	disabled?: string;
	run(): void;
};

type View = {
	title: string;
	render(width: number, height: number): string[];
	handleInput(data: string): boolean;
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
	actions?(): readonly Action[];
	keys?(): readonly { keys: readonly string[]; label: string; priority?: number }[];
	dispose?(): void;
};

interface OutputEntry {
	readonly output?: PanelOutput;
	readonly pending: boolean;
	readonly error?: string;
}

function isOpenState(state: PanelJob["state"]): boolean {
	return state === "Queued" || state === "Running" || state === "Stopping";
}

function isCancellable(state: PanelJob["state"]): boolean {
	return state === "Queued" || state === "Running";
}

function resizeRows(lines: string[], width: number, height: number): string[] {
	return Array.from({ length: height }, (_, i) => truncateToWidth(lines[i] ?? "", width));
}

function localTime(at: number): string {
	return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

function duration(job: PanelJob, observedAt: number): string | undefined {
	if (job.startedAt === undefined || (job.endedAt === undefined && job.state !== "Running" && job.state !== "Stopping"))
		return undefined;
	const seconds = Math.max(0, Math.floor(((job.endedAt ?? observedAt) - job.startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
	return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

/** Normalize raw text into displayable terminal lines, collapsing carriage-return rewrites. */
function terminalLines(text: string): string[] {
	if (!text) return [];
	return text
		.replace(/\n$/u, "")
		.split("\n")
		.map((line) => {
			const trimmed = line.replace(/\r+$/u, "");
			return displayText(trimmed.slice(trimmed.lastIndexOf("\r") + 1))
				.replace(/\t/gu, "  ")
				.trimEnd();
		});
}

function outputHeader(entry: OutputEntry | undefined, theme: ViewTheme): string {
	if (entry?.error) return theme.fg("warning", `Output unavailable · ${entry.error}`);
	if (entry?.pending && !entry.output) return theme.fg("muted", "Reading output…");
	const out = entry?.output;
	if (!out) return theme.fg("muted", "Output");
	if (!out.available) return theme.fg("muted", "Output unavailable.");
	const parts = [out.source === "live" ? "Live output" : "Completion excerpt"];
	if (out.outputBytes > 0) parts.push(`${out.outputBytes} bytes`);
	if (out.omitted) parts.push("earlier output omitted");
	if (entry.pending) parts.push("refreshing…");
	return theme.fg("muted", parts.join(" · "));
}

function outputBodyLines(entry: OutputEntry | undefined, job: PanelJob, theme: ViewTheme, width: number): string[] {
	if (entry?.error || (entry?.pending && !entry.output)) return [];
	const out = entry?.output;
	if (!out?.available) return [];
	const lines = terminalLines(out.text);
	if (lines.length === 0) return [theme.fg("muted", isOpenState(job.state) ? "No output yet." : "No output.")];
	return lines.flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, Math.max(1, width))));
}

function metadataLines(
	job: PanelJob,
	observedAt: number,
	theme: ViewTheme,
	width: number,
	cancelError?: string,
): string[] {
	const elapsed = duration(job, observedAt);
	const facts = [job.state, ...(elapsed ? [elapsed] : [])];
	if (job.exitCode !== undefined) facts.push(job.exitCode === null ? "no exit code" : `exit ${job.exitCode}`);
	if (job.timeoutSeconds !== undefined) facts.push(`limit ${job.timeoutSeconds}s`);
	return [
		...wrapTextWithAnsi(theme.bold(`#${job.id} · ${facts.join(" · ")}`), width),
		...(job.error ? wrapTextWithAnsi(theme.fg("error", job.error), width) : []),
		...(cancelError ? wrapTextWithAnsi(theme.fg("error", `Cancel failed · ${cancelError}`), width) : []),
		...(job.startedAt === undefined ? [] : [`Started ${new Date(job.startedAt).toLocaleString()}`]),
		...(job.endedAt === undefined ? [] : [`Ended ${new Date(job.endedAt).toLocaleString()}`]),
		"",
		...wrapTextWithAnsi(job.command || theme.fg("muted", "Command unavailable"), width),
		...(job.cwd ? ["", ...wrapTextWithAnsi(theme.fg("muted", job.cwd), width)] : []),
	];
}

function detailLines(
	job: PanelJob,
	observedAt: number,
	entry: OutputEntry | undefined,
	theme: ViewTheme,
	width: number,
	cancelError?: string,
): string[] {
	const meta = metadataLines(job, observedAt, theme, width, cancelError);
	const header = outputHeader(entry, theme);
	const output = outputBodyLines(entry, job, theme, width);
	return [...meta, "", ...wrapTextWithAnsi(header, width), ...output];
}

function splitDetailLines(
	job: PanelJob,
	observedAt: number,
	entry: OutputEntry | undefined,
	theme: ViewTheme,
	width: number,
	height: number,
	cancelError?: string,
): string[] {
	const meta = metadataLines(job, observedAt, theme, width, cancelError);
	const header = wrapTextWithAnsi(outputHeader(entry, theme), width);
	const output = outputBodyLines(entry, job, theme, width);
	const remaining = height - meta.length - 1 - header.length;
	if (remaining <= 0) return [...meta, "", ...header];
	// Show the end of the output in split mode so the latest progress stays visible without scrolling.
	const preview = output.length > remaining ? output.slice(-remaining) : output;
	return [...meta, "", ...header, ...preview];
}

function cancelAction(
	job: PanelJob | undefined,
	cancelling: boolean,
	onCancel: (id: number) => void,
): Action | undefined {
	if (!job) return undefined;
	const disabled = cancelling
		? "Cancellation is in flight."
		: job.state === "Stopping"
			? "Cancellation already requested."
			: !isCancellable(job.state)
				? "Only queued or running jobs can be cancelled."
				: undefined;
	return {
		id: "cancel",
		label: cancelling ? "Cancelling…" : "Cancel job",
		short: "cancel",
		key: "c",
		primary: true,
		tone: "danger",
		...(disabled ? { disabled } : {}),
		run: () => {
			if (!disabled) onCancel(job.id);
		},
	};
}

interface DetailState {
	readonly job: PanelJob;
	readonly observedAt: number;
	readonly output?: OutputEntry;
	readonly cancelling: boolean;
	readonly cancelError?: string;
}

function jobDetail(
	host: ViewHost,
	read: () => DetailState | undefined,
	onRefreshOutput: () => void,
	onCancel: (id: number) => void,
): View {
	let offset = 0;
	let maxOffset = 0;
	let pageHeight = 1;
	let followBottom = true;
	let disposed = false;

	const timer = setInterval(() => {
		if (disposed || host.signal.aborted) return;
		const current = read();
		if (!current || !isOpenState(current.job.state)) return;
		if (current.output?.pending || current.output?.error) return;
		onRefreshOutput();
	}, DETAIL_REFRESH_MS);
	timer.unref?.();

	function move(by: number): void {
		offset = Math.max(0, Math.min(maxOffset, offset + by));
		followBottom = offset >= maxOffset;
		host.requestRender();
	}

	return {
		title: "Job detail",
		actions: () => {
			const current = read();
			const actions: Action[] = [
				{
					id: "refresh",
					label: "Refresh output",
					short: "refresh",
					key: "r",
					primary: true,
					...(current?.output?.pending ? { disabled: "An output read is in progress." } : {}),
					run: () => {
						if (!current?.output?.pending) onRefreshOutput();
					},
				},
			];
			const cancel = cancelAction(current?.job, current?.cancelling ?? false, onCancel);
			if (cancel) actions.push(cancel);
			return actions;
		},
		keys: () => (maxOffset > 0 ? [{ keys: ["pageUp", "pageDown"], label: "read" }] : []),
		render(width, height) {
			if (width < 1 || height < 1) return resizeRows([], width, height);
			const current = read();
			const lines = current
				? detailLines(current.job, current.observedAt, current.output, host.theme, width, current.cancelError)
				: ["This job is no longer on the page."];
			pageHeight = height;
			maxOffset = Math.max(0, lines.length - height);
			if (current && isOpenState(current.job.state) && followBottom && current.output?.output?.text) {
				offset = maxOffset;
			} else {
				offset = Math.min(offset, maxOffset);
			}
			return resizeRows(lines.slice(offset), width, height);
		},
		handleInput(data) {
			if (matchesKey(data, "pageUp")) move(-pageHeight);
			else if (matchesKey(data, "pageDown")) move(pageHeight);
			else return false;
			return true;
		},
		dispose() {
			disposed = true;
			clearInterval(timer);
		},
	};
}

function pageNotice(snapshot: PanelSnapshot | undefined, older: boolean): string {
	if (!snapshot?.jobs.length)
		return older ? "No more finished jobs. Refresh to return to the latest jobs." : "No managed jobs for this agent.";
	const page = older ? "Older finished jobs" : "Latest jobs";
	return `${page}${snapshot.openIncomplete ? " · Open jobs incomplete" : ""} · ${localTime(snapshot.observedAt)}${snapshot.next ? " · More finished jobs" : ""}`;
}

function selectionOffset(data: string, pageHeight: number): number {
	if (matchesKey(data, "up")) return -1;
	if (matchesKey(data, "down")) return 1;
	if (matchesKey(data, "pageUp")) return -pageHeight;
	if (matchesKey(data, "pageDown")) return pageHeight;
	return 0;
}

function linkSignal(parent: AbortSignal): { controller: AbortController; detach: () => void } {
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (parent.aborted) controller.abort();
	else parent.addEventListener("abort", onAbort, { once: true });
	return { controller, detach: () => parent.removeEventListener("abort", onAbort) };
}

function jobsView(host: PanelHost): View {
	let snapshot: PanelSnapshot | undefined;
	let snapshotReceivedAt = 0;
	let displaySecondsDelta = 0;
	let selected: number | undefined;
	let older = false;
	let pending = false;
	let error: string | undefined;
	let cancelError: string | undefined;
	let disposed = false;
	let list: SelectList | undefined;
	let layout: { width: number; height: number; listWidth: number; listRows: number } | undefined;
	let listPage: PanelSnapshot | undefined;
	let listHeight = 0;
	let listDelta = -1;
	const outputs = new Map<number, OutputEntry>();
	const cancelling = new Set<number>();
	let outputAbort: AbortController | undefined;
	let listTick: ReturnType<typeof setInterval> | undefined;
	const inactive = () => disposed || host.signal.aborted;

	function effectiveObservedAt(): number {
		if (!snapshot) return Date.now();
		if (older || !snapshot.jobs.some((job) => isOpenState(job.state))) return snapshot.observedAt;
		return snapshot.observedAt + Math.max(0, Date.now() - snapshotReceivedAt);
	}

	function syncListTick(): void {
		const needsTick = !inactive() && !older && Boolean(snapshot?.jobs.some((job) => isOpenState(job.state)));
		if (needsTick && !listTick) {
			listTick = setInterval(() => {
				if (inactive() || !snapshot || older || !snapshot.jobs.some((job) => isOpenState(job.state))) {
					stopListTick();
					return;
				}
				const nextDelta = Math.floor(Math.max(0, Date.now() - snapshotReceivedAt) / 1000);
				if (nextDelta !== displaySecondsDelta) {
					displaySecondsDelta = nextDelta;
					host.requestRender();
				}
			}, LIST_TICK_MS);
			listTick.unref?.();
		} else if (!needsTick && listTick) {
			stopListTick();
		}
	}

	function stopListTick(): void {
		if (listTick !== undefined) clearInterval(listTick);
		listTick = undefined;
	}

	function abortOutput(): void {
		outputAbort?.abort();
		outputAbort = undefined;
	}

	function applyJobUpdate(update: { job: PanelJob; observedAt: number }): void {
		if (!snapshot?.jobs.some(({ id }) => id === update.job.id) || update.observedAt < snapshot.observedAt) return;
		snapshot = {
			...snapshot,
			observedAt: update.observedAt,
			jobs: snapshot.jobs.map((job) => (job.id === update.job.id ? update.job : job)),
		};
		snapshotReceivedAt = Date.now();
		displaySecondsDelta = 0;
		listPage = undefined;
		syncListTick();
	}

	function finishOutputRead(id: number, previous: PanelOutput | undefined, cause: unknown): void {
		const message = cause instanceof Error ? cause.message : "Could not read job output.";
		outputs.set(id, { output: previous, pending: false, error: panelText(message, 160) });
	}

	function stillCurrent(controller: AbortController): boolean {
		return !inactive() && !controller.signal.aborted;
	}

	function acceptOutput(id: number, data: unknown): void {
		const output = readPanelOutput(data);
		if (output.id !== id) throw new Error("Output is for a different job.");
		applyJobUpdate(output);
		outputs.set(id, { output, pending: false });
	}

	async function loadOutput(id: number): Promise<void> {
		if (inactive()) return;
		abortOutput();
		const { controller, detach } = linkSignal(host.signal);
		outputAbort = controller;
		const previous = outputs.get(id)?.output;
		outputs.set(id, { output: previous, pending: true });
		host.requestRender();
		try {
			const answer = await host.request({ op: "output", id }, controller.signal);
			if (stillCurrent(controller)) acceptOutput(id, answer.data);
		} catch (cause) {
			if (stillCurrent(controller)) finishOutputRead(id, previous, cause);
		} finally {
			detach();
			if (outputAbort === controller) outputAbort = undefined;
			if (!inactive()) host.requestRender();
		}
	}

	function recordCancelFailure(cause: unknown): void {
		if (inactive()) return;
		const message = cause instanceof Error ? cause.message : "Could not cancel the job.";
		cancelError = panelText(message, 160);
	}

	/** Cancellation runs independently of list/output refresh state so background reads never block operator intervention. */
	async function cancelJob(id: number): Promise<void> {
		if (inactive() || cancelling.has(id)) return;
		cancelling.add(id);
		cancelError = undefined;
		host.requestRender();
		try {
			const answer = await host.request({ op: "cancel", id }, host.signal);
			if (!inactive()) applyJobUpdate(readPanelCancel(answer.data));
		} catch (cause) {
			recordCancelFailure(cause);
		} finally {
			cancelling.delete(id);
			if (!inactive()) host.requestRender();
		}
	}

	function selectJob(id: number | undefined): void {
		const changed = id !== selected;
		selected = id;
		cancelError = undefined;
		if (changed && id !== undefined) void loadOutput(id);
	}

	function accept(data: JsonValue | undefined, isOlder: boolean): void {
		const next = readPanelSnapshot(data, isOlder);
		const previousSelected = selected;
		if (isOlder || !next.jobs.some(({ id }) => id === selected)) selected = next.jobs[0]?.id;
		snapshot = next;
		snapshotReceivedAt = Date.now();
		displaySecondsDelta = 0;
		older = isOlder;
		cancelError = undefined;
		syncListTick();
		if (selected !== undefined && (selected !== previousSelected || !outputs.has(selected) || !isOlder))
			void loadOutput(selected);
	}

	function fail(cause: unknown): void {
		if (!inactive()) error = panelText(cause instanceof Error ? cause.message : "The job host did not answer.", 200);
	}

	async function load(request: PanelRequest = { op: "list" }): Promise<void> {
		if (pending || inactive()) return;
		pending = true;
		error = undefined;
		try {
			const answer = await host.request(request, host.signal);
			if (!inactive()) accept(answer.data, request.op === "list" && request.cursor !== undefined);
		} catch (cause) {
			fail(cause);
		} finally {
			if (!inactive()) {
				pending = false;
				host.requestRender();
			}
		}
	}

	function openDetail(): void {
		const id = selected;
		if (id === undefined) return;
		host.push((detailHost) =>
			jobDetail(
				detailHost,
				() => {
					const job = snapshot?.jobs.find((entry) => entry.id === id);
					if (!job || !snapshot) return undefined;
					return {
						job,
						observedAt: effectiveObservedAt(),
						output: outputs.get(id),
						cancelling: cancelling.has(id),
						cancelError,
					};
				},
				() => void loadOutput(id),
				(jobId) => void cancelJob(jobId),
			),
		);
	}

	function notice(): string {
		if (error !== undefined)
			return `${snapshot ? `Stale snapshot from ${localTime(snapshot.observedAt)}` : "Jobs unavailable"} · ${error}`;
		if (pending) return snapshot ? "Reading jobs… · Previous snapshot below" : "Reading jobs…";
		return pageNotice(snapshot, older);
	}

	function renderList(page: PanelSnapshot, width: number, height: number): string[] {
		const items = page.jobs;
		const visible = items.length > height && height > 1 ? height - 1 : height;
		const observed = effectiveObservedAt();
		if (!list || listPage !== page || listHeight !== visible || listDelta !== displaySecondsDelta) {
			list = new SelectList(
				items.map((job) => {
					const elapsed = duration(job, observed);
					return {
						value: String(job.id),
						label: `${job.state}${elapsed ? ` ${elapsed}` : ""} · ${job.command || "Command unavailable"}`,
					};
				}),
				visible,
				{
					selectedPrefix: (text) => host.theme.fg("accent", text),
					selectedText: (text) => host.theme.bold(text),
					description: (text) => host.theme.fg("muted", text),
					scrollInfo: (text) => host.theme.fg("muted", text),
					noMatch: (text) => host.theme.fg("muted", text),
				},
			);
			list.setSelectedIndex(items.findIndex(({ id }) => id === selected));
			list.onSelectionChange = (item) => {
				selectJob(Number(item.value));
				host.requestRender();
			};
			listPage = page;
			listHeight = visible;
			listDelta = displaySecondsDelta;
		}
		return list.render(width).slice(0, height);
	}

	function olderAction(): Action | undefined {
		const cursor = snapshot?.next;
		if (cursor === undefined) return undefined;
		const disabled = pending
			? "A Jobs read is in progress."
			: error !== undefined
				? "Refresh the stale snapshot first."
				: undefined;
		return {
			id: "older",
			label: "Older jobs",
			key: "]",
			primary: true,
			...(disabled ? { disabled } : {}),
			run: () => {
				if (!disabled) void load({ op: "list", cursor });
			},
		};
	}

	void load();
	return {
		title: "Jobs",
		actions: () => {
			const selectedJob = snapshot?.jobs.find(({ id }) => id === selected);
			const cancel = cancelAction(selectedJob, selected !== undefined && cancelling.has(selected), (id) => {
				void cancelJob(id);
			});
			const olderPage = olderAction();
			return [
				{
					id: "refresh",
					label: older ? "Latest jobs" : "Refresh",
					key: "r",
					primary: true,
					...(pending ? { disabled: "A Jobs read is in progress." } : {}),
					run: () => void load(),
				},
				...(cancel ? [cancel] : []),
				...(olderPage ? [olderPage] : []),
			];
		},
		keys: () => {
			const count = snapshot?.jobs.length ?? 0;
			return [
				...(count > 1
					? [
							{ keys: ["up", "down"], label: "select", priority: 0 },
							{ keys: ["pageUp", "pageDown"], label: "page" },
						]
					: []),
				...(count > 0 ? [{ keys: ["enter"], label: "details" }] : []),
			];
		},
		render(width, height) {
			layout = undefined;
			if (width < 1 || height < 1) return resizeRows([], width, height);
			const top = host.theme.fg(error !== undefined ? "warning" : "muted", notice());
			if (!snapshot?.jobs.length || height < 2) return resizeRows([top], width, height);
			const split = width >= 90;
			const listWidth = split ? Math.floor(width * 0.48) : width;
			const rows = renderList(snapshot, listWidth, height - 1);
			layout = { width, height, listWidth, listRows: rows.length };
			if (!split) return resizeRows([top, ...rows], width, height);
			const detailWidth = width - listWidth - 3;
			const job = snapshot.jobs.find(({ id }) => id === selected);
			const details = job
				? splitDetailLines(
						job,
						effectiveObservedAt(),
						outputs.get(job.id),
						host.theme,
						detailWidth,
						height - 1,
						cancelError,
					)
				: [];
			const side = resizeRows(rows, listWidth, height - 1);
			return resizeRows(
				[
					top,
					...side.map(
						(row, index) =>
							`${row}${" ".repeat(listWidth - visibleWidth(row))}${host.theme.fg("borderMuted", " │ ")}${details[index] ?? ""}`,
					),
				],
				width,
				height,
			);
		},
		handleInput(data) {
			if (!list || !snapshot || listPage !== snapshot) return false;
			if (matchesKey(data, "enter") || matchesKey(data, "right")) {
				openDetail();
				return true;
			}
			const offset = selectionOffset(data, listHeight);
			if (!offset) return false;
			const index = snapshot.jobs.findIndex(({ id }) => id === selected);
			const next = Math.max(0, Math.min(snapshot.jobs.length - 1, index + offset));
			const nextId = snapshot.jobs[next]?.id;
			list.setSelectedIndex(next);
			selectJob(nextId);
			host.requestRender();
			return true;
		},
		handleMouse(event) {
			if (
				!list ||
				listPage !== snapshot ||
				!layout ||
				event.shift ||
				event.alt ||
				event.ctrl ||
				event.width !== layout.width ||
				event.height !== layout.height ||
				event.y < 1 ||
				event.y > layout.listRows ||
				event.x >= layout.listWidth
			)
				return undefined;
			if (event.type !== "click" && event.type !== "wheel") return undefined;
			return list.handleMouse({ ...event, y: event.y - 1, width: layout.listWidth, height: layout.listRows });
		},
		dispose() {
			disposed = true;
			stopListTick();
			abortOutput();
		},
	};
}

export function operatorPanel() {
	return { version: 2 as const, title: "Jobs", open: jobsView };
}
