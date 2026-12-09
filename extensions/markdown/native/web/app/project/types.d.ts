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
		shownPath(): string | undefined;
		changedPaths(): Set<string>;
		hunk(direction: 1 | -1): void;
		file(direction: 1 | -1): void;
		openInFiles(): void;
	}
	interface ReaderCoreAPI {
		projectModel: ProjectModelAPI;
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
