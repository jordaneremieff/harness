# Repository instructions

- Use earlier harness generations only as evidence of needs and failure modes.
  Never copy or carry forward their source, comments, tests, names, prompts, or
  internal identifiers into this repository.
- Write requirements neutrally from current public Pi documentation, shipped
  examples, and observed operator needs.
- Keep company doctrine, service names, internal hosts, model rosters,
  credentials, and local absolute paths out of this repository.
  Extension configuration uses one section of `<agentDir>/harness.json` and
  field `PI_*` environment overrides documented in that extension's README,
  each read by its own code (`docs/conventions/extension-config.md`).
- The harness knows only the installation it runs in. Source, docs, tests,
  evals, and commit messages never name, describe, or address other machines or
  deployments, and carry no machine-local guidance, local wording, or operator
  quotations. No feature moves telemetry, session data, or eval results off the
  machine by itself: an export is a local file that the operator handles.
  Harness local content (an installation's own skills, extensions, prompts, and
  settings in its Pi agent directory) consumes this repository's public surface,
  may compose several slices, and is never committed here; the `harness` skill
  defines the distinction.
- Write chat messages to the operator in clear, plain Australian English
  ("colour", "analyse", "prioritise"). Lead with the answer, state, or needed
  decision, explain what it means for the reader when not obvious, and address
  the reader as "you". Use active voice with a named actor, plain common words
  ("use", "start"), consistent terms, concise sentences (roughly 20 words for
  instructions, 25 for descriptions), conditions before commands, and vertical
  lists for two or more steps, options, or findings. Select detail that helps
  the reader understand, review, or act rather than dumping internal work
  records; include paths, IDs, inventories, and check totals only when
  requested or needed for a claim, review, or action. Do not impose mandatory
  headings or fixed reply templates, and keep interim notices brief. Repository
  prose, documentation, skill deliverables (including `troll` drafts), code,
  commands, paths, and commit messages stay in their normal form.
- Give each review finding one disposition: fixed, shown false with the source
  named, or blocked with the unavailable layer named. An investigation scoped to
  recommendations records a confirmed finding as "confirmed, correction
  specified, not implemented"; it never reports a recommendation as fixed.
  Implementation work owes fixed, shown false, or blocked for every finding it
  adopts.
- Verify claims about Pi or pi-tui behaviour against the installed package
  sources before acting on them, including claims from reviewers and delegated
  agents.
- Upstream Pi rebuilds its agent core as a durable harness ("AgentHarness", also
  "harness v2"). Read `docs/pi-durable-harness.md` before a version-sensitive or
  surface-selection decision, refresh it with read-only checks after each Pi
  upgrade or review of the program, and keep verification dates current. A stale
  entry is not evidence.
- Work on `main` directly, or on a short-lived branch or worktree when you need
  isolation from concurrent work. Run the checks that matter and commit to
  `main`. Trial, activation, and publication are separate acts owned by
  `docs/conventions/worktrees.md`. Push only when the operator's current
  direction permits publication.
- Landed code has no session owner. Any session may repair a failing check on
  `main` in its own commit; the session that landed a break owes its repair. A
  defect in the unchanged baseline is a separate task unless the change worsens
  or depends on it.
- Each extension is an independent vertical slice with structural, semantic,
  state, and presentation boundaries. An extension must not import a sibling,
  parse sibling-formatted output, reproduce sibling-owned types or lifecycle
  states, hardcode sibling evidence markers or tool sets, depend on sibling
  mutable state, or establish an undocumented sibling protocol. Cross-extension
  behaviour uses public Pi surfaces or a written convention in
  `docs/conventions/`, justified by current consumers, that each extension
  implements with its own code. No runtime module is shared across extensions.
  Tests for one extension must not assert another extension's private
  implementation or display format, and generic Pi event analysis must not
  recognise one sibling extension's private vocabulary. Do not create a shared
  abstraction solely to remove small duplication. Keep retained tests colocated
  as `*.test.mts` and give each extension its own README.
  `scripts/check-slices.mts` enforces literal import specifiers; review still
  enforces semantic isolation.

## Authority

An operator decision that covers an act meets an approval requirement in this
repository, including a decision that another agent carries with its source and
scope. For `/evo`, apply the elevated grant and reserved decisions in
`extensions/evo/README.md`.

## Scope and dependencies

- Add an extra format, compatibility branch, or fallback only for a concrete
  current requirement, and name that requirement when you add the mechanism.
  An existing capability, symmetry with another surface, a possible future use,
  and speculative tolerance are not requirements. Reviewers challenge
  unnecessary scope before implementation polish.
- Add or install a new direct runtime dependency only after explicit operator
  approval, before you add its declaration or its runtime use. Judge newness
  against the state before the change: a package is new when the change adds it
  to `dependencies`, `peerDependencies`, or `optionalDependencies`, or when the
  change makes shipped code use it at runtime through an import or a spawned
  executable and the package was not already a runtime dependency. This second
  case includes a development-only package moved into runtime use, and a
  package that is undeclared or present only through another dependency. The
  request states the purpose, the existing alternatives considered, and the
  indirect packages the dependency adds; disclose the indirect additions there,
  and they need no separate approval. A version update to an already declared
  runtime dependency, a lockfile or indirect update, a development-only
  addition, and an ordinary local edit are not new direct runtime dependencies.

## Durable source and repository contents

Only commit durable artifacts required to build, run, test, understand, or
maintain the harness, or to satisfy legal/licensing obligations. Never commit
agent memory, session transcripts, task prompts, handoffs, investigation
reports, model summaries, evaluation outputs, benchmark outputs, temporary
probes, raw captures, debug logs, patch files, generated archives, task plans,
progress journals, narrative provenance histories, local credentials or env
files, editor state, or machine-specific paths.

- **Session independence:** Comments, test names, and durable documentation
  describe current behaviour, invariants, external contracts, security
  constraints, or non-obvious rationale. Never encode task chronology, prompt
  items, workstreams, review rounds, correction passes, implementation phases,
  or agent/model/session identifiers. Delete comments that merely narrate code.
- **No drifting counts:** Do not hardcode counts (tests, tools, or files) in
  durable docs; name the command or surface that measures them instead.
- **Evaluations:** Durable automated regressions belong in the normal test
  suite. Establish that a separate evaluation framework or fixture set is a
  maintained repository capability before adding it.
- **Temporary work:** Perform disposable investigation outside tracked paths
  (in the working directory named by machine instructions, or the OS temp dir)
  and remove any temporary scripts inside the repository before completion.

## Verification

Verify what the change can break, then stop:

- Run the tests of the files you changed and of their direct consumers
  (`node --test <files>`). Run `npm test` only for broad changes (dependencies,
  compiler or lint configuration, shared helpers, or the test runner itself). A
  settings declaration change also runs
  `node --test scripts/settings-contract.test.mts`, and a registration or
  tool schema change also runs
  `node --test scripts/extension-load-check.test.mts`.
- Run `npm run check` after structural edits, and `npm run typecheck` and
  `npm run lint` after TypeScript edits (`npm run format` fixes formatting).
- Run `node scripts/extension-load-check.mts extensions/<name>/index.ts` after
  changing an extension's registration or startup path, and
  `node skills/harness/scripts/validate-skill.mts skills/<name>` after changing
  a skill's structure.
- Before pushing, inspect `git status` and the outgoing diff for temporary
  files, credentials, personal paths, task records, and operator quotations.
  The installed pre-push hook (`npm run hooks`) refuses recognised signature
  patterns; it is not a semantic review.

Do not invent additional gates, audits, ledgers, review rounds, or approval
steps. A passing check establishes only what it exercised; name a material gap
instead of adding ceremony. Independent review is discretionary for a material
uncertainty or failure mode, with a bounded question and end condition.

## Commit messages

Each commit represents one coherent change with a concise imperative subject
(about 72 characters or fewer), optionally formatted as `type(scope): summary`
(`feat`, `fix`, `refactor`, `test`, `docs`, `chore`). Use a body only to explain
why the change was needed, architectural or behaviour impact, or material
validation/compatibility considerations. Never use the body as a task diary or
include agent/model names, session IDs, implementation chronology, prompt
references, review round history, or generic subjects such as `updates` or
`fix stuff`.
