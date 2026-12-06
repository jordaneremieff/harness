/** The bounded artifact and its revision token on both tool entrypoints. */
import type { readStash } from "./store.ts";
import { CHECKPOINT_NOTICE, checkpointMetadata, collectionId, type StashCollection } from "./collection.ts";
import { parseFrontmatter } from "./format.ts";
import { boundedOutput, sanitizeTerminalText } from "./text.ts";

const ACTIVE_EDIT_NOTE =
	"This handover is active: pass allowActive: true to stash_edit when the edit serves this effort.";

export function readStashResult(
	result: Extract<Awaited<ReturnType<typeof readStash>>, { ok: true }>,
	collection: StashCollection = "handovers",
) {
	const meta = parseFrontmatter(result.content).meta;
	const provenance = collection === "checkpoints" ? checkpointMetadata(meta) : undefined;
	const active = collection === "handovers" && meta.state === "active";
	const checkpointHeader = collection === "checkpoints" ? `[Checkpoint ${collectionId(result.id, collection)}]\n` : "";
	const label = checkpointHeader
		? `${checkpointHeader}${CHECKPOINT_NOTICE}\nSource: ${provenance?.source ?? "unknown"}\nWorkspace: ${provenance?.workspace ?? "unknown"}\nThe artifact's stored state is not a checkpoint lifecycle.\n\n`
		: "";
	const sanitized = sanitizeTerminalText(result.content);
	// Preserve the bounded prefix and the byte and line counts reported in details.
	const bounded = boundedOutput(
		`${label}${sanitized.text}\n\n[Artifact digest: ${result.digest}]${active ? `\n${ACTIVE_EDIT_NOTE}` : ""}`,
		`Digest: ${result.digest}.${active ? " State: active." : ""} Full artifact: ${result.path}`,
	);
	let text = bounded.text;
	if (checkpointHeader) text = checkpointHeader + text.slice(checkpointHeader.length + CHECKPOINT_NOTICE.length + 1);
	if (active && !bounded.truncated) text = `${text.slice(0, -ACTIVE_EDIT_NOTE.length)}State: active.`;
	return {
		content: [{ type: "text" as const, text }],
		details: {
			id: collectionId(result.id, collection),
			collection,
			provisional: collection === "checkpoints",
			...provenance,
			coverage: { complete: !bounded.truncated },
			path: result.path,
			digest: result.digest,
			truncated: bounded.truncated,
			controlsEscaped: sanitized.changed,
			totalBytes: bounded.totalBytes,
			totalLines: bounded.totalLines,
		},
	};
}
