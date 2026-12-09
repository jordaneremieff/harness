# Config

Config is one place to find, understand, create and change the settings that Pi and the harness read. `/config` opens the native Config app beside the conversation on macOS in Rex. The `config_*` tools give agents the same operations without the app. Pi's own `/settings` command stays available.

- `/config [words]` opens Config in a split to the right of the conversation, searching for the words. When this conversation already has a connected pane, that pane comes to the front instead.
- `/config update` builds and installs the app from the loaded checkout in the background. On interactive starts and reloads, Config follows the [native app update rules](../../docs/conventions/native-app-updates.md). If Node reports `EAGAIN` when it cannot start a build command, Config retries that command once per update under the install lock. After a terminal build failure, Config does not retry automatically with the same build inputs. The notice gives the available build log and assigns repair to the delivery owner. A pane that is already open keeps its current build until it closes.

## What it manages

- **Pi settings.** Every property of the settings schema that the running Pi installation ships (`schemas/settings.schema.json` under `getPackageDir()`), in the agent-directory file (`global`) and the project file (`project`). The installed settings reference (`docs/settings.md`) supplies sections, descriptions, documented defaults and the agent-directory-only markers. Properties in the schema but not in the reference are Pi's internal records; deprecated properties stay visible with their migration note. Keys outside the schema are shown as unregistered entries.
- **Harness settings.** Every setting that a loaded extension declares under the [extension configuration contract](../../docs/conventions/extension-config.md). Config learns each owner's declaration from its ordinary publication, lets the owner judge proposed values through that same publication, and writes the machine document (`<agentDir>/harness.json`, or `PI_HARNESS_FILE`). A structured setting declares its shape as a value schema, so the app shows its parts as ordinary inputs and Config checks a value against that shape before the owner judges it. Owners carry no code for Config: an extension that is added, removed or changed needs no Config code, and removing Config leaves the owners unchanged.
- **Tools.** Pi's `defaultTools` setting, resolved with Pi's own rules, beside the current session's active tools and the configured tool inventory.
- **Resources.** The extensions, skills, prompt templates and themes that Pi loads for the session's folder, by source: each configured package, the built-in extensions, the user and project resource directories (`<agentDir>/…`, `~/.agents/skills`, `.pi/…`) and the paths listed in settings. See [Resources](#resources).

Credentials, project-trust records, models and provider configuration, MCP configuration and other extensions' private stores are not settings here.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| app | `PI_CONFIG_APP` | path | &lt;agentDir&gt;/config-app/Config.app | next use | none | Installed native Config application that /config opens. |
<!-- harness:settings:end -->

## Targets, scopes and sources

A native pane uses the context of the Pi session that opened it.

- `machine`: the harness machine document. There is no project-scoped harness configuration.
- `global`: Pi's `<agentDir>/settings.json`.
- `project`: Pi's `<cwd>/.pi/settings.json`. Config writes it only when the host trusts the project; it never changes trust.

Config distinguishes the saved value, the resolved value and its source, and the value the running session uses.

Pi resolution uses Pi's public `SettingsManager` with the host's trust state. Project values override global ones and nested objects merge. Settings that the reference marks as agent-directory only ignore project values. Resource lists (the reference's Resources section) are combined from both files by Pi's resource loader. `defaultTools` follows Pi's `+name`/`-name` rules. A merged settings object is not proof of what a running consumer applied.

## Resources

Config resolves resources with Pi's public `DefaultPackageManager` over the saved settings files and the host's project trust, so the list and each resource's on or off state are what Pi loads after `/reload` or in a new session. The built-in extension names come from the installed settings reference. Resolution installs nothing: a configured package that is not installed in its configured form is named in a note, and its resources are absent. Resources that only command-line options add are not listed.

A switch writes the override entries that Pi's own resource screen (`pi config`) writes, in the settings file that holds the resource:

- A resource from a resource directory, a settings path or the built-in extensions: a `+pattern` or `-pattern` entry in that file's `extensions`, `skills`, `prompts` or `themes` list. The pattern is the path relative to the directory the resource was found under, or `builtin:<name>`.
- A resource from a package: the same entry in that package's filter for the kind, in the file's `packages` list. A package written as a plain source becomes an object with that filter. Under an empty filter, which loads none of the kind, the first file switched on is written as a plain entry, because a filter without plain entries loads every file.

A switch replaces earlier `+`, `-` and `!` entries for the same file in every form that Pi matches exactly: the pattern, the absolute path, the path relative to each base and, for a skill, its directory. Plain path entries stay, so a resource listed by path stays listed after it is switched off.

A switch becomes an ordinary draft of that setting, so Review, Save, conflicts and recovery work as for any other change. A second switch of the same setting builds on the draft and keeps the stored value its author first saw. Each switch shows what loads once the pane's drafts are saved: the page sends its unsaved resource settings with each `/resources` request, and Config resolves them the same way. The page also lists the settings' own `packages`, `extensions`, `skills`, `prompts` and `themes` values below the resources for direct editing.

**Edit** opens a resource that is one Markdown (`.md`) file, such as a skill's `SKILL.md` or a prompt template, in a Markdown reader pane to the right of the Config pane, in the same Rex tab, through the [Markdown file editor launch](../../docs/conventions/markdown-file-editor.md). The reader edits and saves the file; the pane moves and closes with Rex's own controls. The Config app sends the Rex route it inherited from its own pane, and Rex's helpers confirm that pane before they create the split. When the Markdown extension does not publish its settings in this process, the installed reader cannot edit a local file in a pane, or the Config window is not in a Rex pane, Edit refuses with the reason and opens nothing else.

## Changes

A change names an entry, an action and, for Pi entries, a scope:

- `set` stores a value at the entry's path.
- `unset` removes the stored override so that normal resolution selects the value; it never writes a copied default.
- `create` adds an explicit unregistered key where the Pi schema allows extra properties, or where no harness owner is available to validate the edit.
- `delete` removes an unregistered key.

Changes are desired values, not toggles, so a retry is safe. Each change carries the stored value its author saw (`base`), or the request carries the expected document revision. Under the document's lock the backend compares them with the current file. A different current value at the same path is a conflict and nothing in that document is written; a change to another path is kept. Config never replaces a malformed or unreadable document.

Before a harness change is written, each affected owner judges the complete proposed document through its ordinary publication: Config writes the proposal to a private file, names it in `PI_HARNESS_FILE` for one synchronous request with the environment names of that owner's fields removed, and restores the environment and every consumer's view at once (see [Writes](../../docs/conventions/extension-config.md#writes)). The owner therefore judges the stored value even where an environment value masks it in this process. Config refuses changes when the owner marks a proposed setting invalid or reports incomplete diagnostics. A section that no loaded owner publishes is unmanaged: its values stay, and it accepts only explicit raw edits that report that no owner judged them. Unknown keys in an available owner's section stay unregistered; they can be removed but not set. Pi changes are checked against the installed schema and loaded through Pi's `SettingsManager` before they are written.

One request can change several documents. Config validates all of them first and writes none when any change is invalid. It then writes each document atomically under that document's lock and reports exactly which documents it wrote; it does not promise atomicity across files.

### Locks and files

The machine document follows the [owner writer rules](../../docs/conventions/extension-config.md#writes). Pi settings files use Pi's own lock: `proper-lockfile` on the resolved file path with `realpath: false`. Config keeps symbolic links and writes through hard links. It reports the revision read back from the file.

### When a change applies

- Harness owners declare when they read saved changes: at the next use, after `/reload` or in a new ordinary session, in a new Durable host, or when the reading process restarts. A fresh publication shows what the settings resolve to now, not what an owner already loaded, so Config reports the session effect as unknown for reload and restart settings. An environment override masks the saved value even if invalid input makes the owner use its default.
- Pi reads its settings files at startup and at `/reload`. Config compares the running session's settings with the saved result and reports a pending reload where they differ. An edit to a global value that the trusted project fully overrides reports that mask instead. Some Pi settings are read only at process start; Pi does not declare which, so Config says that a new process may be needed.
- The current session's active tools change at once through Pi's public tool controls. That change is not saved; `defaultTools` is.

## Tools

- `config_find` searches the catalogue and returns bounded rows.
- `config_get` returns scopes, saved values, resolution and source, masking, defaults, owner state, declared timing, and the loaded session value where the host exposes it, with document revisions.
- `config_edit` previews or commits a batch of changes. A commit requires the document revision or each change's `base`.
- `config_tools` shows the configured tools, the active ones and the resolved `defaultTools`, and changes the current session's active tools where the host allows it.

Tool cards follow the [emission grammar](../../docs/conventions/emissions.md). Search pages give the exact next call on expansion. Secret entries show set state only, and edit cards withhold supplied values and bases. An oversized edit receipt preserves the known outcome and directs the reader to read the settings before another edit.

Tool results never include complete files or secret values.

Ordinary sessions and Durable agents share the same settings backend. Only ordinary sessions register `config_tools`. Concurrent requests with the same `requestId` and changes share one result in the same backend. Reusing that ID for different changes while the request is in progress or its receipt remains cached is refused. Edits are not replayed after process loss: an interrupted edit may have been committed, so read the entry before you retry.

## Native app

The app is a thin native shell around one web page. It holds the operator's drafts and presentation; every read, validation and write goes through the backend of the Pi session that opened it.

### Live bridge

`/config` starts a loopback endpoint for the session (`http://127.0.0.1:<port>`) and passes the app a private one-use file, `--live <path>`, that holds `{version:1, endpoint, token}`. The app checks the file's owner, mode and identity and removes it before it connects. Each request is an HTTP POST with `Content-Type: application/json`, `Authorization: Bearer <token>`, the endpoint's Host and no Origin; the bridge refuses anything else. Request bodies are at most 1 MiB. Errors return `{ok:false,error}`. The shapes are in `protocol.ts`.

| Path | Request | Response |
|---|---|---|
| `/connect` | `version:1, client, build?` | `context`, `label`, `build` |
| `/poll` | `client, after` | `sequence`, `command` (`reveal` with an optional query) or `null`, `changed` |
| `/catalogue` | `client, generation` | `generation`, `catalogue` |
| `/edit` | `client, request` | `result` |
| `/resources` | `client, drafts?` (unsaved resource settings by scope and key; `null` removes a key) | `resources` |
| `/resources/toggle` | `client, toggle` (`key, enabled, pending?`) | `change`, the draft change for the switch |
| `/resources/open` | `client, key, pane?` (`server, block`: the Config pane's inherited Rex route) | `result` |
| `/tools` | `client` | `tools` |
| `/tools/apply` | `client, change` | `result` |
| `/close` | `client` | none |

A poll waits at most 25 seconds. It returns `changed: true` after a committed edit from any route in that session, and when another process has changed one of the settings files since the pane's last catalogue, so the app refreshes. The endpoint closes when the session ends, switches, forks or reloads; the app then keeps its drafts and asks for a new `/config`.

### Interface

Search by label, key or owner. The header identifies the Pi session, working directory and project trust. The Pi scope selector changes where new Pi edits go; it does not move drafts. Use **Details** to see saved and resolved values, defaults, overrides and when the change applies. Tools shows session activation above the saved Pi tool settings. Open Advanced for deprecated, internal, unregistered or unmanaged settings.

**Form** and **JSON** switch a structured setting between its typed inputs and the JSON that they write. Config preserves object member order.

**Review** shows the destination and validation for each draft. **Save** reports what was written and what still needs attention. **Revert** discards unsaved changes across all scopes. If a pane closes or loses its connection, open `/config` from the same agent directory and working directory to recover its drafts. Check the stored value before you retry a save that did not return a result.

Press `⌘F` to search, `⌘S` to save and `⌘W` to close the pane. **View** has Bigger Text (`⌘=`), Smaller Text (`⌘-`) and Default Text Size (`⌘0`); the page reflows at each size, and Config keeps the size for its next launch. Use `↑` and `↓` to move between rows, `Return` to open Details, and `Esc` to close Details or a dialog. Use `Tab` to move between controls, including Revert, Review and Save.

### Offscreen checks

For a real bridge in an isolated test session, run `Config --check-live <capability> --script <file.js> --out <directory>` with absolute paths. The check consumes one launch capability and does not place a Rex pane. It uses a recovery directory under the output path. The script is a trusted async function body; return a JSON value for `result.json`. The check writes four PNGs of the final page state without a second connection.

In the script, `window.__configCheck` exposes `search(text)`, `open(id)`, `setDraft(id, scope, value)`, `setRaw(id, scope, text)`, `revert(id, scope?)`, `preview()`, `save()`, `state()`, `refresh()`, `snapshot(name)`, `zoom(level)` (one of the View menu's sizes, not kept), `resources()` and `toggleResource(key, enabled)`. `preview()` and `save()` return the bridge edit result, or `undefined` when the page did not receive a result. `snapshot(name)` writes `capture-<name>.png`. These controls are not available in a normal pane.

## Checks

```bash
node --test extensions/config/*.test.mts extensions/config/native/web/app/*/*.test.mts
node extensions/config/native/build.mts test
node scripts/extension-load-check.mts extensions/config/index.ts
```

These checks establish the backend's file, validation and resolution behaviour and the tool and bridge contracts. They do not establish how the native pane looks or feels in Rex; that needs the app's checks and use.
