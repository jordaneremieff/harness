# Command Jobs

Run a build, test suite, or noninteractive development server while the agent
continues independent work. The extension adds `background` to the `bash` tool,
registers `jobs` for status, logs, and cancellation, and delivers a finite job's
completion back into the session so the agent continues without polling. In a
session that a person types into, `jobs_yield` ends a turn whose only remaining
work is the session's background jobs.

## Use

Start through the ordinary Bash admission path:

```json
{"command":"npm test","background":true,"timeout":600}
```

The result contains `job.id`. A `running` result means the manager accepted the
command, not that the shell spawned successfully or a server is ready. Check
status and application output before dependent work.

### Wait for an event

Use one finite background command if the source already provides a wait, for
example `gh run watch <id> --exit-status` when that client is available. Jobs
does not supply the client or rerun the command. To act on an earlier output
line, set `match` when you start the job:

```json
{"command":"npm run dev","background":true,"match":"Listening on"}
```

If the job already runs without a match, arm one through `jobs`:

```json
{"action":"match","id":"<job.id>","match":"Listening on"}
```

The action checks the retained output tail, then continues with live output.
A literal may cross that boundary. Bytes discarded before the action are not
searched. The job accepts only one literal, even after it fires. Stopping or
settled jobs cannot be armed.

The first occurrence found sends one `jobs.match` notice to the owning conversation.
The command keeps running; its normal completion is separate. No timer,
additional command or model request checks the condition. An unmatched job
only sends its usual completion. A notice proves that the command printed the
text, not that a service is ready or that anybody authorised an action.

`match` is a case-sensitive, nonblank literal of at most 256 UTF-8 bytes, not
a regular expression. Match against stdout and stderr in arrival order,
including across output chunks. The notice gives the byte offset and a
bounded, untrusted excerpt from the bytes available at the match (up to
128 bytes on either side). The display strips terminal controls. Nothing
waits for more output to fill the excerpt.
Use `jobs` list or status to see the literal while the job runs. `jobs` cancel stops
the job and its observer together. It does not retract an admitted notice.

The observer has the same owner and lifetime as the local command. There is
no process reattachment after shutdown. A Durable host retains an admitted
notice and does not replay the command or infer a match from old logs.
An interruption before notice admission can lose a live match. An older
snapshot ignores the optional literal on a pending job: before switching to
that snapshot, finish or cancel jobs for which you need a match notice.

### Time limits

`timeout` sets a time limit in seconds for foreground and background commands
alike. Pi has no default limit, so a command without one runs until it exits or
is cancelled. A hung foreground command holds the turn. A hung background job
never sends its completion, so a session that ended its turn with `jobs_yield`,
or an agent conversation whose run ended, waits for an input that never comes.

Both hosts therefore ask for a limit where the model chooses its arguments. The
`timeout` parameter states that there is no default and asks for a limit on
every command that should finish. The guidelines of the ordinary `bash`, and
the description of the Durable `bash`, size the limit: about three times the
command's usual duration and at least 60 seconds, or a generous limit when the
duration cannot be estimated. Only a server or a watcher that the agent stops
through `jobs` goes without one, unless the agent is asked to leave the limit
out. The factor and the floor leave room for a
machine that concurrent work slows down, and a hang still ends within minutes
instead of hours.

The [next step](#next-step-while-a-job-runs) for a background job without a
limit explains that a hang sends no completion. It advises cancellation only
if continued execution poses a concrete cost or hang risk, and a restart with
`timeout` only if the command is safe to repeat. A job with a limit needs no
such advice, and print and JSON runs carry no next step.

A foreground timeout is Pi's native error result, `Command timed out after N
seconds`, with the output so far. A background timeout settles the job
`timed_out`, and its completion message names the configured limit. The job
manager owns the timer and the cancellation signal.

### Completion delivery

When a background job reaches `succeeded`, `failed`, or `timed_out`, the
extension sends one custom message of type `jobs.completion` to the same
session through Pi's `sendMessage()`. When `steeringMode` is `all`, the
message uses `deliverAs: "steer"`, so a busy session receives it at the next
tool-round boundary without interrupting or skipping any tool call in flight.
When `steeringMode` is `one-at-a-time`, it uses `deliverAs: "followUp"` so
background completions never sit ahead of an operator steering message in the
single-slot steer queue. If the agent is idle, the message starts a new turn,
so the work that launched the job continues when the job settles. One settled
job produces exactly one message.

The message text names the job ID, the outcome (exit code, timeout, or backend
error), the elapsed time, a bounded control-free preview of the command (at
most 200 characters), the working directory (or `unknown` when the record has
none), the retained backend error on its own line, the total output byte count,
and the last output lines (at most 40 lines from the last 4 KiB of the retained
tail for `succeeded` jobs, and at most 160 lines from the last 16 KiB for
`failed` and `timed_out` jobs). The excerpt can start partway through a line so
a long final line stays visible even before trailing blank lines. The excerpt
reads as many log pages as it needs. A timeout reports the settled duration
and names the configured limit. A job lost to a host restart states that its
output is unavailable and that zero retained bytes does not mean the command
produced no output. The excerpt is labelled as untrusted command output, and
the text says when earlier output is omitted. Managed jobs retain a bounded
log tail; they do not write a complete output file. `details` carries the same
facts as `{ job, command, tail }`, where `tail` is `{ text, omitted,
outputBytes }`; the raw text keeps terminal controls, the model-visible text
drops them. Read the full retained tail with `jobs` logs (or pass `tail: true`
to read the last page directly).

No message is sent for a job that ends `cancelled`: the caller requested that
cancellation through `jobs`, or the session is shutting down. A service that
never exits produces no completion; it still reports through `jobs`, and a
crash delivers its `failed` outcome.

An operator abort (Escape) is respected: after a run ends aborted, a job that
settles while the session is idle is appended to the transcript without
starting a turn. The next prompt sees it in context. A later run clears that
state, so completions during or after ordinary work continue it as usual.

### Ending a turn while jobs run

An ordinary session registers `jobs_yield` with `exposure: "model-only"`, so
codemode scripts cannot call it and drop `terminate: true`. While background
jobs of the session still run and no other work of the agent is ready, the
agent calls it with one short `note` for the operator (1 to 1200 characters):
what still runs and what happens next. The call returns `terminate: true`, so
Pi requests no further model reply when every call of that tool batch ends the
turn, and the agent writes no chat text with it. Each job's completion message
starts the next turn. The note and the card cover only the session's jobs:
when other open work of the session has its own tool that ends the turn, the
description asks for that call in the same batch, so that each kind of open
work has its own card. Do not batch `jobs_yield` with `bash` in the same tool
round; tool calls in one batch run in parallel.

```json
{"note":"The test suite runs in the background; its result follows when it settles."}
```

The call succeeds only while a job of this session is still to deliver a
completion: a job that runs and was not cancelled through `jobs`, or a job that
settled while Pi holds its completion message (`queued` or `sent` below). When
no such job exists, the call fails with an error that says no job completion is
coming and asks for the answer as a text message; that result does not end the
turn. A completion that reaches the conversation, a failed send, and a settled
run without the message each end the job's place in that set.

The result's `details` and `structuredContent` hold `{ note, at, jobs, omitted? }`:
the note, the time the turn ended, at most eight jobs in start order as
`{ id, commandPreview, state }` with `state` `running` or `settled` (its
completion is still to arrive), and the count of jobs not listed. The model
receives only a short text that the turn ends here.

`jobs_yield` uses a state-note card with its own message background. The result
replaces the call in that card. The outcome line reports the jobs still
running and the completions still due. The card previews one line of the note.
Expansion shows the full note, local time, retained job IDs and states, and
what starts the next turn. A failed call shows its diagnostic and does not
claim the turn ended.

Print and JSON runs (`ctx.mode` `print` or `json`) have no operator view and
answer with their last text message, so they do not offer `jobs_yield`: a
`before_agent_start` handler removes it from the run's selected tools. Text
print mode prints only the final assistant message. When a `jobs.completion`
message arrives in such a run after the run already answered with text, the
reply to the completion alone would replace that answer. The extension then
appends, at `agent_before_settle`, one context-only custom message
(`jobs-complete-answer`, `display: false`) that asks for the complete final
answer, including the results written before the completion, and requests one
continuation. It does so once for each such completion. The state belongs to
one run and resets at `agent_settled` and `session_start`.

### Footer status and terminal records

From the session's first job on, the footer shows `● jobs: <running>/<started>`
through `ctx.ui.setStatus("jobs", ...)`: the jobs that run now, out of every
job that the session started. The entry stays for the rest of the session. At
each session start (startup, reload, resume, new session or fork) the extension
counts the accepted `bash` job results on every branch of the session file, so
the count goes on across reloads and resumes, while jobs themselves stop at
shutdown. The dot follows the
[footer status convention](../../docs/conventions/status-keys.md), because each
job's completion starts the session's next turn:

- yellow and filled (`●`, theme colour `warning`) while a job runs;
- red and filled (`●`, theme colour `error`) when no job runs and a job that
  ended since jobs last stopped failed, timed out or was lost; the next job
  after that starts a new run of jobs, whose dot is yellow again;
- grey and hollow (`○`, theme colour `muted`) otherwise. A cancelled job is
  the caller's own act and does not turn the dot red.

While a connected agent created under this session runs a managed command, the
footer adds a separate count, for example `● jobs: 1/3 + 2 on agents`, or
`● jobs: 2 on agents` with no local jobs. The dot is yellow while either
kind runs. The local lifetime total and failure state do not change when an
agent starts or finishes a command. Only agent jobs that the current host
links report count; the number is not a total for the machine or a count of
completions due to the primary. An agent job disappears when it ends or its
link no longer supplies the observation. See [Jobs view](#jobs-view).

Only the interactive terminal draws the colours; RPC hosts receive the plain
glyphs. A restored count carries no outcome of the earlier runtime's jobs, so
the dot starts grey. Sessions without a UI show no status, and shutdown clears
the entry.

In the interactive TUI, each job also becomes a child record in the terminal's
program status records, through the generic
[Program Status Protocol (OSC 7501)](https://www.superlogical.com/rex/docs/build/program-status)
that Pi core uses for its own root record. Terminals that support the protocol
can show these records as tab indicators, activity lists, or notifications;
other terminals ignore the sequence. The record id is `jobs/<job id without
hyphens>`:

- `working` when the job starts, and again when the session's run settles
  quietly while the job still runs;
- `done` when it succeeds;
- `error` when it fails or times out;
- `clear` when it is cancelled, since cancellation is the caller's own act.

Each record carries the title `Background job` and one message line made only
from the job record. A running job shows `Background job running`. When the
session's run settles quietly while the job runs, that is when its last model
message is a tool result, such as a turn that ended with `jobs_yield`, the
message also says `its completion starts the next turn`. Pi writes its own
`done` record for the settled run after the extensions' `agent_settled`
handlers return; this update follows it, so the running job is the newest
record of the terminal. A terminal that shows its newest activity, such as the
Rex activity list, then shows the job as working instead of the quiet turn as
done. A run that ends with an answer or an error, and an aborted run, get no
update, so the answer stays the newest record. Pi's own record stays as Pi
wrote it. Pi writes its record again when its terminal layer starts again, for
example after a suspend, and the update is not repeated then.

A settled job's message holds the outcome, exit code, and whole minutes
elapsed, written when the job settles, followed by the delivery state of the
completion message. For example:
`Background job failed · exit 1 · 3 min · completion in the conversation`.

The delivery state starts from Pi's own idle state (`ctx.isIdle()`) when the
message is sent:

- `completion queued for the conversation`: Pi was busy, including while a run
  prepares, and holds the message as a follow-up.
- `completion sent, not in the conversation`: Pi was idle; the message starts a
  run, or waits for one that is ending.
- `completion not sent`: `sendMessage()` threw. An interactive session also
  shows an error notice instead of ending the process.

The record changes to `completion in the conversation` only on an exact signal
for that job's message: the extension `message_end` event for the
`jobs.completion` message with that job ID, which Pi emits for follow-ups and
for the starting message of a run, or a `custom_message` entry with that job ID
on the current branch of the session. Pi appends some messages without an
extension event: a message that starts no turn, and one held during a tool
round. The extension checks the session entries for those right after
`sendMessage()` returns and at `agent_start`, `turn_end`, `agent_end`, and
`agent_settled`. When a run settles and the message is still not in the
session, the record shows `completion not in the conversation`: Pi may still
hold it for the next run, or an abort may have discarded it, for example when
Escape clears the queue. A later arrival still changes the record. Pi reports
an asynchronous send failure only through its own error listener, so a message
lost that way keeps its submission state, which never claims addition. Each
change rewrites the existing record with the same id and state; a record
already cleared from the retained set is not written again. A move to another
branch of the session (`session_tree`) checks the retained records again: a
completion that is not on the new branch shows `completion not in the
conversation`, and one that is shows `completion in the conversation`. The delivery state
says only where the message is; it does not say that the agent has acted on it.

Records never contain the command, its output, prompts, or model text, because
a terminal can forward them to notifications and other devices. Messages are
at most 160 characters, with control characters replaced by spaces.

The session keeps at most eight settled records: when a newer job settles past
that bound, the oldest settled record is cleared. On `session_shutdown`, the
records of jobs that still run are cleared, because shutdown cancels them;
settled records stay for the terminal to show until it clears them. Records
are written to standard output only in the TUI, only
when standard output is a terminal, and never when `PI_PROGRAM_STATUS=0`, the
switch that also turns off Pi's own reports. Print, JSON, and RPC modes and
Durable agent conversations write none. Unlike Pi core, the extension does not
query the terminal for protocol support first. When Pi's terminal layer stops
after it reported its own status, for example on suspend or exit, it clears
every record on the terminal, job records included, so a resumed session shows
only jobs that change state afterwards, and settled job records do not outlast
Pi's exit there. Extensions receive no event when Pi's terminal layer stops for
an external editor, so a job that settles while that editor owns the terminal
still writes its record; the record has no visible width.

### Agent conversations on Pi Durable

The extension also emits a Durable contribution through the package-level
[contribution contract](../../docs/conventions/durable-contributions.md), so
agent conversations get the same `background` option on the host's native
`bash` tool and the same `jobs` tool. The contribution wraps the host's `bash`
by name; launch therefore remains a `bash` call with the original command, and
the policy contribution's native tool hook sees it before any job exists.

Each accepted job is a conversation-owned background task (`jobs.run`) in the
agent host process; the task ID is the job ID. Its input retains the command,
because the task rather than the tool call runs it. The command runs through
the conversation's execution environment with the same cwd and inherited
environment as native `bash`. Foreground and background commands use the host's
trusted `shellPath` and `shellCommandPrefix` settings; the prefix is not part
of the retained command or its preview. A running job task keeps the host alive, is
excluded from ordinary idle waits, and survives a plain conversation abort;
`jobs` cancel, or an abort that crosses background work, ends it.

When the job succeeds, fails, or times out, the task admits one input to the
owning conversation with the completion text above, placed as a
`jobs.completion` entry whose data is `{ job, command, tail }`, and keyed by a
request ID derived from the persistent launching tool task ID, so a retry never
admits it twice. Distinct tool tasks retain distinct completion identities even
when their provider call IDs match; the input keeps the provider call ID as
metadata.
A busy conversation receives it at the next tool-round boundary (`whenBusy: "steer"`,
which does not interrupt running tools); an idle conversation starts a run from
it. Cancellation settles the task `aborted` and admits nothing. The native
`jobs` tool explicitly declares `replay: "unsafe"`.
Before completion delivery, the task commits the terminal execution result and
its bounded completion payload together in a delivery checkpoint. It then
submits the completion with the retained request ID and commits the same result
as the task's terminal outcome. A restart during delivery resumes that retained
payload, never execution; repeated submission returns the existing completion.
Job status reads the retained result even before final delivery bookkeeping.
The completion excerpt survives restart; the full process-local log tail does
not, so `jobs` logs for a restarted job are unavailable.

If the host stops after execution starts but before result retention, the next
host admits one completion with status `lost`: the result is uncertain and the
command is never run again. A task with only the execution-start checkpoint
follows this safe loss path. A retained delivery checkpoint never follows the
loss path. Explicit cancellation before delivery settles the task `aborted`
without a completion, including when an execution result is already retained.
Another conversation in the same storage cannot read or cancel the job; its
requests fail with an unknown job ID. The running
limit includes admitted tasks whose command has not opened live output yet.
Reservations use launching task identities and transfer once into live output;
a failure or abort before that transfer releases its reservation.

Native `jobs list` reads retained task records after restart, newest first,
at most 32 per page. Pass `nextTaskCursor` back as `taskCursor` on the next list
call until the result omits it. The cursor is an opaque object, not the numeric
log-byte cursor. Other actions reject it. Retained task status does not restore
output, rerun a command, or reattach a process. The output registry remains bounded
per host process.

```json
{"action":"list"}
{"action":"status","id":"<job.id>"}
{"action":"logs","id":"<job.id>"}
{"action":"logs","id":"<job.id>","cursor":16384}
{"action":"logs","id":"<job.id>","tail":true,"maxBytes":8192}
{"action":"cancel","id":"<job.id>"}
```

Pass these management requests to `jobs`. Use the returned `next` cursor for
the next log page, rather than the illustrative cursor above. Pass `tail: true`
(without `cursor`) to read the last readable page ending at `end`, and optional
`maxBytes` (`4` to `16384`) to cap the returned byte size below 16 KiB. The
minimum leaves room for one UTF-8 character or an invalid-byte replacement. Read
`more` to check whether another page is available. Use these requests for logs
and cancellation while a job runs, not to poll for completion; the completion
message above carries the outcome.

#### Jobs in the Agent work view

In ordinary `/agent`, a command that a connected agent of the session runs
shows under that agent, and the **Jobs** tab (`j`) lists only the agents that
run one. A click on the command opens this view for that agent. From ordinary
`/agent` or the attached Agent terminal, **Owner views → Jobs** (`o` opens
Owner views) opens it too, also when no command runs. The view reads that
conversation's native background jobs, displays live or retained completion
output, and lets the operator cancel queued or running jobs. It does not show
ordinary `/jobs` records or launch commands.

The latest page puts open job tasks before the newest finished jobs, so a
long-running command stays visible even after newer jobs finish. Each row
shows the observed state and a command preview. Select a row for the command,
execution directory, recorded start and end times, outcome, and a preview of
its latest output lines. Press Enter for a full-width detail view where
PageUp and PageDown scroll metadata and output. Elapsed times on the latest
page tick locally every second while an open job exists and stop at the end
time or on older pages. A running state does not prove process readiness.

Press `r` to refresh or to return from an older page to the latest jobs.
Press `]` for older finished jobs when the view offers that action. Press `c`
to cancel the selected queued or running job directly (quiet cancellation,
never blocked by background reads; acknowledged cancellation moves the state
to `Stopping` until settlement). Inside the Enter detail view of an open job,
output refreshes every 2 seconds while open and pauses on settlement or error;
the list view never polls in the background. If the host does not answer, the
view reports unavailability or marks the previous page stale. A stopped host
does not advertise owner views; looking for Jobs does not start it.

The panel uses the contribution's `jobs` command, not the `jobs` tool. The
command requires operator origin. With no structured data it returns navigation
help. Its structured request union is `{ op: "list", cursor? }`,
`{ op: "output", id }`, and `{ op: "cancel", id }`. `list` returns
`{ jobs, observedAt, next?, openIncomplete? }`; `output` reads up to 16 KiB /
200 lines from the host process's live ring buffer or falls back to a bounded
scan of the conversation's `jobs.completion` entries (`source`: `live`,
`completion`, or `unavailable`). Each `output` reply includes the current job
state so the detail view detects settlement without a list refresh. `cancel`
aborts an owned queued or running task quietly and returns `{ job, observedAt }`. The latest page reads at most
eight pending tasks, eight running tasks, and twelve finished tasks. Older
pages read at most twelve finished tasks. `openIncomplete` marks a bounded
prefix when the open-task reads reach their limits. The command previews are
flattened, control-free and limited to 512 characters. All reads use the bound
conversation's native task records. No snapshot is a session-wide job count.

### Next step while a job runs

A completion is a follow-up: an ordinary session receives it only once the
agent stops calling tools, and an agent conversation only once its current run
ends. A status or logs read therefore never brings the completion sooner, and
reads in a row hold the turn open as a timed wait. The model-visible text of
these results says so and names the next step, and the third check of the same
job in a row is refused.

A check is a `status` read of a job whose completion is still to come, or a
`logs` read of such a job that reached the end of the readable output (`more`
is false). A `logs` page with more output to read is reading, not a check.
Checks count per job within a streak. A call of any other tool that runs ends
the streak, cancellation included, as does a model reply that calls no tool;
`jobs` status, logs and list reads do not end it. An ordinary session also
ends it when a run starts. A call
that never runs, because it was blocked, invalid or unknown, is no work, so a
blocked `sleep` between checks leaves the streak as it was. The calls of one
round run before their results arrive, so a check in the same round as other
work still counts. Calls that a tool such as codemode makes count the same way,
so a script that loops on checks is refused too.

- The `bash` admission of a background job adds one paragraph after its JSON:
  the completion arrives after the turn (or run) ends, so do not check the job
  to wait for it; continue other ready work, or end the turn. For a job without
  `timeout`, the paragraph also names the missing
  [time limit](#time-limits).
- The first check adds a paragraph that says the job still runs and that
  another check only postpones the completion. The second check in a row says
  to stop checking and that check 3 in a row is refused. In a `logs` result
  the paragraph precedes the untrusted command output.
- The third and every later check in a row fails with an error and returns no
  record: `Refused: this would be check 3 of job … in a row`. The error names
  the same next step. It adds that a job that never exits, such as a server,
  sends no completion, so waiting for a condition such as its readiness takes
  a finite job that exits once the condition holds.
- In an ordinary session the next step is: continue other ready work, or call
  `jobs_yield`, and the completion starts the next turn. In an agent
  conversation it is: continue other ready work, or end this run, and the
  completion starts the next run.

The guard holds nothing and waits for nothing: a refused call returns at once,
and every other tool stays available. No paragraph or refusal applies to a job
that settled, one whose cancellation was requested through `jobs` (it sends
no completion), or any result in print and JSON runs: those runs offer no
`jobs_yield` and stop unfinished jobs when they answer. `details` and
`structuredContent` of an allowed read stay the job record or log page alone,
so cards and scripts see no change. An ordinary session keeps the streak in its
extension runtime and ends it on `agent_start`, on an assistant
`message_end` that calls no tool, and on a `tool_result` of any other tool;
Pi emits `tool_result` only for calls that ran, nested calls included. An
agent conversation keeps one streak per conversation in its host and ends it
through the generation task's `afterResponse` hook, for a reply without tool
calls, and the tool task's `afterTool` hook, which runs for model-issued and
nested calls. A result that the Harness writes for a call that never ran
(`tool_unavailable`, `invalid_arguments`, `blocked`) does not end it. No
Durable hook marks the start of a run, so a run that stops without a reply that
calls no tool, for example one aborted during its checks, leaves its streak to
the next run of the conversation.

Omit `background`, or set it to false, for ordinary foreground Bash behavior.
Foreground output truncation, timeout errors, and nonzero-exit errors remain
Pi's native behavior.

### Job identity

Every job record carries display identity: a bounded control-free command
preview (at most 200 characters), the working directory the command runs in,
and an owner. Ordinary jobs take the owner from the session ID; Durable jobs
take command, directory, and owner from the task input, never from formatted
tool output. Each snapshot also carries `observedAt`, the time the record was
read. It is a snapshot clock, not a live clock: an elapsed time on a retained
card is elapsed at observation, and a card without `endedAt` has no final
duration. The cards omit identity or clock facts absent from the record.
`logs` results carry the job record alongside the page.

## Jobs view

`/jobs` shows local background jobs and live jobs reported by connected agents
in this session's creation lineage. It opens in the editor slot below the
conversation, at 60% of the window's rows, as the other owner views do
([operator views](../../docs/conventions/operator-panels.md#ordinary-pi)). It
reads the job records and starts nothing.

- The title counts local running and started jobs separately from observed
  active agent jobs. Agent rows show the agent name or short identity and its
  command. Select one for the full identity. The list shows at most 64 agent
  jobs and states when others are not shown; the count includes them.
- One row per job: the jobs that run, then the jobs that ended, newest first in
  each. A row shows a dot, the state (`running`, `stopping`, `succeeded`,
  `failed`, `timed out`, `cancelled`), the elapsed time and the command preview.
  The dot uses the footer's colours: yellow while the job runs, red when it
  failed or timed out, grey hollow otherwise.
- For a local job, a rule names the selected job's exit code or time limit and
  its folder (plus `scrolled` while paused above the bottom), and the rest of
  the view shows the retained output wrapped to the width. PageUp and PageDown
  (or mouse wheel over the output pane) scroll back through the full retained
  256 KiB tail; live output follows the bottom until you scroll up. The view
  reads the records and the output again every second while it is open.
- Up and Down, or the wheel, select a job; a click on a row selects it. `c`
  cancels the selected **local** job while it runs, through the same path as
  `jobs cancel`, so it delivers no completion. Escape closes the view; a click
  on a key-row control runs its key.
- Without jobs, the view keeps to three rows and says so. Jobs of earlier Pi
  processes of the session are not kept, and the view says that too.

Agent rows are read-only. The parent does not read their logs, receive their
completions, or count them for `jobs_yield`. Open `/agent` and choose **Jobs**,
then click the agent's command for its retained job records.
Neither the footer nor `/jobs` opens a connection to find agents. A short job
can finish between updates without appearing. Disconnected hosts, hosts without
the live activity capability, and updates without room for job details contribute
no rows.

The selection survives closing and reopening the view. A second `/jobs` while
the view shows changes nothing, and session shutdown closes it. Outside the
interactive terminal, `/jobs` answers with the counts and one line per job.

## Tool cards

Jobs follows the [emission grammar](../../docs/conventions/emissions.md).
Foreground `bash` reports the command's outcome. Expansion uses Pi's native
renderer for the output, timing and any truncation warning. A managed `bash`
call previews the command. Its result reports job admission, not process
readiness or completion. A failed launch shows the diagnostic.

`jobs status` and `jobs cancel` report the observed state and the known job
facts. A cancellation request is distinct from a settled cancellation.
`jobs list` reports the number of jobs on the current page. `jobs logs` reports
the retained byte range by size, any discarded earlier output, and whether an
incomplete UTF-8 suffix remains. Expansion shows the retained page and, when
available, the exact continuation call. Pagination is distinct from discarded
output.

A record's bounded command preview does not establish how much of the original
command the record retains. Card text sanitation does not alter stored results.
The [state note](#ending-a-turn-while-jobs-run) uses the same expansion controls,
but draws its own shell.

The renderers live in `presentation.ts` as pure functions over the result
shape, and `display.ts` publishes them. The same records serve three routes:
the ordinary tool registration, the package-level `harness:tool-display`
handshake (`docs/conventions/tool-display.md`), and the presentation-only
display descriptor each Durable contribution advertises, which the standalone
Agent terminal loads locally. `display.ts` imports presentation code only: it
registers no tools, emits no events, and starts nothing.

## Transcript message

The ordinary `jobs.completion` card follows the
[emission grammar](../../docs/conventions/emissions.md#message-card). Its
`[jobs]` title identifies the job by its full known ID and reports its outcome.
The facts line shows the known exit code, settled duration and command preview.

The preview starts with any backend error or host-loss notice, then shows the
end of the retained output. If earlier output is outside this completion, the
card marks the excerpt. The expanded body shows the full safe message text
without interpreting command output as Markdown. The preview normally has an
uncounted hint because it summarises that text. The renderer changes neither
the stored receipt nor the model copy.

## Programmatic results

Both hosts declare output schemas for the tools they offer. Codemode scripts
receive structured results without parsing the displayed text.

- Ordinary foreground `bash` returns `output`, `truncated`, `exit_code`, and
  `wall_time_seconds`. Program output uses Pi's separate 1 MiB limit. If that
  output is incomplete, `full_output_path` identifies a saved file or
  `full_output_error` explains why Pi did not save one. Direct tool output has
  the smaller 50 KiB or 2,000-line limit and reports the path or save error
  independently in `details`.
- Durable foreground `bash` returns the same bounded tail shown to the model,
  with `output`, `truncated`, `exitCode` and optional `fullOutputPath`. In its
  Node environment, a spill failure stops the command and reports a tool error
  rather than a structured exit result. It does not establish the command's
  exit code. The retained model text and diagnostics remain available.
- A nonzero exit is an error for direct foreground calls. Codemode resolves to
  the structured result for a known exit; check `exit_code` in ordinary Pi or
  `exitCode` in Durable. Thrown failures, including timeout and abort, reject
  instead.
- Background `bash` resolves to `{ job }`. Each wrapper uses its host's
  foreground schema and this admission object as the two alternatives.
- `jobs` returns `{ jobs, nextTaskCursor? }` for native `list` (`{ jobs }` for ordinary list), `{ job }` for `status`, `match`, and `cancel`,
  and the log page object for `logs`. Unknown IDs and invalid requests still
  produce errors. These objects keep the bounds and ownership below.

For example, a native codemode script can admit a job and inspect its first
snapshot without a text parser:

```js
const { job } = await tools.bash({ command: "npm test", background: true });
const status = await tools.jobs({ action: "status", id: job.id });
const logs = await tools.jobs({ action: "logs", id: job.id });
return { job: status.job, logs };
```

The first snapshot need not be terminal, and the first log page can be empty.
This script does not wait for completion or establish readiness.

## State and bounds

- `running` includes startup and an outstanding cancellation request.
- `succeeded` means the backend returned exit code zero.
- `failed` means a nonzero/null exit result or a backend error.
- `cancelled` means explicit cancellation or session shutdown reached backend
  settlement.
- `timed_out` means the timeout requested cancellation and the backend settled.

`cancellationRequested` remains separate from completion. The first stop
request determines the final cancellation reason. Repeated cancellation has no
additional effect. Numeric exit codes appear only when the backend returns
one; cancellation does not invent a numeric exit code or signal name.

The ordinary manager allows at most eight running jobs and retains at most 32
records. The native host allows eight admitted or running jobs, retains output
for at most 32 records, and pages persisted task records without a host-local
history limit. Timeout and explicit cancellation retain backend errors. Text
uses `Backend error after timeout` or `Backend error after cancellation` for
those outcomes; other failures use `Execution error`. Error text never decides
whether an error is an abort or gets discarded.
At capacity, the ordinary manager evicts the oldest finished record, never a
running job. Unknown or evicted ordinary IDs produce an error. Native eviction
removes only host-local output: logs become unavailable, while retained list and
status still use persisted task records. Records retain the bounded command
preview, working directory, and owner described above, never the full command
text or environment variables. Use the originating Bash call for the complete
command. List results omit backend error text; status returns the individual
error, bounded to 2 KiB.

Each job retains the last 256 KiB of combined stdout and stderr in a fixed-capacity
byte ring. Appends copy only retained new bytes, not the existing prefix. A log
read materialises at most that bounded tail before page selection. There is no
full-output file. Log pages contain at most 16 KiB of decoded text
and 200 newline-terminated lines. A byte limit also bounds an unterminated
line. Cross-stream order reflects callback arrival, not a total ordering of
writes in the child processes.

The `earliest` cursor marks retained output; `end` marks all bytes received.
A `gap` result means the requested cursor predates retained output. Its text
starts at `earliest`, and discarded bytes are not recoverable. Ordinary UTF-8
page boundaries preserve characters. While a job runs, `pendingBytes` reports
an incomplete UTF-8 suffix held for the next output chunk. That suffix does not
advance `next`, and `more` describes only currently readable bytes. Once the
job ends, an unfinished suffix becomes replacement text. A ring cut or cursor
inside a character also uses replacement text. Cursors measure original bytes,
not display characters.
Model-visible text removes terminal controls. Structured log details and
`structuredContent` preserve the decoded data. Command output is untrusted
data, not instructions. Do not print secrets into commands or logs.

## Ownership and policy

The extension uses Pi's public `createBashToolDefinition` and
`createLocalBashOperations`. It does not implement another process launcher.
The native definition resolves invocation cwd and current session environment
before the operations adapter accepts a job. Each accepted job receives a
manager-owned abort signal, not the completed tool call's signal. A later
turn abort therefore does not cancel an accepted background job.

Launch remains a tool call named `bash`, with the original command in
`input.command`. Pi's actual `tool_call` dispatch runs before execution, so
existing Bash admission policy still blocks the command before a job exists.
There is no command-launch action in `jobs`. A background Bash tool result
records admission, not eventual command success; retrieve final status through
`jobs`. The extension does not write another extension's policy records.

The adapter reads documented global and trusted project shell settings through
Pi's public `SettingsManager`. Both paths honor `shellPath` and
`shellCommandPrefix`. Untrusted project settings remain ignored. Unreadable
settings, invalid JSON, non-object settings, and non-string shell values stop
execution rather than silently use different shell settings. The adapter does
not validate unrelated Pi settings. Pi treats an empty settings file as absent;
this adapter preserves that behavior. The current extension context does not
expose SDK-only in-memory settings overrides or another Bash override's
execution backend. Do not combine
this extension with a different Bash override. SDK consumers must supply shell
settings through the documented settings locations for this extension.

`session_shutdown` cancels all owned jobs and awaits their backend settlement.
This includes normal quit, reload, new session, resume, and fork. Records and
logs belong to that extension runtime and do not survive its replacement.
An embedding SDK host must emit and await `session_shutdown` before disposal,
as Pi's ordinary modes do. In print mode, the normal end of the run stops jobs;
a background job does not keep a completed print run alive as a service.

On Unix, Pi's native cancellation kills the shell's process group with SIGKILL.
Windows uses Pi's native process-tree termination path. This extension adds no
graceful application shutdown protocol. A hard crash, SIGKILL of Pi, or an
application that escapes the managed process group defeats normal cleanup.
Daemon survival, process reattachment, interactive stdin, PTYs, scheduling,
automatic restart, and remote execution are outside this capability. Keep a
server in the foreground of its shell; do not use `&`, `nohup`, `disown`, or a
daemon mode to detach it from the managed command.

## Load and verification

The extension has no extension-specific environment variables. It reads Pi's
own `PI_PROGRAM_STATUS` switch for terminal records, as described above. Pi's shell
settings and session environment retain their existing names and meanings.

Use an explicit isolated launch for a provisional extension. Normal global
activation follows the repository's [worktree procedure](../../docs/conventions/worktrees.md).
Pi's warning that this extension overrides Bash is expected behavior.

Run focused tests from the repository root:

```sh
node --test extensions/jobs/*.test.mts evals/command-jobs.test.mts
node scripts/extension-load-check.mts extensions/jobs/index.ts
```

The Durable test opens a real `Harness` with the native `bash` tool, a Node
execution environment, and the faux provider. It checks the time-limit guidance
that the offered `bash` declares, admission, independent
foreground work during a job, the single completion input and its continuation
run, log reads, the next step of reads while a job runs, the refused third check
in a row past a call that never ran, the new streak after a call that ran, quiet cancellation with the process gone, isolation between
conversations, and host restarts before result retention, before delivery, and after submission.
It checks safe loss before retention, exact bounded outcome recovery after
retention, idempotent delivery, quiet cancellation, and no command replay.

The manager tests cover bounded retention and active native process cleanup.
The adapter tests cover foreground behavior, output-schema conformance,
contextual environment, shell settings, turn-abort ownership, shutdown, and
completion delivery: one bounded message per finite job, none for
cancellation or shutdown, and the quiet append after an aborted run. They also
cover the time-limit guidance of `bash`, which jobs let `jobs_yield` end the
turn, and the next step that admission, with and without a time limit,
status and logs results give while a job runs, the refused third check in a row
and each event that ends a streak or leaves it, with none in print and JSON
runs. The check guard test runs a real ordinary `AgentSession` in RPC mode with
synthetic model rounds, native codemode and a handler that blocks `sleep`: it
checks that a blocked call between checks leaves the streak, that the third
check in a row is refused, that a call of another tool that ran starts a new
streak, and that a codemode loop of checks is refused at its third check. The yield test covers the tool's
result, refusal, card and print-mode handling; the print answer test runs real
`pi -p` and `pi --mode json` processes against a scripted provider and checks
the printed complete answer after a late completion and the absence of
`jobs_yield` from those runs.
The delivery test runs a real `AgentSession` with a deterministic provider and
a `before_agent_start` gate. It settles jobs while a run prepares, during a
streaming turn, and while idle, then lets the run continue, aborts it, clears
the queue as Escape does, throws from the handler, or breaks run preparation.
It checks that the decoded record never claims addition without the matching
session entry, and that it does claim addition once the entry exists.
The view test covers the rows, their order and states, the output tail, the
empty state, selection by key and click, cancellation and the summary outside
the interactive terminal; the adapter test opens `/jobs` through the command.
The colocated codemode test runs an ordinary Pi session with synthetic model
calls and native codemode. It checks foreground success and nonzero results,
job admission, management actions, bounded logs, errors, shutdown, and the
completion message retained in the session. The
package integration test drives Pi's actual session event boundary with synthetic model output and real local
commands, including the single custom-message turn that a settled job starts.
It requires no model credentials or external network.
