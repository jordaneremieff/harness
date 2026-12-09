# Session host roles

The ordinary primary owns its Pi terminal and extension lifecycle, not Durable
execution. Reload and shutdown remove its delivery callbacks and connections.
Client close releases observations but does not stop admitted work. Observation
creates no instruction role and changes neither creator nor request-local
requester or reply routes.

The primary registers one Chord Unix channel for peer messages and project-trust
answers. A private 0700 directory and an owner-only 0600 socket admit local
peers. The expected hello name identifies the target; neither that name nor
writer and observation identities authenticate the peer. See the
[typed Endpoint and Feed](../agent-host-contract.md#chord-wire-contract).

One independent process owns each Durable storage. It takes a Darwin descriptor
lease on a permanent private inode before opening storage. Only that process
resumes the scheduler. The inode record is diagnostic, not PID-based ownership.
The lease excludes cooperating writers on a private local macOS filesystem,
not uncooperative writers or writers on network or shared filesystems. See
[writer closure and end evidence](../agent-host-contract.md#native-writer-evidence)
for the end write, exclusion on failure and generation-specific limits.

An acquiring control attempts attachment before a runner contends for the
lease. A busy runner opens no runtime. The hello separates the current writer
from the static operation contract. Only a match to validated readiness from
the exact owned launch supplies a child-exit source for automatic recovery.
Foreign writers remain attachable without that source. A qualified clean end
for the exact foreign writer is expected retirement, not a recovery fault.
Catalogue work markers do not override known loss refusals. See
[acquisition and recovery](../agent-host-contract.md#explicit-stored-host-acquisition)
for the separate roles of explicit attachment and primary registration.

Initial and later change frames bind the latest successful bounded publication
to the connected writer. Connected roster rows use that snapshot without a
catalogue socket probe. Link loss, rebind and close invalidate the snapshot.
Unknown metadata does not count as active work.

A root agent uses the storage ID. Forks and same-directory agents use
conversation IDs within that storage. A different directory gets a new host
with cwd-bound resources. Created conversations belong to native background
tasks, not an ordinary primary. Creation and fork ancestry describe
provenance, not result dependencies or request routes.

Native waits preserve the original request and leave the primary responsive.
Semantic awaiting facts are separate from native task state. Selected-run
release returns partial results without dispatch or producer cancellation;
abort still stops the original request.
[Run stop](../agent-host-contract.md#run-scope-and-run-stop) guards shared work
with exact admitted inputs, including across generations and after an agent
answers. Newer unrelated work stays untouched; a stale task ID grants no
permission to abort the current run. [Native compaction](../agent-host-contract.md#compact)
starts without aborting work or withdrawing queued input.

The [Durable contribution contract](durable-contributions.md) governs native
extensions. Factory loading runs no ordinary lifecycle and creates no shadow
`SessionManager` or synthetic primary registration.

Reports and results retain source IDs in native documents. After native commits,
the source's delivery watcher settles intents and routes unacknowledged receipts
and reports. A catalog owner receives native input in its own host. An ordinary
primary receives only its rows through its registered channel. The watcher
acknowledges each accepted route independently. Admission is not model
consumption or task acceptance.

A primary's row waits at the source if the endpoint is absent, dead, unverified
or incompatible, or if its session file is unpublished or missing. The source
sends no copies to other sessions. The receiver refuses a row unless both
`deliveryRecipient` and `originalOwnerId` match its session, including on
replay. It refuses fresh delivery without a valid saved transcript. A content
refusal parks that row; a session refusal parks all the owner's rows. Both holds
last only while the owner's facts match the refused attempt. An explicit
refresh lifts the hold. A transient transport failure retries; it does not
prove death.

Pending delivery and active delivery differ. Parked and terminal rows remain
durable without a delivery retry timer. Those rows neither retain the recovery
marker nor prevent otherwise idle host retirement. Native work, pending
admissions, active rows, in-flight effects, controls, and observations still
prevent normal retirement. Explicit release closes observations only on a
successful retirement seal; it never cancels native tasks or deletes retained
rows. New admissions, pending native work and active delivery rows cancel the
release and restore normal idle retirement without closing observations.
Delivery scans, read-only requests and generation-only races leave the release
pending for the next activity or quiescent event.
Recovery acts only for a registered party: an ordinary primary registered in
the process, or a Durable storage whose host runs. Each source writer keeps one
recipient hint per recipient storage with a pending row, in that recipient's
own directory under `.recipient-hints`, and adds it before it admits work
routed there. A party reads only its own directory. A hint for unfinished work
there resumes the source's host; a hint for rows alone delivers them without
the source's scheduler, through the running host or a cold writer. An exact
registration, the first saved transcript of a current receiver, a catalogue
notice and a paced read act on these hints. Unrelated registration launches no
runner, opens no writer and starts no scheduler. Hints stay outside the
catalogue directory; only their source writer changes them. A launch requires an outstanding input or timer for the registered recipient. The runner checks the same request under the writer lease before resume.

Delivery is at-least-once, without a shared cross-host transaction or general
exactly-once promise. The manager does not poll receipts. Footer text grants no
authority.

Configuration runs only on an idle conversation through its storage owner. An
explicit model is validated against the configured catalog and the requested
reasoning level is clamped; a failed model repair on attach returns the failure
instead of a status snapshot.

The [Agent app](../../extensions/agent/README.md#agent-app) observes native
conversations. It does not create a Durable conversation for the ordinary primary.

## Ordinary session without Agent registration

A launcher that needs an ordinary Pi session for observation but not Agent
presence or peer delivery passes `--unregistered` before Pi's `--` separator.
When a session first opts out, Agent appends an `agent.unregistered` custom
entry to its transcript. That entry preserves the opt-out when the session
resumes. The session can observe others through Agent read controls, but Agent
publishes no primary endpoint for it. The flag does not change the session name
or audit hooks.
