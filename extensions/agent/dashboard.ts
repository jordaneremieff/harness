/**
 * Efforts below the ordinary session's transcript, in the editor's place, as the other operator
 * views open. The view owns the rows between the title on the top rule and the key row on the last;
 * a contact thread opens in the Agent app's Threads.
 */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	type KeybindingsManager,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { Inspector } from "./inspector.ts";
import { actionControl, KeyRow, type Control } from "./key-row.ts";
import { HitMap } from "./view-hits.ts";
import { keyInput, keyMatches, MORE_CHORD, MORE_KEY } from "./view-keys.ts";
import { ReaderView } from "./view-reader.ts";
import { plainLine, plainText } from "./view-text.ts";
import { clamp, fitLine, MAX_ROSTER_COLUMNS, MIN_ROSTER_COLUMNS } from "./dashboard-layout.ts";
import type { Collaborate } from "./thread-data.ts";
import type { EffortAwareness } from "./effort-awareness.ts";
import { EffortView } from "./effort-view.ts";

export interface DashboardResult {
	text: string;
	receipt?: string;
	sessionId?: string;
}

export interface DashboardOperations {
	efforts(): Promise<EffortAwareness>;
	messageEffort?(id: string, text: string): Promise<DashboardResult>;
	observeEffort?(id: string): Promise<string>;
	collaborate?: Collaborate;
	/** Open Threads in the Agent app, on one thread when named. */
	openThreads(threadId?: string): Promise<void>;
}

/**
 * Rows of the view in ordinary Pi: most of the window with transcript rows kept above it, as the
 * other operator views take; expanded, all but four rows.
 */
export function dashboardRows(terminalRows: number, expanded: boolean): number {
	const rows = Math.max(10, Math.floor(terminalRows));
	if (expanded) return Math.max(10, rows - 4);
	return Math.max(10, Math.min(rows - 6, Math.round(rows * 0.6)));
}

/** The key that gives the view most of the window, and again its usual share. */
const VIEW_SIZE_KEY = "z";
/** The view needs this many columns and rows; a smaller one asks for a larger window. */
const MIN_VIEW_COLUMNS = 60;
const MIN_VIEW_ROWS = 10;
/** From this width the list sits beside the reading pane, with this share of the width. */
const WIDE_COLUMNS = 100;
const LIST_SHARE = 0.3;
/** The reading pane beside the list keeps at least this many columns. */
const MIN_PANE_COLUMNS = 60;
/** Efforts under its title on the top rule. */
export class AgentDashboard implements Component, Focusable {
	focused = true;
	/** In fullscreen mode Pi gives PageUp and PageDown to the transcript unless the focused component takes them. */
	readonly capturesViewportInput = true;
	private readonly efforts: EffortView;
	private readonly hits = new HitMap();
	private readonly footer = new KeyRow();
	private menuTop = 0;
	private expanded = false;
	private closed = false;
	private readonly offRoster: () => void;
	private readonly tui: TUI;
	private readonly theme: Theme;

	constructor(input: {
		tui: TUI;
		theme: Theme;
		keys: KeybindingsManager;
		done: () => void;
		subscribeRoster(listener: () => void): () => void;
		operations: DashboardOperations;
	}) {
		this.tui = input.tui;
		this.theme = input.theme;
		const operations = input.operations;
		this.offRoster = input.subscribeRoster(() => void this.efforts.refresh());
		const openThreads = (threadId?: string) => {
			void operations.openThreads(threadId).catch(() => undefined);
			return "The Agent app shows Threads.";
		};
		this.efforts = new EffortView({
			tui: this.tui,
			theme: this.theme,
			keys: input.keys,
			efforts: operations.efforts,
			messageEffort: operations.messageEffort,
			observeEffort: operations.observeEffort,
			collaborate: operations.collaborate,
			openContact: (threadId) => openThreads(threadId),
			openThreads: () => openThreads(),
			onBack: () => input.done(),
			redraw: () => this.redraw(),
		});
		this.efforts.open();
	}

	private redraw(): void {
		if (!this.closed) this.tui.requestRender();
	}

	private editing(): boolean {
		return this.efforts.editing();
	}

	handleInput(data: string): void {
		if (this.closed) return;
		if (this.footer.menuShown) this.footer.menuInput(data);
		else if (!this.editing() && keyMatches(data, VIEW_SIZE_KEY)) {
			this.expanded = !this.expanded;
			this.hits.clear();
		} else if (this.footer.hasMore && keyMatches(data, MORE_CHORD)) this.footer.toggleMenu();
		else if (!this.editing() && keyMatches(data, MORE_KEY) && this.footer.hasMore) this.footer.toggleMenu();
		else this.efforts.handleInput(data);
		this.redraw();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.closed) return undefined;
		const result = this.hits.handle(event);
		if (result) {
			// A click the view accepted above an open More menu closes the menu.
			if (this.footer.menuShown && event.type === "click" && event.y < this.menuTop) this.footer.closeMenu();
			this.redraw();
			return result;
		}
		if (event.y === 0 || event.y >= event.height - 1) return undefined;
		return this.efforts.handleMouse({ ...event, height: event.height - 1 });
	}

	render(width: number): string[] {
		const height = Math.max(1, Math.min(this.tui.terminal.rows, dashboardRows(this.tui.terminal.rows, this.expanded)));
		this.hits.begin(width, height);
		if (width < MIN_VIEW_COLUMNS || height < MIN_VIEW_ROWS)
			return Array.from({ length: height }, (_, row) =>
				fitLine(row === 0 ? `Make the window larger (${MIN_VIEW_COLUMNS}×${MIN_VIEW_ROWS}). Esc leaves.` : "", width),
			);
		// A wide view puts the list beside the reading pane; a narrower one gives the list the whole width.
		const listWidth =
			width >= WIDE_COLUMNS
				? clamp(
						Math.floor(width * LIST_SHARE),
						MIN_ROSTER_COLUMNS,
						Math.min(MAX_ROSTER_COLUMNS, width - 1 - MIN_PANE_COLUMNS),
					)
				: width;
		const lines = [this.heading(width), ...this.efforts.render(width, height - 1, listWidth).slice(1)];
		const body = Array.from({ length: height - 1 }, (_, row) => fitLine(lines[row] ?? "", width));
		const footer = this.renderFooter(width, height - 1);
		if (this.footer.menuShown) this.overlayMenu(body, width, height);
		return [...body, fitLine(footer, width)];
	}

	/** The view's title on the top rule, bold in the accent colour. */
	private heading(width: number): string {
		const rule = (text: string) => this.theme.fg("borderMuted", text);
		const title = " Efforts ";
		return fitLine(
			`${rule("─")}${this.theme.bold(this.theme.fg("accent", title))}${rule("─".repeat(Math.max(0, width - 1 - visibleWidth(title))))}`,
			width,
		);
	}

	private renderFooter(width: number, y: number): string {
		const own = this.efforts.footer();
		const { controls, menu } = this.footer.menuShown
			? { controls: KeyRow.menuControls(this.footer, (key) => this.sendKey(key)), menu: [] }
			: this.withViewSize(own);
		return this.footer.render(controls, width, this.theme, this.hits, y, 0, menu, this.editing());
	}

	/** The view's size control sits on the row before the way out. */
	private withViewSize(footer: { controls: Control[]; menu: Control[] }): { controls: Control[]; menu: Control[] } {
		if (this.editing()) return footer;
		const control = actionControl(
			{
				id: "size",
				label: this.expanded ? "Shrink view" : "Expand view",
				key: VIEW_SIZE_KEY,
				short: this.expanded ? "shrink" : "expand",
				primary: true,
				description: this.expanded
					? "Give the conversation above more room again"
					: "Most of the window, with a few transcript rows kept",
				run: () => undefined,
			},
			() => {
				this.expanded = !this.expanded;
				this.hits.clear();
			},
			2,
		);
		if (!control) return footer;
		const controls = [...footer.controls];
		const out = controls.findIndex((item) => item.keys.includes("escape"));
		controls.splice(out < 0 ? controls.length : out, 0, control);
		return { controls, menu: footer.menu };
	}

	/** The open More menu over the rows above the footer; clicks inside it never reach the view below. */
	private overlayMenu(body: string[], width: number, height: number): void {
		const rows = Math.min(height - 2, Math.max(2, this.footer.menuRows));
		const y0 = height - 1 - rows;
		this.menuTop = y0;
		const menuHits = new HitMap();
		menuHits.begin(width, height);
		menuHits.add({ x: 0, y: y0, width, height: rows, click: () => ({ handled: true }) });
		const menu = this.footer.renderMenu(width, rows, this.theme, menuHits, y0);
		body.splice(y0, menu.length, ...menu.map((line) => fitLine(line, width)));
		this.hits.include(menuHits, 0, 0);
	}

	/** One key through the view's own input route; footer clicks on key controls use it. */
	private sendKey(key: string): void {
		const data = keyInput(key);
		if (data !== undefined) this.handleInput(data);
	}

	invalidate(): void {
		this.hits.clear();
		this.efforts.invalidate();
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		this.offRoster();
		this.efforts.dispose();
	}
}

/**
 * Open Efforts below the ordinary session's transcript, in the editor's place. The editor and its
 * draft return when the view closes; work continues.
 */
export async function showAgentDashboard(input: {
	ctx: ExtensionContext;
	subscribeRoster(listener: () => void): () => void;
	operations: DashboardOperations;
}): Promise<void> {
	const { ctx } = input;
	if (ctx.mode !== "tui") {
		ctx.ui.notify("/agent efforts needs the interactive terminal.", "warning");
		return;
	}
	await ctx.ui.custom<void>(
		(tui, theme, keys, done) =>
			new AgentDashboard({
				tui,
				theme,
				keys,
				done,
				subscribeRoster: input.subscribeRoster,
				operations: input.operations,
			}),
	);
}

/** Use the editor slot for a local report. Nothing is sent to chat or retained as a message. */
export async function showAgentCommandReport(ctx: ExtensionContext, action: string, report: string): Promise<void> {
	const title = `/agent ${plainLine(action)}`;
	const content = plainText(report);
	await ctx.ui.custom<void>(
		(tui, theme, _keys, done) =>
			new Inspector({
				theme,
				target: { id: ctx.sessionManager.getSessionId(), label: title },
				title,
				open: (host) => new ReaderView(title, host, () => content),
				rows: () => Math.max(4, Math.floor(tui.terminal.rows / 2)),
				requestRender: () => tui.requestRender(),
				close: () => done(),
			}),
	);
}
