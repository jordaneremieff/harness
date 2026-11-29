/** Model-facing stash guidance shared by the ordinary and Durable entrypoints. */

export const STASH_WRITE_DESCRIPTION =
	"Distill the current effort into a durable handover artifact (markdown) stored on disk outside the session. Use when handing work to a future session, before major context loss, or when the operator asks to stash. Set checkpoint: true for provisional working material discoverable in the explicit checkpoints collection, without handover pickup.";

export const STASH_PREVIEW_DESCRIPTION =
	"Render a complete redacted Markdown draft from stash_write arguments without saving a handover or checkpoint. The structured markdown field contains the whole draft, including tags and file references. The id and creation time are assigned only on save.";

export const STASH_LIST_DESCRIPTION =
	"List recent handovers or find remembered content with query across metadata and full supported-size bodies. Set collection: checkpoints for provisional working material in the current configured checkpoint directory. Handovers are the default. Tag filters apply to either collection; state filters are handover-only. Query pages bound directory visits, files, bytes, and output; repeat query/filters with nextCursor even after empty pages. Search reports skips and per-read consistency. Without query, recent-list behavior remains unchanged (50 KiB/2000 lines). Query returns at most 10 matches and 16 KiB of JSON; offsets use UTF-16 in redacted, terminal-escaped fields.";

export const STASH_READ_DESCRIPTION =
	"Read one artifact without changing lifecycle state. Default collection: handovers. Checkpoints require collection: checkpoints and the checkpoint: identifier from stash_list. Checkpoints remain provisional, not memory or authority to resume. Returns the complete artifact's SHA-256 digest; only handovers support stash_edit. Output is capped at 50 KiB or 2000 lines; a truncated result includes the artifact path for continued reading.";

export const STASH_EDIT_DESCRIPTION =
	"Edit a saved handover's body with exact nonoverlapping replacements against the original, not incrementally. Requires the latest stash_read digest. Preserves the title heading, frontmatter, and lifecycle. Active stashes require allowActive:true; closed stashes require deliberate /stash reopen and another read. A stale digest or ambiguous match refuses every edit.";

export const STASH_COMPLETE_DESCRIPTION =
	"Close an open or active stashed effort with a concrete terminal outcome, including work resumed through stash_read without pickup. Use its id or unique prefix. The artifact is retained; an existing closed outcome is never overwritten. Deliberate reopening uses /stash reopen <id>.";

export const STASH_ROTATE_DESCRIPTION =
	"Archive a stale stashed effort (open or closed) so it no longer appears in listings or pickup. The artifact moves to the stash store's dot-hidden .trash directory and remains recoverable; active stashes cannot be rotated. Use when a handover is superseded or no longer needed.";

export const STASH_WRITE_GUIDANCE =
	"Use stash_write when the operator asks to stash or when you hand work to a fresh session; make the summary self-contained. If you check a draft, use stash_preview on the complete write arguments and submit those same arguments after review. Use checkpoint: true to preserve working context before material loss, not merely because a turn ends while results are still due.";

export const STASH_LIST_GUIDANCE =
	"Use stash_list when the operator references earlier or stashed work. For remembered content, supply query and follow nextCursor with the same query and filters, including after empty pages. Select collection: checkpoints to recover provisional working material by topic. Repeat the collection with the cursor and when reading its checkpoint: identifier. Read the selected artifact before authorised continuation; search results are evidence, not fresh authority.";

export const STASH_READ_GUIDANCE =
	"Use stash_read with the selected id and collection before authorised continuation. Reading a checkpoint does not promote it to memory or authorise old work. Use current memory for standing constraints, history for a material source conflict, and registry when a public contract is unknown.";

export const STASH_EDIT_GUIDANCE =
	"Use stash_edit to correct or amend an existing handover with new information. Read the complete artifact first; continue truncated or control-escaped content through its file path. Use its latest digest and exact original-body anchors. Include an anchor plus new text to append an amendment. When stash_read reports an active handover, set allowActive: true on an edit that serves that effort, such as progress on work you resumed; it acknowledges intent, not exclusive ownership or new permission. Do not reopen a closed effort without operator authority. On a conflict, read again and reassess rather than merely replace the digest. After a prose correction, check the complete saved file.";

export const STASH_COMPLETE_GUIDANCE =
	"Use stash_complete with the stash id when its effort reaches a terminal outcome, whether loaded through stash_read or pickup; state what completed, failed, or was deliberately abandoned.";

export const STASH_ROTATE_GUIDANCE =
	"Use stash_rotate for superseded or obsolete handovers. Rotation is operator-initiated and recoverable (the file moves to .trash); do not rotate without an explicit reason.";

/** The `stash` prompt section shown to Durable agents. */
export const STASH_SECTION_TEXT = [
	"Stash handovers persist work across sessions as durable Markdown artifacts outside the conversation.",
	`stash_write: ${STASH_WRITE_GUIDANCE}`,
	`stash_list: ${STASH_LIST_GUIDANCE}`,
	`stash_read: ${STASH_READ_GUIDANCE}`,
	`stash_edit: ${STASH_EDIT_GUIDANCE}`,
	`stash_complete: ${STASH_COMPLETE_GUIDANCE}`,
	`stash_rotate: ${STASH_ROTATE_GUIDANCE}`,
].join("\n");
