# Native app updates

The Markdown reader, App Pane and the Agent app build from their own sources and install outside the checkout.
Their extensions check the installed apps against the sources Pi loads.

## When an app is replaced

At each interactive Pi start and each `/reload` on macOS, the extension compares the installed
app's `build.json` with the build inputs that this Pi process loaded. Print, JSON and RPC modes
never check or build on their own. The check does not delay startup.

| Installed app | Result |
| --- | --- |
| Built from the same inputs (equal source digest) | Nothing happens. |
| Built from a later commit of the same history, with no uncommitted changes on either side | It stays installed without a notice, so an older Pi process never replaces a newer app. |
| Any other state: missing, unreadable, no source record, an earlier commit, a commit in unknown order, uncommitted changes on either side, or loaded sources outside Git | A detached background install starts without asking. |

A running install, found through the build's install lock, starts nothing and shows nothing. If
the last install for the same loaded source digest failed, the start does not retry it; it shows
one error that names the log and the update command. The explicit `/<name> update` command always
installs from the loaded sources unless an install is running, and a successful install removes
the failure record.

An install outlives the session that started it. Running app instances are never stopped; each
keeps its build until it closes.

## What the person sees

While an install runs, the footer shows `<App> update`. For the reader, `<App>` is `Markdown reader`
and the update command is `/markdown update`. For App Pane, `<App>` is `App Pane` and the command
is `/apps update`. For the Agent app, the Agent extension's own footer cell adds `Agent app update`,
and the update command is `/agent update`. If `/agent new` arrives while an install runs, or finds no
app, it says once that the app is installing and opens it when the install ends.

Notices identify the app and the result:

- Start: say the install runs in the background and give the log path.
- Success: direct the operator to open a new pane. If the extension counts running instances,
  say how many still use the previous build.
- Busy (explicit request only): say another install is in progress and the installed app stays
  until it ends.
- Failure: give the reason, say the previous app stays installed, and give the log path and update command.
- Earlier failure on automatic check: say the failure was for these sources, no retry ran, and the
  installed app stays. Give the log path and update command.

In either App Pane failure notice, mention the previous app and log only if each exists.

## Ownership

Each extension reads its own manifest, computes its own source digest and keeps its failure
record and log beside its app. They share no module. The
[Markdown reader](../../extensions/markdown/README.md#keeping-the-reader-app-current) and
[App Pane](../../extensions/apps/README.md#setup-and-permissions) document their own update paths.
