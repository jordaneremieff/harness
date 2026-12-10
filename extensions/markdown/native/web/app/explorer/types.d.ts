export {};

declare global {
	type ExplorerSection = "files" | "changes" | "library" | "contents";
	type PaneTabKind = "published" | "response" | "file" | "scratchpad" | "copy" | "local-file" | "code" | "comparison";
	interface PaneTabPayload {
		id: string;
		kind: PaneTabKind;
		title: string;
		dirty: boolean;
		active: boolean;
		preview: boolean;
		documentId?: string;
		path?: string;
		filePath?: string;
		repositoryPath?: string;
		compare?: ProjectCompare;
	}
	interface PaneRoot {
		path: string;
		display: string;
		git: boolean;
	}
	interface PaneMessage {
		tabs: PaneTabPayload[];
		root: PaneRoot;
		explorerAvailable: boolean;
	}
	interface ExplorerFilesState {
		filter: string;
		toggled: string[];
		collapsed: string[];
		loaded: string[];
	}
	interface ExplorerChangesState {
		compare: ProjectCompare | null;
		filter: string;
		toggled: string[];
		collapsed: string[];
	}
	interface ExplorerLibraryState {
		scope: LibraryScope;
		sort: LibrarySort;
		filter: string;
		selected: string[];
	}
	interface ExplorerState {
		open: boolean;
		width: number;
		section: ExplorerSection;
		files: ExplorerFilesState;
		changes: ExplorerChangesState;
		library: ExplorerLibraryState;
	}
	interface ExplorerFilesSection {
		ensure(): Promise<void>;
		refresh(): Promise<void>;
		reset(): void;
		setChanged(paths: Set<string>): void;
		setActivePath(path: string | undefined): void;
		state(): ExplorerFilesState;
		applyState(next: ExplorerFilesState): void;
		focusList(): void;
		focusFilter(text?: string): void;
		redraw(): void;
		dispose(): void;
	}
	interface ExplorerChangesSection {
		ensure(): Promise<void>;
		refresh(force?: boolean): Promise<void>;
		checkToken(): Promise<void>;
		reset(): void;
		onGitChange(): void;
		reloadIfPending(): Promise<void>;
		setCompare(next: ProjectCompare): void;
		setActive(tab: PaneTabPayload | undefined): void;
		changedPaths(): Set<string>;
		resolvedCompare(): ProjectCompare | null;
		tree(): ProjectTree | null;
		terms(): string[];
		isReviewed(path: string): boolean;
		setReviewed(path: string, reviewed: boolean): Promise<void>;
		redraw(): void;
		state(): ExplorerChangesState;
		applyState(next: ExplorerChangesState): void;
		focusList(): void;
		focusFilter(text?: string): void;
		dispose(): void;
	}
	interface ExplorerLibrarySection {
		ensure(): Promise<void>;
		refresh(): Promise<void>;
		checkCounts(): Promise<void>;
		reset(): void;
		setActiveTab(tab: PaneTabPayload | undefined): void;
		state(): ExplorerLibraryState;
		applyState(next: ExplorerLibraryState): void;
		hasFocus(): boolean;
		keepSelected(): void;
		trashSelected(): void;
		selectAll(): boolean;
		focusList(): void;
		focusFilter(text?: string): void;
		dispose(): void;
	}
	interface ExplorerController {
		readonly state: ExplorerState;
		readonly root: PaneRoot | null;
		readonly available: boolean;
		readonly files: ExplorerFilesSection;
		readonly changes: ExplorerChangesSection;
		readonly library: ExplorerLibrarySection;
		toggle(): void;
		focus(section: ExplorerSection): void;
		closeDrawer(): boolean;
		applySettings(patch: Record<string, unknown>): void;
		focusFilter(text?: string): void;
		onTabChange(tab: PaneTabPayload | undefined): void;
		dispose(): void;
	}
	interface ExplorerOptions {
		host: ReaderHost;
		app: HTMLElement;
		hasContents?: boolean;
		toast(text: string, action?: { label: string; run: () => void }): void;
		notice(text: string, tone?: string, actions?: { label: string; run: () => void }[], id?: string): void;
		removeNotice?(id: string): void;
		hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
		commentCount?(path: string): number;
		onChangedPaths?(paths: Set<string>): void;
		onSync?(open: boolean, available: boolean): void;
		onFocusReturn?(): void;
		onContentsFocus?(): void;
	}
	interface ReaderTabsUI {
		update(tabs: PaneTabPayload[], explorerAvailable: boolean): void;
		syncExplorer(open: boolean, available: boolean): void;
		dispose(): void;
	}
	interface ReaderCoreAPI {
		createTabs(options: {
			host: ReaderHost;
			hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
			onToggleExplorer(): void;
		}): ReaderTabsUI;
		createExplorerFiles(ctx: {
			model: ProjectModelAPI;
			request<T>(type: string, fields?: Record<string, unknown>): Promise<T>;
			hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
			closeDrawer(): void;
			commentCount?(path: string): number;
			onStateChange(immediate?: boolean): void;
		}): ExplorerFilesSection;
		createExplorerChanges(ctx: {
			model: ProjectModelAPI;
			request<T>(type: string, fields?: Record<string, unknown>): Promise<T>;
			hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
			toast(text: string, action?: { label: string; run: () => void }): void;
			closeDrawer(): void;
			rootGit(): { ready: boolean; available: boolean; reason?: string };
			commentCount?(path: string): number;
			onChangedPaths?(paths: Set<string>): void;
			onStateChange(immediate?: boolean): void;
		}): ExplorerChangesSection;
		createExplorerLibrary(ctx: {
			host: ReaderHost;
			hostCommand(name: string, args?: Record<string, unknown>): Promise<unknown>;
			toast(text: string, action?: { label: string; run: () => void }): void;
			notice(text: string, tone?: string, actions?: { label: string; run: () => void }[], id?: string): void;
			removeNotice?(id: string): void;
			closeDrawer(): void;
			narrow(): boolean;
			onStateChange(immediate?: boolean): void;
		}): ExplorerLibrarySection;
		createExplorer(options: ExplorerOptions): ExplorerController;
	}
}
