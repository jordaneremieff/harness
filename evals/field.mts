import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { buildSessionProjection, type SessionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Call, type Choice, type Cue, type Expectation, score, type Verdict } from "./expectation.mts";

export const fieldFamilies = ["claude", "deepseek", "gemini", "glm", "gpt", "kimi"] as const;
export type FieldFamily = (typeof fieldFamilies)[number];

const MAX_FILES = 512;
const MAX_VISITS = 8192;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_FILE = 16 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const MAX_HEADER = 64 * 1024;
const MAX_ROUNDS = 128;
const MAX_CALLS = 128;
const MAX_WINDOWS = 512;
const MAX_EXPECTATIONS = 32;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SYMBOL = /^[a-z][a-z0-9-]{0,63}$/;
const object = (v: unknown): Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
function timestamp(v: unknown): number {
	if (typeof v !== "string" || !ISO.test(v)) return NaN;
	const time = Date.parse(v);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === v.slice(0, 19) ? time : NaN;
}

export function fieldPeriod(period: string): { from: string; until: string; start: number; end: number } {
	if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(period)) throw new Error("Use a UTC month in YYYY-MM form");
	const from = `${period}-01`;
	const start = Date.parse(from);
	const end = Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 1);
	return { from, until: new Date(end).toISOString().slice(0, 10), start, end };
}

type Category = "expectation" | "workaround";
export function fieldManifest(expectations: readonly Expectation[]) {
	if (expectations.length < 1 || expectations.length > MAX_EXPECTATIONS) throw new Error("Invalid field manifest size");
	const ids = new Set<string>();
	return expectations.map((expectation) => {
		const { id, rareCritical, category } = expectation;
		if (!SYMBOL.test(id) || ids.has(id) || (category !== undefined && category !== "workaround")) {
			throw new Error("Invalid field manifest symbol or category");
		}
		ids.add(id);
		return { id, rareCritical: rareCritical === true, category: (category ?? "expectation") as Category };
	});
}

function family(message: Record<string, unknown>): FieldFamily | null {
	const provider = str(message.provider);
	const model = str(message.responseModel ?? message.model).toLowerCase();
	if ((provider === "openai" || provider === "openai-codex") && /^(gpt-|o[134](?:-|$))/.test(model)) return "gpt";
	if (provider === "anthropic" && model.startsWith("claude-")) return "claude";
	if (
		["google", "google-vertex", "google-gemini-cli", "google-antigravity"].includes(provider) &&
		model.startsWith("gemini-")
	) {
		return "gemini";
	}
	if (["opencode", "opencode-go", "deepseek"].includes(provider) && model.startsWith("deepseek-")) return "deepseek";
	if (["opencode", "opencode-go", "zai"].includes(provider) && model.startsWith("glm-")) return "glm";
	if (["opencode", "opencode-go", "moonshot", "moonshotai"].includes(provider) && model.startsWith("kimi-")) {
		return "kimi";
	}
	return null;
}

export interface FieldWindow {
	cue: Cue;
	choice: Choice;
	/** The model family of the first recorded assistant response, not its configured selection. */
	family: FieldFamily | null;
	/** Recorded main-model USD cost for this window, or null for missing/incomplete usage. */
	cost: number | null;
	/** Private local replay only. This includes typed Pi messages and recorded tool declarations. */
	prefix(): SessionContext | null;
}

type Window = FieldWindow & { sections?: Record<string, string>; notice?: string };
type Snapshot = { session: string; windows: Window[] };
type Scan = Snapshot | "outside" | "invalid" | "unreadable" | "limit";
type Budget = { remaining: number; matchingFiles: number };

async function readHeader(file: FileHandle, size: number, budget: Budget) {
	const lead = Buffer.allocUnsafe(Math.min(size, MAX_HEADER));
	let position = 0;
	while (position < lead.length) {
		const chunk = Math.min(4096, lead.length - position);
		if (chunk > budget.remaining) return "limit" as const;
		const { bytesRead } = await file.read(lead, position, chunk, position);
		if (bytesRead === 0) break;
		budget.remaining -= bytesRead;
		const first = lead.subarray(position, position + bytesRead).indexOf(10);
		if (first >= 0) return { lead, read: position + bytesRead, firstLine: position + first };
		position += bytesRead;
	}
	return "invalid" as const;
}

async function readBody(file: FileHandle, before: Stats, lead: Buffer, from: number): Promise<Buffer | null> {
	const bytes = Buffer.allocUnsafe(before.size);
	lead.copy(bytes, 0, 0, from);
	let position = from;
	while (position < bytes.length) {
		const { bytesRead } = await file.read(bytes, position, bytes.length - position, position);
		if (bytesRead === 0) return null;
		position += bytesRead;
	}
	const after = await file.stat();
	return after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs
		? bytes
		: null;
}

async function scanFile(
	file: FileHandle,
	before: Stats,
	range: ReturnType<typeof fieldPeriod>,
	budget: Budget,
): Promise<Scan> {
	const leading = await readHeader(file, before.size, budget);
	if (typeof leading === "string") return leading;
	const { lead, read, firstLine } = leading;
	const header = object(JSON.parse(lead.subarray(0, firstLine).toString("utf8")));
	const created = timestamp(header.timestamp);
	if (header.type !== "session" || header.version !== 3 || !str(header.id) || !Number.isFinite(created))
		return "invalid";
	if (created < range.start || created >= range.end) return "outside";
	if (header.parentSession !== undefined) return "invalid";
	if (budget.matchingFiles === 0 || before.size > MAX_FILE || before.size - read > budget.remaining) return "limit";
	budget.matchingFiles--;
	budget.remaining -= before.size - read;
	const bytes = await readBody(file, before, lead, read);
	if (!bytes) return "invalid";
	const retained = new TextDecoder("utf-8", { fatal: true }).decode(
		bytes.subarray(firstLine + 1, bytes.lastIndexOf(10)),
	);
	return normalise(retained, str(header.id), created, range.end);
}

async function fileSnapshot(path: string, range: ReturnType<typeof fieldPeriod>, budget: Budget): Promise<Scan> {
	if (!path.endsWith(".jsonl")) return "invalid";
	try {
		const beforeOpen = await lstat(path);
		if (!beforeOpen.isFile()) return "invalid";
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const before = await file.stat();
			if (!before.isFile() || before.ino !== beforeOpen.ino || before.dev !== beforeOpen.dev) return "invalid";
			return await scanFile(file, before, range, budget);
		} finally {
			await file.close();
		}
	} catch {
		return "unreadable";
	}
}

function parseEntry(line: string, byId: Map<string, SessionEntry>, created: number): SessionEntry | null {
	const row = object(JSON.parse(line));
	const id = str(row.id);
	const t = timestamp(row.timestamp);
	if (!id || byId.has(id) || !str(row.type) || !Number.isFinite(t) || t < created) return null;
	if (row.parentId !== null) {
		const parent = byId.get(str(row.parentId));
		if (!parent || t < timestamp(parent.timestamp)) return null;
	}
	return row as unknown as SessionEntry;
}

function normalise(text: string, session: string, created: number, end: number): Scan {
	const lines = text ? text.split("\n") : [];
	if (lines.length > MAX_ENTRIES) return "limit";
	const byId = new Map<string, SessionEntry>();
	let leaf: SessionEntry | undefined;
	for (const line of lines) {
		const entry = parseEntry(line, byId, created);
		if (!entry) return "invalid";
		byId.set(entry.id, entry);
		leaf = entry;
	}
	// Reopening the ordinary file selects the last stored entry. A fork copied to another file is excluded above.
	const entries: SessionEntry[] = [];
	while (leaf) {
		entries.push(leaf);
		leaf = leaf.parentId === null ? undefined : byId.get(leaf.parentId);
	}
	entries.reverse();
	const result = windows(entries, end);
	return result === null ? "limit" : { session, windows: result };
}

function messageText(content: unknown): string {
	return typeof content === "string"
		? content
		: list(content)
				.map(object)
				.filter((block) => block.type === "text")
				.map((b) => str(b.text))
				.join("\n");
}

type Loadout = { tools: Set<string>; sections: Record<string, string> };
function toolNames(value: unknown): string[] | null {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return null;
	const names = value.map((entry) => str(object(entry).name));
	return names.every(Boolean) ? names : null;
}

function sectionPatch(value: unknown, prior?: Record<string, string>): Record<string, string> | undefined {
	const sections: Record<string, string> = Object.assign(Object.create(null), prior);
	if (value !== undefined && object(value) !== value) return undefined;
	for (const [key, next] of Object.entries(object(value))) {
		if (typeof next === "string") sections[key] = next;
		else if (next === null) delete sections[key];
		else return undefined;
	}
	return sections;
}

function patch(message: Record<string, unknown>, prior: Loadout | undefined, full: boolean): Loadout | undefined {
	if (!full && !prior) return undefined;
	if (full && (!Array.isArray(message.toolsAdded) || !message.sections)) return undefined;
	const added = toolNames(message.toolsAdded);
	const removed = toolNames(message.toolsRemoved);
	const sections = sectionPatch(message.sections, full ? undefined : prior?.sections);
	if (!added || !removed || !sections) return undefined;
	const tools = new Set(full ? [] : prior?.tools);
	for (const name of added) tools.add(name);
	for (const name of removed) tools.delete(name);
	return { tools, sections };
}

type Anchor = { kind: Cue["kind"]; text: string; id: string; notice?: string; task?: string };
type Suffix = { anchor: Anchor; first: number; loadout?: Loadout; call: number; result: number; response: number };
type Decision = {
	anchor: Anchor;
	choice: Choice;
	first: number;
	loadout?: Loadout;
	family: FieldFamily | null;
	responses: { text: string; cost: number | null }[];
	pending: Map<string, string>;
	results: Anchor[];
	suffixes: Suffix[];
	terminal: boolean;
	broken: boolean;
};

const anchorRole = { tool: "toolResult", notice: "custom", user: "user" } as const;
function projectPrefix(point: Suffix, entries: SessionEntry[]): SessionContext | null {
	if (!point.loadout || point.first === 0) return null;
	try {
		const before = entries[point.first - 1].id;
		const {
			entries: projected,
			messages,
			thinkingLevel,
			model,
		} = buildSessionProjection(entries.slice(0, point.first), before);
		const index = projected.findIndex((e) => e.sourceEntry.id === point.anchor.id);
		if (index < 0 || !keepsCueBoundary(point.anchor, projected.slice(index + 1))) return null;
		const message = projected[index].messages.at(-1);
		if (message?.role !== anchorRole[point.anchor.kind] || messageText(object(message).content) !== point.anchor.text)
			return null;
		return messages.some((m) => m.role === "system") ? { messages, thinkingLevel, model } : null;
	} catch {
		return null;
	}
}

function keepsCueBoundary(anchor: Anchor, after: ReturnType<typeof buildSessionProjection>["entries"]): boolean {
	return after.every(({ messages }) =>
		messages.every((message) => message.role === "system" || (anchor.kind === "user" && message.role === "custom")),
	);
}

function toWindow(turn: Decision, point: Suffix, entries: SessionEntry[]): Window {
	const complete = turn.terminal && !turn.broken && turn.pending.size === 0;
	const cue: Cue = { kind: point.anchor.kind, text: point.anchor.text };
	if (point.loadout) cue.tools = [...point.loadout.tools];
	if (point.anchor.task) cue.task = point.anchor.task;
	const responses = turn.responses.slice(point.response);
	const cost =
		complete && responses.every((r) => r.cost !== null) ? responses.reduce((sum, r) => sum + (r.cost ?? 0), 0) : null;
	const choice: Choice = {
		complete,
		calls: turn.choice.calls.slice(point.call),
		results: turn.choice.results.slice(point.result),
		get text() {
			return responses
				.map((r) => r.text)
				.filter(Boolean)
				.join("\n");
		},
	};
	return {
		cue,
		choice,
		family: turn.family,
		cost,
		sections: point.loadout?.sections,
		notice: point.anchor.notice,
		prefix: () => projectPrefix(point, entries),
	};
}

function responseCalls(message: Record<string, unknown>, decision: Decision): number | null {
	let calls = 0;
	for (const block of list(message.content).map(object)) {
		if (block.type !== "toolCall") continue;
		const id = str(block.id);
		const name = str(block.name);
		const args = object(block.arguments);
		if (!id || !name || decision.pending.has(id) || args !== block.arguments) {
			decision.broken = true;
			continue;
		}
		if (decision.choice.calls.length >= MAX_CALLS) return null;
		const call: Call = { id, batch: decision.responses.length - 1, name, args };
		decision.pending.set(id, name);
		decision.choice.calls.push(call);
		calls++;
	}
	return calls;
}

class WindowReader {
	readonly output: Window[] = [];
	private loadout?: Loadout;
	private sawSystem = false;
	private sawAssistant = false;
	private anchor?: Anchor;
	private task?: string;
	private decision?: Decision;

	private readonly entries: SessionEntry[];

	constructor(entries: SessionEntry[]) {
		this.entries = entries;
	}

	finish() {
		const turn = this.decision;
		this.decision = undefined;
		if (!turn) return;
		const first = { anchor: turn.anchor, first: turn.first, loadout: turn.loadout, call: 0, result: 0, response: 0 };
		for (const point of [first, ...turn.suffixes]) this.output.push(toWindow(turn, point, this.entries));
	}

	consume(entry: SessionEntry, index: number): boolean {
		switch (entry.type) {
			case "compaction":
				this.loadout = patch(object(entry.systemMessage), undefined, true);
				this.sawSystem = true;
				this.interrupt();
				break;
			case "context_edit":
			case "branch_summary":
				this.interrupt();
				break;
			case "custom_message":
				this.input(entry.id, "notice", object(entry));
				break;
			case "message":
				return this.message(entry.id, index, object(entry.message));
		}
		return true;
	}

	private interrupt() {
		this.finish();
		this.anchor = undefined;
		this.task = undefined;
	}

	private message(id: string, index: number, row: Record<string, unknown>): boolean {
		switch (row.role) {
			case "system":
				this.loadout = patch(row, this.loadout, !this.sawSystem && !this.sawAssistant);
				this.sawSystem = true;
				break;
			case "user":
				this.input(id, "user", row);
				break;
			case "custom":
				this.input(id, "notice", row);
				break;
			case "toolResult":
				this.toolResult(id, row);
				break;
			case "assistant":
				return this.assistant(index, row);
		}
		return true;
	}

	private input(id: string, kind: "user" | "notice", row: Record<string, unknown>) {
		// A custom message before the user's first response may be guidance attached to that user turn.
		if (kind === "notice" && this.anchor?.kind === "user") return;
		if (this.decision?.terminal || this.decision?.broken) this.task = undefined;
		this.finish();
		const text = messageText(row.content);
		if (kind === "user") this.task = text || undefined;
		this.anchor = text
			? { kind, text, id, ...(kind === "notice" ? { notice: str(row.customType), task: this.task } : {}) }
			: undefined;
	}

	private toolResult(entryId: string, row: Record<string, unknown>) {
		const turn = this.decision;
		if (!turn) return;
		const id = str(row.toolCallId);
		const name = str(row.toolName);
		if (!id || !name || turn.pending.get(id) !== name || typeof row.isError !== "boolean") {
			turn.broken = true;
			return;
		}
		turn.pending.delete(id);
		const text = messageText(row.content);
		turn.choice.results.push({ callId: id, name, text, error: row.isError });
		turn.results.push({ kind: "tool", text, id: entryId, task: this.task });
	}

	private nextResponse(index: number, who: FieldFamily | null) {
		const prior = this.decision;
		if (prior) {
			// A tool cue needs a proved generation boundary. The outer window keeps the whole causal chain.
			if (!prior.broken && prior.pending.size === 0 && prior.results.length === 1 && prior.results[0].text) {
				prior.suffixes.push({
					anchor: prior.results[0],
					first: index,
					loadout: this.loadout,
					call: prior.choice.calls.length,
					result: prior.choice.results.length,
					response: prior.responses.length,
				});
			}
			prior.results = [];
			if (prior.terminal || prior.pending.size !== 0) this.finish();
		}
		if (this.decision || !this.anchor) return;
		this.decision = {
			anchor: this.anchor,
			first: index,
			loadout: this.loadout,
			family: who,
			responses: [],
			pending: new Map(),
			results: [],
			suffixes: [],
			terminal: false,
			broken: false,
			choice: { calls: [], results: [], text: "", complete: false },
		};
		this.anchor = undefined;
	}

	private assistant(index: number, row: Record<string, unknown>): boolean {
		this.sawAssistant = true;
		const who = family(row);
		this.nextResponse(index, who);
		const turn = this.decision;
		if (!turn) return true;
		if (turn.responses.length >= MAX_ROUNDS) return false;
		if (turn.family !== who) turn.family = null;
		const cost = object(object(row.usage).cost).total;
		turn.responses.push({
			cost: typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null,
			text: messageText(row.content),
		});
		const calls = responseCalls(row, turn);
		if (calls === null) return false;
		turn.terminal = row.stopReason === "stop" && calls === 0 && Array.isArray(row.content);
		if (!(turn.terminal || (row.stopReason === "toolUse" && calls > 0))) turn.broken = true;
		return true;
	}
}

function windows(entries: SessionEntry[], end: number): Window[] | null {
	const reader = new WindowReader(entries);
	for (const [index, entry] of entries.entries()) {
		if (timestamp(entry.timestamp) >= end) break;
		if (reader.output.length > MAX_WINDOWS || !reader.consume(entry, index)) return null;
	}
	reader.finish();
	return reader.output.length > MAX_WINDOWS ? null : reader.output;
}

/** Read one private source in-process. Do not log windows or materialise prefixes before probe authorisation. */
export async function readOrdinaryWindows(file: string, period: string): Promise<FieldWindow[]> {
	const result = await fileSnapshot(file, fieldPeriod(period), { remaining: MAX_FILE, matchingFiles: 1 });
	return typeof result === "string" ? [] : result.windows;
}

type Coverage = {
	selected: number;
	outside: number;
	invalid: number;
	unreadable: number;
	limit: number;
	duplicate: number;
	unknownFamily: number;
	windows: number;
	discoveryLimited: boolean;
};

async function discover(source: string, coverage: Coverage): Promise<string[]> {
	const files: string[] = [];
	const directories = [source];
	let visits = 0;
	const scan = async (path: string) => {
		if (!(await lstat(path)).isDirectory()) throw new Error();
		for await (const entry of await opendir(path)) {
			if (++visits > MAX_VISITS) {
				coverage.discoveryLimited = true;
				break;
			}
			const next = join(path, entry.name);
			if (entry.isDirectory() && path === source) directories.push(next);
			if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(next);
		}
	};
	for (const directory of directories) {
		if (coverage.discoveryLimited) break;
		try {
			await scan(directory);
		} catch {
			coverage.unreadable++;
		}
	}
	return files.sort();
}

export interface FieldOptions {
	source?: string;
	files?: readonly string[];
	period: string;
	expectations: readonly Expectation[];
}

type Observations = {
	population: number;
	opportunities: number;
	uses: number;
	nonUses: number;
	passes: number;
	failures: number;
	available: number;
	unavailable: number;
	availabilityUnknown: number;
	unknownOpportunity: number;
	costs: [number, number, number];
	joint: number[];
};
type FieldRow = Observations & { id: string; category: Category; family: FieldFamily };
export interface FieldReport {
	readonly coverage: Readonly<Coverage>;
}
const reports = new WeakMap<FieldReport, { period: string; expectations: readonly Expectation[]; rows: FieldRow[] }>();

/** Local aggregate data only. Seal the public digest instead of serialising this result. */
export function fieldData(report: FieldReport) {
	const data = reports.get(report);
	if (!data) throw new Error("Field report was not produced by local collection");
	return structuredClone({ period: data.period, rows: data.rows });
}

export function fieldReportMatches(report: FieldReport, period: string, expectations: readonly Expectation[]): boolean {
	const data = reports.get(report);
	return (
		data !== undefined &&
		data.period === period &&
		data.expectations.length === expectations.length &&
		data.expectations.every((expected, index) => expected === expectations[index])
	);
}

function exposure(expectation: Expectation, w: Window): "available" | "unavailable" | "availabilityUnknown" {
	const features = expectation.feature.map((f) => {
		if ("tool" in f) return w.cue.tools?.includes(f.tool);
		if ("section" in f)
			return (
				w.sections && (f.sentence ? w.sections[f.section]?.includes(f.sentence) === true : f.section in w.sections)
			);
		return w.notice === f.notice ? true : undefined;
	});
	return features.includes(false) ? "unavailable" : features.includes(undefined) ? "availabilityUnknown" : "available";
}

type Evidence = { verdict: Verdict; window: Window };
/** Includes notice provenance checks. Keep the verdict and source window in process. */
export function scoreFieldWindow(expectation: Expectation, window: FieldWindow): Verdict {
	const notices = expectation.feature.flatMap((f) => ("notice" in f ? [f.notice] : []));
	const notice = (window as Window).notice;
	if (notices.length > 0 && (notice === undefined || !notices.includes(notice))) {
		return { need: null, use: null, pass: null };
	}
	return score(expectation, window.cue, window.choice);
}

function firstEvidence(expectation: Expectation, windows: Window[]): Evidence | undefined {
	for (const window of windows) {
		try {
			const verdict = scoreFieldWindow(expectation, window);
			if (verdict.need !== null) return { verdict, window };
		} catch {
			// Predicate exceptions may contain private content; treat the observation as unknown.
			return undefined;
		}
	}
	return undefined;
}

function costBand(cost: number | null): number {
	if (cost === null) return 3;
	if (cost < 0.01) return 0;
	return cost < 0.1 ? 1 : 2;
}

function observe(row: FieldRow, expectation: Expectation, windows: Window[]): void {
	row.population++;
	const evidence = firstEvidence(expectation, windows);
	if (!evidence) {
		row.unknownOpportunity++;
		return;
	}
	const { verdict: v, window } = evidence;
	row[exposure(expectation, window)]++;
	if (v.need !== "act") return;
	row.opportunities++;
	row.uses += Number(v.use === true);
	row.nonUses += Number(v.use === false);
	row.passes += Number(v.pass === true);
	row.failures += Number(v.pass === false);
	const cost = costBand(window.cost);
	if (cost !== 3) row.costs[cost]++;
	const use = v.use === null ? 2 : Number(v.use);
	const pass = v.pass === null ? 2 : Number(v.pass);
	row.joint[(use * 3 + pass) * 4 + cost]++;
}

function observeSnapshot(
	scan: Snapshot,
	coverage: Coverage,
	seen: Set<string>,
	rows: FieldRow[],
	expectations: readonly Expectation[],
) {
	if (seen.has(scan.session)) {
		coverage.duplicate++;
		return;
	}
	seen.add(scan.session);
	coverage.windows += scan.windows.length;
	const who = scan.windows[0]?.family;
	if (!who || !scan.windows.every((w) => w.family === who)) {
		coverage.unknownFamily++;
		return;
	}
	for (const [i, expectation] of expectations.entries()) {
		const row = rows[i * fieldFamilies.length + fieldFamilies.indexOf(who)];
		observe(row, expectation, scan.windows);
	}
}

export async function collectField(options: FieldOptions): Promise<FieldReport> {
	const range = fieldPeriod(options.period);
	const manifest = fieldManifest(options.expectations);
	if (Boolean(options.source) === Boolean(options.files) || (options.files?.length ?? 0) > MAX_FILES) {
		throw new Error("Select one ordinary session source within the file limit");
	}
	const coverage: Coverage = {
		selected: 0,
		outside: 0,
		invalid: 0,
		unreadable: 0,
		limit: 0,
		duplicate: 0,
		unknownFamily: 0,
		windows: 0,
		discoveryLimited: false,
	};
	const files = options.source ? await discover(options.source, coverage) : [...(options.files ?? [])].sort();
	const rows = manifest.flatMap(({ id, category }) =>
		fieldFamilies.map(
			(model): FieldRow => ({
				id,
				category,
				family: model,
				population: 0,
				opportunities: 0,
				uses: 0,
				nonUses: 0,
				passes: 0,
				failures: 0,
				available: 0,
				unavailable: 0,
				availabilityUnknown: 0,
				unknownOpportunity: 0,
				costs: [0, 0, 0],
				joint: new Array<number>(36).fill(0),
			}),
		),
	);
	const budget = { remaining: MAX_BYTES, matchingFiles: MAX_FILES };
	const seen = new Set<string>();
	for (const file of files) {
		coverage.selected++;
		const scan = await fileSnapshot(file, range, budget);
		if (typeof scan === "string") coverage[scan]++;
		else observeSnapshot(scan, coverage, seen, rows, options.expectations);
	}
	const report: FieldReport = Object.freeze(
		Object.defineProperty({}, "coverage", { value: Object.freeze(coverage) }),
	) as FieldReport;
	reports.set(report, { period: options.period, expectations: [...options.expectations], rows });
	return report;
}
