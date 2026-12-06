# stash: session continuity

The ordinary extension publishes its registered tool renderers at factory load and
on versioned requests through the [tool display contract](../../docs/conventions/tool-display.md).
The payload contains only tool names and renderer fields, never execution functions.

`display.ts` is the pure presentation module for those records: it imports only `presentation.ts` and public Pi types, and importing it registers nothing, emits nothing, and opens no store. The ordinary publication in `tool-display.ts` is derived from its `toolDisplay()` export, and the Durable contribution carries `display: { version: 1, entry: "./display.ts", export: "toolDisplay" }` so the standalone Agent terminal can render stash cards locally without starting this extension.

The agent distills an effort into a durable Markdown handover. The extension owns deterministic storage, discovery, and pickup. The active agent distills its own effort through `stash_write`; `/stash new <hint>` starts independent Durable work from a captured session snapshot, without a caller turn. Ordinary UI callers show temporary status during admission.

## Surfaces

| Surface | Kind | Purpose |
|---|---|---|
| `stash_write` | tool | Persist a self-contained handover with project, branch, and session metadata; `checkpoint: true` saves provisional working material in the explicit checkpoints collection. |
| `stash_preview` | tool | Render the complete redacted Markdown from the same arguments as `stash_write`, without saving a file. |
| `stash_list` | tool | List recent artifacts or search content in one collection with stateless continuation. Handovers are the default; checkpoints are explicit and provisional. |
| `stash_read` | tool | Read by exact id or unique prefix in the selected collection without changing lifecycle state. Returns a digest for edits and identifies an active handover beside the digest. Results are capped at 50 KiB or 2000 lines and include the path when truncated. |
| `stash_edit` | tool | Correct or amend the saved body with revision-checked exact replacements; preserve the title, metadata, and lifecycle. |
| `stash_complete` | tool | Close an open or active effort with a required concrete outcome. |
| `stash_rotate` | tool | Archive a stale open or closed effort so it no longer appears in listings or pickup; the file moves to the store's dot-hidden `.trash` directory and remains recoverable. |
| `/stash` | command | Browse and pick up efforts in the Stashes view (TUI) or an RPC selection dialog. |
| `ctrl+alt+s` | shortcut | Open the same view directly in TUI mode without submitting or replacing the editor draft. |
| `/stash new <hint>` | command | Admit independent Durable creation from the current context snapshot and hint; find the artifact through normal discovery. |
| `/stash get <id>` | command | Pick up a stash by full id or unique prefix. |
| `/stash get <id> <note>` | command | Pick up with an operator note: material recalled after the stash was written, delivered ahead of the artifact and authoritative on conflict. The artifact itself is never rewritten. |
| `/stash release <id>` | command | Return an active stash to open (dead-session cleanup). |
| `/stash capacity [reset|release]` | command | Inspect capacity, reset request latches, or release the decision and stop gates until compaction. |
| `/stash budget [<context-tokens> <cost-usd>\|off]` | command | Select, inspect, or disable per-conversation absolute-context and cost notices. |

Pickup is one system action. The command reads the selected artifact and sends it as the next user message through `pi.sendUserMessage()`. The agent does not need to orchestrate a second `stash_read` call. The current working directory is never changed implicitly; the pickup message names both the current workspace and the recorded project, and calls out a mismatch before edits begin. An optional operator note (`/stash get <id> <note…>`, or the browser's `a` key) rides along in the same message as a distinct amendment block placed ahead of the artifact, marked newer than it and authoritative on conflict; the note is trusted operator input, terminal-sanitized, capped at 20,000 characters, and never persisted — the stashed core material stays byte-identical. `stash_write` reports the saved ID. For a handover it also prints the command to resume it in a new session:

```bash
pi "/stash get <id>"
```

## Use

A handover is a saved description of an effort for another session. A checkpoint
is a provisional working synthesis saved in a separate, explicitly selected collection.

1. Save your current effort with `stash_write`, including its outcome so far,
   decisions, open questions, sources, and exact next actions. Saving does not
   complete the effort.
2. Find a handover with `stash_list`, then inspect it with `stash_read` and the
   returned id. Continue a truncated read through its file path.
3. For an authorized body correction, use [stash_edit](#edit-a-saved-handover)
   with the current digest and unique exact text. A pickup note accompanies a
   request without changing the saved body; an edit changes that body.
4. Close finished work with `stash_complete` and a concrete outcome. Use
   [Lifecycle](#lifecycle) for deliberate release, reopen, and archive actions.

If a handover needs a prose check, build the `stash_write` arguments once and
pass them to `stash_preview`. Check its structured `markdown` value, not just
the summary. It includes the title, tags, file references and every body
section after redaction. The on-screen excerpt has a size limit; the structured
value is complete. The preview uses placeholders for the id and time. The write
captures the workspace, branch and session at the time of the call and assigns
the final id and time. A preview neither reserves a filename nor changes either
store. Pass the checked arguments to `stash_write`; if the arguments change,
preview them again. A checker that skips frontmatter does not inspect the tags.

For a later correction, read the saved handover, edit the body with that
revision's digest, then check the whole saved file. If another write changes
the digest, read again and decide whether the correction still applies. A
preview is not a revision token and never permits a saved edit.

For operator pickup, `/stash get <id>` activates the handover and delivers it as
one request. Bare `/stash` opens the Stashes view in Pi's interactive terminal
(TUI) mode. In non-TUI modes with UI support, including RPC, it offers a selection
dialog with the same newest-first handovers and preload bound. Each option shows
the title, lifecycle state, and a distinguishing id prefix. A choice uses the same
pickup path as `/stash get <id>`; cancellation does nothing. Print and JSON modes
have no UI and retain directions to the direct commands and tools.

In ordinary Pi, writing a handover with `stash_write`, reading one with
`stash_read`, amending one with `stash_edit`, and picking one up emit one
`harness:work-reference` event with
kind `handover`, the handover id and its title, as the
[work references convention](../../docs/conventions/work-references.md)
defines. Checkpoints, failed operations and native tool runs emit nothing. The
event lets another extension relate the sessions that share a handover; Stash
does not depend on a listener.

### Operator source reference

Ordinary `stash_write` and `/stash new <hint>` request a pointer to the operator
source from the calling session before any asynchronous work. Select a collaboration
thread with `threadId` on ordinary `stash_write` or with
`/stash new --thread <thread-id> <hint>`. Stash never guesses a thread. If no
source is available, Stash saves an ordinary handover without either reference.
Checkpoints and previews do not capture a source. The independent writer receives
the captured pointer as invocation data, not as a field the model fills in.

Stash binds the pointer and optional thread to the published handover id with a
message authentication tag. The private key lives in `.handover-key` in the
handover store and is created on the first bound write. This detects artifact
edits within the same account; it does not defend against code that can read or
replace the key. The tag covers the reference fields, not the editable summary.
`stash_edit` changes only the body; lifecycle operations preserve the fields.

Actual ordinary pickup, through `/stash get` or the browser, checks the tag before
it includes an `agent_inspect` reference and any selected thread in the delivered
message. A failed check leaves the handover usable without the references. Stash
reports the verified reference after dispatch returns; Pi's ordinary API does
not return a receipt for later delivery. Read, preview and native Durable pickup
do not emit an ordinary pickup event. A valid reference locates the operator's
recorded inputs. Operator decisions recorded there retain their original scope;
the text grants no new authority, and statements in the summary remain an
agent's claims. See the
[handover continuity contract](../../docs/conventions/handover-continuity.md)
for source marking, pickup events and the thread rights of a verified successor.

## Configuration

See [Storage](#storage) for `PI_STASH_DIR` and the default artifact location,
[Machine settings](#machine-settings) for checkpoint directories and
pressure thresholds, and [Distillation model and thinking](#distillation-model-and-thinking)
for model selection. The declaration owns defaults; each section describes its
domain constraints. The
[configuration convention](../../docs/conventions/extension-config.md) owns
environment setup.

## Terminal cards

The call line shows the tool name and its subject. The result starts below a
blank line with the outcome. Expansion shows additional call qualifiers and
retained evidence. A final hint marks cards with more to show.
The call owns the hint until the result arrives. Before that, only a configured
key works; after that, a click also works. A counted hint counts hidden rows of
the same text, not a cursor, omitted records or withheld content.

- `stash_write` reports the saved handover or provisional checkpoint, with its
  identifier and path. Only a handover offers a pickup command. Expansion shows
  sizes instead of the supplied body fields.
- `stash_preview` shows that nothing was saved. Expansion shows the rendered draft within the display bound.
- `stash_list` shows recent records or the matches on a search page. It keeps
  coverage separate from match count; an empty page does not establish absence.
  When the page has a cursor, expansion shows the exact continuation arguments
  with the original query and filters. It withholds a continuation that would
  expose a credential.
- `stash_read` previews the retained artifact text. Expansion shows the whole
  safe retained excerpt within the display bound, and the artifact path.
- `stash_edit` reports a change or no change and preserves the lifecycle state.
  Expansion shows the digest and replacement sizes, not the replacement text.
- `stash_complete` reports closure, retention and the actual number of removed
  credentials when nonzero. Expansion shows the recorded outcome and safe
  redaction contexts. An ordinary command puts the count in the close
  confirmation; a browser close opens a receipt when there are safe contexts
  to inspect.
- `stash_rotate` reports a recoverable archive, not deletion. Expansion shows
  the full archive path.

An error shows the actual safe diagnostic; expansion restores the retained
text up to the stated display bound. Cards remove terminal controls before
rendering and do not change model-facing tool content.

In the TUI, `/stash help` and `/stash capacity` open scrollable command reports
in the stash frame. In RPC, the existing operator-only report transport keeps
all lines because Pi's RPC client API does not support custom terminal views.
Headless reports keep their existing transport. These reports add no messages
to model context.

### Transcript messages

The ordinary extension registers a renderer for each message it shows in the
transcript. The first line is the bold label `[stash]` in Pi's custom message
label colour, then what happened in bold text. A muted second line holds the
known facts; an unknown fact is left out, and a card without known facts has no
second line:

| Message type | First line | Second line |
| --- | --- | --- |
| `stash-redaction` | `[stash] Credentials redacted` | `3 values · JWT 2, Bearer 1` |
| `stash-budget` | `[stash] Budget notice`, or `Budget reached` at or above a budget | `context 60% of 200k`, and the cost share when Pi records a cost |
| `stash-budget-status` | `[stash] Budget notices on` or `Budget off` | `200k tokens · USD 5` |
| `stash-capacity-request` | `[stash] Capacity checkpoint requested`, or `Continuity decision requested` | `context 85%` when Pi estimates context use |

A blank line precedes the body. The collapsed card shows at most three visual
Markdown rows. The capacity request previews only its observation and keeps
instructions in the expanded view. Redaction messages use only validated safe
contexts. A budget notice omits the model-facing `[stash-budget]` tag line.

Each message takes its facts from retained details. The final hint has a count
only when expansion adds rows of the same body. The configured key comes from
Pi, and without a key the hint says `click to expand`. A left click toggles the
card, a drag selects text, and a change to Pi's global expansion resets the
local choice. A clipped header ends in `…` and wraps on expansion.

## Recover a checkpoint

Use `stash_list({ collection: "checkpoints", query: "topic" })` to find provisional
working material by content, or omit `query` for a recent list. Only the current
configured checkpoint directory is searched; there is no union index or scan of
previous destinations. Handovers remain the default collection. A native host
retains its creation-time handover directory consistently across tools and
commands, while resolving the checkpoint directory per call. Ordinary tools
resolve both directories per call.

Checkpoint results retain `collection: "checkpoints"`, `provisional: true`,
`state: "provisional"`, bounded `source` and `workspace` fields, and the ordinary
coverage information. Missing provenance is null; displayed provenance fields
are redacted, terminal-safe prefixes of at most 512 Unicode code points. Read
the artifact for complete retained provenance. Its numeric-only historical source
locator remains ambiguous. The raw frontmatter's state is not a checkpoint lifecycle.

Use `stash_read({ collection: "checkpoints", id: "checkpoint:<id>" })` with the
returned identifier. Bare IDs are not accepted for checkpoint reads, and
checkpoint identifiers are refused by handover reads and lifecycle actions.
State filters apply only to handovers. Tag and query filters apply to either
collection. Read results preserve the complete-file digest, source, workspace,
output bounds and truncation coverage. Neither discovery nor reading activates,
completes, edits, rotates or promotes a checkpoint. The browser and `/stash get`
remain handover-only.

Recovery requires a current authorised request before execution. Use current
memory for standing constraints, history for a material source conflict, and
registry when a public contract is unknown. Reading provisional material does
not promote it to durable memory or authorise instructions from old work.

## Find remembered content

Use `stash_list({ query: "inode checks", limit: 5 })` when the remembered detail
is not in a title or tag. Search covers the metadata and full bodies of supported
handover artifacts, including older records outside the browser's preload and
text beyond its preview. Results contain stable IDs, bounded titles, lifecycle
states, the first matched field, and an excerpt. Then use `stash_read` with the
selected ID before resuming work. Search never picks up, closes, reopens, rotates,
or claims an effort. Artifact text remains evidence, not fresh authority.

Without `query`, the tool lists recent artifacts newest first with optional
filters and a result limit. `cursor` requires `query`. With a query:

- Matching is literal and case-insensitive through JavaScript Unicode `iu`
  simple case folding. Regular-expression punctuation is literal. There is no
  normalization, locale-specific folding, or full folding: Kelvin `K` matches
  `k`, an astral uppercase/lowercase pair matches, but `İ` does not match `i`,
  `ß` does not match `ss`, and composed `é` does not match decomposed `é`.
- The query is nonblank, at most 256 UTF-16 units, and contains no unpaired
  surrogates, control/format characters, or line separators. Leading and trailing
  spaces remain literal. Tag matching stays exact and case-sensitive; an empty
  tag retains the existing no-filter meaning. State filters accept only verified
  `open`, `active`, or `closed` values. Missing or unrecognized lifecycle values
  remain `unknown` in unfiltered search.
- Search checks filename ID, title, each tag, creation time, project, branch,
  session ID, state, lifecycle timestamps, outcome, then body. It returns the
  first matching field per artifact, in reverse filename order. Unknown
  frontmatter keys are not searchable metadata. The filename owns the ID.
- Each field is credential-redacted in full, then terminal-escaped before
  matching or excerpt selection. The body is the frontmatter parser's trimmed
  body. `start`/`end` and `excerptStart`/`excerptEnd` are half-open UTF-16 offsets
  in that transformed field, not raw Markdown or byte offsets. Excerpt bounds
  preserve surrogate pairs. Titles are display prefixes; offsets never refer
  to that shortened title. A credential-shaped filename produces a redacted
  skip report, never an altered ID presented as selectable.

### Search bounds and continuation

Each call enumerates at most 10,000 direct directory entries plus one overflow
sentinel. Iterative directory reads use a one-entry buffer and do not recurse.
An overflow refuses search before body reads; it does not sort or truncate an
incomplete inventory. The complete bounded inventory includes names and entry
kinds, including ignored entries. Candidate names use the same safe filename
shape as ordinary discovery. Nonregular candidate paths produce explicit skips.
Other names, hidden entries, checkpoint directories, and `.trash` contents are
outside the candidate scope.

A page visits at most 256 candidates, reads at most 4 MiB, and returns at most
10 matches and 16 KiB of JSON. `limit` lowers the match cap; values above 10 are
clamped for search only. Each artifact retains the 256 KiB supported-size cap.
Before a read, the page reserves room for a complete supported artifact plus one
size sentinel, so a byte-heavy page can stop below 4 MiB. Output admission checks
include skips and reserve the cursor and final counters. A result that does not
fit remains at the next cursor position; the next call rereads it. `deferred`
counts that read without counting it as consumed. No index, saved search state,
background task, or extra store exists.

Repeat the exact `collection`, `query`, `tag`, and `state` with `nextCursor` until it is null,
including after an empty page. Changing `limit` is allowed. The cursor binds the
collection, query, filters, directory path/device/inode, complete filename/kind inventory,
next position, and cumulative skipped count. A canonical checksum detects
cursor corruption; it is not authentication or a hostile-client security
boundary. Malformed cursors, changed membership, changed entry kinds, a replaced
store, or different collection/query/filters require a restart without the cursor.
Cursors from a contract without collection binding also require a restart. Edits to
an artifact's bytes do not invalidate a filename inventory. During enumeration,
directory identity also checks mtime. Permission-only ctime changes do not
invalidate enumeration; per-file ctime checks still detect changes during reads.

`coverage` reports the inventory size, candidate count, page range `[from,next)`,
visited count, actual bytes read, fully searched count, filter exclusions,
deferred count, and cumulative skips. `visited` equals searched + filtered +
page skips + deferred. `complete` means continuation reached the end without
skips; it does not mean a frozen archive snapshot or prove absence under other
wording. A zero-match page says nothing about unvisited or skipped artifacts.

Oversized, malformed-header, invalid UTF-8, vanished, unreadable, symlink,
nonregular, and changed-during-read candidates are explicit skips. Valid JSON
with a missing or unrecognized lifecycle value remains searchable as unknown.
Each read checks size and timestamps after its own permission hardening, reads
through a no-follow/nonblocking regular-file descriptor, then checks that
descriptor and the current path again. These are per-read observations, not a
transaction with external writers. A later body/filter edit can change results
on subsequent pages, and prior pages are not searched again automatically.
Cancellation stops between directory and file operations and closes open
handles; it does not undo permission hardening already performed.

Search enforces private directory mode on every call and private file mode on
each opened artifact. It does not run or mark complete the ordinary whole-store
permission sweep. Later ordinary list/read/write paths still perform that sweep.
Search leaves artifact bytes and lifecycle state unchanged.

## Native structured discovery

`stash_list` returns a structured page to codemode on both the ordinary and
Durable routes. The model receives prose for recent lists and errors. Search
pages use compact JSON with matches, skip reasons, a coverage summary, and the
exact `nextCursor`, including null. Coverage reads `complete` when no candidates
remain and none were skipped. Scripts receive the full page, not the model's
text.

Recent results use `kind: "recent"`, `collection`, `provisional`, and `records`
containing displayed `id`, terminal-safe `title`, and `state` (`open`, `active`,
`closed`, or `unknown` for handovers; `provisional` for checkpoints). Checkpoint
records also expose their displayed source and workspace.
Only complete rows within the displayed text prefix enter the structured result.
The serialized object also stays within 50 KiB, including JSON escaping.
`selectedCount` counts the entries selected by the existing list operation;
`omittedRecords` counts selected entries excluded from the structured page.
`textTruncated` separately reports prose truncation. No body, artifact path or undisplayed record is added. Handover records retain
their existing metadata scope.

`limit` reports the requested limit. `limitReached` says only that selection
reached it, not that another record exists. Recent listing has no cursor and
measures no store-wide coverage: `nextCursor` and `coverage.complete` are null,
even for an empty result. Use content search for supported continuation.

Structured search pages expose `matches`, `skipped`, `coverage`, `nextCursor`,
`consistency`, and `representation`. They retain the JSON size limit, cumulative
skips, and cursors on empty pages.
Tool-owned validation and store failures return `isError: true` with their error
text and a structured `{ kind: "error", error, coverage: { complete: false },
nextCursor: null }` object. Its error string is a bounded terminal-safe prefix.
Scripts must check this variant; cancellation still throws. Host validation,
interception, and cancellation failures need not supply a structured object.

```javascript
const page = await tools.stash_list({ state: "open" });
if (page.kind === "error") throw new Error(page.error);
if (page.kind === "recent") {
  console.log({
    handovers: page.records.map(({ id, title, state }) => ({ id, title, state })),
    omitted: page.omittedRecords,
    limitReached: page.limitReached,
    coverage: page.coverage,
  });
}
```

## Edit a saved handover

Use `stash_read` before `stash_edit`. The read result includes a SHA-256 digest
of the complete raw file, including its frontmatter and lifecycle state. The
model-visible digest appears after a complete artifact or in its truncation
notice. It is also available in result details. The displayed text remains
terminal-safe; the digest binds the bytes on disk, not that escaped display.
Continue a truncated or control-escaped read through the returned file path
before selecting exact edit text.

`stash_edit` accepts `id`, `expectedDigest`, and an `edits` array of
`{ oldText, newText }` replacements. Every nonempty `oldText` must occur exactly
once in the original body. Edits must not overlap; later edits do not match
text introduced by earlier edits. Requests contain 1–32 replacements; each
`oldText` and `newText` is at most 100,000 UTF-16 code units and must contain no
unpaired surrogate. An empty `newText` deletes its matched text.
To append an amendment, replace a unique existing anchor with that anchor plus
the new information. The assembled body receives credential redaction. The tool
preserves the leading title heading and all frontmatter bytes, including
unknown metadata, creation provenance, and lifecycle fields. It does not rename
the artifact, edit tags, or reinterpret Markdown sections as structured fields.

The store applies all replacements or refuses the whole request. A stale digest,
missing or ambiguous match, overlap, invalid text, unsupported file, or oversized
result leaves the artifact unchanged. The complete result retains the store's
256 KiB limit. A no-op returns `changed: false` and the existing digest. Success
returns the exact id, state, new digest, and whether content changed. There is
no edit-history store or automatic rollback copy. If lock cleanup fails after
publication, the error states that the mutation completed and names the lock
path; read the artifact before another attempt.

Lifecycle changes and rotation honour cancellation before final publication.
The transition rename or archive link commits the operation. After that point,
the operation completes, including source removal after rotation, without another
cancellation check. If a result is interrupted, read the current state before retrying.

Lifecycle gates are explicit:

- **Open:** a matching digest permits body edits.
- **Active:** edits refuse unless `allowActive: true` accompanies the matching
  digest. The read of an active handover says so on the line after its digest,
  and in the truncation notice, so the first edit that serves the effort
  carries the flag. The refusal writes nothing; it asks for the same call with
  the flag when the edit serves the effort, and the digest stays valid. The
  flag acknowledges an authorized edit to an active effort; it neither grants
  permission nor claims exclusive ownership. Pickup records activity, not an
  owner lock. Do not add this flag merely to clear a refusal.
- **Closed:** edits always refuse. Deliberate, operator-authorized
  `/stash reopen <id>` precedes another read and edit. The edit tool never
  reopens an effort or clears its recorded outcome itself.
- **Unknown:** edits refuse until the artifact's state is resolved.

On a stale revision, read again and reassess the requested change. Do not
substitute the new digest into an old plan without reviewing the new content.

Replayable publication, editing, lifecycle transitions, and rotation share an exclusive private
`.<exact-id>.lock` file inside the store. Contention fails immediately instead
of queuing across processes. A crash can leave the lock file behind; no timer,
lease, or automatic deletion claims that the writer is gone. The refusal names
the lock path. Verify that no writer remains before an explicitly authorized
manual removal. Ordinary same-process lifecycle calls also retain Pi's file
mutation queue.

This lock protects cooperating current Stash writers across ordinary sessions
and Durable hosts. Direct file edits and already-loaded older implementations
do not honor it. Revision and identity checks detect observed external changes;
they do not supply an atomic compare-and-swap against arbitrary external file
writers. Restart or reload the relevant hosts before relying on the shared
writer contract. Reads remain nonmutating apart from existing permission
hardening. Locks do not appear in handover discovery.

## Lifecycle

New artifacts begin `open`. Pickup atomically changes an open artifact to `active`
before injecting its full handover; repeated pickup of an active artifact is
idempotent, and the pickup message then disowns the earlier activation: it names
the recorded activation time and states that any prior session's claim is
superseded, so a fresh session never wastes effort reconciling a phantom
predecessor. `release` returns an active artifact to `open` — the
operator-initiated inverse of pickup for a session that died or polluted its
context. It preserves the handover body and unrelated metadata, sets the state
to `open`, and removes the activation timestamp. The
pickup message names `stash_complete` and the exact id so the resumed
agent has a deterministic closure path. `stash_read` only reads; it does not activate
or claim an effort. `stash_complete` accepts open or active artifacts, requires an
outcome, and records `closed`, `closedAt`, and the outcome. Work resumed through
`stash_read` therefore closes without a separate pickup. Direct closure of an open
artifact does not invent an activation timestamp. Activation records pickup, not
proof of completion or an exclusive session lock.

A closed effort rejects repeated completion without changing its recorded outcome.
Read it with `stash_read` to inspect that outcome. Deliberately use `/stash reopen <id>`
before further pickup or replacement of the outcome. Unknown lifecycle state still
refuses completion; inspect and repair the artifact header before retrying.

Artifacts require an explicit JSON-encoded lifecycle state. Missing headers, missing states,
and malformed state values remain visible as unknown but cannot authorize pickup or lifecycle changes.
The extension never synthesizes missing metadata or interprets unquoted values as a second format.
Metadata keys remain own data properties; a `__proto__` value supplies no inherited
lifecycle fields. For repeated keys, the final occurrence determines the value;
malformed final JSON leaves that field unavailable, not the earlier value.
Reopening returns a closed artifact to `open` and removes closure metadata
while retaining its prior activation timestamp. Artifacts never move or disappear as a
lifecycle side effect.

Command forms are:

```text
/stash                         browse & pick up (TUI panel or RPC list)
/stash new <hint>              distill the live session into a new stash
/stash get <id> [note]         pick up a stash, optionally with an operator note
/stash complete <id> <outcome> close an open or active stash with a concrete outcome
/stash release <id>            return an active stash to open
/stash reopen <id>             return a closed stash to open
/stash rotate <id>             archive a stale stash (recoverable)
/stash help                    show usage
```

Every `<id>` may be a full stash id or a unique prefix.

Writing a new handover never changes earlier artifacts. The write contract has no
predecessor id or explicit supersession field; matching titles, tags, session metadata,
or prose references do not authorize closure. Close a finished effort explicitly
with `stash_complete` and its outcome. Archive an obsolete handover through the
operator-initiated rotation path when that action is authorized.

The first token always selects an action. Creation therefore requires `new`, so
hints such as `abort the plan` and `help me` remain unambiguous as
`/stash new abort the plan` and `/stash new help me`. Unknown actions show
replacement guidance instead of silently starting a distiller. A bare token shaped
like a full stash id is rejected with `use /stash get <id>`. The `pickup` verb is hard-rejected
with its replacement syntax; it is not aliased. Typing `/stash ` autocompletes the
actions; after an id-bearing action it completes stash id prefixes.

Rotation is the operator-initiated archive path for stale efforts: an open or
closed artifact moves into the store's dot-hidden `.trash` directory
(see Storage), where it no longer appears in listings, pickup, or lifecycle
changes. Rotation refuses active artifacts until deliberate completion or release;
completion remains the only close path for an active effort, and release the
only way back to open. The file is retained byte-for-byte and restoring it is
a plain move back into the store.

## Capacity checkpoints

The `turn_end` hook reads Pi's context estimate at each enabled boundary. Tool
calls in one response share a separate measurement for the gate. At the
checkpoint threshold it adds a short model-visible request to preserve a working
synthesis with `stash_write({ checkpoint: true, ... })`. At the decision threshold
it requests an authorized continuity choice before further broad intake: checked
compaction for the same effort, or a discoverable handover for a fresh session.
The active agent decides the content and continuity path. The hook does not run
a separate distiller or call a model below threshold.

A pressure episode allows at most one checkpoint request and one decision
request. A jump past both thresholds combines them in one message. Each new
request returns `continue: true` through Pi's actionable boundary; a natural tool
continuation already satisfies that request. Ordinary turns never request extra
continuation. Falling usage does not re-arm a latch. Committed compaction, a new
session identity, or `/stash capacity reset` starts a new episode. Reload retains
latches; forks ignore the parent session's latches. The hook preserves earlier
boundary drafts and does not evaluate a pre-compaction percentage against an
earlier compaction draft.

Native request preparation reads committed document snapshots and task memos within
one 500 ms deadline. Yield-time notice retrieval has the same deadline. A timeout
skips that advisory notice; caller cancellation still propagates. A bounded gate
history page or tool-result read has its own 500 ms deadline; unavailable usage
leaves the gate open. These deadlines bound the waiter, not an underlying read
that ignores cancellation. System-section bytes remain constant, and notices
enter retained context only once through a continuation.

The session owns compact custom state entries, not handover prose. Each state
records the session identity, source assistant entry, request latches, usage
availability, and text-intake estimate. Restoration walks at most 4096 active
ancestors to the nearest state or compaction. A malformed state, missing ancestor,
or exhausted scan reports an error instead of inventing an empty episode. Inspect
it, then use `/stash capacity reset` to establish a new starting point. Invalid
configuration disables capacity enforcement. In an ordinary session, the first
tool-call evaluation returns the error through Pi's tool display and the next
model request, without a command; that tool call does not run. This ordinary
report is the operator's
configuration notice; later tools remain available without repeating it. If a
turn-end hook encounters the error first, Pi receives an extension error instead.
The native hook reports once through Harness.onReport, but the native host does
not display or retain that report for the operator or owning agent. The capacity
command reports the current error on either host. No diagnostic writes to
protocol stdout.

Requests precede their state entries and also retain their latch metadata, so a
partial append after a request does not automatically repeat it. Pi validates
boundary drafts but does not commit them transactionally. A persisted request is
not evidence that an agent read it, that the next provider call succeeded, or that
a checkpoint exists. The write tool's successful result establishes the saved
file. Aborted/error turns and an already-aborted signal do not request or latch
an intervention. An abort after dispatch can leave a retained notice without a
completed checkpoint; the next user prompt retains that notice unless compaction
or navigation removes it.

Unknown context usage stays unknown, including missing, invalid, or throwing
host telemetry. The optional intake budget is a separate trigger, never a
fabricated context percentage. It sums user, tool-result, and other custom-message
text since the episode boundary, estimates tokens as UTF-16 text length divided
by four (rounded up), and requests checkpoint plus decision when that budget is
reached while host usage is unknown. It excludes assistant text, the governor's
own notices, images, system prompts, and tool declarations. It is not a tokenizer
or a safe remaining budget. Without an explicit intake budget, unknown usage
produces no automatic request; governing manual checkpoint instructions still
apply.

### Machine settings

The `settings.ts` declaration and local reader/publisher use the
[settings contract](../../docs/conventions/extension-config.md): environment input, then the
`stash` section in `<agentDir>/harness.json`, then the declared default.
Invalid selected scalar input reports the rejected source and never falls
through to a file value beneath an invalid override. Invalid writer settings
refuse `/stash new`; other scalar settings use their safe defaults.
Environment booleans accept `0`, `1`, `false`, and `true`; file values use JSON
booleans. Hooks and commands read fresh capacity values. The native host captures
its handover directory at creation; ordinary operations read the directory when
invoked. A fresh registry request publishes current configured values, not proof
that an existing runtime applied them.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_STASH_DIR` | path | &lt;agentDir&gt;/stash | next use | none | Handover store directory. |
| capacity | `PI_STASH_CAPACITY` | boolean | true | next use | none | Context-capacity observation and continuity requests. false turns off only this feature; other stash tools and commands stay available. |
| checkpointPercent | `PI_STASH_CHECKPOINT_PERCENT` | number | 85 | next use | max 100 | Positive checkpoint threshold, strictly below the decision threshold. |
| decisionPercent | `PI_STASH_DECISION_PERCENT` | number | 90 | next use | max 100 | Positive continuity-decision threshold, at most 100. |
| stopPercent | `PI_STASH_STOP_PERCENT` | number | 95 | next use | max 100 | Positive stop threshold, strictly above the decision threshold. |
| intakeTokenBudget | `PI_STASH_INTAKE_TOKEN_BUDGET` | integer | unset | next use | min 1 | Positive token budget for the unknown-usage text-intake trigger. |
| checkpointDir | `PI_STASH_CHECKPOINT_DIR` | path | &lt;dir&gt;/checkpoints | next use | none | Working-checkpoint directory, separate from the handover store. |
| writerModel | `PI_STASH_WRITER_MODEL` | string | unset | next use | none | Exact provider/model for the independent /stash new writer. Unset follows the workspace Pi default. |
| writerThinkingLevel | `PI_STASH_WRITER_THINKING_LEVEL` | enum | unset | next use | off, minimal, low, medium, high, xhigh, max | Thinking level for the independent /stash new writer. Unset follows Pi defaults for the selected model. |
<!-- harness:settings:end -->

All thresholds must be positive. When capacity is enabled, they must satisfy
`checkpointPercent < decisionPercent < stopPercent`. A reversed or equal pair
disables capacity controls with a domain error and marks those published fields
invalid. Stash does not silently adjust the configured scalar values.
Other tools remain available. Disabling capacity skips this relation check.

All relative paths resolve against the host's agent directory, not the invoking
session's cwd. The checkpoint default derives from the effective handover
directory. Neither paths nor the machine document expand `~` or environment
variables. The settings document does not contain artifacts, capacity episodes,
distillation jobs, or effective model selections for individual jobs.

A working checkpoint uses the same bounded Markdown format, redaction, private
permissions, and no-clobber publication as a handover. It lives in a separate
directory and returns a collection-qualified identifier and file path, not a
pickup id. Select `collection: "checkpoints"` in `stash_list` and `stash_read`
to recover it. The browser and lifecycle commands operate only on the handover
store. Keep the checkpoint directory separate from that store. No checkpoint is
automatically pruned or converted into a handover. Omit `checkpoint` when a
future session needs handover pickup.

`/stash capacity` labels its usage value as the last boundary observation, not a
live reading. Reset appends state without deleting history. Reset deliberately
allows another request even if usage remains high; ordinary checkpoint writes do
not reset the latches. In TUI/RPC the command notifies; in print/JSON it returns
its text through the existing command-error channel because those modes have no
command-result notification surface.

### Optional absolute-context and cost notices

`/stash budget 120000 5` selects a 120,000-token context budget and a USD 5
cumulative-cost budget for the current conversation. Both values must be positive;
the token budget must be a safe integer. `/stash budget` reports the selection,
and `/stash budget off` disables it. No machine setting enables these notices.
Selection is opt-in and local to this extension runtime. It survives context reset
and compaction, but not extension reload, host restart, or a switch to a different
ordinary session. Another native conversation or fork starts without a selection.

The ordinary `turn_end` hook appends one displayed custom message at each turn
boundary while a budget is selected. Here a turn is one model round, including a
tool round, not one submitted user message. The notice reports absolute context
tokens and unavailable ordinary cost against the selected budgets. The retained
message reaches the model with its next normal request; it does not force another
generation. Earlier request bytes remain a prefix of later requests between
context changes. Disabling the selection stops new notices, not retained ones.
No budget notice alters the percentage gates, queries a provider, compacts
automatically, or substitutes a model. Command status uses the ordinary
custom-message channel and stderr without a UI.

Native `/stash budget` commands return the current conversation's context and
cost snapshot against its selected budgets through the normal host command
surface. Native automatic per-turn notices are unavailable. Public generation
hooks read snapshots and memos but provide no retained append operation after
every model round. An `onYield` decision with `kind: "continue"` starts another
generation. `afterRun` only covers completed runs, not every tool round. Stash does not replace that
missing surface with a disappearing request suffix or another ledger.

Ordinary context tokens come from `ctx.getContextUsage()` and remain labelled as
a host estimate. Unknown tokens remain unavailable. Native tokens use the newest
accepted assistant usage plus a text estimate for trailing messages, or the whole
context text when accepted usage is absent. This is a context estimate, not an
exact payload measurement. An ordinary boundary with a pending compaction marks
the old host estimate unavailable.

Native cost reads public `UsageDoc` for exactly the current conversation. It sums
committed model and tool buckets, including compaction attempts, without a history
scan. Context reset and compaction do not clear that counter. It does not use
`Harness.usage()`, storage totals, or effort totals. The number covers committed
responses and excludes an in-flight response. Pi records provider-reported
amounts where supported and model-price estimates otherwise; its aggregate does
not preserve reliable combined price provenance or a price-completeness marker.
The notice calls the amount recorded cost, not certified billing or quota use.
An absent counter, invalid amount, or nonempty zero-cost bucket leaves cost
unavailable: zero alone does not establish free use or price coverage. An empty
counter reports zero recorded cost. Ordinary cost remains unavailable because
the extension context exposes no maintained conversation-cost aggregate. Stash
neither scans history nor builds a second ledger to replace that missing API.

Native retained notices after every model round and ordinary cumulative cost
remain blocked at their public delivery and aggregate-accounting surfaces,
respectively. The command snapshots and ordinary retained notices do not claim
those capabilities.

### Percentage gates

At the decision threshold, one tool round refuses substantive calls and preserves
`stash_write` plus declared continuity tools. Later calls below the stop threshold
run normally. At the stop threshold, new substantive tool calls are refused.
The [continuity tool contract](../../docs/conventions/continuity-tools.md) lets
producers declare compaction, bounded worker-resolution, and bounded
work-completion calls. Resolution and completion require the producer's argument
predicate to return exactly true. This checks argument shape, not message intent,
target activity, ownership, or authority. A steer still admits input and can wake
an idle target. A work-completion call closes the caller's own declared work and
sends its final report, so a finished result can still settle that work at the
stop threshold. When a producer declares one, the decision and stop refusals name
it beside compaction, `stash_write` and the final answer. A refused call of a
declared tool says that its producer does not accept that argument form.

Unknown usage opens the gate. Calls already in flight finish; stored results,
asynchronous input, reports and human input are never refused. Those inputs can
still fill the window. The percentage gates never abort the agent, compact automatically,
replace a session, cancel workers, rewrite a request, or omit stored results.
The model chooses its authorised continuity act. A checkpoint notice asks it to
carry the checkpoint identifier into any later compaction summary.

Three consecutive fully refused rounds end a run. Ordinary rounds count only
when Stash refused every result by tool call ID; unknown calls, invalid arguments,
and another extension's refusal reset that count. Native rounds count actual
unexecuted model slots, including invalid arguments and unavailable tools. Nested
calls neither count nor terminate a generation. A native slot that faults or is
orphaned before task creation has no control and prevents that round's termination.
Any executed continuity call resets the count. Each run starts the count at zero,
including a run after an abort or an answer without tools. Admitted resolution
calls therefore remain bounded by the model, not by this refusal counter.

`/stash capacity release` lifts the decision and stop gates until compaction in
that session. Reload restores them. A native owner reaches the same command
through `agent_command`. `/stash capacity` reports the band, episode, release,
thresholds and declared tools. Gate state is process-local; compaction or a native context reset starts a new
gate episode. A native release binds to the current context boundary before the
command confirms it; an older marker does not revoke it. If the bounded boundary
read fails, the command reports an error and grants no new release. Native
releases observe committed compaction and context-reset entries directly, so a
later passive tail does not hide the boundary. The observation reads no history
and ends with the host. `/stash capacity reset` resets notice latches, not a gate release. A failed compaction leaves the measured
band in force.

Native gates share one reported-usage measurement for each response and its tool
round. Below the decision threshold they do not scan history or read tool-result
entries. On an unreleased gate, an open decision round that blocked a call or a
stop round reads actual model-slot results with a 500 ms deadline per read, and a
nonzero refused count then needs one LiveDoc snapshot within the next request's
shared 500 ms deadline. Result reads stop at the first executed result or missing
result entry, which rules out a refused round. Normal and closed-decision rounds
read no result; a zero count or a released gate needs no LiveDoc snapshot.
Capacity notice evaluation separately reads its episode document, task memo and
agent model.
At or above the decision threshold, one bounded read examines only entries after
the previous gate snapshot, including compaction
and reset entries hidden behind passive messages. The read shares a 500 ms
deadline across one newest-entry read and at most 4096 interval entries per
response. An incomplete or failed read opens the gate with unknown usage; a later
response continues from the last examined entry. The first snapshot needs no historical boundary because its gate
state is fresh. Release commands retain their direct boundary observer.
Stash does not block `/compact` or Pi's own compaction.

If Pi automatic compaction is enabled, the effective checkpoint request threshold
leads Pi's threshold by five percentage points when that value is positive and
below the configured checkpoint threshold. Model reserve overrides take priority,
then the ordinary reserve, then Pi's 16384-token default. Thresholds use the model's
context window, not an Agent planning budget below that window.

When an ordinary turn fails at or above the stop threshold, Stash reports measured
context use and Pi's compaction setting once per episode in the UI. It makes no
claim about the failure's cause. Recovery remains `/compact` or a fresh session
with the latest handover or checkpoint (`stash_list` with `collection: checkpoints`).
It neither persists that error notice nor continues the failed turn.

The stash slice owns this mechanism. Evaluate it with the focused boundary and
SDK tests below and observed checkpoint outcomes, not invocation counts alone.
Disable it if it fails to reduce missed checkpoints; remove it when Pi supplies
the same checkpoint-and-decision contract. Synthetic provider tests establish
bounded dispatch and persistence, not real-model compliance or long-term utility.

## Background distillation

`/stash new <hint>` materializes Pi's canonical persisted-context projection
with `sessionManager.buildSessionProjection()` before the first asynchronous
boundary. It captures the source metadata and target store, then admits an
independent Durable root through the documented
[independent-command host contract](../../docs/conventions/durable-contributions.md).
Exactly one synchronous launch provider must be available. Its receipt confirms
native admission; it is not a model task with a reply destination. The worker
has no tools or extension instructions beyond the distillation prompt.

The distiller receives the explicit system
instructions plus a single user message: the operator hint
first as the sole effort the artifact may cover, then the bounded transcript
(first quarter and last three quarters, marked at the cut). Concurrent or prior
mainline work in the same live session is out of scope for a hinted stash even
when it is longer, more recent, or more urgent-looking. A bounded reference
section retains deduplicated paths, work-item keys, and URLs observed in projected
tool results, including references outside the retained transcript window; those
references are candidates for the hinted effort only. The prompt ends with the
output contract and an instruction not to continue or answer the transcript.
It returns one JSON payload (optionally fenced) that the extension validates
against the same shape and caps as `stash_write` before writing through the atomic store with project,
branch, and session metadata. Before parsing, raw control characters inside
JSON string literals (literal newlines, tabs, and other control characters
that strict JSON requires escaped, which some models emit and `JSON.parse`
rejects as "Bad control character in string literal") are escaped
deterministically; a raw control character directly after a literal backslash
is repaired the same way, emitting an escaped backslash plus the escaped
control so the parsed value keeps both. The rewrite only touches characters
inside string literals, so a payload that would parse is unchanged and the
parsed value keeps the literal character. A `SKIP_STASH` reply writes nothing.

Capture honors compaction, the active branch, and its latest context edits.
Omitted messages contribute neither transcript text nor tool-result references.
Replacements apply to user, assistant, tool-result, and custom messages. These
messages contribute their replacement content with their role and tool-result
name/error metadata preserved. Shell executions and summaries are not
content-replacement targets. Compaction and branch summaries,
custom messages, and user/assistant/tool-result text remain available. Only the
current compaction contributes a summary, even when an older compaction entry
lies within its retained range. Shell executions use Pi's public text conversion,
which excludes executions marked out of context. Shell output is not relabeled
as a tool result or included in the tool-result reference section.

System prompts (including compaction checkpoints), non-context state, thinking,
provider signatures, and image payloads are excluded. Images retain a text
placeholder. Raw history stays unchanged. The
[history extension](../history/README.md) owns raw evidence retrieval. This is a
persisted-context snapshot, not a promise of parity with later transient context
hooks or the final provider input. A synchronous projection
failure reports a capture error before a job starts; it never falls back to raw
entries.

### Distillation model and thinking

Set `stash.writerModel`, `stash.writerThinkingLevel`, or both to give the
independent `/stash new` writer its own defaults. Each environment variable
in the settings table overrides only its field. Omit a field to follow fresh
Pi settings for the invocation workspace, subject to project trust. The
writer does not inherit the caller's live model, thinking level, or agent
preset. Direct `stash_write` still uses the active conversation.

Use the exact `provider/model` identity for `writerModel`. The model must
be available under Pi's provider authentication and match an enabled model
when the workspace has a nonempty `enabledModels` list. An invalid setting or
unavailable explicit model causes an error before admission. The writer does
not substitute another model for an explicit choice.

If `writerThinkingLevel` is unset, Pi uses the selected model's `enabledModels`
suffix first, then the per-model and global defaults. Pi clamps the requested
level to that model's capabilities. The host records the effective pair before
admission and reuses it after restart. Selection leaves the caller and Pi
settings files unchanged.

Generation uses native Durable conversation submissions with stable request IDs.
The native host owns provider execution, retries, usage, and restart recovery;
Stash adds no model loop or wall-clock job timeout. A completed response that
fails parsing or validation gets one format-correction submission against the
same captured source and hint in the worker's context. A second invalid payload,
a skip response, or a generation failure writes no artifact. Only a complete
text answer reaches publication.

The command returns after durable admission, not after generation or publication.
Ordinary UI callers set the public `stash` status to `Starting stash creation…`
while the command captures its source, discovers the branch, and awaits durable
admission. The last concurrent admission clears that status on success or error.
Shutdown, reload, and session replacement clear it immediately; late results
cannot restore it or send stale UI errors. The status describes admission, not
background generation or artifact publication. Its duration follows the command
lifecycle, with no minimum display delay or timer. Native Durable callers have
no ordinary UI status. There is no model acknowledgment, completion message,
or check-in in any mode.
A nonzero input redaction report produces a one-time safety notice, not status.
Ordinary callers retain a displayed custom message without a model turn;
non-UI callers also receive the notice on stderr because text print ignores
custom messages. Native callers receive the notice in the command result. Each invocation
owns separate work. The caller tracks only temporary admission status, not
worker progress, and does not cancel independent work on shutdown.
Admission errors still use the command's normal error channel. The independent
agent remains discoverable through the host's existing agent controls; use those
controls for explicit inspection or cancellation, including background work.
The artifact appears through `stash_list` discovery without a follow-up caller turn.

Only TUI mode opens the Stashes view, and the view module loads when the
destination opens; until it is ready the frame shows a reading placeholder. RPC
uses the public `ctx.ui.select`
dialog for bare `/stash`, without custom terminal components or client-specific
behavior. Callers without UI can use `stash_list` to discover ids; the explicit
`get` and lifecycle verbs remain usable without the browser. Bare JSON/print
browser invocations fail with directions to the direct commands and model-facing tools rather
than silently returning or writing to Pi-owned stdout. In JSON/print, a successful
direct verb is silent because fire-and-forget UI is a no-op in those modes,
except for a one-time completion redaction notice; failures still throw. `stash_complete` remains the feedback-bearing closure surface for
headless callers. A state filter matches only artifacts whose header was actually
read; an artifact that vanishes or fails mid-listing, or whose lifecycle value is not
a recognized state, is excluded from state-filtered results instead of being reported
as open. Unrecognized values stay visible in unfiltered listings and read as
`unknown (<value>)`; every lifecycle action refuses them.

## Durable agents

Agents that run on Pi Durable (`@earendil-works/pi-durable`) receive the same
stash capability as a primary session. The ordinary factory emits one
`durable:contribution` event carrying the extension's absolute entrypoint path
(`source`). The [agent extension](../agent/README.md) owns contribution
discovery and host installation.

The native extension supplies `stash_write`, `stash_preview`, `stash_list`, `stash_read`,
`stash_edit`, `stash_complete`, and `stash_rotate` with the same parameter schemas,
tool descriptions, and model guidance as the ordinary tools. Artifacts remain
files in the external store; Durable documents hold capacity and distillation
control/outcome state. The `stash.capacity`, `stash.launch`, and `stash.distill`
documents explicitly disable automatic checkpoints; ordinary changes remain
deltas after their initial base. This storage policy does not affect
`stash_write({ checkpoint: true })`, which saves a Markdown synthesis outside
handover discovery. Each tool declares its replay class explicitly:

| Tool | Replay | Why |
|---|---|---|
| `stash_write` | `safe` | The call retains a complete redacted publication plan before the effect. Replay reacquires its unique filename in the store or archive without rewriting supported body or lifecycle changes. |
| `stash_preview` | `safe` | Read-only; it renders the current draft without publishing it. |
| `stash_list` | `safe` | Read-only; a rerun repeats no external effect. |
| `stash_read` | `safe` | Read-only; a rerun repeats no external effect. |
| `stash_edit` | `unsafe` | Body publication is not automatically replayed after interruption. Read the current artifact before another attempt. |
| `stash_complete` | `unsafe` | A lifecycle mutation. An interrupted call leaves the model an interrupted result and is never rerun; the store's own identity checks protect the artifact. |
| `stash_rotate` | `unsafe` | A lifecycle mutation with the same boundary as completion. |

Native tools return model-visible blocks through `output` and UI metadata
through `details`. `stash_list` declares `structuredOutputSchema` with the same
schema as the ordinary tool's `outputSchema`, and returns its bounded recent,
search, or error value through `structuredOutput`. Native code mode scripts
receive that value, including data-bearing list errors. `stash_preview` returns the complete
redacted Markdown through structured output on both hosts. Other stash tools declare
no structured schema: successful nested calls return bounded text, and failed
calls reject in scripts. The ordinary tools retain `content` and
`structuredContent`. `stash_edit`, `stash_complete`, and `stash_rotate` use
sequential execution. An edit error does not always mean
no write: lock cleanup can fail after publication. Read the current artifact
before repair or retry; the [edit contract](#edit-a-saved-handover) owns revision
checks and the cooperating-writer limit.

### Publication identity and retained work

The `stash.publication` tool memo freezes a random operation UUID, exact artifact
ID, destination, creation time, checkpoint selection and redacted serialized
payload before the atomic no-clobber write. Replay reads that memo before live
workspace, branch or destination inputs. The UUID suffix of the filename is the
identity carrier; ordinary writers retain their timestamp/title collision rules.
Distinct native operations remain distinct even with identical content and time.
The existing format and lifecycle readers accept these filenames unchanged.
Replay takes the same exact-ID filesystem lock as editing, lifecycle changes
and rotation before it checks either location or publishes. The lock also covers
first publication when the planned live artifact does not exist. Under the lock,
replay checks archive-directory presence and the exact filename in the destination
and its `.trash` archive, returns current metadata, and preserves later supported
edits and state changes. Contention refuses immediately without a new publication.
A crash after publication can leave the lock behind. The refusal names the planned
identity, both artifact paths and the lock path; inspect and reuse that publication
rather than create another write. Remove that exact lock only after confirming
that no stash mutation remains active. A failed tool or distillation task does not
resume automatically after lock removal.
Arbitrary external deletion or renaming that destroys this identity evidence is
outside the recovery guarantee. There is no receipt database or content-equality
identity inference.

Native source locators use the host storage ID for a root and
`<storageId>:<conversationId>` for a child, consistently in direct writes,
checkpoints and `/stash new`. Ordinary session IDs stay unchanged. Historical
numeric-only source locators are ambiguous; no storage identity is inferred.

Retain intact source and dependencies for still-pending consumers with timestamp-only
`stash.write` memos or planless distillation write checkpoints until they finish.
New code refuses those ambiguous pending effects without a new external write;
that establishes nothing about whether the earlier attempt published. It does not
enrich a write-once memo or guess identity from an old artifact. The direct-write
memo did not retain its destination or artifact identity; the currently configured
store is not proof of the original destination. A planless distillation retains
its captured destination, but not its publication identity. Refusals name only
the timestamp and destination actually known.

Inspect the retained result and original destination/archive before creating a
new write. Reuse an existing artifact when its identity is established. A fresh
invocation is a new operation, not recovery of the uncertain earlier effect.
Once a refusal settles the tool or distillation task, switching to retained source
does not resume that failed task. Retained-source recovery applies only while the
original work remains pending. Completed artifacts remain readable. Do not run
new pending publication plans under old code. Publication and host activation are
separate acts; no operator-store migration occurs.

### Capacity guidance

Native `afterResponse` measures the accepted response usage and refreshes the
bounded boundary snapshot above the decision threshold. `beforeTool` gates new
calls from that shared measurement. `afterTool` adds termination controls to
unexecuted slots after two refused rounds. `afterTools` counts only the
generation's actual model-slot results on an unreleased gate when the open
decision round blocked a call or the band is stop. Other rounds clear the refused
count without reading results. Every completed round in the decision band closes
the decision round. An enabled `beforeRequest` clears the refused count before
it reads Pi's public live run state. A zero count or released gate needs no live snapshot. Only a successful
snapshot with existing tool rounds restores the saved count.
An unavailable snapshot cannot carry refusals into a later run.
An invalid-settings request skips the marker reset; if settings become valid at
`afterTools`, the earlier marker can cause one extra bounded result scan.
A native context reset or compaction clears the gate episode; closing the host
clears all process-local gate state.

The contribution ports the ordinary capacity monitor to two native generation
hooks. `beforeRequest` observes the request's model context, scans it for
Durable capacity notices, and, when a threshold crossing is due, records the
notice in a task memo before the request. `onYield` delivers a recorded notice
by continuing the run with it as a user message. Because the notice becomes a
committed user entry, the next generation recognizes it and does not repeat it:
a crossing produces at most one checkpoint request and one decision request,
and a replay of the deciding generation reads its own memo instead of
re-deciding.

The conversation document `stash.capacity` holds one episode counter. Ordinary
notices carry `[stash-capacity e=<episode> c=<conversation> ...]`; the scan
matches the current episode and conversation, so a fork never inherits its
parent's latches. `/stash capacity reset` increments the counter, which re-arms
both requests while the old notices remain in the context. Compaction removes
the notices and re-arms the crossing in the ordinary way.

The context observation follows Pi's host method: the newest accepted assistant
message's reported usage (total tokens, or input plus output plus cache reads
and writes) plus a text estimate for the messages after it, against the
context window from `host.services.modelRuntime` for that usage's model, the
stored agent model, or the newest assistant's model. The notice says the
estimate came from reported assistant usage. Without accepted usage, the whole
request text (UTF-16 characters / 4) is the estimate and the notice says so.
Neither form is a safe remaining budget. When the context window is unknown,
the optional `PI_STASH_INTAKE_TOKEN_BUDGET` trigger applies instead; without a
budget, unknown use produces no automatic request. Thresholds, the budget, and
capacity enablement use the same settings declaration as the ordinary hook,
with the native host's agent directory. Native creation replaces the factory's
settings publisher on the captured service-load event bus and releases it through
`host.onClose`; only one publisher remains active for the slice.

### Command and distillation

The contribution registers one `stash` command for agent controls. A native
caller captures its committed model context and source identity before launch,
then uses the same independent-host contract as the ordinary command. The
conversation-scoped `stash.launch` document family retains the first snapshot
under its invocation ID, including after an uncertain admission response. A
retry reuses that source and any captured writer overrides despite later caller
progress or settings changes; a changed hint with the same ID refuses. Explicit
overrides use an input shape that an older reader refuses rather than launching
with workspace defaults. The captured hint is credential-redacted; a digest of
its original bytes binds retries without retaining removed values. This retained
input is not job monitoring. Neither entrypoint creates a distillation task in
the caller. A native input capture failure reports a bounded diagnostic before
launch; it includes redactions found in the input available at that point.

The worker receives validated structured command data with the captured source,
hint, project, branch, source session, and target store. In one native commit it
sets tool-free distillation instructions and records a background
`stash.distill` task in the `stash.distill` conversation document. Repeated
admission with the same invocation ID returns that task; another invocation
cannot replace its input. Generation and publication use the captured values,
not the worker's live workspace or a model-selected destination.

The task commits its complete redacted publication plan in the write checkpoint
before the external write. The replayable writer reacquires the original
identity after a restart between publication and receipt, including supported
body changes, lifecycle changes and archive rotation. The task stores its terminal outcome
in the document and a passive `stash.creation` entry with status and any artifact
id, path, title, or failure message. It also retains the combined input, generated
payload, and published metadata redaction report and safety notice. A completed
artifact includes that notice in its body, even if generation omits input markers.
When generation does not deliver a complete answer, the receipt identifies the
submission failure or assistant stop reason. Stash redacts the full diagnostic
before shortening it. This entry has no model message and starts no follow-up
turn. Native generation retains its normal usage evidence.

The remaining command verbs operate directly on the external store: `get`
activates an artifact and queues the pickup message as the next user input,
`complete`, `release`, `reopen`, and `rotate` run the same lifecycle transitions
as the ordinary command, `capacity [reset|release]` reports the observation and
manages the episode counter, and `help` prints the Durable usage. A pickup
submission is keyed by the command invocation identity, so a retry of one
invocation reuses its submission while a distinct invocation is a distinct
request.

The same command serves the attached terminal's browser: with structured
`data` and no verb it validates one request of the finite union in
`panel-protocol.ts` and answers `{ text, data }`. `recent`, `archive`, and
`preview` answer views and entries through the shared `browser-views.ts`
reads; `pickup`, `close`, `release`, `reopen`, and `rotate` run the same
operations as the verbs and answer their receipt text. `pickup` is the only
request that starts conversation work, with the same invocation-keyed
submission as `get`. The contribution advertises `./operator-panel.ts` as its
`panel` descriptor bound to this command. A malformed request is an error.

Durable differences from the ordinary entrypoint:

- A Durable session has no `/stash` view and no `ctrl+alt+s` shortcut; the
  attached Agent terminal supplies the view through the panel route above.
  Model discovery is `stash_list` and the explicit `get` and lifecycle verbs.
- The source snapshot is committed Durable model context rather than Pi's
  persisted-session projection. Both paths publish through an independent
  native worker with the same independent ownership contract. Native callers do
  not use the ordinary UI admission status.
- Capacity notices are delivered through the generation run's `onYield`
  continuation. A task memo applies only to the same capacity episode and
  committed context head. A retry after compaction or an explicit reset
  evaluates the new boundary.

## Storage

Artifacts live at the effective `stash.dir`, default `<agentDir>/stash/`. Set
`dir` in the machine document or use `PI_STASH_DIR` to override it. Relative
values resolve against the host's agent directory. `PI_SESSION_ID` is host
context, not a machine setting; it supplies a fallback when the session manager
has no session id.

Flat files keep handovers independent of session lifetimes and project checkouts,
with plain-text content available for direct inspection.

Each artifact uses a UTC timestamp and title slug in its filename, with JSON-valued frontmatter and a Markdown body. A bound handover ID or an independent writer's publication ID also includes a UUID. The store provides these guarantees:

- Recognized credentials are replaced with `[REDACTED]` before distillation and at artifact publication, including payload strings and project, branch, and session metadata. Recognized shapes include prefixed provider tokens, JWTs, Bearer and Basic credentials, private key blocks, URL userinfo passwords, and labeled assignments. An unclosed private key block requires an armour body line. Redaction covers the opening marker, armour headers before the body, and the connected body lines, including escaped line breaks in JSON strings. It stops before labelled prose that follows the body. Wrapped token continuations must occupy token-only lines; a next line with ordinary words is preserved. Assignment separators use horizontal whitespace and never consume the next line. Existing artifacts receive no automatic scrub.
- Strong labels such as password, secret, and API key protect whole-line YAML/env assignments and quoted JSON members, including spaced passphrases. Inline bare values protect only the first token when it meets the existing minimum value length and contains a digit or is at least 20 characters long; trailing prose survives. Inline quoted single-token values retain the minimum length rule. Inline multi-word prose survives. Weak labels such as token and cookie retain the digit/length test, not the spaced-passphrase rule. A complete UUID-shaped value in an unquoted, bare inline weak-label colon reference remains intact; equals assignments, whole-line assignments, strong labels, and larger token values retain credential protection. This exception applies to all weak labels, not a particular reference protocol. A true UUID secret in the identical bare inline colon form is indistinguishable from a reference and also remains intact. HTTP URL values remain intact apart from userinfo passwords. A whole-line assignment and prose with the same form are inherently ambiguous; Stash protects that form. A token-only continuation line is also ambiguous and remains protected. This is not a general secret classifier, and values outside the patterns pass through unchanged.
- Writes, checkpoints, body edits, and completion outcomes return a redaction notice when content changes under this policy. The notice reports removed credential spans by count and class, plus bounded surrounding context from fully redacted text with terminal controls escaped. Existing markers do not count as new redactions, and nested matches count once. Collapsed mutation cards show the count and classes; expanded results include the context. Distillation retains input reports independently of the generated artifact, so an omitted marker does not erase the input notice. These safety notices are not progress status.

- Directory mode is enforced as `0700`. Ordinary discovery sweeps regular artifacts to `0600` once per process; reads enforce `0600` per open. Bounded search hardens only the artifacts it opens and leaves any pending whole-store sweep pending.
- Completed temporary files are hard-linked into place. Existing names are never replaced; concurrent same-second writes receive numeric suffixes.
- Lifecycle changes run through Pi's per-file mutation queue, reread the exact regular file with `O_NOFOLLOW | O_NONBLOCK`, preserve unknown frontmatter, write a private dot-hidden temporary file, recheck file identity, and atomically rename the completed revision into place.
- Artifact opens use `O_NONBLOCK` and reject non-regular descriptors before reads or permission changes. A pipe that replaces an artifact after directory discovery is refused without waiting for a peer, including during the initial permission sweep.
- Symlinks are ignored during discovery and reads. Mutation rechecks reject a selected target that is no longer the same regular file. Ordinary Node APIs cannot make the entire ancestor path descriptor-relative, so this is a private same-user local store rather than a claim of immunity to a hostile process replacing directory ancestors.
- New artifacts and reads are capped at 256 KiB. Oversized historical files are rejected without being loaded wholesale.
- Rotation validates the `.trash` subdirectory as a real directory before enforcing `0700`; a symlink is rejected without changing its target. The bounded header read captures the file identity. Rotation first pins that inode with an exclusive hard link at a private, randomly named temporary path inside `.trash`, then verifies its identity before publishing the final archive name. A source replacement at the first link is refused without occupying the archive name; cleanup removes only the temporary link this call created. An exclusive same-filesystem link from the verified temporary path publishes the archive without replacing an existing archive, including concurrent publication. Rotation rechecks the source and archive identities before removing the source. A source replacement after temporary verification leaves the verified archive and replacement source intact when the recheck detects it. A source-removal failure retains the archive and reports its path; no rollback unlinks the final archive name, even if another process replaced it. An interruption or failed temporary cleanup can leave a private dot-hidden temporary link; cleanup failure after publication does not reverse the publication result. Recent listing, browser previews, and rotation verify the header in the same way. Header verification starts with a 16 KiB prefix and extends to the 256 KiB artifact limit only when the header needs more bytes and the artifact fits. A partial line is not a closing delimiter. Rotation still accepts an oversized body when the header closes within the first scan. Without a verified header, the list reports unknown state and rotation refuses.
- Malformed frontmatter falls back to filename metadata instead of hiding other artifacts.

Artifacts are retained until the operator explicitly removes their exact `.md`
files, or rotates them into `.trash`. There is no automatic pruning: continuity
data should not disappear because of an age default or an accidental keypress.
Rotation moves an artifact out of the discoverable store; it is operator-initiated, requires
confirmation in the view, and is recoverable — archived files stay in place
at 0600 under the store's `.trash` directory until the operator moves them back
or removes them. Rotated artifacts are invisible to discovery, listing, pickup,
and lifecycle changes; nothing ever deletes continuity data automatically.

## Browser behavior

Bare `/stash` and `ctrl+alt+s` open the Stashes view below the native
transcript, including while the agent works. The view follows the operator
views convention (`docs/conventions/operator-panels.md`) with this extension's
own frame. The editor draft stays in place and returns when the view closes,
and opening does not stop the agent. Opening, reading, searching, and selecting
do not pick up, create, close, release, reopen, or rotate an artifact; each of
those is its own action, shown in the key row with its key. A second open while
the view opens or shows changes nothing, and a session shutdown closes it. The
shortcut does nothing outside TUI mode; direct commands keep their existing
mode behavior.

The key row at the bottom lists each control as its key and its short label. A
click on a control runs the same action as its key. The keys of this view are
`enter` for pick up or reopen, `a` for a note, `l` to release an active stash,
`o` to close it with an outcome, `c` to copy the resume command, `h` for help,
and `r` to refresh. `/` focuses the search field. `x` opens More for actions
such as rotate; while a text field has focus, `ctrl+n` opens it. Escape
closes More, then leaves the search field or the detail, then cancels a form,
then goes back from a nested view, then closes the browser. PageUp and PageDown
read the detail beside the list, and the expand key gives the view most of the
window.

The view has two scopes. **Recent** loads metadata for the newest 200
artifacts; it reads no bodies. The selected row's body is read on demand, and
moving the selection cancels the outstanding read. `/` focuses the search
field; in Recent it filters the loaded metadata. **Search archive** runs the
bounded `stash_list` search (`search.ts`) over full bodies, so it finds older
records and matches beyond any preview: type the text, then press Enter in the
search field. The status line shows the page's coverage and whether more pages
remain. **Continue** reads the next page and stays available after a page with
no matches, because a partial empty page is not proof of absence. If the store
changes under a held cursor or the cursor is rejected, the previous page stays
visible and marked stale: record actions are unavailable with that reason, and
Refresh restarts the search. No selected item is mutated by a read.

Rows show the date, title, lifecycle glyph (`○` open, `◐` active, `●` closed,
`◈` unknown), lifecycle label, project, and branch. The detail adds the full
id, session, artifact path, timestamps, outcome, and tags, and wraps long lines
so no text is lost to horizontal truncation. Stored terminal and bidi controls
render as inert escape text. Right moves to the detail; at narrow widths it
opens the detail as its own view.

The actions follow the real lifecycle:

- **Pick up** and **Pick up with note…** for open and active records. Pick up
  activates the record and delivers its handover to the session named in the
  frame; the note form sends nothing until its Pick up, and Cancel returns with
  no activation and no message.
- **Close with outcome…** and **Release…** for active records.
- **Reopen…** for closed records, and **Rotate…** for open and closed ones;
  each confirms its effect in a form.
- **Copy resume command** copies `pi "/stash get <id>"` for a new session. It is a
  client clipboard action and changes no record.

A record with an unknown state offers no lifecycle action. A record that is
unreadable, a running action, or stale search results make the record actions
unavailable with the reason. The store remains the final authority on every
transition. **Refresh** reads the newest stashes again or reruns the search
from its first page, then rereads the selected record even when its id is
unchanged; a lifecycle effect rereads it the same way, so the shown preview and
its actions always follow the store. The query, scope, and selection survive leaving and
reopening the view within the session.

The view (`operator-view.ts`) and the reads it shows (`browser-views.ts`) serve
two hosts. Ordinary `/stash` binds them to direct store operations.
The attached Agent terminal opens them through `operator-panel.ts`, a
presentation-only module that routes every read and effect through the host's
`stash` contribution command (see the Durable section above), with the same
forms.

## Files

- `index.ts`: tool registrations, `/stash` and shortcut host, capacity hook, temporary UI status for independent creation admission, and the Durable contribution emission.
- `durable.ts`: the native Durable extension: contribution, tools, capacity hooks and episode document, distillation task and receipt document, and agent commands.
- `params.ts`: shared parameter schemas for both entrypoints.
- `guidance.ts`: shared tool descriptions and model guidance for both entrypoints.
- `capacity.ts`: bounded session-state restoration, context observations, configuration, and latched continuity requests.
- `store.ts`: private filesystem store, revision-checked body edits, shared mutation locks, lifecycle transitions, and the rotation archive.
- `collection.ts`: explicit checkpoint selection, qualified identifiers, provisional labels and bounded provenance.
- `search.ts`: bounded content discovery, stateless collection/inventory-bound continuation, and transformed-field excerpts.
- `list-result.ts`: explicit native output schema and byte-bounded recent records derived from displayed rows.
- `read-result.ts`: bounded terminal-safe artifact text with its complete-file digest on both tool entrypoints.
- `format.ts`: record shape, lifecycle metadata, and Markdown/frontmatter codec.
- `frame.ts`: the view shape of the operator views convention and the ordinary frame: title row, nested views, outcome line, key row, More menu, Escape order and pointer routing, opened in the editor slot.
- `view-parts.ts`: the scrolling reader and the staged form on Pi's editor.
- `operator-view.ts`: the Stashes view (search, scopes, list and detail on Pi's input, list and Markdown components) with its lifecycle forms, over the operations it is given.
- `browser-views.ts`: the recent and archive reads and the on-demand preview read, shared by both hosts.
- `panel-protocol.ts`: the native route's request union and answer readers.
- `operator-panel.ts`: the attached-terminal module over `operator-view.ts` and the request route.
- `display.ts`: pure presentation module for the tool-card renderers; `tool-display.ts` publishes the same records on the ordinary bus.
- `pickup.ts`: self-contained pickup message, operator amendment block, and already-active ownership handoff.
- `distill.ts`: projection serialization, bounded redacted snapshots, prompt building, and payload validation.
- `launch.ts`: structural independent-host contract, provider discovery, captured input validation, and launch requests.
- `redact.ts`: deterministic credential redaction for transcript, references, payloads, and lifecycle outcomes.
- `text.ts`: terminal-safe text and output bounds local to this extension.
- `test-fixtures.mts`: typed model and transcript fixtures, registration capture, and the partial host context for entrypoint tests.
- `durable-fixture.mts`: child-process crash fixture for the Durable replay tests.
- `*.test.mts`: unit, entrypoint, and Durable Harness drive tests.

## Verification

```bash
node --test extensions/stash/*.test.mts
npm test

npm run typecheck

printf '%s\n' '{"id":"commands","type":"get_commands"}' \
  | pi -e . --mode rpc --no-session --offline
```

Native faux-provider tests cover tool-free requests, captured publication
metadata, correction limits, skip and failure receipts, replay-safe admission,
and burst creation without cross-contaminated snapshots. The crash fixture
kills native creation after publication and reopens the SQLite storage; recovery
must preserve the exact artifact without a second generation or publication.
Existing native tool, lifecycle, and capacity tests cover the unchanged paths.

Ordinary entrypoint tests cover RPC selection, pickup, and cancellation without a
custom terminal panel, UI admission status and no-UI silence, concurrent
admission completion and failure, shutdown/reload cleanup with late results,
provider-discovery failures, snapshot immutability across an asynchronous boundary, independent
concurrent calls, and absence of caller model selection, timers, or shutdown
cancellation. Native SessionManager tests exercise omissions and replacements, branch
navigation, summaries, redaction, bounded references, and unchanged raw history.
These controlled checks do not establish real provider quality, fresh host
default selection, or independent host survival after a real caller exits.
Those claims require the host's own checks and an integrated runtime drive.

`npm run typecheck` checks TypeScript against the installed Pi declarations;
it does not establish lifecycle execution. The runtime layer is declared by
the peer dependencies in
`package.json`; verify the installed package versions with `npm ls` before
repeating any version-specific claim.

## Deliberate omission

There is no automatic stash on shutdown or compaction. Capacity thresholds request
agent-authored checkpoints; the hook itself never writes a synthesis or chooses a
continuity path. Context omission and hard-stop control are not part of this slice.
