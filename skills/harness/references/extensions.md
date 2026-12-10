# Extensions

Use this reference when the surface is a Pi extension or something it owns: a
tool, command, provider, event hook, lifecycle behaviour, TUI surface or package
boundary. Read the installed Pi `docs/extensions.md` and the shipped
`examples/extensions/` for the current API before relying on any of it.

## Approach

- **Fixed repair:** read the target source, its tests and README, implement the
  complete fix, prove it at the failing boundary, and ground only the Pi claims
  that control correctness. Do not reopen passing code for optional research.
- **New build or open design:** name registration, invocation, lifecycle,
  state, cancellation, modes, delivery and safety first. Look at current Pi
  examples and comparable public extensions while the design is open. Build one
  reviewable slice with pure logic separate from Pi adapters.

Never patch the installed Pi package to make an extension work.

## Boundaries

- Each extension directory loads, tests and cleans up on its own. It never
  imports a sibling, reads a sibling's private state, or parses its output.
  Cooperation uses a public Pi surface or a written convention in
  `docs/conventions/`.
- Module import is passive. Register in the factory; start long-lived
  processes, sockets, watchers and timers from `session_start` or the call that
  owns them.
- Use exported types and supported registration surfaces, not internal modules.
- Give every command, tool, listener, provider, timer, process and store one
  owner. Make reload and repeated registration explicit.

## Lifecycle and state

| Resource | Decide | End behaviour |
| --- | --- | --- |
| Session state | Per load or per session | Reset or keep on purpose |
| Timer or watcher | Which event starts it | Clear future scheduling |
| Request or poll | Which abort signal governs it | Abort and settle |
| Child process | Which call or session owns it | Kill the tree, drain output |
| Listener | Who registered it | Unsubscribe once, tolerate repeats |
| File | Which project or session owns it | Atomic, bounded writes |

Clean up on `session_shutdown`, not at the end of an agent turn. Make dispose
idempotent and safe after partial startup. Take cwd, model and session from the
callback context, not from module load. Rebuild session-derived state from
retained entries instead of hidden globals.

## Tools, commands and providers

- Tools: specific names, bounded parameters, useful errors, bounded output,
  structured details where callers benefit. Honour the abort signal. Never put
  credentials in model-visible text.
- Commands: give actionable feedback for bad arguments, and behave sensibly
  outside the interactive mode.
- Providers: verify registration, credentials, model discovery, streaming,
  cancellation and error mapping separately. A configuration entry alone does
  not implement an API.

## Host surfaces by effect

| Effect | Surface |
| --- | --- |
| Add prompt sections or change tools | `before_agent_start` `systemPromptOptions`, or `pi.setActiveTools()` |
| Keep data out of model context | `pi.appendEntry()`, with `registerEntryRenderer()` only if it needs a view |
| Deliver content to the model | `pi.sendMessage()` with the needed delivery mode |
| Call a configured model | `ctx.modelRegistry.streamSimple()` or `stream()`, with the owning abort signal |
| Observe tool work | Tool execution events keyed by `toolCallId`; completion order is not transcript order |
| Wait for retries and follow-ups to finish | `agent_settled`, not `agent_end` |

Do not add a parallel transcript or progress store when the host already keeps
the state. If an API lacks the history or paging a feature needs, name that gap
before adding storage.

## Modes and TUI

Keep one semantic model and adapt presentation at the edge. Branch only on mode
values the active Pi declares; UI availability is a separate predicate. Choose
the lightest surface: a notification for one-time feedback, status or a widget
for ambient state, a built-in dialog for one bounded choice, a custom component
or overlay only for a focused interactive workflow. Add no status display the
operator did not ask for.

For components: no requests or subscriptions inside `render()`, one owner for
state and disposal, ignore completions after close, request a repaint after a
state change, and define loading, empty, error and closed states. Every needed
action must work on the operator's real keyboard and the configured keybindings.
In print, JSON or RPC mode, give a textual result instead of building terminal
state or doing nothing.

## Packages

Checkout loading, archive contents and installed discovery are separate claims.
Keep runtime resources relative to the shipped module. Runtime dependencies go in
`dependencies`; Pi-supplied packages go in peers. A new runtime dependency needs
the operator's approval first (see `AGENTS.md`).

## Trust

Map every input (model, operator, paths, environment, network, subprocess
arguments). Pass process arguments as arrays, never through shell interpolation.
Keep secrets in host credential surfaces and out of prompts, logs, fixtures and
errors. No feature moves session data or telemetry off the machine by itself.

## Judging an existing extension

Keep these links apart: the need exists; the code expresses the behaviour; the
package delivers and Pi discovers it; agents or the operator invoke it; the
outcome happens; the benefit outweighs its run and context cost. A passing test
proves one link. Use counts do not prove value, and low use without known
exposure does not prove the need is absent. Use the `audit` skill for retained
usage evidence, then choose one disposition: keep, repair the failing link,
reduce its cost, or remove it.

## Close

Report the outcome, the files changed, the active Pi version where it matters,
the checks run and what each proves, and any live layer not reached.
