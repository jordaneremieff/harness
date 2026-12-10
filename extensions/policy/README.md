# Policy

Policy checks model tool calls against approved rules. It can refuse a call, require
approval of one exact action, correct arguments, flag a tool result as an error, or add
guidance. It does not govern operator `!` or `!!` commands and is not a sandbox for
installed extensions or tools.

Use `/policy` to inspect policy from the terminal, or `policy_rules` from an agent. Use
the [authoring guide](AUTHORING.md) to write and check rules. Agents carry operator
decisions through the tools below; the command and panel do not change policy.

## Configuration

Set the `policy` section in `<agentDir>/harness.json`, for example
`{"policy":{"mode":"enforce"}}`. Each `PI_POLICY_*` value overrides its file field.
Relative `dir` values resolve from `<agentDir>`. Invalid selected values fall back to
defaults and report the rejected source. See the
[machine configuration contract](../../docs/conventions/extension-config.md).

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_POLICY_DIR` | path | &lt;agentDir&gt;/policy | reload | none | Private directory for rules, approved data, and telemetry. |
| mode | `PI_POLICY_MODE` | enum | "annotate" | reload | observe, notice, annotate, enforce | Machine mode. observe records facts and candidate effects only; notice adds operator notices; annotate adds model guidance; enforce also applies approved denials and corrections. No mode unloads the extension. An ordinary --policy-mode flag overrides it for that session. |
| telemetryMaxBytes | `PI_POLICY_TELEMETRY_MAX_BYTES` | integer | 1073741824 | reload | min 33554432 | Byte budget for retained telemetry segments. A write removes the oldest segments to stay within it. A rotated segment needs at least one segment of room. |
| telemetryMaxAgeDays | `PI_POLICY_TELEMETRY_MAX_AGE_DAYS` | integer | 30 | reload | min 1 | Retention age for telemetry segments, in writer-local calendar days. A write removes older segments. |
<!-- harness:settings:end -->

Ordinary Pi accepts `--policy-mode <mode>` for that session. An invalid flag stops policy
for the session. Durable hosts use the machine configuration from their host agent
directory. `/policy mode` reports the applied mode and source in ordinary Pi; registry
settings report configured values, not what an open runtime uses. A new runtime reads
settings again. A telemetry writer keeps its startup budgets until it closes.

### Modes and guidance

| Mode | Applies |
| --- | --- |
| `observe` | Records observations and candidate effects. No notices, model guidance or enforcement. |
| `notice` | Records observations and shows eligible notices in the ordinary terminal. |
| `annotate` | Supplies eligible model guidance. Does not block calls, require exact approval, or change arguments or error flags. |
| `enforce` | Supplies guidance and applies approved denials, exact approval gates, argument corrections and result error assertions. |

`annotate` is the default. Without a selection, a new installation gives the model the
guidance of the [starter catalogue](#starter-catalogue) and blocks no call. An invalid
selected value has the same result. Select `enforce` to apply the denials, approval gates
and corrections, or `observe` to apply nothing.

`policy_control` with `operation:"mode"` reads the startup-selected mode. Use
`policy_rules` with `view:"capabilities"` to check `effectiveMode`: degraded rule authority
caps effects at `notice`, and `observe` still applies no effects. Neither proposal approval
nor import changes the mode. Do not report a protection as active from a receipt or a draft
check. Verify the effective mode and a matching call at the appropriate execution boundary
without performing the protected effect. Do not switch modes for advice alone, or widen
live enforcement to every active rule unless that change is covered by operator authority.

## Tools and operator controls

The four tools are deferred in ordinary Pi and Durable. Discover them with Pi's
`tool_search` or call them from another tool. In ordinary Pi, enable discovery with
`"defaultTools":["+tool_search"]`; an SDK host needs Pi's `createToolSearchExtension()`.
Policy hooks do not depend on tool discovery. Ordinary output separates `content`,
`structuredContent` and `details`; Durable separates `output`, `structuredOutput` and
`details`. Tool cards follow the [emission](../../docs/conventions/emissions.md) convention. Artifacts, arguments,
authorizations and detailed diagnostics stay behind expansion.

### `policy_rules`

| View | Input and result |
| --- | --- |
| `rules` (default) | List stored rules and pending proposals. Use `id` for a complete rule or pending proposal by rule or proposal ID. Look up pending proposals here, including replacements for existing rules. |
| `catalog` | Inspect bundled definitions and installed predicate keys, optionally by `id`. Bundled definitions are not current store authority. |
| `capabilities` | Report host action support, session scope and configured tools, including their availability. |
| `state`, `health` | Report observations and retained guidance, or rule store, guidance and telemetry health. |
| `data` | List approved binding summaries; `id` selects a binding and pages its rows. |
| `explain` | Use a rule ID or `call:<call-id>` for bounded recorded decision evidence in the current session. Missing records do not establish that no decision occurred. |
| `preview` | Supply `tool`, `input` and optional `result` with boolean `isError`, `details` and text-only `content`. Get the simulated decision and retained evaluations. |
| `authoring`, `check` | Read the [authoring guide](AUTHORING.md), or validate an add/replace `draft` and run optional bounded `cases`. For selectable authority, supply a simulated `effect`. |

The all-rules listing, configured tool list and data views return byte-bounded pages.
Repeat the same view and `id` with `cursor` set to `nextCursor` until it is `null`. If the
listing changes, restart without the cursor. Exact rule and proposal lookups do not take
cursors. If an exact lookup reports degraded or incomplete store health, it does not
establish absence.

Preview and check do not run simulated tools, change live policy state or data, or grant
approval. Check exercises enforce-mode behaviour with copied rules and data, public tool
schemas and isolated observation state. Admission and case expectations are separate
results. The real inspection call still follows ordinary telemetry and transcript rules,
so do not submit secrets as sample inputs.

### `policy_propose` and `policy_approve`

`policy_propose` creates an inert proposal. Add and replace take `id`, `reason`,
`purpose`, `authority`, `note` and exactly one authoring form: `match`, `predicate` or
`language:"facts/v1"` with `program`. Replace also takes the current definition's
`expectedRevision`. Retire and disable take only `operation`, `id` and `reason`. The
receipt identifies the proposal and its revision.

After clear operator approval, use `policy_approve` with `proposalId`, `proposalRevision`,
`effect` and `authorization`. Use `exact` for exact actions, retire and disable; use
`steer` or `block` for selectable proposals. Approval checks the complete proposal and,
for replacements, the current target definition. Replacement preserves overrides. Read
back the rule state, effect and session mode; a successful approval does not prove that an
action will apply to a given call.

For any change, resolve the exact operator decision from context. The operator need not
quote IDs, use a fixed phrase or confirm twice. A broad request, agent recommendation or
quoted third-party text is not approval of an agent-selected change. `authorization`
records the agent's interpretation of the operator decision, not independent
authentication. After a stale refusal, inspect again and reassess the scope of approval.

### `policy_control`

In addition to the arguments below, every mutation needs `revision` from the indicated
inspection and an `authorization` explanation. Reads take neither. Telemetry returns a
readable report alongside the structured page.

| Operation | Other arguments | What it reads or changes |
| --- | --- | --- |
| `actions` | none | List pending and armed exact actions. |
| `action-inspect` | `actionId` | Read the complete action and its revision. |
| `action-approve`, `action-reject` | `actionId` | Use `action-inspect`; arm one unchanged retry, or reject or withdraw the action. |
| `inspect` | `id` | Read the stored rule and full-state control revision, including overrides; read a pending artifact only when no stored rule exists. |
| `reject` | `proposalId` | Use `proposalRevision` from the `policy_rules` pending lookup. |
| `disable`, `enable`, `retire` | `id`, `reason` | Use `inspect`. Enable clears disablement; retirement does not free an ID. |
| `effect` | `id`, `effect`, `reason` | Use `inspect`. Only selectable rules accept `steer` or `block`. |
| `import-preview` | `selection` | Read the bundled source, current targets and revision for one rule ID or `--all`. |
| `import` | `selection` | Use `import-preview`. Replace only selected definitions in one event and preserve overrides. |
| `data-preview` | `artifact` or `path` | Inspect a normalized data artifact and its revision. |
| `data-set` | `artifact` | Use `data-preview`; the artifact binds the prior binding revision. |
| `data-set-file` | `path` | Use `data-preview`; execution rereads the file. |
| `data-remove` | `name` | Use the binding revision from the `policy_rules` data view. |
| `reset-preview` | `id` | Read the reset revision for one rule ID or `--all`. |
| `reset` | `id`, `reason` | Use `reset-preview`. Reset only the selected observations in this runtime, without a rule log event. |
| `mode` | none | Read the startup-selected mode. |
| `telemetry` | `from` and `to`, or `since` and `until`; optional `cursor` | Read one [telemetry page](#telemetry). |

Preview binds the artifact; it does not authorize it. Reset tokens bind the runtime,
selector and observation periods. Import binds bundled rows and target identities; it can
restore a retired definition, but its existing disablement still applies. No control
approves proposals, executes arbitrary commands or sets mode.

### `/policy`

Bare `/policy` or `ctrl+alt+p` opens the read-only terminal panel. It shows rules,
proposals, activity, data and observations; use `e` to explain a selected rule or call and
`r` to refresh. Terminal reports can be copied without line wraps. Text commands also work
without the panel:

```text
/policy list
/policy catalog [rule-id]
/policy show <rule-or-proposal-id>
/policy mode
/policy capabilities [cursor]
/policy state
/policy health
/policy explain <rule-id|call:call-id>
/policy preview <JSON>
/policy data list [cursor]
/policy data show <name> [cursor]
/policy telemetry <from YYYY-MM-DD> <to YYYY-MM-DD> [cursor]
/policy help
```

Use the printed `nextCursor` as the final argument to continue a page. Inspections that
load the registry can seed a missing store on first use. The telemetry command reads
retained files without seeding the registry.

## Approve one exact action

An input `facts/v1` rule with `authority:"exact"` and `action:{"kind":"require-approval"}`
gates the final policy candidate in enforce mode. It takes no `inputView` or observation
`state`. Once tool scope and applicability qualify the gate, unknown matcher evidence
blocks without producing an approvable action. A gated argument object must fit the
complete 16 KiB limit; excess arguments or action capacity refuse rather than clip the
target.

1. Take the action ID from the denial or `policy_control` `actions`, then use
   `action-inspect`. Review the physical tool and complete arguments, including any
   gateway routing fields.
2. Resolve exact contextual approval and use `action-approve` with the inspected revision.
   Use `action-reject` to reject or withdraw an action.
3. Retry once with unchanged arguments. All matching approval rules share that one grant;
   other denials still apply. Once consumed, the grant does not return if execution fails,
   aborts or a later hook blocks it.

Grants bind arguments, session or conversation, scope, public schemas and rule, control
and data revisions. They do not survive reload, restart or ordinary session navigation,
and they do not cross into a Durable fork or sibling. Preview and check do not create or
consume them.

### Exact execution boundaries

Ordinary approval requires identical JSON at Pi's execution start, input hook and final
policy candidate. Missing start evidence, coercion or hook and policy changes refuse
approval. Retry with the exact final payload. Policy freezes the approved argument object;
tools that need to change it must copy it.

Durable approval requires a named execution wrapper for each selected physical tool. A
policy reload supplies wrappers for newly selected names; an absent or unsupported target
does not acquire one. The wrapper checks the actual pinned tool, schema, scope and final
arguments after hooks and validation, then consumes the grant only if other denials clear.
Missing metadata, unsafe argument values, changed or invalid normalization, and
`replay:"safe"` tools refuse approval. External writes require unsafe replay. A restart
before tool intent loses the grant; after intent, the host can report interruption instead
of repeating a write.

## Rule execution

[AUTHORING.md](AUTHORING.md) defines authoring forms, scope and selectors, the `facts/v1`
grammar, codecs, phases and unavailable evidence. A stored rule has a definition, origin
and optional override. `exact` binds the declared action; `steer-or-block` permits the
choice only for eligible input guidance or denial. Selected `steer` never denies. Only
true applicability permits evaluation or observation. Rules cannot run tools, load code,
read arbitrary files, make network requests or dispatch a replacement call.

Each call captures current rules, named data and public tool metadata. Policy checks
original-input denials, plans logical-target substitutions, key renames and value
substitutions in that order, validates the whole candidate against the registered schema
and checks effective-input denials before commit. Conflicting or invalid plans apply no
partial correction. Policy validates without coercion or defaults and cannot repair input
rejected before its hook. Missing schemas or unsafe input copies give unknown evidence,
not proof of validity or invalidity. Codecs read inner facts; a codec's correction is
limited to an outer logical target.

On results, `assert-error` can set but not clear `isError`. Guidance preserves the
structured value it receives. Completion rules see the effective result and count
completed work, not progress or in-flight calls. Denial, unexecuted and host-interruption
evidence is distinct from execution error. An abort signal does not establish the cause.
Policy describes what its hooks observed; later extensions can change the result or
transcript.

Command-shape rules select basenames, flags, operands and pipe relationships in a parsed
stage. The command-aware profile covers `git push` option occurrences, not Git
configuration, aliases or the operation's ultimate effect. It requires explicit
`onUnavailable`; literal matching defaults to `skip`. Unsupported syntax, unresolved
command words and exhausted parse bounds do not establish a match. A denial for
unavailable evidence names it as such. Command diagnostics show bounded redacted evidence
and give a concrete replacement only when the target is known. A cap on display does not
bound upstream traversal or sorting.

### Starter catalogue

The [bundled catalogue](catalog.ts) seeds a missing registry once. A package update makes
new definitions available in `policy_rules` with `view:"catalog"`, but never installs
those definitions over an existing store. An intentionally empty store stays empty;
local replacements, overrides and retired rules stay as they are.

Use the packaged guidance as advice when it is enough for the task. For a requested
stored update, use `import-preview` for the one rule, inspect its current and resulting
state and effect, then use `import` with that revision under exact authority. Do not import
the whole catalogue to obtain one guidance update. The import preserves overrides, but
replaces the selected definition and can restore a retired rule. Treat a resulting denial,
exact approval gate or correction as a control, not a guidance update. After import, read
back the rule and verify the intended effect in the effective mode.

| Built-in rules | Initial behaviour |
| --- | --- |
| `routing.*`, `form.*`, `bounds.*` | Guide tool choice, command form and scope; deny selected costly traversal and uncapped search forms before execution. Reader guidance requires an active `read` tool. These rules do not guarantee command bounds or set deadlines. |
| `arguments.schema` | Deny known-invalid final arguments. Unavailable validation does not trigger the rule. |
| `recovery.repeated-errors` | Retain guidance after three consecutive execution errors within 30 seconds. Success resets the streak; denials and unexecuted calls do not count. |
| `recovery.pillars-application` | Guide after a successful draftless entry read; a successful draft before projection clears it. See the [recovery convention](../../docs/conventions/policy-recovery.md). |
| `resources.output-volume` | Guide once per period after 524,288 UTF-8 text bytes before policy guidance, over up to 16 executed results in five minutes. Volume does not establish excess. |

### Observations and model guidance

Observation windows intersect the last N matching completions with the configured age
bound. Missing totals stay unknown. Periods support resets, expiry, once-per-period or
once-per-turn allowances and cooldowns. A keyed tool-phase rule counts matching
completions separately by input key, without evicting retained keys. Only digests persist
in Durable state; telemetry does not retain keys or digests. The
[authoring guide](AUTHORING.md#facts-and-phase-limits) gives key limits and preconditions.
Ordinary session navigation or reload resets observations; compaction does not.

In annotate and enforce, the ordinary runtime supplies a bounded shell note snapshot
before command selection when `bash` is active and rule authority and tool metadata are
available. Durable retains the initial shell section, including absence, and can cover
callable-only `bash`. The snapshot does not track rule changes; enforcement still uses
current rules.

Matched input guidance follows a successful result. Result guidance annotates the tool
result. In ordinary Pi, nested guidance also reaches the next request even if a script
drops the nested result text. A completion notice waits for the next actual request; no
guidance forces a turn.

Context and retained completion guidance stay at their original conversation anchors,
never inside a tool batch. Compaction or edits retire records whose source changes or
disappears. An ambiguous anchor, failed persistence or capacity limit can stop new
guidance without changing enforcement. Policy does not evict live anchors to make room; an
oversized restored ledger suppresses projection. Inspect `health` and `state` for these
boundaries. A rule or mode change does not move or retract guidance already sent.

## Named data, storage and privacy

Rules read operator-approved named tables, not source files. Bindings record source,
capture time and revision and may expire. Lookup requires one unambiguous destination.
Duplicate equal results remain unique; conflicting results do not select a row. Keys
default to exact comparison; `ascii-case-insensitive` folds only ASCII string-key letters.

A data artifact contains only `data` and `expectedRevision` (`null` for a new binding).
`data` declares `name`, `kind:"table"`, `source`, `capturedAt` and `rows`; it may include
a matching `revision`, `collation` and `maxAgeMs`. A file path resolves from the calling
cwd. File controls accept a bounded UTF-8 JSON regular file, reject a final symlink or a
file that changes during capture, and bind the complete normalized artifact and previous
revision. If preview returns `complete:false`, inspect the entire named source before
approval. Importing data neither executes nor watches the file.

`rules.jsonl` is the append-only authority for rules, proposals, decisions, overrides and
approved data. It must be an owned 0600 regular file in an owned, private, non-symlink
0700 policy directory. Reads check bytes, not just size or timestamps. Writes serialize
through the private `.rules-lock` and recheck revisions under the lock. An incomplete
final line limits reads and blocks writes. Malformed complete events, unsafe paths,
exceeded bounds or a missing previously opened store degrade authority; Policy does not
create fallback rules or migrate a damaged log. Repair the store and start a new policy
session. If a writer leaves a `.rules-lock`, stop all writers before removing it. Inspect
any uncertain write before retry: cancellation or cleanup trouble does not undo a
committed append.

## Durable agents

The [Durable contribution](durable.ts) checks input before tool execution and handles
results and completion before the host commits them. Callable deferred tools participate.
Host diagnostics distinguish unavailable or abandoned calls, invalid arguments, blocks,
aborts and interruptions. Execution evidence is unknown when a call may have partially
run. `policy_rules` uses safe replay; `policy_propose`, `policy_approve` and all
`policy_control` calls use unsafe replay.

Observations and completed-call identities live in conversation-scoped `policy.state`;
anchored guidance lives in `policy.guidance`. A replay of the same completed task uses its
recorded decision. Reuse of a provider tool-call ID alone does not make it a replay. These
documents never replace rule store authority. Completion telemetry follows the state
commit and can be lost on a crash between commit and write, rather than duplicated. The
contribution command reports a bounded summary in text and serves the agent view below
with structured `load`, `refresh`, `inspect` and `data` operations.

### Agent view

The Agent app shows an agent's policy in a read-only **Policy** tab of the agent's drawer,
under the [agent views convention](../../docs/conventions/agent-views.md). **Rules** lists
the rules that agent's host enforces, with provenance, effect, overrides and fire counts;
selecting one shows its explanation. **Activity** shows recent tool decisions, **Data**
reads the named data list or one data set, and **State** shows the rule store state. The
view changes nothing; use the agent in chat for policy changes.

## Telemetry

The writer retains local-day segments `YYYY-MM-DD.NNNNNN.jsonl` under
`<policy dir>/telemetry/`. It rotates at 32 MiB and removes old segments on writes
according to the age and byte budgets. A separate macOS descriptor lock serializes
rotation, retention and append. Do not remove that lock file. Unsafe files are not
followed or removed. Bounded queues, lock contention and write errors can lose records;
health distinguishes known losses from uncertain writes. Writer recovery does not repair
unsafe files, and recording failure does not change decisions.

Records describe calls, timing, outcomes, text size and decision evidence. They omit raw
arguments, results and approved table rows by default. Captured shell commands have
bounded best-effort credential redaction; arbitrary secrets are not guaranteed to be
removed. Reports do not expose command captures or read sibling stores. A successful tool
call does not establish the outcome of a worker it started.

`/policy telemetry` and `policy_control` with `from`/`to` select inclusive writer-local
days. `policy_control` also accepts `since`/`until` with seconds and explicit UTC offsets
(`Z` is valid) for a half-open interval of at most 31 days. The reader finds possible
local-day files and filters records by instant. These selections are different; local days
are not UTC filters.

Each page describes retained calls and rule decisions, with byte coverage, omissions and a
continuation. Repeat the same selection with `cursor` from `continuation.nextCursor` until
it is `null`. Pages follow older bytes; new appends above the cursor are outside the
chain. Segment changes, retention and malformed records can leave gaps. Add page counts,
not coverage labels. Complete coverage of retained files is not complete recording; writer
health covers only the current writer's lifetime.

## Validation

```sh
node --test extensions/policy/*.test.mts scripts/settings-contract.test.mts scripts/extension-load-check.test.mts
node scripts/extension-load-check.mts extensions/policy/index.ts
```

`PI_POLICY_TEST_PI_ROOT` selects an installed Pi root for host and schema tests; runtime
does not read it. The [engine](policy.eval.mts) and [starter catalogue](product.eval.mts)
evaluations use isolated stores and inert tools. See the
[evaluation runner](../../evals/README.md) for validation and approved model-backed runs.
Deterministic cases establish the supplied behaviour, not remote provider acceptance or
live workload savings.
