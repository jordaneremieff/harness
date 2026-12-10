import { createHash } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type * as Durable from "@earendil-works/pi-durable";
import {
	arr,
	bool,
	compile,
	int,
	lit,
	obj,
	opt,
	type Schema,
	type Static,
	str,
	union,
	unknown,
} from "@earendil-works/pi-schema";
import { toolDisplay } from "./display.ts";
import { type ShowRequest, ShowRequestSchema } from "./pane-state.ts";
import { coverageText, type ReferenceSummary, ReferenceSummarySchema, referenceSummary } from "./publish.ts";
import { ComparisonSchema, compareRevisions, comparisonText } from "./revision-comparison.ts";
import {
	type AssetRecord,
	type Completeness,
	type ContentOrigin,
	type DocumentKind,
	type ListedDocument,
	type MarkdownStore,
	type SavedProof,
	type Standing,
	StoreError,
} from "./store.ts";

/** UTF-8 bytes of source text in one page. */
export const READ_PAGE_BYTES = 64 * 1024;
const FIND_ROWS = 20;
const CURSOR_CHARS = 1024;
/** A source search reads the listed revisions, newest first, up to these document and byte bounds. */
export const SEARCH_LIMITS = { documents: 200, bytes: 32 * 1024 * 1024 } as const;
const EXCERPT_CHARS = 160;
const LISTED_IMAGES = 32;
const IMAGE_REFERENCE_CHARS = 160;

const FullDocumentId = str({ pattern: "^md-[0-9a-f]{20}$" });
const RevisionNumber = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const SourceDigest = str({ pattern: "^sha256:[0-9a-f]{64}$" });
const ProofParameters = obj(
	{
		base: obj({
			storeId: str({ pattern: "^[0-9a-f]{32}$" }),
			document: FullDocumentId,
			revision: RevisionNumber,
			digest: SourceDigest,
		}),
		appliedDigest: SourceDigest,
		wait: opt(bool({ description: "Wait briefly for an explicit Save." })),
	},
	{ description: "Use alone with the live read's storedBase and applied.digest." },
);
const checkProof = compile(ProofParameters).check;
const CompareParameters = obj({ fromRevision: RevisionNumber, toRevision: RevisionNumber });
const checkCompare = compile(CompareParameters).check;

export const ReadParameters = obj(
	{
		document: opt(
			str({ minLength: 1, maxLength: 23, description: "Full ID or unique prefix of at least six characters." }),
		),
		revision: opt(int({ minimum: 1 })),
		offset: opt(int({ minimum: 0 })),
		query: opt(
			str({ minLength: 1, maxLength: 200, description: "Literal, case-insensitive match in titles and IDs." }),
		),
		contains: opt(
			str({ minLength: 1, maxLength: 200, description: "Literal, case-insensitive match in current stored source." }),
		),
		cursor: opt(
			str({
				minLength: 1,
				maxLength: CURSOR_CHARS,
				description: "Pass nextCursor with the same query, contains and kind, even after an empty page.",
			}),
		),
		kind: opt({
			type: "string",
			enum: ["published", "response", "file"],
			description: "Defaults to published.",
		} as Schema<"published" | "response" | "file">),
		standing: opt({
			type: "string",
			enum: ["inbox", "kept", "trash"],
			description: "List only this standing; without it, Trash is left out.",
		} as Schema<Standing>),
		proof: opt(ProofParameters),
		compare: opt(CompareParameters),
	},
	{ open: false },
);
export type ReadInput = Static<typeof ReadParameters>;

export type FoundDocument = {
	id: string;
	title: string;
	kind: DocumentKind;
	revision: number;
	bytes: number;
	digest: string;
	createdAt: string;
	updatedAt: string;
	standing: Standing;
	excerpt?: { line: number; text: string };
};
/** Coverage of a source search: the documents and bytes read, and whether every candidate was read. */
export type SourceSearch = {
	contains: string;
	candidates: number;
	searched: number;
	bytes: number;
	complete: boolean;
	unreadable: number;
};
export type ListedImage = {
	reference: string;
	state: AssetRecord["state"];
	reason?: string;
	mediaType?: string;
	bytes?: number;
	digest?: string;
};
export type ReadOutcome =
	| {
			ok: true;
			op: "find";
			kind: DocumentKind;
			standing?: Standing;
			query?: string;
			search?: SourceSearch;
			rows: FoundDocument[];
			matched: number;
			scanned: number;
			unreadable: number;
			bounded: boolean;
			nextCursor: string | null;
			earlierRevisionsChanged?: true;
	  }
	| ({
			ok: true;
			op: "read";
			documentId: string;
			kind: DocumentKind;
			title: string;
			currentRevision: number;
			revision: number;
			revisionTitle: string;
			createdAt: string;
			digest: string;
			bytes: number;
			standing: Standing;
			completeness: Completeness;
			selfContained?: boolean;
			references: ReferenceSummary;
			images?: ListedImage[];
			imagesOmitted?: number;
			provenance: ContentOrigin;
			chars: number;
			show?: ShowRequest;
	  } & (
			| { status: "complete"; offset: 0; nextOffset: null; text: string }
			| { status: "page"; offset: number; nextOffset: number | null; fragment: string }
	  ))
	| ({ ok: true; op: "proof" } & SavedProof)
	| Static<typeof ComparisonSchema>
	| {
			ok: false;
			error: {
				code: "invalid" | "not-found" | "store-failure" | "inventory-changed" | "target-mismatch";
				message: string;
			};
	  };

const KindSchema = union([lit("published"), lit("response"), lit("file")]);
const StandingSchema = union([lit("inbox"), lit("kept"), lit("trash")]);
const ReadFields = {
	ok: lit(true),
	op: lit("read"),
	documentId: str(),
	kind: KindSchema,
	title: str(),
	currentRevision: int(),
	revision: int(),
	revisionTitle: str(),
	createdAt: str(),
	digest: str(),
	bytes: int(),
	standing: StandingSchema,
	completeness: obj({ state: str() }, { open: true }),
	selfContained: opt(bool()),
	references: ReferenceSummarySchema,
	images: opt(arr(obj({ reference: str(), state: str() }, { open: true }))),
	imagesOmitted: opt(int()),
	provenance: obj({ kind: str(), capturedAt: str() }, { open: true }),
	chars: int(),
	show: opt(ShowRequestSchema),
};
const ProofFields = { ok: lit(true), op: lit("proof") };
export const ReadOutcomeSchema = union([
	obj({
		ok: lit(true),
		op: lit("find"),
		kind: KindSchema,
		standing: opt(StandingSchema),
		query: opt(str()),
		search: opt(
			obj({ contains: str(), candidates: int(), searched: int(), bytes: int(), complete: bool(), unreadable: int() }),
		),
		rows: arr(
			obj({
				id: str(),
				title: str(),
				kind: KindSchema,
				revision: int(),
				bytes: int(),
				digest: str(),
				createdAt: str(),
				updatedAt: str(),
				standing: StandingSchema,
				excerpt: opt(obj({ line: int(), text: str() })),
			}),
		),
		matched: int(),
		scanned: int(),
		unreadable: int(),
		bounded: bool(),
		nextCursor: union([str(), lit(null)]),
		earlierRevisionsChanged: opt(lit(true)),
	}),
	ComparisonSchema,
	obj({ ...ReadFields, status: lit("complete"), offset: lit(0), nextOffset: lit(null), text: str() }, { open: false }),
	obj(
		{ ...ReadFields, status: lit("page"), offset: int(), nextOffset: union([int(), lit(null)]), fragment: str() },
		{ open: false },
	),
	obj({
		...ProofFields,
		status: lit("confirmed"),
		observedHead: RevisionNumber,
		digest: SourceDigest,
		read: obj({ document: FullDocumentId, revision: RevisionNumber }),
	}),
	obj({ ...ProofFields, status: lit("not-confirmed"), observedHead: RevisionNumber }),
	obj({
		...ProofFields,
		status: lit("incomplete"),
		observedHead: opt(RevisionNumber),
		reason: union([lit("limit"), lit("unavailable")]),
	}),
	obj({
		ok: lit(false),
		error: obj({
			code: union([
				lit("invalid"),
				lit("not-found"),
				lit("store-failure"),
				lit("inventory-changed"),
				lit("target-mismatch"),
			]),
			message: str(),
		}),
	}),
]);

/**
 * The result fields that a script reads by name. Ordinary Pi writes a tool's output declaration into every
 * request, so the declaration names the fields and ReadOutcomeSchema states the exact shape of each outcome.
 */
const DeclaredOutcome = obj(
	{
		ok: bool(),
		op: opt(str()),
		rows: opt(unknown()),
		nextCursor: opt(unknown()),
		documentId: opt(str()),
		revision: opt(int()),
		currentRevision: opt(int()),
		status: opt(str()),
		read: opt(unknown()),
		from: opt(unknown()),
		to: opt(unknown()),
		hunks: opt(unknown()),
		limit: opt(str()),
		text: opt(str()),
		fragment: opt(str()),
		nextOffset: opt(unknown()),
		error: opt(unknown()),
	},
	{ open: true },
);
const DESCRIPTION =
	"Find and read stored Markdown documents exactly; it opens no window. Without document, list the newest documents of one collection, filtered by query and contains. With document, read the exact source of the current or a named revision in pages of at most 64 KiB. One fragment serves a passage; before you copy or republish a whole document, join every fragment in order from offset zero with nextOffset and the same revision. Use compare with document for bounded saved source changes. Use markdown_live for buffers, proof to confirm saved bytes.";

function validate(params: ReadInput): void {
	if (!params || typeof params !== "object")
		throw new StoreError("invalid", "Supply a document, or omit it to find documents.");
	if (params.document === undefined && (params.revision !== undefined || params.offset !== undefined))
		throw new StoreError("invalid", "A revision or offset needs a document.");
	if (params.offset !== undefined && params.offset > 0 && params.revision === undefined)
		throw new StoreError("invalid", "A continued page needs the revision of its first page.");
	if (
		params.document !== undefined &&
		(params.query !== undefined ||
			params.kind !== undefined ||
			params.contains !== undefined ||
			params.standing !== undefined ||
			params.cursor !== undefined)
	)
		throw new StoreError(
			"invalid",
			"A query, contains, kind, standing or cursor finds documents; omit document to use it.",
		);
	for (const value of [params.query, params.contains])
		if (value !== undefined && (typeof value !== "string" || !value.trim() || /[\p{Cc}\ud800-\udfff]/u.test(value)))
			throw new StoreError("invalid", "Search text must be nonempty text on one line.");
}
function row(record: ListedDocument): FoundDocument {
	return {
		id: record.id,
		title: record.title,
		kind: record.kind,
		revision: record.revision,
		bytes: record.bytes,
		digest: record.digest,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		standing: record.standing,
	};
}
const fingerprint = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("base64url");

type Cursor = { inventory: string; revisions: string; bits: Buffer };
function encodeCursor(scope: string, { inventory, revisions, bits }: Cursor): string {
	const page = `${inventory}.${revisions}.${bits.toString("base64url")}`;
	return `${page}.${fingerprint(scope, page)}`;
}
function decodeCursor(value: string, scope: string): Cursor {
	if (typeof value === "string" && value.length <= CURSOR_CHARS) {
		const parts = /^([\w-]{43})\.([\w-]{43})\.([\w-]+)\.([\w-]{43})$/u.exec(value);
		if (parts) {
			const [, inventory, revisions, encodedBits] = parts;
			const state = { inventory, revisions, bits: Buffer.from(encodedBits, "base64url") };
			if (encodeCursor(scope, state) === value) return state;
		}
	}
	throw new StoreError(
		"invalid",
		"Use the returned cursor with the same store, kind, query and contains, or restart without cursor.",
	);
}

/** A revision can move a document anywhere in update order. Its bit instead uses the stable ID order. */
function searchVisits(documents: ListedDocument[], saved?: Cursor) {
	const ordered = [...documents].sort((a, b) => a.id.localeCompare(b.id));
	const slots: Record<string, number> = Object.fromEntries(ordered.map((document, index) => [document.id, index]));
	const bytes = Math.ceil(ordered.length / 8);
	if (saved && saved.bits.length !== bytes)
		throw new StoreError("invalid", "Invalid search cursor; restart without cursor.");
	const bits = saved?.bits ?? Buffer.alloc(bytes);
	const seen = (index: number) => (bits[index >> 3] & (1 << (index % 8))) !== 0;
	const revisions = () =>
		fingerprint(ordered.filter((_doc, index) => seen(index)).map((doc) => [doc.revision, doc.digest]));
	return {
		bits,
		revisions,
		earlierRevisionsChanged: saved !== undefined && saved.revisions !== revisions(),
		seen: (doc: ListedDocument) => seen(slots[doc.id]),
		mark(doc: ListedDocument) {
			const index = slots[doc.id];
			bits[index >> 3] |= 1 << (index % 8);
		},
	};
}
function matchingTitles(documents: ListedDocument[], query?: string): ListedDocument[] {
	if (query === undefined) return documents;
	const needle = query.toLowerCase();
	return documents.filter((doc) => doc.title.toLowerCase().includes(needle) || doc.id.includes(needle));
}
/** A cursor serves only the same store, kind and filters. */
const cursorScope = (root: string, kind: DocumentKind, params: ReadInput) =>
	fingerprint(root, kind, params.query ?? null, params.contains ?? null, params.standing ?? null);
/** One requested standing, or the default listing without Trash. */
const listedStandings = (standing?: Standing): Standing[] | undefined => (standing ? [standing] : undefined);
const onlyStanding = (standing?: Standing) => (standing === undefined ? {} : { standing });
/** A standing change adds or removes a listed document, so it changes the inventory of later pages. */
function listingFingerprint(storeId: string | undefined, listing: { inventory: string; documents: ListedDocument[] }) {
	return fingerprint(storeId, listing.inventory, listing.documents.map((doc) => `${doc.id}:${doc.standing}`).sort());
}
async function find(store: MarkdownStore, params: ReadInput): Promise<ReadOutcome> {
	const kind = params.kind ?? "published";
	const scope = cursorScope(store.root, kind, params);
	const saved = params.cursor === undefined ? undefined : decodeCursor(params.cursor, scope);
	const [listing, identity] = await Promise.all([
		store.list({ kind, standing: listedStandings(params.standing) }),
		store.identity(),
	]);
	const inventory = listingFingerprint(identity?.storeId, listing);
	if (saved && saved.inventory !== inventory)
		return {
			ok: false,
			error: {
				code: "inventory-changed",
				message: "The document inventory changed. Restart the search without cursor.",
			},
		};
	const visits = searchVisits(listing.documents, saved);
	const matching = matchingTitles(listing.documents, params.query);
	const candidates = matching.filter((doc) => !visits.seen(doc));
	const found = params.contains === undefined ? undefined : await searchSources(store, candidates, params.contains);
	const rows = found?.rows ?? candidates.slice(0, FIND_ROWS).map(row);
	const examined = found?.search.searched ?? rows.length;
	for (const doc of candidates.slice(0, examined)) visits.mark(doc);
	return {
		ok: true,
		op: "find",
		kind,
		...onlyStanding(params.standing),
		...(params.query === undefined ? {} : { query: params.query }),
		...(found ? { search: found.search } : {}),
		rows,
		matched: found ? rows.length : matching.length,
		scanned: listing.scanned,
		unreadable: listing.unreadable,
		bounded: listing.bounded,
		nextCursor:
			examined < candidates.length
				? encodeCursor(scope, { inventory, revisions: visits.revisions(), bits: visits.bits })
				: null,
		...(visits.earlierRevisionsChanged ? { earlierRevisionsChanged: true } : {}),
	};
}
/**
 * Reads the listed revisions newest first until the bounds stop it, and keeps those whose source
 * contains the text, with the first matching line. Case folding can change a string's length,
 * so the excerpt is the original line at the line number found in the folded text.
 */
async function searchSources(
	store: MarkdownStore,
	candidates: ListedDocument[],
	contains: string,
): Promise<{ rows: FoundDocument[]; search: SourceSearch }> {
	const needle = contains.toLowerCase();
	const rows: FoundDocument[] = [];
	let searched = 0;
	let bytes = 0;
	let unreadable = 0;
	for (const candidate of candidates) {
		if (
			rows.length >= FIND_ROWS ||
			searched >= SEARCH_LIMITS.documents ||
			bytes + candidate.bytes > SEARCH_LIMITS.bytes
		)
			break;
		searched++;
		bytes += candidate.bytes;
		let source: string;
		try {
			source = (await store.get(candidate.id, candidate.revision)).source;
		} catch {
			unreadable++;
			continue;
		}
		const folded = source.toLowerCase();
		const at = folded.indexOf(needle);
		if (at < 0) continue;
		const lineBreak = /\r\n|[\r\n]/u;
		const line = folded.slice(0, at).split(lineBreak).length;
		const text = [...(source.split(lineBreak)[line - 1] ?? "").trim()].slice(0, EXCERPT_CHARS).join("");
		rows.push({ ...row(candidate), excerpt: { line, text } });
	}
	return {
		rows,
		search: {
			contains,
			candidates: candidates.length,
			searched,
			bytes,
			complete: searched === candidates.length,
			unreadable,
		},
	};
}
/** A page never ends inside a surrogate pair; offsets count UTF-16 code units. */
export function sourcePage(
	source: string,
	offset: number,
	maxBytes = READ_PAGE_BYTES,
): { text: string; nextOffset: number | null } {
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		offset > source.length ||
		(offset > 0 && offset < source.length && /[\uDC00-\uDFFF]/u.test(source[offset] ?? ""))
	)
		throw new StoreError("invalid", "The offset is not a character boundary of this revision.");
	let end = offset;
	let bytes = 0;
	while (end < source.length) {
		const point = String.fromCodePoint(source.codePointAt(end) ?? 0);
		const size = Buffer.byteLength(point);
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += point.length;
	}
	return { text: source.slice(offset, end), nextOffset: end < source.length ? end : null };
}
function listedImages(items: AssetRecord[]): { images: ListedImage[]; imagesOmitted: number } | undefined {
	const images = items.filter((item) => item.kind === "image");
	if (!images.length) return undefined;
	return {
		images: images.slice(0, LISTED_IMAGES).map((item) => ({
			reference: [...item.reference].slice(0, IMAGE_REFERENCE_CHARS).join(""),
			state: item.state,
			...(item.reason ? { reason: item.reason } : {}),
			...(item.mediaType ? { mediaType: item.mediaType } : {}),
			...(item.bytes === undefined ? {} : { bytes: item.bytes }),
			...(item.digest ? { digest: item.digest } : {}),
		})),
		imagesOmitted: Math.max(0, images.length - LISTED_IMAGES),
	};
}
async function readDocument(store: MarkdownStore, params: ReadInput & { document: string }): Promise<ReadOutcome> {
	const stored = await store.get(params.document, params.revision);
	const offset = params.offset ?? 0;
	const page = sourcePage(stored.source, offset);
	const { document, revision } = stored;
	return {
		ok: true,
		op: "read",
		documentId: document.id,
		kind: document.kind,
		title: document.title,
		currentRevision: document.revision,
		revision: revision.revision,
		revisionTitle: revision.title,
		createdAt: revision.createdAt,
		digest: revision.digest,
		bytes: revision.bytes,
		standing: stored.standing,
		completeness: revision.completeness,
		...(revision.selfContained === undefined ? {} : { selfContained: revision.selfContained }),
		references: referenceSummary(revision.references),
		...(offset === 0 ? listedImages(revision.references.items) : {}),
		provenance: revision.contentOrigin,
		chars: stored.source.length,
		...(offset === 0 && page.nextOffset === null
			? { status: "complete" as const, offset: 0 as const, nextOffset: null, text: page.text }
			: { status: "page" as const, offset, nextOffset: page.nextOffset, fragment: page.text }),
		...(offset === 0
			? {
					show: {
						op: "show",
						document: document.id,
						...(params.revision === undefined ? {} : { revision: revision.revision }),
					} as const,
				}
			: {}),
	};
}
async function readProof(store: MarkdownStore, params: ReadInput, signal?: AbortSignal): Promise<ReadOutcome> {
	if (!checkProof(params.proof) || Object.keys(params).some((key) => key !== "proof"))
		throw new StoreError("invalid", "Use proof alone with an exact stored base and the applied source digest.");
	try {
		return { ok: true, op: "proof", ...(await store.proveSaved(params.proof, signal)) };
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof StoreError && (error.code === "invalid" || error.code === "target-mismatch")) throw error;
		return { ok: true, op: "proof", status: "incomplete", reason: "unavailable" };
	}
}
async function readComparison(store: MarkdownStore, params: ReadInput, signal?: AbortSignal): Promise<ReadOutcome> {
	const { compare, document } = params;
	if (
		typeof document !== "string" ||
		!document ||
		!checkCompare(compare) ||
		Object.keys(params).some((key) => key !== "document" && key !== "compare")
	)
		throw new StoreError(
			"invalid",
			"Use compare with document and exact fromRevision and toRevision, without other arguments.",
		);
	return compareRevisions(store, document, compare.fromRevision, compare.toRevision, signal);
}
/** Reads only: no window, reveal, publication or model work. */
export async function readStored(store: MarkdownStore, params: ReadInput, signal?: AbortSignal): Promise<ReadOutcome> {
	try {
		if (params?.proof !== undefined) return await readProof(store, params, signal);
		if (params?.compare !== undefined) return await readComparison(store, params, signal);
		validate(params);
		if (params.document === undefined) return await find(store, params);
		return await readDocument(store, { ...params, document: params.document });
	} catch (error) {
		if (params?.proof !== undefined || params?.compare !== undefined) signal?.throwIfAborted();
		if (
			error instanceof StoreError &&
			(error.code === "invalid" || error.code === "not-found" || error.code === "target-mismatch")
		)
			return { ok: false, error: { code: error.code, message: error.message.slice(0, 300) } };
		return {
			ok: false,
			error: {
				code: "store-failure",
				message: error instanceof StoreError ? error.message.slice(0, 300) : "The document store is unavailable.",
			},
		};
	}
}

const line = (value: string) => [...value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")].slice(0, 200).join("");
type Found = Extract<ReadOutcome, { op: "find" }>;
function findText(outcome: Found): string {
	const head = `${findSubject(outcome)}${findScope(outcome)}${findLimits(outcome)}.`;
	const unreadable = outcome.unreadable
		? [
				`${outcome.unreadable} document director${outcome.unreadable === 1 ? "y is" : "ies are"} unreadable and not listed.`,
			]
		: [];
	const failed = outcome.search?.unreadable ?? 0;
	const unsearched = failed
		? [
				`${failed} document${failed === 1 ? " could not be read and was" : "s could not be read and were"} not searched. Restart without cursor to retry.`,
			]
		: [];
	const more = {
		kind: outcome.kind === "published" ? undefined : outcome.kind,
		standing: outcome.standing,
		query: outcome.query,
		contains: outcome.search?.contains,
		cursor: outcome.nextCursor,
	};
	const rows = outcome.rows.flatMap((document) => [
		`${document.id} · revision ${document.revision} · ${document.standing} · ${document.updatedAt} · ${line(document.title)}`,
		...(document.excerpt ? [`  line ${document.excerpt.line}: ${line(document.excerpt.text)}`] : []),
	]);
	return [
		head,
		...unreadable,
		...unsearched,
		...(outcome.earlierRevisionsChanged
			? [
					"One or more already examined documents changed revision. This page does not revisit them; restart without cursor to search their new revisions.",
				]
			: []),
		...rows,
		...(outcome.nextCursor ? [`Continue with markdown_read ${JSON.stringify(more)}.`] : []),
	].join("\n");
}
function findSubject(outcome: Found): string {
	const one = outcome.matched === 1;
	const contains = outcome.search ? ` ${one ? "contains" : "contain"} ${JSON.stringify(outcome.search.contains)}` : "";
	const query =
		outcome.query === undefined
			? ""
			: `${outcome.search ? " and" : ""} ${one ? "matches" : "match"} ${JSON.stringify(outcome.query)}`;
	const rows = `${outcome.kind} document${one ? "" : "s"}`;
	const subject =
		outcome.matched === 0 || outcome.matched !== outcome.rows.length
			? `${outcome.matched} ${rows}`
			: rows.charAt(0).toUpperCase() + rows.slice(1);
	return `${subject}${contains}${query}`;
}
function findScope(outcome: Found): string {
	if (
		!outcome.bounded &&
		!outcome.unreadable &&
		(!outcome.search || (outcome.search.complete && !outcome.search.unreadable))
	)
		return "";
	const scanned = outcome.bounded
		? `the first ${outcome.scanned} scanned entries`
		: `${outcome.scanned} scanned entries`;
	return outcome.search
		? ` among ${outcome.search.searched - outcome.search.unreadable} searched of ${outcome.search.candidates} candidates in ${scanned}`
		: ` among ${scanned}`;
}
function findLimits(outcome: Found): string {
	const parts = [
		outcome.bounded
			? ". Documents beyond the collection scan limit remain outside this search, including its later pages"
			: "",
		outcome.search && !outcome.search.complete
			? ". This page reached its row or source limit; more candidates remain"
			: "",
	];
	return parts.join("");
}
type ReadPage = Extract<ReadOutcome, { op: "read" }>;
function readHeader(outcome: ReadPage): string {
	const position =
		outcome.status === "complete"
			? "Complete stored source follows."
			: [
					`Source fragment at UTF-16 offset ${outcome.offset} of ${outcome.chars} code units.`,
					outcome.nextOffset === null
						? "This is the final fragment."
						: `Continue with ${JSON.stringify({ document: outcome.documentId, revision: outcome.revision, offset: outcome.nextOffset })}.`,
				].join(" ");
	const coverage = coverageText(outcome.references, outcome.provenance.kind);
	const newer = outcome.revision === outcome.currentRevision ? "" : ` Revision ${outcome.currentRevision} is current.`;
	const partial =
		outcome.completeness.state === "partial"
			? ` The captured response is partial (${outcome.completeness.reason ?? "unknown reason"}).`
			: "";
	const update =
		outcome.kind !== "published" || outcome.offset !== 0
			? ""
			: outcome.revision === outcome.currentRevision
				? outcome.status === "page"
					? ""
					: ` To correct it, publish with document ${outcome.documentId} and expectedRevision ${outcome.revision}.`
				: ` Before a correction, read the current revision with markdown_read ${JSON.stringify({ document: outcome.documentId, revision: outcome.currentRevision })}. This historical text is not the update base.`;
	return [
		`${outcome.documentId} revision ${outcome.revision} of ${outcome.currentRevision} · ${outcome.kind} · ${outcome.standing} · ${JSON.stringify(line(outcome.revisionTitle))} · ${outcome.digest}.${newer}${partial}${update}`,
		...(coverage ? [coverage] : []),
		...(outcome.show ? [`To show it, call markdown_live ${JSON.stringify(outcome.show)}.`] : []),
		position,
	].join("\n");
}
export function savedProofText(outcome: SavedProof): string {
	if (outcome.status === "confirmed")
		return `Exact source confirmed in ${outcome.read.document} revision ${outcome.read.revision} (${outcome.digest}). Observed head: ${outcome.observedHead}. To read it, call markdown_read ${JSON.stringify(outcome.read)}.`;
	if (outcome.status === "not-confirmed")
		return `No matching source revision observed after the base through revision ${outcome.observedHead}. Save not confirmed.`;
	return outcome.reason === "limit"
		? "Save not confirmed: the proof reached its inspection limit."
		: "Save not confirmed: the store or an exact revision was unavailable or invalid.";
}
export function readText(outcome: ReadOutcome): { header: string; source?: string } {
	if (!outcome.ok) return { header: `Markdown read failed (${outcome.error.code}): ${outcome.error.message}` };
	if (outcome.op === "find") return { header: findText(outcome) };
	if (outcome.op === "proof") return { header: savedProofText(outcome) };
	if (outcome.op === "compare") return comparisonText(outcome);
	return { header: readHeader(outcome), source: outcome.status === "complete" ? outcome.text : outcome.fragment };
}
function content(outcome: ReadOutcome): { type: "text"; text: string }[] {
	const { header, source } = readText(outcome);
	return [{ type: "text", text: header }, ...(source === undefined ? [] : [{ type: "text" as const, text: source }])];
}

export function createReadTool(options: {
	store: MarkdownStore;
	/** Reports a stored document that this session read; see docs/conventions/work-references.md. */
	workReference?: (sessionId: string, document: { id: string; title: string }) => void;
}): ToolDefinition<typeof ReadParameters, ReadOutcome> {
	const presentation = toolDisplay().tools.find((tool) => tool.name === "markdown_read");
	return {
		...presentation,
		name: "markdown_read",
		label: "Markdown Read",
		description: DESCRIPTION,
		parameters: ReadParameters,
		outputSchema: DeclaredOutcome,
		async execute(_id, params, signal, _update, context) {
			const outcome = await readStored(options.store, params as ReadInput, signal);
			if (outcome.ok && outcome.op === "read")
				options.workReference?.(context.sessionManager.getSessionId(), {
					id: outcome.documentId,
					title: outcome.title,
				});
			return { content: content(outcome), details: outcome, structuredContent: outcome, isError: !outcome.ok };
		},
	};
}
export function createNativeReadTool(
	durable: typeof Durable,
	options: { store: MarkdownStore },
): Durable.ToolRegistration<typeof ReadParameters, Durable.JsonObject> {
	return durable.defineTool({
		name: "markdown_read",
		description: DESCRIPTION,
		parameters: ReadParameters,
		structuredOutputSchema: ReadOutcomeSchema,
		replay: "safe",
		// A source page can be all newlines; both limits also reserve room for the header.
		outputLimits: { maxBytes: READ_PAGE_BYTES * 2, maxLines: READ_PAGE_BYTES + 128 },
		async execute(params, _api, context) {
			const outcome = await readStored(options.store, params, context.abortSignal);
			return { output: content(outcome), structuredOutput: outcome, details: outcome, isError: !outcome.ok };
		},
	});
}
