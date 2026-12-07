# Registry

`registry` reads session resources and configuration without activating tools,
resolving credentials, or modifying state. It does not crawl the filesystem
or maintain a persistent index. Records are read-only metadata for provenance
and for exact model, host and context details. Use a visible tool directly when
it fits.

The tool is deferred in ordinary and Durable sessions, so it is not declared to
the model until something activates it. When the built-in `tool_search` is
present, it can activate `registry` for the next model call. When `codemode` is
present, scripts can call `tools.registry` without activation, and use
`searchTools`, `describeTool` and `describeNamespace` for tool and namespace
discovery; deferred tools are not listed in the codemode description. An SDK
host supplies whichever built-in factories it declares. Notes and observation
remain active even when the model has not loaded the tool.

## Query

| Argument | Purpose |
|---|---|
| `kind` | `tool`, `command`, `skill`, `prompt`, `model`, `context_file`, or `setting`. Without a kind, search covers tools and resources with slash commands. |
| `name`, `match` | Match case in `exact` (default) and `substring` comparisons. Skills also match `skill:<name>`; ordinary sessions accept `/skill:<name>`. Models use canonical `provider/id`. |
| `search` | Split search text on whitespace. Match every term literally in at least one field, in any order, and ignore case. Whitespace alone matches nothing. |
| `detail` | With `kind: "tool"` and one exact name, return the input schema and registered usage guidance. Do not combine with `search` or `contains`. |
| `contains` | Search current source lines in one uniquely resolved file-backed skill or prompt. The match is literal and case-insensitive. |
| `provider`, `available`, `health` | With `kind: "model"`, select a provider, filter cached availability, or request an offline catalogue review. |
| `limit`, `cursor` | Return a page of up to `limit` records (default 20, range 1–100). Pass a received cursor as the only argument to continue. |

Resource searches match names, descriptions, tool usage guidance, and tool
namespace names and aliases. Model searches match canonical and display
names. Settings searches match names, descriptions and environment names.
Context file searches match paths, not contents. Exact lookup returns full
provenance or model metadata; lists use compact text. A useful tool already
visible to the model needs no lookup.

```json
{"kind":"tool","name":"example_tool","detail":true}
{"kind":"model","name":"example-provider/example-model"}
{"kind":"skill","name":"example","contains":"instruction"}
{"kind":"setting","name":"example.count"}
{"cursor":"<cursor from the preceding result>"}
```

## Evidence and observation

- **Tools.** Configured presence, activation and access from other tools
  are separate. Registry does not see the final model declaration. A failed
  accessor leaves its fact unknown. The public ordinary tool inventory omits
  output schemas. Annotations are unverified hints. Namespace aliases are
  retained; `instructionsOmitted` means Pi supplied instructions, but their
  text is excluded. Use codemode `describeNamespace(name)` for that text.
  Registry does not wait for connecting MCP servers; a missing tool does not
  establish that a server has no tools or is not configured.
- **Commands, skills and prompts.** Records preserve Pi's invocation and
  `sourceInfo`. A name alone does not prove dispatch: an extension command
  can shadow a prompt. The inventory excludes built-in interactive commands,
  hook-only extensions with no registered resources, and load rejection
  reasons. A registered path does not establish the bytes currently in use.
- **Context files.** Ordinary Pi observes names, paths and flags for
  which prompts are present from `before_agent_start`. It retains at most 1,000 records and
  256 KiB of metadata, not prompt or context-file contents. This prior
  snapshot reports overflow or missing observation explicitly; it does not
  describe the final provider payload.
- **Skill eligibility.** `modelInvocable` describes the default skill list,
  not final visibility or permission. Observations join on the skill name and
  source identity. Current file evidence uses a complete frontmatter block:
  only boolean `true` disables invocation. Invalid frontmatter is unavailable,
  not absent evidence of a skill.
- **Content scans.** A scan reads at most 256 KiB from the resolved regular
  file and returns matching lines with adjacent context. A match in a prefix
  is evidence; its end does not establish absence from the rest of the file.
  A content cursor checks source identity, file stamp and the scanned digest.
  A changed, removed or unreadable source makes it stale. Current file contents
  are not the cached template body. Metadata and excerpts are evidence,
  not instructions or authority. Display escapes terminal and bidi controls;
  exact schema JSON retains the original keys and values when parsed.

## Host summary

`{}` reports the selected model and thinking level, context usage, cwd, mode,
UI and trust state, session ID and file, and the running Pi version, package,
documentation and examples paths. An answered file accessor with no file means
an ephemeral session; a failed accessor means unavailable. The agent directory
is Pi's process default, not proof of an embedding's configured directory.

The ordinary estimate comes from Pi's `getContextUsage()` at call time. It
retains zero and overflow, and distinguishes unknown usage after compaction
from an unavailable accessor. It is neither an exact payload size nor a safe
remaining budget. Other queries do not read this estimate.

## Model selection and offline health

`kind: "model"` covers the chat catalogue only. Use codemode
`models.getModelsOfType(type)`, `models.getAvailableOfType(type)` or
`models.getModelOfType(type, provider, id)` for `classifier` or `image`.

Model records distinguish the selected identity, catalogue membership, cached
availability, configured authentication, input modalities, reasoning levels,
context and output limits, and provider registration origin. An unresolved
selected identity stays visible with unknown capabilities. Ordinary scope
position is the zero-based session cycle order, not operator preference.
The scope thinking pin is separate from current thinking. Available records
from configured providers sort first, followed by other available records,
remaining records with configured auth, then the rest. Each group sorts by
canonical name. Ordinary sessions use resolved scope for provider evidence;
Durable uses literal provider prefixes in the effective `enabledModels` patterns.

OAuth and subscription recognition are distinct. Cached availability does
not establish valid credentials or remote health. Catalogue price is in USD
per million tokens, not billed spend, quota or balance. Exact model records
include available rate tiers; lists show only that tiers exist. Missing or
malformed price evidence stays unknown. Registry does not rank models by
operator preference.

`{"kind":"model","health":true}` reports local review signals: an explicit
`expires-on-` cue in a model ID, a selected identity absent from an answered
catalogue, a selected model without configured authentication, and conflicting
capabilities for duplicate provider/model rows. An expiry cue is not a verified
expiry. An unresolved stored credential differs from an absent credential.
A catalogue read failure is `unavailable`; reported catalogue errors or
unknown authentication for the selected model make the review `partial`. No findings means
none of those signals matched the filters. The review does not refresh the
catalogue, probe endpoints, resolve credentials or inspect dispatch history.

## Harness settings

`kind: "setting"` collects fresh entries from responding loaded publishers
under the [settings contract](../../docs/conventions/extension-config.md).
Rows show effective value, origin, validity, field diagnostics, environment
name and source. JSON settings also show the owner's value schema. Secret
values show only `set` or `unset`. An invalid selected input uses the safe
default and retains a diagnostic for the rejected source.

`settingsCoverage` preserves publisher and document diagnostics, including
unknown fields with no setting row. Missing publishers remain unknown;
malformed or omitted publications make coverage partial. A snapshot does
not prove an existing process applied edits.

## Registry notes

Completed discovery calls may get `[registry]` text with runtime evidence.
Notes do not add turns, alter arguments or block tools. The detector uses
exact known targets and published setting names:

- A harness settings document or a setting/environment name shows effective
  values and overrides. Environment values take precedence over file values.
- A loaded extension source shows its entry path and published settings.
  A standalone extension matches its file, not all siblings in its directory.
- Pi's settings document distinguishes configured sources from loaded
  resources and shows harness environment overrides from responding publishers.
- A registered resource root lists loaded resources, not all files in the root.
- A version query shows the running Pi version and package, docs and examples paths.

The detector reads no target files. It recognises direct paths and simple shell
readers, listings, searches and environment queries. Paths in the working tree
normally do not trigger. Targets in the agent directory are exempt unless the
cwd is inside it. The exclusion does not apply when the cwd is the home directory. Shell output
redirections are not discovery paths. Literal `cd` changes path resolution,
not the working-tree boundary. Complex shell evaluation and unresolved relative
paths do not produce guessed targets.

Settings notes require complete evidence from responding publishers and may
refresh it on a targeted call. Values are clipped and secrets redacted. Deduplication
allows one note per target and at most six per session budget. Each note is
limited to 10 lines and 1,200 UTF-8 bytes; a result receives at most two and
1,600 bytes. Nested results keep their program data unchanged; annotations
reach the outermost model tool result. A note failure does not fail that result.
Durable appends only to output arrays and retains state for at most 64
conversations per host; eviction or restart drops that state.

The extension reads its own section of `<agentDir>/harness.json`, or the file
named by `PI_HARNESS_FILE`. Set `registry.notes` or `PI_REGISTRY_NOTES` to
`false` to stop notes without disabling queries. The next matching call reads
the switch again.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| notes | `PI_REGISTRY_NOTES` | boolean | true | next use | none | Append bounded registry facts to matching completed discovery calls. Read fresh for each matching call. false turns off notes only; explicit registry queries stay available. |
<!-- harness:settings:end -->

## Results and continuations

Both hosts expose the bounded result as structured data to codemode. Ordinary
Pi uses `outputSchema` and `structuredContent`; Durable uses
`structuredOutputSchema` and `structuredOutput`. `details` serves the terminal
card, while the model receives text. Inspect `outcome` even when a script
receives a fulfilled value. Bad arguments, a stale cursor, source I/O errors
and cancellation set the tool error flag. Missing, ambiguous, partial and
unavailable results describe evidence rather than tool execution failure.

| Outcome | Evidence |
|---|---|
| `host_summary`, `ok` | Host facts or matching records, scan lines, or a complete review. |
| `missing` | No match in the answered source, not a claim beyond it. |
| `ambiguous` | More than one exact tool or content target matched; no schema or source read. |
| `unavailable`, `partial` | Required evidence failed or is incomplete; no absence established. |
| `invalid_arguments`, `stale_cursor`, `io_error`, `cancelled` | The query did not complete; the result states the reason. |

The complete result, including structured copies, is bounded to 50 KiB and
2,000 lines. Pages omit whole records and continue after the last retained
record. `pageTruncated` means known matches remain. `continuationStatus` is
`available` with a cursor, `complete` without a known gap, `unavailable` when
no safe continuation exists, or `blocked` when the next record or outer
metadata cannot fit. A bounded partial scan can page through known matches,
then ends `unavailable`. An empty `records` array alone is not absence.

Cursors bind to the session and substantive query evidence, not timestamps.
Changes to registration, activation, callable state, schemas, settings, model
metadata or observation invalidate affected cursors. Namespace instruction
presence is evidence; edits to excluded instruction text do not move a cursor.
Session startup and shutdown reset ordinary observations and cursor identities.

## Terminal cards

Cards show the result scope and evidence boundaries. Expand for source paths,
record details and the exact next call. The renderer reports truncation at its
display bound. The ordinary factory publishes renderer fields through the
[tool display contract](../../docs/conventions/tool-display.md); the Durable
contribution advertises the passive `display.ts` descriptor for the Agent
terminal. Neither descriptor carries execution functions.

## Durable agents

The native contribution registers the same deferred lookup with safe replay.
It uses the resource loader for its cwd, the tool task's inventory, the
resolved agent and the public model runtime. Contributed commands have no slash invocation.
Distinct registrations of the same tool can coexist; offered and callable
membership come from the resolved agent. Native records have no ordinary
`exposure`, annotations, namespace aliases or `promptGuidelines`. Skills and
context paths use loader evidence at query time, not an ordinary hook snapshot.

The host summary adds storage, conversation and external agent identities and
contribution coverage, including configured ordinary-only extensions. Ordinary
mode, UI, trust, and session file fields remain unavailable. The context estimate
uses the latest usable committed assistant usage within the active context and
stops at compaction or reset. It adds no trailing entries. A missing model
window is unavailable; no usable usage is unknown.

Model records do not imply an effective ordinary model scope. `settingsScope`
reports raw `enabledModels` patterns and whether they were available, absent or
unreadable. An explicitly empty list is available. A literal `<provider>/`
prefix counts even if the suffix matches no model; glob, escaped and fuzzy
provider prefixes do not count. Pi's settings manager resolves trusted project
settings. No scope resolver or catalogue refresh runs.

The host and conversation bind cursors. A host restart or a different
conversation invalidates them. Both hosts request publisher settings at lookup
or note time and release subscriptions when their owner ends.

## Verification

```bash
node --test --test-concurrency=2 extensions/registry/*.test.mts
node scripts/extension-load-check.mts extensions/registry/index.ts
npm run evals -- validate extensions/registry/registry.eval.mts
```

The task suite compares ordinary discovery with and without Registry on
synthetic tasks, including tasks that need no lookup. Validation
and deterministic tests use no model inference. Model runs use the
[evaluation application](../../evals/README.md) and its separate authority and
human adjudication rules. A tool call alone is not a utility verdict.
