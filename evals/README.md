# Evaluations

This application plans, runs, and records maintained evaluations. Each suite
names its adapter, subject, cases, checks, limits, requested effects and review
policy. The CLI uses the explicitly named suite and loads Vitest only in the
approved child process. See the [evaluation suite convention](../docs/conventions/evaluation-suites.md)
for the import contract.

## Commands

Run all commands from the repository root. The participant
`anthropic/claude-model:high` below is a placeholder; replace it with the selected
provider, model ID, and thinking level before planning or execution.

```bash
npm run evals -- validate extensions/pillars/reader-comprehension.eval.mts

args=(extensions/pillars/reader-comprehension.eval.mts
  --participant anthropic/claude-model:high --repetitions 1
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

An expectation measures a model's choice at a known decision point. It is not
a Vitest suite. Use `npm run evals -- <command> <private-plan.json>` from the
checkout under test. The plan itself selects the effects and limits. Keep plans,
generated worlds, labels, and results out of Git.

`worlds` creates the named set; `trial` measures the selected expectations and
creates missing worlds under the same budget. Both take the following plan.
Replace the model placeholders with exact configured provider/model IDs.

```json
{
  "declarations": ["extensions/agent/coordination.eval.mts"],
  "expectations": ["passive-progress", "passive-result"],
  "series": "coordination",
  "set": "optimisation",
  "generator": "provider/generator:off",
  "participants": ["provider/subject:low"],
  "credentials": "configured",
  "repetitions": 1,
  "worldsPerNeed": 2,
  "budget": {"maxExecutions": 20, "maxMinutes": 10, "maxUsd": 0.5, "maxTurns": 3, "maxOutputTokens": 4096}
}
```

The generator writes prior dialogue, not the decision cue or its label. Each
series fixes the recipes and authored action/abstention cues before the first
model call. `optimisation`, `acceptance`, and `confirmation` use different
context recipes. `worldsPerNeed` selects contexts before the subject acts.
`trial` writes full synthetic choices for optimisation, aggregate results for
held-out sets, and a record of each holdout exposure. Use acceptance to test a
candidate. Reserve confirmation for the final candidate; the store permits one
opening per series. This tests new context, not new cue wording. Store access is
not a security boundary between an optimiser and its evaluator.

The current trial host requires macOS. The selected candidate extensions load
in a new ordinary Pi SDK session with a disposable Git repository and isolated
home. A separate process calls the selected model. Tool replies in the decision
window are scripted: no subject-selected operation runs against a real service.
For supported coordination choices a separate scripted peer replays the call
through the registered Agent tools. The report distinguishes the subject's use,
the synthetic receipt, the peer's retained result, and observed recipient model
requests. Zero requests means none during the observation window. A missing
outcome does not mean failure. The observed cost limit is not a hard spend cap.

Read `uses` against `observedOpportunities`, not all scheduled cases. Unresolved
opportunities have unknown outcomes. Control uses refer to cases where the
feature is not required. `allOfK` refers only to complete repeat groups. Use
`repeatFrom` to select a prior completed optimisation trial of the same candidate
and worlds. Only consistent passes qualify for fewer repetitions. Failures and
rare-critical expectations keep their repetitions. Optimisation summaries group
failed expectations, alternative routes, and workaround leads for local review.

`calibrate` accepts a preparation plan with `action: "prepare"`, `runs` (local
optimisation trial IDs) and `labelSet` (a local name). Label the returned **local
packet** without the join key, model names or automatic scores. Each row names
the behaviour to label because one cue can test two different behaviours.
Preserve observed calls and flags. The label file is a JSON array of `{reviewId, need, use, pass}`;
use `null` for unknown. A comparison plan supplies `action: "compare"`, the same
`labelSet`, and `labels` (the absolute path to the private file). The result counts
false positives, false negatives, missing labels and unscorable observations.
It does not turn synthetic labels into field estimates.

`field` needs only `declarations`, a consented ordinary Pi session directory as
`source`, and a closed UTC month as `period` (`YYYY-MM`). It does not call a
model or transmit the result. The printed digest is for review before release.
Keep raw counts, sessions, prefixes and labels on their source machine. Each
cell counts distinct sessions at the first matching decision for its expectation
and model family. It is **not** a per-opportunity rate. At least five sessions
and sufficient counts in linked groups are required for a disclosed band. A
null cell means suppressed or unknown, not zero. Rare-critical symbols are
omitted. The commit identifies the analysis code, not the harness a session
used. One canonical seal per closed UTC month prevents a different selection
from producing another release. Do not erase seals to recompute published
months. This is not a formal privacy guarantee. The field reader does not
support Durable SQLite stores.

`ledger` records a prediction (`action: "predict"`, `id`, `rationale`,
`prediction`, `baseline`, `candidate`, `scope`) and an observation (`action:
"observe"`, `id`, `observed`, `scope`, `metrics`). `action: "list"` reads the
local ledger. A measured difference is evidence under its stated conditions,
not an instruction to change the harness.

## Limits and states

A plan records wall-time limits, execution limits, and an observed cost limit. For each execution, the Pi adapter gives the session a shallow copy of the resolved model whose `maxTokens` is the lower of the model ceiling and `maxOutputTokensEach`. Provider-reported output usage is still checked after execution as a backstop, and a provider `length` stop is recorded as limit exhaustion. Cost enforcement occurs after each execution. It is not a hard spend cap because one execution can cross the observed limit.

Operational terminal states are `completed`, `partial`, `blocked`, `cancelled`, `timed_out`, and `failed`. A run is `partial` only when its child outcome is not clean and its recorded evidence contains both an execution with no errors and an execution with errors. When every recorded execution errors, the existing cause classification remains `blocked`, `cancelled`, `timed_out`, or `failed`. A `partial` run is operationally incomplete, and `run` exits nonzero for it.

Quality states are `pass`, `fail`, `inconclusive`, and `not_assessed`. Operational success does not imply quality success. Human-required suites remain `not_assessed` until `adjudicate` records an immutable verdict. A `partial` run permits a human `pass` or `fail` only with `--scope usable-executions`; the adjudication records the exact usable execution identifiers covered by that verdict. An unscoped partial adjudication and any conclusive adjudication of a `blocked`, `cancelled`, `timed_out`, or `failed` run are rejected. Deterministic quality assignment remains limited to `completed` runs.

## Evidence and review

Each run writes private evidence under `.evals/<run-id>/`, excluded from Git and npm install archives. Evidence includes the exact plan, state, generated Vitest config, bounded child logs, Vitest JSON, normalized executions, usage, errors, effective model data, and a review artifact. Terminal state and `review.json` both record coverage as `plannedExecutions`, `usableExecutions`, `excludedExecutions`, `usableExecutionIds`, and `exclusions`. Every exclusion carries its `executionId` and `errorTypes`; missing planned evidence is identified as `MissingExecutionEvidence`.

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
