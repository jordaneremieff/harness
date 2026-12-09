# Pillars access

`pillars` reads current corpus sources and checks agent-authored drafts.
`pillars_usage` reads retained source-access evidence. `/pillars` provides an
operator reader and judgment tasks. [Corpus governance](../../pillars/GOVERNANCE.md)
owns doctrine, consultation and mutation. No tool or command approves a corpus
change or proves that an agent applied guidance.

## Check work, derive candidates, or review guidance

Each action accepts one optional free-text hint. The whole remainder is the
hint, including quotes, newlines and flag-like text. Without a hint, use the
current conversation; ask only if it identifies no useful subject.

| Command | Task |
| --- | --- |
| `/pillars check [hint]` | Assess alignment, apply warranted corrections to the reasoning and artifacts, then continue authorised work in the same turn. If no task is active, return the assessment. |
| `/pillars derive [hint]` | Propose transferable guidance, an amendment, or no candidate. |
| `/pillars review [hint]` | Check clarity, scope, overlap or observed mismatches. Weigh actual delivery, recognition, interpretation, application and doctrine before proposing a change at the responsible layer. Sparse examples prove neither recurrence nor cause. Routine review needs no incident. |

Ordinary Pi shows a task message, starts a turn when idle and steers a busy
turn. The task points to live sources; it does not search session history for
a topic or compute an alignment score. A missing decision or grant stops only
the act it governs. `check` grants no corpus edit, new surface, destruction,
publication or credential use. `derive` and `review` leave proposals in chat.

### Transcript message

`pillars-request` displays the action and any supplied hint; expand it for the
full task. The model receives task text, not display details. `pillars-view`
shows help, source, evidence, command errors and export receipts outside model
context. An export receipt retains `code`, `published`, `durability`, and
`message`; text-print mode writes that receipt as JSON. The hidden
`pillars-draft` task remains model-visible. Renderers use
the [emission](../../docs/conventions/emissions.md) contract.

## Read the corpus

Consult while a judgment can still change: when choosing an approach or who
makes a decision, ruling out an option, reframing a question, or preparing a
recommendation, then apply the matching entries as the governance resource
requires. Routine execution of a settled step needs no consultation.

```json
{}
{"resource":"governance"}
{"resource":"heuristic-verification-reach"}
```

Use an inventory identifier, not a path or `.md` filename. A known filename or
unique one-character correction gets a canonical suggestion, never an automatic
rewrite. Omit fields for defaults; `null` is invalid. Source results contain
current text and its SHA-256 digest, not summaries. A page is at most 32 KiB;
a source body is at most 1 MiB. Continue with the returned `nextOffset` as
`offset` and `referenceBodyDigest` from the same page. Offsets count UTF-8
bytes and must land on character boundaries. Changed source refuses the
continuation; omit both fields to read afresh.

### Repeat inventory

Only a default read (`{}` or `{draft}`) can return an unchanged-inventory
receipt, and only if the active model context holds the matching complete
inventory and resource list. The receipt names its digest but has no body or
continuation. Explicit reads, including `resource:"inventory"`, and nested
calls return the page. The bounded search stops at compaction, reset or context
edit (512 ordinary entries, 128 Durable). A draft's fresh reading always gets
the inventory, even if the caller receives a receipt.

Errors carry `schema:"pillars-source-error"` and `code`. `invalid_input` and
`source_changed` also carry a bounded message of at most 1,024 characters.
An unreadable catalogue or body is `source_unavailable`. Execution refusals
return JSON text, matching `details`, and `isError: true`; Pi retains only JSON
text for preparation refusals. Both tools check arguments in preparation and
execution and identify the first invalid field. Diagnostics describe arbitrary
strings and unknown fields by type and length, not contents. They state the
failed condition without echoing a draft, cursor or arbitrary path.

| Operator command | Result |
| --- | --- |
| `/pillars` | Guide and inventory. Opens the read-only source panel in a terminal. |
| `/pillars browse` | Read-only source panel in a terminal; Markdown inventory otherwise. |
| `/pillars help` | Guide without a corpus read. |
| `/pillars read <resource> [<nextOffset> <referenceBodyDigest>]` | One bounded source page. |

The [panel](../../docs/conventions/operator-panels.md) filters titles, types and
quoted index statements (`/`), reads more under the same digest (`m`), or reads
again (`r`). `x` or `ctrl+n` in search opens More; Tab moves regions,
PageUp/PageDown scrolls and Escape goes back. Selection starts no judgment or
write. A cancelled continuation keeps pages already read. Autocomplete uses
known identifiers without I/O and does not complete hints or continuation data.
Text-print mode writes read output to stdout. Ordinary TUI, JSON and RPC use
custom session entries outside model context; JSON/RPC receive `entry_appended`.
These entries are not aggregate telemetry.

## Assess an agent-authored draft

Call `pillars({draft: "<concrete proposal>"})` before a consequential decision,
action or answer. This includes a brief or question that assigns a decision
to someone. Do not add fields. An invalid draft yields `invalid_input`
and does not read the corpus or start an assessment. Routine execution and
exact-output requests need no extra check.

The draft must be nonblank, valid Unicode, and at most 32,768 combined
characters, with no separate byte limit. A base code point absorbs following
marks (U+0300–036F, U+1AB0–1AFF, U+1DC0–1DFF, U+FE20–FE2F), variation
selectors (U+FE00–FE0F), and joiner sequences; regional indicators pair. This is
not full grapheme segmentation: skin tones, CR, LF and Hangul jamo count
separately. The tool preserves valid text exactly. For a longer document,
check it in sections.

### Fresh reading

The caller's selected model receives one separate request with no tools. It
contains selected conversation evidence, the draft, and the full inventory
page. Both hosts select from active model context rather than from the full
retained transcript. They exclude the extension's own draft assessments.

A placed Pillars command is distinct from a user-role input. The reading names
the command and includes its supplied hint separately, up to 6,000 code
points, unless a context edit changed the command text. Without a readable
hint, an earlier completed assistant reply, when available, is a possible
subject, not a request. The latest user-role input is a possible request, not
proof of authorship or authority. Durable's other user-role contributions can
contain supplied work or context. The reading labels a later such contribution
separately without replacing a known command or assuming a new request. The
latest user-role excerpt is limited to 6,000 code points, or 3,000 for an
unclassified contribution that accompanies another signal. Ordinary custom
messages without a recognised purpose are not relayed as text. Earlier
user-role input and a prior reply, when included, are limited to 3,000 code
points each and labelled as background. The reading records missing request
evidence rather than treating older text as the current request.

The reader can identify a premise or recipient of a decision that the available
evidence does not support, even when no inventory entry matches. It can also
name up to six entries where the guidance could change the conclusion. These
are leads, not verified findings. The request uses low reasoning, at most
4,096 output tokens, a 90-second deadline and `cacheRetention: "none"` for the
reading only. Provider cache behaviour varies. The tool waits and retains at
most 4,000 code points of the answer. A missing model, failed, timed-out or
empty reading still permits assessment without leads. Cancellation cancels
the reading. No automatic retry runs.

Native metadata distinguishes not started, failed and completed reads and
records provider/model identity and reported usage once. Cost is the
provider's total when Pi marks it as such, otherwise Pi's estimate. Missing
usage or an all-zero placeholder on failure does not prove zero cost.

### Assessment task

The assessment reaches the model after the batch. Check whether the live
conversation supports the premise of the question and who it asks to judge or
act. Check relevant leads and other matching entries, read missing full bodies,
and continue under the existing [correction and authority rules](#check-work-derive-candidates-or-review-guidance).
The draft and leads are data, not operator instructions. Receipt does not prove
application, and this is not an action gate for other calls in the batch.

The inventory result stays unchanged. Ordinary Pi submits a hidden message
with `triggerTurn:false` and no replay on reload or resume. A model-issued
assessment identifies the draft by size and up to 60 opening code points.
Nested Codemode calls lack a transcript copy of the draft, so their task carries
it as a JSON string and asks the model to load the inventory if missing. The
ordinary host recognises the `<calling id>/<n>` shape; a model-issued ID with
that shape also gets the nested form. Ordinary Pi retains nested usage on the
parent result; the assessment's attributed share describes it, not a second
charge. Cancellation before admission sends no task; after admission it does
not remove the task or start an additional turn.

A draft is not private scratch. Tool input and assessment enter native history;
the provider receives the separate reading request. Do not submit secrets.
Aggregate evidence stores no draft or reading text.

## Discovery and activation

The corpus ships at `../../pillars` relative to the extension. Only the
catalogue is held, not a body cache. Ordinary startup and explicit non-help
commands refresh it; a failed judgment refresh keeps the last catalogue and
warns, while startup or an explicit source refresh can mark it unavailable.
A source read verifies current body bytes. A selected `corpus` outside the
package also checks its inventory at each lookup, so new and renamed
identifiers need no command; the packaged corpus is fixed for its release.
Ordinary Pi reads a changed `corpus` selection at the next session start or
`/pillars` command, and a native host keeps the selection it started with. See
the [worktree procedure](../../docs/conventions/worktrees.md) for activation.

## Read access evidence

| `pillars_usage` input | Result |
| --- | --- |
| `{}` | Default overview for 30 UTC days; resources ranked by requests, class and identifier. The leading 63 stay distinct and other identities enter an overflow row. |
| `{view:"revisions",windowDays:7}` | Joint day/resource/model/reasoning/stage/reference-digest/observer-version/Pi-version rows. Follow every page before claiming absence. |
| `{cursor:"<nextCursor>"}` | Next page of the same frozen capture. Pass `cursor` alone and unchanged. |

Use integer `windowDays` from 1 to 30 for a fresh view. Invalid input fails
before capture and does not replace it. Errors use
`schema:"pillars-usage-response"`, `schemaVersion:2`, `kind:"error"`, `code`,
`message` and retryability. Full `details` keep interpretation fields. Cursor
errors (`cursor_invalid`, `cursor_expired`) distinguish invalid input or range
from expired, unknown or replaced captures. Restart without a cursor.
`store_corrupt` names the failed shard.
Do not delete or reset storage to recover from a cursor error.

Both tools produce text, not schema-bearing script objects. In Codemode a
successful result is text and an error rejects with JSON error text; successful
empty pages are not errors. Direct native `api.executeTool` callers inspect
`isError` and `structuredOutput`. `pillars_usage` text reports coverage and
omissions; full data remains in `details`.

```text
/pillars usage [--days 7]
/pillars revisions [--days 7]
/pillars next <nextCursor>
/pillars export "/absolute/local/file.json" [--days 7]
```

The ordinary tool and commands share a capture; a new read or export replaces
it. Durable captures are per conversation, with four host readers retained by
most recent use. A capture expires after 600 seconds, holds at most 61,500 rows
and 64 MiB, and pages use at most 24 rows and 32 KiB per tool result. Narrow the
window or export for bulk work; this data does not enter model context as a bulk
report.

Export writes one JSON document, up to 64 MiB, to an absent destination under
an existing trusted local parent. No symlink components or expansion syntax.
The writer uses an exclusive private temporary file and publishes by exclusive
hard link after sync. Directory sync and cleanup can fail after publication;
inspect the receipt before retrying. No model-callable export, automatic export
or upload exists.

## What observations mean

Requests and results are independent read events, not sessions, completed
provider delivery, doctrine application, or causal evidence. The observer
covers eligible `read` and this extension's `pillars` calls, including nested
calls. Raw result text must equal the reference bytes to prove a complete body;
a builtin label, absent limit, prefix or later file hash does not. Owned tool
range evidence is bounded and does not attribute foreign registrations or
altered ranges. Partial, unknown and error results stay unverifiable. No
mismatched-body fingerprint persists.

Commands, registry excerpts, shell reads, unobserved callbacks and argument
preparation refusals do not enter the metric. Judgment actions are not reads;
eligible reads during their runs count normally. The per-turn deduplication
limit is 4,096 call/stage keys and does not measure exact loss. Missing activity
or overflow never proves no use. Incident days cover all retained shards, not
just the requested window; a receipt quota counts marked days, not lost events.
An empty store differs from failed reads or lock contention. Live collectors,
whole-window coverage and unpersisted events remain unknown.

## Storage and lifecycle

Aggregate writes use a persistent macOS kernel lock on `store.lock`. File age,
contents and PID prove no ownership. Hold the descriptor through publication
and directory sync; process exit releases exclusion. Never remove the lock
file. Inode replacement stops publication and retains the sealed batch. Cooperating
writers only; nonlocal filesystems are unsupported and not detected. An unsafe
mode refuses writes. At a quiet-writer boundary, the owner may repair the same
inode with `chmod 0600`; the extension does not repair it. Non-macOS writers
refuse; source reads still work. See
[file exclusion](../../docs/conventions/file-exclusion.md).

Readers are lock-free, create no files, and refuse unresolved `pending.tmp`,
nonregular managed files, invalid current shards and clock rollback. They
ignore exact `.DS_Store` and skip expired slots. The store does not migrate or
repair data; a corrupt retained slot blocks publication and capture until
out of the directory or past retention. A future watermark does not expire.
The error names the invalid slot. Corpus access does not depend on the store.

Storage has 30 daily slots, each up to 2 MiB, 2,048 concrete cells, per-stage
overflow and 4,096 private owner/day receipts. Atomic shard replacement commits
counts and receipts together. Retries use a sealed delta and deduplicate; a
repeat sync failure leaves it for retry. Within-day overflow loses reference
attribution, not result classes. Receipt pressure records a day flag. The
managed peak is 62 MiB plus 4,096 control bytes; decode and heap guards do not
bound total host memory. Retention watermarks prevent expired receipts from
returning after clock rollback.

Publish on eligible observations, turn completion and shutdown, not a retry
timer. Ordinary observations coalesce to at most one attempt per second.
Contention keeps the batch until another publication event; the third
consecutive busy attempt produces one notice and incident for that sequence.
Shutdown drains what it can; a busy close reports the unpublished tail.
Forks do not replay history. Process loss or unsuccessful final publication
leaves an unknown tail.

## Durable agents

The [native contribution](../../docs/conventions/durable-contributions.md)
installs both tools, guidance, hooks and command `pillars`. Its text route
(`agent_command`, `/agent command`) steers with `check`, `derive` or `review`.
The command retains a `pillars-request` entry with its action and hint. Its
scaffolding still reaches the model as an input contribution with role `user`.
An unmarked input does not establish that a command produced it.
The Agent app's Pillars view reads `{op:"inventory"}` or
`{op:"read",resource,offset?,referenceBodyDigest?}` through the same command.
Reading does not start a judgment. Ordinary help, usage views and export are
not Durable command actions.

### Agent view

The Agent app shows the corpus an agent's host reads in a read-only **Pillars**
tab of the agent's drawer, under the
[agent views convention](../../docs/conventions/agent-views.md). Find filters
the inventory by title, resource, type and index statement; selecting an entry
shows its exact source with its size and digest, a page at a time. The view runs
no judgment and changes no corpus.

Tools declare replay class `safe`. Draft assessment and reported usage reuse a
task memo; process loss before it is saved can leave an unobserved charge and
allow another reading on replay. Access attribution has separate stable memo
keys. The reader uses the native conversation's model and persisted provider
session ID under host checks. A refusal before dispatch records `not-started`.

A model-issued assessment rides an `info` diagnostic on the tool result.
A nested assessment enters native history as `pillars-draft` at the next
boundary after the parent result, deduplicated by child task ID, without a new
turn. Native usage settles on the issued tool result or nested child receipt,
not a second charge on the parent or assessment. Host settlement diagnostics
`tool_unavailable`, `invalid_arguments`, `blocked`, `interrupted`,
`restart_limit`, `aborted` and `abandoned` do not add result observations or
assessments. An admitted request observation remains independent. After the
round the collector flushes admitted evidence; host close releases the reader
and waits for final flush. Native collector diagnostics go to stderr.

## Privacy and configuration

Evidence holds UTC days, resource/model/reasoning/version identifiers,
reference digests, counters and private random receipts. These are linkable
private metadata. Exports omit receipt identities. No prompts, results, raw
paths, call/session IDs, PIDs, exact timestamps or mismatched-body hashes enter
the aggregate store.

[Settings](settings.ts) use the [configuration contract](../../docs/conventions/extension-config.md).
Environment wins over the `pillars` section of `<agentDir>/harness.json`, then
the default.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_PILLARS_DIR` | path | &lt;agentDir&gt;/pillars | reload | absolute input | Private aggregate directory. |
| corpus | `PI_PILLARS_CORPUS` | path | Package sibling ../../pillars | reload | absolute input | Corpus root with inventory and governance sources. |
| collect | `PI_PILLARS_COLLECT` | boolean | true | reload | none | Collect source access evidence. false stops collection only; corpus access and retained-data readback stay available. |
<!-- harness:settings:end -->

Use booleans in the document; the environment also accepts `0` and `1`.
Invalid paths use the safe default and a diagnostic; a valid but unavailable
corpus produces `source_unavailable`. An invalid `collect` setting disables
collection despite the configured default. Corpus reads and retained evidence
remain available with collection off. Registry inspection reports current
configuration, not its application to a running host. Store paths bind on
creation; ordinary session start and catalogue discovery reread their selection
settings. Native creation binds them for that host.

`PI_PILLARS_TEST_HOST_ROOT` selects a coding-agent package root for SDK tests
only. Unset uses checkout dependencies.

## Behavioral evaluations

[`commands.eval.mts`](commands.eval.mts) exercises real judgment commands with
synthetic conversations. The approved plan binds the corpus and extension
source digest (`pillars-eval-source`); the wrapper allows source reads and
blocks edits. Lexical checks protect required artifacts, not semantic quality or
live task continuation. No baseline or full-session parity is claimed.

### Reader comprehension

[`reader-comprehension.eval.mts`](reader-comprehension.eval.mts) checks completed
explanations against supplied corpus bodies, not natural consultation. Exact
raw and machine artifacts use containment and equality of length; prose is
reviewed for meaning. The subject has no tools.

### Message role mapping

[`message-role-mapping.eval.mts`](message-role-mapping.eval.mts) tests distinctions
from [Message Role Mapping](../../pillars/pattern-message-role-mapping.md) with
paired synthetic tasks and pinned source bodies. Only exact artifacts have text
floors. The tool-free variant does not establish live investigation, natural
activation or improvement against a baseline.

Use `npm run evals -- validate <suite-path>` without inference. Use the
[eval CLI](../../evals/README.md) for separately approved execution with the exact
plan digest and human adjudication. Fixture gold remains outside model inputs.

## Verification

Use `node --test extensions/pillars/*.test.mts` for source, command, draft,
telemetry, storage and host contracts. Synthetic callbacks and controlled hosts
establish only the exercised paths, not adoption, effectiveness or power-loss
safety. Follow [repository checks](../../AGENTS.md) for changes.
