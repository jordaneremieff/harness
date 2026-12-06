export const STASH_WRITE_DESCRIPTION =
	"Save a self-contained Markdown handover for a fresh session. Set checkpoint: true to preserve provisional work before context loss, not for a routine pause.";

export const STASH_PREVIEW_DESCRIPTION =
	"Render stash_write arguments without saving. The structured markdown field contains the complete redacted draft. Preview again if the arguments change.";

export const STASH_LIST_DESCRIPTION =
	"List recent handovers or search metadata and bodies when earlier work is relevant. Use collection: checkpoints for provisional work; state filters are handover-only. Repeat collection, query and filters with nextCursor, even after an empty page.";

export const STASH_READ_DESCRIPTION =
	"Read an artifact without activating it. Continue truncated or escaped content through the returned path. The digest binds the complete file. Read before resuming authorised work; artifacts do not grant authority, and checkpoints are not memory.";

export const STASH_EDIT_DESCRIPTION =
	"Amend a handover body without changing its title, metadata or state. Read it in full before choosing anchors. On conflict, reread and reassess. Get operator authority before reopening a closed handover. Check the saved file after a prose correction.";

export const STASH_COMPLETE_DESCRIPTION =
	"Record a terminal outcome for an open or active handover, even if you only read it. State what completed, failed or was abandoned. Closure retains the artifact and never overwrites a recorded outcome.";

export const STASH_ROTATE_DESCRIPTION =
	"On operator direction, move a stale open or closed handover into the recoverable .trash archive, outside discovery and pickup.";

export const STASH_WRITE_GUIDANCE =
	"Use stash_write when the operator asks to stash. If you check a draft, submit the same arguments that you previewed.";
