# Google

Access one Google account through the pinned Google Workspace CLI (`gws`, version
`0.22.5`). The CLI owns sign-in, encrypted credentials and Google API requests.
Use [approval rules](#approval-rules) to gate writes; the extension does not prompt.

## Tools

Tools are deferred in ordinary Pi and Durable. Discover them with `tool_search` or
call them from another tool. Durable uses unsafe replay for every tool, so recovery
never repeats an interrupted call. For per-tool arguments, see the schemas in the
[registered tool definitions](index.ts).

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

No tool accepts arbitrary `gws` commands or permanently deletes a Gmail message or
Drive file. The extension does not restore deleted drafts, tasks or cancelled events.

## Results

Each result is a one-line JSON envelope (`schemaVersion`, `status`, `data`, `error`,
`warnings`) of at most 64 KiB. An oversized result becomes a retryable
`RESULT_TOO_LARGE` error, not a clipped envelope. Lists and bodies use cursors or
offsets and mark truncation. A message body page keeps exact decoded text without a
truncation marker; continue with `nextOffset` without losing or repeating characters.
Google content appears in `externalData` and is marked as untrusted. Terminal controls
are neutralised; the notice does not detect or prevent prompt injection.

Cards follow the [emission grammar](../../docs/conventions/emissions.md). Expansion
shows exact continuation calls. Cards omit private mutation payloads, distinguish
not-ready status from failed checks, and show uncertain Gmail send outcomes as unknown.

### Local files

Downloads, exports and attachment downloads take an explicit absolute destination
with an existing parent. They do not overwrite, follow a final symlink, or use a name
from Google. Drive checks the destination before fetching; downloads require a
reported size of at most 25 MiB. Drive downloads and exports check actual staged bytes
against the same cap before writing. Export is only for native Workspace files; use
`drive_file_download` for an Office file in Drive.

Uploads and attachments read explicit absolute input paths once. For `drive_file_upload`,
`mimeType` describes the source bytes. Without it, the tool infers the type from a known
extension or uses `application/octet-stream`. Supply `convertToMimeType` for a native
Workspace import and give the source `mimeType` if the extension does not identify it.

## Documents and presentations

`docs_get` and `slides_get` page the current Markdown rendering in `externalData.content`:
`text`, `truncated`, `nextOffset`, `totalCodePoints` and `sourceId`. Continue with
`offset: nextOffset` and the returned `sourceId`; nonzero offsets require this ID before
any fetch. Offsets count code points. A changed rendering returns `DOCUMENT_CHANGED`;
restart at zero. `sourceId` identifies the rendering, not the whole file.

- `docs_get` renders one `tabId` (default first) and lists nested tabs in
  `externalData.tabs`. Reuse the returned `tabId` on continuation; a different tab
  invalidates `sourceId`. The rendering includes headings, lists, tables, links,
  supported chip display text and referenced footnotes. Images and equations are
  markers; pending suggestions are excluded.
- `slides_get` renders slides in order with `## Slide <number> (<objectId>)`,
  text, tables, media markers and speaker notes. At offset zero, `externalData.slides`
  supplies slide and note offsets. Use the first page's `sourceId` to jump to one.

Google supplies `revisionId` when the account can edit the document or presentation.
Use it or Drive's `modifiedTime` to compare with an earlier read; `sourceId` checks
only continuity. `docs_append` and `docs_replace_text` require `expectedRevisionId`
from the base read. The write applies only to that revision and returns the new one.
A refusal reports `DOCUMENT_CHANGED` for a stale revision or `API_ERROR` otherwise.
Append joins the last paragraph of the selected tab unless the text begins with a
newline. Replace applies to all matches in the document or selected tab and reports
`occurrencesChanged`. Both write plain text, not Markdown.

## Scopes and capabilities

Tools do not start sign-in or request scopes. Before a remote operation, the extension
checks `gws auth status` for the expected account and required scopes. An account
mismatch refuses the operation; missing scopes return `SCOPE_REQUIRED`. The extension
reuses a valid auth observation for up to 60 seconds only while the executable, selected
environment, expected account and credential file identity and metadata match. A file
match alone is not authentication.

| Capability | Accepted scopes (`https://www.googleapis.com/auth/` prefix) |
|---|---|
| Gmail read, including draft reads | `gmail.readonly` or `gmail.modify` |
| Gmail send and forward | `gmail.send`, `gmail.compose` or `gmail.modify`; forward also requires Gmail read. |
| Gmail draft writes, including draft send | `gmail.compose` or `gmail.modify` |
| Gmail labels and trash | `gmail.modify` |
| Drive downloads and exports | `drive.readonly`, `drive.file` or `drive` |
| Drive metadata and permission lists | Same as downloads, or `drive.metadata.readonly`. |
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

Gmail draft or label grants also permit sends. `drive.file` reaches only files the
app created or the user opened with it. Use policy for actions a scope does not separate.

## Duplicate-send protection

`gmail_send`, `gmail_draft_send` and `gmail_forward` require `operationId`. The private
account ledger records intent before `gws` runs and records `accepted`, `rejected` or
`unknown`. It survives local sign-out and sign-in. `accepted` means Gmail accepted the
message, not that a recipient received it.

- Reuse the same `operationId` to read its record without another send. Different
  arguments with that ID return `OPERATION_CONFLICT`.
- While an identical send is unknown, a new ID with the same recipients, subject,
  body, reply context and attachment bytes does not send.
- `gmail_operation_status` reads the record. With `reconcile: true` it searches Sent
  for the generated `Message-ID`; only one exact match confirms acceptance. It never sends.

`gmail_forward` starts a new thread with the caller's text, forwarding headers and
the original plain-text body.
It includes named attachments except inline images by default. Use `attachmentPartIds`
to select parts or `[]` for none. Without valid UTF-8 `text/plain`, it attaches the
original as `original-message.eml` (`message/rfc822`), preserving HTML, inline images
and files but omitting `Bcc`. In that case it refuses `attachmentPartIds`; an oversized
original returns `SIZE_LIMIT`.

## Approval rules

Resolve protection when a task first needs Google write access. The setup command
requests write scopes but does not check Policy, and a write tool without an effective
gate runs within the granted scopes. Do not request write consent or make a write call
without evidence of a gate on the actual tool path.

1. Resolve the account, the minimum service set and the exact physical write tools the
   task needs. Inspect the intended session's effective mode with `policy_control`
   (`mode`) or `/policy mode` in ordinary Pi. A saved setting is not proof of `enforce`.
2. Inspect the effective rule and its revision. If it needs an authorised change,
   prepare the full proposal for that task. Validate it with `policy_rules` (`check`),
   show the complete proposal for approval, and use the returned proposal and revision
   with `policy_approve` (`exact`). Read back the rule and mode. A preview or a saved
   rule does not prove that the actual call reaches the gate.
3. In the intended host and route, exercise a valid controlled call with fake credentials
   and a fake backend. Observe an exact-action denial before dispatch and inspect the
   action for the complete target and arguments. Do not use a live write as a gate probe.
   In Durable, check the named wrapper for the physical tool: newly selected names need
   a Policy reload, and an absent wrapper does not gate a write. A preview, an ordinary
   host result, or a test on a different tool does not establish that Durable boundary.
4. If the effective mode, target and gate evidence apply to the intended call, use the
   existing setup route for the authorised Google consent. Inspect and obtain approval
   of each real action through [Policy](../policy/README.md#approve-one-exact-action)
   before its unchanged retry. If the intended host or route cannot establish the gate,
   keep the task read-only. The extension cannot attest the gate or revoke a grant.

The following `policy_propose` input is a reference for the complete set of remote write
names in the [Tools table](#tools), not blanket access or approval. Limit a task-specific
proposal to the tools it needs. Add names separately to gate local downloads or other reads.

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
        "gmail_draft_create", "gmail_draft_update", "gmail_draft_delete", "gmail_send",
        "gmail_draft_send", "gmail_forward", "gmail_labels_modify", "gmail_trash", "gmail_untrash",
        "drive_file_upload", "drive_file_rename", "drive_file_move", "drive_file_trash",
        "drive_file_untrash", "drive_share", "drive_unshare",
        "sheets_create", "sheets_sheet_add", "sheets_values_update", "sheets_values_append",
        "calendar_event_create", "calendar_event_update", "calendar_event_cancel",
        "calendar_share", "calendar_unshare", "docs_append", "docs_replace_text",
        "tasks_create", "tasks_update", "tasks_complete", "tasks_delete"
      ]
    },
    "when": { "op": "exists", "path": ["input"] },
    "action": { "kind": "require-approval" },
    "onUnavailable": "deny"
  }
}
```

A shell call to `gws` bypasses the tools, their approval rules, their file lock and
send ledger. This optional rule checks two literals in model-issued shell commands.
It is not a sandbox: it also matches unrelated commands containing those literals.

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

When an authorised task first needs Google access, select the account and pass the
minimum `--services` list with `--access read`. Prepare that exact command instead
of using the all-services default. Supply `--client` only if there is no imported
client or an authorised replacement is needed. In Google Cloud, the client must be
a Desktop app OAuth client, with the appropriate consent screen, test user where
required, and only the service APIs needed. Supply client JSON as a regular
non-symlink file of at most 64 KiB. Keep its contents out of chat and tool inputs.
The account owner grants the selected access on Google's consent page.

If testing-mode refresh credentials expire, use the same setup route with the same
account, complete service set and access level. Setup does not remember the service
selection or access level, so recover them from the authorised setup or active task;
if the prior selection is not known, resolve only the scope needed now. The imported
client can be reused. A new account, wider scope, or write re-consent without applicable
gate evidence is not an automatic renewal.

Run `/google <verb>` in ordinary Pi or `node extensions/google/cli.ts <verb>`:

| Verb | Effect |
|---|---|
| `setup [--client <file>] [--account <email>] [--services gmail,drive,sheets,calendar,docs,slides,tasks] [--access read\|write]` | Install the managed release if needed, import a supplied client, sign out locally, sign in through the browser, and record the account. Defaults to all listed services and `read`. Rerun with the complete service and access set to change it. |
| `update` | Repair or install the managed pinned release, and report the latest upstream version when available. Refuses a custom executable. |
| `status` | Report readiness, backend, account, granted scopes and capabilities. |
| `logout` | Remove local credentials and the recorded account. To revoke the upstream grant, remove app access in your Google Account; setup does not revoke a broader grant either. |

Setup requests one scope per service and access level, except Calendar read uses
list, event and sharing scopes, and Slides always uses read. If `--account` does not
match the account chosen in the browser, setup refuses and tries to sign out locally;
a failed sign-out is reported. Ordinary Pi shows status and sign-in outside the chat;
Escape closes the view without cancelling setup. The shell prints JSON status and
streams setup output.

The managed macOS archive is selected for the running architecture and checked
against the pinned SHA-256 in [`release.ts`](release.ts). If the default managed
copy is absent or reports the wrong release, the next authorised Google tool use
with a configured account and encrypted credentials repairs it before API access.
Status and local-only operations never install it. Release requests time out after
one minute; the archive and metadata caps are 64 MiB and 256 KiB. Automatic repair
never replaces a configured executable. A custom executable must report the same
pinned version.

## Configuration

Use the `google` section in [`<agentDir>/harness.json`](../../docs/conventions/extension-config.md).
Each `PI_GOOGLE_*` value overrides its field. An operation keeps its selected settings
and child environment for its entire run.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| executable | `PI_GOOGLE_EXECUTABLE` | path | &lt;agentDir&gt;/google/bin/&lt;pinned version&gt;/gws | next use | absolute input | Absolute path to the gws executable. The default is the copy that /google setup installs. |
| configDir | `PI_GOOGLE_CONFIG_DIR` | path | &lt;agentDir&gt;/google/gws | next use | none | Dedicated gws configuration directory for the personal Google account. |
| expectedAccount | `PI_GOOGLE_EXPECTED_ACCOUNT` | string | unset | next use | minLength 3; maxLength 320 | Google account address that every operation must use. When unset, the account that /google setup signed in applies. |
<!-- harness:settings:end -->

`gws` uses the dedicated config directory, Keychain, a private working directory with
an empty `.env`, and no Application Default Credentials fallback. The extension
refuses plaintext `credentials.json`. A file lock per configuration directory
serialises tool operations across Pi sessions. Local file transfers stage data inside
the private working directory and clean it up after the operation.
