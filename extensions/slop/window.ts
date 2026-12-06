import type { Context } from "@earendil-works/chord/context";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { CommitObservation, ConversationId, Cursor, Harness, PromptInput } from "@earendil-works/pi-durable";

type Session = Pick<SessionManager, "getLeafId" | "getEntry">;
type Catalog = () => string | undefined;

/** Ordinary prompt options take the body; Pi stores the section with these tags. */
function body(shown: string | null | undefined): string | undefined {
	return shown?.slice("<slop>\n".length, -"\n</slop>".length);
}

/** The snapshot at a boundary applies only after the window's first request. */
function baseline(shown: string | null | undefined, ran: boolean, catalog: Catalog): string | undefined {
	return ran ? body(shown) : catalog();
}

/** On reopen, a compaction's system snapshot belongs to the old window until the new one runs. */
function ordinarySection(session: Session, catalog: Catalog): string | undefined {
	let ran = false;
	for (let id = session.getLeafId(); id !== null; ) {
		const entry = session.getEntry(id);
		if (entry === undefined) break;
		id = entry.parentId;
		if (entry.type === "compaction") return baseline(entry.systemMessage?.sections?.slop, ran, catalog);
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "system" && Object.hasOwn(message.sections ?? {}, "slop")) return body(message.sections?.slop);
		ran ||= message.role === "system" || message.role === "assistant";
	}
	return baseline(undefined, ran, catalog);
}

export class SystemWindow {
	private current?: { text: string | undefined };

	invalidate(): void {
		this.current = undefined;
	}

	read(session: Session, catalog: Catalog): string | undefined {
		this.current ??= { text: ordinarySection(session, catalog) };
		return this.current.text;
	}
}

/** A retained system entry before the latest Durable head is not the new window's baseline. */
export class DurableSystemWindow {
	private readonly baselines = new Map<ConversationId, boolean>();
	private observation?: CommitObservation;
	private readonly harness: () => Harness;

	constructor(harness: () => Harness, onClose: (dispose: () => void) => void) {
		this.harness = harness;
		onClose(() => this.observation?.detach());
	}

	private remember(id: ConversationId, established: boolean): boolean {
		this.baselines.delete(id);
		this.baselines.set(id, established);
		if (this.baselines.size > 256) {
			const oldest = this.baselines.keys().next();
			if (!oldest.done) this.baselines.delete(oldest.value);
		}
		return established;
	}

	async read(input: PromptInput, catalog: Catalog, context: Context): Promise<string | undefined> {
		const { conversationId, shown } = input;
		const harness = this.harness();
		this.observation ??= harness.observeCommits({
			advance: ({ changes }) => {
				for (const change of changes) {
					if (change.type !== "entry") continue;
					const entry = change.value;
					if (entry.head !== undefined || entry.kind === "pi.system")
						this.remember(entry.conversationId, entry.head === undefined);
				}
			},
			end() {},
		});
		let established = this.baselines.get(conversationId);
		if (established === undefined) {
			// Forks and host restarts recover the baseline from the same visible range as Pi.
			const found = await harness.commit(async (tx) => {
				const head = await tx.latestHeadMarker(conversationId);
				const query = { conversationId, order: "ascending" as const, minEntryId: head?.id };
				let cursor: Cursor | undefined;
				do {
					const page = await tx.scanEntries(query, 8, cursor);
					if (page.items.some((entry) => entry.kind === "pi.system" && entry.id !== head?.id)) return true;
					cursor = page.next;
				} while (cursor);
				return false;
			}, context);
			established = this.baselines.get(conversationId) ?? this.remember(conversationId, found);
		}
		if (established) return shown.slop;
		const text = catalog();
		return text === undefined ? undefined : `<slop>\n${text}\n</slop>`;
	}
}
