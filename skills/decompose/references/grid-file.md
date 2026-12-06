# The grid file and the script

Read this when writing a grid, correcting validation errors or choosing flags.

## Contents

- [A complete file](#a-complete-file)
- [Fields](#fields)
- [Evidence](#evidence)
- [Plan mode](#plan-mode)
- [Commands](#commands)
- [What the script checks](#what-the-script-checks)

## A complete file

Use one JSON object. `history` needs `subject` and `parts`; `assess` also
needs `requirements`. The other lists default to empty.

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

Record each relation once. The script derives inverse links and indirect use.
Unknown fields are validation errors.

| Top-level field | Value |
|---|---|
| `subject` | What you judge: project, revision and level. |
| `mode` | `"code"` (default) or `"plan"`. |
| `skip` | Mechanical commits excluded from `history`, by 7–40 hexadecimal characters. |
| `exclude` | Files inside parts but outside product code. Excluded-only changes appear separately and add nothing to product commit counts or change width. A bare filename pattern matches at any depth (`*.test.ts`); a directory name with only a final slash matches at any depth (`fixtures/`); an internal slash anchors the pattern to the root (`src/gen/`). `*` matches within one name. |

| List | Entry fields |
|---|---|
| `parts` (at least two) | `id`, display `name`, `paths`, `hides` (decision the part keeps to itself, or `null`), optional `uses` and `unknown`. Each use has `part`, `how`, and evidence `at` inside the part that uses it. |
| `decisions` | `id`, `name`, `knownBy` (map of at least two parts to evidence), optional `home` (one knower that defines the decision), and `unknown`. Omit `home` when no part defines it. If set outside the parts, say who sets it in `name`. A decision with only one knower belongs in `hides`. |
| `constraints` | `id`, `text`, `source`, `binds` (at least one part), `check` (enforcing command, commands joined by `&&`, or `null` for none). |
| `requirements` (at least one) | `id`, `text`, `source` outside the implementation, `owners` (map of at least one part to evidence), and optional `unknown`. |
| `changes` | `id`, `text`, `source` for likelihood, `edits` (map of parts to each place that must change), optional `unknown` and `commits` (observed instances, by 7–40 hexadecimal characters). Include at least one edit or unknown part. |

Part and decision IDs share one namespace and use lowercase letters, digits
and dashes. IDs in each other list are unique within that list. Refer only
to declared parts. Use `unknown` for unresolved part IDs, not already marked
ones (or the part itself in its own list of potential uses).

Give each code part at least one repository-relative path without `..` segments
or backslashes. A trailing slash means directory; otherwise the path names one
file. Do not assign one prefix to several parts. The longest match wins.
Include historical paths that correspond to the part and separate paths that
hold its excluded files, such as a test tree.

Use one entry per direct `part`/`how` pair. Put multiple sites in its `at`
list. Use `import` for compiler, type checker or loader references; `build`
for a build step consuming another part's files or output; `runtime` when
only execution reaches the other part.

## Evidence

Code citations take the form `path[:lines][ note]`, for example
`src/store/record.ts:8-21,40 reads the field names`. Use repository-relative
paths; encode path spaces as `%20` and literal percent signs as `%25`.
A directory citation ends in `/` and has no line numbers. Lines are one-based;
join lines and ranges with commas and no spaces. One space begins a free-text note.

Each `owners`, `knownBy`, `edits` or `at` value is one citation or a non-empty
array of citations, never several citations packed into one string. Cite the marked
part's product code (the using part for `at`). A constraint's `source` can
cite any part of the project, including excluded files.

## Plan mode

Set `"mode": "plan"` for unbuilt designs. `paths` may be absent; evidence
is free text that points to the plan. Derive requirements from user-visible
promises before reading the proposed split. Record the rules that bind the
plan. Skip `history` and omit `--repo` for plan-mode runs. To compare designs,
give both files the same requirements and changes, with matching IDs.

## Commands

```bash
node <skill-dir>/scripts/grid.mts assess <grid.json> [--repo <project>]
node <skill-dir>/scripts/grid.mts history <grid.json> --repo <project>
node <skill-dir>/scripts/grid.mts compare <before.json> <after.json> [--repo <project>]
```

Use `--help` for all options. `--format json` returns structured results.

- `assess --repo` checks repository evidence and compares `commits` with
  each change's marks.
- `history` follows the current branch's first parent (one change per merge).
  Set the window with `--since` and `--max-commits`. `--bulk <n>` sets aside
  commits over `n` product files; `--skip <ids>` sets aside comma-separated
  commit IDs. After assessment use `--pairs-without-use` for the commits behind
  all printed pairs without a direct use. Add any repeatable `--pair <a>,<b>`
  to list the commits that changed both parts of a named pair.
- `compare` matches requirements and changes by ID. It prints the order,
  shared decisions, change widths and constraints on changed or removed parts.
  With `--repo`, it checks citations only in the first file.

Exit codes: `0` success; `1` invalid grid or unreadable named commit;
`2` invalid invocation, unreadable input file or Git failure.

## What the script checks

Repository checks verify paths, line numbers, part membership and exclusions,
and that named commits can be read. They do not establish that the cited text
proves the mark, that the constraints are complete or true, or that a projected
repair builds.
