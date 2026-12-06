# Retained Pi activity stores

Use the bounded collector for cross-session tool, model, token, cost, error or
repetition evidence. For one conversation or a selected ancestry, prefer
`agent_inspect` or the history readers. Audit retained activity, not provider
traffic or billing.

## Contents

- [Select a collection](#select-a-collection)
- [Order, bounds, and continuation](#order-bounds-and-continuation)
- [Source and unit contract](#source-and-unit-contract)
- [Usage and cost](#usage-and-cost)
- [Cache and context](#cache-and-context)
- [Rows, references, and repetition](#rows-references-and-repetition)
- [Coverage and reconciliation](#coverage-and-reconciliation)

## Select a collection

Resolve authorised roots and the window `[from, to)` before reading. Supply ISO
instants with a timezone. Run from the skill directory with Node that supports
`node:sqlite` and direct TypeScript execution. Replace the example dates and write
output only to an authorised working location:

```bash
node scripts/activity.mts --help
node scripts/activity.mts --from 2026-10-20T00:00:00Z --to 2026-10-21T00:00:00Z > out.json
node scripts/activity.mts --resume out.json > next.json
```

- `--agent-dir` overrides `PI_AGENT_DIR` (default `.pi/agent` under the user's home).
  `--agent-sessions-dir` overrides `PI_AGENT_SESSIONS_DIR` (default `<agentDir>/agent-sessions`). The
  three roots are `<agentDir>/sessions`, `<agentSessionsDir>/durable` and
  `<agentSessionsDir>/native`. A default path does not prove a store exists.
- `--store primary,durable,native` selects stores. `--source FILE,...` selects
  exact inputs instead of discovering files. `.sqlite` is Durable;
  `.jsonl` under the native root is native; other `.jsonl` is primary.
- `--tool NAME,...` limits tool rows, tool units, codemode counts and repetition,
  not response, model or usage totals. Durable task counts (`topLevelToolCalls`,
  `nestedToolTasks`) remain unfiltered because those tasks do not name the tool.
- `--model PROVIDER/MODEL,...` limits response and usage rows by the requested
  model, not `responseModel` as in Pi's ordinary response breakdown. It excludes
  usage carriers with no model, including the tool bucket of the Durable ledger.
- `--groups N` caps displayed rows and combines the remainder in `other` where
  applicable. `--refs N` caps sample references per row.

The collector emits bounded JSON, not raw prompts, command or tool arguments,
outputs or declarations. It has no network, index, recorder or store-write path.
Keep the saved output private: source paths, references and continuation data
are also audit evidence, not material for publication.

## Order, bounds, and continuation

Set per-store, per-run limits with `--visits`, `--files`, `--bytes`, `--records`,
`--recordBytes`, `--seconds`, `--groups` and `--refs` (defaults and maxima in
`--help`). The clock is checked between operations, not an OS deadline. Discovery
checks a root and at most one subdirectory level for JSONL, only the root for
SQLite. It skips symlinks and hidden subdirectories. The scan orders candidates
by modification time and sets aside files older than the window, using a non-empty
WAL's time as well for Durable. `filesBeforeWindow` is not an inspected record count.

- JSONL: scan newest records first within the file size at open. It stops at
  the first activity record older than the window (`olderRecordStops`); qualify
  that assumption if `outOfOrderRecords` is non-zero.
- SQLite: scan `tasks` then `entries` newest ID first on the private copy.
  Relevant records and messages are checked against the window; only in-window
  records spend the record budget. `rowsScanned` can be much larger because the
  window filter is not indexed. Database and WAL copies spend the byte budget.
  A copy that exceeds the whole run's bound is `oversized`; use a larger bound
  in a new targeted collection. A copy that only exceeds the remaining budget
  waits for another run.

Resume from the newest saved output when `continuation` is non-null and the
chosen audit bounds permit it. Pass only `--resume` and allowed bounds; the
continuation fixes selection, reference count, source order and scan positions.
Outputs are cumulative: do not add pages together. A discovery cap leaves
undiscovered sources outside the continuation. Start over if the collector
refuses a token from an earlier version.

Read `changes` before interpreting a resumed collection. Appends or later IDs
outside a source's snapshot are excluded. A changed finished source keeps its
prior counts; a replaced or truncated JSONL file keeps its read prefix and stops.
A Durable database that changes during all copy attempts yields no records from
those attempts. Durable tasks change state in place; an observed missing
`startedAt` is not evidence of a later start.

## Source and unit contract

Use current installed source contracts for unfamiliar shapes, not retired-schema
readers. The stores are reported separately:

| Store | Current source | Retained data |
|---|---|---|
| Primary and native JSONL | Coding-agent `dist/core/session-manager.js`, `dist/core/usage-totals.js` | Ordinary session entries selected by envelope `timestamp`: `message`, `usage`, `compaction`, `branch_summary`, `custom_message`, `model_change`, `thinking_level_change`. |
| Durable | `pi-durable/dist/storage/sqlite/migrations.js`, `dist/entries.js` and `dist/harness/{generation,tool,compaction,usage}.js` | `<storageId>.sqlite` `tasks`, `entries` (public assistant, tool result, user, system, compaction, reset and other user-message kinds), and `pi.usage` documents. |

Durable companion `<storageId>.json` data is catalog metadata (`extensions/agent/catalog.ts`),
not activity. A missing or invalid catalog does not suppress a readable database.
Never call the writer factory or open a source database through SQLite, even
read-only: SQLite can create or update WAL companions. The collector opens files
without following links, refuses a non-empty rollback journal, and copies the
database and non-empty WAL into a private directory. It checks the header and
source identities before admitting a copy, uses a read-only transaction on the
copy, and removes it. It does not copy `-shm`. Each copy is a separate snapshot;
there is no atomic machine-wide view. Unreadable is not empty.

| Unit | What it counts |
|---|---|
| `topLevelToolCalls` | JSONL assistant `toolCall` blocks; Durable `pi.tool` tasks with `input.kind: model`, by `startedAt`. |
| `responseToolCalls` | `toolCall` blocks in retained assistant responses. Tool row `calls` use this unit, including in Durable. |
| `toolResults`, `errorToolResults` | Retained result messages and those with `isError: true`. Neither result state establishes task acceptance. |
| `nestedCodemodeCalls`, `nestedErrorCalls` | Distinct IDs and `status: error` in a codemode result's `details.calls`, by the parent result timestamp. IDs are strings in ordinary (`dist/extensions/codemode/execute.js`) and numbers in Durable (`dist/codemode/codemode.js`). Keep missing, malformed and duplicate cases separate. |
| `nestedToolTasks` | Durable `pi.tool` tasks with `input.kind: nested`, by `startedAt`. They include other tools and use a different window edge from codemode results. Do not add these counts. |
| `generationStarts`, `compactionStarts` | Durable `pi.generation` and `pi.compaction` task `startedAt`; no equivalent starts in JSONL. |
| `modelResponses`, `errorResponses`, `abortedResponses` | Retained assistant messages with `stopReason: error` and `aborted` counted separately. Use Durable `model[0].timestamp` or JSONL `message` with envelope `timestamp`. |
| `modelRequests.exactProviderAttempts` | Unavailable (`null`). Task starts and retained responses are not exact provider attempts. |

Add only like units across stores. An accepted file can contain multiple
retained branches. Copies, conversions and forks can repeat records; these are
not counts of unique executions or of one selected ancestry.

## Usage and cost

Sum only present, finite, non-negative usage fields. Check `records`, `missing`,
`missingTokenFields` and `missingCost`; missing is unknown. `totalTokens` is the
recorded provider total, not a basis to add reasoning tokens again. Cost is
nominal model metadata, not billing or per-tool allocation.

- `responseOnly`: assistant usage in the window; also used in model rows.
- `otherCarriers`: tool result usage, plus JSONL `usage:<kind>` (such as cache
  warm), `compaction` and `branchSummary`. `withoutUsage` counts compaction and
  branch summaries with no usage.
- `windowedRecorded`: recorded response and other carrier usage in the window.
  These carriers are disjoint within a source. `unavailableInWindow` identifies
  Durable compaction and nested tool usage, which have no windowed carrier here.
- `ledger`: lifetime `pi.usage` snapshots for Durable conversations in storages
  with windowed records, grouped by model or tool. Never add this to windowed
  totals. A newest revision that is only a delta is `ledgerUnsupported`, not an
  applied total.

## Cache and context

These sections use retained messages, not raw task inputs, and follow storage
order within one JSONL file or Durable conversation. JSONL follows `id`/`parentId`;
Durable uses entry IDs and reset barriers. A recorded break or unreadable link
interrupts attribution. Do not infer siblings or reorder by timestamp.
`attributionGaps` counts breaks in active walks, not omitted responses. Adjacent
window totals do not recover a pair, patch or weight crossing a window boundary;
continuations of the same collection retain pending attribution.

### Cache

`cacheHitRatio` is the sum of `cacheRead` divided by the sum of `input + cacheRead
+ cacheWrite`. It is null for a zero denominator or any selected response missing
a prompt field. Present input, output and cache tokens still count, even for failed
or aborted responses. `usageMissing` and `outputMissing` track gaps.

- `following`: consecutive assistant responses on a contiguous path with the same
  requested provider/model and all three prompt fields on both sides. A model
  response between them breaks the pair even if the filter excludes it.
- `eligible`: following pairs where the earlier prompt exceeds 20,000 tokens.
  A `hit` reads at least half that prompt from cache. A `break` reads less than
  half and has later `input + cacheWrite` above 10,000. The rest are `other`.
  `cache.models` splits these counts and sums by provider/model.
- `hitRebilled` and `rebilled`: later `input + cacheWrite` on hits and breaks,
  respectively. The figures do not separate new input from re-billed input.
  `breakCost` sums recorded input and cache-write cost on breaks; check missing cost.
- `cache.causes`: groups breaks by observed compaction, model or thinking change,
  system sections, added or removed tools, or an idle bucket. Idle uses the earlier
  response end (`timestamp` plus `durationMs`) and the later response timestamp;
  missing or negative gaps give `idle:unknown`, otherwise `<5m`, `5-60m`, `>60m`.
  Rows include break counts, later input and cache-write totals, cost and sample
  references. Coincidence does not establish causation, a retry or provider charges.
- `cache.patches`: one `following` count per selected response per observed patch
  type, even without a comparable earlier response. `eligible` and outcome
  counts still use the pair criteria. More than six distinct section names
  between responses become `sections:many` rather than separate section rows.

### Context

Rows count retained inputs within an episode up to compaction, reset or the end
of the path. `chars` are UTF-16 code units; image blocks count separately.
`weight = chars × later selected responses` for each input in its episode;
`share` divides the row weight by `totalWeight`. `--model` selects those downstream
responses without filtering input rows. `--tool` excludes nonmatching tool-result
rows from weight without changing the response count.

Rows cover `tool:<name>` results, `user` messages, custom user messages by ordinary
`custom:<type>` or Durable `custom:<kind>`, in-context `bashExecution` command and
output, and a new-episode `reset` handoff. Compaction and branch summaries are not
inputs. A Durable reset is a barrier even without a timestamp or message.

`head` counts an observed fixed system head: the leading JSONL system message or
compaction `systemMessage` snapshot; the first Durable `pi.system` before a
response at episode start or after a head marker; or a Durable baseline that
explicitly supersedes earlier system entries. Size is string values in `sections`
plus compact JSON length of named declarations in `toolsAdded`. Exclude section
keys, unsectioned content and tool removals. Positional patches are not heads;
do not reconstruct an unobserved head. Retained characters and image counts do
not measure provider prompt tokens, request-hook changes or rendering overhead.

## Rows, references, and repetition

Use `sessions.rows` to locate sessions by response cost, then `firstRef` or a
sample in `refs` for exact evidence. These rows include first and last activity,
response and other recorded cost with missing counts, calls and results.
`tools.rows` and `models.rows` carry their own counts and newest call, error or
response references as applicable. Never allocate response usage to called tools.

- JSONL `{ file, byte, entryId, at }`: read one bounded line from the recorded
  start `byte` of the accepted file or its fixed copy. Check `entryId` if present
  and confirm the timestamp. If identity changed, verify the reference or report
  it unavailable; do not substitute a different record.
- Durable `{ sessionId, entryId, at }`: use `agent_inspect` with the recorded
  `<storageId>:<conversationId>`, `view: exact`, `entryId`, and `offset: 0`.
  The root also accepts the bare storage ID.

`repetition` groups tool name and canonical arguments by a truncated hash within
one JSONL session file or Durable conversation. Arguments never appear in the
report. `repeatedCalls` counts beyond the first; `callsAfterError` requires an
identical call after the earlier error result. Calls from one response are not
ordered after one another. Nested codemode previews do not qualify.
`callsWithoutResult` and `resultsWithoutCall` can reflect the window or unfinished
work. Decide waste, legitimacy or cause from exact records, not repetition alone.

## Coverage and reconciliation

Report each store's discovered, read, skipped, malformed and unavailable inputs
and the limits reached. Include bytes, records or rows scanned, timestamp gaps,
trailing fragments and catalog failures where relevant. `sources` distinguishes
`done`, `partial`, `pending`, `unreadable`, `changed` and `oversized`; a failed read
can retain a partial prefix. `discoveryComplete` covers only the stated depth.
`complete` means discovery finished and no source is `pending` or `partial`, not
that all sources were read. Read it beside `unreadableSources` (access failures,
not unvisited sources or catalog failures) and the other source states.

For a second pass when the skill calls for one, confirm an exact reference's
kind, time, tool/model and error status. For counts, keep the same window,
source and unit. Query only an existing authorised, consistent private SQLite
copy; never query the live database. Bound the candidate rows before filtering:

```sql
SELECT count(*) AS model_tool_tasks
FROM (SELECT record FROM tasks ORDER BY id DESC LIMIT 100000)
WHERE json_extract(record, '$.kind') = 'pi.tool'
  AND json_extract(record, '$.input.kind') = 'model'
  AND json_extract(record, '$.startedAt') >= :from_ms
  AND json_extract(record, '$.startedAt') < :to_ms;
```

For JSONL, use `--source` and compare the same authorised bytes with a streaming
count. Use an immutable capture or a fixed prefix that ends at a complete line;
use UTC ISO instants in the same `toISOString` format as the envelope:

```bash
head -c "$snapshot_bytes" "$file" | jq -n --arg from "$from" --arg to "$to" '
  reduce inputs as $e (0;
    if $e.type == "message" and $e.message.role == "toolResult"
      and $e.timestamp >= $from and $e.timestamp < $to then . + 1 else . end)'
```

Report input caps and mismatches. A query on fewer records corroborates only that
sample. A direct query checks extraction and arithmetic, not independent event
instrumentation. If no safe matched sample exists, report that evidence gap.
