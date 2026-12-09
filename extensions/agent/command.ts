import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, type AutocompleteItem } from "@earendil-works/pi-tui";
import type { DashboardOperations, DashboardResult, Surface } from "./dashboard.ts";
import type { EffortAwareness } from "./effort-awareness.ts";
import type { AgentObservationSource } from "./agent-observation.ts";
import type { AgentConversationSummary, AgentObservationSources } from "./dashboard-types.ts";
import type { AppRoute, AppSheet } from "./app-window.ts";
import { actionErrorCause, type ActionOutcome } from "./action-outcome.ts";
import { plainLine } from "./view-text.ts";

interface DashboardRuntime {
	readonly showAgentDashboard: typeof import("./dashboard.ts").showAgentDashboard;
	readonly showAgentCommandReport: typeof import("./dashboard.ts").showAgentCommandReport;
	readonly dashboardSessionState: typeof import("./dashboard-state.ts").dashboardSessionState;
}

let dashboardRuntimePromise: Promise<DashboardRuntime> | undefined;
function loadDashboardRuntime(): Promise<DashboardRuntime> {
	dashboardRuntimePromise ??= Promise.all([import("./dashboard.ts"), import("./dashboard-state.ts")]).then(
		([dashboard, state]) => ({
			showAgentDashboard: dashboard.showAgentDashboard,
			showAgentCommandReport: dashboard.showAgentCommandReport,
			dashboardSessionState: state.dashboardSessionState,
		}),
	);
	return dashboardRuntimePromise;
}

interface CommandArgument {
	name: string;
	optional?: boolean;
	rest?: boolean;
	complete?: "session" | "session-control" | "command";
}

export type AgentActionOutcome = ActionOutcome;

/** Ordinary routes the commands use beyond the text actions. */
export interface AgentViewWiring {
	/**
	 * Open the Agent app over this pane at `route`, or hand the route to this session's open window.
	 * The answer is the notice to show; a reason the app cannot open is thrown, and nothing else
	 * opens in its place.
	 */
	openApp(
		ctx: ExtensionContext,
		route: AppRoute,
	): Promise<{ readonly text: string; readonly level: "info" | "warning" }>;
}

/** Actions that open the agent's page in the Agent app when a TUI command names a target without its other arguments. */
const VIEW_ACTIONS = new Set([
	"configure",
	"fork",
	"rewind",
	"compact",
	"reset",
	"command",
	"schedule",
	"timers",
	"profile",
	"abort",
	"attach",
	"timer-cancel",
]);

/** The sheet the page opens for an incomplete command; the others open the page alone. */
const PAGE_SHEETS: Readonly<Record<string, AppSheet>> = {
	configure: "configure",
	profile: "profile",
	command: "command",
	schedule: "schedule",
	"timer-cancel": "timers",
};

/** A TUI command that names a target but not its other arguments opens that target's page instead. */
function opensPage(action: AgentCommandAction, args: string[]): boolean {
	if (!args[0] || helpFlag(args) || !VIEW_ACTIONS.has(action.name)) return false;
	return action.name === "profile"
		? args.length === 1
		: args.length < action.args.filter((arg) => !arg.optional).length;
}

export interface AgentCommandAction {
	name: string;
	description: string;
	args: CommandArgument[];
	help?: string;
	confirm?: string;
	run(
		args: string[],
		ctx: ExtensionContext,
		onCreated?: (row: AgentConversationSummary) => void,
	): Promise<string | AgentActionOutcome | undefined>;
}

function plain(text: string): string {
	return stripVTControlCharacters(text)
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function usage(action: AgentCommandAction): string {
	return `/agent ${action.name}${action.args.map((arg) => ` ${arg.optional ? `[${arg.name}]` : `<${arg.name}>`}`).join("")}`;
}

function actionHelp(action: AgentCommandAction): string {
	return [usage(action), action.description, action.help].filter(Boolean).join("\n");
}

type SearchChoice = AutocompleteItem & { search: string };

function sessionLabel(row: AgentConversationSummary): string {
	return row.profile?.handle
		? plain(`${row.profile.handle}${row.name ? ` · ${row.name}` : ""}`)
		: plain(row.name ?? "") || `Session in ${plain(basename(row.cwd)) || "/"}`;
}

function sessionState(row: AgentConversationSummary): string {
	if (row.owner === "unavailable") return "Unavailable; stored metadata";
	if (row.owner === "unknown") return "Stored session";
	if (row.state === "working") return "Active work";
	return "Open session";
}

function sessionChoice(
	row: AgentConversationSummary,
	sessions: readonly AgentConversationSummary[],
	before: string,
	suffix: string,
): SearchChoice {
	const title = sessionLabel(row);
	const duplicates = sessions.filter((other) => sessionLabel(other) === title);
	return {
		value: `${before}${row.profile?.handle ?? row.id}${suffix}`,
		label: duplicates.length > 1 || !row.name ? `${title} (${row.id})` : title,
		description: `${row.profile?.role ? `${plain(row.profile.role)} · ` : ""}${sessionState(row)}${row.ownerLabel ? ` · ${plain(row.ownerLabel)}` : ""} · ${plain(row.cwd)} · ${new Date(row.modifiedAt).toISOString()}`,
		search: `${row.id} ${title} ${plain(row.profile?.role ?? "")} ${plain(row.cwd)}`,
	};
}

async function metadataChoices(
	sources: Pick<AgentObservationSources, "list">,
	action: AgentCommandAction,
	rest: string,
	before: string,
): Promise<SearchChoice[] | null> {
	const firstWord = rest.split(/\s+/, 1)[0];
	const afterId = /\s/.test(rest);
	const suffix = action.args.length > 1 ? " " : "";
	const sessions = (await sources.list()).rows;
	// An exact address ends selection. Later words belong to the message or correction.
	if (afterId && sessions.some((row) => row.id === firstWord || row.profile?.handle === firstWord)) return null;
	return sessions
		.slice()
		.reverse()
		.flatMap((row) => {
			const choice = sessionChoice(row, sessions, before, suffix);
			return row.profile?.handle
				? [choice, { ...choice, value: `${before}${row.id}${suffix}`, label: `${sessionLabel(row)} (${row.id})` }]
				: [choice];
		});
}

const helpFlag = (args: string[]) => args.length === 1 && (args[0] === "--help" || args[0] === "-h");

function argumentHelp(action: AgentCommandAction, args: string[]): ActionOutcome | undefined {
	if (helpFlag(args)) return { text: actionHelp(action), kind: "read" };
	const required = action.args.filter((arg) => !arg.optional).length;
	if (args.length < required)
		return { text: `Missing ${action.args[args.length].name}.\n${actionHelp(action)}`, kind: "warning" };
	if (!action.args.some((arg) => arg.rest) && args.length > action.args.length)
		return { text: `Too many arguments.\n${actionHelp(action)}`, kind: "warning" };
	return undefined;
}

/** Text commands validate arguments before invoking the original action closure. */
export async function executeAgentAction(
	action: AgentCommandAction,
	args: string[],
	ctx: ExtensionContext,
	onCreated?: (row: AgentConversationSummary) => void,
): Promise<string | AgentActionOutcome | undefined> {
	return argumentHelp(action, args) ?? (await action.run(args, ctx, onCreated));
}

async function presentActionResult(
	ctx: ExtensionContext,
	name: string,
	result: string | ActionOutcome | undefined,
): Promise<void> {
	const text = typeof result === "string" ? result : result?.text;
	if (!text) return;
	if (ctx.hasUI && ctx.mode === "tui" && /[\r\n]/u.test(text)) {
		const { showAgentCommandReport } = await loadDashboardRuntime();
		await showAgentCommandReport(ctx, ["-h", "--help"].includes(name) ? "help" : name, text);
		return;
	}
	const kind = typeof result === "object" ? result.kind : undefined;
	ctx.ui.notify(ctx.mode === "tui" ? plainLine(text) : text, kind === "warning" || kind === "error" ? kind : "info");
}

/** The same actions own execution, argument validation, help, and native completion. */
export function createAgentCommand(
	actions: AgentCommandAction[],
	sources: Pick<AgentObservationSource, "list" | "subscribeRoster">,
	wiring: AgentViewWiring,
	collaborate?: (input: Record<string, unknown>, ctx: ExtensionContext) => Promise<unknown>,
	effortWiring?: {
		efforts(ctx: ExtensionContext): Promise<EffortAwareness>;
		messageEffort(id: string, text: string, ctx: ExtensionContext): Promise<DashboardResult>;
		observeEffort?(id: string, ctx?: ExtensionContext): Promise<string>;
	},
): Omit<RegisteredCommand, "name" | "sourceInfo"> & {
	openApp(ctx: ExtensionContext, route: AppRoute): Promise<void>;
	openViews(ctx: ExtensionContext, surface: Surface): Promise<void>;
} {
	const find = (name: string) => commands.find((action) => action.name === name);
	const unknown = (name: string): ActionOutcome => ({
		text: `/agent has no action “${plain(name).slice(0, 80)}”; use /agent help to see the available actions.`,
		kind: "warning",
	});
	const overview = () =>
		[
			"/agent manages durable sessions. Choose an action below.",
			"For separate work: /agent new Check the error handling",
			"Actions:",
			...commands.map((action) => `  ${action.name}: ${action.description}`),
			"Use /agent help <action> for syntax and details. Tab completes a choice without running it.",
		].join("\n");
	const commands: AgentCommandAction[] = [
		...actions,
		...(["threads", "efforts"] as const).map(
			(surface): AgentCommandAction => ({
				name: surface,
				description:
					surface === "threads"
						? "Read and post in peer threads"
						: "See related efforts, observe one or send it a message",
				args: [],
				run: async (_args, ctx) => {
					await openViews(ctx, surface);
					return undefined;
				},
			}),
		),
		{
			name: "help",
			description: "Show actions or help for one action",
			args: [{ name: "action", optional: true, complete: "command" }],
			run: async (args) => {
				if (!args[0]) return overview();
				const action = find(args[0]);
				return action ? actionHelp(action) : unknown(args[0]);
			},
		},
	];
	/** A complete action that needs no argument opens no menu, so Enter runs it. */
	const actionCompletions = (text: string): AutocompleteItem[] | null => {
		const exact = find(text);
		if (
			exact?.args.every((arg) => arg.optional) &&
			!commands.some((action) => action !== exact && action.name.startsWith(text))
		)
			return null;
		return actionItems(text);
	};
	const actionItems = (query: string, before = ""): AutocompleteItem[] =>
		fuzzyFilter(commands, query, (action) => `${action.name} ${action.description}`).map((action) => ({
			value: `${before}${action.name}${!before && action.args.length ? " " : ""}`,
			label: action.name,
			description: action.description,
		}));

	let viewsOpen = false;
	/** A listed identity or handle selects its row; anything else stays the exact typed target. */
	const listedTarget = (target: string) =>
		sources.list().then(
			(page) => page.rows.find((row) => row.id === target || row.profile?.handle === target)?.id ?? target,
			() => target,
		);
	/** Threads and Efforts below the transcript; a participant opens in the Agent app. */
	const openViews = async (ctx: ExtensionContext, surface: Surface): Promise<void> => {
		if (!ctx.hasUI || viewsOpen) return;
		viewsOpen = true;
		try {
			const { showAgentDashboard, dashboardSessionState } = await loadDashboardRuntime();
			const state = dashboardSessionState(ctx.sessionManager.getSessionId());
			const observe = effortWiring?.observeEffort;
			const operations: DashboardOperations = {
				efforts: effortWiring ? () => effortWiring.efforts(ctx) : undefined,
				messageEffort: effortWiring ? (id, text) => effortWiring.messageEffort(id, text, ctx) : undefined,
				observeEffort: observe ? (id) => observe(id, ctx) : undefined,
				collaborate: collaborate ? (input) => collaborate(input, ctx) : undefined,
				openAgent: (id) => openApp(ctx, { view: "agent", sessionId: id }),
			};
			await showAgentDashboard({
				ctx,
				state,
				source: {
					...sources,
					list: (input) => sources.list({ ...input, ownerId: ctx.sessionManager.getSessionId() }),
				},
				operations,
				surface,
			});
		} finally {
			viewsOpen = false;
		}
	};
	let appOpening = false;
	/** The Agent app at `route`; a repeated command while one opening runs opens one window. */
	const openApp = async (ctx: ExtensionContext, route: AppRoute): Promise<void> => {
		if (!ctx.hasUI || ctx.mode !== "tui") {
			ctx.ui.notify("The Agent app opens from Pi's interactive terminal in Rex.", "warning");
			return;
		}
		if (appOpening) return;
		appOpening = true;
		try {
			const opened = await wiring.openApp(ctx, route);
			ctx.ui.notify(opened.text, opened.level);
		} finally {
			appOpening = false;
		}
	};
	/** Help, an action's result text, or the Agent app when a TUI command names only its target. */
	const dispatch = async (name: string, args: string[], ctx: ExtensionContext) => {
		if (["--help", "-h"].includes(name)) name = "help";
		const action = find(name);
		if (!action) return unknown(name);
		// `/agent new` alone opens creation in the Agent app; with a task it starts the agent with the defaults.
		if (action.name === "new" && !args.length) {
			await openApp(ctx, { view: "new" });
			return undefined;
		}
		if (ctx.mode === "tui" && opensPage(action, args)) {
			const sheet = PAGE_SHEETS[action.name];
			await openApp(ctx, {
				view: "agent",
				sessionId: await listedTarget(args[0] ?? ""),
				...(sheet ? { sheet } : {}),
			});
			return undefined;
		}
		return executeAgentAction(action, args, ctx);
	};
	return {
		openApp,
		openViews,
		description: "Open the Agent app; add a space for a control action",
		async getArgumentCompletions(prefix) {
			const text = prefix.trimStart();
			const split = /^(\S+)\s+([\s\S]*)$/.exec(text);
			if (!split) return actionCompletions(text);
			const action = find(split[1]);
			if (!action) return actionItems(text);
			const rest = split[2];
			const argument = action.args[0];
			if (!argument?.complete) return null;
			const before = `${split[1]} `;
			if (argument.complete === "command") return actionItems(rest, before);
			try {
				const choices = await metadataChoices(sources, action, rest, before);
				if (!choices) return null;
				return fuzzyFilter(choices, rest.trim(), (item) => item.search).map(({ search: _search, ...item }) => item);
			} catch {
				// Completion has no error channel. Invocation reports store and ownership errors.
				return null;
			}
		},
		async handler(input, ctx) {
			const [name, ...args] = input.trim().split(/\s+/);
			try {
				if (!name) return await openApp(ctx, { view: "agents" });
				await presentActionResult(ctx, name, await dispatch(name, args, ctx));
			} catch (error) {
				ctx.ui.notify(`${name ? `/agent ${plain(name)}` : "Agent app"}: ${actionErrorCause(error)}`, "error");
			}
		},
	};
}
