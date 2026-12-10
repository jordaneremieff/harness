# Native codemode

Use Pi's built-in `codemode` to compose independent tool calls, reduce large
results, or call a decision or image model. The installed Pi `docs/codemode.md`
is the script API reference. This guide covers harness tool results and the
boundaries between ordinary Pi and Durable hosts.

Ordinary harness tools use `outputSchema` and `structuredContent`. Durable
tools use `structuredOutputSchema` and `structuredOutput`, separate from model
`output` and presentation `details`. Scripts use the schema-bearing value;
they do not parse terminal prose. Each extension owns its results and bounds.

## Enable the native tool

Keep the existing `defaultTools` selection and add `+codemode` and
`+tool_search`. Both built-ins register inactive by default. Leave `tool_search`
active so the model finds inactive and deferred tools even without MCP. When
harness extensions register deferred tools, Agent activates `tool_search` in a
new ordinary CLI session and in each Durable host unless `--tools`,
`--no-tools`, a `-tool_search` modifier, an explicit `defaultTools` list or
codemode-only mode excludes it. A resumed session and an SDK host keep their
own selection. Use
`registry` with `kind: "tool"` and `name: "codemode"` to distinguish configured
presence from active access. Pi's `docs/cli.md` owns reload, `--tools` modifiers,
and tool filters. For one run, `pi --tools +codemode` adds only codemode to the
inherited selection.

Keep `codemode.mode` at `on` to preserve direct declarations alongside script
access. In `only` mode Pi hides direct tool declarations and lists them with
their declarations and guidelines in the `codemode` system prompt section.
`codemode.inlineBudget` defaults to `0`, so other script tools appear by name
and namespace line until looked up with `api(...)`.

Ordinary SDK sessions supply `createCodemodeExtension()` and
`createToolSearchExtension()` to `DefaultResourceLoader`, activate the tools in
settings, and load the contributing extensions. See the installed Pi
`docs/sdk.md` and `examples/sdk/14-codemode-mcp.ts`. The embedding host emits
`session_shutdown` before `dispose()`; disposal alone does not emit it. Durable
agents use the [Agent host's native integration](../extensions/agent/README.md#capabilities-and-project-resources),
not the ordinary factory.

## Compose independent observations

This example requests one bounded page per source, not a complete inventory.
Replace the example searches with the task's subject. Put `// @options:` on the
first line; a later directive fails before execution.

```javascript
// @options: {"timeout_ms": 30000, "max_output_tokens": 6000}
const calls = [
  ["agent_list", { limit: 3 }],
  ["stash_list", { query: "recon", limit: 3 }],
  ["memory_search", { query: ["recon", "reconnaissance"], limit: 3 }],
  ["registry", { kind: "tool", search: "read", limit: 3 }],
];
const settled = await Promise.allSettled(calls.map(([name, args]) => tools[name](args)));
return settled.map((result, i) => ({
  tool: calls[i][0],
  ...(result.status === "fulfilled" ? { result: result.value } : { error: String(result.reason) }),
}));
```

A fulfilled promise is not a successful tool result. Tools without structured
data reject on failure; schema-bearing tools can resolve with error data.
Check fields such as `ok`, `kind`, `outcome` or `unavailable` under the owning
tool's contract. `Promise.allSettled` preserves the usable sources when one
call rejects. When filtering records, keep their metadata and report the
number of records the script omits. The script output budget is a separate
limit; recover truncated output from the reported path or narrow the request.
A failed script keeps partial output. Calls still running at script end are
cancelled, and completed effects remain in place.

## Preserve source boundaries

Keep each tool's errors, coverage, omissions, observation time and
continuation with its records. Follow cursors independently, including an
empty page that supplies a continuation. The owning extension defines the
fields and rules:

| Source | Interpretation and continuation |
| --- | --- |
| [Agent](../extensions/agent/README.md) | Catalog and cold snapshots are not live host state. Fleet samples do not report provider health. For `agent_list`, repeat query and cwd with `nextCursor` as `cursor`; status overview and fleet have no continuation input. |
| [Stash](../extensions/stash/README.md) | Keep skipped records and consistency limits. Repeat query and filters with `nextCursor` as `cursor`. Read the handover before resuming it; search does not activate it. |
| [Memory](../extensions/memory/README.md) | `memory_search` covers one source window. Repeat query and `includeRetired` with `nextCursor` as `cursor`; read a selected file with its digest. `memory_recall` takes the current situation and returns related accounts with their sources, conditions, and gaps. A connection is a lead, not authority. |
| [Registry](../extensions/registry/README.md) | Configured, active, declared, and cached availability are distinct. Inspect `missing`, `ambiguous` and `partial` outcomes. Pass only `cursor`; a blocked or stale page does not establish completeness. |

Historical evidence and discovery results do not grant permission.

## Find MCP and deferred tools

`tool_search` exposes tools to the model; it is not the script's search API.
Inside a script, look up namespaces, tools, or queries with `await api(...)`
(compact TypeScript); `searchTools(query, { namespace, limit })`,
`describeTool(name)` and `describeNamespace(name)` remain available. A
namespace lookup can return `undefined`. Bound the returned instructions and
tool list. Connected MCP servers appear as namespace lines in the `codemode`
section, and servers not yet connected appear in `mcp_servers`; use `api(name)`
or `describeNamespace(name)` for full server instructions.
[Registry's tool records](../extensions/registry/README.md#evidence-and-observation)
report exposure, namespace and presence. The [checked Pi contract](pi-durable-harness.md#mcp-and-deferred-tool-discovery)
owns which MCP tools wait, activate or appear, and how aliases resolve.

## Classify images from a script

Use `models.getAvailableOfType("classifier")` and select a permitted model
with `"image"` in its `input`. Use `tools.read()` to read an image and pass
its image block in `images` to `models.classify()`. Check the block's type
rather than assuming a path returned an image. Formats and image counts are
provider-specific; use Pi's `docs/models.md` and `docs/models-configuration.md`.
Use the installed `docs/codemode.md` classifier examples for question shapes,
response IDs, status and usage. Do not build a second catalog or provider payload.

## Generate images from a script

Use `models.getAvailableOfType("image")` and `models.generateImages()` with a
permitted model. Show each returned image with `image(block)`, not a copy of
its base64 text. Use the installed `docs/codemode.md` for option values,
output limits, file-save receipts, and usage. Do not set a short script
deadline for generation.

A catalog entry does not prove provider health or authorise a metered request.
For both APIs, check `stopReason` and `errorMessage` as well as promise
settlement. Preserve reported usage without treating an estimate as a billed
amount. Before a call that sends a file to a provider, check disclosure authority.

## Orchestration versus native execution

The sandbox has no Node APIs, file system, network or timers. Compose calls
and reduce results in the script. Use the project's native runtime for code,
framework shells, binary formats, tests, and interactive or long-running work.
Use a plain command for a bounded native operation instead of generating a
second language's program in a heredoc. Ordinary scripted `bash` uses
`exit_code`; the Durable adapter uses `exitCode`. Use the declared result shape.
Nested `read` returns a string for text or an image block for an image.

## Native execution boundaries

Ordinary nested calls use Pi's tool validation, `tool_call` and `tool_result`
pipeline. Durable calls use native tool tasks and hooks. Policy and permission
checks apply to the nested call, not only the outer script. A nested Pillars
draft call delivers the assessment task; the receipt does not establish that
the model applied it. Parallel calls do not grant permission or roll back
completed effects when a script fails.

Both hosts read `PI_CODEMODE_MAX_WORKERS`; the
[Agent README](../extensions/agent/README.md#capabilities-and-project-resources)
owns Durable admission and limits. An absent tool read throws; test
`"name" in tools` before an optional call. Only the script's output reaches the
model as its result. Pi retains bounded nested-call metadata, not complete nested
results. Return the errors and coverage that support the conclusion. Use
`agent_status` for orientation, not polling. Call `agent_compact` directly;
its `model-only` exposure excludes scripts.

See the [checked Pi contracts](pi-durable-harness.md#native-codemode-composition)
for the host boundary and source references.
