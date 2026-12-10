# Reader document API

The page uses classic scripts, not ES modules. Each TypeScript file is an IIFE
that registers functions on `globalThis.reader`. Type declarations live in
`.d.ts` files and have no runtime output. The native build strips erasable
TypeScript syntax without a bundler. Node tests strip the same files with
`node:module.stripTypeScriptTypes` and execute them in a `vm` context.

Load these scripts in order, followed by the page's UI and entry script:

1. `app/host/native.js`
2. `app/core/exact.js`
3. `app/core/source-model.js`
4. `app/core/find.js`
5. `app/core/controller.js`
6. `app/core/render-html.js`
7. `app/editor/source-editor.js`
8. `app/ui/blocks.js`
9. `app/ui/reading-view.js`

## Host and controller

```js
const host = reader.createNativeHost();
const controller = reader.createController(host);
const source = reader.createSourceEditor(controller);
const reading = reader.createReadingView(controller, documentColumn, {
  scroll: scrollContainer,
  source,
});
host.send("ready");
```

`ReaderHost` is the only native boundary. It supplies `on(type, handler)`,
`send(type, fields)`, `request(type, fields)` and `dispose()`, plus host
capabilities. Only `host/native.ts` reads the WebKit transport. The host validates
envelopes, message fields and byte limits before delivery. `reader.receive(message)`
is the native entry. See [Bridge and exact source](../../../README.md#bridge-and-exact-source)
for the wire contract. The controller does not own or dispose its host.

`createController(host, {document?, now?})` accepts an initial document for tests.
A host `document` replaces the source, history, claims, HTML cache and change
traces together. A late render from an earlier document or generation is ignored.
A render reply may omit HTML for previously sent keys, never for unknown keys.
The page never splits production Markdown into blocks: host blocks are authoritative.

- `controller.doc` holds the exact source and generation.
- `controller.blocks` holds the current host block ranges, types, HTML and inline maps.
- `lock` is `reading` while Read shows the document and `writing` while Source shows it. Each document opens in Read.
- `setLock("reading" | "writing")` changes the surface that Source reports; only Source calls it.
- `change(edits, {now?})` commits one person transaction while Source is shown, and refuses in Read.
- `undo()` and `redo()` follow the whole document's history while Source is shown, and refuse in Read.
- `hold(range)` holds the passage that Source shows against agent changes, or frees it with null.
- `undoAgent(operationId)` selectively undoes an agent operation, or refuses an overlap without mutation.
- `nextHistory()` returns `{undo, redo}` descriptions with `origin`, `blockStart` and an agent `operationId` where available.
- `agentOperations` retains per-operation old/new text, mapped current ranges, `unread`, `conflicted` and an optional `threadId`.
- `markRead(operationId)` clears an operation's unread flag.
- `pickImage(range)` stages an image through the host and commits its edits as a person transaction. A changed generation discards the late result with a notice.
- `state(patch)` reports selection, find, overlay and scroll state to native with a trailing 100 ms throttle.
- `dispose()` removes controller subscriptions and timers.

An agent operation carries a `threadId` only when the host supplies one. An
operation ID is never a prompt or thread ID. Agent changes apply in Read and in
Source, except inside the passage that Source holds. The passage is held while
focus is elsewhere or a composition is active. `source.release()` frees it for a
notice's **Let it** action.

The host owns durable writes, recovery and captured-source copies. Opening Source
on a captured source does not create a draft. Its first accepted edit creates the
copy; an acknowledgement supplies the copy metadata. The original payload remains
exact.

## Events

`controller.on(name, handler)` returns an unsubscribe function. Callbacks run
synchronously. The UI owns notices, overlays, prompts, key routing and decoration.

| Event | Value |
| --- | --- |
| `document`, `blocks`, `lock` | Document payload, block list, shown surface |
| `selection` | `{text, start, end, anchor, focus}` in exact-source offsets, or null |
| `active`, `hold` | Held passage of Source, held range or null |
| `state`, `settings`, `ack`, `refused` | Host state and acknowledgements |
| `beforeChange`, `change`, `agentChange` | Exact change, generations, origin, operation identity and optional thread identity |
| `beforeBlocks`, `view` | Before a block patch, and after the DOM patch |
| `claims`, `agentOperations`, `history` | Current claims, retained changes and next history descriptions |
| `command`, `notice`, `error` | UI command, notice or error |

## Reading and source coordinates

`createReadingView(controller, root, {scroll?, source?})` owns only the document
column. It draws the host blocks and never changes the document. The UI supplies
styles and the scroll container.

- `selection()` maps both rendered endpoints to the exact source; while Source is shown it returns the selection of its field. An endpoint that no block maps snaps to the nearest block edge inside the selection.
- `index()`, `find(query)` and `highlight(name, ranges)` serve Find and passage marks.
- `dispose()` removes DOM listeners and controller subscriptions.

A link click opens through the host; a task box is a picture of its source and
does not toggle. The first block in view keeps its place on screen while an
agent's change redraws the blocks above it.

Production inline maps are native cmark segments
`[renderedStart, renderedLength, sourceStart, sourceLength]`. Unequal segments
are atomic and snap to their edges. Unknown endpoints refuse destructive edits.

## DOM and styles

The reading view sets `[data-role="document"]` on its root. Each block has
`data-block`, `data-start`, `data-end`, and `data-type`. Nothing in the column is
editable. Do not use `content-visibility:auto` on document blocks.
Mark UI controls inside document blocks with `data-reader-control` so they do not
enter the text index. Labels in rendered HTML are `data-label` attributes that the
stylesheet draws, so they add no text to the index either. A control that shows content, such as the rendered view of a
code block, also carries `data-reader-view`; the context menu treats it as its block. Controls that preserve the selection prevent focus
on pointer down.

`reader.setRenderedHTML(element, html)` is the single cmark Trusted Types sink.
Pass only HTML from host document, review or `markdown` query replies. It shares one
policy per document. Never pass Markdown source, prompt text or arbitrary markup.

## Find and highlights

`reading.index()` returns each visible block's text plus a function that creates
DOM ranges for text offsets. `reading.find(query)` returns `{key,start,end,ranges}`
for literal, case-insensitive matches. Offsets here refer to that block's indexed
text, not the exact source. `reading.highlight(name, ranges)` sets a CSS Custom
Highlight without DOM or selection changes. Refresh highlights after `view`,
`change` or `document`. Source finds and marks its own text.

## Verification

Run the colocated Node tests through `npm test`. The fixture renderer is
deliberately small and never ships in the app.

`test/stage-product.mts <UI web directory> <output directory>` stages the real
UI shell and styles with the same core, Source editor and reading view. It injects boot deferral and a
memory-host fixture; it does not duplicate the shell. The UI entry script exposes
`reader.boot(host?)` and skips its native auto-boot when `readerDeferBoot` is true.
The fixture exposes the booted page parts, the memory host, its payload and its Save state as `readerProduct` for
offscreen interaction checks.

Offscreen events do not establish native input-method, spelling, dictation,
VoiceOver or key-to-paint behaviour. Those require the actual pane's native trial.
