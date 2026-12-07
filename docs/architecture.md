# Architecture

[Setup](#setup) installs the package. The [repository instructions](../AGENTS.md)
govern changes.

## Setup

The installing agent reviews the source before installation: Pi packages
execute code and supply instructions with access to the local system. Obtain
source trust and permission to register the selected package if the request
does not already cover them. Do not replace a registration as a first install.

### Development checkout

Install development dependencies with `npm ci` in the checkout used for edits.
Prepare and check a detached snapshot of an accepted `main` commit as in
[Activate](conventions/worktrees.md#activate). For the first registration,
use `pi install /absolute/path/to/harness.releases/<name>` in place of the
expected-entry switch. Pi uses that path directly without copying it or
installing its dependencies. Never register the working clone on this route.
The installing agent confirms the resource source and exercises the intended
behaviour in a fresh process on the configured route. The
[development workflow](conventions/worktrees.md) owns later switches.

### Install from Git

Register the authorised Git source without a ref to start from its default
branch. Use the approved SSH or HTTPS route and existing access. For example,
with an authorised SSH source:

```bash
pi install git:git@github.com:OWNER/harness
```

The maintenance agent checks `pi list`, resolves the managed clone and verifies
its remote and tracked branch. Inspect tracked changes with `git status` and
clean targets with `git clean -ndx`. Pi matches package identity across user and
project scopes, so check every match before `pi update <source>`. When the
commit changes, Pi resets the clone, cleans untracked and ignored files and
reinstalls dependencies. Preserve independent work and settle processes that
still use the clone before an in-place update. Hold an uncovered overwrite for
an exact decision. Confirm the loaded source and commit in a fresh process.
Do not change transport or credential access without authority for that change.
Do not update at startup or include unrelated packages.

### Machine configuration

Package installation does not activate shared startup instructions. If the
request includes them, the installing agent reads
[`config/pi/agent/AGENTS.md`](../config/pi/agent/AGENTS.md) and the effective
global context file in the selected Pi agent directory. Check existing files,
links and higher-priority context filenames before proposing a change. With
no existing instructions to preserve, recommend a link from the agent
directory's `AGENTS.md` to the inspected file in the development checkout.
If global instructions already exist, recommend a merge that preserves them.
Show the exact source and destination or the merged text. Obtain approval once
for the exact edit if no prior grant covers it. The installing agent applies
the approved edit and verifies discovery in a fresh process. Otherwise leave
global context untouched.

Keep machine-local rules outside the repository. Pi loads the selected global
context and the ancestor context files for the session directory.

Read [which files stay live from the working tree](conventions/worktrees.md#pi-configuration).
Configure extensions through [the machine document](conventions/extension-config.md),
not through `config/`.

### Turn an extension off

"Turn off" has three meanings. Select the one that matches the request:

1. **One feature.** Settings tune an extension while it stays loaded. The
   description of each setting, in the extension's README table and in
   `registry {"kind":"setting","search":"<extension>."}`, states what it gates
   and what stays available. A set `PI_*` environment variable wins over the
   machine document, so a `harness.json` value for that key has no effect
   until the variable is unset. See the
   [configuration contract](conventions/extension-config.md#settings-and-resolution).
2. **Every feature of one extension.** No harness extension has an
   extension-wide `enabled` setting. Stop loading the extension instead.
3. **Stop loading.** Pi loads what the `packages` and `extensions` entries in
   its settings select, plus any `-e` launch paths. For any tool the extension
   registers, `registry {"kind":"tool","name":"<tool>"}` shows
   `sourceInfo.source`, the entry or path that loaded it, and
   `sourceInfo.path`, its entrypoint. An
   extension that registers no tool or command has no registry record; use
   `pi list` for the configured sources.
   - For an extension loaded through the harness package entry, disable the
     extension resource in `pi config`, or add an exclusion such as
     `"-extensions/<name>/index.ts"` to the package entry's `extensions` filter.
     See "Select package resources" in Pi's `docs/packages.md` and
     [Pi configuration](conventions/worktrees.md#pi-configuration).
   - For an extension that has its own settings entry, remove that entry.
   - `pi remove <source>` removes one configured source. For the harness
     package source, that removes every harness extension and skill.

   Start a new Pi process after the change. Stopping a load leaves the
   extension's stored data in place.

## Load model

Pi loads the skills and extensions named by the `pi` key in
[`package.json`](../package.json). Other files are not package resources.

- `npm run warmup:jiti` runs the package's extension entrypoints through the
  [entrypoint load check](conventions/worktrees.md#checks) to warm jiti's
  transpilation cache. It is an optional operator step, not a build or
  acceptance check: it loads no deliberately lazy view and proves no runtime
  behaviour.
- Extensions are TypeScript sources that Pi loads through jiti. There is no
  build step. Pi requires Node 22.19 or newer; Node runs the direct TypeScript
  tests through `node --test` over the glob in the `test` script.
- Pi's extension loader binds the core AI, agent, coding-agent, TUI,
  and upstream TypeBox imports to its running installation. Harness-owned
  schemas use pi-schema instead of TypeBox. Chord, Pi Durable, pi-schema,
  Codemode, and MCP resolve through declared runtime dependencies. A peer
  declaration alone does not establish loader binding. The [session host roles](conventions/session-host-roles.md)
  distinguish the ordinary primary from independent Durable storage hosts;
  the [contribution convention](conventions/durable-contributions.md) defines
  native capabilities. See [the durable-harness track](pi-durable-harness.md)
  before selecting a runtime or remote integration surface.
- `package-lock.json` pins the development dependency snapshot for reproducible
  standalone checks. Refresh it with the Pi release used to validate the harness.
  Run `npm ci` in each affected checkout after a lockfile update. A new worktree
  or snapshot needs its own `npm ci`.

The manifest activates extensions and skills. Other tracked package content has
explicit consumers:

- `pillars/` is the doctrine corpus served by the
  [Pillars extension](../extensions/pillars/README.md). The
  [Troll extension](../extensions/troll/README.md)'s instructions name its entries by
  identifier.
- `config/` holds the source for machine-independent global Pi rules under
  `config/pi/agent/AGENTS.md`. Machines deploy it through the explicit setup
  above; no package manifest entry activates it.
- `docs/` explains this repository and owns repository conventions.
- `scripts/` contains repository automation.

Run maintained evaluations through the approval-gated
[evaluation application](../evals/README.md), not through normal tests or CI.

## Repository verification

The [worktree convention](conventions/worktrees.md#checks) selects checks for a
change. The [extension registration test](../scripts/extension-load-check.test.mts)
checks startup registrations, not live provider acceptance or later registrations.

## Native Pi controls

Use the installed Pi documentation for exact settings and API contracts. Keep
machine choices in Pi's own configuration rather than introducing harness
extensions that duplicate these controls:

- **Compaction:** preserve the operator's toggle and token budgets. Pi's
  `docs/settings.md` and `docs/compaction.md` own model overrides, automatic
  and manual compaction, and the distinction between reserve and summary limits.
- **Prompt cache:** Pi owns refresh scheduling and costs. Do not add a second
  refresh timer or treat absence of a refresh as a fault. See Pi's
  `docs/settings.md` and `docs/models.md`, and the decision in `/session`.
- **Transcript notices:** `/settings` → Notices changes display, not execution
  or usage records. Config reads the settings from Pi's installed schema.
- **Bug reports:** `/bug` exports configuration and diagnostics even without
  the transcript. Its summary option sends transcript content to the current
  provider. Review the evidence and obtain disclosure authority; redaction is
  not proof of safety. See Pi's `docs/sessions.md`.

These controls are host capabilities, not package defaults. Installing this
harness does not select their values or authorize an evidence upload.

Use the installed Pi release's `$schema` URLs and generated
`docs/models-configuration.md`. An editor schema does not activate a resource
or replace runtime validation.

## Extension anatomy

Each extension is an independent slice under `extensions/<name>/`, with its
own behaviour, state and presentation. The [repository instructions](../AGENTS.md)
define slice isolation.

An extension contains:

- `index.ts` — the registration surface: a default-export factory receiving
  the Pi `ExtensionAPI`; it registers tools, commands, and event handlers and
  owns cleanup on `session_shutdown`.
- Colocated `*.test.mts` files — the focused tests run by the `test` glob.
- A `README.md` — the surface, configuration, and boundaries of the slice. It
  lists no test files; the tests sit beside the source.
- Its own state on disk under the Pi agent directory, with an environment
  variable override where a store location is configurable. Stateless
  extensions and slices whose lifecycle state lives in an external
  integration own no disk store here.
- Its own configuration: environment variables named `PI_*`, documented in
  the README (see `docs/conventions/extension-config.md`).
- Optional footer status keys through `ctx.ui.setStatus` (see
  `docs/conventions/status-keys.md`).

## Skill anatomy

Each skill lives under `skills/<name>/`:

- `SKILL.md` — the operating procedure, with YAML frontmatter. Pi includes
  available skill names and descriptions in its startup context; the agent
  reads the full procedure on demand. Activation knowledge belongs in the
  `description`, not in the body.
- One-level `references/` — conditional detail loaded on demand.
- `scripts/` — type-checked Node (`.mts`) automation when repeated work
  justifies it; scripts are non-interactive, documented with `--help`, safe
  by default, bounded in output, and directly tested with colocated test
  files.

The portable shape is checked mechanically by
`skills/harness/scripts/validate-skill.mts`, the same gate the `harness` skill
applies in its Agent Skill lane.

## Conventions registry

`docs/conventions/` owns repository-level cross-extension contracts. A
contract names its producer and its current consumers and lives outside
either extension, so no extension parses a sibling's format without a
documented surface:

- [Extension configuration](conventions/extension-config.md): configuration
  ownership and the environment-variable namespace.
- [Status keys](conventions/status-keys.md): footer publishers and consumers.
- [Durable contributions](conventions/durable-contributions.md): native
  capability bundles supplied by extension factories to agent hosts.
- [Tool display](conventions/tool-display.md): owner tool-card renderers for
  ordinary chat, the dashboard and the attached terminal.
- [Emission grammar](conventions/emissions.md): the shared form of tool
  cards, message cards and notifications that every extension draws.
- [Application messages](conventions/application-messages.md): the message
  format that the Markdown reader and Editor place in ordinary Pi
  conversations, and how each handles a reply.
- [Operator views](conventions/operator-panels.md): the view shape and
  interaction rules that each extension implements for its own views, and the
  owner views served in the attached terminal.
- [Session host roles](conventions/session-host-roles.md): ordinary primary
  and Durable execution responsibilities.
- [Policy recovery](conventions/policy-recovery.md): public tool evidence used
  by cross-extension recovery seeds.
- [Evaluation suites](conventions/evaluation-suites.md): package interfaces
  available to colocated suites and deterministic tests.
- [Development workflow](conventions/worktrees.md): branches, checks, push, routing.

New cross-extension behavior belongs here before it ships: write the
contract, name the producer and consumers, and keep it stable.

## Adding an extension

Use the [Harness skill](../skills/harness/SKILL.md) for surface selection,
approval, implementation, and verification. The [worktree convention](conventions/worktrees.md)
owns the development and publication workflow. Implementation does not activate
an extension.

## Adding a skill

Use the [Harness skill](../skills/harness/SKILL.md) and its Agent Skill lane.
The skill validator checks structure; it does not prove useful behavior or
selective activation.
