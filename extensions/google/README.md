# google: Gmail, Drive, Sheets, Calendar, Docs, Slides and Tasks through gws

The extension gives agents bounded tools for one configured Google account. It
runs the Google Workspace CLI (`gws`, release 0.22.5) as a subprocess. `gws`
owns Google sign-in, encrypted token storage and Google API requests. The
extension owns the tool contracts, result limits, provenance marking of Google
content, local file handling, MIME composition and duplicate-send protection.

Approval of consequential acts belongs to policy rules, not to this extension.
Each act that changes Google state or reaches other people is a separate tool,
so a rule can target it by name. [Approval rules](#approval-rules) gives the
recommended rule.

## Tools

All tools are deferred: `tool_search` or codemode reaches them. Each tool's
description ends with the shared guidance that applies to it, so loading a tool
adds its declaration and changes no prompt section.

| Area | Read tools | Write tools |
|---|---|---|
| Status | `google_status` | |
| Gmail | `gmail_search`, `gmail_message_get`, `gmail_thread_get`, `gmail_attachment_download`, `gmail_labels_list`, `gmail_drafts_list`, `gmail_draft_get`, `gmail_operation_status` | `gmail_draft_create`, `gmail_draft_update`, `gmail_draft_delete`, `gmail_send`, `gmail_draft_send`, `gmail_forward`, `gmail_labels_modify`, `gmail_trash`, `gmail_untrash` |
| Drive | `drive_files_list`, `drive_file_get`, `drive_file_download`, `drive_file_export`, `drive_permissions_list` | `drive_file_upload`, `drive_file_rename`, `drive_file_move`, `drive_file_trash`, `drive_file_untrash`, `drive_share`, `drive_unshare` |
| Sheets | `sheets_get`, `sheets_values_get` | `sheets_create`, `sheets_sheet_add`, `sheets_values_update`, `sheets_values_append` |
| Calendar | `calendar_calendars_list`, `calendar_events_list`, `calendar_event_get`, `calendar_acl_list` | `calendar_event_create`, `calendar_event_update`, `calendar_event_cancel`, `calendar_share`, `calendar_unshare` |
| Docs | `docs_get` | `docs_append`, `docs_replace_text` |
| Slides | `slides_get` | |
| Tasks | `tasks_lists_list`, `tasks_list`, `tasks_get` | `tasks_create`, `tasks_update`, `tasks_complete`, `tasks_delete` |

No tool deletes a message, file, event or calendar permanently, and no tool
passes an arbitrary command to `gws`. `gmail_draft_delete` removes one draft
and `tasks_delete` removes one task; these tools cannot restore either.

Downloads, exports and attachments are written to an explicit absolute path
whose parent exists. The tools never overwrite an existing file, never follow a
symlink at the destination, and never take a file name from Google content.
Drive checks the destination before downloads and exports. A download also
requires Drive to report a size no greater than 25 MiB before it fetches the
file. Both methods check the staged bytes against the 25 MiB limit before
writing to the requested path.
Uploads and attachments read explicit absolute local paths once. For
`drive_file_upload`, `mimeType` describes the local file bytes. If omitted, the
tool uses the local filename extension for recognised formats and otherwise
sends `application/octet-stream`. To import as a Google Workspace file, pass
its native MIME type in `convertToMimeType`. If the local filename does not
identify a recognised format, also pass its source `mimeType`.

## Results

Every tool returns one JSON envelope (`schemaVersion`, `status`, `data`,
`error`, `warnings`) of at most 64 KiB. The envelope is one line of compact
JSON, so a consumer that bounds tool output by line count never receives a
cut envelope. A result that cannot fit the envelope is returned as one
outcome: a retryable `RESULT_TOO_LARGE` error, with text, details and error
status derived from it. Lists and bodies are paged with
cursors and offsets; truncation is explicit. A bounded message body is an
exact prefix of the decoded source: `text` carries no inline truncation
marker, and reading on from `nextOffset` loses and repeats nothing, including
for multibyte characters at the cut.

Content that comes from Google (email headers, snippets and bodies, file names,
cell values, event titles, descriptions and attendee names, label names,
document and slide text, task titles and notes) sits
inside an `externalData` object with a fixed notice that it is untrusted data.
Terminal control characters in that content are neutralised. The marking
records provenance; it does not detect or prevent prompt injection.

## Tool cards

Google tool cards show what was requested, what the result establishes, and up
to five visual lines of result text. Expand a page to see its exact continuation
call. A status check that reports access is not ready is distinct from a failed
check. A Gmail acceptance receipt confirms acceptance by Gmail, not delivery;
an unknown outcome identifies the operation to check instead of assuming a send.

The cards do not reproduce the model's compact JSON envelope. They omit private
mutation payloads and mark upstream diagnostics that could expose them. Safe
read diagnostics remain visible. The same presenters serve the main session,
agent dashboard, and attached transcript. See the
[emission grammar](../../docs/conventions/emissions.md).

## Documents and presentations

`docs_get` and `slides_get` return native document text inline. For an Office
presentation stored in Drive, use `drive_file_download` with the same ID.
`drive_file_export` exports native Google Workspace files only.
Each call fetches the current document or presentation and returns one slice of
its markdown rendering in `externalData.content`: `text`, `truncated`,
`nextOffset`, `totalCodePoints` and `sourceId`. Offsets count code points of
the rendering, and `sourceId` names that rendering. To read on, pass
`nextOffset` as `offset` and the page's `sourceId` as `sourceId`; an offset
above 0 without `sourceId` is refused before Google is called. If the rendering
changed since that page, an edit has shifted the offsets, so the read returns
`DOCUMENT_CHANGED` instead of text from two versions; read again from offset 0.
An edit that leaves the rendering unchanged, such as one in another tab, does
not interrupt the read. For `docs_get`, `sourceId` also names the tab: a
continuation that selects another tab, for example one that omits `tabId` after
a tab was inserted before the first one, is refused the same way. Pass the
page's `tabId` to keep reading the same tab.

- `docs_get` renders one tab: headings, lists, tables, links, the display text
  of person, date, dropdown and file chips, and the footnotes that the body
  refers to. An image or an equation appears as a marker without content. `tabId` selects a tab; the default is the first tab.
  `externalData.tabs` lists the tabs with their nesting level and parent.
  Pending suggestions are not part of the text.
- `slides_get` renders the slides in order. Each slide starts with a
  `## Slide <number> (<objectId>)` line, followed by its text, tables and media
  markers, then its speaker notes. The first page (`offset` 0) carries
  `externalData.slides`: the `objectId`, number and text offset of each slide
  and, for a slide with speaker notes, the offset of the notes. A slide's
  offset reads from that slide, with the first page's `sourceId`.

Both results carry Google's `revisionId` when the account can edit the file;
Google returns none for a file the account can only view. Google states that an
unchanged revision ID means unchanged content, and that an ID stays valid for
24 hours. Compare it, or the `modifiedTime` that `drive_file_get` returns for
any readable file, with an earlier read to decide whether a kept copy is
current. `sourceId` serves continuation only: it compares the rendering, not
the whole file.

`docs_append` and `docs_replace_text` require `expectedRevisionId`, the
`revisionId` of the read that the edit is based on. Google applies the edit
only while that revision is the latest one, so a repeated call cannot apply an
edit twice. A refused edit returns `DOCUMENT_CHANGED` when the latest revision
differs from the expected one, and Google's own `API_ERROR` otherwise. Each
write returns the new `revisionId`.

`docs_append` inserts plain text at the end of a tab body; the text joins the
last paragraph unless it starts with a newline. `docs_replace_text` replaces
every occurrence in the document, or in one tab, and reports
`occurrencesChanged`. Neither tool interprets markdown in the written text.

## Scopes and capabilities

The extension never starts a sign-in and never asks for more scope. Before a
tool calls Google, it reads the granted scopes from `gws auth status`. A tool
whose scopes are absent returns `SCOPE_REQUIRED` with the scopes that would
satisfy it. The observed identity is cached for up to 60 seconds against the
selected executable path, fixed child environment (including the configuration
directory, `HOME`, `USER` and `LOGNAME`), case-insensitive expected account, and
credential file path, device, inode, size, modification time and change time.
File metadata is change evidence, not account authentication: only a valid
`gws auth status` observation populates the cache. A changed context or expected
account requires another observation before the operation handler runs; a
mismatched account refuses the operation. An unchanged context reuses its valid
observation without another authentication subprocess. Profile-check reuse is
bound to that same context and the observed account and scopes.

| Capability | Accepted scopes (`https://www.googleapis.com/auth/` prefix) |
|---|---|
| Gmail read | `gmail.readonly` or `gmail.modify` |
| Gmail send | `gmail.send`, `gmail.compose` or `gmail.modify` |
| Gmail drafts | `gmail.compose` or `gmail.modify` |
| Gmail labels and trash | `gmail.modify` |
| Drive read | `drive.readonly`, `drive.file` or `drive` |
| Drive write and share | `drive.file` or `drive` |
| Sheets read | `spreadsheets.readonly`, `spreadsheets`, `drive.readonly`, `drive.file` or `drive` |
| Sheets write | `spreadsheets`, `drive.file` or `drive` |
| Calendar list | `calendar.calendarlist.readonly` or `calendar` |
| Calendar events read | `calendar.events.readonly`, `calendar.events` or `calendar` |
| Calendar events write | `calendar.events.owned`, `calendar.events` or `calendar` |
| Calendar sharing read | `calendar.acls.readonly`, `calendar.acls` or `calendar` |
| Calendar sharing write | `calendar.acls` or `calendar` |
| Docs read | `documents.readonly`, `documents`, `drive.readonly`, `drive.file` or `drive` |
| Docs write | `documents`, `drive.file` or `drive` |
| Slides read | `presentations.readonly`, `presentations`, `drive.readonly`, `drive.file` or `drive` |
| Tasks read | `tasks.readonly` or `tasks` |
| Tasks write | `tasks` |

`gmail.compose` and `gmail.modify` also permit sending; no Gmail scope grants
draft editing or label changes without send. `drive.file` reaches only files the
app created or the user opened with it. A Drive scope also satisfies the Sheets,
Docs and Slides tools, so a Drive grant needs no second scope for them. Use
policy rules to separate acts that a scope does not separate.

`gws` adds `openid`, `userinfo.email` and `userinfo.profile` to every sign-in.
Unverified apps in testing mode are limited in the number of scopes they may
request; request the services you need rather than every scope.

## Duplicate-send protection

`gmail_send`, `gmail_draft_send` and `gmail_forward` require a caller
`operationId`. The
extension records each send in a private ledger before it starts `gws`, then
records the outcome: `accepted` (Gmail returned a message), `rejected` (Gmail
refused the request) or `unknown` (timeout, cancellation, a lost process or an
unparseable response).

- An operation is dispatched at most once. Repeating an `operationId` returns
  its record; repeating it with different arguments returns
  `OPERATION_CONFLICT`.
- While an identical request is `unknown`, a new `operationId` with the same
  recipients, subject, body, reply context and attachment bytes does not send.
- `gmail_operation_status` with `reconcile: true` searches Sent for the
  generated `Message-ID`. One exact match marks the operation `accepted`; no
  match leaves it `unknown`. Reconciliation never sends.
- The ledger belongs to the account and survives sign-out, expired credentials
  and sign-in again.

`gmail_forward` sends a new plain-text message: the caller's text, then a
forwarded-message block with the original sender, date, subject and recipients,
then the original `text/plain` body. It carries the original named attachments
except inline images; `attachmentPartIds` selects other parts, and an empty list
carries none. A source message with no `text/plain` body, or with a body that
is not valid UTF-8, is forwarded with the complete original attached as
`original-message.eml` (`message/rfc822`). The attached copy keeps the HTML,
inline images and files of the original and omits its `Bcc` header;
`attachmentPartIds` is refused for such a message. An original over the
attachment size limit returns `SIZE_LIMIT`. The forward starts its own thread.
The tool needs a Gmail read scope together with a send scope.

`accepted` means Gmail accepted the message, not that a recipient received it.
The protection covers sends made through these tools only; a `gws` command run
another way bypasses it.

## Approval rules

The extension asks for no confirmation. Without a policy rule, a write tool
runs when an agent calls it, within the granted scopes. A rule gates only the
tools that it names, so put the rule in place before the first
`/google setup --access write`, and replace it when a release adds a write
tool.

The proposal below is input for the policy extension's `policy_propose` tool.
Its `require-approval` action holds each matching call until the operator
approves that exact call. It names every tool in the Write tools column of the
[Tools](#tools) table. An agent submits it, and the rule becomes active when
the operator approves the proposal. The policy README owns the rule model and
the approval controls.

```json
{
  "operation": "add",
  "id": "google.writes-require-approval",
  "purpose": "Change Google data or send mail only after the operator approves the exact call.",
  "authority": "exact",
  "reason": "Require exact operator approval before each Google write made through the google extension.",
  "note": "Inspect the complete target and payload, then ask the operator to approve this exact call.",
  "language": "facts/v1",
  "program": {
    "phase": "input",
    "selector": {
      "tools": [
        "gmail_draft_create",
        "gmail_draft_update",
        "gmail_draft_delete",
        "gmail_send",
        "gmail_draft_send",
        "gmail_forward",
        "gmail_labels_modify",
        "gmail_trash",
        "gmail_untrash",
        "drive_file_upload",
        "drive_file_rename",
        "drive_file_move",
        "drive_file_trash",
        "drive_file_untrash",
        "drive_share",
        "drive_unshare",
        "sheets_create",
        "sheets_sheet_add",
        "sheets_values_update",
        "sheets_values_append",
        "calendar_event_create",
        "calendar_event_update",
        "calendar_event_cancel",
        "calendar_share",
        "calendar_unshare",
        "docs_append",
        "docs_replace_text",
        "tasks_create",
        "tasks_update",
        "tasks_complete",
        "tasks_delete"
      ]
    },
    "when": { "op": "exists", "path": ["input"] },
    "action": { "kind": "require-approval" },
    "onUnavailable": "deny"
  }
}
```

- One rule for each tool, with the same program and one tool name, gates the
  same calls. Use that form when single gates need separate disablement or
  retirement.
- The rule leaves the read tools ungated. Downloads, exports and attachment
  downloads write local files only, and `gmail_operation_status` never sends.
  Add a tool name to gate it.
- A `gws` command run from a shell bypasses these tools, their rules and the
  send ledger. The next proposal holds shell commands that name `gws` or the
  managed install path. It matches command text, so it also holds an unrelated
  command that contains either string, such as a commit message that names
  the program.

```json
{
  "operation": "add",
  "id": "google.gws-shell",
  "purpose": "Run gws from a shell only after the operator approves the exact command.",
  "authority": "exact",
  "reason": "A gws command run from a shell bypasses the google tools, their approval rules and the send ledger.",
  "note": "Use the google extension's tools instead, or ask the operator to approve this exact gws command.",
  "language": "facts/v1",
  "program": {
    "phase": "input",
    "selector": { "tools": ["bash"] },
    "when": {
      "any": [
        { "op": "contains", "path": ["input", "command"], "value": "gws " },
        { "op": "contains", "path": ["input", "command"], "value": "google/bin/" }
      ]
    },
    "action": { "kind": "require-approval" },
    "onUnavailable": "skip"
  }
}
```

## Setup

The extension installs and signs in to `gws` itself. Run the `/google`
command in Pi, or the same verbs from a shell with
`node extensions/google/cli.ts <verb>`:

| Verb | Effect |
|---|---|
| `setup [--client <file>] [--account <email>] [--services gmail,drive,sheets,calendar,docs,slides,tasks] [--access read\|write]` | Installs the pinned `gws` release when the managed copy is in use, imports a Google Cloud Desktop app OAuth client JSON into the configuration directory, signs out locally, signs in with the scopes for the chosen services, and records the signed-in account. Services default to every listed service and access to `read`. |
| `update` | Installs the pinned `gws` release again if the managed copy is missing or reports another version, and names the newest upstream release. |
| `status` | Shows the backend, account, granted scopes and capabilities. |
| `logout` | Removes local `gws` credentials and the recorded account. The grant at Google stays until you remove the app's access in your Google Account. |

In the Pi terminal, `/google status` opens a scrollable local report. During
`/google setup`, the sign-in view shows the instructions and URL that `gws`
supplies. Escape closes the view without cancelling setup. These reports do
not enter the conversation. The shell command prints status as JSON and
streams setup output.

The managed copy lives at `<agentDir>/google/bin/<version>/gws`. Setup
downloads the macOS archive for the running architecture from the
`googleworkspace/cli` GitHub release and refuses it unless its SHA-256 matches
the digest pinned in `release.ts`. Each release request times out after one
minute. The archive limit is 64 MiB and the upstream release metadata limit is
256 KiB. Setup refuses an oversized archive; update omits the latest version
if it cannot read the metadata. A new `gws` version therefore arrives with a
change to `release.ts`, followed by `/google update`.

Before the first setup, create the OAuth client in a Google Cloud project:
an External consent screen with your account as a test user, a Desktop app
client, and the Gmail, Drive, Sheets, Calendar, Docs, Slides and Tasks APIs
enabled for the services you use. In testing mode Google expires refresh
tokens after seven days; run
setup again when that happens, or publish the consent screen to production.
The `--client` input must be a regular, non-symlink file no larger than 64 KiB.

Each service asks for one scope per access level; Calendar read asks for its
list, events and sharing read scopes. `--access write` asks for each service's
write scope; Slides has no write tool and keeps its read scope. Name fewer
services to keep a consent request small.

Setup signs in through Google's consent page in the browser. If you specify
`--account` and choose a different account, setup signs out locally and
reports the mismatch. If local sign-out fails, setup reports that failure.
To change services or access later, run setup again with the complete set you
want; it signs out locally first. `/google logout` and setup do not revoke an
earlier broader grant at Google.

The extension runs `gws` with a fixed environment: the configured directory,
the Keychain backend, a nonexistent `GOOGLE_APPLICATION_CREDENTIALS` path (so
`gws` never falls back to Application Default Credentials) and a private
working directory with an empty `.env`. Each operation that calls `gws` captures
its settings and child environment once, before asynchronous preparation. Version, account,
profile and operation calls use that same selected context even if settings or
the parent environment change during the operation. It refuses a plaintext
`credentials.json` in the configuration directory. One file lock per
configuration directory serialises tool operations across Pi sessions; `gws`
commands run outside the extension do not take it. Upload and download staging
files live below that private working directory: `gws` requires `--upload` and
`--output` paths to resolve within its current directory. The extension removes
those staging files after the operation, including a failed send-ledger write.

## Durable agents

The factory emits a `durable:contribution` named `google` with the same tools,
each declared `deferred` and `replay: "unsafe"`: an interrupted call is never
rerun by the host. Each tool declares `outputLimits` of the envelope's 64 KiB
byte cap, 2000 lines and head retention, so the host's output bound and the
envelope cap agree.

## Configuration

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| executable | `PI_GOOGLE_EXECUTABLE` | path | &lt;agentDir&gt;/google/bin/&lt;pinned version&gt;/gws | next use | absolute input | Absolute path to the gws executable. The default is the copy that /google setup installs. |
| configDir | `PI_GOOGLE_CONFIG_DIR` | path | &lt;agentDir&gt;/google/gws | next use | none | Dedicated gws configuration directory for the personal Google account. |
| expectedAccount | `PI_GOOGLE_EXPECTED_ACCOUNT` | string | unset | next use | minLength 3; maxLength 320 | Google account address that every operation must use. When unset, the account that /google setup signed in applies. |
<!-- harness:settings:end -->

## Files and checks

- `index.ts` registers the tools, publishes settings and emits the Durable
  contribution; `durable.ts` is the native form; `tools.ts` holds the shared
  tool shape and guidance.
- `setup.ts` installs `gws`, imports the OAuth client, signs in and records
  the account; `release.ts` pins the version and archive digests;
  `command.ts` implements the `/google` verbs for the command and `cli.ts`.
- `gws.ts` runs `gws` (environment, limits, exit-code mapping, version and
  account checks, the account lock).
- `gmail.ts`, `drive.ts`, `sheets.ts`, `calendar.ts`, `docs.ts`, `slides.ts`
  and `tasks.ts` define the tools.
- `documentation.test.mts` keeps the Tools table equal to the registered tools
  and the recommended approval rule equal to the Write tools column.
- `mime.ts` builds outgoing messages and reply headers; `send-ledger.ts` keeps
  send records; `files.ts` handles private directories and safe file writes;
  `result.ts` builds bounded results; `settings.ts` reads the `google` section.

```bash
node --test extensions/google/*.test.mts
node scripts/extension-load-check.mts extensions/google/index.ts
npm run typecheck && npm run lint && npm run check
```
