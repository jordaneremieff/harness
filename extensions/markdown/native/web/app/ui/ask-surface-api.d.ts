export {};

declare global {
	/** Threads, batches and deliveries per owner, independent of what the comments are anchored to. */
	interface ReaderAskStoreBase<V extends ReaderAskDeliveryVersion = ReaderAskDeliveryVersion> {
		readonly shown: ReaderAskDocument;
		/** Selects the owner of a key, made empty on first use. */
		show(key: string): ReaderAskDocument;
		/** The detached pending batch for the private recovery copy; undefined when it is empty. */
		snapshot(owner: ReaderAskDocument, parkedOnly?: boolean): ReaderReviewDraft | undefined;
		register(owner: ReaderAskDocument, thread: ReaderThread, message: ReaderAskMessage): void;
		delivery(requestId: string, threadId: string): ReaderAskDelivery | undefined;
		/** The prompt of a message, built once: a retry sends the identical packet. */
		packet(thread: ReaderThread, message: ReaderAskMessage, version: V): Record<string, unknown>;
		releasePacket(message: ReaderAskMessage): void;
		forget(message: ReaderAskMessage): void;
	}
	/** What a surface's anchors add to the store. */
	interface ReaderAskAnchors<V extends ReaderAskDeliveryVersion> {
		packet(thread: ReaderThread, message: ReaderAskMessage, version: V): Record<string, unknown>;
		/** The copy of a pending comment that the recovery copy keeps. */
		saved(owner: ReaderAskDocument, item: ReaderComment): ReaderComment;
	}
	/** The store as the Ask card uses it. */
	interface ReaderAskStore extends Omit<ReaderAskStoreBase, "show"> {
		/** Puts the anchors of a restored batch back in place, or leaves them unplaced. */
		restoreRanges(owner: ReaderAskDocument): void;
	}
	/** The sentences that name a surface's anchors and its subject. */
	interface ReaderAskWords {
		anchoredTitle: string;
		wholeTitle: string;
		anchoredPlaceholder: string;
		wholePlaceholder: string;
		/** The control that returns an expanded discussion to its anchor. */
		back: string;
		emptyActivity: string;
		quoteTooLong: string;
		commentGone: string;
		batchNeedsAnchor: string;
		notShown: string;
		hold: string;
		ownerChanged: string;
		changedWhilePreparing: string;
		ownerChangedBefore: string;
		/** The batch list's hint while it holds only an overall comment. */
		batchHint: string;
	}
	/** A mark of a pending comment or an asked question; `owner` is the item that carries the anchor. */
	interface ReaderAskMark {
		kind: "comment" | "asked";
		owner: ReaderComment | ReaderThread | ReaderReviewComment;
		open(): void;
	}
	/** One page's anchors, placement and page services for the shared Ask card. */
	interface ReaderAskSurface {
		host: ReaderCoreHost;
		store: ReaderAskStore;
		words: ReaderAskWords;
		notice(text: string, tone?: string, actions?: { label: string; run: () => void }[], id?: string): void;
		removeNotice(id: string): void;
		toast(text: string, action?: { label: string; run: () => void }): void;
		hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
		clearSelection?(): void;
		/** The revision a new message is written on. */
		revision(): number | undefined;
		/** The version of the shown owner; throws when nothing is ready. */
		version(): ReaderAskDeliveryVersion;
		/** The version while the shown owner is ready to send. */
		currentVersion(): ReaderAskDeliveryVersion | undefined;
		/** What the page shows; Remove all stays valid while it is unchanged. */
		presentation(): unknown;
		/** The key of the saved review sheet, or null without a conversation. */
		reviewKey(): string | null;
		/** The field that holds an unfinished input-method composition. */
		compositionTarget(): EventTarget | null;
		/** True while the page delays work that the drafts depend on. */
		busy(): boolean;
		/** Lets go of input that must settle before a message leaves; false keeps the message. */
		release(): boolean;
		/** True when an item is anchored to a part of the subject, not the whole of it. */
		anchored(item: ReaderThread | ReaderComment): boolean;
		/** The anchor fields that a question passes to the comment it becomes. */
		anchorOf(thread: ReaderThread): Partial<ReaderComment>;
		/** The anchor of a pending comment in the batch list. */
		preview(comment: ReaderComment): string;
		/** The anchor block at the top of a question's card. */
		quote(thread: ReaderThread): HTMLElement;
		/** Brings a pending comment's anchor into view before its card opens; a promise delays the card. */
		reveal(comment: ReaderComment): Promise<void> | undefined;
		/** Comments returned by Undo after Remove all; `sameVersion` is false when the subject changed. */
		restored(owner: ReaderAskDocument, items: ReaderComment[], sameVersion: boolean): void;
		/** The actions at the top of the Ask menu. */
		activityItems(): HTMLElement[];
		/** Further reasons a batch cannot be sent. */
		batchProblem?(owner: ReaderAskDocument): string;
		/** Why Send waits whatever the batch holds, such as a missing conversation; "" when it can send. */
		blocked?(): string;
		/** The surface's changes made in a thread: their count and the actions on them. */
		changes?(thread: ReaderThread): { count: number; actions: HTMLElement | null };
		/** A card opens. */
		opening?(): void;
		/** Closes the surface's own layer above the card; true when one closed. */
		dismiss?(): boolean;
		/** Runs after each refresh of the card. */
		refreshed?(): void;
		/** Places the open card at its anchor. */
		position(): void;
		/** Paints the marks and the open card's anchor. */
		paint(): void;
		/** An input-method composition in the card or the batch list ended. */
		inputFinished?(): void;
	}
	/** The shared Ask card as a surface drives it. */
	interface ReaderAskCore {
		readonly session: ReaderAskDocument;
		/** The saved comments of the shown owner. */
		rows(): ReadonlyMap<string, ReaderReviewComment>;
		/** Makes an owner the shown one. */
		enter(owner: ReaderAskDocument): void;
		/** Leaves the shown owner; `carry` keeps focus and open lists for a carried batch. */
		leave(carry: boolean): void;
		showOwner(owner: ReaderAskDocument): void;
		/** Records a change of an owner's pending batch for the recovery copy. */
		changed(owner: ReaderAskDocument): void;
		hasPending(owner: ReaderAskDocument): boolean;
		/** True while the last message of a thread waits for the conversation. */
		waiting(thread: ReaderThread): boolean;
		/** The marks of the shown owner, in the order that clicks open them. */
		marks(): ReaderAskMark[];
		isOpen(mark: ReaderAskMark): boolean;
		/** The mark that a click on overlapping marks opens; each click opens the one after the open card. */
		pick<M extends ReaderAskMark>(hits: M[]): M | null;
		/** The anchor item of the open card, unless it is a sent batch or closed. */
		cardAnchor(): ReaderThread | ReaderComment | undefined;
		/** The comments that an open sent batch shows; null when no batch card is open. */
		activeComments(): ReaderComment[] | null;
		/** Adds a new question and opens its card. */
		start(thread: ReaderThread): void;
		openThread(thread: ReaderThread, focus?: boolean, ordinal?: number): void;
		/** Sends a message in an open thread on the person's behalf. */
		post(thread: ReaderThread, text: string): void;
		/** Hides the card without closing its thread. */
		hide(): void;
		/** Reads the saved comments again. */
		reload(): void;
		close(): boolean;
		refresh(): void;
		dispose(): void;
	}
	interface ReaderCoreAPI {
		createAskStore<V extends ReaderAskDeliveryVersion>(anchors: ReaderAskAnchors<V>): ReaderAskStoreBase<V>;
		createAsk(surface: ReaderAskSurface): ReaderAskCore;
	}
}
