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
compatibility: The bundled script needs Node.js 22.19 or newer (direct TypeScript execution) and no packages. Reading commit history needs the git CLI and a repository with commits.
---

# Decompose

Use two grids. The requirements grid locates observable behaviour and what
its owners depend on. The change grid applies Parnas's test: which parts must
change for a likely change? A use gives change a route; a hidden decision stops
it at a boundary. Judge both grids together. Width counts parts, not effort
inside them. Judge the project without changing it or giving it a score.

Read [example.md](references/example.md) if the method or output is unfamiliar.
For Axiomatic Design requests, read [the order words and Axiomatic Design](references/example.md#the-order-words-and-axiomatic-design)
before using Suh's terms. The script classifies the dependency graph, which
is not always equivalent to classifying his design matrix.

## 1. Frame what is judged

- Name the repository and revision or plan, the decision this judgement serves,
  and the level of detail. Start with top-level parts as organised in the code.
  Aim for 5 to 12 requirements and 4 to 15 parts. If the question concerns every
  peer (such as every plugin), keep each peer and limit the rows. Tests, docs
  and build files rarely count as parts. State exclusions.
- Keep grid files, command output and notes in one scratch directory outside
  tracked files unless the request names a location. This is the ledger.
- Read architecture and project rules, manifests, build and tool configuration
  before implementation code. Identify language and import restrictions,
  separate build units, runtime wiring, externally stable names and formats,
  guarantees such as no extra startup request, and test reach and availability.
  Record each constraint's source and enforcing command (or absence of one),
  plus the project's build, check and test commands. Note when a rule is absent
  or only the code can show it. Include deliberate separation, such as a ban
  on a shared module.
- For unbuilt designs or a comparison of designs, read [plan mode](references/grid-file.md#plan-mode).
  Use the same steps without history where there is no code history.

**Complete when:** the scope, question, ledger, and source or gap for each
constraint category are recorded.

## 2. Write the requirements before you read the code

Derive each row from what users see: docs, help, public interfaces, examples
or test names. Cite that source. A row names one observable behaviour, no
internal part, and remains true if the implementation is replaced. Include
promises across features. If a quality such as speed drives likely changes,
put those changes in the change grid instead of treating the quality as a row.

**Complete when:** every row has a source outside the implementation and
names no part.

## 3. Name the parts and what each hides

Read [grid-file.md](references/grid-file.md) before creating the file or
correcting a rejected one. Set `subject`, `mode` and `parts` with their path
prefixes. In `hides`, name the decision a part can change without edits
elsewhere, or use `null`. Revise it after reading the code. Use `exclude` for
non-product files inside the parts; add separate test paths to their parts
before excluding them. Enter the rules under `constraints` with the parts
they bind.

```bash
node <skill-dir>/scripts/grid.mts history <grid.json> --repo <project>
```

- Check the first-parent window (a merge counts as one change). If truncated,
  raise `--max-commits`, deepen a shallow clone only if you own that change,
  or qualify the window. If no usable history exists, record why and continue.
- Use the per-part, pair, widest-commit, unmapped-file and unmatched-path rows
  to check coverage. Add missing product paths, including former paths when
  they identify a single current part. Explain the remainder. If too many
  peers remain and the question permits grouping, use change frequency and
  co-change to retain the relevant ones, and report the grouping or omissions.
- Inspect widest commits. Put mechanical tree-wide edits in `skip` and rerun.
  Inspect commits set aside by the bulk limit. If it hid relevant changes
  such as a cross-part migration, raise `--bulk` and skip mechanical edits by ID.

**Complete when:** parts, hidden decisions or `null`, and constraints are
recorded; the ledger holds the history window and mapping coverage, or the
reason history is unavailable.

## 4. Mark owners and uses

Trace each requirement from the public entry point. Record `owners` with
path and line evidence for code written for that requirement alone: if the
requirement disappeared, that code could go. Shared service code does not
make a part an owner. Record all owners, even when a split by technical
layer spreads most requirements across several parts.

Record each direct dependency in the caller's `uses`, whether it owns a
requirement or not. Cite the use and mark `import`, `build` or `runtime`
according to what would fail without the dependency. Search each part for
every other part's names and paths. Check imports and build inputs, then
runtime wiring: callbacks, injected objects, registries, events and commands.
Shared files, copied rules and globals several parts change are shared
decisions, not direct uses. The script derives indirect reach.

Mark unresolved cells under `unknown`. Add any constraints exposed only by
the code. If the trace reveals a missing user behaviour, find its public
source, add the row, and report that it was added late. Run `assess` (step 7)
as soon as rows, owners and uses are present, and after each later grid edit.

**Complete when:** every row has an evidenced owner and every potential use
has a cited mark, a searched blank or an `unknown`, including runtime paths.

## 5. Find the decisions that several parts know

Search for shared formats and fields, names and identifiers, duplicated
rules, conventions implemented in each part, external interfaces called by
several parts, call order or state assumptions, and shared mutable objects.
Follow two leads: identical rules or literals found across parts, and parts
that change together without a direct use. Run `history` again with the
requirements and uses in place; its pair table shows the grid's current
explanations and ranks pairs by co-change above chance, not by coupling.

```bash
node <skill-dir>/scripts/grid.mts history <grid.json> --repo <project> --pairs-without-use
```

Read the listed subjects and each commit whose subject leaves the change
unclear. Use `--pair <a>,<b>` (repeatable) for other pairs. Version bumps or
mechanical edits are not evidence of shared design knowledge.

Record each `decisions` entry with `knownBy` evidence in every knower. Set
`home` only if one knower defines it and others depend on its details. If an
external party sets it, name that party and omit `home`. A part that sees
only another part's operations uses that part, not its decision. If only one
part knows the decision, record it in `hides` instead. For each shared decision,
inspect the strongest co-changing pairs of knowers and record how often they
changed it in the window. Without observed changes, distinguish risk from cost.

**Complete when:** evidence explains each printed pair without direct use,
or the pair is noted as unexplained. Each decision has a recurrence note or
a stated history gap.

## 6. Write the likely changes

Select 5 to 10 changes from the widest and recent commits, open work or
plans, and external interfaces the project follows. Cite what makes each
change likely. The script already adds a row for each shared decision; declare
a change to one only when history or open work supports it.

Mark `edits` with all the places in each part that would change. Put
unresolved parts in `unknown`. Name observed instances under `commits` so
the script checks the marks against them.

**Complete when:** every change has a source and each history-based change
has at least one commit.

## 7. Run the check and read the grids

```bash
node <skill-dir>/scripts/grid.mts assess <grid.json> --repo <project>
```

Leave out `--repo` in plan mode. Fix the cause of any validation errors; do
not remove a true mark to pass. The script checks where citations point,
not whether they support the marks. Save every run in the ledger and read:

1. **Order and `Shared decisions:` together.** `independent`: no recorded
   uses. `layered`: uses run one way. `tangled`: a loop. Say whether a loop
   needs runtime edges or exists at import/build time. Rank loops by the
   changes they widen. Scope any no-loop claim to the recorded uses. Shared
   knowledge couples parts even when no use does.
2. **Base.** Inspect layer 0 and other heavily used parts. `Used by` counts
   direct users; `Leaned on by` includes indirect reach, an upper bound on
   disturbance. Check history's `With other parts` and wide `Edited by`
   rows for changes that cross the boundary. Rerun history if the grid changed.
3. **Shared decisions.** With no home, there is no boundary to stop a
   change. With a home whose details leak, the other knowers still change.
   Check the decision row's width against observed recurrence.
4. **Changes and history.** Start with the widest. `Places` counts cited
   sites, so many places can still be inside one part. Investigate each `!`
   (unmarked product edit); `~` means excluded files only. A fraction such
   as `2/3` counts named commits that changed the part.
5. **`Homes:` and constraints.** Several owners spread a requirement;
   several requirements make one part answer to each. Check whether the
   change rows show the cost. Reconcile the constraints with step 1.

Confirm each script candidate in code, dismiss it with a reason, or state
what evidence is missing. Drill down only if a repair depends on the inside
of a part, such as a leaky base or a narrow change with many sites. Make a
second grid there. If the parts do not divide by path, use plan mode and cite
lines in its free-text evidence.

**Complete when:** `assess` passes and every candidate has a disposition.

## 8. Test each repair

For each costly split, draft a specific repair. Put shared knowledge behind
named operations, hide a base part's internals, move what both sides of a
loop need below them, split a part that hides distinct decisions, or merge
parts that hide the same decision. Where knowledge must stay shared, consider
a check that fails if one site still holds the old form.

1. Copy the grid, keep its mode, then project the repair: adjust parts,
   decisions, uses and edit marks. Compare against the original:

   ```bash
   node <skill-dir>/scripts/grid.mts compare <grid.json> <copy.json> --repo <project>
   ```

   Omit `--repo` in plan mode. Only the original's citations get repository
   checks. New paths are allowed in the projection. Widths are projected, not measured.
2. Drop code moves that narrow no likely change. An order word alone does not
   warrant a repair; note a loop that no listed change crosses. A check needs
   no projection: keep it only for a likely change and after a search shows
   no existing check does the job. State the unchanged width.
3. Test the repair against each binding constraint from `compare` and your
   notes, and against history. Change or drop a repair that breaks a rule.
   If the project deliberately keeps the decision spread or rejected this
   repair before, explain what that choice buys and costs. Prefer a smaller
   shared decision, a home all knowers already depend on, or a check. If the
   rule itself must change, state the costs on both sides.
4. Specify the seam: what moves or stays, the operations across it, their
   callers and the files where work starts. Count affected files, tests and
   test doubles with a search; save the command. List the constraint, build
   and test commands that must pass. Run cheap checks now only if they leave
   tracked files intact; record results and skipped checks.
5. Label claims `ran` (command and result), `read` (source), or `inferred`.
   If feasibility is only inferred, state what would settle it and mark the
   repair not ready.

**Complete when:** each retained repair has a narrower projection or evidence
of a new check, a disposition for each constraint, a seam, counts, commands
and evidence labels. Record a reason for each dropped repair.

## 9. Report

Read [report.md](references/report.md) before your first report or for a
work-order example. Deliver the report and give the ledger's location; leave
script tables, grid files, notes and projections in the ledger. Use part names
rather than IDs. Identify commits by what changed and the short ID.

1. Answer the original question in two to four sentences: what is sound,
   what makes change costly and what to do.
2. Show only the relevant parts in a small top-to-bottom Mermaid flowchart
   (about ten nodes at most). Use boxes for parts, arrows from each part to
   the parts it uses (dashed for runtime), and rounded decision nodes linked
   to knowers.
3. If repairs remain, give an ordered table of repair, prerequisites, decision
   needed from the reader, and readiness for a coding agent.
4. Give at most five findings in cost order. Explain the coupling, today's
   width and likelihood with source and window, the repair, its evidence and
   gain, and any open decision. If no repair passed or an existing check
   already guards an accepted cost, explain the trade-off and omit the work order.
5. Name changes and secrets that stay within one part, including costly work
   internal to one part. Name the users of a sound base that need checks if
   it changes. List dropped repairs and reasons.
6. State what you read, the window and skipped commits, exclusions, unknown
   cells, unchecked constraints and the level where you stopped.

After each finding's explanation, give any proposed repair its own fenced
work order. Use these labels in order; spell out changes and rules without
ledger file names or IDs:

- `Repair`: number and name from the table.
- `Evidence`: only the paths and lines that show the coupling.
- `Seam`: what moves and stays, operations, callers and starting files.
- `Effect`: each projected width before and after, or unchanged width and what the check catches.
- `Must not break`: each binding constraint, its source and check.
- `Touches`: affected counts and the command that found them.
- `Checks after`: commands that must pass.
- `Known by`: what you ran, read and inferred.
- `Ready`: yes, or what is missing.

Check the draft against the ledger. Every width and count needs saved
support, every claim of soundness names the base, and every proposed repair
passes step 8. Do not grade the project with a score or row share, pad the
findings, or present widths without likelihood, evidence or window. If the
session has a draft check against the operator's principles, use it.
