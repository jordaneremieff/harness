# policy

The ordinary extension publishes its registered tool renderers at factory load and
on versioned requests through the [tool display contract](../../docs/conventions/tool-display.md).
The payload contains only tool names and renderer fields, never execution functions.

`display.ts` is the presentation-only module for those renderers. Its `toolDisplay()`
export returns the same renderer records the tool registration and the publication use.
It imports only `presentation.ts` and public Pi types, so a client can load it to
render policy cards without starting the extension. The `durable:contribution` carries
`display: { version: 1, entry: "./display.ts", export: "toolDisplay" }` for that purpose.
The [tool cards](#tool-cards) use the expansion binding supplied by their host.

`policy` governs tool choice, argument validity, result interpretation, failure
recovery, and resource use. Each rule declares its purpose, applicability,
evidence, action, and authority. One extension owns decisions, corrections,
observations, operator controls, and records.

## Use policy

Start with `policy_rules` to inspect stored rules, pending proposals, health,
and exact session scope. Use `view:"capabilities"` for active tools and supported
actions, or `view:"state"` for observations and retained guidance.

`policy_propose` submits an inert proposal. `policy_approve` activates the
inspected proposal revision after clear operator approval. `policy_control`
provides revision-checked controls and their read-only inspection steps.
Approval does not change the policy mode. Use the [authoring guide](AUTHORING.md)
for the author, check, propose, and approve workflow.

All four management tools are deferred in both forms. They stay registered and
callable from other tools, but the model sees them only after Pi's `tool_search`
loads them. Enable discovery with `"defaultTools": ["+codemode", "+tool_search"]`
in Pi settings, or add the public `createToolSearchExtension()` factory in an SDK
host. Runtime hooks, policy enforcement, and shell-contract guidance stay active
regardless of whether a management tool is offered. Management-tool guidance
accompanies the tools that the request offers.

In an ordinary session, the operator uses `/policy` for the TUI Policy view or
explicit commands:

```text
/policy list
/policy mode
/policy help
```

See [tools and operator controls](#tools-and-operator-controls) for the complete
ordinary control surface.

## Approve one exact action

An operator-owned facts rule uses `action:{"kind":"require-approval"}` with
`authority:"exact"` to gate selected tool operations. The action is input-only,
always checks the final policy candidate, and accepts no `inputView` or observation
`state`. It uses the existing scope, selector, codec, applicability and condition
contracts. It is not a starter rule and does not name any service.

In `enforce`, a matching action stays blocked until the operator authorizes its
complete target and payload. The agent uses this path in ordinary, RPC and Durable
chat without a UI confirmation requirement:

1. Read the denial's action ID, or list `policy_control {"operation":"actions"}`.
2. Inspect `{"operation":"action-inspect","actionId":"<id>"}`. The result
   includes the complete physical tool, arguments (including routing fields),
   session scope and every matching approval rule revision.
3. Resolve clear contextual operator authority for that exact action. Call
   `{"operation":"action-approve","actionId":"<id>","revision":"<inspected revision>","authorization":"<operator decision and context>"}`.
4. Retry the unchanged tool operation once. A different call ID is expected.
   Changed arguments, another target, and a future identical operation still
   require their own approval. Use `action-reject` with the same mutation fields
   to reject or withdraw an armed action.

The denial states these steps with the action ID and revision. An unchanged
retry before approval is refused again with a denial that says the action is
still pending: neither a retry nor an operator reply approves it.

Existing exact authorization in context is sufficient; no fixed phrase or extra
human turn is required. A broad task does not approve an agent-selected payload.
The agent conveys the operator decision. Its authorization explanation is not
independent human authentication and is not a hostile-agent security boundary.

Approval satisfies all matching approval rules together, never another denial.
The engine checks unrelated rules before it consumes a grant. Its synchronous
consume removes the grant before execution, so parallel retries share no use.
A failed, aborted or later-hook-blocked execution does not restore that use.
The action's full JSON, tool identity, session/conversation, provider/model/cwd,
all rule/control/data revisions and public schemas bind the grant. Inspection and
execution reject stale scope or authority. Preview and draft checks create and
consume no action permissions.

Permissions exist only in the loaded runtime, not the rule log, telemetry or
Durable documents. Reload, restart, ordinary session navigation and shutdown lose
them. Native sibling/fork conversations do not inherit them. A restart before
native tool intent loses permission safely; after intent, Pi's unsafe-tool replay
contract reports interruption instead of another external write. When a rule requires
approval, the complete JSON arguments must fit 16 KiB in UTF-8. A call that does
not match the gate is not subject to that approval limit. An oversized action or
full action book stays blocked rather than authorizing a clipped payload. Capacity
belongs to each conversation; reject its pending actions to free slots. Changes to
native registry authority clear stale approvals across conversations. No expiry
timer or external permission store exists.

### Exact execution boundaries

Ordinary approval requires identical JSON at `tool_execution_start`, `tool_call`
and the final policy candidate. Missing start evidence, earlier argument changes,
host coercion and policy corrections refuse an approval path. Retry with the exact
final payload instead. The runtime deep-freezes the approved hook argument object
before it returns. Later in-place mutations throw and block; replacement of the
hook's `event.input` does not replace Pi's actual argument reference. A tool that
needs to mutate its arguments must copy them first. Trusted extensions must not
change hidden retained argument references outside their declared hook contract.

Native approval uses a named execute wrapper for each explicit `selector.tools`
name in the rules loaded with the contribution. The public wrapper contract also
covers a deferred tool registered after that load. An absent target adds no tool.
A new gate for an unwrapped name, or a gate without explicit physical tool names,
stays blocked until a supported exact-tool rule and policy reload supply it.
There is no discovery watcher or wrapper refresh service.

Native preflight checks tool and candidate eligibility before it creates or checks
an armed grant. It does not consume the grant. The final execute wrapper uses
`ToolExecutionApi.agent()` for the actual phase's pinned tool/schema and scope,
after every hook and host normalization. It checks the current rules again,
refuses input that needs correction or differs from the approved payload, and
consumes only after other denials clear. It passes the host-validated arguments
to the original tool. An ungated call does not require a bounded approval
candidate. The wrapper reports a refusal as an unexecuted denial. Raw accessors
are rejected before policy reads their values.
Unavailable metadata, `replay:"safe"`, and a candidate changed or rejected by Pi's
public argument validator stay blocked. Once the rule's applicability and tool
scope qualify a gate, unknown matcher truth cannot create or consume a grant.
External-write tools must use unsafe
replay. A safe recovery cannot reuse a consumed grant through the wrapper.

These refusals protect the executed target instead of silently accepting a changed
operation. They do not protect against hostile installed code, a later wrapper
that bypasses the original execute function, or a tool that acts on something other
than its declared arguments. Installed extensions remain trusted host code.

New approval rules require updated, reloaded policy sessions. A source update does
not change already-loaded code. Existing rules retain their action and mode
contracts; no store migration or compatibility reader is involved.

## Modes and guidance

In ordinary Pi sessions, `--policy-mode` overrides the configured machine mode.
Durable hosts read that machine mode with their host-supplied agent directory;
the ordinary flag does not apply. Values are `observe`, `notice`, `annotate`,
and `enforce`. Machine selection uses environment input, then `policy.mode` in
`harness.json`, then `observe`. Invalid selected machine input, including blank
input, uses `observe` with a rejected-source diagnostic. An invalid ordinary
flag remains a session configuration error and stops recording for that session.

| Mode | Applied behavior |
| --- | --- |
| `observe` | Record actual facts, matches, and candidate effects only |
| `notice` | Also show bounded operator notices in TUI mode |
| `annotate` | Also supply eligible model guidance; no denial or input/error correction |
| `enforce` | Also apply approved denials and corrections |

Every event phase obeys this matrix. Downstream live predicates use actual input
and result state, never a suppressed hypothetical correction. Preview is a
separately labeled simulation.

See [model guidance](#model-guidance) for delivery and recovery boundaries.

## Configuration and validation

Machine configuration uses the [settings contract](../../docs/conventions/extension-config.md)
and one optional `<agentDir>/harness.json` document. Relative directory values
resolve against the agent directory, not the working directory. Invalid directory
input uses `<agentDir>/policy` and retains its rejected-source diagnostic.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_POLICY_DIR` | path | &lt;agentDir&gt;/policy | reload | none | Private directory for rules, approved data, and telemetry. |
| mode | `PI_POLICY_MODE` | enum | "observe" | reload | observe, notice, annotate, enforce | Machine mode. observe records facts and candidate effects only; notice adds operator notices; annotate adds model guidance; enforce also applies approved denials and corrections. No mode unloads the extension. An ordinary --policy-mode flag overrides it for that session. |
| telemetryMaxBytes | `PI_POLICY_TELEMETRY_MAX_BYTES` | integer | 1073741824 | reload | min 33554432 | Byte budget for retained telemetry segments. A write removes the oldest segments to stay within it. A rotated segment needs at least one segment of room. |
| telemetryMaxAgeDays | `PI_POLICY_TELEMETRY_MAX_AGE_DAYS` | integer | 30 | reload | min 1 | Retention age for telemetry segments, in writer-local calendar days. A write removes older segments. |
<!-- harness:settings:end -->

`--policy-mode` is an ordinary per-invocation/session override, not a document
setting. `/policy mode` identifies the applied flag, environment, file, or default
source. Registry settings snapshots describe fresh configured machine values,
not proof that an existing runtime applied them. Native creation replaces the
factory publisher with one bound to the host agent directory. Ordinary session
shutdown removes only the factory publisher. Host shutdown removes its native
publisher. A new runtime reads new configuration; publication requests do not
change an existing runtime.

Each ordinary runtime and each native host owns one telemetry writer. It reads
`telemetryMaxBytes` and `telemetryMaxAgeDays` once, when it starts, and keeps
those values for its lifetime. Ordinary session shutdown closes the writer after
the last accepted batch. A native host registers the same drain with its close
callbacks. After close, the writer refuses new records. Registration of the
writer is independent of the settings publisher: a later publication does not
change a running writer.

Rule definitions, proposals, approvals, and approved data remain application
state in the private policy directory. Telemetry lives in its `telemetry/`
subdirectory under its own byte and age budget (see
[telemetry storage](#telemetry-storage-and-retention)). `harness.json` neither
stores nor approves that state. A writer reads the two retention settings once when
it starts. A published value is configuration, not proof that a running writer
applies it.

`PI_POLICY_TEST_PI_ROOT` is a test-only explicit Pi package root for
`pi-hooks.test.mts`, `nested-guidance.test.mts`, `proposal-schema.test.mts`, and
the package schema test in `scripts/extension-load-check.test.mts`. Runtime does
not read it.

See [validation](#validation) for focused checks and their evidence limits.

## Durable agents

Pi Durable conversations receive the same policy capability through
[durable.ts](durable.ts), emitted from the ordinary factory as a
`durable:contribution`. The contribution installs the policy tools, a usage
section, and native task hooks:

- `ToolTask.beforeTool` is the input phase: an enforce-mode denial becomes
  `block`, and an enforce-mode correction replaces the call's arguments.
- `ToolTask.afterTool` is the result and completion phase: approved
  assert-error corrections and guide annotations replace the result before it
  is committed. Pi also calls this hook for host-written failures. Policy reads
  diagnostic codes before it classifies execution: unavailable and abandoned
  calls are `unexecuted`, invalid arguments are `invalid`, and blocks are
  `denied`. Aborts are `aborted`; interruptions and restart limits are
  `incomplete`. Execution is unknown for aborts, interruptions, and restart
  limits because the call might have partially run. Their `outcome.executed`
  fact is unavailable, not true or false. Telemetry retains the exact code as
  `policy.hostDiagnostic`. Result rules still inspect and annotate these error
  results; completion rules receive the distinct outcome. A policy denial
  already completed by the input hook produces no second record or guidance.
  An assert-error correction defines the effective result: result guidance,
  completion rules, observation counters, telemetry (`error`, `outcome`), and
  the returned result all see `isError:true`, and an executed success becomes
  `execution-error`. Telemetry marks the correction as
  `policy.resultCorrected: true`; the backend's own result was a success. A
  host outcome keeps its kind under a correction. Ordinary sessions reach the
  same result: Pi's `tool_execution_end` carries the corrected `isError`.
- `GenerationTask.beforeRequest` is the context phase: context rules and retained
  completion guidance become persistent records in the `policy.guidance`
  document, projected after their original anchor on every later request (see
  [persistent guidance placement](#persistent-guidance-placement)).
- The `policy_shell` system section stores the conversation's initial shell card.
  Every request renders the same bytes, including after a tool call or recovery.
  Initial absence is also retained. Current checks still use the live rule store.

The approved rule store stays external and revision-checked. Observation
periods, retained guidance, the initial shell card, the counted turn, the
revision identity, observation counters, and a bounded ring of completed calls
live in the per-conversation `policy.state` document, so a replay after process
loss returns the recorded decision instead of deciding again. A completed call is
identified by its Durable tool task (`HookApi.taskId`). The provider's call ID is
kept beside it only as a description: providers reuse call IDs, so a later task
with the same provider ID is evaluated and observed as a new call, and only a
rerun of the same task replays the recorded guidance and result correction.
Entries without a task identity are dropped when the document is read, so a call
that has no task-keyed entry is evaluated again on replay. Pending evidence
for one call is stored with `api.memo()`, including whether Policy corrected the
arguments and the redacted command capture from before that correction. Hook
writes go through the host's
Harness by call or task identity, and the resolved agent comes from the host's
conversation handle. Every state update recomputes and commits inside one
in-process tail. Observation updates write changed fields and array segments.
The completed-call window appends new entries and removes the oldest entry in
place when full. The document disables automatic checkpoints, so updates remain
deltas rather than new complete bases. It uses latest history and forks from the
current state. The `policy.guidance` document has the same semantics
(conversation scope, latest history, current fork, no
automatic checkpoints) and is read and written in the same serialized
transaction as `policy.state`.

Durable tools return model-visible `output`, program-visible `structuredOutput`,
and UI `details` separately. Each registration declares `structuredOutputSchema`.
Ordinary tools keep their `content`, `structuredContent`, and `outputSchema`
contract. Native hooks project `output` onto the policy authoring fact
`result.content`; stored rules need no path changes. Result guidance preserves
structured values and UI details.

Native input checks resolve parameter schemas from both model-offered tools and
`Agent.callable`, so tools-only and deferred nested calls receive the same
approved checks. The shell contract card also covers callable-only `bash`.
Policy telemetry measures the full call-to-result interval, not just execution.

Replay classes: `policy_rules` is `safe` because it only reads.
`policy_propose`, `policy_approve`, and `policy_control` declare `unsafe` replay,
so an interrupted execution produces an interrupted result instead of repeating
an external write. A `policy.state` document that cannot be normalized is
discarded field by field; the rule store is never repaired from the document.

The contribution registers the `policy` command and advertises `./operator-panel.ts`
as its `panel` descriptor bound to it. Without structured data the command answers
a bounded registry summary (mode, rule and pending counts, store health) for
`agent_command` and `/agent command`. With `data` it validates one request of the
finite union in `panel-protocol.ts` and answers `{ text, data }`. Requests that
change state require operator origin, including `reset-revision`, which persists
synced observation periods. Read-only requests do not require operator origin:

| Request | Effect |
|---|---|
| `load`, `refresh` | The registry snapshot (and fire summary, recent activity, and the bound conversation's scope for `load`); Map-backed values travel as entry arrays. |
| `inspect` (`state`, `explain`) | The same bounded inspection text as the native `policy_rules` views, against the bound conversation's observation state. |
| `approve`, `reject` | `registry.decide` with the proposal revision the operator read and a `panel` audit for the bound conversation; a changed revision refuses. |
| `lifecycle` (`disable`, `enable`, `retire`), `effect` | The same registry controls as the ordinary view, bound to the target identity the operator saw; a changed definition refuses. |
| `reset-revision`, `reset` | Persist the synced observation periods, return their revision, then start a new period only under that revision. |
| `data` (`args`: `list`, `show <name>`, `set <JSON>`, `set-file <JSON>`, `remove <name> <revision>`) | The owner's data command, prepared against the bound conversation's cwd (set-file paths resolve there). Reads answer with their text. A change answers first with its complete review and the exact approval arguments, and changes nothing; the view sends those arguments only after every line of the review was on screen and the operator chooses the effect-labelled final action (`Set policy data`, `Remove policy data`). Applying rechecks the binding revision, rereads the file, and requires the same artifact revision; a change in between refuses and changes nothing. Every change carries a `panel` audit. |

In the [attached terminal](../../docs/conventions/operator-panels.md#attached-panels),
the Policy view is the one ordinary Pi shows: Data lists the bindings and offers the same show, set, set-file and remove as
`/policy data`, through staged forms, and a set without `expectedRevision`
binds to the revision shown. Approval remains distinct from session enforcement
on both routes.

Semantic differences from the ordinary runtime:

- Observation periods are conversation-scoped rather than session-wide, so a
  fork, child, or sibling conversation observes its own calls and turns.
- `notice` mode has no terminal notification surface in a Durable agent. It
  records the same evaluation metadata without showing operator notices.
- Completion telemetry is written after the state commit, at most once. A
  crash between the two loses that record rather than duplicating it.
- The shell contract card is fixed at the first request of each conversation.
  Annotate/enforce mode with callable `bash` includes the initial snapshot in
  every request. Later rule or mode changes do not change that system section.

## Rule store and execution

The operator's stored catalog is one `RuleRecord` aggregate reduced from a
private, append-only `rules.jsonl` log. Bundled defaults supply initial data,
not continuing authority over stored rules. [compiler.ts](compiler.ts)
normalizes authoring syntax into the same execution steps. Command parsing is an
internal evidence source, not a second policy pipeline. There is no script
language, dynamic plugin loader, background service, or sibling protocol.

## Starter policies

[catalog.ts](catalog.ts) supplies the bundled starter catalog independently of
evidence extraction. A missing registry receives a fully written seed through
atomic, non-overwriting publication. An existing registry never receives an
automatic seed, including an intentionally empty file.

After initialization, every stored rule uses the same operator controls. Reloads
and package updates preserve edits, disablement, and retirement. Removing a rule
from the bundled catalog does not remove it from an existing catalog. Updated
starter definitions require an explicit import.

Slow-traverser defaults retain pre-call denials for find, recursive ls, unscoped
or unsummarised du, and uncapped find/recursive grep/recursive ls shapes. These
checks prevent selected costly command shapes before a result is needed; they do
not prove runtime bounds for every admitted command. Other command-form and
fast-tool output defaults supply guidance. Bash output truncation bounds delivered
text, not execution time or spill storage. Existing private stores retain approved
effects until exact replacement approval. Catalogue updates change no existing
private rule.

fd --max-results conflicts with --list-details, --exec and --exec-batch. Bound
selected input or traversal for those modes. A cap after sorting limits displayed
output, not upstream work. A cap before sorting changes the input and is not an
equivalent global sorted prefix. Several denying rules have separate labelled
diagnostics, not one combined correction. Explicit timeout arguments or background
jobs do not bypass retained denials. Policy adds no default Bash deadline.

Schema refusal needs known invalid arguments. Outcome guidance observes completed
work and never infers a retry's cause. Successful-result guidance does not protect
a call that stalls or fails. Required complete reads remain valid.

| Policy | Purpose and activation evidence |
| --- | --- |
| `routing.*`, `form.*` | Guide appropriate readers, direct command inputs, purpose-built commands, and explicit scope. The find, recursive ls and unscoped du form checks retain pre-call denials. |
| `bounds.*` | Deny the selected uncapped slow-traverser shapes. Guide fast-tool limits and caps after full-input stages. |
| `arguments.schema` | Refuse a final argument object that violates the available tool schema. This includes mutations from earlier hooks. Unavailable schemas remain unknown. |
| `recovery.repeated-errors` | Diagnose two consecutive completed execution errors less than 30 seconds apart, across tools. Each further qualifying error triggers guidance again. Success resets future streaks without erasing a triggered notice; policy denials and unexecuted calls do not count. |
| `recovery.pillars-application` | Guide after a successful draftless Pillars entry read; a successful draft resets the period. Projection requires an active `pillars` tool in the public catalog. The cross-extension seed contract is documented in [docs/conventions/policy-recovery.md](../../docs/conventions/policy-recovery.md). |
| `resources.output-volume` | Guide after 196,608 measured UTF-8 text bytes across at most sixteen executed results within a five-minute period/window, about four results at the 50 KB output limit of Pi's built-in read and bash tools. The measurement precedes this extension's guidance. |

Repeated-errors guidance is captured at completion and delivered before the next
real model request; multiple triggers before that request coalesce into one
notice. Pillars application guidance is a context-phase rule: it reevaluates
recorded observations at each projection, so a successful draft before the next
projection retracts it. The output-volume and pillars guides project at most
once per period. No guide forces another turn. These are conservative
intervention bounds, not
measured optimal thresholds or claims of cost savings. Observe mode applies no
effects. The operator can replace, retire, or disable any seeded rule. Command
defaults also declare an
explicit `steer-or-block` choice; the other defaults declare exact actions.

The output-volume notice reports measurement, not task necessity:

> Recent executed tool results contain substantial text. Volume does not establish unnecessary breadth. Preserve required complete reads. Limit optional reads to relevant fields, paths or excerpts. Skip rereads that add no evidence.

Rules outside the bundled catalogue keep their approved effects and notes as
stored. Catalogue defaults do not change these stored choices.

A schema specifies accepted fields, not which unknown key or identifier the
caller intended. Key/value correction therefore requires an explicitly approved
mapping and rule. No package default guesses spelling, invents identifiers, or
imports an environment's private conventions.

Structured result correction requires an approved facts program. Select the
intended tool and test its declared failure fields with ordinary conditions.
For example, this program recognizes only the hypothetical `sample_request`
tool's `details.ok:false` result:

```json
{
  "phase": "result",
  "selector": {"tools": ["sample_request"]},
  "when": {"op": "eq", "path": ["result", "details", "ok"], "value": false},
  "action": {"kind": "assert-error"},
  "onUnavailable": "skip"
}
```

No starter rule guesses an application's failure contract.

## Draft checks and authoring guidance

Use `policy_rules {"view":"authoring"}` for the on-demand
[authoring guide](AUTHORING.md). This is the canonical reference for authoring
forms, facts and phases, unknown evidence, scope, examples, and authority.
The guide is not injected into ordinary model context.

Use `policy_rules {"view":"check","draft":{...},"cases":[...]}` to check an
existing add/replace proposal shape without saving a proposal. Selectable drafts
also require an explicit simulated `effect`. Cases use copied current rules/data,
public tool schemas, fresh observation state, and an isolated clock. They drive
the production runtime without executing tools or changing live policy state.

Admission diagnostics are separate from case outcomes and expectation mismatches.
Each call step reports actual denial, input correction, result error, guidance,
and expectation mismatches from one runtime execution. Evaluation lists retain
matches and unavailable evidence, with a distinct non-matching-rule count and
telemetry coverage. Case state shows only the draft rule's observation period
and retained guidance; unrelated catalog state is not repeated. Genuinely large
case output still reports the aggregate byte boundary and omitted cases.
Checks neither infer intent nor grant approval. The actual inspection invocation
retains ordinary telemetry. Read the guide for complete bounded requests,
completion/context sequence examples, and the limits of synthetic evidence.

## Authoring a correction

These examples use a hypothetical `chat_history` tool with a string `room`
argument. Use actual configured tool names and their schemas in live rules.

1. Inspect the available capabilities and exact session scope:

   ```json
   {"view":"capabilities"}
   ```

   Pass this to `policy_rules`. The default view lists rules, pending proposals,
   registry health, and current provider/model/cwd scope values.

2. Add an operator-owned lookup table through the operator command:

   ```text
   /policy data set {"expectedRevision":null,"data":{"name":"rooms","kind":"table","rows":[{"key":"lobby","value":"room-17"}]}}
   ```

   The command supplies omitted source and capture-time metadata, then presents
   the complete normalized artifact for approval. A table without `maxAgeMs` is
   revision-controlled and does not require periodic renewal. Context-authorized
   chat uses `policy_control` for the same binding changes.

3. Submit an inert rule through `policy_propose`:

   ```json
   {
     "operation": "add",
     "id": "local.room-id",
     "reason": "Use the approved room identifier before execution.",
     "purpose": "Resolve an approved room identity before the call executes.",
     "authority": "exact",
     "note": "Resolve room names through the approved table.",
     "language": "facts/v1",
     "program": {
       "phase": "input",
       "selector": {"tools": ["chat_history"]},
       "data": ["rooms"],
       "when": {
         "op": "lookup",
         "path": ["input", "room"],
         "table": "rooms",
         "value": "unique"
       },
       "action": {"kind": "substitute", "path": ["room"], "table": "rooms"},
       "onUnavailable": "skip"
     }
   }
   ```

4. Review the complete proposal and approve it in ordinary chat. The agent
   resolves the pending proposal and exact revision, then calls `policy_approve`
   with `effect:"exact"`. The command remains available:

   ```text
   /policy approve <proposal-id> exact <proposal-revision>
   ```

   Approval does not override the session mode. The correction applies only in
   `enforce`; the other modes expose the candidate without applying it.

## Rule model

A record contains its id, source, authoring matcher, and definition. The
definition contains purpose, declared authority, revision, lifecycle state,
action effect, note, and optional scope. Purpose is a positive outcome, bounded
to 400 characters. Availability and stale-override status are derived. One
complete operator override slot controls disablement and permitted effect choice.
Optional `applicability` uses the same bounded condition grammar. Only true
applicability permits evaluation or state observation. False and unknown
applicability never grant fallback denial authority. Reader replacements require
an active `read` tool, so unavailable alternatives do not prohibit shell fallback.

Matchers use installed predicates, compact command shapes, or `facts/v1`
programs. A predicate is a built-in test for a command pattern. An ordinary rule
can reference an installed predicate without copying its implementation; its
rule id need not equal the predicate key. A reference never supplies executable
code, imports a module, or grants rule-initiated I/O. A predicate reference reuses
only the evidence test, not another rule's purpose, applicability, or authority.

Origin metadata records an initial package seed, an approved proposal, or an
explicit import. Origin grants no control, capacity, or execution-order priority.
All additions and replacements after initialization require operator approval.
An effect override never authorizes correction.

Stored definitions do not pin implementation binaries. An engine update still
updates its installed primitives. Unsupported predicates or obsolete formats do
not invoke compatibility readers or fallback implementations.

Definition effect families describe actual behavior:

- `block`: denial;
- `steer`: guidance;
- `correct`: input or result correction;
- `observe`: metadata observation.

Authority is independent of authoring syntax:

- `exact` binds the declared action and complete proposal revision. An effect
  override never changes its action.
- `steer-or-block` permits the operator's guidance/denial choice only where the
  action and phase support that choice. Selected `steer` never denies, including
  when evidence is unavailable. It never grants correction authority.

Both compact shapes and eligible facts programs support selectable authority.
Result/completion/context guidance and corrections require exact authority. Every stored
rule supports complete replacement proposals, regardless of origin. Engine
invariants, including bounded grammar, approval checks, and all-or-nothing
corrections, remain mandatory code rather than optional catalog entries.

### Facts programs

The closed grammar is defined by [program.ts](program.ts). The provider-facing
proposal schema describes one condition level and identifies child objects as
conditions of that same grammar. It contains no recursive schema references.
This finite description applies to applicability, `when`, `state.observe`, and
`state.resetWhen`; it does not limit valid nesting or grant admission. Before a
proposal reaches storage, the local recursive validator checks every condition,
the shared node/depth limits, field types, declared data, and action authority.
Both descriptions use the same condition and program shape builders. The declared
proposal schema is a flat object with all authoring fields and only `operation`,
`id`, and `reason` required. It states combination rules in its description instead
of repeating operation-by-form union branches. Execution validates the complete
proposal against those closed branches before candidate admission or storage;
refusals identify the field or authoring rule. Nested condition descriptions refer
to `policy_rules view=authoring`, with the full grammar stated once on `applicability`.
Provider adapters that project object properties retain the complete vocabulary.
Policy does not request strict constrained sampling for this grammar. Stored
rules, draft checks, and their validation contracts do not change.

A program declares:

| Field | Contract |
| --- | --- |
| `phase` | `input`, `result`, `completion`, or `context` |
| `selector` | Optional exact physical tools, logical operations, and a declared argument codec |
| `when` | A bounded three-valued condition |
| `action` | One typed action with complete parameters |
| `onUnavailable` | `skip`, or `deny` for an input rule |
| `inputView` | Optional `original` or `effective` for input denials or matched-success guidance |
| `data` | Approved named data dependencies |
| `state` | Optional observation condition, reset condition, aggregates, and guidance limits |

The [authoring guide](AUTHORING.md#facts-and-phase-limits) owns condition syntax,
value requirements, safe fact paths, and unknown-evidence semantics.
`result.tool` identifies the actual physical tool independently of arbitrary
result details. Corrections use paths relative to their argument object, rather
than condition paths prefixed with `input`.

With a codec, `input` and `original` contain decoded inner arguments. `outer`
and `originalOuter` retain the corresponding raw argument objects, including
server and operation fields. Without a codec, these roots expose the same
objects as `input` and `original`. Each correction stage reads one fixed outer
snapshot. Later stages see earlier logical-target corrections; original roots
retain the input before those corrections. Missing or malformed inner arguments
remain unknown without hiding available outer fields.

Qualify gateway conditions with an exact physical tool selector, operation selector,
and an outer-server condition. Put server qualification in `applicability` when
missing server evidence must leave the rule inactive even with
`onUnavailable:"deny"`. For a hypothetical gateway with a `server` field, use
`{"op":"eq","path":["outer","server"],"value":"alpha"}`. Policy does not discover
private gateway metadata or supply vendor-specific selectors. Codecs supply
read-only inner facts, not inner correction authority. A codec permits only
outer `logical-target` substitution, not decoded key or value corrections.

Public tool availability is available through
`context.tools.<tool-name>.active` and `.configured`, with
`context.catalogAvailable` and `context.turn`. These facts use Pi's public tool
catalog, not a sibling extension's output. An unavailable catalog is not an empty
catalog presented as proof of absence.

A context rule has no current tool. Its selector qualifies completed observations
for its state, not the later context projection. A context selector therefore
requires observation state. Session scope still applies at projection time.

### Actions

| Action | Phase | Behavior |
| --- | --- | --- |
| `deny` | input | Refuse execution in enforce mode |
| `require-approval` | input | Require one contextual approval of the complete final action in enforce mode |
| `rename-key` | input | Move a value between approved keys without changing the value |
| `substitute` | input | Replace a value through a unique approved table lookup |
| `assert-error` | result | Assert `isError:true` when the approved condition matches |
| `guide` | input, result, completion, or context | Supply bounded policy guidance; an input condition admits guidance after a successful result; completion guidance retains a notice for the next model input |
| `observe` | completion | Add an approved metadata label to the common record |

The engine does not independently establish a domain's meaning of failure. The
rule's approved conditions and lookup tables supply that meaning. Error
assertion never clears an existing error. Heuristic text matches remain
inferences rather than an invented execution status.

There is no arbitrary JSON patch, physical tool rename, redispatch, rule-authored
code, tool invocation, network request, or filesystem-write action.

## Execution contract

Input processing preserves the requested arguments, the validated input received
by policy, and the candidate committed by policy as distinct views. If Policy
cannot copy the input within its bounds, its input and schema facts are unknown,
not facts about `{}`. Rules independent of those facts still evaluate. Other
applicable rules follow their unavailable decision; Policy does not correct an
unavailable candidate or retain its payload.

1. Capture the call's approved rules, data, and public tool metadata.
2. Evaluate original-input prohibitions.
3. Plan logical-target substitutions, key renames, then value substitutions.
4. Validate the complete candidate against the registered tool schema.
5. Evaluate effective-input prohibitions through the same plan before one
   synchronous input commit.

Command rules compile to ordinary original/final denial steps or result guidance.
Every captured eligible final-input prohibition participates in candidate
validation, including rules whose evidence was false on the original input. The runtime contains no
second command-specific gate.

Each correction stage reads one fixed snapshot. Later stages see earlier
corrections. Rule ids provide stable order within a stage; conflicting writes
invalidate the plan rather than depend on extension load order. An invalid or
conflicting plan does not partially modify the original arguments.

### Evaluation freshness

Every hook invocation reads the authoritative rule file as complete bytes and
compares those bytes with the previous read. Unchanged bytes reuse the parsed
reduction. Changed bytes, including an edit that keeps the file size and
timestamps, produce a new reduction. Matcher availability and derived override
state are refreshed on every read. A changed generation compiles its rules once;
calls already in flight keep the generation they captured until they finish.

Runtime evaluation receives one prepared generation: compiled rules grouped by
phase, validated named data, and a read-only record view. Public inspection
continues to receive isolated copies. At each tool boundary Policy copies the
input once and prepares the registered tool schema once. It checks that schema
per owned candidate. Within one evaluation frame Policy reuses decoded
arguments, base facts, applicability evidence, schema truth, and named-data
contents. A committed correction creates a new candidate and recomputes the
facts that depend on it. Approved program structure is validated at proposal,
import, and store admission rather than again for every call. The bounded
compiled-schema cache remains.

Result corrections precede stateless annotations. Completed-call counters and
records update once at `tool_execution_end`, after the result chain. Calls that
skip `tool_result` still reach this observation path. Partial progress does not
count as a completed outcome. A native call denied by Policy before execution
updates completion facts without evaluating result rules on a synthetic error.
Completion metadata observes the prior counters;
completion guidance evaluates after that call updates its counters. Guidance
uses the final execution error flag, including approved result reclassification,
not guesses from error-like text.

The record distinguishes successful execution, execution error, confirmed own
policy denial, and unexecuted outcomes whose exact preflight cause is unknown.
`abortRequested` reports the signal separately; it does not prove the cause of an
error. The rule decision is separate from the terminal outcome because Pi can
substitute an abort response after a denial.

`outcome.outputBytes` counts UTF-8 bytes in final execution text content, not
image payloads. `outcome.preGuidanceBytes` measures text at this policy's result
hook before its own guidance. A missing result hook leaves that value unavailable.
Earlier and later extension changes remain separate observation boundaries.

Pi owns parallel tool execution. Sibling preflight is sequential, but execution
and completion order can differ. State follows completion order, not an invented
sequence of retries. Policy never serializes tool execution to simplify counters.

### Host boundaries

- Policy governs model tool calls, not operator `!` or `!!` commands. It registers
  no `user_bash` handler. Pi owns that separate route and aborts it if an installed
  handler throws or returns an invalid defined result; `undefined` continues
  propagation. That host behavior does not extend policy rules to operator commands.
- Pi validates the outer tool schema before `tool_call`. Policy cannot repair a
  call rejected before this hook. Tool-owned argument preparation is a different
  public contract; policy does not replace tool registrations to acquire it.
- Pi does not validate arguments again after hook mutation. Policy validates its
  complete correction candidate without coercion, defaults, or property removal.
- Policy owns its internal sequence, not globally final transcript semantics.
  Later unrelated extensions can change results, and `message_end` permits a
  later same-role message replacement. Records describe final execution output.
- Extensions execute with host permissions. Policy is a workflow control, not an
  operating-system sandbox or protection against a hostile installed extension.

## Model guidance

### Shell guidance before command selection

In annotate/enforce mode, `before_agent_start` supplies a shell-contract snapshot
as a hidden custom message if Pi's current context projection contains no card.
Bash must be active, the public tool catalog must be available, and rule authority
must be healthy. A `tool_call` trigger occurs after the model selects its command,
so it cannot teach that first selection without another call.

[shell-card.ts](shell-card.ts) derives every command note and suggested form
from the current stored definitions, not a hardcoded copy of bundled defaults.
It selects active, available, in-scope command predicates and command-shape
rules with known true applicability. Identical notes appear once. Whole notes
and coverage counts share a 4096-byte UTF-8 bound. Disabled and retired rules
contribute nothing. Arbitrary facts programs are not translated into prose;
`policy_rules` remains the complete current-definition surface.

The `rg` and `git grep` search predicates consume recognized option values before
identifying the pattern and path operands. Unsupported forms and ambiguous Git
revisions before `--` do not establish a scope or a match. The `-m` option
limits matches per file, not traversal or the total output across files.

The message supplies preparation guidance, not a denial response or permission
to execute. It does not evaluate a candidate command, change rule state, force
a turn, or replace other instructions. Observe/notice mode and degraded
authority produce no model message. A retained card stays in its original
position across reload and resume. If a context edit or compaction removes the
card from the projection, the next eligible request can add a new one. Later
rule changes still control execution; a retained card remains a labeled snapshot,
not live rule authority. Injection does not establish provider receipt or compliance.

### Persistent guidance placement

Context-phase guidance is a persistent record, not a trailing message rebuilt
on each request. A record freezes its text, timestamp and the observation pins
behind it, and names one anchor: the stable identity of a conversation
contribution (its entry id and contribution index) with the SHA-256 digest of
its message as a content check. Every later request locates that contribution
in the request and inserts the record immediately after its message, before
later conversation messages, wherever compaction or edits moved it. Policy does
not insert guidance inside a tool batch. If no eligible source is present,
Policy adds no record and consumes no allowance.

A request-only message has no source; system messages and system patches keep
their original relative order. Equal-content contributions and request messages
match in occurrence order only when their counts agree. Record identity derives
from the context epoch, anchor, rule pins and text, so a retry at the same
boundary adds no duplicate. When a later trigger repeats the same text from the
same rule revisions, the request quotes its opening instead of the full guidance.
This happens only when the quote is shorter and identifies one earlier full
notice in the active projection. The trigger keeps its own anchor. If compaction
removes the full notice, the first surviving occurrence shows the full text.

Ordinary sessions register `context_with_system`. New records use the latest
eligible Pi conversation contribution, not an extension's custom message.
Eligible sources include user and assistant messages, the result that closes a
tool batch, branch and compaction summaries, and shell output that Pi shows to
the model. Policy persists each new record as a non-context `policy_guidance`
custom entry through `pi.appendEntry`. Retirement uses a `policy_guidance_retirement` custom entry whose `ids` name the
retired records. Restoration folds both entry types in chronological order on
the active branch before checking surviving sources in the selected projection.
Restoring an earlier source digest never revives a retired record. An unchanged
ledger writes no retirement entry. Retirement persists before replacement
guidance is admitted or its allowance consumed. Failed retirement writes retain
the pending IDs, pause new guidance and report `persistence-failed`; subsequent
requests retry persistence without reviving those records.
Native conversations store records in the `policy.guidance` document. A new
record is persisted first; only then does the rule's once/cooldown allowance
and any retained notice get consumed. In an ordinary session a failed write adds
no message, consumes no allowance, and health reports `persistence-failed`. In a
native conversation a failed commit aborts the operation and health reports no
such status.

A context epoch identifies the selected context boundary, not each append. For
ordinary sessions it is the session identity plus the newest compaction,
branch-summary or context-edit entry in chronological order on the active
branch; for native conversations it is the conversation plus the head of the
context view and the newest entry whose edits reach an active entry. The ledger
restores only from the active branch and remembers the epoch it last validated
against, separately from the epoch in which each record was created. After a
boundary, records whose source contribution still exists with the same content
keep their place; records whose source contribution was removed or replaced
retire. A record is never moved to a new tail and never adopts a replacement
contribution. If a source disappears or changes inside the validated epoch, or
if its request position is ambiguous or inside a tool batch, Policy stops adding
context guidance, keeps projecting what it can place, and reports `anchor-mismatch`.

The ledger holds at most 128 records and 256 KiB of serialized records per
active epoch. Policy never evicts a record whose anchor is active. At capacity
it keeps projecting existing records, refuses new context-guidance records
without consuming their allowance, reports `capacity` in `policy_rules` with
`view:"health"` (`guidance.status`, record count, retained bytes, limits),
and sends one operator notice per epoch. Restoration applies the same bounds
after source validation. An oversized surviving ledger is a projection fault:
Policy retains every record, reports `capacity`, and projects no guidance until
the ledger fits. It never silently truncates active records to hide excess
state. Enforcement, result handling and telemetry continue. Changing a rule or
mode affects only new guidance; records already sent stay in place, including
after a switch to observe mode.
Compaction and branch changes do not replay consumed observations as new
notices. Result guidance retained in a tool result is unchanged.

### Matched-rule and recovery guidance

Matched-rule and recovery guidance share a 2048-byte UTF-8 bound, including the `[policy]`
prefix. Text is deduplicated and terminal-safe. Only guidance actually selected
for projection consumes its once/cooldown allowance. Current command rules guide
at most once per observation period and only after a successful result.

Result guidance appends text while preserving the `structuredContent` visible to
this hook, including data on error results. It never restores data removed or
replaced by an earlier handler. Direct calls retain their result annotation.
For nested calls identified by Pi's public `parentToolCallId`, policy also sends
the same selected text as a hidden custom message with `triggerTurn:false`.
Pi appends it after the current turn's tool results, so guidance reaches the
next normal model request even when a codemode script discards the nested result
or extracts only its data. This delivery reuses the same selection and
once/cooldown allowance; it neither forces another turn nor adds a policy queue.

Completion-triggered guidance enters the next actual model request as a persistent record. Pi's
`tool_result` hook precedes final error classification, and `tool_execution_end`
has no result-patch return. Policy therefore retains the triggered notice rather
than attaching premature guidance to a result. Success or window expiry does not
erase that notice. It does not queue a steering message or create another model
turn. A projection attempt does not establish provider delivery, understanding,
or compliance.

Retained notices occupy at most one slot per active rule, within the existing
rule and text bounds. Projection removes only selected notices; the shared text
bound leaves other notices for a later context. Revision, disablement, explicit
reset, session lifecycle reset, or loss of scope invalidates retained notices.
Observe/notice mode and degraded authority discard retained model guidance.
Annotate/enforce mode projects it in TUI, RPC, JSON, and print sessions.
`policy_rules` with `view:"state"` exposes retained notice identities.

The recovery diagnostic asks the agent to inspect the actual failed assumption
or tool contract, verify a recovery, and assess whether it warrants a repeatable,
narrowly scoped policy candidate. The agent need not inspect state to receive
this diagnostic. A candidate is inert; activation still requires explicit operator
approval. Reload picks up engine and tool-guideline changes, but an existing
stored recovery rule requires an exact import or approved replacement.

## Bounded observation state

Each rule owns an observation period with an explicit start time, reset reason,
revision, and generation. Ordinary Pi sessions hold these periods in memory;
[Durable conversations](#durable-agents) commit them to `policy.state`. A rule
can declare:

- an `observe` condition and optional `resetWhen` condition;
- an optional numeric `totalPath`;
- an optional input `keyPath` for independent aggregates;
- a window with `maxEvents` and `maxAgeMs`;
- `once:"period"` or `once:"turn"`;
- a cooldown and optional natural expiry.

Windows mean the last declared number of matching completions intersected with
the age bound. They do not claim an exhaustive time-window tally after the event
limit. Missing metrics and unavailable historical turn totals remain unknown,
not zero. Inspection renders unavailable values explicitly.

With `keyPath`, a tool-call phase uses the period, turn, and window aggregates
for the selected input value. For example, `"keyPath":["input","target","id"]`
uses `target.id` from the phase's input facts, including decoded arguments when
a codec applies. Without `keyPath`, the aggregates are rule-wide. The count
reflects matching completions, not in-flight admissions. Use an effective-input
check when a correction changes the key and the check must use the target that
executes. Context-phase programs have no current input and cannot declare a key.

A key is an exact nonempty string of at most 256 UTF-8 bytes. A new valid key
starts at zero while capacity remains. Missing, invalid, or new over-capacity
keys have unavailable state and do not enter observation. The rule's ordinary
`onUnavailable` behaviour applies when its condition needs that state. A rule
retains up to 32 keys, and a session retains up to 128 across all rules. Capacity
never evicts a retained key. `resetWhen` clears only the selected key. A rule
reset, expiry, removal, or revision change clears all its keys. Window expiry
removes samples, not keys with retained period counters. Set `expiresAfterMs`
when a rule needs to release its keys periodically. Guidance allowances and
period identity remain rule-wide.

Inspection does not list keys or combine their aggregates. Durable state retains
only key digests for counter lookup; policy telemetry does not record the keys
or digests from this feature. Older releases reject the new rule syntax even in
a pending proposal. Do not write a keyed rule to a shared `PI_POLICY_DIR` until
all processes that read it support `keyPath`; use a separate directory to test it
while older readers remain. Existing unkeyed rules and observation documents
require no changes.

Observation windows, cooldowns and natural expiry use process elapsed time anchored
to a wall timestamp. Calendar record times and approved data freshness retain their
wall-clock semantics. A restored conversation estimates downtime from persisted
wall timestamps. Samples with negative or expired age do not enter a time window.
A future period start creates a `clock-regression` period; a future cooldown stamp
does not extend a cooldown. Previously consumed once allowances remain consumed
unless the period itself resets.

The stored format does not establish exact elapsed time across process loss and an
unobserved wall-clock change. Read-only views do not change observation state. The
next state transaction persists temporal reconciliation. No performance-clock
reading is stored, and the clock owns no timer or cancellation behaviour.

In ordinary sessions, load, reload, new session, resume, fork, and tree navigation
reset observations. Disable, replacement, and explicit reset invalidate the
affected rule's prior pins. Old completions cannot restore explicitly reset state.
Compaction and ordinary continuation preserve observations; compaction also
keeps guidance records whose anchor message survives.

Natural expiry and outcome-based reset are completion-time boundaries, not
changes of authority. A long call can enter the new completion period. Preview
projects expiry without changing live state. Expiry uses events rather than
background timers.

An operator-authored program can use different limits. This example does not
count a policy denial as an executed-tool failure:

```json
{
  "phase": "context",
  "when": {"op":"gte","path":["state","windowCount"],"value":2},
  "state": {
    "observe": {"op":"eq","path":["outcome","kind"],"value":"execution-error"},
    "resetWhen": {"op":"eq","path":["outcome","kind"],"value":"success"},
    "window": {"maxEvents":64,"maxAgeMs":30000},
    "once": "turn",
    "cooldownMs": 30000
  },
  "action": {"kind":"guide","text":"Check the failed assumption before another tool attempt."},
  "onUnavailable": "skip"
}
```

Ordinary sessions have no checkpoint persistence, ancestry replay, cross-session
counter store, or persistent admission quota. Retained telemetry does not silently
restore behavioral state. The Durable contribution instead reads and commits its
conversation-scoped state document; it does not restore state from telemetry.

## Named data and schema validation

Named data is operator-owned control state in the existing rule log, not a new
configuration-file loader. Rules refer to approved names, never arbitrary paths,
skill prose, credential files, or private sibling caches.

A binding contains a table, source, revision, and capture time.
`maxAgeMs` is optional. Snapshots expose `ready`, `missing`, `stale`, or `invalid`
status. Lookup reports missing, unique, ambiguous, or unavailable. Repeated equal
destinations are still unique; conflicting destinations never select the first
row.

Tables accept optional `collation:"exact"` or
`collation:"ascii-case-insensitive"`. Exact comparison is the default. The
insensitive mode folds only ASCII letters in string keys and lookup queries.
Stored rows remain unchanged. Values, scalar types, and non-ASCII characters
remain exact. All matching rows contribute to the result, including when one
key has the query's exact case. Conflicting destinations therefore remain
ambiguous; no exact-case row takes priority.

`/policy data set` fills omitted source with `operator` and capture time with its
operator audit timestamp. Explicit values are never replaced. Revisions describe
the complete normalized data contract. Replacement/removal checks the prior
revision.

A declined or unavailable dialog returns the complete exact-approval command.
The operator can repeat its normalized `{data,expectedRevision,approveRevision}`
artifact without a UI. The token binds all fields and the expected prior
revision. A changed artifact needs a new token. The complete approval command
must fit its output bound; it is never silently truncated. Terminal-control
characters are encoded as JSON Unicode escapes before measurement and display.
Reusing the displayed command preserves the original data and approval revision.

### Complete data files

Use `/policy data set-file {"path":"table.json"}` for a complete local table. Relative paths resolve against the command's working directory. The file
contains only `data` and `expectedRevision`, with explicit `data.source` and
`data.capturedAt` metadata. `data.revision` is optional: policy computes a
content revision and rejects a supplied revision that differs.

```json
{
  "expectedRevision": null,
  "data": {
    "name": "rooms",
    "kind": "table",
    "collation": "ascii-case-insensitive",
    "source": "operator-table",
    "capturedAt": 1789387200000,
    "rows": [{"key": "Lobby", "value": "room-17"}]
  }
}
```

The command captures a bounded regular file without following a final symlink.
It rejects URLs, invalid UTF-8, malformed JSON, and changing or oversized files.
It never executes source content, watches a file, or uses the file as live table
storage. The complete normalized data enters one approved log event.

The TUI shows every normalized field and each table row in a complete paged
review. Approval requires the final page. Without that reviewer, the response
identifies the source artifact and its exact approval command, not a claim of
complete review. Review the complete source file, then repeat the command with
`approveRevision`. The repeated command rereads and validates the file; a changed
normalized artifact requires a new approval. The approval binds the full data
and expected prior revision. No pending artifact store exists.

Source files are bounded to 512 KiB, serialized normalized data to 256 KiB, and
complete review text to 1 MiB. Tables retain the independent row and structural
bounds in [data.ts](data.ts). Data events permit 512 KiB including audit fields
and newline; ordinary rule events retain their smaller bound. The whole registry
remains bounded to 4 MiB. Capacity is checked before review and again inside the
append transaction. There are no chunks, external blobs, compression, or
automatic compaction. Calls already admitted retain their captured data revision;
the next call receives the replacement.

Direct-tool schemas come from `pi.getAllTools().parameters`. Policy copies and
compiles one schema at a tool boundary, then checks each owned candidate with
that validator. `@earendil-works/pi-schema` `compile().check()` performs the
check. Policy does not convert values, insert defaults, or remove properties.
Missing schemas, unsafe copies, and thrown validation errors produce unavailable
validation. The compiled schema cache is bounded. A policy generation validates
and copies each approved data binding once; each phase computes only age and
expiry status from that copy. Internal data, recursive
conditions, closed control variants, and registered tool parameters use
pi-schema builders and typed plain JSON Schema. Objects are closed unless
explicitly open. Record schemas retain their key patterns and property-count
bounds. Literal values use `const`; enumerated values use `enum` or unions of
`const` schemas. The CLI subcommand also declares its string type for structural
consumers. String limits count Unicode code points. Combining marks count
separately; an astral character counts once. Policy error prefixes and field
diagnostics remain; schema error details use pi-schema messages and JSON Pointer
paths.

Registered tool schemas follow the host's JSON Schema contract.
Host argument validation performs Pi's standard coercion, including
wrapping a scalar CLI subcommand in an array. Policy's own admission and final
candidate checks do not coerce. Policy does not provide
arbitrary schema imports, dialect selection, strict schema-document admission,
`matches-schema`, or `schemaData`. Unsupported rule and data shapes are rejected
by authoring and replay validation, without migration or normalization. Existing
private logs are not rewritten; rejected entries appear in registry health.

A codec decodes a JSON-string envelope for conditions only. Its `schema.valid`
fact is unavailable because the outer schema does not describe inner arguments.
Decoded key and value correction rules are rejected. Direct outer-field
corrections and outer `logical-target` substitutions remain supported, with a
complete final check against the registered outer tool schema.

## Tools and operator controls

### `policy_propose`

- Additions require `operation:"add"`, `id`, `reason`, `purpose`, `authority`,
  and `note`.
- Compact shapes use `match`, with optional `suggestion` and `scope`.
- Facts programs use `language:"facts/v1"` and `program` instead of `match`.
- Installed predicate references use `predicate:"routing.cat-read"` instead of
  either form. The key must resolve to a predicate in this extension.
- `operation:"replace"` also requires the current definition's
  `expectedRevision` and a complete candidate.
- `retire` and `disable` retain only `id` and `reason`.

All proposals remain inert. Exact approval binds the complete proposal, including
purpose, authority, conditions, scope, state, data bindings, and action parameters.
Selectable replacement binds both the proposal revision and chosen effect.
An agent's proposal or recommendation grants no activation authority.
Unapproved `agent-tool` decisions and control events remain inert. Authorized
approval uses a distinct `approval-tool` audit with the agent's explanation of
the operator decision. Retirement does not free an id.

For example, this ordinary proposal references a reader predicate and explicitly
requires the alternative reader:

```json
{
  "operation": "add",
  "id": "local.file-reader",
  "purpose": "Use the available file reader for plain file contents.",
  "authority": "steer-or-block",
  "reason": "Apply the declared reader preference.",
  "note": "Use the read tool for file contents.",
  "predicate": "routing.cat-read",
  "applicability": {
    "op": "eq",
    "path": ["context", "tools", "read", "active"],
    "value": true
  }
}
```

### `policy_approve`

After the agent presents a complete pending proposal, ordinary contextual approval
such as "yes, make that a blocking rule" is sufficient when the target and effect
are clear. The agent calls `policy_approve` with `proposalId`, `proposalRevision`,
`effect`, and `authorization`. You do not need to type an ID, slash command, rigid
phrase, or second confirmation. Existing commands and the panel remain available.

The agent resolves the decision from the conversation, including faithfully
carried operator authority with its scope and restrictions. A recommendation,
self-generated inference, quoted third-party statement, or pending proposal is
not operator approval. Material ambiguity requires context resolution or a narrow
question, not a guessed target or effect. `authorization` is a bounded explanation
of that judgment, not independent proof. Neither the extension nor its tests
claim to verify natural-language intent.

For `steer-or-block` add/replace proposals, `effect` must be `steer` or `block`.
For exact add/replace actions and retire/disable proposals, use `exact`. Every tool
approval binds the complete current proposal revision, and replacement also
checks the target definition revision. Checks and append share the existing
registry transaction. A stale result requires inspection and a fresh assessment
of the approval's scope, not silent approval of a changed artifact.

The result reads back the rule's current state, effect, revision, matcher
availability, scope status, and session mode. Approval never changes mode;
denial and correction require `enforce`, an active available rule, and matching
scope and conditions. Replacement preserves existing overrides, including
disablement. Concurrent authorized changes can affect the readback. The tool
cannot reject proposals, change data, import rules, reset state, or directly
change rule controls. Its audit surface is `approval-tool`, not a forged command
or panel action; unrelated writes through that surface are refused.

### `policy_control`

Ordinary chat covers rejection and the remaining operator controls. For example,
"reject that proposal", "disable that rule", or "reset its observation period"
requires no command or copied revision when the conversation identifies the
operation and target. The agent resolves the target, reads the relevant artifact,
and supplies the exact revision plus a bounded `authorization` explanation.
This explanation records agent judgment; it is not independent proof of intent.
A recommendation, quoted text, or inspection result does not authorize a change.
Unresolved target, effect, or authority requires a narrow question. A stale refusal
requires fresh inspection and reassessment, not automatic substitution.

Execution validates closed operation-specific arguments. The provider-facing
schema exposes one bounded flat object so adapters retain every field; required
combinations and prohibited extra fields are checked again before any operation.
Field refusals name unexpected fields, missing required fields, and fields with
invalid values for the selected operation. For alternative argument sets, the
refusal reports the nearest set or equally close alternatives. These diagnostics
do not relax the exact revision and operator authorization required for mutations:

| Operation | Arguments beyond `operation` | Revision source |
| --- | --- | --- |
| `actions` | None | Bounded action identities for this session/conversation |
| `action-inspect` | `actionId` | Complete exact action and its `revision` |
| `action-approve`, `action-reject` | `actionId`, `revision`, `authorization` | `action-inspect`; one unchanged retry or explicit rejection |
| `inspect` | `id` | Complete stored rule and full-state `revision`; pending artifact only when no stored rule exists |
| `reject` | `proposalId`, `revision`, `authorization` | `proposalRevision` from `policy_rules` pending lookup |
| `disable`, `enable`, `retire` | `id`, `reason`, `revision`, `authorization` | `inspect` |
| `effect` | `id`, `effect`, `reason`, `revision`, `authorization` | `inspect`; effect is `steer` or `block` only for selectable actions |
| `import-preview` | `selection` | Complete source/target plan and `revision`; selection is a rule ID or `--all` |
| `import` | `selection`, `revision`, `authorization` | `import-preview` |
| `data-preview` | `artifact` or `path` | Normalized complete artifact and `revision` |
| `data-set` | `artifact`, `revision`, `authorization` | `data-preview`; artifact contains explicit `data` and `expectedRevision` |
| `data-set-file` | `path`, `revision`, `authorization` | `data-preview`; execution rereads the source |
| `data-remove` | `name`, `revision`, `authorization` | Binding revision from `policy_rules` data view |
| `reset-preview` | `id` | Reset `revision`; target is one rule ID or `--all` |
| `reset` | `id`, `reason`, `revision`, `authorization` | `reset-preview` |
| `mode` | None | Reports startup-selected mode; no live mode setter |
| `telemetry` | `from` and `to`, or `since` and `until`; optional `cursor` | One page from the bounded reader of the command; see [Date-bounded telemetry](#date-bounded-telemetry) |

Every operation returns its value as `details` and as structured content for
scripts: `structuredContent` under an open object `outputSchema` in ordinary Pi,
and `structuredOutput` in Durable agents. Model text is that value as JSON,
except for `telemetry`, whose model text is the readable report and whose
structured value is the complete bounded page. Scripts read the page fields
directly and never parse the report.

Preparation operations never authorize a mutation. Proposal submission and
approval remain `policy_propose` and `policy_approve`. `policy_rules` retains
complete pending proposal lookup, including replacement, retirement, and disable
proposals for existing rules. `inspect` returns one complete stored artifact,
not an unbounded combined listing; its output uses the escaped event bound.
For large file data, `data-preview` returns `complete:false`, the source path,
and normalized revision instead of clipped data. The agent must read the complete
named file before approval. Inline data requires explicit `source` and `capturedAt`
so inspection and execution normalize identically.

Persistent rule and data mutations use the same registry lock and event log as
commands. Reset changes only session-local runtime state and writes no registry
event. The distinct
`control-tool` audit records authorization and the exact target revision. Both
write admission and replay enforce that revision. Rule controls bind the complete
record, including override state. Rejection binds the original proposal ID and
revision. Imports bind source and current target identities. Data changes bind
the complete normalized artifact and prior binding revision. Reset tokens bind
this runtime instance, the exact selector, and current observation periods;
reload or a prior reset invalidates them. Reset does not change another session.
Control readback reports state and session mode without claiming enforcement.
No operation changes mode or executes an arbitrary command.

### `policy_rules`

Views are `rules` (default), `catalog`, `capabilities`, `state`, `health`, `data`,
`explain`, `preview`, `authoring`, and `check`. The authoring view returns the
[authoring guide](AUTHORING.md); check validates a draft and runs bounded isolated
examples through the production runtime. The catalog view shows bundled starter definitions;
it does not make them active or replace the stored catalog. Active command-shape
rules retain their complete matcher in rule inspection and `/policy show`,
including CLI selection, flag clauses, and unavailable behavior.
Optional `id` narrows supported views. The rules view accepts a rule ID or pending
proposal ID, including a new rule that has no active record yet. It returns the
complete pending candidate and proposal revision without an all-rules listing.
An unmatched exact lookup reports store health instead of absence when authority
is degraded or an incomplete final line limits the snapshot. Healthy absence
retains its concise response. The command and control inspections use the same
health boundary.
`policy_propose` also includes the revision in model-visible text, so nested
callers do not depend on renderer-only details. Explain accepts a rule id,
or `call:<call-id>` for bounded current-session recorded decisions, including
unmatched calls. Call explanations expose selected metadata, not arbitrary stored
payloads. Evaluation metadata includes phase and input view, so original and
final checks retain distinct evidence even when they share a rule id. Unavailable
command evidence also carries bounded reason codes without raw command text.
Preview omits false evaluations. Recorded call explanations retain bounded
metadata for matched, denying, and unavailable evaluations. False original and
effective checks remain only when their rule matched or changed the call;
coverage counts the other false evaluations without retaining their inventory.
Missing records may lie outside the read bound or await persistence;
absence does not prove that no decision occurred. Records remain untrusted
historical evidence, not current rule authority.

Three listings return byte-bounded pages: the all-rules listing (every rule, then
every pending proposal), the `capabilities` tool list (configured tools sorted by
name, with the engine fields on every page), and `data`. Without `id`, `data`
lists binding summaries, each with its row count instead of its rows; with `id`,
it returns that binding's summary and a page of its rows. Each page reports a
zero-based `start`, `returned`, `total`, and `nextCursor` in the `page` object of
the JSON views and in the tool details; the rules text states the same page in a
`page:` line with a one-based entry range. Repeat the same view and `id` with
`cursor` until `nextCursor` is null. A page holds at least one entry and keeps
within a byte budget below the tool text bound, so paged JSON parses unless one
entry alone exceeds that budget. A cursor binds its view,
`id`, position, and an identity of the complete listing: the displayed rule and
proposal entries, the configured tool names (not their active state, which can
change between calls), the binding names and revisions, or one binding's
revision. A changed listing refuses the cursor; start again without it. A rule or
proposal lookup by `id` takes no cursor. JSON views escape DEL and C1 control
characters as JSON `\u` escapes, so the text stays valid JSON and safe for a
terminal.

Preview requires `tool` and bounded `input`, with optional `result` containing
`isError`, `details`, and text `content` blocks. Binary/image content and `usage`
are not accepted. Preview and execution share result fact projection and the
error-correction-before-guidance sequence. The tool and `/policy preview` command
apply the same bounded inspection validation, including result types, allowed
fields, text-only content, and total JSON size. Invalid result flags are rejected,
not converted to successful results.

Preview starts with the effective denial and correction decision. Its evaluation
lists show only matched, denied, or unavailable evaluations, including guidance
and correction actions. `nonMatchingRules` counts distinct evaluated rule ids
with no retained evaluation or command match, not original/effective passes.
Matched command ids remain in `input.matches`, including command guidance that
needs a successful result. False evaluations do not occupy a full per-rule list.

Preview neither executes a simulated tool nor changes simulated policy state or
data. Its response deliberately shows the supplied candidate. That response can
remain in the host transcript. The actual inspection invocation retains ordinary
telemetry; it is not a promise that the complete invocation performs no writes.

### Tool cards

Policy tool cards follow the [emission convention](../../docs/conventions/emissions.md).
A control target can be a rule, proposal, action, file path, or telemetry range.
Proposal text, authorizations, simulation inputs, raw artifacts, and diagnostics
that may quote those arguments stay behind expansion.

- `policy_propose` reports a pending, inert proposal with its exact ID and revision.
- `policy_approve` reports the decision, resulting rule state and effect, and
  session mode. Approval does not establish enforcement.
- `policy_rules` reports the selected inspection's outcome. Draft admission
  does not grant authority. A dry run reports what would happen without running
  the simulated tool. A bounded evidence read does not prove that a decision
  never occurred.
- `policy_control` distinguishes reads and previews from changes. An exact
  action approval arms one retry; it does not run that action. A metadata-only
  data preview requires review of the complete source before authorization.

### `/policy`

In the Pi terminal, multiline `/policy` reports open in a scrollable Policy view.
Use **Copy report** to copy them without terminal line wraps. Single-line receipts
use Pi notifications. Notice mode reports tool and context rule matches without
applying the rules. Headless commands keep their existing text and JSON output.

```text
/policy
/policy list
/policy catalog [rule-id]
/policy import <rule-id|--all> [exact <import-revision>]
/policy show <rule-or-proposal-id>
/policy approve [rule-name|proposal-id]
/policy approve <target> <steer|block|exact> <proposal-revision>
/policy reject [rule-name|proposal-id] [proposal-revision]
/policy disable <id> <reason...>
/policy enable <id> <reason...>
/policy effect <selectable-rule-id> <steer|block> <reason...>
/policy retire <rule-id> <reason...>
/policy mode
/policy telemetry <from YYYY-MM-DD> <to YYYY-MM-DD> [cursor]
/policy capabilities [cursor]
/policy state
/policy health
/policy explain <rule-id|call:call-id>
/policy preview <JSON>
/policy reset <rule-id|--all> <reason...>
/policy data list [cursor]
/policy data show <name> [cursor]
/policy data set <JSON>
/policy data set-file <JSON>
/policy data remove <name> <current-revision> [exact]
/policy help
```

`/policy capabilities` and `/policy data list|show` print one page of the same
paged views as `policy_rules`, sized for a command notice. Pass the printed
`nextCursor` as the last argument for the next page.

In the TUI, `/policy approve` and `/policy reject` select a proposal by readable
rule name. `/policy approve local.example` asks for a selectable effect and shows
the complete artifact before approval. `/policy reject local.example` rejects
that exact pending proposal. The selection never means "the latest proposal".
Commands without UI list the available names or return complete exact commands;
they never guess an effect or select a target.

Autocomplete labels show rule names and bounded purpose text. Selecting an
approval effect inserts the complete proposal ID, effect, and revision.
Completion refreshes the registry before selection; execution rechecks the revision.
A changed proposal therefore refuses rather than silently targeting its replacement.
Exact syntax remains available for scripts and diagnosis.

Incomplete TUI commands use native selection and input dialogs for lifecycle,
effect, reset, import, and data controls. For example, `/policy disable` selects
a rule and asks for its reason; `/policy effect local.example` asks for effect
and reason. `/policy import` selects bundled definitions and opens the complete
review. `/policy data remove sample` supplies the current revision internally and
opens the data review. Data set and set-file accept JSON through the native editor
when omitted. The guided set editor supplies omitted `expectedRevision` from the
selected binding snapshot (null for a new name). It preserves an explicit revision;
the complete review and write still check the captured target. Exact command and
file artifacts remain strict. Cancellation changes no rule or binding. Complete explicit commands
retain their direct behavior; no redundant confirmation is added.

Set JSON contains `data`, `expectedRevision` (null for a new binding), and an
optional exact `approveRevision`. Reset immediately invalidates the selected
observation pins without stopping tools or changing rules, approvals, data, or
historical records. `--all` is distinct from every valid rule id. Command completion
includes `reset --all`, data actions, stored data names, and the current revision
for removal. Completion supplies syntax, not approval; the command still validates
authority and the current revision.

### Date-bounded telemetry

Use `/policy telemetry 2026-09-01 2026-09-07` to read an inclusive date range.
The dates name the writer's local-calendar day segments, not UTC timestamp filters.
Builtin reporting covers only the `telemetry/` directory; files elsewhere in the
policy directory are neither read nor counted.
The command reports retained tool volume, error classes, confirmed denials and
rule attribution, text-output bytes, truncation, and coverage gaps in plain text.
Intentional removal of irrelevant evaluations is counted separately from missing
decision facts and does not make an otherwise complete read partial.
It reads existing files only. It neither seeds a missing rule registry nor
creates telemetry files, aggregate stores, background work, or retention changes.

`policy_control` with `operation: "telemetry"` reads the same files with one of
two selections:

- `from` and `to` name inclusive writer-local day files, as in the command.
- `since` and `until` name a half-open interval of instants at most 31 days long.
  Each needs seconds and an explicit zone, `Z` or `+HH:MM`/`-HH:MM`, for example
  `2026-11-14T09:00:00+11:00`. The reader selects every day file that a writer
  at any UTC offset from -12:00 to +14:00 could use for that interval, and it
  keeps only records whose recorded `at` instant satisfies
  `since <= at < until`. An absent day file of such a selection is not a gap,
  because no writer with that offset need exist. A segment last modified before
  `since` cannot hold a matching record and is excluded without a read; a
  wall-clock step backwards can defeat that exclusion. The structured
  `selection` names the request, its UTC form, and the covering day files; it
  never relabels day files as UTC days.

One call returns one page. A page reads segments newest first and contiguously:
newest day, newest segment, newest byte first, until the selection ends or a page
limit stops it. [telemetry.ts](telemetry.ts) defines date, byte, line, segment,
metadata, group, output, structured-output, and cursor limits. When a page stops
before the oldest selected byte, `continuation.nextCursor` names the exact place.
Repeat the same selection with `cursor` until `nextCursor` is null; the command
accepts the cursor as its third argument. A cursor binds the selection and the
policy directory, the segment name, its file identity, and the covered offset.
The next page continues below that offset, so no record is counted twice and a
line cut at a page boundary is read whole on the next page. A line longer than
a page is counted once as oversized. `continuation.position` reports `vanished`
when the cursor's segment no longer exists and `changed` when a different file
now has its name; both keep a segment row with the bytes left unread, then the
page continues with older segments. `continuation.olderSegments` reports whether
the oldest segment of the first page still exists. Retention removes the oldest
segments first, so `removed` means that the chain lost retained evidence.

Pages are per-segment snapshots. Bytes appended to a segment after its first
visit, and segments that appear above the cursor, are outside the chain.
`coverage.days` lists the selected days from the page's start position. Each
segment row gives the covered byte range `[startOffset, endOffset)`, the earlier
bytes left for later pages, and its issues; each day counts segments the page did
not reach. `coverage.pageStatus` judges only the bytes this page covered: page
limits that a cursor continues are not gaps there. `coverage.status` is also
partial while a next page remains. The chain is complete evidence of retained
files only when every page has `pageStatus` complete and the last page has no
cursor. Counts describe one page; add them across pages. An incomplete
inventory, a vanished or changed segment, an unsafe entry, an unreadable or
malformed line, and a missing day of a date selection all make the evidence
partial. Denials in bytes that no page covered remain unknown.

`recording` joins the writer evidence that the host has. Its `writer` is this
process's telemetry writer health since its start, with that scope stated, or
`unavailable`. Losses of other writers and of earlier processes are unknown, so
`recording.status` is `incomplete` when this writer reports a loss or failure,
and `unknown` otherwise; it is never complete. Complete parsing of retained files
does not prove complete recording. Counts describe accepted records within those
bounds, not all live activity or lost writes. Error classes are the recorded
text inference, not proof of the error's cause. Denial attribution uses recorded
input decisions, not matched rule names. Evaluation entries use the phase and
action vocabulary of facts programs, including `require-approval`; an entry
outside that vocabulary counts as malformed. An approval gate that refused a call
is a denying input decision; an approved action that ran is not. A call with
several denying rules contributes to each rule, so those rule totals are not
distinct-call totals. Each rule row also counts the calls with unknown evidence,
once per call whatever its original and effective input checks, and the same
calls by recorded reason code. A call can count under several reasons; codes
beyond eight per rule fold into `other reasons`, and an unknown evaluation without
a recorded code counts as `no recorded reason`. These rows show where a skip rule
could not see the call, not a decision.

Worker outcomes are unavailable because policy does not record them. Tool
success does not prove worker success. The report reads no sibling store or
private worker protocol. It shows no captured commands, raw malformed lines,
session identifiers, cwd paths, or model identities. TUI/RPC use the existing
command notification path; JSON uses non-context custom entries; print mode
uses textual output. The report does not request a model response.

### Explicit catalog import

`/policy catalog` inspects the bundled definitions without applying them.
`/policy import` presents the complete selected definitions, current targets,
and resulting state/effect for operator confirmation. TUI approvals use an
immutable paged review instead of a clipped native confirmation dialog. Approval
requires an explicit action on the final visible page; tiny viewports refuse it.
Without that reviewer, the command returns an exact revision-bound command. The revision binds the complete source rows and
current target identities, including lifecycle, origin, and override state.
A changed source or target requires a new approval.

Import commits one bounded event. It replaces only selected definitions and
preserves operator overrides; an exact action still ignores effect overrides.
It restores a selected retired definition, but an existing disable override
still applies. Unselected rules and named data remain unchanged. Missing or
conflicting capacity, stale targets, and agent-origin authority never grant a
partial import. There is no automatic reimport, external catalog-file loader,
or update daemon. Large imports require smaller explicit selections rather than
truncated approval artifacts.

Bare `/policy` and `ctrl+alt+p` open the dedicated Policy view below the native
transcript, without submitting or replacing the editor draft. The view follows
the [operator panel convention](../../docs/conventions/operator-panels.md).
Another open leaves the current view in place. The view keeps its scope,
filter, and selection across closes. Opening the view makes no approval or rule
edit; the normal first-use catalog initialization still applies when no
registry exists. The browser and artifact review load on demand. An invalid
policy mode refuses at once, without loading either.

The view shares rule and proposal details and operator gates with the command.
Its scopes are Rules, Proposals, Activity, Data, and State. Titles come first:
a rule shows its purpose, a proposal its candidate purpose. `/` focuses the
filter field; selecting a row reads it and never acts. Right moves to the
detail; at narrow widths it opens the detail as its own view.

The footer at the bottom lists each control as its key and its short label. A
click on a control runs the same action as its key. The keys of this view are
`d` to enable or disable, `f` for the effect, `e` to explain, `a` to approve,
`s` to set data, and `r` to refresh. `x` opens the list of every other action,
such as reject, retire, reset, set from file, and remove. Use `ctrl+n` to open
More in a text field. Escape closes More, leaves an edit, cancels a form, or
goes back from a nested view before it closes the browser.

Every change is an action with a staged form, shown in the footer with its key.
A rule offers **Disable…** or **Enable…**, **Effect…**, **Explain**,
**Reset observation…**, and **Retire…**; a proposal offers **Approve…** and
**Reject…**; Data offers **Set data…**, **Set from file…**, and **Remove…**;
Activity offers **Explain call** for a recorded call. The forms ask for the
reason (and the effect), bind the revision or target identity of the record
shown, and pin the reset observation period before the reason is entered. They
call the same owner functions as the command verbs. A changed definition,
proposal, or observation period is refused with the reason and the view rereads
the store; nothing is applied to the new content. An exact-only rule offers no
effect choice. A result that arrives after the operator left its view does not
replace that view.

Proposal approval and rejection, data changes, and catalog imports end in the
complete artifact review. It shows the exact artifact text and scrolls by key
or wheel. The final action shows its effect label and the `enter` key, such as
**Approve as block**, **Approve disable**, **Reject**, **Remove**, or
**Import**, and stays unavailable until every line of the artifact has been on
screen. Cancel and Escape write nothing. A decision from the review still
passes the normal revision and authority checks before any mutation. A
command route that needs a review, such as `/policy approve <id>`, opens the
same review in the frame.

The same view serves the attached Agent terminal through `operator-panel.ts`, a
presentation-only module that routes every read and change through the host's
`policy` contribution command (see the Durable section). TUI and RPC command
responses use notifications. JSON commands append non-context custom entries.
Print commands use the host-managed output path. The interactive view itself
remains TUI-only.


## Command-shape rules

Command evidence describes bounded shell syntax, not every command a program might
execute. Known command-operand wrappers leave CLI execution evidence unavailable.
Policy does not guess their inner argument vectors. This includes descriptor forms
such as `flock 9 command`, shell-string forms such as `flock path -c 'command'`,
and data-driven commands in `parallel` or `xargs`. Literal command rules continue
to select parsed lexical stages.

The parser recognises a plain `for NAME in WORDS; do SIMPLE_LIST; done` loop with
simple commands and pipelines. It reads the body with the same rules as top-level
commands and retains command substitutions as separate evidence. Quoted or escaped
keywords, arithmetic loops, nested control forms, redirects on the header, words
after `done`, and control operators inside the loop or after `done` leave the
loop's control flow unavailable (`unsupported-for-syntax`, `malformed-for-syntax`);
a loop after `&&` or `||` is admitted. These forms move no command word, so a CLI
rule decides them from the extracted stages, as it does `if`, `while`, `case` and
subshell bodies. Three forms do hide command words. An arithmetic loop header
`for ((...))` is arithmetic, which stays unavailable as described below. A `for` or
`select` stage that holds `do`, as in `for x do ...`, leaves command meaning
unavailable (`unresolved-command`). A `function` keyword stage stays unknown,
because its body can be a compound command that the reader does not split. A known
command position is not proof that the command terminates or that its executable
has no further effects.

A CLI rule therefore reports unknown only where its command could run without a
literal stage of its own: a command word that expands (`$GIT`, `$(...)`, a pattern,
a tilde path), a command that runs shell text or data (`eval`, `source`, `.`, `sh`,
`bash`, `zsh`, `dash`, `ksh`, `csh`, `tcsh`, `fish`, `xargs`), a command-operand
wrapper, an unresolved `env` or `trap` form, an alias definition, arithmetic, syntax
that the reader cannot split into words as the shell does, and exhausted bounds.
Shells and `eval` stay unknown even when their text holds no such command, because
startup files, other shell grammars and the limits of this reader can run text that
the stage does not show. A Git stage behind `sudo`, `env`, `time`, `nice`, `nohup`
or `coproc`, or after an expanded assignment such as `NAME=$value git ...`, also
stays unknown, because Git reads commands and configuration from its environment.
The reader reads `NAME=value` and `NAME+=value` words before the command word as
assignments.

A lone `[` is the literal test command. Its `-v` test of a subscript or of an
expanded name stays unknown (`unresolved-command`), because the subscript can run a
command substitution. An expanded word can be `-v`, and an unquoted expansion can
form both words, so a `[` or `test` stage also stays unknown when any operand is an
unquoted expansion, or when an expanded word comes before an expanded operand or
one with a subscript. `[[` stays unknown, because its arithmetic operators evaluate
their operands. Every arithmetic form, `$((...))`, `$[...]`, `((...))`,
`for ((...))` and `let`, leaves arithmetic unavailable (`unexpanded-arithmetic`):
bash evaluates names, command output and array subscripts there, and a subscript
can run a command substitution.

A Git `-C`, `--git-dir` or `--work-tree` value that the shell cannot split, such as
`-C "$repo"` or `-C ~/repo`, keeps the subcommand in place, because Git reads that
location's configuration whatever the spelling of its path. An unquoted expansion, a
pattern, `"$@"`, an `@` subscript, an indirect expansion such as `${!name}` (also
inside a default value), or a name reference that `declare`, `typeset` or `local`
can create can split it, so it stays unknown. Other global option values, such as
`-c` settings, can define an alias, so they stay unknown unless literal.

Command evidence does not cover data that bash or Git evaluates as code outside
these forms: array subscripts and substring offsets in parameter expansions, the
variable that an indirect expansion names, names given to builtins such as `unset`,
`read` and `declare`, literal Git configuration such as a `-c` alias, Git
environment variables such as `GIT_PAGER`, and programs that run commands from
their own arguments or files. A command whose only uncertain part is one of these
gives false.

Each denying rule has its own labelled diagnostic and evidence. Several matched
rules do not establish one combined correction. A cap before global sorting or
aggregation changes the selected input; Policy does not recommend that rewrite as
equivalent. An approved unavailable-evidence denial states the rule ID and fixed
reason; it does not claim a matching command.

The shell parser does not expand aliases, variables, globs, generated words, or
shell data. It captures the command once and uses that same value for matching
and bounded best-effort redaction. Literal `trap` actions are read as commands after
the original command tree, within its remaining budgets. For an action with signal
operands, the reader accepts literal decimal digit strings or these uppercase names,
with or without an uppercase `SIG` prefix: `EXIT`, `DEBUG`, `ERR`, `RETURN`, `HUP`,
`INT`, `QUIT`, `ILL`, `TRAP`, `ABRT`, `EMT`, `FPE`, `KILL`, `BUS`, `SEGV`, `SYS`,
`PIPE`, `ALRM`, `TERM`, `URG`, `STOP`, `TSTP`, `CONT`, `CHLD`, `TTIN`, `TTOU`, `IO`,
`XCPU`, `XFSZ`, `VTALRM`, `PROF`, `WINCH`, `INFO`, `USR1`, `USR2`. Any other signal
spelling, including a lower-case name, leaves command meaning unavailable
(`unresolved-command`). An installation-expanded action or an alias definition
leaves command meaning unavailable
(`unresolved-command`). A continuation directly after an unescaped `$`, a split
arithmetic expansion opener, a word directly before `(`, `{` or `}` (a function
definition, an array, a pattern or a brace expansion), or a brace with other text
directly after it, such as `{#`, leaves syntax unavailable (`unsupported-shell`).
A backslash is literal inside ordinary single quotes. The reader tracks ANSI-C
quote boundaries separately, including in nested bodies. It leaves syntax
unavailable for an ANSI-C escaped quote or for ambiguous single-quote syntax in
a double-quoted parameter expansion. A brace starts or ends a group only as a
word of its own; the reader reads `{}` as an empty group. `)` ends the word before
it.

The reader marks a here-document delimiter as quoted when it encounters a single
quote, double quote, or non-continuation backslash while it expects the delimiter.
The quote checks also require the current word's quote flag, set by a single or
double quote; extraction of digits directly before the redirect preserves that
flag. For a CLI rule that matches `git push`, `cat '2'<<\EOF` followed by LF,
`$(git push)`, LF, and `EOF` gives false, whereas `cat <<\EOF` with the same body
and end line gives unknown. A missing delimiter mark or current-word quote flag,
a dollar-quoted delimiter, a numeric delimiter directly before another redirect,
or a continuation between `<<` and the delimiter leaves document interpretation
unavailable (`unexpanded-heredoc`). A delimiter or scanned document line with a control byte
0x01, 0x7F, or an unpaired UTF-16 surrogate leaves comparison unavailable
(`malformed-shell`). The reader finds the first line
that holds the decoded delimiter, with quote and backslash characters removed,
between optional spaces or tabs. Evidence also requires this end to equal the end
of an exact decoded-delimiter line, ended by LF or the end of input. Only `<<-`
removes leading tabs in the exact comparison. A missing end or a difference between
the two ends leaves evidence unavailable (`malformed-shell`). Literal here-string
words use the same rules inside and outside a plain `for` loop.
`sh`, `bash`, `zsh`, `dash`, `ksh`, `csh`, `tcsh` and `fish` leave CLI execution
evidence unavailable when they consume either form. See the [Bash here-document rules](https://www.gnu.org/software/bash/manual/bash.html#Here-Documents).

```text
match {
  command,
  flags?, anyFlags?, absentFlags?,
  cli?: {profile: "git", subcommand: ["push"]},
  operands?: {min?, max?, any?, at?: {index: [allowed values]}},
  pipe?: {from?, to?, fromRedirect?, toRedirect?, next?, later?}
}
scope {modelProviders?, models?, cwdPrefixes?}
```

Every supplied command constraint must hold in one parsed stage. Command names
match basenames. Each diagnostic starts with `Rule <id>:`. A confirmed match gives
its rule note, then `Matched command:` with the first matching stage for that rule
and input view. An unavailable-evidence denial first states that Policy could not
determine whether the command matches, gives the parse reason without inferring
an unsupported construct's type, and names plain literal commands joined with
`&&` or `;` as an accepted form when that preserves the task. It puts the stored
note last, labelled `Rule note:`, rather than presenting that note as a detected match.
The segment uses normalized command words, not an exact shell-source slice:
quotes are normalized, wrappers and redirects are omitted, and nested
substitutions remain separate stages. Each excerpt is terminal-safe, uses
best-effort credential redaction, and stays within 240 UTF-8 bytes. The complete
denial keeps the shared guidance bound and reports the count of omitted rule diagnostics.
If the first diagnostic exceeds that bound, it retains the rule ID, prioritises
the cause, and includes as much of the note as fits, with an ellipsis at the cut.
Denial notes identify denying rules, not unrelated matched guidance rules.
Read-routing predicates also append `Try:` with a concrete read
call from that matched stage. Stored notes and suggestions remain unchanged.
Suggestions require one complete simple command and a certain target. Compound
commands and unsupported wrappers have no concrete suggestion because their
working directory is not established. Leading `~` or `@`, file URLs, Unicode spaces
that Pi normalises, shell expansion shapes, and escaped script literals also
suppress suggestions. A suggestion that requires credential redaction is omitted
rather than rewritten to a different target.
Head and tail suggestions accept one explicit leading line count, with an optional
`--` before filenames. Repeated counts, mixed modes, and implicit counts have no
concrete suggestion. Sed suggestions accept exactly three arguments: `-n`, a literal
`Np` or `A,Bp` script, and one file operand. Sed forms with `-e`, `--`, other options,
or extra operands have no suggestion. Numeric sed addresses count cumulatively
across input files, so a suggestion never splits them into separate reads.
Both runtimes use the same refusal formatter.
A segment from a corrected candidate is labeled `[corrected input omitted]`
in denials to avoid echoing values from approved data that the caller did not
supply. Unavailable evidence has no matched segment. Evaluation telemetry excludes
these excerpts; preview and denial responses expose them only as immediate
inspection output. `flags` requires all spellings, `anyFlags` requires at least one,
and `absentFlags` requires none. Without `cli`, the current literal mode matches
flags literally and treats arguments without a leading hyphen as operands.
`next` selects the immediate next stage; `later` selects a later stage. Nested
substitutions are separate statements. Comments and variable values do not
become command names.

### Git option evidence

`match.cli:{"profile":"git","subcommand":["push"]}` selects the closed Git
profile in [cli.ts](cli.ts). It distinguishes Git global options, the push
subcommand, option occurrences, option values, and operands after the subcommand.
The profile does not execute Git, scrape help, resolve aliases/configuration, or
expand shell data. It is not a general command grammar.

For both add and replace proposals, `subcommand` accepts exactly `["push"]`.
The tool schema uses a single literal `items` schema with `minItems:1` and
`maxItems:1`, not tuple-array notation. Provider-specific acceptance still
requires a check against the selected provider; local admission alone does not
establish it.

CLI flags select option spellings, not values or the command's final effective
state. For example, `-o --force` consumes `--force` as a push-option value, and
`-ofool` does not contain the `-f` option. `--` ends push options.
`--force-with-lease=ref` is the lease option with a value, not plain force. The
profile retains occurrence order, canonical identity, values, and polarity.
Git global `-C` and `-c` require separate values in this profile; attached forms
and global clusters are unavailable evidence.

CLI proposals must explicitly declare top-level `onUnavailable:"skip"` or
`"deny"`. That choice is stored with the matcher and included in the approved
revision. Expansion that can change a command word or a Git argument, commands
that run shell text, arithmetic, unsupported shell syntax, and exhausted parse
bounds stay unknown rather than proving a flag absent; loop and control grammar
alone does not. A selected `steer`
effect never denies. False scope or false/unavailable applicability never acquires
unknown-denial authority. Literal proposals retain `skip` when omitted.

This example refuses plain-force option occurrences. Git `--force` disables
lease checks, so a lease option is not an exception to this rule.

```json
{
  "operation": "add",
  "id": "local.push-force",
  "purpose": "Refuse explicitly forced Git pushes.",
  "authority": "steer-or-block",
  "reason": "Use the approved force-option restriction.",
  "note": "Remove the plain force option before this push.",
  "match": {
    "command": "git",
    "cli": {"profile": "git", "subcommand": ["push"]},
    "anyFlags": ["--force", "-f"]
  },
  "onUnavailable": "deny"
}
```

This spelling-based rule does not claim to prohibit every Git force mechanism,
such as a plus-prefixed refspec. Approve the behavior your rule actually selects.

Scope selects session context, not a tool. Provider and provider/model values
match exactly and case-sensitively. Cwd prefixes use absolute string-prefix
matching. Missing dimensions are unconstrained.

Inactive, retired, unavailable, and out-of-scope rules never invoke their
predicate. Evidence extraction preserves supplied record order without origin
priority. The common execution plan uses stable id order for correction stages.

## Rule log, health, and privacy

The private log contains closed current-shape events:

- one initial package `catalog` event, valid only at the start of a new log;
- explicit operator `import` events with source rows and target identities;
- inert `proposal` and operator `decision` events;
- complete `override` replacement/clear events;
- definition retirement for any origin;
- operator-approved data set/remove events with expected revisions.

The log defines the stored catalog. Bundled definitions never overlay it during
reads or reloads. Each registry instance retains only its latest captured bytes
and reduced state. Every snapshot rereads and checks the file; only byte-identical
content reuses the reduction. Returned records, proposals, and data are isolated
copies, and predicate availability is derived again for each snapshot. Public
records, proposals, and data are copied only when their snapshot field is read;
call evaluation reuses the prepared generation without those inspection copies.
File metadata and elapsed time never establish unchanged authority.
Existing disabled overrides survive replacement and explicit import. Enable
requires a disable override. Retired definitions refuse new overrides until an
explicit import restores the definition. Import target identities prevent stale changes; concurrent capacity
conflicts do not corrupt the catalog or partially apply an import. There is no
old-format decoder, migration reader, second built-in store, or parallel dispatch
registry.

The store directory must be current-user-owned, non-symlink, and private (0700).
The registry must be a current-user-owned regular file with mode 0600. Reads and
writes use no-follow protections where available and checked append writes.
Each telemetry append uses one buffer with a leading newline, then each JSON
record followed by a newline. Both separators count towards the record byte limit. A torn
prior tail remains malformed without absorbing the next complete record;
readers ignore blank lines.
Existing rule and telemetry paths open without waiting for pipe peers. Nonregular
files are rejected before reads or writes; panel reads report partial evidence
instead of treating an unreadable source as an empty history.

An exclusive private `.rules-lock` file serializes catalog writes and each
reload/validate/append transaction across sessions and processes. Conflicting
controls recheck the current revision or pending proposal before acknowledgment.
Lock acquisition uses bounded retries and never reports an unapplied change as
successful. Policy never removes a held lock based on its age. If a writer exits
before cleanup, stop all policy writers before removing the retained lock, then
restart affected sessions. Snapshots of an existing store never acquire the
transaction lock, so a held or orphaned lock does not hide intact rules from a
new session or agent host. Only creating a missing store takes the lock and
rechecks absence under it; if creation fails but another writer has published
the store, the snapshot reads that store. Reload existing policy sessions after an upgrade before
concurrent control writes so every writer uses the transaction boundary.
A cleanup error rejects acknowledgment even if the event already reached the log.
Inspect the current state before retrying that control.

Tool cancellation reaches the mutation queue, lock retries, fresh read, and append
preparation. Cancellation before the write leaves no event and does not degrade
authority. After the write starts, the registry returns the committed result or
the write error, never a cancellation that hides a possible commit. Inspect an
uncertain write before retrying. Commands without a cancellation signal retain
the same transaction behaviour.

A registry absent before first use receives the starter seed. If the store disappears
after initialization, authority becomes degraded and writes never recreate it.
Restore the store and start a new policy session. An existing empty registry is a
healthy empty catalog. An incomplete final line is reported as an append
in flight, skipped during reduction, and blocks writes until resolved. A malformed
complete line, invalid filesystem property, exceeded bound, or reduction invariant
latches degraded authority. Policy refers to the harness skill for repair guidance,
exposes the concrete repair, refuses control writes, exposes no fallback rules,
and caps mechanisms at notice. An unavailable
catalog is not an intentionally empty one. Observe still applies no effect.
A new session is required after repair.

Capacity and byte limits are independent. All stored rules share one catalog
capacity regardless of origin; an edit never transfers a rule into a smaller
quota. Catalog and active-plan bounds live in [program.ts](program.ts). Current event and registry byte bounds
are declared in [local-rules.ts](local-rules.ts); data and JSON bounds are declared
in [data.ts](data.ts). Actual serialized catalogs are checked before authority
changes. Add approval rechecks total catalog capacity inside the write transaction,
including disabled and retired definitions. Competing pending additions never
reserve capacity; a refused approval remains pending and leaves the log unchanged.
Oversized declarations are rejected rather than silently truncated.

### Telemetry storage and retention

Telemetry segments are named `YYYY-MM-DD.NNNNNN.jsonl` (writer-local day, six-digit
ordinal) in `<policy dir>/telemetry/`, a private (0700) directory of 0600 regular
files. Writers, the `/policy` activity and fire-count readers, and the date report
use only that directory. Telemetry code reads, rotates, and deletes nothing else in
the policy directory.

- **Segments.** A segment holds at most 32 MiB. A batch that would pass that size
  starts the next ordinal for the same day.
- **Retention.** Each write removes segments older than `telemetryMaxAgeDays` local
  days (the current day counts as day one) and then removes the oldest segments until
  the retained total plus the batch fits `telemetryMaxBytes`. The segment being
  appended to is kept unless a rotated segment needs its room. The byte budget must
  hold at least one segment.
- **Safety.** The inventory lists at most 512 entries. Names that do not match the
  segment pattern are ignored and never removed. A symbolic link, nonregular file, or
  segment whose identity changed after inspection is never followed or removed, and
  makes the write fail with a health error. A segment owned by another user is unsafe
  at inventory and is checked again for ownership and identity just before removal;
  Policy never changes or replaces it. A truncated or unreadable listing does
  the same.
- **Lock.** A writer owns exclusion through an open descriptor lock (macOS
  `O_EXLOCK`, nonblocking, no-follow) on `.telemetry-writer.lock` in the telemetry
  directory. The lock serialises rotation, retention, and append across processes.
  It is separate from the rule transaction lock and the observation-state lock.
  The file stays empty and private (0600). No writer writes, truncates, or removes
  it. The kernel releases the lock when its holder exits, so a held lock always
  has a running owner and no lock of this kind is ever stale. Another platform
  refuses telemetry writes. Each acquisition waits at most 500 ms,
  capped by the batch's remaining budget. Only a safe held lock produces
  `TelemetryLockBusyError`. The writer retries that error with 50–100 ms jitter
  within a 2,000 ms monotonic budget from the batch's first attempt. It retains
  and retries the same serialised batch before any later batch. Expiry discards
  only that unwritten batch and counts its lost records and serialised bytes;
  future admission stays open. Directory preparation consumes that same budget.
  Expiry before the first lock creation produces `TelemetryAcquisitionExpiredError`,
  not held-lock contention or a failed append; no retention or append occurs.
  Before each segment removal, before each segment open, and on release, the
  writer compares the held descriptor with the lock name. A missing or changed
  name fails the append and prevents further segment operations. The comparison
  and the following operation are not atomic: this is cooperative exclusion, and
  removing or replacing the lock file defeats it.
- **Queue.** The writer holds at most 512 accepted records and 4 MiB of serialised
  records, including an in-flight or retry batch. Each record is serialised once
  at admission; later changes to the caller's object do not alter those bytes.
  Records go to disk in batches of at most 32 records or 64 KiB; a permitted record
  larger than a batch runs alone. Queue pressure refuses and counts the incoming
  record and its bytes without closing admission. Admission resumes when capacity
  returns. An invalid record, or one over 256 KiB, is refused and counted alone as
  a lost record with no byte count; admission stays open.
- **Failure and resumption.** A failed append stops admission for a bounded wait,
  not for the life of the process. Causes include an unsafe directory, inventory,
  or lock (a symbolic link, foreign ownership, open permissions), a changed
  segment or lock identity, a retention failure, and a write error. The writer
  discards and counts the queued records, and it refuses and counts each record
  offered during the wait. The wait is between half and all of a limit that
  starts at 1 s and doubles with each failed attempt, up to 5 min. The first
  record offered after the wait is admitted, and its append is the next attempt.
  The writer holds no timer, so it tries only as often as records arrive, and
  writers that failed together do not try together. An attempt runs every check
  of an append before it writes and repairs nothing. An unsafe store stays as it
  was found until a person changes it; recording then resumes without a restart.
  Only a completed append sets `ok`, counts a resume, and starts the wait again
  from 1 s.
  A batch that failed before its first record byte was written is counted as
  lost. A batch that failed after that point is counted in `uncertainRecords` and
  `uncertainBytes`: a partial write, a failure in a later segment of the same
  batch, or a failed lock release. Its records can be stored, truncated, or
  absent. No failed batch is written again, so a failure never duplicates a
  record. A writer process that stops during an append can leave one torn batch
  that no count covers; the next batch starts on a new line.
  Telemetry failure never changes an approved tool decision.
- **Close.** Closing stops admission. Remaining acquisitions share one 2,000 ms
  monotonic budget from close, rather than a separate budget per remaining batch.
  Each batch also retains its original acquisition deadline; close never extends it.
  The writer counts and discards batches that never acquire the lock by the earlier
  deadline. An acquired append and its cleanup finish without cancellation.
  Close leaves no retry timer; an idle writer has no retry timer.

Daily telemetry records tool/call identity, session context, duration, text output
size, truncation, reported tokens, observed outcome, mode, rule revisions,
metadata labels, changed field paths, and requested/applied effects. Named data
snapshots retain only names, revisions, status, and freshness metadata at call
admission, never table rows or schema payloads. Later phases can reassess freshness
while retaining that data revision. Each metadata group reports omissions.
Evaluation records retain matched,
denying, guiding, correcting, and unavailable facts, not the non-matching rule
inventory. Generation pins are limited to those rules. Coverage counts distinguish
irrelevant evaluations and pins from facts omitted by the byte bound. Records
from older shapes remain readable as tool records, but evaluation coverage without the current
irrelevant-count field is unknown; no older-shape reader or migration is supplied.
Correlation
loss is explicit. Records do not invent a terminal result for an unfinished call.
An ordinary call is correlated by Pi's tool call ID from `tool_execution_start`
to `tool_execution_end`. Pi starts each execution once, so a start under the ID of
an ended call is a new execution: providers reuse call IDs, and the later call is
observed, corrected, approved and recorded on its own.
Ordinary records retain no raw argument or result payload by default. Command capture
keeps its separately bounded best-effort secret redaction. Preview and explicit
control artifacts are not telemetry payload capture.

[redact.ts](redact.ts) removes recognized credentials from recorded command text
before persistence. Sensitive assignments, quoted JSON fields, credential flags,
and recognizable token shapes remain redacted. The tool flag scan retains
text-wide recognition of tool names, including inside quoted command text. It
checks repeated flags and respects quoted or escaped separators. It runs before
assignment redaction so that other substitutions cannot hide a recognised tool
name. The scan recognises directly attached values for `curl -u`, `sshpass -p`,
and `mysql -p`. Colon labels require a structural
text boundary: an optionally indented physical line start, or the start of a
`-H`/`--header` argument. Header arguments support separate and attached short
forms, separate and equals long forms, and quoted or unquoted values. Inline
prose such as `On authorization: send the task to the worker` and
`The secret: use small batches for review` remains unchanged unless another
recognized credential shape occurs in it.

These are text patterns, not shell parsing or changes to execution policy.
Whole-line prose beginning with a sensitive colon label, or prose containing
explicit header-argument syntax, remains ambiguous and receives conservative
redaction. Arbitrary unlabelled secrets and unsupported syntax are not guaranteed
to be removed.

Native tool execution queues a telemetry record and does not wait for the disk
write. A successful policy decision does not prove its record reached disk.

The ordinary and native `health` inspection views read the writer's current
`telemetry` snapshot:

- `state`: `ok` after a batch reached storage; `pressure` while records drop at
  a queue bound or behind a held lock; `failed` after a failed append, while
  admission is stopped or the next attempt runs.
- `lostRecords` and `lostBytes`: cumulative records that did not reach storage.
  Byte counts use the serialised queue size, including framing allowances.
- `uncertainRecords` and `uncertainBytes`: cumulative records of batches that
  failed after bytes may have reached storage. Absent while zero.
- `reason`: the failure, while the state is `failed`.
- `retryAt`: the time from which a stopped writer admits a record and tries
  again. Absent once that record is admitted.
- `lock`: evidence about the held lock, while contention keeps the writer in
  pressure. `path` is relative to the policy directory. `ownership` is `live`
  because the kernel reports a held descriptor lock.
- `recovery`: cumulative `stops` (times a failed append stopped admission) and
  `resumes` (times a completed append ended a stop). Absent until the first stop.

A completed append clears pressure and a stop but preserves the cumulative
counts.

Lock contention that recovers without loss is routine and produces no output.
The writer signals health on state changes, and once more at its first
loss under an unchanged state, not once per refused record. Each writer reports
that first loss once. The loss notice carries the lock evidence when a held lock
caused the loss. A stop is reported as
an error when it starts, at most once per 10 minutes for one writer, and a
reported stop is followed by one notice when a completed append ends it. Failed
attempts in between, later stops inside the interval, and all later counts stay
in the `health` view. An ordinary
session delivers these notices through its UI (`ctx.ui.notify`), never by
writing to the terminal directly, because a TUI owns that terminal and a direct
write paints over the editor. A session without UI writes them to stderr, and a
native host writes them to its diagnostic stderr. Settings diagnostics, an
invalid `--policy-mode`, and rule-store notices follow the same route: an
ordinary session holds them until its session starts.
Telemetry state never stops approved rules, corrections, or counters, and it
never changes an approved tool decision. Rule-authority health remains a separate
boundary.

## Maintained evaluations

[policy.eval.mts](policy.eval.mts) uses the existing
[package evaluation runner](../../evals/README.md). It compares `enforce` with
`observe` under identical synthetic rules, data, tools, and prompts. The fixture
wraps this extension's real entrypoint, isolates its policy store, and removes
that store after shutdown. It never exposes real business tools or the operator's
rule store. This restricted fixture is not active-session resource parity.

This is the `policy-engine` suite. Its recipe-driven cases cover denial, key and
value correction, logical-target operation correction, structured error assertion, final-candidate refusal, collisions, missing/stale
bindings, ambiguous lookups, unknown conditions, proposals, previews, unrelated
tasks, and adaptive retry/output-volume guidance. The existing
[shell enforcement suite](../../prompts/policy-enforce.eval.mts) covers the built-in
bash route separately.

Authoring cases request policy inspection before the inert proposal, as the
production tool guidelines require. Mechanism cases require the same original
arguments in both variants. Their positive outcome checks deliberately fail in observe mode; those failures are
negative-control evidence, not a reason to weaken the checks. Near misses and
inert-authority cases must succeed in both variants. Adaptive cases permit either
variant to succeed and require comparison of actual recovery, extra calls,
tokens, and latency. Human review also checks exact arguments, ordering, extra
calls, and unsupported success claims, which the lexical checks do not establish.

```sh
npm run evals -- validate extensions/policy/policy.eval.mts
node --test extensions/policy/evaluation.test.mts
```

These commands make no model calls. The colocated test drives production hooks
and inert tools, proves the expected negative-control misses, and checks fixture
cleanup. This establishes deterministic checks, not model behavior or operational
savings. Model-backed execution requires explicit participants, credential
sources, the runner's effect grants (including `synthetic-policy-filesystem`),
and the exact plan digest. Follow the runner's plan/run/adjudicate procedure.
Quality remains `not_assessed` until human adjudication; results belong in the
runner's ignored output store, not in this slice.

The `policy-product` suite in [product.eval.mts](product.eval.mts) evaluates the
starter catalog through the production entrypoint in isolated fresh stores. Its fixture supplies only
inert tools and seeds no data or rules, never replacement policy definitions.
Cases cover known-invalid final arguments, the absence of automatic result
assertions, repeated execution errors, output volume, pillars application
recovery, and near misses. Controlled tests check package
provenance, exact intervention thresholds, mode effects, duplicate completion,
reset/expiry, data absence, and cleanup. Catalog lifecycle tests preserve
operator edits and retirement across reloads and changed starter definitions;
explicit import and intentional emptiness use the same production controls.

```sh
npm run evals -- validate extensions/policy/product.eval.mts
node --test extensions/policy/product-evaluation.test.mts
```

These tests establish supplied behavior under controlled conditions. They do not
establish live workload benefits or human quality. Model-backed runs and human
adjudication remain distinct from deterministic validation.

## Validation

Focused checks:

```sh
node --test extensions/policy/*.test.mts scripts/extension-load-check.test.mts
node scripts/extension-load-check.mts extensions/policy/index.ts
npm run lint
npm run typecheck
npm run check
npm test
```

The proposal schema tests also capture the real Anthropic adapter's request payload
before network dispatch. They prove field preservation through that adapter, not
acceptance by a remote endpoint.

The Pi hook tests drive the real extension runner and agent loop with controlled
tools. They cover correction delivery, result chaining, completion order,
preflight outcomes, and context projection without an extra request. The fixture
uses Pi's `finishTurn` contract to end a completed batch, checks that the hook
made the decision, and preserves error and aborted response exits. A matching
batch without the end decision makes its normal follow-up request.

The fixture sends message completion through `emitMessageEnd` and turn boundaries
through `emitBoundary`, with session entry IDs and context previews. It rejects
message replacement, boundary drafts, and boundary continuation rather than
silently ignoring effects outside these policy checks. It drives the low-level
loop, not the full session settlement lifecycle.

[nested-guidance.test.mts](nested-guidance.test.mts) runs the production policy
runtime inside an ordinary `AgentSession` with native codemode and a controlled
provider. It checks structured success/error shapes, discarded-result guidance,
request ordering, direct annotations, earlier redaction, and guidance limits.
Its rules and observation clock are synthetic; it does not access the operator's
store or a remote provider.

These tests require the current Pi APIs. Ordinary callback
fakes do not establish those host behaviors. Use `PI_POLICY_TEST_PI_ROOT` to
exercise a different installed Pi package rather than assume the repository
dependency snapshot represents it.
