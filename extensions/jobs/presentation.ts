import {
	createBashToolDefinition,
	getMarkdownTheme,
	type AgentToolResult,
	type Theme,
	type ThemeColor,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Markdown,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
} from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { displayText, executionErrorLabel } from "./completion.ts";

interface JobView {
	id?: string;
	commandPreview?: string;
	cwd?: string;
	owner?: string;
	observedAt?: number;
	status?: string;
	startedAt?: number;
	endedAt?: number;
	exitCode?: number | null;
	error?: string;
	cancellationRequested?: boolean;
	timeoutSeconds?: number;
}

type RenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
type NativeBashContext = Parameters<NonNullable<ReturnType<typeof createBashToolDefinition>["renderCall"]>>[2];
type Options = { expanded: boolean; isPartial?: boolean };
type Hidden = number | "details";

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function textOf(value: unknown): string {
	return typeof value === "string" ? displayText(value).replace(/\t/gu, "   ") : "";
}

function lineOf(value: unknown): string | undefined {
	return textOf(value).replace(/\s+/gu, " ").trim() || undefined;
}

function knownNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function count(value: number, one: string, many: string): string {
	return `${value} ${value === 1 ? one : many}`;
}

export function formatDuration(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	return `${hours ? `${hours}h ` : ""}${minutes % 60}m ${Math.floor(seconds) % 60}s`;
}

function jobDuration(job: JobView): string | undefined {
	const { startedAt, endedAt, observedAt } = job;
	if (!knownNumber(startedAt)) return undefined;
	if (knownNumber(endedAt) && endedAt >= startedAt) return `final ${formatDuration(endedAt - startedAt)}`;
	if (job.status === "running" && knownNumber(observedAt) && observedAt >= startedAt)
		return `elapsed ${formatDuration(observedAt - startedAt)} at observation`;
	return undefined;
}

function jobState(job: JobView): string | undefined {
	switch (job.status) {
		case "running":
			return job.cancellationRequested ? "cancellation requested" : "running";
		case "succeeded":
		case "failed":
		case "cancelled":
			return job.status;
		case "timed_out":
			return "timed out";
		case "lost":
			return "host lost";
		default:
			return undefined;
	}
}

function jobOutcome(job: JobView, admitted: boolean): string {
	const id = lineOf(job.id);
	if (admitted) return id ? `Accepted job ${id}.` : "Accepted a background job.";
	switch (jobState(job)) {
		case "running": {
			const elapsed = jobDuration(job);
			return elapsed ? `Job still running; ${elapsed}.` : "Job still running at observation.";
		}
		case "cancellation requested":
			return "Cancellation requested.";
		case "cancelled":
			return "Cancelled";
		case "succeeded":
			return "Job succeeded.";
		case "failed": {
			const reason = knownNumber(job.exitCode) ? `exit ${job.exitCode}` : lineOf(job.error);
			return reason ? `Job failed (${reason}).` : "Job failed.";
		}
		case "timed out":
			return knownNumber(job.timeoutSeconds) ? `Job timed out after ${job.timeoutSeconds}s.` : "Job timed out.";
		case "host lost":
			return "Job lost its host.";
		default:
			return "Job state is not established.";
	}
}

function jobFacts(job: JobView, showId = true, evidence = false): string[] {
	const id = lineOf(job.id);
	const cwd = lineOf(job.cwd);
	const command = lineOf(job.commandPreview);
	const home = homedir();
	const directory = cwd === home || cwd?.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
	return [
		showId && id ? `job ${id}` : undefined,
		knownNumber(job.exitCode) ? `exit ${job.exitCode}` : undefined,
		jobDuration(job),
		knownNumber(job.timeoutSeconds) ? `timeout ${job.timeoutSeconds}s` : undefined,
		job.cancellationRequested === true &&
		job.status !== "running" &&
		job.status !== "timed_out" &&
		job.status !== "cancelled"
			? "cancellation requested"
			: undefined,
		directory && evidence ? `directory: ${directory}` : directory,
		lineOf(job.owner),
		command ? `command preview${evidence ? ":" : ""} ${command}` : undefined,
	].filter((fact): fact is string => fact !== undefined);
}

function jobError(job: JobView): string | undefined {
	const error = textOf(job.error).trim();
	return error ? `${executionErrorLabel(job.status)}: ${error}` : undefined;
}

function clipRow(line: string, width: number): string {
	return truncateToWidth(line, width, "…").replace(/\x1b\[0m…\x1b\[0m$/u, "…\x1b[22;23;24;25;27;28;29;39m");
}

function expansionHint(theme: Theme, context: RenderContext, width: number, hidden: Hidden, pending = false): string[] {
	const key = context.keyText?.("app.tools.expand");
	if (!key && pending) return [];
	const action = key
		? (context.keyHint?.("app.tools.expand", "to expand") ?? theme.fg("dim", key) + theme.fg("muted", " to expand"))
		: theme.fg("muted", "click to expand");
	const close = theme.fg("muted", ")");
	const prefix = hidden === "details" ? "" : `${count(hidden, "more line", "more lines")}, `;
	const hint = theme.fg("muted", `... (${prefix}`) + action + close;
	return [clipRow(visibleWidth(hint) <= width ? hint : theme.fg("muted", "... (") + action + close, width)];
}

function wrapped(text: string, width: number): string[] {
	return text ? wrapTextWithAnsi(text, width) : [];
}

function component(draw: (width: number) => string[], resultPresent?: () => boolean): Component {
	let cache: { width: number; result?: boolean; lines: string[] } | undefined;
	return {
		render(width) {
			const result = resultPresent?.();
			if (cache?.width !== width || cache.result !== result) cache = { width, result, lines: draw(width) };
			return cache.lines;
		},
		invalidate() {
			cache = undefined;
		},
	};
}

interface CallCopy {
	name: string;
	subject?: string;
	facts?: string[];
	body?: string;
	cursor?: string;
}

function jobsCall(args: unknown): CallCopy {
	const call = record(args);
	const facts = [
		knownNumber(call?.cursor) ? `cursor ${call.cursor}` : undefined,
		call?.tail === true ? "tail" : undefined,
		knownNumber(call?.maxBytes) ? `max ${call.maxBytes} B` : undefined,
	].filter((fact): fact is string => fact !== undefined);
	return {
		name: "jobs",
		subject: [lineOf(call?.action), lineOf(call?.id)].filter(Boolean).join(" "),
		facts: facts.length ? facts : undefined,
		cursor: record(call?.taskCursor) ? `  taskCursor: ${displayText(JSON.stringify(call?.taskCursor))}` : undefined,
	};
}

function bashCall(args: unknown): CallCopy {
	const call = record(args);
	return {
		name: "bash",
		subject: call?.background === true ? "launch" : undefined,
		facts: knownNumber(call?.timeout) ? [`timeout ${call.timeout}s`] : undefined,
		body: textOf(call?.command),
	};
}

function callRows(copy: CallCopy, width: number, theme: Theme, expanded: boolean): { rows: string[]; hidden?: Hidden } {
	const { name, subject, facts, body, cursor } = copy;
	const title = theme.fg("toolTitle", theme.bold(name)) + (subject ? ` ${theme.fg("accent", subject)}` : "");
	const fact = facts?.length ? theme.fg("muted", facts.join(" · ")) : "";
	const headings = [title, ...(fact ? [fact] : [])];
	if (!expanded) {
		const command = lineOf(body?.split("\n", 1)[0]);
		const compact = command ? `${title} ${theme.fg("toolOutput", command)}` : title;
		return {
			rows: [clipRow(compact, width)],
			hidden:
				cursor || fact || (body && body.trim() !== command) || visibleWidth(compact) > width ? "details" : undefined,
		};
	}
	const rows = headings.flatMap((line) => wrapped(line, width));
	rows.push(...wrapped(body ?? "", width).map((line) => theme.fg("toolOutput", line)));
	if (cursor) rows.push(...wrapped(cursor, width).map((line) => theme.fg("muted", line)));
	return { rows };
}

function renderCall(copy: CallCopy, theme: Theme, context: RenderContext): Component {
	return component(
		(width) => {
			const { rows, hidden } = callRows(copy, width, theme, context.expanded);
			if (!context.expanded && !context.state?.jobsResult && hidden !== undefined)
				rows.push(...expansionHint(theme, context, width, hidden, true));
			return rows;
		},
		() => context.state?.jobsResult === true,
	);
}

interface ResultCopy {
	outcome: string;
	body?: string;
	details?: string[];
	limit?: string;
	color?: ThemeColor;
}

function continuation(args: unknown): string {
	return `Continue with jobs ${displayText(JSON.stringify(args))}`;
}

function logPageOutcome(logs: Record<string, unknown>, start: number | undefined, next: number | undefined): string {
	const bytes = next !== undefined && start !== undefined && next >= start ? next - start : undefined;
	const page =
		bytes === undefined ? "Read a retained log page" : `Read ${count(bytes, "byte", "bytes")} from retained logs`;
	const pending = knownNumber(logs.pendingBytes) && logs.pendingBytes > 0 ? logs.pendingBytes : undefined;
	const coverage =
		logs.more === true ? "more output is available" : logs.more === false ? "reached the readable end" : undefined;
	const pendingFact = pending === undefined ? undefined : `${count(pending, "byte", "bytes")} of unfinished UTF-8`;
	return `${[page, logs.gap === true ? "earlier output discarded" : undefined, coverage, pendingFact].filter(Boolean).join("; ")}.`;
}

function logStartByte(
	logs: Record<string, unknown>,
	earliest: number,
	call: Record<string, unknown> | undefined,
): number | undefined {
	if (knownNumber(logs.start)) return logs.start;
	if (!call) return undefined;
	return Math.max(knownNumber(call.cursor) ? call.cursor : 0, earliest);
}

function logsCopy(logs: Record<string, unknown>, earliest: number, args: unknown): ResultCopy {
	const job = record(logs.job) ?? {};
	const call = record(args);
	const id = lineOf(logs.id) ?? lineOf(job.id) ?? lineOf(call?.id);
	const start = logStartByte(logs, earliest, call);
	const next = knownNumber(logs.next) ? logs.next : undefined;
	const error = jobError(job);
	return {
		outcome: logPageOutcome(logs, start, next),
		body: typeof logs.text === "string" ? textOf(logs.text) : undefined,
		details: [
			...jobFacts({ ...job, id }, true, true),
			`earliest byte: ${earliest}`,
			...(next === undefined ? [] : [`next byte: ${next}`]),
			...(knownNumber(logs.end) ? [`end byte: ${logs.end}`] : []),
			...(error ? [error] : []),
			...(logs.more === true && id && next !== undefined ? [continuation({ action: "logs", id, cursor: next })] : []),
		],
		limit: logs.gap === true ? "[Excerpt: earlier output was discarded]" : undefined,
	};
}

function listCopy(jobs: unknown[], nextTaskCursor: unknown): ResultCopy {
	const partial = nextTaskCursor !== undefined;
	const entries = jobs.map((entry) => (record(entry) ?? {}) as JobView);
	const scope = count(jobs.length, "job", "jobs");
	return {
		outcome: partial
			? `Listed ${scope} on this page; another page is available.`
			: jobs.length
				? `Listed ${scope}.`
				: "No jobs.",
		body: entries
			.map((job) => [jobState(job), ...jobFacts(job)].filter(Boolean).join(" · "))
			.filter(Boolean)
			.join("\n"),
		details: partial ? [continuation({ action: "list", taskCursor: nextTaskCursor })] : undefined,
	};
}

function singleCopy(job: JobView, admitted: boolean, args: unknown): ResultCopy {
	const idOnCall = lineOf(job.id) === lineOf(record(args)?.id);
	// Admission clocks do not establish that the job process started.
	const facts = admitted ? jobFacts({ ...job, startedAt: undefined }, false) : jobFacts(job, !idOnCall);
	const error = jobError(job);
	return {
		outcome: jobOutcome(job, admitted),
		body: [
			...facts,
			...(job.status === "lost" ? ["Output is unavailable after host loss; the command was not run again."] : []),
			...(error ? [error] : []),
		].join("\n"),
	};
}

function resultText(result: AgentToolResult<unknown>): string {
	return textOf(
		result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n"),
	).trim();
}

function receiptCopy(details: unknown, args: unknown, admitted: boolean): ResultCopy | undefined {
	const data = record(details);
	if (!data) return undefined;
	if (Array.isArray(data.jobs)) return listCopy(data.jobs, data.nextTaskCursor);
	if (knownNumber(data.earliest)) return logsCopy(data, data.earliest, args);
	const job = record(data.job);
	return job && (lineOf(job.id) || jobState(job)) ? singleCopy(job, admitted, args) : undefined;
}

function resultCopy(result: AgentToolResult<unknown>, context: RenderContext, admitted: boolean): ResultCopy {
	const receipt = context.isError ? undefined : receiptCopy(result.details, context.args, admitted);
	if (receipt) return receipt;
	const [outcome, ...body] = resultText(result).split("\n");
	return {
		outcome: outcome || (context.isError ? "No diagnostic was retained." : "No job result was retained."),
		body: context.isError ? body.join("\n") : undefined,
		details: !context.isError && body.length ? [body.join("\n")] : undefined,
		color: context.isError ? "error" : undefined,
	};
}

function resultHidden(
	copy: ResultCopy,
	call: CallCopy,
	width: number,
	theme: Theme,
	bodyHidden: number,
): Hidden | undefined {
	return (
		bodyHidden ||
		callRows(call, width, theme, false).hidden ||
		(copy.details?.length || copy.limit || visibleWidth(copy.outcome) > width ? "details" : undefined)
	);
}

function resultEvidence(copy: ResultCopy, width: number, theme: Theme): string[] {
	const rows: string[] = [];
	if (copy.details?.length) {
		const color = copy.color ?? "toolOutput";
		rows.push("", ...copy.details.flatMap((line) => wrapped(line, width).map((row) => theme.fg(color, row))));
	}
	if (copy.limit) {
		const limit = theme.fg("warning", copy.limit);
		rows.push(...wrapped(limit, width));
	}
	return rows;
}

function renderResult(
	copy: ResultCopy,
	call: CallCopy,
	options: Options,
	theme: Theme,
	context: RenderContext,
): Component {
	if (context.state) context.state.jobsResult = true;
	return component((width) => {
		const expanded = options.expanded;
		const bodyColor = copy.color ?? "toolOutput";
		const body = wrapped(copy.body ?? "", width);
		const outcomeRows = expanded ? wrapped(copy.outcome, width) : [copy.outcome];
		const rows = [
			"",
			...outcomeRows.map((row) => theme.fg(copy.color ?? (options.isPartial ? "muted" : "toolOutput"), row)),
			...(expanded ? body.map((row) => theme.fg(bodyColor, row)) : []),
		];
		if (expanded) rows.push(...resultEvidence(copy, width, theme));
		else {
			const hidden = resultHidden(copy, call, width, theme, body.length);
			if (hidden) rows.push(...expansionHint(theme, context, width, hidden));
		}
		return rows.map((row) => clipRow(row, width));
	});
}

export function renderJobsCall(args: unknown, theme: Theme, context: RenderContext): Component {
	return renderCall(jobsCall(args), theme, context);
}

export function renderJobsResult(
	result: AgentToolResult<unknown>,
	options: Options,
	theme: Theme,
	context: RenderContext,
): Component {
	return renderResult(resultCopy(result, context, false), jobsCall(context.args), options, theme, context);
}

let nativeBash: ReturnType<typeof createBashToolDefinition> | undefined;

function nativeRenderers() {
	nativeBash ??= createBashToolDefinition(process.cwd());
	return nativeBash;
}

export function renderBashCall(args: unknown, theme: Theme, context: RenderContext): Component {
	const native = nativeRenderers().renderCall;
	if (record(args)?.background === true || !native) return renderCall(bashCall(args), theme, context);
	const child = native(args as never, theme, {
		...context,
		lastComponent: context.state.foregroundBashCall,
	} as NativeBashContext);
	context.state.foregroundBashCall = child;
	if (context.expanded) return child;
	return component((width) => {
		const rows = child.render(width);
		return rows.length > 1 ? [clipRow(`${(rows[0] ?? "").trimEnd()}…`, width)] : [...rows];
	});
}

function foregroundOutcome(text: string, partial: boolean, error: boolean, truncated: boolean): string {
	if (partial) return "Command running.";
	const lines = text ? text.split("\n") : [];
	if (!error) {
		if (truncated) return "Command finished; output truncated.";
		return lines.length
			? `Command finished; ${count(lines.length, "output line", "output lines")}.`
			: "Command finished without output.";
	}
	// Pi appends its command status after captured output, with a blank line between them.
	const tail = lines.at(-1) ?? "";
	const status =
		/^Command (exited with code -?\d+|timed out after \d+ seconds\b.*|aborted|terminated without an exit code)$/u;
	if (lines.at(-2) === "" && status.test(tail)) return `${tail.replace(/\.$/u, "")}.`;
	return lines.length === 1 ? tail : "Command failed.";
}

function foregroundResult(
	result: AgentToolResult<unknown>,
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context: RenderContext,
	native: NonNullable<ReturnType<typeof createBashToolDefinition>["renderResult"]>,
): Component {
	const child = native(result as never, { ...options, expanded: true }, theme, {
		...context,
		lastComponent: context.state.foregroundBashResult,
	} as NativeBashContext);
	context.state.foregroundBashResult = child;
	if (options.expanded) return child;
	const text = resultText(result);
	const details = record(result.details);
	const outcome = foregroundOutcome(
		text,
		options.isPartial,
		context.isError,
		record(details?.truncation)?.truncated === true,
	);
	const duration =
		!options.isPartial && knownNumber(context.durationMs) ? ` · Took ${formatDuration(context.durationMs)}` : "";
	const copy =
		theme.fg(options.isPartial ? "muted" : context.isError ? "error" : "toolOutput", outcome) +
		theme.fg("muted", duration);
	const evidence =
		Boolean(text && text !== outcome) ||
		Boolean(details?.truncation || details?.fullOutputPath || details?.fullOutputError);
	return component((width) => {
		const rows = ["", clipRow(copy, width)];
		const call = context.state.foregroundBashCall as Component | undefined;
		if (evidence || visibleWidth(copy) > width || (call?.render(width).length ?? 0) > 1)
			rows.push(...expansionHint(theme, context, width, "details"));
		return rows;
	});
}

export function renderBashResult(
	result: AgentToolResult<unknown>,
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context: RenderContext,
): Component {
	const admitted = Boolean(record(record(result.details)?.job));
	const native = nativeRenderers().renderResult;
	if (!admitted && record(context.args)?.background !== true && native)
		return foregroundResult(result, options, theme, context, native);
	const call =
		record(context.args)?.background === true || !nativeRenderers().renderCall
			? bashCall(context.args)
			: { name: "bash" };
	return renderResult(resultCopy(result, context, admitted), call, options, theme, context);
}

/**
 * The note of `jobs_yield` is the assistant's text to the operator, so it renders as an assistant text block
 * does: Markdown with the output padding and no default style, with no tool title, background or expansion.
 * Pi's self shell adds the blank row before it. The call draws the note; a replayed transcript that retained
 * only the result draws it from the result. A failed call adds its diagnostic after the note, as an assistant
 * error follows its text.
 */
function yieldNote(value: unknown, context: RenderContext): Component {
	return new Markdown(textOf(value).trim(), context.outputPad ?? 1, 0, getMarkdownTheme());
}

export function renderYieldCall(args: unknown, _theme: Theme, context: RenderContext): Component {
	return yieldNote(record(args)?.note, context);
}

export function renderYieldResult(
	result: AgentToolResult<unknown>,
	_options: Options,
	theme: Theme,
	context: RenderContext,
): Component {
	const shown = new Container();
	if (!textOf(record(context.args)?.note).trim()) shown.addChild(yieldNote(record(result.details)?.note, context));
	if (context.isError) {
		shown.addChild(new Spacer(1));
		shown.addChild(
			new Text(theme.fg("error", resultText(result) || "The turn did not end."), context.outputPad ?? 1, 0),
		);
	}
	return shown;
}
