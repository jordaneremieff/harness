import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, type AutocompleteItem } from "@earendil-works/pi-tui";
import type { DashboardState } from "./dashboard-state.ts";
import type { DashboardPreferences } from "./dashboard-preferences.ts";
import { randomUUID } from "node:crypto";
import type { JsonValue } from "./view-model.ts";
import type { ToolDisplayLookup } from "./tool-display.ts";
import type { DashboardOperations, DashboardResult } from "./dashboard.ts";
import type { NewAgentDefaults, NewAgentRequest } from "./new-agent.ts";
import type { EffortAwareness } from "./effort-awareness.ts";
import type { AgentObservationSource } from "./agent-observation.ts";
import type { AgentFormHost, ActionResult } from "./agent-forms.ts";
import type { ProfileDraft } from "./profile-dialog.ts";
import type { TimerListRow, TimerMode } from "./durable-timers.ts";
import type { AgentConversationPage, AgentConversationSummary, AgentObservationSources } from "./dashboard-types.ts";
import { actionErrorCause, agentDisplayName, configureOutcome, type ActionOutcome } from "./action-outcome.ts";
import { plainLine } from "./view-text.ts";

interface DashboardRuntime {
	readonly showAgentDashboard: typeof import("./dashboard.ts").showAgentDashboard;
	readonly showAgentCommandReport: typeof import("./dashboard.ts").showAgentCommandReport;
	readonly showNewAgentForm: typeof import("./dashboard.ts").showNewAgentForm;
	readonly dashboardSessionState: typeof import("./dashboard-state.ts").dashboardSessionState;
	readonly readAgentBranch: typeof import("./agent-git.ts").readAgentBranch;
}

let dashboardRuntimePromise: Promise<DashboardRuntime> | undefined;
function loadDashboardRuntime(): Promise<DashboardRuntime> {
	dashboardRuntimePromise ??= Promise.all([
		import("./dashboard.ts"),
		import("./dashboard-state.ts"),
		import("./agent-git.ts"),
	]).then(([dashboard, state, git]) => ({
		showAgentDashboard: dashboard.showAgentDashboard,
		showAgentCommandReport: dashboard.showAgentCommandReport,
		showNewAgentForm: dashboard.showNewAgentForm,
		dashboardSessionState: state.dashboardSessionState,
		readAgentBranch: git.readAgentBranch,
	}));
	return dashboardRuntimePromise;
}

let panelModulesPromise: Promise<typeof import("./panel-modules.ts")> | undefined;
function loadPanelModulesRuntime(): Promise<typeof import("./panel-modules.ts")> {
	panelModulesPromise ??= import("./panel-modules.ts");
	return panelModulesPromise;
}

interface CommandArgument {
	name: string;
	optional?: boolean;
	rest?: boolean;
	complete?: "session" | "session-control" | "command";
}

export type AgentActionOutcome = ActionOutcome;

/** Ordinary routes the work view uses beyond the text actions. */
export interface AgentViewWiring {
	timers(id: string, ctx: ExtensionContext): Promise<readonly TimerListRow[]>;
	schedule(
		input: { sessionId: string; message: string; deliverAt: string; mode: TimerMode },
		ctx: ExtensionContext,
	): Promise<AgentActionOutcome>;
	/** One native control with this session as the caller. `signal` withdraws the wait for the answer. */
	control(
		method: string,
		input: Record<string, unknown>,
		ctx: ExtensionContext,
		signal?: AbortSignal,
	): Promise<unknown>;
	newAgent(
		request: NewAgentRequest,
		ctx: ExtensionContext,
		onCreated: (row: AgentConversationSummary) => void,
	): Promise<AgentActionOutcome>;
	newDefaults(ctx: ExtensionContext): NewAgentDefaults;
	/** Open the New agent app over this pane where the host offers one; a fallback opens the terminal form. */
	openApp?(ctx: ExtensionContext): Promise<AppOpening>;
}

/** The app opened (or Rex reported an uncertain opening, which must not be retried), or the terminal form serves. */
export type AppOpening =
	| { readonly kind: "opened"; readonly text: string; readonly level: "info" | "warning" }
	| { readonly kind: "fallback"; readonly text?: string };

/** `/agent new --terminal` keeps the form in the terminal, for clients that cannot show the Mac app. */
const TERMINAL_FLAG = "--terminal";

/** Actions whose form opens in the work view when a TUI command names a target without its other arguments. */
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

/** The form a command opens: cancelling one scheduled message starts from the list of them. */
const formName = (name: string) => (name === "timer-cancel" ? "timers" : name);

/** A TUI command that names a target but not its other arguments opens that target's form instead. */
function opensForm(action: AgentCommandAction, args: string[]): boolean {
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
	sources: AgentObservationSources,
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
	sources: AgentObservationSource,
	wiring: AgentViewWiring,
	collaborate?: (input: Record<string, unknown>, ctx: ExtensionContext) => Promise<unknown>,
	sessionFigures?: (ctx: ExtensionContext, page: AgentConversationPage) => Promise<string>,
	effortWiring?: {
		efforts(ctx: ExtensionContext): Promise<EffortAwareness>;
		messageEffort(id: string, text: string, ctx: ExtensionContext): Promise<DashboardResult>;
		observeEffort?(id: string, ctx?: ExtensionContext): Promise<string>;
	},
	preferences?: DashboardPreferences,
	toolDisplay?: ToolDisplayLookup,
	taskTargets?: (ctx: ExtensionContext) => readonly string[],
	readLineage?: (id: string, ctx: ExtensionContext) => Promise<unknown>,
): Omit<RegisteredCommand, "name" | "sourceInfo"> & {
	openDashboard(ctx: ExtensionContext, open?: { select?: string; action?: string }): Promise<void>;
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

	let dashboardOpen = false;
	const requireAction = (name: string): AgentCommandAction => {
		const action = find(name);
		if (!action) throw new Error(`Agent action unavailable: ${name}`);
		return action;
	};
	const observationFor = (ctx: ExtensionContext) => {
		const observe = effortWiring?.observeEffort;
		return observe ? (id: string) => observe(id, ctx) : undefined;
	};
	const relationOperations = (ctx: ExtensionContext) => ({
		taskTargets: taskTargets ? () => taskTargets(ctx) : undefined,
		readLineage: readLineage ? (id: string) => readLineage(id, ctx) : undefined,
	});
	const profileDrafts = new Map<string, ProfileDraft>();
	/** A listed identity or handle selects its row; anything else stays the exact typed target. */
	const listedTarget = (target: string) =>
		sources.list().then(
			(page) => page.rows.find((row) => row.id === target || row.profile?.handle === target)?.id ?? target,
			() => target,
		);
	/** Native commands the target's live host lists; a host that is not live leaves the name typed. */
	const nativeCommands = async (id: string, ctx: ExtensionContext) => {
		const status = (await wiring.control("status", { sessionId: id }, ctx)) as {
			inventory?: { contributions?: Array<{ commands?: Array<{ name: string; description: string }> }> };
		};
		if (!status?.inventory) return undefined;
		const commands = status.inventory.contributions?.flatMap((contribution) => contribution.commands ?? []) ?? [];
		return [
			...commands.map((command) => ({ value: command.name, label: command.name, description: command.description })),
			{ value: "reload", label: "reload", description: "Reload host registrations (needs an idle storage)" },
		];
	};
	const formsHost =
		(ctx: ExtensionContext, state: DashboardState) =>
		(row: AgentConversationSummary): AgentFormHost => ({
			row,
			state,
			source: sources,
			run: async (name, args) => {
				const [action, rest] = name === "release" ? ["abort", ["release"]] : [name, args];
				return requireAction(action).run([row.id, ...rest], ctx);
			},
			timers: () => wiring.timers(row.id, ctx),
			schedule: (input) => wiring.schedule({ sessionId: row.id, ...input }, ctx),
			models: async () =>
				ctx.modelRegistry
					.getAvailable()
					.map((model) => ({ identity: `${model.provider}/${model.id}`, name: model.name })),
			configure: async (patch): Promise<ActionResult> => {
				const result = await configureOutcome(row.id, agentDisplayName(row), () =>
					wiring.control("configure", { sessionId: row.id, ...patch }, ctx),
				);
				if (result.kind === "error") throw new Error(result.text);
				return result;
			},
			commands: () => nativeCommands(row.id, ctx),
			profile: (method, input) => wiring.control(method, input, ctx),
			profileDrafts,
			status: (signal) => wiring.control("status", { sessionId: row.id }, ctx, signal),
			inspect: (params, signal) => wiring.control("inspect", params, ctx, signal),
			outcome: () => {},
		});
	const panels = (ctx: ExtensionContext) => async (row: AgentConversationSummary) => {
		const status = (await wiring.control("status", { sessionId: row.id }, ctx)) as { inventory?: unknown };
		if (status?.inventory === undefined) return [];
		// Owner views load with their first use, like the work view itself.
		const { loadPanelModules, ownerViews } = await loadPanelModulesRuntime();
		const loaded = await loadPanelModules(status.inventory);
		return ownerViews(loaded, row.id, async (command, data: JsonValue, signal) => {
			const answer = (await wiring.control(
				"command",
				{ sessionId: row.id, name: command, data, origin: "operator", invocationId: randomUUID() },
				ctx,
				signal,
			)) as { text?: unknown; data?: JsonValue };
			if (typeof answer?.text !== "string") throw new Error("The host answered without command text");
			return { text: answer.text, ...(answer.data === undefined ? {} : { data: answer.data }) };
		});
	};
	const openDashboard = async (
		ctx: ExtensionContext,
		open: { select?: string; action?: string } = {},
	): Promise<void> => {
		if (!ctx.hasUI || dashboardOpen) return;
		dashboardOpen = true;
		try {
			const { showAgentDashboard, dashboardSessionState, readAgentBranch } = await loadDashboardRuntime();
			const state = dashboardSessionState(ctx.sessionManager.getSessionId(), preferences?.load);
			const operations: DashboardOperations = {
				toolDisplay,
				saveLayout: preferences ? (layout) => preferences.save(layout) : undefined,
				efforts: effortWiring ? () => effortWiring.efforts(ctx) : undefined,
				messageEffort: effortWiring ? (id, text) => effortWiring.messageEffort(id, text, ctx) : undefined,
				observeEffort: observationFor(ctx),
				sessionFigures: sessionFigures ? (page) => sessionFigures(ctx, page) : undefined,
				modelInfo: (provider, modelId) => ctx.modelRegistry?.find(provider, modelId),
				branch: readAgentBranch,
				collaborate: collaborate ? (input) => collaborate(input, ctx) : undefined,
				...relationOperations(ctx),
				submit: async ({ id, text, mode }) => {
					const result = await executeAgentAction(requireAction(mode === "steer" ? "steer" : "send"), [id, text], ctx);
					const receipt = typeof result === "string" ? result : result?.text;
					return { text: receipt ?? "Message admitted", sessionId: id };
				},
				newAgent: ({ onCreated, request }) => wiring.newAgent(request, ctx, onCreated),
				newDefaults: () => wiring.newDefaults(ctx),
				forms: formsHost(ctx, state),
				panels: panels(ctx),
			};
			await showAgentDashboard({
				ctx,
				state,
				source: {
					...sources,
					list: (input) => sources.list({ ...input, ownerId: ctx.sessionManager.getSessionId(), activity: true }),
				},
				operations,
				...open,
			});
		} finally {
			dashboardOpen = false;
		}
	};
	/** True when the app opened (or may have); a fallback notice explains why the terminal form opens. */
	const openedApp = async (ctx: ExtensionContext): Promise<boolean> => {
		if (!wiring.openApp) return false;
		const opening = await wiring.openApp(ctx);
		if (opening.kind === "opened") ctx.ui.notify(opening.text, opening.level);
		else if (opening.text) ctx.ui.notify(opening.text, "info");
		return opening.kind === "opened";
	};
	/** The New conversation form alone, with the drafts and defaults the work view's New form uses. */
	const openNewForm = async (ctx: ExtensionContext, terminalOnly = false): Promise<void> => {
		if (!ctx.hasUI || dashboardOpen) return;
		// The guard covers the app's opening too, so a repeated command opens one window.
		dashboardOpen = true;
		try {
			if (!terminalOnly && (await openedApp(ctx))) return;
			const { showNewAgentForm, dashboardSessionState } = await loadDashboardRuntime();
			const state = dashboardSessionState(ctx.sessionManager.getSessionId(), preferences?.load);
			await showNewAgentForm({
				ctx,
				defaults: wiring.newDefaults(ctx),
				draft: state.newAgent,
				start: (request) => wiring.newAgent(request, ctx, () => {}),
			});
		} finally {
			dashboardOpen = false;
		}
	};
	/** The flag selects where the form opens; with a task it is no part of that task. */
	const dispatchNew = async (action: AgentCommandAction, args: string[], ctx: ExtensionContext) => {
		const terminal = args[0] === TERMINAL_FLAG;
		const task = terminal ? args.slice(1) : args;
		if (ctx.mode === "tui" && !task.length) {
			await openNewForm(ctx, terminal);
			return undefined;
		}
		return executeAgentAction(action, task, ctx);
	};
	/** Help, an action's result text, or a form in the work view when a TUI command names only its target. */
	const dispatch = async (name: string, args: string[], ctx: ExtensionContext) => {
		if (["--help", "-h"].includes(name)) name = "help";
		const action = find(name);
		if (!action) return unknown(name);
		if (action.name === "new") return dispatchNew(action, args, ctx);
		if (ctx.mode === "tui" && opensForm(action, args)) {
			await openDashboard(ctx, { select: await listedTarget(args[0] ?? ""), action: formName(action.name) });
			return undefined;
		}
		return executeAgentAction(action, args, ctx);
	};
	return {
		openDashboard,
		description: "Open the agent dashboard; add a space for a control action",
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
				if (dashboardOpen && name === "help") return;
				if (!name) return await openDashboard(ctx);
				await presentActionResult(ctx, name, await dispatch(name, args, ctx));
			} catch (error) {
				ctx.ui.notify(`${name ? `/agent ${plain(name)}` : "Agent dashboard"}: ${actionErrorCause(error)}`, "error");
			}
		},
	};
}
