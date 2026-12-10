import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type * as Durable from "@earendil-works/pi-durable";
import {
	arr,
	bool,
	compile,
	int,
	lit,
	nullable,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
	union,
	unknown,
} from "@earendil-works/pi-schema";
import { toolDisplay } from "./display.ts";
import type { LiveBridge } from "./live-bridge.ts";
import {
	LIVE_WIRE_BYTES,
	type LiveAction,
	type LiveResult,
	liveDigest,
	liveId,
	readLiveAction,
} from "./live-protocol.ts";
import { type ShowInput, type ShowOptions, ShowOutcomes, type ShowResult, showStored } from "./live-show.ts";
import { PaneInventoryFields, PaneSchema, paneInventory } from "./pane-state.ts";
import { responseDigest, SOURCE_BYTES, validUnicode } from "./responses.ts";

const DESCRIPTION =
	"Work on the live buffer of a reader pane connected to this conversation, or show a stored document, a Markdown file or a project in it. list returns the connected panes, pending and failed launches and departed panes; a handle names one live buffer and view.documentId its stored document. show takes a full stored document ID and follows its current revision, or pins revision; file names an absolute path or one relative to the session directory and opens it as a document tab; project opens a folder's files, or its changes with changes; to have the person review code, show it so rather than publish a diff or file copy. One pane serves this conversation, so every show opens or activates a tab in it or offers the launch of a first pane. Only a navigated result confirms the view; follow the message of any other result, and never type navigation into the pane. In a git repository, working Markdown documents about the repository's work (reviews, plans, comparisons, reports) go in .pi/markdown/ as plain files with descriptive kebab-case names, revised in place, listed in Explorer > Library > Repository and shown with op show and file; a document that is not about a repository, or that needs stored revision history or a standing, uses markdown_publish (which arrives in the Inbox). read takes the exact handle: complete carries the whole source; join the fragments of a page in order from offset zero with nextOffset and the same baseGeneration and baseDigest. apply takes the handle and unique {find, replace} anchors; an explicit base binds the edit, and ranges require one. applied confirms retention, not a save. For markdown_read proof, keep storedBase and applied.digest. claim ranges before you compose a larger edit, and release a claim you do not use. comments lists the delivered comments of a pane; page with nextOffset and the sheet version as expectedVersion. setComment takes a commentId, its version as expectedVersion and the new commentState, and sends no message.";
const Anchor = obj({ find: str({ minLength: 1 }), replace: str() }, { open: false });
const Range = obj(
	{ start: int({ minimum: 0 }), end: int({ minimum: 0 }), expected: str(), replacement: str() },
	{ open: false },
);
const stringEnum = <const T extends readonly string[]>(
	values: T,
	options: { description?: string } = {},
): Schema<T[number]> => ({ type: "string", enum: [...values], ...options });

const CommentState = stringEnum(["open", "closed"]);
const CommentId = str({ maxLength: 39 });
const LiveParameters = obj(
	{
		op: stringEnum(["list", "show", "read", "apply", "claim", "release", "comments", "setComment"]),
		handle: opt(str({ minLength: 1, maxLength: 73 })),
		document: opt(str({ pattern: "^md-[a-f0-9]{20}$" })),
		revision: opt(int({ minimum: 1 })),
		file: opt(
			str({
				description: "Markdown file: an absolute path, or one relative to the session directory.",
				minLength: 1,
				maxLength: 4096,
			}),
		),
		project: opt(
			obj(
				{
					root: str({ description: "Absolute folder." }),
					path: opt(str()),
					line: opt(int({ minimum: 1 })),
					changes: opt(str({ description: "uncommitted, staged, unstaged, a commit, base..head or base...head." })),
				},
				{ open: false },
			),
		),
		offset: opt(int({ minimum: 0 })),
		operationId: opt(str({ maxLength: 36 })),
		claimId: opt(str({ maxLength: 36 })),
		commentId: opt(CommentId),
		commentState: opt(CommentState),
		expectedVersion: opt(int({ minimum: 0 })),
		ranges: opt(
			arr(obj({ start: int({ minimum: 0 }), end: int({ minimum: 0 }) }, { open: false }), {
				minItems: 1,
				maxItems: 16,
			}),
		),
		label: opt(str({ maxLength: 80 })),
		baseGeneration: opt(int({ minimum: 0 })),
		baseDigest: opt(str({ maxLength: 71 })),
		edits: opt(union([arr(Anchor, { minItems: 1, maxItems: 64 }), arr(Range, { minItems: 1, maxItems: 64 })])),
	},
	{ open: false },
);
const VersionFields = { generation: int({ minimum: 0 }), digest: str() };
const ReadFields = {
	...VersionFields,
	pane: opt(PaneSchema),
	assets: arr(obj({ reference: str(), digest: str() })),
	storedBase: opt(obj({ storeId: str(), document: str(), revision: int(), digest: str() })),
	totalChars: int({ minimum: 0 }),
	totalBytes: int({ minimum: 0 }),
};
const Complete = obj({ status: lit("complete"), ...ReadFields, offset: lit(0), nextOffset: lit(null), source: str() });
const Page = obj({
	status: lit("page"),
	...ReadFields,
	offset: int({ minimum: 0 }),
	nextOffset: nullable(int({ minimum: 1 })),
	fragment: str(),
});
const FailureFields = { status: oneOf(["stale", "busy", "closed", "error", "uncertain"]), message: str() };
const LiveOutcomeSchema = union([
	Complete,
	Page,
	...ShowOutcomes,
	obj({ status: lit("ok"), ...PaneInventoryFields }),
	obj({ status: lit("applied"), ...VersionFields, operationId: str(), retained: lit(true), pane: opt(PaneSchema) }),
	obj({ status: lit("claimed"), claimId: str(), expiresAt: int() }),
	obj({ status: lit("released"), claimId: str() }),
	obj({
		status: lit("comments"),
		commentState: CommentState,
		version: int({ minimum: 0 }),
		comments: arr(
			obj({
				commentId: CommentId,
				threadId: str(),
				kind: oneOf(["question", "annotation", "overall"]),
				ordinal: int({ minimum: 0, maximum: 50 }),
				text: str(),
				quote: opt(str()),
				madeOnRevision: opt(int({ minimum: 1 })),
				code: opt(
					obj({
						path: str(),
						side: oneOf(["old", "new", "file", "both"]),
						lines: opt(arr(int({ minimum: 1 }), { minItems: 2, maxItems: 2 })),
						oldLines: opt(arr(int({ minimum: 1 }), { minItems: 2, maxItems: 2 })),
						comparison: str(),
					}),
				),
				commentState: CommentState,
				version: int({ minimum: 1 }),
			}),
			{ maxItems: 20 },
		),
		offset: int({ minimum: 0 }),
		total: int({ minimum: 0 }),
		nextOffset: opt(int({ minimum: 1 })),
	}),
	obj({ status: lit("commentSet"), commentId: CommentId, commentState: CommentState, version: int({ minimum: 1 }) }),
	obj({
		...FailureFields,
		pane: opt(PaneSchema),
		generation: opt(VersionFields.generation),
		digest: opt(VersionFields.digest),
		refreshFailure: opt(obj(FailureFields)),
		operationId: opt(str()),
		edit: opt(int()),
		count: opt(int()),
		lines: opt(arr(int())),
		suggestedFind: opt(str()),
		suggestion: opt(obj({ line: int(), text: str(), truncated: bool() })),
	}),
]);
type LiveOutcome = Static<typeof LiveOutcomeSchema>;
const checkOutcome = compile(LiveOutcomeSchema).check;
/**
 * The result fields that a script reads by name. Ordinary Pi writes a tool's output declaration into every
 * request, so the declaration names the fields and LiveOutcomeSchema checks the exact shape of each status.
 */
const DeclaredOutcome = obj(
	{
		status: str(),
		message: opt(str()),
		panes: opt(unknown()),
		pending: opt(unknown()),
		departed: opt(unknown()),
		handle: opt(str()),
		view: opt(unknown()),
		argv: opt(unknown()),
		source: opt(str()),
		fragment: opt(str()),
		nextOffset: opt(unknown()),
		generation: opt(int()),
		digest: opt(str()),
		storedBase: opt(unknown()),
		operationId: opt(str()),
		claimId: opt(str()),
		comments: opt(unknown()),
		version: opt(int()),
	},
	{ open: true },
);
function checkedOutcome(value: unknown): LiveOutcome {
	if (!checkOutcome(value)) throw new Error("The live Markdown result does not match its output contract.");
	return value;
}
type AnchorEdit = { find: string; replace: string };
type Apply = Omit<Extract<LiveAction, { op: "apply" }>, "edits"> & {
	edits: { start: number; end: number; expected: string; replacement: string }[];
};
type Snapshot = Extract<LiveResult, { status: "ok" }>;
type Version = Pick<Snapshot, "generation" | "digest">;
type Input = Static<typeof LiveParameters>;
const checkInput = compile(LiveParameters).check;
type SourceRead = Static<typeof Complete> | Static<typeof Page>;
const versionOf = ({ generation, digest }: Version): Version => ({ generation, digest });
const matchesBase = (input: Input, snapshot: Version): boolean =>
	input.baseGeneration === snapshot.generation && input.baseDigest === snapshot.digest;

function pageEnd(source: string, offset: number): number {
	let end = offset;
	let bytes = 0;
	for (const point of source.slice(offset)) {
		const size = Buffer.byteLength(point);
		if (bytes + size > 65536) break;
		bytes += size;
		end += point.length;
	}
	return end;
}

export function liveSourcePage(
	result: LiveResult,
	input: Input,
): Exclude<LiveResult, Snapshot> | SourceRead | ({ status: "stale"; message: string } & Version) {
	if (result.status !== "ok") return result;
	const offset = input.offset ?? 0;
	if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid live source page boundary.");
	if (offset > 0 && !matchesBase(input, result))
		return {
			status: "stale",
			message: "The live source changed between pages. Read again from offset zero.",
			...versionOf(result),
		};
	if (offset > result.source.length || (offset > 0 && /[\uDC00-\uDFFF]/u.test(result.source[offset] ?? "")))
		throw new Error("Invalid live source page boundary.");
	const end = pageEnd(result.source, offset);
	const metadata = {
		...versionOf(result),
		assets: result.assets,
		...(offset === 0 && result.storedBase && { storedBase: result.storedBase }),
		totalChars: result.source.length,
		totalBytes: Buffer.byteLength(result.source),
	};
	if (offset === 0 && end === result.source.length)
		return { status: "complete", source: result.source, offset: 0, nextOffset: null, ...metadata };
	return {
		status: "page",
		fragment: result.source.slice(offset, end),
		offset,
		nextOffset: end < result.source.length ? end : null,
		...metadata,
	};
}

const normalizeLF = (text: string): string => text.replace(/\r\n?/gu, "\n");
const lineAt = (source: string, offset: number): number =>
	(source.slice(0, offset).match(/\r\n|[\r\n]/gu)?.length ?? 0) + 1;
const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];

function closestPassage(source: string, find: string): { line: number; text: string; truncated: boolean } | undefined {
	if (!source) return;
	const wanted = new Set(words(find));
	let best = { line: 1, text: "" },
		score = -1,
		line = 0;
	for (const match of source.matchAll(/[^\r\n]*(?:\r\n|[\r\n]|$)/gu)) {
		line++;
		const text = match[0].replace(/(?:\r\n|[\r\n])$/u, "");
		const shared = new Set(words(text).filter((word) => wanted.has(word))).size;
		if (shared > score || (shared === score && !best.text.trim() && text.trim())) {
			best = { line, text };
			score = shared;
		}
	}
	const excerpt = best.text.slice(0, 1000).replace(/[\uD800-\uDBFF]$/u, "");
	return { line: best.line, text: excerpt, truncated: excerpt.length < best.text.length };
}

type AnchorError = {
	status: "error";
	message: string;
	edit: number;
	suggestion?: { line: number; text: string; truncated: boolean };
	suggestedFind?: string;
	lines?: number[];
	count?: number;
};
function missingAnchor(source: string, find: string, edit: number): AnchorError {
	const error = { status: "error" as const, edit };
	const suggestedFind = find.replace(/\\[nt]/gu, (sequence) => (sequence === "\\n" ? "\n" : "\t"));
	const suggestedStart = suggestedFind !== find ? source.indexOf(suggestedFind) : -1;
	if (suggestedStart !== -1 && source.indexOf(suggestedFind, suggestedStart + 1) === -1) {
		return {
			...error,
			message:
				"The anchor contains literal \\n or \\t. Use suggestedFind exactly; it contains real line breaks or tabs.",
			suggestedFind,
		};
	}
	const suggestion = closestPassage(source, find);
	return {
		...error,
		message: suggestion
			? "Anchor not found. Use the closest passage shown, or read the buffer and copy exact text."
			: "Anchor not found. The live buffer is empty.",
		...(suggestion ? { suggestion } : {}),
	};
}

function repeatedAnchor(source: string, find: string, start: number, edit: number): AnchorError | undefined {
	let count = 1;
	const offsets = [start];
	for (let next = source.indexOf(find, start + 1); next !== -1; next = source.indexOf(find, next + 1)) {
		count++;
		if (offsets.length < 20) offsets.push(next);
	}
	if (count > 1) {
		const lines = offsets.map((offset) => lineAt(source, offset));
		return {
			status: "error",
			edit,
			message: `Anchor occurs ${count} times. Include more surrounding text to select one occurrence.${count > lines.length ? " Only the first 20 match locations are listed." : ""}`,
			lines,
			count,
		};
	}
}

function resolveAnchors(source: string, anchors: AnchorEdit[]): Apply["edits"] | AnchorError {
	const format = source.includes("\r") ? (text: string) => text : normalizeLF;
	const edits: (Apply["edits"][number] & { edit: number })[] = [];
	for (const [index, anchor] of anchors.entries()) {
		const edit = index + 1;
		const find = format(anchor.find);
		const start = source.indexOf(find);
		if (start === -1) return missingAnchor(source, find, edit);
		const repeated = repeatedAnchor(source, find, start, edit);
		if (repeated) return repeated;
		edits.push({ edit, start, end: start + find.length, expected: find, replacement: format(anchor.replace) });
	}
	edits.sort((a, b) => a.start - b.start);
	for (const [index, current] of edits.entries()) {
		const previous = edits[index - 1];
		if (previous && current.start < previous.end)
			return {
				status: "error",
				edit: current.edit,
				message: `Anchors ${previous.edit} and ${current.edit} overlap. Combine them or choose disjoint passages.`,
			};
	}
	return edits.map(({ start, end, expected, replacement }) => ({ start, end, expected, replacement }));
}

function requestApply(value: unknown): Apply {
	const action = readLiveAction(value);
	if (action.op !== "apply") throw new Error("Expected a live apply action.");
	return action;
}

function resultWithNextStep(result: LiveResult): LiveResult {
	if (result.status === "closed")
		return {
			...result,
			message: `${result.message} List panes to check the exact handle. Do not edit another buffer or open a substitute pane.`,
		};
	if (result.status === "busy" && !/read again|release an active claim/iu.test(result.message))
		return { ...result, message: `${result.message} Read again after the pane is ready.` };
	return result;
}

function staleResult(snapshot: LiveResult) {
	return {
		status: "stale" as const,
		message: "The buffer changed. Read the exact pane and revise the edit.",
		...(snapshot.status === "ok" ? versionOf(snapshot) : { refreshFailure: resultWithNextStep(snapshot) }),
	};
}

async function staleVersion(bridge: LiveBridge, handle: string, signal?: AbortSignal) {
	try {
		return staleResult(await bridge.execute(handle, { op: "read" }, signal));
	} catch (error) {
		return staleResult({ status: "error", message: error instanceof Error ? error.message : String(error) });
	}
}

function editId(seed: string): string {
	const hex = responseDigest(seed).slice(7);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type Plan = { action: Apply };
type Seal = (operationId: string, plan?: Plan) => Promise<Plan | undefined>;

function anchorKey(input: Input, anchors: AnchorEdit[]): string {
	if (
		(input.baseGeneration !== undefined || input.baseDigest !== undefined) &&
		(!Number.isSafeInteger(input.baseGeneration) || (input.baseGeneration ?? -1) < 0 || !liveDigest(input.baseDigest))
	)
		throw new Error("Supply both baseGeneration and baseDigest, or omit both for anchored edits.");
	let bytes = 0;
	for (const { find, replace } of anchors) {
		if (!find || !validUnicode(find) || !validUnicode(replace))
			throw new Error("Use nonempty find text and valid Unicode in each anchored edit.");
		bytes += Buffer.byteLength(find) + Buffer.byteLength(replace);
		if (bytes > 2 * SOURCE_BYTES) throw new Error("The live edit exceeds the source limit.");
	}
	return responseDigest(
		JSON.stringify([input.baseGeneration, input.baseDigest, anchors.map(({ find, replace }) => [find, replace])]),
	);
}

async function applyAnchors(
	bridge: LiveBridge,
	handle: string,
	input: Input,
	anchors: AnchorEdit[],
	operationId: string,
	signal?: AbortSignal,
	seal?: Seal,
) {
	const key = anchorKey(input, anchors);
	let plan = (await seal?.(operationId)) ?? bridge.resolvedEdit(handle, operationId, key);
	if (!plan) {
		const snapshot = await bridge.execute(handle, { op: "read" }, signal);
		if (snapshot.status !== "ok") return resultWithNextStep(snapshot);
		if (input.baseGeneration !== undefined && !matchesBase(input, snapshot)) return staleResult(snapshot);
		const edits = resolveAnchors(snapshot.source, anchors);
		if (!Array.isArray(edits)) return edits;
		plan = {
			action: requestApply({
				op: "apply",
				operationId,
				baseGeneration: snapshot.generation,
				baseDigest: snapshot.digest,
				edits,
			}),
		};
	}
	// A retry must send the same resolved command. A unique match on a newer base can name a different passage.
	plan = (await seal?.(operationId, plan)) ?? plan;
	const result = await bridge.execute(handle, plan.action, signal, { key });
	if (result.status === "stale") return staleVersion(bridge, handle, signal);
	return { ...resultWithNextStep(result), operationId };
}

async function apply(
	bridge: LiveBridge,
	handle: string,
	input: Input,
	signal?: AbortSignal,
	taskId?: string,
	seal?: Seal,
) {
	const operationId = input.operationId ?? (taskId ? editId(`markdown-live task:${taskId}`) : randomUUID());
	if (!liveId(operationId)) throw new Error("Use a UUID as operationId, or omit it.");
	if (input.edits?.some((edit) => "find" in edit)) {
		const anchors: (AnchorEdit | Apply["edits"][number])[] = input.edits;
		if (
			anchors.length > 64 ||
			!anchors.every(
				(edit): edit is AnchorEdit =>
					"find" in edit && typeof edit.find === "string" && typeof edit.replace === "string",
			)
		)
			throw new Error("Use 1 to 64 anchored edits or exact range edits in one call; do not mix the forms.");
		return applyAnchors(bridge, handle, input, anchors, operationId, signal, seal);
	}
	const result = await bridge.execute(handle, requestApply({ ...input, operationId }), signal);
	if (result.status === "stale") return staleVersion(bridge, handle, signal);
	return { ...resultWithNextStep(result), operationId };
}

function observeBuffer(bridge: LiveBridge, handle: string | undefined, result: LiveOutcome): LiveOutcome {
	// A later state report is independent of the command receipt. A failed observation must not undo the receipt.
	try {
		const pane = bridge.list().find((row) => row.handle === handle);
		return pane ? checkedOutcome({ ...result, pane }) : result;
	} catch {
		return result;
	}
}

function invalidOperation(input: Input): string | undefined {
	if (input.op !== "show") {
		if (input.document !== undefined || input.revision !== undefined || input.file !== undefined)
			return "Only show accepts a stored document, a file or a revision. Other operations require the exact live handle.";
		if (input.project !== undefined) return "Only show accepts project.";
		return;
	}
	if (Object.keys(input).some((key) => !["op", "handle", "document", "revision", "file", "project"].includes(key)))
		return "Show takes a document with optional revision, a file, or a project, plus an optional handle.";
	const subjects = [input.document !== undefined, input.file !== undefined, input.project !== undefined].filter(
		(value) => value,
	).length;
	if (subjects === 0) return "Show takes a document, a file or a project.";
	if (subjects > 1) return "Show takes one of a document, a file or a project, not more than one.";
	if (input.revision !== undefined && input.document === undefined)
		return "A revision pins a stored document; a file show has no revision.";
}

async function execute(
	find: () => Promise<LiveBridge | undefined>,
	input: Input,
	signal?: AbortSignal,
	taskId?: string,
	seal?: Seal,
	show?: ShowOptions,
): Promise<LiveOutcome> {
	try {
		const issue = invalidOperation(input);
		if (issue) return { status: "error", message: issue };
		const bridge = await find();
		if (input.op === "show") return checkedOutcome(await showStored(bridge, input, show, signal));
		const result = checkedOutcome(await executeOnBridge(bridge, input, signal, taskId, seal));
		return bridge && (input.op === "read" || input.op === "apply")
			? observeBuffer(bridge, input.handle, result)
			: result;
	} catch (error) {
		if (!["read", "list", "show"].includes(input.op) || signal?.aborted) throw error;
		return { status: "error", message: error instanceof Error ? error.message : String(error) };
	}
}

async function reviewComments(bridge: LiveBridge | undefined, handle: string, input: Input, signal?: AbortSignal) {
	const action = readLiveAction(input);
	if (!bridge)
		return {
			status: "closed",
			message: "This conversation has no connected pane. List panes to check the exact handle.",
		};
	const result = await bridge.execute(handle, action, signal);
	switch (result.status) {
		case "closed":
			return {
				...result,
				message: `${result.message} List panes to check the exact handle. Do not select a different pane.`,
			};
		case "stale":
			return {
				...result,
				message: `${result.message} List comments on the exact handle from offset zero for the current versions.`,
			};
		case "uncertain":
			return {
				...result,
				message: `${result.message} List open and closed comments on the exact handle before another change.`,
			};
		default:
			return result;
	}
}

async function executeOnBridge(
	bridge: LiveBridge | undefined,
	input: Input,
	signal?: AbortSignal,
	taskId?: string,
	seal?: Seal,
) {
	if (input.op === "list") return { status: "ok", ...paneInventory(bridge) };
	if (!input.handle) throw new Error(`${input.op} requires the exact live pane handle.`);
	if (input.op === "comments" || input.op === "setComment") return reviewComments(bridge, input.handle, input, signal);
	if (!bridge)
		return resultWithNextStep({
			status: "closed",
			message: "No live native pane is connected to this exact conversation.",
		});
	if (input.op === "apply") return apply(bridge, input.handle, input, signal, taskId, seal);
	const result = await bridge.execute(input.handle, readLiveAction(input), signal);
	if (result.status === "stale" && input.op === "claim")
		return staleResult(await bridge.execute(input.handle, { op: "read" }, signal));
	return input.op === "read" ? liveSourcePage(resultWithNextStep(result), input) : resultWithNextStep(result);
}

type ReportedPane = ReturnType<typeof paneInventory>["panes"][number];
/** A pane with unsaved edits or a conflict reports the base of its draft, so the row says what its revision means. */
function paneViewProjection(view: ReportedPane["view"]) {
	const note = view.conflict
		? "Saving stopped on a conflict. Keep the draft and read the stored revision separately; revision names the draft's base."
		: view.dirty
			? "Unsaved edits: revision names their base, not the live text."
			: undefined;
	return { ...view, dirty: view.dirty || undefined, conflict: view.conflict || undefined, ...(note && { note }) };
}
function paneProjection({ live: _live, pid: _pid, view, ...pane }: ReportedPane) {
	return { ...pane, view: paneViewProjection(view) };
}
function liveText(value: LiveOutcome): string {
	if (value.status === "ok") {
		const { status: _status, panes, pending, departed, ...inventory } = value;
		return JSON.stringify({
			...inventory,
			panes: panes.map(paneProjection),
			pending: pending.length ? pending : undefined,
			departed: departed?.map(({ lastPane, ...departure }) => ({
				...departure,
				lastPane: lastPane && paneProjection(lastPane),
			})),
		});
	}
	if (value.status === "complete" || value.status === "page") {
		const { totalBytes: _totalBytes, assets, pane, ...read } = value;
		return JSON.stringify({
			...read,
			totalChars: value.status === "page" ? value.totalChars : undefined,
			assets: assets.length ? assets : undefined,
			pane: pane && paneProjection(pane),
		});
	}
	if (value.status === "comments" && value.offset === 0 && value.total === value.comments.length)
		return JSON.stringify({ ...value, total: undefined });
	if (value.status === "navigated") return JSON.stringify({ ...value, view: paneViewProjection(value.view) });
	if ("pane" in value && value.pane) return JSON.stringify({ ...value, pane: paneProjection(value.pane) });
	return JSON.stringify(value);
}
function output(value: LiveOutcome): { type: "text"; text: string }[] {
	return [{ type: "text", text: liveText(value) }];
}
/**
 * The stored document that a successful operation showed, read or edited, from the outcome only. A
 * launch offer names its document before any pane shows it, so it has no title yet.
 */
function usedDocument(op: Input["op"], result: LiveOutcome): { id: string; title?: string } | undefined {
	const outcome = result as {
		status?: string;
		documentId?: unknown;
		view?: { documentId?: unknown; title?: unknown; kind?: unknown };
		pane?: { view?: { documentId?: unknown; title?: unknown; kind?: unknown } };
	};
	if (op === "show" && outcome.status === "launch" && typeof outcome.documentId === "string")
		return { id: outcome.documentId };
	const view =
		op === "show" && outcome.status === "navigated"
			? outcome.view
			: (op === "read" && (outcome.status === "complete" || outcome.status === "page")) ||
					(op === "apply" && outcome.status === "applied")
				? outcome.pane?.view
				: undefined;
	if (typeof view?.documentId !== "string" || view.kind === "loading") return undefined;
	return { id: view.documentId, ...(typeof view.title === "string" ? { title: view.title } : {}) };
}

type LocalShowOptions = Omit<ShowOptions, "connection" | "cwd"> & {
	lifecycle?: () => AbortSignal;
	connection: (ctx: ExtensionContext) => ReturnType<ShowOptions["connection"]>;
	/** Reports a stored document that this session used through a pane; see docs/conventions/work-references.md. */
	workReference?: (sessionId: string, document: { id: string; title: string }) => void;
};
/** One live operation in an ordinary conversation, bound to the invoking session for a show. */
async function runLocal(
	find: (ctx: ExtensionContext) => Promise<LiveBridge | undefined>,
	show: LocalShowOptions | undefined,
	input: Input,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
): Promise<LiveOutcome> {
	const id = input.op === "show" && show ? ctx.sessionManager.getSessionId() : undefined;
	const checkRoute = () => {
		if (ctx.sessionManager.getSessionId() !== id) throw new Error("The invoking Markdown conversation changed.");
	};
	const local =
		show && input.op === "show"
			? {
					...show,
					cwd: ctx.cwd,
					checkRoute,
					connection: () => {
						checkRoute();
						return show.connection(ctx);
					},
				}
			: undefined;
	const lifetime = local?.lifecycle?.();
	const active = lifetime && signal ? AbortSignal.any([lifetime, signal]) : (lifetime ?? signal);
	const result = await execute(() => find(ctx), input, active, undefined, undefined, local);
	const used = usedDocument(input.op, result);
	if (used) show?.workReference?.(ctx.sessionManager.getSessionId(), { id: used.id, title: used.title ?? "" });
	return result;
}
export type LocalShow = (ctx: ExtensionContext, request: ShowInput, signal?: AbortSignal) => Promise<ShowResult>;
/** The show operation of markdown_live, for a tool that shows the document it just saved. */
export function createLocalShow(
	find: (ctx: ExtensionContext) => Promise<LiveBridge | undefined>,
	show: LocalShowOptions,
): LocalShow {
	return async (ctx, request, signal) =>
		(await runLocal(find, show, { ...request, op: "show" }, signal, ctx)) as ShowResult;
}
export function createLiveTool(
	find: (ctx: ExtensionContext) => Promise<LiveBridge | undefined>,
	show?: LocalShowOptions,
): ToolDefinition<typeof LiveParameters> {
	const presentation = toolDisplay().tools.find((tool) => tool.name === "markdown_live");
	return {
		...presentation,
		name: "markdown_live",
		label: "Markdown Live",
		description: DESCRIPTION,
		parameters: LiveParameters,
		outputSchema: DeclaredOutcome,
		async execute(_id, input, signal, _update, ctx) {
			if (!checkInput(input)) throw new Error("Invalid live Markdown arguments.");
			const result = await runLocal(find, show, input, signal, ctx);
			return {
				content: output(result),
				details: result,
				structuredContent: result,
				isError: result.status === "error",
			};
		},
	};
}
/** Neither a one-use launch nor a navigation/transition with an unconfirmed receipt is a replayable command. */
async function oncePerTask(
	op: "show" | "setComment",
	run: () => Promise<LiveOutcome>,
	api: Durable.ToolExecutionApi,
	context: Context,
): Promise<LiveOutcome> {
	const attempt = randomUUID();
	if ((await api.memo("markdown.live.attempt", attempt, context)) !== attempt) {
		const receipt = await api.memo<LiveOutcome>("markdown.live.receipt", context);
		if (receipt) return receipt;
		return {
			status: "uncertain",
			message:
				op === "show"
					? "This show was attempted before recovery. List panes and pending launches. No command was repeated and no launch argv was reissued."
					: "The earlier comment change has no confirmed receipt. List open and closed comments on the same handle before another change.",
		};
	}
	const result = await run();
	return result.status === "launch" ? result : await api.memo("markdown.live.receipt", result, context);
}

type NativeShowOptions = Omit<ShowOptions, "connection"> & {
	connection: (id: Durable.ConversationId, context: Context) => ReturnType<ShowOptions["connection"]>;
};
export type NativeShow = (api: Durable.ToolExecutionApi, context: Context, request: ShowInput) => Promise<ShowResult>;
/** The show operation of markdown_live in a native task: one launch offer or navigation per task. */
export function createNativeShow(
	find: (conversation: string) => Promise<LiveBridge | undefined>,
	show: NativeShowOptions,
): NativeShow {
	return async (api, context, request) =>
		(await oncePerTask(
			"show",
			() =>
				execute(
					() => find(String(api.conversationId)),
					{ ...request, op: "show" },
					context.abortSignal,
					String(api.taskId),
					undefined,
					{ ...show, connection: () => show.connection(api.conversationId, context) },
				),
			api,
			context,
		)) as ShowResult;
}
export function createNativeLiveTool(
	durable: typeof Durable,
	find: (conversation: string) => Promise<LiveBridge | undefined>,
	show?: NativeShowOptions,
): Durable.ToolRegistration<typeof LiveParameters> {
	return durable.defineTool({
		name: "markdown_live",
		description: DESCRIPTION,
		parameters: LiveParameters,
		structuredOutputSchema: LiveOutcomeSchema,
		replay: "safe",
		outputLimits: { maxBytes: LIVE_WIRE_BYTES, maxLines: 2000 },
		async execute(input, api, context) {
			const seal: Seal = (id, plan) =>
				plan ? api.memo(`live-edit:${id}`, plan, context) : api.memo<Plan>(`live-edit:${id}`, context);
			const run = () =>
				execute(
					() => find(String(api.conversationId)),
					input,
					context.abortSignal,
					String(api.taskId),
					seal,
					show && { ...show, connection: () => show.connection(api.conversationId, context) },
				);
			const result =
				input.op === "show" || input.op === "setComment" ? await oncePerTask(input.op, run, api, context) : await run();
			return { output: output(result), details: result, structuredOutput: result, isError: result.status === "error" };
		},
	});
}
