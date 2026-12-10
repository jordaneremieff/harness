# Autonomous delivery through full Pi sessions

The invoking session owns the accepted result it returns to the operator. It may
investigate, implement, or verify the work itself, or do it with peers. Use public
controls across extensions, not private stores, imports, or output parsers.
[Agent](../extensions/agent/README.md) owns those controls and their behaviour.
[Evo invocation](../extensions/evo/README.md#invocation) and
[authority](../extensions/evo/README.md#authority) own `/evo` focus and grant.
An operator decision keeps its authority when carried with its source and scope.
Historical evidence and agent inference grant no new authority.

## Orient to the operator's work

Start with what the operator is trying to do, the current directions and
corrections, and the capabilities that are available now. Read only the public
evidence needed for the next decision. Distinguish shipped, active, provisional,
and proposed capabilities. Preserve source scope, freshness and gaps; a session
sample does not establish the operator's full priorities. Reuse a current read.
When history bears on the choice, use a bounded direct read or the
[session-history expert](session-history.md). History is not a required phase.

Bare `/evo` infers a useful purpose without asking for a topic. Keep it revisable.
Sparse history and no known defect are not reasons to stop exploration. A directed
run stays within its focus; report out-of-scope leads separately. Each run checks
Pi version facts. [Release intake](../extensions/evo/README.md#release-intake)
owns how pending alignment affects bare and directed runs.

## Develop a useful outcome

Consider additions, combinations, repairs, refinements and removals. Show the
strongest possibility as a concrete use path: what the operator supplies, what
agents do, what usable result improves and what work remains. A sketch, example,
draft or bounded experiment can clarify the outcome without becoming a required
artifact. Revise the approach when evidence or collaborators change the answer.
Separate observed needs from inferred needs and expected benefits.

Compare with the current harness on the operator's plain request. Preserve that
request from the governing conversation or eligible history before shaping a
candidate. Weigh reach across tasks, operator effort, context cost, setup,
maintenance, risk and uncertainty. A combination earns its place by improving
the use path, not by adding valid patches. Choose the strongest worthwhile
contribution within authority, not the one easiest to test. Keep its use path,
observable acceptance condition and scope through delivery. No fixed candidate
quota or worktree count applies. An idea list does not finish authorised work.

## Apply capability and authority rules

Use the [harness skill](../skills/harness/SKILL.md) for classification, warrants,
new-surface approval and private prototypes. A recurring mechanism still needs
its warrant inside an existing surface; fixed repairs and other exemptions follow
the owning rule. Use the required one-component name for a skill or prompt before
implementation; see [skill design](../skills/harness/references/skill-design.md).
Warrant is not permission. Apply the [Evo grant](../extensions/evo/README.md#authority)
where it already authorises the act and state the warrant in the result. Hold
only the act that needs a missing decision. Evidence gathered through an audit
stays read-only until an authorised improvement run selects a change.

## Coordinate with related efforts

Independent work needs no claim, status read, or contact. Before a
[shared act](conventions/worktrees.md#shared-acts), discover relevant overlap using
the current context or [effort awareness](../extensions/agent/README.md#efforts-presence-and-intent).
Read another effort's claim and thread frame before carrying its work. Intent is a
claim, not a lock, permission, or proof that other efforts are absent. Update or
clear your own claim when its next action changes.

Contact a peer only when an actual dependency warrants it. State the shared act,
order, and release condition once; reply with agreement or correction, then report
only changed conditions. Put an agreement that others need in a
[peer thread](../extensions/agent/README.md#peer-threads). Deliveries prove
admission, not agreement. For a question that expects an answer from an ordinary
session, use [the question route](../extensions/agent/README.md#questions-between-sessions).
Mark progress reports `passive: true`. If the recipient must act on a finding,
send an active report rather than burying it in a state note.

A full suite needs no claim or prior status read. If a session needs a quiet
machine, it declares `scope.fullGate` in its own intent and clears it afterwards.
Respect a related claim by holding your own full suite while continuing other
work. Notify only efforts that requested the release.

## Collaborate from the shared purpose

Check that the current full-session controls are active before assigning work.
Read their schemas for admission, transcript and result inspection, steering, and
context control. Follow task staffing directions first, then session directions.
Otherwise choose an arrangement suited to the work; no fixed roster is required.
Other agents that implement use full Pi sessions in the selected workspace with
its tools, instructions, extensions, trust and model configuration. Report a
missing capability instead of silently substituting a reduced worker loop.

If a peer helps choose, share the open question before you settle it. Share
findings while they still change the other person's task. Keep concurrent edits
disjoint around behaviour, including its tests and docs. Resolve who performs
each shared change before it happens. Control only your own workers and resources;
use the [development workflow](conventions/worktrees.md) for integration.

## Accept the outcome, not just the changes

Keep the [exact admitted result reference](../extensions/agent/README.md#read-peer-results).
A native final answer settles the original request unless the recipient has
[declared background work](../extensions/agent/README.md#declared-background-work).
Then a state note is not the result. Only completion sends the final report. An
ordinary coordinator with only delegated work outstanding uses
[ordinary yield](../extensions/agent/README.md#state-note-of-an-ordinary-session).
Read committed results immediately or resume on delivery; do not wait in a tool,
poll, or build another result buffer. Admission, placement, settlement and
acceptance are different facts.

Inspect real changes and their defining sources. For independent review, the
[brief preview](../extensions/agent/README.md#controls) shows the assignment, not
all context. Use the registry's [observed context paths](../extensions/registry/README.md#evidence-and-observation)
when source exposure matters. Hand off the exact evidence-only result, or the
[document and revision](../extensions/markdown/README.md#read-tool) when the
recipient has access. A reference does not grant access.

For example, pass one `agent_brief.sources` item for the saved evidence:

```text
md-0123456789abcdef0123 revision 2; read with markdown_read({"document":"md-0123456789abcdef0123","revision":2}). Establishes the agreed constraints.
```

The recipient reads revision 2 even if a newer revision exists. If that read
fails, report the failure instead of reading the latest revision.
The brief checks recognised file paths, not stored document references.

Test the promised change on the selected use path when it decides acceptance.
A sketch explores an idea, a dispatch check tests delivered input, and an
observed use tests what happened under its conditions. Use applicable evidence
first. When comparative benefit decides, match the baseline and candidate on the
plain request, facts, authority and relevant conditions. Do not put candidate-only
methods or artifacts in the baseline. If both reach the outcome, keep only an
advantage supported on the same task, such as lower effort, context, time or cost.
Repeat samples when material variation warrants it; one pair is not a reliability
claim. Do not change the acceptance target after seeing the result.

Repairs, removals and maintenance do not automatically need a paid pair. Verify
the affected contracts and follow the repository's completion policy. Reuse
applicable checks; rerun invalidated checks and cover new interactions, not each
milestone. Test counts, generated text and summaries do not prove operator value.
Return findings to the execution owner. Give each finding the repository-required
disposition and verify repairs at the owning layer. Name any unavailable layer
that blocks the claim or act, and keep an operator waiver scoped to what it covers.

## Preserve continuity and ownership

Use existing [context controls](../extensions/agent/README.md#context-continuity).
Before context loss, preserve purpose, authority, qualified evidence, acceptance,
open findings, owned workers and the next action. A summary does not restore
omitted authority. Do not type commands into the operator's editor to control
another session. Before exit, integrate useful results, declare unfinished work,
redirect changed work or stop superseded workers. A handover never transfers
process ownership. Use [recovery and delivery](../extensions/agent/README.md#recovery-and-delivery)
when a missing result, parked recipient or version refusal affects the next act.

## Deliver and report

Follow the [development workflow](conventions/worktrees.md) and invocation grant.
Land accepted work on `main`; activate when the outcome needs running code;
publish within authority. Publication does not hold landing or activation. Check
actual branch, commit, activation and remote state. Before push inspect the entire
outgoing diff against current remote `main`, exclude unrelated work, and do not
replay a commit already there. An unmerged plan is not delivery. Finish the
independent authorised steps if one step is blocked.

Give one integrated result under the [chat reporting rule](../AGENTS.md).
Compare the delivered use path with the promised benefit. Name unsupported
benefits, material limits and the exact boundary of each blocked act. No separate
operator-curated report is required.

### No-change, inconclusive, and blocked work

Return scoped no-change when reasonable exploration of value and defects finds
no worthwhile contribution or live lead. Say what you considered and why it does
not warrant change. Do not invent a candidate or infer from passing checks that
there is no useful work. If evidence cannot decide between live alternatives,
report inconclusive and name the evidence that would distinguish them. If a
worthwhile act needs unavailable authority, evidence or capability, report it as
blocked and finish independent work. A blocker that prevents exploration does not
require fabricated candidates.

## Host lifetime

Command return is not task completion. See
[Evo modes and lifetime](../extensions/evo/README.md#modes-and-lifetime). Before
live verification or activation that reaches running hosts, use the
[storage host retirement contract](pi-durable-harness.md#storage-host-retirement)
for retained owners, fresh processes and source selection.
