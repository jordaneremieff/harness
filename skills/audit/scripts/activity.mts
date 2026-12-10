import { constants, type BigIntStats, type Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, open, opendir, readFile, realpath, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as ObjectValue) : {};
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.length > 0 ? value : undefined;
const fields = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"] as const;
export const defaults = {
	visits: 65536,
	files: 16384,
	bytes: 268435456,
	records: 500000,
	recordBytes: 2097152,
	seconds: 60,
	groups: 20,
	refs: 3,
};
type Limits = typeof defaults;
export type StoreKind = "primary" | "durable" | "native";
const storeKinds: StoreKind[] = ["primary", "durable", "native"];
export type Filters = { stores: StoreKind[]; sources: string[]; tools: string[]; models: string[] };
export type Options = {
	agentDir: string;
	agentSessionsDir: string;
	from: number;
	to: number;
	limits: Limits;
	filters?: Filters;
	resume?: string;
	/** On resume, a `--groups` bound that replaces the one the collection started with. */
	groups?: number;
};

type Tokens = Record<(typeof fields)[number], number>;
function blankTokens(): Tokens {
	return Object.fromEntries(fields.map((key) => [key, 0])) as Tokens;
}
function usageSum() {
	return {
		records: 0,
		missing: 0,
		tokens: blankTokens(),
		missingTokenFields: blankTokens(),
		costRecords: 0,
		missingCost: 0,
		cost: 0,
	};
}
type UsageSum = ReturnType<typeof usageSum>;
/** Adds one usage carrier; an empty or absent object is unknown usage, never zero. */
function addUsage(sum: UsageSum, value: unknown) {
	const usage = object(value);
	if (Object.keys(usage).length === 0) {
		sum.missing++;
		return;
	}
	sum.records++;
	for (const key of fields) {
		if (finite(usage[key])) sum.tokens[key] += usage[key];
		else sum.missingTokenFields[key]++;
	}
	const cost = object(usage.cost).total;
	if (finite(cost)) {
		sum.costRecords++;
		sum.cost += cost;
	} else sum.missingCost++;
}
/** Rounds the reported cost so that summation order across resumed runs cannot change printed figures. */
const rounded = (sum: UsageSum): UsageSum => ({ ...sum, cost: Math.round(sum.cost * 1e9) / 1e9 });
function mergeUsage(into: UsageSum, from: UsageSum) {
	for (const key of ["records", "missing", "costRecords", "missingCost", "cost"] as const) into[key] += from[key];
	for (const [target, source] of [
		[into.tokens, from.tokens],
		[into.missingTokenFields, from.missingTokenFields],
	]) {
		for (const key of fields) target[key] += source[key];
	}
}
function units() {
	return {
		topLevelToolCalls: 0,
		responseToolCalls: 0,
		toolResults: 0,
		errorToolResults: 0,
		nestedCodemodeCalls: 0,
		nestedErrorCalls: 0,
		nestedToolTasks: 0,
		generationStarts: 0,
		compactionStarts: 0,
		modelResponses: 0,
		errorResponses: 0,
		abortedResponses: 0,
		codemodeResultsWithoutCalls: 0,
		malformedNestedCalls: 0,
		duplicateNestedCalls: 0,
	};
}
type Units = ReturnType<typeof units>;
function coverage() {
	return {
		storesVisited: 0,
		directoriesVisited: 0,
		directoryEntriesVisited: 0,
		filesVisited: 0,
		filesBeforeWindow: 0,
		filesRead: 0,
		filesSkipped: 0,
		filesUnreadable: 0,
		directoriesUnreadable: 0,
		directoriesSkipped: 0,
		entriesIgnored: 0,
		catalogRead: 0,
		catalogUnavailable: 0,
		bytesRead: 0,
		recordsRead: 0,
		rowsScanned: 0,
		malformedRecords: 0,
		unsupportedRecords: 0,
		missingTimestamps: 0,
		outsideWindow: 0,
		olderRecordStops: 0,
		outOfOrderRecords: 0,
		attributionGaps: 0,
		changedFiles: 0,
		trailingFragments: 0,
		ledgerDocuments: 0,
		ledgerUnsupported: 0,
		runs: 0,
		capsReached: [] as string[],
		discoveryComplete: true,
	};
}
type Coverage = ReturnType<typeof coverage>;

/** Store index, source index, `byte, entryId` for JSONL or `conversationId, entryId` for Durable, then record time. */
type Ref = [number, number, number, number | string | null, number];
type ToolRow = {
	calls: number;
	results: number;
	errorResults: number;
	nestedCalls: number;
	nestedErrors: number;
	callRefs: Ref[];
	errorRefs: Ref[];
};
type ModelRow = {
	cache: ReturnType<typeof modelCache>;
	responses: number;
	errorResponses: number;
	abortedResponses: number;
	usage: UsageSum;
	refs: Ref[];
	errorRefs: Ref[];
};
type SessionRow = {
	responses: number;
	toolCalls: number;
	errorResults: number;
	nestedCalls: number;
	responseUsage: UsageSum;
	otherUsage: UsageSum;
	first: number;
	last: number;
	firstRef: Ref;
	refs: Ref[];
};
type Repeat = { tool: string; times: number[]; errorTimes: number[]; refs: Ref[] };
/** Per session: call key to `[fingerprint, tool, time, ref]`, and call key to error flag of its result. */
type Pairing = { calls: Map<string, [string, string, number, Ref]>; results: Map<string, boolean> };
type JsonlCursor = {
	snapshotSize: number;
	end: number;
	atEnd: boolean;
	skipping: boolean;
	lastTime: number | null;
	expectedParent?: string | null;
};
type SqliteCursor = {
	maxTasks: number;
	maxEntries: number;
	phase: "tasks" | "entries" | "ledger";
	below: number | null;
};
type Source = {
	path: string;
	ino: number;
	stamp: string;
	mtimeMs: number;
	status: "pending" | "partial" | "done" | "unreadable" | "changed" | "oversized";
	inWindow: number;
	cursor?: JsonlCursor | SqliteCursor;
	pairing?: Pairing;
	frontiers?: Map<string, Frontier>;
	changeNoted?: boolean;
};
type StoreState = { kind: StoreKind; roots: string[]; units: Units; coverage: Coverage; sources: Source[] };
const breakTotals = () => ({ breaks: 0, rebilled: 0, cost: 0, costMissing: 0 });
type BreakTotals = ReturnType<typeof breakTotals>;
type Cause = BreakTotals & { model: string; cause: string; refs: Ref[] };
const comparisons = () => ({ following: 0, eligible: 0, hits: 0, breaks: 0, other: 0 });
const modelCache = () => ({ ...breakTotals(), ...comparisons(), hitRebilled: 0, usageMissing: 0 });
type Patch = ReturnType<typeof comparisons> & { model: string; patch: string; refs: Ref[] };
type PromptUsage = { read: number; rebilled: number; cost: number | null };
type Outcome = "hits" | "breaks" | "other";
type Following = {
	model: string;
	ref: Ref;
	time: number | null;
	usage?: PromptUsage;
	compaction?: true;
	modelChange?: true;
	thinking?: true;
	sections?: string[] | null;
	toolsAdded?: true;
	toolsRemoved?: true;
};
type ContextHead = { chars: number; later: number; ref: Ref };
type Frontier = { later: number; next?: Following; head?: ContextHead };
type ContextWeight = { count: number; chars: number; images: number; weight: number; refs: Ref[] };
type SkillRow = { commands: number; reads: number; refs: Ref[] };
type State = {
	version: 4;
	from: number;
	to: number;
	filters: Filters;
	refs: number;
	groups: number;
	skills: Map<string, SkillRow>;
	stores: StoreState[];
	tools: Map<string, ToolRow>;
	models: Map<string, ModelRow>;
	usage: Map<string, UsageSum>;
	withoutUsage: Map<string, number>;
	ledger: { models: Map<string, UsageSum>; tools: Map<string, UsageSum>; storages: number };
	sessions: Map<string, SessionRow>;
	repetition: {
		keys: Map<string, Repeat>;
		fingerprints: number;
		callsWithoutResult: number;
		resultsWithoutCall: number;
	};
	cache: { causes: Map<string, Cause>; patches: Map<string, Patch> };
	context: Map<string, ContextWeight>;
	changes: Array<{ path: string; change: string }>;
};
type Ctx = {
	state: State;
	store: StoreState;
	storeIndex: number;
	sourceIndex: number;
	source: Source;
	limits: Limits;
	deadline: number;
	run: { records: number; bytes: number };
	/** Budgets reached in this run; `capsReached` keeps every cap the whole collection reached. */
	runCaps: Set<string>;
};

function cap(c: Coverage, name: string) {
	if (!c.capsReached.includes(name)) c.capsReached.push(name);
}
function runCap(x: Ctx, name: string) {
	cap(x.store.coverage, name);
	x.runCaps.add(name);
}
function stamp(value: unknown): number {
	return typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
}
function place(value: unknown, state: State): "in" | "newer" | "older" | "missing" {
	const time = stamp(value);
	if (!Number.isFinite(time)) return "missing";
	return time < state.from ? "older" : time >= state.to ? "newer" : "in";
}
function exhausted(x: Ctx) {
	if (Date.now() >= x.deadline) runCap(x, "seconds");
	if (x.run.bytes >= x.limits.bytes) runCap(x, "bytes");
	if (x.run.records >= x.limits.records) runCap(x, "records");
	return ["seconds", "bytes", "records"].some((key) => x.runCaps.has(key));
}
const selected = (list: string[], value: string) => list.length === 0 || list.includes(value);
function compareRefs(a: Ref, b: Ref) {
	return b[4] - a[4] || a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || String(a[3]).localeCompare(String(b[3]));
}
/** Keeps the newest `n` distinct references, so the kept set does not depend on reading order. */
function pushRef(list: Ref[], ref: Ref, n: number) {
	if (list.some((item) => compareRefs(item, ref) === 0)) return;
	list.push(ref);
	list.sort(compareRefs);
	if (list.length > n) list.length = n;
}
function toolRow(x: Ctx, name: string) {
	let row = x.state.tools.get(name);
	if (!row) {
		row = { calls: 0, results: 0, errorResults: 0, nestedCalls: 0, nestedErrors: 0, callRefs: [], errorRefs: [] };
		x.state.tools.set(name, row);
	}
	return row;
}
function modelRow(x: Ctx, name: string) {
	let row = x.state.models.get(name);
	if (!row) {
		row = {
			cache: modelCache(),
			responses: 0,
			errorResponses: 0,
			abortedResponses: 0,
			usage: usageSum(),
			refs: [],
			errorRefs: [],
		};
		x.state.models.set(name, row);
	}
	return row;
}
function category(x: Ctx, name: string) {
	let sum = x.state.usage.get(name);
	if (!sum) {
		sum = usageSum();
		x.state.usage.set(name, sum);
	}
	return sum;
}
/** One row per JSONL session file or Durable conversation; every counted record marks its first and last instants. */
function sessionRow(x: Ctx, r: At) {
	let row = x.state.sessions.get(r.session);
	if (!row) {
		row = {
			responses: 0,
			toolCalls: 0,
			errorResults: 0,
			nestedCalls: 0,
			responseUsage: usageSum(),
			otherUsage: usageSum(),
			first: r.time,
			last: r.time,
			firstRef: r.ref,
			refs: [],
		};
		x.state.sessions.set(r.session, row);
	}
	if (r.time < row.first || (r.time === row.first && compareRefs(r.ref, row.firstRef) > 0)) {
		row.first = r.time;
		row.firstRef = r.ref;
	}
	if (r.time > row.last) row.last = r.time;
	pushRef(row.refs, r.ref, x.state.refs);
	return row;
}
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, canonical((value as ObjectValue)[key])]),
	);
}
/** Fingerprint of a tool name and its canonical arguments. Arguments themselves never leave this function. */
function fingerprint(name: string, args: unknown) {
	return createHash("sha256")
		.update(name)
		.update("\0")
		.update(JSON.stringify(canonical(args ?? null)) ?? "")
		.digest("hex")
		.slice(0, 16);
}
function pairing(x: Ctx) {
	x.source.pairing ??= { calls: new Map(), results: new Map() };
	return x.source.pairing;
}
type At = { session: string; ref: Ref; time: number; durable: boolean };
function frontier(x: Ctx, session: string): Frontier {
	x.source.frontiers ??= new Map();
	const rows = x.source.frontiers;
	let row = rows.get(session);
	if (!row) {
		row = { later: 0 };
		rows.set(session, row);
	}
	return row;
}
function breakPath(x: Ctx, session: string) {
	const next = x.source.frontiers?.get(session)?.next;
	if (next) notePatches(x.state, next);
	if (x.source.frontiers?.delete(session)) x.store.coverage.attributionGaps++;
}
function eventFacts(pending: Following): string[] {
	return [
		...(pending.compaction ? ["compaction"] : []),
		...(pending.modelChange ? ["model"] : []),
		...(pending.thinking ? ["thinking"] : []),
		...(pending.sections === null
			? ["sections:many"]
			: pending.sections?.length
				? [`sections:${[...pending.sections].sort().join("+")}`]
				: []),
		...(pending.toolsAdded ? ["toolsAdded"] : []),
		...(pending.toolsRemoved ? ["toolsRemoved"] : []),
	];
}
function idleCause(start: unknown, duration: unknown, following: number | null): string {
	if (!finite(start) || !finite(duration) || following === null) return "idle:unknown";
	const gap = following - (start + duration);
	if (gap < 0) return "idle:unknown";
	return gap < 300000 ? "idle:<5m" : gap <= 3600000 ? "idle:5-60m" : "idle:>60m";
}
/** A selected response can follow a patch even when no previous prompt supports a comparison. */
function notePatches(state: State, next: Following, outcome?: Outcome) {
	const patches = next.sections === null ? ["sections:many"] : (next.sections ?? []).map((name) => `section:${name}`);
	if (next.toolsAdded) patches.push("toolsAdded");
	if (next.toolsRemoved) patches.push("toolsRemoved");
	for (const patch of patches) {
		const key = JSON.stringify([next.model, patch]);
		const row = state.cache.patches.get(key) ?? { model: next.model, patch, ...comparisons(), refs: [] };
		row.following++;
		if (outcome !== undefined) {
			row.eligible++;
			row[outcome]++;
			if (outcome === "breaks") pushRef(row.refs, next.ref, state.refs);
		}
		state.cache.patches.set(key, row);
	}
}
function notePair(x: Ctx, next: Following, usage: PromptUsage, prompt: number, m: ObjectValue): Outcome | undefined {
	const model = modelRow(x, next.model).cache;
	model.following++;
	if (prompt <= 20000) return undefined;
	const outcome = usage.read >= prompt / 2 ? "hits" : usage.rebilled > 10000 ? "breaks" : "other";
	model.eligible++;
	model[outcome]++;
	if (outcome === "hits") model.hitRebilled += usage.rebilled;
	if (outcome === "breaks") {
		const cause = eventFacts(next).join("+") || idleCause(m.timestamp, m.durationMs, next.time);
		const key = JSON.stringify([next.model, cause]);
		const row = x.state.cache.causes.get(key) ?? { model: next.model, cause, ...breakTotals(), refs: [] };
		row.breaks++;
		for (const totals of [row, model]) {
			totals.rebilled += usage.rebilled;
			if (usage.cost === null) totals.costMissing++;
			else totals.cost += usage.cost;
		}
		pushRef(row.refs, next.ref, x.state.refs);
		x.state.cache.causes.set(key, row);
	}
	return outcome;
}
function measuredPrompt(value: unknown): PromptUsage | undefined {
	const u = object(value);
	if (!finite(u.input) || !finite(u.cacheRead) || !finite(u.cacheWrite)) return undefined;
	const cost = object(u.cost);
	return {
		read: u.cacheRead,
		rebilled: u.input + u.cacheWrite,
		cost: finite(cost.input) && finite(cost.cacheWrite) ? cost.input + cost.cacheWrite : null,
	};
}
/** Both stores scan backwards. The following response carries only the intervening facts it needs for one comparison. */
function observeResponse(m: ObjectValue, r: At, x: Ctx, model: string, included: boolean) {
	const state = frontier(x, r.session),
		next = state.next;
	delete state.next;
	const measured = included ? measuredPrompt(m.usage) : undefined;
	const usage = text(m.model) && text(m.provider) ? measured : undefined;
	if (next) {
		const outcome =
			next.usage && next.model === model && usage
				? notePair(x, next, next.usage, usage.rebilled + usage.read, m)
				: undefined;
		notePatches(x.state, next, outcome);
	}
	delete state.head;
	if (!included) return;
	state.later++;
	if (!measured) modelRow(x, model).cache.usageMissing++;
	state.next = { model, ref: r.ref, time: finite(m.timestamp) ? m.timestamp : null, usage };
}
function observeSystem(m: ObjectValue, r: At, x: Ctx) {
	const next = frontier(x, r.session).next;
	if (!next) return;
	if (Array.isArray(m.toolsAdded) && m.toolsAdded.length > 0) next.toolsAdded = true;
	if (Array.isArray(m.toolsRemoved) && m.toolsRemoved.length > 0) next.toolsRemoved = true;
	if (next.sections !== null) {
		const names = new Set(next.sections);
		for (const name of Object.keys(object(m.sections))) {
			names.add(name);
			if (names.size > 6) break;
		}
		next.sections = names.size > 6 ? null : [...names];
	}
}
function observeHead(m: ObjectValue, r: At, x: Ctx) {
	let chars = 0;
	for (const section of Object.values(object(m.sections))) if (typeof section === "string") chars += section.length;
	for (const tool of Array.isArray(m.toolsAdded) ? m.toolsAdded : []) {
		if (text(object(tool).name)) chars += JSON.stringify(tool).length;
	}
	const state = frontier(x, r.session);
	state.head = { chars, later: state.later, ref: r.ref };
}
function discardHead(r: At, x: Ctx) {
	const state = x.source.frontiers?.get(r.session);
	if (state) delete state.head;
}
function finishHead(state: State, row: Frontier | undefined) {
	const head = row?.head;
	if (!head) return;
	delete row.head;
	addContext(state, "head", head.chars, 0, head.later, head.ref);
}
function observeInput(kind: string, content: unknown, r: At, x: Ctx) {
	let chars = typeof content === "string" ? content.length : 0,
		images = 0;
	for (const block of Array.isArray(content) ? content : []) {
		const item = object(block);
		if (item.type === "text" && typeof item.text === "string") chars += item.text.length;
		if (item.type === "image") images++;
	}
	addContext(x.state, kind, chars, images, frontier(x, r.session).later, r.ref);
}
function addContext(state: State, kind: string, chars: number, images: number, later: number, ref: Ref) {
	const row = state.context.get(kind) ?? { count: 0, chars: 0, images: 0, weight: 0, refs: [] };
	row.count++;
	row.chars += chars;
	row.images += images;
	row.weight += chars * later;
	pushRef(row.refs, ref, state.refs);
	state.context.set(kind, row);
}
function observeCompaction(r: At, x: Ctx) {
	const state = frontier(x, r.session);
	finishHead(x.state, state);
	state.later = 0;
	if (state.next) state.next.compaction = true;
}

function countResponse(m: ObjectValue, r: At, x: Ctx) {
	const u = x.store.units,
		f = x.state.filters,
		session = sessionRow(x, r);
	const model = `${text(m.provider) ?? "unknown"}/${text(m.model) ?? "unknown"}`;
	const included = selected(f.models, model);
	observeResponse(m, r, x, model, included);
	if (included) {
		const row = modelRow(x, model);
		session.responses++;
		addUsage(session.responseUsage, m.usage);
		u.modelResponses++;
		row.responses++;
		pushRef(row.refs, r.ref, x.state.refs);
		if (m.stopReason === "error") {
			u.errorResponses++;
			row.errorResponses++;
			pushRef(row.errorRefs, r.ref, x.state.refs);
		}
		if (m.stopReason === "aborted") {
			u.abortedResponses++;
			row.abortedResponses++;
		}
		addUsage(row.usage, m.usage);
		addUsage(category(x, "responses"), m.usage);
	}
	for (const item of Array.isArray(m.content) ? m.content : []) countCall(object(item), r, x);
}

function countCall(block: ObjectValue, r: At, x: Ctx) {
	const name = text(block.name);
	if (block.type !== "toolCall" || !name || !selected(x.state.filters.tools, name)) return;
	const u = x.store.units,
		row = toolRow(x, name);
	u.responseToolCalls++;
	if (!r.durable) u.topLevelToolCalls++;
	row.calls++;
	pushRef(row.callRefs, r.ref, x.state.refs);
	sessionRow(x, r).toolCalls++;
	if (name === "read") observeSkillRead(block.arguments, r, x);
	const id = text(block.id);
	if (id) pairing(x).calls.set(`${r.session}\0${id}`, [fingerprint(name, block.arguments), name, r.time, r.ref]);
}
function skillRow(x: Ctx, name: string) {
	let row = x.state.skills.get(name);
	if (!row) {
		row = { commands: 0, reads: 0, refs: [] };
		x.state.skills.set(name, row);
	}
	return row;
}
/** A model loads a skill by reading its `SKILL.md`; the parent directory names the skill. */
function observeSkillRead(args: unknown, r: At, x: Ctx) {
	const path = text(object(args).path);
	const match = path === undefined ? null : /(?:^|[\\/])([^\\/]+)[\\/]SKILL\.md$/u.exec(path);
	if (!match) return;
	const row = skillRow(x, match[1]);
	row.reads++;
	pushRef(row.refs, r.ref, x.state.refs);
}
/** Pi expands an explicit `/skill:name` command into a user message that opens with a skill block. */
function observeSkillCommand(content: unknown, r: At, x: Ctx) {
	const first = typeof content === "string" ? content : text(object(Array.isArray(content) ? content[0] : {}).text);
	const match = first === undefined ? null : /^<skill name="([^"]+)" location="/u.exec(first);
	if (!match) return;
	const row = skillRow(x, match[1]);
	row.commands++;
	pushRef(row.refs, r.ref, x.state.refs);
}
function countResult(m: ObjectValue, r: At, x: Ctx) {
	const name = text(m.toolName) ?? "unknown",
		session = sessionRow(x, r);
	if (m.usage !== undefined && x.state.filters.models.length === 0) {
		addUsage(category(x, "toolResults"), m.usage);
		addUsage(session.otherUsage, m.usage);
	}
	if (name === "codemode") countNested(object(m.details).calls, r, x);
	if (!selected(x.state.filters.tools, name)) return;
	const u = x.store.units,
		row = toolRow(x, name),
		error = m.isError === true;
	u.toolResults++;
	row.results++;
	if (error) {
		u.errorToolResults++;
		row.errorResults++;
		session.errorResults++;
		pushRef(row.errorRefs, r.ref, x.state.refs);
	}
	const id = text(m.toolCallId);
	if (id) pairing(x).results.set(`${r.session}\0${id}`, error);
}
function countNested(value: unknown, r: At, x: Ctx) {
	const u = x.store.units;
	if (!Array.isArray(value)) {
		u.codemodeResultsWithoutCalls++;
		return;
	}
	const seen = new Set<unknown>();
	for (const call of value) {
		const row = object(call);
		const validId = r.durable ? Number.isSafeInteger(row.id) : typeof row.id === "string" && row.id.length > 0;
		if (!validId || typeof row.name !== "string") {
			u.malformedNestedCalls++;
			continue;
		}
		if (seen.has(row.id)) {
			u.duplicateNestedCalls++;
			continue;
		}
		seen.add(row.id);
		if (!selected(x.state.filters.tools, row.name)) continue;
		const tool = toolRow(x, row.name);
		u.nestedCodemodeCalls++;
		tool.nestedCalls++;
		sessionRow(x, r).nestedCalls++;
		if (row.status === "error") {
			u.nestedErrorCalls++;
			tool.nestedErrors++;
			pushRef(tool.errorRefs, r.ref, x.state.refs);
		}
	}
}
function countMessage(message: unknown, r: At, x: Ctx) {
	const m = object(message);
	if (m.role === "assistant") countResponse(m, r, x);
	if (m.role === "toolResult") {
		countResult(m, r, x);
		const name = text(m.toolName) ?? "unknown";
		if (selected(x.state.filters.tools, name)) observeInput(`tool:${name}`, m.content, r, x);
	}
	if (m.role === "user") {
		observeInput("user", m.content, r, x);
		observeSkillCommand(m.content, r, x);
	}
	if (m.role === "custom") observeInput(`custom:${text(m.customType) ?? "unknown"}`, m.content, r, x);
	if (m.role === "bashExecution" && !m.excludeFromContext)
		observeInput(
			"bashExecution",
			[m.command, m.output].map((text) => ({ type: "text", text })),
			r,
			x,
		);
	if (m.role === "system") observeSystem(m, r, x);
	if (typeof m.role !== "string") breakPath(x, r.session);
}
/** Usage carriers outside assistant messages that the ordinary session format defines. */
function countCarrier(row: ObjectValue, r: At, x: Ctx) {
	const kind =
		row.type === "usage"
			? `usage:${text(row.kind) ?? "unknown"}`
			: row.type === "compaction"
				? "compaction"
				: "branchSummary";
	const model = row.type === "usage" ? `${text(row.provider) ?? "unknown"}/${text(row.model) ?? "unknown"}` : undefined;
	const models = x.state.filters.models;
	if (models.length > 0 && (model === undefined || !models.includes(model))) return;
	const session = sessionRow(x, r);
	if (row.usage === undefined) {
		x.state.withoutUsage.set(kind, (x.state.withoutUsage.get(kind) ?? 0) + 1);
		return;
	}
	addUsage(category(x, kind), row.usage);
	addUsage(session.otherUsage, row.usage);
}

function parseRecord(raw: string, c: Coverage): ObjectValue {
	try {
		return object(JSON.parse(raw));
	} catch {
		c.malformedRecords++;
		return {};
	}
}
const jsonlActivity = new Set([
	"message",
	"usage",
	"compaction",
	"branch_summary",
	"custom_message",
	"model_change",
	"thinking_level_change",
]);
function countActivity(row: ObjectValue, at: At, x: Ctx) {
	switch (row.type) {
		case "message": {
			const m = object(row.message);
			if (m.role === "system") observeHead(m, at, x);
			else if (m.role !== "bashExecution" || !m.excludeFromContext) discardHead(at, x);
			countMessage(m, at, x);
			break;
		}
		case "custom_message":
			discardHead(at, x);
			observeInput(`custom:${text(row.customType) ?? "unknown"}`, row.content, at, x);
			break;
		case "model_change":
		case "thinking_level_change": {
			const next = frontier(x, at.session).next;
			if (next) next[row.type === "model_change" ? "modelChange" : "thinking"] = true;
			break;
		}
		case "compaction": {
			discardHead(at, x);
			const system = object(row.systemMessage);
			if (system.role === "system") observeHead(system, at, x);
			observeCompaction(at, x);
			countCarrier(row, at, x);
			break;
		}
		default:
			countCarrier(row, at, x);
	}
}
/** A parent that does not match the preceding physical entry marks a branch switch or an unread link. */
function followParent(row: ObjectValue, cursor: JsonlCursor, x: Ctx) {
	if (row.type !== "session") {
		if (cursor.expectedParent !== undefined && (cursor.expectedParent === null || cursor.expectedParent !== row.id))
			breakPath(x, x.source.path);
		cursor.expectedParent = text(row.parentId) ?? null;
	}
	if (row.type === "context_edit" || row.type === "branch_summary") breakPath(x, x.source.path);
}
/** Returns true when the backward read reached a record older than the window. */
function countLine(line: Buffer, byte: number, cursor: JsonlCursor, x: Ctx): boolean {
	const c = x.store.coverage;
	c.recordsRead++;
	x.run.records++;
	if (line.length > x.limits.recordBytes) {
		breakPath(x, x.source.path);
		cap(c, "recordBytes");
		c.unsupportedRecords++;
		return false;
	}
	const row = parseRecord(line.toString("utf8"), c);
	if (row.type === "session" && cursor.expectedParent === null)
		finishHead(x.state, x.source.frontiers?.get(x.source.path));
	followParent(row, cursor, x);
	const time = stamp(row.timestamp);
	if (Number.isFinite(time)) {
		if (cursor.lastTime !== null && time > cursor.lastTime) c.outOfOrderRecords++;
		cursor.lastTime = time;
	}
	if (!jsonlActivity.has(String(row.type))) return false;
	const where = place(row.timestamp, x.state);
	if (where === "missing") {
		breakPath(x, x.source.path);
		c.missingTimestamps++;
		return false;
	}
	if (where !== "in") {
		breakPath(x, x.source.path);
		c.outsideWindow++;
		if (where === "older") c.olderRecordStops++;
		return where === "older";
	}
	x.source.inWindow++;
	const at: At = {
		session: x.source.path,
		ref: [x.storeIndex, x.sourceIndex, byte, text(row.id) ?? null, time],
		time,
		durable: false,
	};
	countActivity(row, at, x);
	return false;
}
/** Splits complete lines from the end of `buffer`; returns the unprocessed prefix length, or -1 after an older record. */
function consumeBackward(buffer: Buffer, start: number, cursor: JsonlCursor, x: Ctx): number {
	let hi = buffer.length;
	while (hi > 0) {
		if (exhausted(x)) return hi;
		const previous = hi >= 2 ? buffer.lastIndexOf(10, hi - 2) : -1;
		if (previous < 0 && start > 0) return hi;
		const lineStart = previous + 1;
		const older = hi - 1 > lineStart && countLine(buffer.subarray(lineStart, hi - 1), start + lineStart, cursor, x);
		hi = lineStart;
		cursor.end = start + hi;
		if (older) return -1;
	}
	return 0;
}
/** Drops bytes after the last newline at the snapshot end or of an oversized record; returns the kept length or -1. */
function trimTail(buffer: Buffer, start: number, cursor: JsonlCursor, c: Coverage): number {
	const newline = buffer.lastIndexOf(10);
	if (newline < 0 && start > 0) return -1;
	if (cursor.atEnd && buffer.length - (newline + 1) > 0) c.trailingFragments++;
	cursor.atEnd = false;
	cursor.skipping = false;
	cursor.end = start + newline + 1;
	return newline + 1;
}
async function readChunk(file: FileHandle, position: number, x: Ctx): Promise<Buffer> {
	const size = Math.min(65536, position, x.limits.bytes - x.run.bytes);
	const chunk = Buffer.alloc(size);
	const { bytesRead } = await file.read(chunk, 0, size, position - size);
	if (bytesRead !== size) throw new Error("short read");
	x.store.coverage.bytesRead += size;
	x.run.bytes += size;
	return chunk;
}
/** Returns the part to split into lines, or undefined while an unfinished or oversized line continues below. */
function dropTail(buffer: Buffer, position: number, cursor: JsonlCursor, c: Coverage): Buffer | undefined {
	if (!cursor.atEnd && !cursor.skipping) return buffer;
	const kept = trimTail(buffer, position, cursor, c);
	if (kept >= 0) return buffer.subarray(0, kept);
	if (cursor.atEnd) {
		c.trailingFragments++;
		cursor.atEnd = false;
		cursor.skipping = true;
	}
	return undefined;
}
function keepCarry(buffer: Buffer, rest: number, cursor: JsonlCursor, x: Ctx): Buffer {
	if (rest <= x.limits.recordBytes) return buffer.subarray(0, rest);
	breakPath(x, x.source.path);
	cap(x.store.coverage, "recordBytes");
	x.store.coverage.unsupportedRecords++;
	cursor.skipping = true;
	return Buffer.alloc(0);
}
/** Reads lines newest first from `cursor.end`; `cursor.end` always marks the start of the oldest processed line. */
async function readBackward(file: FileHandle, cursor: JsonlCursor, x: Ctx): Promise<boolean> {
	let carry: Buffer = Buffer.alloc(0),
		position = cursor.end;
	while (position > 0) {
		if (exhausted(x)) return false;
		const chunk = await readChunk(file, position, x);
		position -= chunk.length;
		const buffer = dropTail(Buffer.concat([chunk, carry]), position, cursor, x.store.coverage);
		carry = Buffer.alloc(0);
		if (!buffer) continue;
		const rest = consumeBackward(buffer, position, cursor, x);
		if (rest < 0 || (rest === 0 && position === 0)) return true;
		if (exhausted(x)) return false;
		carry = keepCarry(buffer, rest, cursor, x);
	}
	return true;
}
async function readJsonl(x: Ctx): Promise<Source["status"]> {
	const c = x.store.coverage,
		source = x.source;
	const file = await open(source.path, "r");
	try {
		const before = await file.stat();
		if (source.cursor && (before.ino !== source.ino || before.size < (source.cursor as JsonlCursor).snapshotSize)) {
			noteChange(x.state, source, "replaced during a resumed collection; earlier counts kept, remainder unread");
			return "changed";
		}
		if (source.cursor && before.size > (source.cursor as JsonlCursor).snapshotSize)
			noteChange(x.state, source, "appended after its snapshot; appended records excluded");
		source.cursor ??= { snapshotSize: before.size, end: before.size, atEnd: true, skipping: false, lastTime: null };
		const done = await readBackward(file, source.cursor as JsonlCursor, x);
		const after = await file.stat();
		if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) c.changedFiles++;
		c.filesRead++;
		if (done) source.stamp = await fileStamp(source.path);
		return done ? "done" : "partial";
	} finally {
		await file.close();
	}
}

async function catalog(path: string, x: Ctx) {
	const c = x.store.coverage;
	try {
		const info = await lstat(path);
		if (!info.isFile() || info.size > 32768 || info.size > x.limits.bytes - x.run.bytes)
			throw new Error("catalog bound");
		const buffer = await readFile(path);
		c.bytesRead += buffer.length;
		x.run.bytes += buffer.length;
		const record = object(JSON.parse(buffer.toString("utf8")));
		if (typeof record.storageId !== "string" || `${record.storageId}.json` !== basename(path))
			throw new Error("catalog identity");
		c.catalogRead++;
	} catch {
		c.catalogUnavailable++;
	}
}
function countTask(record: ObjectValue, x: Ctx) {
	const u = x.store.units;
	if (record.kind === "pi.generation") u.generationStarts++;
	else if (record.kind === "pi.compaction") u.compactionStarts++;
	else if (object(record.input).kind === "model") u.topLevelToolCalls++;
	else if (object(record.input).kind === "nested") u.nestedToolTasks++;
	else x.store.coverage.unsupportedRecords++;
}
function countEntryMessage(kind: unknown, m: ObjectValue, at: At, x: Ctx) {
	if (kind === "pi.compaction") observeCompaction(at, x);
	else if (kind === "pi.assistant" || kind === "pi.tool-result") countMessage(m, at, x);
	else if (m.role === "system") {
		observeSystem(m, at, x);
		if (kind === "pi.system") observeHead(m, at, x);
		else discardHead(at, x);
	} else if (m.role === "user") observeUserEntry(kind, m, at, x);
}
function observeUserEntry(kind: unknown, m: ObjectValue, at: At, x: Ctx) {
	const inputKind = kind === "pi.user" ? "user" : kind === "pi.reset" ? "reset" : `custom:${text(kind) ?? "unknown"}`;
	observeInput(inputKind, m.content, at, x);
	if (kind === "pi.user") observeSkillCommand(m.content, at, x);
}
function countEntry(record: ObjectValue, conversation: number, entry: number, x: Ctx) {
	const session = `${storageId(x.source.path)}:${conversation}`;
	const messages = Array.isArray(record.model) ? record.model : [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const m = object(messages[index]);
		if (place(m.timestamp, x.state) !== "in") {
			breakPath(x, session);
			continue;
		}
		const time = stamp(m.timestamp);
		const at: At = { session, time, durable: true, ref: [x.storeIndex, x.sourceIndex, conversation, entry, time] };
		countEntryMessage(record.kind, m, at, x);
	}
	const edits = Array.isArray(record.edits) ? record.edits : [];
	if (record.kind !== "pi.compaction" && (record.kind === "pi.reset" || record.head !== undefined || edits.length)) {
		const state = x.source.frontiers?.get(session);
		// Durable re-declares the full baseline after a head marker and omits the old system entries it supersedes.
		if (
			record.kind === "pi.reset" ||
			record.head !== undefined ||
			(record.kind === "pi.system" &&
				state?.head?.ref[3] === entry &&
				edits.every((edit) => object(edit).action === "omit"))
		)
			finishHead(x.state, state);
		breakPath(x, session);
	}
}
const storageId = (path: string) => basename(path).replace(/\.sqlite$/u, "");
type Scan = { table: "tasks" | "entries"; sql: string };
const scans: Scan[] = [
	{ table: "tasks", sql: "json_extract(record, '$.kind') IN ('pi.tool', 'pi.generation', 'pi.compaction')" },
	{
		table: "entries",
		sql: "json_type(record, '$.model[0]') IS NOT NULL OR head IS NOT NULL OR json_array_length(record, '$.edits') > 0 OR json_extract(record, '$.kind') = 'pi.reset'",
	},
];
type Row = Record<string, SQLOutputValue>;
/** A public entry can carry several messages. The first timestamp alone does not date them all. */
function rowWindow(
	row: Row,
	content: StatementSync,
	x: Ctx,
): { where: ReturnType<typeof place> | "oversized"; record?: ObjectValue } {
	const first = place(row.t, x.state);
	if (first === "in" || !row.multiple) return { where: first };
	if (Number(row.bytes) > x.limits.recordBytes) return { where: "oversized" };
	const record = parseRecord(String(content.get(row.id)?.record), x.store.coverage);
	const inside = Array.isArray(record.model) && record.model.some((m) => place(object(m).timestamp, x.state) === "in");
	return { where: inside ? "in" : first, record };
}
/** Counts one candidate row from the private copy, whose bytes the copy already counted. */
function scanRow(row: Row, content: StatementSync, scan: Scan, cursor: SqliteCursor, x: Ctx) {
	const c = x.store.coverage;
	c.rowsScanned++;
	cursor.below = Number(row.id);
	const selection = rowWindow(row, content, x);
	if (selection.where === "in") {
		c.recordsRead++;
		x.run.records++;
		x.source.inWindow++;
	}
	if (selection.where !== "in" || Number(row.bytes) > x.limits.recordBytes) {
		// In particular, a reset without a model message is a gap, not a dated input.
		if (scan.table === "entries") skipEntry(row, selection.where, x);
		if (selection.where === "missing") c.missingTimestamps++;
		else if (selection.where === "newer" || selection.where === "older") c.outsideWindow++;
		else {
			cap(c, "recordBytes");
			c.unsupportedRecords++;
		}
		return;
	}
	const record = selection.record ?? parseRecord(String(content.get(row.id)?.record), c);
	if (scan.table === "tasks") countTask(record, x);
	else countEntry(record, Number(row.conversation), Number(row.id), x);
}
function skipEntry(row: Row, where: ReturnType<typeof rowWindow>["where"], x: Ctx) {
	const session = `${storageId(x.source.path)}:${row.conversation}`;
	if (row.starts_context && (where === "older" || where === "missing"))
		finishHead(x.state, x.source.frontiers?.get(session));
	breakPath(x, session);
}
/** Visits one table newest identifier first, selecting the window before records consume the record budget. */
function scanTable(db: DatabaseSync, scan: Scan, cursor: SqliteCursor, x: Ctx): boolean {
	const max = scan.table === "tasks" ? cursor.maxTasks : cursor.maxEntries;
	const time = scan.table === "tasks" ? "$.startedAt" : "$.model[0].timestamp";
	const multiple = scan.table === "entries" ? "json_type(record, '$.model[1]') IS NOT NULL" : "0";
	const startsContext =
		scan.table === "entries" ? "head IS NOT NULL OR json_extract(record, '$.kind') = 'pi.reset'" : "0";
	const rows = db
		.prepare(`SELECT id, ${scan.table === "entries" ? "conversation_id" : "0"} AS conversation, json_extract(record, '${time}') AS t, ${multiple} AS multiple,
		${startsContext} AS starts_context, length(CAST(record AS BLOB)) AS bytes
		FROM ${scan.table} WHERE id <= ? AND id < ? AND (${scan.sql}) ORDER BY id DESC`)
		.iterate(max, cursor.below ?? max + 1);
	const content = db.prepare(`SELECT record FROM ${scan.table} WHERE id = ?`);
	for (const row of rows) {
		if (exhausted(x)) return false;
		scanRow(row, content, scan, cursor, x);
	}
	return true;
}
/** Adds each current conversation `pi.usage` document. It is a lifetime ledger: never windowed or added to records. */
function readLedger(db: DatabaseSync, x: Ctx) {
	const c = x.store.coverage,
		f = x.state.filters;
	const documents = db
		.prepare(`SELECT d.id AS id, (SELECT seq FROM document_revisions r WHERE r.document_id = d.id ORDER BY seq DESC LIMIT 1) AS seq
		FROM documents d WHERE d.retired_at IS NULL AND (CASE WHEN json_valid(d.kind) THEN json_extract(d.kind, '$') ELSE d.kind END) = 'pi.usage'`)
		.all();
	const revision = db.prepare("SELECT kind, content FROM document_revisions WHERE document_id = ? AND seq = ?");
	for (const document of documents) {
		const row = revision.get(document.id, document.seq);
		if (row?.kind !== "base") {
			c.ledgerUnsupported++;
			continue;
		}
		const value = parseRecord(String(row.content), c);
		c.ledgerDocuments++;
		addLedger(object(value.models), f.models, x.state.ledger.models);
		if (f.models.length === 0) addLedger(object(value.tools), f.tools, x.state.ledger.tools);
	}
	x.state.ledger.storages++;
}
function addLedger(bucket: ObjectValue, filter: string[], into: Map<string, UsageSum>) {
	for (const [key, usage] of Object.entries(bucket)) {
		if (!selected(filter, key)) continue;
		const sum = into.get(key) ?? usageSum();
		addUsage(sum, usage);
		into.set(key, sum);
	}
}
function maxId(db: DatabaseSync, table: "tasks" | "entries") {
	return Number(db.prepare(`SELECT coalesce(max(id), 0) AS id FROM ${table}`).get()?.id ?? 0);
}
function sqlitePhases(db: DatabaseSync, cursor: SqliteCursor, x: Ctx): boolean {
	for (const scan of scans) {
		if (cursor.phase !== scan.table) continue;
		if (!scanTable(db, scan, cursor, x)) return false;
		cursor.phase = scan.table === "tasks" ? "entries" : "ledger";
		cursor.below = null;
	}
	if (x.source.inWindow > 0) readLedger(db, x);
	return true;
}
/** Test barrier between copying and the stability check; production installs none. */
export const captureHooks: { afterCopy?: (source: string) => void | Promise<void> } = {};
function fileIdentity(info: BigIntStats) {
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}
async function identityOf(path: string): Promise<string | undefined> {
	try {
		const info = await lstat(path, { bigint: true });
		if (!info.isFile()) throw new Error("not a regular file");
		return fileIdentity(info);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
type Held = { path: string; handle: FileHandle; identity: string; size: number };
async function hold(path: string, held: Held[]): Promise<Held | undefined> {
	let handle: FileHandle;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const info = await handle.stat({ bigint: true }).catch(async (error) => {
		await handle.close();
		throw error;
	});
	const file = { path, handle, identity: fileIdentity(info), size: Number(info.size) };
	held.push(file);
	if (!info.isFile()) throw new Error("not a regular file");
	return file;
}
class CopyStop extends Error {
	readonly reason: "changed" | "seconds";
	constructor(reason: "changed" | "seconds") {
		super(reason);
		this.reason = reason;
	}
}
async function copyHeld(file: Held, target: string, header: boolean, x: Ctx) {
	const destination = await open(target, "wx", 0o600);
	try {
		const buffer = Buffer.alloc(1 << 20);
		for (let offset = 0; offset < file.size; ) {
			if (Date.now() >= x.deadline) throw new CopyStop("seconds");
			const { bytesRead } = await file.handle.read(buffer, 0, Math.min(buffer.length, file.size - offset), offset);
			if (bytesRead === 0) throw new CopyStop("changed");
			if (header && offset === 0 && buffer.subarray(0, 16).toString("latin1") !== "SQLite format 3\u0000")
				throw new Error("not a SQLite database");
			x.store.coverage.bytesRead += bytesRead;
			x.run.bytes += bytesRead;
			await destination.write(buffer, 0, bytesRead, offset);
			offset += bytesRead;
		}
	} finally {
		await destination.close();
	}
}
async function stable(held: Held[], path: string) {
	for (const suffix of ["", "-wal", "-journal"]) {
		const file = held.find((item) => item.path === `${path}${suffix}`);
		if ((await identityOf(`${path}${suffix}`)) !== file?.identity) return false;
		if (file && fileIdentity(await file.handle.stat({ bigint: true })) !== file.identity) return false;
	}
	return true;
}
async function privateDirectory(path: string) {
	const source = await realpath(dirname(path)),
		scratch = await realpath(tmpdir());
	const inside = relative(source, scratch);
	if (inside === "" || (!isAbsolute(inside) && !inside.startsWith("..")))
		throw new Error("temporary directory lies inside the source directory");
	return mkdtemp(join(scratch, "pi-audit-activity-"));
}
/** Refuses an unfinished rollback journal and copies that the byte bounds cannot hold. */
function admit(db: Held, wal: Held | undefined, journal: Held | undefined, x: Ctx): "oversized" | "budget" | undefined {
	if (db.size < 16) throw new Error("truncated database");
	if (journal && journal.size > 0) throw new Error("rollback journal present");
	const total = db.size + (wal?.size ?? 0);
	if (total > x.limits.bytes) return "oversized";
	return total > x.limits.bytes - x.run.bytes ? "budget" : undefined;
}
type Capture = { directory: string; database: string; stamp: string } | "changed" | "oversized" | "budget" | "seconds";
/** Copies the database and a non-empty WAL into a private directory; the source is never opened through SQLite. */
async function capture(path: string, x: Ctx): Promise<Capture> {
	const held: Held[] = [];
	let directory: string | undefined;
	try {
		const db = await hold(path, held),
			wal = await hold(`${path}-wal`, held),
			journal = await hold(`${path}-journal`, held);
		if (!db) throw new Error("missing database");
		const refusal = admit(db, wal, journal, x);
		if (refusal) return refusal;
		directory = await privateDirectory(path);
		const database = join(directory, "copy.sqlite");
		await copyHeld(db, database, true, x);
		if (wal && wal.size > 0) await copyHeld(wal, `${database}-wal`, false, x);
		await captureHooks.afterCopy?.(path);
		if (!(await stable(held, path))) throw new CopyStop("changed");
		const result = { directory, database, stamp: `${db.identity}+${wal?.identity ?? "absent"}` };
		directory = undefined;
		return result;
	} catch (error) {
		if (error instanceof CopyStop) return error.reason;
		throw error;
	} finally {
		await Promise.allSettled(held.map((file) => file.handle.close()));
		if (directory) await rm(directory, { recursive: true, force: true });
	}
}
/** A live storage can change during a copy; a few fresh copies settle most races before it is reported. */
async function captureSettled(path: string, x: Ctx): Promise<Capture> {
	let result: Capture = "changed";
	for (let attempt = 0; attempt < 3 && result === "changed"; attempt++) result = await capture(path, x);
	return result;
}
function readCopy(database: string, x: Ctx): boolean {
	const source = x.source;
	const db = new DatabaseSync(database, { readOnly: true });
	try {
		db.exec("PRAGMA query_only=ON; BEGIN");
		const tasks = maxId(db, "tasks"),
			entries = maxId(db, "entries");
		const prior = source.cursor as SqliteCursor | undefined;
		if (prior && (tasks > prior.maxTasks || entries > prior.maxEntries))
			noteChange(x.state, source, "rows added after its snapshot; added rows excluded");
		source.cursor ??= { maxTasks: tasks, maxEntries: entries, phase: "tasks", below: null };
		const done = sqlitePhases(db, source.cursor as SqliteCursor, x);
		db.exec("ROLLBACK");
		return done;
	} finally {
		db.close();
	}
}
async function readSqlite(x: Ctx): Promise<Source["status"]> {
	const source = x.source,
		c = x.store.coverage;
	if (!source.cursor) await catalog(source.path.replace(/\.sqlite$/u, ".json"), x);
	const copy = await captureSettled(source.path, x);
	const waiting = source.cursor ? "partial" : "pending";
	if (copy === "budget" || copy === "seconds") {
		runCap(x, copy === "budget" ? "bytes" : "seconds");
		return waiting;
	}
	if (copy === "oversized") {
		runCap(x, "bytes");
		return "oversized";
	}
	if (copy === "changed") {
		noteChange(x.state, source, "changed during each copy; no records from those copies counted");
		return "changed";
	}
	try {
		const done = readCopy(copy.database, x);
		c.filesRead++;
		if (done) source.stamp = copy.stamp;
		return done ? "done" : "partial";
	} finally {
		await rm(copy.directory, { recursive: true, force: true });
	}
}

function noteChange(state: State, source: Source, change: string) {
	if (source.changeNoted) return;
	source.changeNoted = true;
	state.changes.push({ path: source.path, change });
}
async function fileStamp(path: string) {
	return (await identityOf(path)) ?? "absent";
}
async function sqliteStamp(path: string) {
	return `${await fileStamp(path)}+${await fileStamp(`${path}-wal`)}`;
}
function finishFrontiers(state: State, source: Source) {
	for (const row of source.frontiers?.values() ?? []) {
		if (row.next) notePatches(state, row.next);
		if (source.status === "done" && source.path.endsWith(".sqlite")) finishHead(state, row);
	}
	delete source.frontiers;
}
/** Folds one finished source's calls into repeated-call groups; each session lies within one source. */
function fold(state: State, source: Source, sourceKey: string) {
	finishFrontiers(state, source);
	const p = source.pairing;
	source.pairing = undefined;
	if (!p) return;
	const groups = new Map<string, Repeat>();
	for (const [key, [print, tool, time, ref]] of p.calls) {
		const group = `${sourceKey}\0${key.slice(0, key.lastIndexOf("\0"))}\0${print}`;
		const row = groups.get(group) ?? { tool, times: [], errorTimes: [], refs: [] };
		row.times.push(time);
		pushRef(row.refs, ref, state.refs);
		const result = p.results.get(key);
		if (result === undefined) state.repetition.callsWithoutResult++;
		if (result === true) row.errorTimes.push(time);
		groups.set(group, row);
	}
	for (const key of p.results.keys()) if (!p.calls.has(key)) state.repetition.resultsWithoutCall++;
	state.repetition.fingerprints += groups.size;
	for (const [key, row] of groups) if (row.times.length > 1) state.repetition.keys.set(key, row);
}

async function candidate(path: string, kind: StoreKind, store: StoreState, state: State) {
	const info = await lstat(path);
	const wal = kind === "durable" ? await lstat(`${path}-wal`).catch(() => undefined) : undefined;
	// An empty WAL holds no frames; a read-only open creates one, so only a non-empty WAL dates newer records.
	const mtimeMs = Math.max(info.mtimeMs, wal && wal.size > 0 ? wal.mtimeMs : 0);
	// A file last modified before the window cannot hold a record written within it.
	if (mtimeMs < state.from) {
		store.coverage.filesBeforeWindow++;
		return;
	}
	store.sources.push({ path, ino: info.ino, stamp: "", mtimeMs, status: "pending", inWindow: 0 });
}
type Walk = { store: StoreState; state: State; limits: Limits; deadline: number };
function discoveryStopped(w: Walk) {
	const c = w.store.coverage;
	if (c.directoryEntriesVisited >= w.limits.visits) cap(c, "visits");
	if (c.filesVisited >= w.limits.files) cap(c, "files");
	if (Date.now() >= w.deadline) cap(c, "seconds");
	const stop = ["visits", "files", "seconds"].some((key) => c.capsReached.includes(key));
	if (stop) c.discoveryComplete = false;
	return stop;
}
async function visit(entry: Dirent, path: string, depth: number, w: Walk) {
	const c = w.store.coverage,
		kind = w.store.kind;
	c.directoryEntriesVisited++;
	const child = join(path, entry.name);
	if (entry.isDirectory()) {
		if (depth < 1 && kind !== "durable" && !entry.name.startsWith(".")) await walk(child, depth + 1, w);
		else c.directoriesSkipped++;
		return;
	}
	if (!entry.name.endsWith(kind === "durable" ? ".sqlite" : ".jsonl")) {
		c.entriesIgnored++;
		return;
	}
	c.filesVisited++;
	if (!entry.isFile()) {
		c.filesSkipped++;
		return;
	}
	try {
		await candidate(child, kind, w.store, w.state);
	} catch {
		c.filesUnreadable++;
	}
}
async function walk(path: string, depth: number, w: Walk): Promise<void> {
	if (discoveryStopped(w)) return;
	let directory: Awaited<ReturnType<typeof opendir>>;
	try {
		directory = await opendir(path);
	} catch {
		w.store.coverage.directoriesUnreadable++;
		w.store.coverage.discoveryComplete = false;
		return;
	}
	w.store.coverage.directoriesVisited++;
	if (depth === 0) w.store.coverage.storesVisited++;
	try {
		for await (const entry of directory) {
			if (discoveryStopped(w)) break;
			await visit(entry, path, depth, w);
		}
	} catch {
		w.store.coverage.directoriesUnreadable++;
		w.store.coverage.discoveryComplete = false;
	}
}
function storeRoot(kind: StoreKind, o: Options) {
	return kind === "primary" ? join(o.agentDir, "sessions") : join(o.agentSessionsDir, kind);
}
function sourceKind(path: string, o: Options): StoreKind {
	if (path.endsWith(".sqlite")) return "durable";
	return path.startsWith(join(o.agentSessionsDir, "native") + sep) ? "native" : "primary";
}
async function discover(state: State, o: Options) {
	const deadline = Date.now() + o.limits.seconds * 1000;
	for (const store of state.stores) {
		if (state.filters.sources.length > 0) {
			for (const path of state.filters.sources.filter((path) => sourceKind(path, o) === store.kind)) {
				store.coverage.filesVisited++;
				try {
					await candidate(path, store.kind, store, state);
				} catch {
					store.coverage.filesUnreadable++;
				}
			}
		} else await walk(store.roots[0], 0, { store, state, limits: o.limits, deadline });
		store.sources.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1));
	}
}
function newState(o: Options): State {
	const filters = o.filters ?? { stores: storeKinds, sources: [], tools: [], models: [] };
	const explicit = filters.sources.length > 0;
	const kinds = explicit
		? storeKinds.filter((kind) => filters.sources.some((path) => sourceKind(path, o) === kind))
		: filters.stores;
	return {
		version: 4,
		from: o.from,
		to: o.to,
		filters,
		refs: o.limits.refs,
		groups: o.limits.groups,
		skills: new Map(),
		stores: kinds.map((kind) => ({
			kind,
			roots: explicit ? ["explicit sources"] : [storeRoot(kind, o)],
			units: units(),
			coverage: coverage(),
			sources: [],
		})),
		tools: new Map(),
		models: new Map(),
		usage: new Map(),
		withoutUsage: new Map(),
		ledger: { models: new Map(), tools: new Map(), storages: 0 },
		sessions: new Map(),
		repetition: { keys: new Map(), fingerprints: 0, callsWithoutResult: 0, resultsWithoutCall: 0 },
		cache: { causes: new Map(), patches: new Map() },
		context: new Map(),
		changes: [],
	};
}
async function checkFinished(state: State) {
	for (const store of state.stores)
		for (const source of store.sources) {
			if (source.status !== "done") continue;
			const now = store.kind === "durable" ? await sqliteStamp(source.path) : await fileStamp(source.path);
			if (now !== source.stamp) noteChange(state, source, "modified after it was read; later records excluded");
		}
}
async function collectSource(x: Ctx) {
	const status = await (x.store.kind === "durable" ? readSqlite(x) : readJsonl(x)).catch(() => "unreadable" as const);
	if (status === "unreadable") x.store.coverage.filesUnreadable++;
	x.source.status = status;
	if (status !== "partial" && status !== "pending") fold(x.state, x.source, `${x.storeIndex}/${x.sourceIndex}`);
}
async function collectStore(state: State, storeIndex: number, limits: Limits) {
	const store = state.stores[storeIndex];
	store.coverage.runs++;
	const x: Ctx = {
		state,
		store,
		storeIndex,
		sourceIndex: 0,
		source: store.sources[0],
		limits,
		deadline: Date.now() + limits.seconds * 1000,
		run: { records: 0, bytes: 0 },
		runCaps: new Set(),
	};
	for (const [sourceIndex, source] of store.sources.entries()) {
		if (source.status !== "pending" && source.status !== "partial") continue;
		if (exhausted(x)) break;
		Object.assign(x, { sourceIndex, source });
		await collectSource(x);
	}
}

const replacer = (_key: string, value: unknown) => (value instanceof Map ? { $map: [...value] } : value);
const reviver = (_key: string, value: unknown) => {
	const row = object(value);
	return Array.isArray(row.$map) && Object.keys(row).length === 1
		? new Map(row.$map as Array<[unknown, unknown]>)
		: value;
};
function encode(state: State) {
	return `v4.${deflateRawSync(JSON.stringify(state, replacer)).toString("base64url")}`;
}
export function decode(token: string): State {
	if (!token.startsWith("v4.")) throw new Error("Unsupported continuation");
	const state = JSON.parse(inflateRawSync(Buffer.from(token.slice(3), "base64url")).toString("utf8"), reviver) as State;
	if (state.version !== 4) throw new Error("Unsupported continuation");
	return state;
}
async function resumeState(path: string): Promise<State> {
	const info = await lstat(path);
	if (!info.isFile() || info.size > defaults.bytes) throw new Error("Resume file is not a bounded regular file");
	const token = object(JSON.parse(await readFile(path, "utf8"))).continuation;
	if (typeof token !== "string") throw new Error("Resume file has no continuation; that collection finished");
	return decode(token);
}

function top<T>(rows: Array<[string, T]>, n: number, score: (row: T) => number) {
	const sorted = rows.sort((a, b) => score(b[1]) - score(a[1]) || (a[0] < b[0] ? -1 : 1));
	return { shown: sorted.slice(0, n), rest: sorted.slice(n) };
}
function resolveRefs(state: State, refs: Ref[]) {
	return refs.map(([storeIndex, sourceIndex, a, b, time]) => {
		const store = state.stores[storeIndex],
			path = store.sources[sourceIndex].path,
			at = new Date(time).toISOString();
		return store.kind === "durable"
			? { sessionId: `${storageId(path)}:${a}`, entryId: b, at }
			: { file: path, byte: a, entryId: b, at };
	});
}
function repeatStats(row: Repeat) {
	const firstError = row.errorTimes.length ? Math.min(...row.errorTimes) : Number.POSITIVE_INFINITY;
	return {
		calls: row.times.length,
		repeatedCalls: row.times.length - 1,
		errorResults: row.errorTimes.length,
		callsAfterError: row.times.filter((time) => time > firstError).length,
	};
}
function sumRows<K extends string>(rows: Array<Record<K, number>>, keys: readonly K[]) {
	return Object.fromEntries(keys.map((key) => [key, rows.reduce((total, row) => total + row[key], 0)])) as Record<
		K,
		number
	>;
}
function repetitionReport(state: State, n: number) {
	const rows = [...state.repetition.keys.entries()].map(
		([key, row]) =>
			[key, { row, stats: repeatStats(row) }] as [string, { row: Repeat; stats: ReturnType<typeof repeatStats> }],
	);
	const perTool = new Map<string, { repeatedCalls: number; callsAfterError: number }>();
	for (const [, { row, stats }] of rows) {
		const total = perTool.get(row.tool) ?? { repeatedCalls: 0, callsAfterError: 0 };
		total.repeatedCalls += stats.repeatedCalls;
		total.callsAfterError += stats.callsAfterError;
		perTool.set(row.tool, total);
	}
	const { shown, rest } = top(rows, n, (value) => value.stats.repeatedCalls * 1e6 + value.stats.callsAfterError);
	const keys = ["calls", "repeatedCalls", "errorResults", "callsAfterError"] as const;
	return {
		perTool,
		report: {
			scope:
				"Observed repetition, not waste: identical top-level calls (same tool and canonical arguments) within one session. callsAfterError counts later identical calls after one whose result was an error. Nested codemode calls are excluded because their rows keep only truncated argument previews.",
			callFingerprints: state.repetition.fingerprints,
			repeatedFingerprints: rows.length,
			...sumRows(
				rows.map(([, value]) => value.stats),
				[...keys],
			),
			callsWithoutResult: state.repetition.callsWithoutResult,
			resultsWithoutCall: state.repetition.resultsWithoutCall,
			rows: shown.map(([, { row, stats }]) => ({
				tool: row.tool,
				session: sessionOf(state, row.refs[0]),
				...stats,
				refs: resolveRefs(state, row.refs),
			})),
			other: rest.length
				? {
						fingerprints: rest.length,
						...sumRows(
							rest.map(([, value]) => value.stats),
							[...keys],
						),
					}
				: null,
		},
	};
}
function sessionOf(state: State, [storeIndex, sourceIndex, conversation]: Ref) {
	const store = state.stores[storeIndex],
		path = store.sources[sourceIndex].path;
	return store.kind === "durable" ? `${storageId(path)}:${conversation}` : path;
}
function toolsReport(
	state: State,
	n: number,
	perTool: Map<string, { repeatedCalls: number; callsAfterError: number }>,
) {
	const keys = ["calls", "results", "errorResults", "nestedCalls", "nestedErrors"] as const;
	const { shown, rest } = top([...state.tools.entries()], n, (row) => row.calls + row.results + row.nestedCalls);
	return {
		rows: shown.map(([tool, row]) => ({
			tool,
			...sumRows([row], [...keys]),
			...(perTool.get(tool) ?? { repeatedCalls: 0, callsAfterError: 0 }),
			errorRefs: resolveRefs(state, row.errorRefs),
			callRefs: resolveRefs(state, row.callRefs),
		})),
		other: rest.length
			? {
					tools: rest.length,
					...sumRows(
						rest.map(([, row]) => row),
						[...keys],
					),
				}
			: null,
	};
}
function modelsReport(state: State, n: number) {
	const { shown, rest } = top([...state.models.entries()], n, (row) => row.usage.cost * 1e6 + row.responses);
	const other = usageSum();
	for (const [, row] of rest) mergeUsage(other, row.usage);
	return {
		rows: shown.map(([model, row]) => ({
			model,
			responses: row.responses,
			errorResponses: row.errorResponses,
			abortedResponses: row.abortedResponses,
			usage: rounded(row.usage),
			errorRefs: resolveRefs(state, row.errorRefs),
			refs: resolveRefs(state, row.refs),
		})),
		other: rest.length
			? {
					models: rest.length,
					...sumRows(
						rest.map(([, row]) => row),
						["responses", "errorResponses", "abortedResponses"],
					),
					usage: rounded(other),
				}
			: null,
	};
}
function ledgerRows(map: Map<string, UsageSum>, n: number) {
	const { shown, rest } = top([...map.entries()], n, (row) => row.cost);
	const other = usageSum();
	for (const [, row] of rest) mergeUsage(other, row);
	return {
		rows: shown.map(([key, usage]) => ({ key, usage: rounded(usage) })),
		other: rest.length ? { keys: rest.length, usage: rounded(other) } : null,
	};
}
function usageReport(state: State, n: number) {
	const windowed = usageSum(),
		other: Record<string, UsageSum> = {};
	for (const [key, sum] of state.usage) {
		mergeUsage(windowed, sum);
		if (key !== "responses") other[key] = rounded(sum);
	}
	return {
		scope:
			"Recorded nominal usage in windowed records; cost is model metadata, not billing. The carriers below are disjoint by their defining writers, so their sum adds no record twice. Copied or forked histories can still repeat records across sources.",
		responseOnly: rounded(state.usage.get("responses") ?? usageSum()),
		otherCarriers: other,
		withoutUsage: Object.fromEntries(state.withoutUsage),
		windowedRecorded: rounded(windowed),
		unavailableInWindow: [
			"Durable compaction usage: written only to the conversation pi.usage ledger",
			"Durable nested tool usage: written only to the ledger and a retiring task document",
		],
		ledger: {
			scope:
				"Durable conversation pi.usage documents: lifetime totals of storages with windowed records, including compaction and nested tool usage. Never add them to windowed figures.",
			storages: state.ledger.storages,
			models: ledgerRows(state.ledger.models, n),
			tools: ledgerRows(state.ledger.tools, n),
		},
	};
}
const breakKeys = ["breaks", "rebilled", "cost", "costMissing"] as const;
const patchKeys = ["following", "eligible", "hits", "breaks", "other"] as const;
const contextKeys = ["count", "chars", "images", "weight"] as const;
const roundCost = (cost: number) => Math.round(cost * 1e9) / 1e9;
function cacheModelSums(rows: ModelRow[]) {
	const usage = usageSum();
	for (const row of rows) mergeUsage(usage, row.usage);
	const { input, output, cacheRead, cacheWrite } = usage.tokens;
	const prompt = input + cacheRead + cacheWrite;
	const missing = usage.missingTokenFields;
	const complete = !usage.missing && !missing.input && !missing.cacheRead && !missing.cacheWrite;
	const totals = sumRows(
		rows.map((row) => row.cache),
		[...patchKeys, "usageMissing", "hitRebilled", "rebilled", "cost", "costMissing"],
	);
	return {
		responses: rows.reduce((n, row) => n + row.responses, 0),
		input,
		output,
		cacheRead,
		cacheWrite,
		outputMissing: usage.missing + missing.output,
		prompt,
		cacheHitRatio: complete && prompt > 0 ? cacheRead / prompt : null,
		following: totals.following,
		eligible: totals.eligible,
		hits: totals.hits,
		breaks: totals.breaks,
		other: totals.other,
		usageMissing: totals.usageMissing,
		hitRebilled: totals.hitRebilled,
		rebilled: totals.rebilled,
		breakCost: roundCost(totals.cost),
		breakCostMissing: totals.costMissing,
	};
}
function cacheReport(state: State, n: number) {
	const cache = state.cache;
	const models = top([...state.models], n, (row) => row.cache.cost * 1e6 + row.responses);
	const causes = top([...cache.causes], n, (row) => row.cost * 1e6 + row.breaks);
	const patches = top([...cache.patches], n, (row) => row.following * 1e6 + row.breaks);
	const restCauses = sumRows(
		causes.rest.map(([, row]) => row),
		breakKeys,
	);
	return {
		scope:
			"Consecutive responses on one observed conversation path and model. With a previous prompt above 20,000 tokens, a hit reads at least half and a break reads less than half and records over 10,000 input plus cacheWrite tokens. hitRebilled sums input plus cacheWrite on hits. Causes are intervening events or measured idle time, not proof of causation. Cost is model metadata, not billing.",
		...cacheModelSums([...state.models.values()]),
		models: {
			rows: models.shown.map(([model, row]) => ({
				model,
				...cacheModelSums([row]),
				refs: resolveRefs(state, row.refs),
			})),
			other: models.rest.length
				? { models: models.rest.length, ...cacheModelSums(models.rest.map(([, row]) => row)) }
				: null,
		},
		causes: {
			rows: causes.shown.map(([, row]) => ({ ...row, cost: roundCost(row.cost), refs: resolveRefs(state, row.refs) })),
			other: causes.rest.length
				? { causes: causes.rest.length, ...restCauses, cost: roundCost(restCauses.cost) }
				: null,
		},
		patches: {
			rows: patches.shown.map(([, row]) => ({ ...row, refs: resolveRefs(state, row.refs) })),
			other: patches.rest.length
				? {
						patches: patches.rest.length,
						...sumRows(
							patches.rest.map(([, row]) => row),
							patchKeys,
						),
					}
				: null,
		},
	};
}
function contextReport(state: State, n: number) {
	const { shown, rest } = top([...state.context], n, (row) => row.weight);
	const totalWeight = [...state.context.values()].reduce((total, row) => total + row.weight, 0);
	const share = (weight: number) => (totalWeight ? weight / totalWeight : null);
	const other = sumRows(
		rest.map(([, row]) => row),
		contextKeys,
	);
	return {
		scope:
			"Recorded text characters, including the observed system sections and tool declarations at the head, times later selected assistant responses in the same episode. Window, gaps and branch boundaries limit the estimate. No image size estimate or private message content.",
		totalWeight,
		rows: shown.map(([kind, row]) => ({ kind, ...row, share: share(row.weight), refs: resolveRefs(state, row.refs) })),
		other: rest.length ? { kinds: rest.length, ...other, share: share(other.weight) } : null,
	};
}

function sessionsReport(state: State, n: number) {
	const keys = ["responses", "toolCalls", "errorResults", "nestedCalls"] as const;
	const { shown, rest } = top([...state.sessions.entries()], n, (row) => row.responseUsage.cost * 1e6 + row.responses);
	const responseUsage = usageSum(),
		otherUsage = usageSum();
	for (const [, row] of rest) {
		mergeUsage(responseUsage, row.responseUsage);
		mergeUsage(otherUsage, row.otherUsage);
	}
	const cost = (sum: UsageSum) => ({
		cost: rounded(sum).cost,
		costRecords: sum.costRecords,
		missingCost: sum.missingCost + sum.missing,
	});
	return {
		scope:
			"One row per JSONL session file or Durable conversation. responseCost is assistant response usage; otherCost is other windowed carriers. Neither is divided among tools.",
		rows: shown.map(([session, row]) => ({
			session,
			...sumRows([row], keys),
			responseCost: cost(row.responseUsage),
			otherCost: cost(row.otherUsage),
			first: new Date(row.first).toISOString(),
			last: new Date(row.last).toISOString(),
			firstRef: resolveRefs(state, [row.firstRef])[0],
			refs: resolveRefs(state, row.refs),
		})),
		other: rest.length
			? {
					sessions: rest.length,
					...sumRows(
						rest.map(([, row]) => row),
						keys,
					),
					responseCost: cost(responseUsage),
					otherCost: cost(otherUsage),
				}
			: null,
	};
}
function sourceCounts(store: StoreState) {
	const counts = {
		total: store.sources.length,
		done: 0,
		partial: 0,
		pending: 0,
		unreadable: 0,
		changed: 0,
		oversized: 0,
	};
	for (const source of store.sources) counts[source.status]++;
	return counts;
}
function skillsReport(state: State, n: number) {
	const { shown, rest } = top([...state.skills], n, (row) => row.commands + row.reads);
	return {
		scope:
			"Explicit /skill: commands in user messages, and model reads of a SKILL.md through the read tool, named by the skill's directory. Reads inside codemode and extension commands leave no countable record.",
		rows: shown.map(([skill, row]) => ({
			skill,
			commands: row.commands,
			reads: row.reads,
			refs: resolveRefs(state, row.refs),
		})),
		other: rest.length
			? {
					skills: rest.length,
					commands: rest.reduce((sum, [, row]) => sum + row.commands, 0),
					reads: rest.reduce((sum, [, row]) => sum + row.reads, 0),
				}
			: null,
	};
}
function report(state: State, limits: Limits) {
	const total = units();
	for (const store of state.stores)
		for (const key of Object.keys(total) as Array<keyof Units>) total[key] += store.units[key];
	const unfinished = state.stores.some((store) =>
		store.sources.some((source) => source.status === "pending" || source.status === "partial"),
	);
	const { perTool, report: repetition } = repetitionReport(state, limits.groups);
	return {
		window: { from: new Date(state.from).toISOString(), toExclusive: new Date(state.to).toISOString() },
		filters: state.filters,
		limitsPerStorePerRun: limits,
		complete: !unfinished && state.stores.every((store) => store.coverage.discoveryComplete),
		unreadableSources: {
			files: state.stores.reduce((sum, store) => sum + store.coverage.filesUnreadable, 0),
			directories: state.stores.reduce((sum, store) => sum + store.coverage.directoriesUnreadable, 0),
		},
		modelRequests: {
			exactProviderAttempts: null,
			reason:
				"Retained responses and generation tasks do not record every provider attempt; retries and preparation failures differ.",
		},
		stores: state.stores.map((store) => ({
			kind: store.kind,
			roots: store.roots,
			units: store.units,
			coverage: store.coverage,
			sources: sourceCounts(store),
		})),
		total,
		sessions: sessionsReport(state, limits.groups),
		tools: toolsReport(state, limits.groups, perTool),
		models: modelsReport(state, limits.groups),
		usage: usageReport(state, limits.groups),
		repetition,
		cache: cacheReport(state, limits.groups),
		context: contextReport(state, limits.groups),
		skills: skillsReport(state, limits.groups),
		changes: { count: state.changes.length, rows: state.changes.slice(0, limits.groups) },
		scope:
			"Retained records, not selected ancestry or unique executed work. Converted or copied histories may repeat across stores. Tool results record completion, not acceptance.",
		continuation: unfinished ? encode(state) : null,
	};
}
export async function collect(o: Options) {
	const state = o.resume ? await resumeState(o.resume) : newState(o);
	if (o.resume) await checkFinished(state);
	else await discover(state, o);
	if (o.groups !== undefined) state.groups = o.groups;
	const limits = { ...o.limits, groups: state.groups };
	for (const index of state.stores.keys()) await collectStore(state, index, limits);
	return report(state, limits);
}

function parseWindow(values: Map<string, string>) {
	const instants = ["--from", "--to"].map((key) => {
		const value = values.get(key) ?? "";
		const time = Date.parse(value);
		if (!Number.isFinite(time) || !/Z$|[+-]\d\d:\d\d$/u.test(value))
			throw new Error("Supply --from and --to ISO instants with timezone");
		return time;
	});
	if (instants[0] >= instants[1]) throw new Error("Expected from before to");
	return { from: instants[0], to: instants[1] };
}
function parseLimits(values: Map<string, string>): Limits {
	const limits = { ...defaults };
	for (const key of Object.keys(defaults) as Array<keyof Limits>) {
		const value = Number(values.get(`--${key}`) ?? defaults[key]);
		if (!Number.isSafeInteger(value) || value < 1 || value > defaults[key] * 16)
			throw new Error(`Invalid bound --${key}`);
		limits[key] = value;
	}
	return limits;
}
const list = (value: string | undefined) =>
	value === undefined
		? []
		: value
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean);
function parseFilters(values: Map<string, string>): Filters {
	const stores = list(values.get("--store"));
	for (const store of stores) if (!storeKinds.includes(store as StoreKind)) throw new Error(`Unknown store ${store}`);
	const sources = list(values.get("--source")).map((path) => resolve(path));
	for (const path of sources)
		if (!/\.(jsonl|sqlite)$/u.test(path)) throw new Error("A --source must name a .jsonl or .sqlite file");
	return {
		stores: stores.length ? (stores as StoreKind[]) : storeKinds,
		sources,
		tools: list(values.get("--tool")),
		models: list(values.get("--model")),
	};
}
const selection = ["--from", "--to", "--store", "--source", "--tool", "--model", "--agent-dir", "--agent-sessions-dir"];
export function parseArgs(args: string[]): Options {
	const values = new Map<string, string>();
	for (let i = 0; i < args.length; i += 2) {
		if (!args[i]?.startsWith("--") || !args[i + 1] || values.has(args[i]))
			throw new Error("Expected unique --flag value pairs; use --help");
		values.set(args[i], args[i + 1]);
	}
	const allowed = [...selection, "--resume", ...Object.keys(defaults).map((key) => `--${key}`)];
	for (const key of values.keys()) if (!allowed.includes(key)) throw new Error(`Unknown flag ${key}`);
	const limits = parseLimits(values);
	const resume = values.get("--resume");
	if (resume !== undefined) {
		if (selection.some((key) => values.has(key)))
			throw new Error("A continuation binds window, filters and sources; pass only --resume and bounds");
		return {
			from: 0,
			to: 0,
			limits,
			agentDir: "",
			agentSessionsDir: "",
			resume: resolve(resume),
			...(values.has("--groups") ? { groups: limits.groups } : {}),
		};
	}
	const { from, to } = parseWindow(values);
	const agentDir = resolve(values.get("--agent-dir") ?? process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
	return {
		from,
		to,
		limits,
		filters: parseFilters(values),
		agentDir,
		agentSessionsDir: resolve(
			values.get("--agent-sessions-dir") ?? process.env.PI_AGENT_SESSIONS_DIR ?? join(agentDir, "agent-sessions"),
		),
	};
}
const help = `Read-only retained Pi activity. Node with node:sqlite required.
Usage: node activity.mts --from ISO --to ISO [--store primary,durable,native] [--source FILE,...] [--tool NAME,...] [--model PROVIDER/MODEL,...]
         [--agent-dir PATH] [--agent-sessions-dir PATH] [bounds]
       node activity.mts --resume PREVIOUS_OUTPUT.json [bounds]
Bounds per store and run (positive integers, maximum 16 times default): ${JSON.stringify(defaults)}
Output: bounded JSON aggregates with exact references; no prompts or tool arguments. A non-null continuation resumes the same collection.
See references/activity-stores.md for units, filters and limits.`;
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	if (process.argv.includes("--help")) console.log(help);
	else {
		try {
			console.log(JSON.stringify(await collect(parseArgs(process.argv.slice(2))), null, 2));
		} catch (error) {
			console.error(error instanceof Error ? error.message : "Collection failed");
			process.exitCode = 1;
		}
	}
}
