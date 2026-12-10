# Markdown Reader (native Mac app)

The reader opens only inside a Rex terminal pane: `--pane`, `--editor` and `--project`
launches. A launch without arguments, as from Finder, shows one alert that says the reader
opens inside Rex and quits; the app registers no document types. It uses the system WebKit with a non-persistent data store and accepts the first click
in an inactive window. The page owns the interface and edit history, not durable state.
See the [Markdown extension](../README.md) for document types, tools and settings, and
[Pane appearance](../../../docs/conventions/pane-appearance.md) for shared appearance.

## Bridge and exact source

The page calls one reply-capable script handler, `reader`. Native calls `reader.receive`
in the page content world. JSON envelopes use `{v: 7, type, id?, ...}`. Unknown types and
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
`canForward` state.

The reader has one page zoom for the whole process. View > Bigger Text (Command-=),
Smaller Text (Command--) and Default Text Size (Command-0) step it through fixed levels
from 50% to 300%, and the zoom row in the page's **Aa** popover (minus, the level as a
percentage that returns to 100% when clicked, plus) steps the same zoom. Every reader
page in the process (documents in Read and Source, the editor, and the project page)
shows the same level as WebKit's page zoom, so everything scales together and the
width rules see a narrower page and reflow it. A page opened later takes the current
level. The level is kept in the app's defaults across launches; check modes use a scratch
suite that they empty at start. Image Actual Size and Zoom to Fit are a separate image
zoom.

Native sends the zoom state with the page settings, in the first `settings` and in each
`applySettings`: `zoom: {level, canIn, canOut}`, with `level` as a fraction (1 is 100%).
The page asks for a step with the command `zoom` and `args: {step}`, where `step` is 1,
-1 or 0 (back to 100%); native steps the process zoom and replies `{status: "ok"}`.
Settings carry no text size.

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

The private one-use live configuration uses `version: 1` and `live: 5`. Native consumes
it and confirms startup with the host before it opens the pane. A pane joins the
connected inventory only after it confirms its first rendered view. The workspace and
active tab's live document UUID identify the active handle (`<workspace>:<document>`).
Each pane hosts one `PaneContainer` that keeps both `web/index.html` (document tabs and the
empty state) and `web/project.html` (code and comparison tabs) alive and mirrors `pane`,
`explorer`, `standing`, and presentation settings (`explorerWidth`, `explorerOpen`) across
both pages.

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
`follows` to `/prompt`, with `code: true` for a question or batch about code in a folder, which
takes Pi's guidance for code (act on the files with the agent's own tools) instead of the
guidance to edit the document buffer. The body includes the question and its context, not standing
guidance. A follow-up uses the single-comment shape, with a new request ID in the same
thread. Its `follows` points to the first confirmed request that supplied its context.
Before confirmation, a follow-up repeats the passage without `follows`; it cannot refer
to an undelivered batch. The original text, quote, range, authored revision and batch
overall text and revision bind the request ID. A retry reuses the first body and link
even if the displayed revision changed.

The project page sends a batch of comments on code instead: `requestId` equals `threadId`,
`documentKey` is the project's `reviewKey`, and each annotation carries `text` and `code`
(see [Comments on code](#comments-on-code)); there is no `presentation` or `generation`.

An unconfirmed send returns `accepted: false`, `uncertain: true` and `retryable`. The
page offers Retry only when `retryable` is true. `promptState` identifies the request and
thread and carries the route's answer text. Unrelated chat activity does not enter the
card. A late send receipt does not hide an answer. An agent edit names a thread only
when one thread for that document is admitted or active.

### Review comment state

A pending batch recovery file stores no request token, submitted review or reply. A
pending batch on a stored document or a local file stays bound to the reference the page
was issued, so a save that the page finishes after a navigation reaches that document.
Clearing the batch retains its version marker, not its text. Delivered comments live
separately in `Reviews/`, keyed by stable conversation and document across panes and
revisions. A local file uses its canonical reference; a scratchpad or private copy uses
its draft branch. The sheet stores the comment, quote, authored revision and private
passage anchor, never an unconfirmed send, draft follow-up or reply transcript. The
conversation retains the full reply. Files and locks are private, writes are atomic,
and status changes notify other panes with that sheet. The limit is 4 MiB and 16,384
items per sheet. A full or unreadable sheet does not evict items or undo delivery.
A sheet of a project also keeps the first reply of each sent batch of comments on code, so
that a later project page shows it (see below).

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

The installed app carries no check code: the check sources compile only under
`READER_CHECKS`, which debug builds (`swift build`, `swift test`) define. To run the check
modes against an app bundle, install a check build to its own path with
`PI_MARKDOWN_APP=<check app path> node build.mts --checks`, and name that path in
`PI_MARKDOWN_CHECK_APP` for the extension's launch tests. The installed app refuses every
check mode except `--export-image` with exit status 2.

```text
MarkdownReader --verify [--out report.json] [--only <check name>] [--images <directory>]
MarkdownReader --source-check [--out report.json] [--images <directory>]
MarkdownReader --project-check [--out report.json] [--images <directory>]
MarkdownReader --project-check --launch-file <cases.json> [--out report.json]
MarkdownReader --library-check [--out report.json] [--images <directory>]
MarkdownReader --export-image --out page.png [--width 900] [--max-height 6000] [--appearance light|dark]
               [--dark-theme frappe|macchiato|mocha] [--review previous|n]
               [--click <selector>] [--answer <answer.md>] <file.md | open request>
MarkdownReader --ask-check --store <store directory> --text <question> [--seconds 90] [--out report.json]
               --live <configuration> <document ID>
```

- `--verify --only <name>` runs one check after the page load, to repeat a diagnosis.
- `--verify [--only <name>]` checks content isolation, Find, code copy, locks, edits,
  recovery, tab lifecycle (`⌘W`, `⌃Tab`, `⇧⌘]`, `⌘1`, click, middle-click, All tabs menu,
  preview replacement and promotion, empty state), live navigation and writing-lock refusal,
  cross-page Explorer mirroring, and overflow across Explorer sections and 30 tabs on the
  production pages offscreen. It emits a JSON report.
- `--source-check` drives Read and Source with real key and mouse events in an offscreen
  panel: no click edit in Read, position across switches, typing with mixed line endings,
  no destination write without Save, Save, an agent edit beside a held passage, an outside
  revision conflict, close and recovery, highlight alignment on a 2 MiB source, captured
  copies, local file Save, Copy path and the page's work per typed key at about 20 KB, 200 KB and 2 MiB. It reads destination bytes from disk and writes
  only to a private pasteboard. `--images <directory>` saves a PNG at each step. Saving a
  stored document needs the bundled writer, so run it from an installed bundle.
- `--project-check` builds its own git repositories in a private temporary folder, with
  `git init` and commits of its own, and drives Explorer > Files, Explorer > Changes, code
  and comparison tabs, and Markdown file tabs offscreen: every bridge request, Files
  (including tracked, untracked, dimmed gitignored entries, and lazy ignored folders) and
  Changes with real events, a Markdown file opened in a tab, switched, and closed, launch
  contract cases (`--pane --root --file`, `--pane --root --explorer library`, `--editor --root`,
  `--project --root`), a commit chosen in the comparison picker, the changed-file tree
  (folders, a chain of single folders, sums, the filter, the next file through a closed folder,
  Refresh and names that wrap), unchanged lines in a diff (Show 10 lines below and above with
  real clicks, the count, a short run, the file's start and end, Show all and Collapse with the
  line that keeps its place, hunk steps, Refresh, another file and back, Find in a hidden line,
  the same steps with wrapped lines, a diff shorter than the view, two quick clicks during the
  first read, a copy across a gap row, Show all on a file at the 20,000-line limit, Select All
  and copy of all its lines and the cost of scrolling it in Changes and Files, and two Refreshes
  around a change of the file), a file with CRLF line ends, the changed-file list of a
  50,000-file checkout and the panel's time to show 5,000 of them; the report records the
  seconds and milliseconds under `measurements`. `--images <directory>` saves PNGs
  at 820 and 420 px, light and Frappé.
- Each of `--verify`, `--source-check` and `--project-check` ends with one `overflow-grid`
  check. At every state the mode visits (each capture and named step; for `--verify`, each
  check's pages as the check leaves them), it sets the window's content width to 300, 360,
  420, 560, 820 and 1175 px and the page zoom to 0.75, 1, 1.5, 2, 2.5 and 3, wherever width ÷ level
  is at least 280 px, and measures each combination, level by level. A state equal to one
  it already probed (the same page in another width or appearance) is probed once, and a
  state with a menu open is left out. It fails when the page or a surface
  scroller scrolls sideways (code views, wide tables and the file and diff views excepted),
  when a visible element reaches past the right edge or is cut by a clipping ancestor
  (text that elides by design passes while a tree or changed-file row keeps its file name),
  when the place line hides any part of the file name, or when bar controls overlap or
  leave the bar. The place line never elides the file name: the folders give way first,
  and a name too long for the line breaks across lines, wholly on screen and unclipped.
  The `place-line-keeps-the-file-name` check of `--source-check` and `--project-check`
  holds the same rule at every capture and step.
  Below 280 px of effective width the page may scroll sideways as a whole. Each failure
  records the mode, state, width, level, selector and measure. With `--images`, the grid
  writes `zoom-<surface>-<width>-<level>.png`: the worst failing combination of each
  surface, or 420 px at 2× and 820 px at 1.5× for a surface without failures, and every
  failure in `overflow-grid-<mode>.json`.
- `--source-check` (Read and Source) and `--project-check` (Files and Changes) also run
  `page-zoom-keys-and-row`: real Command-=, Command-- and Command-0 key events through the
  View menu's zoom items change the web view's page zoom; the page's zoom row steps the
  same level and shows it as a percentage in step with the keys and disables a step at
  either end; a new zoom on the same defaults reads the kept level; and no bundled style
  file holds a `--zoom` multiplier.
- `--source-check` also opens a document with long code lines, wide tables, long links, a
  long word and a long file name in Read and Source for the grid, and runs
  `source-layer-lines-up-with-the-field-at-every-zoom`: at 800 and 420 px and each grid
  level, the Source layer draws each of several markers on the line where the field puts
  it, within 2 px, and both are the same height. `zoom-keeps-the-reading-position`
  scrolls a heading to the top of Read, zooms to 300% and back, and requires the heading
  at the top of the view at 300% and within one line of its place after the return.
  `--project-check` adds an untracked file with a long name and probes its place line in
  Changes and Files.
- `--library-check` builds a scratch store and repository in a private temporary folder and
  drives Explorer > Library in a pane container with real key and mouse events: Inbox, Kept,
  Drafts, Repository (`.pi/markdown/`, newest first, refusing Command-K and Command-Delete),
  and Trash scopes, Keep with Command-K, bulk Keep, Move to Trash with Command-Delete and Undo,
  Restore in Trash, text search, Escape clearing the filter, single-click preview in the
  preview tab, Enter promoting to an ordinary tab, and the document bar's Keep toggle
  updating Library counts and moving rows. For each standing change it reads the document's
  `standing.json` and `document.json` from disk before and after: `document.json` stays byte
  for byte the same and `standing.json` holds exactly the new standing. `--images <directory>`
  saves PNGs at 820 and 420 px, light and dark. Changing standing needs the bundled store
  writer, so run it from an installed bundle.
- `--project-check --launch-file` checks the launch contract end to end for `--pane`,
  `--editor`, and `--project` launches. The file is
  `{"cases": [{"name", "argv", "expect": {"view", "path"?, "compareKind"?, "placeState"?, "explorerSection"?, "root"?}}]}`,
  where `argv` is the whole argument list after the binary path, as a caller builds it, and
  `view` is one of `files`, `changes`, `read`, or `empty`. Each case goes through the parser
  that startup uses and opens offscreen in a pane container as startup does, without a
  conversation; the report records what the page shows for each case. A missing or invalid file
  is a usage error with exit status 2. `node --test extensions/markdown/project-launch.test.mts`
  builds project cases with the extension's own command and show code; with
  `PI_MARKDOWN_CHECK_APP` naming a built app, it runs them through that app's `--launch-file`
  check.
- `--export-image` captures a PNG of the page at 100% zoom. `--review`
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

## Pane mode, tabs and Explorer

See the [terminal pane convention](../../../docs/conventions/terminal-pane.md) for launch
placement, [NativePane](../../../native-pane/README.md) for window placement, stacking
and focus, and [Reader in a terminal pane](../README.md#reader-in-a-terminal-pane) for
keys, revision following and exit status. Top-level Escape returns focus to the terminal.

```text
MarkdownReader --pane --root <absolute directory> [--store <store directory>] [--explorer files|library] [--origin <JSON>]
               [<document ID> [--revision <n> --digest <sha256:...>] | --file <absolute path> | <open request.json>]
MarkdownReader --editor --surface pane --store <absolute directory> --root <absolute directory>
               --intent scratchpad|file|edit|copy [--origin <JSON>] [absolute input path]
```

Every pane requires `--root <absolute directory>` for its Explorer. `--pane` accepts at most
one subject: a stored document (with optional `--revision` and `--digest` pin), `--file` for
an existing regular Markdown file (which opens in Read and follows the file on disk), an open
request JSON file, or no subject (opening with no tabs and the Explorer open on Files or, with
`--explorer library`, Library). A pinned request displays its exact revision and digest. With
direct arguments, supply both pin fields or neither. The reader verifies a pin before it
changes the terminal. For a live connection, add `--live <absolute configuration path>` as
offered by the host.

`build.json` records `pane: 2`, `editorOpen: 2`, `projectOpen: 1` and `paneProtocol: 5` (there
is no separate `--library` mode or `library` manifest field).

**Tabs.** Both pages share the top tab row (`header.tabs`, role `tablist`) with an Explorer
toggle (`#b-explorer`), tab buttons, an All tabs menu (`#b-all-tabs`) and a new scratchpad
button (`#b-new-tab`). Each pane holds at most one preview tab (title in italic): a single
click or arrow-key selection in Files or Library replaces the preview tab in place (Drafts
rows select without previewing). Enter, double-click on the row or tab, typing an edit, a
standing change from the document bar, a comment or question, or an agent navigation promotes
it to an ordinary tab. Closing the last tab keeps the pane open and shows the empty state (`No
open tabs` with the Explorer visible). Window and tab keys:

- `⌘W`: Close Tab (leaving the empty state when none remain); `⌘Q`: Close Reader
- `⌃Tab` / `⇧⌘]`: Show Next Tab; `⇧⌃Tab` / `⇧⌘[`: Show Previous Tab; `⌘1`–`⌘8`: Select Tab
- `⌘N`: New Scratchpad tab; `⌘O`: Open… palette (ordinary tab)
- `⌃⌘S`: Show or hide Explorer; `⇧⌘L`: Explorer > Library; `⇧⌘D`: Explorer > Library (Drafts)
- `⌘K`: Keep or unkeep the active stored tab, or selected Library rows when Library has focus
- `⌘⌫`: Move to Trash or Restore selected Library rows (Library list focus only)
- `⌘[` / `⌘]`: Document History Back and Forward (no Back path to project or Library)

## Library in Explorer

The Library lives in Explorer > Library (`web/index.html` and `web/project.html` share
`web/app/explorer/library.ts` over `LibraryService`; there is no separate `library.html` page
or `--library` mode). It shows five scopes with counts: **Inbox**, **Kept**, **Drafts**
(retained recovery drafts only; open drafts are tabs), **Repository** (`<main worktree
root>/.pi/markdown/**/*.md`, newest first by modification time, read-only with no standing:
⌘K and ⌘⌫ refuse with `"Repository documents are files. Move or delete them in the folder."`),
and **Trash**.

- A stored document's standing is `standing.json` beside its `document.json`; no file is
  the Inbox. The reader reads it and never writes it: Keep, Move to Trash and Restore go
  through the bundled store writer, and the reader reads each standing back from disk
  before it replies. A file that is too large, unreadable or not one of the two current
  shapes reads as the Inbox.
- The Explorer queries rows (`query` `library`), searches source text (`librarySearch`, newest
  first, at most 64 MiB of stored source per search, bounded to 500 rows for Drafts and
  Repository), and mirrors selection, filter, sort and scope across both pages through
  `ExplorerState`. Each stored row names its kind, title, the last folder of the newest
  revision's working directory, its revision, update time, the time this reader last opened
  it, and its standing.
- A document page's `meta.standing` names the standing of a stored document and is null
  for drafts and local files. When the standing changes, from a Keep toggle, Explorer > Library
  or another process, the reader sends `standing` to both pages and Explorer > Library refreshes
  its counts and rows.
- The Open palette (`⌘O`) lists Inbox and Kept by the time last read, and Drafts, from the
  same query; it never lists Trash.

## Project and unified Explorer

A pane shares one Explorer (`aside.explorer#explorer`) across both pages with sections **Files**,
**Changes**, **Library**, and (on document tabs) **Contents** (`#outline`), collapsing into a
drawer below 680 px of page width (`@media (width < 680px)`). The project page (`web/project.html`)
shows code tabs from Files and comparison tabs from Changes:

```text
MarkdownReader --project --surface pane --store <store directory> [--origin <JSON>]
               --root <directory> [--view files|changes] [--path <relative path>] [--line <n>]
               [--compare uncommitted|staged|unstaged|commit:<rev>|range:<base>..<head>|branch:<base>...<head>]
               [--live <configuration>]
```

Without `--live` the pane has no conversation. With it, the pane connects and reports tabs in
`view.tabs` and the Explorer root in `view.root`; agent `show` opens or activates tabs in the
one agent pane (`newPane` does not exist). File > Open Folder… (Shift-Command-O) re-roots the
pane's Explorer; the title menu offers the ten most recent roots, kept in `Projects/recent.json`
in the reader's state directory.

**The Explorer trees.** Files and Changes show their panels as folder trees: folders before
files, each by name, an indent per level and a twisty on each folder. A name never elides:
one too long for its line wraps onto more lines at any character, and its row grows, while
the other cells of the row stay on its first line. Where the counts and the Reviewed mark
would leave a name less than 8 characters, they move to a line under the name, at the right.
Up and Down move, Right opens a folder or enters it, Left closes it or goes to its parent,
Enter opens, and typing fills the filter above the tree. The filter takes path fragments in
any order and shows its matches with their folders open; clearing it restores the folders as
they were. In Files, folders start closed and every entry under the root is listed: tracked ones, untracked
ones marked `new`, and gitignored ones dimmed. An ignored folder that git reports whole is
listed with its entries when it holds at most `ProjectLimits.eagerIgnoredEntries` of them and
the listing's shared budget for such folders allows it; a larger one lists its direct entries
when it first opens (`projectTree` with `path`), each subfolder again on opening.
When a listing passes its entry bound, tracked and new entries stay and ignored ones fill the
rest. Opening a Markdown file in Files opens a `.file` document tab that follows the file on disk. In Changes, the tree holds the changed files: folders start open,
and a chain of folders with one child folder is one row (`a/b/c`). A file row has its status
(A, M, D, R or T), its whole name, the added and removed counts in columns as wide as the
widest text of the rows shown, and the Reviewed mark (Space toggles it); a renamed file sits
under its new folder and a deleted file where it was. A closed folder shows the sums of its
files' counts and how many of them are reviewed (`2/5`). A large comparison counts the lines
of its first files only: a file without counts shows `…`, and a sum that leaves such files
out ends in `…`. Each row's hover help gives its root-relative path, a rename's old path,
and the files a sum leaves out. Folders closed in a comparison stay closed for the session,
across Refresh and a return to the comparison, even when they hold the shown file; a file
that a refresh adds opens the folders above it. Option-Command-Down and Up move to the next
and previous file in the tree's order, among the filter's matches, and open the folders
above it; the row of the shown file stays selected and in view. Drag the Explorer edge (`#grip`) to
change the width between 200 and 460 px, and double-click the edge to restore the default 280 px. A change of width
keeps the row at the top of the tree in place.

**Unchanged lines in a diff.** A diff shows each change with three unchanged lines around it.
A longer run of unchanged lines is one gap row that says how many lines it hides. Its
controls, from the left: Show 10 lines below (extends the change above downward), Show 10
lines above (extends the change below upward), and the count, which shows the whole run. At
the file's start the row offers only Show 10 lines above, and at its end only Show 10 lines
below; a run of ten lines or fewer is one control, "Show 6 unchanged lines". After a click
the gap row stays under the pointer and the lines on the far side of the gap keep their
place. Revealed lines are ordinary lines with both numbers and syntax colour. The diff head
has one control for the whole file: Show all lines, then Collapse to changes (Option-Command-A
for both). The head stays at the top of the diff as the file scrolls, so the control is
always in reach; a reveal, Find, a hunk step or an opened comment brings its line below it. Show all keeps the first line in view where it was; Collapse returns to the
default context and keeps the first changed line in view where it was, or with none in view
the gap row that hides the first line in view. Option-Down and Up
step one hunk at a time whatever is shown. The lines revealed in a file stay for the session
for each comparison, across Refresh and a return to the file, while both sides of the file
are unchanged; a changed file returns to the default context. Find searches every line of
the file, hidden ones too, and reveals the line of the match it steps to. The first reveal
or search in a file reads its whole difference once (`projectDiff` with `context: "full"`);
long files draw their lines as they near the view and let go of them far from it, so a
scroll costs the same at any length. Two quick clicks count twice, also while the file is
still being read. A copy takes its text from the file's lines, not from the drawn rows: it holds
every selected line, also those far from the view, and none of a gap row's words. Select All
(Command-A) selects every line of the shown diff or file. Revealed lines take comments and questions as
any line does; one on an unchanged line belongs to its new side. A gap row that hides lines
with comments or questions shows their mark and how many; the mark, the batch list and the
tray open them, and their lines show with the card under them.

**Read-only by construction.** The page never writes under the root, and the reader never
runs the folder's content. Git runs as `/usr/bin/git` with a fixed argument list, never
through a shell, and every call starts with `--no-pager --literal-pathspecs -c
core.fsmonitor=false -c core.untrackedCache=false -C <root>`, in an environment of
`GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat GIT_NO_LAZY_FETCH=1 LC_ALL=C`,
`PATH=/usr/bin:/bin` and the person's `HOME`. The calls are `rev-parse` (`--show-toplevel`, `--path-format=absolute --git-common-dir`, `--verify
--end-of-options <name>^{commit}`, `--verify --quiet HEAD`), `merge-base`, `log -n <=50
--no-show-signature`, `diff-files`, `diff-index [--cached]` and `diff-tree` (each `-z
--name-status --no-renames`), `ls-files -z -o --exclude-standard`, `ls-files -z -s`,
`ls-files -z -o -i --exclude-standard --directory`, `ls-tree -r -z --full-tree` and
`cat-file --batch`. `ls-files -o` lists untracked files that are not ignored, for Uncommitted
and for the Files tree, which marks them new; `ls-files -o -i --directory` lists ignored files
and ignored folders, which the Files tree lists as ignored. The entries of an ignored folder
come from a walk of the folder that never follows a link and never leaves the root. A typed revision must match
`[A-Za-z0-9._/@^~{}-]{1,200}` and not start with `-`; it is resolved once to a full id, and
every later call takes only full ids. The listings use git's stat data: for a racily clean
entry git may read the file and run a clean filter that the person's own configuration
names, the same exposure as any `git status`; the folder's content alone cannot name a
command. Blob bytes come from `cat-file --batch` without filters, working-tree bytes from
disk, and differences are computed in process. Without git or outside a repository, Files
walks the folder (skipping `.git`) and Changes says why it is not available.

**No network.** `GIT_NO_LAZY_FETCH=1` keeps git from fetching objects that a partial clone
lacks from its promisor remote. Git 2.45.0 and later honour it, as do the May 2024
security releases 2.39.4, 2.40.2, 2.41.1, 2.42.2, 2.43.4 and 2.44.1. An older git ignores
it and may try to fetch; the 5 s deadline then ends the call. An object that is not held
locally (`cat-file` reports it missing) shows as "Not available locally": the file and
difference replies carry the state `unavailable` and an empty digest for that side.

A Markdown file of the project opens in a `.file` document tab in the same pane and follows
the file on disk.

An exact rename is a removed path and an added path with equal blob ids; for a working-tree
addition the reader computes the blob id of the bytes on disk. Sides that differ only in
CR/LF show "Only line endings differ". The change token that the page compares on focus is a
digest of each listed path, its status, its blob ids and, for a working-tree side, its size
and modification time. Reviewed marks are kept per comparison and path with both digests in
`Projects/<sha256 of root>/reviewed.json` in the state directory, written atomically, at most
5,000.

### Comments on code

The project page reviews code as the document page reviews a document: Ask sends one question
now and shows the answer on its card, with follow-ups in the same thread; comments go into a
pending batch with an overall comment, and Send delivers the batch as one message; sent
comments keep their open or closed state. One review sheet serves a conversation and a project
root: the `project` envelope carries `reviewKey` (`project:` and the canonical root), which the
page passes as `documentKey` to `reviewComments`, `reviewDraft`, `setReviewDraft`,
`setReviewComment` and `prompt`. Without a conversation `reviewComments` and `reviewDraft`
answer `available: false`, and `prompt` refuses: "No Pi conversation is connected. Open this
folder from Pi to send comments." The page also asks native to render an answer as Markdown
(`query {kind: "markdown"}`) and to open a web link in it after he confirms (`command openLink`).

Each comment or question on lines has a code anchor (`CodeAnchor` in
`MarkdownCore/CodeAnchor.swift`):

```text
code: { subject: "file" | "compare", compare?, path, oldPath?, side: "old" | "new" | "file" | "both",
        digest: "sha256:<hex>", lines: [start, end], oldLines?, oldDigest?, part?: [start, end],
        quote, before, after }
```

`compare` is present exactly for a comparison, as the page resolved it (full ids for commit,
range and branch). `side` is `file` exactly for the Files view, which reads the working tree.
`oldPath` names the earlier path of a renamed file on its old side or both sides. `digest` is
the digest of that side's whole content, as the file and difference replies give it. Lines are
1-based and inclusive, at most 500 at once. `quote` is their text joined by line feeds; with
`part` (UTF-16 offsets into that text) it is only the selected part. Side `both` is a selection
across removed and added rows of a difference: `lines` and `digest` belong to the new side,
`oldLines` and `oldDigest` to the old side, and `quote` is the selected rows, each after its
sign (`-`, `+` or a space). `before` and `after` are up to two lines each of the side (the new
side for `both`), at most 8 KiB each, the farther line dropped first. A question about a whole
file or its changes names `about: {subject, compare?, path, oldPath?}` instead. A pending
draft item is `{text, code}`; a set-aside one is `{text, index, comment: {text, code}}`. A
sheet row has `code` or `about` instead of the document anchor fields, and its `quote` is the
anchor's quote unless that is empty.

`prompt` from the project page has no `presentation` or `generation`. A batch has
`annotations: [{text, code}]` and an optional `overall`. A question has `text` and, when it
starts its thread (`requestId` equal to `threadId`), `code` or `about`; a follow-up has a new
`requestId` and `text` only.

Before a new batch or question goes out, native reads each anchor's sides again as Files and
Changes read them, and for `both` the signed rows of its own difference. When a digest changed
or the lines no longer read as the page quoted them, it refuses fresh: "Comment <n> is on lines
that changed. Review it before sending." for a batch, "The lines changed. Review them before
asking." for a question. The message quotes the reader's own reading, with a selection that is
part of the lines between marks:

````text
Comment on code in <root>: src/core/controller.ts line 10, new side of Uncommitted. ⟦ ⟧ mark the selected text:
```ts
  step7(value: number): number { return ⟦value * 7⟧; }
```

Comment:
<question>
````

A follow-up reads "Keep its code as context." and its text, and refers to the delivered
question by `follows`, as on documents. A batch reads:

````text
The person sent <n> comments on code in <root> together. ... Reply to each comment by its number.

Comment 1, src/core/store.ts lines 4–6, new side of Uncommitted:
```ts
<quoted lines>
```
<comment>
````

A comparison reads as `Uncommitted`, `Staged`, `Unstaged`, `commit <id> against its parent`,
`<base>..<head>` or `<base>...<head> from the merge base`, with 7-character ids; a file reads
as `as it is now`; `both` reads `<path> old lines a–b and new lines c–d of <comparison>`; a
question about a file reads `<path>, as it is now` or `the changes to <path> in <comparison>`.
The fence names the file's language key (`diff` for `both`), otherwise `text`, and is longer
than any backtick run in the quote. A batch has 1 to 50 comments, and its texts, quotes and
overall comment together are at most 128 KiB; a question's message is at most 32 KiB ("Shorten
the question. A single question is limited to 32 KiB."); a quote is at most 8 KiB ("Choose fewer
lines. A quote is limited to 8 KiB.").

Prompt states of a batch or question reach the project page as `promptState` with
`documentKey` set to the `reviewKey`, and `reviewChanged` makes it read the sheet again. Native
keeps the latest answer of each sent thread in the sheet. After it sends `project`, it sends
one `promptState` of state `answered` with that answer as `detail` for each thread. The
`markdown_live` `comments` operation on a pane that shows a project lists this sheet; a row on
code adds `code: {path, side, lines?, oldLines?, comparison}` with the comparison in the
message's words. On the project page, Ask about Selection (Command-D) asks about the selected
lines and Ask about Document (Option-Command-M) asks about the shown file or its changes.

Bounds (`ProjectLimits` in `MarkdownCore/ProjectGit.swift`):

- 5 s per git call; then the call is terminated and the page shows "git did not answer in
  time".
- 64 MiB of output per listing.
- 50,000 tree entries; the reply says when the tree is cut.
- 2 MiB per shown or compared file; a larger file is "Too large to show here".
- A NUL byte in the first 8 KiB, or bytes that are not UTF-8, make a file binary.
- 20,000 lines per side of a difference.
- 8,000 lines per changed run aligned line by line; a larger run lists its old lines as
  removed and its new lines as added.
- 5,000 changed files per comparison, the first in the tree's order (in each folder, folders
  before files, each by name). The added and removed counts cover the first files of
  the list, as far as `ProjectLimits.countedFiles` and `countedBytes` allow.
- Paths are relative, stay inside the root through every folder, and links are listed with
  their target text and never followed.

## Licences

[swift-cmark 0.9.0's notice](Licenses/swift-cmark-COPYING) ships in
`Contents/Resources/Licenses/`.
