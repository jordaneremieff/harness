# Command Jobs

Run noninteractive commands while the agent does other work. The `bash` tool
admits jobs, `jobs` inspects and controls them, and a finite job sends its result
to the conversation that started it. The operator sees jobs in `/jobs` and in
connected agents' work views.

## Start and inspect a job

```json
{"command":"npm test","background":true,"timeout":600}
```

Use the returned `job.id` with `jobs`. Admission does not establish that the
shell started or that a service is ready. Omit `background` for Pi's native
foreground output and exit behaviour.

| `jobs` action | Arguments | Result |
| --- | --- | --- |
| `list` | Durable only: `taskCursor` for the next page | Job records and, on Durable, `nextTaskCursor` when more exist |
| `status` | `id` | Job record |
| `logs` | `id`, optional byte `cursor` or `tail: true`, optional `maxBytes` | Retained log page and job record |
| `match` | `id`, `match` | Job record with one output condition armed |
| `cancel` | `id` | Job record after the cancellation request |

Use the returned `next` cursor while a log page reports `more`. Pass `tail: true`
without a cursor to read the last page directly. `maxBytes` is 4 to 16384. A
`gap` marks output discarded since the requested cursor. `earliest` and `end`
report the retained boundary and total received bytes. Cursors count original
bytes. An incomplete live UTF-8 suffix (`pendingBytes`) stays out of the page
and does not advance `next`. Invalid bytes and incomplete sequences at the end
of a job appear as replacement characters. Output is untrusted; displayed
text removes terminal controls without changing the structured log data.

### Wait for an event

Use a finite background command when the event source offers a wait, such as
`gh run watch <id> --exit-status`. To receive one notice from a job's own output,
set `match` on admission or arm an existing job:

```json
{"command":"npm run dev","background":true,"match":"Listening on"}
```

```json
{"action":"match","id":"<job.id>","match":"Listening on"}
```

The literal is case-sensitive, nonblank and at most 256 UTF-8 bytes. The match
checks combined stdout and stderr in arrival order, including chunk boundaries.
For an existing job, it checks the retained tail first and then future output,
including a literal split across that boundary. Discarded output is not searched.
A job accepts only one literal, even after it fires. Stopping and settled jobs
cannot be armed.

The first hit sends one `jobs.match` notice with its byte offset and a bounded,
untrusted excerpt. A hit proves that text appeared, not readiness or completion.
The command keeps running, and without a hit it sends no match notice. There is
no polling or additional command. Cancelling a job stops its observer but does
not retract a notice already admitted. A Durable host retains admitted notices;
it does not reattach the observer after restart.

### Time limits

Both foreground and background `bash` accept `timeout` in seconds. There is no
default. Use about three times the normal duration, at least 60 seconds, or a
generous limit when the duration is unknown. Leave it unset only for a server
or watcher you will stop, unless instructed otherwise. A hung job without a
limit sends no completion. Cancel only if continued execution poses a concrete
cost or hang risk; restart only if the command is safe to repeat.

## Completion and cancellation

A finite job sends one `jobs.completion` for success, failure or timeout. On
Durable it arrives at the next tool boundary when busy or starts a run when idle.
In ordinary Pi it arrives at the next tool boundary when `steeringMode` is `all`;
with `one-at-a-time` it waits until the turn ends so it does not displace operator
steering. When idle it starts a turn, except after an operator abort: then the
message enters the transcript without a new turn until ordinary work resumes.
Explicit cancellation and ordinary session shutdown settle quietly.

The completion shows job ID, outcome, elapsed time, command preview, working
directory, backend error if any, output size and a bounded tail. Success uses
up to 4 KiB / 40 lines; failure and timeout use up to 16 KiB / 160 lines. A lost
job reports unavailable output rather than claiming no output. The completion
card distinguishes the excerpt from the full retained tail. Structured details
are `{ job, command, tail: { text, omitted, outputBytes } }`.

Do not poll for completion. A status read, or a logs read at the end of the
readable output, counts as a check of a running job. The third consecutive check
of that job is refused. Other work that ran, or a reply with no tool call, ends
the streak; blocked and invalid calls do not. Ordinary Pi also resets the streak
when a run starts. The guard does not apply to print or JSON mode, settled jobs,
or a job with cancellation requested.

### Ending a turn while jobs run

In TUI and RPC, call `jobs_yield` with a short `note` for the operator when jobs
remain but no work is ready. The note states what runs and what happens next.
`jobs_yield` ends the turn only when every call in its batch ends the turn. Do
not batch it with `bash`; calls in a batch run in parallel. Write no chat text
with the call. The transcript shows the note as the assistant's message, with
no tool card to open; nothing outside the transcript keeps it.
An already settled job also qualifies while Pi holds its completion. If no
completion is due, the call fails without ending the turn.

The tool is model-only; a nested call cannot end the outer tool batch. Print
and JSON do not offer `jobs_yield`. If a job completion arrives after the answer
in one of those runs, the extension requests one complete final answer before
settlement. In Durable, end the run normally when nothing else is ready.

## State and ownership

| State | Meaning |
| --- | --- |
| `running` | Admitted, including startup and a stop request not yet settled |
| `succeeded` | Exit code zero |
| `failed` | Nonzero or null exit code, or backend error |
| `cancelled` | Explicit cancellation or shutdown reached settlement |
| `timed_out` | A timeout requested cancellation and the backend settled |
| `lost` | The Durable host restarted without a retained result |

`cancellationRequested` is separate from terminal state. The first stop request
sets the reason; cancellation does not invent an exit code. Records report known
identity and `observedAt`, not a live clock. Lists omit backend error text; the
individual record preserves a bounded error.

The local manager admits at most eight active jobs and retains at most 32 records.
It evicts the oldest finished record at capacity, never an active one. Each log
tail retains up to 256 KiB, served in pages of at most 16 KiB and 200 lines. Jobs
write no full-output file. Session shutdown cancels local jobs and waits for
settlement, including on reload or session change. Ordinary records and logs
belong to that runtime; print and JSON shutdown stop unfinished jobs too.

All launches use the `bash` admission path so policy sees the original command
before a job exists. Jobs delegate shell execution to Pi: ordinary Bash uses
`createLocalBashOperations`, and Durable uses the conversation's execution
environment. Both honour Pi's trusted `shellPath` and `shellCommandPrefix`.
Ordinary Jobs rejects invalid shell settings and does not support SDK-only
in-memory settings overrides or another Bash override. An embedding SDK host
must await `session_shutdown` before disposal.

Keep a server in the foreground of its shell. Pi's local cancellation kills
its process group on macOS. An escaped process or a hard host crash can defeat
normal cleanup. Jobs provides no process reattachment, interactive stdin, PTY,
remote execution, scheduling, restart or graceful application shutdown.

### Agent conversations on Pi Durable

The [Durable contribution](../../docs/conventions/durable-contributions.md)
wraps native `bash` and registers `jobs`. An admitted job is a background task
owned by its conversation; the task ID is the job ID. It keeps the host alive
and survives a plain conversation abort. `jobs cancel` or an abort that
includes background work stops it. Other conversations cannot inspect or
cancel the task, including within the same storage. The `jobs` tool is replay
unsafe.

The host reserves capacity for eight admitted or running jobs, including jobs
that have not opened live output. It retains live output for up to 32 records.
The task store retains status across restarts and pages it newest first. Log
cursors and task cursors are different; only `list` accepts a task cursor.

The task checkpoints its terminal result and completion payload before delivery.
Delivery uses the launching task's identity to deduplicate admission. A restart
resumes delivery, not command execution. A restart before result retention after
execution started reports `lost`; it does not replay the command. Explicit
cancellation before delivery admits no completion. The retained completion
excerpt survives restart, but `jobs logs` does not restore the live tail.

## Operator views

`/jobs` shows local jobs, active jobs reported by connected agents, and the
selected local job's retained output. Use the arrow keys or click to select,
PageUp or PageDown to scroll output, `c` to cancel the selected running local
job, and Escape to close. Output follows the end until you scroll up. Agent
rows are read-only here. Outside the interactive terminal the command reports
a text summary. Neither the view nor the footer opens agent connections.

In `/agent`, click the active command under its agent or use the **Jobs** tab
(`j`). From `/agent` or the attached Agent terminal, **Owner views → Jobs** also
opens that conversation's view. It shows current and retained jobs, not ordinary
`/jobs` records. Enter opens the detail, which refreshes output only while an
open job is selected. Use `r` to refresh, `]` for older finished jobs when offered,
and `c` to cancel an owned open job. A stopped host is not started to open the view.

The Durable panel's operator-only `jobs` command takes `list` (optional cursor),
`output` (job ID), or `cancel` (job ID). The latest page puts open jobs first and
marks incomplete open coverage. `output` returns the observed state and recent
output from the live tail, a retained completion, or neither. This is a panel
protocol, not a model tool. The display contribution is presentation only and
follows the [emission grammar](../../docs/conventions/emissions.md) and
[tool display convention](../../docs/conventions/tool-display.md).

### Footer status and terminal records

The footer shows `jobs: <running>/<started>` from the session's first local job,
with a separate active count for connected agents when nonzero. The local total
survives reload and resume. The dot follows the
[footer status convention](../../docs/conventions/status-keys.md): yellow while
work runs, red after local jobs stop with a failure or timeout, hollow grey
otherwise. Cancellation is not failure.

Ordinary TUI reports a job record via the [Program Status Protocol (OSC
7501)](https://www.superlogical.com/rex/docs/build/program-status) on a terminal
unless `PI_PROGRAM_STATUS=0`. It reports work and settlement, clears cancelled
jobs, and retains at most eight settled records. After a quiet turn it refreshes
active job records so a terminal that shows the newest record still shows work.
Messages report outcome and completion delivery state, never command text,
output or prompts. A record reports a completion in the conversation only when
Pi emits its exact message or retains it on the current branch. Receipt is not
proof that the agent acted on it.

## Programmatic results

Both hosts provide structured results to codemode. Managed `bash` returns
`{ job }`. `jobs` returns the results in the table above. Foreground Bash keeps
Pi's native schema: `exit_code` in ordinary Pi, `exitCode` in Durable. A known
nonzero exit resolves to the structured result in codemode and is an error for
a direct call; timeout and abort reject. Ordinary Pi exposes `full_output_path`
or `full_output_error` for its separate programmatic output limit. Durable
reports `fullOutputPath` when output spills; a spill failure is a tool error.

## Load and verification

Jobs defines no extension settings. Use the [worktree procedure](../../docs/conventions/worktrees.md)
for an isolated trial or activation. Pi's Bash override warning is expected.

```sh
node --test --test-concurrency=2 --test-timeout=45000 extensions/jobs/*.test.mts evals/command-jobs.test.mts
node scripts/extension-load-check.mts extensions/jobs/index.ts
```
