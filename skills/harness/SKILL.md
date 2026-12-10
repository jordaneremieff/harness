---
name: harness
description: >
  Use when adding, changing, removing, testing, packaging, or evaluating any
  surface of the Pi agent harness (Agent Skill, extension-owned tool or
  command, provider, lifecycle hook, TUI, prompt template, theme, package,
  SDK/RPC integration, standalone CLI), when classifying a Pi capability, or
  when changing harness rules and shared contracts. Also use for open-ended
  harness inspection or improvement and for harness work across workers or
  sessions. Do not use to invoke or install an unchanged resource, for ordinary
  application code, unrelated uses of "tool", "skill", or "extension", or Pi
  core development.
compatibility: Pi-specific workflow. The skill validator needs Node.js 22.19 or newer for direct TypeScript execution. Uses the owning repository's `AGENTS.md` (../../AGENTS.md) for binding rules.
---

# Harness

Select, build and verify Pi harness surfaces. The requested capability is the
subject; skills, extensions, prompts and packages are implementation choices
made after the outcome is understood.

## Contract

- Keep the operator's fixed outcome, artifact, destination and architecture.
  Research only choices that are actually open.
- Treat the active Pi package (its `docs/`, `examples/`, declarations and
  `dist/` source) as the authority for version-sensitive claims. The
  repository's `node_modules` carries the same peers; check both before calling
  a symbol absent. A checkout is not proof of what a session loaded.
- Follow the repository's `AGENTS.md` for provenance, privacy, slice isolation,
  worktrees, verification, landing, dependencies and commit form.
- Before designing, look for earlier decisions with `memory_search` or
  `memory_recall`, and read the sourced accounts. Current authority comes from
  the operator's words and the defining source, not from a remembered account.
- For open-ended inspection or improvement, start from the operator's stated
  pain and current evidence: the relevant code, its README, retained sessions
  (the `audit` skill) and memory. Fix what the evidence shows; do not tour the
  whole repository.

## Harness or harness local

- **Harness:** this repository. Shared, published, loaded by every
  installation. Its rules and checks apply.
- **Harness local:** one installation's own skills, extensions, prompts and
  settings in its agent directory. It may compose several slices for one
  person's workflow, needs no repository gate, and is never committed here.

Choose harness local for a personal workflow, a machine-specific or
credential-bound integration, or a composition of slices. When a harness change
alters a public surface that a local item uses, adapt that item; the harness
carries no compatibility for local items.

## Choose the surface

Use the lowest surface that delivers the whole capability. A user's word such
as "tool" or "plugin" does not settle the choice.

| Need | Surface |
| --- | --- |
| On-demand procedure, reference or deterministic script the model runs | Agent Skill |
| Reusable prompt text the operator expands | Prompt template |
| Model-callable action, slash command, provider, event hook, UI, state across turns, interception or enforcement | Extension (owns its tools, commands, providers, hooks and UI) |
| Colours | Theme |
| Distribution of several resources | Package (a distribution surface, not a capability) |
| Driving Pi from another program | SDK, RPC or JSON mode |
| A program useful without Pi | Standalone CLI, optionally wrapped by a skill |

A skill cannot intercept events, register tools, hold live UI or enforce
anything; once a requirement needs one of these, it is an extension.

## New surfaces need authority

A new surface is a new top-level directory, extension slice, skill, prompt
template, theme, `config/` application, non-test script in `scripts/`,
`package.json` script or `pi` key. Work inside an existing surface is ordinary.

- Land a new surface only when the operator's request, or his decision carried
  by another agent with its source and scope, covers it or delegates the choice.
- Otherwise propose it first: the capability, the nearest existing surface and
  why it cannot absorb the change, and the lowest sufficient layer. A runnable
  prototype in an unloaded worktree, with no dependency, credential or live
  store write, may support the proposal.
- A suggested skill needs only a usefulness rationale. Any other agent-proposed
  persistent or recurring mechanism needs a grounded basis (an observed failure,
  a measured gap, or a binding requirement) plus its expected fire rate and
  context cost, an owner, and its removal condition.
- If an unapproved new surface is already on `main`, report it and hold.

## No backward compatibility

Implement only the current contract. Add no shims, migrations, dual paths,
field aliases or readers for retired shapes, and delete superseded machinery in
code, tests, docs and prompts. Data from an older shape has no guarantee of
readability; if a change breaks existing artifacts, the operator decides then.
Tolerant validation of malformed current data is containment, not compatibility.

## Build

**Agent Skill.** The description carries activation: what the skill does, when
to use it, and a "Do not use" boundary, within 1,024 characters. The body is the
procedure needed on every activation, written for a fresh agent: a clear default,
an observable completion condition for each fragile step, and no narrative of
the task that produced it. Put conditional depth in references one level deep
and link them relatively. Add a script only for repeated deterministic work; it
needs `--help`, bounded output, no interaction, and a colocated `*.test.mts`.
Match the directory name to `name`, one plain lowercase word without hyphens.
Validate with:

```bash
node skills/harness/scripts/validate-skill.mts skills/<name>
```

A new or substantially redesigned skill first checks for overlap with existing
skills and public prior art, and is judged on activation (relevant requests load
it, near misses do not) and output. An instruction edit alone needs no paid
trial; the operator may waive a comparison.

**Extension.** Read [extensions.md](references/extensions.md). For removal of a
managed extension after the operator decides, read [removal.md](references/removal.md).

**Other surfaces.** Read the installed Pi document for the surface (for example
`docs/prompt-templates.md`, `docs/themes.md`, `docs/packages.md`, `docs/sdk.md`,
`docs/rpc.md`) and follow it.

Keep temporary probes and evaluation material outside tracked paths. Change only
files you own.

## Verify by claim

Choose evidence by the claim it must support, at the layer that owns the claim:

- Logic: a focused unit test of the changed behaviour.
- Registration and startup: `node scripts/extension-load-check.mts extensions/<name>/index.ts`.
- Skill structure: the validator above. Activation and output are separate claims.
- Terminal rendering, keys, focus and resize: a live or PTY drive, not a
  component test alone.
- Package discovery: an install through Pi in an isolated home, not a checkout.
- Live behaviour the operator experiences: the running surface itself, after
  activation.

Reuse evidence that still applies; recheck what a later edit invalidated. A
passing check proves only what it exercised, so name a material layer you did
not reach. Mocks and fixtures can share the implementation's mistake; prefer a
real boundary when the claim depends on it.

When a material question is about TypeScript call structure (who calls whom
after a refactor), `npx calldiff diff <base>` shows the changed call trees; the
`decompose` skill's calldiff reference covers its limits. It is syntactic
evidence, not proof of behaviour.

## Close

Lead with the state the operator can now see or use, and what it means for him.
Name the surface and the files that matter for review. Report any discovery that
changes his options: evidence against the request's premise, a cheaper route, an
unexpected cost, or an authority the next step needs. Name a limitation only when
it blocks or weakens the conclusion.

Use a compact Mermaid diagram when a flow, lifecycle or ownership boundary is
easier to see than to read, paired with the conclusion it supports.

Keep a lesson where it will next apply: a code fix with a regression test, a
method in its owning skill, an episode-specific observation in memory with its
source, or a standing agent's expertise through `agent_profile`.
