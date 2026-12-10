# Agent views convention

An extension can show the operator its own data for one agent in the Agent app's agent page,
such as the agent's jobs, stash, clipboard or policy activity. This convention covers that view. It is a written
convention, not shared code. Each owning extension implements its view with its own code. The
Agent extension hosts it. Neither imports the other.

A view reads and acts on the agent's own host. Data that belongs to the operator's own Pi
session stays in that extension's ordinary command and its [operator view](operator-panels.md).

## Descriptor

The owner's durable contribution (see [durable contributions](durable-contributions.md)) names
its view:

```ts
view: { version: 1, title: "Jobs", entry: "./agent-view.ts", export: "agentView", command: "jobs" }
```

- `version` is `1` and `export` is `"agentView"`. The host refuses other values and extra fields.
- `title` is the tab name: 1 to 40 characters, with no space at either end.
- `entry` is a bare relative file path that starts with `./`. The host resolves it in the
  directory of the contribution's `source`. A path or symbolic link that leaves that directory is
  refused.
- `command` names a command of the same contribution. That command serves the view's requests.

A refused descriptor removes only the view: the contribution still installs, and the host reports
the refusal as a bootstrap issue. The admitted descriptor rides the `status` inventory beside its
contribution. A host that is not running advertises no view, and listing views never starts a
host.

## Module

The entry is an ES module that runs in the Agent app's web page:

```ts
export function agentView(): AgentViewModule;

interface AgentViewModule {
  readonly version: 1;
  readonly title: string;
  /** Draw into `root`; the returned function, when present, runs when the view leaves. */
  mount(root: HTMLElement, host: AgentViewHost): (() => void) | undefined;
}

interface AgentViewHost {
  /** The agent the view acts on. It never changes while the view is mounted. */
  readonly target: { readonly id: string; readonly label: string };
  /** Aborted when the view leaves: another tab, another agent, or the drawer closes. */
  readonly signal: AbortSignal;
  /**
   * One request through the descriptor's command on the agent's running host, stated as the
   * operator's. It rejects after the view left, and never starts the host. Aborting `signal`
   * withdraws the wait; a request the host admitted still runs there and is never resent.
   */
  request(data: JsonValue, signal?: AbortSignal): Promise<{ text: string; data?: JsonValue }>;
  /** A short status line under the view's tab. */
  notify(text: string, kind?: "info" | "success" | "warning" | "error"): void;
  /**
   * Run a one-use argv that the owner's command issued as the program of a new Rex pane, to the
   * left of the Pi pane that opened the Agent app, at half its width. Without that pane nothing
   * runs, and the answer says so.
   */
  openPane(argv: readonly string[]): Promise<{ readonly opened: boolean; readonly text: string }>;
}
```

The rules for the module:

- **Loading.** The page loads the entry and its relative imports from the owner's directory
  through the app's own scheme. Paths use letters, digits, `.`, `-` and `_`, end in `.ts` or
  `.js`, and stay inside that directory. TypeScript types are erased with Node's type stripping,
  so modules use only erasable syntax.
- **Browser only.** A module and everything it imports at run time must run in a browser. Type
  imports of Node code are fine, because they are erased. A runtime import of `node:` modules,
  packages or files outside the owner's directory fails to load.
- **No effects at load.** Evaluating a module registers nothing, starts no request and reads no
  settings or credentials.
- **DOM only.** The page enforces Trusted Types, so a view builds its nodes with DOM calls and
  `textContent`. It never assigns `innerHTML` or creates scripts. The module is trusted local
  code, not a sandbox.
- **Look.** A view uses the page's design tokens (`var(--text)`, `var(--line)`, `var(--accent)`
  and the rest) and the base styles the host gives `.agent-view`: buttons, inputs, `.view-list`
  with `.view-item` rows (`aria-selected`), `.view-detail`, `.view-meta`, `.view-text` for
  preformatted text, `.badge` with `data-tone` (`ok`, `accent`, `warn`, `err`) and
  `.view-empty`. A view that needs more styles sets them on its own elements.
- **Faults.** A module that fails to load, has another shape or throws costs only its own tab.
  The host shows the reason there.
- **Panes.** A view opens a pane only from an explicit action, and only with an argv that its
  owner's command returned for this agent. The owner binds whatever the pane connects to, such
  as a live reader connection, to the agent's conversation inside its own command.
- **Effects.** Selection, focus and hover never run an action. An action that changes the
  owner's state names its effect on its button. A view that shows an artifact for approval shows
  the complete artifact before that button.

## Owner command route

The owner's contribution command serves both callers:

- With `call.data` absent, the text behaviour for `agent_command` and `/agent command` is
  unchanged.
- With `call.data` present, the owner validates it against its finite request union and returns
  `{ text, data }`. `text` is a bounded human summary and `data` is the owner's JSON answer.
  Malformed data is an error, never a guess.

`DurableCommandCall` carries `origin` (`"operator"` or `"model"`) when the caller states it. The
Agent app states `"operator"`. An origin is audit context, not approval: owners keep their own
validation, revision checks and effect labels. Browsing, searching, reading and paging start no
model work. Only an explicitly labelled action submits input to the bound conversation.

Each owner documents its request union and effects in its README:

| Owner | Reads | Effects |
|---|---|---|
| [jobs](../../extensions/jobs/README.md#agent-view) | Managed jobs of the agent | Cancel aborts an owned queued or running job without delivery of a completion. |
| [stash](../../extensions/stash/README.md#agent-view) | Recent and archive views, preview, lifecycle and coverage | Pickup activates the record and submits one follow-up, with an optional note, to the agent. Close, release, reopen and rotate follow the owner's lifecycle rules. |
| [clipboard](../../extensions/clipboard/README.md#agent-view) | Recent entries, archive search and preview | Restore rereads the exact `id` and `archiveDate` record and writes the host's clipboard without a new archive entry. |
| [policy](../../extensions/policy/README.md#agent-view) | Registry, fire summary, recent activity, inspection views, data list and show | None. |
| [pillars](../../extensions/pillars/README.md#agent-view) | Inventory and exact source pages | None: no judgment run or corpus change. |

## Verification

Owners verify their request union, the command route with and without `call.data`, and that their
view modules load without effects. A module's pure parts are tested with `node --test`; its
drawing is checked in the Agent app. The Agent slice verifies descriptor admission, module
serving inside the owner's directory, request binding to the agent the view opened for, and the
command call it makes. Tests do not import another slice's source.
