# Memory

Registered tools retrieve and curate durable operator knowledge in plain Markdown.
Before each agent run, the extension adds a bounded pointer-only memory index to the
structured system prompt. It has no service, stored search index, background task,
slash command, model request, or corpus Git operation. Corpus I/O belongs to a
tool call, prompt-index refresh, or a newly admitted input with proactive notices
enabled. Configuration snapshots also read the machine document at factory setup
and on settings requests.

The ordinary extension publishes its registered tool renderers at factory time and
on display requests through the [tool display contract](../../docs/conventions/tool-display.md);
the payload contains no execution functions. The same records come from
`display.ts`, a presentation-only module that imports `presentation.ts` and
nothing operational: the Durable contribution advertises it as its display
descriptor (`{ version: 1, entry: "./display.ts", export: "toolDisplay" }`) so
the standalone Agent terminal can load the memory cards locally without the
ordinary runtime. Importing it registers no tools, emits no events, and opens no
store.

See [Presentation and verification](#presentation-and-verification) for what the
cards show.

## Configuration

Set `memory.dir` in `<agentDir>/harness.json` or set `PI_MEMORY_DIR`. Present
environment input overrides the document field. There is no inferred corpus
directory. Each tool invocation and prompt-index refresh reads current settings.
Ordinary Pi uses its public agent directory; Durable uses the host-supplied directory.
See [extension configuration](../../docs/conventions/extension-config.md).

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_MEMORY_DIR` | path | unset | next use | maxLength 1024; absolute input | Absolute directory of the external Markdown memory corpus. |
| proactive | `PI_MEMORY_PROACTIVE` | boolean | true | next use | none | Automatic recall candidates, storage cues, and the unavailable-state line for admitted input. false turns off only these notices; memory tools, guidance, and pointer indexes stay available. |
<!-- harness:settings:end -->

The path accepts at most 1024 UTF-16 code units and rejects empty, relative,
control/format-character, and unpaired-surrogate input. Invalid selected input
leaves the corpus unavailable, even when a valid file value exists beneath an
invalid environment override. The settings snapshot names the rejected source;
tools report `Memory unavailable: configure memory.dir or PI_MEMORY_DIR with an absolute corpus path`.
With proactive notices enabled, an unavailable corpus renders one stable state line in
`memory_index`, naming `memory.dir` and `PI_MEMORY_DIR`. An empty readable corpus
retains its empty index. The off switch restores omission for unavailable memory.
Neither state blocks the agent run.

The factory publishes redacted configured snapshots through the
[settings contract](../../docs/conventions/extension-config.md). Native setup replaces the ordinary
publisher on the same service-load bus using the host directory. Shutdown
removes the subscription. A fresh settings request observes current input; it
does not prove that an earlier tool call used those values.

Activation, search, history listing, and reads never initialize storage or capture revisions. The first valid write creates a missing
root and a minimal `README.md` contract. An existing contract remains unchanged.
The root is operator-controlled; do not point it at an untrusted shared directory.

## Use

The corpus is the directory of subject notes. A slug is a note filename without
`.md`; a digest is a SHA-256 hash of the exact source bytes. Search cues locate
notes but do not establish their truth.

| Tool | Use |
|---|---|
| `memory_search` | Find subject notes or browse discovery cues. |
| `memory_read` | Read a current note, corpus contract, or exact prior revision with lifecycle and freshness evidence. |
| `memory_history` | List prior source captures and make a read-only retention plan. |
| `memory_write` | Create a subject or intentionally rewrite a whole note. |
| `memory_edit` | Correct a title or replace exact body text against the current digest. |
| `memory_review` | Record whole-note confirmation or an unresolved concern. |
| `memory_retire` | Withdraw an active note without a successor. |

Read a known subject directly. If the subject is unknown, search for it:

```json
{"query":["editor choice","editing preferences"]}
```

Read each selected note with `memory_read`, its slug, and the returned digest.
Continue every source page before relying on the whole note. Check lifecycle,
replacement links, freshness, and unresolved concerns against current sources.
Current instructions control; stored notes grant no fresh authority.

Before the first write, read the corpus contract (`memory_read` with `slug: "README"`)
if it exists. Search before creating a note to avoid a duplicate. For a correction
to a subject you already read, use `memory_edit` with its current digest; no second
search is needed. Use `memory_write` only for creation or an intentional whole-note rewrite.

The [tool contracts](#tools) explain arguments and continuation.
[Storage policy](#storage-policy) defines what belongs in memory.
[Revision history](#revision-history) distinguishes captures from successful
mutation; [Concurrency and failure](#concurrency-and-failure) owns publication
and recovery. [System prompt index](#system-prompt-index) and
[Durable agents](#durable-agents) describe host integration.

## Tools

Use the declared argument names. For example, a write takes `reviewPolicy`;
`review_policy` is the field in the Markdown file, not a tool argument.
Ordinary and Durable tool preparation reject unknown keys before schema validation,
including keys inside a history plan, body edit or supersession target. A unique
near spelling names the accepted argument; the extension does not silently rename
it or quote its value. Direct calls make the same checks before corpus access.
Pi's later validation of types and required fields can include the submitted
arguments in its own errors. Do not supply sensitive values.

### `memory_search`

Omit `query` to browse compact alphabetical cues. Set `query` to a string or an
array of up to three alternative formulations. Prefer two or three short formulations
using the operator's likely vocabulary and synonyms, not pasted full questions.
Blank strings are refused; only an omitted query selects browse.
If a query exceeds its limits, shorten it to keywords. Query pages default to five
leads and accept `limit` from 1 through 25. Browse returns up to 512 cues per page,
subject to the 48 KiB output bound. Use a smaller `limit` to reduce the page.
Retired notes are excluded unless `includeRetired: true` is explicit. Active,
superseded, and unknown notes remain eligible, including due or unclassified notes.
No recency boost applies. Pass the returned `nextCursor` as `cursor`, with the same
query and `includeRetired` filter. One cursor drains
result pages in a source window, then advances to the next window. **Continue after
empty pages too.** There is no separate numeric result-page workflow. A cursor
binds the original normalized query, retired-note filter, corpus path, complete filename
inventory, and source evidence while paging within one window. A changed query, filter, inventory, or
same-window source refuses instead of silently skipping or duplicating results.
Changing `limit` or `detail` is permitted. Earlier windows are not reread, so a completed
cursor chain establishes traversal coverage, not a frozen whole-corpus snapshot.
Restart a query if its cursor came from a version that returned ungrouped matches.

Unquoted words match exact lowercase Unicode tokens. Common function words are
ignored. Hyphen, underscore, dot and slash compounds match adjacent tokens.
Unquoted terms match the body, subject slug, parsed title, tags and supersession
link values. Frontmatter keys, status, dates, verification flags, review settings
and review records do not supply these matches. Double-quoted phrases search
the literal source, including the header, or the slug. They ignore case and
permit flexible whitespace. No stemming, camelCase splitting, fuzzy matching,
automatic synonyms, regex or Unicode normalization applies. A formulation supports 200 characters and
16 distinct terms. After a miss, try alternate inflections (`setting` versus
`settings`), exact identifier forms (`accessToken`), or quoted fragments (`"Token"`).
A zero-match query returns this guidance alongside its coverage boundaries.

Each formulation uses lexical rarity, frequency saturation, field weights and
length normalization. Unfenced Markdown headings receive title weight; fenced
comments and examples remain body evidence. Alternative formulations order notes by
their best per-formulation rank first. Ties use reciprocal rank fusion,
`sum(1 / (60 + rank))`, then slug order. Before grouping, this puts each
alternative's first lexical match among the first three matches in its source
window. The score stays internal. Rank describes retrieval order, not truth,
confidence, freshness or a value to compare across calls.

A query can find a current decision through a term found only in a superseded
note. Search follows a link only if both notes confirm it: `superseded_by`
names the successor and the successor's parsed `supersedes` lists the
predecessor. The chain must reach an active note within 16 hops, all in the
same source window. Broken, cyclic, overlong or out-of-window chains leave
the original match visible. Browse does not group results.

The current note appears once at its earliest contributing match position.
`replacedMatches` lists the matched predecessors by slug and title, in lexical
rank order. It holds up to eight entries within 2 KiB. `omittedReplacedMatches`
counts the remaining matched predecessors. The expanded card shows this list.
A passage on the group row always belongs to the current note. An active
successor that did not match has its own digest and lifecycle, but no passage
or match diagnostics. Read it before applying the decision. `totalMatches`,
`returned`, `pageOffset`, row `rank` and continuation count displayed rows in
this window. `search.lexicalMatches` counts distinct hits before grouping;
`totalNotes` counts eligible sources. Other windows may cover other parts of
the same replacement chain.

Compact query results show ranked leads and any source passages. Set
`detail: true` for the per-formulation ranks, matched fields, missing terms, and
term frequencies. The caller supplies reformulations; the extension makes no model calls.

When title metadata is absent, browse cues use the first level 1–6 ATX heading
outside backtick or tilde fences, then the filename if no heading exists.
Cues preserve raw metadata values. Missing or malformed fields remain unknown;
`cueProblem` marks clipped, multiline, duplicate, empty, unclosed, invalid, or
ambiguous frontmatter. The complete bounded header must parse at its physical
closing delimiter. A malformed header supplies no unquoted subject terms or
result title. For such a note, unquoted search uses the slug and any body
after a known closing delimiter. With no closing delimiter, it treats no text
as confirmed body. Literal phrases can still match the raw source. Browse
can show qualified raw cues; the prompt index counts status as unknown. Unicode
line and paragraph separators do not create Markdown delimiter lines.
Each note includes parsed `lifecycle` evidence from the same source, including
status, a replacement pointer, and any lifecycle problem. Compact query hits keep
slug, title, digest, window-local rank, source match with offsets, and cue problems.
Browse cues keep tags and outgoing supersession links. Detailed results include
the raw cues, including status and replacement, where available.

Default `freshness` appears only for material facts: an unresolved `concern`, a
`due` deadline with `reviewAfter` and `evaluatedOn`, a `retirement` record, or
nonempty `problems`. The field is absent when none of these facts applies. Absence
is not a declaration of freshness. `detail: true` returns the complete existing
freshness record for browse and query calls and full query match diagnostics.
The page echoes `detail`, which defaults to false. Both forms use the same ranks
and report the limits of coverage. Use `memory_read` for full freshness and source
qualifications before relying on a selected note.

Prefer applicable active sources and inspect supersession pointers before applying
a claim. Active status does not establish truth. Digests identify exact source bytes.
Each matched note has at most one source passage. A body match takes priority over
a frontmatter-only match for both string and array queries. For fused results, the
best-ranked matching formulation selects the passage within that category.
Detailed per-formulation records retain rank and matched/missing terms without
repeating passages. Selected excerpts retain half-open Unicode code-point offsets in original source.
They are discovery evidence, not complete support. `sourceMatch` is null for a
slug-only hit or a parsed field value with no confirmed span in the original
text. It is absent on a promoted note that did not match. A later qualification
can lie outside the selected excerpt.

Each call inventories all root names before source work, sorts them, and refuses
above 16,384 entries plus one overflow lookahead. Hidden entries count toward that
capacity but do not become note candidates. Each source window examines at most
4,096 candidate notes and reads at most 32 MiB. Before a read, the scanner reserves
room for its maximum supported size, so the byte limit can stop a window early.
Browse reads at most 8 KiB per candidate. Query reads support complete sources up
to 64 KiB, with a one-byte oversize check included in the window byte budget.

On a compact query page `scan` reports filename inventory completeness, window
boundaries, issue count, unavailable notes and whether that window covers all
candidates. Browse and `detail: true` also report byte counts, inventory evidence,
issue details, and the retired notes observed and omitted. Every page returns
`includeRetired` and `excludedRetired`; omitted retired notes do not become unknown gaps.
`scan.complete` means that this
one window covers all candidates; it does not imply source availability.
`search.complete` also requires every candidate to be available. `totalNotes`,
`totalMatches`, ranks, term frequencies, and result offsets are **window-local**.
`coverage` separately reports how far the cursor chain traversed, explicitly without
a frozen snapshot guarantee. Inspect every window's gaps before a negative claim.
Unreadable, unsupported, or oversized notes remain unknown. Each serialized result
fits 48 KiB; record selection uses cumulative byte accounting, not repeated
serialization of progressively shorter full pages.

`memory_search` declares an explicit output schema and returns that same public
page as `structuredContent`. Native codemode scripts receive an object, not a JSON
string. Tool cards keep the full page in `details`. JSON for the model keeps the rows,
source evidence, and cursor, with a short `coverage` string and any issue details.
Complete scans report `"coverage":"complete"`; gaps say what was missed and what
remains unknown. The model text omits scanner bookkeeping and redundant counts.
No scanner buffers, ranking scores, store handles, or additional source fields
enter the structured result. Its serialized page keeps the same 48 KiB bound.
Browse notes omit `digest` and `rank`; query hits include them. Retained raw cues
remain strings, separate from parsed lifecycle and freshness facts. Unavailable sources,
unknown metadata, and nullable `corpusEmpty` retain their existing meaning.
Invalid requests, changed cursors, unavailable corpora, and cancellation still
fail the call; codemode receives a rejected promise, not an empty success page.

For example, a bounded script collects candidates without parsing nested text:

```javascript
const query = ["editor choice", "editing preference"];
const candidates = [];
const coverage = [];
let cursor;
for (let pageNumber = 0; pageNumber < 8; pageNumber++) {
  const page = await tools.memory_search({ query, limit: 5, ...(cursor ? { cursor } : {}) });
  candidates.push(...page.notes
    .filter(note => note.lifecycle.status === "active")
    .map(note => ({ slug: note.slug, digest: note.digest, freshnessFacts: note.freshness ?? null })));
  coverage.push({ scan: page.scan, coverage: page.coverage });
  cursor = page.nextCursor;
  if (cursor === null) break;
}
return { candidates, coverage, nextCursor: cursor };
```

The script preserves a remaining cursor if its own page limit stops traversal.
Window counts and ranks are not corpus-wide totals. Keep every page's coverage
gaps; selected candidates still require source reads and freshness checks.

### `memory_read`

Pass a `slug`, or `README` for the corpus contract. Pass the search result's `digest`
on the first read. A page returns at most 12,000 Unicode code points within the
48 KiB serialized result bound. Escaping overhead can shorten the page;
pass its returned non-null `nextOffset` and unchanged lowercase SHA-256 `digest`
to continue. The final page returns `nextOffset: null` and `hasMore: false`.
Stop at either final-page marker. An explicit read at the source's end offset
returns an empty final page with `nextOffset: null`.
Nonzero offsets require the digest; a refusal names the offset 0 read that
returns it. A changed source refuses instead of mixing
revisions. Read the same slug at offset 0 without a digest for the current note
and digest. This also restarts a stale continuation; follow the new page's
`nextOffset` and digest, not the previous page. For a changed `README`, restart its
read at offset 0 without the old digest for the current contract and digest.
Use search only if the slug no longer exists. Read scope, qualifications, source
dates and lifecycle before relying on a note. Sources above 64 KiB require bounded ordinary file reads; the tool refuses
them explicitly.

Every note page includes a `lifecycle` record from the same complete bounded header
interpretation used by retrieval. `status` is `active`, `superseded`, `retired`, or `unknown`;
`supersededBy` is a validated replacement subject slug or null. Unknown or unusable
metadata carries a `problem`. A valid plain status key and null replacement are
required for `active`. A known `superseded` status remains visible even when its
replacement is missing or invalid; that replacement stays null with a problem.
Malformed or ambiguous headers remain unknown. The record does not validate note
claims or repair metadata. Retired notes remain directly readable and require a null
replacement. Retirement never implies a successor. `README` pages have `lifecycle: null`
and `freshness: null` because the contract has no note lifecycle. Original source
content remains unchanged on every page.

On the first page of a current subject, `staleReferences` lists body mentions of
other subjects that are now superseded or retired. Each row gives the exact
`slug`, current `status` and `supersededBy` (the named replacement or null).
Read the replacement before applying a statement about that subject. A mention
is not proof that the statement is wrong: it may describe the past. The list
omits subjects in this note's own `supersedes` list and subjects whose verified
replacement chain leads here. An unconfirmed chain does not suppress a warning.

The scan checks whole, case-sensitive slugs or `.md` filenames in the complete
body, not only the returned page. It matches existing top-level filenames; it
does not resolve body text as paths, infer semantic links, or treat generated
frontmatter links as prose references. The advisory scan visits up to 4,096
directory entries. Mentions and intermediate replacement links share the limit
of 128 header prefixes (8 KiB each) and the 100 ms time budget. The same
16-hop, reciprocal-link check applies as in [search](#memory_search). Self-references, `README`, prior
revisions and continuation pages produce no such list. JSON for the model keeps the
source fragment, read identity, continuation, lifecycle, and warnings. Tool `details`
retain the full page, including counts of bytes and Unicode code points.

At most 25 stale subjects are returned. In `details`, `staleReferenceCoverage` appears when a
bound or an unavailable source leaves gaps, or the list omits matches. `count`
is the observed match count; `complete: false` means others remain unknown. The
model text summarises these gaps in `coverage`. A note digest binds the note bytes,
not the current status of other notes.

Every note page also returns `freshness`: the UTC `evaluatedOn` date, declared
`verified` and `verifiedDate`, `policy`, `reviewAfter`, `deadline`, `concern`,
`lastReview`, `retirement`, and `problems`. Unknown verification fields are null.
Deadline states are `due`, `not-due`, `unscheduled`, and `unknown`; no state labels
a note simply fresh. Malformed fields remain readable with a problem instead of
normalization. Historical pages interpret those old declarations, not the current note.

On the first page of a current active note, `details.reviewGuidance` appears for
`before-use`, a due review date, or an unresolved concern. This guidance directs
you to check the defining source and identifies when to correct or review a note.
The model text omits the `before-use` guidance already in the memory guidelines.
Other reads omit the guidance. The read never changes the note. Routine source
checks need no write, and unavailable sources do not confirm a claim.

- `on-change` applies to standing preferences, decisions, and explicitly version-scoped
  facts. Contrary evidence or changed scope requires review.
- `before-use` requires a current defining-source check when a decision depends on current
  environment or external behavior. Today's verification date does not bypass it.
  That check does not require a memory write. Use `memory_review` to record a whole-note
  confirmation or a durable concern, not to change a policy on its own.
- An absent policy is `unclassified`; an invalid policy is `unknown`. Neither means false.
- A subject-specific `review_after` requires a concrete reason. No universal interval or
  automatic renewal applies. A due date retains the note and does not revoke a decision.
- An unresolved concern qualifies only the disputed claim. Undisputed operator authority
  and fresh independent evidence still apply within their scope.
- Read times, search rank, capture times, and writer-touch dates do not renew verification.

### `memory_history`

Pass one lowercase subject `slug`. The tool lists prior writer captures, newest
capture time first, with revision ID, UTC capture time, SHA-256 source digest, and
byte size. `limit` examines 1–100 revision entries per page, default 25. Repeat the
slug with `nextCursor` until null, including empty pages with unavailable entries.
The subject inventory has the same 16,384-entry hard capacity and overflow lookahead.
New or removed entries invalidate the cursor. Listing reads names and file metadata,
not historical bodies; digest validation occurs during `memory_read`.
JSON for the model keeps the revision rows, any plan, the exact cursor, and a short
`coverage` string. Tool `details` retain the full coverage record.

Pass an exact `revision` from this list to `memory_read`. The read returns those
prior bytes, never the current note as a substitute. The revision ID remains visible
in model output and native cards. Later Unicode pages repeat the revision and its
digest. A digest mismatch refuses a corrupt or changed capture. Historical lifecycle
and verification fields describe that old source only, not the current subject.

For a correction:

1. Read the chosen revision and all relevant qualifications.
2. Read the current subject, its current digest, and replacement links.
3. Use `memory_edit` for a targeted correction, or `memory_write` for an intentional
   complete rewrite. Supply the **current** digest and explicit whole-result `verified`
   in either case. A rewrite also requires a `reviewPolicy` choice.
4. Reassess all resulting content. Old verification never renews automatically;
   `verified: false` clears its date. A superseded current subject still refuses.

There is no raw restore, merge engine, automatic lifecycle reversal, or graph rollback.

An optional `plan: { capturedBefore, keepNewest }` adds a read-only maintenance plan.
Both fields are required: the cutoff is an exact UTC timestamp with milliseconds,
and the retention floor is an integer from 0 through the inventory capacity. There
is no retention default. Repeat the complete plan with `nextCursor`; changed plans
or inventories refuse continuation.

Each available revision receives `selection: keep | candidate` and a reason:
`newest-retention-floor`, `at-or-after-cutoff`, or `before-cutoff-outside-floor`.
Selection uses capture time and deterministic revision-ID order, not inferred causality.
The `keepNewest` floor counts revision names, including unavailable entries. It does
not promise a recoverable floor. The result's `meaning` states these limits.
The `plan` result names its `metadata-page` scope and reports `availableBytes`,
`keepBytes`, `candidateBytes`, `kept`, `candidates`, and `unavailable`. These totals
cover only available records on that page; gaps remain unknown. `digestsVerified: false`
and `coverage.bodiesRead: false` make the source boundary explicit. The plan opens no
historical bodies, writes no plan state, and grants no deletion authority.

A plan does not bound retained disk use, reclaim bytes, or create a quota. After a
separate explicit instruction selects a backup destination and exact removal scope:

1. Stop other corpus writers and recheck the complete selected inventory.
2. Verify every selected source against its revision digest.
3. Archive the complete selected files with a manifest of subject, revision, digest,
   and byte length.
4. Read the archive independently and verify every selected byte digest.
5. Remove only approved captures. Preserve live notes and all unselected files.
6. Report successful and remaining removals separately. Preserve the verified archive
   after partial failure.

Use ordinary file tools for that authorized procedure. There is no archive format,
cleanup service, deletion tool, or automatic pruning. Full indefinite recovery and a
fixed total-byte ceiling are incompatible for arbitrary new data. An explicit forget
request separately accounts for live notes, retained captures, and external archives.

### `memory_write`

Required fields are `slug`, `title`, `tags`, `summary`, `details`, `sources`,
`verified`, and `reviewPolicy`. Supply the note in separate fields. The writer
formats the frontmatter, title heading, section headings, dates and lifecycle fields.
A lowercase kebab-case subject slug is stable across updates; `readme` is reserved.
Tags are bounded descriptive subject cues, not query filters. All content sections
must be nonblank. Titles and tags must be single-line, including no Unicode line
or paragraph separators. Sources contain the evidence and dates needed to assess
the claim.

Omit `expectedDigest` to create; an existing slug refuses. Supply the current source
digest to update; a missing or changed source refuses. Updates preserve `created`
and existing `supersedes` links. Retired and superseded notes refuse ordinary updates.
Read a superseded note's replacement; use explicit confirmed reactivation for a retired note.
Updates replace the complete note body, so use `memory_edit` for targeted changes.
Reserve `memory_write` updates for genuine whole-note rewrites and preserve useful
rationale and qualifications in the supplied fields. Stored `verified: true` means the caller attests to a current
operator statement or authoritative source; the extension does not verify facts.
`verified_date` becomes today's UTC date when true and null when false. Do not carry
true forward from prior metadata without a whole-result check now. A wording-only
change without a new authoritative check uses false.

Choose `on-change` for standing preferences, decisions, or explicitly scoped facts.
Choose `before-use` for facts about a changeable environment or external behaviour.
Choose the policy whenever you create or rewrite a note. Existing notes without
a policy remain readable as `unclassified`.

Optional `reviewAfter` sets a subject-specific UTC date or null. Explain any deadline
in the source evidence. A whole-note rewrite with no `reviewAfter` removes the old deadline.
It omits the old digest-bound `last_review`, which remains in prior history. A rewrite
with false preserves an unresolved concern; true clears it. Neither content edits
nor confirmation automatically move a deadline.

`supersedes` adds up to 16 `{slug, digest}` targets. The writer validates all target
sources before publication, then writes the destination and marks replaced notes
`status: superseded` with `superseded_by` in the same call. Existing target bodies
remain byte-for-byte unchanged, including introductory prose, fenced headings and
tails. A retired target accepts explicit supersession at its current supplied digest,
without confirmation or reactivation. The writer preserves its historical verification,
removes its current retirement metadata after prior capture, and marks it superseded.
Retry accepts an already-superseded target only when it names this same destination.
If B supersedes A and B is later retired, A remains superseded and points to B. No
predecessor revival or supersession reversal occurs. A bounded transitive check refuses supersession cycles, including cycles through
partial publications. It accepts at most 512 linked notes totaling 8 MiB. The byte
check follows each bounded source read, so refusal can inspect one additional
source of at most 64 KiB. Unavailable ancestors or exhausted bounds refuse the write
before publication.

Preserved lifecycle metadata must be valid and unambiguous: `created` and `updated`
are calendar dates; `supersedes` is a list of at most 16 unique subject slugs without
self-links. `active` and `retired` require `superseded_by: null`; `superseded` requires a different
subject slug. Scalar `supersedes`, duplicate links, and contradictory states refuse
rather than normalize. Mutation requires exact `---` delimiter lines. Tolerant
retrieval also accepts whitespace-padded delimiter lines, but does not repair them.
Ambiguous delimiter prefixes refuse mutation. A complete rewrite intentionally
replaces old title, tags, body, and verification fields; it does not require those
old authoring fields to match the newly supplied ones. No silent schema migration
occurs.

Search before creation or when the target is uncertain. The writer refuses identical
slugs, not semantic duplicates. An exact current read supplies the target and digest
for an update; the writer does not require another search.

Successful calls report `Memory updated: <file>` for each changed note. Errors name
`written` and `notWritten` files, whether initialization occurred, and the destination
digest when published. `notWritten` lists the unpublished files once the complete
publication plan is known; a planning refusal can leave that list empty with
`written: []` and an explicit error. These fields describe file publication, not a
corpus transaction. Separate `captured` records identify successfully published prior
copies, with revision, timestamp, digest, and size. `historyOmitted` names a source
and `credential-policy` reason without its content. Neither list counts as a live
note publication or proves that the requested mutation succeeded.

After a supersession or retirement reaches disk, `affectedReferences` names the
transitioned subjects (`slugs`) and up to 25 still-active `notes` whose bodies name
them. The replacement written in that call is not a dependant, nor is the
retired subject itself. `count` counts distinct affected notes observed, not occurrences. Review those
statements in the same pass; no dependant is changed automatically. The same
advice accompanies a partial publication, but only for transitions that succeeded.
A successful ordinary edit, update or create without a lifecycle transition does
not scan for other notes. An unavailable or incomplete advisory scan does not change
the publication outcome. This scan has the same directory and time limits as the
[first-page reference check](#memory_read) and attempts at most 512 source reads
of up to 64 KiB each. It checks for the named subject before it parses lifecycle
metadata. `coverage.complete: false` means the reported count is not exhaustive.

### `memory_edit`

Supply `slug`, `expectedDigest`, `verified`, and at least one change: a new `title`,
`edits`, or both. A title-only edit needs no `edits` array. For body changes, supply
between 1 and 32 `{oldText, newText}` replacements; each text is at most 24,000
UTF-16 code units. `oldText` must be nonempty; empty `newText` deletes the match.
Every `oldText` must match exactly once in the original body after frontmatter.
All matches use that original body, not earlier replacements in the same call.
Missing, ambiguous, overlapping, nested, and collectively unchanged edits refuse.
Adjacent disjoint matches are valid. No fuzzy matching, whitespace normalization,
or line-ending conversion occurs. Include the source's exact line endings.

A refusal for an `oldText` that occurs nowhere in the body says why, so the next
attempt can copy the right text. It names a match in the frontmatter, or one that
starts there and ends in the body. When the text matches once after whitespace runs
collapse and typographic quotes and dashes become their ASCII forms, the refusal
quotes the body's exact text, as a JSON string with its line number, to copy
unchanged. Otherwise it gives the number of leading or trailing characters that do
match, the line where the match stops, and short excerpts of the body and of
`oldText` at that point. An ambiguous `oldText` names the lines of its first two
matches. When a diagnostic would quote recognizable credential text, it omits the
text and retains the line location. The edit itself stays literal: the refusal never
applies a folded match.

**An existing matching `# Title` heading is required.** The first level-one ATX title
heading outside backtick or tilde fences must match the frontmatter `title`.
A new `title` (1–160 UTF-16 units, single-line and nonblank) changes both
locations together. The new H1 is `# <trimmed title>` with the original line
ending. Body replacements must not
change or hide that heading or introduce an earlier title. A missing or divergent
heading refuses; the editor never invents a title. Changes to introductory prose
preserve the original heading's identity despite offset shifts. Tags and other
user-authored frontmatter are not editable through this tool. The writer updates
`updated`, `verified`, and `verified_date` frontmatter lines. Verified edits also remove
`review_flag`; unverified edits preserve it. Policy, deadline, and digest-bound prior
review evidence remain unchanged. All other bytes survive, including comments, unknown
metadata, introductory prose, extra sections, and unchanged body text. `updated`, `verified`, and `verified_date` must already
exist as independent plain top-level keys. Missing generated keys and YAML aliases
that would alter other metadata refuse. Supersession applies the same preservation
check to its generated lifecycle fields.

`verified` describes the whole resulting note, not just the replacement. True sets
`verified_date` to today's UTC date; false clears it to null. A current digest is
mandatory. Missing, changed, inactive, malformed, or unsafe sources refuse. The
complete result must fit the 64 KiB source limit. Mutation tools refuse C0
controls other than tab, LF, and CR, plus DEL and unpaired surrogates. C1 controls
and Unicode format characters are accepted, including emoji joiners and soft
hyphens. Recognizable credentials refuse without echoing note text. A leading
source BOM is preserved. Both replacement text and the complete result pass the
credential guard. An unavailable corpus root returns an explicit memory error
without exposing its path or creating files.

Edits use the same queue, writer lock, prior capture, staging, sync, digest recheck,
atomic rename, cleanup, and receipt as writes. They do not initialize or replace `README.md`;
`initialized` remains false. Success reports `Memory updated: <file>`. Publication
and cleanup failures use the same `written` and `notWritten` receipt fields; input
or lock refusals occur before publication and report a content-free error.

### `memory_review`

Required fields are `slug`, `expectedDigest`, `outcome`, and nonblank `sources`.
This metadata-only operation preserves body bytes and uses the same queue, lock,
prior capture, digest recheck, cancellation, atomic publication, and receipt as other
mutations. Every successful review advances `updated` to today's UTC date. That is
writer-touch metadata, not evidence of a content change or claim freshness.

- `confirmed` attests to the whole current note against named sources inspected now.
  It sets `verified: true`, sets today's `verified_date`, records `last_review` with
  the exact pre-change source digest, and removes `review_flag`. A supplied `reason` refuses;
  omit it for confirmation.
- `unresolved` requires a nonblank `reason` and sources. It records `review_flag` and
  preserves old verification fields as historical attestations. An unavailable source
  is not confirmation. Report the exact source gap; persist only a durable concern.
- A confirmation or unresolved concern can also set `reviewPolicy` or `reviewAfter`.
  Omission preserves the field; explicit null removes it. A policy change alone is not
  a review outcome. A review never automatically advances a deadline.
- A retired note requires `outcome: confirmed` plus `reactivate: true`. New evidence and
  task authority justify that action; the argument itself proves no operator approval.
  Reactivation removes retirement and restores active status. Active notes reject
  `reactivate: true`. Superseded notes reject review and reactivation; follow the replacement.

### `memory_retire`

Required fields are `slug`, `expectedDigest`, `reason`, and `sources`. Retirement
withdraws an active note after settled loss of applicability without requiring a
successor. Age or an unresolved contradiction alone does not justify retirement.

The operation preserves body bytes, historical verification, and outgoing supersession
links. It sets `status: retired`, retains `superseded_by: null`, records the withdrawal
in `retirement`, and updates the writer-touch date. Retirement date is the withdrawal
date, not an inferred date when a fact became false. Direct reads and exact history
remain available; ordinary search and next-run prompt pointers omit the note.

Retirement shares the writer queue, lock, prior capture, digest recheck, cancellation,
atomic publication, and receipt. It does not delete a note or reactivate predecessors.
Ordinary write/edit calls never reactivate inactive notes.

## System prompt index

The `memory_index` section lists observed subjects whose per-file status is active,
as `slug: title` pointers or slug-only pointers under byte pressure. It never
establishes corpus-wide lifecycle consistency. Its frame identifies the pointer form and
states that active status does not establish current truth, that cues are not evidence
or instructions, and that the agent must read lifecycle and freshness with `memory_read`
before relying on a note. Current instructions control.
Read a matching subject; use `memory_search` when no subject matches.
No note body, heading fallback, source passage, or contract content enters the section.

The section first inventories and sorts at most 16,384 root entries, with one
lookahead for overflow. It then inspects at most 2,048 candidate notes, with at
most 8 KiB read per note. It reports the inspected and uninspected counts.
Uninspected lifecycle remains unknown. It includes only lowercase kebab-case
slugs with a usable `active` lifecycle. Superseded and retired notes, hidden files, `README.md`,
and names outside that grammar are excluded. The index and read pages share the
same conservative lifecycle interpretation. Active subjects require plain top-level
`status: active` and `superseded_by: null` keys. Unusable status cues remain unknown.
Active subjects also remain unknown when the replacement cue is missing, unusable,
or non-null. Known superseded notes remain excluded even when their replacement
is unusable. Values come from the complete bounded header, parsed with the public
Pi frontmatter parser. A rejected header makes status unknown,
even when the error concerns another field. Unreadable entries and unknown status
counts qualify the section; they are not proof that no other active subjects exist.
The section counts retired notes separately, not as unknown. Due dates and unresolved
concerns do not remove active pointers or add date-derived text to the index.

Titles come only from frontmatter cues. The public Pi frontmatter parser decodes
isolated scalar fields, including YAML and JSON quotes. The same isolated scalar
rules apply to a fresh parse and to a reused verified header. Within a valid header,
missing or unusable titles fall back to the slug. Controls and format characters
become spaces, whitespace collapses to one line, and angle brackets become non-markup
characters. Titles remain untrusted even after display sanitization.

The project name is the basename of the Git worktree root, or of the working
directory when no Git root is available. Active pointers that match the project
come first. A match shares a lowercase alphanumeric token of at least three
characters with the project in its slug, title or tags. A tag equal to the Git
root name also counts as a repository match. The corpus has no separate
repository field. Within each group, pointers sort by descending `updated` date
(`verified_date` if `updated` is missing or invalid), then by slug. Undated notes
come after dated notes in their group.

The complete section, including Pi's wrapper, fits **12 KiB of UTF-8**. Titles
first retain at most 160 Unicode code points; if the whole list
does not fit, all titles shorten to at most 64 code points. If that complete list
still does not fit, the section uses slugs only. If the complete slug list exceeds
the cap, the section retains the longest prefix in priority order and reports the
exact number of observed active notes omitted by the byte limit. The omission
clause appears only when notes are omitted. It always points to `memory_search`.
This preserves subject coverage before retaining title detail. Byte accounting
includes every slug, optional title, separator, newline, frame, coverage notice,
footer, and wrapper. Token cost varies by language and model. Every session and
worker pays for its section in model context, even when the text is unchanged.

A complete sorted filename inventory makes the metadata subset deterministic,
even when the metadata budget excludes later notes. Useful cues survive that
boundary; omission counts describe only observed active cues, not all active notes.
If the filename inventory itself exceeds its hard capacity, the section reports
that exact boundary without pointers or an invented subject count. Search reports
the same inventory refusal. Direct source reads remain available by known slug.

The first `before_agent_start` after session start, reload or completed compaction
renders a snapshot from disk. Later runs reuse the same section bytes, including
an absent or unavailable section. `memory_search` reads the current corpus, so
new notes remain available before the next index refresh. Each refresh validates
the root and contract, inventories the directory, opens regular files without
following links, and checks file evidence before and after bounded reads.
A bounded process cache reuses only the header parse products of
verified source text: metadata and its state, cue lines, unusable fields, lifecycle
status and isolated scalar pointer fields such as the title. It retains the bounded
header region and those parse products only; it stores no separate note body, scan,
cursor, descriptor or abort signal, and adds no timestamp, watcher, background task
or write side effect. On a miss the header region is copied into its own storage, so
a cache entry does not retain the complete read window behind a smaller header.

The cache keys each entry by canonical root, filename, truncation interpretation,
body offset and the exact raw header bytes. It holds at most 2,048 entries and 8 MiB
of accounted parse data, evicts least-recently-used entries, and does not retain an
entry whose accounted size exceeds 256 KiB. A parse product that cannot be accounted
for, for example a valid header whose aliases form a cycle, is returned to the caller
uncached and counted as skipped; such a note stays readable and cannot suppress the
corpus. A changed root or changed header cannot reuse another corpus's or note's
products. A successful owned publication invalidates that root and filename, including
an earlier success in a partly failed multi-write operation. Final ordinary and Durable
teardown clear the cache. Freshness and UTC-day calculations run outside the cache and
report copies of the small review records, so a caller cannot change cached parse
products. A refresh only changes the section if the rendered text changes. Dates
can affect pointer order but do not appear in the section.

If configuration, the root, the contract, or the scan is unavailable at refresh,
the section uses the unavailable-state line when proactive notices are enabled
and is omitted otherwise. Unavailable memory never blocks the run.

Pi clones base prompt options for each `before_agent_start`, compares the
resulting sections with the transcript, and records changed text or a `null` removal.
An unchanged section adds no transcript delta. The extension edits only
`event.systemPromptOptions.sections.memory_index`; it does not replace the whole
prompt. A different extension that forces an opaque system prompt owns that separate
projection. Controlled native-session tests verify ordinary provider delivery of
title and compact pointers, metadata-budget qualifications, byte stability between
runs, and refresh after reload or compaction.

## Proactive notices

`memory.proactive` defaults to `true`. Set it to `false`, or set
`PI_MEMORY_PROACTIVE=false`, to disable automatic recall, storage cues and the
unavailable-state line. Existing tools, guidance and pointer indexes stay available.
Environment booleans accept `true`, `false`, `1` and `0`; invalid selected input
uses `true` with a settings diagnostic, not a lower-priority file value.

Automatic recall scores exact lowercase Unicode words from subject slugs, titles
and the first 800 summary characters. It drops short words and a fixed stop list.
Cue words from titles and slugs carry more weight than summary-only words; rare
words carry more weight than common ones. The ordinary lexical rule sums the six
largest term weights, normalises for cue and summary length, and requires at least
two cue matches and a score of 18. Recall checks the leading match against the
actual passages: at least two eligible words from its slug must appear in one
paragraph, or one sentence must meet the whole lexical rule. A blank line
separates paragraphs; a wrapped line does not. If neither condition holds,
recall sends no notice instead of guessing another subject. With few eligible notes, even a full title can
score below that floor. With at most 25 eligible notes, a single-line input can match
a unique complete title with at least two substantive words. A short unquoted
question can contain the complete title if it has at least three substantive
title words, two distinguish it from the other notes' cues, and no more than eight
words surround it. Neither title rule lowers
the score floor for incidental word overlap. Both routes return at most one
active note. Scores are selection values, not confidence probabilities. There is
no fuzzy matching, synonym expansion or model-specific routing.

Input of at most 2,000 UTF-16 units is scored on all its words. Longer input, such
as a task brief, a pasted handover, a report or a log, is scored on extracted
words. Recall reads only its first 32,768 UTF-16 units and drops a word that this
bound cuts. It counts the words that also occur among the scored cue and summary
words of active notes and discards a word that occurs only once. It keeps the 48
remaining words with the highest count multiplied by the scorer's rarity weight;
an earlier first occurrence breaks ties. The same gates then apply. Scoring every
word of a long input lets its broad vocabulary pass the gates for unrelated notes,
and a single mention inside long text is not evidence of its subject. A subject
that appears only after the first 32,768 units takes no part. Extraction and
scoring work stay fixed for any input size. The adapters still compare and digest
complete input for admission and occurrence identity.

A notice points to the subject slug and exact source digest. It reports lifecycle
and review state, but does not inject the note's title, summary or concern text.
If the subject matters to the request, read the note and its qualifications
before use. Otherwise ignore it. The complete notice fits 2,048 UTF-8 bytes.

A separate phrase detector recognises preference and future-use language outside
Markdown fences and blockquotes in input of at most 2,000 UTF-16 units. Longer
input receives no storage cue; recall extraction does not extend this detector.
Its cue directs the agent to search with `memory_search`, then use `memory_edit`
or `memory_write` if the message states knowledge that should guide future
sessions. The cue tells the agent to skip
task-only material, quotes from others and already-stored facts. Only the first
visible storage cue for a corpus gives the full instructions. Later cues refer
to those instructions and identify their own input as the source. The hook never writes memory; the
agent decides whether the condition applies and performs the memory calls.
Task-local phrases such as “we can use a loop here” also match; the cue is not a
durable-fact classifier. It names a note only through the same strong recall gate.
Input-source labels do not establish human authorship or create authority.

Ordinary Pi captures raw input before expansion. Memory uses retained Pi entry
IDs to track admitted inputs and inserts each notice immediately after its
matching row in `context_with_system`. It leaves system messages and tool pairs
in place. It compares the request with Pi's compaction-aware session projection,
not with earlier requests. Unmatched added rows do not count as inputs. Distinct
rows keep their notices when they move. Memory pairs identical rows in order only
when the request and the retained projection contain the same number of copies.
The hook cannot distinguish a byte-for-byte replacement from the original row.

A hidden or rewritten input has no matching row. Memory omits its notice rather
than guess; a previously delivered notice returns if its exact row returns.
A storage cue regains its full instructions if no earlier one remains visible. This also applies to custom tasks that another hook rewrites before
Memory runs: Pi does not send source IDs with hook rows. If a later hook rewrites
a row in place, a notice already placed after that row remains there.

Recall uses admitted content: an exact match to a pending raw capture permits
recall regardless of that capture's source. It does not establish operator
provenance. Queued, ambiguous and unresolved captures receive qualified source
labels, never an inferred direct-input label. Once an input is admitted for recall,
its source class does not change which notes are eligible or how they score. A
custom task or peer report can therefore trigger an irrelevant notice. Custom
messages permit recall, not storage cues.

Storage cues require an interactive or RPC source plus an admission check. For
idle input, `before_agent_start` must supply the same text as the raw capture.
For queued input, exactly one pending capture must have that text. Any unresolved
slash-command, skill or template marker in the current run withholds storage
cues, whether it arrived before or after the capture. Those inputs become opaque
markers because their expansion can equal a capture's text. Ambiguity withholds
the storage cue, not content recall. Indistinguishable queued captures remain
ambiguity evidence until run end, including staggered steering and follow-up
admission. The adapter scores each newly admitted occurrence once, not once per
tool round. The hook does not infer authorship from an input-source label.

An idle capture without a confirmed start expires at the next input event.
Queued captures expire at run end, after Pi drains the queues. Distinct steering
and follow-up inputs queued together each retain their notice. The adapter keeps
at most 32 pending captures and opaque markers. Overflow withholds unproved
queued storage cues until run end while retained content remains eligible for
recall. An older timestamp still blocks correlation. If timestamps tie, a later
retained entry ID permits recall, but a queued capture still needs a strictly
newer timestamp for a storage cue. Public input/start events supply no shared
input ID for expanded command correlation; the adapter never interprets a
command's expansion as raw operator intent.

The ordinary adapter retains 128 recent notice keys. Keys bind corpus root, slug
and digest; storage keys also bind the input digest.
A successful own `memory_read` satisfies recall for that digest. Failed calls do
not. An unchanged represented note is not pushed again; a changed digest permits
new recall. Delivered notice bytes stay unchanged in later provider requests,
including tool rounds and later source-read failures. Non-cancellation failures
abstain from a new notice without removing earlier notice bytes. Cancellation
remains host-owned. Retained notices stop at 128 rather than evict visible
notices and change old prompt bytes. Session changes, tree changes and compaction
clear transient state. Process restart permits a repeated bounded notice.

Proactive discovery inventories at most 16,384 directory entries and examines at
most 512 candidates, with at most 8 KiB per prefix and 4 MiB total prefix reads.
It opens regular files without following leaf symlinks and reuses parsed headers
only for matching header bytes. It does not make explicit search's before-and-after
pathname checks on every candidate. The prefix needs a complete, readable header
and a `## Summary` heading. If the Summary continues beyond the prefix, discovery
uses completed prose through a paragraph or sentence boundary within it. It does
not invent the end of a sentence or expose a broken block as a Summary.
It rereads only the selected full note, up to
64 KiB, to confirm its discovery cues, bind the digest and obtain current review
state. If those cues changed or the note is no longer active, no notice is sent.
Notices label partial coverage; omitted sources remain unknown. An unknown
lifecycle makes coverage partial; known retired and superseded notes are deliberate
exclusions that do not make coverage partial. No background scan or stored index runs.

Ordinary delivery appends a non-context `memory_notice` session entry. Durable
appends a non-context `memory.notice` entry. Both record slug, digest, kind and
input digest, never raw input. These records describe delivery, not agent use or
usefulness. Notice hooks never mutate corpus files.

## Durable agents

Agent sessions on Pi Durable receive the memory corpus through the native
contribution in `durable.ts`. The ordinary factory in `index.ts` emits it on the
`durable:contribution` channel with the entrypoint path as its source. The
[agent extension](../agent/README.md) owns contribution discovery and host
installation. Corpus files and revision history stay external. Bounded notice
payloads enter generation-task memos for stable request retries. The recall
watermark advances only after the memo is available. The audit entry and its
occurrence marker commit together, so the same generation task cannot append
the same notice twice if it retries before the memo persists.

The contribution offers the same tools as the ordinary form, with the same
names, parameter schemas, descriptions, and execution against the configured corpus.
`memory_search`, `memory_read`, and `memory_history` are replay-safe: a rerun
after process loss rescans current sources and repeats no external effect.
`memory_write`, `memory_edit`, `memory_review`, and `memory_retire` are unsafe:
corpus publication has no durable operation identity, so a rerun can refuse
after a partial publication or capture history again. An interruption produces
an interrupted result; inspect the corpus with the read tools before retrying.
The ordinary same-process file mutation queue serializes corpus writes in both
forms.

Two prompt sections carry the ordinary model-facing surface. `memory` holds the
usage guidelines that the ordinary tools declare as `promptGuidelines`.
`memory_index` renders the same bounded pointer index as the ordinary
`before_agent_start` hook. Each host retains snapshots for at most 64 conversations.
Each read moves its conversation to the most recently used position. When the
host exceeds the limit, it discards the least recently used snapshot. The next
request for that conversation builds a fresh snapshot, as does the first render
after a host restart or a committed compaction marker. Otherwise, renders reuse
the snapshot across tool rounds and runs. Native results use `output` for
the same compact text as the ordinary tools and `details` for the full result.
Successful mutations keep the `Memory updated` notice and a compact JSON receipt.
The full receipt stays in `details`. Errors and refusal reasons are unchanged.
`memory_search` declares `structuredOutputSchema`
and returns its bounded page as `structuredOutput` for nested callers. Other
memory tools have no structured schema; nested callers receive their bounded text.
The ordinary form retains `content`, `outputSchema`, and `structuredContent`.

`durable.test.mts` runs the contribution in a real Harness over `MemoryStorage`
with the pi-ai faux provider. It drives a model-issued call for each tool,
checks the corpus effect of each mutation, checks the two prompt sections, and
checks the replay policy recorded in the durable tool intent. Public native
codemode tests also check structured pages, schema-less text, rejected read and
blocked mutation errors, data-bearing schema errors, distinct nested tool tasks,
and guidance through the following model request. All stores are isolated fixtures.

`GenerationHooks.beforeRequest` inserts recall notices only in provider requests.
The first request considers only its newest user input. An ordered user-prefix
key identifies each occurrence, including identical queued inputs with the same
timestamp. The conversation watermark uses that key, not message value alone.
A changed or missing user prefix resets recall to the newest input. This is a
request-context identity, not a public admission ID or proof of authorship.

Generation tasks change between tool rounds. Retained conversation state preserves
unchanged notice bytes while their input remains in context, including later
source-read failures. Task memos freeze the payload for retries. Non-cancellation
failures during new-notice preparation retain earlier notices.

Conversations without notices retain only a watermark in an independent,
least-recently-used cache of at most 1,024 entries. Eviction from that cache loses
no visible notice bytes. Conversation churn does not evict a conversation's
notices while the host notice budget holds. Each conversation retains at most
128 notices, and the host retains at most 2 MiB of serialized notice records,
including their text and metadata. Requests refresh retention order.

Only pressure beyond that byte budget evicts the least recently used
conversation that holds notices. This extreme case behaves like a host restart
for that conversation: its newest input permits at most one repeated bounded
notice, and earlier notices can drop from its next fresh request. Task memo
recovery can preserve its current retry payload but does not establish
session-wide exactly-once delivery.

Durable storage cues remain withheld. The public hook exposes admitted model
messages, not raw pre-expansion input or operator-source provenance. Thus a short
expanded template body is indistinguishable from a fresh operator statement.
Recall retains the unknown-source label and never infers authority. Skill-tagged
bodies abstain. This boundary does not affect tools or the unavailable-state line.

## Technical examples and credential refusals

Ordinary configuration examples are valid note content: `api_key=api_key`,
`password=process.env.PASSWORD`, JSON parameter names, descriptive placeholders,
and prose such as `secret: configuration value`. Their punctuation, quoting, or
placement in a code fence does not turn them into credentials.

The guard refuses private-key markers and the selected recognizable token-prefix
formats implemented in `checkCredentials`. It does not classify generic assignments,
measure entropy, or exempt code fences. Never supply real secrets: an unrecognized
password or token remains forbidden knowledge even if the narrow guard accepts it.

Validation checks authored fields, subject and supersession slugs, replacement
text, and every complete note planned for publication. This includes inherited
links and retained supersession bodies. An error names only the input location or
resulting-note category and pattern family, never the matched text. Replace a
credential value with a descriptive placeholder. `oldText` is not independently
rejected, so a targeted edit can remove an existing credential; the complete
result must pass. Insertion or deletion that assembles a recognizable token refuses.
An anchor mismatch also checks the text it would quote before it clips an excerpt.
If that text matches the credential guard, the refusal gives a line location, not
the text. The same narrow guard applies to prior bytes. If an authorized correction removes
forbidden prior material, the mutation skips that capture, reports a content-free
`historyOmitted` entry, and preserves the correction. This policy omission differs
from an ordinary archive I/O failure, which stops live publication.

<a id="prospective-prior-copies"></a>

## Revision history

Every later authorized writer overwrite automatically captures safe prior bytes.
There is no opt-in switch. Creation has no prior source. Reads and activation write
zero corpus bytes; there is no backfill, import, migration, Git initialization, or
capture of ordinary external edits. Current root Markdown files remain authoritative.

Captures live at `.memory-history/<slug>/<revision>.md`. A revision contains a UTC
wall-clock timestamp with milliseconds, a unique random suffix, and the prior source
digest. Exact Markdown bytes, including BOM and line endings, are preserved in a
separate inode. The live note inode is never hard-linked into history. Capture time
is independent of frontmatter dates and filesystem mtime; clock skew or rollback
means list order does not prove causality or successful mutation order. Same-time
captures remain distinct.

All planned note results validate and stage first. Every required safe prior copy
then stages, syncs, and publishes exclusively inside the current writer lock, before
**any** live publication. Archive directory entries are synced too. A history write,
flush, close, or publication failure stops all live publication. Previously published
captures remain valid after cancellation, later failure, or an unsuccessful mutation.
They are source captures, not a complete operation log. Failed attempts consume history
space too. The normal receipt keeps captures separate from live `written`/`notWritten`.

No automatic pruning runs. Retained byte growth equals the saved prior bytes plus
filesystem overhead, including captures from failed attempts. This is not a disk-loss
backup, remote synchronization, secure purge, automatic deletion recovery, or a promise
of power-loss durability. A deleted current source has no guaranteed final capture.

## Concurrency and failure

Storage requires hard-link support and atomic same-directory rename on the corpus
filesystem. Unsupported filesystems fail explicitly; no fallback weakens the lock.

Memory mutations use a macOS kernel file lock on the persistent `.memory-write.lock`
inode. One nonblocking acquisition either owns the lock or refuses contention before
note publication. The writer retains the descriptor through planning, prior capture,
publication and cleanup, then closes it. The kernel releases exclusion when its
process exits, including after a crash. The extension neither unlinks the lock path
nor treats its contents, age or a process identifier as liveness evidence. Unsupported
platforms refuse mutations with `Memory mutations require macOS.`; retrieval remains
available.

A safe lock inode can have hard-link aliases, including a candidate left by an
interrupted writer. Every alias shares the same kernel exclusion and stays unchanged.
The lock must be a regular file owned by the writer's user, with at least one link,
no group or other permission bits, and a size of at most 4,096 bytes. Acquisition
requires read/write access, not an exact mode of `0600`. The lock path must still
name the held inode. If only permissions are wrong, stop writers before the owner
sets mode `0600` on that same inode. A mode change does not repair a different owner,
file type, or size. The extension performs no automatic permission repair.
Operating-system refusals retain their error code. A busy refusal requests a later
retry; it never requests lock removal.

A crash can leave private `.memory-*.tmp` files and the persistent lock inode. The
lock's presence does not require removal before another supported writer acquires
it. The extension does not delete crash residue automatically. Note receipts and
source inspection still govern repair after interrupted or partial publication.
Search ignores these hidden artifacts.

A new file becomes visible through an exclusive hard link. The writer records the
publication and removes its private staging name before it publishes the next file.
Process loss between the link and unlink can still leave a live `README.md` or note
with two names. If a later mutation refuses that multiply linked file:

1. Stop corpus writers. Inspect the named live file and its private `.memory-<UUID>.tmp`
   candidate in the same directory. Use `lstat` on both names; both must be regular
   files with the same device and inode. A matching name or digest alone is not proof.
2. If the two names account for both links and the live file holds the expected bytes,
   remove **only the verified private alias**. Never remove the live file, the lock,
   or another hard link to force an update. If the evidence does not match, stop.
3. Read the current destination and each supersession target before retrying. A live
   destination requires its current `expectedDigest`, not another create.

Kernel exclusion coordinates Memory writers that use this protocol. A writer that
does not use the protocol is not excluded. The writer never removes the persistent
lock file. See the [file-exclusion convention](../../docs/conventions/file-exclusion.md).

Before each live rename or creation link and each prior-capture publication, the
writer checks that the lock path still names its held inode. A missing or changed
path stops that mutation without lock removal, recreation or retry. Published files
and captures remain; `written` and `notWritten` identify the completed prefix and
remaining files. The pathname check and publication are separate system calls, so
an external unlink between them still defeats exclusion. Never remove a live or
persistent lock file.

Contention reports `Memory writer is busy. Retry later. This writer never removes the lock file. Do not remove it.`
Identity loss reports `Memory lock path changed during the write. Publication stopped. This writer never removes the lock file. Do not remove it.`

Argument refusals identify unknown keys, with the accepted spelling when a key
resembles a declared field. Read refusals identify rejected subject slugs. The writer's
recognised credential formats are redacted before error clipping, including in
rejected keys and subjects. Missing note refusals include the note filename and
the search recovery step.

Write errors distinguish zero live publications, partial live publication, and
completed live publication with cleanup failure. All mutation entrypoints use the
zero-publication receipt for preflight validation refusals, before corpus access. The receipt retains exact
`written` and `notWritten` files. Zero live publications does not imply zero
history captures; inspect `captured` separately.

Each file is staged and synced before atomic publication. Creation uses an exclusive
hard link; updates use rename after a digest recheck. All live files are prepared and
all safe required prior copies are published before live publication starts. A failed later replacement does not undo earlier publications.
Read every reported file before repair; retry an update with the current destination
digest and remaining targets' current digests. Existing supersession links survive
that retry. Do not blindly repeat a create after partial success.

Every supplied supersession target requires its current digest, including a target
already superseded by this destination. A digest refusal names the changed subject
and the argument to update: `expectedDigest` for the destination, or
`supersedes[index].digest` for a target. Read that named subject before retry.
A destination rewrite that omits `supersedes` retains its existing supersession
links; it does not rewrite those targets. Publication-phase refusals keep the same
source and argument identification and retain the existing partial-publication
receipt.

Cancellation is checked before work and between bounded operations. A started
synchronous filesystem operation finishes; cancellation does not undo a publication.
The writer removes only its private temporary files and closes its lock descriptor
on success and failure. Cleanup
failure is explicit, including when all note publications succeeded. Staging errors
preserve the initial filesystem error code, report close and cleanup failures
separately, and name any retained private temporary file without exposing corpus
paths or note content. Process loss cannot return a receipt: inspect source files
and links before recovery. File sync and rename do not establish whole-corpus
atomicity or power-loss durability.

Writers that use this extension share the lock. Ordinary editors do not. Digest
rechecks detect edits before publication, but no filesystem compare-and-swap prevents
an uncooperative editor from racing the final check and rename. Stop other corpus
writers for manual repairs. Leaf symlinks, special files, and multiply linked note
inodes are refused for mutation. Search and read refuse leaf symlinks and special
files, but permit regular hard-linked notes because these operations do not mutate
the inode or its aliases.

## Storage policy

Consult memory before a choice depends on prior operator preferences, decisions,
corrections, environment, providers, models, or recurring lessons, even when memory
is not mentioned. The standalone term `memo` triggers this capability too.

Store knowledge useful across unrelated future sessions: durable preferences and
standing rules, confirmed decisions with rationale, authoritative environment facts,
and verified recurring lessons. High confidence permits automatic writes when the
information is durable, sourced, concise, future-useful and not already represented.
Ask about medium-confidence information only when its future value is material.
Do not store low-confidence inferences. Silence and repetition do not confirm a claim.

Exclude task state, handovers, TODOs, logs, repository-defined facts, secrets,
sensitive personal data and speculation. Recognizable private-key and credential
patterns are refused without echoing the matched content. This is a narrow guard,
not a secret classifier. Never supply secrets: Pi already retains tool arguments
before the writer validates them. Cards withhold write/edit body fields and review/retirement reasons and sources in both
collapsed and expanded views, not native history.

Use `memory_edit` for targeted note changes rather than the ordinary `edit` tool,
which bypasses the writer's lock, lifecycle validation, dates, and credential guard.
Use `memory_write` for creation or a genuine whole-note rewrite. Reassess verification
for the complete result after either operation; do not retain a stale attestation.

Current operator instructions control; no note grants fresh authority. A stored
verification flag does not establish current external behavior. Cite the note when
its supported content determines an answer; report the exact gap when it does not.

Delete only after an explicit request to forget or remove a note. Identify the file,
inspect active dependent notes and supersession links, then use ordinary file tools.
Account for `.memory-history/<slug>/` under the same explicit forget scope: deleting
only the current Markdown note leaves retained prior knowledge. Include external
archives within the requested forget scope too. Resolve any ambiguous
deletion scope before a destructive act. History cleanup is not secure erasure and
does not erase native tool transcripts or independent backups. No automatic pruning,
deletion schema, or dependent-note rewrite is added.

## Corpus format

One Markdown file per subject, with this generated shape:

```markdown
---
title: "Subject title"
tags: ["subject"]
status: "active"
created: "2026-01-01"
updated: "2026-01-01"
verified: true
verified_date: "2026-01-01"
supersedes: []
superseded_by: null
---

# Subject title

## Summary

Durable knowledge.

## Details

Rationale, constraints and qualifications.

## Sources

- Operator statement, 2026-01-01.
```

Optional lifecycle fields use independent plain single-line values:

```yaml
review_policy: "on-change"
review_after: null
review_flag: {"date":"2026-01-02","reason":"A claim has conflicting sources.","sources":"Current source comparison."}
last_review: {"date":"2026-01-01","digest":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","sources":"Whole source inspected."}
retirement: {"date":"2026-01-03","reason":"The operator withdrew the preference.","sources":"Operator instruction."}
```

These are separate field examples, not a generated default header. `retirement` applies
to retired notes. Existing notes need no rewrite, automatic classification, or migration.
Reason strings accept at most 600 characters; lifecycle source strings accept at most
1,500 characters. Added lifecycle metadata shares a 4 KiB serialized bound. Generated
and changed headers fit the 8 KiB metadata window; complete notes fit 64 KiB.

Metadata-only mutations replace an existing owned line in place, remove the complete
line when clearing a field, or insert a missing optional key immediately before the
closing delimiter with that delimiter's line ending. Core generated keys remain
required. Duplicate owned keys, aliases, multiline owned values, and ambiguous insertion
boundaries refuse. The writer reparses the complete header and checks exactly the
intended change before capture or publication. Unknown metadata, BOM, delimiters,
line endings, and body bytes otherwise remain unchanged.

## Presentation and verification

Memory cards follow the [emission grammar](../../docs/conventions/emissions.md).

Search and browse counts apply to the current source window. A scan can reach
the end of the filename list without reading every note. The card flags that
gap in both views. Expansion shows the continuation call, cues, digests, scan
issues and match evidence.

A read previews the returned text. Expansion shows its range in Unicode code
points (end excluded), digest, continuation and any advisories. Historical
reads identify the exact capture rather than attributing it to the current note.
History counts describe the available metadata, not verified note bodies. The
card distinguishes unavailable revisions from the end of the inventory and
shows the selections and totals for a retention plan.

A mutation reports whether it published no files, some files or all files,
including when publication succeeded but cleanup failed. A prior capture or a
capture omitted under the credential policy does not prove publication. Both
call views omit write and edit payloads, review and retirement reasons, and
source evidence supplied as an argument. If a diagnostic quotes this material,
only the expanded result shows it.

Ordinary and Durable results carry the structured failure receipt when one
exists. The adapters preserve the diagnostic and error status that the model receives.

Run focused tests with `node --test --test-concurrency=1 extensions/memory/*.test.mts`.
`proactive.test.mts` checks scorer gates, long-input extraction and its scan
bound, storage cue boundaries, lifecycle, source bounds, deduplication,
availability and settings. The controlled ordinary provider checks admission
order, steering and follow-up in the same run, stable notice bytes, intact system
and tool rows, delivery records, a long brief and the off switch. The Durable
MemoryStorage regression checks notice bytes across provider retries, tool rounds
and tasks, unknown provenance and non-context records. `proactive-adapter.test.mts`
covers context edits, same-timestamp duplicates, compaction, tool pairing,
input admission and source-read fault recovery. `proactive-provenance.test.mts`
checks staggered duplicate admission, opaque markers, source labels, capture
expiry and overflow. `proactive-durable.test.mts` covers
identical queued occurrences, notice preservation across completed conversations,
a long task brief, and Durable source-read fault recovery. `durable-state.test.mts` checks
watermark-only eviction, the host byte budget and retention order.
Run the native loader with `node scripts/extension-load-check.mts extensions/memory/index.ts`.
The native lifecycle regression loads the extension in an isolated ordinary Pi
session and drives its registered tools with a controlled provider. It checks
technical-note creation, empty-window cursor continuation, Unicode current and
historical paging, edit, current-digest correction, digest refusal, credential refusal,
unresolved review, whole-note confirmation, retirement, explicit reactivation,
retired-target supersession, history plans, and the next prompt's qualified pointers. This establishes the
host/tool contract, not live-model judgment or general retrieval quality.
The same native regression uses Pi's public codemode factory to verify object
results, declared fields, candidate filtering, digest and freshness access, thrown
refusals, and continuation through an empty source window. Retrieval regressions
validate cue, lexical, fused, partial, malformed-metadata, and byte-limited pages
against the declared output schema. Adapter tests check that text, details, and
structured data contain the same public page.
Repository gates cover type compatibility, lint, slice boundaries and the complete suite.
