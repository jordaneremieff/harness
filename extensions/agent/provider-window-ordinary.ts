import type { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	PROVIDER_BLOCK_SECTION,
	providerBlockSectionForWindow,
	shownProviderBlockText,
	type ProviderBlockNotes,
} from "./provider-block-notes.ts";

type Session = Pick<SessionManager, "getLeafId" | "getEntry">;

/** A compaction carries the old system snapshot until the first request of the new window. */
function derive(session: Session, notes: ProviderBlockNotes, now: number): string | undefined {
	let ran = false;
	for (let id = session.getLeafId(); id !== null; ) {
		const entry = session.getEntry(id);
		if (entry === undefined) break;
		id = entry.parentId;
		if (entry.type === "compaction")
			return providerBlockSectionForWindow(notes, entry.systemMessage?.sections, ran, now);
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "system" && Object.hasOwn(message.sections ?? {}, PROVIDER_BLOCK_SECTION))
			return shownProviderBlockText(message.sections);
		ran ||= message.role === "system" || message.role === "assistant";
	}
	return providerBlockSectionForWindow(notes, undefined, ran, now);
}

export class OrdinaryProviderBlockWindow {
	private current?: { text: string | undefined };

	invalidate(): void {
		this.current = undefined;
	}

	read(session: Session, notes: ProviderBlockNotes, now: number): string | undefined {
		this.current ??= { text: derive(session, notes, now) };
		return this.current.text;
	}
}
