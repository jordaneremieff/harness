/**
 * Threads and Efforts below the ordinary session's transcript, in the editor's place, as the other
 * operator views open. Each view owns the rows between the tabs on the top rule and the key row on
 * the last; a participant or an effort's agent opens in the Agent app.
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
import type { AgentObservationSource } from "./agent-observation.ts";
import { Inspector } from "./inspector.ts";
import { actionControl, KeyRow, type Control } from "./key-row.ts";
import { HitMap } from "./view-hits.ts";
import { keyInput, keyMatches, MORE_CHORD, MORE_KEY } from "./view-keys.ts";
import { ReaderView } from "./view-reader.ts";
import { plainLine, plainText } from "./view-text.ts";
import { clamp, fitLine, MAX_ROSTER_COLUMNS, MIN_ROSTER_COLUMNS } from "./dashboard-layout.ts";
import { modelLabel, titleOf } from "./dashboard-roster.ts";
import type { AgentConversationSummary } from "./dashboard-types.ts";
import { dashboardSessionState, type DashboardState } from "./dashboard-state.ts";
import { relationIdentity } from "./dashboard-relations.ts";
import type { Collaborate } from "./thread-data.ts";
import type { EffortAwareness } from "./effort-awareness.ts";
import { ThreadsView } from "./threads-view.ts";
import { EffortView } from "./effort-view.ts";

export interface DashboardResult {
	text: string;
	receipt?: string;
	sessionId?: string;
}

export interface DashboardOperations {
	efforts?(): Promise<EffortAwareness>;
	messageEffort?(id: string, text: string): Promise<DashboardResult>;
	observeEffort?(id: string): Promise<string>;
	collaborate?: Collaborate;
	/** Open one agent's page in the Agent app. */
	openAgent(id: string): Promise<void>;
}

export type Surface = "threads" | "efforts";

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
/** A burst of roster notices reads the names once. */
const ROSTER_MS = 250;

/** Threads and Efforts under tabs on one top rule. */
export class AgentDashboard implements Component, Focusable {
	focused = true;
	/** In fullscreen mode Pi gives PageUp and PageDown to the transcript unless the focused component takes them. */
	readonly capturesViewportInput = true;
	private current: Surface;
	private threadsFrom: Surface = "threads";
	private threads?: ThreadsView;
	private efforts?: EffortView;
	private rows: readonly AgentConversationSummary[] = [];
	private readonly hits = new HitMap();
	private readonly footer = new KeyRow();
	private menuTop = 0;
	private expanded = false;
	private closed = false;
	private rosterTimer?: ReturnType<typeof setTimeout>;
	private readonly offRoster: () => void;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keys: KeybindingsManager;
	private readonly done: () => void;
	private readonly state: DashboardState;
	private readonly source: Pick<AgentObservationSource, "list" | "subscribeRoster">;
	private readonly operations: DashboardOperations;

	constructor(input: {
		tui: TUI;
		theme: Theme;
		keys: KeybindingsManager;
		done: () => void;
		state: DashboardState;
		source: Pick<AgentObservationSource, "list" | "subscribeRoster">;
		operations: DashboardOperations;
		surface: Surface;
	}) {
		this.tui = input.tui;
		this.theme = input.theme;
		this.keys = input.keys;
		this.done = input.done;
		this.state = input.state;
		this.source = input.source;
		this.operations = input.operations;
		this.current = input.surface;
		this.offRoster = this.source.subscribeRoster(() => {
			if (this.current === "threads") void this.threads?.refresh();
			if (this.current === "efforts") void this.efforts?.refresh();
			this.queueRoster();
		});
		void this.readRoster();
		if (this.current === "efforts" && this.operations.efforts) this.openEfforts();
		else this.openThreads();
	}

	/** The view shown now. */
	get shown(): Surface {
		return this.current;
	}

	/** Names and models of the agents the threads and efforts mention. */
	private async readRoster(): Promise<void> {
		try {
			const page = await this.source.list();
			if (this.closed) return;
			this.rows = page.rows;
			this.redraw();
		} catch {
			// Identities stand in for names until a read succeeds.
		}
	}

	private queueRoster(): void {
		if (this.closed || this.rosterTimer) return;
		this.rosterTimer = setTimeout(() => {
			this.rosterTimer = undefined;
			void this.readRoster();
		}, ROSTER_MS);
	}

	private row(id: string): AgentConversationSummary | undefined {
		const identity = relationIdentity(id);
		return this.rows.find((row) => relationIdentity(row.id) === identity);
	}

	private redraw(): void {
		if (!this.closed) this.tui.requestRender();
	}

	private openEfforts(): void {
		const efforts = this.operations.efforts;
		if (!efforts) return;
		this.current = "efforts";
		this.efforts ??= new EffortView({
			tui: this.tui,
			theme: this.theme,
			keys: this.keys,
			efforts,
			messageEffort: this.operations.messageEffort,
			observeEffort: this.operations.observeEffort,
			collaborate: this.operations.collaborate,
			openContact: (threadId) => this.openThreads(threadId),
			openThreads: () => this.openThreads(),
			onBack: () => this.done(),
			redraw: () => this.redraw(),
		});
		this.efforts.open();
		this.hits.clear();
		this.redraw();
	}

	private openThreads(contactThread?: string): string | undefined {
		const collaborate = this.operations.collaborate;
		if (!collaborate) return "Threads are unavailable here.";
		this.threadsFrom = this.current;
		this.current = "threads";
		this.threads ??= new ThreadsView({
			tui: this.tui,
			theme: this.theme,
			keys: this.keys,
			state: this.state.threads,
			exactTime: () => this.state.exactTime,
			toggleTime: () => {
				this.state.exactTime = !this.state.exactTime;
				this.redraw();
			},
			collaborate,
			nameFor: (id) => {
				const row = this.row(id);
				return row ? titleOf(row) : id;
			},
			modelFor: (id) => {
				const row = this.row(id);
				return row?.model ? modelLabel(row, this.theme, 40) : undefined;
			},
			openParticipant: (id) => void this.operations.openAgent(id),
			redraw: () => this.redraw(),
			onExit: () => this.leaveThreads(),
		});
		this.threads.open(contactThread);
		this.hits.clear();
		this.redraw();
		return undefined;
	}

	/** Threads returns to Efforts when a contact thread opened from there; otherwise the view closes. */
	private leaveThreads(): void {
		if (this.threadsFrom === "efforts" && this.efforts) {
			this.current = "efforts";
			this.threadsFrom = "threads";
			this.hits.clear();
			this.redraw();
		} else this.done();
	}

	private get view(): ThreadsView | EffortView | undefined {
		return this.current === "threads" ? this.threads : this.efforts;
	}

	private editing(): boolean {
		return this.view?.editing() ?? false;
	}

	handleInput(data: string): void {
		if (this.closed) return;
		if (this.footer.menuShown) this.footer.menuInput(data);
		else if (!this.editing() && keyMatches(data, VIEW_SIZE_KEY)) {
			this.expanded = !this.expanded;
			this.hits.clear();
		} else if (this.footer.hasMore && keyMatches(data, MORE_CHORD)) this.footer.toggleMenu();
		else if (!this.editing() && keyMatches(data, MORE_KEY) && this.footer.hasMore) this.footer.toggleMenu();
		else this.view?.handleInput(data);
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
		if (this.current === "threads")
			return this.threads?.handleMouse({ ...event, y: event.y - 1, height: event.height - 2 });
		return this.efforts?.handleMouse({ ...event, height: event.height - 1 });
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
		const lines =
			this.current === "efforts" && this.efforts
				? [this.heading(width), ...this.efforts.render(width, height - 1, listWidth).slice(1)]
				: [this.heading(width), ...(this.threads?.render(width, height - 2, listWidth) ?? [])];
		const body = Array.from({ length: height - 1 }, (_, row) => fitLine(lines[row] ?? "", width));
		const footer = this.renderFooter(width, height - 1);
		if (this.footer.menuShown) this.overlayMenu(body, width, height);
		return [...body, fitLine(footer, width)];
	}

	/** Threads and Efforts as titles on the top rule; the shown one is bold in the accent colour. */
	private heading(width: number): string {
		const theme = this.theme;
		const rule = (text: string) => theme.fg("borderMuted", text);
		const tabs: Array<{ label: string; surface: Surface; open(): void }> = [];
		if (this.operations.collaborate)
			tabs.push({ label: "Threads", surface: "threads", open: () => void this.openThreads() });
		if (this.operations.efforts) tabs.push({ label: "Efforts", surface: "efforts", open: () => this.openEfforts() });
		let x = 1;
		let line = rule("─");
		for (const tab of tabs) {
			const text = ` ${tab.label} `;
			const active = tab.surface === this.current;
			line += active ? theme.bold(theme.fg("accent", text)) : theme.fg("muted", text);
			if (!active) this.hits.add({ x, y: 0, width: visibleWidth(text), height: 1, click: () => tab.open() });
			x += visibleWidth(text) + 1;
			line += rule("─");
		}
		return fitLine(`${line}${rule("─".repeat(Math.max(0, width - x)))}`, width);
	}

	private renderFooter(width: number, y: number): string {
		const view = this.view;
		const own = view?.footer() ?? { controls: [], menu: [] };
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
		this.threads?.invalidate();
		this.efforts?.invalidate();
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.rosterTimer);
		this.offRoster();
		this.threads?.dispose();
		this.efforts?.dispose();
	}
}

/**
 * Open Threads or Efforts below the ordinary session's transcript, in the editor's place. The
 * editor and its draft return when the view closes; work continues.
 */
export async function showAgentDashboard(input: {
	ctx: ExtensionContext;
	source: Pick<AgentObservationSource, "list" | "subscribeRoster">;
	operations: DashboardOperations;
	state?: DashboardState;
	surface: Surface;
}): Promise<void> {
	const { ctx } = input;
	if (ctx.mode !== "tui") {
		ctx.ui.notify(`/agent ${input.surface} needs the interactive terminal.`, "warning");
		return;
	}
	await ctx.ui.custom<void>(
		(tui, theme, keys, done) =>
			new AgentDashboard({
				tui,
				theme,
				keys,
				done,
				state: input.state ?? dashboardSessionState(ctx.sessionManager.getSessionId()),
				source: input.source,
				operations: input.operations,
				surface: input.surface,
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
