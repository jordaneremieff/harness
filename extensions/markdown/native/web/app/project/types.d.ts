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
		capabilities: { chrome?: "pane" | "window"; live?: boolean };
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
		/** The digest of each shown side; "" for a side without a file. */
		digests: Partial<Record<ProjectReviewSide, string>>;
	}
	/** A comment added to the review and not yet sent. */
	interface ProjectPendingComment {
		text: string;
		code: ReaderCodeAnchor;
	}
	interface ProjectTrayGroup {
		/** The comparison in words, or Files for comments on files as they are now. */
		words: string;
		items: { index: number; path: string; lines: string; side: string; text: string }[];
	}
	interface ProjectReviewModelAPI {
		/** The lines of one side of a diff that its rows show: unchanged rows and that side's changes. */
		sideLines(rows: ProjectDiffRow[], side: "old" | "new"): ProjectLine[];
		anchor(
			view: ProjectReviewView,
			side: ProjectReviewSide,
			lines: ProjectLine[],
			start: number,
			end: number,
		): { code: ReaderCodeAnchor } | { problem: string };
		sameSubject(code: ReaderCodeAnchor, view: ProjectReviewView): boolean;
		/** True when the comment's side has the digest it was made on, so its lines are the shown ones. */
		placed(code: ReaderCodeAnchor, view: ProjectReviewView): boolean;
		/** The first line of each exact match of the quote in the lines. */
		findQuote(lines: ProjectLine[], quote: string): number[];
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
		tray(pending: ProjectPendingComment[]): ProjectTrayGroup[];
		/** Why the batch cannot be sent, or "". */
		sendProblem(pending: ProjectPendingComment[], overall: string, live: boolean): string;
		packet(pending: ProjectPendingComment[], overall: string, documentKey: string, id: string): Record<string, unknown>;
		readonly notConnected: string;
	}
	/** A shown file or diff as the review sees it. */
	interface ProjectReviewSurface {
		view(): ProjectReviewView | null;
		/** All lines of one shown side, for an anchor and for Find this text. */
		sideLines(side: ProjectReviewSide): Promise<ProjectLine[]>;
		/** Scrolls to a line, or to the top where outdated comments show. */
		reveal(side: ProjectReviewSide, line: number | null): void;
		/** Marks the rendered lines again, such as the lines a drag or a composer covers. */
		restyle(): void;
	}
	interface ProjectReview {
		/** Composer and cards whose last line on the side lies in [from, to]. */
		under(surface: ProjectReviewSurface, side: ProjectReviewSide, from: number, to: number): HTMLElement[];
		/** True for a line that a drag in progress or an open composer covers on that side. */
		picked(surface: ProjectReviewSurface, side: ProjectReviewSide, line: number): boolean;
		/** Comments of the shown file whose side changed since they were made, or null. */
		outdated(surface: ProjectReviewSurface): HTMLElement | null;
		count(path: string): number;
		/** Starting lines from number cells, the gutter button and Command-D in a code body. */
		attach(surface: ProjectReviewSurface, body: HTMLElement): void;
		/** Opens a composer on the selected code lines; false when no code is selected. */
		commentSelection(): boolean;
		/** Shows the project's comments: its key and whether a conversation is connected. */
		show(info: ProjectInfo): void;
		/** Opens the list of pending comments with the overall comment and Send. */
		openTray(): void;
		dispose(): void;
	}
	interface ProjectEntry {
		path: string;
		kind: "file" | "dir" | "link";
		size?: number;
		/** "new" for a file that git does not track and does not ignore. */
		status?: "new";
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
		children: number[];
		size?: number;
		status?: "new";
	}
	interface ProjectTree {
		nodes: ProjectTreeNode[];
		roots: number[];
		index: Map<string, number>;
	}
	interface ProjectTreeRow {
		node: number;
		depth: number;
		open: boolean;
	}
	interface ProjectTreeView {
		expanded: Set<string>;
		/** Directories closed while a filter shows its matches open. */
		collapsed: Set<string>;
		terms: string[];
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
		buildTree(entries: ProjectEntry[]): ProjectTree;
		filterTerms(query: string): string[];
		matches(lower: string, terms: string[]): boolean;
		visibleRows(tree: ProjectTree, view: ProjectTreeView): ProjectTreeRow[];
		isOpen(node: ProjectTreeNode, view: ProjectTreeView): boolean;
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
		gapRows(rows: ProjectDiffRow[], gap: number, full: ProjectDiffRow[]): ProjectDiffRow[];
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
		/** The first line in view and its distance below the top of the view. */
		firstVisible(): { index: number; offset: number } | null;
		reveal(index: number, mode?: "top" | "centre" | "nearest", offset?: number): void;
		/** Replaces `remove` lines from `index`, all inside one chunk, with new elements. */
		replace(index: number, remove: number, elements: HTMLElement[]): void;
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
		readonly rowHeight: number;
		reveal(index: number): void;
		/** Rows in one view, for Page Up and Page Down. */
		page(): number;
		dispose(): void;
	}
	/** A row of the shown diff: a row from native, or the fold that closes an opened gap. */
	type ProjectShownRow = ProjectDiffRow | { kind: "fold"; count: number; gap: ProjectDiffRow; text: "" };
	interface ProjectContext {
		app: HTMLElement;
		host: ReaderHost;
		model: ProjectModelAPI;
		syntax: ProjectSyntax;
		request<T>(type: string, fields?: Record<string, unknown>): Promise<T>;
		hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
		toast(text: string): void;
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
		findLines(): string[];
		revealMatch(match: { line: number; start: number; end: number } | null): void;
		/** Asks native whether the shown content changed and shows the notice when it did. */
		check(): Promise<void>;
		refresh(): Promise<void>;
		place(): void;
		focusPanel(): void;
		reset(): void;
		/** Draws comment counts and comments again after the review changed. */
		comments(): void;
	}
	interface ProjectFilesPart extends ProjectViewPart {
		show(path?: string, line?: number): Promise<void>;
		shownPath(): string | undefined;
		focusFilter(text?: string): void;
		/** Opens a Markdown file in the document reader: the focused tree row's, else the shown one. */
		edit(): Promise<void>;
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
	}
	interface ReaderCoreAPI {
		projectModel: ProjectModelAPI;
		projectReviewModel: ProjectReviewModelAPI;
		createProjectReview(
			ctx: { host: ReaderHost; toast(text: string): void; open(code: ReaderCodeAnchor): Promise<void> },
			changed: () => void,
		): ProjectReview;
		createProjectLines(scroller: HTMLElement, container: HTMLElement): ProjectLines;
		createProjectList(scroller: HTMLElement, draw: (index: number) => HTMLElement): ProjectList;
		createProjectNotices(container: HTMLElement): ProjectNotices;
		createProjectFiles(ctx: ProjectContext): ProjectFilesPart;
		createProjectChanges(ctx: ProjectContext): ProjectChangesPart;
		/** Builds the line element of source text: a number that is not selected, and coloured text. */
		projectCodeLine(number: number, segments: ProjectSegment[]): HTMLElement;
		projectText(target: HTMLElement, segments: ProjectSegment[]): void;
		projectRange(root: Node, start: number, end: number): Range | null;
		/** Marks the current Find match in its line, or clears the mark for null. */
		projectFind(line: HTMLElement | null, match: { start: number; end: number } | null): void;
		/** Starts the project page against a host, or the native host when none is given. */
		bootProject(host?: ReaderHost): { dispose(): void };
	}
}
