# Registry

`registry` is a deferred read-only lookup tool for host facts, live harness
settings, chat model metadata, and session resource provenance. It does not
activate tools, resolve credentials, crawl the filesystem, or append notes to
other tool results.

Use visible tools directly. Use Pi's built-in `tool_search` to activate
deferred tools, and use `codemode` `api(...)` inside scripts for tool and
namespace discovery.

## Query

| Argument | Purpose |
|---|---|
| `{}` | Host summary: selected model and thinking level, context estimate, cwd, session metadata, and Pi version/paths. |
| `kind` | `tool`, `command`, `skill`, `prompt`, `model`, `context_file`, or `setting`. Omit to search tools, commands, skills, and prompts together. |
| `name`, `match` | Case-sensitive `exact` (default) or `substring` match. Skills also match `skill:<name>`. Models use `provider/id`. |
| `search` | Whitespace-separated terms that must all match case-insensitively across names, descriptions, guidance, namespaces, or setting environment names. |
| `detail` | With `kind: "tool"` and an exact `name`, return parameter and output schemas plus `promptGuidelines`. |
| `provider`, `available`, `health` | With `kind: "model"`, filter by provider or cached availability, or run an offline catalogue review (`health: true`). |
| `limit` | Maximum records returned (default 20, range 1–100). |

```json
{}
{"kind":"setting","search":"pillars."}
{"kind":"model","health":true}
{"kind":"tool","name":"agent_compact","detail":true}
```

## Harness settings

`kind: "setting"` collects fresh snapshots from responding loaded publishers
under the [settings contract](../../docs/conventions/extension-config.md). Rows
show effective value, origin, validity, diagnostics, environment name, and
document path; secret values show only `set` or `unset`. Nonresponding or
unloaded extensions remain unknown.

## Models and offline health

`kind: "model"` covers the chat catalogue only. Cached availability does not
establish valid credentials or remote health. `{"kind":"model","health":true}`
reports local signals: explicit `expires-on-` model ID markers, a selected model
absent from an answered catalogue, missing or unresolved auth on the selected
model, and capability conflicts across duplicate provider/model rows.

## Durable agents

The Durable contribution registers the same deferred `registry` tool with
`replay: "safe"`. It reads tools from the tool task's registry snapshot,
skills/prompts/context files from the host resource loader, models from the
model runtime, and live settings from the host settings bus. The host summary
adds storage, conversation, and external agent identities plus contribution
coverage.

## Verification

```bash
node --test extensions/registry/*.test.mts
node scripts/extension-load-check.mts extensions/registry/index.ts
```
