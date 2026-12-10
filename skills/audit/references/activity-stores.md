# Retained Pi activity collector

`scripts/activity.mts` reads retained session stores for one window and emits
bounded JSON aggregates with exact references. It never emits prompts, tool
arguments or outputs, and it has no network, index or store-write path. Keep its
output private: paths, references and continuation data are audit evidence.

## Run

Supply a half-open window `[from, to)` as ISO instants with a zone. Write output
only to an authorised working location.

```bash
node scripts/activity.mts --help
node scripts/activity.mts --from 2026-10-20T00:00:00Z --to 2026-10-21T00:00:00Z > out.json
node scripts/activity.mts --resume out.json > next.json
```

- Roots: `<agentDir>/sessions` (primary JSONL), `<agentSessionsDir>/durable`
  (SQLite) and `<agentSessionsDir>/native` (JSONL). `--agent-dir` and
  `--agent-sessions-dir` override `PI_AGENT_DIR` and `PI_AGENT_SESSIONS_DIR`.
- `--store` selects stores; `--source FILE,...` selects exact files instead.
- `--tool` limits tool rows, tool units and repetition, not response or usage
  totals. `--model PROVIDER/MODEL` limits response and usage rows.
- Bounds per store and run: `--visits`, `--files`, `--bytes`, `--records`,
  `--recordBytes`, `--seconds`; `--groups` caps rows per section and `--refs`
  caps sample references per row.

When `continuation` is non-null, resume from the newest output with `--resume`
and run bounds only. The continuation fixes the window, filters, sources, scan
positions, reference count and row cap; a new `--groups` replaces the cap.
Outputs are cumulative, so never add pages. `capsReached` lists every bound any
run reached. Read `changes` first: records appended after a source's snapshot
are excluded and a replaced file keeps only its read prefix.

## Read safety

The collector copies a Durable database and non-empty WAL into a private
directory and reads the copy; it never opens a live database through SQLite,
which could write WAL companions. Do the same for any manual check.

## Units

| Unit | Counts |
| --- | --- |
| `topLevelToolCalls` | JSONL assistant `toolCall` blocks; Durable `pi.tool` tasks with `input.kind: model` |
| `responseToolCalls` | `toolCall` blocks in retained responses; tool row `calls` use this unit |
| `toolResults`, `errorToolResults` | Result messages, and those with `isError: true`; neither is acceptance |
| `nestedCodemodeCalls`, `nestedErrorCalls` | Distinct IDs in a codemode result's `details.calls` |
| `nestedToolTasks` | Durable `pi.tool` tasks with `input.kind: nested`; do not add to the codemode count |
| `generationStarts`, `compactionStarts` | Durable task starts; JSONL has none |
| `modelResponses`, `errorResponses`, `abortedResponses` | Retained assistant messages by `stopReason` |

Exact provider attempts are unavailable (`null`). Add only like units across
stores; copies, conversions and forks can repeat records.

## Sections

- `usage`: present, finite fields only; check `missing` counts. Cost is nominal
  model metadata, not billing. `ledger` holds lifetime Durable snapshots; never
  add it to windowed totals.
- `cache`: consecutive responses of one model on a contiguous path. A pair is
  eligible above 20,000 prompt tokens; a hit reads at least half from cache, a
  break reads less and writes more than 10,000. `causes` groups breaks by the
  change observed between them; coincidence is not causation.
- `context`: retained input characters times later responses in the same
  episode, per input kind, plus the observed system `head`. Not provider tokens.
- `repetition`: identical tool name and arguments within one session, by hash.
  Decide waste from exact records, not from repetition.
- `skills`: explicit `/skill:` commands (user messages that open with a skill
  block) and model `read` calls of a `SKILL.md`, by skill directory. Reads inside
  codemode are not counted.
- `sessions`, `tools`, `models`: rows with newest references. Never allocate
  response usage to tools.

## References

- JSONL `{ file, byte, entryId, at }`: read one bounded line from `byte` of the
  same file and confirm `entryId` and time. If the file changed, report the
  reference unavailable; do not substitute another record.
- Durable `{ sessionId, entryId, at }`: `agent_inspect` with that session ID,
  `view: exact`, `entryId`, and `offset: 0`.

## Coverage and second checks

Per store, `sources` separates `done`, `partial`, `pending`, `unreadable`,
`changed` and `oversized`. `complete` means discovery finished and nothing is
pending or partial; read it beside `unreadableSources`. Discovery reaches one
subdirectory level for JSONL and the root for SQLite.

For a second check of a count, query a private SQLite copy with a bounded row
set, for example:

```sql
SELECT count(*) FROM (SELECT record FROM tasks ORDER BY id DESC LIMIT 100000)
WHERE json_extract(record, '$.kind') = 'pi.tool'
  AND json_extract(record, '$.input.kind') = 'model'
  AND json_extract(record, '$.startedAt') >= :from_ms
  AND json_extract(record, '$.startedAt') < :to_ms;
```

For JSONL, stream a fixed prefix that ends at a complete line through `jq` with
the same window. A check over fewer records corroborates only that sample.
