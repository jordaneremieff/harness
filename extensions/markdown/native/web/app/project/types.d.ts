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
		/** The paths of the folders that a compacted node joins, from the top. */
		chain?: string[];
		children: number[];
		size?: number;
		status?: "new";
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
		/** The hover help of a row; its root-relative path when not given. */
		title?(node: ProjectTreeNode, row: ProjectTreeRow): string;
		/** The path of the file the view shows, whose row is selected. */
		selected(): string | undefined;
		/** Opens a file: Enter or a click on its row. */
		open(path: string): void;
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
		focusFilter(text?: string): void;
		/** Empties the filter and forgets the folders closed under it. */
		clear(): void;
		/** The count of rows shown. */
		readonly size: number;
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
		focusFilter(text?: string): void;
		shownPath(): string | undefined;
		changedPaths(): Set<string>;
		hunk(direction: 1 | -1): void;
		file(direction: 1 | -1): void;
		openInFiles(): void;
	}
	interface ReaderCoreAPI {
		projectModel: ProjectModelAPI;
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
		/** Marks the current Find match in its line, or clears the mark for null. */
		projectFind(line: HTMLElement | null, match: { start: number; end: number } | null): void;
		/** Starts the project page against a host, or the native host when none is given. */
		bootProject(host?: ReaderHost): { dispose(): void };
	}
}
