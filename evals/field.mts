import { constants, type Dirent, type Stats } from "node:fs";
import { type FileHandle, lstat, open, opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { buildContextEntries, CURRENT_SESSION_VERSION, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { AssistantEntry, type EntryRecord, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { durableSessions, readFully } from "./durable-field.mts";
import { type Call, type Choice, type Expectation, route, structuralMatch } from "./expectation.mts";

const MIB = 1024 * 1024;
const MAX_VISITS = 8192;
const MAX_FILES = 512;
const MAX_ENTRIES = 20000;
const MAX_FILE_BYTES = 16 * MIB;
const isFieldFile = (path: string) => path.endsWith(".jsonl") || path.endsWith(".sqlite");
const hasRecoveryData = (path: string) => path.endsWith(".sqlite-wal") || path.endsWith(".sqlite-journal");
export const cohortLabels = ["a", "b", "c"] as const;
type Label = (typeof cohortLabels)[number];
type Cohort = "all" | Label;
export interface FieldOptions {
	source?: string;
	files?: readonly string[];
	period: string;
	expectations: readonly Expectation[];
	cohorts?: readonly { provider: string; model: string; cohort: Label }[];
}

export function fieldPeriod(period: string) {
	if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(period)) throw new Error("Invalid UTC field month");
	const from = `${period}-01`;
	const end = Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)), 1);
	return { from, until: new Date(end).toISOString().slice(0, 10), start: Date.parse(from), end };
}

export function fieldManifest(expectations: readonly Expectation[]) {
	const ids = new Set(expectations.map((e) => e.id));
	if (ids.size > 32 || ids.size !== expectations.length || ![...ids].every((id) => /^[a-z][a-z0-9-]{0,63}$/.test(id))) {
		throw new Error("Invalid trusted field declarations");
	}
	return expectations.filter((e) => !e.rareCritical && typeof e.field === "function");
}

type Discovery = { directories: string[]; files: Set<string>; companions: string[] };

function classify(entry: Dirent, path: string, nested: boolean, found: Discovery) {
	if (isFieldFile(path) || hasRecoveryData(path)) {
		if (!entry.isFile()) throw new Error();
		if (isFieldFile(path)) found.files.add(path);
		else found.companions.push(path);
	} else if (nested && entry.isDirectory()) found.directories.push(path);
}

async function discover(source: string) {
	const found: Discovery = { directories: [source], files: new Set(), companions: [] };
	let visits = 0;
	for (const directory of found.directories) {
		if (!(await lstat(directory)).isDirectory()) throw new Error();
		for await (const entry of await opendir(directory)) {
			if (++visits > MAX_VISITS) throw new Error();
			classify(entry, join(directory, entry.name), directory === source, found);
		}
	}
	if (found.companions.some((path) => !found.files.has(path.slice(0, path.lastIndexOf("-"))))) throw new Error();
	return [...found.files].sort();
}

type Range = ReturnType<typeof fieldPeriod>;
type Budget = { files: number; bytes: number };
const decoder = new TextDecoder("utf-8", { fatal: true });

function retained(body: string): SessionEntry[] {
	const lines = body ? body.split("\n") : [];
	if (lines.length > MAX_ENTRIES) throw new Error();
	const byId = new Map<string, SessionEntry>();
	for (const line of lines) {
		const entry = JSON.parse(line) as SessionEntry;
		if (typeof entry.id !== "string" || !entry.id || byId.has(entry.id)) throw new Error();
		const parent = entry.parentId === null ? undefined : byId.get(entry.parentId);
		const time = Date.parse(entry.timestamp);
		if (!Number.isFinite(time) || (entry.parentId !== null && (!parent || Date.parse(parent.timestamp) > time)))
			throw new Error();
		byId.set(entry.id, entry);
	}
	// Pi projects the latest compaction first. Field events use the original retained order, without context edits.
	const entries = [...byId.values()];
	const visible = new Set(buildContextEntries(entries, undefined, byId));
	return entries.filter((entry) => visible.has(entry));
}

async function snapshot(file: FileHandle, before: Stats, range: Range, budget: Budget) {
	const lead = Buffer.alloc(Math.min(4096, before.size));
	budget.bytes -= lead.length;
	if (budget.bytes < 0) throw new Error();
	await readFully(file, lead);
	const newline = lead.indexOf(10);
	if (newline < 0) throw new Error();
	const header = JSON.parse(decoder.decode(lead.subarray(0, newline)));
	if (header.type !== "session" || header.version !== CURRENT_SESSION_VERSION || header.parentSession !== undefined)
		return null;
	const created = Date.parse(header.timestamp);
	if (!Number.isFinite(created) || typeof header.id !== "string" || !header.id) throw new Error();
	if (created < range.start || created >= range.end) return null;
	budget.files++;
	budget.bytes -= before.size - lead.length;
	if (budget.files > MAX_FILES || before.size > MAX_FILE_BYTES || budget.bytes < 0) throw new Error();
	const bytes = Buffer.alloc(before.size);
	lead.copy(bytes);
	await readFully(file, bytes, lead.length);
	const after = await file.stat();
	if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
		throw new Error();
	return {
		id: header.id as string,
		entries: retained(decoder.decode(bytes.subarray(newline + 1, bytes.lastIndexOf(10)))),
	};
}

async function ordinary(path: string, range: Range, budget: Budget) {
	if (!path.endsWith(".jsonl")) throw new Error();
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile()) throw new Error();
		return await snapshot(file, info, range, budget);
	} finally {
		await file.close();
	}
}

function cohortLookup(assignments: FieldOptions["cohorts"]) {
	const key = (provider: string, model: string) => JSON.stringify([provider, model]);
	const map = new Map<string, Label>();
	if (assignments && assignments.length > 128) throw new Error();
	for (const { provider, model, cohort } of assignments ?? []) {
		const id = key(provider, model);
		if (
			typeof provider !== "string" ||
			!provider ||
			typeof model !== "string" ||
			!model ||
			!cohortLabels.includes(cohort) ||
			map.has(id)
		)
			throw new Error();
		map.set(id, cohort);
	}
	return (provider: string, model: string): Cohort | undefined =>
		assignments === undefined ? "all" : map.get(key(provider, model));
}

type Event = Pick<Choice, "calls" | "results"> & {
	notice?: string;
	cohort: Cohort;
	cost: number | undefined;
	complete: boolean;
};
type Lookup = ReturnType<typeof cohortLookup>;
function addResult(pending: Map<string | undefined, string>, results: Choice["results"], msg: ToolResultMessage) {
	if (pending.get(msg.toolCallId) !== msg.toolName || typeof msg.isError !== "boolean") return false;
	pending.delete(msg.toolCallId);
	const text = msg.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	results.push({ name: msg.toolName, callId: msg.toolCallId, error: msg.isError, text });
	return true;
}

function paired(entries: SessionEntry[], start: number, calls: Call[], end: number): Choice["results"] {
	const pending = new Map(calls.map((call) => [call.id, call.name]));
	const results: Choice["results"] = [];
	for (let i = start; i < entries.length && pending.size; i++) {
		const entry = entries[i];
		if (entry.type !== "message" || entry.message.role !== "toolResult" || Date.parse(entry.timestamp) >= end) break;
		if (!addResult(pending, results, entry.message)) break;
	}
	return results;
}

function decision(msg: Extract<SessionEntry, { type: "message" }>["message"], cohortOf: Lookup) {
	if (msg.role !== "assistant") return null;
	const cohort = cohortOf(msg.provider, msg.model);
	if (!cohort || (msg.stopReason !== "toolUse" && msg.stopReason !== "stop")) return null;
	const calls: Call[] = msg.content
		.filter((part) => part.type === "toolCall")
		.map((part) => ({
			id: part.id,
			name: part.name,
			args: part.arguments,
			batch: 0,
		}));
	return { cohort, calls, cost: msg.usage?.cost?.total };
}

const breaksNotice = (type: SessionEntry["type"]) => type === "compaction" || type === "branch_summary";
function* events(entries: SessionEntry[], range: Range, cohortOf: Lookup): Generator<Event> {
	let notice: string | undefined;
	for (const [i, entry] of entries.entries()) {
		const time = Date.parse(entry.timestamp);
		if (time < range.start || time >= range.end) continue;
		if (entry.type === "custom_message") {
			notice = entry.customType;
			continue;
		}
		if (breaksNotice(entry.type)) notice = undefined;
		if (entry.type !== "message") continue;
		const { message } = entry;
		const batch = decision(message, cohortOf);
		if (batch) {
			const results = paired(entries, i + 1, batch.calls, range.end);
			yield { ...batch, notice, results, complete: results.length === batch.calls.length };
		}
		if (message.role === "user" || message.role === "assistant") notice = undefined;
	}
}

function durableResults(entries: EntryRecord[], start: number, calls: Call[], range: Range): Choice["results"] {
	const pending = new Map(calls.map((call) => [call.id, call.name]));
	const results: Choice["results"] = [];
	for (let i = start; i < entries.length && pending.size; i++) {
		const entry = entries[i];
		if (entry.head !== undefined) break;
		if (!ToolResultEntry.is(entry)) {
			// Passive application entries can commit while a native tool runs.
			if (entry.model?.length) break;
			continue;
		}
		const msg = entry.model?.[0];
		if (msg?.role !== "toolResult" || entry.model?.length !== 1) throw new Error();
		if (msg.timestamp < range.start || msg.timestamp >= range.end || !addResult(pending, results, msg)) break;
	}
	return results;
}

function durableEvent(
	entries: EntryRecord[],
	index: number,
	range: Range,
	cohortOf: Lookup,
	entry: EntryRecord,
	notice: string | undefined,
): Event | undefined {
	const msg = entry.model?.[0];
	if (msg?.role !== "assistant" || entry.model?.length !== 1) throw new Error();
	if (msg.timestamp < range.start || msg.timestamp >= range.end) return undefined;
	const batch = decision(msg, cohortOf);
	if (!batch) return undefined;
	const results = durableResults(entries, index + 1, batch.calls, range);
	return { ...batch, notice, results, complete: results.length === batch.calls.length };
}

function durableNotice(entry: EntryRecord, time: number, range: Range): string | undefined {
	// Native application notices have their own entry kind; ordinary user prose is not a notice.
	return !UserEntry.is(entry) && time >= range.start && time < range.end ? entry.kind : undefined;
}

function* durableEvents(entries: EntryRecord[], range: Range, cohortOf: Lookup): Generator<Event> {
	let notice: string | undefined;
	for (const [i, entry] of entries.entries()) {
		if (entry.head !== undefined) {
			notice = undefined;
			continue;
		}
		const msg = entry.model?.[0];
		if (AssistantEntry.is(entry)) {
			const event = durableEvent(entries, i, range, cohortOf, entry, notice);
			if (event) yield event;
			notice = undefined;
		} else if (msg?.role === "user") {
			notice = durableNotice(entry, msg.timestamp, range);
		}
	}
}

type RouteCounts = Record<Exclude<ReturnType<typeof route>, "unknown">, number>;
// Index by check (false, true, unknown), then recorded USD (under 0.10, at least 0.10, unknown).
export type FieldRow = {
	symbol: string;
	cohort: Cohort;
	population: number;
	joint: number[];
	/** Local only. `none` means neither route matched the observed batch, not that neither route applied. */
	routes: RouteCounts | null;
};
export interface FieldReport {
	readonly period: string;
}
const reports = new WeakMap<FieldReport, { expectations: readonly Expectation[]; rows: FieldRow[] }>();
export function fieldRows(report: FieldReport, period: string, expectations: readonly Expectation[]) {
	const data = reports.get(report);
	if (
		!data ||
		report.period !== period ||
		data.expectations.length !== expectations.length ||
		!data.expectations.every((e, i) => e === expectations[i])
	)
		throw new Error("Field result does not match the trusted declarations and month");
	return structuredClone(data.rows);
}

function mark(e: Expectation, event: Event) {
	const match = structuralMatch(e, event);
	if (match === "unmatched") return undefined;
	const choice = { calls: event.calls, results: e.fieldEvidence === "call" ? [] : event.results };
	const cost = event.cost;
	const band = typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0 ? 2 : Number(cost >= 0.1);
	const observed = match !== "unknown" && e.alternative ? route(match === "marked", e.alternative(choice)) : "unknown";
	return { index: (match === "unknown" ? 2 : Number(match === "marked")) * 3 + band, observed };
}

type Sheet = { row: FieldRow; declaration: Expectation };
function observe(rows: Sheet[], trace: Generator<Event>) {
	const observed = new Map<FieldRow, NonNullable<ReturnType<typeof mark>>>();
	const present = new Set<Cohort>();
	for (const event of trace) {
		present.add(event.cohort);
		if (event.calls.length === 0 && !event.notice) continue;
		for (const { row, declaration } of rows) {
			if (row.cohort !== event.cohort || observed.has(row)) continue;
			const choice = mark(declaration, event);
			if (choice !== undefined) observed.set(row, choice);
		}
	}
	for (const { row } of rows) row.population += Number(present.has(row.cohort));
	for (const [row, mark] of observed) count(row, mark);
}

function count(row: FieldRow, { index, observed }: NonNullable<ReturnType<typeof mark>>) {
	row.joint[index]++;
	if (observed === "unknown") return;
	row.routes ??= { feature: 0, "by-hand": 0, mixed: 0, none: 0 };
	row.routes[observed]++;
}

async function selectFiles({ source, files }: FieldOptions) {
	if (source && files === undefined) return discover(source);
	if (source !== undefined || !files || files.length > MAX_FILES) throw new Error();
	return [...new Set(files)].sort();
}

type Seen = { ordinary: Set<string>; durable: Set<string> };

async function durableFile(
	path: string,
	options: FieldOptions,
	range: Range,
	cohortOf: Lookup,
	sheet: Sheet[],
	seen: Seen,
	budget: Budget,
) {
	if (++budget.files > MAX_FILES) throw new Error();
	const limits = { bytes: MAX_FILE_BYTES, entries: MAX_ENTRIES, conversations: MAX_FILES };
	const spend = (bytes: number) => {
		budget.bytes -= bytes;
		if (budget.bytes < 0) throw new Error();
	};
	const sessions = durableSessions(path, options.source ?? dirname(path), range, limits, spend);
	for await (const session of sessions) {
		if (seen.durable.has(session.id)) continue;
		seen.durable.add(session.id);
		observe(sheet, durableEvents(session.entries, range, cohortOf));
	}
}

export async function collectField(options: FieldOptions): Promise<FieldReport> {
	try {
		const expectations = fieldManifest(options.expectations);
		const range = fieldPeriod(options.period);
		const cohortOf = cohortLookup(options.cohorts);
		const cohorts: readonly Cohort[] = options.cohorts === undefined ? ["all"] : cohortLabels;
		const sheet = expectations.flatMap((declaration) =>
			cohorts.map(
				(cohort): Sheet => ({
					declaration,
					row: { symbol: declaration.id, cohort, population: 0, joint: Array(9).fill(0), routes: null },
				}),
			),
		);
		const seen: Seen = { ordinary: new Set(), durable: new Set() };
		const budget = { bytes: 256 * MIB, files: 0 };
		for (const path of sheet.length ? await selectFiles(options) : []) {
			if (path.endsWith(".sqlite")) {
				await durableFile(path, options, range, cohortOf, sheet, seen, budget);
				continue;
			}
			const session = await ordinary(path, range, budget);
			if (!session || seen.ordinary.has(session.id)) continue;
			seen.ordinary.add(session.id);
			observe(sheet, events(session.entries, range, cohortOf));
		}
		const report = Object.freeze({ period: options.period });
		reports.set(report, { expectations: [...options.expectations], rows: sheet.map(({ row }) => row) });
		return report;
	} catch {
		throw new Error("Local field collection did not complete");
	}
}
