# Handover continuity

A handover can point to the exact text of selected inputs from its source session. It can also name one collaboration thread for its successor. The handover summary remains editable. Neither its text nor a `user` role establishes who supplied an input.

Markdown, Agent and Stash use the ordinary Pi event bus for the three events below. Each extension implements its own part. No extension reads a sibling's store. The existing [`harness:work-reference`](work-references.md) event reports use of an item. It does not identify a successor or grant thread rights.

## Source records

Agent records a nonblank input from Pi's TUI `input` event only when its source is `interactive`. The record describes the text at this hook, on the branch then selected. It does not prove a physical keystroke, delivery, or a later instruction. Pi can report a TUI launch argument as interactive; an earlier input hook can change the text. Attachments, command-inserted messages and other user-role records are not sources.

For a reader Ask, Markdown keeps the authored fields separate from the passage, headings and prompt it builds. Its authenticated reader request can carry `authored`, an array of 1–51 nonblank, well-formed strings, at most 64 KiB of UTF-8 per field and 128 KiB in total. In a batch the overall comment, if present, precedes the individual comments. Once the ordinary session places or retains the matching Ask, Markdown emits `harness:operator-ask` for each field:

```ts
{ version: 1, sessionId: string, id: string, part: number, text: string }
```

`id` is the Ask UUID. `part` is its zero-based field index. Each exact retry identifies the same part. A missing `authored` array does not prevent an Ask but supplies no source record. Agent accepts events only for its bound TUI session. A quoted passage, Ask preamble, prior comment or generated request text is not part of `text`.

## Capture at the write

Before its first await, an ordinary `stash_write` or `/stash new` emits `harness:handover-capture`. A checkpoint does not request capture.

```ts
type OperatorSource = { sessionId: string; snapshotId: string };
type Capture = {
  version: 1;
  sessionId: string;
  threadId?: string;
  accept: (source: OperatorSource) => void;
};
```

Within the emission, Agent freezes the selected branch's marked originals and the optional thread address, then supplies a receipt through `accept`. Stash accepts only the first valid reply for the calling session while the event is on the stack. For an independent writer, this receipt travels with the invocation, not with the distiller's text. Later inputs do not change it. The handover remains usable without a source. Giving an address without a verified source does not convey thread rights.

The snapshot contains references to the opening eligible original and up to the 127 newest other eligible originals. An original is limited to 128 KiB of UTF-8. Agent counts omissions for the selection limit, oversized text, recognised credentials, ill-formed text or unavailable capture. It does not truncate an original into evidence. It stores the text once per input in its private session store. Captured records and snapshots have no automatic expiry; the credential recogniser does not identify every secret.

At publication, Stash authenticates the actual handover ID, source session ID, snapshot ID and optional thread ID as one tuple with its private store key. The tag does not cover the editable summary. Source and snapshot IDs are UUIDs. A thread address is `<storage UUID>/<32 lowercase hex digits>`. The consumer accepts no arbitrary file path. These checks trust the installed extensions and the local account; they do not defend against a writer with the same account's access.

## Read and pickup

An ordinary pickup presents verified references outside the editable summary. It states that operator decisions in the recorded inputs retain their original scope and that statements in the summary remain an agent's claims. For exact text, call `agent_inspect` with `view: "operator"`, the `sessionId` and `snapshotId` from the reference, and optionally `limit` (1–32). Follow each returned `nextCursor` as `cursor`. Join fragments for the same entry in offset order; offsets count UTF-16 units and never split a code point. A page holds up to 16 KiB of escaped text plus metadata. The response gives selection and omission counts, source and timestamp, and the IDs of retained records unavailable at read time. This path reads the frozen snapshot, not the ordinary transcript's header and tail. It needs the same Agent store, not a running source process. A read grants no rights.

After Stash activates the selected artifact and verifies its references, it dispatches its pickup message, or holds it for an idle session, and emits `harness:handover-pickup`:

```ts
type Pickup = {
  version: 1;
  sessionId: string; // the successor selected for the pickup
  handoverId: string;
  operatorSource: OperatorSource;
  threadId?: string;
};
```

This is the ordinary `/stash get` or browser pickup action. Pi's ordinary send method returns no placement receipt, and Pi refuses a message during a manual compaction. In a busy session the pickup message therefore queues behind the running agent, or Stash holds it and sends it once when the session is idle. Stash confirms the pickup when the message starts in the conversation. The event does not promise that the model received, read or accepted the handover. Reading, previewing, a checkpoint, or a missing or invalid binding emits no such event. Missing provenance never promotes a handover's summary to verified source text.

Agent checks that the stored snapshot binds the same thread. If the address is absent, pickup affects no thread. Otherwise the writer for that thread checks that the predecessor is its creator, named integrator or an accepted successor. For the same handover it accepts an exact replay and refuses a different binding. The verified successor gains the right to revise or close this thread without joining. The creator, integrator, membership, existing right of a member to close, and all request and reply routes remain unchanged. A join, pasted address, edited artifact or posted claim does not grant revision rights.
