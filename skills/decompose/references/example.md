# Worked example: one program split two ways

Both grids come from D. L. Parnas, “On the Criteria To Be Used in Decomposing
Systems into Modules” (Communications of the ACM, December 1972). They use plan
mode: their evidence is the paper, not checked-out code. “Reasoned from” marks
an inference from the module description rather than a claim made in the paper.

## Contents

- [The program](#the-program)
- [First split: one part for each step of the processing](#first-split-one-part-for-each-step-of-the-processing)
- [Second split: one part for each decision to hide](#second-split-one-part-for-each-decision-to-hide)
- [What the two grids show](#what-the-two-grids-show)
- [The two splits compared](#the-two-splits-compared)
- [The order words and Axiomatic Design](#the-order-words-and-axiomatic-design)

## The program

A KWIC index accepts lines of words, forms every circular shift of each line
(move the first word to the end repeatedly), and prints the shifts in alphabetical
order. Both splits have the same observable requirements and likely changes.
Copy the two JSON blocks into separate files to reproduce the comparison.

## First split: one part for each step of the processing

Input, Circular Shift, Alphabetizing and Output work on arrays left by earlier
steps instead of calling one another. Master Control starts them in sequence.
The arrays and the assumptions about when they are ready are shared decisions,
not calls.

```json
{
  "subject": "KWIC index (Parnas 1972), modularization 1: one part for each processing step",
  "mode": "plan",
  "parts": [
    { "id": "input", "name": "Input", "hides": "the format of the input" },
    { "id": "circular-shift", "name": "Circular Shift", "hides": null },
    { "id": "alphabetizing", "name": "Alphabetizing", "hides": "which sorting method is used" },
    { "id": "output", "name": "Output", "hides": "the layout of the printed listing" },
    {
      "id": "master-control",
      "name": "Master Control",
      "hides": "the order in which the steps run",
      "uses": [
        { "part": "input", "how": "import", "at": "Module 5 starts module 1" },
        { "part": "circular-shift", "how": "import", "at": "Module 5 starts module 2 after module 1 completes" },
        { "part": "alphabetizing", "how": "import", "at": "Module 5 starts module 3" },
        { "part": "output", "how": "import", "at": "Module 5 starts module 4" }
      ]
    }
  ],
  "decisions": [
    {
      "id": "line-format",
      "name": "How the lines are held in core",
      "knownBy": {
        "input": "Module 1 stores the lines in core, four characters to a word, with an index of line starts",
        "circular-shift": "Module 2 builds its index from addresses in the array made by module 1",
        "alphabetizing": "Module 3 takes the arrays produced by modules 1 and 2 as input",
        "output": "Module 4 uses the arrays produced by module 3 and module 1",
        "master-control": "Changeability: the second change results in changes in every module; module 5 may handle space allocation"
      }
    },
    {
      "id": "shift-index",
      "name": "How the circular shifts are recorded",
      "knownBy": {
        "circular-shift": "Module 2 leaves pairs of original line number and starting address in core",
        "alphabetizing": "Module 3 reads the array of module 2 and produces one in the same format",
        "output": "Module 4 reads the array of module 3, which has the format of module 2"
      }
    },
    {
      "id": "sorted-once",
      "name": "That all shifts are sorted once, before output starts",
      "knownBy": {
        "alphabetizing": "Module 3 produces the complete array in alphabetical order",
        "output": "Changeability: the output module expects the index to be complete before it begins"
      }
    }
  ],
  "requirements": [
    {
      "id": "R1",
      "text": "Accept an ordered set of lines of words",
      "source": "Problem statement: the system accepts an ordered set of lines",
      "owners": { "input": "Module 1 reads the data lines from the input medium" }
    },
    {
      "id": "R2",
      "text": "List every circular shift of every line",
      "source": "Problem statement: any line may be circularly shifted",
      "owners": { "circular-shift": "Module 2 prepares an index of every circular shift" }
    },
    {
      "id": "R3",
      "text": "List the shifts in alphabetical order",
      "source": "Problem statement: the listing is in alphabetical order",
      "owners": { "alphabetizing": "Module 3 lists the circular shifts alphabetically" }
    },
    {
      "id": "R4",
      "text": "Print the listing",
      "source": "Problem statement: the system outputs a listing of all circular shifts",
      "owners": { "output": "Module 4 produces a formatted listing of all the circular shifts" }
    },
    {
      "id": "R5",
      "text": "Turn the input into the listing in one run",
      "source": "Problem statement: lines go in and the listing comes out",
      "owners": { "master-control": "Module 5 controls the sequencing among the other four modules" }
    }
  ],
  "changes": [
    {
      "id": "C1",
      "text": "The input format changes",
      "source": "Changeability, item 1",
      "edits": { "input": "The first change is confined to one module in both decompositions" }
    },
    {
      "id": "C2",
      "text": "The lines are no longer all held in core",
      "source": "Changeability, item 2",
      "edits": {
        "input": "The second change results in changes in every module",
        "circular-shift": "The second change results in changes in every module",
        "alphabetizing": "The second change results in changes in every module",
        "output": "The second change results in changes in every module",
        "master-control": "The second change results in changes in every module"
      }
    },
    {
      "id": "C3",
      "text": "Characters are no longer packed four to a word",
      "source": "Changeability, item 3",
      "edits": {
        "input": "The same is true of the third change: every module",
        "circular-shift": "The same is true of the third change: every module",
        "alphabetizing": "The same is true of the third change: every module",
        "output": "The same is true of the third change: every module",
        "master-control": "The same is true of the third change: every module"
      }
    },
    {
      "id": "C4",
      "text": "The shifts are stored as such or computed on demand, not indexed",
      "source": "Changeability, item 4",
      "edits": {
        "circular-shift": "Module 2 makes the index",
        "alphabetizing": "The alphabetizer will also know of the change",
        "output": "The output routines will also know of the change"
      }
    },
    {
      "id": "C5",
      "text": "The shifts are sorted on demand or in part, not once",
      "source": "Changeability, item 5",
      "edits": {
        "alphabetizing": "Module 3 does the sorting",
        "output": "The output module expects the index to be complete before it begins"
      }
    },
    {
      "id": "C6",
      "text": "The shifts are produced in alphabetical order, so no separate sort runs",
      "source": "Improvement in Circular Shift Module",
      "edits": {
        "circular-shift": "Reasoned from module 2: it would build its index in alphabetical order",
        "alphabetizing": "Reasoned from module 3: its sorting step becomes empty"
      }
    }
  ]
}
```

## Second split: one part for each decision to hide

Line Storage hides the line format behind `CHAR`, `SETCHAR` and `WORDS`.
Circular Shifter hides shift representation behind `CSSETUP` and `CSCHAR`.
Alphabetizer hides the timing and method of sorting behind `ALPH` and
`ITH`. Input and Output deal with their own formats; Master Control sequences
the steps. No shared decision is recorded in this grid.

```json
{
  "subject": "KWIC index (Parnas 1972), modularization 2: one part for each decision to hide",
  "mode": "plan",
  "parts": [
    {
      "id": "line-storage",
      "name": "Line Storage",
      "hides": "how the lines are held: in core or not, packed or not"
    },
    {
      "id": "input",
      "name": "Input",
      "hides": "the format of the input",
      "uses": [
        { "part": "line-storage", "how": "import", "at": "Module 2 calls the line storage module to have the lines stored" }
      ]
    },
    {
      "id": "circular-shifter",
      "name": "Circular Shifter",
      "hides": "how the shifts are kept: indexed, stored or computed on demand",
      "uses": [
        { "part": "line-storage", "how": "import", "at": "Hierarchical structure: Circular Shifter requires line storage" }
      ]
    },
    {
      "id": "alphabetizer",
      "name": "Alphabetizer",
      "hides": "when and how the shifts are sorted",
      "uses": [
        { "part": "circular-shifter", "how": "import", "at": "Hierarchical structure: Alphabetizer requires Circular Shifter" }
      ]
    },
    {
      "id": "output",
      "name": "Output",
      "hides": "the layout of the printed listing",
      "uses": [
        { "part": "circular-shifter", "how": "import", "at": "Hierarchical structure: Output requires Circular Shifter" },
        { "part": "alphabetizer", "how": "import", "at": "Reasoned from module 4: Output needs ITH to print the shifts in order" }
      ]
    },
    {
      "id": "master-control",
      "name": "Master Control",
      "hides": "the order in which the other parts are started",
      "uses": [
        { "part": "input", "how": "import", "at": "Reasoned from module 6: it starts Input" },
        { "part": "circular-shifter", "how": "import", "at": "Reasoned from module 3: CSSETUP must be called before the other functions" },
        { "part": "alphabetizer", "how": "import", "at": "Reasoned from module 4: ALPH must be called before ITH" },
        { "part": "output", "how": "import", "at": "Reasoned from module 6: it starts Output" }
      ]
    }
  ],
  "requirements": [
    {
      "id": "R1",
      "text": "Accept an ordered set of lines of words",
      "source": "Problem statement: the system accepts an ordered set of lines",
      "owners": { "input": "Module 2 reads the original lines from the input media" }
    },
    {
      "id": "R2",
      "text": "List every circular shift of every line",
      "source": "Problem statement: any line may be circularly shifted",
      "owners": {
        "circular-shifter": "Module 3 gives the impression of a line holder that contains all the circular shifts"
      }
    },
    {
      "id": "R3",
      "text": "List the shifts in alphabetical order",
      "source": "Problem statement: the listing is in alphabetical order",
      "owners": {
        "alphabetizer": "Module 4: ITH(i) gives the shift that comes at place i in the alphabetical order"
      }
    },
    {
      "id": "R4",
      "text": "Print the listing",
      "source": "Problem statement: the system outputs a listing of all circular shifts",
      "owners": { "output": "Module 5 gives the desired printing of the circular shifts" }
    },
    {
      "id": "R5",
      "text": "Turn the input into the listing in one run",
      "source": "Problem statement: lines go in and the listing comes out",
      "owners": {
        "master-control": "Module 6 is similar in function to Master Control in the first modularization"
      }
    }
  ],
  "changes": [
    {
      "id": "C1",
      "text": "The input format changes",
      "source": "Changeability, item 1",
      "edits": { "input": "The first change is confined to one module in both decompositions" }
    },
    {
      "id": "C2",
      "text": "The lines are no longer all held in core",
      "source": "Changeability, item 2",
      "edits": {
        "line-storage": "Knowledge of the exact way that the lines are stored is hidden from all but module 1"
      }
    },
    {
      "id": "C3",
      "text": "Characters are no longer packed four to a word",
      "source": "Changeability, item 3",
      "edits": { "line-storage": "Any change in the manner of storage can be confined to that module" }
    },
    {
      "id": "C4",
      "text": "The shifts are stored as such or computed on demand, not indexed",
      "source": "Changeability, item 4",
      "edits": {
        "circular-shifter": "The fourth change is confined to the circular shift module in the second decomposition"
      }
    },
    {
      "id": "C5",
      "text": "The shifts are sorted on demand or in part, not once",
      "source": "Changeability, item 5",
      "edits": {
        "alphabetizer": "A user of the alphabetizer cannot detect when the alphabetization is done; no other module need be changed"
      }
    },
    {
      "id": "C6",
      "text": "The shifts are produced in alphabetical order, so no separate sort runs",
      "source": "Improvement in Circular Shift Module",
      "edits": {
        "circular-shifter": "The definition of module 3 prescribes the order of the shifts, so the definition changes",
        "alphabetizer": "ALPH becomes empty and ITH returns its argument"
      }
    }
  ]
}
```

## What the two grids show

```bash
node <skill-dir>/scripts/grid.mts assess first.json
node <skill-dir>/scripts/grid.mts assess second.json
```

Both splits are layered. In the first, every part knows the widest shared
decision, the line format. Circular Shift has no secret. In the second, the
chain of uses is deeper, yet Line Storage contains both storage changes. Input
and Circular Shifter use Line Storage directly; the other parts reach it through
them. The requirements grid shows that reach, but the change grid shows whether
a change crosses the boundary.

## The two splits compared

```bash
node <skill-dir>/scripts/grid.mts compare first.json second.json
```

| Change | Parts edited, first | Parts edited, second |
|---|---:|---:|
| C1: Input format | 1 | 1 |
| C2: Keep lines outside core | 5 | 1 |
| C3: Change character packing | 5 | 1 |
| C4: Store or compute shifts differently | 3 | 1 |
| C5: Sort on demand or in part | 2 | 1 |
| C6: Produce shifts already sorted | 2 | 2 |

Four changes narrow and no shared decisions remain in the grid. C6 still edits
Circular Shifter and Alphabetizer: the shifter's interface fixes the order of
its shifts, which exposes the decision that Parnas added in hindsight. Without
that row the second split would appear to contain every change.

## The order words and Axiomatic Design

N. P. Suh classifies a design matrix by its marks: uncoupled if diagonal,
decoupled if triangular, coupled otherwise. Here `independent`, `layered` and
`tangled` classify the recorded uses among parts. The readings line up for the
ownership and use marks when each requirement has one owner and each part owns
one requirement. With several owners a row gains marks without necessarily
creating a cycle or preventing triangular order. Report the script's order
against the recorded uses and use Suh's terms only after checking his matrix
condition.
