# Memory

Memory retrieves and curates durable operator knowledge in plain Markdown. The
operator controls the corpus directory. There is no service, stored search
index, scheduled scan, model request or corpus Git operation.

## Configuration

With no path set, Memory uses `<agentDir>/memory`. Ordinary Pi uses its agent
directory; Durable uses the host's agent directory. An explicit `memory.dir`
or `PI_MEMORY_DIR` still selects that corpus in place; Memory does not search
for or move corpora. Use a trusted local filesystem. The environment value
takes precedence, even when invalid. An invalid selected path leaves Memory
unavailable instead of redirecting access to the default. A missing machine
document is normal and leaves the default usable. If the machine document is
invalid or unavailable, or its Memory section is invalid, Memory requires a
valid environment path override before it accesses a corpus.

`memory.proactive: false` turns off notices only. See
[extension configuration](../../docs/conventions/extension-config.md).

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_MEMORY_DIR` | path | &lt;agentDir&gt;/memory | next use | maxLength 1024; absolute input | Absolute directory of the Markdown memory corpus. |
| proactive | `PI_MEMORY_PROACTIVE` | boolean | true | next use | none | Automatic recall candidates, storage cues, and the unavailable-state line for admitted input. false turns off only these notices; memory tools, guidance, and pointer indexes stay available. |
<!-- harness:settings:end -->

The first valid write creates a missing root with mode `0700` and writes a
minimal `README.md` contract. An existing contract stays unchanged. Search,
reads, history and prompt projection never initialise or modify the corpus.
An uninitialised default is normal and produces no readiness notice: search
reports an empty corpus, and read and history report that no note exists yet.

## Tools

A slug identifies a note by its filename without `.md`. A digest is the SHA-256
hash of the exact source bytes. Search before creating a subject or when its
slug is unknown. Read all pages of a selected note, then check its lifecycle,
replacement links, freshness and source scope. Current instructions control;
notes grant no new authority.

### `memory_search`

Omit `query` to browse alphabetical cues. A blank query is invalid. Use a short
query or alternative formulations, such as `["editor choice", "editing preferences"]`.
Unquoted words match exact Unicode tokens ignoring case. Hyphens, underscores,
dots and slashes can join adjacent tokens. Double-quoted phrases match literal
source with flexible whitespace. There is no stemming, camelCase splitting,
fuzzy matching, synonym expansion or regex. Prefer other forms or a quoted
fragment after a miss. Use `includeRetired: true` to include retired subjects.

Each call examines a bounded window of the filename inventory. Ranks, counts
and diagnostics describe that window, not the whole corpus or confidence in a
claim. `nextCursor` binds the corpus, query, filter, filename inventory and
same-window source evidence. Repeat the query and filter with every cursor,
including after an empty page. Changing `limit` or `detail` is allowed. Read
all applicable windows before making a negative claim. A changed source or
inventory can force a restart; traversal is not a frozen corpus snapshot.

Queries search slugs, titles, tags, replacement links and body text. Only
literal phrases search arbitrary raw frontmatter. `detail: true` includes full
cues, freshness and per-formulation diagnostics. Search groups a superseded
match under its active successor only if both notes corroborate every link in
the same window. `replacedMatches` names the matched predecessors. Any passage
on the grouped row belongs to the current note, never the predecessor. A
passage is a lead, not a substitute for reading the note. Unavailable or
malformed sources retain their qualifications. Unknown is not absent.

`memory_search` declares a bounded structured result for Codemode in both
hosts. The model gets a compact text projection; the card keeps the full result.
Other tools provide bounded model text and card details, not structured script
results. A refusal is an error, not an empty success page.

### `memory_read`

Use `slug: "README"` for the corpus contract, or a note slug and its search
`digest` for a note. The response contains original text and continuation in
Unicode code points. If `nextOffset` is non-null, repeat the slug and digest
with that offset. For a historical read, repeat `revision` as well. A null
`nextOffset` or `hasMore: false` ends the read. If current bytes changed,
restart at offset zero without the old digest. Search if the slug disappeared.
The tool refuses a source larger than 64 KiB.

Lifecycle distinguishes active, superseded, retired and unknown metadata.
Historical pages describe the captured source only. `on-change` requires
reassessment when scope or evidence changes. `before-use` requires a current
check of the defining source; the check alone needs no write. An absent policy
is unclassified. Due dates do not expire notes. An unresolved concern qualifies
only the disputed claim. Verification records report a past whole-note
attestation, not a guarantee that the claim is true today.

On the first page of a current note, `staleReferences` names known superseded or
retired subjects mentioned by exact slug in the body. Read their successors
before applying those claims. A mention may describe the past. Coverage gaps
leave other references unknown; the note digest does not bind other notes.

### `memory_history`

List prior captures for a subject, newest capture time first. Repeat the slug
with `nextCursor` until null, even after an empty page. Changing the filename
inventory invalidates a cursor. Listing checks names and filesystem metadata,
not the historical bytes or their digests. Use an exact revision ID from the
list with `memory_read` to verify and read the captured source.

To correct a note from a capture, read both the exact revision and the current
note. Use `memory_edit` for targeted correction or `memory_write` for a whole
rewrite, with the **current** digest and a fresh whole-result attestation. No
automatic restore or reversal of lifecycle changes occurs.

### `memory_write`

Create a lowercase kebab-case subject, or rewrite a whole note with its current
`expectedDigest`. A create refuses an existing slug. An update refuses a stale
digest, malformed required lifecycle fields or inactive status. Use
`memory_edit` for targeted changes. Supply title, tags, summary, details,
sources, verification and `reviewPolicy`. A rewrite keeps the creation date
and existing `supersedes` links. A supplied `reviewAfter` sets a subject-specific
date; omitting it on a rewrite removes the previous deadline.

Supply `{slug, digest}` for each subject this note supersedes. The write
validates the links and checks for cycles before publication. Each published
replacement target retains its body, records the new subject as its successor
and becomes superseded. A retired target can be explicitly superseded. An
already superseded target only accepts a retry against the same destination.
Existing predecessor links do not reverse if their successor is later retired.

### `memory_edit`

Use the current `expectedDigest` and supply a new `title`, nonoverlapping
`{oldText, newText}` pairs, or both. An anchor must match exactly once in the
original body. Empty `newText` deletes the match. The edit refuses overlapping,
ambiguous, unchanged and frontmatter matches without a write. A mismatch can
quote exact safe source text for a retry; it never applies a folded match.

The frontmatter title must match the first level-one Markdown heading outside
fences. A title edit changes both together. Body edits must preserve that
heading and unrelated bytes. Edits update verification metadata without changing
the policy, deadline or prior digest-bound review. Use this tool rather than
ordinary file editing, which bypasses the writer's safety checks.

### `memory_review`

Use the current digest and name the sources. `confirmed` attests to the whole
note against sources inspected now, clears concerns and records the digest of
the reviewed bytes. `unresolved` requires a reason and preserves historical
verification. Omit `reviewPolicy` and `reviewAfter` to preserve them; pass null
to clear them. A failed source check is not confirmation. A review does not
renew a deadline automatically.

`confirmed` with `reactivate: true` restores a retired note only with new
applicable evidence and authority. An active note refuses reactivation. A
superseded note refuses review; follow its replacement.

### `memory_retire`

Withdraw an active note with its current digest, reason and sources. Age or a
concern alone does not justify retirement. Retirement preserves the note body,
prior verification and outgoing links. It stays readable by slug and in exact
history but no longer appears in the prompt index, recall or default search.
No predecessor is reactivated.

## System prompt index

`memory_index` lists active slugs as retrieval cues with frontmatter titles when
space permits. The index contains no note bodies. Each entry reflects the
observed file's lifecycle, not verification or a corpus-wide lifecycle check.
Git project or directory matches come first, then note update date and slug.
The section fits 12 KiB in UTF-8, including tags and coverage notices. It shortens
titles, switches to slugs and finally omits lower-priority cues under pressure.
Only actual gaps appear in the coverage line. The tools still reach sources
beyond the index.

Ordinary Pi refreshes on first use, session start and completed compaction.
Durable keeps a bounded conversation cache and refreshes after committed
compaction, eviction or host restart. Reuse keeps the same section bytes between
refreshes. Search always reads current disk sources. With proactive notices
on, an unavailable corpus produces a short state line instead of pointers.
That line does not block generation. An empty readable corpus retains the cue
and no pointers.

## Proactive notices

When proactive notices are on, input admission can trigger one lexical recall
candidate and, where the source permits it, a storage cue. Recall uses strong
overlap with active slug, title and summary cues, with bounded scans and input
extraction. The candidate must still match the selected source on reread. The
notice supplies a digest, lifecycle, freshness and incomplete-coverage
qualifiers. It never injects note prose or confers authority. The model decides
whether to read it. Raw input and note content do not enter notice audit
records.

The ordinary storage cue recognises short preference or future-use wording
outside fences and blockquotes. It requires an interactive or RPC capture that
matches admitted input without unresolved expansion or duplicate ambiguity.
Custom or ambiguous origins can trigger recall but not storage. These are
source labels, not proof of human authorship. A cue invites judgement, not an
automatic write. Later cues refer to earlier criteria still in view. Notices are
placed after the input they describe and retain their bytes while visible,
including across tool rounds. A successful read suppresses repeat recall of the
same digest within the retained deduplication state.

## Durable agents

The native contribution uses the same corpus, tools and card details as ordinary
Pi. It sends shared usage guidance as a prompt section. Search, read and history
are replay-safe; a repeated read observes current sources. Mutations are not
safe to replay after process loss. If interrupted, inspect the corpus before
retrying. The contribution uses [Pi Durable hooks and prompt sections](../../docs/conventions/durable-contributions.md),
not a shadow ordinary session.

Durable recalls admitted input but does not issue storage cues: the hook has no
raw pre-expansion input or verified author source. Task memos preserve notice
bytes on retries. The occurrence marker and its non-context notice audit entry
commit together. Bounded conversation state preserves recent notices across
runs; restart or eviction can allow a repeated notice. These records establish
delivery, not use or usefulness.

## Storage policy

Store durable, useful and sourced operator preferences, decisions and reasons,
authoritative environment facts and verified recurring lessons. Automatically
write high-confidence knowledge that is not already represented. Ask about
medium confidence only if its future value matters. Exclude task state,
handovers, TODOs, logs, repository facts, speculation, secrets and sensitive
personal data. `verified: true` is the caller's whole-result attestation against
an applicable operator statement or an authoritative source inspected now. False
clears verification. A source label or a date alone is not verification.

Recognisable credentials are refused and not echoed. The guard is narrow, not a
secret classifier; descriptive placeholders and ordinary configuration examples
are valid. Never submit real secrets, including in tool arguments. A correction
that removes recognisable forbidden prior content omits its capture and reports
only the file and reason. Other capture failures stop live publication.

## Revision history

Before an overwrite, the writer captures each safe prior source at
`.memory-history/<slug>/<revision>.md`. The revision ID contains its capture time,
unique suffix and source digest. Prior bytes keep their BOM and line endings in
a separate inode. A capture records a source, not a successful mutation; captures
can remain after cancellation or partial publication. Creation and out-of-band
edits produce no prior copy. No pruning or migration runs. This is not a disk-loss
backup, secure erasure or an operation log.

Forget or delete only upon explicit direction. Include live notes, dependent
references, retained captures and external copies only within the requested
scope. Corpus deletion does not remove independent transcripts or backups.

## Concurrency and failure

Mutation requires macOS and a filesystem with hard links and same-directory
atomic rename. The writer holds the persistent `.memory-write.lock` inode from
planning through cleanup. A competing writer refuses without removing the lock.
Never remove that path. The kernel releases the lock on process exit. See the
[file-exclusion convention](../../docs/conventions/file-exclusion.md).

The writer validates and stages all planned files, publishes required prior
copies, then publishes live files one at a time. Creation uses an exclusive
hard link; updates use rename after digest and lock identity checks. Cancelling
or losing the lock path stops later work, not completed publication. The receipt
identifies `written`, `notWritten`, `captured` and `historyOmitted` separately. A
successful receipt names changed files. A supersession or retirement reports
known active references that need attention, without changing those notes.
Read every affected source before retrying a partial publication; use the
current destination digest and remaining target digests. A crash can leave no
receipt. None of these operations is a corpus transaction or a power-loss
guarantee. External editors do not participate in exclusion and can race the
final identity check.

A crash between linking a new live file and removing its private staging name
can leave two names for one inode. If the writer refuses that live file, stop
writers and inspect both with `lstat`. Remove only the verified private staging
alias when the two regular files share a device and inode, they account for
both links, and the live bytes are correct. Never remove the live file or lock
to force an update. Leave unknown files untouched. Mutation rejects leaf symlinks,
special files and multiply linked notes; reads never follow leaf symlinks.

## Corpus format

Each subject is a Markdown file with `---` frontmatter, a matching `# Title`,
and `## Summary`, `## Details`, and `## Sources` sections. The header stores
`title`, `tags`, `status`, `created`, `updated`, `verified`, `verified_date`,
`supersedes` and `superseded_by`. Optional fields are `review_policy`,
`review_after`, `review_flag`, `last_review` and `retirement`. The corpus
contract is `README.md`; it has no note lifecycle. Use the mutation tools to
write the format. Guarded edits preserve unknown metadata and body bytes not
selected for change. Retrieval tolerates malformed metadata as unknown; it does
not normalise or fix files on read.

## Presentation and verification

Cards follow the [emission grammar](../../docs/conventions/emissions.md) and
[tool display contract](../../docs/conventions/tool-display.md). Expansion
shows source or capture identity, coverage and exact continuation. Mutation
cards distinguish live publication, prior captures and failure. Argument cards
omit content fields, reasons and sources; this does not remove them from
retained tool history.

Run `node --test --test-concurrency=2 extensions/memory/*.test.mts` for focused
checks and `node scripts/extension-load-check.mts extensions/memory/index.ts`
for extension discovery. Controlled ordinary and Durable tests exercise
provider-bound context and tool delivery without using a live model or corpus.
