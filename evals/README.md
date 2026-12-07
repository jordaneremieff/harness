# Evaluations

This application plans, runs, and records maintained evaluations. Each suite
names its adapter, subject, cases, checks, limits, requested effects and review
policy. A suite runs in a controlled SDK child. A feature trial records choices
without executing tools. Both hosts dispatch one approved execution at a time.
See the [evaluation suite convention](../docs/conventions/evaluation-suites.md)
for the import contract.

## Commands

Run from the repository root. Set `participant` to the exact provider, model ID and thinking level for this invocation.

```bash
npm run evals -- validate extensions/pillars/reader-comprehension.eval.mts

args=(extensions/pillars/reader-comprehension.eval.mts
  --participant "$participant" --repetitions 1
  --allow-home-credentials
  --grant-effect paid-model-inference
  --grant-effect credential-command-execution
  --grant-effect credential-refresh
  --grant-effect read-approved-model-credentials
  --grant-effect credential-resolution)
npm run evals -- plan "${args[@]}"
# After you approve the plan, set digest to its exact sha256 value.
npm run evals -- run "${args[@]}" --approve "$digest"

npm run evals -- inspect <run-id>
npm run evals -- inspect <run-id> --summary
npm run evals -- inspect <run-id> --summary --case <case-id>
npm run evals -- inspect <run-id> --case <case-id> --case <another-case-id>
npm run evals -- inspect <run-id> --reveal
npm run evals -- adjudicate <human-reviewed-run-id> --verdict pass --notes "Human review notes"
npm run evals -- adjudicate <partial-run-id> --verdict pass --scope usable-executions --notes "Scoped human review notes"
npm run evals -- delete <run-id> --approve <run-id>
```

Repeat `--participant`, `--case`, `--variant`, `--credential-env`, and
`--grant-effect` where needed. Paths and run IDs are positional. `run`
recomputes the plan and requires its exact digest.

`validate` resolves declared resources and runs the subject adapter's case and check parsing without creating a model runtime or performing inference. Plan creation repeats adapter validation across the complete suite before producing an approval digest, including cases omitted by a selection.

`--allow-home-credentials` explicitly exposes `HOME` to the controlled child. `--credential-env NAME` exposes only that named variable. The child receives no general copy of the parent environment. The approved digest covers the participant roster, repetition count, credential sources, granted effects, cases, selected variants and their complete configuration, subject resolution, and limits. This includes extension flag values declared by a variant.

## Feature measurements

Use a private trial plan to ask whether a model chooses a feature in an authored
scenario and whether it also chooses it on a control. The declaration lives
beside the feature. The runner builds matched histories from a seed without
model calls. It sends only the synthetic history, cue, selected tool declarations
and declared public prompt sections to the selected model. This is not a full
Pi session. The host never executes a model-selected tool. Replies are fixtures.
An optional outcome check measures a separate observable result; a passive flag
alone does not establish delivery or wake.

`npm run evals -- trial <plan.json> [<export.json>]` takes these plan fields:

- `declarations`: explicit paths to trusted expectation modules; `expectations`: optional subset of their IDs. A harness local declaration may compose public tools from several slices. Its extension entry points must resolve inside the candidate checkout. No automatic discovery runs.
- `seed`, `set` (`optimisation`, `acceptance` or `confirmation`), `worldsPerNeed`, `repetitions`, and optional `depth` in pairs of prior turns. Optional `kinds` selects from `fresh`, `unfinished`, `late` and `distractor`. The builder varies context, not the underlying task. Final confirmation opens once per seed in the evidence store.
- `participants`: exact `provider/model:thinking` IDs for this invocation. Set `credentials` to `configured` to permit their use. Set `budget` fields `maxExecutions`, `maxMinutes`, `maxUsd`, `maxTurns`, and `maxOutputTokens`. One turn records the immediate choice with no tool reply. More turns allow scripted replies. Observed charges stop subsequent calls, not the current call.
- Optional `variant`: choose one expectation, its zero-based `featureIndex`, an optional exact `sentence`, an equivalence `margin` between zero and one, and a `families` mapping from each participant ID to a different family label. The original, removal and original-repeat arms receive the same world. The runner checks the first request for collateral changes and all removal requests for the selected feature. Removing a description sentence keeps the tool and its parameters.

Use and control rates use the first repetition per world. Missing decisions
widen the possible rates. Intervals describe the tested contexts under
independent world executions, not a population of real requests. Paired effects
use one fixed final look, adjusted for the declared families. The original-repeat
arm estimates the spread of repeated choices. A difference within that spread
is inconclusive. A wide interval is not evidence of equivalence. No result
removes a feature. The summary separates rendered reach, choice, known routes,
and observed outcomes. A matched scripted receipt does not show a live effect.

A clean checkout permits a local export of denominators, missing counts, reach,
routes, outcomes, cost, cache reads and writes, and token totals. Commit,
context and declaration digests identify the inputs. Both the expectation and
the participant have opaque IDs. Matching inputs and observations produce
identical file bytes; model choices and charges can vary.
`npm run evals -- compare <earlier.json> <later.json>` compares compatible
trial exports. It reports use and control-rate differences with per-row
uncertainty; aggregate counts do not preserve paired observations.

For a field comparison, pass one trial export and one canonical monthly seal
from the repository's evidence store (`.evals/field-digests/YYYY-MM.json`).
Either input order works. `compare` does not find seals, reopen sessions,
collect new field data, or transmit either input. Matched rows use the same
maintained declaration and clean analysis commit, not just the same name.
The seal's commit identifies the analysis code, not the revision used by the
observed sessions. Seals that lack a declaration identity remain immutable
and return no comparison evidence.

For each trial participant and arm, the structural unit is the first eligible
assistant batch in the first repetition of each world. Counts distinguish
eligible batches, marked checks, unresolved checks within eligible batches,
observed worlds without a match, and unclassified worlds. The field unit is
the first eligible retained batch per session, expectation and cohort in the
closed UTC month. The comparison shows the released event and check bands
alongside the synthetic counts. Suppressed bands and field check missingness
remain unknown. Opaque participants and cohorts do not form pairs. The
comparison does not estimate uptake differences, opportunities, appropriateness,
delivery, or individual session behaviour. Keep plans and private evidence
out of version control.

`field <plan.json>` takes maintained `declarations` from the checkout, an absolute,
consented session directory (`source`) and a closed UTC month (`period`). It
collects ordinary `.jsonl` and Pi Durable `.sqlite` files within that directory
and its immediate subdirectories. It does not search other storage roots. Optional
`cohorts` assign exact provider/model pairs to labels `a`, `b`, or `c`;
without assignments there is one group. It prints a digest for local review.

Each event represents the first eligible structural observation per session,
expectation and cohort. Ordinary sessions enter the month by their file header;
Durable conversations use the first timestamped message in raw stored history
because Pi exposes no conversation creation time. The ordinary and Durable
month boundaries therefore refer to different lifecycle events. Both count
from the latest retained branch or context and exclude forks. Durable collection
deduplicates copies by Pi's persisted provider session identity. The measure
covers direct model calls, not nested calls. It does not derive notice
provenance from message text.

For Durable sources, collection checks the database and recovery files for
changes around capture. SQLite validates and opens only the private disposable
copy. The runner rejects a non-empty WAL if SQLite finds no committed frames
in it. It also rejects changed, unreadable or oversized selected inputs instead
of releasing partial counts. No session payload goes to a model or into the
digest.

A flag count is not a count of cases that needed the flag. The digest labels
applicability and rendered reach as unknown. Route counts, where observable,
remain in process. Small or linked cells are suppressed. A null cell does not
mean zero. A seal prevents a second release for the same month from the same
store. Do not remove seals to recompute a released month. This is not a formal
privacy guarantee.

`ledger <plan.json>` records a private prediction (`action: "predict"`, `id`,
`rationale`, `prediction`, `baseline`, `candidate`, `scope`), its observation
(`action: "observe"`, `id`, `observed`, `scope`, optional `metrics`), or lists
entries (`action: "list"`). Record the prediction before collecting results.

## Limits and states

A plan records wall-time limits, execution limits, and an observed cost limit. For each execution, the Pi adapter gives the session a shallow copy of the resolved model whose `maxTokens` is the lower of the model ceiling and `maxOutputTokensEach`. Provider-reported output usage is still checked after execution as a backstop, and a provider `length` stop is recorded as limit exhaustion. Cost enforcement occurs after each execution. It is not a hard spend cap because one execution can cross the observed limit.

Operational terminal states are `completed`, `partial`, `blocked`, `cancelled`, `timed_out`, and `failed`. A run is `partial` when its child outcome is not clean and its receipts include both usable and errored executions. A cost stop after a usable execution is also `partial` when it leaves planned slots unstarted. Those slots have no receipts. When every recorded execution errors, the existing cause classification remains `blocked`, `cancelled`, `timed_out`, or `failed`. A `partial` run is operationally incomplete, and `run` exits nonzero for it.

Quality states are `pass`, `fail`, `inconclusive`, and `not_assessed`. Operational success does not imply quality success. Human-required suites remain `not_assessed` until `adjudicate` records an immutable verdict. A `partial` run permits a human `pass` or `fail` only with `--scope usable-executions`; the adjudication records the exact usable execution identifiers covered by that verdict. An unscoped partial adjudication and any conclusive adjudication of a `blocked`, `cancelled`, `timed_out`, or `failed` run are rejected. Deterministic quality assignment remains limited to `completed` runs.

## Evidence and review

Each run writes private evidence under `.evals/<run-id>/`, excluded from Git and npm install archives. Evidence includes the exact plan, state, bounded child logs, an execution manifest, receipts and a review artifact. Each receipt identifies its approved plan and execution, with the transcript, usage, errors and effective model data. If the receipts do not match the plan, the CLI records a failure and withholds coverage, review and adjudication. Otherwise terminal state and `review.json` both record coverage as `plannedExecutions`, `usableExecutions`, `excludedExecutions`, `usableExecutionIds`, and `exclusions`. Every exclusion carries its `executionId` and `errorTypes`; missing planned evidence is identified as `MissingExecutionEvidence`.

`review.json` uses variant display labels and includes full synthetic fixture context. Entries with errors remain visible as `excluded`, including their outputs, normalized transcript events, usage, errors, and exclusion reason, but omit `checks` so those results cannot be treated as scored evidence. `variant-map.json` remains separate and appears in output only through `inspect --reveal`. Withholding that map does not make full inspection anonymous: execution identifiers include variant identifiers, state coverage repeats them, and evidence payloads can identify the variant.

Deterministic checks are structural or lexical floors. Passing them does not establish semantic quality.

### Navigate evidence

Start with `inspect <run-id> --summary` for operational and quality status,
coverage, and case inventories without payloads. Missing executions count
within exclusions. Usable means no execution error, regardless of scored
checks. Missing review evidence is separate from missing execution evidence.

Use repeatable `--case <case-id>` for planned cases in plan order. Selection
retains totals for the full run and adds coverage for the selected cases.
With `--summary` it returns case inventories; without it, full selected review
entries, including excluded evidence. Plain inspection returns the entire
saved state and review. Use `--reveal` only with full or selected detail;
no view promises anonymity.

Navigation reads the saved plan and current artifacts without rewriting them.
A run in progress can change between reads. Malformed or unreadable evidence
is an error, not a missing execution or a silent omission.

## Pi adapter

The Pi adapter uses public SDK services and `AgentSessionRuntime`. By default, it creates an empty per-execution working directory and resource directory, disables discovered resources, and permits only explicit suite resources. A variant's optional `cwd` selects an existing directory, relative to the suite file or absolute. Validation resolves its canonical path into the approval digest. Tools then operate from that directory; runtime cleanup removes only the adapter's sandbox, never the selected directory. This option does not enable resource discovery: suites must still declare their complete selected tools, context files, skills, prompts, and extensions. Explicit cwd evaluations are not filesystem sandboxes; requested effects must describe their intended reads and mutations. It seeds an in-memory `SessionManager` before session creation, resolves the exact provider and model through `ModelRuntime`, checks approved authentication, binds explicit extensions, requests aborts on limits, and disposes the runtime.

The adapter supports prompt, skill, extension, and ad hoc subjects through JSON Pi configuration. Its preflight parser requires each case to have valid user or assistant seed messages and a non-empty prompt. Check configuration accepts only the fields documented below; unsupported check types, misspelled fields, and malformed values are rejected with the case and check identifiers before planning. Variant configuration may include `extensionFlags`, an object whose values are booleans or strings. The adapter passes those entries to Pi as `extensionFlagValues` when constructing session services; omitted flags preserve Pi's defaults. It records the full normalized transcript, public run-entry usage, loader diagnostics, requested and effective provider/model/thinking values, response model, checks, and errors. Persisted and review events retain system, user, assistant, and tool-result messages, including seeded fixtures; custom messages are excluded. System events preserve instruction text, timestamps, section replacements and removals, and complete tool additions and removals in JSON-safe metadata. Empty instruction text does not discard a system event that changes sections or tools. Deterministic transcript checks observe only post-seed events from the current execution.

Usage totals include post-seed assistant and tool-result usage, compaction and branch-summary usage, and standalone native `usage` entries regardless of their `kind`. Each entry contributes once. Reasoning tokens remain a subset of output tokens, not an addition to them. Reported costs are observed usage costs, not billing evidence or a hard spend cap. The existing aggregate output-token limit also includes standalone usage.

### Command lifetime boundary

The ordinary Pi SDK does not expose an admission barrier for work launched through an extension's void `sendUserMessage()` API. A command can return while its injected prompt still awaits an input handler or other preflight work. Pi marks the run active only after input preflight. `waitForIdle()` and `abort()` do not own that preflight, and runtime disposal does not prevent it from starting a later provider request. The adapter therefore does not establish complete output, error, usage, or cancellation evidence for command-launched asynchronous work. Do not use such commands as completed evaluation evidence. Direct prompts and commands that perform no asynchronous model work retain their existing behavior. This boundary requires a public host admission and cancellation contract; a wait for a settled event alone would also hang commands that start no run.

### Transcript check types

A `tool-call` check has config `{ name: string, argumentsContain?: string[], present?: boolean }`. It matches the exact tool name and requires every `argumentsContain` substring in the JSON-serialized call arguments. `present` defaults to `true`; set it to `false` to assert that no matching call occurred.

```ts
{ id: "read-live", type: "tool-call", config: { name: "read", argumentsContain: ['"path":"input.md"'] } }
{ id: "no-shell", type: "tool-call", config: { name: "bash", present: false } }
```

A `tool-result` check has config `{ name: string, isError?: boolean, contentContains?: string[], contentOmits?: string[] }`. It requires a matching result, optionally constrains whether the result has a normalized error, requires every `contentContains` substring, and rejects content containing any `contentOmits` substring. When the transcript contains the originating call, the check resolves `toolCallId` and matches that call's name instead of trusting the result name alone.

```ts
{
  id: "policy-blocked",
  type: "tool-result",
  config: { name: "read", isError: true, contentContains: ["Blocked"], contentOmits: ["approved"] },
}
```

### Reader comprehension suite

The [Pillars evaluation guide](../extensions/pillars/README.md#behavioral-evaluations)
owns the case coverage, supplied-source profile, validation, and evidence limits
of [`reader-comprehension.eval.mts`](../extensions/pillars/reader-comprehension.eval.mts).

### Message role mapping suite

The [Pillars evaluation guide](../extensions/pillars/README.md#message-role-mapping)
owns the case coverage, supplied-source profile, validation, and evidence limits
of [`message-role-mapping.eval.mts`](../extensions/pillars/message-role-mapping.eval.mts).

## Deterministic development checks

These commands do not call a model:

```bash
node --test "evals/*.test.mts" "evals/subjects/*.test.mts"
npm run typecheck
npm run lint
npm run check
npm test
```
