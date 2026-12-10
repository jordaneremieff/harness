# Config

Config is one place to find, understand and change the settings that Pi and the harness read. The `config_*` tools give agents the operations, and `/doctor` checks the saved settings for drift. Pi's own `/settings` command stays available.

`/doctor` reports, in one notice:

- values that Pi's settings schema or a loaded extension rejects;
- saved keys that Pi's schema or no loaded extension declares, and Pi settings that Pi marks as deprecated;
- sections of the machine document whose extension does not load;
- environment values (`PI_*`) that mask a saved value in this process;
- model references (`provider/id`) in saved values, and every entry of Pi's `enabledModels`, that no authenticated model matches.

## What it manages

- **Pi settings.** Every property of the settings schema that the running Pi installation ships (`schemas/settings.schema.json` under `getPackageDir()`), in the agent-directory file (`global`) and the project file (`project`). The installed settings reference (`docs/settings.md`) supplies sections, descriptions, documented defaults and the agent-directory-only markers. Properties in the schema but not in the reference are Pi's internal records; deprecated properties stay visible with their migration note. Keys outside the schema are shown as unregistered entries.
- **Harness settings.** Every setting that a loaded extension declares under the [extension configuration contract](../../docs/conventions/extension-config.md). Config learns each owner's declaration from its ordinary publication, checks proposed values against that declaration, and writes the machine document (`<agentDir>/harness.json`, or `PI_HARNESS_FILE`). A structured setting declares its shape as a value schema, and Config checks a value against that shape. Owners carry no code for Config: an extension that is added, removed or changed needs no Config code, and removing Config leaves the owners unchanged.
- **Tools.** Pi's `defaultTools` setting, resolved with Pi's own rules, beside the current session's active tools and the configured tool inventory.

Credentials, project-trust records, models and provider configuration, MCP configuration and other extensions' private stores are not settings here.

## Targets, scopes and sources

- `machine`: the harness machine document. There is no project-scoped harness configuration.
- `global`: Pi's `<agentDir>/settings.json`.
- `project`: Pi's `<cwd>/.pi/settings.json`. Config writes it only when the host trusts the project; it never changes trust.

Config distinguishes the saved value, the resolved value and its source, and the value the running session uses.

Pi resolution uses Pi's public `SettingsManager` with the host's trust state. Project values override global ones and nested objects merge. Settings that the reference marks as agent-directory only ignore project values. Resource lists (the reference's Resources section) are combined from both files by Pi's resource loader. `defaultTools` follows Pi's `+name`/`-name` rules. A merged settings object is not proof of what a running consumer applied.

## Changes

A change names an entry, an action and, for Pi entries, a scope:

- `set` stores a value at the entry's path.
- `unset` removes the stored override so that normal resolution selects the value; it never writes a copied default.
- `create` adds an explicit unregistered key where the Pi schema allows extra properties, or where no harness owner is available to validate the edit.
- `delete` removes an unregistered key.

Changes are desired values, not toggles, so a retry is safe. Each change carries the stored value its author saw (`base`), or the request carries the expected document revision. Under the document's lock the backend compares them with the current file. A different current value at the same path is a conflict and nothing in that document is written; a change to another path is kept. Config never replaces a malformed or unreadable document.

Before a harness change is written, Config checks the value against the owner's published declaration: type, bounds, choices and value schema. A value that fails is refused. Checks that an owner applies beyond its declaration, such as relations between its fields, appear in its next publication; `/doctor` reports them. A section that no loaded owner publishes is unmanaged: its values stay, and it accepts only explicit raw edits that report that no owner checked them. Unknown keys in an available owner's section stay unregistered; they can be removed but not set. Pi changes are checked against the installed schema and loaded through Pi's `SettingsManager` before they are written.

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

## Checks

```bash
node --test extensions/config/*.test.mts
node scripts/extension-load-check.mts extensions/config/index.ts
```

These checks establish the backend's file, validation and resolution behaviour, the drift report and the tool contracts.
