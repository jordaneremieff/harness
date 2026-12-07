# Harness evaluation suites

The `evals/` application owns planning, execution, checks, and review state.
Each evaluated surface owns its cases and synthetic fixtures. Evaluation
definitions are not runtime dependencies of the evaluated surface.

## Import contract

Files directly under `extensions/<name>/` may use these exact package interfaces:

| Consumer | Producer | Supported use |
|---|---|---|
| `*.eval.mts` | `evals/vitest-evals.mts` | `defineSuite` defines a maintained suite. `defineExpectations` defines feature-local decision predicates. Import their types from the same interface. |
| `*.test.mts` | `evals/subjects/pi-sdk.mts` | `piSdkAdapter.validate`, `piSdkAdapter.resolve`, and `runDeterministicChecks` validate resources and checks without model execution. Import transcript event types for synthetic evidence from the same interface. |

Use explicit relative imports. The slice checker matches the consumer and the
resolved producer path. The allowance does not cover runtime modules, fixture
factories, other evaluation internals, or sibling extensions. Do not use it
for paid inference in tests. See the [registry suite](../../extensions/registry/registry.eval.mts)
and its [deterministic tests](../../extensions/registry/registry-evals.test.mts).

Prompt and skill suites use the same interfaces and explicit relative imports
outside the extension slice boundary. Put skill suites (`*.eval.mts`) in the
owning skill directory and deterministic tests in its `scripts/*.test.mts` so
`npm test` includes them. This adds no skill runtime dependency and does not
extend the slice allowance.

The Audit skill owns its [trigger](../../skills/audit/audit-trigger.eval.mts),
[direct output](../../skills/audit/audit-output.eval.mts), and
[plain request baseline](../../skills/audit/audit-baseline.eval.mts) suites.
Use `npm run evals -- validate <suite-path>` and
`node --test skills/audit/scripts/audit-evaluation.test.mts`. The suites use
synthetic evidence and selected read-only resources. They do not prove complete
collection from real session stores or refusal of available mutation tools. The
trigger suite observes a candidate skill read, not a direct slash invocation.
Human review judges output quality and comparative usefulness.

## Execution and evidence

Run suites through the [evaluation CLI](../../evals/README.md) with explicit
participants, effects, and the exact plan digest. Keep results in its ignored
output store. A suite definition, deterministic check, model run, and human
verdict establish different facts; see [verification by claim](../../skills/harness/references/verification.md).
For `human-required` suites, keep quality at `not_assessed` until the operator
supplies a verdict.

## Feature expectations

Put a declaration beside its feature when the question is whether a model
chooses to use it. Stage a scenario that calls for the feature and a control
that does not. Add a distractor that makes the wrong choice plausible. Name
the candidate tools, public guidance and scripted replies. Check structured
calls and results. Provide matching and non-matching examples. Identify an
alternative route when the trace distinguishes one. State the rule for a
removal proposal before the run.

For a claim about a change to the world, check the end state separately from
the choice and allow valid alternative paths to succeed. A flag is observable;
its delivery effect is unknown without separate evidence. A workaround match
nominates a case for review; it does not establish failure.

When a promotion or removal rests on a knockout, the evaluation includes a
case where the reference succeeds, a known failure, a valid alternative route
and controls without the feature. Freeze the expectation family, seed and
stop rule before any held-out run, and report use and outcome separately with
their uncertainty. A prior grant of the exact effect and budget covers the run.
Add a failure signature only when it can change a named repair.

An optional field predicate selects a structural event. The event does not
establish that the situation called for the feature. Keep participant and
cohort choices in the private invocation. See the [measurement commands](../../evals/README.md#feature-measurements).
