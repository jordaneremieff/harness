import { stripVTControlCharacters } from "node:util";
import type { SourceInfo } from "@earendil-works/pi-coding-agent";
import {
	collectSettings,
	type SettingField,
	type SettingsBus,
	type SettingsPublication,
} from "./configuration-protocol.ts";
import {
	LIMIT_DEFAULT,
	LIMIT_MAX,
	LIMIT_MIN,
	type MatchMode,
	NAME_MAX,
	QUERY_KINDS,
	type QueryKind,
} from "./contract.ts";
import { catalogHealth, HEALTH_BOUNDARIES, healthCoverage } from "./health.ts";
import { type ContextSnapshot, contextLines, hostFacts, type SessionFacts } from "./host.ts";
import type { ModelRecord, ModelSnapshot } from "./models.ts";

const MAX_TEXT_BYTES = 48 * 1024;
const MAX_TEXT_LINES = 1800;

export type Outcome =
	| "host_summary"
	| "ok"
	| "missing"
	| "ambiguous"
	| "partial"
	| "unavailable"
	| "invalid_arguments"
	| "cancelled";

export interface RawParams {
	kind?: unknown;
	name?: unknown;
	match?: unknown;
	search?: unknown;
	detail?: unknown;
	provider?: unknown;
	available?: unknown;
	health?: unknown;
	limit?: unknown;
	[key: string]: unknown;
}

export interface ParsedQuery {
	kind?: QueryKind;
	name?: string;
	match: MatchMode;
	search?: string[];
	detail: boolean;
	provider?: string;
	available?: boolean;
	health: boolean;
	limit: number;
}

export interface ToolSnapshotEntry {
	name: string;
	description?: string;
	sourceInfo: SourceInfo;
	parameters: unknown;
	outputSchema?: unknown;
	exposure?: string;
	namespace?: { name: string; aliases?: string[]; description?: string };
	promptGuidelines?: string[];
}

export interface CommandSnapshotEntry {
	name: string;
	description?: string;
	source: "extension" | "prompt" | "skill";
	sourceInfo: SourceInfo;
	invocation?: string | null;
}

export interface HostSnapshot {
	tools: ToolSnapshotEntry[];
	activeTools: string[];
	callableTools?: string[];
	commands: CommandSnapshotEntry[];
	contextFiles: string[] | null;
	availability: {
		tools: boolean;
		activeTools: boolean;
		callableTools?: boolean;
		commands: boolean;
	};
	at: number;
}

export interface SettingsSnapshot {
	publications: SettingsPublication[];
	available: boolean;
	collection: {
		status: "available" | "unavailable" | "disposed";
		slices: string[];
		malformed: number;
		omitted: number;
	};
}

export interface DurableCoverage {
	contributions: string[];
	ordinaryOnly: string[];
}

export interface LookupInput {
	params: RawParams;
	snapshot: HostSnapshot;
	session: SessionFacts;
	readContext: () => ContextSnapshot;
	models?: ModelSnapshot;
	settings?: SettingsSnapshot;
	durable?: DurableCoverage;
	signal?: AbortSignal;
}

export interface LookupResult {
	outcome: Outcome;
	text: string;
	details: Record<string, unknown>;
	structuredContent: Record<string, unknown>;
}

export function lookupIsError(outcome: Outcome): boolean {
	return outcome === "invalid_arguments" || outcome === "cancelled";
}

export function settingsReader(bus: SettingsBus) {
	let collector: ReturnType<typeof collectSettings> | undefined;
	const snapshot = (): SettingsSnapshot => {
		const collection = collector?.coverage() ?? {
			status: "unavailable" as const,
			slices: [],
			malformed: 0,
			omitted: 0,
		};
		return { publications: collector?.snapshots() ?? [], available: collection.status === "available", collection };
	};
	return {
		peek: snapshot,
		read(): SettingsSnapshot {
			try {
				if (collector) collector.refresh();
				else collector = collectSettings(bus);
				return snapshot();
			} catch {
				return {
					publications: [],
					available: false,
					collection: { status: "unavailable", slices: [], malformed: 0, omitted: 0 },
				};
			}
		},
		dispose() {
			collector?.dispose();
			collector = undefined;
		},
	};
}

function cleanLine(value: string, maxChars = 1024): string {
	const cleaned = stripVTControlCharacters(value).replace(/\s+/gu, " ").trim();
	return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function boundText(lines: string[]): { text: string; truncated: boolean } {
	const kept: string[] = [];
	let bytes = 0;
	let truncated = false;
	for (const line of lines) {
		if (kept.length >= MAX_TEXT_LINES) {
			truncated = true;
			break;
		}
		const size = Buffer.byteLength(line, "utf8") + 1;
		if (bytes + size > MAX_TEXT_BYTES) {
			truncated = true;
			break;
		}
		kept.push(line);
		bytes += size;
	}
	if (truncated) kept.push("... [output bounded; narrow filters or lower limit]");
	return { text: kept.join("\n"), truncated };
}

function fail(outcome: "invalid_arguments" | "cancelled", message: string): LookupResult {
	const payload = { outcome, message };
	return { outcome, text: `${outcome}: ${message}`, details: payload, structuredContent: payload };
}

const ALLOWED_KEYS = new Set(["kind", "name", "match", "search", "detail", "provider", "available", "health", "limit"]);

function isErrorResult(value: unknown): value is LookupResult {
	return typeof value === "object" && value !== null && "outcome" in value;
}

function parseStringField(raw: unknown, label: string, maxLen: number): string | undefined | LookupResult {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || raw.length === 0 || raw.length > maxLen) {
		return fail("invalid_arguments", `${label} must be a non-empty string up to ${maxLen} characters.`);
	}
	return raw;
}

function parseBoolField(
	raw: unknown,
	label: string,
	requiredKind?: QueryKind,
	kind?: QueryKind,
): boolean | undefined | LookupResult {
	if (raw === undefined) return undefined;
	if (typeof raw !== "boolean") return fail("invalid_arguments", `${label} must be a boolean.`);
	if (requiredKind && kind !== requiredKind)
		return fail("invalid_arguments", `${label} requires kind: "${requiredKind}".`);
	return raw;
}

function parseLimit(raw: unknown): number | LookupResult {
	if (raw === undefined) return LIMIT_DEFAULT;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < LIMIT_MIN || raw > LIMIT_MAX) {
		return fail("invalid_arguments", `limit must be an integer from ${LIMIT_MIN} to ${LIMIT_MAX}.`);
	}
	return raw;
}

function parseSearch(raw: unknown): string[] | undefined | LookupResult {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || raw.length > NAME_MAX) {
		return fail("invalid_arguments", `search must be a string up to ${NAME_MAX} characters.`);
	}
	return raw
		.trim()
		.toLowerCase()
		.split(/\s+/u)
		.filter((term) => term.length > 0);
}

function parseKind(raw: unknown): QueryKind | undefined | LookupResult {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || !(QUERY_KINDS as readonly string[]).includes(raw)) {
		return fail("invalid_arguments", `kind must be one of ${QUERY_KINDS.join(", ")}.`);
	}
	return raw as QueryKind;
}

function parseMatch(raw: unknown): MatchMode | LookupResult {
	if (raw === undefined) return "exact";
	if (raw === "exact" || raw === "substring") return raw;
	return fail("invalid_arguments", 'match must be "exact" or "substring".');
}

export function parseParams(
	raw: RawParams,
): { mode: "summary" } | { mode: "query"; query: ParsedQuery } | LookupResult {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return fail("invalid_arguments", "Arguments must be a plain object.");
	}
	const unknownKey = Object.keys(raw).find((key) => !ALLOWED_KEYS.has(key));
	if (unknownKey) return fail("invalid_arguments", `Unknown parameter "${unknownKey}".`);
	if (Object.keys(raw).every((key) => raw[key] === undefined)) return { mode: "summary" };

	const kind = parseKind(raw.kind);
	const kindValue = isErrorResult(kind) ? undefined : kind;
	const name = parseStringField(raw.name, "name", NAME_MAX);
	const match = parseMatch(raw.match);
	const search = parseSearch(raw.search);
	const detail = parseBoolField(raw.detail, "detail");
	const provider = parseStringField(raw.provider, "provider", NAME_MAX);
	const available = parseBoolField(raw.available, "available", "model", kindValue);
	const health = parseBoolField(raw.health, "health", "model", kindValue);
	const limit = parseLimit(raw.limit);

	for (const parsed of [kind, name, match, search, detail, provider, available, health, limit]) {
		if (isErrorResult(parsed)) return parsed;
	}
	if (provider !== undefined && kindValue !== "model")
		return fail("invalid_arguments", 'provider requires kind: "model".');
	if (detail === true && (kindValue !== "tool" || name === undefined || match !== "exact" || search !== undefined)) {
		return fail("invalid_arguments", 'detail: true requires kind: "tool", an exact name, and no search.');
	}
	return {
		mode: "query",
		query: {
			kind: kindValue,
			name: name as string | undefined,
			match: match as MatchMode,
			search: search as string[] | undefined,
			detail: (detail as boolean | undefined) ?? false,
			provider: provider as string | undefined,
			available: available as boolean | undefined,
			health: (health as boolean | undefined) ?? false,
			limit: limit as number,
		},
	};
}

function matchesTerms(terms: string[] | undefined, fields: (string | undefined)[]): boolean {
	if (terms === undefined) return true;
	if (terms.length === 0) return false;
	const haystack = fields
		.filter((value): value is string => typeof value === "string" && value.length > 0)
		.map((v) => v.toLowerCase());
	return terms.every((term) => haystack.some((field) => field.includes(term)));
}

function matchesName(
	candidate: string,
	queryName: string | undefined,
	match: MatchMode,
	aliases: string[] = [],
): boolean {
	if (queryName === undefined) return true;
	const targets = [candidate, ...aliases];
	return match === "exact" ? targets.some((t) => t === queryName) : targets.some((t) => t.includes(queryName));
}

function summaryResult(input: LookupInput): LookupResult {
	const context = input.readContext();
	const facts = hostFacts(input.session);
	const lines: string[] = [
		"outcome: host_summary",
		...contextLines(context),
		"",
		"HOST",
		...facts.map((entry) => {
			const val = entry.value === null ? "unavailable" : entry.value;
			const extra = [entry.exists === undefined ? undefined : `exists=${entry.exists}`, entry.note]
				.filter(Boolean)
				.join("; ");
			return `- ${entry.key}: ${val}${extra ? ` (${extra})` : ""}`;
		}),
	];
	if (input.durable) {
		lines.push(
			"",
			"DURABLE",
			`- contributions: ${input.durable.contributions.join(", ") || "none"}`,
			...(input.durable.ordinaryOnly.length > 0 ? [`- ordinaryOnly: ${input.durable.ordinaryOnly.join(", ")}`] : []),
		);
	}
	const { text, truncated } = boundText(lines);
	const data = {
		outcome: "host_summary" as const,
		context,
		facts,
		...(input.durable ? { durable: input.durable } : {}),
		truncated,
	};
	return { outcome: "host_summary", text, details: data, structuredContent: data };
}

function declarationMeta(field: SettingField) {
	const {
		type: _t,
		env: _e,
		description: _d,
		secret: _s,
		apply,
		default: fallback,
		defaultText,
		schema,
		...constraints
	} = field;
	return {
		apply,
		...(fallback === undefined ? {} : { default: fallback }),
		...(defaultText === undefined ? {} : { defaultText }),
		...(schema === undefined ? {} : { schema }),
		constraints,
	};
}

function projectSettings(publications: SettingsPublication[]) {
	return publications
		.flatMap((pub) =>
			pub.records.map((record) => ({
				kind: "setting" as const,
				...record,
				...declarationMeta(pub.declaration.fields[record.key]),
				slice: pub.slice,
				documentPath: pub.source.path,
				documentStatus: pub.source.status,
				observedAt: pub.source.observedAt,
				diagnostics: pub.diagnostics.filter((diag) => diag.field === record.name),
			})),
		)
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function formatSettingLines(rec: ReturnType<typeof projectSettings>[number]): string[] {
	const val = rec.secret ? rec.secretState : rec.value === undefined ? "unset" : JSON.stringify(rec.value);
	const applies = rec.apply === "use" ? "next use" : rec.apply;
	return [
		`- ${rec.name} = ${cleanLine(String(val), 256)} (origin: ${rec.origin}, status: ${rec.status}, env: ${rec.env}, applies: ${applies})`,
		`  ${cleanLine(rec.description, 256)}`,
		...rec.diagnostics.map((diag) => `  diagnostic: ${diag.code}: ${cleanLine(diag.message, 256)}`),
	];
}

function settingsOutcome(snap: SettingsSnapshot, partial: boolean, matchCount: number): Outcome {
	if (!snap.available || snap.publications.length === 0) return "unavailable";
	if (partial) return "partial";
	return matchCount > 0 ? "ok" : "missing";
}

function settingsResult(query: ParsedQuery, snapshot: SettingsSnapshot | undefined): LookupResult {
	const snap: SettingsSnapshot = snapshot ?? {
		publications: [],
		available: false,
		collection: { status: "unavailable", slices: [], malformed: 0, omitted: 0 },
	};
	const matched = projectSettings(snap.publications).filter(
		(record) =>
			matchesName(record.name, query.name, query.match) &&
			matchesTerms(query.search, [record.name, record.description, record.env]),
	);
	const records = matched.slice(0, query.limit);
	const partial =
		snap.collection.malformed > 0 ||
		snap.collection.omitted > 0 ||
		snap.publications.some((pub) => pub.diagnostics.some((diag) => diag.code === "coverage"));
	const outcome = settingsOutcome(snap, partial, matched.length);
	const lines = [
		`outcome: ${outcome} (${records.length}/${matched.length} settings)`,
		...(outcome === "unavailable" ? ["No loaded settings publisher responded."] : []),
		...(partial ? ["Publication coverage is partial; absence is not established."] : []),
		...records.flatMap(formatSettingLines),
	];
	const settingsCoverage = {
		available: snap.available,
		respondingSlices: snap.publications.map((pub) => pub.slice).sort(),
		collection: snap.collection,
		publications: snap.publications.map((pub) => ({
			slice: pub.slice,
			documentPath: pub.source.path,
			documentStatus: pub.source.status,
			observedAt: pub.source.observedAt,
			diagnostics: pub.diagnostics,
		})),
	};
	const { text, truncated } = boundText(lines);
	const data = {
		outcome,
		total: matched.length,
		truncated: truncated || records.length < matched.length,
		records,
		settingsCoverage,
	};
	return { outcome, text, details: data, structuredContent: data };
}

function modelMatches(record: ModelRecord, query: ParsedQuery): boolean {
	if (query.provider !== undefined && record.provider !== query.provider) return false;
	if (query.available !== undefined && record.available !== query.available) return false;
	if (!matchesName(record.name, query.name, query.match)) return false;
	return matchesTerms(query.search, [record.name, record.provider, record.id, record.displayName ?? undefined]);
}

function formatModelLine(rec: ModelRecord): string {
	const availability = rec.available === true ? "available" : rec.available === false ? "unavailable" : "avail=unknown";
	const auth =
		rec.configuredAuth === true
			? `auth=${rec.authSource ?? "yes"}`
			: rec.configuredAuth === false
				? "no-auth"
				: undefined;
	const flags = [
		rec.selected ? "selected" : undefined,
		availability,
		auth,
		rec.reasoning ? "reasoning" : undefined,
		rec.contextWindow ? `ctx=${rec.contextWindow}` : undefined,
	]
		.filter(Boolean)
		.join(", ");
	return `- ${rec.name} (${cleanLine(rec.displayName ?? rec.id, 120)}): ${flags}`;
}

function modelHealthResult(query: ParsedQuery, snapshot: ModelSnapshot): LookupResult {
	const allFindings = catalogHealth(snapshot).filter((rec) => modelMatches(rec, query));
	const records = allFindings.slice(0, query.limit);
	const partial = !snapshot.catalogAvailable || snapshot.catalogError;
	const outcome: Outcome =
		!snapshot.catalogAvailable && snapshot.records.length === 0 ? "unavailable" : partial ? "partial" : "ok";
	const lines = [
		`outcome: ${outcome} (${records.length}/${allFindings.length} model health findings)`,
		...records.map((rec) => `- ${rec.name}: ${rec.findings.map((f) => `${f.code} (${f.reason})`).join("; ")}`),
		...HEALTH_BOUNDARIES.map((b) => `note: ${b}`),
	];
	const { text, truncated } = boundText(lines);
	const data = {
		outcome,
		total: allFindings.length,
		truncated: truncated || records.length < allFindings.length,
		records,
		coverage: healthCoverage(snapshot),
	};
	return { outcome, text, details: data, structuredContent: data };
}

function modelsResult(query: ParsedQuery, snapshot: ModelSnapshot | undefined): LookupResult {
	if (!snapshot) {
		const data = { outcome: "unavailable" as const, total: 0, truncated: false, records: [] };
		return {
			outcome: "unavailable",
			text: "outcome: unavailable (model catalogue unavailable)",
			details: data,
			structuredContent: data,
		};
	}
	if (query.health) return modelHealthResult(query, snapshot);
	const matched = snapshot.records.filter((rec) => modelMatches(rec, query));
	const records = matched.slice(0, query.limit);
	const outcome: Outcome =
		!snapshot.catalogAvailable && snapshot.records.length === 0
			? "unavailable"
			: snapshot.catalogError
				? "partial"
				: matched.length > 0
					? "ok"
					: "missing";
	const lines = [
		`outcome: ${outcome} (${records.length}/${matched.length} chat models)`,
		...records.map(formatModelLine),
	];
	const { text, truncated } = boundText(lines);
	const data = {
		outcome,
		total: matched.length,
		truncated: truncated || records.length < matched.length,
		catalogAvailable: snapshot.catalogAvailable,
		catalogError: snapshot.catalogError,
		records,
	};
	return { outcome, text, details: data, structuredContent: data };
}

interface ResourceRecord {
	kind: "tool" | "command" | "skill" | "prompt";
	name: string;
	description?: string;
	sourceInfo: SourceInfo;
	active?: boolean;
	callable?: boolean;
	exposure?: string;
	namespace?: { name: string; aliases?: string[]; description?: string };
	invocation?: string;
	parameters?: unknown;
	outputSchema?: unknown;
	promptGuidelines?: string[];
}

function contextFilesResult(query: ParsedQuery, files: string[] | null): LookupResult {
	if (files === null) {
		const data = { outcome: "unavailable" as const, total: 0, truncated: false, records: [] };
		return {
			outcome: "unavailable",
			text: "outcome: unavailable (context files not yet observed)",
			details: data,
			structuredContent: data,
		};
	}
	const matched = files
		.filter((path) => matchesName(path, query.name, query.match) && matchesTerms(query.search, [path]))
		.map((path) => ({ kind: "context_file" as const, path }));
	const records = matched.slice(0, query.limit);
	const outcome: Outcome = matched.length > 0 ? "ok" : "missing";
	const lines = [
		`outcome: ${outcome} (${records.length}/${matched.length} context files)`,
		...records.map((r) => `- ${r.path}`),
	];
	const { text, truncated } = boundText(lines);
	const data = { outcome, total: matched.length, truncated: truncated || records.length < matched.length, records };
	return { outcome, text, details: data, structuredContent: data };
}

function projectToolRecord(
	tool: ToolSnapshotEntry,
	active: Set<string>,
	callable: Set<string> | undefined,
	detail: boolean,
): ResourceRecord {
	const rec: ResourceRecord = {
		kind: "tool",
		name: tool.name,
		sourceInfo: tool.sourceInfo,
		active: active.has(tool.name),
	};
	if (tool.description) rec.description = tool.description;
	if (callable) rec.callable = callable.has(tool.name);
	if (tool.exposure) rec.exposure = tool.exposure;
	if (tool.namespace) rec.namespace = tool.namespace;
	if (detail) {
		rec.parameters = tool.parameters;
		if (tool.outputSchema !== undefined) rec.outputSchema = tool.outputSchema;
		if (tool.promptGuidelines) rec.promptGuidelines = tool.promptGuidelines;
	}
	return rec;
}

function projectCommandRecord(cmd: CommandSnapshotEntry): ResourceRecord {
	return {
		kind: cmd.source === "extension" ? "command" : cmd.source,
		name: cmd.name,
		...(cmd.description ? { description: cmd.description } : {}),
		sourceInfo: cmd.sourceInfo,
		...(cmd.invocation ? { invocation: cmd.invocation } : {}),
	};
}

function collectResources(query: ParsedQuery, snapshot: HostSnapshot): ResourceRecord[] {
	const active = new Set(snapshot.activeTools);
	const callable = snapshot.callableTools ? new Set(snapshot.callableTools) : undefined;
	const tools =
		query.kind === undefined || query.kind === "tool"
			? snapshot.tools.map((tool) => projectToolRecord(tool, active, callable, query.detail))
			: [];
	const commands =
		query.kind === "tool"
			? []
			: snapshot.commands
					.map(projectCommandRecord)
					.filter((rec) => query.kind === undefined || query.kind === rec.kind);
	return [...tools, ...commands];
}

function formatResourceLines(rec: ResourceRecord, detail: boolean): string[] {
	const activeLabel = rec.active === undefined ? undefined : rec.active ? "active" : "inactive";
	const meta = [
		rec.kind,
		activeLabel,
		rec.exposure ? `exposure=${rec.exposure}` : undefined,
		rec.namespace ? `ns=${rec.namespace.name}` : undefined,
		rec.sourceInfo.path,
	]
		.filter(Boolean)
		.join(" | ");
	const lines = [`- ${rec.name} (${meta})${rec.description ? `: ${cleanLine(rec.description, 240)}` : ""}`];
	if (detail && rec.parameters !== undefined) {
		lines.push(`  parameters: ${JSON.stringify(rec.parameters)}`);
		if (rec.outputSchema !== undefined) lines.push(`  outputSchema: ${JSON.stringify(rec.outputSchema)}`);
		if (rec.promptGuidelines?.length) lines.push(`  guidelines: ${rec.promptGuidelines.join(" | ")}`);
	}
	return lines;
}

function resourceOutcome(query: ParsedQuery, availability: HostSnapshot["availability"], matchCount: number): Outcome {
	const wantsTools = query.kind === undefined || query.kind === "tool";
	const wantsCommands = query.kind !== "tool";
	if (wantsTools && !wantsCommands && !availability.tools) return "unavailable";
	if (wantsCommands && !wantsTools && !availability.commands) return "unavailable";
	if (wantsTools && wantsCommands && !availability.tools && !availability.commands) return "unavailable";
	if (wantsTools && wantsCommands && (!availability.tools || !availability.commands)) return "partial";
	return matchCount > 0 ? "ok" : "missing";
}

function resourcesResult(query: ParsedQuery, snapshot: HostSnapshot): LookupResult {
	if (query.kind === "context_file") return contextFilesResult(query, snapshot.contextFiles);
	const matched = collectResources(query, snapshot).filter((rec) => {
		const aliases = rec.kind === "skill" ? [`skill:${rec.name}`, `/skill:${rec.name}`] : [];
		return (
			matchesName(rec.name, query.name, query.match, aliases) &&
			matchesTerms(query.search, [
				rec.name,
				rec.description,
				rec.namespace?.name,
				...(rec.namespace?.aliases ?? []),
				rec.namespace?.description,
				...(rec.promptGuidelines ?? []),
			])
		);
	});
	if (query.detail && matched.length > 1) {
		const data = {
			outcome: "ambiguous" as const,
			total: matched.length,
			truncated: false,
			records: matched.slice(0, query.limit),
		};
		return {
			outcome: "ambiguous",
			text: `outcome: ambiguous (${matched.length} tool registrations matched "${query.name}")`,
			details: data,
			structuredContent: data,
		};
	}
	const records = matched.slice(0, query.limit);
	const outcome = resourceOutcome(query, snapshot.availability, matched.length);
	const lines = [
		`outcome: ${outcome} (${records.length}/${matched.length} records)`,
		...records.flatMap((rec) => formatResourceLines(rec, query.detail)),
	];
	const { text, truncated } = boundText(lines);
	const data = {
		outcome,
		total: matched.length,
		truncated: truncated || records.length < matched.length,
		records,
	};
	return { outcome, text, details: data, structuredContent: data };
}

export function lookup(input: LookupInput): LookupResult {
	if (input.signal?.aborted) return fail("cancelled", "Lookup cancelled.");
	const parsed = parseParams(input.params);
	if ("outcome" in parsed) return parsed;
	if (parsed.mode === "summary") return summaryResult(input);
	const { query } = parsed;
	if (query.kind === "setting") return settingsResult(query, input.settings);
	if (query.kind === "model") return modelsResult(query, input.models);
	return resourcesResult(query, input.snapshot);
}
