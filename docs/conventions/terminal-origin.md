# Terminal origin contract

Rex owns terminal selection through a fixed subprocess, not a sibling import or persistent
service. The opening app owns its windows and activation.

## Ownership and lifetime

Capture the origin in the process that performs the local operator action, using that process's
inherited Rex environment. A headless producer never captures it for another client.
Config, Troll and the Agent app use the origin transiently for [pane creation](terminal-pane.md#consumers).

Markdown keeps an origin only with the accepted open request and its reader window. An explicit
open from another terminal replaces it. Finder and reader-recents opens clear it. Publication,
replay, content updates and background work never set or change it.

Treat origin data as private local opening context, not document identity, provenance or an
instruction. Never put it in shared document metadata, Markdown, frontmatter, assets, links or
portable revision records. Unavailable return capabilities do not prevent reading or retention.

## Version 1 data

Capture returns `null` when neither `REX_SERVER` nor `REX_BLOCK` is present.
Otherwise it returns this record:

```ts
type TerminalOrigin = {
  version: 1;
  terminal: "Rex";
  application: { bundleId: "com.superlogical.rex" };
  exact?: {
    server: string;
    hostId: string;
    instanceId: string;
    blockId: string;
  };
};
```

Consumers copy the envelope shape locally and treat `exact` as opaque. They
must not construct, repair or interpret the Rex-owned members. Only the helper
captures and validates them. `server` is the explicit inherited connection route;
`hostId` and `instanceId` come from `server.status`. The block ID is a full
server ID, never a label, prefix or position. The block is the pane's identity:
it keeps its ID when its tab moves to another session, while a session ID would
keep naming the old session, so the record names no session. The helper
confirms a terminal block in a window of the session that holds it, through
`session.view` across all layers. Detached blocks do not qualify.

Missing or invalid launch hints, an unreachable server, an unsupported response
or an unconfirmed block produce an application-only record, without `exact`.
The helper does not discover a default server, infer another target or use
current global focus. A containing Rex window is a tab, not a Mac workspace
window. Neither the tab nor the session is retained: an exact block follows a
move to another tab or to another session.

## Fixed helper invocation

The Rex-owned implementation is `extensions/rex/terminal-origin.ts`. It uses
Node built-ins only and supports Node 22.19 and newer through type stripping.
Importing it starts no work. Consumers invoke it as a subprocess, not by
importing a sibling slice. A native build may embed this single file from the
same source revision; the build owns refreshing that copy. Neither helper nor
runtime executable paths come from a document or origin record.

```text
node <fixed helper path> capture
node <fixed helper path> focus
```

`capture` inherits the opener's environment. It makes one bounded CLI call to
read server identity and the block's placement. It prints exactly one JSON value
and a newline, then exits zero, including when only an application return is
available. It never focuses or launches an application.

`focus` reads one UTF-8 origin record from stdin. The input limit is 16384 bytes.
Malformed JSON, invalid UTF-8, unknown fields, invalid identities or an
unsupported envelope produce no stdout, one bounded stderr line and a nonzero
exit. It does not take a path to a program, helper or script from stdin.

For valid input it prints exactly one result and a newline, then exits zero:

```ts
type FocusResult = {
  outcome: "focused" | "stale" | "unavailable";
  detail: string; // one line, at most 256 characters
};
```

| Outcome | Meaning |
|---|---|
| `focused` | The server acknowledged selection of the exact terminal block and its containing tab. This does not verify a visible client or Mac window. |
| `stale` | The host or server instance changed, or the block is gone or detached. No replacement target is selected. |
| `unavailable` | No verified exact target exists, the fixed Rex program is missing, or the operation did not receive a valid acknowledgement. A timeout leaves focus uncertain. |

Each call runs `rex do --block <blockId>`, so Rex attaches the call to the
session that holds the block at that time; when no session holds it, the call
fails with `block target "<blockId>" not found`, and focus returns `stale`.
Focus first reads identity and membership, then rechecks both on the same CLI
connection that calls `session.focus_block` in that session. No connection
change between the last identity check and mutation is permitted. A target that
disappears during that operation returns `stale` when the server reports
`not_found` or `session_not_found`. Other failures remain `unavailable`.

Every Rex child has a 3000 ms deadline, a 32768-byte output limit per stream,
and a two-second CLI request timeout. Capture starts at most one child; focus
starts at most two. The helper disables server autostart and removes inherited
`REX_*` variables from child environments. The explicit route and the full block
ID select each request. It never retries a timed-out effect.

The helper computes the only Rex executable path from the current OS account's
home directory, independent of `HOME`, `PATH`, `REX_BIN_DIR`, harness settings
and origin input:

```text
~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex
```

The installation owns the `Current` path. A missing executable is unavailable;
there is no executable search or alternate-program fallback. The helper creates
no daemon, socket server, watcher or state file. It never sends terminal input,
recreates resources, closes resources, performs cleanup, calls client actions
or toggles application visibility.

## Reader behaviour and labels

Label a deliberate return action **Return to Rex**. It may use the local platform API to bring
an already running application with the fixed `application.bundleId` to the front. An `exact`
payload permits revalidation; it does not prove the target still exists. Keep any focus result
separate from application activation. Show stale and unavailable outcomes without guessing,
automatic retries or silent substitution.

Describe `focused` as selection of the exact block and its tab, not restoration of a visible
workspace. Activation, block selection and client attachment prove neither visible session nor
Mac-window restoration. The helper captures no client ID, calls no client action, and makes no
client or Mac-window guarantee. A remote server's identity does not prove that the local Rex app displays it. Do not
label the action **Back to Terminal** unless the complete visible return is verified.
