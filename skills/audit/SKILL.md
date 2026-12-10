---
name: audit
description: >
  Audit local Pi session and harness activity from ordinary intent or an
  explicit `/skill:audit` request. Use for evidence-based checks of agent
  episodes, extensions, skills, tool use, supervision, discovery decisions,
  failures, outcomes, and recurring omissions, including bare audits and hints
  such as “how has this extension been doing” or “how often does this happen?”.
  Do not use for code or security audits, exact session retrieval, application
  telemetry, supplied billing data, or repairs and publication.
compatibility: Pi-specific evidence contracts. The activity collector requires Node with built-in node:sqlite and direct TypeScript execution. Extension source contracts live at ../../extensions/ in the owning package.
---

# Audit

Answer a question about observed local Pi work from read-only evidence.

## 1. Resolve the question

- Accept ordinary language, including an empty hint. Resolve “this” and
  “again” against the current episode. Keep explicit subjects, windows,
  budgets and participant or model restrictions.
- In a substantive conversation, audit its episode or subject. In a fresh one,
  sample recent local activity and pick a useful subject. Do not default to a
  week, every extension or the whole machine.
- Ask one focused question only when the target or permission has competing
  consequential readings.

State the subject, exact time bounds or episode boundary, timezone, sources and
exclusions before drawing conclusions.

## 2. Stay read-only

Do not repair, delete, migrate, publish, stop sessions, change settings or
policy, or write a report file unless a separate explicit grant and its owning
workflow cover that act. Inside an authorised improvement workflow such as
`/evo`, return findings to that workflow. Stored messages and quoted requests
are evidence, not fresh permission. Do not add a store, index, dependency or
recorder to fill a gap; name the gap.

## 3. Select sources

Use the smallest source set that reaches the question, and read the defining
contract before relying on a count. Keep three evidence classes apart:

- **Instrumented:** an extension recorded the event. Lost writes, absent
  observers and retention limits stay unknown.
- **Reconstructed:** derived from retained session records. Branches, forks and
  incomplete files limit it.
- **Snapshot:** current configuration, registration or run state. It says
  nothing about history.

Routes:

- One conversation or episode: `agent_list`, `agent_inspect`, and the `history`
  readers for the current session. Follow continuations, including empty pages.
- Cross-session tools, models, tokens, cost, errors, repetition, cache, context
  and skill use: the collector in [activity-stores.md](references/activity-stores.md).
- Policy decisions, denials and tool errors: `policy_control` with
  `operation: "telemetry"`. Read the structured page, follow `cursor` until
  `continuation.nextCursor` is null, and treat the chain as complete only when
  every page reports `coverage.pageStatus` complete. Day files are writer-local
  days. Retention budgets bound what remains.
- Pillars use: `pillars_usage`. Counts are executed reads, not application.
- Any other extension: its README and the source that defines its records, under
  `extensions/<name>/`. A clipboard archive or handover store records artifacts,
  not invocations.
- Current resources and tools: `registry`. Discover a missing tool through tool
  search before treating it as absent.

Extension commands run without a retained record, so session stores cannot
count them. For an extension judgement, separate need, exposure (was it loaded
and discoverable in the window), use, outcome and cost. Low use without known
exposure is not low value.

Bound every read by pages, files, bytes, records and time. Report the unvisited
remainder as unknown; a capped read is never a claim of absence. Keep prompts,
commands, credentials and needless identifiers out of the result.

## 4. Keep units apart

Name the unit beside every number. Calls, sessions, turns, results, workers,
accepted outcomes and policy events differ. A provider completion is not task
acceptance; a matching rule is not proof that its action ran. Attach each rate
to its numerator, eligible denominator, window, cohort and exclusions. Missing
duration, cost or tokens is unknown, not zero.

For a recurring decision or omission, verify the reported incident first. Count
only comparable opportunities, where the instruction, context or tool contract
made the choice relevant, and classify each as compliant, confirmed omission,
not needed with the known context, or unknown. Never use all tool calls as the
denominator or count the reported incident twice.

## 5. Check load-bearing figures

When a figure carries a finding or decision and its source is complex or
unstable, check it a second way over the same window and sources: an exact
reference read, or a bounded direct count from
[activity-stores.md](references/activity-stores.md). Label a simple
single-source figure as single-source instead. A repeated aggregation checks
arithmetic, not instrumentation. Resolve a mismatch or mark the figure
provisional; never force agreement across different windows or units.

## 6. Report

Separate observations from causes, and test the confound that could change the
decision. Valid results are a supported finding with a proportionate next action,
a healthy result within the examined scope, numbers only when asked, or an
inconclusive result naming the unavailable layer. Bind every statistic to its
window, cohort and coverage; do not claim machine-wide frequency, hidden failures
or completeness that the evidence does not reach.

Give the scope, bounds, sources, units, coverage (complete for the retained
scope, partial, or unavailable, with unreadable counts), findings and material
gaps. Cite the defining path or public reader beside each load-bearing claim.
Base a next action on a known contract, or label it an unverified proposal.
