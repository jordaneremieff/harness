# Agent

Agent starts, steers, and observes full Pi Durable conversations. A storage has one
SQLite database and one independent host; its native conversations share that host.
Quitting the ordinary Pi session closes its connection, not its agents' work.
Use [Agent delivery](../../docs/agent-delivery.md) for task ownership, review, and
acceptance, and the [host contract](../../docs/agent-host-contract.md) for wire,
storage, and inspection details.

| Need | Start here |
|---|---|
| Start or correct work | [Controls](#controls) |
| Read or message an agent | [Agent work view](#agent-work-view) |
| Use a dedicated terminal | [Standalone terminal attachment](#standalone-terminal-attachment) |
| Follow an admitted request | [Read peer results](#read-peer-results) |
| Coordinate shared work | [Efforts, presence, and intent](#efforts-presence-and-intent) or [peer threads](#peer-threads) |
| Recover after a stop or host exit | [Recovery and delivery](#recovery-and-delivery) |

## Controls

| Tool | Use |
|---|---|
| `agent_spawn` | Create an agent or resolve a retained `@handle`. A prompt starts work; omit it for idle creation. |
| `agent_brief` | Check and dispatch a structured task. Use `preview` to check without dispatch. |
| `agent_send`, `agent_steer` | Send new work, correct current work, send a report, or schedule a durable input. |
| `agent_work`, `agent_yield` | Declare or finish work in a native agent, or yield an ordinary turn with delegated work outstanding. |
| `agent_abort` | Stop the selected work, or cancel one timer. See [stopping work](#stopping-work). |
| `agent_attach` | Connect to the owner and resume unfinished work without a new prompt. An explicit model or thinking change requires idle state. |
| `agent_configure` | Change an idle agent's name, model, preset, or thinking without a new task. A blank name clears it. |
| `agent_profile` | Read the role and sourced expertise, or update them with `expectedRevision`. A conflict returns the current profile without a change. |
| `agent_list`, `agent_status`, `agent_inspect` | Discover identities, check state and limits, or read retained entries and results without starting a host. |
| `agent_intent`, `agent_collaborate` | Declare your own integration intent or work in a shared peer thread. |
| `agent_fork`, `agent_rewind` | Create an idle fork, or fork before a mistaken entry and submit a correction. Neither reverts files or changes the source branch. |
| `agent_compact`, `agent_reset` | Compact a context or start a new one. See [context continuity](#context-continuity). |
| `agent_command` | Invoke a contributed command, reload registrations while idle, or fork to a tree entry. |
| `agent_place` | Resolve the longest matching directory binding or create one. A prompt starts work. |

Use the exact returned identity or `@handle`, not the display name.

### Default exposure and discovery

`agent_attach`, `agent_place`, `agent_fork`, `agent_rewind`, `agent_reset`,
`agent_configure`, and `agent_command` are deferred. Load one with `tool_search`
before the first direct model call. Agent activates `tool_search` for these
tools unless the session excludes it; see [Codemode](../../docs/codemode.md#enable-the-native-tool).
For SDK setup and explicit tool exclusions, see the [Pi discovery contract](../../docs/pi-durable-harness.md#mcp-and-deferred-tool-discovery).
`agent_compact` and `agent_yield` are model-only. Other supported controls are
callable from scripts; see [Codemode recipes](codemode.md).

### Command surface

`/agent` opens the work view. `help` shows action syntax; Tab completes actions,
exact identities, and retained handles. Actions are `new`, `list`, `status`,
`send`, `steer`, `abort`, `attach`, `fork`, `compact`, `inspect`, `rewind`,
`configure`, `profile`, `command`, `place`, `places`, `unbind`, `reset`,
`schedule`, `timers`, and `timer-cancel`. A target without required arguments,
such as `/agent configure @handle`, opens the target's form in the TUI.
`/agent unbind <area>` removes only the binding. `/id` prints the session ID
and copies it to the clipboard in interactive mode; RPC prints without copying.

### New agent app

On macOS in a Rex pane, `/agent new` without a task opens the Agent app in a float
over the middle of the tab: a native window with a web page that holds the same
options as the terminal form below. The task, the preset and the start kind are in
view; Advanced holds the model and reasoning, name, handle and role, directory and
project trust. `/agent new --terminal` opens the terminal form instead, for a
client that cannot show the Mac's windows, such as a phone; `/agent new --terminal
<task>` starts the task as `/agent new <task>` does. Outside Rex, off macOS,
or while the app is not yet built, `/agent new` opens the terminal form.

The app runs `app-backend.ts` with the Node of the Pi process that opened it, with
that process's agent directory and its `PI_HARNESS_FILE`, `PI_MANAGED_INSTALL_ROOT`
and `PI_AGENT_*` values; a float starts from the login shell and would not carry
them. That
backend speaks one JSON line per message on stdio, split at newline only, and uses
the attached terminal's controller, so creation takes `newAgentRequest` input and runs through the manager
like any operator creation. The Pi session that opened the app is the creating owner,
so the session's footer and working-agents widget include the agent. The first
message goes to the new agent as operator input whose answer stays in the agent's own
conversation; it does not wake the Pi session. Check-ins are not offered, because
such an agent's answer has no session to wake. A directory with undecided project
trust needs an explicit Trust or Do not trust choice.

After Start, the window holds the new agent's conversation: its messages, tool calls
and results by name with a short excerpt, the partial answer while it streams, and
whether it works, idles or waits. A message box sends operator input; "Correct the
current work" sends it as a steer. Stop requests a stop of the current work. New
agent returns to an empty form and stops reading the old conversation. Closing the window leaves the agent working; a start
or message already sent still finishes, for up to 20 seconds. The view reads the
Agent extension's own observation without becoming the writer: the stored
transcript first, then live frames from the agent's host at most about seven times
a second. It keeps up to 400 entries it has seen and shows the last 200 items; older
messages stay in `/agent`. Thinking is not shown. While the host is not live, the
view shows the stored transcript, rereads it every three seconds and follows a
restarted host; a message also restarts it. If the app's backend ends, the view says
so and stops offering Send and Stop.

The app follows the [native app update rules](../../docs/conventions/native-app-updates.md):
interactive starts and `/reload` on macOS compare `<agentDir>/agent-app/AgentApp.app`
with the loaded sources and install in the background, and the footer cell reads
`Agent app update` meanwhile. Build, test and the off-screen check:

```sh
node extensions/agent/native/build.mts build | install [app path] | test
AgentApp --node <node> --backend <backend> --owner <id> --cwd <dir> --check --script <file.js> --out <dir>
```

The check renders the page in a transparent window that ignores the mouse, runs the
script with `window.__agentCheck` (`set`, `choose`, `find`, `preview`, `start`,
`status`, `started`, `runs`, `values`, `conversation`, `send`, `stop`, `snapshot`), and writes `result.json` and
snapshots in both appearances at a wide and a narrow width. Any backend that speaks
the line protocol can serve it.

### New agent form

In the TUI, `/agent new --terminal`, or `/agent new` where the app cannot open,
opens the New conversation form in the editor area. It needs no work view, so it fits
a narrow terminal; `n` in the work view opens the same form. `/agent new <task>`
starts at once with the defaults. The
form offers the creation options of `agent_spawn` and `agent_brief` and checks
them with the same schema and brief checks:

- Task, the first message; empty creates an idle agent.
- Start as: the plain message, or a brief of one kind with its done-when and
  report sections.
- Preset, provider and model, and reasoning. The model list holds the models
  this host can run; typing a family name narrows it. Excluded models show as
  advice; under `enforceRoster` the operator's choice carries the override.
- Name, handle, role, directory, check-in, and trust of the directory's project
  files.

Blank fields keep their defaults: the machine default preset, this session's
directory and no check-in. Runs as shows the model and reasoning that creation
should select. Ctrl+S starts from any field. A refused start keeps every field.
Forking an existing agent stays in that agent's More menu.

### Working agents

While an agent of this session's tree works, a widget above the editor lists it:
agents this session created or sent work to, and the agents they created, indented
under their creators, with model and current tool. Four rows at most; `/agent`
shows the rest. The widget leaves when no agent works. The footer cell keeps the
totals.

### Briefs

Supply `objective`, `endCondition`, and `result`. Add purpose, source facts,
checks, permissions, and restrictions where they change the work. Quote operator
decisions with their source and scope. `kind` defaults to `task`; `lead`,
`review`, `partner`, and `handoff` frame different jobs without granting new
powers. Start each `sources` item with its path or reference. The check verifies
recognised local paths relative to the target's cwd, not contents, lines, or
URLs. Put paths that do not yet exist in `context`. A missing target cwd or
named file refuses dispatch. With `sessionId`, use send or steer fields, not
creation fields. Without it, the brief is the first prompt of a spawn.
The preview shows the checked assignment, not everything the recipient sees.

## Standalone terminal attachment

Ask the session to open the agent in a terminal pane. Give it the agent's identity
or `@handle`; it uses its terminal controls, so you need not pick a terminal or
type a command. Integrations use this terminal-neutral entry point:

```sh
node extensions/agent/terminal.ts [--theme dark|light] [--session <target>]
```

Initial selection is read-only: no prompt, model change, host start, or ordinary
Pi session. Without a target it recalls the last selected identity or shows **New
conversation**. Enter in the message field submits operator input to the native
conversation. Ctrl+J inserts a newline. `/agent enter <target>` changes the target;
`new`, `browse`, `recover`, and `help` open the corresponding forms. Other slash
and bang text stays literal. Quit with `/quit` or Ctrl+D in an empty message field;
that closes the pane and its links, not the work. `agent_attach` is a separate,
explicit host acquisition, as is Reconnect in the work view.

If input is not confirmed, the pane keeps the draft and mode. **Recover input**
restores a target-local unconfirmed draft without sending it. Read the conversation
before resending: loss of a receipt does not prove refusal.

## Agent work view

Use `/agent` or Ctrl+Alt+G from ordinary Pi. Esc leaves the form or view without
stopping work. Tab moves between regions; `/` opens Find, arrows select, Enter
opens the message field, `t` opens Threads, and `x` opens More. PageUp/PageDown
read the conversation or thread; PageUp at the oldest loaded entry asks for more
history. Ctrl+O expands tool output. Thinking starts visible; Ctrl+T toggles it. Browse opens owner
views for history, threads, related efforts, and retained state. Forms keep the
selected target when opened. The ordinary primary keeps its own editor,
transcript, `/restart`, and compaction.

### Running work

The view distinguishes running tools, pending native input, and retained results.
The operator can steer, stop, or reconnect from the selected agent. A stale or
unavailable observation keeps the last observed data with a warning, not live
status. Selecting another agent only changes what you see. Check the exact
identity in the receipt before acting on it.

## Live conversation and history

`agent_inspect` offers bounded `snapshot`, activity, history, branch, literal
search, exact retained entries, and result reads where available. Use returned
cursors as given and keep their selector and filters. Exact entries retain
public provenance but omit protected fields. Native `source: "user"` includes
operator and application input; user-role text alone is not operator authority.
Ordinary observation reads bounded latest-retained ancestry, not a live selected
branch, task queue, or idle state. Use `view: "operator"` with the exact handover
session and snapshot IDs for retained operator source; join fragments in order.
See [transcript pages and inspection](../../docs/agent-host-contract.md#transcript-pages-and-inspection).

## Roster and coverage

`agent_list` searches retained identity, handle, cwd, name, first input and role.
An exact handle comes first; follow `coverage.next` even after an empty page.
`agent_status` with one exact target and `detail: true` reads full selected status;
without a target, it gives a compact overview with coverage. Use `view:
"storage-page"` and its returned backend cursor for one storage; that cursor is
not a discovery cursor. `view: "fleet"` reports sampled machine-local model
selection, usage and attributed failures. Filters select exact provider or
model; missing evidence is not zero, and a failure sample is not provider health.
See the [roster and dashboard contract](../../docs/agent-host-contract.md#roster-publications-and-dashboard).

## Agent collaboration and placement

New work inside a native agent uses a child in the same storage when the cwd
matches; a different cwd starts an independent host. A standing handle selects a
root, and reuse does not start a second one. A creation receipt is provenance, not
permission to control another session's task and not its reply route. Directory
bindings are shared by native and ordinary controls; the longest match wins.

Native input labels describe meaning, not time. `followUp` is the default and
adds work to the current run; `steer` corrects it. Active messages to busy native
recipients enter after the current tool round, not after a single parallel tool
or after the whole turn. A provider retry or compaction adds no placement boundary.
The host labels operator inputs, follow-ups, steers, reports, results, check-ins,
timers and thread notices. A trusted route note names the sender and class; a
note without `replyTo` is an event and requires no answer. Address each answered
request. Interim reports use that request's `replyTo`; final answers route
automatically. Use the current profile when no route note is available, not
creating-owner provenance.

Ordinary-to-ordinary delivery also labels peer origin, sender and class for the
model while the card displays the authored body. Reports ask for no answer;
explicit questions and their replies keep their own text. Ordinary sessions
receive immediate delivery, not native timers. `deliverAt` schedules Durable
input. A pending timer keeps the live storage host from retiring. It cannot
start an exited host. A host opened later admits a past deadline late and
records the lateness. Cancel an input by its timer ID. For dependency
completion, use the result event instead of scheduling a check.

For progress, use `agent_send` with `mode: "report", passive: true`. Ordinary
and native recipients retain the report without starting a model turn. An idle
recipient sees it on its next input. A report with `passive: false` or no flag
keeps the usual wake. Send an active report when someone else must decide or
act. A state note alone does not call attention to a blocker inside its text.
Questions, replies and scheduled sends do not accept the report-only flag.

### Read peer results

Keep `{ sessionId, submissionId, requestId? }` from an answer-bearing brief,
send, steer, or prompted spawn. Use the canonical sender or recipient identity:
`storageId` for a root and `storageId:conversationId` for a child. Creation-only
spawn, reports, thread posts, timers, and ordinary-primary messages are not
native result references. A receipt is admission, not placement, settlement,
model consumption, or acceptance.

An answer arrives through normal delivery, with bounded inline text and an exact
read call when cut. `agent_inspect({ view: "result", ...reference })` reads the
current committed result immediately; it does not wait or acknowledge delivery.
If supplied, selectors must agree. Do not select by display name, latest answer,
or the host's task ID. Read the [native result contract](../../docs/agent-host-contract.md#native-result-inspection)
for bounds and retained request grouping. A successful receipt for declared work
is a passive state note. A direct model-requested result or a separate final
report normally wakes its recipient.

On an immediate `agent_send` or `agent_brief` to a Durable agent, the requester
can set `passiveResult: true`. The target still does the work. The reply
recipient receives a usable successful answer, or a successful final report
for declared work, without a new model turn. The answer, result reference and
read calls remain available. Omission and `false` keep the usual wake.
Every direct result in a shared answer must qualify. A native recipient still
wakes for a result that its open work needs. Failures, empty answers and
independent requests for attention keep their usual delivery. Report mode,
timers, typed questions or replies, and ordinary-primary targets do not accept
`passiveResult: true`. An operator's admission and a stopped recipient keep
their own delivery rules.

For an ordinary session, `agent_status` with `detail: true` shows bounded recent
peer entries, including their recorded wake flag when available. Use
`agent_inspect` activity or history and the returned text cursor to read the
redacted text. Neither a recorded wake nor placement proves the model acted.

#### Result pages

`answerContinuation` pages readable answer text by UTF-16 offset;
`receiptGroup.next` pages the recipient's associated references by `receiptCursor`.
Use each returned call unchanged. Neither cursor advances the other. If the
answer is a state note, `work.finalReport.read` identifies the separate final
report. Follow that call with `finalReport: true` and use its own offsets.
Inspect only the exact evidence the next decision needs; keep synthesis out of
an evidence-only handoff. A reference selects a record, not access to it.

### Declared background work

A native recipient with incomplete routed work uses `agent_work` to register the
original request and the exact admitted results it depends on. `continue`
returns at once. Give a short state note, not the final result. Arrivals resume
work; settlement alone does not close it. An empty dependency list records an
open item without a producer wake. Use `agent_status` to read open items and
outstanding dependencies. Only `complete` closes the item and sends one final
report, `done` or `failed`, to the retained reply recipient. A cut final report
names its exact continuation. See [declared work and final reports](../../docs/agent-host-contract.md#declared-work-and-final-reports).

#### State note of an ordinary session

An ordinary session uses `agent_yield`, not `agent_work`, when only its admitted
delegations remain. It ends the turn with a state note. Results resume the
ordinary session through normal delivery; do not wait in a tool, sleep, or poll
for a peer. See [Agent delivery](../../docs/agent-delivery.md#accept-the-outcome-not-just-the-changes)
for integration and acceptance.

### Stopping work

`agent_abort` stops the selected conversation without deleting its evidence.
The receipt may name still-pending tasks; an observation timeout is not proof of
stop. A plain stop spares spawned children and other background work. Use
`background: true` to include same-storage children and owned work, never other
storages. `timerId` cancels one scheduled input only. `release: true` stops the
selected work and requests host retirement; use separate calls if background work
must also stop. `interrupt` selects one live generation and its exact ordered
queue. A stopped conversation stays quiet until explicit input. See [operator
admission and controls](../../docs/agent-host-contract.md#operator-admission-and-controls).

### Input placement and unplaced notices

`placed` means the input is in the transcript; `unplaced` means it is in the
inbox; `withdrawn` means it is in neither. Report delivery separately shows
`pending`, `parked`, `terminal`, or `admitted`. Check status rather than repeating
an unconfirmed send. When an active input remains unplaced for five minutes, the
host issues bounded notices that name the stuck operation. The notices do not
withdraw inputs. Selectors and typed application input are documented in the
[communication contract](../../docs/agent-host-contract.md#native-communication-provenance).

## Standing agents and expertise

A `@handle` is a retained address, not a proof of availability or suitability.
Resolve it without a prompt, check its stored role, model and current operation,
then send the current task. Keep roles stable, update sourced expertise with
revision checks, and prefer current evidence over saved conclusions. See the
[session-history expert](../../docs/session-history.md) for a worked use.

## Questions between sessions

Use `agent_send` with `expectReply: true` to ask an ordinary primary; it returns
a question ID. Answer with `inReplyTo` and that ID. The asker does not wait or
poll. An unanswered completion or abort yields one notice; a recipient that
yields with delegated work still open can answer when it resumes. A confirmed
ended recipient closes the question unanswered; an unknown or reloading session
is not evidence of an end. A Durable recipient uses its native request result
instead of `expectReply`. Inspection of an ended ordinary session remains
read-only; a historical record is not a live message endpoint.

## Peer threads

Use `agent_collaborate` to discover, create, read, join, leave, post, revise, or
close a thread. A thread records purpose, sourced authority, restrictions,
acceptance, and an optional integrator; only the creator, named integrator, or
operator can revise the frame. An ordinary primary creates a thread in its own
storage by omitting `sessionId`; it need not create an agent. Read the frame
before joining. Members receive passive notices; a post wakes only explicit
`notify` recipients. A notice does not request a reply or grant authority.
Rejoin to replace your own participation statement; reply references name an
exact earlier event. Follow returned cursors to read the retained exchange.
See [collaboration threads](../../docs/agent-host-contract.md#collaboration-threads).

## Efforts, presence, and intent

Per-run awareness covers live same-directory or repository efforts and bounded
cross-repository `sharedWork` or `sharedTopics` matches, with their active threads.
Shared documents or handovers are stronger evidence than shared words. Unknown
liveness and scan omissions are not absence. Use `agent_intent` with `action:
"read"` for current awareness and coverage; fleet or selected status does not
make that requester-relative read.

An agent on a checked-out branch other than `main` sees the local `main` commit
in its effort context. The first observation sets the baseline. A later change
in the same repository adds the new commit at a normal request boundary, even
within a run. It starts no run and requests no rebase. This reads the agent's
working directory, not a branch named in an intent claim, and never fetches.

Publish only your own claim: purpose, next shared acts, quoted authority and the
exact path and branch scope. `scope.fullGate` declares a need for a quiet machine,
not a reservation. A publish receipt carries your published claim and compact
overlap facts (identity, liveness, scope and full gate where known), with a partial
marker if coverage is incomplete. Clear returns your identity and a clear
confirmation, not a fresh awareness scan. Use `read` for broader context. A claim
is neither a lock nor a grant. See [coordination](../../docs/agent-delivery.md#coordinate-with-related-efforts)
for actions when work overlaps.

## Capabilities and project resources

A native host loads Pi settings, extensions, tools, skills, prompts, provider
registrations and project instructions at the target cwd under Pi's trust rules.
Unresolved trust does not grant access to project resources. If activation now
points settings at another release of the runner's own package, the host loads
the copy that started it as a whole. Status distinguishes configured from loaded
sources. An extension without a native contribution or with a failed load is
named, not run through a reduced substitute. See [Durable contributions](../../docs/conventions/durable-contributions.md)
and [Pi resource discovery](../../docs/pi-durable-harness.md#runtime-adoption-and-distribution).

The native built-ins follow the target cwd's effective Pi `defaultTools` after
settings resolution. If unset, use `read`, `bash`, `edit`, and `write`; an empty
effective selection enables none. Pi 1.8.0 treats an empty project list over an
explicit global list as additive, so it keeps that global list. `grep`, `find`, and
`ls` are optional built-ins. The native shell uses that cwd's configured command prefix. Pi's
`images.blockImages` affects native provider requests only: user and tool image
blocks become text notices in the request; stored entries and tool outputs are
not rewritten.

### MCP and deferred tools

MCP exposure follows `mcp.json`. Discovery lists descriptors without declaring
those tools to the model; explicit load declares the selected tools. Direct
exposure starts eagerly. A trusted project may override exposure of a same-named
user server without replacing its transport or authentication; a project entry
with a transport replaces it but cannot add provider authentication. Provider
authentication requires HTTPS except on loopback. Native HTTP transport refuses
when a configured header value does not resolve; it does not send a request with
that header silently missing. Unresolved stdio environment values also refuse.
The error names the server and setting, not the value.

Native hosts use saved OAuth grants and refresh them through Pi's MCP OAuth
facilities. Sign in with `pi mcp login <server>` or `/mcp login <server>` in an
interactive session; the host does not prompt for credentials. Reload the idle
native host to read changed configuration; reloading the primary does not
reload its agents. See [MCP and deferred discovery](../../docs/pi-durable-harness.md#mcp-and-deferred-tool-discovery)
and [connection lifetime](../../docs/agent-host-contract.md#durable-mcp-connection-lifetime)
for negotiation, result conversion and transport lifetime.

### Independent contributed work

Contributed commands may start independent Durable work under the
[independent command contract](../../docs/conventions/durable-contributions.md#independent-command-admission).
Its model and trust come from target-cwd settings, not the caller's model flags.
It sends no automatic answer to the primary. Discover and inspect its retained
owner directly.

## Runtime and identity

A provider session identifier belongs to a conversation and persists across
turns, compaction, reset and host restart. New conversations and forks receive a
new one. Request IDs deduplicate admission; interrupted unsafe tools are not
generally replay-safe. `providerProgressIdleMs` limits silence after the first
provider event when nonzero, independently of the first-event deadline or HTTP
idle timeout. It defaults to zero: safe gaps between provider events differ
across providers. First-event, transport and stuck-host recovery are separate. A stall after partial content keeps that content without automatic
retry. `toolCallMaxMinutes` limits one native tool call. Content refusals and
exhausted retryable provider limits settle the exact submission as unanswered,
with retained details and recovery guidance where recognised. Correct input,
resume, or change the idle conversation's model as appropriate; the host does
not silently substitute one. See [provider session identity](../../docs/pi-durable-harness.md#provider-session-identity).

## Context continuity

Native compaction applies at the next safe native boundary without stopping work
or withdrawing queued input. Supply `instructions` when directing native
compaction; for ordinary self-compaction supply a bounded `summary` that applies
after the completed tool batch. `agent_reset` starts fresh context without
removing retained history, settings, identity or timers, and starts no model
turn. The bounded continuity note stays fixed for its context head: native
compaction and reset, or ordinary compaction. It names outgoing requests routed
back here without a delivered result, unconfirmed admissions and timers, and
native open work that owes a report. It is not a liveness check, a list of
messages to ordinary primaries, or new operator authority. The [continuity tool
contract](../../docs/conventions/continuity-tools.md) defines the bounded controls
available at a capacity stop.

`contextBudgetTokens` is a planning preference, not a cap. A measured crossing
from below can retain a self-notice in the current context episode. A native
run's first budget report to its model-origin reply recipients is passive.
A later response at or above 110% of the budget requests their attention only
after the self-notice enters that context. At 90% of the model window, the
window alert takes precedence. Unknown usage is not a crossing.
Preserve purpose, authority, evidence and unfinished work before another large
read. A native worker without a reachable staffing control gets only its own configured planning budget, or no preference
section if it has none. Presets, exclusions, substitution order and reporting
notes are staffing guidance for callers that can use staffing controls.

## Recovery and delivery

Observation alone does not start an agent host. `agent_attach` and other acquiring
controls resume through the storage owner after the previous writer releases its
lease. A primary restart reconnects; it does not stop independent native work.
While an owner awaits automatic recovery of unfinished work, Agent status and
Work view report the failed host's exit code or signal when this process launched
that host. They do not report the host's error output.
`/restart` passes the terminal's OSC 7577 token to the replacement process when
the macOS initial environment still supplies it; without the token the session
opens, but terminal resume does not register.
Delivery is at least once, with retained reference and source deduplication within
the documented scopes. A read, transport acknowledgement or source receipt does
not confirm placement, model action or task acceptance. Cold delivery can retain
an answer without launching execution. A stopped recipient keeps result context
without an automatic result turn. See the [host contract](../../docs/agent-host-contract.md#explicit-stored-host-acquisition)
for cold delivery, retry, writer evidence, and the limits of recovery.

**Version refusal:** Current code does not migrate version 1 `agent.delivery-page`
documents or `agent.reporter` tasks. A typed page read or append refuses with a
migration error; Pi blocks an old Reporter task with `migration_failed`. The
refused data stays untouched. Use an earlier matching release that owns the V1
format to recover and drain its work. Retire that host before a current host
opens the storage. Draining is not conversion: if V1 pages remain, current code
still refuses them. An older host also refuses V2 pages. Never edit version
markers to bypass the refusal.

A manager that does not match the loaded contract requires a new Pi process;
`/reload` cannot replace it. Incompatible host links and operations refuse rather
than translate old requests. Check the [negotiation contract](../../docs/agent-host-contract.md#negotiation-and-request-envelope)
and [storage host retirement](../../docs/pi-durable-harness.md#storage-host-retirement)
before running two releases against retained work. A source-only rollback does
not undo a change to retained data.

## Execution presets and delegation preferences

Configure `agent.presets` as a map of names to an exact `model` and optional
`thinkingLevel`, `role`, `checkInMinutes`, and `notes`. Names use lowercase words
and digits separated by hyphens. Pi clamps thinking to the selected model's
supported levels (`off` through `max`). Preset role applies only to a new handle;
an explicit spawn role applies to either creation form.

| `agent.preferences` key | Meaning |
|---|---|
| `defaultPreset` | Takes priority for new spawn or place when both `model` and `preset` are omitted. |
| `enforceRoster` | Default `false`. When true, creation refuses off-preset or excluded models/providers unless the caller supplies explicit `model` and `rosterOverride` citing operator direction. It does not govern configure or reuse. |
| `excludedModels`, `excludedProviders` | Exact exclusions. Advisory unless roster enforcement is on. |
| `contextBudgetTokens` | Positive integer planning budget by exact model identity. |
| `quotaSubstitutionOrder` | Presets to consider in order after quota trouble, not automatic fallback. |
| `reportingNotes` | Guidance for delegation and reports. |

For creation, explicit field values beat the selected preset, then operation
defaults. A new agent does not inherit model, thinking, role or check-ins from its
caller. On an unrostered installation, a creation with no model or preset uses
the target workspace's exact saved Pi model when available and permitted by Pi's
`enabledModels`, if set. Without a saved model it uses `enabledModels` only when
the list resolves to exactly one available model without warnings. If a saved or
named model is unavailable, or no safe default resolves, creation refuses rather
than substitutes. Configured Agent presets, roster enforcement and exclusions
rule out this implicit workspace choice. Missing thinking defaults to `off`
before model clamping. The cwd defaults to the caller's directory.
`checkInMinutes` applies when work starts; operator admissions have no default
check-in. Keep or change retained configuration explicitly: handle or place reuse
reports unapplied creation fields; idle configure overlays the selected preset
and explicit fields on retained values. Send selects no model.

Receipts distinguish selected preset, source, model validation, requested and
effective thinking, unapplied fields and diagnostics. Model availability is
checked at selection, not inferred from roster guidance. Declaration refresh and
current preference reads are distinct; idle native reload refreshes registrations.

## Configuration and storage

Use the [machine settings document](../../docs/conventions/extension-config.md)
(`<agentDir>/harness.json`, or `PI_HARNESS_FILE`). Each field resolves environment,
then document, then default. Structured environment values use JSON. Invalid
selected values use safe defaults with diagnostics, not lower-priority values;
invalid explicit tool arguments refuse. Changes follow the apply time below.

| Variable | Meaning |
|---|---|
| `PI_AGENT_DIR` | Pi configuration directory, otherwise public `getAgentDir()`. |
| `PI_MANAGED_INSTALL_ROOT` | Standalone managed install. Otherwise locate the managed `pi` on `PATH`, then the install under Pi's agent directory, and read `current-version` afresh. |
| `PI_AGENT_SESSIONS_DIR` | Agent store root, otherwise `<agentDir>/agent-sessions`. |

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| idleMinutes | `PI_AGENT_IDLE_MINUTES` | number | 5 | reload | min 0; max 35791 | Idle host retirement interval in minutes; zero disables. |
| providerProgressIdleMs | `PI_AGENT_PROVIDER_PROGRESS_IDLE_MS` | number | 0 | reload | min 0; max 2147483647 | Maximum silence between provider events in milliseconds; zero disables. |
| toolCallMaxMinutes | `PI_AGENT_TOOL_CALL_MAX_MINUTES` | number | 120 | reload | min 0; max 35791 | Longest time one native tool call may run in a Durable host, in minutes; zero disables the limit. |
| hostCheckMinutes | `PI_AGENT_HOST_CHECK_MINUTES` | number | 10 | reload | min 0; max 35791 | Interval of the agent manager's check of Durable host processes, in minutes; zero disables the check. |
| stuckHostMinutes | `PI_AGENT_STUCK_HOST_MINUTES` | number | 120 | next use | min 0; max 35791 | How long a host with work that can run shows no storage write, CPU progress or working child process before the host check ends it, in minutes; zero keeps such hosts. |
| checkInMinutes | `PI_AGENT_CHECK_IN_MINUTES` | number | 0 | next use | min 0; max 35791 | Automatic owner check-in interval for model tasks in minutes; zero, the default, arms none. |
| presets | `PI_AGENT_PRESETS` | json | {} | next use | declared schema | Named execution presets with exact model identities and optional creation fields. |
| preferences | `PI_AGENT_PREFERENCES` | json | {} | next use | declared schema | Delegation preferences, default preset, exclusions, planning budgets, and reporting guidance. |
<!-- harness:settings:end -->

Retained state lives under `<store>/durable/`; the catalog locates each storage
but native documents and entries own conversation state. Host endpoints and
writer claims live under `<agentDir>/durable-hosts/`; ordinary channel endpoints
live under `<store>/.primaries/`. Old ordinary agent files remain untouched and
unread. Passive observation does not extend the host's idle period. See
[discovery and endpoint derivation](../../docs/agent-host-contract.md#retained-discovery-and-endpoint-derivation).

## Checks

Run the changed contracts and their direct consumers with `node --test`.
For registration changes use
`node scripts/extension-load-check.mts extensions/agent/index.ts`. The separate
`extensions/agent/host-continuity.test.mts` needs `PI_AGENT_TEST_PACKAGE_A` and
`PI_AGENT_TEST_PACKAGE_B` naming two existing Pi packages of the same version.
Use a fresh `PI_AGENT_TEST_EVIDENCE_DIR` if keeping its output; it overwrites
its evidence files.
