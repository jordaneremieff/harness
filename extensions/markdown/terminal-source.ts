import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { DocumentRow } from "./panel-protocol.ts";
import { type Completeness, type ResponseSnapshot, responseText } from "./responses.ts";
import { MarkdownStore } from "./store.ts";

export interface TerminalSource {
	text: string;
	completeness: Completeness;
}

export function terminalResponse(response: ResponseSnapshot): TerminalSource {
	return { text: responseText(response), completeness: response.completeness };
}

/** Only a published revision in the client's local store is eligible. The listed digest pins the bytes. */
export async function terminalRevision(
	root: string,
	row: DocumentRow,
	signal: AbortSignal,
	storeId?: string,
): Promise<TerminalSource> {
	signal.throwIfAborted();
	if (row.kind !== "published" || !/^md-[a-f0-9]{20}$/u.test(row.id) || !isAbsolute(root))
		throw new Error("The selected published revision is not locally available.");
	const store = new MarkdownStore(root);
	const requireStore = async () => {
		const identity = await store.identity();
		signal.throwIfAborted();
		if (!identity) throw new Error("The document store is not available in this terminal. No transfer is available.");
		if (identity.storeId !== storeId) throw new Error("The local store identity differs from the host's store.");
	};
	if (storeId !== undefined) {
		await requireStore();
		const directory = await lstat(join(root, "documents", row.id)).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		signal.throwIfAborted();
		if (!directory?.isDirectory()) throw new Error("The selected published revision is not locally available.");
	}
	const value = await store.get(row.id, row.revision);
	signal.throwIfAborted();
	if (storeId !== undefined) await requireStore();
	if (value.document.kind !== "published" || value.revision.digest !== row.digest || value.revision.bytes !== row.bytes)
		throw new Error("The selected revision differs from the listed one. Refresh the list and select a revision again.");
	return { text: value.source, completeness: value.revision.completeness };
}
