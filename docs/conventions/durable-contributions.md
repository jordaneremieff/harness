# Durable capability contributions

Agent sessions run on Pi Durable (`@earendil-works/pi-durable`). A Durable
conversation receives tools, prompt sections, hooks, wrappers, and tasks only
from native Durable extensions. This contract lets an extension slice supply its
native form beside its ordinary entrypoint. The agent session host collects
those forms from the same configured extension set that a primary Pi session
loads at that working directory.

The contract is package-level and structural. No slice imports another slice or
a shared module to satisfy it. Each slice copies the members it uses from the
[Shape](#shape) block below, and updates those copies when the block changes.

## Bootstrap

1. The agent session host creates Pi's public cwd-bound services with
   `createAgentSessionServices()` and passes its own `EventBus` through
   `resourceLoaderOptions.eventBus`. Pi's resource loader then runs every
   configured extension factory with the settings, package routing, and
   project-trust resolution of a primary session at that directory.
2. An extension with a Durable form emits one contribution from its factory,
   synchronously:

   ```ts
   pi.events.emit("durable:contribution", contribution);
   ```

3. The host subscribes before loading and installs the contributions of the
   loaded extension set. It matches each contribution's `source` to the
   resolved paths of Pi's loaded extensions. A descriptor in `display` is kept only when its
   entry resolves to a file inside the source's directory; a refused descriptor
   is reported and the contribution still installs. A configured extension that emits
   nothing has no Durable form. The host names it in agent status and in the
   agent's prompt; it never substitutes ordinary execution for it. Loader
   failures are a separate `inventory.failed` list, not ordinary-only extensions.
4. In an ordinary Pi session no host listens on the channel, and the emission
   has no effect.

## Shape

This block is the shared subset that every contribution may rely on. The agent
host also passes host-specific fields for its own contribution, and other
contributions must not depend on them.

```ts
import type * as Durable from "@earendil-works/pi-durable";
import type { AgentSessionServices } from "@earendil-works/pi-coding-agent";
import type { Context, JsonValue } from "@earendil-works/chord";

interface DurableContribution {
  /** Durable extension name; unique across contributions. */
  readonly name: string;
  /**
   * Absolute path of the emitting extension's entrypoint, for example
   * `fileURLToPath(import.meta.url)` in `index.ts`.
   */
  readonly source: string;
  /** Build the native extension for one session host; called once per host. */
  create(host: DurableContributionHost): Durable.Extension | Promise<Durable.Extension>;
  /** Commands that agent controls invoke by name, such as `agent_command`. */
  readonly commands?: readonly DurableCommand[];
  /** Bounded, current activity held in this host's memory; see Live activity. */
  liveActivity?(host: DurableContributionHost): readonly LiveActivityItem[];
  /**
   * Optional presentation-only module for the attached Agent terminal. `entry`
   * is a bare relative path inside the directory of `source`. See
   * [tool display](tool-display.md#presentation-modules-for-the-attached-terminal).
   */
  readonly display?: {
    readonly version: 1;
    readonly entry: string;
    readonly export: "toolDisplay";
  };
  /**
   * Optional owner browser for the attached Agent terminal, bound to one of this
   * contribution's own commands. Same entry rules as `display`. Explicit
   * client-local document reveal is governed by the operator-panel contract;
   * the headless contribution never launches a GUI. See
   * [operator panels](operator-panels.md#attached-panels).
   */
  readonly panel?: {
    readonly version: 1;
    readonly entry: string;
    readonly export: "operatorPanel";
    readonly command: string;
  };
}

interface LiveActivityItem {
  readonly id: string;
  readonly conversationId: number;
  readonly label: string;
  readonly startedAt: number;
}

interface DurableContributionHost {
  /** The host's pi-durable module. Take every pi-durable runtime value from it. */
  readonly durable: typeof Durable;
  /** Pi's cwd-bound services: settings, resources, and model runtime. Read-only use. */
  readonly services: AgentSessionServices;
  readonly cwd: string;
  readonly agentDir: string;
  /** The agent storage: one root conversation plus its forks and created agents. */
  readonly storageId: string;
  /**
   * The host's open Harness. The host opens it before the first `create()` call
   * and starts scheduling only after it installs every contribution. During
   * recovery of a captured stop, setup may inspect tasks, read documents and
   * register observers, but not write, start work or obtain writable handles.
   * A retained Harness or method works normally once the host restores the
   * native marks. Setup that requires earlier access fails without dispatch.
   */
  readonly harness: Durable.Harness;
  /** Aborted when the host starts to shut down. */
  readonly signal: AbortSignal;
  /**
   * Register final work, such as a flush. At shutdown the host aborts `signal`,
   * then awaits every registered function in reverse registration order before
   * it closes storage. A failure is reported and does not stop the others.
   */
  onClose(dispose: () => void | Promise<void>): void;
  /** Everything the host installs. Complete before the first `create()` call. */
  readonly inventory: DurableInventory;
  /** Commit independent contributed work without an answer route to this host. */
  readonly launchIndependent: IndependentCommandLaunch;
  /**
   * The ordinary Pi session at the top of this storage's chain of creating
   * owners: the first creating owner that names no agent storage. Every
   * conversation of the storage shares it; undefined when the chain ends
   * without one. Read at each call. Provenance for presentation, such as the
   * tab where an agent's panes appear, not authority or a reply route.
   */
  ordinarySession(): string | undefined;
}

interface DurableInventory {
  /** Contributions in install order, with their command metadata. */
  readonly contributions: readonly {
    readonly name: string;
    readonly source: string;
    readonly commands: readonly { readonly name: string; readonly description: string }[];
    /** Present when the descriptor was admitted and its entry resolved. */
    readonly display?: {
      readonly version: 1;
      readonly entry: string;
      readonly export: "toolDisplay";
    };
    /** Present when the panel descriptor was admitted; `command` names one of this contribution's commands. */
    readonly panel?: {
      readonly version: 1;
      readonly entry: string;
      readonly export: "operatorPanel";
      readonly command: string;
    };
  }[];
  /** Resolved paths of loaded extensions that emitted no contribution. */
  readonly ordinaryOnly: readonly string[];
  /** Configured extensions that failed to load; absent when none failed. */
  readonly failed?: readonly { readonly path: string; readonly error: string }[];
}

interface DurableCommand {
  readonly name: string;
  readonly description: string;
  /**
   * Run against one conversation. Text returns to every caller; a structured
   * caller (an attached panel, see operator-panels.md) also receives `data`.
   */
  run(call: DurableCommandCall): Promise<string | DurableCommandResult>;
}

/** A command answer: bounded text for every caller, plus owner JSON for a structured caller. */
interface DurableCommandResult {
  readonly text: string;
  readonly data?: JsonValue;
}

interface DurableCommandCall {
  readonly args: string;
  /** Structured invocation input; the owning contribution validates it. */
  readonly data?: JsonValue;
  /**
   * Who stated the invocation, when the caller said so: `operator` for an
   * operator surface such as `/agent` or an attached panel, `model` for an
   * agent tool. Provenance only; the field itself never approves anything. A
   * command whose effect belongs to the operator alone withholds it from a
   * `model` origin and from an absent one.
   */
  readonly origin?: "operator" | "model";
  readonly conversation: Durable.Conversation;
  /** The host's open Harness, for task-level control such as `abortTask()`. */
  readonly harness: Durable.Harness;
  readonly context: Context;
  /**
   * The host that runs the command. Key per-host bindings by it (for example a
   * `WeakMap` filled in `create()`), because one process can run several hosts.
   */
  readonly host: DurableContributionHost;
  /**
   * Unique per invocation and stable when the caller retries the same
   * invocation. Derive request IDs from it, never from the arguments alone:
   * two identical invocations are two requests.
   */
  readonly invocationId: string;
}
```

## Live activity

A contribution can present active work it already tracks in memory. Its optional
`liveActivity()` getter receives the same host object as `create()`. Keep the
getter synchronous and pure: do not read Durable storage, start work, or create
a listener. Add and remove items at work boundaries covered by existing host
publications. Work that starts and ends between publications is not observed.
The host uses the registered contribution name as `source`, not producer data.

The existing writer-bound changes feed carries the optional projection inside
its live view for an opted-in creating lineage. The host checks that lineage
against the storage's creating owners. The scope selects display data; it does
not authenticate an ordinary session separately from the local transport. The
base view and its catalogue record do not contain the projection. A peer that
does not opt in receives the same base view as before. The ordinary manager
opts in at feed setup only if the creating session has a local registration or
one in progress. A feed already open without that scope stays unscoped.

An ordinary session receives full replacements on its Pi event bus:

```ts
// Channel: harness:live-activity
interface LiveActivityReplacement {
  readonly sessionId: string;
  readonly source: string;
  readonly storageId: string;
  readonly items: readonly (LiveActivityItem & { readonly agentName?: string })[];
}
```

Use `sessionId` to bind the ordinary registration and `source` plus `storageId`
to select the group to replace. Items use storage-local positive conversation
IDs, source-local string IDs, and a nonnegative integer start time in Unix
milliseconds. The host joins `agentName` from an exact conversation row in the
same published view, if present. The host admits up to eight items per storage,
with source names and IDs of up to 128 UTF-16 code units, labels up to 160, and
agent names up to 80. The projection has a 4 KiB JSON budget. It is omitted if
it does not fit alongside the unchanged base within the existing view budget.

Register the bus listener in the extension factory. A primary's initial
replacements can precede another extension's `session_start` handler. An empty
list withdraws a previously observed group after omission, link loss, or the
end of a registration. Neither absence nor withdrawal proves that work ended.
Only currently connected, observed work is represented. The transport does not
start a host or add a connection, and events do not enter retained session
history or the model's context.

The ordinary `/agent` work view shows the same items under the agents that
report them and names a tab after the reporting contribution; see
[Running work](../../extensions/agent/README.md#running-work). Write labels that
read well alone, such as a command preview: the view shows them as given.

## Independent command admission

An ordinary extension command starts independent background work without a model
acknowledgment through this package-level contract. It does not call a sibling
agent tool, import sibling source, or encode structured input in command text.

```ts
interface IndependentCommandInput {
  readonly invocationId: string;
  readonly creatorId: string;
  readonly cwd: string;
  readonly name?: string;
  readonly execution?: {
    readonly model?: string; // Exact provider/model identity.
    readonly thinkingLevel?: ModelThinkingLevel; // Pi's level, including "off".
  };
  readonly command: {
    readonly name: string;
    readonly args?: string;
    readonly data?: JsonValue;
  };
}
interface IndependentCommandReceipt {
  readonly sessionId: string;
  readonly cwd: string;
  readonly admission: {
    readonly name: string;
    readonly conversationId: number;
    readonly identity: string;
    readonly text: string;
  };
}
type IndependentCommandLaunch = {
  (input: IndependentCommandInput): Promise<IndependentCommandReceipt>;
  readonly supportsExecutionOverride?: true;
};
```

Ordinary callers discover a launch provider synchronously:

```ts
const providers: IndependentCommandLaunch[] = [];
pi.events.emit("durable:launch-provider", {
  provide: (launch: IndependentCommandLaunch) => providers.push(launch),
});
if (providers.length !== 1) {
  throw new Error("Independent work requires exactly one launch provider");
}
const receipt = await providers[0](input);
```

Discovery has no asynchronous effects. No provider and multiple providers fail
before launch. The Durable contribution host exposes the same function as
`host.launchIndependent`. When either execution field is explicit, the caller
requires `supportsExecutionOverride === true` before launch. This prevents an
older provider from silently ignoring an override. No new model tool or slash
command is registered.

The host reads fresh cwd-bound Pi settings after normal project-trust
resolution. Without a model override, it resolves `enabledModels` through
Pi's public scope resolver, prefers a saved default inside that scope, and
otherwise uses its first model. With no resolved scope, Pi's public SDK
supplies model fallback. An explicit model must match exactly in the available
catalog and, if `enabledModels` is nonempty, in its resolved scope. No fallback
applies to an unavailable explicit model. An explicit thinking level overrides
the scope suffix; otherwise the suffix for the selected model takes precedence
over Pi's per-model and global defaults. An unprompted in-memory SDK session
applies those defaults and model capability limits, then is disposed. The host
neither prompts that session nor writes model defaults. It does not inherit
invocation flags or caller model/thinking.

The creator and invocation identities select one existing catalog root. The
host records the effective model and thinking level, input digest (including
any execution overrides), and evaluated project trust before opening it. A
session-only trust answer remains session-only; the host carries its evaluated
result without writing it into the trust store. Replay uses those retained
choices and rejects different command input or execution overrides. The
owning contribution commits replay-safe native work keyed by `invocationId` and
rejects conflicting data before returning its admission text.

Admission uses the existing independent host process and command dispatch. It
never uses answer-bearing task submission, a Reporter, a check-in, or a parent
status subscription. The temporary launch link closes after command admission;
caller exit does not cancel committed work. `creatorId` is provenance for
discovery and trust routing only, not a result destination.

Setup and admission errors return to the command caller. Successful admission
stays silent in the main conversation. The owning contribution records terminal
outcomes in native entries for existing agent inspection, including skip and
publication failure. Its normal external store remains the artifact discovery
surface. A model answer or an idle root does not prove publication succeeded.

## Rules

- Take pi-durable runtime values (`defineExtension`, `defineTool`, `section`,
  `hook`, `defineDoc`, `defineTask`, `configure`, entry and task tokens) from
  `host.durable`. Import the package only for types. Active extensions load from
  separate worktrees whose dependency trees hold separate copies of the package.
- Import schema builders and types from `@earendil-works/pi-schema`, which the
  checkout owns. Import `@earendil-works/pi-ai` through the selected Pi installation
  as an ordinary extension does.
- `create()` uses no ordinary session API: no `ExtensionContext`,
  `SessionManager`, `pi.sendMessage()`, or ordinary events. Domain functions
  inside the slice may serve both entrypoints.
- Every tool declares `replay` explicitly. Use `"safe"` only when a rerun after
  process loss repeats no external effect, or deduplicates it with a stable key.
  Otherwise use `"unsafe"`; the model then receives an interrupted result. A
  metered, billed, rate-limited, or account-bound request counts as an external
  effect, even when it only reads.
- Tool registrations return results without a `kind`. A tool that parks returns
  `{ kind: "sleep", checkpoint?, until?, signals? }` or
  `{ kind: "wait", checkpoint?, on, policy }`. Check `kind` before a wrapper
  changes a result; pass the base tool's park through unchanged. A tool wrapper
  uses `kind: "tool"` and targets a tool name; a section wrapper uses
  `kind: "section"` and targets a section key. Use `wrapTool()` for a known tool
  registration and `wrapSection()` for a section.
- Conversation state that must survive process loss lives in Durable documents.
  Prefix each document kind with the contribution name, for example
  `memory.index`. A hook decision that must not change on replay uses
  `api.memo()`. Process-level maps hold caches only. Hooks receive only the
  public `HookApi`: committed reads and memos. A hook that must write durable
  state commits through `host.harness.commit()` with an update keyed by the
  task or call identity, so a replayed hook applies it once; a hook that needs
  the resolved agent reads `host.harness.conversation(id)` and its `agent()`.
  Never cast `HookApi` to reach undocumented members.
- Every `defineDoc()` and `defineDocFamily()` definition declares an explicit
  `checkpointWhen(value, ops, info)` predicate. It selects whether an ordinary
  change stores a complete base (`true`) or a delta (`false`). Preserve an
  existing explicit policy. Where omission previously retained deltas, use
  `() => false`; do not change the stored value version for that declaration
  alone. A policy that bounds replay needs a concrete base-creation condition;
  an always-false predicate does not supply that bound. See the
  [native document contract](../pi-durable-harness.md#documents-and-invocation-context)
  for the upstream API boundary.
- Shared external stores, such as the memory corpus, stash store, clipboard
  archive, and policy store, stay external. Do not copy them into documents.
- A model call from a tool uses the conversation's `ProviderDoc.sessionId`.
  The host marks an assistant result that ends before it calls the provider
  delegate with the diagnostic `harness.provider.not_dispatched`. This includes
  a retained quota block. The host reserves this type and discards it from a
  delegate's terminal result. Absence of the diagnostic does not establish that a
  request reached the service or incurred a charge. Neither terminal error text
  nor zero usage distinguishes a host refusal from a provider failure. Return
  reported spend on the tool result's `usage`; the host accounts for it at
  settlement, including for a nested call.
- Model-facing usage guidance belongs in a prompt section of the contribution.
  Guidance for a deferred tool belongs in that tool's description instead, and no
  section depends on which tools are offered: a section that changes when a tool
  loads is sent again in full, and a section that first appears between existing
  sections makes the host remove and send every section again.
  Native codemode returns successful nested values without their info diagnostics.
  If a nested result requires a model assessment, use a public model-visible
  conversation write keyed by the native task identity. A tool diagnostic alone
  does not establish delivery to the next provider request; test that boundary.
- Native results use Pi Durable's three channels: `output` for model-visible
  content, `structuredOutput` for program callers, and `details` for
  presentation. Keep ordinary tool details in `details`; do not embed a
  structured result there. A contribution with an ordinary `outputSchema`
  declares the same schema as native `structuredOutputSchema` and maps
  ordinary `structuredContent` to native `structuredOutput`. Preserve a
  schema-less ordinary tool's native program text and error rejection. A new
  native-only schema changes those semantics and requires a concrete consumer,
  not merely an object-returning test. Durable validates
  that value before returning it to nested callers. A schema tool's error
  result with its own value resolves to that value inside codemode; callers
  must inspect its error fields. Without a schema, nested callers receive the
  bounded `output`, and codemode rejects an error with its text.
- `ToolRegistration.callers` selects model calls, tool calls, or both. Use
  `callers: ["model"]` for model-only controls; scripts must not call them.
  `deferred: true` omits a tool from model declarations until `modelTools`
  selects it, without denying nested calls. `Agent.tools` is the model-offered
  set; `Agent.callable` is the nested-call set. Hook schema lookup for nested
  calls uses the latter. A tool omitted from model declarations is not
  necessarily unavailable.
- Use native hooks for their native meanings: `beforeTool` and `afterTool` on
  `ToolTask`; `beforeRequest`, `afterResponse`, `onYield`, and `afterTools` on
  `GenerationTask`; `beforeCompact` on `CompactionTask`. An `onYield` decision
  has `kind: "continue"` with `continue`, or `kind: "tasks"` with `tasks`.
  A `beforeCompact` decision has `kind: "decline"` or `kind: "summary"` with
  `summary`. Returning `undefined` leaves either decision to the runtime or
  the next hook.
- The host installs its built-in extensions first and contributions after them,
  in load order. A contribution tool with a built-in tool's name replaces the
  built-in where both are selected.
- A colocated `durable.test.mts` runs the contribution in a real Harness over
  `MemoryStorage` with pi-ai's faux provider. It drives at least one
  model-issued call per tool and checks the declared replay behavior.

## Host built-ins

The agent session host supplies:

- coding tools: `read` with image support, `write`, `edit`, and `bash`;
- prompt sections composed from Pi's resource loader: context files, skills,
  appended system prompts, and the working directory; and
- native execution and discovery capabilities described in the
  [agent README](../../extensions/agent/README.md#capabilities-and-project-resources),
  including agent controls, codemode, and configured MCP tools.

Contributions do not duplicate these.
