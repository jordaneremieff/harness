# Stash

Stash saves a self-contained Markdown handover for a fresh session: a resume capsule with the current state, decisions, open loops, next actions and files. It keeps the artifact outside the session and the project checkout. A working checkpoint is provisional material, not a pickup request or durable memory.

| Tool | Use |
|---|---|
| `stash_write` | Save a handover, or use `checkpoint: true` to preserve provisional work. |
| `stash_list` | List recent handovers or checkpoints, newest first, or find literal text in them. Follow `nextOffset` for more. |
| `stash_read` | Read one artifact without picking it up. |
| `stash_complete` | Close an open or active handover with a concrete outcome. |

`stash_write` is a direct tool. The others are deferred tools in the `stash` codemode namespace.

## Commands

```text
/stash get <id> [note]           pick up a handover, with an optional operator note
/stash complete <id> <outcome>   close an open or active handover
/stash list [text]               list recent handovers, or find text in them
```

Use a full ID or a unique prefix. For pickup in a fresh session, run `pi "/stash get <id>"`.

Pickup changes `open` to `active`, records `activatedAt`, and sends the handover body as one user message. In a busy session the message queues as a follow-up. A note precedes the body and takes precedence on conflict; it is not saved. Pickup of an active handover reports its earlier activation. Pickup leaves the working directory unchanged and names the recorded project when it differs. A closed handover refuses pickup; read it instead.

## Operator source

Before its first await, an ordinary `stash_write` of a handover asks Agent for a receipt of the session's operator inputs through the [handover continuity contract](../../docs/conventions/handover-continuity.md). `threadId` names a collaboration thread for the successor. Stash binds the handover ID, the receipt and the thread with an HMAC under the store's `.handover-key`; the tag does not cover the editable summary. Pickup verifies the tag, states the references after the body and emits `harness:handover-pickup`. Without a verified receipt the handover carries no references. Checkpoints request no receipt.

Writes, reads and pickups of handovers report the handover through the [work reference convention](../../docs/conventions/work-references.md).

## Capacity notices

At each completed turn, Stash reads Pi's context estimate. The first crossing of the checkpoint threshold in a compaction episode adds a notice that asks for a working checkpoint; the first crossing of the decision threshold asks for a continuity choice: compaction for the same effort, or a handover for a fresh session. The notice joins the context for the next model call. It starts no turn, refuses no tool call and writes no artifact. Unknown usage adds no notice. When Pi compacts automatically, the checkpoint notice comes five percentage points before Pi's threshold. Compaction re-arms both notices.

Durable agents get the same tools over the same stores, without pickup or capacity notices.

## Settings

Settings resolve from the environment, then the `stash` section of `<agentDir>/harness.json`, then defaults. See the [configuration convention](../../docs/conventions/extension-config.md). Relative paths resolve against the agent directory. Invalid selected input reports its source and uses the default. The checkpoint threshold must be below the decision threshold; otherwise capacity notices stay off. Capacity settings apply at the next session start or `/reload`.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_STASH_DIR` | path | &lt;agentDir&gt;/stash | next use | none | Handover store directory. |
| capacity | `PI_STASH_CAPACITY` | boolean | true | reload | none | Context-capacity observation and continuity requests. false turns off only this feature; other stash tools and commands stay available. |
| checkpointPercent | `PI_STASH_CHECKPOINT_PERCENT` | number | 85 | reload | max 100 | Positive checkpoint threshold, strictly below the decision threshold. |
| decisionPercent | `PI_STASH_DECISION_PERCENT` | number | 90 | reload | max 100 | Positive continuity-decision threshold, strictly above the checkpoint threshold. |
| checkpointDir | `PI_STASH_CHECKPOINT_DIR` | path | &lt;dir&gt;/checkpoints | next use | none | Working-checkpoint directory, separate from the handover store. |
<!-- harness:settings:end -->

## Storage

Artifacts are `<UTC timestamp>-<title slug>.md` files, with a UUID suffix when the name is taken, holding one JSON value per frontmatter line and a Markdown body. The filename is the ID. Files are at most 256 KiB, mode `0600`, in a `0700` directory. A write never replaces an existing file. A state change rewrites the frontmatter atomically and refuses when the file changed since it was read. No operation deletes an artifact.

## Verification

```bash
node --test extensions/stash/*.test.mts
node scripts/extension-load-check.mts extensions/stash/index.ts
```
