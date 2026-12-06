# Pane appearance

Native pane apps with Catppuccin pages share one machine file for appearance and flavour. Each app
reads and writes it with its own code, without a shared runtime module or knowledge of other apps.
Each app bundles the [shared palette](../../assets/README.md) at build time.

## The choice

- **Appearance**: `system` follows the macOS appearance; `light` and `dark` fix it.
- **Dark theme**: the Catppuccin flavour of the dark appearance: `frappe`, `macchiato` or `mocha`.
  The light appearance always uses Latte.

Each app offers both choices in its own chrome.

## The file

The file is `<agentDir>/pane-appearance.json`:

```json
{ "version": 1, "appearance": "dark", "darkTheme": "mocha" }
```

- `version` is `1`. A file with another version, or one that does not parse, counts as absent.
- An absent file, or an absent or unknown value, means `system` and `frappe`.
- Other keys are ignored and need not survive a write.

The agent directory is `PI_CODING_AGENT_DIR` (with a leading `~` expanded), else `~/.pi/agent`.
Each app's install resolves that directory when it builds the bundle and records the absolute
file path as `paneAppearance` in the bundle's `build.json`. The app reads that field at launch,
so its file does not depend on the environment that launches it. A bundle without the field
keeps the choice in memory only.

## Writing

A writer replaces the whole file atomically: it writes a temporary file in the same folder with
mode `0600`, then renames it over `pane-appearance.json`. A writer that changes one value keeps the
other value as it last read it. Writers never edit the file in place.

## Following changes

Each app reads the file at launch and watches its folder. On a folder change it rereads the file
and applies a changed choice to all its windows and panes, native paper and application appearance.
Open panes across participating apps receive the change within about a second. Pages select the
flavour with `data-dark` on the root element.

## Checks

Check modes (verification runs, image exports and presentations) never read or write the live
file. They keep the choice in memory, set from their own options, or use an explicit scratch file
that the check itself creates.
