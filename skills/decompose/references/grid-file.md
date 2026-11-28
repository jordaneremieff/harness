# The grid file and the script

Read this when you write or correct a grid file, when the script rejects one,
or when you need a command or an option that the steps do not show.

## Contents

- [A complete file](#a-complete-file)
- [Fields](#fields)
- [Evidence](#evidence)
- [Plan mode](#plan-mode)
- [Commands](#commands)
- [What the script checks](#what-the-script-checks)

## A complete file

The grid file is one JSON object. `history` needs only `subject` and `parts`.
`assess` also needs `requirements`. Every other list may be absent or empty.

```json
{
  "subject": "billing-tool at 4f2a91c, top-level directories",
  "mode": "code",
  "skip": ["9e8d7c6"],
  "exclude": ["*.test.ts", "fixtures/"],
  "parts": [
    {
      "id": "intake",
      "name": "Intake",
      "paths": ["src/intake/"],
      "hides": "which input formats are accepted",
      "uses": [{ "part": "store", "how": "import", "at": "src/intake/read.ts:22 calls save()" }]
    },
    { "id": "store", "name": "Store", "paths": ["src/store/"], "hides": "how records are laid out on disk" },
    {
      "id": "report",
      "name": "Report",
      "paths": ["src/report/"],
      "hides": null,
      "uses": [
        {
          "part": "store",
          "how": "import",
          "at": ["src/report/month.ts:12 calls monthTotals()", "src/report/month.ts:30 calls monthCount()"]
        },
        { "part": "intake", "how": "runtime", "at": "src/report/watch.ts:9 starts the intake command" }
      ],
      "unknown": []
    }
  ],
  "decisions": [
    {
      "id": "record-fields",
      "name": "Field names of a record",
      "home": "store",
      "knownBy": {
        "store": "src/store/record.ts:8-21",
        "intake": "src/intake/read.ts:14",
        "report": ["src/report/table.ts:40", "src/report/month.ts:18"]
      }
    }
  ],
  "constraints": [
    {
      "id": "K1",
      "text": "Code in src/store/ must not import from src/report/",
      "source": "eslint.config.js:31-40 no-restricted-imports",
      "binds": ["store", "report"],
      "check": "npm run lint"
    },
    {
      "id": "K2",
      "text": "Saved files keep the field names that released versions wrote",
      "source": "docs/format.md:12",
      "binds": ["store"],
      "check": null
    }
  ],
  "requirements": [
    {
      "id": "R1",
      "text": "Import records from a CSV file",
      "source": "README.md, section Usage",
      "owners": { "intake": "src/intake/read.ts:1" }
    },
    {
      "id": "R2",
      "text": "Print the totals of a month",
      "source": "README.md, section Reports",
      "owners": {
        "report": "src/report/month.ts:1",
        "store": "src/store/totals.ts:5 query written for this report"
      },
      "unknown": []
    }
  ],
  "changes": [
    {
      "id": "C1",
      "text": "A record gains a field",
      "source": "history: three commits in 2025 added fields",
      "edits": {
        "store": "src/store/record.ts:8-21",
        "report": ["src/report/table.ts:40", "src/report/month.ts:18"],
        "intake": "src/intake/read.ts:14"
      },
      "commits": ["a1b2c3d"],
      "unknown": []
    }
  ]
}
```

## Fields

Each relation has one place in the file. A requirement names its owners. A
part names the parts that it uses. A shared decision names the parts that
know it. A change names the parts that it edits. The script works out the
rest, so record nothing twice.

Top level:

- `subject` says what is judged: the repository, the revision and the level.
- `mode` is `"code"` or `"plan"`. Without it the file is in code mode.
- `skip` lists commits that `history` sets aside as mechanical, each by 7 to
  40 hexadecimal characters of its id.
- `exclude` lists patterns for files that are not product code, such as
  tests, fixtures and generated files that lie inside the parts. `history`
  and the commit check count these files apart: they add nothing to the
  commits of a part or to the width of a change, and the output shows where
  only such files changed. Evidence for a mark cites product code, so it
  must not cite them. A pattern without `/` matches a file name in any
  directory, as in `*.test.ts`. A pattern that ends in `/` and has no other
  `/` matches every file below a directory of that name, as in `fixtures/`.
  A pattern with `/` inside it is a path from the project root, as in
  `src/gen/`. `*` stands for any characters inside one name.

`parts`, at least two:

- `id` uses lower-case letters, digits and dashes. Ids of parts and decisions
  are unique across both lists.
- `name` is the name that the report uses.
- `paths` holds the path prefixes of the part. A prefix that ends in `/`
  covers a directory. Any other prefix names one file. A file belongs to the
  part with the longest matching prefix. A part may also list paths that its
  code had earlier in the history, and paths that hold only excluded files,
  such as its tests in a tree of their own.
- `hides` states the decision that the part keeps to itself, or is `null`.
- `uses` lists the direct uses that this part makes of other parts. Each
  entry names the used `part`, says `how` the use is bound, and cites `at`
  one place of use or a list of them inside this part.
- `unknown` lists the parts whose use by this part you could not settle.

`how` says what would notice that the used part is gone:

- `import`: the code names the other part where a compiler, a type checker
  or a module loader resolves the name, such as an import, an include or a
  typed reference. Without the other part this part does not compile or
  load.
- `build`: a build step of this part takes files or output of the other
  part, such as an embedded directory, a bundle, generated code or a copy
  into an image. Without the other part the build fails.
- `runtime`: the code reaches the other part only while it runs, through a
  callback or an object that it was handed, an instance that a container
  supplies under a name, a registry, an event, a network call or a program
  that it starts. Without the other part nothing fails until that code runs.

One part can use another in more than one way. Give each way its own entry.

`decisions`, the shared decisions:

- `id` and `name`, as for a part.
- `knownBy` maps each part that knows the decision to evidence inside that
  part. A shared decision has at least two knowers. A decision that only one
  part knows is that part's secret and belongs in its `hides`.
- `home` names the one part that defines the decision, when there is one and
  the other knowers still depend on its details. The home is one of the
  knowers. Leave `home` out when every knower states the decision for
  itself, and when something outside the parts sets it, such as a library.
  Then say in `name` who sets it.
- `unknown` lists the parts that may know the decision.

`constraints`, what the project enforces on where code may live and what may
change:

- `id` and `text`. The text states what must stay true.
- `source` cites where the rule is stated or enforced, such as a build file,
  a linter rule, a manifest or a contract with another system.
- `binds` lists the parts that the rule restricts, at least one.
- `check` is the command line that fails when the rule is broken, or `null`
  when no command checks it. Join several commands with `&&`.

`requirements`, at least one:

- `id`, `text` and `source`. The source lies outside the implementation.
- `owners` maps each owner part to evidence inside that part, at least one.
- `unknown` lists the parts that may be owners.

`changes`:

- `id`, `text` and `source`. The source says why the change is likely.
- `edits` maps each part that the change edits to evidence inside that part.
  Cite each place that must change, as a list. The script counts the places.
- `commits` names commits in which the change happened.
- `unknown` lists the parts that you could not settle.

A field that the script does not know is an error, so a misspelt field
cannot be lost without notice.

## Evidence

Evidence in code mode is one citation: `path[:lines][ note]`.

- `path` is relative to the project root. Write a space inside a path as
  `%20`. A path that ends in `/` cites a directory and takes no lines.
- `lines` is a line, a range, or several joined by commas without spaces, as
  in `src/store/record.ts:8-21,40`.
- `note` is free text after one space.

One string holds one citation. Where a mark rests on several places, give a
list of strings, as `report` does in the file above. Every `owners`,
`knownBy`, `edits` and `at` value takes one citation or a list.

Evidence for `owners`, `knownBy` and `edits` lies inside the marked part.
Evidence for a use lies inside the part that uses. A constraint's `source`
may lie anywhere in the project.

## Plan mode

Set `"mode": "plan"` for a design that is not built. The parts are the ones
that the plan proposes. `paths` may be absent, evidence is free text that
points into the plan, and `history` does not apply. Everything else is the
same, so a plan and the code that follows it can be compared row by row.

Take the requirements from what the plan says its users get, before you read
how it splits the work. Take the constraints from the rules that the plan
states or must live under. To compare two designs, write one grid file for
each with the same requirements and the same changes, and run `compare`.

## Commands

```bash
node <skill-dir>/scripts/grid.mts assess <grid.json> [--repo <project>]
node <skill-dir>/scripts/grid.mts history <grid.json> --repo <project>
node <skill-dir>/scripts/grid.mts compare <before.json> <after.json> [--repo <project>]
```

Run the script with `--help` for every option. The ones that the steps use:

| Command | Option | Effect |
|---|---|---|
| all | `--format json` | Print the whole result as JSON |
| `assess` | `--repo <project>` | Check that cited paths and lines exist, and read the named commits |
| `history` | `--since`, `--max-commits` | Set the window |
| `history` | `--bulk <n>` | Set aside commits that change more than `n` product files |
| `history` | `--skip <ids>` | Set aside the named commits |
| `history` | `--pair <a>,<b>` | List the commits that changed both parts. Repeat it for more pairs |
| `history` | `--pairs-without-use` | List those commits for every pair in the table that has no direct use between its parts. `--pair` adds pairs to that list |
| `compare` | `--repo <project>` | Check the citations of the first file only |

`history` reads the first-parent line of the current branch, so a merged
branch counts as one change. `compare` matches requirements and changes by
id. It prints the order, the shared decisions and every change width before
and after, and lists the constraints that bind the parts whose records
differ. Use it for two designs, and for a grid and a copy that holds a
repair.

The script exits with 0 on success, with 1 when a grid is invalid or a named
commit cannot be read, and with 2 for a wrong command line, an unreadable
file or a Git failure.

## What the script checks

With `--repo`, the script checks that each cited path exists, that each
cited line exists in its file, that each citation lies in the right part and
outside the excluded files, and that the named commits can be read. It
compares the parts that those commits changed with the marks of the change.

It does not check that a cited line supports its mark, that a constraint is
complete or true, or that a repair would build. Those stay your judgement,
and the report says how you established each one.
