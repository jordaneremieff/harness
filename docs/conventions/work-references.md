# Work references

Extensions report shared work items so Agent can find related live sessions
across repositories and folders. Implement this contract locally. Do not share
a runtime module, import another slice, or read its tool output or store.

## Event and shape

`harness:work-reference` carries this process-local JavaScript object on
`pi.events`. Only version `1` is defined.

```ts
type WorkReferenceEvent = {
  version: 1;
  sessionId: string; // ctx.sessionManager.getSessionId() of the session that used the item
  kind: string;      // lowercase token of 1-32 characters: [a-z][a-z0-9-]*
  id: string;        // 1-256 characters, stable across sessions for the same item
  title?: string;    // one display line; consumers may shorten it
};
```

Consumers treat `kind` and `id` as opaque strings. Both must match to identify
the same item. The producer's title is for display only.

## Current kinds

| Kind | Item | Producer | Emitted when the session |
|---|---|---|---|
| `document` | A stored Markdown document, by document ID | Markdown | publishes a document, reads one of its revisions, shows, reads or edits it in a live pane, or opens it with `/markdown` |
| `handover` | A handover artifact, by its ID | Stash | writes a handover, reads, edits or picks one up |

Checkpoints and other provisional material are not handovers and produce no
event. A new kind needs only a row here and the producer's own emission; a
consumer needs no change.

## Producer rules

1. Emit after the operation succeeded, never for a failed or refused one.
2. Emit only identifiers of items in a store that other sessions of the same
   operator already read by that identifier. Do not emit content, paths,
   credentials, or private text beyond a title the operator already sees.
3. Emit from the ordinary entrypoint with the invoking session's ID. A Durable
   native conversation has no ordinary session ID and emits nothing.
4. Emit without awaiting a consumer and catch listener failures. A missing or
   failing consumer never changes the operation's result.

## Consumer rules

1. Subscribe at factory setup. Ignore malformed events, other versions, and
   events for sessions that the consumer does not own.
2. Keep a bounded, newest-first set per session and retain it with the
   consumer's own session entries if it must survive a resume.
3. Treat a reference as the session's report, not as verified use or as a
   grant of authority over the item or the other session.

Agent records and publishes the list when membership or a title changes. A
repeat with the same title refreshes local order only. A resumed session
restores the last retained list. Agent shows related live sessions in per-run
context, `agent_intent` reads, and `/agent`'s Related efforts view. See the
[Agent README](../../extensions/agent/README.md#efforts-presence-and-intent).
