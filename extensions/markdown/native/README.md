# Markdown Reader (native Mac app)

The reader uses the same bundled page in a terminal pane and a standalone Mac window.
It uses the system WebKit with a non-persistent data store and accepts the first click
in an inactive window. The page owns the interface and edit history, not durable state.
See the [Markdown extension](../README.md) for document types, tools and settings, and
[Pane appearance](../../../docs/conventions/pane-appearance.md) for shared appearance.

## Bridge and exact source

The page calls one reply-capable script handler, `reader`. Native calls `reader.receive`
in the page content world. JSON envelopes use `{v: 2, type, id?, ...}`. Unknown types and
oversized messages are refused. Each half also refuses an envelope of another version,
because the page and the executable then come from different installs. The page shows
one sentence in place of the reader: "The reader was updated. Close this pane, or quit
Markdown Reader, and open it again." Native answers a page envelope of another version
with an error that carries the same sentence.

| Payload | Limit |
| --- | --- |
| Exact document source or clipboard read text | 2 MiB raw UTF-8 |
| Blocks in `document` and `render` replies; `reviewComments` reply items | 16 MiB compact JSON per group |
| HTML in `review` and `markdown` query replies | 16 MiB raw UTF-8 |
| `edits` and `agentApply` lists | 5 MiB compact JSON per list |
| Review draft in `setReviewDraft` and `reviewDraft` | 4 MiB compact JSON |
| Rest of each envelope, or the entire envelope without a separately bounded payload | 256 KiB compact JSON |

On open, revision change, recovery restore and resynchronisation, `document` supplies
exact source, generation, metadata, headings, settings and rendered blocks. Blocks have
a stable key, an exact source range, safe HTML and a map from rendered text to absolute
source offsets. All offsets are UTF-16 code units. Escapes and entities keep their
separate source and rendered lengths. Whole-document cmark rendering keeps the context
of reference links and footnotes. Incremental `render` replies omit HTML for keys
already sent for the document. Page controls and labels do not count as document text
for offsets, Find or copied passages.

The page sends ordered, non-overlapping `edits` with the base and next generations,
origin and exact expected text. Native checks every range and expected value before it
changes the source mirror. Untouched UTF-8 bytes, including mixed line endings, stay
exact. A bad base or expected value leaves the mirror unchanged. Native sends `refused`
and sends a fresh `document` if that presentation is still current. An `ack` names the
generation and digest. The first edit to a captured source creates its copy before
acknowledgement.

Undo and Redo use page history for person, agent and history edits, not the WebKit Undo
selector. The native History menu uses page commands and the page's `canBack` and
`canForward` state. Text size on the wire is a multiplier of 16 CSS pixels; the page
receives the ordered choices and native stores the nearest step index.

## Reading, writing and collaboration

The page shows **Read** and **Source**. Read is the rendered document and takes no edit:
a click, a key, a paste or Undo leaves the source unchanged. Read offers Ask, Copy, Copy
with source, Find, links, image inspection, code and table copy, and the review of agent
changes, whose Undo reverses that agent's change. Its
selection strip and page menu offer one **Edit in Source**, which opens Source at the
selection or at the clicked passage; Command-E and the document menu also open Source.
Each document opens in Read. **Source** is one native `textarea` over a
`pre` highlight layer that shares every metric that moves a glyph (font, size, line
height, tab width, wrapping, padding and scroll). Highlight classes change colour only.
The field's text is the exact source with each CR and CRLF shown as one line break; each
input event becomes one exact edit through the page controller, so bytes outside the edit,
including mixed line endings, stay unchanged. Undo, Redo, Replace and formatting are
edits, so they act only in Source; Replace in Read opens Source first. The page sends
`lock` with `writing` when Source opens and `reading` when it closes.

Only the page's `save` command, the menu's Save and Save As write a destination. The reply
says `saved`, `clean`, `conflict` or `failed`; `saveState` carries `dirty`. Each document
also carries `meta.location`: the absolute path of the local file or of the shown stored
revision's `source.md`, with a `~` display form, or `kind: "none"` for a draft that was never
saved. Copy path sends that absolute path unchanged through the `copy` command.

See [Live collaboration](../README.md#live-collaboration) for tool receipts, claims, Ask
controls and the visible buffer. Opening Source on a captured response or file snapshot
creates no copy; the first edit does, and the page says so. An agent edit or claim that overlaps the person's
held passage returns `busy` with reason `held` and the UTF-16 range. `applied` confirms
the native mirror and recovery, not a destination save.

Click an image or its placeholder's Details control to inspect it in either mode.
A linked image keeps its link behaviour. Image insertion prepares edits without applying
them; the page commits them as a person edit. Rendered Markdown code blocks and Ask
replies use detached cmark rendering: no folder, assets or targetable fragment links.

The private one-use live configuration uses `version: 1` and `live: 4`. Native consumes
it and confirms startup with the host before it opens the document. A pane joins the
connected inventory only after it confirms its first rendered view. The workspace and
live document UUID identify the buffer, not a stored document.

### Ask transport

A page `prompt` identifies `requestId`, `threadId`, `documentKey`, `presentation` and
`generation`. It carries `text` with an optional `quote` and `quoteRange`, or a batch of
1 to 50 nonblank `annotations`. Only a batch accepts a nonblank `overall` (64 KiB UTF-8).
The normal envelope limit applies. A new prompt must match the displayed document,
presentation and generation, including in Reading with no active draft.

Located passages count CRLF, CR and LF as one line break each. They include headings,
lines and offsets at the stated generation, with a fenced source excerpt of up to 120
characters of context on each side. Selection marks do not occur in the excerpts. If
no pair is free, each excerpt is followed by its selection. Unlocated quotes appear
verbatim in fenced blocks, not JSON. The quote limit is 8 KiB UTF-8 and a located
selection permits 16 KiB. The composed message limit is 32 KiB for a single comment or
follow-up, 128 KiB for a batch. A comment may name its authored revision.

Native posts `workspace`, `document`, `operationId`, `text`, `authored` and optional
`follows` to `/prompt`. The body includes the question and its context, not standing
guidance. A follow-up uses the single-comment shape, with a new request ID in the same
thread. Its `follows` points to the first confirmed request that supplied its context.
Before confirmation, a follow-up repeats the passage without `follows`; it cannot refer
to an undelivered batch. The original text, quote, range, authored revision and batch
overall text and revision bind the request ID. A retry reuses the first body and link
even if the displayed revision changed.

An unconfirmed send returns `accepted: false`, `uncertain: true` and `retryable`. The
page offers Retry only when `retryable` is true. `promptState` identifies the request and
thread and carries the route's answer text. Unrelated chat activity does not enter the
card. A late send receipt does not hide an answer. An agent edit names a thread only
when one thread for that document is admitted or active.

### Review comment state

A pending batch recovery file stores no request token, submitted review or reply.
Clearing the batch retains its version marker, not its text. Delivered comments live
separately in `Reviews/`, keyed by stable conversation and document across panes and
revisions. A local file uses its canonical reference; a scratchpad or private copy uses
its draft branch. The sheet stores the comment, quote, authored revision and private
passage anchor, never an unconfirmed send, draft follow-up or reply transcript. The
conversation retains the full reply. Files and locks are private, writes are atomic,
and status changes notify other panes with that sheet. The limit is 4 MiB and 16,384
items per sheet. A full or unreadable sheet does not evict items or undo delivery.

## Recovery, saving and reading state

Immutable snapshots in the app state's `Drafts/` directory neither expire nor publish
automatically. Reopen creates an independent recovery branch. A draft or copy with a
stored base supports a read-only comparison against that exact base.

Every edit stays in the private draft until an explicit Save. Closing requires a current
recovery snapshot; it starts no destination write and waits, within the close deadline,
only for a Save already running. A Save still running at the deadline stays recoverable:
a publication keeps its pending invocation for the next Save, and the draft keeps the text.
A conflict does not block close after recovery. A failed recovery leaves the window open.

A local-file save checks the original file identity and contents. An outside replacement
leaves the buffer intact and reports a conflict. A no-op save preserves the inode and
bytes, including a UTF-8 BOM and mixed line endings. See the
[native editor publication boundary](../editor-writer.md#receipts-and-recovery) for
library save receipts and reconciliation.

A clean published draft accepts an external revision as a complete snapshot, including
its image resolver, only if the previous presentation and generation still match. This
also clears a prior save conflict when the draft is clean. A dirty draft merges within
the page's edit count, source and message limits. Overlap or a limit breach retains the
local draft, identifies the external revision and pauses saving. Save retries the merge;
Save As keeps the draft separately.

The separate, bounded `reading-state.json` holds positions, recents, store folders and
page settings. Each process applies only its changed entries under an exclusive lock and
atomically replaces the file. Failed writes stay pending for retry. Unreadable or unsupported
files remain untouched; corrupt files are kept alongside the replacement. `state.scroll`
reports position; `document.position` restores it. Close saves the latest reported position
without a browser round trip. This state never changes a stored document.

## Content safety

The page loads from `reader-app://app/`. The scheme serves only regular files under the
bundled `Contents/Resources/web/` root, with explicit MIME types and no traversal or
symlinks. Its response header is:

```text
default-src 'none'; script-src reader-app:; style-src reader-app:; img-src reader-asset: data:; font-src reader-app:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; require-trusted-types-for 'script'; trusted-types cmark
```

Scripts are external classic scripts, without inline scripts or `eval`. Document HTML
comes from cmark with raw HTML neutralised. Where WebKit supports Trusted Types, the
`cmark` policy admits that output. Document scripts, inline event handlers and
`javascript:` links do not execute. After the initial application page, the navigation
delegate refuses navigation. Web links require an explicit native command and
confirmation before browser hand-off.

The `reader-asset:` handler serves only admitted tokens. See
[References and limits](../README.md#references-and-limits) for local image checks,
allowed media types and remote image refusal. Retained images must match the recorded
SHA-256 and byte count. Missing or changed assets do not fall back to another project
file. The store reader refuses symlinks below its canonical root.

## Build and checks

The Swift package targets macOS 26 and requires Swift 6.2. The Command Line Tools
suffice. swift-cmark is the only external Swift package; the page has no package
dependencies.

```sh
node extensions/markdown/native/build.mts
node extensions/markdown/native/build.mts test
```

The first command builds and ad-hoc signs `Markdown Reader.app` at the configured app
path. `build.json` records protocol capabilities, the bundled source digest and, in a
Git checkout, `source` with the commit and whether inputs are modified or untracked.
The installer uses `build-cache` and `install.lock` beside the app. A concurrent install
exits 75 without replacing the app. Swift tests use the package's `.build`. See
[Keeping the reader app current](../README.md#keeping-the-reader-app-current) for the app
path override and automatic updates. A running reader keeps the executable that it
started with. A page that it creates after an install loads the new files and shows the
sentence of a version refusal.

Check modes use the bundled page, a private pasteboard and in-memory reading state.
A missing bundled page is a failure, not a substitute interface.

```text
MarkdownReader --verify [--out report.json] [--only <check name>]
MarkdownReader --source-check [--out report.json] [--images <directory>]
MarkdownReader --export-image --out page.png [--width 900] [--max-height 6000] [--appearance light|dark]
               [--dark-theme frappe|macchiato|mocha] [--text-size n] [--review previous|n]
               [--click <selector>] [--answer <answer.md>] <file.md | open request>
MarkdownReader --ask-check --store <store directory> --text <question> [--seconds 90] [--out report.json]
               --live <configuration> <document ID>
```

- `--verify --only <name>` runs one check after the page load, to repeat a diagnosis.
- `--verify` checks content isolation, Find, code copy, locks, edits and recovery on the
  production page offscreen. It emits a JSON report.
- `--source-check` drives Read and Source with real key and mouse events in an offscreen
  panel: no click edit in Read, position across switches, typing with mixed line endings,
  no destination write without Save, Save, an agent edit beside a held passage, an outside
  revision conflict, close and recovery, highlight alignment on a 2 MiB source, captured
  copies, local file Save, Copy path and the page's work per typed key at about 20 KB, 200 KB and 2 MiB. It reads destination bytes from disk and writes
  only to a private pasteboard. `--images <directory>` saves a PNG at each step. Saving a
  stored document needs the bundled writer, so run it from an installed bundle.
- `--export-image` captures a PNG of the page. `--text-size` is a step index. `--review`
  shows a stored revision comparison. `--click` opens a control by CSS selector before
  capture, such as `#b-view` or `#b-title`. `--answer` shows a Markdown file as the Ask
  card's answer without submitting to a conversation.
- `--ask-check` replaces `--pane` in a live pane launch and adds `--text`. It consumes
  the same one-use configuration, opens the document in that conversation's live
  workspace, sends the question and reports the card's result until it settles or the
  deadline passes. The timeout accepts more than zero and at most 600 seconds.

Offscreen checks do not activate the app or use the person's typing. They do not
establish keyboard shortcut delivery in a live pane, input-method composition, VoiceOver,
first click, focus return or visible typing latency.

## Pane mode

See the [terminal pane convention](../../../docs/conventions/terminal-pane.md) for launch
placement, [NativePane](../../../native-pane/README.md) for window placement, stacking
and focus, and [Reader in a terminal pane](../README.md#reader-in-a-terminal-pane) for
keys, revision following and exit status. Top-level Escape returns focus to the terminal.

```text
MarkdownReader --pane <open request path>
MarkdownReader --pane --store <store root> [--revision <n> --digest <sha256:...>] <document ID>
```

A pinned request displays its exact revision and digest. With direct arguments, supply
both pin fields or neither. The reader verifies a pin before it changes the terminal.
For a live connection, add `--live <absolute configuration path>` as offered by the host.

## Licences

[swift-cmark 0.9.0's notice](Licenses/swift-cmark-COPYING) ships in
`Contents/Resources/Licenses/`.
