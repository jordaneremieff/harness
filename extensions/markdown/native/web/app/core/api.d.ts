export {};
declare global {
	interface ReaderRange {
		start: number;
		end: number;
	}
	interface ReaderEdit extends ReaderRange {
		text: string;
		expected: string;
	}
	interface ReaderMappedBlock extends ReaderRange {
		key: string;
		type: string;
		html?: string;
		map?: [number, number, number, number][];
	}
	interface ReaderCoreHost {
		readonly capabilities: { returnFocus: boolean; windowChrome: string };
		on(type: string, handler: (message: unknown) => unknown): () => void;
		send(type: string, fields?: Record<string, unknown>): void;
		request(type: string, fields?: Record<string, unknown>): Promise<unknown>;
		dispose(): void;
	}
	interface ReaderCoreDocument {
		source: string;
		generation: number;
		presentation: string;
		base?: { presentation: string; generation: number };
		meta: {
			documentKey: string;
			capturedSource: boolean;
			/** Where the host keeps the document, or why it has no place yet. Absent from older hosts. */
			location?: ReaderLocation;
			[key: string]: unknown;
		};
		blocks: ReaderMappedBlock[];
		settings: { lock: "reading" | "writing"; [key: string]: unknown };
		/** Present when the host owns whole-document Source editing with explicit Save. */
		sourceEditor?: 1;
		[key: string]: unknown;
	}
	type ReaderLocation =
		| { kind: "file"; path: string; display: string }
		| { kind: "revision"; path: string; display: string; revision: number }
		| { kind: "none"; reason: string };
	interface ReaderCoreChange {
		threadId?: string;
		origin: "person" | "agent" | "history";
		id: string;
		operationId?: string;
		historyAction?: string | null;
		baseGeneration: number;
		generation: number;
		edits: ReaderEdit[];
	}
	interface ReaderHistoryRecord {
		id: string;
		origin: "person" | "agent";
		blockId: string | null;
		group: string;
		at: number;
		edits: ReaderEdit[];
		inverse: ReaderEdit[];
	}
	interface ReaderRedoRecord {
		operationId?: string;
		origin: "person" | "agent";
		blockId: string | null;
		steps: ReaderEdit[][];
		conflict?: string;
	}
	interface ReaderOperationResult {
		status: string;
		reason?: string;
		id?: string;
		range?: ReaderRange;
		origin?: string;
		operations?: string[];
		events?: { source: string; edits: ReaderEdit[]; inverse: ReaderEdit[] }[];
	}
	interface ReaderApplyOptions {
		threadId?: string;
		now?: number;
		blockId?: string | null;
		id?: string;
		groupMs?: number;
		baseGeneration?: number;
	}
	interface ReaderExactDocument {
		source: string;
		generation: number;
		active: ({ blockId: string | null } & ReaderRange) | null;
		composing: boolean;
		caretPresent: boolean;
		records: ReaderHistoryRecord[];
		redos: ReaderRedoRecord[];
		listeners: Set<(change: ReaderCoreChange) => void>;
		setActive(key: string | null, range: ReaderRange | null): void;
		heldRange(now?: number): ReaderRange | null;
		apply(edits: ReaderEdit[], origin: "person" | "agent", options?: ReaderApplyOptions): ReaderOperationResult;
		undo(block?: string | null): ReaderOperationResult | null;
		redo(block?: string | null): ReaderOperationResult | null;
		undoAgent(id: string): ReaderOperationResult;
		seal(): void;
	}
	interface ReaderLineMap {
		source: string;
		/** The line ending that new breaks take. */
		ending: string;
		/** Display offsets of each CRLF pair. */
		wide: number[];
		display: string;
		toSource(position: number): number;
		toSourceEdit(edit: { start: number; end: number; text: string }): ReaderEdit;
	}
	interface ReaderTextPoint {
		node: Node;
		offset: number;
	}
	interface ReaderCoreAPI {
		exact: {
			Doc: new (source: string, generation?: number) => ReaderExactDocument;
			LineMap: new (source: string, ending?: string) => ReaderLineMap;
			dominantEnding(source: string): string;
			diff(a: string, b: string): { start: number; end: number; text: string };
			overlaps(a: ReaderRange, b: ReaderRange): boolean;
			applyEdits(source: string, edits: ReaderEdit[]): { source: string; edits: ReaderEdit[]; inverse: ReaderEdit[] };
			mapEdits(edits: ReaderEdit[], through: ReaderEdit[]): ReaderEdit[];
			/** A point after ordered, non-overlapping edits. */
			through(position: number, edits: (ReaderRange & { text: string })[]): number;
			DesyncError: new (edit: ReaderEdit, found: string) => Error;
		};
		sourceModel: ReaderSourceModelAPI;
		find: { literal(query: string): (text: string) => ReaderRange[] };
		createController(
			host: ReaderCoreHost,
			options?: { document?: ReaderCoreDocument; now?: () => number },
		): ReaderController;
		createEditor(
			controller: ReaderController,
			root: HTMLElement,
			options?: { scroll?: HTMLElement; source?: ReaderSourceEditor },
		): ReaderEditor;
		createSourceEditor(controller: ReaderController, options?: ReaderSourceEditorOptions): ReaderSourceEditor;
		/** The layout of the Source highlight layer. */
		sourceLayout: {
			/** The start of each chunk, with the fenced-code state there. */
			boundaries(text: string): { start: number; code: boolean; lang: string }[];
			/** Display-only token kinds of one chunk. The tokens keep the exact characters. */
			/** `atStart` marks a chunk at the document start, where YAML front matter may open. */
			tokenize(chunk: string, code: boolean, atStart?: boolean, language?: string): { text: string; kind: string }[];
		};
	}
	interface ReaderSourceModelAPI {
		textNodes(root: Node): Text[];
		offset(root: Node, node: Node, offset: number): number | null;
		point(root: Node, offset: number): ReaderTextPoint;
		map(
			block: ReaderMappedBlock,
			source: string,
			element: HTMLElement,
		): { text: string; boundaries: (number | null)[] };
		sourceToDisplay(map: ReaderLineMap, position: number): number;
		tokens(text: string, type?: string): { text: string; kind: string }[];
	}
	interface ReaderClaim {
		claimId: string;
		ranges: ReaderRange[];
		label?: string;
		expiresAt: number;
	}
	interface ReaderHistoryDescription {
		origin: "person" | "agent";
		blockStart: number;
		operationId?: string;
	}
	interface ReaderAgentOperation {
		threadId?: string;
		operationId: string;
		unread: boolean;
		edits: { oldText: string; newText: string; start: number; end: number }[];
		conflicted: boolean;
	}
	interface ReaderSelection extends ReaderRange {
		text: string;
		anchor: number;
		focus: number;
	}
	interface ReaderNotice {
		tone: string;
		text: string;
		actions?: { id: string; label: string }[];
	}
	interface ReaderPageCommand {
		name: string;
		args?: Record<string, unknown>;
	}
	interface ReaderDocumentMetadata {
		presentation: string;
		previousDocumentKey: string;
		meta: ReaderCoreDocument["meta"];
	}
	interface ReaderSaveState {
		presentation: string;
		state: "saving" | "saved" | "retrying" | "conflict";
		/** True while the shown draft differs from its destination. Absent from a host that autosaves. */
		dirty?: boolean;
		revision?: number;
		detail?: string;
	}
	interface ReaderControllerEvents {
		saveState: ReaderSaveState;
		document: ReaderCoreDocument;
		documentMetadata: ReaderDocumentMetadata;
		blocks: ReaderMappedBlock[];
		lock: "reading" | "writing";
		claims: ReaderClaim[];
		state: Record<string, unknown>;
		hold: ReaderRange | null;
		active: ({ blockId: string | null } & ReaderRange) | null;
		beforeChange: ReaderCoreChange;
		change: ReaderCoreChange;
		agentChange: ReaderCoreChange;
		beforeBlocks: ReaderMappedBlock[];
		notice: ReaderNotice;
		error: unknown;
		ack: Record<string, unknown>;
		refused: unknown;
		command: ReaderPageCommand;
		settings: Record<string, unknown>;
		selection: ReaderSelection | null;
		link: { href: string | null; element: Element };
		view: null;
		history: { undo: ReaderHistoryDescription | null; redo: ReaderHistoryDescription | null };
		agentOperations: ReaderAgentOperation[];
	}
	interface ReaderController {
		readonly compositionTarget: EventTarget | null;
		/** True when the shown document declares the whole-document Source editor. */
		readonly sourceEditor: boolean;
		host: ReaderCoreHost;
		doc: ReaderExactDocument | null;
		payload: ReaderCoreDocument | null;
		blocks: ReaderMappedBlock[];
		lock: "reading" | "writing";
		claims: Map<string, ReaderClaim>;
		/** Milliseconds of typing pause before the rendered page follows; 0 renders at the next frame. */
		renderPause: number;
		agentOperations: Map<string, ReaderAgentOperation>;
		markRead(id: string): void;
		nextHistory(): { undo: ReaderHistoryDescription | null; redo: ReaderHistoryDescription | null };
		on<K extends keyof ReaderControllerEvents>(
			type: K,
			handler: (detail: ReaderControllerEvents[K]) => void,
		): () => void;
		emit<K extends keyof ReaderControllerEvents>(type: K, detail: ReaderControllerEvents[K]): void;
		replace(payload: ReaderCoreDocument): boolean;
		setLock(lock: "reading" | "writing"): void;
		change(edits: ReaderEdit[], options?: { blockId?: string | null; now?: number }): ReaderOperationResult;
		undo(): ReaderOperationResult | null | undefined;
		redo(): ReaderOperationResult | null | undefined;
		undoAgent(id: string): ReaderOperationResult | undefined;
		activate(key: string | null): void;
		/** Holds a passage of the whole document, or frees it with null. */
		hold(range: ReaderRange | null): void;
		state(patch?: Record<string, unknown>): void;
		pickImage(range: ReaderRange): Promise<boolean>;
		requestRender(): void;
		dispose(): void;
	}
	interface ReaderSourceMatch {
		/** The key of the rendered block that holds the match. */
		key: string;
		/** Offsets in the display text of the Source field. */
		start: number;
		end: number;
		/** The exact offsets in the document source. */
		sourceStart: number;
		sourceEnd: number;
	}
	interface ReaderSourceEditorOptions {
		section?: HTMLElement;
		input?: HTMLTextAreaElement;
		layer?: HTMLElement;
	}
	/** The whole-document Source surface: one native text field over a display-only highlight layer. */
	interface ReaderSourceEditor {
		readonly capable: boolean;
		readonly shown: boolean;
		readonly composing: boolean;
		/** The whole source as one display text, where each line break is one unit. */
		text(): string;
		/** The scroll position of the field, in pixels. */
		scrollTop: number;
		/** Selects the whole source. */
		selectAll(): boolean;
		/** Opens Source. */
		show(): boolean;
		/** Returns to Read. False while a composition runs. */
		hide(): boolean;
		setShown(shown: boolean): boolean;
		/** The selection of the field in source UTF-16, or null for a caret, a composition or Read. */
		selection(): ReaderSelection | null;
		/** The caret, or the start of the selection, in source UTF-16. */
		position(): number | null;
		/** The source offset of the first visible line. */
		topOffset(): number;
		/** The top edge of the visible area of the field, in client pixels. */
		viewTop(): number;
		/** Selects an exact source range. It scrolls only for a jump or when the range is out of view. */
		reveal(range: ReaderRange, options?: { centre?: boolean; top?: boolean; keep?: boolean }): boolean;
		/** The client rectangle of an exact source range, measured in the highlight layer. */
		bounds(range: ReaderRange): DOMRect | null;
		find(query: string): ReaderSourceMatch[];
		markFind(matches: ReaderSourceMatch[], current: ReaderSourceMatch | null): void;
		/** Shows the passages that an agent claimed. */
		markClaims(ranges: ReaderRange[]): void;
		/** Frees the held passage and keeps Source open, until the next key, pointer or input. */
		release(): boolean;
		dispose(): void;
	}
	interface ReaderEditor {
		open(
			key: string,
			point?: { x: number; y: number } | number,
			options?: { oneOff?: boolean; selection?: ReaderRange },
		): boolean;
		close(): boolean;
		releaseHold(): boolean;
		dispose(): void;
		selection(): ReaderSelection | null;
		replaceSelection(text: string): boolean;
		/** Inserts plain text at the caret or over the selection, as the paste key does. */
		paste(text: string): boolean;
		/** Removes the selection as the cut key does and returns its text, or null. */
		cut(): string | null;
		hasCaret(): boolean;
		format(command: string | { command: string; level?: number }): boolean;
		toggleTask(key: string, offset?: number): boolean;
		index(): {
			key: string;
			text: string;
			start: number;
			end: number;
			ranges: (start: number, end: number) => Range[];
		}[];
		find(query: string): { key: string; start: number; end: number; ranges: Range[] }[];
		highlight(name: string, ranges: Range[]): void;
		restyles: number;
	}
}
