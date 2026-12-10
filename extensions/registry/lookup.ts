/**
 * Query orchestration: one pure step from a host snapshot to a bounded result.
 *
 * Outcomes stay distinct. `missing` is only reachable when every surface the
 * query needs answered and every scan the query needed completed; an
 * unavailable surface produces `unavailable` and a byte-bounded scan produces
 * `partial`, so an incomplete look never reads as an established absence.
 */

import { discoveryPage } from "./discovery.ts";
import { settingsPage, type SettingsSnapshot } from "./configuration.ts";
import type { ModelSnapshot } from "./models.ts";
import {
	type Assembled,
	BOUNDARY_LINES,
	type DurableCoverage,
	durableCoverageLines,
	INVENTORY_BOUNDARY,
	PROMPT_BOUNDARY,
	type ResourceBoundaryContext,
	fullRecordQuery,
	resourceBoundaries,
	type Block,
	boundResult,
	type BoundedResult,
	escapeJsonControls,
	hostFactLines,
	isoTime,
	matchBlock,
	observationLines,
	type Outcome,
	outcomeLine,
	queryLine,
	recordBlock,
} from "./format.ts";
import {
	type ContextSnapshot,
	contextLines,
	type HostAccessors,
	hostFacts,
	installedAccessors,
	type SessionFacts,
} from "./host.ts";
import {
	type CursorState,
	type FileStamp,
	decodeCursor,
	encodeCursor,
	fingerprintRecords,
	hasAnySelector,
	paginate,
	parseQuery,
	type Query,
	QueryError,
	type RawParams,
	selectRecords,
	stampsEqual,
} from "./query.ts";
import { buildRecords, type HostSnapshot, type ResourceRecord } from "./records.ts";
import { resolveScanTarget, type ScanResult, scanFile } from "./scan.ts";

/** Native-source wording and coverage a non-Pi entrypoint supplies; absent for the ordinary tool. */
export interface DurableLookupContext {
	readonly coverage: DurableCoverage;
	/** Names the command-bearing surface in the host summary. */
	readonly commandSurface?: string;
	readonly boundaries?: ResourceBoundaryContext;
}

export interface LookupRequest {
	params: RawParams;
	snapshot: HostSnapshot;
	models?: ModelSnapshot;
	settings?: SettingsSnapshot;
	readContext?: () => ContextSnapshot;
	session: SessionFacts;
	epoch: string;
	signal?: AbortSignal;
	accessors?: HostAccessors;
	scan?: (path: string, needle: string, signal?: AbortSignal) => Promise<ScanResult>;
	durable?: DurableLookupContext;
}

export interface LookupResult extends BoundedResult {
	outcome: Outcome;
}

export function lookupIsError(outcome: Outcome): boolean {
	switch (outcome) {
		case "invalid_arguments":
		case "stale_cursor":
		case "io_error":
		case "cancelled":
			return true;
		case "ok":
		case "host_summary":
		case "missing":
		case "ambiguous":
		case "unavailable":
		case "partial":
			return false;
	}
	const exhaustive: never = outcome;
	return exhaustive;
}

function surfacesFor(query: Query): { tools: boolean; commands: boolean } {
	if (query.kind === "tool") return { tools: true, commands: false };
	if (query.contains !== undefined) return { tools: false, commands: true };
	if (query.kind !== undefined) return { tools: false, commands: true };
	return { tools: true, commands: true };
}

function finish(outcome: Outcome, assembled: Assembled): LookupResult {
	const bounded = boundResult({
		...assembled,
		details: { ...assembled.details, outcome },
	});
	return { ...bounded, outcome };
}

function baseHeader(outcome: Outcome, at: number, extra: string[]): string[] {
	return [...outcomeLine(outcome), `observed at: ${isoTime(at)}`, ...extra];
}

function boundariesFor(request: LookupRequest, records: ResourceRecord[]): string[] {
	return resourceBoundaries(records, request.durable?.boundaries);
}

function hostSummary(request: LookupRequest, records: ResourceRecord[]): LookupResult {
	const { snapshot } = request;
	const counts = { tool: 0, command: 0, skill: 0, prompt: 0 };
	for (const record of records) counts[record.kind] += 1;
	const activeCount = snapshot.availability.activeTools ? snapshot.activeTools.length : null;
	const context = request.readContext?.();
	const assembled: Assembled = {
		header: [
			...baseHeader("host_summary", snapshot.at, []),
			...hostFactLines(hostFacts(request.session, request.accessors ?? installedAccessors)),
			"",
			...(context ? [...contextLines(context).map(escapeJsonControls), ""] : []),
			"SURFACES",
			`- tool registry: ${snapshot.availability.tools ? `available (${counts.tool} configured)` : "unavailable"}`,
			`- active tools: ${activeCount === null ? "unavailable" : `available (${activeCount} active)`}`,
			`- ${request.durable?.commandSurface ?? "slash-command registry"}: ${
				snapshot.availability.commands
					? `available (${counts.command} commands, ${counts.skill} skills, ${counts.prompt} prompts)`
					: "unavailable"
			}`,
			"",
			...observationLines(snapshot.observation),
			...(request.durable ? ["", ...durableCoverageLines(request.durable.coverage)] : []),
			PROMPT_BOUNDARY,
			...BOUNDARY_LINES,
			request.durable?.boundaries?.inventory ?? INVENTORY_BOUNDARY,
			"No preference data.",
		],
		blocks: [],
		footer: [],
		details: {
			host: true,
			...(context ? { context } : {}),
			counts,
			activeToolCount: activeCount,
			availability: { ...snapshot.availability },
			observed: snapshot.observation !== null,
		},
	};
	return finish("host_summary", assembled);
}

function unavailableResult(
	request: LookupRequest,
	query: Query,
	needed: { tools: boolean; commands: boolean },
): LookupResult {
	const missingSurfaces = [
		...(needed.tools && !request.snapshot.availability.tools ? ["tool registry"] : []),
		...(needed.commands && !request.snapshot.availability.commands ? ["slash-command registry"] : []),
	];
	const matched = selectRecords(buildRecords(request.snapshot), query);
	const assembled: Assembled = {
		header: baseHeader("unavailable", request.snapshot.at, [
			`query: ${queryLine(query)}`,
			`unavailable surfaces: ${missingSurfaces.join(", ")}`,
			"Known records: registration evidence at the observation time above.",
			"This is not an absence result.",
			"Incomplete inventories have no continuation; query an available resource kind for paged results.",
		]),
		blocks: matched.slice(0, query.limit).map((record) => recordBlock(record, fullRecordQuery(query))),
		page: {
			total: matched.length,
			offset: 0,
			unavailableReason: "The requested resource inventory is incomplete; no safe continuation is available.",
		},
		pageSummary: (kept) => (kept < matched.length ? `records: ${matched.length} known matches | offset 0` : undefined),
		footer: (kept) => [
			...(fullRecordQuery(query) ? observationLines(request.snapshot.observation) : []),
			...boundariesFor(request, matched.slice(0, kept)),
		],
		details: {
			unavailableSurfaces: missingSurfaces,
			query,
			total: matched.length,
			incompleteInventory: true,
			scanned: false,
		},
	};
	return finish("unavailable", assembled);
}

function unavailableTargetResult(request: LookupRequest, query: Query): LookupResult {
	return finish("unavailable", {
		header: baseHeader("unavailable", request.snapshot.at, [
			"The matched skill or prompt has no usable absolute file source. No file was opened.",
			...BOUNDARY_LINES,
		]),
		blocks: [],
		footer: [],
		details: { query, scanned: false, reason: "The matched resource has no usable absolute file source." },
	});
}

function missingTargetResult(request: LookupRequest, query: Query): LookupResult {
	return finish("missing", {
		header: baseHeader("missing", request.snapshot.at, [
			`query: ${queryLine(query)}`,
			"No file-backed skill or prompt matched this name and kind, so no file was opened.",
			"",
			...observationLines(request.snapshot.observation),
			"",
			...boundariesFor(request, []),
		]),
		blocks: [],
		footer: [],
		details: { query, scanned: false },
	});
}

function ambiguousTargetResult(
	request: LookupRequest,
	query: Query,
	candidates: ResourceRecord[],
	offset: number,
	fingerprint: string,
): LookupResult {
	const page = paginate(candidates, offset, query.limit);
	return finish("ambiguous", {
		header: baseHeader("ambiguous", request.snapshot.at, [
			`query: ${queryLine(query)}`,
			`${candidates.length} file-backed resources match; a content query needs exactly one.`,
			"Candidate records: registration evidence at the observation time above.",
			"Narrow the query with an exact name or a kind. No file was opened.",
			"",
		]),
		blocks: page.items.map((record) => recordBlock(record, fullRecordQuery(query))),
		page: { total: candidates.length, offset: page.offset },
		footer: (kept) => [...boundariesFor(request, page.items.slice(0, kept))],
		details: { query, scanned: false, candidates: candidates.length, offset: page.offset },
		continuation: (kept) =>
			offset + kept < candidates.length
				? encodeCursor({ query, offset: offset + kept, fingerprint, epoch: request.epoch })
				: undefined,
	});
}

function cancelledScanResult(request: LookupRequest, query: Query): LookupResult {
	return finish("cancelled", {
		header: baseHeader("cancelled", request.snapshot.at, [
			`query: ${queryLine(query)}`,
			"The scan was cancelled and the file handle was closed. No absence is established.",
			"",
			...BOUNDARY_LINES,
		]),
		blocks: [],
		footer: [],
		details: { query, scanned: false, cancelled: true },
	});
}

function ioErrorScanResult(
	request: LookupRequest,
	query: Query,
	record: ResourceRecord,
	scan: ScanResult,
): LookupResult {
	return finish("io_error", {
		header: baseHeader("io_error", request.snapshot.at, [
			`query: ${queryLine(query)}`,
			`source: ${record.sourceInfo.path}`,
			`read failed: ${scan.error ?? "unknown error"}`,
			"This is a read failure, not an absence result.",
			"",
			...BOUNDARY_LINES,
		]),
		blocks: [],
		footer: [],
		details: { query, scanned: false, ioError: scan.error ?? "unknown error" },
	});
}

function unavailableScanResult(
	request: LookupRequest,
	query: Query,
	record: ResourceRecord,
	scan: ScanResult,
): LookupResult {
	return finish("unavailable", {
		header: baseHeader("unavailable", request.snapshot.at, [
			`source: ${record.sourceInfo.path}`,
			"The current file has invalid or non-object frontmatter.",
			"Skill metadata is unavailable. This is not an absence result.",
			...BOUNDARY_LINES,
		]),
		blocks: [],
		footer: [],
		details: { query, scanned: true, frontmatter: scan.frontmatter },
	});
}

/** Early scan outcomes that end the request before any match is paged. */
function scanFailureResult(
	request: LookupRequest,
	query: Query,
	record: ResourceRecord,
	scan: ScanResult,
	expectedStamp: FileStamp | undefined,
): LookupResult | null {
	if (scan.outcome === "cancelled") return cancelledScanResult(request, query);
	if (scan.outcome === "io_error") {
		if (expectedStamp !== undefined) return staleCursor(request, "the scanned source is no longer readable");
		return ioErrorScanResult(request, query, record, scan);
	}
	if (expectedStamp !== undefined && !stampsEqual(expectedStamp, scan.stamp)) {
		return staleCursor(request, "the scanned file changed since the cursor was issued");
	}
	if (scan.outcome === "unavailable") return unavailableScanResult(request, query, record, scan);
	return null;
}

function scanContinuationReason(scan: ScanResult): string | undefined {
	if (scan.stamp === undefined) return "The scan has no stable file stamp; a safe continuation is unavailable.";
	if (scan.truncated) return "The scan was incomplete; matches after the scanned part are unknown.";
	return undefined;
}

/**
 * Scan facts the text states. The frontmatter qualification accompanies only the states it
 * explains. Bytes matter only when the result bound stopped the read, and the description states
 * the bound. A whole-file line matters only when it turns an empty page into an established absence.
 */
function scanCoverageLines(scan: ScanResult): string[] {
	const state = scan.frontmatter?.state ?? "unknown";
	const qualification = state === "valid" ? "" : " (absent or incomplete blocks leave model-invocability unknown)";
	const lines = [`frontmatter: ${state}${qualification}`];
	if (scan.truncated) {
		lines.push(
			`read: ${scan.bytesRead} of ${scan.fileSize} bytes`,
			"scan is PARTIAL: the read stopped at the byte bound, so absence is not established.",
		);
	} else if (scan.matches.length === 0) lines.push("scan covered the whole file.");
	return lines;
}

function completedScanResult(
	request: LookupRequest,
	query: Query,
	record: ResourceRecord,
	scan: ScanResult,
	offset: number,
	fingerprint: string,
): LookupResult {
	const page = paginate(scan.matches, offset, query.limit);
	const truncated = scan.truncated;
	const outcome: Outcome = truncated ? "partial" : scan.matches.length === 0 ? "missing" : "ok";
	const fileEvidence =
		scan.disableModelInvocation === undefined
			? []
			: [`  model-invocable (from this read): ${!scan.disableModelInvocation}`];
	const header = [
		...baseHeader(outcome, request.snapshot.at, [
			`query: ${queryLine(query)}`,
			`resolved: ${record.kind} ${record.name}`,
			`source: ${record.sourceInfo.path}`,
			`evidence: file_content read at ${isoTime(scan.at ?? request.snapshot.at)}`,
			...scanCoverageLines(scan),
			"This is current disk content, not proof of the loaded prompt-template body.",
			...fileEvidence,
		]),
	];
	if (scan.matches.length === 0 && !truncated) header.push("", "No line in this file contains the query text.");
	const details: Record<string, unknown> = {
		query,
		scanned: true,
		resolved: { kind: record.kind, name: record.name, sourceInfo: { ...record.sourceInfo } },
		bytesRead: scan.bytesRead,
		fileSize: scan.fileSize,
		at: scan.at ?? request.snapshot.at,
		evidence: "file_content",
		partialScan: truncated,
		frontmatter: scan.frontmatter ?? { state: "unknown" },
		total: scan.matches.length,
		offset: page.offset,
	};
	if (scan.disableModelInvocation !== undefined) {
		details.modelInvocable = {
			value: !scan.disableModelInvocation,
			evidence: "file_content",
			at: scan.at ?? request.snapshot.at,
		};
	}
	return finish(outcome, {
		header,
		blocks: page.items.map(matchBlock),
		page: { total: scan.matches.length, offset: page.offset, unavailableReason: scanContinuationReason(scan) },
		footer: ["", ...boundariesFor(request, [record])],
		details,
		pageSummary: (kept) =>
			kept < scan.matches.length ? `matches: ${scan.matches.length} found | offset ${page.offset}` : undefined,
		continuation: (kept) =>
			offset + kept < scan.matches.length && scan.stamp !== undefined
				? encodeCursor({ query, offset: offset + kept, fingerprint, epoch: request.epoch, file: scan.stamp })
				: undefined,
	});
}

async function containsResult(
	request: LookupRequest,
	query: Query,
	candidates: ResourceRecord[],
	offset: number,
	fingerprint: string,
	expectedStamp: FileStamp | undefined,
): Promise<LookupResult> {
	const resolution = resolveScanTarget(candidates);
	if (resolution.kind === "unavailable") return unavailableTargetResult(request, query);
	if (resolution.kind === "missing") return missingTargetResult(request, query);
	if (resolution.kind === "ambiguous")
		return ambiguousTargetResult(request, query, resolution.candidates, offset, fingerprint);

	const record = resolution.record;
	const scan = await (request.scan ?? scanFile)(record.sourceInfo.path, query.contains as string, request.signal);

	const failure = scanFailureResult(request, query, record, scan, expectedStamp);
	if (failure) return failure;
	return completedScanResult(request, query, record, scan, offset, fingerprint);
}

function staleCursor(request: LookupRequest, why: string): LookupResult {
	return finish("stale_cursor", {
		header: baseHeader("stale_cursor", request.snapshot.at, [
			`stale_cursor: ${why}.`,
			"Reissue the original query; continuation from this cursor would page a different corpus.",
			"",
			...BOUNDARY_LINES,
		]),
		blocks: [],
		footer: [],
		details: { staleCursor: true, reason: why },
	});
}

function cancelledLookupResult(at: number): LookupResult {
	return finish("cancelled", {
		header: baseHeader("cancelled", at, [
			"The call was cancelled before any registry read or file open.",
			"",
			...BOUNDARY_LINES,
		]),
		blocks: [],
		footer: [],
		details: { cancelled: true },
	});
}

interface ResolvedQuery {
	query: Query;
	offset: number;
	expectedStamp: FileStamp | undefined;
}

function isLookupResult(value: ResolvedQuery | LookupResult): value is LookupResult {
	return "outcome" in value;
}

type LookupPlan = { mode: "summary" } | { mode: "query"; query: Query; cursor?: CursorState };

/** Validate selectors and cursor bytes before a host acquires query evidence. */
export function prepareLookup(params: RawParams, at: number, signal?: AbortSignal): LookupPlan | LookupResult {
	try {
		const query = parseQuery(params);
		if (signal?.aborted) return cancelledLookupResult(at);
		if (params.cursor === undefined) return hasAnySelector(params) ? { mode: "query", query } : { mode: "summary" };
		if (hasAnySelector(params))
			throw new QueryError(
				"invalid_arguments",
				"cursor resumes its own encoded query: pass cursor as the only argument",
			);
		const cursor = decodeCursor(params.cursor);
		return { mode: "query", query: cursor.query, cursor };
	} catch (error) {
		if (!(error instanceof QueryError)) throw error;
		return finish(error.reason, {
			header: baseHeader(error.reason, at, [error.message, ...BOUNDARY_LINES]),
			blocks: [],
			footer: [],
			details: { reason: error.reason, message: error.message },
		});
	}
}

/** Resolve a fresh query or a cursor, returning the stale result when a cursor cannot resume. */
function resolveCursor(
	request: LookupRequest,
	plan: Extract<LookupPlan, { mode: "query" }>,
	fingerprint: string,
): ResolvedQuery | LookupResult {
	const state = plan.cursor;
	if (!state) return { query: plan.query, offset: 0, expectedStamp: undefined };
	if (state.epoch !== request.epoch) return staleCursor(request, "the session changed since the cursor was issued");
	if (state.query.kind === "setting") {
		return settingsPage({
			query: state.query,
			snapshot: request.settings,
			epoch: request.epoch,
			at: request.snapshot.at,
			offset: state.offset,
			expectedFingerprint: state.fingerprint,
		});
	}
	if (state.query.kind === "model" || state.query.kind === "context_file") {
		return discoveryPage({
			query: state.query,
			models: request.models,
			observation: request.snapshot.observation,
			epoch: request.epoch,
			at: request.snapshot.at,
			offset: state.offset,
			expectedFingerprint: state.fingerprint,
		});
	}
	if (state.fingerprint !== fingerprint) {
		return staleCursor(request, "the registered resources changed since the cursor was issued");
	}
	return { query: state.query, offset: state.offset, expectedStamp: state.file };
}

function appendToolDetail(block: Block, record: ResourceRecord): void {
	block.detail.parameters = record.parameters ?? null;
	block.detail.promptGuidelines = record.promptGuidelines ?? [];
	block.lines.push(`  parameters: ${escapeJsonControls(JSON.stringify(record.parameters ?? null))}`);
	if (record.outputSchema !== undefined) {
		const serialized = escapeJsonControls(JSON.stringify(record.outputSchema));
		const bytes = Buffer.byteLength(serialized, "utf8");
		const prettyLines = JSON.stringify(record.outputSchema, null, 2).split("\n").length;
		if (bytes <= 8192 && prettyLines <= 300) {
			block.detail.outputSchema = record.outputSchema;
			block.lines.push(
				bytes <= 4096 ? `  outputSchema: ${serialized}` : `  outputSchema: (${bytes} bytes; see structured output)`,
			);
		} else {
			block.lines.push(`  outputSchema: (${bytes} bytes, omitted from detail; inspect via codemode api())`);
		}
	}
	block.lines.push(`  promptGuidelines: ${escapeJsonControls(JSON.stringify(record.promptGuidelines ?? []))}`);
}

function listingResult(
	request: LookupRequest,
	query: Query,
	selected: ResourceRecord[],
	offset: number,
	fingerprint: string,
): LookupResult {
	const { snapshot } = request;
	const page = paginate(selected, offset, query.limit);
	const outcome: Outcome = selected.length === 0 ? "missing" : "ok";
	const header = baseHeader(outcome, snapshot.at, [
		`query: ${queryLine(query)}`,
		...(outcome === "missing"
			? [
					query.search === undefined
						? "No registered resource matched within the requested tool/slash-command domain. Every required accessor answered."
						: "No record holds every search term in the searched metadata. Every required accessor answered.",
				]
			: []),
	]);
	const footer = (kept: number) => [
		...(fullRecordQuery(query) ? observationLines(snapshot.observation) : []),
		...boundariesFor(request, page.items.slice(0, kept)),
	];
	const details: Record<string, unknown> = {
		query,
		total: page.total,
		offset: page.offset,
		availability: { ...snapshot.availability },
		observed: snapshot.observation !== null,
	};
	if (query.detail && selected.length > 1) {
		return finish("ambiguous", {
			header: baseHeader("ambiguous", snapshot.at, ["More than one tool has this exact name. No schema was returned."]),
			blocks: page.items.map((record) => recordBlock(record)),
			page: { total: selected.length, offset: page.offset },
			footer,
			details: { query, total: selected.length },
		});
	}
	const blocks: Block[] = page.items.map((record) => {
		const block = recordBlock(record, fullRecordQuery(query));
		if (query.detail) appendToolDetail(block, record);
		return block;
	});
	return finish(outcome, {
		header,
		blocks,
		page: { total: selected.length, offset: page.offset },
		footer,
		details,
		pageSummary: (kept) => (kept < page.total ? `records: ${page.total} matched | offset ${page.offset}` : undefined),
		continuation: (kept) =>
			offset + kept < selected.length
				? encodeCursor({ query, offset: offset + kept, fingerprint, epoch: request.epoch })
				: undefined,
	});
}

async function runLookup(request: LookupRequest, plan: LookupPlan): Promise<LookupResult> {
	const { snapshot } = request;
	if (request.signal?.aborted) return cancelledLookupResult(snapshot.at);
	const records = buildRecords(snapshot);
	if (plan.mode === "summary") return hostSummary(request, records);

	const fingerprint = fingerprintRecords(records);
	const resolved = resolveCursor(request, plan, fingerprint);
	if (isLookupResult(resolved)) return resolved;
	const { query, offset, expectedStamp } = resolved;

	if (query.kind === "setting") {
		return settingsPage({ query, snapshot: request.settings, epoch: request.epoch, at: snapshot.at, offset });
	}
	if (query.kind === "model" || query.kind === "context_file") {
		return discoveryPage({
			query,
			models: request.models,
			observation: snapshot.observation,
			epoch: request.epoch,
			at: snapshot.at,
			offset,
		});
	}
	const needed = surfacesFor(query);
	if ((needed.tools && !snapshot.availability.tools) || (needed.commands && !snapshot.availability.commands)) {
		return unavailableResult(request, query, needed);
	}
	const selected = selectRecords(records, query);
	if (query.contains !== undefined) {
		return containsResult(request, query, selected, offset, fingerprint, expectedStamp);
	}
	return listingResult(request, query, selected, offset, fingerprint);
}

export async function lookup(request: LookupRequest, plan?: LookupPlan): Promise<LookupResult> {
	const prepared = plan ?? prepareLookup(request.params, request.snapshot.at, request.signal);
	return "outcome" in prepared ? prepared : runLookup(request, prepared);
}
