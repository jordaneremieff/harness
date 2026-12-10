/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
export {};

declare global {
	interface ReaderHeading {
		level: number;
		text: string;
		anchor: string;
		start: number;
	}
	interface ReaderKey {
		key: string;
		metaKey?: boolean;
		altKey?: boolean;
		ctrlKey?: boolean;
		shiftKey?: boolean;
		isComposing?: boolean;
	}
	interface ReaderUICommand {
		name: string;
		args?: Record<string, unknown>;
	}
	type ReaderAskState =
		| "draft"
		| "sending"
		| "sent"
		| "admitted"
		| "working"
		| "answered"
		| "unanswered"
		| "failed"
		| "unknown";
	interface ReaderPromptVersion {
		documentKey: string;
		presentation: string;
		generation: number;
	}
	interface ReaderParkedComment {
		comment?: ReaderComment;
		text: string;
		index: number;
		authoredRevision?: number;
	}
	interface ReaderAskDocument {
		parked?: ReaderParkedComment[];
		documentKey: string;
		digest?: string;
		threads: ReaderThread[];
		comments: ReaderComment[];
		overall: string;
		overallRevision?: number;
		current: ReaderThread | null;
		visible: boolean;
		heldThread: ReaderThread | null;
	}
	interface ReaderAskDelivery {
		owner: ReaderAskDocument;
		thread: ReaderThread;
		message: ReaderAskMessage;
	}
	interface ReaderAskSessions {
		moveUnsent(previous: ReaderAskDocument, next: ReaderAskDocument): void;
		readonly shown: ReaderAskDocument;
		show(key: string, source: string, digest?: string): ReaderAskDocument;
		change(edits: ReaderEdit[], source: string): void;
		render(view: ReaderPassageView): boolean;
		snapshot(owner: ReaderAskDocument, parkedOnly?: boolean): ReaderReviewDraft | undefined;
		restoreRanges(owner: ReaderAskDocument): void;
		trackReview(owner: ReaderAskDocument, id: string, seed: ReaderComment): ReaderComment;
		register(owner: ReaderAskDocument, thread: ReaderThread, message: ReaderAskMessage): void;
		delivery(requestId: string, threadId: string): ReaderAskDelivery | undefined;
		packet(thread: ReaderThread, message: ReaderAskMessage, version: ReaderPromptVersion): Record<string, unknown>;
		releasePacket(message: ReaderAskMessage): void;
		forget(message: ReaderAskMessage): void;
	}
	interface ReaderAskMessage {
		authoredRevision?: number;
		requestId: string;
		text: string;
		state: ReaderAskState;
		detail?: string;
		retryable?: boolean;
	}
	interface ReaderPassageView {
		/** All native blocks for this exact source. An unavailable paragraph map cannot establish uniqueness. */
		blocks: readonly ReaderMappedBlock[];
		map?(block: ReaderMappedBlock): ReturnType<ReaderSourceModelAPI["map"]> | undefined;
	}
	interface ReaderPassageAnchor {
		/** Exact native heading source from outermost to innermost; absent without a unique section. */
		headings?: string[];
		rendered?: { before: string; text: string; after: string };
		text: string;
		/** Each context identified only this occurrence when the passage was selected. */
		contexts: { before: string; after: string }[];
	}
	/**
	 * Lines of code that a comment is on: one side of a file as Files shows it or of a comparison,
	 * its digest when the lines were chosen, and their exact text with up to two lines around them.
	 */
	interface ReaderCodeAnchor {
		subject: "file" | "compare";
		compare?: ProjectCompare;
		path: string;
		/** The earlier path of a renamed file, for the old side. */
		oldPath?: string;
		/**
		 * "both" covers rows of both sides of a comparison: `lines`, `digest`, `before` and `after`
		 * are the new side's, `oldLines` and `oldDigest` the old side's, and the quote is the rows
		 * with their signs.
		 */
		side: "old" | "new" | "file" | "both";
		digest: string;
		oldDigest?: string;
		lines: [number, number];
		oldLines?: [number, number];
		/** UTF-16 offsets of the quote in the "\n"-joined text of the lines, when it is part of them. */
		part?: [number, number];
		quote: string;
		before: string;
		after: string;
	}
	/** A question about a whole file as it is now, or about its changes in a comparison. */
	interface ReaderAskAbout {
		subject: "file" | "compare";
		compare?: ProjectCompare;
		path: string;
		oldPath?: string;
	}
	interface ReaderComment {
		anchorDigest?: string;
		authoredRevision?: number;
		text: string;
		quote?: string;
		sourceAnchor?: ReaderPassageAnchor;
		range?: ReaderRange;
		/** A comment on code has these lines in place of a passage. */
		code?: ReaderCodeAnchor;
	}
	type ReaderCommentState = "open" | "closed";
	interface ReaderReviewComment {
		commentId: string;
		threadId: string;
		ordinal: number;
		kind: "question" | "annotation" | "overall";
		anchorDigest?: string;
		passageAnchor?: ReaderPassageAnchor;
		text: string;
		quote?: string;
		sourceAnchor?: string;
		start?: number;
		end?: number;
		madeOnRevision?: number;
		code?: ReaderCodeAnchor;
		about?: ReaderAskAbout;
		commentState: ReaderCommentState;
		version: number;
	}
	type ReaderReviewReadState = "pending" | "ready" | "failed";
	interface ReaderReviewCollection {
		readonly rows: ReadonlyMap<string, ReaderReviewComment>;
		readonly privateOnly: boolean;
		readonly readState: ReaderReviewReadState;
		refresh(): Promise<void>;
		set(row: ReaderReviewComment, state: ReaderCommentState): Promise<void>;
		dispose(): void;
	}
	interface ReaderThread {
		authoredRevision?: number;
		draftRevision?: number;
		threadId: string;
		quote?: string;
		sourceAnchor?: ReaderPassageAnchor;
		range?: ReaderRange;
		pendingComment?: ReaderComment;
		comments?: ReaderComment[];
		/** The overall comment that a sent batch carried with its comments. */
		overall?: string;
		/** A question on lines of code, or about a whole file or its changes. */
		code?: ReaderCodeAnchor;
		about?: ReaderAskAbout;
		/** Opened to add a comment: Add to batch is its first action. */
		comment?: boolean;
		draft: string;
		messages: ReaderAskMessage[];
	}
	interface ReaderDiffPart {
		kind: "same" | "removed" | "added";
		text: string;
	}
	interface ReaderMenuTarget {
		area: "document" | "input" | "other";
		selection: boolean;
		block: boolean;
		link?: { internal: boolean };
		/** A pending comment or an asked question marks the clicked text. */
		annotation?: "comment" | "question";
		image: boolean;
		imageAlt: boolean;
		code: boolean;
		table: boolean;
		inputSelection: boolean;
		inputEditable: boolean;
	}
	interface ReaderMenuEntry {
		id: string;
		label: string;
		key: string;
		enabled: boolean;
		separator?: boolean;
	}
	interface ReaderMenuContext {
		point: { x: number; y: number };
		target: ReaderMenuTarget;
		input: HTMLInputElement | HTMLTextAreaElement | null;
		selection: ReaderSelection | null;
		block: HTMLElement | null;
		link: HTMLAnchorElement | null;
		image: HTMLElement | null;
	}
	/** Where a context menu opens, and the text field it acts on. */
	interface ReaderMenuPlace {
		point: { x: number; y: number };
		input: HTMLInputElement | HTMLTextAreaElement | null;
	}
	interface ReaderMenuOptions<C extends ReaderMenuPlace> {
		app: HTMLElement;
		/** A scroll of any of these closes the menu. */
		scrollers: EventTarget[];
		/** What a secondary click on a target addresses; null opens no menu. */
		describe(target: Element, x: number, y: number): C | null;
		items(context: C): ReaderMenuEntry[];
		run(id: string, context: C): void | Promise<void>;
		opened?(): void;
	}
	interface ReaderContextMenu {
		isOpen(): boolean;
		close(): boolean;
		dispose(): void;
	}
	interface ReaderUILogic {
		contextMenuItems(target: ReaderMenuTarget): ReaderMenuEntry[];
		menuPlacement(
			point: { x: number; y: number },
			size: { width: number; height: number },
			pane: { width: number; height: number },
		): { left: number; top: number; maxHeight: number };
		stripPlacement(
			selection: { top: number; bottom: number; left: number; right: number },
			strip: { width: number; height: number },
			pane: { width: number; height: number; top: number },
		): { left: number; top: number; side: "above" | "below" };
		cardPlacement(
			anchor: { top: number; bottom: number; left: number },
			card: { width: number; height: number; minHeight?: number },
			pane: { width: number; height: number; top: number },
		): { left: number; top: number; maxHeight: number; side: "below" | "above" | "over" };
		keyCommand(key: ReaderKey, context: { input: boolean }): ReaderUICommand | null;
		findStatus(count: number, index: number): string;
		/** The heading at a reading line: the last whose top is at or above it, else the first; -1 without any. */
		currentHeading(count: number, top: (index: number) => number, threshold: number): number;
		promptTransition(old: ReaderAskState, next: ReaderAskState): ReaderAskState;
		promptLabel(state: ReaderAskState): string;
		capturePassage(
			source: string,
			range?: ReaderRange,
			view?: ReaderPassageView,
			quote?: string,
		): ReaderPassageAnchor | undefined;
		reanchorPassage(
			source: string,
			anchor?: ReaderPassageAnchor,
			view?: ReaderPassageView,
			within?: ReaderRange,
		): ReaderRange | undefined;
		diffWords(oldText: string, newText: string): ReaderDiffPart[] | null;
		changeContext(
			source: string,
			span: ReaderRange,
			edit: ReaderRange & { oldText: string; newText: string },
		): { prefix: string; suffix: string } | null;
	}
	/** The page zoom that the host reports: the level as a fraction (1 is 100%) and the steps left. */
	interface ReaderZoom {
		level: number;
		canIn: boolean;
		canOut: boolean;
	}
	interface ReaderUIHelpers {
		/** The Smaller, level and Bigger controls of the page zoom; each control asks the host for a step. */
		zoomRow(state: ReaderZoom, step: (step: 1 | -1 | 0) => void): HTMLElement;
		/** Shows a zoom state in the zoom row under root. */
		showZoom(root: ParentNode, state: ReaderZoom): void;
		/** The bottom of the command bar and the place line below it, in client coordinates. */
		chromeBottom(): number;
		/** Shows a path in the room its line leaves: folders give way first, the file name last. */
		fitPath(path: HTMLElement, head?: string, tail?: string): void;
		/** Sets --place-h on #app to the place line's height, which --bar-h adds to the bar's. */
		holdPlaceLine(line: HTMLElement): void;
		element<K extends keyof HTMLElementTagNameMap>(
			tag: K,
			attrs?: Record<string, string>,
			...children: (Node | string | null | undefined)[]
		): HTMLElementTagNameMap[K];
		icon(name: string): SVGSVGElement;
		keys(combination: string): string;
		button(
			label: string,
			icon: string,
			action: () => void,
			options?: { iconOnly?: boolean; key?: string; className?: string },
		): HTMLButtonElement;
		get<T extends HTMLElement = HTMLElement>(selector: string): T;
		clear(el: Element): void;
	}
	interface ReaderUIContext {
		host: ReaderCoreHost;
		controller: ReaderController;
		reading: ReaderReadingView;
		app: HTMLElement;
		page: HTMLElement;
		doc: HTMLElement;
		headings(): ReaderHeading[];
		command(name: string, args?: Record<string, unknown>): void;
		hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
		notice(text: string, tone?: string, actions?: { label: string; run: () => void }[], id?: string): void;
		removeNotice(id: string): void;
		toast(text: string, action?: { label: string; run: () => void }): void;
		onMenuOpen?(): void;
		clearSelection?(): void;
		/** Shows the document text that holds a node before a find match there comes into view. */
		reveal?(node: Node): void;
		/** The kind of mark at a point of the page, if a comment or a question marks the text there. */
		annotationAt?(x: number, y: number): "comment" | "question" | null;
		/** The whole-document Source surface. */
		source: ReaderSourceEditor;
		/** The standing of the shown document in the Library, and Keep and Move to Trash. */
		standing?: ReaderStandingUI;
		/** Turns the active preview tab into an ordinary tab when an action originates in the document view. */
		promotePreview?(): void;
	}
	interface ReaderStandingUI {
		/** The standing of the shown stored document, or null for a draft or a local file. */
		current(): LibraryStanding | null;
		/** Keep the document, or take it out of Kept. */
		keep(): void;
		/** Move the document to Trash, or Restore it from Trash. */
		trash(): void;
		dispose(): void;
	}
	type ReaderPosition = { blockStart: number; offsetY: number; scrollTop: number };
	/** The parts of the page that its document commands act on. */
	type ReaderCommandParts = {
		controller: ReaderController;
		reading: ReaderReadingView;
		source: ReaderSourceEditor;
		sourceUI: ReaderSourceUI;
		navigation: ReaderNavigation;
		views: ReaderViewsUI;
		ask: ReaderAskUI;
		editField(name: "undo" | "redo"): boolean;
		notice(text: string, tone?: string, actions?: { label: string; run: () => void }[], id?: string): void;
		toast(text: string, action?: { label: string; run: () => void }): void;
		hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
		textField(): HTMLInputElement | HTMLTextAreaElement | null;
		doc: HTMLElement;
		copyPassage(): void;
		closeTopLayer(): boolean;
		standing: ReaderStandingUI;
		toggleExplorer?(): void;
		keepLibrary?(): boolean;
		trashLibrary?(): boolean;
	};
	interface ReaderLocationUI {
		/** True when the shown document reports its place. */
		present(): boolean;
		/** Option+Command+C, the key of Copy path. */
		matches(event: KeyboardEvent): boolean;
		/** Copies the absolute path through the host. A document without a place shows its reason. */
		copy(): Promise<void>;
		/** Reads the place again from the metadata of the shown document. */
		refresh(): void;
		dispose(): void;
	}
	interface ReaderSourceUI {
		/** Undefined until the host reports the unsaved state of the shown document. */
		readonly dirty: boolean | undefined;
		/** Passes between Read and Source. Without an argument it toggles. */
		toggle(shown?: boolean): boolean;
		/** Opens Source. An exact source range comes into view and is selected. */
		edit(range?: ReaderRange): boolean;
		/** The one command that writes the destination of the draft. */
		save(): Promise<void>;
		/** Shows the Save state of the host. */
		saved(message: ReaderSaveState): void;
		/** Starts a new document without a known Save state. */
		reset(): void;
		/** Aligns the controls with the shown surface. */
		sync(): void;
		dispose(): void;
	}
	interface ReaderCodeViews {
		/** Adds the controls of new code blocks and applies each block's chosen view. */
		decorate(): void;
		reveal(node: Node): void;
		/** Copies the code of the block at an element; false when no fenced block holds it. */
		copy(target: Element): boolean;
		dispose(): void;
	}
	interface ReaderNavigation {
		rebuild(): void;
		updateCurrent(): void;
		find(args?: Record<string, unknown>): void;
		closeFind(): boolean;
		findNext(delta: number): void;
		refreshFind(): void;
		replace(): void;
		jump(start: number): void;
		jumpElement(el: Element): void;
		/** The reading position: the first passage in view and the scroll offset of the page. */
		where(): ReaderPosition;
		/** Brings a passage to the top of the page. It does not add a step to the reading history. */
		place(position: { blockStart: number; offsetY: number }): boolean;
		back(forward?: boolean): void;
		dispose(): void;
	}
	interface ReaderAskUI {
		noteHeld(): void;
		letAgentChange(): void;
		/** The kind of mark at a point of the page: a pending comment or a question already asked. */
		annotationAt(x: number, y: number): "comment" | "question" | null;
		/** Opens the card of the mark at a point; false when no mark is there. */
		openAt(x: number, y: number): boolean;
		open(selection?: ReaderSelection | null): void;
		close(): boolean;
		refresh(): void;
		showChanges(id?: string): void;
		dispose(): void;
	}
	interface ReaderViewsUI {
		menu(): void;
		appearance(): void;
		open(): void;
		show(kind: string, args?: Record<string, unknown>): void;
		close(): boolean;
		imageZoom(mode: string): void;
		dispose(): void;
	}
	interface ReaderUI {
		command(name: string, args?: Record<string, unknown>): void;
		dispose(): void;
	}
	interface ReaderCoreAPI {
		createNativeHost(): ReaderCoreHost;
		setRenderedHTML(element: HTMLElement, html: string): void;
		uiLogic: ReaderUILogic;
		uiDOM: ReaderUIHelpers;
		reviewMarkRange(
			sessions: ReaderAskSessions,
			owner: ReaderAskDocument,
			row: ReaderReviewComment,
		): ReaderRange | undefined;
		createReviewCollection(
			host: ReaderCoreHost,
			key: () => string | null,
			changed: () => void,
			warn: (text: string) => void,
		): ReaderReviewCollection;
		createNavigation(context: ReaderUIContext, options?: { closeDrawer?(): boolean }): ReaderNavigation;
		createAskUI(context: ReaderUIContext, navigation: ReaderNavigation): ReaderAskUI;
		createAskSessions(): ReaderAskSessions;
		flushReviewDrafts(): Promise<boolean>;
		createViewsUI(
			context: ReaderUIContext,
			navigation: ReaderNavigation,
			options?: { focusLibrary?(): void },
		): ReaderViewsUI;
		/** Undo and Redo of each text field of a page, apart from WebKit's single page history. */
		createFieldHistory(): {
			/** Records the state before an edit of a field; typing runs coalesce into one step. */
			record(field: HTMLInputElement | HTMLTextAreaElement, inputType: string): void;
			step(field: HTMLInputElement | HTMLTextAreaElement, name: "undo" | "redo"): void;
		};
		createMenu<C extends ReaderMenuPlace>(options: ReaderMenuOptions<C>): ReaderContextMenu;
		createContextMenu(
			context: ReaderUIContext,
			run: (id: string, context: ReaderMenuContext) => void | Promise<void>,
		): ReaderContextMenu;
		createCodeViews(context: ReaderUIContext, options?: { onChange?(): void }): ReaderCodeViews;
		createUI(
			host: ReaderCoreHost,
			controller: ReaderController,
			reading: ReaderReadingView,
			source: ReaderSourceEditor,
		): ReaderUI;
		createSourceUI(context: ReaderUIContext, navigation: ReaderNavigation, status: HTMLElement): ReaderSourceUI;
		createLocationUI(context: ReaderUIContext, dirty: () => boolean | undefined): ReaderLocationUI;
		createStandingUI(context: ReaderUIContext): ReaderStandingUI;
		createCommands(parts: ReaderCommandParts): (name: string, args?: Record<string, unknown>) => void;
		boot(host?: ReaderCoreHost): {
			host: ReaderCoreHost;
			source: ReaderSourceEditor;
			controller: ReaderController;
			reading: ReaderReadingView;
			ui: ReaderUI;
			dispose(): void;
		};
	}
}
