---
name: dig
description: >
  Investigate with evidence: deep research, web research, troubleshooting of
  failures whose cause is not yet known, and preparation surveys. Use when the
  operator wants a cited answer, a root cause, an exact blocker, graded public
  evidence, or a current-state briefing before a task, for example "dig into
  why this keeps failing", "research X thoroughly", "scout X", "search the web
  for Y", "what does the community think of X", "what do papers say about Y",
  "compare these options with evidence", or "get up to speed on Z, then wait".
  Do not use for audits of Pi sessions or harness activity, single lookups,
  questions already answered, code review, or implementation with a known cause.
compatibility: Uses the host's discovery, reading, web search and page reader tools, and agent delegation when available. The query script needs Node.js 22.19 or newer (built-in fetch, direct TypeScript execution) and outbound HTTPS.
---

# Dig

Answer a hard question with cited evidence, or report the exact blocker. Read
only: never change the system under investigation, and never post, sign in or
act on the web, unless the operator asked for that act.

## 1. Frame the question

Extract from the request and the conversation:

- **Question** and the decision it serves.
- **Mode:** *answer* (research or troubleshooting, the default) or *prepare*
  (the operator wants a survey before giving a task; section 7).
- **Done when:** two to four checkable criteria, such as "root cause named with
  a discriminating observation" or "each option compared on the same criteria
  with a primary source".
- **Scope and authority:** sources in scope, exclusions and privacy limits.
  Discovering a tool or credential is not permission to use it. Keep scratch
  notes, ledgers and downloads in a named directory outside tracked paths.
- **Freshness:** today's date and a window that suits the topic's pace, for
  example 90 days for AI tooling, a year for a library's practice, years for a
  stable algorithm.
- **Hypotheses:** what you believe now, written down to confirm, date or refute.
  Never cite model memory as evidence.

If the target is unclear, inspect the closest sources first. Ask one focused
question only when materially different targets remain.

## 2. Map the sources that own the answer

For each facet, name the kind of source that owns the answer, then find a route
to it. Hard questions were usually touched before.

| Evidence role | Typical owner |
| --- | --- |
| Decisions and design | Specifications, decision records, runbooks, design notes |
| Work records | Tickets, plans, reviews, Git history |
| Execution records | Logs, metrics, data |
| Continuity | This conversation and its history, memory notes, handovers, earlier sessions, peer threads |
| Local sources | Repositories and worktrees, installed package docs and source, named documents and working directories |
| Public web | Primary pages, papers, public repositories, community discussion |

Discover capabilities by function: tool descriptions, the registry, deferred
tool search, namespaces. One empty search is not absence; try one bounded
alternative before reporting a gap. Then query content by subject terms,
identifiers and dates, and read the defining record, not a listing or snippet.
Memory and handovers locate evidence; they are not current state or direction.

Reuse an existing answer when its evidence reaches the claim at the needed
scope and freshness, and cite it.

### Public web routes

| Source kind | Find with | Read with | Known limits |
| --- | --- | --- | --- |
| Community discussion | Web search with `site:` and a date filter; `query.mts hn` | Page reader on Hacker News, Lobsters, Discourse | Reddit and Medium often refuse readers; grade a snippet as a snippet |
| Papers | `query.mts arxiv`, `openalex`, `pubmed` | arXiv abstract and `/html/` pages; the PubMed text abstract link | Readers refuse PDF; prefer HTML or record the gap |
| Questions and answers | `query.mts stackexchange` | `query.mts stackexchange --question <id>` | Stack Overflow pages often refuse readers |
| Public code | Web search with `site:github.com`; read-only `gh` | Page reader or `gh`; cite a commit permalink | A snippet is not a read |
| Primary documents | Web search for docs, changelogs, specifications | Page reader | |

`scripts/query.mts` queries public JSON and XML APIs that page readers refuse.
It needs no key. Run it with the skill directory's absolute path and one service
at a time:

```bash
node <skill-dir>/scripts/query.mts hn -q "<terms>" --since 90d --sort top
node <skill-dir>/scripts/query.mts hn -q "<terms>" --kind comment
node <skill-dir>/scripts/query.mts arxiv -q '"exact phrase" other' --since 6m --sort date
node <skill-dir>/scripts/query.mts openalex -q "<precise terms>" --since 2y
node <skill-dir>/scripts/query.mts stackexchange -q "<terms>" --sort top
node <skill-dir>/scripts/query.mts pubmed -q "<terms>" --since 1y --sort date
```

`--help` lists every option. "No matches." means the query ran and found
nothing in its window. OpenAlex sorted by citations favours old surveys, so
search by relevance with precise terms first.

**Complete when:** each facet has an owner and a route, a stated skip, or a
recorded gap.

## 3. Investigate

Split work only when separate inquiries improve coverage, independence or speed,
following the task's and then the session's instructions on delegation. Brief
each contributor with the question, its sources, the scope and authority, and a
return of at most 600 words: claims labelled observed, inferred or reported, each
with an exact pointer, confidence, and what would refute it. Results arrive as
events; do not poll.

- **Research:** sweep wide, then read deep. Write several queries per source
  kind: plain terms, the insiders' terms from early results, failure phrasings
  ("X not working", "moved away from X", "X vs Y"), and version terms. Follow
  trails back to a claim's origin and forward to who discussed or cited it.
  Rank candidates by relevance, then first-hand origin, then recency; votes and
  stars only break ties. In a thread, read the top replies and the strongest
  disagreement.
- **Troubleshooting:** establish the symptom, timeline and recent changes, then
  test competing explanations with observations that tell them apart.

Record each claim with a short quote or pointer, its date, its conditions
(version, platform, scale), and any stake its author has in the answer.

## 4. Check the evidence

For each claim the answer relies on:

- **Reach:** the pointer supports the claim. Read the defining excerpt or
  reproduce the observation when it does not; otherwise qualify or drop it.
- **Kind:** keep observed, inferred and reported apart. Code that exists did not
  necessarily run; a source that says something does not show that it happens.
- **Independence:** ten posts repeating one benchmark are one line of evidence.
  Agents that share a briefing or cite one source are one line.
- **Disagreement:** search on purpose for rebuttals, open bugs, failed
  reproductions and migration posts.
- **Ownership of conflicts:** the normative source owns what is required, the
  running system owns what happens, and a primary source outranks a summary.
  Check that conflicting claims concern the same version and scope first.

Grade public sources and claims separately:

| Source grade | Meaning |
| --- | --- |
| A | Defines the fact it owns: a project's code, release notes or specification; a paper's own data |
| B | First hand with a track record: maintainer, tool author, practitioner with reproducible detail |
| C | First hand without a track record, or careful secondary analysis that shows its sources |
| D | Second hand, marketing, or an author with a stake |
| E | Anonymous, unknown origin, or seen only as a snippet |

| Confidence | What it takes |
| --- | --- |
| High | An A source read in full for a fact it defines, or two independent first-hand lines that agree, inside the window, with no credible disagreement found |
| Moderate | One strong line, or several with minor conflict or some age |
| Low | One second-hand line, evidence outside the window, or a real dispute |
| Unverified | Only snippets or model memory |

Label consensus too: agreed, mostly agreed with named dissent, split, or single
source. A claim that nothing exists states its coverage; otherwise say "not
found in the searched sources".

## 5. Close gaps within bounds

Before synthesis, list contradictions, unanswered criteria, and (for
troubleshooting) hypotheses not yet excluded. Name a cause only when a
discriminating observation supports it. Follow up only where a gap could change
the answer and fits the operator's limits. Stop when every criterion has an
answer at a stated confidence, the next round would repeat covered ground, a
limit is reached, or a boundary blocks progress. After a method fails twice,
change the source or method.

## 6. Deliver an answer

Resolve every live contributor first. Then answer in chat:

1. The answer, root cause or recommendation, with confidence and the claims it
   rests on.
2. The load-bearing evidence: source pointer, kind, grade and date. Cite the
   source, not the contributor. For web research, rank the best resources with
   one line on why each earns its place.
3. Open disputes with the strongest case on each side, and early signals worth
   watching.
4. Coverage and limits: what was searched, what failed and how, and the stop
   condition. For time-sensitive answers, when the answer goes stale.
5. If blocked: the boundary, what was tried, and the access or decision that
   would unblock it.

Propose a repair; implement it only when the operator asked for one. Keep large
artifacts in scratch and give their absolute path.

## 7. Prepare mode

When the operator wants a survey before giving a task, treat a bare identifier
after `/skill:dig` as the topic and stay read-only: no edits, store writes,
memory writes or start of the later task.

- Map sources as in section 2, then do one or two focused searches per relevant
  source and read the defining records. Breadth before depth.
- Tag each mapped source once: **live** (inspected now, with scope), **cached**
  (only historical or indirect evidence), **errored** (access or retrieval
  failed; name the boundary), or **skipped** (irrelevant, with the reason).
- Resolve conflicts by owner: operator decisions define intent, source defines
  implementation, observed execution defines what is active.

Return a short cited survey: current state (intended, implemented, active and
historical kept apart), conflicts and open questions, and the source coverage
list. End with "I will wait for your task." and stop.
