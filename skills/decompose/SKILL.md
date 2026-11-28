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
  Axiomatic Design, a design matrix or Parnas's criteria. The agent builds a
  requirements grid and a change grid with evidence for every mark, orders and
  checks them with the bundled script, and reports where the split makes
  change costly, with repairs. Do not use for splitting a task into subtasks
  or work for agents, explaining or summarising a codebase without judging it,
  audits of Pi sessions (audit), review of one change, open-ended research
  (dig), or carrying out a refactor.
compatibility: The bundled script needs Node.js 22.19 or newer (direct TypeScript execution) and no packages. Reading commit history needs the git CLI and a repository with commits.
---

# Decompose

Judge how a project is split into parts with two grids that need each other.
The requirements grid shows where each thing the project does lives and what
that place leans on. The change grid shows which parts a likely change forces
you to edit. You build both with evidence for every mark. The bundled script
checks the evidence, puts the grids in order and measures them. You read
them, find where the split makes change costly, and test a repair for each
place against what the project enforces. You deliver a report that a person
can decide from and a coding agent can work from, and you keep the grids
beside it as a ledger.

The requirements grid adapts the design matrix of Axiomatic Design (N. P.
Suh). The script calls a grid `independent`, `layered` or `tangled` from the
use between its parts. Those words match his uncoupled, decoupled and
coupled only in a simple case. When the request names Axiomatic Design or a
design matrix, read
[the last section of example.md](references/example.md#the-order-words-and-axiomatic-design)
before you report in his terms.

The change grid is the test from D. L. Parnas, "On the Criteria To Be Used
in Decomposing Systems into Modules": list the changes that are likely, and
see which parts each one edits.

Neither grid is enough alone. A use is a path along which a change can
travel. Whether it travels depends on what the used part hides, and only the
change grid shows that. A grid can be in perfect order and still make every
likely change expensive.

This skill supplies a method of judgement. It produces no score, and it
changes nothing in the project it judges. It measures how far a change
spreads across parts, not how much work the change is inside one part.

## Terms

- A requirement is something a user of the project can observe it do.
- A part is a unit of the project as its code is organised, such as a
  package, a top-level directory or a module.
- A part hides a design decision when it keeps the decision to itself, so
  that the decision can change with no edit elsewhere.
- A shared decision is a design decision that several parts know, so that
  no part keeps it to itself, such as a file format, a schema, a protocol, a
  naming rule, a global or an order of calls.
- An owner of a requirement is a part that holds code written for that
  requirement alone.
- A part uses another part when its code needs the other part to be there.
- A constraint is a rule that the project's tools or the world outside it
  enforce on where code may live and what may change, such as a package rule
  of the language, an import rule of a linter, the directory that an image
  is built from, or a name that stored data depends on.
- A likely change is a change that the project's history, its open work or
  the outside things it follows make probable.
- The width of a change is the number of parts that it edits. Its places are
  the places in the code that it edits.

## 1. Frame what is judged

- Name the subject: the repository and revision, or the plan document, and
  the level of detail. Start with the top-level parts.
- Name the question that the judgement serves, such as building on the
  project, changing it, choosing between two designs, or checking a plan
  before work starts.
- Read what the project says about its own structure, such as an
  architecture document, contribution rules or decision records. Note each
  rule that shapes the split. A project can leave a decision without one
  home on purpose, for example to keep its parts free of a shared module.
- Keep the grids readable. Aim for 5 to 12 requirements and 4 to 15 parts.
  Choose the level at which the product's code divides into that many parts:
  packages or top-level directories in a large project, modules or files in
  a small one. When the question is about a larger set of peers, such as
  every plugin of a host, keep each peer as its own part and keep the rows
  few. Tests, documentation and build files are seldom parts. Say what you
  left out.
- Read the project and change nothing in it. Write the grid file and
  everything else you produce in one scratch directory outside the project's
  tracked files unless the request names a place. That directory is the
  ledger. Do not carry out a repair.

Then find what the project enforces. A repair that moves code must survive
every such rule, and the rules are seldom written where the code is. Look in
the build files, the tool configuration, the manifests and the written
rules, and leave the source code closed until step 2 is done. A rule that
only the code shows enters in step 4. Look for each of these kinds:

- the language's own rules for packages and modules, such as what a package
  may see and a ban on import loops;
- import rules in a linter or an architecture check;
- the units that are built apart, such as the directory an image is built
  from, a workspace package, an embedded directory or generated code;
- how parts are wired while the program runs, such as the scope of an
  injected service, a plugin registry or a lazy load;
- names that live outside the code, such as stored fields and tables, queue
  names, routes, environment variables and file formats that released
  versions wrote;
- behaviour that the project promises beyond its features, such as a
  start-up path that makes no extra request;
- the tests: the command that runs them, the parts they reach into, and
  whether you can run them.

Keep each rule in your notes with the place that states it and the command
that fails when it is broken. It enters the grid file in step 3, when the
parts have names. Note the commands that build, check and test the project.
Step 8 needs them.

For a design that is not built yet, and to compare two designs, read the
section on plan mode in [grid-file.md](references/grid-file.md#plan-mode)
first. The steps stay the same, and there is no history to read.

**Complete when:** the subject, revision, level, question and ledger
location fit in a few lines, and for each kind of rule in the list you hold
a rule with its source, a note that the project has none, or a note that
only the code can show it.

## 2. Write the requirements before you read the code

Write the rows from what a user sees: the README and other documentation,
command help, the public interface, examples and the names of tests. Do this
before you open the source tree. Rows taken from the code repeat the way the
code is cut, and the grid then confirms itself. Keep the rows in your notes.
They enter the grid file in step 4.

- Each row states one thing a user can observe and records where you found
  it.
- A row stays true if every internal is replaced.
- A row never names a part. "The cache module indexes records" is the job of
  a part. "A search returns every matching record" is a requirement. If you
  can state a row only by naming a module, you took it from the code. Go
  back to the documentation.
- Include what the project promises across its features, such as one look
  for every result or one place for every setting. Such a row shows whether
  a promise has a home.
- A quality such as speed is not a row. If it is likely to change what the
  project must do, it belongs in the change grid.

**Complete when:** every row has a source outside the implementation and no
row names a part.

## 3. Name the parts and what each hides

Start the grid file with `subject`, `mode` and `parts`. Read
[grid-file.md](references/grid-file.md) for the format before you write the
first file, and again whenever the script rejects one. Take the parts as the
code is organised and give each its path prefixes. State in one line the
main decision each part hides: what can change inside it with no edit
elsewhere. Write `null` when you cannot state one. Do not invent one. A part
without a secret is often a step in the processing, not a place where a
decision lives. Correct these lines when step 4 shows otherwise.

List under `exclude` the patterns of files that lie inside the parts and are
not product code, such as tests, fixtures and generated files. The script
then counts product code only, and shows where only such files changed.
When the tests of a part live in a tree of their own, add their paths to the
part and exclude them in the same way. Add the rules from step 1 under
`constraints`, each with the parts that it binds.

Then read the history. It needs only the parts:

```bash
node <skill-dir>/scripts/grid.mts history <grid.json> --repo <project>
```

Check the window line first. When the commit limit cut the history short,
raise `--max-commits`, or say that the numbers cover recent work only. The
command reads the first-parent line, so a merged branch counts as one
change.

The output shows how many commits changed each part, which parts changed
together, the widest commits, and which changed files belong to no part. It
also names each path of yours that matched nothing. Add or widen parts until
what stays unmapped lies outside the product's code or is explained. A part
may also list paths that its code had earlier in the history. Leave a former
file unmapped when it mixed several of today's parts. When the project has
more peer parts than a grid can show and the question does not need each of
them, let this output choose: keep the parts that change most and that
change together, group or leave out the quiet ones, and say so.

Read the subjects of the widest commits. Some are mechanical, such as a
reformat of the whole tree or a new licence header, and tie parts together
that share no decision. Set aside each commit whose subject shows an edit
applied across the tree without regard to what the parts do: list its id
under `skip` in the grid file and run the command again. Leave the other
commits in. The output lists what it skipped.

The command also sets aside every commit that changes more product files
than its bulk limit, and lists the largest. A migration that had to edit
many parts is evidence, not noise. When that list holds such commits, raise
`--bulk` and skip the mechanical ones by id.

Keep the output for steps 5 and 6. When the project has no usable history,
such as a new repository, say so and continue without it. For a shallow
clone the window line says that older history is not present. Deepen the
clone when it is yours to change, or say that the numbers cover recent work
only.

**Complete when:** every part has paths and a secret or `null`, every rule
from step 1 is a constraint that names the parts it binds, and you hold the
history output with its window and mapping coverage, or the reason there is
none.

## 4. Mark owners and uses

For each requirement find the code that delivers it. Start from the entry
point that a user touches and follow direct uses. Search; do not read every
file.

- A part is an owner when it holds code written for this requirement alone,
  code that you could delete if the requirement were dropped. The evidence
  is a path and line inside that part.
- Code that serves several requirements does not make its part an owner of
  any of them.

Record each use that you follow under `uses` of the part that uses, with the
place of use as evidence, whether or not that part owns a requirement. A
part that owns nothing still uses other parts, and those uses decide what
sits at the base.

- Say how each use is bound. It is `import` when a compiler, a type checker
  or a loader resolves a name. It is `build` when a build step takes the
  other part's files or output, such as an embedded directory or generated
  code. It is `runtime` when the code reaches the other part only while it
  runs. The kind says what would notice that the used part is gone, and so
  which rules bind a repair that moves either end.
- Search each part for the names and paths of every other part. Each hit is
  a use to record or a reason to look closer.
- Use can run against the direction of the imports. Search each part for
  what it is handed and what it looks up while it runs: a parent object, a
  callback, an injected service, a registry, an event name, a command that
  it starts.
- A file that another part writes, a rule that is copied and a global that
  several parts change are not uses. They are shared decisions, and step 5
  records them.
- Record direct use only. The script works out what is indirect.
- List a part under `unknown` when you could not settle a cell. Do not guess
  a mark, and do not leave a doubt unrecorded.
- Add a constraint when the code shows a rule that step 1 could not see,
  such as the way a container wires the parts while the program runs.

Mark what the code does, not what the documentation promises. In a project
with one part for each technical layer, most requirements have several
owners. Record that as it is. It is a fact about the split, and the change
grid shows what it costs.

When the code shows a behaviour that users rely on and no row covers it,
find it in the documentation, add the row with that source, and say in the
report that you added it late.

Run `assess` from step 7 as soon as the file holds the rows, the owners and
the uses, and again after each later step. A few errors at a time are cheap
to correct.

**Complete when:** every row has at least one owner with evidence. For every
part, each other part is a use with evidence, a blank that you searched for,
or an entry in `unknown`. You searched every part for run-time uses.

## 5. Find the decisions that several parts know

Imports and calls show only part of the coupling. Look for knowledge that
several parts hold, so that no part keeps it to itself:

- a file format, record layout, schema or message that several parts read or
  write field by field;
- names that work as a contract, such as environment variables,
  configuration keys, event names, paths and identifiers;
- a constant, rule or piece of code that is copied in several parts;
- a written convention that each part must implement for itself;
- an outside interface that several parts call directly, so that a new
  version of it edits each caller;
- an order of calls or a state that parts assume of each other;
- a global or a shared object that several parts change.

Two leads find most of them. The first is the same rule, literal or field
name found by search in several parts. Search for the fields and values that
the requirements turn on, and compare how each part reads them.

The second lead is a pair of parts that the history shows changing together
with no direct use between them. Run `history` again now that the grid file
has its requirements and uses. The pair table gains a column that says what
in the grid explains each pair. The table is ordered by how far the commits
together exceed what chance alone would give. That order says what to read
first. It does not measure coupling, so read the commits behind a pair
before you trust it:

```bash
node <skill-dir>/scripts/grid.mts history <grid.json> --repo <project> --pairs-without-use
```

This lists the commits behind every pair in the table that has no direct
use between its parts. `--pair <a>,<b>` lists them for a pair that you name.
It can be repeated, and it can be added to the first option. Version bumps
and mechanical edits touch many parts without coupling them. The column
compares a pair with the grid as it is now. It does not say what those
commits were about.

Record each shared decision under `decisions` with `knownBy` evidence in
every part that knows it. When one part defines the decision and the others
still depend on its details, name that part as `home`. When something
outside the parts sets the decision, such as a library or the host that
loads the parts, it has no home among them, so say in its name who sets it.
A part that reaches the decision only through another part's operations uses
that part and does not know the decision. A decision that only one part
knows is that part's secret and belongs in its `hides`.

For each shared decision, read the commits behind the pairs of its knowers
that changed together most. They show whether the decision is what those
parts changed together, and how often. Keep that for the report. A decision
that did not change in the window is a risk, not yet a cost.

**Complete when:** you have read the commits behind every pair in the
printed table that has no direct use between its parts. Reading means the
subjects that the command lists, and the commit itself where its subject
does not settle what it changed. Each such pair is explained by a mark that those
commits support, or is noted as unexplained. Each shared decision has a note
of how often the history shows it changing.

## 6. Write the likely changes

Draw 5 to 10 changes from evidence, not from imagination:

- kinds of change that recur in the history. Read the subjects of the widest
  commits and of the recent log;
- open issues, roadmap items and notes in the code about planned work;
- outside things that the project must follow, such as an API, a format, a
  platform or a library that it wraps.

Each change needs a source that makes it likely. A decision does not become
likely to change because several parts know it. The script adds a row for
each shared decision by itself, so declare a change to a shared decision
only when the history or the open work shows one.

For each change mark the parts that must be edited, and cite each place that
must change, as a list. List the parts you could not settle under `unknown`.
Where the history holds an instance of the change, name its commits. The
script then compares your marks with what those commits changed.

**Complete when:** every change has a source, and every change drawn from the
history names at least one commit.

## 7. Run the check and read the grids

```bash
node <skill-dir>/scripts/grid.mts assess <grid.json> --repo <project>
```

Leave out `--repo` in plan mode. Correct every validation error by making the
file match the code. Never remove a true mark to pass the check. When many
errors have one cause, correct that cause with one edit; do not write the
file again. The script confirms that each cited path and line exists and
lies in the right part. Whether the line supports the mark stays your
judgement.

Save each output in the ledger, and read it in this order:

1. Read the order and the `Shared decisions:` line together, never the order
   alone. `independent` means that no part uses another. `layered` means
   that use runs one way. `tangled` means that parts use each other in a
   loop. A loop makes it hard to use, test or remove one of its parts
   without the others. How hard depends on how much passes through it, so
   rank a loop by the changes that it widens. A loop that closes only when
   run-time uses count is not one that a compiler or a build sees, so say
   which kind it is. Each shared decision ties its knowers together whatever
   the order says, so a layered grid with shared decisions is not yet a
   sound one. The order rests on the uses that you recorded. Report "no loop
   among the recorded uses", not "no loop".
2. Look at the base next: each part on layer 0 and each part that many
   parts lean on. `Used by` counts direct use. `Leaned on by` adds every
   part that reaches the part through other parts, so it is an upper limit
   on what a change there can disturb. A base part is sound when its changes
   stay inside it, however often it changes. Find the changes that crossed
   its edge: the `With other parts` column in the per-part table of
   `history`, and the changes under `Edited by` that are wider than one
   part. Run `history` again if the grid changed since step 5.
3. Read the shared decisions table. A decision without a home has no edge
   that stops a change. A decision with a home has an edge that leaks. Its
   row in the change grid shows how many parts one change to it edits. Use
   what step 5 found about how often it changed.
4. Read the change rows from the top, because they are sorted by width. A
   row that edits many parts names a decision that the split does not hide.
   `Places` counts the places that you cited, so a narrow row with many
   places is a change that spreads inside one part.
5. Settle each disagreement with the history. `!` marks a part whose product
   code the named commits changed and you did not mark. Either your mark is
   missing or a coupling exists that you did not find. Find out which. `~`
   marks a part where only excluded files changed, such as its tests. A
   count such as `2/3` says how many of the named commits changed the part.
6. Read the `Homes:` lines. A requirement with several owners is spread: a
   change to it edits each owner. A part that owns several requirements
   answers to each of them. When most requirements have several owners, the
   parts follow something other than the requirements, such as one part for
   each technical layer. That is a cost of the split, not an error in your
   grid. Check that the change grid shows it.
7. Read the constraints table against your notes from step 1. A rule that
   you found and did not record cannot protect a repair.

The candidate list holds leads, chosen by simple thresholds. Confirm each
one in the code, dismiss it with a reason, or leave it open and say what
would settle it.

Go one level deeper only where a finding points inside one part and a
repair depends on what is there: a base part whose changes cross its edge,
the part where a repair would cut, or a narrow change with many places. In
a project of many peers that is seldom more than one or two parts. Make a
second grid file for the inside of that part. When its inside does not
divide by path, as with several classes in one file, write that grid in
plan mode and cite the lines in its evidence.

**Complete when:** the grid file passes `assess`, and every candidate is
confirmed, dismissed or left open with a reason.

## 8. Test each repair

A repair earns its place in the report when the project's rules let it
stand and it does one of two things. It makes a likely change narrower. Or
it leaves the width as it is and makes sure that a wide change reaches every
place, which is what remains where the project keeps a decision in several
parts on purpose. Test the repair before you write.

Draft one repair for each place where the split makes change costly, and
make it specific to that place:

- give a shared decision one home, behind operations that you name;
- hold a base part still behind an interface that does not show its insides;
- break a loop by moving what both sides need below them;
- split a part that hides two decisions, or merge parts that hide one;
- guard a decision that must stay in several parts with a check that fails
  while one of its places still holds the old form.

Then test it:

1. Project it. Copy the grid file and apply the repair to the copy: remove
   the shared decision that gets a home, give a new part a proposed path,
   move the uses, and mark the edits that each change then needs. Keep the
   mode of the original in the copy. Then compare:

   ```bash
   node <skill-dir>/scripts/grid.mts compare <grid.json> <copy.json> --repo <project>
   ```

   The command checks the citations of the first file only, so the copy may
   cite paths that do not exist yet. It prints each change width before and
   after. Those widths are your projection, not a measurement.
2. Drop a repair that moves code when no listed change gets narrower. A
   repair that only changes the order word costs work and buys nothing that
   the grids can show. A loop that no listed change crosses stays a note in
   the report. A check narrows nothing and needs no projection. Keep it when
   the change that it guards is likely and a search shows that no check of
   the project does its work already, and say that the width stays.
3. Hold the repair against every constraint that the command lists for the
   parts it changes. Read the place that states each one, and decide whether
   the repair keeps it. Hold it also against the rules that you noted in
   step 1 and against the history. When the repair breaks a constraint,
   change the repair or drop it. When the project left a decision without a
   home on purpose, or tried your repair and removed it, say so and report
   the cost that the choice accepts. Then offer a repair that fits the rule:
   make the shared decision smaller, move it into something that every part
   already depends on, or add a check that finds every place that must
   change. Propose a change to a rule itself only with the cost on both
   sides.
4. Name the seam. Say what moves and what stays, which operations cross the
   new edge, and which code calls them. Name the files where the work
   starts.
5. Count what the repair touches: the files, the tests and the test doubles
   that it edits. Count with a search command, and keep the command.
6. Name the checks that must pass after the repair: the `check` of each
   constraint that binds it, and the project's build and test commands. Run
   a check now only when it is cheap and leaves the project's tracked files
   as they are. Record the result, or that you did not run it.
7. Say how you know each claim about the repair. `ran` means a command that
   you ran, with its result. `read` means code that you read, with its
   place. `inferred` means that you reasoned it and did not read it. A
   repair whose feasibility is only inferred is not ready to hand over. Say
   what would settle it.

**Complete when:** every repair that stays has a `compare` output with a
narrower change, or is a check with the search that shows it is new. Each
has an answer for each constraint that binds it, a seam, counts with their
command, checks, and a mark for how each claim is known. Every repair that
you dropped has its reason.

## 9. Report

Deliver two things. The report is for the person who asked and for a coding
agent that may carry out a repair. The ledger is the scratch directory: the
grid files, the saved output of every script run, the projections and your
notes. The script's tables stay in the ledger. The report says where the
ledger is.

Write the report in plain words and whole sentences. Call each part by its
name, not its id, and explain a term of the grids where you use it. Keep
paths and commands out of the sentences unless the person needs one to act.
They belong in the work order of each finding. The ids of the grid file
belong in neither. Report in this order:

1. Give the answer to the question from step 1 in two to four sentences:
   what is sound, where the split makes change costly, and what to do about
   it.
2. Show one small picture of the places that the findings concern, as a
   Mermaid flowchart from top to bottom with at most about ten nodes. Draw a
   part as a box with its name, a use as an arrow from the part that uses,
   with a dashed arrow for a run-time use, and a shared decision as a
   rounded node joined to the parts that know it. Leave out what no finding
   needs.
3. Give the order of work as a short table with one row for each repair, in
   the order to do them. Its columns are the repair, what it needs first,
   the decision that a person must make before it starts, and whether it is
   ready for a coding agent. Leave the table out when no repair stays.
4. Write the findings, at most five, ranked by what they cost. Each finding
   has two halves.

   The first half tells the person, in a few sentences: what is coupled; the
   changes that it widens today, how wide they are, and how likely they are
   from what the history, the open work or the outside world shows, with the
   window; the repair in ordinary words; what the repair gains and what that
   rests on; and any decision that it waits for.

   The second half is the work order, a fenced block for whoever carries
   out the repair. It must stand without the ledger, so write each change
   and each rule in words, and name no id or saved file that its reader does
   not have. Give it these lines, in this order:
   - `Repair`: its number and name, as in the order of work.
   - `Evidence`: the paths and lines that show this coupling, and no others.
   - `Seam`: what moves and what stays, the operations that cross the new
     edge, and the files where the work starts.
   - `Effect`: each change that the repair narrows, with its width before
     and after from `compare`. For a check, the width that stays and what
     the check catches.
   - `Must not break`: each constraint that binds the repair, with its
     source and its check.
   - `Touches`: the counts from step 8 and the command that made them.
   - `Checks after`: the commands that must pass.
   - `Known by`: what you ran, what you read and what you inferred.
   - `Ready`: yes, or what is missing.

   A finding can end without a repair, when the project accepts the cost on
   purpose and a check already guards it, or when no repair passed step 8.
   It then has no work order. Say what the cost is, what the project's
   choice buys, and what guards the change today.

   A wide change that never happens costs nothing. A sound split has few
   findings or none. Do not pad the list.
5. Say what is sound: the likely changes that stay inside one part and the
   secrets that hold. Say so when one of them is still a large change inside
   its part. For a base part whose changes stay inside it, name the parts
   that use it, because they need a check when it changes. Name the repairs
   that you dropped, each with its reason in one line.
6. State the coverage and the limits: what you read, the history window, the
   commits set aside, the files left out of the counts, the cells left
   unknown, the constraints you could not check and the level at which you
   stopped.

Name a commit by what it changed, with its short id beside it.

Keep these out of the report: the script's tables, a single score or grade,
a share of the grid's rows given as a property of the project, a mark
without evidence, praise or blame for a layered grid without the facts about
its base and its shared decisions, and history numbers without their window.

Before you deliver, read the draft once against the ledger. Each width and
count in it stands in a saved output. Each sentence that calls the structure
sound also names what sits at the base. Each repair passed step 8. When the
session has a tool that checks a draft against the operator's principles,
such as `pillars`, run it on the report.

**Complete when:** every finding says how likely its changes are, every
repair has a work order with every line, the order of work names each
decision that a person must make, the limits are stated, and the report
names the ledger.

## References

- [grid-file.md](references/grid-file.md) holds the format of the grid file,
  the form of evidence, the commands and what the script checks. Read it
  before you write the first file and whenever the script rejects one.
- [example.md](references/example.md) judges one program split two ways and
  shows why the order of a grid alone does not tell a good split from a bad
  one. Read it when the method is new to you, when a grid is hard to read,
  or when the request names Axiomatic Design. Its contents list leads to
  each grid file and the output of the script for it.
- [report.md](references/report.md) is a complete report for a small
  project. Read it before you write your first report, or when you are
  unsure what a line of a work order should hold.
