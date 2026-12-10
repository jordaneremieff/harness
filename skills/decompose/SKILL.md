---
name: decompose
description: >
  Judge how a code project or a planned design is split into parts: where each
  requirement lives, what every part leans on, and which likely changes force
  edits across many parts. Use when asked to assess how well a codebase is put
  together, to review its architecture or module boundaries, how coupled,
  tangled or modular it is, where a change would spread, whether an outside
  project is sound to build on, to decompose a project, to compare two
  designs, or to check a design before building, including requests that name
  Axiomatic Design, a design matrix or Parnas's criteria. Do not use to divide
  tasks, summarise code without judging its structure, audit Pi sessions,
  review one change, conduct open-ended research, or carry out a refactor.
compatibility: The co-change script needs Node.js 22.19 or newer (direct TypeScript execution), the git CLI, and a repository with commits. calldiff runs through npx for TypeScript call trees.
---

# Decompose

Judge a decomposition by Parnas's test: for each likely change, how many parts
must change? A good part hides a decision that is likely to change, so the
change stops at its boundary. Coupling is a decision that several parts know.
Judge the project without changing it or scoring it.

Keep notes and command output in a scratch directory outside tracked files.

## 1. Frame

- Name the repository and revision (or the plan), the decision the judgement
  serves, and the level: start with the top-level parts as the code organises
  them, about 4 to 15 parts. Tests, docs and build files are rarely parts.
- Read the architecture docs, project rules, manifests and build configuration
  before code. Record each rule that constrains the split (import bans, separate
  build units, stable external names and formats, deliberate separation such as
  a ban on shared modules) with its source and the check that enforces it.
- For an unbuilt design or a comparison of designs, do the same steps from the
  plan, without history.

## 2. Requirements from the outside

Write 5 to 12 requirements from what users see: docs, help, public interfaces,
examples, test names. Each names one observable behaviour and no internal part,
and stays true if the implementation is replaced. Cite the source of each.

## 3. Parts and what each hides

For each part, write its path prefixes and the decision it can change without
edits elsewhere, or "none". Then read history:

```bash
node <skill-dir>/scripts/cochange.mts --repo <project> --part core=src/core --part ui=src/ui,assets --exclude test --since 1y
node <skill-dir>/scripts/cochange.mts --repo <project> --depth 2 --since 6m
```

- Check the window line: a reached limit or a shallow clone means older history
  is missing; raise `--max-commits` or qualify the finding.
- Map the paths listed as unmapped, or say why they are not product code.
- Read the widest commits. Put mechanical tree-wide edits (formatting, renames,
  version bumps) in `--skip` and rerun. Check the bulk commits set aside; raise
  `--bulk` if a real cross-part change hides there.

## 4. Owners and uses

Trace each requirement from its public entry point and record the parts whose
code exists for that requirement alone. Record each direct use between parts
with a citation, as import, build or runtime (callbacks, registries, events,
injected objects). Search each part for every other part's names and paths.

For TypeScript, read [calldiff.md](references/calldiff.md) and use `calldiff tree`
or `calldiff reach` when call structure decides a use; it is syntactic and
resolves by name, so confirm surprising edges in the source.

## 5. Shared decisions

Find what several parts know: formats and field names, identifiers, duplicated
rules or literals, conventions each part implements, external interfaces called
from several parts, call-order or state assumptions, shared mutable objects. Two
leads: identical literals across parts, and pairs that change together above
chance without a direct use. List a pair's commits with `--pair a,b` and read
them. For each shared decision, name every knower with evidence, its home if one
part defines it, and how often the window changed it.

## 6. Likely changes

Choose 5 to 10 changes from the widest and recent commits, open work and plans,
and external interfaces the project tracks. Cite why each is likely. For each,
mark every part that would change, and name observed commits where it happened.

## 7. Read the structure

- **Order:** independent (no uses), layered (uses run one way) or tangled (a
  loop). Say whether a loop needs runtime edges or exists at import time, and
  rank loops by the changes they widen.
- **Base:** heavily used parts. A leaky base widens every change that touches
  its internals.
- **Shared decisions:** with no home, nothing stops a change; with a home whose
  details leak, the knowers still change.
- **Changes:** start with the widest. Compare marked width with observed commits.
- **Homes:** a requirement owned by several parts spreads; a part owning many
  requirements answers to each.

## 8. Test each repair

For each costly split, draft a specific repair: put shared knowledge behind named
operations, hide a base part's internals, move what both sides of a loop need
below them, split a part that hides two decisions, merge parts that hide one, or
add a check that fails when one site keeps the old form.

1. Project the likely changes after the repair and state each width before and
   after. Drop a repair that narrows no likely change.
2. Test it against every binding rule from step 1 and against history. If the
   project keeps the decision spread on purpose, say what that buys and costs.
3. Specify the seam: what moves, the operations across it, callers and starting
   files. Count affected files and tests with a saved search command, and list
   the checks that must pass.
4. Label each claim ran, read or inferred. A repair whose feasibility is only
   inferred is not ready.

## 9. Report

1. Answer the question in two to four sentences: what is sound, what makes change
   costly, what to do.
2. A small top-to-bottom Mermaid flowchart of the relevant parts (ten nodes at
   most): arrows for uses, dashed for runtime, rounded nodes for shared decisions.
3. At most five findings in cost order, each with the coupling, today's width and
   how often it changed in the window, the repair, its projected gain and any
   open decision. Follow each with a fenced work order: Repair, Evidence, Seam,
   Effect, Must not break, Touches, Checks after, Known by, Ready.
4. What stays inside one part, the users of a sound base, and dropped repairs
   with reasons.
5. What you read, the history window and skipped commits, exclusions, and the
   level where you stopped.

Do not score the project or present widths without likelihood and evidence.
