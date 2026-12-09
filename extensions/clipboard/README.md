# Clipboard

Agent tools for the macOS clipboard and a dedicated `/clipboard` history view.

| Tool | Operation |
|---|---|
| `clipboard_copy` | Write text and add it to clipboard history by default. Set `archive: false` for a clipboard-only write. |
| `clipboard_paste` | Read the current clipboard when needed. |
| `clipboard_list` | List recent copies or search archived text and labels. |
| `clipboard_get` | Inspect one archived copy by stable id. |
| `clipboard_restore` | Restore a copy by stable id without adding a history record. |

`archive: false` skips this extension's archive only. It does not hide content from the system clipboard, clipboard managers, or the agent session. A successful clipboard write followed by an archive failure reports success and a warning, without an archive id. A failed clipboard write does not add history. The macOS commands take no shell and respect cancellation and a 30-second timeout.

## Read and recover text

`clipboard_list` reads recent copies newest first. Pass `query` to match a nonblank, case-sensitive literal in the full text or stored label, not just the preview. An optional local `date` restricts the scan. Order follows the daily filename and then physical record order, not the stored timestamp.

A match gives the stable `id`, actual file `date`, and the matching field, excerpt and Unicode character offset. Pass the id and date to `clipboard_get` or `clipboard_restore`. To start a read at a content match, also pass its offset to `clipboard_get`. A newer valid record with the same id masks an older record in the search scope, even if only the older record matches. Search results are observations, not immutable handles.

`clipboard_paste` and `clipboard_get` return bounded pages. For later pages pass `nextOffset` as `offset` with the returned `sourceId`, plus the id and date for archived reads. `clipboard_paste` requires `sourceId` at all nonzero offsets. If the source changes, restart at offset zero without `sourceId`. The digest identifies raw content, not an instant or a saved snapshot. Text exposed in results escapes terminal and bidi controls.

Search scans on demand; it has no persistent index. Each call limits directory visits, file visits, records, bytes and output. If directory discovery exceeds its bound, pass an exact date. To continue, repeat the exact query and date with `nextCursor`, even on an empty page. `coverage` names a scan bound or skipped records; neither skips nor a partial page establish absence. Append, replacement, deletion or metadata changes can invalidate a cursor. Restart without it if refused. The check is not an atomic filesystem snapshot.

## Configuration and storage

The `clipboard` section of `<agentDir>/harness.json` selects the archive directory. A present environment override takes precedence over the document. An invalid selected value uses the default and reports a diagnostic. Relative paths resolve against the agent directory of the host. Paths do not expand `~` or variables. See the [settings convention](../../docs/conventions/extension-config.md) for inspection.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_CLIPBOARD_DIR` | path | &lt;agentDir&gt;/clipboard | next use | none | Private clipboard archive directory. |
<!-- harness:settings:end -->

Each local day has one append-only `YYYY-MM-DD.jsonl` file. The extension enforces private directory and file modes (`0700` and `0600`), rejects a symlinked store, and does not follow archive symlinks. It refuses nonregular archive files and leaves malformed or oversized records unread. Each record has a stored id; readers do not invent ids or rewrite unrecognised records. Appends use one bounded write and a separator so recovery continues after a torn record. Reads are cancellable.

History has no automatic expiry or entry-level deletion. Remove a closed day's file only upon an explicit request. Do not remove a file while a session might append to it.

## History view

`/clipboard` opens under the transcript in ordinary Pi. Non-interactive modes report whether history exists and refer callers to `clipboard_list`. The view starts in **Recent**, where the search field filters recent labels, ids and previews. In **Archive**, type a phrase and press Enter in the field to search all archived text. **Continue** follows a partial scan.

Use `/` to focus search, Tab to change focus, PageUp and PageDown to scroll a preview, and Right to open it in a narrow window. Enter in the list restores; `r` refreshes; `x` opens More (`ctrl+n` from the search field). The footer also accepts clicks.

Selection reads a bounded preview but does not restore. Restore requires a successful exact preview and remains unavailable if the selection is stale. It then rereads the full record, so a truncated preview never truncates the restored content. Refresh retries a failed preview. Leaving cancels reads; reopening the ordinary view restores the browsing position within the session.

### Agent view

The Agent app shows an agent's clipboard history in a **Clipboard** tab of the agent's drawer, under the [agent views convention](../../docs/conventions/agent-views.md). The view lists recent entries, searches the archive when you press Enter in its field, and shows the selected entry's exact record with **Restore to the clipboard**. Its requests go through the native `clipboard` command on the agent's running host as `recent`, `search`, `preview` or `restore` (`view-protocol.ts`). A command call without structured data returns a bounded recent listing. A failed read is not an empty history. Neither the view nor its command starts model work.

## Pi integration

Ordinary and Durable Pi use the same tool parameters, operations and archive. The native contribution marks copy and restore unsafe to replay because they overwrite the current clipboard; the read tools are safe to repeat. The archive is outside the Durable conversation store. Native codemode receives bounded text, including the JSON text from archive searches; failed calls reject.

Tool cards hide bodies in collapsed results and hide the copy argument body even on expansion. Expanded results show retained evidence, exact continuations and diagnostics. A copy receipt can include a bounded preview.

```bash
node --test --test-concurrency=2 extensions/clipboard/*.test.mts
```
