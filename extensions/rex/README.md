# Rex

Use Rex for interactive applications and persistent terminal work. Ordinary Pi and
native Durable expose the same tools and domain results. Rex owns the terminals
and programs; this extension resolves targets, bounds observations and retains
caller-owned resource claims. It does not change Rex configuration.

## Tools

| Tool | Variants |
|---|---|
| `rex_environment` | `environment`, or `resolve` with `kind: session / window / block / client` |
| `rex_terminal` | `create` with `kind: session / window / split / float`; `inspect` with `view: summary / capture / process / status / structure`; `input` |
| `rex_wait` | `wait` with `condition: child_exit / text / status` |
| `rex_native` | `native` with `kind: catalog / describe / api / lua / action` |
| `rex_owned` | `owned`, `observe`, `reconcile`, `cleanup` |
| `rex_status` | `snapshot`, `bind`, `unbind` |

The declared request requires `op`. Before host validation, both hosts prepare a
`rex_terminal` request with `kind` but no `op` as `op: "create"`; no other
request infers an operation. The provider schema has a flat object root for
validated Gemini calls. [Operation schemas](schema.ts) define what each variant
accepts. Invalid variants or fields return `invalid_request` with
`effects.state: "none"` before Rex or store access. The Rex core also refuses
requests over 128 KiB of JSON. Misplaced fields name the selectors that accept them. Policy sees the prepared arguments,
including native `kind`, `method`, `args`, `code` and `action`. The read-only list
below affects ownership admission, not [policy authority](../policy/README.md#exact-execution-boundaries).

Program callers inspect `ok`, `outcome` and `effects.state`. Ordinary
`structuredContent` and Durable `structuredOutput` share the same result schema:
`ok`, `outcome`, optional `target`/`data`/`error`, `effects` and `coverage`. Model
text is compact JSON from that result, with the same effects, omissions and exact
continuations. Durable uses the shared result budget, not Pi's default 50 KiB
output cap, and does not retain a separate larger result.

The result budget is `rex.maxOutputBytes` plus 96 KiB, separate from the per-process
CLI limit. The bound can omit bulk `data` (`coverage.dataOmitted`, `truncated`),
shorten diagnostics (`coverage.truncatedFields`: `error` to 4096 JSON bytes;
`effects.note` and `coverage.note` to 1024 each), and omit whole trailing record
references. It preserves machine IDs, `ok`, `outcome`, `effects.state` and
`effects.recordId`; excess mandatory metadata fails explicitly. Diagnostic limits
apply when reduction is needed, not to every result.

`coverage.emittedRecordRefs`, `omittedRecordRefs` and `omittedRecordIds` describe
result-bound omissions, not the fetched-page counts. `nextOffset` takes the earlier
of any existing continuation and `pageOffset + emittedRecordRefs`; zero is valid.
`nextPageOffset` preserves the original continuation when present. Follow
`nextOffset` with the same filters (and a smaller `limit` if needed), or use
`reconcile` with one omitted ID and no `recover` or `release`. Never replay an
effect to retrieve omitted output.

## Tool cards

Cards follow the [emissions](../../docs/conventions/emissions.md) and
[tool display](../../docs/conventions/tool-display.md) conventions. They show the
prepared request, exact identities when space permits and continuation calls on
expansion. Capture offsets describe retained bytes, not a transcript. Input cards
withhold text, key values, delivery payload and optional snapshot content. Text
waits show predicate size, not the predicate. Exit cards show the direct child's
exit code and recent tail; ownership cards separate stored phase from current
presence, and status cards separate host activity, program reports and bindings.
The standalone Agent terminal uses the same display records without loading Rex
execution or tool schemas.

## Select the right work

`target` accepts `server`, `session`, `window`, `block`, `client` and `source`.
Use `rex_environment` to discover the selected server and `resolve` before an
ambiguous action. A label must resolve uniquely. Explicit resource selectors
never borrow inherited IDs; conflicting IDs fail. A server selection never
inherits IDs from another server. `source: "focus"` explicitly selects current
focus, optionally in a named session. `source: "inherited"` selects the verified
launch context, not focus or ownership. A block keeps its ID when its tab moves
between sessions; the extension finds the session that holds it now.

Retain the server endpoint, host and instance IDs, and full resource IDs from
resolution. Use the exact server and session for existing work, plus the block
for input or capture. Labels, focus and status bindings do not transfer ownership.

## Establish, interact and revisit

`create` requires a `label`; supply a `command` array for a specific program and
an absolute `cwd` on the selected server if needed. A new window uses an existing
session; a split or float uses an anchor block. A split takes `direction` (`left`,
`right`, `above`, `below`; default `right`) and `ratio` (1–99; default 50). A
float's `bounds` are `[x, y, width, height]` fractions of the anchor's tab, with
positive size inside the tab. The default is centred. Panes stay open after exit
unless `keepOpen: false` and the program exits successfully. `focus: true` activates a new window, split or float, but is
not accepted for a new session; select that session through a client instead.
`keepFloating: true` opts out of [automatic moves](#keep-the-conversation-visible).

A split without focus tries to end the focused block's zoom by window without
switching focus or tabs. A tiled zoom behind a focused float can still hide the
split; the result reports remaining or unchecked zoom. Keep the returned target
and effect record ID. Creation proves neither visibility nor readiness. Cleanup
of the last block in a floating layer leaves layer removal to Rex.

### Work without a window

Use `rex_terminal` with `op: "create"`, `kind: "detached"`, a `label` and the
intended session. The terminal runs in that session but belongs to no window.
Detached creation does not take layout or focus options. Keep the returned block
ID for inspect, capture, wait and input. Keep the creation `effects.recordId`
for owned observation and cleanup.

Place the same block only on request. Resolve the named anchor first with
`rex_environment`, then call `rex_owned` with `op: "place"`, the creation
`recordId`, and its full `target.window` and `target.block` IDs. The anchor must
still be tiled in the specified window of the original session. No label, focus,
other server or replacement anchor is selected during placement. The call
refuses zoom in the destination window, including tiled zoom behind a float.
Zoom in another window does not block placement. The call requests one split to
the right and sends no focus, unzoom or client action.

The server has no atomic check-and-move method. Another actor can change the
anchor, the source, or zoom after the check; Rex can end a zoom if one starts in
that gap. A `placed` result verifies the acknowledged split beside the exact
anchor in a subsequent layout read. It does not prove that a client displayed
it or that the layout stayed unchanged. `focusUnchanged` compares the active
window, its focused block, and the destination window's focused block before
and after the move. The result omits the field if either read lacks any of
those IDs. `placement_unverified` reports an
uncertain effect and whether Rex acknowledged the request. Inspect the original
claim and the current layout, not just the move receipt. The original claim
still owns the block, and cleanup follows its full ID. The move receipt claims
no resources. Until an uncertain receipt is resolved explicitly, the extension
refuses another move for that claim; it does not replay the move.

### Terminal input

Select `inspect` before `input`. Supply `text`, `keys` or both. Key names use `+`
for modifiers, as in `ctrl+c` or `shift+left`, not `C-c`. `observe: true` adds a
subsequent summary, separate from the delivery receipt. Acknowledgement proves
neither application acceptance nor execution. Control-C is application input,
not cancellation of the observer or proof of process exit. The extension refuses
input to the agent's conversation pane, including an inherited one.

Use separate resources for parallel work. Observe a readiness line, program
report or independent service response before dependent work. If interrupted,
inspect the same IDs rather than recreate the resource.

## Read the most recent output

`inspect` defaults to `summary` (metadata, process, modes, status and capture);
these are independent snapshots, not an atomic view. `structure` reads the
session layout. `capture` and `summary` return an EOF tail of the current screen
and retained scrollback, not a transcript. Alternate screens show only the current
application display. `maxBytes` includes JSON quoting; the effective capture
limit is at most half `rex.maxOutputBytes`. The tail uses the final bounded byte
window of one snapshot, not a scan from the beginning. It reports `content` and
raw byte offsets `start`, `end` and `total`, preserves whole characters and fails
on inconsistent continuations. `coverage.truncated` marks omitted earlier output
or an unverified end. Use native `format` and `blob_read` block methods for the
beginning of long output.

| Wait condition | Observation |
|---|---|
| `child_exit` | The direct child's exit status, with a best-effort `capture` or `captureError`. A confirmed exit survives block closure or tail failure. Use `shell: "none"` for the command's own exit status; an omitted shell or `"auto"` can report a wrapper. This never observes a command typed into a live shell. |
| `text` | Literal `text` in the same verified EOF tail. Output that scrolls away between snapshots can be missed. The block's `child_exited` event refreshes immediately; otherwise bounded refresh starts at 250 ms and backs off within the remaining window. |
| `status` | Reported `state`: `idle`, `working`, `done`, `blocked` or `error`; optional `statusId` selects one record. Only the exact block's `program_status_changed` and `program_status_removed` events refresh the snapshot. |

`text` and `status` accept `maxSnapshots` (default 24, range 2–64). Unrelated
events do not spend snapshots or accumulate output; an overlong event line fails
the observation. [Rex events](https://www.superlogical.com/rex/docs/reference/events)
have no replay guarantee. Prefer exit, status or a final line on busy terminals.

One `timeoutMs` budget covers resolution, nested calls, observation and cleanup.
It defaults to the lower of 30 seconds and `rex.maxWaitMs`. Larger requests use
the cap and report it. Deadline or cancellation stops CLI and observer work, not
terminal programs. The extension checks the deadline before it admits a queued
state update. An admitted atomic write finishes even if it overruns, with deadline
coverage in the result.

A wait that spends its observation deadline or snapshot limit returns
`ok: false`, `outcome: "not_observed"`, and `data.ending` of `deadline` or
`snapshot_limit`, without tool error status. It keeps the last evaluated snapshot
and observer evidence; an interrupted read does not match. `timeout` instead
covers expiry before observation or a separate read timeout with work time left.
`cancelled`, `observation_failed`, `observer_ended`, `completion_unknown`, missing
target and CLI failures are distinct from a nonzero observed child exit. These
failures and a nonzero `child_exit` result carry tool error status in both hosts;
the flag alone does not identify the cause. No missed condition proves that it
never occurred or that the terminal stopped. Inspect state before another wait.

## Broad native capability

| `kind` | Arguments and effect |
|---|---|
| `catalog` | Optional case-sensitive literal `query`, `offset` and `limit` (default 50, range 1–100). Lists complete method names in installed order with installed, matched, returned and omitted counts and `nextOffset`. Continue with the same query. Each page reads the current catalogue, not a frozen snapshot. Output filtering does not bound discovery; failed or truncated discovery is not an empty match. |
| `describe` | Exact `method`; returns its installed schema and validation notes. Like `catalog`, it addresses the selected server without inherited context. |
| `api` | Exact `method` and optional JSON `args`. The extension preserves argument values, including nulls and empty objects. It checks conflicts with a resolved target but never injects IDs or rewrites the method arguments. |
| `lua` | `code` and optional JSON `args`; the script reads `rex.args`. `rex.call(method, params)` returns the result or `nil` and an error string. |
| `action` | Existing configured `action` name and optional JSON `args`, not a script path. |

Lua and action calls pass resolved session, block and client to the CLI.
`source: "inherited"` and `source: "focus"` resolve even without explicit IDs;
missing inheritance never selects focus. For Lua and actions, the CLI timeout uses
the remaining allowance rounded up to whole seconds, with a 10-second minimum;
other requests use a 10-second CLI timeout. The tool deadline still takes
precedence. An action can ask the operator; that time does not count towards the
Rex action's own limit, but the tool deadline ends the question. Lua's `rex.ui`
returns `unsupported`.

Server API calls and pane programs use the selected server. Lua helpers and
`rex.exec` run on the CLI machine unless their operation selects another server.
Client actions use the intended connected client. This extension does not expose
or configure remote access. CLI success does not prove inner success: check
returned failures, Lua errors and local exit codes. Multi-step and detached work
can leave partial effects after a failure or cancellation; no automatic rollback
or replay occurs.

### Verified read-only methods

The exact [read-only list](core.ts) is an ownership exemption, not permission.
`api describe` does not mark reads. These methods keep target checks and bounds,
but never access the claim store, even on failure or when that store is full:

- `block_creator.list`, `help.all`, `session.help`, `session.list`, `session.view`,
  `session.list_blocks`, `session.describe_block`, `session.list_clients`,
  `target.resolve`, `target.complete`, `client.list`, `client.inspect`,
  `server.version`, `server.whoami`, `server.status`, `hosts.list`.
- `com.superlogical.terminal.` methods `process`, `program_status`, `modes`,
  `input_mode`, `size`, `title`, `pwd`, `ports`, `list_dir`.
- `com.superlogical.tunnel.info`, `com.superlogical.onboarding.state`.

Every other API call, Lua script and action uses effect admission. This includes
snapshot and blob producers, retained clipboard and blob reads, generic invokers,
and focus, label and input changes. The installed Rex skill remains available
through normal Pi skill discovery.

## Ownership, interruption and cleanup

Before dispatch, the extension retains a `pending` record. An incomplete
acknowledgement or state update after dispatch retains unknown effects and an exact
claim ID. Raw native effects do not acquire ownership of arbitrary resources;
`create` owns only acknowledged created blocks. Inspect and reconcile the claim
before retrying. A repeated call ID does not replay the effect; a new ID does not
make a retry safe. Durable declares unsafe replay. Cancellation, session switch
or shutdown stops and drains extension CLI work, not retained terminal programs
or detached work.

Ordinary claims are session-wide `rex.ownership` entries outside model context.
Persistent sessions need an admitted user or assistant message before their first
write; SDK memory sessions retain claims only for their lifetime. Branch movement
keeps claims, but a new session ID or fork does not. File copies with the same
session header ID are the same owner; concurrent mutation by separate ordinary
hosts with that ID is unsupported. Durable serializes writes in the conversation's
`rex.ownership` document and starts forks without claims.

`owned` reads stored records without contacting Rex. With neither `recordId` nor
`phase`, pages show open claims (`pending`, `unknown`, `confirmed` with
resources). Finished claims are `closed`, `released` or `confirmed` without
resources. `owned` and `observe` accept an exact `phase`; `reconcile` pages open
claims unless it receives an exact `recordId`. All three accept `offset` and
`limit` (1–4, default 4). An absent or foreign ID returns an empty `owned` or
`observe` page, but fails `reconcile`, `cleanup` or `place`. When the store fills, effect
admission drops the oldest finished records, never open
claims; regular admission reserves a slot for owned cleanup. Settle open claims
if a new effect is refused.

### Observe retained work

`observe` reads presence, direct-child state, reported status and recent output
for one `recordId` or page. It uses the retained IDs and server instance and
rejects a `target` override. Reports carry `recordId`, stored `phase`, `observedAt`,
`complete` and resource `observations`. Timestamps mark independent reads, not
an atomic snapshot. Observation neither mutates claims nor waits for work to end.

- `presence`: `present`, `absent` or `unknown`. A changed or unavailable server
  is unknown, not absent; a present block identifies its current session and tab.
- `childState`: `running` for a direct child, `exited` with `last_exit.exit_code`,
  `unknown` if neither fact is available, or `unavailable` if the read fails.
  `process` holds the source snapshot. Here nonzero exit is successful readback.
- `status` and `capture` are untrusted data. `processError`, `statusError` and
  `captureError` mark unavailable fields without deleting successful ones.
  Resource and report errors explain absent, unknown or unresolved evidence.

A claim without acknowledged resources stays unresolved if pending or unknown;
a finished claim without resources is complete with no observations. `complete`
means the requested reads succeeded, not that the work ended. The page returns
`observed`, `observation_incomplete`, `timeout` or `cancelled`. Completed fields
survive interruption; one unavailable server does not suppress other reports.

`maxBytes` requests 256–16384 JSON bytes per tail, reduced by the default capture
cap and remaining page budget. The page shares one deadline and one
`rex.maxOutputBytes` budget across sequential reads. Each process or status field
also has a 16 KiB limit. Oversized fields produce errors, not clipped JSON. Retry
partial evidence with one exact record, not with another effect.

### Reconcile and clean up

`reconcile` alone inspects current state without changing the claim. With one
`recordId`, `recover: true` adopts only conclusive presence or absence of every
retained ID on the verified server. It preserves present blocks for cleanup or
closes a claim with none present. It refuses while a linked cleanup invocation
is still active, including its drain after cancellation. Recovery does not prove
that an earlier dispatch stopped or recover missed history. With one `recordId`,
`release: true` and a nonempty `note` release only bookkeeping after a read
attempt. Release neither undoes effects nor proves their absence.

`cleanup` requires an exact owned `recordId`. It resolves each retained block on
the same server instance across sessions. Unknown presence refuses cleanup before
any close; reconcile before retry. It closes only present owned blocks, never
unrelated blocks or empty parent sessions and windows. If every block is absent,
it closes the claim with `already_closed`, `data.absent` and no Rex effect or new
record. A closed claim also returns `already_closed`.

`forget: true` removes a finished record immediately or cleans up a confirmed
claim's blocks first. On success `forgotten` reports `data.closed` and `data.absent`
without a retained effect ID; failed cleanup keeps the records. Pending and unknown
claims must be recovered or released first.

## Status truth and its installed boundary

`snapshot` reports current ordinary host activity or this Durable conversation's
live tasks and scheduler states. An explicit block target overrides any saved
binding for readback. `bind` requires explicit server, full session ID and full
block ID; it verifies status and retains one inspection target per caller.
Snapshots recheck server host and instance. `unbind` accepts no target and removes
only the binding. Forks start without it. Binding writes confirm only local state
changes, not attachment or ownership. No background watcher runs.

Ordinary interactive Pi owns OSC 7501 status. The installed Rex API exposes
`program_status` readback, not a status setter; terminal `write` sends application
input. Native hosts have no verified attached output route and do not emit or
clear program records. RPC and headless sessions do not gain a terminal. Reported
status and host activity grant no permission and establish no task acceptance.

## Keep the conversation visible

Ordinary interactive Pi can tile its own confirmed `rex_terminal` floats beside
its conversation when a run ends with an answer or error or a dialog starts.
It does not act on quiet or aborted runs, `keepFloating: true`, other callers'
panes, or panes the operator moved, resized or minimised. A focused float waits;
so do all moves while the tab is zoomed or the conversation is not tiled. An
unchanged float that covers less than five percent of the conversation stays put.

The first move splits the conversation space in half, beside it if at least as
wide as tall, below it otherwise. Later panes stack in the last moved pane's space
while that pane remains tiled. No move takes focus. A fresh layout read precedes
each move; a change in focus or floating layout stops the pass. Rex has no
conditional move, so a concurrent edit after the read can race it. A refused or
unconfirmed move counts only if readback verifies it. After three failed moves
the pane stays put. No timer retries. Foreground Pi must own the inherited block;
session change or reload forgets pending moves. Durable, RPC, JSON and print
sessions do not move panes.

## Agents inherit their session's pane

A Durable conversation uses the recorded pane of the ordinary interactive
session at the top of its chain of creating owners, not the current requester or
the process that started the Durable host. The record holds the launch server,
block and process identity, not a session or tab location. It lives in
`<agentDir>/rex/session-panes/` and is usable only while the recorded Pi process
runs. Session shutdown removes its own record. RPC, JSON and print do not record
a pane. `rex_environment` identifies the inherited context or its absence.
Without a live record, inherited requests fail before resolution or creation.
Select an explicit resource or request `source: "focus"`; there is no automatic
fallback. When no pane is known, the native host's launch server remains a server
selection only, never a source of inherited block, session or client IDs.

## Caller-anchored terminal panes

`node extensions/rex/terminal-pane.ts split` and `node extensions/rex/terminal-pane.ts float`
implement the [terminal-pane contract](../../docs/conventions/terminal-pane.md).
Both read one bounded JSON request with a captured origin, literal program
arguments and working directory. The split defaults to the right with share
0.5 (`left` or `right`, share 0.15–0.85); it runs without a shell. The float
uses tab-relative `bounds`, optional `square: true` and the account's interactive
login shell. Both default to label `Reader`, use the exact anchor with no focus
change, and let Rex close the pane on successful program completion. The split
also tries to end the focused block's zoom without taking focus.

`created` confirms same-tab placement and returns exact server, host, instance,
anchor and block IDs (plus `layerId` for a float), not visibility or program
acceptance. `stale`, `unavailable` and `uncertain` are distinct. On uncertainty,
retain any receipt; do not automatically retry, fall back or close an unconfirmed
pane. Neither command reuses or types into a pane or retains an ownership claim.

## Pane stacking feed

`rex_terminal` commands and caller-anchored splits receive `PI_PANE_STACKING`
only for a local Unix-socket server with the Node executable and helper available.
Network endpoints, including loopback, get no offer. The value is a JSON argument
array `[absoluteNodeExecutable, absoluteHelperPath]`. Without it the command is
unchanged. Follow the [pane stacking contract](../../docs/conventions/pane-stacking.md)
for subprocess I/O, limits and fallback. Keep the named snapshot available while
a pane still needs a command from it.

A pane program can place its own Mac window over the terminal; Rex does not embed
it. The program runs under the Rex server and uses its accessibility and screen
recording access (`server.apple.privacy_status`). Stacking describes Rex's layout,
not client visibility. It follows the block across session moves and leaves out
minimised layers. A tiled zoom stays behind floating layers; a focused floating
zoom covers the window. On servers that expose only `zoomed_block_id`, it describes
the sole zoom. Hidden blocks report full cover. The helper coalesces layout
updates, reconnects with bounded backoff and exits on stdin EOF or signal. It
changes no layout and stores no state.

## Tab names

Ordinary interactive Pi projects its canonical session name, or the working
directory basename, into its own single-block Rex tab. It verifies the inherited
block's current tab and foreground PID. The label loses control and format
characters, collapses whitespace and is trimmed to at most 128 Unicode code
points. No other mode projects labels. The final label remains on exit.

Only the verified default (`Window ` plus the final eight window ID characters)
or the exact last automatic label for that tab qualifies. A manual edit ends
management until the verified default returns. Session start, interactive input
and a changed sanitised name trigger updates; no poll runs. A pending write is
retained before dispatch; a later read reconciles uncertain acknowledgement
without replay. The extension rechecks eligibility before writing, but Rex has no
conditional setter, so a simultaneous manual edit can race that write.

The separate `<agentDir>/rex/tab-labels/` store uses bounded records and
nonblocking per-record macOS locks. A contended step waits for real demand, not a
timer. Locks protect local record changes, never span CLI calls, and do not expire
while held. Session change cancels older work; only a matching unstarted claim
is withdrawn. Dispatched effects can remain uncertain.

## Return from a local reader

`terminal-origin.ts capture` and `terminal-origin.ts focus` implement the
[terminal origin contract](../../docs/conventions/terminal-origin.md). The opener
keeps the opaque origin with the request and reader window, never document
metadata. Missing evidence can leave an application-only origin. `focus` reads
that origin from stdin, revalidates the exact server instance and block and
returns `focused`, `stale` or `unavailable`. It uses the fixed trusted Rex CLI
without autostart, never guesses another target, and sends no application input.
The result identifies a tab, not a visible client or Mac window. Keep the action
label **Return to Rex**; stale or unavailable return does not prevent reading.

## Program resume

Rex 0.1.0-preview.25 and later restore sessions, tabs and panes on server restart.
A pane restarts its program only when it reported a command through OSC 7577 and a
Rex trust rule matches it; otherwise it returns as a shell. Pi reports only with
`OSC7577_TOKEN` and keeps it out of child environments. The Agent's `/restart`
passes the token to its replacement when available; see
[restart and continuity](../agent/README.md#recovery-and-delivery).

When resume is requested, the setup agent checks `rex server status` and runs
`rex config check [PATH]` with the binary for the server version in question.
This checks what that binary loads from the file, not the rules in effect on a
running server. For a target pane on a server that supports resume, inspect
`rex block call -b <block> program_resume_records` for the reported command,
`trusted`, `chosen`, `rule` and `untrusted_reason`. This method is not an exempt
read-only method in this extension.

Reuse a matching built-in or configured rule. If none matches, propose one
rule for the actual command words in order. For a plain Pi session in the
session directory, the narrow pattern is
`rex.set("resume.trust.pi", { command = { "pi", "--session", rex.match.uuid } })`.
A session outside that directory reports `--session <path>`; custom directories
and launch flags also need exact matches. Use `if rex.match and rex.match.uuid`
when older binaries must load the same config. Do not use wildcard trust. Obtain
approval once for any new or changed trust effect not already covered. The
setup agent applies the authorised edit and checks the rule without restarting
a live server unless that restart is separately covered.

This extension does not write trust rules or issue resume commands for created panes.
Resume does not grant a new server instance access to existing ownership claims.

## Review a Rex upgrade

The agent responsible for an authorised upgrade runs
`node extensions/rex/upgrade-review.mts [--baseline PATH]` on the Rex Mac before
and after the upgrade; `--help` gives usage. The default baseline is
`reviewed-rex.json` (`server` and `mac`). Capture the running, installed and
reviewed identities and the comparison evidence while the current binary still
exists. The report inventories running and installed builds, including staged
updates, and compares releases, terminal environment, API catalogue and CLI
agent guide. If the reviewed server binary is absent, the report names the
older available comparison or the missing baseline.

The helper's live calls to the running server are read-only and it never starts
that server. Its terminal and API probes use isolated servers with private
sockets, empty configuration and temporary state; the helper stops them and
removes their files. Exit status 1 means incomplete evidence or failure, not an
upgrade verdict. Match the reported candidate and comparison baseline to the
builds under review. Verify the version in use after the upgrade; an installed
or staged build need not be running. Exercise affected flows before advancing
`reviewed-rex.json` to the reviewed versions.

## Configuration and loading

Load `extensions/rex/index.ts` with Pi's normal extension configuration. It
registers ordinary tools and publishes a native contribution without an ordinary
shadow session. See [worktree routing](../../docs/conventions/worktrees.md).

Use the `rex` section of `<agentDir>/harness.json` or the environment overrides
below. See the [configuration contract](../../docs/conventions/extension-config.md).
Settings apply at extension or native host creation; registry values do not prove
which settings an open runtime uses.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| executable | `PI_REX_EXECUTABLE` | string | "rex" | reload | minLength 1; maxLength 4096 | Installed Rex executable name or path. The extension uses the supported CLI without a shell. |
| maxOutputBytes | `PI_REX_MAX_OUTPUT_BYTES` | integer | 65536 | reload | min 4096; max 1048576 | Maximum combined stdout/stderr bytes retained from one Rex CLI process. Core results have a separate aggregate bound. Capture is not a complete transcript. |
| maxWaitMs | `PI_REX_MAX_WAIT_MS` | integer | 120000 | reload | min 1000; max 300000 | Deadline cap for a complete Rex tool operation, including nested calls and cleanup. Background label CLI calls also use this cap. A larger request uses the cap and reports it. Deadline cancellation does not stop persistent terminal work. |
| maxRecords | `PI_REX_MAX_RECORDS` | integer | 128 | reload | min 2; max 256 | Maximum retained ownership and operation records per caller. |
<!-- harness:settings:end -->

## Defining host contracts

The [Durable contribution contract](../../docs/conventions/durable-contributions.md)
defines native installation and conversation documents. Ordinary registration,
retention, status and display use Pi's public extension and interactive surfaces.
