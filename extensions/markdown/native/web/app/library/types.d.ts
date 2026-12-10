export {};
declare global {
	type LibraryStanding = "inbox" | "kept" | "trash";
	type LibraryScope = "inbox" | "kept" | "drafts" | "trash";
	type LibrarySort = "updated" | "read";
	type LibraryStandingAction = "keep" | "unkeep" | "trash" | "restore";
	type LibraryStoredKind = "published" | "response" | "file";
	interface LibraryStoredRow {
		id: string;
		kind: LibraryStoredKind;
		title: string;
		/** The last component of the working directory the newest revision came from. */
		folder: string | null;
		revision: number;
		updatedAt: string;
		readAt: string | null;
		standing: LibraryStanding;
	}
	interface LibraryDraftRow {
		ref: string;
		kind: "draft";
		title: string;
		subtitle: string;
		age: string;
	}
	type LibraryRow = LibraryStoredRow | LibraryDraftRow;
	interface LibraryListing {
		rows: LibraryRow[];
		counts: Record<LibraryScope, number>;
		shown: number;
		total: number;
		bounded: boolean;
		store: { label: string };
	}
	/** A match in the text of a stored document, or of a draft in the Drafts scope. */
	type LibrarySearchRow =
		| {
				id: string;
				kind: LibraryStoredKind;
				title: string;
				standing: LibraryStanding;
				excerpt: { line: number; text: string };
		  }
		| (LibraryDraftRow & { excerpt: { line: number; text: string } });
	interface LibrarySearch {
		rows: LibrarySearchRow[];
		searched: number;
		candidates: number;
		complete: boolean;
	}
	interface LibraryPreview {
		document: {
			id: string;
			kind: LibraryStoredKind;
			title: string;
			revision: number;
			standing: LibraryStanding;
			path: string;
		};
		blocks: ReaderMappedBlock[];
		headings: ReaderHeading[];
	}
	/** Where the Library stands: the scope, the order and the selected document. */
	interface LibraryPlace {
		scope: LibraryScope;
		sort: LibrarySort;
		selected: string | null;
	}
	/** One entry of the Library list: a document by title, the In text heading, or a match in text. */
	type LibraryEntry =
		| { type: "row"; row: LibraryRow }
		| { type: "head"; text: string }
		| { type: "match"; row: LibrarySearchRow };
	/** The selected rows of the list, by key, with the row that a Shift extension starts from. */
	interface LibrarySelection {
		keys: string[];
		anchor: number;
		focus: number;
	}
	interface LibraryModelAPI {
		/** The key of a row: a stored document's ID or a draft's reference. */
		key(row: LibraryRow | LibrarySearchRow): string;
		/** True for a stored document; false for a draft. */
		stored(row: LibraryRow): row is LibraryStoredRow;
		/** An age in a few characters, such as "now", "5 min", "3 h", "2 d", "12 Mar" or "12 Mar 2025". */
		age(iso: string | null, now: number): string;
		/** The quiet line under a title: the folder and the revision, or what a draft is. */
		meta(row: LibraryRow): string;
		/** The rows whose title holds the text, without case; all rows for blank text. */
		filter<T extends { title: string }>(rows: T[], text: string): T[];
		/** The entries of the list: the title matches, then the matches in text not already listed. */
		entries(rows: LibraryRow[], text: string, search: LibrarySearch | null): LibraryEntry[];
		/** The Open palette's Recent: Inbox and Kept merged, last read first, filtered by title, capped. */
		recent(inbox: LibraryStoredRow[], kept: LibraryStoredRow[], text: string, limit: number): LibraryStoredRow[];
		/**
		 * The selection after a click or key on the entry at `index`: "one" selects it alone,
		 * "toggle" adds or removes it (Command), "range" extends from the anchor (Shift).
		 */
		select(
			entries: LibraryEntry[],
			current: LibrarySelection,
			index: number,
			mode: "one" | "toggle" | "range",
		): LibrarySelection;
		/** The document row at `index` or the next after it, else the last before it; -1 for none. */
		nearest(entries: LibraryEntry[], index: number): number;
		/** Keep for rows not all kept, else take them out of Kept; null when none can be kept. */
		keepAction(rows: { standing: LibraryStanding }[]): "keep" | "unkeep" | null;
		/** Move to Trash, or Restore for rows in Trash; null when the rows are mixed or empty. */
		trashAction(rows: { standing: LibraryStanding }[]): "trash" | "restore" | null;
		/** One line on a list the scan bound cut, or an empty string. */
		boundLine(listing: Pick<LibraryListing, "bounded" | "shown" | "total">): string;
		/** One line on a text search that stopped at its bound, or an empty string. */
		searchLine(search: LibrarySearch): string;
		/** The standing of a stored document in words for the place line; empty for Inbox. */
		standingWords(standing: LibraryStanding | null | undefined): string;
		/** The stored document ID that a standing message names, by itself or in a reader document key, or null. */
		documentOf(documentKey: string): string | null;
	}
	interface ReaderCoreAPI {
		libraryModel: LibraryModelAPI;
		/** Starts the Library page against a host, or the native host when none is given. */
		bootLibrary(host?: ReaderHost): { dispose(): void };
	}
}
