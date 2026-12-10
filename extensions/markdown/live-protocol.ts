import { resolve } from "node:path";
import { type CommentAction, type CommentResult, readCommentAction, readCommentResult } from "./comment-protocol.ts";
import { PANE_PROTOCOL } from "./pane-command.ts";
import { markdownFile } from "./project.ts";
import { SOURCE_BYTES, responseDigest, validUnicode } from "./responses.ts";
import type { Standing, StoredRevisionRef } from "./store.ts";

export const LIVE_WIRE_BYTES = 32 * 1024 * 1024;
export const LIVE_PROMPT_BYTES = 128 * 1024;
/** Runtime ownership never enters the native JSON configuration. */
export const LIVE_LIFETIME = Symbol.for("pi.markdown.live.lifetime.v5");
export { PANE_PROTOCOL };
export interface LiveConfig {
	version: 1;
	endpoint: string;
	token: string;
	live: typeof PANE_PROTOCOL;
	conversation: string;
	hostPid: number;
	[LIVE_LIFETIME]?: AbortSignal;
}
/** A project subject as the bridge sends it to native: the root is canonical; revisions are as typed. */
export interface LiveProjectSubject {
	root: string;
	view: "files" | "changes";
	path?: string;
	line?: number;
	compare?: string;
}
export interface LiveBinding {
	workspace: string;
	document: string;
}
/** The resolved subject of a pane that shows a project: revisions are full commit ids. */
export interface LiveProjectView {
	root: string;
	view: "files" | "changes";
	path?: string;
	compare?: { kind: string; rev?: string; base?: string; head?: string };
}
export interface LiveTab {
	handle: string;
	kind: LivePaneView["kind"];
	title: string;
	active: boolean;
	dirty: boolean;
	preview: boolean;
}
export interface LivePaneView {
	kind: "published" | "response" | "file" | "scratchpad" | "copy" | "local-file" | "loading" | "project" | "empty";
	title: string;
	mode: "reading" | "writing";
	/** The folder the pane's Explorer shows; it is present on every report. */
	root: string;
	/** The absolute canonical path of a `local-file` view. */
	filePath?: string;
	tabs?: LiveTab[];
	dirty: boolean;
	conflict: boolean;
	follows?: boolean;
	storeId?: string;
	documentId?: string;
	revision?: number;
	digest?: string;
	standing?: Standing;
	project?: LiveProjectView;
}
export interface LivePane extends LiveBinding {
	handle: string;
	launchId: string;
	live: typeof PANE_PROTOCOL;
	pid: number;
	origin: "agent" | "operator";
	view: LivePaneView;
	reportedAt: number;
}
export type LivePromptReceipt =
	| { status: "requested" | "admitted"; submissionId?: string }
	| { status: "rejected"; message: string }
	| { status: "uncertain"; message: string; retryable: boolean };
export interface LiveRange {
	start: number;
	end: number;
}
export interface LiveEdit extends LiveRange {
	expected: string;
	replacement: string;
}
export type LiveAction =
	| CommentAction
	| { op: "read" }
	| {
			op: "navigate";
			storeId: string;
			documentId: string;
			revision?: number;
			digest?: string;
			currentRevision?: number;
	  }
	| { op: "navigate"; project: LiveProjectSubject }
	| { op: "navigate"; file: string; root: string }
	| { op: "navigate"; explorer: "library"; root: string }
	| { op: "apply"; operationId: string; baseGeneration: number; baseDigest: string; edits: LiveEdit[] }
	| { op: "claim"; baseGeneration: number; baseDigest: string; ranges: LiveRange[]; label?: string }
	| { op: "release"; claimId: string };
export type LiveCommand = LiveBinding & LiveAction & { requestId: string };
export type LiveResult =
	| CommentResult
	| {
			status: "ok";
			source: string;
			generation: number;
			digest: string;
			assets: { reference: string; digest: string }[];
			storedBase?: StoredRevisionRef;
	  }
	| ({ status: "navigated"; handle: string; view: LivePaneView } & LiveBinding)
	| { status: "applied"; operationId: string; generation: number; digest: string; retained: true }
	| { status: "claimed"; claimId: string; expiresAt: number }
	| { status: "released"; claimId: string }
	| { status: "stale" | "busy" | "closed" | "error" | "uncertain"; message: string };
export interface LiveState {
	sequence: number;
	status: "idle" | "queued" | "working" | "answer" | "error";
	text: string;
	truncated: boolean;
	operationId?: string;
	document?: string;
	recovery?: { notice: string; destination?: string };
}
export const replyDestination = (value: unknown): string | undefined =>
	typeof value === "string" && /^[a-zA-Z0-9:_-]{1,128}$/u.test(value) ? value : undefined;
export const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
export const liveId = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value);
export const liveDigest = (value: unknown): value is string =>
	typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);
const generation = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
export const livePid = (value: unknown): value is number => generation(value) && value > 0 && value <= 0x7fffffff;
const storeId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);
const documentId = (value: unknown): value is string => typeof value === "string" && /^md-[a-f0-9]{20}$/u.test(value);
const oneLine = (value: unknown, max: number): value is string =>
	typeof value === "string" &&
	!!value.trim() &&
	value.length <= max &&
	validUnicode(value) &&
	!/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
function invalidField(field: string, requirement?: string): never {
	throw new Error(`Invalid native field ${field}${requirement ? `: ${requirement}` : ""}.`);
}
const STANDINGS = ["inbox", "kept", "trash"] as const;
const validStanding = (value: unknown): value is Standing => STANDINGS.some((standing) => standing === value);
const positiveInt = (value: unknown): value is number => generation(value) && value >= 1;
function requireStoredParents(value: Record<string, unknown>): void {
	if (value.documentId !== undefined && value.storeId === undefined)
		invalidField("view.storeId", "required with view.documentId");
	if (value.revision !== undefined && value.documentId === undefined)
		invalidField("view.documentId", "required with view.revision");
	if (value.digest !== undefined && value.revision === undefined)
		invalidField("view.revision", "required with view.digest");
	if (value.standing !== undefined && value.documentId === undefined)
		invalidField("view.documentId", "required with view.standing");
}
function checkStoredFields(value: Record<string, unknown>): void {
	if (value.storeId !== undefined && !storeId(value.storeId)) invalidField("view.storeId");
	if (value.documentId !== undefined && !documentId(value.documentId)) invalidField("view.documentId");
	if (value.revision !== undefined && !positiveInt(value.revision)) invalidField("view.revision");
	if (value.digest !== undefined && !liveDigest(value.digest)) invalidField("view.digest");
	if (value.standing !== undefined && !validStanding(value.standing)) invalidField("view.standing");
}
function readStoredView(
	value: Record<string, unknown>,
): Pick<LivePaneView, "storeId" | "documentId" | "revision" | "digest" | "standing"> {
	requireStoredParents(value);
	checkStoredFields(value);
	return {
		...(value.storeId !== undefined && { storeId: value.storeId as string }),
		...(value.documentId !== undefined && { documentId: value.documentId as string }),
		...(value.revision !== undefined && { revision: value.revision as number }),
		...(value.digest !== undefined && { digest: value.digest as string }),
		...(value.standing !== undefined && { standing: value.standing as Standing }),
	};
}
const VIEW_KINDS = [
	"published",
	"response",
	"file",
	"scratchpad",
	"copy",
	"local-file",
	"loading",
	"project",
	"empty",
] as const;
const absolute = (value: unknown, field: string, limit = 4096): string => {
	if (!oneLine(value, limit) || !value.startsWith("/")) invalidField(field, "expected an absolute path");
	return value;
};
const tabHandle = (value: unknown): value is string =>
	typeof value === "string" && /^[0-9a-f-]{36}:[0-9a-f-]{36}$/iu.test(value);
/** The pane's tabs as the page reports them: one row per tab, the active one marked. */
function readTabs(value: unknown): LiveTab[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > 64) invalidField("view.tabs");
	return value.map((tab, index) => {
		const field = `view.tabs[${index}]`;
		if (!isRecord(tab)) invalidField(field);
		if (!tabHandle(tab.handle)) invalidField(`${field}.handle`);
		if (!VIEW_KINDS.some((kind) => kind === tab.kind)) invalidField(`${field}.kind`);
		if (!oneLine(tab.title, 1024)) invalidField(`${field}.title`);
		if (typeof tab.active !== "boolean") invalidField(`${field}.active`);
		if (typeof tab.dirty !== "boolean") invalidField(`${field}.dirty`);
		if (typeof tab.preview !== "boolean") invalidField(`${field}.preview`);
		return {
			handle: tab.handle as string,
			kind: tab.kind as LivePaneView["kind"],
			title: tab.title,
			active: tab.active,
			dirty: tab.dirty,
			preview: tab.preview,
		};
	});
}
export function readLiveView(value: unknown): LivePaneView {
	if (!isRecord(value)) invalidField("view");
	if (typeof value.kind !== "string" || !VIEW_KINDS.some((kind) => kind === value.kind)) invalidField("view.kind");
	if (!oneLine(value.title, 1024)) invalidField("view.title");
	if (value.mode !== "reading" && value.mode !== "writing") invalidField("view.mode");
	if (typeof value.dirty !== "boolean") invalidField("view.dirty");
	if (typeof value.conflict !== "boolean") invalidField("view.conflict");
	if (value.follows !== undefined && typeof value.follows !== "boolean") invalidField("view.follows");
	const root = absolute(value.root, "view.root");
	const tabs = readTabs(value.tabs);
	return {
		kind: value.kind as LivePaneView["kind"],
		title: value.title,
		mode: value.mode,
		root,
		...(value.filePath !== undefined && { filePath: absolute(value.filePath, "view.filePath") }),
		...(tabs && { tabs }),
		dirty: value.dirty,
		conflict: value.conflict,
		...(typeof value.follows === "boolean" && { follows: value.follows }),
		...readStoredView(value),
		...(value.kind === "project" && { project: readProjectView(value.project) }),
	};
}
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
function readProjectView(value: unknown): LiveProjectView {
	if (!isRecord(value)) invalidField("view.project");
	if (!oneLine(value.root, 4096) || !value.root.startsWith("/")) invalidField("view.project.root");
	if (value.view !== "files" && value.view !== "changes") invalidField("view.project.view");
	if (value.path !== undefined && !oneLine(value.path, 4096)) invalidField("view.project.path");
	return {
		root: value.root,
		view: value.view,
		...(value.path !== undefined && { path: value.path as string }),
		...(value.compare !== undefined && { compare: readProjectCompare(value.compare) }),
	};
}
function readProjectCompare(compare: unknown): NonNullable<LiveProjectView["compare"]> {
	if (
		!isRecord(compare) ||
		!["uncommitted", "staged", "unstaged", "commit", "range", "branch"].includes(String(compare.kind))
	)
		invalidField("view.project.compare");
	const ids: Record<string, string> = {};
	for (const key of ["rev", "base", "head"] as const) {
		const id = compare[key];
		if (id === undefined) continue;
		if (typeof id !== "string" || !COMMIT.test(id))
			invalidField(`view.project.compare.${key}`, "expected a full commit id");
		ids[key] = id;
	}
	return { kind: String(compare.kind), ...ids };
}
export function readLiveConfig(value: unknown): LiveConfig {
	if (
		!isRecord(value) ||
		value.version !== 1 ||
		typeof value.endpoint !== "string" ||
		!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(value.endpoint) ||
		Number(new URL(value.endpoint).port) > 65535 ||
		typeof value.token !== "string" ||
		!/^[a-f0-9]{64}$/u.test(value.token)
	)
		throw new Error("Invalid live Markdown connection.");
	if (value.live !== PANE_PROTOCOL || !oneLine(value.conversation, 512) || !livePid(value.hostPid))
		throw new Error("The live Markdown host and reader protocol do not match. Reload Pi and update the reader.");
	const base = { version: 1 as const, endpoint: value.endpoint, token: value.token };
	return { ...base, live: PANE_PROTOCOL, conversation: value.conversation, hostPid: value.hostPid };
}
export function readLiveBinding(value: unknown): LiveBinding {
	if (!isRecord(value)) throw new Error("Invalid native pane binding.");
	if (!liveId(value.workspace)) throw new Error("Invalid workspace in the native pane binding.");
	if (!liveId(value.document)) throw new Error("Invalid document in the native pane binding.");
	return { workspace: value.workspace, document: value.document };
}
export const liveHandle = ({ workspace, document }: LiveBinding): string => `${workspace}:${document}`;
function readLiveClaim(value: Record<string, unknown>): Extract<LiveAction, { op: "claim" }> {
	if (
		!generation(value.baseGeneration) ||
		!liveDigest(value.baseDigest) ||
		!Array.isArray(value.ranges) ||
		value.ranges.length < 1 ||
		value.ranges.length > 16
	)
		throw new Error("Invalid live Markdown claim base or ranges.");
	if (
		value.label !== undefined &&
		(typeof value.label !== "string" ||
			[...value.label].length > 80 ||
			!validUnicode(value.label) ||
			/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value.label))
	)
		throw new Error("A claim label requires at most 80 characters on one line.");
	let end = -1;
	const ranges = value.ranges.map((range): LiveRange => {
		if (
			!isRecord(range) ||
			!generation(range.start) ||
			!generation(range.end) ||
			range.end < range.start ||
			range.start < end
		)
			throw new Error("Claims require ordered, nonoverlapping UTF-16 ranges.");
		end = range.end;
		return { start: range.start, end: range.end };
	});
	return {
		op: "claim",
		baseGeneration: value.baseGeneration,
		baseDigest: value.baseDigest,
		ranges,
		...(value.label === undefined ? {} : { label: value.label as string }),
	};
}
const hasStoredNavigation = (value: Record<string, unknown>): boolean =>
	value.storeId !== undefined || value.documentId !== undefined || value.revision !== undefined;
function readStoredNavigation(value: Record<string, unknown>): Extract<LiveAction, { op: "navigate" }> {
	const pinned = value.revision !== undefined || value.digest !== undefined;
	const validPin = !pinned || (positiveInt(value.revision) && liveDigest(value.digest));
	const validCurrent =
		value.currentRevision === undefined || (value.revision === undefined && positiveInt(value.currentRevision));
	if (!storeId(value.storeId) || !documentId(value.documentId) || !validPin || !validCurrent)
		throw new Error("Navigation requires an exact store and document. A pinned revision also needs its digest.");
	return {
		op: "navigate",
		storeId: value.storeId,
		documentId: value.documentId,
		...(value.revision !== undefined && { revision: value.revision as number, digest: value.digest as string }),
		...(value.currentRevision !== undefined && { currentRevision: value.currentRevision as number }),
	};
}
function readNavigation(value: Record<string, unknown>): Extract<LiveAction, { op: "navigate" }> {
	if (value.explorer !== undefined) {
		if (value.explorer !== "library") throw new Error("Navigation to an Explorer section supports only library.");
		if (value.project !== undefined || value.file !== undefined || hasStoredNavigation(value))
			throw new Error("Navigation to the Library takes no document, file or project.");
		return { op: "navigate", explorer: "library", root: absolute(value.root, "root") };
	}
	if (value.project !== undefined) {
		if (value.file !== undefined || hasStoredNavigation(value))
			throw new Error("Navigation to a project takes no document or file.");
		return { op: "navigate", project: readProjectSubject(value.project) };
	}
	if (value.file !== undefined) {
		if (hasStoredNavigation(value)) throw new Error("Navigation to a file takes no stored document and no revision.");
		return { op: "navigate", file: absolute(value.file, "file"), root: absolute(value.root, "root") };
	}
	return readStoredNavigation(value);
}
function readProjectSubject(value: unknown): LiveProjectSubject {
	if (
		!isRecord(value) ||
		!oneLine(value.root, 4096) ||
		!value.root.startsWith("/") ||
		(value.view !== "files" && value.view !== "changes") ||
		(value.path !== undefined && !oneLine(value.path, 4096)) ||
		(value.line !== undefined && (!generation(value.line) || value.line < 1)) ||
		(value.compare !== undefined && !oneLine(value.compare, 512))
	)
		throw new Error("Navigation to a project requires an absolute root and a view.");
	return {
		root: value.root,
		view: value.view,
		...(value.path !== undefined && { path: value.path as string }),
		...(value.line !== undefined && { line: value.line as number }),
		...(value.compare !== undefined && { compare: value.compare as string }),
	};
}
export function readLiveAction(value: unknown): LiveAction {
	if (!isRecord(value)) throw new Error("Invalid live Markdown action.");
	if (value.op === "comments" || value.op === "setComment") return readCommentAction(value);
	if (value.op === "read") return { op: "read" };
	if (value.op === "navigate") return readNavigation(value);
	if (value.op === "release") {
		if (!liveId(value.claimId)) throw new Error("Invalid live Markdown claim identity.");
		return { op: "release", claimId: value.claimId };
	}
	if (value.op === "claim") return readLiveClaim(value);
	if (
		value.op !== "apply" ||
		!liveId(value.operationId) ||
		!generation(value.baseGeneration) ||
		!liveDigest(value.baseDigest) ||
		!Array.isArray(value.edits) ||
		value.edits.length < 1 ||
		value.edits.length > 64
	)
		throw new Error("Invalid live Markdown edit identity or base.");
	let bytes = 0;
	let end = -1;
	const edits = value.edits.map((edit): LiveEdit => {
		if (
			!isRecord(edit) ||
			!generation(edit.start) ||
			!generation(edit.end) ||
			edit.end < edit.start ||
			edit.start < end ||
			typeof edit.expected !== "string" ||
			typeof edit.replacement !== "string" ||
			!validUnicode(edit.expected) ||
			!validUnicode(edit.replacement) ||
			edit.end - edit.start !== edit.expected.length
		)
			throw new Error("Edits require ordered, nonoverlapping UTF-16 ranges and exact expected text.");
		end = edit.end;
		bytes += Buffer.byteLength(edit.expected) + Buffer.byteLength(edit.replacement);
		if (bytes > 2 * SOURCE_BYTES) throw new Error("The live edit exceeds the source limit.");
		return { start: edit.start, end: edit.end, expected: edit.expected, replacement: edit.replacement };
	});
	return {
		op: "apply",
		operationId: value.operationId,
		baseGeneration: value.baseGeneration,
		baseDigest: value.baseDigest,
		edits,
	};
}
const requireRoot = (view: LivePaneView, root: string) => {
	if (view.root !== root) invalidField("view.root", "expected the requested root");
};
const requireFile = (view: LivePaneView, file: string, detail: string) => {
	if (view.kind !== "local-file" || view.filePath !== file) invalidField("view.filePath", detail);
};
/**
 * The rendered view must be the one the show named: a file, the document tab of a Markdown path in
 * the project, a project tab, or the active tab of a re-rooted Explorer.
 */
function checkProjectNavigation(view: LivePaneView, requested: LiveProjectSubject): void {
	if (requested.compare === undefined && requested.path === undefined) {
		// Re-rooting changes the Explorer only, so the active tab may keep any kind and payload.
		requireRoot(view, requested.root);
		return;
	}
	if (requested.compare === undefined && markdownFile(requested.path ?? "") && requested.line === undefined) {
		requireFile(view, resolve(requested.root, requested.path ?? ""), "expected the requested document file");
		requireRoot(view, requested.root);
		return;
	}
	// A project tab must be the requested root and view; revisions resolve natively.
	if (view.kind !== "project" || view.project?.root !== requested.root)
		invalidField("view.project", "expected the requested project");
	if (view.project.view !== requested.view) invalidField("view.project.view");
	requireRoot(view, requested.root);
}
function readNavigationResult(
	value: Record<string, unknown>,
	action: Extract<LiveAction, { op: "navigate" }> & Partial<LiveBinding>,
): LiveResult {
	const binding = readLiveBinding(value);
	const view = readLiveView(value.view);
	if (value.handle !== liveHandle(binding)) invalidField("handle");
	if ("explorer" in action) {
		requireRoot(view, action.root);
		return { status: "navigated", ...binding, handle: value.handle, view };
	}
	if ("file" in action) {
		requireFile(view, action.file, "expected the requested file");
		requireRoot(view, action.root);
		return { status: "navigated", ...binding, handle: value.handle, view };
	}
	if ("project" in action) {
		checkProjectNavigation(view, action.project);
		return { status: "navigated", ...binding, handle: value.handle, view };
	}
	if (!["published", "response", "file"].includes(view.kind)) invalidField("view.kind", "expected a stored document");
	if (view.mode === "writing" && !sameCurrentWritingView(binding, view, action))
		invalidField("view.mode", "expected reading or the same current published editor");
	if (view.dirty) invalidField("view.dirty", "expected a clean buffer");
	if (view.conflict) invalidField("view.conflict", "expected no conflict");
	if (view.storeId !== action.storeId) invalidField("view.storeId");
	if (view.documentId !== action.documentId) invalidField("view.documentId");
	checkNavigationRevision(view, action);
	return { status: "navigated", ...binding, handle: value.handle, view };
}
type StoredNavigation = Extract<LiveAction, { op: "navigate"; storeId: string }>;
function checkNavigationRevision(view: LivePaneView, action: StoredNavigation): void {
	if (
		!view.revision ||
		(action.revision !== undefined && action.revision !== view.revision) ||
		(action.currentRevision !== undefined && view.revision < action.currentRevision)
	)
		invalidField("view.revision");
	if (!view.digest || (action.revision !== undefined && action.digest !== view.digest)) invalidField("view.digest");
	if (action.revision !== undefined && view.follows === true)
		invalidField("view.follows", "a pin does not follow latest");
}
function sameCurrentWritingView(
	binding: LiveBinding,
	view: LivePaneView,
	action: StoredNavigation & Partial<LiveBinding>,
): boolean {
	return (
		action.revision === undefined &&
		action.currentRevision !== undefined &&
		binding.workspace === action.workspace &&
		binding.document === action.document &&
		view.kind === "published" &&
		view.follows === true
	);
}
function readClaimResult(value: Record<string, unknown>): LiveResult {
	if (!liveId(value.claimId)) invalidField("claimId");
	if (!generation(value.expiresAt) || value.expiresAt <= 0)
		invalidField("expiresAt", "expected a positive whole number of Unix milliseconds");
	return { status: "claimed", claimId: value.claimId, expiresAt: value.expiresAt };
}
function readReleaseResult(value: Record<string, unknown>, action: Extract<LiveAction, { op: "release" }>): LiveResult {
	if (value.claimId !== action.claimId) invalidField("claimId");
	return { status: "released", claimId: action.claimId };
}
function readAppliedResult(value: Record<string, unknown>, action: Extract<LiveAction, { op: "apply" }>): LiveResult {
	if (value.operationId !== action.operationId) invalidField("operationId");
	if (!generation(value.generation)) invalidField("generation");
	if (!liveDigest(value.digest)) invalidField("digest");
	if (value.retained !== true) invalidField("retained");
	return {
		status: "applied",
		operationId: action.operationId,
		generation: value.generation,
		digest: value.digest,
		retained: true,
	};
}
function readAssets(value: unknown): { reference: string; digest: string }[] {
	if (!Array.isArray(value) || value.length > 256) invalidField("assets");
	for (const [index, asset] of value.entries()) {
		if (!isRecord(asset)) invalidField(`assets[${index}]`);
		if (typeof asset.reference !== "string" || asset.reference.length > 4096)
			invalidField(`assets[${index}].reference`);
		if (!liveDigest(asset.digest)) invalidField(`assets[${index}].digest`);
	}
	return value as { reference: string; digest: string }[];
}
/** The base belongs to the read receipt, not to a later pane report. */
function readPublishedBase(value: unknown): StoredRevisionRef | undefined {
	if (!isRecord(value) || value.kind !== "published") return undefined;
	try {
		const { storeId, documentId, revision, digest } = readLiveView(value);
		if (storeId && documentId && revision && digest) return { storeId, document: documentId, revision, digest };
	} catch {
		// An invalid optional view cannot identify a target; the independently checked source is still usable.
	}
}
function readSourceResult(value: Record<string, unknown>): LiveResult {
	if (typeof value.source !== "string" || !validUnicode(value.source) || Buffer.byteLength(value.source) > SOURCE_BYTES)
		invalidField("source");
	if (!generation(value.generation)) invalidField("generation");
	if (value.digest !== responseDigest(value.source)) invalidField("digest");
	const storedBase = readPublishedBase(value.view);
	return {
		status: "ok",
		source: value.source,
		generation: value.generation,
		digest: value.digest,
		assets: readAssets(value.assets),
		...(storedBase && { storedBase }),
	};
}
export function readLiveResult(value: unknown, action: LiveAction & Partial<LiveBinding>): LiveResult {
	if (!isRecord(value)) invalidField("result", "expected an object");
	if (typeof value.status !== "string") invalidField("status");
	if (["stale", "busy", "closed", "error", "uncertain"].includes(value.status)) {
		if (typeof value.message !== "string" || value.message.length > 1000) invalidField("message");
		return { status: value.status as "error", message: value.message };
	}
	return readCommandResult(value, action);
}
function readCommandResult(value: Record<string, unknown>, action: LiveAction & Partial<LiveBinding>): LiveResult {
	switch (action.op) {
		case "comments":
		case "setComment":
			return readCommentResult(value, action);
		case "navigate":
			if (value.status === "navigated") return readNavigationResult(value, action);
			break;
		case "claim":
			if (value.status === "claimed") return readClaimResult(value);
			break;
		case "release":
			if (value.status === "released") return readReleaseResult(value, action);
			break;
		case "apply":
			if (value.status === "applied") return readAppliedResult(value, action);
			break;
		case "read":
			if (value.status === "ok") return readSourceResult(value);
			break;
	}
	return invalidField("status", "not a result for this command");
}
