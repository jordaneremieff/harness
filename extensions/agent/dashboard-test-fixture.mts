import { before, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme, type KeybindingsManager as AppKeys, type Theme } from "@earendil-works/pi-coding-agent";
import { setKeybindings, KeybindingsManager, TUI_KEYBINDINGS, type TUI } from "@earendil-works/pi-tui";
import type { AgentConversationSummary, AgentDashboardCoverage, AgentPriorityPage } from "./dashboard-types.ts";
import type { AgentObservationSource } from "./agent-observation.ts";
import type { ConversationFrame } from "./live-frames.ts";
import { AgentDashboard, dashboardRows, type DashboardOperations, type Surface } from "./dashboard.ts";
import { createDashboardState, type DashboardState } from "./dashboard-state.ts";
const previousPreferences = process.env.PI_HARNESS_FILE;
let preferencesRoot: string | undefined;
before(() => {
	preferencesRoot = mkdtempSync(join(tmpdir(), "dashboard-preferences-"));
	process.env.PI_HARNESS_FILE = join(preferencesRoot, "absent.json");
});
after(() => {
	if (previousPreferences === undefined) delete process.env.PI_HARNESS_FILE;
	else process.env.PI_HARNESS_FILE = previousPreferences;
	if (preferencesRoot) rmSync(preferencesRoot, { recursive: true, force: true });
});
initTheme("dark");
export const keys = new KeybindingsManager(TUI_KEYBINDINGS) as AppKeys;
setKeybindings(keys);
export const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	getBgAnsi: (_color: string) => "",
	bold: (text: string) => text,
	italic: (text: string) => text,
} as unknown as Theme;
export const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
export function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
export function conversationFrame(patch: Partial<ConversationFrame> = {}): ConversationFrame {
	return {
		scope: "conversation",
		storageId: "storage",
		conversationId: 1,
		revision: 1,
		observedAt: new Date(0).toISOString(),
		entries: [],
		live: [],
		nextBefore: null,
		coverage: {
			complete: true,
			entries: 0,
			bytes: 0,
			hiddenExcluded: 0,
			entryLimitReached: false,
			byteLimitReached: false,
		},
		status: {
			conversationId: 1 as ConversationFrame["status"]["conversationId"],
			identity: "one",
			busy: true,
			lastText: null,
			live: {},
			inbox: {},
			usage: undefined,
			tasks: [],
			submissions: [],
			agent: { model: { provider: "test", modelId: "model" }, thinkingLevel: "high", extensions: [], tools: [] },
		},
		...patch,
	};
}
export function row(id = "storage:1", patch: Partial<AgentConversationSummary> = {}): AgentConversationSummary {
	return {
		id,
		storageId: "storage",
		name: id,
		cwd: "/work",
		modifiedAt: 0,
		owner: "here",
		state: "working",
		cost: 0.42,
		partial: false,
		model: { provider: "test", modelId: "model", thinkingLevel: "high" },
		...patch,
	};
}
export function coverage(
	rows: readonly AgentConversationSummary[] = [],
	patch: Partial<AgentDashboardCoverage> = {},
): AgentDashboardCoverage {
	const storages = new Set(rows.map((row) => row.storageId));
	return {
		complete: true,
		storagesVisited: storages.size,
		skipped: 0,
		omitted: 0,
		nextCursor: null,
		inventory: {
			candidates: storages.size,
			inspected: storages.size,
			unreadable: 0,
			unknownClaims: 0,
			returned: storages.size,
			remaining: 0,
			priorityRemaining: 0,
			remainingRows: 0,
			priorityRemainingRows: 0,
			recordByteLimit: 32768,
			claimByteLimit: 16384,
			outputLimit: 320,
		},
		projections: Object.fromEntries([...storages].map((id) => [id, { skipped: 0, omitted: 0 }])),
		...patch,
	};
}
export function page(rows: readonly AgentConversationSummary[]): AgentPriorityPage {
	return {
		rows: rows.map((row) => ({
			...row,
			rosterOrder: row.rosterOrder ?? { priority: false, modifiedAt: row.modifiedAt },
		})),
		coverage: coverage(rows),
		observedAt: new Date(0).toISOString(),
	};
}
export function source(rows: readonly AgentConversationSummary[] = [row()]): AgentObservationSource {
	return {
		list: async () => page(rows),
		select() {},
		refresh() {},
		refreshTasks() {},
		snapshot: async () => ({
			entries: [{ id: "1", kind: "pi.user", model: [{ role: "user", content: "Check the task", timestamp: 0 }] }],
			partial: false,
			revision: "1",
			nextBefore: null,
		}),
		frame: () => undefined,
		earlier: async () => ({
			entries: [],
			partial: false,
			revision: "0",
			nextBefore: null,
			coverage: {
				complete: true,
				entries: 0,
				bytes: 0,
				hiddenExcluded: 0,
				entryLimitReached: false,
				byteLimitReached: false,
			},
		}),
		tasks: async () => ({
			scope: "tasks",
			storageId: "storage",
			revision: 1,
			observedAt: new Date(0).toISOString(),
			tasks: [],
			labels: [],
			coverage: { complete: true, live: true },
		}),
		releaseTasks() {},
		availability: () => undefined,
		subscribe: () => () => {},
		subscribeRoster: () => () => {},
	};
}
/** The terminal rows whose share below the transcript is `height` rows. */
function terminalRows(height: number): number {
	for (let rows = height; rows < height * 3; rows++) if (dashboardRows(rows, false) === height) return rows;
	return height;
}

export function fixture(
	width = 80,
	height = 24,
	observed = source(),
	operations?: Partial<DashboardOperations>,
	retained?: DashboardState,
	paint: Theme = theme,
	surface: Surface = "threads",
	/** Exact terminal rows; by default the terminal is sized so the view's share is `height` rows. */
	rows = terminalRows(height),
) {
	let renders = 0;
	let closes = 0;
	const opened: string[] = [];
	const terminal = { rows, columns: width };
	const tui = {
		terminal,
		requestRender() {
			renders++;
		},
	} as unknown as TUI;
	const state = retained ?? createDashboardState();
	const ui = new AgentDashboard({
		tui,
		theme: paint,
		keys,
		done: () => {
			closes++;
		},
		state,
		source: observed,
		operations: {
			openAgent: async (id) => {
				opened.push(id);
			},
			...operations,
		},
		surface,
	});
	return {
		ui,
		tui,
		state,
		/** Agents the view opened in the Agent app. */
		opened,
		counts: () => ({ renders, closes }),
		resize(width: number, height: number) {
			terminal.columns = width;
			terminal.rows = terminalRows(height);
			ui.invalidate();
		},
	};
}
