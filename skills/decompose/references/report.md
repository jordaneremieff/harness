# A complete report

Read this before you write your first report, or when you are unsure what a
line of a work order should hold. It is the report for the grid file shown
in [grid-file.md](grid-file.md). That project is invented, so the commits,
the window and the counts below stand for what a real run takes from its
saved output. Copy the form, not the numbers.

Each finding has two halves. The sentences are for the person who asked. The
fenced block is the work order for whoever carries out the repair, so it
holds the paths, the rules and the commands. It stands without the ledger:
it states each change and each rule in words and names no id.

The report starts below the line.

---

## How billing-tool is split, and what a new field costs

The three parts of billing-tool use each other in one direction, and each
keeps its main decision to itself, with one exception. All three know the
field names of a record, so a new field edits all three today. The first
repair lets Store answer for the fields that Report prints, and it is ready
for a coding agent. The second repair does the same for Intake and waits
for one decision about input columns.

```mermaid
flowchart TD
  report["Report"] --> store["Store"]
  intake["Intake"] --> store
  report -.-> intake
  fields(["Field names of a record"])
  store --- fields
  intake --- fields
  report --- fields
```

A solid arrow is a use that the compiler resolves. The dashed arrow is a use
at run time, because Report starts the intake command. The rounded node is a
decision that every joined part knows.

### Order of work

| Repair | Needs first | Decision for a person | Ready for an agent |
|---|---|---|---|
| 1. Store answers for the fields of a record | Nothing | None | Yes |
| 2. Intake takes its column names from Store | Repair 1 | May an input column have another name than its field? | No |

### 1. Report repeats the field names that Store defines

Store defines the fields of a record, and Report names the same fields again
where it prints a table and where it sums a month. Intake names them a third
time. A new field therefore edits all three parts today. The history shows
such a change three times in 2025, in a window of 412 commits from
10 January 2024 to 2 November 2025.

The repair gives Store two operations, one for the field names in print
order and one for a month's sum of one field. Report calls them and drops
its own names. A new field then edits Store and Intake, as long as a report
needs no new kind of column for it. No decision is open.

```text
Repair          1. Store answers for the fields of a record
Evidence        src/store/record.ts:8-21    the field list
                src/report/table.ts:40      prints the columns by field name
                src/report/month.ts:18      sums by field name
Seam            Store gains columns() and sumBy(name) in src/store/record.ts.
                Report calls them in table.ts and month.ts and drops its names.
Effect          "A record gains a field" edits 3 of 3 parts before, 2 after
Must not break  Store must not import from Report (eslint.config.js:31-40)
                   check: npm run lint
                Saved files keep their field names (docs/format.md:12)
                   no check; leave the field list as it is
Touches         Product files: 3. Test files: 2. No test double.
                counted with: rg -l "bookedOn|amount|currency" src/store src/report
Checks after    npm run lint
                npm test
Known by        read: the three places and the linter rule
                ran: the count; npm run lint, which passed before the repair
                inferred: a report needs no new kind of column
Ready           yes
```

### 2. Intake maps input columns to field names by itself

Intake holds its own table from input column to field name, so a new field
edits Intake as well. The repair lets Intake take the names from Store and
keep only the ones that differ. A new field then edits Store alone. This
waits for a decision from a person, who must say whether an input column may
have another name than its field. If every column may, Intake keeps its
table, and the repair becomes a test that fails while a field of Store is
missing from that table. A new field then still edits two parts, and the
test makes sure that it reaches both.

```text
Repair          2. Intake takes its column names from Store
Evidence        src/intake/read.ts:14       maps input columns to field names
Seam            Intake calls columns() from repair 1 in src/intake/read.ts
                and keeps only the names that differ.
Effect          "A record gains a field" edits 2 of 3 parts after repair 1,
                1 after this repair
Must not break  Saved files keep their field names (docs/format.md:12)
                   no check
Touches         Product files: 1. Test files: 1.
                counted with: rg -l "bookedOn|amount|currency" src/intake
Checks after    npm test
Known by        read: the place above
                ran: the count
                inferred: Intake needs no name that Store lacks
Ready           no; a person decides first whether column names may differ
```

### What is sound

Store keeps the layout on disk to itself. Intake and Report reach records
only through its operations, so a new layout stays inside Store. Both need a
check when Store changes.

There is no loop among the recorded uses. Report starts the intake command
at run time, and nothing in Intake uses Report. One repair was dropped. It
moved the watch command out of Report so that Report no longer starts
Intake, and the comparison showed no narrower change.

### Coverage and limits

The judgement covers the README, the command help and the three source
directories at one revision, at the level of top-level directories. Test
files and fixtures are left out of every count. The history covers 412
commits on the first-parent line from 10 January 2024 to 2 November 2025,
with one reformat of the whole tree set aside. No cell is left unknown at
this level, and no command checks the rule about saved files. The grids, the
saved output of each run and the copies of the grid that hold the repairs
are in the ledger at `scratch/billing-tool/`.
