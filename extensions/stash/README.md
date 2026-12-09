# Stash

Stash saves a self-contained Markdown handover for a fresh session. It keeps the artifact outside the session and project checkout. A working checkpoint is provisional material, not a pickup request or durable memory.

| Tool | Use |
|---|---|
| `stash_write` | Save a handover, or use `checkpoint: true` to preserve provisional work. |
| `stash_preview` | Render the write arguments without saving. Check the complete redacted draft in the structured `markdown` field, including tags and file references. The ID and time are placeholders. Submit the same arguments after review. |
| `stash_list` | List recent artifacts or search their content. |
| `stash_read` | Read an artifact without activating it. The result includes the digest of the complete file. Continue a truncated or control-escaped read through its file path. |
| `stash_edit` | Replace exact passages in a handover body using its current digest. |
| `stash_complete` | Close an open or active handover with a concrete outcome, including after a read without pickup. |
| `stash_rotate` | On operator direction, move a stale open or closed handover to the recoverable `.trash` archive. |

## Lifecycle

```text
/stash                          browse handovers (also Ctrl+Alt+S in the TUI)
/stash new [--thread <id>] <hint> create a handover in an independent session
/stash get <id> [note]           pick up a handover, optionally with a new operator note
/stash complete <id> <outcome>   close an open or active handover
/stash release <id>              return an active handover to open
/stash reopen <id>               return a closed handover to open
/stash rotate <id>               archive an open or closed handover
/stash help                      show usage
```

Use a full ID or a unique prefix. For pickup in a fresh session, run `pi "/stash get <id>"`. A write does not supersede, close, or otherwise change an earlier handover.

On an explicit request for fresh pickup, the agent verifies the project directory recorded by `stash_read` and uses it as `cwd` for its own `rex_terminal` split with `shell: "none"` and `command: ["pi", "/stash get <full-id>"]`. It verifies pickup there and never sends input to an existing pane.

Pickup changes `open` to `active` and sends the full handover as one user message. In a busy ordinary session the message waits: it queues behind a running agent, or Stash holds it while Pi accepts no message, as during a manual compaction, and sends it once when the session is idle. A notice confirms the pickup when the message starts in the conversation. On an already active handover it reports the prior activation and supersedes the prior session's claim. Activity is not a lock. Pickup leaves the working directory unchanged and reports a mismatch with the recorded project. A supplied note precedes the artifact, takes precedence on conflict and is not saved to the artifact. Closure records the outcome without deleting the artifact or overwriting an earlier outcome. Reopen deliberately before pickup or edits of a closed handover. Release removes the activation timestamp; reopen removes the closure fields. Unknown state refuses every lifecycle change.

### Operator source reference

An ordinary `stash_write` or `/stash new` requests a source receipt before its first await. Use `threadId` or `/stash new --thread <id>` to select a thread explicitly. Without a valid receipt, the handover has no verified references. Checkpoints and previews do not request capture. Stash authenticates the source, optional thread and published handover ID with the store's `.handover-key`; it does not authenticate the editable summary. Only ordinary pickup checks and presents the references and emits verified pickup. See the [handover continuity contract](../../docs/conventions/handover-continuity.md) for source scope, events, and successor rights.

Ordinary successful handover writes, reads, edits, and pickups report the handover ID and title through the [work reference convention](../../docs/conventions/work-references.md). Checkpoints and native tools do not emit those events.

## Recover a checkpoint

Use `stash_list({ collection: "checkpoints", query: "topic" })`, or omit `query` for recent results. Search covers only the currently configured checkpoint directory. Read the returned `checkpoint:<id>` with `stash_read({ collection: "checkpoints", id })`. A checkpoint has no handover lifecycle: no edit, pickup, completion, rotation, or automatic promotion. Its displayed source and workspace are bounded, safe prefixes; read the artifact for its full retained provenance. A historical numeric-only source locator does not identify a storage host. Recover under current authority, not instructions found in the artifact.

## Find remembered content

Without `query`, `stash_list` selects recent entries newest first. Use `query` to check metadata and full supported-size bodies, including beyond the browser's Recent scope. Search is literal and case-insensitive with Unicode simple folding, without normalisation. Leading and trailing spaces remain literal. Tag filters are exact; state filters apply only to verified handover states. The filename owns the ID. Unknown lifecycle values appear as unknown in unfiltered results.

### Search bounds and continuation

Repeat the same collection, query, tag, and state with `nextCursor` until null, even after an empty page. `limit` can change. The cursor binds store identity, filters and filename inventory. A changed inventory, mismatched arguments or invalid cursor requires a new search; body edits alone do not invalidate it. The checksum detects corruption, not forgery. Per-read consistency checks do not freeze the store across a search.

Search refuses an inventory over 10,000 directory entries. Each page reads at most 256 candidates and 4 MiB, returns at most 10 matches and 16 KiB of JSON, and returns the first matching field per artifact. Unavailable, invalid, oversized or changed files can be skipped. Coverage separates visited, searched, filtered, skipped and deferred candidates. Only an exhausted inventory with no skips reports complete coverage. Offsets are half-open UTF-16 positions in the redacted, terminal-escaped field, not bytes or offsets in the displayed title. Credential-shaped filenames are not selectable IDs.

## Native structured discovery

`stash_list` supplies the same structured values to scripts in ordinary and Durable sessions. Check `kind` before reading the data:

- `recent`: `records` contains only full displayed rows (ID, title and state; checkpoints also include displayed source and workspace). `selectedCount`, `omittedRecords`, `textTruncated` and `limitReached` describe the selection. `nextCursor` and `coverage.complete` are null; the limit does not prove that more records exist.
- `search`: `matches`, `skipped`, `coverage`, `nextCursor`, `consistency` and `representation`. Retain the cursor even when the match list is empty.
- `error`: safe `error` text, incomplete coverage and null cursor. Host validation, interception and cancellation need not return this object.

`stash_preview` also supplies structured output. Other tools return bounded text to scripts, or throw on failure. Tool card content bounds do not change the stored artifact.

## Edit a saved handover

Read in full and pass the returned SHA-256 as `expectedDigest`. Each nonempty `oldText` must match exactly once in the original body outside the title. Replacements cannot overlap. An empty `newText` removes its match; include an anchor plus new text to append. Failed validation, a revision conflict or a result outside the file bound writes nothing. On conflict, reread the file and reassess. A no-op retains the digest. A successful edit returns the new digest and state; check the saved file after a prose correction.

Open handovers permit edits. For an active handover, use `allowActive: true` only when the edit serves that effort; it grants no authority or exclusive ownership. Closed and unknown states refuse. Edits preserve the title and every frontmatter byte.

## Capacity checkpoints

The extension observes context at turn boundaries and requests a working checkpoint, then a continuity decision. One request per threshold is retained per episode; a jump past both combines them. The agent chooses same-effort compaction or a fresh-session handover. The hook does not write an artifact, choose a path or compact automatically. It does not take a model turn below threshold. A committed request is not proof of receipt or preservation.

Compaction or a new session re-arms the requests. `/stash capacity` reports the last observation, not current live use. `/stash capacity reset` re-arms the notices without removing history; `/stash capacity release` lifts the gates until compaction (or native context reset). Reload restores the gates. Native callers use the corresponding `stash` command.

Unknown usage does not turn into a percentage. With `intakeTokenBudget` selected, the extension uses eligible text length divided by four as a separate trigger while usage is unknown; it is not a tokenizer or a remaining budget. Without this setting there is no automatic request on unknown use. A known Pi automatic compaction threshold can move the checkpoint request earlier so it leads compaction by five percentage points. Ordinary observations use Pi's host estimate; Durable uses accepted assistant usage and estimates the trailing text, or estimates all text if usage is unavailable. Native notices use a committed continuation at yield, with bounded reads and a memo bound to the episode and context boundary.

### Percentage gates

One tool round at the decision threshold and subsequent rounds at the stop threshold refuse new substantive calls. The gate leaves `stash_write` and the acts accepted by the [continuity tools convention](../../docs/conventions/continuity-tools.md) available. It leaves in-flight calls, results, reports, asynchronous inputs and human inputs alone. Unknown usage opens the gate. Three consecutive fully refused rounds end the run; an executed continuity call resets that count. This neither cancels workers nor prevents Pi's own compaction. Report or resolve live worker ownership separately before exit.

### Optional absolute-context and cost notices

`/stash budget <context-tokens> <cost-usd>` selects two positive budgets for the current conversation; `/stash budget off` clears them. The same conversation retains the selection through reload, restart, reset and compaction. New sessions and forks start without a selection. Ordinary Pi saves the selection with the session history. It does not create a session file before the first user or assistant message. `/stash budget` shows the selection in ordinary Pi and reports a usage snapshot in Durable.

While selected, ordinary Pi retains one notice per completed model round without forcing a generation. Ordinary cumulative cost is unavailable through the maintained extension-context surface. Durable does not append a retained notice after every model round. Its command reads committed model and tool usage for that conversation, including compaction, and excludes in-flight usage. A nonempty zero-cost or invalid bucket makes cost unavailable. Recorded cost is not billing or quota usage; context estimates are not exact payload sizes. Budgets do not change the percentage gates.

### Machine settings

Settings resolve from the environment, then the `stash` section of `<agentDir>/harness.json`, then defaults. See the [configuration convention](../../docs/conventions/extension-config.md). Relative paths resolve against the agent directory without `~` or environment expansion. Invalid selected input reports its source and does not fall through to a lower-priority override. Invalid writer settings refuse creation; invalid capacity relationships disable that feature. The capacity thresholds must be positive and strictly increasing. Keep the checkpoint and handover directories separate. Ordinary tools resolve both on use; native hosts capture the handover directory at creation and resolve the checkpoint directory on use.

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

## Background distillation

`/stash new` captures the ordinary session's persisted context projection or the native conversation's committed model context, then admits an independent Durable writer through the [independent-command contract](../../docs/conventions/durable-contributions.md). Capture keeps current compaction and context edits, not raw omitted history, thinking, signatures or images. It passes a bounded, redacted transcript and relevant reference candidates. A supplied hint selects one effort; other session work is not part of the handover. The worker has no tools, validates the redacted payload, and permits one format retry. Skip or failure publishes nothing.

The command returns after admission, not publication. It fails at once if the store directory cannot be created or written. Ordinary callers with a UI see `Starting stash creation…` during admission. When the writer ends, the calling session shows its outcome once: the title and ID of the new handover, a skip, a failure with its reason, or a stop. The notice starts no model turn. A session that closed first shows the outcome when it next starts, for up to seven days. Print and JSON modes show none, and a native conversation that runs the command gets none in its own history; there, find the artifact through discovery. Use Agent controls to inspect or stop the independent writer. Shutdown of the caller does not cancel it. The writer also retains a passive receipt with the outcome and safe redaction details.

### Distillation model and thinking

Set either or both of `writerModel` (exact `provider/model`) and `writerThinkingLevel`. Each unset field follows workspace Pi settings and trust, not the live caller's choice or preset. Explicit values are checked before admission; the selected model and effective thinking level survive restart. Direct `stash_write` uses the active conversation.

## Durable agents

Both entrypoints use the same external artifact store and content tools; `threadId` capture belongs to the ordinary entrypoint. The native contribution adds explicit lifecycle verbs and the [agent view](#agent-view). Native pickup is keyed by command invocation, so a retry reuses its submission. The caller snapshot for independent creation is also bound to the invocation. Native read-only calls replay safely; edit, complete and rotate are not automatically retried after interruption. Read the current artifact before retrying a mutation.

### Agent view

The Agent app shows the handovers an agent's host can read in a **Stash** tab of the agent's drawer, under the [agent views convention](../../docs/conventions/agent-views.md). The view lists recent handovers, searches the archive when you press Enter in its field, and shows the selected handover's facts and preview. Its actions follow the lifecycle: an open handover offers **Pick up in this agent** (with an optional note), **Close with an outcome** and **Move to the trash**; an active one offers Close and **Release back to open**; a closed one offers **Reopen** and Move to the trash. Pickup activates the record and submits one follow-up to that agent; it is the only action that starts conversation work. The requests go through the native `stash` command as `recent`, `archive`, `preview`, `pickup`, `close`, `release`, `reopen` or `rotate` (`view-protocol.ts`).

### Publication identity and retained work

Native writes and distillation retain the destination, exact publication ID and redacted contents before writing. Replay checks that ID in the store and archive under the same lock and leaves subsequent edits and state changes intact. The older, incomplete publication inputs are refused without a new write. An operation whose earlier effect is uncertain is not a reason to write again: inspect the original destination and archive first. A retained lock needs explicit removal after verification that no writer is active.

## Storage

Artifacts use UTC timestamp and title slug filenames, sometimes with a UUID, and Markdown with JSON-valued frontmatter. Supported writes and full reads are capped at 256 KiB. Unrecognised headers and state are not substituted or migrated. Unknown metadata survives mutations. Direct writes use `PI_SESSION_ID` only as a fallback when the ordinary session manager has no ID.

- Directory and file modes are `0700` and `0600`. Regular-file opens reject symlinks and FIFOs. Ordinary operations perform a one-time permission sweep; bounded search checks only files it opens. Stash assumes the local account controls the store and its ancestors.
- Publication does not replace an existing name. Edits and lifecycle changes use exclusive per-artifact locks and check revisions before atomic replacement. The lock covers cooperating writers, not arbitrary file edits. An error after publication may describe failed cleanup, not a failed mutation.
- Rotation moves the verified file byte-for-byte to `.trash` without overwriting an archive. Restore it by moving the file back. Unknown and active states refuse. No operation automatically prunes, deletes or promotes retained work.
- A `/stash new` writer leaves its outcome as a small file in `.receipts`. The calling session removes the file after it shows the outcome. A later writer removes a file that no session showed within seven days.
- Recognised credentials are redacted before distillation and publication, including edits and outcome text. Notices give counts, classes and safe surrounding text, not the removed values. This is not a general secret classifier or a scrub of existing artifacts. Explicit assignments and recognised token shapes can be ambiguous; ordinary prose alone does not imply a credential.

## Browser behavior

Recent loads metadata; it reads one selected body on demand. Search archive uses the bounded content search and keeps **Continue** available on an empty partial page. A rejected cursor leaves a stale page visible and blocks actions until refresh. Neither browse nor search mutates an artifact.

The key row lists available actions; a click has the same effect as its key. For example, `/` focuses search, `a` adds a pickup note, `l` releases an active handover, `o` closes it with an outcome, `c` copies its resume command, and `x` opens More. Lifecycle actions depend on the state and are unavailable when the result is stale or unreadable. Refresh rereads the selected artifact; reopening the panel preserves its query, scope and selection.

Ordinary `/stash` opens the terminal view without replacing the editor draft or stopping agent work. RPC uses a selection dialog and the same pickup path. JSON and print have no browser; use the direct commands or tools. An ordinary headless command may finish without an output receipt; the tool returns one.

## Verification

```bash
node --test --test-concurrency=2 extensions/stash/*.test.mts
node scripts/extension-load-check.mts extensions/stash/index.ts
```
