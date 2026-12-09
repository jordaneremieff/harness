# Terminal pane presentation

A local operator action uses a fixed subprocess to start its program in a split beside the
invoking conversation or a float over its tab. Rex validates the target and creates the pane;
the consumer owns the program, arguments and acceptance. Neither extension imports the other.
The adapter provides no general API, ownership store, service or background watcher.

## Request

Invoke the Rex-owned adapter as a fixed Node subprocess:

```text
node <package>/extensions/rex/terminal-pane.ts split
```

Send one UTF-8 JSON record on stdin, at most 16384 bytes:

```ts
{
  version: 1;
  origin: TerminalOrigin | null;
  argv: string[];
  cwd: string;
  placement?: { side: "left" | "right"; share: number };
  label?: string;
  preserveZoom?: true;
  directChild?: true;
}
```

`origin` is the unchanged opaque result of the [terminal-origin capture](terminal-origin.md)
from this local opening process. The adapter alone interprets its exact fields. It refuses an
absent exact origin or inherited server or block hints that differ from that origin. It never
chooses global focus, a default server or another tab.

`placement` is optional and defaults to `{ side: "right", share: 0.5 }`. `share` is the new
pane's share of the split space and is inclusive from 0.15 to 0.85. `side: "left"` maps to a
horizontal split before the anchor with ratio `share`; `side: "right"` maps to a
horizontal split after the anchor with ratio `1 - share`. `label` is optional, defaults to `Reader`, and
contains 1 to 32 printable Unicode characters: one to 32 code points with no control, format or
surrogate characters.

`argv` contains 1 to 64 strings, each at most 4096 UTF-8 bytes, with no NUL. Its first string is
an absolute executable path. `cwd` is an absolute, NUL-free path of at most 4096 UTF-8 bytes.
The caller constructs the program from its own supported configuration and fixed arguments.
Document source, provenance, links and remote records never supply executable paths or command
strings. Arguments execute directly with the terminal flavour's `shell: "none"`; no shell
interpolation occurs. The terminal's documented working-directory semantics still apply.
Set `directChild` to disable Rex's login wrapper when the consumer needs the program's own
exit status.

## Effect and result

The adapter follows the [terminal-origin routing rules](terminal-origin.md#fixed-helper-invocation).
It uses the trusted executable and disables autostart, then routes `rex do --block` to the exact
server and block without inherited Rex routing. On the same connection as its single
`session.new_split` call, it checks the host and instance and verifies the terminal block in its
current layout. That full block ID is the split anchor. The public Rex API owns splitting,
startup and exit behaviour.

The split does not take focus. If the tab's focused block remains zoomed after the split, the
adapter ends that zoom by window without changing focus or the active tab. With `preserveZoom`,
it instead refuses to create a split in a tab already zoomed and never requests a zoom change.
Rex itself can end zoom on split creation. `session.new_split` has no layout revision condition,
so a zoom that starts between the preflight read and creation is outside the guarantee.
A tiled zoom behind a focused floating layer stays until focus moves; the result detail reports
if a zoom still hides the split. If the server uses a local Unix socket and the helper is available, the adapter passes
the [pane stacking offer](pane-stacking.md) in the program's environment. See
[Rex's feed](../../extensions/rex/README.md#pane-stacking-feed).

One creation attempt is the maximum. A post-create read checks that the new block and anchor
occupy the same tab. Moving the conversation before creation, to another tab or another session,
follows its exact block, not a remembered tab or session. Concurrent movement that prevents
confirmation remains uncertain.

The adapter prints one JSON record and exits zero for domain results:

```ts
{
  version: 1;
  outcome: "created" | "stale" | "unavailable" | "uncertain";
  detail: string; // one line, at most 256 UTF-8 bytes
  receipt?: {
    server: string; hostId: string; instanceId: string;
    anchorId: string; blockId: string;
  };
}
```

- `created` includes a validated receipt with exact IDs and same-tab placement observed after
  creation. It does not establish that the program accepted its input, that a native window
  rendered, or that a client displays the tab.
- `stale` means identity or membership no longer agrees before creation, including an invoking
  block that no session holds any more. No alternate target receives the program.
- `unavailable` means an exact origin, server identity or trusted executable was unavailable
  before creation.
- `uncertain` means a dispatched operation, its acknowledgement or its resulting placement did
  not receive confirmation. A known receipt stays in the result. Do not retry automatically,
  fall back to another tab or application window, or close an unconfirmed block.

The child deadline is five seconds, with a three-second CLI request timeout and at most 32768
bytes per output stream. The caller allows process startup in its own deadline. A caller timeout,
abort, malformed output or lost connection after dispatch is also an uncertain effect. Invalid
stdin produces a bounded stderr line and nonzero exit without creation.

Consumers retain the receipt unchanged with their local presentation result. Receipt identity
is local opening context, not document metadata or permission for later effects. The adapter
never reuses, types into, closes or cleans up existing panes. The new program owns its terminal
lifetime; normal completion closes the pane under Rex's exit policy, while a quick failure stays
available for inspection. Later resource changes need the exact receipt and their own authority.

## Float over the invoking tab

Invoke `node <package>/extensions/rex/terminal-pane.ts float` with one UTF-8 JSON record on
stdin, at most 16384 bytes:

```ts
{
  version: 1;
  origin: TerminalOrigin | null;
  argv: string[];
  cwd: string;
  bounds: [x: number, y: number, width: number, height: number];
  square?: true;
  label?: string;
}
```

`origin`, `cwd` and `label` follow the split request. `argv` holds 1 to 64 strings, each at most
8192 UTF-8 bytes, with no NUL; its first string is an absolute executable path. `bounds` places
the pane as fractions of the tab that holds the anchor: `x` and `y` are its top-left corner, and
`width` and `height` are at least 0.1. The rectangle stays inside the tab.

The adapter makes the identity checks of a split, then one `session.new_layer` call for the
window that holds the anchor at that time. With `square`, the adapter replaces the height with the
one that makes the pane square on screen: it takes the tab's shape from the anchor terminal's pixel
size and its place in the tab, and keeps the height inside the tab and at least 0.1. Without a
reported terminal size, the given height applies. The new floating layer does not take focus. Its
program runs through the account's login shell with its interactive startup files, so the
program finds the commands and environment of the operator's own terminals; Rex passes the
arguments to the program unchanged, without shell interpolation. Normal completion closes the
pane under Rex's exit policy. A post-create read checks that the new block is in the anchor's
tab.

The result has the split result's shape and outcomes. A `created` result carries
`{ server, hostId, instanceId, anchorId, blockId, layerId }` with exact IDs. One creation attempt
is the maximum; the deadlines, output bounds and uncertain-effect rules of a split apply.

## Observe a new split

After a confirmed `split`, the same caller can invoke `node <package>/extensions/rex/terminal-pane.ts observe`
with one JSON request on stdin within the same byte limit:

```ts
{
  version: 1;
  receipt: PaneReceipt;
  statusId: string;
  readyMessage: string;
  stageMessages: string[];
}
```

Pass the unchanged creation receipt. `statusId` names one exact named OSC 7501 record chosen by the
caller for its own program. It has at most 128 ASCII characters and follows the protocol's segment
syntax. The read confirms the inherited route, Rex host and instance, and the new terminal block
and its original anchor in the same tab. It does not check adjacency or the original split position.
Only the new block's program status and direct child state are read. `readyMessage` and up to four
`stageMessages` each have 1 to 32 ASCII letters, spaces or hyphens and start with a letter. Two
consecutive samples must show the idle record with the exact `readyMessage` and a live child.
An exit takes precedence over a retained program status. A missing or cleared record does not
satisfy the check. No read switches tabs, takes focus, changes zoom, captures a screen or sends input.

The result is `{ version: 1, outcome: "idle" | "exited" | "timed-out" | "stale" | "unavailable" }`.
An `exited` result also includes `exitCode`. A result other than `idle` can include `stage`, the last
observed message from `stageMessages`. The adapter never substitutes a previously seen `readyMessage`
for current evidence. A different server identity or loss of exact same-tab membership is `stale`.
An unsupported or unreadable response is `unavailable`.
The adapter reads at most 32 samples at 250 ms intervals, with an 11-second child limit. The caller
retains its creation receipt if the observer times out, fails or is cancelled. Other split callers
pay no observation cost. `idle` means the terminal held the program's record at the check, not that
the terminal, app or its contents remain visible or usable.

## Consumers

- [Markdown Read](../../extensions/markdown/README.md#client-local-reveal) requests the left
  half with a pinned request. Request consumption establishes acceptance; browse and publication
  do not invoke the adapter.
- [`/config`](../../extensions/config/README.md) reveals a connected pane or requests a right split.
  Its Edit action requests a right split of the Config pane for the
  [Markdown file editor](markdown-file-editor.md), with an origin captured from that pane's route.
- [`/troll`](../../extensions/troll/README.md#opening-the-pane) requests a float. Pi startup
  establishes acceptance.
- [`/agent new`](../../extensions/agent/README.md#new-agent-app) requests a float for the
  Agent app. The app's own window establishes acceptance; an uncertain result opens nothing else.
- [`apps_show`](../../extensions/apps/README.md#agents) with explicit `action: "launch"`
  requests a split without ending zoom, then checks its own program's presentation record.
