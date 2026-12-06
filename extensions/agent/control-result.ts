import { AnswerContinuationSchema, ReceiptContinuationSchema } from "./observation-schema.ts";
import { ResultReferenceSchema } from "./result-schema.ts";
import { FinalReportReadSchema } from "./open-work-schema.ts";
import { ProviderBlockFactSchema, providerBlockText } from "./provider-block-facts.ts";
import { matchesSchema } from "./schema-check.ts";

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** A continuation is executable data, not a prose description of a cursor. */
function inspectCall(value: unknown): string | undefined {
	if (
		!matchesSchema(AnswerContinuationSchema, value) &&
		!matchesSchema(ReceiptContinuationSchema, value) &&
		!matchesSchema(FinalReportReadSchema, value)
	)
		return undefined;
	const { tool: _tool, ...args } = value as Record<string, unknown>;
	return `agent_inspect(${JSON.stringify(args)})`;
}

/** Receipt references advance only through their typed cursor, never through an answer offset. */
export function receiptContinuationLine(value: unknown): string | undefined {
	if (!matchesSchema(ReceiptContinuationSchema, value)) return undefined;
	const call = inspectCall(value);
	return call === undefined ? undefined : `Receipt continuation: ${call}`;
}

/** Body pages and recipient-reference pages have independent selectors and progress. */
export function resultContinuationLines(value: unknown): string[] {
	const row = record(value);
	if (!row) return [];
	const answer = matchesSchema(AnswerContinuationSchema, row.answerContinuation)
		? inspectCall(row.answerContinuation)
		: undefined;
	const receipt = receiptContinuationLine(record(row.receiptGroup)?.next);
	const finalReport = inspectCall(row.finalReportContinuation);
	return [
		...(answer ? [`Answer continuation: ${answer}`] : []),
		...(receipt ? [receipt] : []),
		...(finalReport ? [`Final report continuation: ${finalReport}`] : []),
	];
}

/** The answer of a request with declared work is its state note; the final report is a separate page. */
function workLines(value: Record<string, unknown>): string[] {
	const work = record(value.work);
	if (!work) return [];
	const report = record(work.finalReport);
	const read = report ? inspectCall(report.read) : undefined;
	return [
		`Declared work: ${work.state === "open" ? "open; no final report exists yet" : "closed"}.`,
		...(report
			? [
					`Final report: ${JSON.stringify({ requestId: report.requestId, ownerId: report.ownerId, status: report.status, delivery: report.delivery })}`,
				]
			: []),
		...(read ? [`Read the final report: ${read}`] : []),
	];
}

/**
 * The report text, then its identity. `inputStatus` is the status of the declaring input and `status` the close
 * status of the work: a report is readable for an input that is still placed or that ended unanswered.
 */
function readableFinalReport(value: Record<string, unknown>, page: Record<string, unknown>): string {
	const identity = {
		sessionId: value.sessionId,
		conversationId: value.conversationId,
		submissionId: value.submissionId,
		requestId: value.requestId,
		inputStatus: value.status,
		reportRequestId: page.requestId,
		ownerId: page.ownerId,
		status: page.status,
		length: page.length,
		offset: page.offset,
		nextOffset: page.nextOffset,
		truncated: page.truncated,
	};
	return [String(page.text), `Final report page: ${JSON.stringify(identity)}`, ...resultContinuationLines(value)].join(
		"\n\n",
	);
}

function readableResult(value: Record<string, unknown>): string {
	const identity = {
		sessionId: value.sessionId,
		conversationId: value.conversationId,
		submissionId: value.submissionId,
		requestId: value.requestId,
		operationId: value.operationId,
		entryId: value.entryId,
		status: value.status,
		answerEntryId: value.answerEntryId,
		reason: value.reason,
		recoveryOf: value.recoveryOf,
		offset: value.offset,
		nextOffset: value.nextOffset,
		truncated: value.truncated,
	};
	const finalReport = record(value.finalReport);
	if (finalReport) return readableFinalReport(value, finalReport);
	const work = record(value.work);
	const answer = typeof value.answer === "string" ? value.answer : "No answer body is available in this result.";
	const body = work && typeof work.label === "string" ? `${work.label}.\n\n${answer}` : answer;
	const receipt = record(value.receiptGroup);
	return [
		body,
		`Result: ${JSON.stringify(identity)}`,
		...workLines(value),
		...(receipt
			? [
					`Receipt references: ${JSON.stringify({ recipient: receipt.recipient, results: receipt.results, complete: receipt.complete })}`,
				]
			: []),
		...resultContinuationLines(value),
		...(value.providerBlock === undefined
			? []
			: [
					matchesSchema(ProviderBlockFactSchema, value.providerBlock)
						? providerBlockText(value.providerBlock)
						: "Provider block evidence is unavailable.",
				]),
	].join("\n\n");
}

export const REPORT_RECEIPT_BYTE_LIMIT = 16 * 1024;
export const REPORT_RECEIPT_BOUNDARY =
	"Retention or acknowledgement does not establish model consumption or task acceptance.";
const REPORT_RECEIPT_KEYS = [
	"sourceId",
	"requestId",
	"ownerId",
	"senderIdentity",
	"createdAt",
	"acknowledged",
	"passive",
	"replyTo",
	"sessionId",
	"identity",
	"conversationId",
	"submissionId",
	"result",
	"deduped",
	"admitted",
	"queued",
	"boundary",
] as const;
/** Whether the input is in the recipient's context; an unplaced input enters it at the recipient's next tool boundary. */
const REPORT_PLACEMENTS: readonly unknown[] = ["placed", "unplaced", "withdrawn"];
/** The state of the retained row at its recipient; only an admitted row can be placed. */
const REPORT_DELIVERIES: readonly unknown[] = ["pending", "parked", "terminal", "admitted"];

function reportReceiptFields(source: Record<string, unknown>, retained: boolean): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const key of REPORT_RECEIPT_KEYS) if (Object.hasOwn(source, key)) result[key] = structuredClone(source[key]);
	if (REPORT_PLACEMENTS.includes(source.placement)) result.placement = source.placement;
	if (REPORT_DELIVERIES.includes(source.delivery)) result.delivery = source.delivery;
	if (retained) {
		result.boundary = REPORT_RECEIPT_BOUNDARY;
		// Without a stated delivery, an unacknowledged retained report is not delivered, so it cannot be in the recipient's context.
		if (source.acknowledged === false && result.delivery === undefined && result.placement !== "withdrawn")
			Object.assign(result, { placement: "unplaced", delivery: "pending" });
	}
	return result;
}

/** Only successful report sender replies pass through this projection; the recipient body stays intact. */
export function projectReportReceipt(value: unknown): unknown {
	const source = record(value);
	if (
		!source ||
		source.error !== undefined ||
		source.isError === true ||
		source.outcome === "failed" ||
		source.admitted === false
	)
		return value;
	const retained = typeof source.sourceId === "string" && typeof source.acknowledged === "boolean";
	const admitted = source.admitted === true || typeof source.submissionId === "number";
	if (!retained && !admitted) return value;
	if (source.result !== undefined && !matchesSchema(ResultReferenceSchema, source.result))
		return {
			format: "refused",
			reason: "Report receipt result reference is invalid; the retained delivery is unchanged.",
			byteLimit: REPORT_RECEIPT_BYTE_LIMIT,
		};
	const result = reportReceiptFields(source, retained);
	if (Buffer.byteLength(JSON.stringify(result), "utf8") > REPORT_RECEIPT_BYTE_LIMIT)
		return {
			format: "refused",
			reason:
				"Report receipt identity/state metadata exceeds the output byte limit; the retained delivery is unchanged.",
			byteLimit: REPORT_RECEIPT_BYTE_LIMIT,
		};
	return result;
}

/** Public inspect adapters select readable result text without changing internal control rendering. */
export function readableControlText(value: unknown): string {
	const row = record(value);
	return row?.view === "result" ? readableResult(row) : controlText(value);
}

function nonEmpty(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** The exact admitted reference stays one line of JSON; other receipt fields do not repeat it. */
function resultLine(value: Record<string, unknown>): string | undefined {
	const result = record(value.result);
	if (!result) return undefined;
	return `Result: ${JSON.stringify(result)}`;
}

function placementLine(value: Record<string, unknown>): string | undefined {
	if (value.placement === "placed") return "Placement: placed.";
	if (value.placement === "unplaced")
		return "Placement: unplaced. The recipient is busy; the input is placed when its current tool round ends.";
	if (value.placement === "withdrawn")
		return "Placement: withdrawn. The input is not in the recipient's inbox or transcript; send it again if it is still needed.";
	return undefined;
}

function modelLine(value: Record<string, unknown>, status: Record<string, unknown> | undefined): string[] {
	const agent = record(status?.agent);
	const model = record(agent?.model);
	const selection = record(record(value.selection)?.values);
	const provider = nonEmpty(model?.provider);
	const modelId = nonEmpty(model?.modelId);
	const selected = nonEmpty(selection?.model);
	const thinking = nonEmpty(agent?.thinkingLevel) ?? nonEmpty(selection?.thinkingLevel);
	const named = provider === undefined || modelId === undefined ? selected : `${provider}/${modelId}`;
	return [
		...(named === undefined ? [] : [`Model: ${named}${thinking === undefined ? "" : `; thinking ${thinking}`}.`]),
		...(named !== undefined || thinking === undefined ? [] : [`Thinking level: ${thinking}.`]),
	];
}

function dispatchIntro(
	receipt: Record<string, unknown>,
	identity: string | undefined,
	label: string,
	kind: DispatchReceiptKind,
): string {
	if (kind === "dispatch")
		return `Input admitted${identity === undefined ? "" : ` to ${identity}`}. The answer will report back.`;
	const deduped = receipt.deduped === true;
	if (deduped)
		return `Reused the agent created by this call: ${identity === undefined ? label : `${label} (${identity})`}.`;
	if (identity === undefined) return `Created ${label}.`;
	if (typeof receipt.conversationId === "number") return `Spawned ${label} as ${identity} in your storage.`;
	const independent = nonEmpty(receipt.lifetime) !== undefined;
	return `Spawned ${label} as ${identity}${independent ? " with an independent host process" : " with its own storage and host"}.`;
}

function dispatchWorkLine(receipt: Record<string, unknown>): string {
	return receipt.result !== undefined || receipt.admission !== undefined
		? "The prompt was admitted and the answer will report back."
		: "No prompt started work; the agent is idle.";
}

function dispatchStatusLines(status: Record<string, unknown> | undefined): string[] {
	const limit = record(status?.limits);
	const ordinaryOnly = Array.isArray(limit?.ordinaryOnly)
		? limit.ordinaryOnly.filter((item): item is string => typeof item === "string")
		: [];
	const fault = nonEmpty(status?.error);
	return [
		...(ordinaryOnly.length === 0 ? [] : [`Ordinary-only extensions absent here: ${ordinaryOnly.join(", ")}.`]),
		...(fault === undefined ? [] : [`State: ${fault}.`]),
	];
}

export type DispatchReceiptKind = "spawn" | "dispatch";

/**
 * A spawn, brief or dispatch receipt keeps identity, work state, placement, any model adjustment and faults.
 * Execution selection origins and the full status snapshot stay in the structured details.
 */
export function dispatchReceiptText(value: unknown, kind: DispatchReceiptKind = "spawn"): string {
	if (typeof value === "string") return value;
	const receipt = record(value);
	if (!receipt) return controlText(value);
	const status = record(receipt.status);
	const identity = nonEmpty(receipt.sessionId) ?? nonEmpty(status?.identity);
	const name = nonEmpty(receipt.name) ?? nonEmpty(status?.name);
	const cwd = nonEmpty(receipt.cwd) ?? nonEmpty(status?.cwd);
	const adjusted = record(receipt.thinking);
	const snapshotError = nonEmpty(receipt.snapshotError);
	const placement = placementLine(receipt);
	const result = resultLine(receipt);
	const creation = kind === "spawn";
	const lines = [
		dispatchIntro(receipt, identity, name ?? "agent", kind),
		...(creation && cwd !== undefined ? [`Working directory: ${cwd}.`] : []),
		...(creation ? [dispatchWorkLine(receipt)] : []),
		...(creation ? modelLine(receipt, status) : []),
		...(adjusted === undefined
			? []
			: [`Thinking level: requested ${String(adjusted.requested)}; effective ${String(adjusted.effective)}.`]),
		...(result === undefined ? [] : [result]),
		...(placement === undefined ? [] : [placement]),
		...(snapshotError === undefined ? [] : [`Status snapshot unavailable: ${snapshotError}. Use agent_status.`]),
		...dispatchStatusLines(status),
	];
	return lines.join("\n");
}

function listRowLine(row: Record<string, unknown>): string {
	const identity = nonEmpty(row.sessionId) ?? nonEmpty(row.identity);
	const value: Record<string, unknown> = {
		...(identity === undefined ? {} : { sessionId: identity }),
		...(nonEmpty(row.name) === undefined ? {} : { name: row.name }),
		...(nonEmpty(row.handle) === undefined ? {} : { handle: row.handle }),
		...(nonEmpty(row.role) === undefined ? {} : { role: row.role }),
		...(nonEmpty(row.cwd) === undefined ? {} : { cwd: row.cwd }),
		...(nonEmpty(row.owner) === undefined ? {} : { owner: row.owner }),
		...(row.busy === true ? { busy: true } : {}),
		...(nonEmpty(row.firstMessage) === undefined ? {} : { firstMessage: row.firstMessage }),
		...(nonEmpty(row.profileCoverage) === undefined ? {} : { profileCoverage: row.profileCoverage }),
		...(row.forkSource === undefined ? {} : { forkSource: row.forkSource }),
	};
	return JSON.stringify(value);
}

function recordsIn(value: unknown): Record<string, unknown>[] {
	const items = Array.isArray(value) ? value : [];
	return items.map(record).filter((item): item is Record<string, unknown> => item !== undefined);
}

function listCoverageLine(coverage: Record<string, unknown> | undefined, unavailable: number): string {
	const complete = coverage?.complete === true;
	const catalog = record(coverage?.catalog);
	const visited = typeof coverage?.storagesVisited === "number" ? coverage.storagesVisited : undefined;
	const pending = typeof catalog?.pending === "number" ? catalog.pending : undefined;
	const hints = record(coverage?.profileHints);
	const hintNote =
		hints !== undefined && hints.complete !== true
			? `; profile hints incomplete (${String(hints.omitted ?? 0)} omitted, ${String(hints.unknownStorages ?? 0)} unknown)`
			: "";
	return `Coverage: ${complete ? "complete" : "incomplete"}${visited === undefined ? "" : `; storages visited ${visited}`}${pending === undefined ? "" : `; pending ${pending}`}${unavailable === 0 ? "" : `; unavailable ${unavailable}`}${hintNote}${complete ? "" : "; a page without rows is not absence"}.`;
}

function listNextLine(
	page: Record<string, unknown>,
	coverage: Record<string, unknown> | undefined,
): string | undefined {
	const next = record(coverage?.next);
	if (next !== undefined) {
		const { tool, ...args } = next;
		return `Next: ${String(tool ?? "agent_list")}(${JSON.stringify(args)})`;
	}
	return typeof page.nextCursor === "string" ? `Next cursor: ${page.nextCursor}` : undefined;
}

/** A discovery page keeps each actionable row, every omission, the exact continuation and the authority boundary. */
export function listReceiptText(value: unknown): string {
	if (typeof value === "string") return value;
	const page = record(value);
	if (!page) return controlText(value);
	const rows = recordsIn(page.rows);
	const coverage = record(page.coverage);
	const unavailable = recordsIn(coverage?.unavailable);
	const lines = [`Rows: ${rows.length}. ${listCoverageLine(coverage, unavailable.length)}`];
	for (const row of rows) lines.push(listRowLine(row));
	for (const row of unavailable)
		lines.push(`Unavailable: ${String(row.storageId ?? "storage")}: ${String(row.reason ?? "unknown reason")}`);
	const next = listNextLine(page, coverage);
	if (next !== undefined) lines.push(next);
	const authority = nonEmpty(page.authority);
	if (authority !== undefined) lines.push(`Authority: ${authority}`);
	return lines.join("\n");
}

/** Render a host control result for the model without losing structure. */
export function controlText(value: unknown): string {
	if (value === undefined) return "Host control completed without a result.";
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value);
	} catch {
		return "Host control returned a result that cannot be printed.";
	}
}

/**
 * The answer of a stop whose caller stopped waiting. The stop can still be running and its outcome is unknown, so the
 * text forbids a repeat: a second stop of the same target can withdraw input admitted after the first.
 */
export function unconfirmedStopText(target: string, reason: "expired" | "cancelled"): string {
	const wait =
		reason === "expired" ? "The local wait for this stop expired" : "The caller cancelled its wait for this stop";
	return `${wait}. The stop of ${target} can still be running; its outcome is unconfirmed. Do not repeat the abort or release: a repeat can stop the target twice. Check the target with agent_status.`;
}
