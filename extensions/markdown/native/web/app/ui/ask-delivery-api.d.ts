export {};

declare global {
	interface ReaderPromptReceipt {
		accepted: boolean;
		uncertain?: true;
		retryable?: boolean;
		fresh?: boolean;
		detail?: string;
	}
	interface ReaderPromptEvent {
		documentKey?: string;
		requestId: string;
		threadId: string;
		state: ReaderAskState;
		detail?: string;
	}
	/**
	 * The outcome of one submit call. Only "attempted" reached native; the others name why the
	 * message stayed in the page.
	 */
	type ReaderAskSubmission = "attempted" | "unregistered" | "stale" | "inFlight" | "settled";
	/** What delivery needs of the page that owns the messages: the document page's sessions, or the project page's review. */
	interface ReaderAskDeliverySessions<O, V> {
		readonly shown: O;
		delivery(
			requestId: string,
			threadId: string,
		): { owner: O; thread: ReaderThread; message: ReaderAskMessage } | undefined;
		packet(thread: ReaderThread, message: ReaderAskMessage, version: V): Record<string, unknown>;
		releasePacket(message: ReaderAskMessage): void;
	}
	/** The version a prompt is made against. A page without presentations and generations leaves them out. */
	interface ReaderAskDeliveryVersion {
		documentKey: string;
		presentation?: string;
		generation?: number;
	}
	interface ReaderCoreAPI {
		createAskDelivery<O extends { documentKey: string; threads: ReaderThread[] }, V extends ReaderAskDeliveryVersion>(
			sessions: ReaderAskDeliverySessions<O, V>,
			version: () => V | undefined,
			request: (packet: Record<string, unknown>) => Promise<ReaderPromptReceipt>,
		): {
			submit(owner: O, thread: ReaderThread, message: ReaderAskMessage): Promise<ReaderAskSubmission>;
			update(event: ReaderPromptEvent): { owner: O; thread: ReaderThread; message: ReaderAskMessage } | undefined;
		};
	}
}
