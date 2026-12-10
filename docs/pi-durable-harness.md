# Pi durable-harness track

Pi 1.9.0 supplies the ordinary coding agent and a separate Durable runtime.
Durable owns native conversations, generation, tool tasks, committed state and
recovery. Native operator conversations do not require an ordinary primary. The
Agent extension supplies resources for the working directory, detached processes,
writer claims, controls and delivery. See [session host roles](conventions/session-host-roles.md)
and the [Agent host contract](agent-host-contract.md).

Source basis: the 2026-12-10 review compared the installed Pi 1.8.0 and 1.9.0
manifests, declarations, implementations and release notes, including Chord,
Durable, Codemode, MCP and other runtime dependencies. In package citations,
`dist/`, `docs/` and `examples/` refer to the coding agent unless a peer package
is named. A checkout graph, an installed release and a retained process's loaded
modules are separate facts. Source checks do not establish live provider behaviour, conversion
acceptance or release acceptance. Older runtime trials are dated where cited.

## Release review coverage

<!-- pi-release-reviewed-through: 1.9.0 -->

The declaration is one numeric `major.minor.patch` or `unknown`. Evo reads the
file at the immutable tip of local main (`extensions/evo/release.ts`), not the
working file, installed version or lockfile. Review coverage and push state are
separate. Missing, invalid or unknown coverage requires baseline recovery.

The agent responsible for a Pi upgrade owns intake in a fresh process. The
coordinator advances coverage only with accepted cumulative intake on main.
Review all entries after the prior declaration through the running release,
including separately published dependencies that affect consumers. Resolve
findings, complete useful adoption and run the applicable repository checks.
Without a known baseline, review available cumulative notes in bounded pages
for current effects. Partial intake and targeted work leave the declaration
unchanged. No runtime command writes it. See [Evo release intake](../extensions/evo/README.md#release-intake).

## Runtime adoption and distribution

- `createAgentSessionServices()` supplies resources for the working directory,
  trust, settings, configured providers and extension factories without an
  ordinary session.
  `createAgentSessionFromServices()` constructs that session; `AgentSessionRuntime`
  owns replacement. Resource discovery is not native contribution admission.
  Sources: `dist/core/{sdk,agent-session-services,agent-session-runtime}.js`.
- The extension loader binds `pi-coding-agent`, `pi-agent-core`, AI, TUI and
  TypeBox to the running install, including AI's `/models` alias. The AI root and
  `/compat` resolve to an extension view that includes TypeBox; the published AI
  root does not export it. Durable, Chord, Codemode, MCP and `pi-schema` resolve
  separately. The Agent's installation binding redirects only `pi-coding-agent`,
  `pi-agent-core`, AI and TUI. A peer declaration does not install a dependency. Sources:
  `dist/core/extensions/{loader.js,pi-ai-extension-view.d.ts}`,
  `dist/core/package-manager.js`, `pi-ai/{package.json,dist/index.d.ts}` and
  `extensions/agent/installation-binding.ts`. The harness uses Chord directly;
  coding-agent no longer depending on it does not remove that requirement.
  See the respective manifests.
- SDK sessions explicitly supply needed factories. For Codemode, tool search
  and MCP use `createCodemodeExtension()`, `createToolSearchExtension()` and
  `createMcpExtension()`; the CLI list is not an SDK default. Bind extensions
  so MCP receives `session_start`. Sources: `docs/sdk.md`,
  `dist/{main.js,index.d.ts,extensions/index.js}`.
- `pi update` updates Pi itself; `pi update --extensions` updates installed
  packages. Neither updates the dependencies of an arbitrary checkout or reloads
  a retained process. Keep wildcard Pi declarations and install the current
  lock graph in each affected checkout. Sources: `docs/cli.md#package-commands`,
  `package.json` and `package-lock.json`.
- Only admitted [native contributions](conventions/durable-contributions.md)
  execute in Durable. Admission matches canonical loaded source paths rather
  than extension names. Ordinary-only extensions stay visible as such; no
  hidden `SessionManager` or synthetic ordinary lifecycle runs them. Native
  close callbacks follow host abort and precede storage close. Sources:
  `dist/core/extensions/loader.js` and
  `extensions/agent/{durable-services,durable-runtime}.ts`.

## Native schema package

Use `pi-schema` for all harness schemas. For ordinary `execute`, explicitly
type parameters with pi-schema `Static<typeof Params>`: Pi's `ToolDefinition`
still infers with TypeBox `Static`, which gives `unknown` here. Guard raw or
partial renderer arguments. Pi owns tool argument coercion and validation;
use `compile()` for data boundaries the extension owns. TypeBox refinements,
codecs and `Format.Set()` do not add validation of tool arguments.

`obj()` is closed by default; preserve `opt()` in composed property maps.
`lit()` and `oneOf()` emit `const` and `enum` without a type. Google's
Interactions API (`google-ai-ultra`, `pi-ai/dist/api/google-interactions.js`)
forwards tool parameter schemas without `rewriteConstAsEnum`, so bare `const`
literals and `anyOf` unions of `const` collapse into empty schemas on Gemini 4.
Use explicit typed JSON Schema (`{ type: "string", enum: [...] }`) for all
tool parameter enums and literals. String bounds count code points; preserve any
separate grapheme limit at its owning boundary. `format` is an annotation unless
validators include `./formats`. Sources: `pi-schema/{README.md,dist/builders.d.ts}`,
`dist/core/extensions/types.d.ts` and `pi-ai/dist/{utils/validation.js,api/google-interactions.js}`.

## Pi Durable runtime

### Management and observation

`Harness.open()` takes configured models, registry, storage and environments.
The installed API supplies native root and conversation creation, submission
reacquisition, exact abort, withdrawal of queued input, inspection and watches.
Admission is not an answer; cancelling an observer wait does not cancel the
work. `Conversation.compact()` summarises while work continues and places its
result at a native boundary. `Harness.resume()` enables scheduling; it does
not resume a selected provider stream. Use `Conversation.admit(tx, draft)` to
admit with other writes; standalone `submit()` does not join that transaction.

Use `watchDoc()`, `Conversation.watch()`, `watchTaskGraph()` or the corresponding
synchronous `observe*()` calls for live state. A document retirement is a value
notification (`retired: true`). Watch calls and terminal states are tagged by
`kind`; slow listeners get folded updates. `ConversationView.entries` is a
bounded history window, not model context and not complete history. Use
`Conversation.context()` for context and `Conversation.entries()` or the
transcript interface for older entries. Compaction does not delete those entries.
Sources: `pi-durable/dist/harness/{types,view}.d.ts` and
`pi-durable/dist/session/session.d.ts`.

### Documents and invocation context

`defineDoc()` and `defineDocFamily()` require a `checkpointWhen(value, ops, info)`
predicate. Returning `true` stores the current value as a base; returning
`false` keeps a delta. `info.deltasSinceBase` excludes the current change, and an
predicate that always returns `false` does not bound replay. This policy changes neither
ownership nor stored value version. See the [contribution rules](conventions/durable-contributions.md#rules).

Chord `Context` requires `telemetry`. Public constructors supply a no-op span;
`withTelemetry()` derives a span without changing cancellation or carried
values. Sources: `pi-durable/dist/types.d.ts` and `chord/dist/context/index.d.ts`.

### Tasks, hooks and recovery

- Native tool intent commits before effects. After interruption, rerun requires
  both stored and current replay policy to be `safe`. It is not exactly-once
  execution. A foreground conversation follows its owning task's cancellation;
  persistent work needs its own anchor and reporter. Neither requires a
  separate OS process by itself.
- `afterTool` receives errors the Harness writes as well as executed results.
  Check diagnostics before interpreting either as completed execution. Unoffered
  calls also receive a tool task and `tool_unavailable`. Errors the Harness writes
  drop `structuredOutput`; hooks do not run after the cutoff that protects
  against repeated hook interruption, or on the scheduler's final abort attempt.
- `sleepUntil()` returns after it commits the park, not after the deadline.
  A task can also wait on signals or other tasks; a sleep that waits only for a
  signal need not have an `until`. `Harness.wake()` reports runnable work and the earliest
  deadline; `onWake` lets the host own the alarm. `setTimer()` does not survive
  the invocation. Early signal delivery is retained for its keyed wait.
- A tool park is a flat `kind: "sleep"` or `kind: "wait"` result. `execute()`
  re-enters with `api.wake` and `api.checkpoint`; a parked tool's `cancel()`
  can clean up external work. A wrapper cannot invent a park the base tool did
  not return. Use explicit keys to reconnect nested calls and tasks after wake.
  `executeTool(..., { wait: false })` returns a task ID and a result reader.
- Native post-tools placement follows the whole round. `afterTools` and
  `onYield` can request hook tasks that belong to the generation. `onYield` can
  hold the final boundary open; queued user input or reset takes precedence over
  continuation.
  No input placement occurs inside a running tool call, provider retry or
  compaction. `onAbort: "keep"` retains queued input through a conversation
  abort; exact `Submission.abort()` still withdraws it.
- `restartLimit` exhaustion ends work rather than parking it. Tool results
  retain `restart_limit`; compaction records `compactionFailure`; generation can
  record `runFailure`; extension tasks fault. A model request interrupted by
  host loss counts against retry. Clean close does not count as a crash.
  `afterFailedRun` defaults to `keep` for queued inputs. `durationMs` measures
  time from the task's first start to settlement, including parks and recovery,
  not just time inside `execute()`. `LiveDoc` generation and compaction `retry`
  objects record `{ from, at, error }` so joining clients can compute elapsed
  backoff. `planSystemEntry()` writes minimal section and tool patches while
  keeping existing section and tool order stable until the next baseline.

Sources: `pi-durable/dist/types.d.ts`, `pi-durable/dist/harness/types.d.ts` and
`pi-durable/dist/harness/{tool,generation,inbox,parks,scheduler,submissions}.js`.
These primitives do not establish adoption by a particular extension.

### Durability limits

- Watches can show deferred output before Storage receives it. It reaches
  Storage with the next commit that reads `pi.live` or within
  `settings.progress.persistWithinMs` (default 1,000 ms). `observeCommits()`
  receives stored commits only. A crash can lose held progress and leave no
  aborted entry or usage record before the first stored commit.
- `HarnessOptions.readOnly` does not recover running tasks and rejects writes
  before they reach Storage; it refuses `resume()` and scheduling. It cannot
  make an earlier writable storage open read-only. JSONL has its own read-only
  open; the Agent instead opens a disposable SQLite capture.
- A storage failure closes the Session, fails watches and surfaces a tagged
  `storage_failed` report. A `StorageRequestError` from a read only rejects that
  request; the same error from `commit()` or `mintId()` fails the Session. Do
  not retry a failed Session or project it as empty. SQLite WAL with
  `synchronous = NORMAL` does not guarantee survival after power loss. Neither do
  JSONL sidecar flush order and optional fsync establish universal tail survival.
- When compaction at the blocking threshold fails, generation ends with
  `model_error` rather than submitting the oversized request. The last compaction failure
  stays in `pi.live` until a successful summary. Context and document cache
  bounds do not bound retained storage.

Sources: `pi-durable/dist/{session/session.{d.ts,js},storage/jsonl/storage.js}`,
`pi-durable/dist/harness/{types.d.ts,generation.js,tool.js}` and
`chord/dist/sqlite/node.js`.

### Provider session identity

Durable commits one UUID per conversation and uses it as the provider session
ID for generation and compaction. Turns, retry, reopen, reset and model
selection reuse it; children and forks receive distinct IDs. Close releases
local `pi-ai` resources, not the retained identity. Transport and sampling come
from configured model services; a transport timeout is not a generation retry
budget. Provider selection and local credentials do not establish remote health.
Sources: `pi-durable/dist/harness/{provider,generation,compaction,harness,view}.js`
and `extensions/agent/{durable-services,provider-models}.ts`.

### Live transport

Chord v2 owns typed calls, cancellation and watchable state. The harness Unix
adapter admits peers of the same user and owns framing, byte bounds and close. Chord 1.9.0
uses wire protocol 5 (bumped from 4 for `hold.rebind`) and refuses a different
protocol at `hello`; equal wire versions alone do not establish compatibility.
Named ticks enter the contract normal form even when empty, so the fingerprint
changes without a change to the Agent's plain method membership. The Agent uses
a direct link, not a worker route. Follow the [wire contract](agent-host-contract.md#chord-wire-contract)
and [operation identities](agent-host-contract.md#current-operation-identities)
for the harness negotiation rules. Sources: `chord/dist/{contracts,link,data/errors.js}`
and `transport/{endpoint,unix-link}.ts`.

### Storage host retirement

The Agent owns exclusive writer claims, detached host lifetime and supervision.
Passive connections alone do not own native work. Active tasks, deliveries,
controls and observations can hold the host. Cold reads open only a disposable
capture and leave the source store without a writer. Clean retirement is not crash
recovery. See [runtime and identity](../extensions/agent/README.md#runtime-and-identity)
and [observation versus acquisition](agent-host-contract.md#no-start-observation-versus-acquiring-controls).

Retained Pi processes and the hosts they start keep the code and installation
they loaded, including hosts started after settings switch to a new snapshot.
Keep those source and dependency bytes intact until consumers finish or restart
at an owner-agreed boundary. Source and installed dependencies form one
activation unit. A changed native contribution can change an operation identity
without a dependency bump; a mismatch refusal contains skew, it does not settle
the transition. See [activation](conventions/worktrees.md#activate).

Pi caches extension factories in-process; a fresh SDK session alone does not
reload them. An idle resource reload clears that factory cache but does not
replace process-level objects, retained managers or workers. Verify actual
behaviour through the intended registered surface. If a retained object still
owns execution, use a fresh host that loads the candidate. Sources:
`dist/core/extensions/loader.js` (`clearExtensionCache`, `useExtensionCacheCwd`),
`dist/core/resource-loader.js` and `extensions/agent/version-contract.ts`.

Before a switch that changes storage or wire contracts, settle old writers and
consumers and take a consistent copy. Do not reopen an operator store with a
writer that converts it unless the operator's authority covers that conversion.
A read-only request does not authorise it. Use a matching release against an
isolated copy for read or export. The [recovery procedure](conventions/worktrees.md#recover)
protects later writes before any live restoration. See
[store versions](#store-format-and-retained-task-versions).

### Store format and retained task versions

Checked against Durable and Chord 1.9.0 on 2026-12-10.

- `SqliteStorage.open()` converts schema 1 or 2 to 3 on writable open, even
  when no task resumes. Schema 3 stores task kinds, submission request IDs,
  document kinds and document keys as plain text. Migration validates indexed
  strings before conversion in one transaction; an indexed NUL or lone
  surrogate escape refuses it. Direct reads reject malformed indexed strings
  without failing the Session. New document keys normalise lone surrogates;
  empty keys and NUL are refused. Request IDs also refuse lone surrogates.
- Cold observation opens SQLite only on a copy. A 1.7.0 writer
  cannot reopen the converted store. JSONL stays at format 1; unchanged format
  does not imply compatible task replay.
- Stored task versions are independent of SQLite schema. `pi.tool` is version
  4, `pi.generation` version 3, `pi.live` document version 3, and
  `CODEMODE_MODULE_VERSION` is 2; all retain their version numbers from 1.8.0.
  Older task definitions cannot resume newer tasks (`task_too_old`). Pi owns
  the version migrations. The harness supplies no compatibility reader for
  older hosts.

Sources: `pi-durable/dist/{ids.js,storage/sqlite,codemode/codemode.js,harness/{tool,generation,live,scheduler}.js}`
and `chord/dist/sqlite/migrations.js`.

## Native codemode composition

Durable publishes its own `./codemode` and `./tool-search` factories. Native
Codemode uses a public sandbox and native nested tasks, not an ordinary shadow
session. It journals delivered results and reattaches keyed nested calls on
replay. Changed modules or sandbox fingerprints, divergence and expired deadlines
end replay. Nested calls independently apply their replay policies.
`DEFAULT_CODEMODE_INLINE_BUDGET` is `0`, so the `codemode` prompt section lists
what offered tools resolve to in scripts, script-only tool names, and one-line
namespace summaries while scripts look up APIs with `api(...)` (or
`discoveryCatalog(agent)` for subagent pre-discovery). `mode: "only"` still
lists hidden direct tools with their declarations regardless of budget.
`searchTools(query, { namespace })` omits the namespace's own description and
instructions so words shared across every tool do not inflate matches. Case- and
punctuation-relaxed tool member names resolve when unique.

| Result field | Recipient |
|---|---|
| `output` | Bounded model content |
| `structuredOutput` | Program data validated by `structuredOutputSchema` |
| `details` | Presentation metadata |

A schema-bearing error with a value resolves to that value in script; inspect
its error fields. Without a schema, a nested call derives its value from bounded
output and rejects on a tool error. Neither `details.structuredContent` nor the
ordinary `outputSchema` publishes a native program value. Successful nested
values do not place info diagnostics in model context; a contribution that
requires model-visible follow-up writes it through a native boundary. See the
[contribution convention](conventions/durable-contributions.md).

`callers`, `deferred` and conversation `modelTools` separate model declaration
from nested reachability. `Agent.tools`, `Agent.callable` and `Agent.deferred`
expose different sets; a model-only control remains outside scripts. Native
nested calls use validation, hooks and parent-call events. Native validation
keeps the original call, rejects `argumentsError` and coerces arguments with
`pi-schema`. Do not insert a second validator in front of it. Policy checks a
native nested call through `Agent.callable`; ordinary nested `ctx.executeTool()`
uses the ordinary `tool_call` and `tool_result` pipeline. The ordinary
`before_agent_start` hook supplies guidance before selection, not interception
of the selected call. See `dist/core/nested-tool-calls.js` and the
[Policy contract](../extensions/policy/README.md).

Native namespaces come from the first selected extension that supplies the tool,
via `Extension.namespace`. Unlike ordinary namespaces, native namespaces do not
have aliases. A namespace can appear before its deferred tools are ready. The
native sandbox acquires a worker synchronously; the release callback runs on
construction failure or worker exit, not result settlement. The Agent queues
admission and shares Pi's `PI_CODEMODE_MAX_WORKERS` setting; see [Codemode](codemode.md#native-execution-boundaries).

Sources: `pi-durable/dist/{codemode,harness/{types.d.ts,tool.js,generation.js}}`,
`pi-codemode/dist/{types.d.ts,runtime/host.js}`, `pi-ai/dist/utils/validation.js`
and `extensions/agent/codemode-admission.ts`. Codemode's [script guide](codemode.md)
owns script usage; the Agent's native read adapter calls the selected
coding agent installation's public read tool. Durable publishes separate
image fit and processor exports; that adapter does not select an image backend.
See `pi-durable/package.json`.

## MCP and deferred tool discovery

- `codemode` exposure is the default. Its deferred tools are neither direct
  model declarations nor inline Codemode listings; scripts discover them with
  `api(...)`. `direct`, `deferred` and `hidden` give different model and script
  reachability. Connected MCP servers appear in the `codemode` section and
  unconnected ones in `mcp_servers`; neither summary replaces full namespace
  instructions. A `direct` MCP tool whose input schema fails
  `isMcpInputSchemaDeclarable()` (provider-rejected parameter names) is demoted
  to codemode-only so it does not fail every model request. Ordinary aliases
  participate in namespace discovery, not in raw `mcp__<server>__<tool>` names.
- Connections start in the background. Direct calls have a bounded startup wait;
  orchestrators declare `reachesTools(input)` so MCP waits for the relevant
  servers. Codemode discovery and tool search reach all servers. Giving a
  replacement tool the same name does not give it the readiness contract.
- Shared pi-mcp configuration and result helpers implement schemas, name
  normalisation, structured-content references and model projection. Model
  text limits do not truncate the script result. Without a schema, MCP
  structured content is `unknown`. Resource listing is on demand. Exposure,
  trust, authentication and cancellation remain host responsibilities.
- Explicit `protocol: "2026-07-28"` selects stateless discovery. Negotiation
  otherwise tries `initialize`, then `server/discover` after rejection. With
  omitted protocol, stdio refusal or exit during that discovery permits one
  fresh process; timeout, explicit `auto` and HTTP do not. Native stateless
  tools refresh on supported catalogue notifications and resubscription.
- The native parser strips a leading UTF-8 BOM and does not treat a top-level
  `$schema` as a server. Untrusted project files stay unread. Trusted project
  selections override the exposure and enabled state of a server with the same
  name; full definitions replace the global server.
  Both hosts refuse `auth.provider` on non-loopback HTTP before credential read.
- The native host uses pi-mcp OAuth with `refreshOnly`; interactive sign-in
  stays in ordinary Pi. Both automatic refresh owners use the same per-server
  lock; the native owner rereads under that lock and persists conditionally so
  a newer token or committed logout is not replaced. Detected loss before
  dispatch prevents the exchange. Close waits for an admitted rotation to
  persist and prevents an exchange still awaiting ownership. Ordinary sign-in
  and logout do not take the refresh lock; a stale ordinary whole-file save is
  still possible.

Sources: `docs/mcp.md`, `dist/extensions/mcp/{index,tools,runtime,oauth}.js`,
`pi-mcp/dist/{client,config-schema,model-content,result-schema,oauth/flow}.js`
and `extensions/agent/{durable-execution,mcp-auth}.ts`. These are source
contracts, not a new external-service or OAuth trial.

## Current ordinary-session contracts

- `SessionManager` owns retained history. Context edits change a branch
  projection without rewriting raw entries; `agent.state.messages` is a cache,
  not a restore API. Use bounded ancestry reads through `getEntry()` when a
  visit bound matters. Whole-branch, tree and session-list APIs provide no such
  bound. Inspect foreign session files through bounded read-only capture,
  not writable `open()`.
- `SystemMessage` entries carry prompt sections and tool declarations. Make
  edits in `context_with_system` and keep system entries in place. Changing the
  list returned by `context` causes Pi to merge system entries into one leading
  message, which invalidates prefix reuse when sections or tools changed later
  in the transcript. A forced run prompt applies after the hook.
- Both user prompts and idle custom messages with `triggerTurn: true` run
  `before_agent_start`. Check `messageType` before reading user-only fields.
  Returned guidance enters the first provider request. Startup counts as busy
  through awaited hooks; an abort reaches the run once generation starts.
  `sendUserMessage()` returns `void`; command return does not prove preflight,
  cancellation or settlement. Commands that start no run emit no `agent_settled`.
- `turn_end` and `agent_before_settle` accept boundary drafts; `agent_settled`
  is notification-only and exposes `aborted`. Queued and natural work still
  take their normal paths. Steering reaches the next model-call boundary;
  follow-up waits until work ends. Quiet messages do not split a tool call from
  its result. Custom renderers change presentation, not model content or
  authority. Preserve routed identity and receipt evidence.
- `SessionManager.open(path)` retains that file. New sessions, forks and clones
  use the active cwd's default unless a custom directory was supplied. Use
  `getCustomSessionDir()` on relaunch rather than promoting an effective default
  path to a custom directory.
- `pi.appendUsage()` records cost outside the transcript. It is not a ledger
  for imported native-agent costs: native and ordinary usage have different
  keys, and delivery follows `replyTo`, not creation lineage. See
  [Agent cost scope](../extensions/agent/README.md#roster-and-coverage).
- Ordinary reload refuses an active response or compaction, retains the session
  file and replaces extension bindings and subscriptions. Native reload separately
  requires idle storage and closed observers. Resource discovery and loading
  do not prove selection; after reload verify actual execution, not just updated
  descriptions. `ExtensionAPI.on()` returns an unsubscribe function.

Sources: `docs/{extensions,session-format}.md`,
`dist/core/{agent-session,session-manager,agent-session-runtime,usage-totals}.js`,
`dist/core/extensions/{runner.js,types.d.ts}` and
`extensions/agent/{durable-runtime,restart}.ts`.

Use the [installed Pi controls](architecture.md#native-pi-controls) for summary
limits, cache warming, notices and settings. Model catalogs distinguish chat,
classifier and image models; the virtual selection and physical dispatch model
are separate. `ProviderModelConfig` supports `label`, `rank`,
`samplingParamsByThinkingLevel`, and classifier `compat`. `pi.getAllTools()`
reports each tool's `outputSchema`. The `google-ai-ultra` subscription provider
uses the stateless `google-interactions` API (`:createPerUserQuota`) with a
shared monthly allowance. A reported cost is not necessarily provider-billed.
Use Pi's retry and overflow classifiers; a provider response hook can see an
error or a retry, not necessarily a completed run. Sources: `docs/{virtual-models,subscriptions,custom-provider}.md`,
`dist/core/model-runtime.d.ts`, `dist/core/extensions/types.d.ts`, and
`pi-ai/dist/{api/google-interactions.js,utils/{retry,overflow}.js}`.

## Terminal rendering boundary

Pi TUI `Component.render()` returns `readonly string[]`. Copy before mutation,
including lines returned by `super.render()`; containers reuse unchanged arrays.
Overlays render at their configured width and are not constrained layout roots.
Use injected `keyText()` and `keyHint()` to respect current bindings, and
`decodePrintableKey()` for printable input patterns. `ToolRenderContext` exposes
`durationMs` and `outputPad`. OSC 7501 status, including blocked dialog state,
describes the terminal program, not accepted task completion. Sources:
`pi-tui/dist/{tui.d.ts,tui.js,keys.d.ts}` and `dist/core/extensions/types.d.ts`.

## Terminal program resume

Interactive Pi reports OSC 7577 only with a terminal-supplied token, which Pi
removes from the environment inherited by its children. The command identifies
a session by ID in its session directory or by file path outside it, and includes
custom directories and the applicable resource/restriction flags. Extension
flags are not resume flags. The terminal applies its own trust rules.

The Agent's `/restart` passes the original token to the replacement if the
macOS initial environment still supplies it. Without the token, the session
opens but terminal resume does not register. See [restart and continuity](../extensions/agent/README.md#recovery-and-delivery)
and [Rex program resume](../extensions/rex/README.md#program-resume). The isolated
2026-11-28 trial used Pi 1.7.0 and Rex 0.1.0-preview.25, not a live operator
server. Current command form checked in 1.8.0 `docs/terminal-setup.md` and
`dist/modes/interactive/{interactive-mode,program-resume-reporter}.js`.

## Refresh

After each Pi upgrade and before a host-dependent decision, identify the
published release, active installation, checkout graph and retained processes
separately. Compare installed defining files and review affected consumers;
include the Durable, Chord and MCP release notes where their contracts matter.
Carry a source claim forward only on evidence from unchanged files or inspected
changes. Replace stale claims and name unavailable layers without renewing
verification dates by inference.

If a store format changes, compare the new writer on isolated retained data and
check the old reader. If the wire protocol changes, test both directions.
Neither trial authorises a live conversion or replacement. Follow the
[development workflow](conventions/worktrees.md) for release checks and the
process switch; leave raw evidence outside tracked repository paths.
