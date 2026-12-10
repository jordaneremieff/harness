export {};

declare global {
	type ProjectCompare =
		| { kind: "uncommitted" }
		| { kind: "staged" }
		| { kind: "unstaged" }
		| { kind: "commit"; rev: string }
		| { kind: "range"; base: string; head: string }
		| { kind: "branch"; base: string; head: string };
	interface ProjectSubject {
		root: string;
		view: "files" | "changes";
		path?: string;
		line?: number;
		compare?: ProjectCompare;
		/** True when the launch named no comparison: an empty Uncommitted falls back to the last commit. */
		compareDefault?: boolean;
	}
	interface ProjectInfo {
		subject: ProjectSubject;
		title: string;
		rootDisplay: string;
		git: { available: boolean; reason?: string; head?: { id: string; short: string; subject: string } };
		capabilities: { live?: boolean };
		recent?: { root: string; name: string }[];
		/** The key of the project's review sheet and draft: "project:" and the root. */
		reviewKey: string;
	}
	type ProjectReviewSide = ReaderCodeAnchor["side"];
	/** The shown file or diff that comments are placed on: its subject and the digest of each side. */
	interface ProjectReviewView {
		subject: ReaderCodeAnchor["subject"];
		compare?: ProjectCompare;
		path: string;
		/** The earlier path of a renamed file in a comparison. */
		oldPath?: string;
		/** The digest of each shown side; "" for a side without a file. */
		digests: Partial<Record<ProjectReviewSide, string>>;
	}
	/** A comment added to the review and not yet sent. */
	interface ProjectPendingComment {
		text: string;
		code: ReaderCodeAnchor;
	}
	interface ProjectReviewModelAPI {
		/** The lines of one side of a diff that its rows show: unchanged rows and that side's changes. */
		sideLines(rows: ProjectDiffRow[], side: "old" | "new"): ProjectLine[];
		anchor(
			view: ProjectReviewView,
			side: ProjectLineSide,
			lines: ProjectLine[],
			start: number,
			end: number,
			part?: [number, number],
		): { code: ReaderCodeAnchor } | { problem: string };
		sameSubject(code: ReaderCodeAnchor, view: ProjectReviewView): boolean;
		/** True when the comment's side has the digest it was made on, so its lines are the shown ones. */
		placed(code: ReaderCodeAnchor, view: ProjectReviewView): boolean;
		/** The first line of each exact match of the quote in the lines; `part` finds it inside lines. */
		findQuote(lines: ProjectLine[], quote: string, part?: boolean): number[];
		reanchor(
			code: ReaderCodeAnchor,
			view: ProjectReviewView,
			lines: ProjectLine[],
			start: number,
		): { code: ReaderCodeAnchor } | { problem: string };
		compareWords(compare: ProjectCompare): string;
		lineWords(lines: [number, number]): string;
		/** The side and comparison in words: "new side of Uncommitted", or "as it is now". */
		placeWords(code: ReaderCodeAnchor): string;
		label(code: ReaderCodeAnchor): string;
		/** Open or pending comments by path. */
		counts(codes: ReaderCodeAnchor[]): Map<string, number>;
		/** Why the batch cannot be sent, or "". */
		sendProblem(pending: ProjectPendingComment[], overall: string, live: boolean): string;
		readonly notConnected: string;
		/** Selected diff rows with removed and added lines as one anchor on both sides. */
		anchorBoth(
			view: ProjectReviewView,
			rows: ProjectDiffRow[],
			newLines: ProjectLine[],
		): { code: ReaderCodeAnchor } | { problem: string };
		spans(code: ReaderCodeAnchor): { side: ProjectReviewSide; lines: [number, number] }[];
		end(code: ReaderCodeAnchor): { side: ProjectReviewSide; line: number };
		findText(code: ReaderCodeAnchor): string;
		aboutWords(about: ReaderAskAbout): string;
		prompt(thread: ReaderThread, message: ReaderAskMessage, documentKey: string): Record<string, unknown>;
	}
	/** A side and line of a shown code row. */
	type ProjectPoint = { side: ProjectLineSide; line: number };
	/** A side that holds lines: one side of a comparison, or a file as it is now. */
	type ProjectLineSide = "old" | "new" | "file";
	/** A shown file or diff as the review sees it. */
	interface ProjectReviewSurface {
		view(): ProjectReviewView | null;
		/** All lines of one shown side, for an anchor and for Find this text. */
		sideLines(side: ProjectLineSide): Promise<ProjectLine[]>;
		/**
		 * Scrolls to a line, or to the top where outdated comments show. `from` is the anchor's first
		 * line on the same side; a view that hides lines shows them from there to `line`.
		 */
		reveal(side: ProjectLineSide, line: number | null, from?: number): void;
		/** Marks the rendered lines again: comment marks, and the lines of a drag or an open card. */
		restyle(): void;
		/** The language of the shown text, for a fence. */
		language(): string;
	}
	interface ProjectReview {
		/** Rows under lines whose number on the side lies in [from, to]: the open card's row. */
		under(surface: ProjectReviewSurface, side: ProjectLineSide, from: number, to: number): HTMLElement[];
		/** Marks a rendered row whose lines are the points: comment marks, a drag and an open card. */
		style(surface: ProjectReviewSurface, points: ProjectPoint[], row: HTMLElement): void;
		/**
		 * Marks a row that hides lines, such as a gap row of a diff, when comments or questions lie on
		 * them: their kind and how many, in the row's `.gap-c` slot. The mark opens them in turn.
		 */
		hidden(
			surface: ProjectReviewSurface,
			ranges: { side: ProjectLineSide; from: number; to: number }[],
			row: HTMLElement,
		): void;
		/** Fills the slot above the lines: comments on lines that changed, and a card about the whole file. */
		outdated(surface: ProjectReviewSurface, slot: HTMLElement): void;
		count(path: string): number;
		/** Lines from number cells and the gutter button, the selection strip and the context menu of a code body. */
		attach(surface: ProjectReviewSurface, body: HTMLElement): void;
		/** Asks about the selected code, or the last chosen line; false when neither is there. */
		askSelection(): boolean;
		/** Asks about the shown file, or in Changes about its changes. */
		askWhole(): void;
		/** Closes the open card and keeps its draft; false when no card is open. */
		close(): boolean;
		/** Shows the project's comments: its key and whether a conversation is connected. */
		show(info: ProjectInfo): void;
		dispose(): void;
	}
	/** What the review needs of the page. */
	interface ProjectReviewContext {
		app: HTMLElement;
		host: ReaderHost;
		toast(text: string, action?: { label: string; run: () => void }): void;
		hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
		/** Notice areas of Files and Changes. */
		notices: HTMLElement[];
		/** The view that shows now. */
		shown(): "files" | "changes";
		/** Opens the file or the comparison that a subject names. */
		open(subject: { subject: "file" | "compare"; compare?: ProjectCompare; path: string }): Promise<void>;
		showFiles(path: string, line?: number): Promise<void>;
		showChanges(path: string): Promise<void>;
		/** The paths that the shown comparison changes. */
		changedPaths(): Set<string>;
		find(text: string): void;
	}
	interface ProjectEntry {
		path: string;
		kind: "file" | "dir" | "link";
		size?: number;
		/** "new" for an entry that git does not track and does not ignore, "ignored" for a gitignored one. */
		status?: "new" | "ignored";
		/** An ignored folder whose entries load when it opens. */
		lazy?: boolean;
	}
	interface ProjectTreeNode {
		path: string;
		/** The lower-case path, which the filter matches. */
		lower: string;
		name: string;
		kind: "file" | "dir" | "link";
		depth: number;
		/** The index of the parent directory, or -1 at the root. */
		parent: number;
		/** The paths of the folders that a compacted node joins, from the top. */
		chain?: string[];
		children: number[];
		size?: number;
		status?: "new" | "ignored";
		lazy?: boolean;
	}
	interface ProjectTree {
		nodes: ProjectTreeNode[];
		roots: number[];
		/** Files and links by path. */
		index: Map<string, number>;
		/** Folders by path; in a compacted tree, every folder of a chain. */
		folders: Map<string, number>;
	}
	interface ProjectTreeRow {
		node: number;
		depth: number;
		open: boolean;
	}
	interface ProjectTreeView {
		/** Whether a directory the person has not toggled is open. */
		openFolders: boolean;
		/** Directories the person toggled away from that default, by node path. */
		toggled: Set<string>;
		/** Directories closed while a filter shows its matches open. */
		collapsed: Set<string>;
		terms: string[];
	}
	interface ProjectFolderSum {
		added: number;
		removed: number;
		files: number;
		reviewed: number;
		/** Files whose lines native did not count; the sums leave them out. */
		uncounted: number;
	}
	type ProjectTreeAction =
		| { move: number }
		| { expand: string }
		| { collapse: string }
		| { open: string }
		| { filter: string }
		| null;
	interface ProjectFileReply {
		path: string;
		absolute: string;
		text?: string;
		size: number;
		state: "text" | "binary" | "tooLarge" | "missing" | "unavailable";
		language: string;
		digest: string;
	}
	interface ProjectSide {
		kind: string;
		id?: string;
		label: string;
	}
	interface ProjectChangedFile {
		path: string;
		oldPath?: string;
		status: "A" | "M" | "D" | "R" | "T";
		added?: number;
		removed?: number;
		binary?: boolean;
	}
	interface ProjectCompareReply {
		resolved: { base: ProjectSide; head: ProjectSide };
		files: ProjectChangedFile[];
		truncated: boolean;
		token: string;
	}
	interface ProjectDiffRow {
		kind: "context" | "removed" | "added" | "gap";
		old?: number;
		new?: number;
		text: string;
		words?: [number, number][];
		count?: number;
	}
	interface ProjectDiffReply {
		rows: ProjectDiffRow[];
		hunks: { rowIndex: number; header: string }[];
		language: string;
		oldDigest: string;
		newDigest: string;
		state: "text" | "binary" | "tooLarge" | "eolOnly" | "unavailable";
	}
	interface ProjectLogReply {
		commits: { id: string; short: string; subject: string; time: number }[];
		branch?: string | null;
		defaultBase?: string | null;
	}
	interface ProjectReviewedItem {
		path: string;
		oldDigest: string;
		newDigest: string;
	}
	interface ProjectToken {
		text: string;
		kind?: string;
	}
	interface ProjectSegment {
		text: string;
		kind?: string;
		word: boolean;
	}
	/** One shown line: its number on one side and its text. */
	interface ProjectLine {
		number: number;
		text: string;
	}
	/** The first visible line before a refresh, which the refreshed content brings back to the top. */
	interface ProjectAnchor {
		path: string;
		side: "old" | "new";
		number: number;
		text: string;
		/** Pixels between the top of the view and the top of the line. */
		offset: number;
	}
	interface ProjectSyntax {
		supports(language: string): boolean;
		tokens(text: string, language: string): ProjectToken[];
		detect(text: string): string;
	}
	interface ProjectModelAPI {
		validRev(value: string): boolean;
		isMarkdown(path: string): boolean;
		relativePath(value: string): boolean;
		buildTree(entries: ProjectEntry[], compact?: boolean): ProjectTree;
		filterTerms(query: string): string[];
		matches(lower: string, terms: string[]): boolean;
		visibleRows(tree: ProjectTree, view: ProjectTreeView): ProjectTreeRow[];
		isOpen(node: ProjectTreeNode, view: ProjectTreeView): boolean;
		fileOrder(tree: ProjectTree, terms: string[]): string[];
		stepFile(tree: ProjectTree, terms: string[], from: string, direction: 1 | -1): string | undefined;
		counted(file: ProjectChangedFile): boolean;
		folderSums(tree: ProjectTree, files: ProjectChangedFile[], reviewed: (path: string) => boolean): ProjectFolderSum[];
		treeKey(
			tree: ProjectTree,
			rows: ProjectTreeRow[],
			active: number,
			key: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean },
			page?: number,
		): ProjectTreeAction;
		ancestors(path: string): string[];
		placeState(subject: ProjectSubject, resolved?: ProjectCompareReply["resolved"]): string;
		shortRev(rev: string): string;
		resolvedCompare(compare: ProjectCompare, resolved: ProjectCompareReply["resolved"]): ProjectCompare;
		compareLabel(compare: ProjectCompare): string;
		pickLabel(
			compare: ProjectCompare,
			resolved: ProjectCompareReply["resolved"] | undefined,
			commits: { id: string; short: string; subject: string }[],
		): string;
		sameCompare(a: ProjectCompare | undefined, b: ProjectCompare | undefined): boolean;
		languageFor(path: string, given: string, text: string, syntax: ProjectSyntax): string;
		tokenLines(text: string, language: string, syntax: ProjectSyntax): ProjectToken[][];
		segments(tokens: ProjectToken[], words?: [number, number][]): ProjectSegment[];
		diffTokens(rows: ProjectDiffRow[], language: string, syntax: ProjectSyntax): ProjectToken[][];
		rowNumber(row: ProjectDiffRow): number | undefined;
		rowSide(row: ProjectDiffRow): "old" | "new";
		mergeRanges(ranges: readonly ProjectRange[]): ProjectRange[];
		contextGaps(base: readonly ProjectDiffRow[]): ProjectContextGap[];
		contextRows(
			base: readonly ProjectDiffRow[],
			revealed: readonly ProjectRange[],
			full: readonly ProjectDiffRow[] | null,
		): ProjectShownRow[];
		revealStep(run: { new?: number; count?: number }, how: "below" | "above" | "all", step?: number): ProjectRange;
		allRanges(base: readonly ProjectDiffRow[]): ProjectRange[];
		hiddenRuns(rows: readonly ProjectShownRow[]): ProjectHiddenRun[];
		hiddenParts(rows: readonly ProjectShownRow[], side: "old" | "new", from: number, to: number): ProjectRange[];
		keptRanges(saved: ProjectRevealed | undefined, oldDigest: string, newDigest: string): ProjectRange[];
		shownIndex(rows: readonly ProjectShownRow[], at: number): { index: number; hidden: boolean };
		hunkTarget(tops: number[], position: number, direction: 1 | -1): number;
		findAnchor(lines: ProjectLine[], anchor: Pick<ProjectAnchor, "number" | "text">): number;
		diffLines(rows: ProjectDiffRow[], side: "old" | "new"): (ProjectLine & { row: number })[];
		isReviewed(items: ProjectReviewedItem[], path: string, oldDigest: string, newDigest: string): boolean;
		elide(path: string): { head: string; end: string };
		statusWord(status: ProjectChangedFile["status"]): string;
		find(lines: string[], query: string): { line: number; start: number; end: number }[];
	}
	interface ProjectLines {
		readonly count: number;
		/** Replaces every line; lines render on demand by index. */
		set(count: number, render: (index: number) => HTMLElement): void;
		/** The element of a line, rendered now if it was not. */
		element(index: number): HTMLElement | null;
		/**
		 * The line at a point of a selection inside the lines: the line whose element holds it, or,
		 * at a boundary between lines (`row` null), the line it comes before. Null outside the lines.
		 */
		position(node: Node, offset: number): { index: number; row: HTMLElement | null } | null;
		/** The first line in view and its distance below the top of the view. */
		firstVisible(): { index: number; offset: number } | null;
		reveal(index: number, mode?: "top" | "centre" | "nearest", offset?: number): void;
		/**
		 * Replaces `remove` lines from `index` with `add` lines, after the lines themselves changed. A
		 * few render at once; many render as they near the view. Lines outside the range keep their
		 * elements, or their estimate when not drawn yet.
		 */
		splice(index: number, remove: number, add: number): void;
		/** Calls `update` with each line drawn so far and its element. */
		visit(update: (index: number, element: HTMLElement) => void): void;
		/**
		 * Sets the rows shown under each line, such as comments, which are not lines and take no index,
		 * and the marks of each line, which every rendered line takes as it renders.
		 */
		decorate(extras: (index: number) => HTMLElement[], style: (index: number, row: HTMLElement) => void): void;
		/** Marks every rendered line and asks for the rows under it again, keeping the elements that stay. */
		redecorate(): void;
		/** Marks every rendered line again. */
		restyle(): void;
		dispose(): void;
	}
	interface ProjectList {
		set(count: number): void;
		redraw(): void;
		reveal(index: number): void;
		/** Rows in one view, for Page Up and Page Down. */
		page(): number;
		dispose(): void;
	}
	/**
	 * The folder tree of a panel, which Files and Changes share: rows with indent and twisty, the
	 * tree keys, the filter field and lazy rendering. The view adds the cells after the twisty.
	 */
	interface ProjectTreeOptions {
		box: HTMLElement;
		filter: HTMLInputElement;
		/** The prefix of row ids, unique in the page. */
		id: string;
		model: ProjectModelAPI;
		view: ProjectTreeView;
		cells(node: ProjectTreeNode, row: ProjectTreeRow): (Node | string)[];
		/** Sets the view's own facts on a drawn row, such as data attributes. */
		decorate?(item: HTMLElement, node: ProjectTreeNode, row: ProjectTreeRow): void;
		/** The hover help of a row; its root-relative path when not given. */
		title?(node: ProjectTreeNode, row: ProjectTreeRow): string;
		/** The path of the file the view shows, whose row is selected. */
		selected(): string | undefined;
		/** Selects a file on single click or arrow-key navigation (for preview or comparison). */
		select?(path: string, reason: "click" | "key"): void;
		/** Opens a file: Enter or double-click on its row (or single click when `select` is absent). */
		open(path: string): void;
		/** Called when the user filters or toggles folders in the tree. */
		onStateChange?(fromFilter: boolean): void;
		/** Called with the rows before they are drawn, each time they change. */
		onRows?(rows: readonly ProjectTreeRow[]): void;
		/** A key of the view's own, on the active row; true when it handled the key. */
		key?(event: KeyboardEvent, node: ProjectTreeNode): boolean;
	}
	interface ProjectTreeControl {
		readonly tree: ProjectTree | null;
		/** Shows a tree; the row of `keep` stays the active one when it is listed. */
		set(tree: ProjectTree | null, keep?: string): void;
		/** The node of the active row. */
		activeNode(): ProjectTreeNode | undefined;
		/**
		 * Makes a path's row the active one and scrolls the panel to it. With `open`, the default,
		 * it first opens the folders above the path; without, a row inside a closed folder stays hidden.
		 */
		reveal(path: string, open?: boolean): void;
		redraw(): void;
		/** Redraws after the view's own data changed: `onRows` runs again first. */
		refresh(): void;
		/** Re-applies the current filter input value without emitting a user state change. */
		syncFilter(): void;
		focusFilter(text?: string): void;
		/** Empties the filter and forgets the folders closed under it. */
		clear(): void;
		/** The count of rows shown. */
		readonly size: number;
	}
	/** First and last line, inclusive. */
	type ProjectRange = [number, number];
	/** A gap of a diff from native: its row, the place of its first line in the whole file, and the lines it hides. */
	interface ProjectContextGap {
		row: number;
		at: number;
		old: number;
		new: number;
		count: number;
		/** The gap starts the file or ends it. */
		start: boolean;
		end: boolean;
	}
	/** Unchanged lines hidden in one run, by the first line on each side. */
	interface ProjectHiddenRun {
		old: number;
		new: number;
		count: number;
	}
	/** The new-side lines revealed in a file, bound to the digests of its two sides. */
	interface ProjectRevealed {
		oldDigest: string;
		newDigest: string;
		ranges: ProjectRange[];
	}
	/**
	 * A row of the shown diff: its place in the whole file, and its row in native's diff when it
	 * came from there. A gap row is a hidden run: at the file's start or end, and whether it is the
	 * last hidden run of native's gap, which carries the header of the hunk after the gap.
	 */
	type ProjectShownRow = ProjectDiffRow & { at: number; base?: number; start?: boolean; end?: boolean; tail?: boolean };
	interface ProjectContext {
		app: HTMLElement;
		host: ReaderHost;
		model: ProjectModelAPI;
		syntax: ProjectSyntax;
		explorer: ExplorerController;
		request<T>(type: string, fields?: Record<string, unknown>): Promise<T>;
		hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
		toast(text: string, action?: { label: string; run: () => void }): void;
		/** The project shown now. */
		info(): ProjectInfo | null;
		subject(): ProjectSubject;
		/** Records a change of the shown subject and redraws the place line. */
		update(patch: Partial<ProjectSubject>): void;
		place(absolute: string | null, state: string): void;
		closeDrawer(): void;
		/** The files that the shown comparison changed, which Files marks. */
		changed(paths: Set<string>): void;
		showFiles(path?: string, line?: number): Promise<void>;
		showChanges(path?: string): Promise<void>;
		absolute(path: string): string;
		copyPath(absolute: string): Promise<void>;
		review: ProjectReview;
	}
	/** A notice row with its own room above the content. */
	interface ProjectNotices {
		show(id: string, text: string, tone: string, actions?: { label: string; run: () => void }[]): void;
		remove(id: string): void;
		clear(): void;
	}
	interface ProjectViewPart {
		/** Shows the view as it was left, loading it the first time. */
		enter(): Promise<void>;
		/** The lines Find searches, and how to show one match. */
		findLines(): string[] | Promise<string[]>;
		revealMatch(match: { line: number; start: number; end: number } | null): void;
		/** Asks native whether the shown content changed and shows the notice when it did. */
		check(): Promise<void>;
		refresh(): Promise<void>;
		place(): void;
		scrollPos(): { scrollTop: number; scrollLeft: number };
		restoreScroll(pos: { scrollTop: number; scrollLeft: number }): void;
		reset(): void;
		/** Draws comment counts and comments again after the review changed. */
		comments(): void;
	}
	interface ProjectFilesPart extends ProjectViewPart {
		show(path?: string, line?: number): Promise<void>;
		shownPath(): string | undefined;
		/** Marks files that the shown comparison changed. */
		setChanged(paths: Set<string>): void;
	}
	interface ProjectChangesPart extends ProjectViewPart {
		show(compare?: ProjectCompare, path?: string): Promise<void>;
		shownPath(): string | undefined;
		changedPaths(): Set<string>;
		hunk(direction: 1 | -1): void;
		file(direction: 1 | -1): void;
		openInFiles(): void;
		/** Shows every line of the shown file, or only the changes with their context when all show. */
		toggleAll(): Promise<void>;
		/** Reveals the hidden unchanged lines from `from` to `to` (new side) of the shown file. */
		revealLines(from: number, to: number): Promise<boolean>;
		/** The runs of unchanged lines the shown file hides now. */
		hiddenRanges(): ProjectHiddenRun[];
	}
	interface ReaderCoreAPI {
		projectModel: ProjectModelAPI;
		projectReviewModel: ProjectReviewModelAPI;
		createProjectReview(ctx: ProjectReviewContext, changed: () => void): ProjectReview;
		createProjectLines(scroller: HTMLElement, container: HTMLElement): ProjectLines;
		/**
		 * `key` names a row across rebuilds of the list, to keep its measured height; the index by
		 * default. `group` names rows of a like height, whose measured mean stands for the rows of the
		 * group not yet painted.
		 */
		createProjectList(
			scroller: HTMLElement,
			draw: (index: number) => HTMLElement,
			key?: (index: number) => string,
			group?: (index: number) => string,
		): ProjectList;
		createProjectTree(options: ProjectTreeOptions): ProjectTreeControl;
		createProjectNotices(container: HTMLElement): ProjectNotices;
		createProjectFiles(ctx: ProjectContext): ProjectFilesPart;
		createProjectChanges(ctx: ProjectContext): ProjectChangesPart;
		/** Builds the line element of source text: a number that is not selected, and coloured text. */
		projectCodeLine(number: number, segments: ProjectSegment[]): HTMLElement;
		projectText(target: HTMLElement, segments: ProjectSegment[]): void;
		projectRange(root: Node, start: number, end: number): Range | null;
		/**
		 * Copies a selection that reaches into long text from the text itself rather than from the
		 * drawn lines, so lines far from the view that are not drawn are copied too. `text` gives a
		 * line's text, or null for a row that is not a line of text.
		 */
		projectCopy(container: HTMLElement, lines: ProjectLines, text: (index: number) => string | null): void;
		/** The text a copy of the selection takes, from the lines of the view it reaches into; null outside them. */
		projectSelectionText(): string | null;
		/** Marks the current Find match in its line, or clears the mark for null. */
		projectFind(line: HTMLElement | null, match: { start: number; end: number } | null): void;
		/** Starts the project page against a host, or the native host when none is given. */
		bootProject(host?: ReaderHost): { dispose(): void };
	}
}
