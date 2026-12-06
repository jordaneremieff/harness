# Harness evaluation suites

The `evals/` application owns planning, execution, checks, and review state.
Each evaluated surface owns its cases and synthetic fixtures. Evaluation
definitions are not runtime dependencies of the evaluated surface.

## Import contract

Files directly under `extensions/<name>/` may use these exact package interfaces:

| Consumer | Producer | Supported use |
|---|---|---|
| `*.eval.mts` | `evals/vitest-evals.mts` | `defineSuite`, `EvaluationSuite`, and `EvaluationCheck` define a maintained suite. |
| `*.test.mts` | `evals/subjects/pi-sdk.mts` | `piSdkAdapter.validate`, `piSdkAdapter.resolve`, and `runDeterministicChecks` validate suite resources and deterministic checks without model execution. |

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
