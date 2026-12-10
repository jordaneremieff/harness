import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { InputError, inputObject } from "./input.ts";

export const USAGE_FILE = "access.jsonl";
export const MAX_WINDOW_DAYS = 30;
const MAX_OUTPUT_BYTES = 30 * 1024;

export type UsageStage = "tool_request" | "tool_result";
export type UsageOutcome = "requested" | "complete" | "partial" | "error";

export interface UsageEvent {
	day: string;
	resource: string;
	resourceClass: "inventory" | "governance" | "entry";
	stage: UsageStage;
	outcome: UsageOutcome;
	model?: string;
	reasoning?: string;
	digest?: string;
	piVersion?: string;
}

export interface UsageQuery {
	view?: "overview" | "revisions";
	windowDays?: number;
}

export interface OverviewRow {
	resource: string;
	resourceClass: string;
	requests: number;
	results: number;
	complete: number;
	errors: number;
}

export interface RevisionRow {
	day: string;
	resource: string;
	model: string;
	reasoning: string;
	stage: UsageStage;
	digest: string;
	count: number;
}

export interface UsageReport {
	schema: "pillars-usage-response";
	kind: "ok" | "error";
	view: "overview" | "revisions";
	windowDays: number;
	enabled: boolean;
	totalEvents: number;
	malformedLines: number;
	truncated: boolean;
	byResource?: OverviewRow[];
	rows: OverviewRow[] | RevisionRow[];
	code?: "invalid_input" | "store_unreadable";
	message?: string;
}

export const USAGE_TOOL_DESCRIPTION =
	'Read retained Pillars source-access counts from access.jsonl. Use {} for a 30-day overview, or {"view":"revisions","windowDays":7} for per-day model/revision counts. Counts reflect reads only, not doctrine application.';

export function utcDay(at = Date.now()): string {
	return new Date(at).toISOString().slice(0, 10);
}

export function parseUsageArgs(input: unknown): { view: "overview" | "revisions"; windowDays: number } {
	const args = inputObject(input, ["view", "windowDays"]);
	const hasView = Object.hasOwn(args, "view");
	const view = hasView ? args.view : "overview";
	if (view !== "overview" && view !== "revisions") {
		throw new InputError("view", view, 'Use "overview" or "revisions".');
	}
	const hasDays = Object.hasOwn(args, "windowDays");
	const windowDays = hasDays ? args.windowDays : MAX_WINDOW_DAYS;
	if (
		typeof windowDays !== "number" ||
		!Number.isInteger(windowDays) ||
		windowDays < 1 ||
		windowDays > MAX_WINDOW_DAYS
	) {
		throw new InputError("windowDays", windowDays, `Use an integer from 1 through ${MAX_WINDOW_DAYS}.`);
	}
	return { view, windowDays };
}

export function parseUsageCommand(input: string): { view: "overview" | "revisions"; windowDays: number } | undefined {
	const trimmed = input.trim();
	const match = /^(usage|revisions)(?:\s+--days\s+(\d{1,2}))?$/.exec(trimmed);
	if (!match) return undefined;
	const view = match[1] === "revisions" ? "revisions" : "overview";
	const windowDays = match[2] === undefined ? MAX_WINDOW_DAYS : Number(match[2]);
	if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > MAX_WINDOW_DAYS) return undefined;
	return { view, windowDays };
}

/** Append one small JSONL event atomically via O_APPEND; never touches legacy shard/lock files. */
export async function appendUsageEvent(dir: string, event: UsageEvent): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await appendFile(join(dir, USAGE_FILE), `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
}

function cutoffDay(windowDays: number, now = Date.now()): string {
	const start = new Date(now);
	start.setUTCHours(0, 0, 0, 0);
	start.setUTCDate(start.getUTCDate() - (windowDays - 1));
	return start.toISOString().slice(0, 10);
}

function isUsageEvent(value: unknown): value is UsageEvent {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const rec = value as Record<string, unknown>;
	return (
		typeof rec.day === "string" &&
		/^\d{4}-\d{2}-\d{2}$/.test(rec.day) &&
		typeof rec.resource === "string" &&
		typeof rec.stage === "string"
	);
}

function aggregateOverview(events: UsageEvent[]): OverviewRow[] {
	const map = new Map<string, OverviewRow>();
	for (const ev of events) {
		let row = map.get(ev.resource);
		if (!row) {
			row = {
				resource: ev.resource,
				resourceClass: ev.resourceClass ?? "entry",
				requests: 0,
				results: 0,
				complete: 0,
				errors: 0,
			};
			map.set(ev.resource, row);
		}
		if (ev.stage === "tool_request") row.requests += 1;
		else {
			row.results += 1;
			if (ev.outcome === "complete") row.complete += 1;
			if (ev.outcome === "error") row.errors += 1;
		}
	}
	return [...map.values()].sort(
		(a, b) => b.requests + b.results - (a.requests + a.results) || a.resource.localeCompare(b.resource),
	);
}

function aggregateRevisions(events: UsageEvent[]): RevisionRow[] {
	const map = new Map<string, RevisionRow>();
	for (const ev of events) {
		const model = ev.model ?? "unknown";
		const reasoning = ev.reasoning ?? "unknown";
		const digest = ev.digest ? ev.digest.slice(0, 12) : "unknown";
		const key = `${ev.day}|${ev.resource}|${model}|${reasoning}|${ev.stage}|${digest}`;
		let row = map.get(key);
		if (!row) {
			row = { day: ev.day, resource: ev.resource, model, reasoning, stage: ev.stage, digest, count: 0 };
			map.set(key, row);
		}
		row.count += 1;
	}
	return [...map.values()].sort(
		(a, b) => b.day.localeCompare(a.day) || b.count - a.count || a.resource.localeCompare(b.resource),
	);
}

function parseUsageLines(raw: string, minDay: string): { events: UsageEvent[]; malformedLines: number } {
	const events: UsageEvent[] = [];
	let malformedLines = 0;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsedLine = JSON.parse(trimmed) as unknown;
			if (!isUsageEvent(parsedLine)) malformedLines += 1;
			else if (parsedLine.day >= minDay) events.push(parsedLine);
		} catch {
			malformedLines += 1;
		}
	}
	return { events, malformedLines };
}

function usageError(
	view: "overview" | "revisions",
	windowDays: number,
	enabled: boolean,
	code: "invalid_input" | "store_unreadable",
	message: string,
): UsageReport {
	return {
		schema: "pillars-usage-response",
		kind: "error",
		view,
		windowDays,
		enabled,
		totalEvents: 0,
		malformedLines: 0,
		truncated: false,
		rows: [],
		code,
		message,
	};
}

export async function readUsageReport(
	dir: string,
	query: UsageQuery,
	options: { collectionEnabled?: boolean; now?: number } = {},
): Promise<UsageReport> {
	const enabled = options.collectionEnabled ?? true;
	let parsed: { view: "overview" | "revisions"; windowDays: number };
	try {
		parsed = parseUsageArgs(query);
	} catch (error) {
		return usageError(
			"overview",
			MAX_WINDOW_DAYS,
			enabled,
			"invalid_input",
			error instanceof Error ? error.message : "Invalid arguments.",
		);
	}

	let raw = "";
	try {
		raw = await readFile(join(dir, USAGE_FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			return usageError(parsed.view, parsed.windowDays, enabled, "store_unreadable", "Unable to read access.jsonl.");
		}
	}

	const { events, malformedLines } = parseUsageLines(raw, cutoffDay(parsed.windowDays, options.now));
	const rows = parsed.view === "overview" ? aggregateOverview(events) : aggregateRevisions(events);
	const maxRows = 120;
	const limited = rows.slice(0, maxRows);
	return {
		schema: "pillars-usage-response",
		kind: "ok",
		view: parsed.view,
		windowDays: parsed.windowDays,
		enabled,
		totalEvents: events.length,
		malformedLines,
		truncated: rows.length > maxRows,
		...(parsed.view === "overview" ? { byResource: limited as OverviewRow[] } : {}),
		rows: limited,
	};
}

export function formatUsageJson(report: UsageReport): string {
	return JSON.stringify(report);
}

export function formatUsageReport(report: UsageReport): string {
	if (report.kind === "error") {
		return JSON.stringify({ schema: report.schema, kind: "error", code: report.code, message: report.message });
	}
	const lines = [
		`Pillars access ${report.view} (last ${report.windowDays} UTC day${report.windowDays === 1 ? "" : "s"}): ${report.totalEvents} events${report.enabled ? "" : " (collection disabled)"}${report.malformedLines ? `, ${report.malformedLines} malformed lines skipped` : ""}.`,
	];
	if (report.rows.length === 0) {
		lines.push("No access events recorded in this window.");
		return lines.join("\n");
	}
	if (report.view === "overview") {
		lines.push("", "| Resource | Requests | Results | Complete | Errors |", "|---|---:|---:|---:|---:|");
		for (const row of report.rows as OverviewRow[]) {
			lines.push(`| ${row.resource} | ${row.requests} | ${row.results} | ${row.complete} | ${row.errors} |`);
		}
	} else {
		lines.push("", "| Day | Resource | Stage | Model | Reasoning | Digest | Count |", "|---|---|---|---|---|---|---:|");
		for (const row of report.rows as RevisionRow[]) {
			lines.push(
				`| ${row.day} | ${row.resource} | ${row.stage} | ${row.model} | ${row.reasoning} | ${row.digest} | ${row.count} |`,
			);
		}
	}
	if (report.truncated) lines.push("", "Results truncated to top 120 rows; narrow windowDays for fewer rows.");
	let text = lines.join("\n");
	if (Buffer.byteLength(text, "utf8") > MAX_OUTPUT_BYTES) {
		text = `${text.slice(0, MAX_OUTPUT_BYTES - 64)}\n... [truncated]`;
	}
	return text;
}
