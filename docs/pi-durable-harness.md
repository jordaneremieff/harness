# Pi durable-harness track

Pi 1.8.0 supplies the ordinary coding-agent host and the separate Pi Durable
runtime. Ordinary sessions retain their ordinary host. A native operator
conversation does not require an ordinary primary. Durable owns native agent
conversations, generation, tool tasks, committed state, and recovery. The Agent
extension supplies cwd-bound resources, process ownership, controls, and delivery.
The [session host roles](conventions/session-host-roles.md) and
[Agent host contract](agent-host-contract.md) define that composition.

Source review date: 2026-12-06. The comparison from 1.7.0 to 1.8.0 covers
package manifests, installed JavaScript and declarations in `dist/`, release
notes and the harness consumers of changed contracts. It includes Chord,
transitive telemetry and the new image processor dependency. It excludes
source maps, bundles and assets. A checkout graph identifies installed files,
not a registry tag, upstream Git ref or retained process.
Release-note coverage is not package-wide runtime parity.
Dependency installation does not replace modules in retained processes.
Source inspection does not establish live provider behavior, conversion
acceptance, or cumulative release acceptance. The release declaration records
acceptance separately.

Earlier dates identify historical checks of the named contracts. Unchanged
source carries a source claim forward; a comparison does not repeat an earlier
runtime trial.

## Release review coverage

<!-- pi-release-reviewed-through: 1.8.0 -->

This declaration records the latest Pi release through which the harness
completed cumulative release intake. Its value is a numeric major.minor.patch
version or `unknown`. Targeted contract checks, dependency installation, and
checkout versions do not establish that coverage.

Evo reads the declaration from the tip of local main, by immutable commit.
Dirty files and provisional declarations do not suppress intake. Review coverage
and the push of main are separate facts: a declaration committed on local main
counts whether or not main is pushed. Missing evidence or an
invalid declaration requires baseline recovery, not substitution of an installed
version or lockfile. The reader is `extensions/evo/release.ts`.

The coordinator owns advancement. Review every cumulative changelog entry after
the prior declaration through the running release. Include separately published
runtime dependencies when their contracts affect consumers. Resolve findings,
complete useful adoption and required repository checks, and accept the whole
range before changing the declaration. The commit on main includes it only with
completed adoption. Report publication as its own state. Partial or failed intake
and unrelated directed work leave the declaration unchanged.

When complete prior coverage is unknown, read available cumulative release notes
in bounded pages and assess current effects. Superseded behavior is evidence of
change, not a requirement to recreate it. Only completed adoption establishes
the first numeric declaration. No runtime command writes the declaration.

## Checked source boundary

Unqualified `dist/`, `docs/`, and `examples/` paths identify the coding-agent
package root, except in paragraphs that explicitly name another package.
Package-prefixed paths identify separate package roots. A checkout dependency and a running-install peer are different sources.
A manifest does not identify another process's loaded modules.

| Source | Current contract |
|---|---|
| Coding-agent | The ordinary root and `./rpc-entry` remain public. It depends on agent-core, AI, Codemode, MCP, pi-schema, TUI and TypeBox. |
| Agent-core | The root and package metadata remain public; no AgentHarness lane runtime is published there. It depends on AI and pi-schema. |
| AI | The root and subpaths for compatibility, models, providers, APIs, OAuth, session resources and utilities are public. AI depends on pi-schema and telemetry, not TypeBox. The extension loader aliases the AI root and `./compat` to its view with TypeBox types. |
| Durable | The root, environments, tools, codemode, tool-search, image processing, storage adapters and testing are public. Beside `./images/fit` and Photon it now exports `./images/pi-images`, with Node and Cloudflare entry points. It depends on Chord, AI, Codemode, pi-images, pi-schema and telemetry. |
| Chord | The root exports Chord v2. Context, JSON, watches, delta, SQLite, telemetry ingest and storage, HTTP, workers, plugins, app, sync and client surfaces have explicit subpaths. It depends on pi-schema and telemetry. esbuild, React and ws are optional peers. The Chord API generation and the wire protocol number are distinct. |
| pi-schema | The root and `./formats` are public. No runtime dependencies. |
| Codemode | The root and Cloudflare, declarations, portable, source and worker subpaths are public. It depends on quickjs-wasi. |
| MCP | The root, `./oauth`, `./testing` and `./config-schema` are public. It depends on cross-spawn and pi-schema. |
| Telemetry | The root, `./render` and `./testing` are public. No runtime dependencies. |
| TUI | The manifest uses `main` and `types` for the root, with no `exports` map. It depends on get-east-asian-width, marked and marked-cjk-friendly. |
| pi-images | Durable depends on this separately versioned WebAssembly image processor. The harness does not import it or select an image backend. The Agent's native read adapter calls the selected coding-agent installation's public read tool. |
| Coding-agent dependencies | Chord is not its dependency. Durable still depends on Chord; this does not remove the harness's direct Chord requirement. |
| Removed packages | Pi Client, Pi Protocol, and Pi Server served the removed experimental runtime and are no longer released. Their old transport is not a current integration surface. |
| Loaded processes | Unknown unless that process reports its descriptor or its resolution is directly observed. |

These are defining manifest/declaration checks, not package-wide runtime parity.
The manifest retains wildcard Pi declarations. The lockfile records one resolved
graph, not a supported-version ceiling. Each affected checkout requires `npm ci`
after a lockfile update; worktree source synchronization does not install it.

### Verification coverage

The current-source review separates these layers:

- Published files and installed defining declarations establish available APIs.
- Durable adds image processor exports; MCP adds its configuration schema.
  Agent-core, pi-schema and telemetry have unchanged `dist/` JavaScript and
  declarations. The ordinary host, AI, TUI, Codemode, MCP, Durable and Chord
  have changed implementations. An unchanged export map does not establish
  unchanged behaviour or call signatures.
- Changed-source inspection establishes the changed contracts described below.
  It does not establish complete OAuth flow or Codemode replay behavior.
- Controlled owning-layer tests establish only their exercised setup.
- Interactive behavior, external services, crash recovery, and retained consumers
  require their own evidence; one successful layer does not establish another.

The source review does not repeat earlier terminal, OAuth, provider-cache,
power-loss, or every host-lifecycle trial. The owning slice READMEs and normal
regressions retain those boundaries. The Agent's process transport, native
codemode adoption, and exact operation identities require the composed host
checks before activation. Source release labels are not acceptance evidence.

## Targeted management-contract refresh

The installed coding-agent and Durable expose distinct management surfaces:
- Installed `pi-durable/dist/harness/types.d.ts` defines native root creation,
  conversation creation, submission reacquisition, exact task abort, queued-input
  withdrawal, task inspection, and watches. Its `Conversation.compact()` contract
  summarises while work continues and places the result at a native boundary.
  These APIs support direct native operator sessions without an ordinary primary.
- Installed `dist/core/agent-session-services.d.ts` separates cwd-bound resources,
  settings and model services from ordinary session construction. Creating these
  services is not a passive configuration read or proof that every ordinary
  extension has native execution support.
- Installed `docs/cli.md#package-commands` defines `pi update` for Pi itself and
  `pi update --extensions` for installed packages. These remain separate from
  dependency refresh, release intake, promotion and a safe process/source switch.
- Installed `HarnessOptions.readOnly` opens a Harness as a viewer of a session
  another process drives. Open leaves running tasks as committed, every commit
  with writes rejects with `ReadOnlySession` before it reaches Storage, and
  `resume()` and calls that run tasks reject. Ordinary inspection without this
  option does not give equivalent write protection.

Complete release intake remains with [Evo](../extensions/evo/README.md#release-intake).
Targeted checks alone do not advance the release declaration. Accepted intake
on local main and remote publication are separate. The [development workflow](conventions/worktrees.md) owns
checks and publication hygiene.

## Pi 1.5 host transition contracts

Checked on 2026-11-02 against the installed Durable 1.5.0 declarations and
release notes. Durable 1.5.0 changes these contracts together; the harness
adopts them as one host transition with no compatibility path for 1.4.0:

1. **Observation contracts.** `Session.documentState()`,
   `Conversation.viewState()`, `Harness.taskGraph()`, and `watchEvents()` are
   removed. Consumers use `watchDoc()`, `Conversation.watch(context, window?)`,
   `Harness.watchTaskGraph()`, and the synchronous `observeDoc()`,
   `observeConversation()`, and `observeTaskGraph()` observers. Watches use
   Chord's `WatchHandle`: a listener receives a tagged `WatchCall`
   (`{ kind: "value", value, ops, retired }`), and `WatchEnd` is tagged by `kind`
   (`stopped`, `aborted`, `ended`, `listener_error`, `failed`). Commits that arrive
   while a listener runs fold into one call. A document watch follows its address
   and reports retirement as `retired: true` rather than ending.
   `ConversationView.entries` is a bounded window over the fork-aware history
   (`ConversationWindow`, default 50 to 100 entries), not the active context.
   `Conversation.context()` supplies model context; `ConversationTranscript` and
   `Conversation.entries()` page older entries. The Agent's observation, host,
   and runtime consumers preserve transcript coverage and cancellation rather
   than treat a window as complete history.
   Sources: `pi-durable/dist/harness/{types,view}.d.ts` and
   `pi-durable/dist/session/session.d.ts`.
2. **Hooks for host-written tool results.** `afterTool` runs on every result a
   tool task writes, including the error results the Harness writes itself:
   `tool_unavailable`, `invalid_arguments`, `blocked`, `interrupted`,
   `restart_limit`, `aborted`, and `abandoned`. The diagnostic code tells them
   apart. Such a result never keeps `structuredOutput`, and `call.arguments` is
   what the model sent. Policy's result processing and the Pillars observation
   and assessment hooks check `result.diagnostics` before they treat a result as
   completed execution. A call to a tool its request did not offer gets a
   `pi.tool` task flagged `unoffered: true`, settles `tool_unavailable`, and also
   reaches `afterTool`. Sources: `pi-durable/dist/harness/{types.d.ts,tool.js}`.
3. **Live progress versus stored commits.** Partial answers and running tool
   output are deferred commits: watches see them at once, and Storage receives
   them with the next commit that reads `pi.live`, or at the latest after
   `settings.progress.persistWithinMs` (default 1,000 ms). `subscribeCommits()`
   is replaced by `observeCommits({ advance, end })`, which returns
   `{ detach() }` and receives only stored commits. Live progress uses watches;
   commit observers serve stored publication only.
   Source: `pi-durable/dist/harness/types.d.ts` (`ProgressPolicy`).
4. **Interrupted work.** A task cut off `settings.restartLimit` times in a row
   ends instead of parking. A tool call ends with an error result (diagnostic
   `restart_limit`), a compaction fails into `pi.live.compactionFailure`, a
   generation ends its run with `pi.live.runFailure` reason `restart_limit`, and
   an extension task ends `faulted`. A model request in flight when the host died
   counts as a failed attempt under `settings.retry` and can end the run
   `interrupted`. `Harness.retryTask()`, the `restart_limit` blocked reason of
   `TaskInspection` and `TaskGraphNode`, and the `task_parked` report are
   removed. Inspection and result delivery preserve the failure reason; the
   host does not resubmit work automatically.
   Sources: `pi-durable/dist/{types,harness/types}.d.ts`.
5. **Tagged ends and reports.** `SessionEnd` (`Session.closed`,
   `Harness.closed`) is `{ kind: "closed" }` or `{ kind: "failed", error }`.
   `HarnessOptions.onReport(report)` takes one `Report` tagged by `kind`, with
   `session_failed` renamed `storage_failed`. `DocumentCommitChange`,
   `FileChange`, `ReportFrom`, and `TaskInspection.state` are also tagged by
   `kind`. Source: `pi-durable/dist/types.d.ts`.
6. **Run failures.** `pi.live.runFailure` records why the newest run ended
   without an answer. See [current retained versions](#store-format-and-retained-task-versions)
   for the task and document version boundaries.

### Native schema package

The 1.8.0 manifest and byte comparison with 1.7.0 confirm the public entry
points and unchanged dist sources of `@earendil-works/pi-schema`. It supplies
plain JSON Schema builders (`str`,
`num`, `int`, `bool`, `nul`, `unknown`, `lit`, `oneOf`, `obj`, `opt`, `arr`,
`tuple`, `map`, `union`, `nullable`, `bytes`, `bigint`, `unsafe`, `recursive`),
a `Static` type, and
`compile(schema, options)`, which validates JSON Schema drafts 2020-12 and 7
without code generation. A `Validator` supplies `check` and `errors` with JSON
Pointer paths; `validate` returns a non-coercing result. `{ coerce: true }` adds
`coerce` and `parse`. Format checks are
in the optional `./formats` export. The package has no runtime dependencies.
AI, agent-core, Durable, and Chord depend on it. Sources:
`pi-schema/{package.json,README.md,dist/builders.d.ts}` and
`{pi-ai,pi-agent-core,pi-durable,chord}/package.json`.

All harness-owned schemas use pi-schema, including ordinary tool `parameters`
and `outputSchema`, native tools, stored artifacts, host protocols, policy data,
profiles, tests and fixtures. Use public builders and `Static`, `Schema` and
`JsonSchema`; use typed plain JSON Schema for constructs the builders do not
express. TypeBox remains only as Pi's own dependency, not a harness dependency
or schema-authoring API. No facade, dual implementation or pre-1.5 fallback
belongs in the harness.

Ordinary `ToolDefinition` still imports `Static` and `TSchema` from `typebox`
(`dist/core/extensions/types.d.ts`). Its parameter constraint accepts pi-schema
objects, but TypeBox `Static` infers `unknown` for them. Explicitly type each
ordinary `execute` parameter with pi-schema `Static<typeof Params>`. Renderers
receive `unknown` and use guards for raw or partial arguments; they do not cast
those arguments to validated input. The host owns argument coercion and
validation. Module-owned validators use `compile()` for their own data boundaries.

The published AI root no longer exports TypeBox. Its `./compat` export remains
public, and Pi's extension loader maps both names to an extension view that
supplies TypeBox `Type`, `Static`, `TSchema` and `StringEnum`. That upstream view
does not change the harness authoring rule. Sources:
`pi-ai/{package.json,dist/index.d.ts}` and
`dist/core/extensions/{loader.js,pi-ai-extension-view.d.ts,types.d.ts}`.

Preserve each consumer's accepted values, required fields, validation ownership
and structural requirements. `obj()` is closed unless `{ open: true }`; retain
`opt()` wrappers when composing property maps. `lit()` emits `const`, and
`oneOf()` emits `enum`, without an explicit type. Provider-facing string enums
that require `type: "string"` use typed plain JSON Schema. Records with pattern
or property-count keywords and recursive references also use typed plain JSON
Schema. Report real identity changes rather than preserve obsolete hashes.

pi-schema string bounds count code points. The Pillars draft boundary preserves
its grapheme-based limit with an extension-local counter. pi-schema treats
`format` as an annotation unless the formats entry is supplied.

## Native host integration contracts

- Chord v2 uses `hostKind` placement keyed by `serverId`, explicit principals,
  facets loaded by the host, `Reference`, and watchable state. The Unix adapter
  exchanges a bounded current-format identity prelude before Chord bytes, then
  frames each message with its length. Chord owns the codec, calls, cancellation,
  and state. The adapter owns stream framing, encoded-message and queued-byte
  bounds, and initial identity admission; it does not interpret encoded calls
  to identify why an individual call was refused. Chord 1.8.0 replaces grantable members
  and flags with named ticks. A granted tick gives access to its declared
  members and ticks. The normal form includes ticks even when empty, so every
  remote contract fingerprint changes. The wire protocol is 4: the link
  exchanges numbered follow sets and encodes grants against the contract's
  ticks and members. A different protocol is refused at `hello`. Equal
  protocol numbers alone do not establish release compatibility.
  The harness request and feed contracts declare plain members, with no ticks,
  followed lists or stored Chord documents. The feed derives its value from a
  writable; it does not implement a `FollowAttachment`. The transport uses a
  direct link, not a worker route that needs a `refused()` callback. Renamed
  `defineDocument` and the changes to list queries, cached tables, preferences,
  facets, reload, worker rollout, app surfaces and sync need no adapter here.
  Sources: `chord/dist/{host,link,contracts}`, `chord/CHANGELOG.md` and
  `transport/{endpoint,unix-link}.ts`.
  The owning contract is [Chord wire contract](agent-host-contract.md#chord-wire-contract).
- Chord 1.5.0 checks contract and state schemas with pi-schema. TypeBox-built
  schemas still validate but type as `unknown`; `format` is an annotation and
  is not checked. An `invalid` error's message and `details` use pi-schema
  paths and messages. `WatchHandle`, `Watch`, and the tagged `WatchCall` and
  `WatchEnd` shapes live in Chord; custom `SqliteDatabase` and `SqliteExecutor`
  implementations add `runCounted`. Source: `chord/CHANGELOG.md` 1.5.0 and
  `chord/dist`.
- Chord tags rollout outcomes and plugin sources by `kind`. Its experimental
  sync API removes writer epochs and distinguishes `remote_empty` from
  divergent history. The Agent uses SQLite storage, not Chord rollout,
  plugin installation, sync or `importStore`. No local synchronizer or format
  adapter is required. Sources: `chord/CHANGELOG.md` and `chord/dist/{node,sync,store}`.
- Native Codemode supplies synchronous `acquireWorker`. Its release callback
  runs once on construction failure or actual worker exit, not result settlement.
  Ordinary coding-agent Codemode reserves workers through a separate arrival-order
  queue with a bounded wait and a `PI_CODEMODE_MAX_WORKERS` override. The Agent
  host's native admission queue reads the same upstream process setting, with
  the same positive-integer parser and a default of two workers. It retains a
  slot until the native worker lease ends. The sandbox contract still supplies
  synchronous acquisition, not the ordinary wrapper's queue. Sources:
  `pi-codemode/dist/types.d.ts`,
  `pi-codemode/dist/runtime/host.js`,
  `dist/extensions/codemode/execute.js`, and
  `extensions/agent/codemode-admission.ts`.
- Native generation retains the original tool call. Tool-task validation passes
  it to AI validation, which rejects `argumentsError` and otherwise coerces and
  checks the arguments with pi-schema `parse()`. Durable `defineTool()` and
  `ToolRegistration` take any JSON Schema as `parameters` and
  `structuredOutputSchema` and type `args` with pi-schema `Static`.
  ProviderModels forwards original events and messages; observation and UI
  projections preserve the error field. No second validation layer replaces
  native validation.
  Sources: `pi-durable/dist/harness/{generation,tool}.js`,
  `pi-ai/dist/utils/validation.js`, and `extensions/agent/provider-models.ts`.
External provider wrappers require their own current source and loaded-binding
checks. The Pi package comparison does not verify a wrapper's treatment of
messages, tool-result images, `argumentsError`, or identity and telemetry options.
No wrapper implementation belongs in this repository.

The release review declaration, not these source contracts, records cumulative
acceptance. Static checks do not establish loaded dependency replacement or
successful conversion. Resource registry replacement
alone does not replace cached package modules.

## Runtime adoption and distribution

`createAgentSessionServices()` supplies resources, settings, trust inputs,
configured providers, and extension factories without an AgentSession.
`createAgentSessionFromServices()` builds an ordinary session;
`AgentSessionRuntime` owns session replacement. Durable is a separate runtime,
not an ordinary session that acquired persistence through shared packages.
Sources: `dist/core/{sdk,agent-session-services,agent-session-runtime}.js` and
`pi-durable/dist/harness/{types,harness}.d.ts`.

The extension loader aliases coding-agent, agent-core, AI, TUI, and TypeBox to
the running installation. The AI root and `./compat` map to an extension view
that still supplies `Type`, `Static`, `TSchema`, and a TypeBox `StringEnum`.
Durable, Codemode, MCP, Chord, and pi-schema resolve separately.
Source: `dist/core/extensions/loader.js`.
A peer declaration alone does not supply one of those dependencies.
Package-manager production installs omit development and automatic peer
installation; current mechanisms are in `dist/core/package-manager.js`.
The host's installation binding redirects only its declared Pi peers:
coding-agent, agent-core, AI and TUI. pi-schema stays checkout-owned; TypeBox
is not a bound package (`extensions/agent/installation-binding.ts`).

CLI startup supplies codemode, tool-search, MCP, and llama.cpp built-in
factories. SDK hosts explicitly supply the factories they need, including
`createCodemodeExtension`, `createToolSearchExtension`, and
`createMcpExtension`; the CLI's aggregate factory list is not an SDK default.
Sources: `dist/main.js`, `dist/extensions/index.js`, `dist/index.js`,
`docs/sdk.md`, and `examples/sdk/14-codemode-mcp.ts`.

The Agent client's live-consumer contract uses the package-level
[Chord transport contract](agent-host-contract.md#chord-wire-contract), not
removed Pi Client/Server services. A same-user Unix socket remains necessary for
independent detached hosts and reconnect. Chord owns typed calls and state;
the package adapter owns ordered framing, byte bounds, close, and initial
identity admission. Old clients need an owner-agreed transition before a switch;
refusal of an incompatible operation is containment, not a transition strategy.

## Current ordinary-session contracts

The ordinary public contracts remain separate from Durable adoption:

- `SessionManager` owns finalized history. `AgentSession` refreshes the
  `agent.state.messages` inspection cache from its canonical projection before
  requests; assigning that cache is not persistent restoration.
- `ContextEditEntry` changes a branch-relative projection without rewriting its
  source entry. Raw-entry consumers distinguish raw evidence from edited context.
- System prompt sections and tool declarations travel in `SystemMessage`
  entries. Provider `TranscriptContext` contains messages, not separate
  `systemPrompt` and `tools` fields.
- `context` sees conversation messages without system entries;
  `context_with_system` owns its returned full transcript. A forced run prompt
  still applies afterward. When a `context` handler changes the visible list,
  Pi rebuilds the request as one merged current system message followed by the
  returned list (`restoreSystemMessages` in `dist/core/extensions/runner.js`,
  `getCurrentSystemMessage` in pi-ai `dist/utils/transcript.js`). Every
  mid-conversation section patch and tool addition then folds into the leading
  prompt, so after any such change the provider loses the cached prefix even on
  models that keep positional system messages. Make message edits in
  `context_with_system` and keep system entries in place; a `context` handler
  must return the list unchanged.
- `finishTurn` runs after the tool batch, before steering consumption. Ending
  that low-level loop does not bypass session retries, recovery, or queued work.
  An aborted batch now completes calls that did not start with an
  `Operation aborted` error result, rather than leaving the call without a result.
- `ExtensionAPI.on()` returns an unsubscribe function. Session replacement changes
  the AgentSession, its bindings, and its event subscriptions.
- Tool arguments and retained result details use current JSON types, not arbitrary
  objects at the wire boundary.
- `ModelRuntime` owns catalogs, credential resolution, availability, and optional
  remote refresh. Chat, classifier, and image catalogs are distinct. Cached local
  availability is not provider health.
- Virtual selection and the physical dispatched model are separate. Response
  usage follows the physical model; `ctx.model` names the selected virtual one.
  Messages from pi-messages providers carry a concrete `responseModel`.
  `Usage.cost.totalFromProvider` marks a billed total rather than a catalog
  estimate; combined usage carries it only when every part does.

Defining sources: `dist/core/{agent-session,session-manager,model-runtime}.d.ts`,
`dist/core/{agent-session,agent-session-services,sdk}.js`,
`dist/core/extensions/{types.d.ts,runner.js}`, `pi-ai/dist/types.d.ts`,
`pi-agent-core/dist/{agent.d.ts,agent-loop.js}`, and `docs/virtual-models.md`.

### Ordinary host in Pi 1.8.0

- `SessionManager.open(path)` keeps the opened file. Future `/new`, `/fork`
  and `/clone` files go to the active working directory's default session
  directory unless a custom directory was supplied. An explicit path equal to
  that default is normalised to default storage. A different directory remains
  custom even if it was another working directory's default. Open no longer
  creates a session directory before a write. Agent restart and Pivot use
  `getCustomSessionDir()` so a relaunch does not turn an effective default
  path into a custom one. Sources: `dist/core/session-manager.js`,
  `extensions/agent/restart.ts` and `extensions/pivot/index.ts`.
- `pi.appendUsage({ kind, provider, model, usage, note? })` records usage
  outside the model transcript. The ordinary footer and `/session` count it
  alongside the session's own requests and usage on summaries and tool results.
  Statusline counts every kind of usage entry. The Pillars draft tool returns
  its usage. The Agent does not import delegated costs here. The ordinary
  owner has no record with a separate provider and model for each charge:
  Durable groups model usage under a combined key and tool usage by tool name.
  Delivery follows `replyTo`, not creation lineage. An exact import would need
  a new accounting stream between stores. See [the Agent's cost scope](../extensions/agent/README.md#roster-and-coverage).
  Sources: `dist/core/{agent-session,usage-totals}.js`, `pi-durable/dist/harness/{generation,compaction,tool}.js`.
- Tree navigation to a user or custom message moves the leaf to its parent
  and puts the text back in the editor. Branch summary preparation uses the
  new leaf, so the selected message is among abandoned entries. The Markdown
  handler cancels pending work on this event; the Agent command fixture supplies
  summary instructions. Neither reads `entriesToSummarize` or `commonAncestorId`.
  Sources: `dist/core/{agent-session,compaction/branch-summarization}.js`.
- `getShellConfig()` now selects an environment variable for commands sent to
  Git Bash on Windows, not WSL launchers. Pi's shell tool and config evaluator
  implement this; no harness caller constructs a shell command with that API.
  Pi detects WSL even without its usual environment variables. Pi also owns
  cleanup and crash records after terminal loss, HTML export escaping,
  credential lookup, skill retention and queuing prompts that arrive together.
  None requires a harness parser or launcher change.
- Ordinary Codemode passes the current session ID to classifier and image
  requests. Native Codemode has its own model tools; the ordinary change does
  not change their options. Model selection uses the configured model registry.
  It gains decision models, classifiers that accept images, llama.cpp autoload
  catalogue entries and an updated default for OpenCode. `openrouter-images`
  now selects `POST /images`; image models served by chat completions use
  `openrouter-chat-images`. Pi updates its old saved catalogues; a custom model
  definition must name the intended API. The harness hardcodes neither API.
  Sources: `dist/{extensions/{codemode/execute,llama/provider},core/remote-catalog-provider}.js`,
  `pi-ai/dist/{api,providers}` and `pi-durable/dist/codemode/models.js`.
- Provider fixes for reasoning and signature replay, tool schemas, prompt cache
  reuse, OAuth callbacks, retry and overflow classification are upstream.
  The Agent uses public provider services and `isRetryableAssistantError` and
  `isContextOverflow`; it does not duplicate the new error patterns. No live
  provider trial is implied. The lock graph also updates cross-spawn and
  minimatch. MCP arguments belong in `args`, not embedded in the executable
  name; model or file globs above the expansion limit now fail.

### Pi 1.7.0 ordinary-host contracts

Checked on 2026-11-28 against the installed coding-agent, AI and TUI 1.7.0
JavaScript, declarations, documentation and release notes, compared with 1.6.1:

- `--agent-dir <dir>` is the command-line form of `PI_CODING_AGENT_DIR`.
  `main()` removes the flag from the arguments and sets the variable to the
  absolute directory before anything reads the agent directory, so extensions
  (through `getAgentDir()`) and child processes read one value. An extension
  loads after the flag is applied; `usesDefaultAgentDir()` is not a root export.
  Sources: `dist/cli/agent-dir-arg.js`, `dist/config.js`, `dist/main.js`.
- `parseArgs()`, a root export, returns `resumeFlags`: the restriction and
  resource flags with their values, as typed and in order (tools, extensions,
  skills, prompt templates, themes, context files, system prompts, project
  trust and `--models`). Extension flags, session selection, messages, model,
  thinking level, name and `--api-key` are not in it. Source: `dist/cli/args.js`.
- Install telemetry is gone: the `enableInstallTelemetry` setting, its
  `SettingsManager` accessors, `PI_TELEMETRY` and the install report request no
  longer exist, and provider requests always carry Pi's client attribution.
  No harness source read the setting, the variable or the accessors. Sources:
  `dist/core/{client-identity,settings-manager,settings-schema}.js`.
- `createAgentSessionServices()` adds a `warning` diagnostic for an invalid
  `models.json`; the runtime keeps working without that file's models. The
  native host bootstrap reports only `error` diagnostics, so the Agent names
  the catalogue's load error where it refuses a model as absent from the
  catalogue. Sources: `dist/core/agent-session-services.js` and
  `extensions/agent/configuration.ts`.
- The context estimate counts a `bashExecution` message with
  `excludeFromContext` as zero. Harness consumers read `ctx.getContextUsage()`
  or convert messages with `convertToLlm`, which drops such executions; no
  harness estimator counts them. Sources: `dist/core/compaction/compaction.js`,
  `extensions/stash/{capacity,distill}.ts` and `extensions/statusline/index.ts`.
- Pi's own components name the keybinding that their handler matches:
  `tui.input.submit` for an editor submit, `tui.select.cancel` for cancel and
  `app.interrupt` for a running `!` command. `Editor` gains the protected
  `confirmAutocomplete()`, and `app.message.followUp` applies an open
  autocomplete selection before it queues. The harness editors that extend
  `Editor` set no autocomplete provider. Harness panels match literal keys and
  show the same keys; their keybinding-derived hints (`tui.input.newLine`,
  `app.thinking.toggle`, `app.exit` and the tool cards' `app.tools.expand`) use
  the id that the handler matches. Sources:
  `pi-tui/dist/components/editor.{d.ts,js}`,
  `dist/modes/interactive/components/custom-editor.js` and a search of the
  extension sources for keybinding ids in hints and handlers.
- Codemode `models.generateImages()` takes an optional third argument with
  `aspectRatio` and `size` only. Radius image models join the catalogue through
  the `pi-image` API, `Usage` and the Durable usage totals gain `imageOutput`,
  and model costs gain `imageOutput`.
  [Codemode](codemode.md#generate-images-from-a-script) owns the script
  contract. Sources: `dist/extensions/codemode/execute.js`,
  `pi-ai/dist/{types.d.ts,api/pi-image.d.ts}` and
  `pi-durable/dist/harness/usage.js`.
- Default models changed for `cloudflare-workers-ai`, `cloudflare-ai-gateway`,
  `ant-ling` and Qwen Token Plan Individual, `thinkingFormat: "ant-ling"`
  now selects the `"deepseek"` format, Bedrock gained
  `supportsReasoningReplay`, and GitHub Copilot keeps its prompt cache across
  thinking-level and tool changes on supported models. No harness source
  selects these providers, models or fields.

These are source checks. They establish no live provider behaviour.

### Pi 1.5 extension contracts

Checked on 2026-11-02 against the installed coding-agent 1.5.0 declarations,
documentation, and release notes:

- Tool argument validation runs on pi-schema. `Type.Refine()` refinements,
  codecs, and `Format.Set()` formats do not supply tool-argument checks.
  Plain JSON Schema tools, including MCP tools, get the same coercion as
  TypeBox tools. Errors use pi-schema messages (`- path: missing`). The
  1.5.2 source check on 2026-11-11 supersedes the earlier JavaScript-type
  restriction: `Type.BigInt()` and `Type.Undefined()` validate and coerce;
  `Type.Void()` still rejects JSON arguments. The installed extension guide
  retains the earlier restriction, so this claim follows the defining
  implementation and current release notes. Sources:
  `pi-ai/dist/utils/validation.js`, `pi-schema/dist/coerce.js`, and
  `pi-schema/CHANGELOG.md`.
- The tool render context and the message and entry renderer options inject
  `keyText()` and `keyHint()`. An imported copy can resolve to the extension's
  own package and miss the user's keybindings. Source:
  `dist/core/extensions/types.d.ts`.
- `pi.exec()` accepts `maxBuffer` (combined stdout and stderr). Its result has
  `truncated`, true when output passed the limit; the command is then terminated
  with a nonzero code. In 1.6.0 a child terminated by a signal returns 128 plus
  the signal number, not zero. Sources: `dist/core/exec.{d.ts,js}`.
- Inline `ctx.ui.custom()` components and overlays accept `blocked` to report
  that Pi waits for user input. At 1.5.2, an overlay retains that status while
  hidden, until `done()`. Each overlay has its own status source. Checked on
  2026-11-11 in `dist/modes/interactive/interactive-mode.js`. The Agent dashboard
  remains a browsing overlay without `blocked`; opening it does not require the
  agent to stop work.
- `pi.setActiveTools()` keeps the order of tools that stay active and appends
  newly activated tools, so a reordered list does not change the system prompt.
- Extension packages show their changelog after an update, from
  `pi.changelogPath` or the package root `CHANGELOG.md`; `collapseChangelog`
  condenses it. Sources: `docs/{packages,settings}.md`.

### Current loading, tools and ordinary lifecycle

The ordinary host owns extension loading, foreground tools and reload:

- Extension imports use the entry file's canonical path. Native contribution
  admission compares canonical source identities with loaded entrypoints. The
  inventory retains emitted source paths and configured ordinary-only paths. A matching extension name alone
  does not admit a contribution. Sources: `dist/core/extensions/loader.js` and
  `extensions/agent/durable-services.ts`.
- The read tool streams local files; custom operations opt in with
  `createReadStream`. Cancellation during file open settles the read without an
  uncaught stream error. Native read delegates the selected installation's tool
  without replacing its operations. `find` matches slash-containing patterns
  relative to the search directory, accepts a leading `./`, and keeps basename
  matching at any depth for patterns without `/`. Use `**/` for a path pattern
  that must match at any depth. Grep gets context from ripgrep, not from
  `GrepOperations.readFile`. Sources: `dist/core/tools/{read,find,grep}.js` and
  `extensions/agent/durable-services.ts`.
- Ordinary reload refuses an active response or compaction. Native reload has
  its own storage-idle and closed-observer conditions before resource reload.
  Neither path permits a running invocation to use replaced registrations.
  Sources: `dist/core/agent-session.js` and `extensions/agent/durable-runtime.ts`.
- `AgentSessionRuntime.takeUnreportedDiagnostics()` returns startup and session
  replacement diagnostics not yet seen by that runtime host, keyed by type and
  message. Interactive mode reports them in chat; print, JSON and RPC use stderr.
  Model fallback notices also surface at startup and after replacement. Errors
  from ordinary `pi.events` handlers enter extension error reporting; old
  replaced runners no longer report them. Sources: `dist/core/agent-session-runtime.js`,
  `dist/core/extensions/{loader,runner}.js` and `dist/modes`.
- RPC subscribes to the new session before binding its extensions, rather than
  running `session_start` and `resources_discover` twice. JSON output also
  subscribes before `session_start`, at startup and after replacement. An SDK
  host that called `bindExtensions({})` gets `session_start` after reload, even
  without UI or error callbacks. Sources: `dist/modes/{rpc/rpc-mode,print-mode}.js`
  and `dist/core/agent-session.js`.
- When the ordinary Bash tool cannot save the full output, it reports the reason in `details.fullOutputError`
  and, for incomplete program output, `full_output_error`. A user Bash message
  retains `fullOutputError` independently of the command exit and truncation.
  Pi's model projection includes that reason for `!` and excludes `!!`. Jobs
  delegates ordinary foreground execution to Pi. History exposes the recorded
  reason; neither invents a saved file. Durable's Node shell aborts the child
  on a spill fault and reports a tool error, not an ordinary exit code. See
  [Jobs](../extensions/jobs/README.md) for foreground and background limits.
- `cacheWarming` accepts `off`, `streaming`, or `idle` and defaults to `idle`.
  Runtime fixtures that disable warming use the string `off`, not a mode object.
  This ordinary default does not establish native provider cache behaviour.
  Sources: `dist/core/{settings-schema,settings-defaults}.js`.
- Interactive Pi owns the missing-directory Continue/Fork/Cancel decision.
  Fork creates a new session identity; Continue does not store the changed
  directory. The harness has no `switchSession()` consumer to adapt. Source:
  `docs/sessions.md`. This is not an SDK/RPC missing-directory runtime trial.

### Summary, model, and recovery changes

Summary requests use the model's output limit, reduced when input and output
must fit the context window. The `reserveTokens` argument to
`generateSummary()` and `generateSummaryWithUsage()` no longer caps output.
Compaction reserve settings still control its trigger threshold. Sources:
`dist/core/compaction/compaction.js` and `docs/compaction.md`.

Ordinary overflow recovery omits a failed assistant attempt and its matching
tool results from projected model context, including resumed attempts. Tool
restoration replays branch system messages, retains explicit removals, and adds
newly registered extension tools unless their registration disables default
activation. A pending late registration survives activation changes that remove
only tools outside the restored loadout; removing a tool in that loadout or
starting the next run clears the pending set. This preserves MCP tools opened
by `tool_search` through resume or reload when a `session_start` handler turns
only its own newly added tool off. Source: `dist/core/agent-session.js`.

Ordinary and Durable use `isRetryableAssistantError()` from `pi-ai` for
transient gateway errors, throttling and interrupted streams. Context overflow
is a separate decision: a longer unrelated identifier containing
`request_too_large` is not that code. The ordinary `after_provider_response`
hook can receive HTTP errors and each retried HTTP response on supported
adapters. A response is not necessarily a completed generation. Agent does
not derive run outcomes or retry budgets from that hook. Sources:
`pi-ai/dist/utils/{retry,provider-retry,overflow}.js`, ordinary
`dist/core/agent-session.js`, and `pi-durable/dist/harness/generation.js`.

Model availability, supported thinking levels and effective request options
come from the configured model runtime. This includes retired catalog entries,
the minimum reasoning level for a model, and Google's `supportsStrictMode`
option for deployment aliases. Registry distinguishes an unresolved stored key
from a missing local authentication source; neither establishes remote health.
[Codemode](codemode.md) discovers configured decision models at call time and
preserves the optional provider response ID and reported usage.

The extension loader aliases `pi-ai/models` to the running installation.
Provider attribution now flows through pi-ai client identity; ordinary
`before_provider_headers` handlers do not see those generated attribution
headers, although returning a null header value still suppresses it. Since
1.7.0 the ordinary host sends that attribution without a telemetry condition. Sources:
`dist/core/extensions/loader.js`, `dist/core/sdk.js`, and
`pi-ai/dist/types.d.ts`. Configured identity is not proof of a live provider's
accepted headers.

### Extension-triggered runs and startup

User prompts and idle custom messages with `triggerTurn: true` share
`_startRun()` and `_prepareRun()` in `dist/core/agent-session.js`.
`BeforeAgentStartEvent` is now a discriminated union:

- `messageType: "user"` supplies `prompt` and optional `images`.
- `messageType: "custom"` supplies the starting `message`.

Guidance that applies to both uses their shared prompt fields. A handler that
reads user-only fields first checks `messageType`. Returned hook messages enter
either run. Memory's context index, Policy's pre-selection guidance, and Registry's
prompt observation apply to both run types; they do not need a user-only guard.

`_startRun()` marks the session busy before compaction and awaited startup hooks.
During that startup, `ctx.isIdle()` is false and `waitForIdle()` waits. Another
prompt requires `streamingBehavior`; `sendUserMessage()` requires `deliverAs`.
An abort requested during startup reaches the run once generation starts.
Run prompt options remain active through tool rounds and clear at settlement.
This closes the former custom-result guidance omission and prompt-section loss.
Sources: `dist/core/agent-session.js`, `dist/core/extensions/{types.d.ts,runner.js}`,
and `docs/extensions.md`. The controlled
`extensions/agent/ordinary-guidance-runtime.test.mts` regression delivers a real
ordinary peer result, checks the Agent's preferences/efforts sections on both
provider requests around a tool call, and checks startup abort and later
recovery. It uses a synthetic provider and does not load Memory, Policy, or
Registry in that fixture. Their common-hook compatibility is a separate source
claim, not a repeated composed runtime trial.

`ExtensionAPI.sendUserMessage()` still returns `void`. Its bound callback catches
errors without returning the prompt promise. Input handlers and authentication
in `prompt()` still precede `_startRun()`. A command's return therefore does not
establish complete output or cancellation for that earlier preflight. Commands
that start no model work require no settlement wait. A single-shot consumer must
not wait unconditionally for an `agent_settled` event that never follows.

## Policy pre-call guidance boundary

Policy's ordinary `before_agent_start` message precedes model command selection.
The runner awaits handlers; `_prepareRun()` adds their messages before the first
provider request. Nested `ctx.executeTool()` calls still use argument validation,
`tool_call`, and `tool_result`, with parent-call metadata. Execution interception
therefore covers codemode's nested calls without replacing pre-selection guidance.
Sources: `dist/core/extensions/runner.js`, `dist/core/agent-session.js`,
`dist/core/nested-tool-calls.js`, and the public extension declarations.

Native Policy hooks run on native `ToolTask` calls. A nested call's schema lookup
uses `Agent.callable`, not only model-offered `Agent.tools`. Ordinary event timing
does not define native hook timing. The contribution convention and Policy README
own the adaptation and fail-closed evidence policy.

## Native codemode composition

Ordinary codemode is a built-in factory over the public nested-tool pipeline.
Durable publishes its own `./codemode` and `./tool-search` extensions.
The native codemode factory accepts a public sandbox and uses native nested tool
tasks. It does not need an ordinary shadow session or a harness-owned script task
scheduler. Defining sources: `pi-durable/dist/codemode/{codemode,describe}.d.ts`,
`dist/tool-search/index.d.ts`, and `dist/harness/{types.d.ts,tool.js}`.

Native scripts journal delivered results before delivery and reattach nested
calls by key on replay. Changed module versions, sandbox fingerprints, divergence,
or an expired deadline end replay with an error. Each nested call retains its own
replay policy; deterministic script replay is not exactly-once external execution.
Scripts left active by an unsafe caller are abandoned after restart.

The current native result contract has three channels:

- `output`: model-visible bounded content.
- `structuredOutput`: schema-validated program data.
- `details`: presentation metadata.

A tool declares `structuredOutputSchema` for program data. A schema tool's error
with its own value resolves to that value in a script; inspect its error fields.
Without a schema, nested calls derive their value from bounded output, and
codemode rejects an error with its text. A thrown error is different from a
fulfilled structured error. Successful nested values do not carry info
diagnostics into the model transcript. Contribution-owned assessments need an
explicit native model-visible write; the Pillars contribution uses that path
at the next tool boundary, without another model request merely for delivery. Do not put program data in `details.structuredContent`
or attach an ignored ordinary `outputSchema` to a native registration.
The [contribution convention](conventions/durable-contributions.md) defines the
ordinary-to-native mapping.

`callers` selects model calls, nested calls, or both. `deferred` and
conversation `modelTools` control model declarations without removing nested
reachability. `Agent.tools`, `Agent.callable`, and `Agent.deferred` expose those
separate sets. Model-only controls, including self-compaction, stay outside
script access. Nested calls run validation, hooks, output limits, replay policy,
and parent-call events through native `ToolTask`.

Ordinary read returns text or an image block. Durable's built-in read supports
PNG, JPEG, GIF and WebP with optional image preparation, and declares a
`structuredOutputSchema` for a text or image value. Show an image with
`image(await tools.read({path}))`; printing base64 text does not show it. Both
read implementations now keep the unsupported-model warning out of retained
model content. `details.imageUnsupportedByModel` identifies the model for UIs;
ordinary Pi renders the warning even when the tool card is collapsed. Model
projection still substitutes a placeholder per request for non-vision models.
The Durable `./images/fit` export offers a separate model-aware `afterTool`
extension to fit model-call results before storage, and `fitImage()` and
`fitImages()` for host inputs. Sources: `dist/core/tools/{read,renderers/read}.js`
and `pi-durable/dist/{tools/read,images/fit}.js`.

Ordinary declaration generation includes input constraints in property comments
and spells out MCP result types. Ordinary namespaces accept registered aliases;
MCP aliases include server names. Durable 1.6.0 takes namespaces from
`Extension.namespace: { name, description, instructions? }`. The first selected
extension that supplies a tool determines its namespace. `namespacesOf(extensions)`
returns that mapping. `CodemodeNamespace`, prefix matching, `namespaceOf` and
`CodemodeToolOptions.namespaces` are removed, with no fallback. Every selected
namespace gets a heading and description even before its deferred tools are
available. The heading has no tool count. `describeNamespace()` exposes full
instructions; `searchTools()` searches descriptions and instructions. The
native declaration has no alias field. Sources:
`dist/extensions/codemode/{tool,execute}.js`, `dist/core/extensions/types.d.ts`
and `pi-durable/dist/{codemode/{codemode,describe}.js,harness/types.d.ts}`.

Discovery helpers are async. Scripts await `searchTools()`, `describeTool()`,
and `describeNamespace()`. Multiple text items have explicit item markers;
console lines follow other output in one block. Put `// @options:` on the
first line; a later directive is rejected before ordinary script execution.
The Codemode sandbox installs `tools` and `console` as globals rather than
function parameters, so a script can shadow those names. Durable reports a
`nested_output_truncated` warning if a tool without an output schema returns truncated text;
the script still receives the truncated value. Sources: `pi-codemode/dist/runtime/{prelude-source,vm}.js`
and `pi-durable/dist/codemode/codemode.js`.
Current native codemode supplies output truncation, spill files, saved images,
and elapsed-time details through its own wrapper. The
[composition guide](codemode.md) preserves each source's errors and coverage.

## MCP and deferred tool discovery

MCP remains a public coding-agent factory and a separately installed native
host capability. Current ordinary defining sources are
`dist/extensions/mcp/{index,tools,config,oauth,runtime}.js`,
`dist/core/mcp-servers.js`, `dist/extensions/codemode/{tool,execute}.js`,
`dist/extensions/tool-search/tool.js`, and `docs/mcp.md`.

- Default server `codemode` exposure registers deferred tools. They are neither
  direct model declarations nor inline codemode listings; scripts discover them.
  `direct`, `deferred`, and `hidden` have their separate reachability contracts.
- The bounded ordinary `mcp_servers` prompt section names enabled servers, their access
  surface, and a summary. Full instructions remain available through namespace
  discovery; a prompt summary does not replace them. pi-mcp exports
  `mcpServerSummary(description, instructions)`: the first line of the
  configured description, or of the server's instructions if absent or blank.
  Ordinary Pi applies its own prompt length limits to the helper's result. Sources:
  `pi-mcp/dist/naming.js` and `dist/extensions/mcp/index.js`.
- `ToolNamespace.aliases` participates in `describeNamespace()` and the search
  namespace filter. MCP registers its server name as an alias. Raw tool names
  use normalized `mcp__<server>__<tool>` identifiers; aliases do not rename them.
- Servers connect in the background. Direct tools have a bounded startup wait.
  A called orchestrator declares `reachesTools(input)`; MCP uses that public
  declaration to await needed servers. Codemode discovery reaches all servers,
  otherwise its script words select namespaces. Tool-search reaches all servers.
  A replacement tool's name alone grants no readiness or automatic activation.
  `tool_search` and `searchTools()` rank name matches above description mentions
  and tokenize words in any script, in ordinary and native hosts alike.
- MCP input schemas are plain JSON Schema. Tool argument validation coerces
  them like TypeBox schemas. Native MCP uses public pi-mcp helpers for tool names,
  namespaces, normalisation of input schemas, server configuration validation
  and output limits. Ordinary and native MCP both use `createMcpResultSchema()`, which
  rewrites local schema references under `structuredContent`, and
  `toMcpModelContent()` for the text, images and resources the model sees. The native
  adapter supplies the private file writer and only names the resource reader
  when the selected agent can reach it for that server. The model text limit
  does not truncate the script result. Exposure, project trust, authentication,
  cancellation and the Durable result envelope remain host responsibilities.
  The shared MCP client matches IDs returned as decimal strings. Its HTTP
  transport handles fragmented SSE replies. Sources: `pi-mcp/dist/{result-schema,model-content,client}.js`,
  ordinary `dist/extensions/mcp/{tools,resources}.js`, and
  `extensions/agent/durable-execution.ts`.
- `protocol: "2026-07-28"` selects stateless discovery directly. Automatic
  negotiation first tries `initialize`, then `server/discover` after rejection.
  With no configured protocol, a stdio server that refuses or exits on that
  discovery gets one fresh process for stateless discovery. A timeout, an
  explicit `auto` and an HTTP transport do not trigger that restart. The native
  host subscribes to `toolsListChanged` on a stateless server that advertises
  changes, refreshes the catalogue on notification and after resubscription,
  and closes the stream with the client. pi-mcp owns HTTP request metadata,
  multi-round requests and subscription acknowledgements. `./config-schema`
  defines the shared fields; the ordinary host publishes its `mcp.json` schema
  and the native loader accepts a top-level `$schema` without treating it as a
  server. Sources: `pi-mcp/dist/{config-schema,client}.js`, ordinary
  `dist/extensions/mcp/runtime.js` and `extensions/agent/durable-execution.ts`.
- Connection no longer lists every resource. `/mcp` and `pi mcp list --json`
  report resource capability as `resources: true`, not inventory counts. Resource
  tools enumerate on demand. Structured MCP content is `unknown` when no output
  schema exists, including arrays, primitives, and null.
- Close aborts pending connection setup and awaits it and credential persistence.
  Sign-in cancellation applies through the complete flow; the timeout covers
  authorization requests as well as browser wait. Shutdown does not refresh an
  expiring token solely to close a server. Cancellation during refresh prevents
  a delayed tool call from reaching the server.
- Ordinary MCP configuration strips a leading UTF-8 BOM before parse and edit.
  A native adapter that reads configuration itself must preserve that rule;
  package installation does not change its parser.
- Trusted same-name project selections override only enabled/exposure fields
  of a global server. Full project definitions remain replacements; untrusted
  files stay unread. Native startup uses the same project-trust boundary.
  Both hosts refuse `auth.provider` on non-loopback HTTP, before the provider
  credential is read for a request.
- The native auth owner uses public `McpOAuthProvider` and `authorizeMcp` APIs
  for protocol behaviour; ordinary Pi owns interactive sign-in. Issuer mismatch
  fails, including a supplied issuer without discoverable metadata. Sign-in
  accepts only `http:` and `https:` metadata and authorization URLs.
  `oauth.clientRegistration` defaults to `auto` (a Client ID Metadata Document
  when supported, otherwise dynamic registration), with `dcr` and `cimd` modes.
  Native refresh honours these settings and the configured metadata URL. It
  calls `authorizeMcp` with `refreshOnly: true`: a failed refresh never starts
  interactive authorization or replaces its pending verifier. Checked on
  2026-11-11 against pi-mcp 1.5.2 `dist/oauth/flow.js` and
  `extensions/agent/mcp-auth.ts`. Stored
  credentials are keyed by server identity and URL. Native conditional writes
  preserve newer committed tokens and committed logout. Short file locks never
  cover network exchange. Native and ordinary automatic refresh share the
  per-server `proper-lockfile` target and 20-second stale threshold across
  processes. The owner rereads after acquisition and reuses a committed
  replacement. Credential-file locks use ordinary Pi's 10-second stale threshold.
  Reported compromise invalidates the refresh lease and emits a warning. An
  owner whose reported loss precedes token dispatch sends no token request and
  saves no staged sign-in state. Checks follow reread and immediately precede
  the token request. An admitted rotation still persists conditionally under
  file ownership, even after reported loss or close. Undetected loss is not
  excluded; the refresh heartbeat defaults to half the stale period (10 seconds).
  Ordinary sign-in/logout remain outside the refresh transaction;
  a later ordinary stale whole-file save can still overwrite newer state.
  Native close awaits admitted refresh persistence and prevents an exchange
  that still awaits ownership, credential reread or OAuth discovery.
  Checked 2026-11-03 against coding-agent 1.5.0
  `dist/extensions/mcp/{config.d.ts,oauth.js}` and pi-mcp 1.5.0
  `dist/oauth/{provider,flow}.{d.ts,js}`. Native ownership and limits are defined
  in `extensions/agent/mcp-auth.ts` and the Agent README.

These are source contracts, not fresh external-service or OAuth trials. Native
MCP adaptation must separately preserve registration, caller visibility,
structured results, cancellation, and shutdown under current Durable APIs.

## Pi 1.4 native contracts

### Documents and invocation context

Every `defineDoc()` and `defineDocFamily()` definition requires an explicit
`checkpointWhen(value, ops, info)` predicate. Returning `false` retains ordinary
changes as deltas; returning `true` stores the complete current value as a base.
`info.deltasSinceBase` excludes the change under evaluation. The predicate controls
base creation; an always-false predicate does not bound delta replay. It does
not change a document's ownership, history, fork behavior, or stored value
version. Source: `pi-durable/dist/types.d.ts`. The
[contribution rules](conventions/durable-contributions.md#rules) own the local
definition and policy-preservation requirements.

Chord `Context` requires `telemetry: TelemetrySpan`. Public context constructors
supply the default no-op span. `withTelemetry()` derives a span parent without
changing cancellation or carried application values. Handwritten contexts must
preserve that member. Source: `chord/dist/context/index.d.ts`.

### Durable time and restart state

`TaskRuntime.sleep()` is removed. `sleepUntil(until, checkpoint, context)` commits
a sleeping task and ends its invocation; its promise resolves after that commit,
not after the deadline. The next phase carries work after the wait. A returned
`{ status: "sleeping", until, checkpoint }` commits the same state alongside other
writes. Since 1.6.0 a returned sleep can wait on `signals`, with an optional
`until` deadline. `setTimer()` only paces work inside the current invocation
and does not survive it. Source: `pi-durable/dist/types.d.ts`.

Sleeping tasks use the Harness clock. `HarnessOptions.now` and `setTimer` supply
that clock and its timers; `ToolExecutionApi.now()` reads it. `Harness.wake()`
reports runnable work and the earliest sleep. With `onWake`, the host owns the
wake alarm instead of a Harness sleep timer. These are upstream task APIs, not
authority to add agent-side waits. Source: `pi-durable/dist/harness/types.d.ts`.

Repeated interruption without a new task state reaches `settings.restartLimit`
(default 5), then ends the task with a `restart_limit` outcome, as the
[host transition contracts](#pi-15-host-transition-contracts) describe. There is
no automatic park at the restart limit and no retry call. A clean close does
not count as a crash. Consumers must preserve sleeping states, including those
without `until`, rather than treating them as terminal or empty. Sources:
`pi-durable/dist/{types,harness/types}.d.ts`.

### Host options and reports

`HarnessOptions.models` and `settings` accept either current objects or getter
functions. The host resolves getters at use, rather than freezing values at
open. `onReport(report)` receives one `Report` tagged by `kind` that identifies
storage, task, extension, host, and listener failures; report metadata is not
task acceptance. `task_interrupted` reports built-in tasks ended by crashes, and
a throwing telemetry adapter is reported as `host_error` with callback
`telemetry`.
`settings.afterFailedRun` defaults to `keep`, with `continue` and `withdraw`
policies for queued inputs. `compaction.modelOverrides` sets thresholds by exact
provider/model identity. Source: `pi-durable/dist/harness/types.d.ts`.

`HarnessOptions.telemetry` accepts a host-owned adapter; omission supplies no-op
telemetry. The public schema covers admission, phases, checkpoints, replay,
reports, and optional metrics and propagation. Identifiers and control fields
exclude transcript bodies, but failed-phase diagnostics can contain caller
content and are capped at 500 characters. A telemetry capability is not a
requirement to add a recorder or duplicate retained history. Sources:
`pi-durable/README.md` and `pi-durable/dist/harness/types.d.ts`.

## Pi Durable runtime

The installed `pi-durable` README and manifest define a separate
runtime whose API changes between releases. Available primitives do not by
themselves supply a complete ordinary Pi session, terminal UI, or detached host.

### Supplied runtime

`Harness.open()` uses host-supplied models, registry, storage, and environments.
Conversations retain inputs, entries, ownership, queued work, and terminal
outcomes. Admission is not an answer; canceling a wait does not cancel admitted
work. In 1.6.0 the cancellation or close race in `Submission.wait()` and
`waitForTask()` still rejects the caller's wait without also leaking an unhandled
rejection. Sources: `pi-durable/CHANGELOG.md` and `pi-durable/dist/harness/scheduler.js`.
Generation owns native tool tasks; tool intent commits before effects.
Safe tools replay under their contract, not a general exactly-once promise.
Compaction changes context without deleting older retained entries.

Conversation watches, document watches, `watchTaskGraph()`, and the
synchronous observers expose committed and deferred state and live ownership.
They are not paged archives of unknown stored sessions. A conversation view
holds a bounded entry window. Slow watches fold queued commits into one call
and replace more than 10,000 pending operations with a root value. The host supplies resource discovery, project trust,
configured models, process claims, and result routing.

### Environment and tool contracts

`FileSystem` has bounded binary/directory readers, line scans, and watch.
`noFollow` checks the final path component, not every ancestor. `Shell.exec()`
accepts shell text or argv; argv bypasses shell parsing. Output windows and
skipped-byte accounting preserve bounded tails. Defining sources are
`pi-durable/dist/env/{index.d.ts,node.js,node-watch.js,decode.js,line-scan.js}`
and `dist/harness/{types.d.ts,output.js}`.

`NodeExecutionEnv.listDir()` omits entries that disappear between enumeration
and `lstat`; this includes the `ENOENT` reported for invalid UTF-8 names. A
read-only JSONL open beside a writer no longer fails for this directory race.
That fix does not change the Agent's private SQLite capture path. Source:
`pi-durable/dist/env/node.js`.

Current Node watch fixes cover permission errors, replaced directories,
symbolic-link targets, overlapping recursive coverage, and close during rescan.
Polling still misses changes undone between snapshots. Optional `listFiles()`
supplies bounded gitignore-aware listings; it is not a mandate for another
harness index. The host uses upstream `NodeExecutionEnv`, not a custom environment.
Environment conformance exports test custom implementations, not every host
filesystem or power-loss condition.

Native bash/PowerShell return nonzero exits as structured error results rather
than thrown `tool_error`. Native bash's program value uses `exitCode`; ordinary
coding-agent bash uses `exit_code`. Their wrappers are different contracts.
No PowerShell adoption is required for this macOS host.

### Provider session identity

`ProviderDoc` retains one conversation-scoped UUID. Generation and compaction
forward it as provider `sessionId`. Turns, retries, reopen, reset, and model
selection reuse it; children and forks receive distinct identities. It is not
a storage ID, submission ID, or task ID. Durable 1.6.0 tracks the provider
session IDs used by a Harness and cleans up their local pi-ai resources on
close; the committed identities remain. Defining sources:
`pi-durable/dist/harness/{provider,generation,compaction,harness,view}.js`.

The host uses public configured model services and forwards current transport,
HTTP idle timeout, WebSocket connect timeout, thinking budgets, retry, and
sampling options. Checked on 2026-11-11 against Durable 1.5.2
`ConversationStreamOptions` in `dist/harness/types.d.ts`, coding-agent
`dist/core/settings-manager.d.ts`, and `extensions/agent/durable-services.ts`. Provider transport timeout and generation
retry policy are different mechanisms. Mistral's current request timeout covers
headers, not the response body. Per-thinking sampling remains upstream request
construction; catalog visibility does not prove remote support or cache savings.

### Native task ownership and agent placement

A foreground conversation owned by a tool task follows that task's cancellation.
Persistent background work has its own anchor and reporter. Background ownership
does not imply a separate OS process; this host adds storage processes explicitly.
Replay-safe creation and reporting reuse native request IDs.

The Agent slice returns exact admitted result references. Immediate result reads
return committed state; ordinary primaries and native agents receive answers
through normal delivery. Result settlement is not acceptance. The
[Agent README](../extensions/agent/README.md#read-peer-results) owns exact result,
placement and delivery semantics.

### Task parks, signals and generation boundaries

`Harness.resume()` enables the scheduler;
it does not replay a provider stream or resume one selected generation.
`Conversation.submit()` with a `continue` draft starts a new run only while
idle. Atomic submission alongside other writes uses `Conversation.admit(tx, draft)`;
standalone `submit(draft, context)` does not join that transaction.
Durable lets a pending tool call park without holding an invocation
while its generation awaits the result. `Harness.wake()` reports runnable work
and the earliest deadline if one exists. A signal-only sleep contributes no
alarm; a parked task alone does not make `wake().active` true.

- `defineSignal()` declares a versioned JSON value. `Harness.signal()` and
  `tx.signal()` deliver it to a live task by key: `delivered`, `duplicate`,
  `invalid`, `closed` or `not_found`. Early delivery is retained and satisfies a
  later sleep; one key serves one wait. `readSignal()` reads its retained state
  as `{ kind: "value", value }` or `{ kind: "expired" }`, or returns
  `undefined` for an absent key. The public tag does not change the stored
  signal memo. Timed or signal sleeps and
  task waits expose `time`, `expired`, `signal` or `tasks` in `state.wake` until
  the next checkpoint. A wait with `policy: "any"` resumes when one task ends.
- A tool's `execute()` returns `ToolExecutionResult | ToolPark`. A result has
  no `kind`. A flat `{ kind: "sleep", ... }` waits for a deadline, signals or
  both; `{ kind: "wait", on, policy, ... }` waits on tasks. A wrapper checks
  its own `kind` (`tool` or `section`) before wrapping the target. After wake,
  `execute()` runs again with `api.wake` and `api.checkpoint`. An invalid park
  settles `invalid_park`. A wrapper cannot introduce a park the base tool did
  not return. A parked tool's optional `cancel()` cleans up its external work
  on abort.
- `executeTool(..., { wait: false })` returns `{ taskId, result(context) }`
  without waiting; keyed nested calls and `api.createTask()` reconnect on a
  later invocation. After wake, use explicit keys. A restart preserves
  `abandonOnRestart` children of a call that was parked or not yet started.
  `SubmissionDraft.notify` sends `SubmissionSettled` in the settling commit.
  A `beforeTool` hook may gate a call by sleeping; wake, registry publication
  and open re-evaluate the gates from the current registry.
- `HookTask` and `hookTask()` replace `RunEndTask` and `runEndTask()`.
  `afterTools` and `onYield` may request tasks owned by the current generation.
  `afterTools` runs after the whole tool round and its tasks may steer or
  terminate the run. An `onYield` hook returns a tagged `continue` or `tasks`
  decision, or no decision. A hook task's own `YieldDecision` does not take
  that tag. A `beforeCompact` decision is tagged `decline` or `summary`.
  `onYield` may hold the final boundary open in `pi.live.run.yield`; the first valid continuation in creation order wins
  after the requested tasks settle, unless queued user input or reset takes
  precedence.
- For a queued input, `onAbort: "keep"` preserves it through conversation
  abort and abort cascades. A later run places it. `Submission.abort()` still
  withdraws it. The default `"withdraw"` ends the queued input as `unanswered`
  with reason `aborted`.

The native post-tools placement boundary follows the whole tool round. With
`steeringMode: "all"`, it places all queued steer inputs, not merely the input
after the first parallel tool finishes. A running tool call, a provider retry
and a compaction do not supply an input-placement boundary inside their work.
The harness uses public input placement and normal settlement; it does not
patch Pi or reconstruct a suspended generation through private state.

`TaskRecord.startedAt` is the first transition to `running` on the Harness
clock; it survives waits and recovery. New native tool `durationMs` is the
span from that time to settlement, including hooks, parks, downtime and
reruns, even for a call that never entered `execute()`. Older records without
`startedAt` retain the previous attempt-based measure when available. Treat
this as elapsed task time, not time spent executing the tool.

Sources: `pi-durable/dist/{types.d.ts,signals.js,session/transaction.js}`,
`pi-durable/dist/harness/types.d.ts` and
`pi-durable/dist/harness/{tool,parks,generation,inbox,scheduler,submissions}.js`.
These are public primitives, not evidence that a particular harness tool or
delivery route adopts parks or signals.

### Durability limits

Observable state is not stored state. Partial and tool-output commits are
deferred: watches see them at once, and Storage receives them with the next
commit that reads `pi.live` or within `settings.progress.persistWithinMs`
(default 1,000 ms). A crash loses held progress, up to about that interval; a
stream that crashes before its first store leaves no aborted entry and no usage
record. Tool output also adapts its commit interval by size. Sources:
`pi-durable/dist/harness/{types.d.ts,agent.js,generation.js,tool.js}` and
`chord/dist/output.js`.

JSONL storage supports `readOnly: true` at `JsonlStorage.open()` and
`openNodeJsonlStorage()`. This open creates and repairs nothing, captures the
committed state at open, and refuses commits. `HarnessOptions.readOnly` alone
does not make a prior storage open read-only. The Agent's cold observer instead
opens its captured private SQLite copy, not the live writer's JSONL directory.
Checked on 2026-11-11 against Durable 1.5.2
`dist/storage/jsonl/storage.js` and `extensions/agent/durable-observation.ts`.

JSONL defaults fsync off. Sidecar-before-marker ordering with fsync enabled does
not prove every acknowledged tail survives power loss. SQLite uses WAL and
`synchronous = NORMAL`; process recovery and power failure are different claims.
Sources: `pi-durable/dist/storage/jsonl/storage.js` and
`chord/dist/sqlite/node.js`.
With JSONL `fsync: true`, Durable now flushes directory entries before a marker
acknowledges newly named sidecars, including a first append after reclamation.
Writable open flushes the main file's directory and the parents of newly
created directories. `FileSystem` and Chord's `SyncFileSystem` require
`flushDir`. The Agent uses the upstream Node environment and SQLite; it supplies
neither a replacement filesystem nor a JSONL or sync writer.
Existing Agent subprocess regressions exercise their checkpoints, not universal
exactly-once effects, orphan cleanup, or power-loss durability.

Storage errors fail the Session closed. Pending waits and later calls reject
with `SessionFailed`; storage owns transient retries. A read that throws
`StorageRequestError` rejects that request without failing the Session. The same
error from `commit()` or `mintId()` fails the Session. `Session.closed`
(`kind: "failed"`), watch end `failed`, and the `storage_failed` report make
that failure visible. A Session close ends synchronous observers `failed`. Listener/report errors do not
replace the underlying storage error. Sources: `pi-durable/dist/{session/session,types}.d.ts`
and `pi-durable/dist/session/session.js`. The host must preserve the failure rather
than retry a failed Session or describe it as empty state.

Blocking-threshold compaction failure now fails generation with `model_error`
instead of submitting an oversized request. `pi.live.compactionFailure` retains
the newest failure until a successful summary. Both ordinary and Durable
summaries omit thinking; retained exact entries remain separate evidence.
Document/context retention settings bound caches, not retained storage.

### Storage host retirement

The Agent owns exclusive writer claims and detached host lifetime; Durable does
not supply a cross-process ownership lock. Passive connections alone do not own
native work. Native tasks, active deliveries, controls, and open observations
hold the host. Cold reads leave retained source stores writer-free. The capture
path copies source bytes before it opens the disposable target; migration of
that target does not migrate the source. Source:
`extensions/agent/snapshot-capture.ts`. Clean retirement and unexpected host loss
have different recovery consequences.

A host that a defect keeps alive keeps that defect until it ends, so the Agent
also supervises hosts from outside: the manager of each ordinary Pi process
ends hosts whose storage, catalog record or code is gone, ends a host of its
agent directory that has pending work but stayed still for the stuck window
(Durable recovery then resumes the retained work on a fresh host), and sends
SIGTERM once to an idle host that runs other code than the configured package.
A time limit on each native tool call keeps one call from holding a host. The
"Runtime and identity" section of the Agent README owns the rules and their
proofs.

Retained hosts keep loaded code and their selected coding-agent installation.
Idle retirement does not silently choose a new Pi install. Source and dependency
updates form one activation unit: an `observeCommits()` or `watchDoc()`
consumer requires the Durable API of the installed release, not an older
dependency graph. A commit on `main` does not activate anything by itself:
a new Pi process loads each extension from the checkout its settings entry
names, and a running process keeps the code it loaded. A native host loads the
package copy of the process that started it, also when the settings entry
already names a later copy; the host reports both directories (see
"Capabilities and project resources" in the Agent README). Reload refreshes extension factories,
not objects an extension retains at process scope (see the candidate
verification rules below). The
[development workflow](conventions/worktrees.md#pi-configuration) owns both
routes below. Selecting a different checkout, such as a detached release checkout
that carries the accepted commit with its installed dependencies, requires the
extension load checks and a repoint of the settings entries. A source change
inside a checkout that the settings already select needs no repoint; it
follows the documented reload behaviour. In both cases retained consumers must
remain on intact old bytes, finish, or stop/restart at an owner-agreed
boundary, so an immutable checkout stays in place while processes still run
from it. This includes all changed native contributions, not only the Agent
host. A source-only update to a contribution creates version skew as surely as
a dependency update: `version-contract.ts` compares per-operation identities,
so a process loaded before the change is refused for each operation whose
identity changed until it restarts. A store migration is never
implied by activation; it is a separate operator decision taken from concrete
data. In particular, a 1.8.0 SQLite writer converts a schema-2 store on open,
and a 1.7.0 host cannot reopen that converted store. Before a switch, let the
old writer release its lease. Keep a consistent pre-conversion copy for any
planned rollback. Restoring that copy does not preserve later writes.
See the
[host contract](agent-host-contract.md#no-start-observation-versus-acquiring-controls)
and Agent README for the actual lifecycle controls.

Pi caches extension factories by path within a process's current cwd and cache
generation, so a fresh SDK session in an existing process does not ensure
refreshed extension code. An already-loaded resource loader clears that cache
on reload. Sources: `dist/core/extensions/loader.js` (`clearExtensionCache`,
`useExtensionCacheCwd`) and `dist/core/resource-loader.js` (`reload`), checked
at 1.5.0 on 2026-11-03. Before live verification of a changed extension, use
the intended idle session's native reload, then read back actual behaviour
through the registered public surface; updated descriptions or schemas do not
establish changed execution. Reload refreshes factories and registration, not
objects that extensions retain at process scope: compatible agent managers and
existing workers keep their class methods and closures from creation. If
retained owners still execute methods from creation, verify the candidate in a
fresh native host process that loads its code; another session in the same
process does not establish that boundary. Do not reload or interrupt unrelated
owned sessions.

### Process contracts and peer threads

The host descriptor separates source release, API floors, per-operation request
and response identities, and exact Durable representation. Consumers compare
the contract they implement, not blindly echo remote identities. Operations with
opaque native values bind to the exact loaded Durable release. Transport changes
also invalidate retained manager and primary-channel objects independently.
The [current operation table](agent-host-contract.md#current-operation-identities)
is the single owner of those values.

Peer threads retain frames, members, attributed events, and delivery intents
through native documents and transactions. Passive write notices start no model
turn; explicit attention uses input. A display-only native write now settles
immediately except behind a queued reset. Notices with model content still use
model-input placement; do not confuse the two. New input `entry` metadata is a
native option, not permission to rewrite earlier communication provenance.
The [peer-thread contract](../extensions/agent/README.md#peer-threads) owns
application routing, bounds, and authority.

### Native extension integration boundary

The host collects native contributions from configured extension factories
through the [contribution contract](conventions/durable-contributions.md).
Only those bundles execute in Durable. Configured ordinary-only extensions
remain explicit; no shadow SessionManager or synthetic ordinary lifecycle
supplies their missing capabilities. Cwd-bound public services supply resources,
trust decisions, providers, and installation identity.

Contributed tools use native output/schema/caller APIs. Native nested calls use
the native hooks and parent identifiers. Close callbacks run after the host abort
signal and before storage closes. The Agent terminal composes public chat/editor
components over native observations; no published embeddable InteractiveMode or
experimental coding-agent client is assumed.

### Store format and retained task versions

Checked on 2026-12-06 against Durable and Chord 1.8.0. SQLite schema 3
stores task kinds, submission request IDs, document kinds and document keys as
plain text rather than JSON string literals. Migration 3 validates the indexed
strings and converts them in one transaction. A stored NUL or lone surrogate
escape refuses migration rather than changing the identity. Direct Session
reads refuse malformed indexed strings with `StorageRequestError` without
failing the Session. New document keys normalise lone surrogates to U+FFFD;
empty keys and NUL are refused. Request IDs cannot be empty or contain NUL or
lone surrogates. See `pi-durable/dist/{ids,documents,tasks,session/transaction}.js`.

The Agent's delivery-page classifier queries plain kinds on schema 3; it
skips older schemas without a migration. Cold observation opens only a copied
database. The producer of a writable SQLite store uses `SqliteStorage.open()`,
which applies pending migrations even if no task resumes. The Node SQLite
scans bind their limits with Chord's `BOUND_LIMIT`. Durable's alternate
`StoreStorage` migrates its task and submission tables and rewrites document
addresses on each copy; it is not the Agent backend. JSONL stays at format 1.
Changes to these backends do not change native task or document versions.
Schema-1 databases also pass through migration 2, which rebuilds the tasks
table to admit `sleeping` tasks. An older SQLite reader rejects a schema
newer than it supports. Sources: `pi-durable/dist/storage/{sqlite,store}` and
`chord/dist/sqlite/migrations.js`.

JSONL needs no SQLite migration, but Pi 1.3.0 and earlier do not resume stored
sleeping tasks. Source: `pi-durable/CHANGELOG.md`. Neither format supplies a safe
rollback merely because the transcript remains readable.

Native `pi.tool` is version 4 and `pi.generation` version 3. Both have
migration functions for earlier task definitions. `pi.live` remains version 3
with read-time migration for earlier values; its current shape includes the
yield state. An older Harness blocks tasks written at newer versions
(`task_too_old`) and treats a sleep without `until` as due. These are Pi's
retained task changes, not a harness migration or compatibility path.
Task and document versions are separate from the SQLite schema. Sources:
`pi-durable/dist/harness/{tool,generation,live}.js` and `pi-durable/CHANGELOG.md`.

`extensions/agent/host-upgrade.test.mts` exercises a drained synthetic
1.7.0 store with separate old and new processes and installations. Each client
refused the other host's link protocol. After the old writer released its
lease, the new host converted schema 2 to 3. The fixture checked the indexed
values, retained rows, exact answer and a successful follow-up. The old SQLite
opener then refused schema 3. On separate schema-2 copies, an indexed NUL or
lone surrogate refused the conversion without changing the inspected rows or
schema. The test skips when its old runtime is unavailable. It does not
establish safe replay of unfinished work or acceptance by any live store.

Operator migration authority must cover a current-host open of an existing
operator store when that open changes its schema or retained task versions.
A schema-1 or schema-2 SQLite store migrates to schema 3 on open, even when
drained. A separate task upgrade changes retained definitions on resume; an
older host cannot resume a newer task version. The 1.7.0 to 1.8.0 transition
does not change `pi.tool`, `pi.generation` or `pi.live` versions. An explicit grant
supplies that authority without repeated approval; the safe consumer transition
still binds.
A read-only inspection request does not authorize a writer or live migration.
No live-store trial or compatibility reader follows from these source checks.
UI reload, retained ordinary managers, and every changed contribution still
need their owner's transition boundary.

## Terminal rendering boundary

Pi TUI supplies `VStack`, `HStack`, `ScrollView`, viewport detection, mouse
handling, and program status. An overlay renders at its configured width and applies its height limit; it is
not a constrained layout root. The Agent dashboard bounds its own viewport. Non-PNG Kitty images require a registered
transcoder. Sources: `pi-tui/dist/{index.d.ts,tui.js,tui-alt-screen.js,terminal-image.js}`
(`tui.js` resolves overlay width before calling `component.render(width)`),
`pi-tui/dist/components/image.js`, and coding-agent interactive/image-convert sources.
Pi 1.8.0's `decodePrintableKey` decodes Kitty CSI-u and xterm
`modifyOtherKeys` text. Panel shortcuts and Jobs use this decoder for printable
keys; Ctrl and Alt still go through keybinding handling. Pi's `Input` owns
text entry, including Shift-modified characters and delete keys. `setValue()`
places the cursor after a prefilled value. A replacement is one undo step;
later typing, kills and yank-pop do not continue edits from before it. Markdown quote colours, GNU screen colour detection and
leading-dash autocomplete queries are fixed in pi-tui. These are source and
input-handler checks, not a physical terminal trial.

In 1.6.0 `Component.render()` returns `readonly string[]`. A `Container` reuses
its combined array while the width, child identities and order, and rendered
line contents are unchanged. Copy the lines, including output from
`super.render()`, before changing them. Array identity matters for cached
transcript rendering. Sources: `pi-tui/dist/tui.{d.ts,js}` and
`dist/modes/interactive/interactive-mode.js`. This is a source check, not a
fullscreen rendering or terminal restore trial.

`ToolRenderContext` carries recorded `durationMs` and `outputPad`.
`agent_settled.aborted` distinguishes cancellation from ordinary completion.
OSC 7501 program status is terminal status, not task acceptance. Ordinary
select and input dialogs default to `question`, confirm defaults to
`permission`, and `blockedKind` selects the status of a specific decision.
Pi uses the first line of the title for the status message. Agent trust prompts
and Policy's command-level approval and rejection prompts report `permission`.
A review inside the Policy browser keeps the browser's status: Pi sets the
status when the frame opens. Pi repaints after an asynchronous editor
replacement or paste. Regular TUI
mode no longer writes OSC 133 prompt markers, which ended that status in some
terminals. Hardware cursor,
mouse-wheel, shifted-key, color-reply, image, and compaction-indicator fixes belong
to the upstream TUI unless a customized consumer changes their contract.

## Terminal program resume

Checked on 2026-11-28 against the coding-agent and TUI 1.7.0 sources and
documentation, the Program Resume Protocol text, and an isolated Rex server
0.1.0-preview.25:

- Interactive Pi reports the command that reopens its session (OSC 7577) only
  when the terminal put `OSC7577_TOKEN` in its environment. `main()` takes the
  token out of `process.env` in every mode before a child process starts, so no
  harness child process inherits it. Pi reports `pi --session <id>` for a file
  in its session directory. In 1.8.0 it reports the file path instead when the
  file is elsewhere. It includes `--agent-dir` and `--session-dir` for custom
  directories and the restriction and resource flags of its command line. It
  reports again on a session change and after the first message of a new
  session, clears the record on an interactive quit, and keeps it when a
  signal ends Pi. Sources: `dist/main.js`,
  `dist/modes/interactive/{interactive-mode,program-resume-reporter}.js`,
  `pi-tui/dist/program-resume.js` and `docs/terminal-setup.md`.
- The terminal resumes only a command that one of its rules trusts. Rex server
  0.1.0-preview.25 ships rules for other programs and none for Pi, so its
  configuration needs a rule for each reported command form.
  [Rex](../extensions/rex/README.md#program-resume) records the checked
  terminal behaviour.
- `/restart` replaces the Pi process in place. Pi clears the terminal's record
  during that shutdown and the replacement reports only with a token, so the
  Agent reads the token from the process's initial environment and passes it
  in the replacement's environment, with the restriction and resource flags of
  the original command line. On the isolated server the record returned after
  two consecutive restarts, followed a session change, cleared on quit, and a
  session with flags came back after a server stop and start. Without the
  token the record stayed empty after `/restart`; a restart through Pi's signal
  path kept a record that the server restored after a later quit and after a
  session change. Sources: `extensions/agent/restart.ts` and "Primary restart
  and continuity" in the Agent README.
- Pi's `process.title` change hides the environment from `ps`; the initial
  environment stays readable through `sysctl(KERN_PROCARGS2)`. This is a macOS
  boundary: without a readable token the replacement opens the session without
  terminal resume.
- Extension flags are not resume flags. The Agent's registration opt-out and
  the troll role are recorded in the session and survive a resume without
  their flags; `--policy-mode` is not recorded and returns to the configured
  mode.

A server before 0.1.0-preview.25 sets no token, so none of this runs there.
These trials did not cover a live operator server.

## Ordinary custom-message presentation

Presentation and delivery remain separate. `registerMessageRenderer` receives
expansion state; the default custom component displays its body. Registered
renderers own presentation without changing retained content. Provider conversion
keeps model-visible content and omits display metadata; authority labels belong
in content, not metadata alone. Idle custom triggers now use the shared startup
hook contract above. Sources: `dist/core/messages.js`,
`dist/modes/interactive/components/custom-message.js`, and extension declarations.

## Configuration and source context

Cwd selects project context and trust; a native fork does not perform ordinary
resource discovery by itself. Public loader services preserve configuration
precedence. Explicit skill/prompt paths support isolated drafts; discovery alone
does not prove selection or activation. Resource `!`, `+`, and `-` path entries
expand `~`, and nested-worktree context discovery follows current symlinked
AGENTS paths without introducing new links. Sources: `dist/core/resource-loader.js`,
`docs/{sdk,settings,packages}.md`, and CLI resource selection.

Pi's `notices.cacheMisses`, `notices.cacheWarming`, `notices.compactionCosts`
and `notices.reasoningDrops` control four transcript annotations, not the
underlying operations. `SettingsManager.getNotices()` reads the effective
values; `setNotice(key, shown)` changes one. Config uses the installed settings
schema, and Pi owns migration of its old single setting.

Pi publishes editor schemas for settings, models, keybindings, and themes.
Use installed documentation for their `$schema` URLs. Editor completion is not
runtime adoption or a new completion gate. Provider catalogs/pricing, retries,
remote clipboard overrides, managed release retention, and auth/platform fixes
remain upstream responsibilities. Do not add parallel catalogs or credential
trials solely to repeat upstream behavior.

## Resource contributions and interactive lifecycle

`resources_discover` appends resources after startup; name collisions keep the
first selected resource and report conflicts. UI prompt start/end describe open
UI spans, not proof of a required human response. Cache-warming decisions report
proposed action; a decision is not completed refresh or current cache state.
Reload retains the SessionManager while replacing the extension runtime.
Shortcut handlers receive ExtensionContext, not command-only session controls.
The ordinary interactive loader captures package setup output instead of
writing git and npm output into the TUI. Interactive package setup does not
prompt through git or SSH; standalone `pi install` and `pi update` keep live
output. Sources: resource-loader, skills, extension runner/types, cache-warmer,
agent-session, `dist/core/package-manager.js` and `dist/main.js`.
Interactive focus and input require interactive evidence.

## Current-session evidence retrieval

`ReadonlySessionManager.getEntry()` supports bounded explicit ancestry walks.
`getBranch()`, `getEntries()`, `getTree()`, session listing, and `open()` do not
supply producer visit limits. Truncating their output does not bound their reads.
`buildSessionProjection()` applies context edits; raw active entries do not.
Foreign-file inspection uses bounded read-only capture, not writable `open()`.
Current public parsing skips malformed lines. The ordinary session picker closes
its stream on abort or early exit, including for a file that is not a session;
that change does not add structural or capture bounds. A Durable live view is not a paged archive query.
Sources: `dist/core/session-manager.{d.ts,js}` and `docs/session-format.md`.

## Ordinary-session completion delivery

`turn_end` and `agent_before_settle` use actionable `emitBoundary()`, not
notification `emit()`. Validated returned drafts append in order without a
cross-entry transaction. Requested continuation does not suppress natural tool
or queued work. `agent_settled` is notification-only; requested runs defer until
its handlers finish. Abort suppresses requested pre-settle continuation.

Steering reaches the next model-call boundary; follow-up waits until work ends.
A quiet custom message during streaming waits until tool results are retained,
so it does not split a tool call from its result. Context filters change provider
input, not retained evidence or acceptance. Preserve source identity and reply
routes; display order alone proves neither causality nor comprehension.
Sources: `dist/core/agent-session.js`, `dist/core/messages.js`, and runner/types.

## Fork and result boundaries

Ordinary fork/clone uses SessionManager. A native fork uses its own retained
entries, ownership, and submissions; it does not replace ordinary continuation.
Native submission and task records preserve admission and terminal outcome.
The host adds bounded inspection and owner-directed delivery; acknowledgment
means delivery, not acceptance. Ordinary agent files stay untouched and unread
by the Durable host. Sources: session-manager/runtime and Durable types/harness.

## Convergence decisions

| Capability | Owner |
|---|---|
| Generation, native nested calls, script replay, storage recovery | Pi Durable |
| Resources, trust, configured providers, ordinary primary lifecycle | Public coding-agent services |
| Detached storage processes, writer claims, exact controls and delivery | Agent extension |
| Typed live calls, cancellation and watchable state | Chord v2 |
| Same-user Unix stream framing, link bounds and initial identity admission | Package transport adapter; Agent is its consumer |
| Bounded native inspection and cold snapshots | Agent extension's public consumer contract |
| Doctrine and handover meaning | Owning corpus and Stash contracts; transport does not create authority |

Cloudflare storage and image adapters are published options, not deployment
requirements. Native classifier catalog additions use the public configured
model runtime; no additional classifier service is required. Context/document
retention remain upstream defaults absent a concrete consumer requirement.
Ordinary terminal program status and `agent_settled.aborted` are not native
host operation identities. No ordinary/Durable parity claim follows from naming.

## Refresh

After each Pi upgrade and before a host-dependent decision:

- Resolve publication, active installation, checkout graph, and upstream refs
  separately. An `/evo` kickoff reports the first three with their sources and
  observation times ([version facts](../extensions/evo/README.md#version-facts));
  a retained process can still run another installation. Keep wildcard
  declarations and install the current lock graph in affected checkouts.
- Compare previous and current published package files, excluding source maps
  and release bundles. Re-read changed defining files and affected consumers.
  Carry a source claim forward only when unchanged bytes or inspected hunks
  support it; a file comparison does not repeat runtime trials.
- Review separate Durable, Chord and MCP release notes alongside coding-agent
  intake. Check output, callers, task ownership, storage failure, process
  transport, observation and lifecycle boundaries at their owning layers.
  Compare a new writer on isolated retained data and test the old reader if
  the stored format changes. For a new wire protocol test both peer directions.
  Neither trial grants permission to convert a live store or replace its host.
- Reconcile shipped manifest resources, actual active routes, and stable slices.
  Other owners' unpublished work is not released adoption.
- Keep release records and raw comparison evidence outside tracked repository
  paths. Durable documentation describes current contracts and their limits.
- Run required repository gates on the composed graph. Dependency installation,
  source inspection, and mismatch refusal do not establish safe live activation.
- Replace stale claims in place. Name an unavailable defining layer explicitly;
  do not renew its verification date by inference.
