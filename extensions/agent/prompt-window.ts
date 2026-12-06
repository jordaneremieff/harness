import type { Context } from "@earendil-works/chord/context";
import type { CommitObservation, ConversationId, Cursor, Harness, PromptInput } from "@earendil-works/pi-durable";

/** Pi writes a fresh pi.system baseline after each context head, even when compaction kept an older system message. */
export class NativePromptWindow {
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

	async established({ conversationId }: Pick<PromptInput, "conversationId">, context: Context): Promise<boolean> {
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
		const known = this.baselines.get(conversationId);
		if (known !== undefined) return known;
		// A reopened host, a fork and an evicted conversation use the same fork-aware history as Pi.
		const established = await harness.commit(async (tx) => {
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
		return this.baselines.get(conversationId) ?? this.remember(conversationId, established);
	}
}
