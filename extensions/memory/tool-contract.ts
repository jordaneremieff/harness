import { arr, bool, int, obj, opt, str, type Schema, type Static } from "@earendil-works/pi-schema";
import { REVISION_PATTERN } from "./history.ts";
import type { Lifecycle } from "./note-identity.ts";
import { preflightRetrievalArguments } from "./retrieval.ts";
import type { memorySearchOutputSchema } from "./search-output.ts";
import { DIGEST, preflightMutationArguments, SLUG, WRITE_REVIEW_POLICY_HELP, type WriteReceipt } from "./store.ts";

/**
 * Tool schemas, model-facing text, and result framing shared by the ordinary
 * Pi factory and the durable contribution. Both entrypoints offer the same
 * seven memory tools against the same corpus; this module keeps their public
 * contract single-sourced.
 */

const StringEnum = <const T extends readonly string[]>(values: T): Schema<T[number]> => ({
	type: "string",
	enum: [...values],
});
const booleanLiteral = (value: true): Schema<true> => ({ type: "boolean", const: value });
const slug = () => str({ pattern: SLUG.source, minLength: 1, maxLength: 120 });
const digest = () => str({ pattern: DIGEST.source });
const reviewAfter = (): Schema<string | null> => ({ type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const reviewSources = () => str({ minLength: 1, maxLength: 1500 });
const reviewReason = () => str({ minLength: 1, maxLength: 600 });
const QUERY_DESCRIPTION =
	"Exact tokens or quoted literals; case-insensitive, no stemming or camelCase splitting. Up to 16 terms.";
const query = () => str({ maxLength: 200 });
const queryOrList: Schema<string | string[]> = {
	type: ["string", "array"],
	maxLength: 200,
	description: QUERY_DESCRIPTION,
	items: query(),
	minItems: 1,
	maxItems: 3,
};
const reviewPolicyOrNull: Schema<"on-change" | "before-use" | null> = {
	type: ["string", "null"],
	enum: ["on-change", "before-use", null],
};

export const memorySearchParameters = obj(
	{
		query: opt(queryOrList),
		includeRetired: opt(bool()),
		detail: opt(bool({ description: "Include full cues, freshness and search diagnostics." })),
		limit: opt(
			int({
				minimum: 1,
				maximum: 512,
				description: "Query: 1–25 (default 5). Browse: up to 512 cues within the byte limit.",
			}),
		),
		cursor: opt(
			str({
				minLength: 1,
				maxLength: 1024,
				description: "Returned nextCursor; repeat query and includeRetired.",
			}),
		),
	},
	{ open: true },
);

export const memoryReadParameters = obj(
	{
		slug: str({ minLength: 1, maxLength: 120, description: "Note slug, or README for the corpus contract." }),
		digest: opt(digest()),
		revision: opt(
			str({
				pattern: REVISION_PATTERN.source,
				maxLength: 121,
				description: "From memory_history. Omit for the current note.",
			}),
		),
		offset: opt(
			int({
				minimum: 0,
				maximum: 1000000000,
				description: "Returned nextOffset in code points; null ends the read.",
			}),
		),
	},
	{ open: true },
);

export const memoryHistoryParameters = obj(
	{
		slug: slug(),
		cursor: opt(str({ minLength: 1, maxLength: 1024 })),
		limit: opt(int({ minimum: 1, maximum: 100, description: "Revisions examined per page; default 25." })),
	},
	{ open: true },
);

export const memoryWriteParameters = obj(
	{
		slug: slug(),
		title: str({ minLength: 1, maxLength: 160 }),
		tags: arr(str({ minLength: 1, maxLength: 80 }), { maxItems: 16, uniqueItems: true }),
		summary: str({ minLength: 1, maxLength: 4000 }),
		details: str({ minLength: 1, maxLength: 24000 }),
		sources: str({
			minLength: 1,
			maxLength: 8000,
			description: "Sources, dates and scope of evidence.",
		}),
		verified: bool(),
		reviewPolicy: { ...StringEnum(["on-change", "before-use"]), description: WRITE_REVIEW_POLICY_HELP },
		reviewAfter: opt(reviewAfter()),
		expectedDigest: opt(digest()),
		supersedes: opt(arr(obj({ slug: slug(), digest: digest() }, { open: true }), { maxItems: 16 })),
	},
	{ open: true },
);

export const memoryEditParameters = obj(
	{
		slug: slug(),
		expectedDigest: digest(),
		verified: bool({ description: "Attest to the whole result; false clears verification." }),
		title: opt(str({ minLength: 1, maxLength: 160, description: "New single-line title; required without edits." })),
		edits: opt(
			arr(
				obj(
					{
						oldText: str({ minLength: 1, maxLength: 24000 }),
						newText: str({ maxLength: 24000, description: "Empty deletes the match." }),
					},
					{ open: true },
				),
				{ minItems: 1, maxItems: 32, description: "Exact replacements against the original body." },
			),
		),
	},
	{ open: true },
);

export const memoryReviewParameters = obj(
	{
		slug: slug(),
		expectedDigest: digest(),
		outcome: StringEnum(["confirmed", "unresolved"]),
		sources: reviewSources(),
		reason: opt(str({ minLength: 1, maxLength: 600, description: "Required for unresolved only." })),
		reviewPolicy: opt(reviewPolicyOrNull),
		reviewAfter: opt(reviewAfter()),
		reactivate: opt(booleanLiteral(true)),
	},
	{ open: true },
);

export const memoryRetireParameters = obj(
	{
		slug: slug(),
		expectedDigest: digest(),
		reason: reviewReason(),
		sources: reviewSources(),
	},
	{ open: true },
);

function withArgumentPreflight<S extends object>(parameters: S, check: (args: unknown) => void) {
	return {
		parameters,
		prepareArguments(args: unknown): Static<S> {
			check(args);
			return args as Static<S>;
		},
	};
}

// Pi validates types after preparation; check raw keys first so a typo in a required key gets a safe diagnostic.
export const memoryToolArguments = {
	search: withArgumentPreflight(memorySearchParameters, (args) => preflightRetrievalArguments("search", args)),
	read: withArgumentPreflight(memoryReadParameters, (args) => preflightRetrievalArguments("read", args)),
	history: withArgumentPreflight(memoryHistoryParameters, (args) => preflightRetrievalArguments("history", args)),
	write: withArgumentPreflight(memoryWriteParameters, (args) => preflightMutationArguments("write", args)),
	edit: withArgumentPreflight(memoryEditParameters, (args) => preflightMutationArguments("edit", args)),
	review: withArgumentPreflight(memoryReviewParameters, (args) => preflightMutationArguments("review", args)),
	retire: withArgumentPreflight(memoryRetireParameters, (args) => preflightMutationArguments("retire", args)),
};

export const MEMORY_TOOL_DESCRIPTIONS = {
	search:
		"Find durable operator knowledge. Omit query to browse. Read selected notes by slug and digest. Follow nextCursor even after empty pages. Rank and counts describe one window; rank is not confidence. Retired notes require includeRetired:true.",
	read: "Read exact note text, lifecycle and freshness. Use the search digest, then repeat the digest and revision on continuation. If current bytes changed, restart at offset 0 without the digest. Historical notes grant no current authority.",
	history:
		"List prior captures; follow nextCursor. Open a revision with memory_read. Captures do not prove publication.",
	write:
		"Create or replace a whole note. For replacement and supersession, supply current digests. Inspect written and notWritten before retrying partial publication.",
	edit: "Edit the title, exact nonoverlapping body passages, or both. Supply the current digest. verified:true clears a concern.",
	review:
		"Confirm the entire current note against sources inspected now, or record an unresolved concern without renewing verification. Omit policy and deadline to preserve; null clears. Reactivate with confirmed and reactivate:true.",
	retire:
		"Withdraw an active note without a successor. Age or an unresolved concern alone is insufficient. The note remains readable.",
} as const;

export const MEMORY_SEARCH_GUIDELINES: readonly string[] = [
	'Consult memory when a choice depends on past operator preferences, decisions, corrections, environment, providers, models or recurring lessons. Also consult it for standalone "memo". Skip general and repository-defined facts.',
	"Check lifecycle, replacements and freshness. Current instructions control; notes grant no new authority. Recheck on-change notes when evidence or scope changes. Check before-use sources even if verified today; no write is needed. Due is not expiry. A concern qualifies only the disputed claim.",
];

export const MEMORY_WRITE_GUIDELINES: readonly string[] = [
	"Automatically store concise, durable operator preferences, confirmed decisions with reasons, authoritative environment facts and verified recurring lessons if sourced, useful later and not already stored. Ask about medium confidence only if future value matters. Do not infer from silence or store low-confidence claims.",
	"Exclude task state, handovers, TODOs, logs, repository facts, secrets, sensitive personal data and speculation. Search before creation or with an unknown target. Read the corpus README before the first write, if present. Use memory_edit for targeted changes, not ordinary file edits. Set verified:true only after checking the whole result against an operator statement about their own facts or preferences, or an authoritative source inspected now. Justify reviewAfter in sources. Report Memory updated: <file>. Delete only on explicit request. Check dependants, retained history and external archives within the forget scope.",
];

export const MEMORY_REVIEW_GUIDELINES: readonly string[] = [
	"Record only durable reviews. A failed source check is not confirmation; name the unavailable source. Reactivation requires authority and new evidence; it does not undo supersession.",
];

/** Ordinary rules order: the registered tools in factory order. */
export const MEMORY_GUIDELINES: readonly string[] = [
	...MEMORY_SEARCH_GUIDELINES,
	...MEMORY_WRITE_GUIDELINES,
	...MEMORY_REVIEW_GUIDELINES,
];

type SearchPage = Static<typeof memorySearchOutputSchema>;

function searchCoverageText(page: SearchPage): string {
	const { coverage, scan, returned, pageSize, pageOffset, totalMatches } = page;
	const gaps: string[] = [];
	if (!scan.complete)
		gaps.push(`window covers candidates ${scan.windowStart + 1}–${scan.windowEnd} of ${coverage.totalCandidates}`);
	if (scan.windowStart > 0) gaps.push("earlier windows were not reread");
	if (scan.windowStart > 0 && !coverage.traversalComplete)
		gaps.push(`${coverage.traversedCandidates} of ${coverage.totalCandidates} candidates traversed`);
	if (scan.unavailableNotes) gaps.push(`unavailable notes: ${scan.unavailableNotes}`);
	if (scan.issueCount) {
		const omitted = scan.issueCount - (scan.issues?.length ?? 0);
		gaps.push(`scan issues: ${scan.issueCount}${omitted > 0 ? `, details omitted: ${omitted}` : ""}`);
	}
	if (returned < pageSize && pageOffset + returned < totalMatches)
		gaps.push(`result size bound limited this page to ${returned} of ${pageSize} requested rows`);
	return gaps.length ? `incomplete: ${gaps.join("; ")}; empty pages do not establish absence` : "complete";
}

function lifecycleProjection(lifecycle: Lifecycle) {
	const { supersededBy, ...fields } = lifecycle;
	return lifecycle.status === "active" && supersededBy === null ? fields : lifecycle;
}

function freshnessProjection(freshness: object) {
	return Object.fromEntries(
		Object.entries(freshness).filter(([key, value]) => {
			if (["reviewAfter", "concern", "lastReview", "retirement"].includes(key)) return value !== null;
			if (key === "problems" && Array.isArray(value)) return value.length > 0;
			return true;
		}),
	);
}

export function memorySearchText(details: Record<string, unknown>): string {
	const page = details as SearchPage;
	const {
		ok,
		kind,
		root,
		detail,
		pageSize,
		returned,
		scan,
		search,
		notes,
		corpusEmpty,
		excludedRetired,
		totalNotes,
		totalMatches,
		...fields
	} = page;
	const {
		complete,
		notesSearched,
		unavailableNotes,
		maxSourceBytes,
		excludedRetired: repeatedExcludedRetired,
		...diagnostics
	} = search ?? {};
	return JSON.stringify({
		...fields,
		coverage: searchCoverageText(page),
		...(totalNotes === notes.length ? {} : { totalNotes }),
		...(totalMatches === notes.length ? {} : { totalMatches }),
		...(corpusEmpty === false ? {} : { corpusEmpty }),
		...(excludedRetired ? { excludedRetired } : {}),
		...(scan.issues?.length ? { scan: { issues: scan.issues } } : {}),
		notes: notes.map(({ freshness, lifecycle, omittedReplacedMatches, missing, ...note }) => ({
			...note,
			lifecycle: lifecycleProjection(lifecycle),
			...(freshness == null ? {} : { freshness: freshnessProjection(freshness) }),
			...(omittedReplacedMatches ? { omittedReplacedMatches } : {}),
			...(missing?.length ? { missing } : {}),
		})),
		...(search === undefined ? {} : { search: diagnostics }),
	});
}

type ReferenceCoverage = { complete: boolean; entriesVisited: number; notesChecked: number };

function referenceCoverageText(coverage: ReferenceCoverage, count: number, displayed: number): string {
	const gaps: string[] = [];
	if (!coverage.complete)
		gaps.push(
			`reference check incomplete after ${coverage.entriesVisited} entries and ${coverage.notesChecked} notes; other references remain unknown`,
		);
	if (count > displayed) gaps.push(`${count - displayed} observed references omitted`);
	return gaps.length ? `incomplete: ${gaps.join("; ")}` : "complete";
}

export function memoryReadText(details: Record<string, unknown>): string {
	const {
		ok,
		kind,
		root,
		file,
		sourceBytes,
		maxSourceBytes,
		totalCodePoints,
		contentCodePoints,
		freshness,
		lifecycle,
		reviewGuidance,
		staleReferenceCoverage,
		...fields
	} = details;
	const facts = freshness as { policy: string } | null;
	const state = lifecycle as Lifecycle | null;
	const references = staleReferenceCoverage as (ReferenceCoverage & { count: number }) | undefined;
	const referenceCount = (fields.staleReferences as unknown[] | undefined)?.length ?? 0;
	return JSON.stringify({
		...fields,
		...(state === null ? {} : { lifecycle: lifecycleProjection(state) }),
		...(facts === null ? {} : { freshness: freshnessProjection(facts) }),
		...(facts?.policy === "before-use" ? {} : { reviewGuidance }),
		...(references ? { coverage: referenceCoverageText(references, references.count, referenceCount) } : {}),
	});
}

type HistoryCoverage = {
	totalRevisions: number;
	excludedEntries: number;
	unavailable: number;
	issues: unknown[];
};

export function memoryHistoryText(details: Record<string, unknown>): string {
	const { ok, kind, returned, coverage, revisions, ...fields } = details;
	const { totalRevisions, excludedEntries, unavailable, issues } = coverage as HistoryCoverage;
	const gaps: string[] = [];
	if (excludedEntries) gaps.push(`${excludedEntries} entries are not recognised revisions`);
	if (unavailable) gaps.push(`${unavailable} unavailable revisions`);
	if (unavailable > issues.length) gaps.push(`${unavailable - issues.length} issue details omitted`);
	const status = gaps.length ? `incomplete: ${gaps.join("; ")}; unavailable captures remain unknown` : "complete";
	return JSON.stringify({
		...fields,
		revisions,
		coverage: `${status}; note bodies and digests not checked`,
		...(totalRevisions !== (revisions as unknown[]).length ? { totalRevisions } : {}),
		...(issues.length ? { issues } : {}),
	});
}

/** Model-visible text shared by the ordinary mutation result and the durable tool content. */
export function memoryMutationText(details: WriteReceipt): string {
	const { ok, initialized, captured, notWritten, historyOmitted, affectedReferences, ...receipt } = details;
	const { coverage, count, notes, ...referenceFields } = affectedReferences ?? {};
	const references = coverage &&
		count !== undefined &&
		notes && {
			...referenceFields,
			...(notes.length ? { notes } : {}),
			...(count > notes.length ? { count } : {}),
			coverage: referenceCoverageText(coverage, count, notes.length),
		};
	const projection = {
		...receipt,
		...(initialized ? { initialized } : {}),
		...(captured.length ? { captured: captured.map(({ bytes, ...identity }) => identity) } : {}),
		...(historyOmitted.length ? { historyOmitted } : {}),
		...(notWritten.length ? { notWritten } : {}),
		...(references === undefined ? {} : { affectedReferences: references }),
	};
	return [
		...details.written.filter((file) => file !== "README.md").map((file) => `Memory updated: ${file}`),
		JSON.stringify(projection),
	].join("\n");
}

/** Ordinary Pi result envelope for one corpus mutation. */
export function memoryMutationResult(details: WriteReceipt) {
	return {
		content: [{ type: "text" as const, text: memoryMutationText(details) }],
		details,
	};
}
