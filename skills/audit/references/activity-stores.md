# Retained Pi activity stores

Read this reference when an audit needs cross-session tool, model, token, cost,
error, or repetition evidence. Public `agent_inspect` and history readers remain
preferable for one conversation or a selected ancestry. They do not provide a
cross-store windowed aggregate. The collector below closes that boundary without
creating an index or a second activity database.

## Select a collection

Resolve the authorised roots and explicit start-inclusive, end-exclusive instants
first. The defaults are `<agentDir>/sessions`, `<agentSessionsDir>/durable`, and
`<agentSessionsDir>/native`. `PI_AGENT_DIR` selects the agent directory (otherwise
the home directory's `.pi/agent`); `PI_AGENT_SESSIONS_DIR` selects agent storage
(otherwise `<agentDir>/agent-sessions`). Flags override those values. Never infer
that a root exists or contains all work on another machine.

Run from this skill's directory, replacing the example window:

```bash
node scripts/activity.mts --help
node scripts/activity.mts --from 2026-10-20T00:00:00Z --to 2026-10-21T00:00:00Z > out.json
node scripts/activity.mts --resume out.json > next.json
```

Choose the selection that fits the question:

- `--store primary,durable,native` limits discovery to named stores.
- `--source FILE,...` names exact `.jsonl` session files or Durable
  `<storageId>.sqlite` files instead of discovering stores. A `.sqlite` file is
  read as Durable; a `.jsonl` file under `<agentSessionsDir>/native` as native;
  any other `.jsonl` file as primary.
- `--tool NAME,...` limits the tool rows, tool units, nested call counts, and
  repetition section. It does not change response, model, or usage sections.
  Durable `pi.tool` tasks do not name their tool, so `topLevelToolCalls` and
  `nestedToolTasks` for Durable stores stay unfiltered.
- `--model PROVIDER/MODEL,...` limits model rows, response units, and usage
  carriers that name a model. Carriers without a model (tool results, compaction,
  branch summaries, the ledger's tool bucket) are excluded under a model filter.
  Keys use the message `provider` and requested `model`; the ordinary session
  breakdown in Pi keys responses by `responseModel` when present.
- `--groups N` bounds each table of rows; the remainder is one `other` row.
  `--refs N` bounds the references kept per row.

The dependency-free TypeScript collector needs Node with `node:sqlite` and direct
TypeScript execution. It prints bounded JSON to stdout and never writes a report,
registry record, index, or storage record. It has no Pi host import, network
access, recorder, or repair path. A script is necessary here: `jq` does not read
SQLite, and SQLite queries alone do not bound JSONL discovery, partial lines,
memory, and per-store coverage.

## Order, bounds, and continuation

Discovery visits the root and one directory level for JSONL, and only the root
for Durable SQLite. It does not follow symlinks or enter hidden subdirectories.
Each candidate file is examined with `lstat`. A file last modified before the
window cannot hold a record written within it and is counted in
`filesBeforeWindow` without being read. For SQLite, a non-empty `-wal` file also
dates the database; an empty one holds no records. Remaining files are read
newest modification first.

JSONL reads from the end of the file toward its start, so a recent record is
reached before older history consumes the budget. Pi appends session entries in
time order. The read of one file stops at the first activity record older than
the window (`olderRecordStops`). `outOfOrderRecords` counts records whose time is
later than the next record in the file; a non-zero value qualifies that stop rule.
The read covers bytes up to the size seen when the file was first opened.

Durable SQLite is read from a private copy (see the source contract below). The
copied database and WAL bytes count against the byte budget. The copy is read
`tasks` and then `entries`, newest identifier first. SQLite selects candidate rows. The collector checks the first timestamp before
retrieving a single-message entry. For an entry with several messages it checks
each message against the window, within the same record size bound. Only
in-window records consume the record budget. A storage whose copy exceeds the
per-run byte bound is `oversized` and unread; raise `--bytes` to read it. A copy
that does not fit the remaining budget waits for a resumed run.
`rowsScanned` counts the rows examined. Window selection is not indexed, so a
large storage still costs a scan of its rows within the time bound.

Bounds apply to each store in each run. `--help` lists defaults and maximum
multipliers for `--visits`, `--files`, `--bytes`, `--records`, `--recordBytes`,
`--seconds`, `--groups`, and `--refs`. `visits` and `files` bound discovery,
which must stat every candidate to order them. The clock is checked between file
and record operations, not as a hard operating system deadline.

A non-null `continuation` means the collection stopped at a cap. Pass the saved
output file to `--resume` with any new per-run bounds. The continuation binds the
window, filters, reference count, ordered source list, and each source's
identity and position. Window and filter flags are refused with `--resume`.
Each resumed output is cumulative, so the final output equals one complete pass
over the same unchanged sources. Repeat until `continuation` is `null`. The token
holds the pending following response, intervening patch facts, the count of
later selected responses, the size and reference of a pending context head, and
accumulated group totals. A completed source does not retain one item per
response. Reference samples stay bounded. Start a new collection if the
collector refuses a token from an earlier version.

A resumed collection does not count a source twice. `changes` lists sources whose
state moved after the collection first used them:

- a finished source modified afterwards keeps its earlier counts;
- a JSONL file appended after its snapshot excludes the appended records;
- a Durable storage with rows added after its snapshot excludes those rows;
- a JSONL file replaced or truncated keeps earlier counts and stops reading;
- a Durable storage that changed during each of three copies is `changed`, and
  no record from those copies is counted. Counts from a consistent copy in an
  earlier run remain.

Durable task records change state in place. A task that had no `startedAt` when
its storage was read is counted as a missing timestamp, not as a later start.

## Source and unit contract

Verify these contracts against the active installed packages before interpreting
new shapes. Do not add retired-schema readers to make old records appear current.

| Store | Current defining source | Collection |
| --- | --- | --- |
| Primary JSONL | Coding-agent `dist/core/session-manager.js` and `dist/core/usage-totals.js` | `message`, `usage`, `compaction`, `branch_summary`, `custom_message`, `model_change`, and `thinking_level_change` entries by envelope `timestamp` |
| Native JSONL | Same ordinary session format under the agent storage root | Same fields as primary; reported as a separate store |
| Durable | `pi-durable/dist/storage/sqlite/migrations.js`, `dist/harness/generation.js`, `dist/harness/tool.js`, `dist/harness/compaction.js`, `dist/harness/usage.js`, `dist/entries.js` | `<storageId>.sqlite`: `tasks`, `entries` (assistant, tool result, user, system, compaction, reset, and other public kinds whose model is a user message), and `pi.usage` documents; companion `<storageId>.json` catalog is metadata |

The harness catalog layout is defined in `extensions/agent/catalog.ts` in the
owning package. Catalog absence or invalid identity is reported separately and
does not suppress a readable database. Never open the Durable writer factory to
inspect activity: it performs initialisation.

The collector never opens a source database through SQLite. Even a read-only
SQLite open of a WAL database writes beside it: it creates empty `-wal` and
`-shm` files when none exist and updates read marks in `-shm`. Instead, for
each storage the collector:

1. records the identity (device, inode, size, modification and change times) of
   the database, `-wal`, and `-journal` files, opened read-only without
   following links;
2. refuses a non-empty `-journal`, an unfinished rollback;
3. copies the database and a non-empty `-wal` into a new private directory
   under the operating system's temporary directory, outside the source
   directory, and checks the SQLite header of the copied database;
4. compares every identity after the copy, and discards a copy whose source
   changed;
5. opens only the copy with `readOnly`, `query_only`, and a deferred read
   transaction, then removes the private directory.

The `-shm` file is not copied; SQLite rebuilds its index from the copied WAL.
A copy is a consistent snapshot of committed data at that moment. Copies of
different storages are not one atomic machine-wide snapshot. A missing,
truncated, unsupported, or journaled database is unreadable, not an empty store.

Keep these units separate in both per-store rows and totals:

- `topLevelToolCalls`: JSONL assistant `toolCall` blocks; Durable `pi.tool`
  tasks with `input.kind: model`, selected by task `startedAt`. These are calls
  or started tasks, not proof of successful execution.
- `responseToolCalls`: `toolCall` blocks in retained responses of either store.
  Tool rows count `calls` this way, so Durable rows can name the tool.
- `toolResults` and `errorToolResults`: retained tool result messages and those
  with `isError: true`. A result records completion. A non-error result is not
  acceptance of the work, and an error result can be a correct denial.
- `nestedCodemodeCalls` and `nestedErrorCalls`: distinct IDs within each codemode
  result's `details.calls`, and rows with `status: error`. The ordinary host uses
  string IDs; Durable uses numeric IDs. The installed ordinary
  `dist/extensions/codemode/execute.js` and Durable `dist/codemode/codemode.js`
  define those rows. Selected by the parent result timestamp. Missing details,
  malformed rows, and duplicate IDs are separate counters.
- `nestedToolTasks`: Durable `pi.tool` tasks with `input.kind: nested`, selected
  by `startedAt`. This is a cross-check, not another term to add to codemode
  calls. Other tools also use nested tasks; window edges differ.
- `generationStarts` and `compactionStarts`: Durable `pi.generation` and
  `pi.compaction` tasks selected by `startedAt`. They are not provider request
  counters. JSONL does not retain equivalent task starts.
- `modelResponses`, `errorResponses`, `abortedResponses`: retained assistant
  messages, with `stopReason` `error` and `aborted` counted separately. Durable
  uses `model[0]` and its `timestamp`; JSONL uses `message` and the envelope
  timestamp. This is response evidence, not all provider attempts.
- `modelRequests.exactProviderAttempts`: unavailable (`null`). These stores lack
  a complete provider-attempt ledger. Never rename generation starts or response
  records as exact model requests.

Totals add the same unit across stores, never top-level plus nested calls.
They count retained records, not unique execution across copied, converted, or
forked histories. They cover every retained branch in an accepted file, not one
selected ancestry.

## Usage and cost

Every usage figure sums present, finite, non-negative `usage` token fields and
`usage.cost.total`, with `records`, `missing`, `missingTokenFields`, and
`missingCost` beside the sums. Missing is unknown, not zero. `totalTokens` is the
provider's recorded total; reasoning tokens need not be additional tokens.
Recorded cost is nominal model metadata, not an invoice or subscription charge.
Printed costs are rounded to nine decimal places.

The `usage` section keeps categories apart:

- `responseOnly`: assistant message usage in the window. Model rows use it.
- `otherCarriers`: other windowed carriers. `toolResults` is tool result message
  usage in either store. JSONL adds `usage:<kind>` entries (for example
  `usage:cache_warm`), `compaction`, and `branchSummary` entry usage.
- `withoutUsage`: compaction or branch summary entries that record no usage.
- `windowedRecorded`: the sum of the categories above.
- `unavailableInWindow`: Durable compaction usage and Durable nested tool usage.
  Their writers add them only to the conversation `pi.usage` ledger and, for
  nested calls, a task document that retires with its task.
- `ledger`: the current `pi.usage` document of each conversation in storages
  that had windowed records, grouped by model and by tool. It is a lifetime total,
  not windowed, and never part of `windowedRecorded`. A ledger whose newest
  revision is a delta is counted in `ledgerUnsupported` instead of being applied.

The categories are disjoint by their defining writers. Ordinary
`getUsageCostBreakdown` in `usage-totals.js` sums assistant messages, `usage`
entries, tool result usage, and compaction or branch summary usage without
overlap. Durable `recordUsage` adds each response, tool result, nested call, and
compaction summary once, in the commit that writes it. A forked Durable
conversation starts with an empty ledger (`fork: initial`). Copied JSONL history
can still repeat records across files; do not present totals as unique spend.

## Cache and context

The `cache` and `context` sections use model messages, not raw task inputs. Both
walk one conversation at a time: one JSONL file, or one Durable conversation.
Storage order decides sequence; timestamps do not reorder records. Ordinary JSONL
entries carry `id` and `parentId`, so the walk follows a parent chain and stops at
a recorded branch discontinuity. Durable entries use entry identifiers and reset
records as barriers. Never infer a sibling, a missing parent, or a contiguous
branch from timestamp order.

Separate runs over adjoining time windows cannot recover a pair, patch, or
context weight that spans those windows. Adding their totals will not restore
that attribution. A continuation of the same collection keeps its pending
observations. `--groups` limits displayed rows, not the observations used to
calculate the totals. `attributionGaps` counts breaks of an active walk at a
known boundary or unreadable record; it does not count omitted responses.
These figures are not provider wire counts or billing.

### Cache

`cache.responses` counts every selected retained assistant response. The token
sums add each present, non-negative, finite input, output, cache-read and
cache-write field, whatever the stop reason. An aborted or failed response with recorded usage
therefore contributes to the sums and can serve as a predecessor. `cacheHitRatio`
is `cacheRead / (input + cacheRead + cacheWrite)` over the summed prompt fields.
The ratio is null when the denominator is zero or any selected response lacks a
prompt field. The known token sums remain visible. `usageMissing` counts
responses with at least one missing prompt field; `outputMissing` counts missing
output fields.

A pair consists of two consecutive assistant responses on a contiguous path in
one conversation, with the same requested provider/model. `cache.following`
counts comparable pairs before the 20,000-token threshold. The pair does not form, and is not counted as
following, when any of these holds:

- the earlier or present response lacks one of the three prompt fields;
- another model response lies between them, even when a model filter excludes it;
- a branch discontinuity, Durable reset, or unreadable link lies between them.

An eligible following response has an earlier prompt above 20,000 tokens. It is a
hit when present `cacheRead` is at least half that prompt. It is a break when
`cacheRead` is below half and present `input + cacheWrite` is above 10,000. The
remaining eligible pairs are `other`.

`cache.models` reports, per provider/model, `responses`, the sums, `following`,
`eligible`, `hits`, `breaks`, and `other`. `hitRebilled` sums the later response's
`input + cacheWrite` across hits. It includes new input as well as any re-bill
of an earlier prompt; the retained usage does not separate them. `rebilled`
still sums only breaks, and `breakCost` still covers only breaks. The report
totals and the aggregate for undisplayed models use the same fields.
`cache.causes` groups breaks by model and cause. Observed events between the two
responses, in storage order, produce these cause labels:

- `compaction`;
- `model` and `thinking` changes;
- `sections:<names>` for a system prompt patch, or `sections:many` above six
  section names;
- `toolsAdded` and `toolsRemoved`;
- otherwise the idle bucket from the earlier response end.

The idle bucket needs both response timestamps, the earlier `durationMs`, and a
non-negative gap. Without them it is `idle:unknown`. Otherwise it is
`idle:<5m`, `idle:5-60m`, or `idle:>60m`.

A cause label can combine events in that fixed order. Each cause row carries its
model, break count, re-billed `input + cacheWrite` tokens, recorded cost, and
sample references to the breaking responses. Break cost adds the recorded
`cost.input + cost.cacheWrite`; a missing part increments `costMissing` instead.
`cache.patches` counts each selected response after an observed patch once per
patch type, even the first response or one without usage (`following`). Only a
comparable earlier prompt above the threshold increments `eligible`. Its outcome
increments `hits`, `breaks`, or `other`. More than six distinct section names
between responses produces one `sections:many` row, not individual section rows.
Each patch row samples its breaking responses.

A break is an inference about prompt reuse, not proof of a cause or proof that a
retry happened. A provider can miss its cache without a recorded local event; an
observed event can coincide with a hit. A missing branch or retry record does not
prove that no branch or retry occurred. Costs are recorded model metadata, not
provider wire charges or billing.

### Context

`context` measures retained inputs on a contiguous path in one JSONL file or
Durable conversation, up to a compaction, reset, or the end of that path. Each
row reports `count`, text `chars` (UTF-16 code units), `images` for image blocks,
and `weight`. Weight is `chars` times the number of later assistant
responses that match the selected model filter in the same episode. A later
response is not counted when a model filter excludes it. `share` is the row's
part of `totalWeight`.

Rows are `tool:<name>` for tool results, `user` for user messages,
`custom:<type>` for ordinary extension custom messages, `custom:<kind>` for an
arbitrary public Durable entry whose model is a user message, and
`bashExecution` for retained shell command and output text. A
`bashExecution` row counts only entries that are not excluded from model
context. Raw Durable task inputs are never measured. A compaction or branch
summary is not counted as an input. A Durable reset with handoff text has a
`reset` row for its user message in the new episode. Each input adds one to
`count`. Its image blocks add to `images`, not to characters or weight.

The `head` row measures the fixed part of an observed episode. It uses the
leading system message of a JSONL session, or the `systemMessage` snapshot on
a JSONL `compaction` entry. In Durable it uses the first `pi.system` message
before any assistant response at the start of the conversation or after a head
marker, such as a compaction or reset. A Durable baseline that explicitly omits the earlier system entries it
supersedes also identifies a head. Later positional patches remain cache
observations, not additions to the fixed head.

Each identified head adds one to `count`. Its `chars` sum the string values in
`sections` and the compact JSON length of each named declaration in `toolsAdded`.
The size excludes section keys, unsectioned system content, and tool removals. The row has no images. Each later selected assistant
response in the observed episode adds that size once to `weight`. If the date
window or an unreadable link hides the head, the collector does not infer it
from a later patch.

Input text, head text, tool declarations, tool output, command text, and command
output are measured and discarded; only counts, sizes, kinds, and references
appear in the report.

The collector cannot detect which retained inputs a request hook removed or
replaced. It does not measure transient hook output, replacement summaries,
image token cost, or prompt text added during provider rendering. Those can
change the actual prompt without changing a retained input's length.

The reverse walk follows parent identifiers and stops at a recorded branch
discontinuity or an unreadable intervening record. It never crosses inferred
siblings, so a response on one sibling branch adds no weight to the other branch.
In an ordinary JSONL file, every stored entry has an identifier and a parent,
including bookkeeping entries. A Durable reset separates episodes in storage
order even when it has no model or timestamp; no dated reference is fabricated
for it.

`--tool` limits tool result rows and removes excluded results from the weight
denominator. It does not change the response count. `--model` limits the
downstream responses that add weight, but retains all input rows.

## Rows, references, and repetition

`sessions.rows` gives per JSONL session file or Durable conversation its model
responses, top-level tool calls, error results, nested calls, `responseCost` and
`otherCost` (recorded nominal cost from responses and from other windowed
carriers, with counts of records with and without cost), first and last record
instants, `firstRef`, and the newest `refs`. Rows are ordered by response cost.
Use them to find the sessions that consumed work, then follow `firstRef` or a
reference into the sequence. Cost is never divided among tools.

`tools.rows` gives per tool `calls`, `results`, `errorResults`, `nestedCalls`,
`nestedErrors`, `repeatedCalls`, and `callsAfterError`, with `errorRefs` and
`callRefs`. `models.rows` gives per model response counts, response usage,
`errorRefs`, and `refs`. Each list keeps the newest references by record time.
A reference is a route to one exact record:

- JSONL: `{ file, byte, entryId, at }`. Find the line with
  `rg -n -m 1 -F '"id":"<entryId>"' <file>`, then read that line. `byte` is the
  line's start offset. An entry without `id` has `entryId: null`.
- Durable: `{ sessionId, entryId, at }`, where `sessionId` is
  `<storageId>:<conversationId>`. Read it with `agent_inspect` using that
  `sessionId`, `view: exact`, `entryId`, and `offset: 0`. The root conversation
  also accepts the bare storage ID.

`repetition` is observed repetition, not waste. Within one session (one JSONL
file, or one Durable conversation), it groups top-level calls by a fingerprint of
the tool name and canonical arguments. The fingerprint is a truncated SHA-256
digest; arguments are never printed. `repeatedCalls` is calls beyond the first
per group. `callsAfterError` counts identical calls made after an identical call
whose result was an error. Calls from one response share a time, so they are not
counted as after each other. Nested codemode calls are excluded because their
rows keep only truncated argument previews. `callsWithoutResult` and
`resultsWithoutCall` report pairs split by the window or by unfinished work.

A repeated read can be justified, a retry can be correct, and an error can be a
designed denial or timeout. Decide waste, timing, or cause only from the exact
records and their own evidence. The collector does not attribute response usage
to the tools those responses called.

## Coverage and reconciliation

Each store reports directories and candidate files visited, files before the
window, files read, skipped or unreadable, ignored directory entries, skipped
directories, companion catalog reads and failures, bytes, records, rows scanned,
malformed and unsupported records, missing timestamps, outside-window records,
older-record stops, out-of-order records, files changed during a read, trailing
fragments, ledger documents, runs, and caps reached in the latest run. `sources`
counts the frozen source list by state: `done`, `partial`, `pending`,
`unreadable`, `changed`, `oversized`. A failed read can retain an already-read
prefix; its aggregate remains partial. SQLite bytes are copied database, WAL, and
catalog bytes, including copies discarded after a change. An oversized record is
skipped after its length is known. `discoveryComplete` covers the declared depth only; a discovery cap
leaves the undiscovered remainder unknown, never zero. `complete` is true only
when discovery finished and no source is pending or partial. This marks the
end of the scan, not full coverage. Read `unreadableSources` beside `complete`:
it counts file and directory access failures across the selected stores, not
unvisited, skipped, or pending sources. Catalog failures are reported separately.

When the audit's verification rule calls for a second pass on a collector
figure, reconcile against an independent read of the same records:

- Open one exact reference from the row that carries the figure and confirm the
  record's kind, tool or model, error state, and time.
- For a Durable count, run a bounded read-only query on the named storage with
  the same window, for example:

```sql
SELECT count(*) AS model_tool_tasks
FROM (SELECT record FROM tasks ORDER BY id DESC LIMIT 100000)
WHERE json_extract(record, '$.kind') = 'pi.tool'
  AND json_extract(record, '$.input.kind') = 'model'
  AND json_extract(record, '$.startedAt') >= :from_ms
  AND json_extract(record, '$.startedAt') < :to_ms;
```

- For a JSONL count, rerun the collector with `--source` naming that file and
  compare it with one `jq` count over the same file and window, for example
  `jq -n '[inputs | select(.type == "message" and .message.role == "toolResult"
  and .timestamp >= "FROM" and .timestamp < "TO")] | length' FILE`. Pi writes
  envelope timestamps with `toISOString`, so equal-format instants compare as text.

A direct query corroborates extraction and arithmetic, not independent event
instrumentation. Preserve sample limits. Report unavailable dimensions instead
of repairing live stores or requiring registry writes.
