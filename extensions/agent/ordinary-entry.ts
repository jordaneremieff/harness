/** Agent controls for independent Pi Durable hosts and the ordinary primary UI. */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	getPackageDir,
	type AgentBeforeSettleEvent,
	type AgentToolResult,
	type ContextWithSystemEvent,
	type SessionStartEvent,
	type TurnEndEvent,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { bool, int, map, obj, opt, str, unknown, type Schema, type Static } from "@earendil-works/pi-schema";
import { storageStatusPageInput, validateStatusSelectors } from "./storage-status.ts";
import { isPassiveHostOperation } from "./host-passive.ts";
import { createAgentObservationSource } from "./agent-observation.ts";
import {
	PresetParameter,
	RosterOverrideParameter,
	parseExecutionSelection,
	parsePreferenceSnapshot,
	presetDeclaration,
	presetParameter,
	readAgentPreferences,
	readPreferenceViews,
	renderAgentPreferences,
	type PreferenceSnapshot,
} from "./agent-preferences.ts";
import { ordinaryReportedUsage } from "./agent-usage.ts";
import { appendProviderBlockReceipt, PROVIDER_BLOCK_SECTION, ProviderBlockNotes } from "./provider-block-notes.ts";
import { OrdinaryProviderBlockWindow } from "./provider-window-ordinary.ts";
import { checkInMinutes } from "./check-in-options.ts";
import type { WorkingAgent } from "./footer.ts";
import { workingKey, workingLines } from "./working-widget.ts";
import { SPAWN_CHECK_IN, SPAWN_CREATION_KEYS, SPAWN_FIELDS, SpawnParameters, newAgentDefaults } from "./new-agent.ts";
import { CollaborationParams } from "./collaboration-contract.ts";
import { createAgentCommand, type AgentCommandAction, type AppOpening } from "./command.ts";
import { THINKING_LEVELS, isThinkingLevel, missingModelMessage, parseConfigurationArguments } from "./configuration.ts";
import { TIMER_DEADLINE_DESCRIPTION, TIMER_HOST_BOUNDARY } from "./timer-input.ts";
import {
	ABORT_BACKGROUND_DESCRIPTION,
	ABORT_DESCRIPTION,
	ACTIVE_DELIVERY_BOUNDARY,
	AGENT_CONTROL_EXPOSURE,
	AGENT_CONTROL_GUIDANCE,
	agentControlGuidance,
	COLLABORATE_DESCRIPTION,
	EXECUTION_PRESET_GUIDANCE,
	INSPECT_DESCRIPTION,
	PEER_DELIVERY_GUIDANCE,
	PLACE_PRESET_GUIDANCE,
	PROGRESS_REPORT_GUIDANCE,
	type AgentControlExposure,
	type AgentControlToolName,
} from "./control-guidance.ts";
import { dashboardPreferences } from "./dashboard-preferences.ts";
import {
	configurationReceipt,
	controlText,
	dispatchReceiptText,
	listReceiptText,
	readableControlText,
	projectReportReceipt,
} from "./control-result.ts";
import { projectSelectedStatus, validateStatusDetail } from "./status-overview.ts";
import { fitStorageStatusPage } from "./storage-page-fit.ts";
import {
	associateThreadNotices,
	projectThreadNotices,
	type ThreadNoticeSource,
	type ThreadRangeSnapshot,
} from "./thread-notice-projection.ts";
import type { AgentContributionHost } from "./durable-agents.ts";
import {
	createResetTimerActions,
	readAgentTimerRows,
	registerResetTimerTools,
	scheduleAgentInput,
} from "./durable-reset-timers.ts";
import { actionErrorCause, agentDisplayName, configureOutcome, type ActionOutcome } from "./action-outcome.ts";
import { effortPrompt } from "./effort-awareness.ts";
import {
	branchAwareness,
	EFFORT_BASELINE_ENTRY,
	ordinaryEffortRun,
	ordinaryLocalMainUpdate,
} from "./effort-baseline.ts";
import { EFFORT_PURPOSE_ENTRY, purposeExcerpt, retainedPurpose } from "./effort-purpose.ts";
import {
	addWorkReference,
	parseWorkReferenceEvent,
	retainedWorkReferences,
	WORK_REFERENCE_EVENT,
	WORK_REFERENCES_ENTRY,
} from "./work-references.ts";
import type { PrimaryWorkReference } from "./primary-channel.ts";
import { IntentParams, validateIntentInput } from "./effort-schema.ts";
import { validateFleetSelection } from "./fleet-status.ts";
import { createIdCommand } from "./id-command.ts";
import { withIndependentExecution, type IndependentCommandLaunch } from "./independent-launch.ts";
import { AgentManager, MANAGER_PROTOCOL, PRIMARY_RELOADING_REFUSAL, type AgentCaller } from "./manager.ts";
import {
	InspectToolOutputSchema,
	StatusToolOutputSchema,
	StatusToolInputSchema,
	presentSelectedWorkReads,
	structuredObservation,
} from "./observation-schema.ts";
import type { PrimaryIntentClaim } from "./primary-channel.ts";
import { ORDINARY_CONTINUITY_ENTRY } from "./continuity-facts.ts";
import {
	CONTINUITY_NOTE_ENTRY,
	OrdinaryContinuity,
	PLANNING_BUDGET_NOTICE,
	deliveredResults,
} from "./ordinary-continuity.ts";
import { formatPrimaryObservation } from "./primary-observation.ts";
import { OPERATOR_SNAPSHOT_GUIDANCE, registerOperatorProvenance } from "./operator-provenance.ts";
import { PlaceBookError } from "./places.ts";
import { PrimaryInbox } from "./primary-inbox.ts";
import {
	endedQuestionText,
	noticeText,
	type OpenQuestion,
	OwedNotices,
	PEER_QUESTION_ENDED,
	PEER_QUESTION_ENTRY,
	PeerQuestions,
	peerQuestionDetail,
	primarySessionEnded,
	questionInputRefusal,
	SELF_MESSAGE_REFUSAL,
} from "./peer-questions.ts";
import { primaryEndpointOwnerState, primaryRefusal, verifyPrimaryOwners } from "./primary-channel.ts";
import { PrimaryRetention, retainedDeliveryRefusal } from "./primary-retention.ts";
import { ProfiledListOutputSchema } from "./profile-discovery.ts";
import { ProfileParams, ProfileToolOutputSchema, profileUpdateReceipt } from "./profile-schema.ts";
import { createRestartCommand, type RestartHosts } from "./restart.ts";
import { BriefOutputSchema, DispatchOutputSchema } from "./result-schema.ts";
import {
	BRIEF_DESCRIPTION,
	briefCreationDirectory,
	briefCreationInput,
	briefInputProblems,
	withoutRecipientCwd,
	briefParameters,
	briefPreview,
	briefPreviewText,
	briefRefusal,
	briefTargetDirectory,
	checkBriefSources,
	renderBrief,
	type BriefPreview,
} from "./brief.ts";
import { PassiveResultParameter, passiveResultFields, passiveResultRefusal } from "./passive-result.ts";
import { MAX_CONTINUITY_SUMMARY, SELF_COMPACTION_NOTICE, SelfCompaction } from "./self-compaction.ts";
import { retainedSentWork, SENT_WORK_ENTRY, sentWorkIdentity } from "./session-work.ts";
import { publishSettings } from "./settings.ts";
import {
	createAgentToolCards,
	NO_AGENT_ROWS,
	ordinaryWorkCard,
	renderAgentApplicationMessage,
	renderAgentCompactionMessage,
	renderAgentPeerMessage,
	renderAgentPeerQuestionEndedMessage,
	renderAgentPlanningBudgetMessage,
	type AgentToolCard,
} from "./tool-cards.ts";
import { ORDINARY_YIELD_TOOL, registerOrdinaryWork } from "./ordinary-work.ts";
import { collectToolDisplay, publishToolDisplay } from "./tool-display.ts";
import { promptProjectTrust } from "./trust-support.ts";

const defaultOriginalEntrypoint = fileURLToPath(new URL("./index.ts", import.meta.url));
const UNREGISTERED_FLAG = "unregistered";
const UNREGISTERED_ENTRY = "agent.unregistered";

let nativeAgentPromise: Promise<typeof import("./durable-agents.ts")> | undefined;
function loadAgentNative(): Promise<typeof import("./durable-agents.ts")> {
	nativeAgentPromise ??= import("./durable-agents.ts");
	return nativeAgentPromise;
}

let profileDialogPromise: Promise<typeof import("./profile-dialog.ts")> | undefined;
function loadProfileDialog(): Promise<typeof import("./profile-dialog.ts")> {
	profileDialogPromise ??= import("./profile-dialog.ts");
	return profileDialogPromise;
}

const ownerKey = Symbol.for("pi.extension.agent.owners");
const processState = globalThis as typeof globalThis & {
	[ownerKey]?: {
		managers: Map<string, AgentManager>;
		reloadedQuestions?: WeakMap<ExtensionContext["sessionManager"], { signal: AbortSignal; deferred: Set<string> }>;
	};
};
processState[ownerKey] ??= { managers: new Map() };
const owners = processState[ownerKey];
owners.reloadedQuestions ??= new WeakMap();
const reloadedQuestions = owners.reloadedQuestions;
export function agentRestartHosts(): RestartHosts {
	for (const manager of owners.managers.values())
		if (manager.managerProtocol !== MANAGER_PROTOCOL)
			return {
				identity: "",
				refusal: `The retained agent manager uses ${manager.managerProtocol}; this code requires ${MANAGER_PROTOCOL}. Quit Pi and resume the saved session.`,
			};
	return {
		identity: JSON.stringify([...owners.managers].map(([root, manager]) => [root, manager.connectedStorageIds()])),
	};
}
/** Provider tool declarations retain an explicit string type. */
const StringEnum = <const T extends readonly string[]>(
	values: T,
	options: { readonly description?: string } = {},
): Schema<T[number]> => ({ type: "string", enum: [...values], ...options });
const id = str({ minLength: 1, maxLength: 256 });
const maybeTrust = opt(bool());
import { InterruptSelection, abortConflict } from "./interrupt-schema.ts";
const abort = obj(
	{
		interrupt: opt(InterruptSelection),
		sessionId: id,
		trust: maybeTrust,
		background: opt(bool({ description: ABORT_BACKGROUND_DESCRIPTION })),
		release: opt(bool({ description: "Request host retirement after abort." })),
		timerId: opt(int({ minimum: 1, description: "From agent_status. Cancel only this timer." })),
	},
	{},
);
const replyRecipient = opt(str({ minLength: 1, maxLength: 256, description: "Defaults to this session." }));
const message = obj({ sessionId: id, message: str({ minLength: 1 }), replyTo: replyRecipient }, {});
const checkIn = SPAWN_CHECK_IN;
const send = obj(
	{
		sessionId: id,
		message: str({ minLength: 1 }),
		replyTo: replyRecipient,
		deliverAt: opt(
			str({
				minLength: 1,
				description: TIMER_DEADLINE_DESCRIPTION,
			}),
		),
		mode: opt(StringEnum(["followUp", "steer", "report"], { description: "Defaults to followUp." })),
		passive: opt(bool({ description: "Report mode only." })),
		passiveResult: PassiveResultParameter,
		checkInMinutes: checkIn,
		expectReply: opt(
			bool({
				description: "Ordinary primary only. Receive a reply or non-reply notice as an event.",
			}),
		),
		inReplyTo: opt(
			str({
				minLength: 1,
				maxLength: 512,
				description: "Question ID from this session. Set sessionId to the asker.",
			}),
		),
	},
	{},
);
const spawn = SpawnParameters;
const brief = briefParameters(SPAWN_FIELDS, checkIn);
const creationKeys = SPAWN_CREATION_KEYS;
const nativeEntryId = int({ minimum: 1 });
const inspect = obj(
	{
		sessionId: id,
		view: opt(StringEnum(["history", "activity", "branch", "search", "exact", "result", "operator"])),
		snapshotId: opt(str({ maxLength: 36, description: "Handover receipt for operator view." })),
		cursor: opt(map(unknown())),
		limit: opt(int({ minimum: 1, maximum: 200 })),
		entryId: opt(nativeEntryId),
		fromId: opt(nativeEntryId),
		offset: opt(int({ minimum: 0 })),
		query: opt(str({ minLength: 1, maxLength: 256 })),
		source: opt(StringEnum(["user", "assistant", "toolResult", "summary", "custom"])),
		submissionId: opt(nativeEntryId),
		requestId: opt(str({ minLength: 1 })),
		operationId: opt(id),
		receiptCursor: opt(
			str({
				minLength: 1,
				maxLength: 2048,
				description: "Result view only. Use receiptGroup.next, not an answer or history cursor.",
			}),
		),
		finalReport: opt(
			bool({
				description: "Result view only. Read the declared work's final report; continue with offset.",
			}),
		),
	},
	{},
);
const compact = obj(
	{
		sessionId: id,
		instructions: opt(str()),
		summary: opt(str({ minLength: 1, maxLength: MAX_CONTINUITY_SUMMARY })),
	},
	{},
);
const configure = obj(
	{
		sessionId: id,
		preset: PresetParameter,
		name: opt(str({ maxLength: 256 })),
		model: opt(str({ maxLength: 512, description: "Exact provider/model ID." })),
		thinkingLevel: opt(StringEnum(THINKING_LEVELS)),
		trust: maybeTrust,
	},
	{},
);
/** Compact storage text preserves the projection's measured JSON byte bound. */
function resultIndent(value: unknown): 2 | undefined {
	const row = value as { view?: string; format?: string; conversations?: unknown } | null;
	return row?.view === "fleet" || (row?.format === "compact" && Array.isArray(row.conversations)) ? undefined : 2;
}
const result = (value: unknown, schema?: Schema, text?: string): AgentToolResult<unknown> => ({
	...((value as { outcome?: string } | null)?.outcome === "failed" ? { isError: true } : {}),
	content: [
		{
			type: "text",
			text:
				text ??
				((value as { view?: string } | null)?.view === "result"
					? readableControlText(value)
					: typeof value === "string"
						? value
						: JSON.stringify(value, null, resultIndent(value))),
		},
	],
	details: value,
	structuredContent: schema ? structuredObservation(schema, value) : JSON.parse(JSON.stringify(value ?? null)),
});
function modelVisibleText(
	name: AgentControlToolName,
	input: Record<string, unknown>,
	value: unknown,
): string | undefined {
	if (name === "agent_brief" && input.preview === true) return briefPreviewText(value as BriefPreview);
	const compact = (value as { text?: unknown } | null)?.text;
	if (name === "agent_compact" && typeof compact === "string") return compact;
	if (name === "agent_spawn") return dispatchReceiptText(value);
	if (name === "agent_brief") return dispatchReceiptText(value, input.sessionId === undefined ? "spawn" : "dispatch");
	if (name === "agent_list") return listReceiptText(value);
	if (name === "agent_send" && (value as { disposition?: unknown } | null)?.disposition === "scheduled")
		return `${controlText(value)}\n${TIMER_HOST_BOUNDARY}`;
	if (name === "agent_status" || name === "agent_intent") return controlText(value);
	if (name === "agent_inspect" && (value as { view?: unknown } | null)?.view !== "result") return controlText(value);
	return undefined;
}

function controlToolResult(
	name: AgentControlToolName,
	input: Record<string, unknown>,
	value: unknown,
	schema: Schema | undefined,
): AgentToolResult<unknown> {
	const projected = name === "agent_send" && input.mode === "report" ? projectReportReceipt(value) : value;
	const receipt =
		name === "agent_configure"
			? configurationReceipt(projected)
			: name === "agent_profile" && input.action === "update"
				? profileUpdateReceipt(projected)
				: undefined;
	if (receipt !== undefined) return { ...result(receipt, schema, controlText(receipt)), details: projected };
	return result(projected, schema, modelVisibleText(name, input, projected));
}
function releaseCommandOutcome(value: unknown, label: string, sessionId: string): ActionOutcome {
	const state = value as {
		retiring?: boolean;
		aborted?: { cold?: boolean };
		blockers?: string[];
		writesPlaced?: number;
	} | null;
	const writes = state?.writesPlaced ?? 0;
	const placed = writes > 0 ? `; placed ${writes} leftover ${writes === 1 ? "write" : "writes"}` : "";
	if (state?.retiring === true)
		return {
			text: `Release of “${label}”: ${state.aborted?.cold === true ? "no live host to retire" : "host retirement requested"}${placed}.`,
			sessionId,
			kind: "info",
		};
	return {
		text: `The host of “${label}” stays open${state?.blockers?.length ? `: ${state.blockers.join("; ")}` : ""}${placed}`,
		sessionId,
		kind: "warning",
	};
}

const observationSchemas: Partial<Record<AgentControlToolName, Schema>> = {
	agent_spawn: DispatchOutputSchema,
	agent_brief: BriefOutputSchema,
	agent_send: DispatchOutputSchema,
	agent_steer: DispatchOutputSchema,
	agent_list: ProfiledListOutputSchema,
	agent_profile: ProfileToolOutputSchema,
	agent_status: StatusToolOutputSchema,
	agent_inspect: InspectToolOutputSchema,
};
const caller = (ctx: ExtensionContext, pi: ExtensionAPI): AgentCaller => ({
	id: ctx.sessionManager.getSessionId(),
	cwd: ctx.cwd,
	name: ctx.sessionManager.getSessionName(),
	...(ctx.model ? { model: { provider: ctx.model.provider, modelId: ctx.model.id } } : {}),
	thinkingLevel: pi.getThinkingLevel(),
	preferenceCatalog: {
		getModel: (provider, modelId) => ctx.modelRegistry.find(provider, modelId),
		getModels: () => ctx.modelRegistry.getAll(),
	},
	validateModel: (model, level) => {
		const selected = ctx.modelRegistry.find(model.provider, model.modelId);
		if (!selected) throw new Error(missingModelMessage(model, ctx.modelRegistry.getError()));
		if (!isThinkingLevel(level)) throw new Error("Unknown reasoning level");
		return clampThinkingLevel(selected, level);
	},
});
const asText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));

function admitExecutionInput(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	name: string,
	callId: string,
	input: Record<string, unknown>,
): { admitted: Record<string, unknown>; admissionCaller: AgentCaller } {
	const admissionCaller = caller(ctx, pi);
	const key = `${name}:${callId}`;
	const digest = createHash("sha256")
		.update(JSON.stringify(Object.entries(input).sort(([a], [b]) => a.localeCompare(b))))
		.digest("hex");
	const entries = ctx.sessionManager.getBranch();
	const retained = (kind: string) =>
		entries.findLast(
			(entry) =>
				entry.type === "custom" &&
				entry.customType === kind &&
				(entry.data as { key?: unknown } | undefined)?.key === key,
		);
	const entry = retained("agent.preference-admission");
	const data = entry?.type === "custom" ? (entry.data as { digest: string; snapshot: unknown }) : undefined;
	if (data && data.digest !== digest) throw new Error("Agent control call ID belongs to different inputs");
	const snapshot = data
		? parsePreferenceSnapshot(data.snapshot)
		: readAgentPreferences(undefined, admissionCaller.preferenceCatalog);
	if (!data) pi.appendEntry("agent.preference-admission", { key, digest, snapshot });
	const selected = retained("agent.execution-selection");
	const admitted = {
		...input,
		preferenceSnapshot: snapshot,
		...(selected?.type === "custom"
			? { selection: parseExecutionSelection((selected.data as { selection: unknown }).selection) }
			: {}),
	};
	admissionCaller.retainExecutionSelection = (selection) => {
		pi.appendEntry("agent.execution-selection", { key, selection: parseExecutionSelection(selection) });
	};
	return { admitted, admissionCaller };
}

function ordinaryThreadSources(
	ctx: ExtensionContext,
): ThreadNoticeSource<ContextWithSystemEvent["messages"][number]>[] {
	let epoch = "initial";
	const sources: ThreadNoticeSource<ContextWithSystemEvent["messages"][number]>[] = [];
	for (const entry of ctx.sessionManager.buildContextEntries()) {
		if (entry.type === "message" && entry.message.role === "assistant") epoch = `entry:${entry.id}`;
		if (entry.type !== "custom_message" || entry.customType !== "agent.peer") continue;
		const details = entry.details as
			| { sourceId?: unknown; deliveryRecipient?: unknown; communicationPassive?: unknown }
			| undefined;
		if (
			typeof details?.sourceId !== "string" ||
			details.deliveryRecipient !== ctx.sessionManager.getSessionId() ||
			(details.communicationPassive as { value?: { kind?: unknown } } | undefined)?.value?.kind !== "notice"
		)
			continue;
		sources.push({
			sourceId: `${entry.id}:${details.sourceId}`,
			recipient: details.deliveryRecipient,
			epoch,
			passive: details.communicationPassive,
			message: {
				role: "custom",
				customType: entry.customType,
				content: entry.content,
				display: entry.display,
				details: entry.details,
				timestamp: new Date(entry.timestamp).getTime(),
			},
		});
	}
	return sources;
}

function isFreshPrimary(reason: string, ctx: ExtensionContext, retained: readonly { type: string }[]): boolean {
	return (
		(reason === "new" || reason === "startup") &&
		!sessionFileSaved(ctx) &&
		!retained.some((entry) => entry.type === "message")
	);
}

function sessionFileSaved(ctx: ExtensionContext): boolean {
	const path = ctx.sessionManager.getSessionFile();
	return path !== undefined && lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/** Refuse a delivery for a registration whose context now holds another session. */
function assertCurrentSession(ctx: ExtensionContext, sessionId: string): void {
	if (ctx.sessionManager.getSessionId() !== sessionId)
		throw primaryRefusal(
			"not-held",
			`This Pi process no longer holds session ${sessionId}; the delivery stays at its source for that session`,
		);
}

/** Whether an immediate delivery is a message from `sessionId` to itself. */
function isSelfMessage(details: unknown, sessionId: string): boolean {
	const sender = details as { senderKind?: unknown; senderIdentity?: unknown } | undefined;
	return sender?.senderKind === "session" && sender.senderIdentity === sessionId;
}

/** The resolved directory of agent sessions, created when absent; one manager serves each. */
function sessionsRoot(): string {
	const agentDir = process.env.PI_AGENT_DIR ?? getAgentDir();
	const configured = resolve(process.env.PI_AGENT_SESSIONS_DIR ?? join(agentDir, "agent-sessions"));
	mkdirSync(configured, { recursive: true, mode: 0o700 });
	return realpathSync(configured);
}

export function registerOrdinaryAgentExtension(pi: ExtensionAPI, originalEntrypoint = defaultOriginalEntrypoint): void {
	pi.registerFlag(UNREGISTERED_FLAG, {
		description: "Start an ordinary session without Agent presence or delivery; keep its normal transcript.",
		type: "boolean",
	});
	let unregistered = false;
	const requireRegistration = () => {
		if (unregistered)
			throw new Error("This session started without Agent registration; this operation is unavailable.");
	};
	const settingsAgentDir = process.env.PI_AGENT_DIR ?? getAgentDir();
	const disposeFactorySettings = publishSettings(pi.events, { agentDir: settingsAgentDir });
	const toolDisplay = collectToolDisplay(pi.events);
	const configureSettings = (host: AgentContributionHost) => {
		disposeFactorySettings();
		const disposeNativeSettings = publishSettings(pi.events, { agentDir: host.agentDir });
		host.onClose(disposeNativeSettings);
	};
	pi.events.emit("durable:contribution", {
		name: "agent",
		source: originalEntrypoint,
		async create(host: AgentContributionHost) {
			const native = await loadAgentNative();
			return native
				.createAgentContribution({
					source: originalEntrypoint,
					configureSettings,
					dispatch: (method, params, context) => native.resolveAgentControlDispatch()(method, params, context),
				})
				.create(host);
		},
	});
	const selfCompaction = new SelfCompaction((handler) => pi.on("turn_end", handler));
	const providerBlocks = new ProviderBlockNotes();
	const providerWindow = new OrdinaryProviderBlockWindow();
	let observedManager: AgentManager | undefined;
	// One record per tool owns its registration, its renderer fallback and its display publication. An ordinary
	// session registers `agent_yield`, whose record is the state note card.
	const observedRows = () => observedManager?.observedToolCardRows() ?? NO_AGENT_ROWS;
	const yieldCard = ordinaryWorkCard(ORDINARY_YIELD_TOOL, observedRows);
	const cards: Readonly<Record<string, AgentToolCard>> = {
		...createAgentToolCards(observedRows),
		[ORDINARY_YIELD_TOOL]: yieldCard,
	};
	pi.registerToolRenderer((name, next) => next() ?? cards[name]);
	publishToolDisplay(
		pi.events,
		Object.entries(cards).map(([name, presentation]) => ({ name, ...presentation })),
	);
	const primaries = new Map<string, AbortController>();
	/** Newest-first work items of each live session, retained by this extension and published on its endpoint. */
	const workReferences = new Map<string, PrimaryWorkReference[]>();
	/**
	 * Whether a session's first request can still be captured. This entry decides it, so a manager that an earlier
	 * release left for a reload cannot keep capture open with its own rule.
	 */
	const firstRequestOpen = new Map<string, boolean>();
	pi.events.on(WORK_REFERENCE_EVENT, (value) => {
		const event = parseWorkReferenceEvent(value);
		if (!event || !primaries.has(event.sessionId)) return;
		const { list, changed } = addWorkReference(workReferences.get(event.sessionId) ?? [], event.reference);
		workReferences.set(event.sessionId, list);
		if (!changed) return;
		pi.appendEntry(WORK_REFERENCES_ENTRY, { refs: list });
		eventManager()?.setPrimaryWorkRefs(event.sessionId, list);
	});
	const peerQuestions = new Map<string, { questions: PeerQuestions; notices: OwedNotices }>();
	let deferredByYield = false;
	/** One endpoint read: the asked primary's process has ended. */
	const sessionEnded = (peer: string) => primarySessionEnded(sessionsRoot(), peer);
	/**
	 * Probe the asked sessions of open questions before a reconciliation, so one whose crashed process left
	 * its PID to another process reads as ended. Current probes make this free; nothing open costs nothing.
	 */
	const verifyAskedSessions = async (questions: PeerQuestions | undefined): Promise<void> => {
		const asked = questions?.open().asked;
		if (asked === undefined || asked.length === 0) return;
		await verifyPrimaryOwners(
			sessionsRoot(),
			asked.map((question) => question.peer),
		);
	};
	/**
	 * The asker has no session that a notice can reach: an ordinary session whose endpoint is gone or names an
	 * ended process, or an identity without a catalog record. One endpoint read, and a catalog read only when
	 * no endpoint exists.
	 */
	const askerGone = (peer: string): boolean => {
		const state = primaryEndpointOwnerState(sessionsRoot(), peer);
		if (state === "dead") return true;
		const manager = eventManager();
		if (state !== "absent" || manager === undefined) return false;
		try {
			manager.nativeTarget(peer);
			return false;
		} catch {
			return true;
		}
	};
	/** A refused notice stays owed; an ordinary asker without a live endpoint receives it when it returns. */
	const sendNotice = async (ctx: ExtensionContext, question: OpenQuestion): Promise<void> => {
		const self = ctx.sessionManager.getSessionId();
		await getManager().control(
			"report",
			{
				sessionId: question.peer,
				message: noticeText(question, self, ctx.sessionManager.getSessionName()),
				requestId: `notice:${question.id}`,
				questionNotice: question.id,
				origin: "model",
			},
			caller(ctx, pi),
		);
	};
	/** Session start supplies the entries it already read, so the session is scanned once. */
	const questionState = (
		ctx: ExtensionContext,
		entries?: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
	) => {
		const id = ctx.sessionManager.getSessionId();
		let state = peerQuestions.get(id);
		if (!state) {
			const questions = new PeerQuestions((fact) => pi.appendEntry(PEER_QUESTION_ENTRY, fact), Date.now, id);
			const header = ctx.sessionManager.getHeader();
			questions.restore(
				entries ?? ctx.sessionManager.getEntries(),
				header?.parentSession === undefined ? undefined : header.timestamp,
			);
			const notices = new OwedNotices({
				send: (question) => sendNotice(ctx, question),
				reachable: (question) => !askerGone(question.peer),
				sent: (question) => {
					if (peerQuestions.get(id)?.questions === questions) questions.noticed(question.id, question.peer);
				},
			});
			state = { questions, notices };
			peerQuestions.set(id, state);
		}
		return state;
	};
	const questionsOf = (ctx: ExtensionContext, entries?: Parameters<typeof questionState>[1]): PeerQuestions =>
		questionState(ctx, entries).questions;
	/**
	 * A peer message counts when this session's model is given it: a question opens as received, and a reply
	 * or notice from the asked session closes the question it names. Placement, not admission, decides, so a
	 * delivery that is refused or dropped before placement changes no question.
	 */
	const placed = (ctx: ExtensionContext, details: unknown, text: string) => {
		const { question, reply, notice } = peerQuestionDetail(details);
		if (question === undefined && reply === undefined && notice === undefined) return;
		const { senderIdentity, message } = details as { senderIdentity?: unknown; message?: unknown };
		const state = questionState(ctx);
		if (reply !== undefined) state.questions.closed(reply, "answered", senderIdentity);
		if (notice !== undefined) state.questions.closed(notice, "unanswered", senderIdentity);
		// A report delivery carries its body apart from the header that the session reads.
		if (question === undefined || typeof senderIdentity !== "string") return;
		const evicted = state.questions.received(question, senderIdentity, typeof message === "string" ? message : text);
		if (evicted !== undefined) state.notices.owe([evicted]);
	};
	/** A received question owes its notice once the run that could answer it stops without a yield or reply. */
	const noticeUnanswered = (ctx: ExtensionContext, deferred?: ReadonlySet<string>) => {
		const state = peerQuestions.get(ctx.sessionManager.getSessionId());
		if (state === undefined) return;
		const unanswered = state.questions.unanswered();
		const due = deferred === undefined ? unanswered : unanswered.filter((question) => !deferred.has(question.id));
		if (due.length > 0) state.notices.owe(due);
	};
	/** Peer messages that start no run and that Pi holds to the end of the current turn, per session. */
	const heldPlacements = new Map<string, Array<{ details: unknown; text: string }>>();
	/** Pi appended every held message before the next turn starts and before the run settles. */
	const placeHeld = (ctx: ExtensionContext) => {
		const held = heldPlacements.get(ctx.sessionManager.getSessionId());
		if (held === undefined || held.length === 0) return;
		for (const { details, text } of held.splice(0)) placed(ctx, details, text);
	};
	const endQuestions = (id: string) => {
		peerQuestions.get(id)?.notices.close();
		peerQuestions.delete(id);
	};
	const primaryDeliveries = new Map<
		string,
		{ retention: PrimaryRetention; inbox: PrimaryInbox; flush(wake?: boolean): void }
	>();
	/** Registered sessions whose file Pi has not written yet; deliveries for them wait at their sources. */
	const unsavedSessions = new Set<string>();
	/** Pi writes the file with the first message; from then on the session takes its waiting deliveries. */
	const observeSaved = (ctx: ExtensionContext) => {
		const id = ctx.sessionManager.getSessionId();
		if (!unsavedSessions.has(id) || !sessionFileSaved(ctx)) return;
		unsavedSessions.delete(id);
		// A manager that a reload kept can predate this method; its own registration scan remains the path then.
		const manager = eventManager();
		if (typeof manager?.primaryRetains === "function") manager.primaryRetains(id);
	};
	let threadNoticeLifecycle = 0;
	let threadNoticeSnapshots: ThreadRangeSnapshot[] = [];
	const resetThreadNotices = () => {
		threadNoticeLifecycle++;
		threadNoticeSnapshots = [];
	};
	const getManager = (root = sessionsRoot()): AgentManager => {
		const existing = owners.managers.get(root);
		if (existing) {
			if (existing.managerProtocol !== MANAGER_PROTOCOL)
				throw new Error(
					`The retained agent manager uses ${existing.managerProtocol}; this code requires ${MANAGER_PROTOCOL}. Restart Pi before agent controls.`,
				);
			observedManager = existing;
			return existing;
		}
		const manager = new AgentManager({
			root,
			agentDir: process.env.PI_AGENT_DIR ?? getAgentDir(),
			packageDir: getPackageDir(),
			observeLiveActivity: true,
			superviseHosts: true,
		});
		owners.managers.set(root, manager);
		observedManager = manager;
		return manager;
	};
	/**
	 * The manager for an event handler. A manager that earlier code of this process created with another
	 * protocol gives undefined: session start reports it once, and events change nothing until Pi restarts.
	 */
	const eventManager = (): AgentManager | undefined => {
		if (unregistered) return undefined;
		const root = sessionsRoot();
		const existing = owners.managers.get(root);
		return existing !== undefined && existing.managerProtocol !== MANAGER_PROTOCOL ? undefined : getManager(root);
	};
	const operatorProvenance = registerOperatorProvenance(pi, sessionsRoot, (input) =>
		getManager().acceptHandoverThread(input),
	);
	pi.events.on("durable:launch-provider", (query) => {
		if (query === null || typeof query !== "object" || typeof (query as { provide?: unknown }).provide !== "function")
			throw new Error("Independent launch discovery requires provide()");
		(query as { provide: (launch: IndependentCommandLaunch) => void }).provide(
			withIndependentExecution((input) => {
				const manager = getManager();
				if (input.execution !== undefined && manager.launchIndependent.supportsExecutionOverride !== true)
					throw new Error("The retained Agent manager does not support execution overrides. Restart Pi to use them.");
				return manager.launchIndependent(input);
			}),
		);
	});
	let agentFigures = "";
	/** "Agent app update" while the app's background install runs, beside the figures. */
	let appUpdateText: string | undefined;
	let workingAgents: readonly WorkingAgent[] = [];
	let shownWorking = workingKey([]);
	/** Agents in this session's scope that need intervention, with the sent-work targets they serve. */
	let stuckAgents: ReadonlySet<string> = new Set();
	const initialPreferences = readPreferenceViews();
	let registrationPreferences = initialPreferences.snapshot;
	let currentPreferences = registrationPreferences;
	let promptPreferences = initialPreferences.prompt;
	const continuity = new OrdinaryContinuity({
		append: (fact) => pi.appendEntry(ORDINARY_CONTINUITY_ENTRY, fact),
		retainNote: (note) => pi.appendEntry(CONTINUITY_NOTE_ENTRY, note),
		questions: (sessionId) => {
			const questions = peerQuestions.get(sessionId)?.questions;
			if (questions === undefined) return undefined;
			const ended = questions.reconcile(sessionEnded);
			return { ...questions.open(), ended };
		},
		budget: (provider, modelId) =>
			currentPreferences.document?.preferences?.contextBudgetTokens?.[`${provider}/${modelId}`],
		diagnose: (sessionId, text) => eventManager()?.continuityNoteFailure(sessionId, text),
	});
	/** Whether work that this session sent with the agent tools will still come back and start a turn. */
	const workOut = (sessionId: string): boolean =>
		continuity.open(sessionId).length > 0 || (peerQuestions.get(sessionId)?.questions.open().asked.length ?? 0) > 0;
	/** Grey without open work, red while open work waits on an agent that needs intervention, yellow otherwise. */
	const dotColour = (sessionId: string, out: boolean): "muted" | "error" | "warning" => {
		if (!out) return "muted";
		const stuck = continuity
			.open(sessionId)
			.some((fact) => stuckAgents.has(sentWorkIdentity(fact.sessionId) ?? fact.sessionId));
		return stuck ? "error" : "warning";
	};
	/**
	 * The footer cell, then the figures: a yellow dot while work of this session is out, a red dot while that work
	 * waits on an agent that needs intervention, and a hollow grey dot when no work is out. The cell stays while the
	 * session has agents or work out; only the interactive terminal draws colour.
	 */
	/** Above the editor, while agents of this session's tree work: one line per working agent. */
	const showWorking = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		const key = workingKey(workingAgents);
		if (key === shownWorking) return;
		shownWorking = key;
		const agents = workingAgents;
		ctx.ui.setWidget(
			"agent",
			agents.length
				? (_tui, theme) => ({ render: (width) => workingLines(agents, width, theme), invalidate() {} })
				: undefined,
		);
	};
	const showAgentCell = (ctx: ExtensionContext) => {
		if (unregistered) return;
		// Over a retained manager of another protocol, agent events change nothing, the footer included.
		const retained = owners.managers.get(sessionsRoot());
		if (retained !== undefined && retained.managerProtocol !== MANAGER_PROTOCOL) return;
		showWorking(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		const out = workOut(sessionId);
		const update = appUpdateText ? ` · ${appUpdateText}` : "";
		if (!agentFigures && !out) {
			ctx.ui.setStatus("agent", appUpdateText);
			return;
		}
		const glyph = out ? "●" : "○";
		const mark = ctx.mode === "tui" ? ctx.ui.theme.fg(dotColour(sessionId, out), glyph) : glyph;
		ctx.ui.setStatus("agent", `${mark} ${agentFigures || "agents"}${update}`);
	};
	/** A scheduled send is open from its schedule until the result of its delivery, which carries the same request ID. */
	const recordScheduledSend = (ctx: ExtensionContext, outcome: unknown, requestId: string): void => {
		const { timerId, identity } = (outcome ?? {}) as { timerId?: unknown; identity?: unknown };
		if (typeof identity !== "string" || typeof timerId !== "number" || !Number.isSafeInteger(timerId) || timerId < 1)
			return;
		const sessionId = ctx.sessionManager.getSessionId();
		const target = sentWorkIdentity(identity) ?? identity;
		try {
			continuity.record(sessionId, { phase: "requested", sessionId: target, requestId, replyTo: sessionId, timerId });
		} catch (error) {
			eventManager()?.continuityFactFailure(sessionId, error);
		}
		showAgentCell(ctx);
	};
	/** A timer that a cancellation stopped delivers nothing, so the scheduled send that it carried closes here. */
	const closeCancelledSend = (ctx: ExtensionContext, outcome: unknown): void => {
		const { timerId, identity, status } = (outcome ?? {}) as {
			timerId?: unknown;
			identity?: unknown;
			status?: unknown;
		};
		if (status === "fired" || typeof identity !== "string" || typeof timerId !== "number") return;
		const sessionId = ctx.sessionManager.getSessionId();
		const target = sentWorkIdentity(identity) ?? identity;
		for (const fact of continuity.open(sessionId)) {
			if (fact.timerId !== timerId || fact.sessionId !== target) continue;
			try {
				continuity.record(sessionId, {
					phase: "refused",
					sessionId: fact.sessionId,
					requestId: fact.requestId,
					replyTo: fact.replyTo,
				});
			} catch (error) {
				eventManager()?.continuityFactFailure(sessionId, error);
			}
		}
		showAgentCell(ctx);
	};
	const refreshRegistrations = new Map<string, (snapshot: PreferenceSnapshot) => void>();
	const refreshPreferences = (ctx?: ExtensionContext): PreferenceSnapshot => {
		const { snapshot, prompt } = readPreferenceViews(undefined, ctx ? caller(ctx, pi).preferenceCatalog : undefined);
		currentPreferences = snapshot;
		promptPreferences = prompt;
		if (presetDeclaration(snapshot) !== presetDeclaration(registrationPreferences)) {
			registrationPreferences = snapshot;
			for (const refresh of refreshRegistrations.values()) refresh(snapshot);
		}
		return snapshot;
	};
	const control = async (
		method: string,
		input: Record<string, unknown>,
		ctx: ExtensionContext,
		signal?: AbortSignal,
	) => {
		if (!isPassiveHostOperation(method)) requireRegistration();
		return getManager().control(method, input, caller(ctx, pi), signal ? { signal } : undefined);
	};
	const collaborate = (input: Record<string, unknown>, ctx: ExtensionContext) => {
		if (input.action !== "list" && input.action !== "read") requireRegistration();
		return getManager().collaborate(input, caller(ctx, pi));
	};
	const prepareInput = (
		name: AgentControlToolName,
		input: Record<string, unknown>,
		ctx: ExtensionContext,
		callId: string,
	) => {
		requireRegistration();
		refreshPreferences(ctx);
		return admitExecutionInput(pi, ctx, name, callId, input);
	};
	const executeSpawn = (
		input: Record<string, unknown>,
		ctx: ExtensionContext,
		callId: string,
		admissionCaller?: AgentCaller,
	) =>
		getManager().spawn(
			{ ...input, origin: "model", requestId: `spawn:${ctx.sessionManager.getSessionId()}:${callId}` },
			admissionCaller ?? caller(ctx, pi),
		);
	const sendReport = (input: Record<string, unknown>, ctx: ExtensionContext, callId: string, signal?: AbortSignal) => {
		if (input.deliverAt !== undefined || input.replyTo !== undefined || input.checkInMinutes !== undefined)
			throw new Error("Report mode takes a recipient and message, not scheduling, replyTo, or check-ins");
		return control(
			"report",
			{ ...input, requestId: `report:${ctx.sessionManager.getSessionId()}:${callId}`, origin: "model" },
			ctx,
			signal,
		);
	};
	const sendImmediate = (input: Record<string, unknown>, ctx: ExtensionContext, signal?: AbortSignal) =>
		control(
			"submit",
			{
				...input,
				checkInMinutes: checkInMinutes(input.checkInMinutes),
				whenBusy: input.mode ?? "followUp",
				origin: "model",
			},
			ctx,
			signal,
		);
	/**
	 * A question is recorded after its admission, and a reply closes the received question after its
	 * admission. The asker's model is inside this tool call meanwhile, so the reply can only be placed at a
	 * later boundary, after the question is recorded.
	 */
	const sendQuestionOrReply = async (
		input: Record<string, unknown>,
		ctx: ExtensionContext,
		callId: string,
		signal?: AbortSignal,
	): Promise<unknown> => {
		const self = ctx.sessionManager.getSessionId();
		const refusal = questionInputRefusal(input, self);
		if (refusal !== undefined) throw new Error(refusal);
		requireRegistration();
		const { questions, notices } = questionState(ctx);
		const message = String(input.message ?? "");
		if (input.inReplyTo !== undefined) {
			const question = questions.replyTarget(input.inReplyTo, input.sessionId);
			const { expectReply: _expectReply, ...reply } = input;
			const receipt = await sendImmediate(reply, ctx, signal);
			notices.cancel(question.id);
			questions.replied(question.id, question.peer);
			return receipt;
		}
		// Questions to ended sessions close first, so they no longer count against the limit.
		await verifyAskedSessions(questions);
		const ended = questions.reconcile(sessionEnded);
		const endedQuestions = ended.length === 0 ? undefined : endedQuestionText(ended);
		const withEnded = (error: unknown) =>
			endedQuestions === undefined ? error : new Error(`${(error as Error).message}\n${endedQuestions}`);
		const id = `question:${self}:${callId}`;
		let receipt: unknown;
		try {
			questions.assertCanAsk();
			receipt = await sendImmediate({ ...input, requestId: id, expectReply: true }, ctx, signal);
		} catch (error) {
			throw withEnded(error);
		}
		questions.asked(id, String(input.sessionId), message);
		return { ...(receipt as Record<string, unknown>), ...(endedQuestions === undefined ? {} : { endedQuestions }) };
	};
	const steer = (input: Record<string, unknown>, ctx: ExtensionContext, signal?: AbortSignal) =>
		control("submit", { ...input, whenBusy: "steer", origin: "model" }, ctx, signal);
	const register = (
		name: AgentControlToolName,
		description: string,
		parameters: Schema<Record<string, unknown>>,
		execute: (
			input: Record<string, unknown>,
			ctx: ExtensionContext,
			callId: string,
			admissionCaller: AgentCaller | undefined,
			signal: AbortSignal | undefined,
		) => Promise<unknown>,
	): void => {
		const guidance = agentControlGuidance(name, "ordinary");
		const exposure: AgentControlExposure = AGENT_CONTROL_EXPOSURE[name];
		const schema = observationSchemas[name];
		const admitsPreset = ["agent_spawn", "agent_place", "agent_configure"].includes(name);
		const presetAware = admitsPreset || name === "agent_brief";
		const registerDefinition = (snapshot: PreferenceSnapshot): void =>
			pi.registerTool({
				name,
				label: name.replace("agent_", "Agent "),
				description,
				promptGuidelines: [...(guidance.guidelines ?? [])],
				parameters: presetAware
					? {
							...parameters,
							properties: {
								...(parameters.properties as Record<string, Schema>),
								preset: presetParameter(snapshot).schema,
							},
						}
					: parameters,
				outputSchema: schema ?? unknown(),
				...(exposure === "direct" ? {} : { exposure }),
				async execute(callId, input: Static<typeof parameters>, signal, _update, ctx) {
					const { admitted, admissionCaller } = admitsPreset
						? prepareInput(name, input, ctx, callId)
						: { admitted: input, admissionCaller: undefined };
					// The signal withdraws only this caller's wait; work that a host admitted keeps running.
					const value = await execute(admitted, ctx, callId, admissionCaller, signal);
					const output = controlToolResult(name, input, value, schema);
					appendProviderBlockReceipt(name, output.content, value, providerBlocks, Date.now());
					return output;
				},
				renderCall: cards[name].renderCall,
				renderResult: cards[name].renderResult,
			});
		if (presetAware) refreshRegistrations.set(name, registerDefinition);
		registerDefinition(registrationPreferences);
	};
	pi.registerTool({
		name: "agent_intent",
		label: "Agent intent",
		promptGuidelines: [...(AGENT_CONTROL_GUIDANCE.agent_intent.guidelines ?? [])],
		description:
			"Read related efforts or publish or clear your own dependency claim without a model wake. A claim is not authority or a lock.",
		parameters: IntentParams,
		outputSchema: unknown(),
		async execute(_callId, input: Static<typeof IntentParams>, _signal, _update, ctx) {
			validateIntentInput(input);
			const { action, ...fields } = input;
			const ownerId = ctx.sessionManager.getSessionId();
			if (action === "read") {
				const value = { awareness: await getManager().awareness(ownerId, ctx.cwd) };
				return controlToolResult("agent_intent", input, value, undefined);
			}
			requireRegistration();
			const { receipt, card } = await getManager().publishIntent(
				ownerId,
				action === "clear" ? undefined : (fields as Omit<PrimaryIntentClaim, "updatedAt">),
			);
			return {
				...controlToolResult("agent_intent", input, receipt, undefined),
				details: { published: { ...receipt.published, ...card } },
			};
		},
		renderCall: cards.agent_intent.renderCall,
		renderResult: cards.agent_intent.renderResult,
	});
	register(
		"agent_collaborate",
		`${COLLABORATE_DESCRIPTION} To create in your own session, omit sessionId. Reads start no host.`,
		CollaborationParams,
		(input, ctx, callId) =>
			collaborate(
				{ ...input, origin: "model", requestId: `collaboration:${ctx.sessionManager.getSessionId()}:${callId}` },
				ctx,
			),
	);
	registerOrdinaryWork(pi, yieldCard, {
		assertAvailable: requireRegistration,
		waiting: (sessionId) => continuity.open(sessionId),
		prepareQuestions: (sessionId) => verifyAskedSessions(peerQuestions.get(sessionId)?.questions),
		questions: (sessionId) => {
			const questions = peerQuestions.get(sessionId)?.questions;
			if (questions === undefined) return { open: [] };
			const ended = questions.reconcile(sessionEnded);
			return { open: questions.open().asked, ...(ended.length === 0 ? {} : { ended: endedQuestionText(ended) }) };
		},
	});
	register(
		"agent_profile",
		"Set sessionId to read an agent's role and sourced expertise. To update them, supply the current expectedRevision. Edits take effect at a tool boundary without a model wake.",
		ProfileParams,
		(input, ctx, callId, _admissionCaller, signal) => {
			if (typeof input.sessionId !== "string") throw new Error("A primary profile control requires an agent sessionId");
			return control(
				input.action === "read" ? "profile-read" : "profile-update",
				{ ...input, requestId: `profile:${ctx.sessionManager.getSessionId()}:${callId}` },
				ctx,
				signal,
			);
		},
	);
	register(
		"agent_spawn",
		"Create a Durable agent or reuse a standing root by handle. Reuse keeps its settings. Without a prompt the tool sends no new work.",
		spawn,
		executeSpawn,
	);
	/** Admit a rendered brief to an existing agent. An omitted mode or interval stays absent: the host transport refuses undefined fields. */
	const briefExisting = (
		input: Record<string, unknown>,
		message: string,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
	) => {
		const target = { sessionId: input.sessionId, message, ...passiveResultFields(input.passiveResult) };
		if (input.mode === "steer" && input.checkInMinutes === undefined) return steer(target, ctx, signal);
		const fields = {
			...target,
			...(input.mode === undefined ? {} : { mode: input.mode }),
			...(input.checkInMinutes === undefined ? {} : { checkInMinutes: input.checkInMinutes }),
		};
		return sendImmediate(fields, ctx, signal);
	};
	register("agent_brief", BRIEF_DESCRIPTION, brief, async (input, ctx, callId, _admissionCaller, signal) => {
		input = await withoutRecipientCwd(
			input,
			ctx.cwd,
			async () => {
				const manager = getManager();
				return briefTargetDirectory(await manager.resolveTarget(String(input.sessionId), signal), manager.catalog);
			},
			signal,
		);
		const inputProblems = briefInputProblems(input, creationKeys);
		if (input.preview !== true && inputProblems.length) throw new Error(briefRefusal(inputProblems, []));
		const sourceProblems = await checkBriefSources(input, async () => {
			const manager = getManager();
			return typeof input.sessionId === "string"
				? briefTargetDirectory(await manager.resolveTarget(input.sessionId, signal), manager.catalog)
				: briefCreationDirectory(input, ctx.cwd, manager.catalog);
		});
		const rendered = renderBrief(input);
		if (input.preview === true) return briefPreview(rendered, [...inputProblems, ...sourceProblems]);
		requireRegistration();
		if (inputProblems.length || sourceProblems.length) throw new Error(briefRefusal(inputProblems, sourceProblems));

		let value: unknown;
		if (input.sessionId === undefined) {
			const dispatch = {
				...briefCreationInput(input, creationKeys),
				prompt: rendered.text,
				...passiveResultFields(input.passiveResult),
				...(input.checkInMinutes === undefined ? {} : { checkInMinutes: input.checkInMinutes }),
			};
			const { admitted, admissionCaller } = prepareInput("agent_brief", dispatch, ctx, callId);
			value = await executeSpawn(admitted, ctx, callId, admissionCaller);
		} else value = await briefExisting(input, rendered.text, ctx, signal);
		return { ...(value as Record<string, unknown>), brief: rendered.brief };
	});
	register(
		"agent_list",
		"Find retained agents without a writer. Exact handles match first, with or without @. Follow coverage.next even after an empty page.",
		obj(
			{
				query: opt(str({ minLength: 1, maxLength: 256 })),
				cwd: opt(str()),
				limit: opt(int({ minimum: 1, maximum: 20 })),
				cursor: opt(str({ maxLength: 2048 })),
			},
			{},
		),
		(input) => getManager().list(input),
	);
	register(
		"agent_status",
		"Read agent state and related efforts. Use sessionId and detail:true for native tasks and timers. Ordinary presence is not live idle or branch state. For storage-page use its exact storageId; follow coverage.next unchanged, not an agent_list cursor. Fleet samples are not provider health.",
		StatusToolInputSchema,
		async (input, ctx) => {
			validateStatusDetail(input);
			const { detail: _detail, ...selectors } = input;
			validateStatusSelectors(selectors);
			if (input.view === "storage-page") {
				const page = storageStatusPageInput(selectors);
				const { projected } = await fitStorageStatusPage(page.limit, (limit) =>
					getManager().status({ ...page, limit }),
				);
				return projected;
			}
			const sessionId = input.sessionId as string | undefined;
			const view = input.view as "fleet" | undefined;
			const selection = validateFleetSelection(input);
			const selfId = !sessionId ? ctx?.sessionManager?.getSessionId() : undefined;
			const reportedUsage =
				view === "fleet" && ctx?.sessionManager?.getEntries
					? ordinaryReportedUsage(ctx.sessionManager.getEntries())
					: undefined;
			const value = await getManager().status(
				sessionId,
				view,
				selfId ? { id: selfId, cwd: ctx.cwd, reportedUsage } : undefined,
				selection,
			);
			if (sessionId === undefined) return value;
			if (input.detail === true) return presentSelectedWorkReads(value);
			return projectSelectedStatus(value);
		},
	);
	register(
		"agent_inspect",
		`${INSPECT_DESCRIPTION} ${OPERATOR_SNAPSHOT_GUIDANCE}`,
		inspect,
		(input, ctx, _callId, _admissionCaller, signal) => {
			if (input.requestId !== undefined && input.view !== "result")
				throw new Error("requestId selects only the result view");
			if (input.receiptCursor !== undefined && input.view !== "result")
				throw new Error("receiptCursor requires result view");
			if (input.finalReport !== undefined && input.view !== "result")
				throw new Error("finalReport requires result view");
			return control("inspect", input, ctx, signal);
		},
	);
	register(
		"agent_send",
		`Send work or a report. For interim notices use mode:report with sessionId set to the request's reply recipient, not its creator. Reports start no reply or check-in. ${PROGRESS_REPORT_GUIDANCE} Check the receipt for placement; admission alone proves no action. ${ACTIVE_DELIVERY_BOUNDARY} Messages to live ordinary primaries use immediate steer, not timers.`,
		send,
		(input, ctx, callId, _admissionCaller, signal) => {
			const refusal = passiveResultRefusal(input);
			if (refusal !== undefined) throw new Error(refusal);
			const { passiveResult, ...other } = input;
			input = { ...other, ...passiveResultFields(passiveResult) };
			if (input.expectReply === true || input.inReplyTo !== undefined)
				return sendQuestionOrReply(input, ctx, callId, signal);
			if (input.passive !== undefined && input.mode !== "report")
				throw new Error("passive is valid only for report mode");
			const { expectReply: _expectReply, inReplyTo: _inReplyTo, ...fields } = input;
			input = fields;
			if (input.mode === "report") return sendReport(input, ctx, callId, signal);
			if (input.deliverAt === undefined) return sendImmediate(input, ctx, signal);
			if (input.replyTo !== undefined) throw new Error("replyTo cannot be combined with deliverAt");
			const requestId = `timer-delivery:send:${ctx.sessionManager.getSessionId()}:${callId}`;
			return control(
				"timer-schedule",
				{
					sessionId: input.sessionId,
					message: input.message,
					deliverAt: input.deliverAt,
					mode: input.mode ?? "followUp",
					checkInMinutes: checkInMinutes(input.checkInMinutes),
					origin: "model",
					scheduleId: `timer:send:${ctx.sessionManager.getSessionId()}:${callId}`,
					requestId,
				},
				ctx,
				signal,
			).then((scheduled) => {
				recordScheduledSend(ctx, scheduled, requestId);
				return scheduled;
			});
		},
	);
	register(
		"agent_steer",
		"Correct current work through its Durable owner. A busy agent reads it after its current tool round. Attribute the correction and preserve any operator scope.",
		message,
		(input, ctx, _callId, _admissionCaller, signal) => steer(input, ctx, signal),
	);
	register("agent_abort", ABORT_DESCRIPTION, abort, (input, ctx, _callId, _admissionCaller, signal) => {
		const conflict = abortConflict(input);
		if (conflict !== undefined) throw new Error(conflict);
		if (input.interrupt)
			return control("interrupt-continue", { sessionId: input.sessionId, interrupt: input.interrupt }, ctx, signal);
		if (input.timerId !== undefined)
			return control("timer-cancel", { sessionId: input.sessionId, timerId: input.timerId }, ctx, signal).then(
				(cancelled) => {
					closeCancelledSend(ctx, cancelled);
					return cancelled;
				},
			);
		const { release, ...params } = input;
		return control(release === true ? "release" : "abort", params, ctx, signal);
	});
	register(
		"agent_attach",
		"Connect to a Durable storage host without new input. Optionally set its model or reasoning level while idle. Retained unfinished work resumes automatically.",
		obj({ sessionId: id, model: opt(str()), thinkingLevel: opt(StringEnum(THINKING_LEVELS)), trust: maybeTrust }, {}),
		(input, ctx, _callId, _admissionCaller, signal) => control("attach", input, ctx, signal),
	);
	register(
		"agent_fork",
		"Fork an agent for side work: create an idle native conversation branch in the same storage. The source remains unchanged.",
		obj({ sessionId: id, entryId: opt(id), trust: maybeTrust }, {}),
		(input, ctx, _callId, _admissionCaller, signal) => control("fork", input, ctx, signal),
	);
	register(
		"agent_rewind",
		"Fork before a mistaken entry and redo the work under your correction. The source stays unchanged. Files remain current.",
		obj({ sessionId: id, entryId: id, correction: str({ minLength: 1 }), trust: maybeTrust }, {}),
		(input, ctx, _callId, _admissionCaller, signal) => control("rewind", { ...input, origin: "model" }, ctx, signal),
	);
	register(
		"agent_configure",
		"Change an idle Durable agent's name, model, preset or reasoning level without new work. Omitted fields keep their current values unless the selected preset supplies them.",
		configure,
		(input, ctx, callId, admissionCaller) =>
			getManager().control(
				"configure",
				{ ...input, requestId: `configure:${ctx.sessionManager.getSessionId()}:${callId}` },
				admissionCaller ?? caller(ctx, pi),
			),
	);
	register(
		"agent_command",
		"Invoke a native contribution command, reload registrations, or fork to a tree entry through its Durable owner.",
		obj({ sessionId: id, name: str({ minLength: 1 }), args: opt(str()) }, {}),
		(input, ctx, _callId, _admissionCaller, signal) => control("command", { ...input, origin: "model" }, ctx, signal),
	);
	register(
		"agent_place",
		`Use the longest directory binding or create one. A prompt starts work and results arrive automatically. ${PLACE_PRESET_GUIDANCE} ${EXECUTION_PRESET_GUIDANCE}`,
		obj(
			{
				area: opt(str()),
				preset: PresetParameter,
				rosterOverride: RosterOverrideParameter,
				model: opt(str({ description: "Exact provider/model ID." })),
				thinkingLevel: opt(StringEnum(THINKING_LEVELS)),
				topic: opt(str()),
				prompt: opt(str()),
				checkInMinutes: checkIn,
				trust: maybeTrust,
			},
			{},
		),
		(input, ctx, callId, admissionCaller) =>
			getManager().place(
				{ ...input, origin: "model", requestId: `place:${ctx.sessionManager.getSessionId()}:${callId}` },
				admissionCaller ?? caller(ctx, pi),
			),
	);
	register(
		"agent_compact",
		"Compact without stopping active work. For primary self-compaction pass summary with purpose, corrections, evidence and unresolved questions; it applies after this tool batch. For a Durable target use optional instructions instead.",
		compact,
		async (input, ctx, callId, _admissionCaller, signal) => {
			if (input.sessionId === ctx.sessionManager.getSessionId()) {
				if (input.instructions !== undefined)
					throw new Error("Primary self-compaction accepts summary, not instructions");
				const usage = ctx.getContextUsage();
				const compaction = {
					identity: String(input.sessionId),
					self: true,
					name: ctx.sessionManager.getSessionName(),
					provider: ctx.model?.provider,
					modelId: ctx.model?.id,
					thinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel(),
					...(usage === undefined
						? {}
						: { before: { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent } }),
					summaryChars: typeof input.summary === "string" ? input.summary.length : undefined,
				};
				selfCompaction.request(String(input.sessionId), callId, input.summary as string | undefined);
				return { text: "Continuity summary queued for this completed tool batch.", status: "queued", compaction };
			}
			if (input.summary !== undefined) throw new Error("Another agent's compaction accepts instructions, not summary");
			return control("compact", input, ctx, signal);
		},
	);

	const sessionHelp = "Type part of a session name or directory, then press Tab to insert its ID.";
	const outcome = (text: string, sessionId?: string, kind: ActionOutcome["kind"] = "success"): ActionOutcome =>
		sessionId === undefined ? { text, kind } : { text, sessionId, kind };
	const read = (text: string, sessionId?: string) => outcome(text, sessionId, "read");
	const excerpt = (value: string, limit = 48): string => {
		const collapsed = value.replace(/\s+/g, " ").trim();
		return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed;
	};
	const readLabel = async (sessionId: string) => {
		try {
			const response = (await getManager().status(sessionId)) as {
				conversation?: { name?: string; firstMessage?: string; identity?: string };
			};
			return response?.conversation;
		} catch {
			return undefined;
		}
	};
	const agentLabel = async (sessionId: string) => {
		const conversation = await readLabel(sessionId);
		return agentDisplayName({ ...conversation, id: conversation?.identity ?? sessionId });
	};
	// The reset tool retains its model-facing text independently of command labels.
	const resetToolLabel = async (sessionId: string) => {
		const conversation = await readLabel(sessionId);
		const name = typeof conversation?.name === "string" ? excerpt(conversation.name) : "";
		const first = typeof conversation?.firstMessage === "string" ? excerpt(conversation.firstMessage) : "";
		const id = typeof conversation?.identity === "string" ? conversation.identity : sessionId;
		const tail = id.slice(id.lastIndexOf(":") + 1);
		return name || first || (tail || id).slice(0, 8);
	};
	const actions: AgentCommandAction[] = [
		{
			name: "new",
			description: "Start a new Durable agent",
			args: [{ name: "task", rest: true, optional: true }],
			help: "In the TUI, /agent new alone opens the Agent app over the Rex tab on macOS, or the terminal form elsewhere; /agent new --terminal always opens the terminal form. Both offer every agent_spawn option. With a task, the agent starts at once in your current directory with the machine default preset. Its host survives this primary process.",
			run: async (args, ctx, onCreated) => {
				requireRegistration();
				const prompt = args.join(" ") || undefined;
				const created = (await getManager().spawn({ prompt, origin: "operator" }, caller(ctx, pi), onCreated)) as {
					sessionId: string;
					cwd?: string;
					status?: { name?: string };
				};
				const label = agentDisplayName({ id: created.sessionId, name: created.status?.name, firstMessage: prompt });
				const place = basename(created.cwd ?? ctx.cwd);
				return outcome(
					prompt === undefined ? `Created idle agent “${label}” in ${place}` : `Started agent “${label}” in ${place}`,
					created.sessionId,
				);
			},
		},
		{
			name: "list",
			description: "List Durable agents",
			args: [],
			help: "Read saved agents without a writer. Use agent_list to continue bounded pages.",
			run: async () => read(asText(await getManager().list())),
		},
		{
			name: "status",
			description: "Show agent state",
			args: [{ name: "session", optional: true, complete: "session" }],
			help: `Without a session, show bounded native conversation state. ${sessionHelp}`,
			run: async ([sessionId]) =>
				read(asText(await getManager().status(sessionId, undefined, undefined, {})), sessionId),
		},
		...["send", "steer"].map(
			(name): AgentCommandAction => ({
				name,
				description: `Send ${name === "steer" ? "a correction" : "a task or report"}`,
				...(name === "steer"
					? { confirm: "This admits a new direction for the selected agent. Admission does not prove action." }
					: {}),
				help: `${sessionHelp} After the session, write your message. ${name === "steer" ? "A busy agent reads the correction at its next tool boundary and applies it to its current work." : "A busy agent reads the message at its next tool boundary, as new work for the same run."}`,
				args: [
					{ name: "session", complete: "session" },
					{ name: "message", rest: true },
				],
				run: async ([sessionId, ...words], ctx) => {
					const receipt = await control(
						"submit",
						{
							sessionId,
							message: words.join(" "),
							whenBusy: name === "steer" ? "steer" : "followUp",
							origin: "operator",
						},
						ctx,
					);
					const label = await agentLabel(sessionId);
					// The receipt states whether the input is in the agent's context; an unplaced input waits for the next tool boundary.
					const admission = receipt as { placement?: unknown; deduped?: boolean } | null;
					if (admission?.deduped === true)
						return outcome(`Input for “${label}” was already admitted.`, sessionId, "info");
					const placement = admission?.placement;
					let placed = "";
					if (placement === "placed") placed = " (placed)";
					if (placement === "unplaced") placed = " (unplaced: the agent reads it at its next tool boundary)";
					return outcome(
						`${name === "steer" ? `Sent a correction to “${label}”` : `Sent a task to “${label}”`}${placed}`,
						sessionId,
					);
				},
			}),
		),
		{
			name: "abort",
			description: "Stop current work; keep the agent",
			confirm: "This stops the selected agent's current operation without deleting its evidence.",
			help: `${sessionHelp} Add release to request host retirement.`,
			args: [
				{ name: "session", complete: "session-control" },
				{ name: "release", optional: true },
			],
			run: async ([sessionId, release], ctx) => {
				if (release !== undefined && release !== "release") throw new Error("Use release or omit the second argument");
				const stopped = await control(release === "release" ? "release" : "abort", { sessionId }, ctx);
				const label = await agentLabel(sessionId);
				if (release === "release") return releaseCommandOutcome(stopped, label, sessionId);
				const state = stopped as { settled?: boolean } | null;
				return outcome(
					state?.settled === true ? `Stop settled for “${label}”.` : `Stop requested for “${label}”.`,
					sessionId,
					"info",
				);
			},
		},
		{
			name: "attach",
			description: "Connect to an agent; optionally change its idle model",
			help: `${sessionHelp} An explicit provider/model changes only an idle agent. No new input starts. Retained unfinished work resumes.`,
			args: [
				{ name: "session", complete: "session" },
				{ name: "model", optional: true },
			],
			run: async ([sessionId, model], ctx) => {
				const label = await agentLabel(sessionId);
				if (model !== undefined) {
					const configured = await configureOutcome(sessionId, label, async () => {
						const attached = (await control("attach", { sessionId, model }, ctx)) as { recovery?: unknown } | null;
						return typeof attached?.recovery === "string" ? { outcome: "applied" } : attached;
					});
					if (configured.kind === "error") return configured;
				} else await control("attach", { sessionId }, ctx);
				return outcome(
					model === undefined ? `Connected to “${label}”` : `Connected to “${label}” with ${model}`,
					sessionId,
				);
			},
		},
		{
			name: "fork",
			description: "Create an idle native branch",
			help: "Use an optional entry ID from agent_inspect. The source remains unchanged.",
			args: [
				{ name: "session", complete: "session" },
				{ name: "entry", optional: true },
			],
			run: async ([sessionId, entryId], ctx) => {
				const forked = (await control("fork", { sessionId, ...(entryId === undefined ? {} : { entryId }) }, ctx)) as {
					identity?: string;
					status?: { name?: string };
				};
				const identity = forked.identity;
				if (!identity) throw new Error("The host did not return a branch identity");
				const label = forked.status?.name ?? (await agentLabel(identity));
				return outcome(`Created branch “${label}”`, identity);
			},
		},
		{
			name: "compact",
			description: "Compact an agent through its owner",
			confirm: "This compacts at the next native boundary. Active work and queued input stay.",
			args: [
				{ name: "session", complete: "session-control" },
				{ name: "instructions", rest: true, optional: true },
			],
			run: async ([sessionId, ...words], ctx) => {
				const result = (await control(
					"compact",
					{ sessionId, ...(words.length ? { instructions: words.join(" ") } : {}) },
					ctx,
				)) as { status?: string };
				const label = await agentLabel(sessionId);
				const status = typeof result?.status === "string" ? result.status : "requested";
				return outcome(
					status === "completed" ? `Compacted “${label}”` : `Compaction ${status} for “${label}”`,
					sessionId,
					status === "completed" ? "success" : "info",
				);
			},
		},
		{
			name: "inspect",
			description: "Read retained conversation evidence",
			args: [{ name: "session", complete: "session" }],
			run: async ([sessionId], ctx) => read(asText(await control("inspect", { sessionId }, ctx)), sessionId),
		},
		{
			name: "rewind",
			description: "Redo work from a mistaken entry",
			confirm: "This creates a fork and starts corrected work against current files.",
			help: "Use an entry ID from agent_inspect. The source remains unchanged.",
			args: [{ name: "session", complete: "session" }, { name: "entry" }, { name: "correction", rest: true }],
			run: async ([sessionId, entryId, ...words], ctx) => {
				const result = (await control(
					"rewind",
					{ sessionId, entryId, correction: words.join(" "), origin: "operator" },
					ctx,
				)) as { identity?: string };
				const label = await agentLabel(sessionId);
				if (!result.identity) throw new Error("The host did not return a rewind identity");
				return outcome(`Rewound “${label}” before entry ${entryId}`, result.identity);
			},
		},
		{
			name: "configure",
			description: "Change an idle agent's configuration",
			args: [
				{ name: "session", complete: "session" },
				{ name: "configuration", rest: true },
			],
			run: async (args, ctx) => {
				const parsed = parseConfigurationArguments(args);
				return configureOutcome(parsed.sessionId, await agentLabel(parsed.sessionId), () =>
					control("configure", { sessionId: parsed.sessionId, ...parsed.patch }, ctx),
				);
			},
		},
		{
			name: "profile",
			description: "Read identity and expertise; edit role or expertise with a revision check",
			args: [{ name: "session", complete: "session" }],
			run: async (args, ctx) => {
				const { profileCommand } = await loadProfileDialog();
				return profileCommand((method, input, context) => control(method, input, context)).run(args, ctx);
			},
		},
		{
			name: "command",
			description: "Run a native contribution command",
			confirm: "This invokes a command with the selected owner's authority.",
			args: [{ name: "session", complete: "session" }, { name: "name" }, { name: "args", rest: true, optional: true }],
			run: async ([sessionId, name, ...args], ctx) => {
				const result = (await control(
					"command",
					{ sessionId, name, args: args.join(" "), origin: "operator" },
					ctx,
				)) as {
					reloaded?: boolean;
					text?: string;
				};
				const label = await agentLabel(sessionId);
				if (result?.reloaded !== true && typeof result?.text !== "string")
					throw new Error(`The host did not return a result for ${name}`);
				const commandText = result.text;
				return outcome(
					result?.reloaded === true
						? `Reloaded host registrations for “${label}”`
						: `Ran command ${name} on “${label}”${commandText ? `: ${commandText}` : ""}`,
					sessionId,
				);
			},
		},
		{
			name: "place",
			description: "Use a directory's agent",
			help: "The default is your current directory. A missing binding creates an agent. Use agent_place for directory paths with spaces.",
			args: [
				{ name: "area", optional: true },
				{ name: "task", optional: true, rest: true },
			],
			run: async ([area, ...words], ctx) => {
				requireRegistration();
				const prompt = words.join(" ") || undefined;
				const resolved = area ? resolve(ctx.cwd, area) : ctx.cwd;
				const result = (await getManager().place({ area: resolved, prompt, origin: "operator" }, caller(ctx, pi))) as {
					sessionId: string;
					status?: { name?: string };
				};
				if (!result.sessionId) throw new Error("The host did not return an agent identity");
				const label = result.status?.name || (await agentLabel(result.sessionId));
				return outcome(
					prompt === undefined
						? `Using “${label}” in ${basename(resolved)}`
						: `Task admitted for “${label}” in ${basename(resolved)}`,
					result.sessionId,
				);
			},
		},
		{
			name: "places",
			description: "List directory bindings",
			args: [],
			run: async () => {
				const book = getManager().places;
				const state = book.readState();
				if (state.kind === "absent") return read(asText([]));
				if (state.kind === "ok") return read(asText(state.bindings));
				if (state.usableBindings?.length)
					return outcome(
						`Directory binding list is incomplete: ${state.reason}.\n\n${asText(state.usableBindings)}`,
						undefined,
						"warning",
					);
				throw new PlaceBookError(book.file, state.reason);
			},
		},
		{
			name: "unbind",
			description: "Remove a directory binding without deleting its agent",
			confirm: "This removes the directory binding, not its agent.",
			help: "Use an exact directory from /agent places.",
			args: [{ name: "area" }],
			run: async ([area], ctx) => {
				requireRegistration();
				const resolved = resolve(ctx.cwd, area);
				const removed = getManager().places.unbind(resolved);
				return outcome(
					removed ? `Removed the directory binding for ${resolved}.` : `No directory binding exists for ${resolved}.`,
					undefined,
					removed ? "success" : "info",
				);
			},
		},
		...createResetTimerActions((ctx) => ({
			control: (method, input) => control(method, input, ctx),
			label: agentLabel,
		})),
	];
	registerResetTimerTools(
		pi,
		(ctx) => ({
			control: (method, input) => control(method, input, ctx),
			label: resetToolLabel,
		}),
		cards.agent_reset,
	);
	const agentAppPath = () => join(process.env.PI_AGENT_DIR ?? getAgentDir(), "agent-app", "AgentApp.app");
	let appUpdater: import("./app-update.ts").AgentAppUpdater | undefined;
	const updateAgentApp = async (ctx: ExtensionContext, explicit: boolean) => {
		const { AgentAppUpdater } = await import("./app-update.ts");
		appUpdater ??= new AgentAppUpdater();
		await appUpdater.check(
			agentAppPath(),
			{
				notify: (text, level) => ctx.ui.notify(text, level),
				status: (text) => {
					appUpdateText = text;
					showAgentCell(ctx);
				},
			},
			explicit,
		);
	};
	/** The Mac app over this Rex tab; anything that keeps it from opening leaves the terminal form. */
	const openAgentApp = async (ctx: ExtensionContext): Promise<AppOpening> => {
		if (process.platform !== "darwin") return { kind: "fallback" };
		requireRegistration();
		const [{ readAgentAppBuild }, launch] = await Promise.all([
			import("./native/build.mts"),
			import("./app-launch.ts"),
		]);
		// Outside a verified Rex pane the terminal form serves; the app's build is not involved.
		const origin = await launch.captureOrigin();
		if (!origin) return { kind: "fallback" };
		const app = agentAppPath();
		if (!(await readAgentAppBuild(app))) {
			void updateAgentApp(ctx, true);
			return {
				kind: "fallback",
				text: "The Agent app is not built yet; its build started. The terminal form opens this time.",
			};
		}
		const result = await launch.openAppPane({
			origin,
			argv: launch.appArgv(app, {
				owner: ctx.sessionManager.getSessionId(),
				cwd: ctx.cwd,
				agentDir: process.env.PI_AGENT_DIR ?? getAgentDir(),
				...(process.env.PI_AGENT_SESSIONS_DIR ? { sessionsDir: resolve(process.env.PI_AGENT_SESSIONS_DIR) } : {}),
			}),
			cwd: ctx.cwd,
		});
		if (result.outcome === "created")
			return {
				kind: "opened",
				text: "Opened the New agent window over this tab. On a terminal-only client, use /agent new --terminal.",
				level: "info",
			};
		// An uncertain opening may still show a window, so the form does not open beside it.
		if (result.outcome === "uncertain") return { kind: "opened", text: result.detail, level: "warning" };
		return { kind: "fallback", text: `${result.detail} The terminal form opens instead.` };
	};
	const command = createAgentCommand(
		actions,
		createAgentObservationSource({
			list: (input) => getManager().dashboardPage(input),
			subscribeRoster: (listener) => getManager().subscribeRoster(listener),
			snapshot: (id, params, signal) => getManager().snapshot(id, params, signal),
			observeLive: (id, scope, listener, signal) => getManager().observeLive(id, scope, listener, signal),
		}),
		{
			timers: (id, ctx) =>
				readAgentTimerRows({ control: (method, input) => control(method, input, ctx), label: agentLabel }, id),
			schedule: async (input, ctx) =>
				scheduleAgentInput({ control: (method, params) => control(method, params, ctx), label: agentLabel }, input),
			control,
			newAgent: async (request, ctx, onCreated) => {
				requireRegistration();
				const prompt = typeof request.spawn.prompt === "string" ? request.spawn.prompt : undefined;
				const created = (await getManager().spawn(
					{
						...request.spawn,
						origin: "operator",
						...(request.requestId === undefined ? {} : { requestId: `operator-new:${request.requestId}` }),
					},
					caller(ctx, pi),
					onCreated,
				)) as { sessionId: string; cwd?: string; status?: { name?: string } };
				const label = agentDisplayName({
					id: created.sessionId,
					name: created.status?.name,
					firstMessage: request.brief ? undefined : prompt,
				});
				const place = basename(created.cwd ?? ctx.cwd);
				return outcome(
					prompt === undefined ? `Created idle agent “${label}” in ${place}` : `Started agent “${label}” in ${place}`,
					created.sessionId,
				);
			},
			newDefaults: (ctx) =>
				newAgentDefaults(refreshPreferences(ctx), {
					cwd: ctx.cwd,
					ownership: "The answer to the task comes back to this session, as with agent_spawn.",
					models: ctx.modelRegistry.getAvailable(),
					checkInMinutes: checkInMinutes(undefined, "operator"),
				}),
			openApp: (ctx) => openAgentApp(ctx),
		},
		(input, ctx) => collaborate({ ...input, origin: "operator" }, ctx),
		async (ctx, page) => getManager().sessionFigures(ctx.sessionManager.getSessionId(), page),
		{
			efforts: (ctx) => getManager().awareness(ctx.sessionManager.getSessionId(), ctx.cwd),
			observeEffort: async (id) =>
				formatPrimaryObservation(await getManager().observePrimary(id, { view: "activity" })),
			messageEffort: async (id, text, ctx) => {
				await control("submit", { sessionId: id, message: text, origin: "operator" }, ctx);
				return { text: "Message delivered to the effort's primary. Delivery does not prove action." };
			},
		},
		dashboardPreferences(process.env.PI_AGENT_DIR ?? getAgentDir()),
		toolDisplay,
		(ctx) => getManager().dashboardTaskTargets(ctx.sessionManager.getSessionId()),
		(id) => getManager().status(id),
	);
	pi.registerCommand("agent", command);
	pi.registerShortcut("ctrl+alt+g", {
		description: "Open the agent dashboard",
		handler: (ctx) => command.openDashboard(ctx),
	});
	pi.registerCommand("id", createIdCommand());
	pi.registerCommand("restart", createRestartCommand({ hosts: agentRestartHosts, managedChild: () => false }));
	pi.registerMessageRenderer("agent.peer", renderAgentPeerMessage);
	pi.registerMessageRenderer(PEER_QUESTION_ENDED, renderAgentPeerQuestionEndedMessage);
	pi.registerMessageRenderer("application-message", renderAgentApplicationMessage);
	pi.registerMessageRenderer(SELF_COMPACTION_NOTICE, renderAgentCompactionMessage);
	pi.registerMessageRenderer(PLANNING_BUDGET_NOTICE, renderAgentPlanningBudgetMessage);
	pi.on("session_start", async (event, ctx) => {
		providerWindow.invalidate();
		resetThreadNotices();
		selfCompaction.clear();
		refreshPreferences(ctx);
		agentFigures = "";
		stuckAgents = new Set();
		const retained = ctx.sessionManager.getEntries();
		const optedOut = retained.some((entry) => entry.type === "custom" && entry.customType === UNREGISTERED_ENTRY);
		unregistered = optedOut || pi.getFlag(UNREGISTERED_FLAG) === true;
		workingAgents = [];
		showWorking(ctx);
		if (unregistered) {
			if (!optedOut) pi.appendEntry(UNREGISTERED_ENTRY);
			ctx.ui.setStatus("agent", undefined);
			return;
		}
		const retainedProtocol = owners.managers.get(sessionsRoot())?.managerProtocol;
		if (retainedProtocol !== undefined && retainedProtocol !== MANAGER_PROTOCOL) {
			ctx.ui.notify(
				`The retained agent manager uses ${retainedProtocol}; this code requires ${MANAGER_PROTOCOL}. Agent controls and agent events are off in this Pi process. Quit Pi and resume this session to use them.`,
				"warning",
			);
			return;
		}
		operatorProvenance.bind(ctx);
		if (
			ctx.mode === "tui" &&
			process.platform === "darwin" &&
			(event.reason === "startup" || event.reason === "reload")
		)
			void updateAgentApp(ctx, false).catch(() => {});
		await startPrimary(ctx, event.reason, retained);
	});
	async function startPrimary(
		ctx: ExtensionContext,
		reason: SessionStartEvent["reason"],
		retained: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
	) {
		const sessionId = ctx.sessionManager.getSessionId();
		const reloaded = reason === "reload" ? reloadedQuestions.get(ctx.sessionManager) : undefined;
		reloadedQuestions.delete(ctx.sessionManager);
		const deferred = reloaded?.signal.aborted === false ? reloaded.deferred : undefined;
		deferredByYield = deferred !== undefined;
		primaries.get(sessionId)?.abort();
		primaryDeliveries.get(sessionId)?.inbox.close();
		const abort = new AbortController();
		primaries.set(sessionId, abort);
		const purpose = retainedPurpose(ctx.sessionManager, reason);
		firstRequestOpen.set(sessionId, purpose.complete && purpose.canCapture && purpose.text === undefined);
		const workRefs = retainedWorkReferences(ctx.sessionManager);
		workReferences.set(sessionId, workRefs);
		const sendPeer = (text: string, details: unknown, wake: boolean) => {
			refreshPreferences(ctx);
			const leaf = ctx.sessionManager.getLeafId();
			pi.sendMessage(
				{ customType: "agent.peer", content: text, details, display: true },
				wake ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: false },
			);
			if (wake) return;
			// Pi appends a message that starts no run at once, or at the end of the current turn, and emits no
			// extension message_end for either; the session leaf shows the immediate append.
			if (ctx.sessionManager.getLeafId() !== leaf) placed(ctx, details, text);
			else heldPlacements.get(sessionId)?.push({ details, text });
		};
		const retention = new PrimaryRetention(
			ctx.sessionManager,
			() => ctx.isIdle(),
			(text, details) => {
				const wake = !(
					details !== null &&
					typeof details === "object" &&
					(details as { wake?: unknown }).wake === false
				);
				sendPeer(text, details, wake);
			},
		);
		const inbox = new PrimaryInbox(ctx.sessionManager, {
			idle: () => !abort.signal.aborted && ctx.isIdle(),
			// A waking send that never started its run, as when Pi's run preparation threw, places its rows
			// without a run; no run will answer a question among them, so its notice is due.
			startFailed: () => {
				flush(false);
				placeHeld(ctx);
				noticeUnanswered(ctx);
			},
		});
		const flush = (wake = true) => {
			if (abort.signal.aborted) return;
			try {
				if (!inbox.hasRows() || !ctx.isIdle()) return;
				inbox.flush((row, trigger) => sendPeer(row.text, row.details, trigger), wake);
			} catch (error) {
				ctx.ui.notify(`Primary inbox delivery paused: ${actionErrorCause(error)}`, "error");
			}
		};
		primaryDeliveries.set(sessionId, { retention, inbox, flush });
		const admitImmediate = (text: string, details: unknown, sourceId: string) => {
			if (isSelfMessage(details, sessionId)) throw new Error(SELF_MESSAGE_REFUSAL);
			if (retention.hasQueued(sourceId)) throw new Error("Primary delivery awaits its queued source-ledger notice");
			inbox.admit(sourceId, text, details);
			flush();
		};
		const deliverRetained = (text: string, details: unknown, sourceId: string) => {
			if (inbox.hasPending(sourceId)) throw new Error("Primary delivery awaits its inbox notice");
			retention.assertRetainable();
			// Only a result that the session file retains settles the requests that its tuples name.
			const results = deliveredResults(details);
			providerBlocks.observe(details);
			retention.deliver(sourceId, text, details);
			continuity.delivered(sessionId, results);
			showAgentCell(ctx);
		};
		heldPlacements.set(sessionId, []);
		endQuestions(sessionId);
		const restored = questionsOf(ctx, retained);
		await verifyAskedSessions(restored);
		const ended = restored.reconcile(sessionEnded);
		if (ended.length > 0)
			pi.sendMessage(
				{ customType: PEER_QUESTION_ENDED, content: endedQuestionText(ended), display: true },
				{ triggerTurn: false },
			);
		continuity.start(sessionId, retained);
		showAgentCell(ctx);
		if (ctx.sessionManager.getSessionFile() !== undefined && !sessionFileSaved(ctx)) unsavedSessions.add(sessionId);
		else unsavedSessions.delete(sessionId);
		await getManager().registerPrimary(sessionId, {
			liveActivity: (replacement) => pi.events.emit("harness:live-activity", replacement),
			freshSession: isFreshPrimary(reason, ctx, retained),
			sentWork: retainedSentWork(retained),
			retainSentWork: (sessionId) => pi.appendEntry(SENT_WORK_ENTRY, { sessionId }),
			retainContinuity: (fact) => {
				continuity.record(sessionId, fact);
				showAgentCell(ctx);
			},
			signal: abort.signal,
			cwd: ctx.cwd,
			sessionFile: ctx.sessionManager.getSessionFile(),
			name: ctx.sessionManager.getSessionName(),
			observedInput: purpose.text,
			observedInputComplete: purpose.complete,
			observedInputCanCapture: purpose.canCapture,
			get workRefs() {
				return workReferences.get(sessionId) ?? workRefs;
			},
			model: ctx.model ? { provider: ctx.model.provider, modelId: ctx.model.id } : undefined,
			thinkingLevel: pi.getThinkingLevel(),
			resumeInbox: flush,
			send: (text, details, sourceId, requireRetained) => {
				// After this extension's shutdown, a manager that still calls the registration gets a refusal
				// that its source retries, before anything reaches the inbox or the transcript.
				if (primaryDeliveries.get(sessionId)?.inbox !== inbox) throw new Error(PRIMARY_RELOADING_REFUSAL);
				assertCurrentSession(ctx, sessionId);
				if (!requireRetained) {
					admitImmediate(text, details, sourceId);
					return;
				}
				const refusal = retainedDeliveryRefusal(details, sessionId);
				if (refusal !== undefined) throw refusal;
				deliverRetained(text, details, sourceId);
			},
			receiveRetainedReplay: (details) => {
				if (primaryDeliveries.get(sessionId)?.inbox !== inbox) throw new Error(PRIMARY_RELOADING_REFUSAL);
				assertCurrentSession(ctx, sessionId);
				const refusal = retainedDeliveryRefusal(details, sessionId);
				if (refusal !== undefined) throw refusal;
				continuity.delivered(sessionId, deliveredResults(details));
				showAgentCell(ctx);
			},
			status: (text, stuck, working) => {
				agentFigures = text ?? "";
				stuckAgents = new Set(stuck);
				workingAgents = working ?? [];
				showAgentCell(ctx);
			},
			promptTrust: (cwd) => (ctx.hasUI ? promptProjectTrust(cwd, ctx.ui) : Promise.resolve(undefined)),
		});
		if (abort.signal.aborted) return;
		// An earlier process lost its run. A live reload preserves only questions whose notices were not yet due.
		noticeUnanswered(ctx, deferred);
		// A message can reach the file while the registration opens its channel.
		observeSaved(ctx);
	}
	pi.on("model_select", (event, ctx) => {
		eventManager()?.updatePrimary(ctx.sessionManager.getSessionId(), {
			model: { provider: event.model.provider, modelId: event.model.id },
		});
	});
	pi.on("thinking_level_select", (event, ctx) => {
		eventManager()?.updatePrimary(ctx.sessionManager.getSessionId(), { thinkingLevel: event.level });
	});
	pi.on("session_info_changed", (event, ctx) => {
		eventManager()?.updatePrimary(ctx.sessionManager.getSessionId(), { name: event.name });
	});
	pi.on("context_with_system", (event, ctx) => {
		const sources = ordinaryThreadSources(ctx);
		const associations = sources.length === 0 ? undefined : associateThreadNotices(event.messages, sources);
		if (!associations?.items.length) {
			threadNoticeSnapshots = [];
			return;
		}
		const projection = projectThreadNotices({
			scope: `${ctx.sessionManager.getSessionId()}:${threadNoticeLifecycle}`,
			messages: event.messages,
			associations,
			snapshots: threadNoticeSnapshots,
			marker: (original, text) => (original.role === "custom" ? { ...original, content: text } : original),
		});
		threadNoticeSnapshots = projection.snapshots;
		return { messages: projection.messages };
	});
	pi.on("session_compact", () => providerWindow.invalidate());
	pi.on("session_tree", (_event, ctx) => {
		providerWindow.invalidate();
		resetThreadNotices();
		// The new branch's own retained copy replaces the work items of the branch the session left.
		const id = ctx.sessionManager.getSessionId();
		if (!primaries.has(id)) return;
		const refs = retainedWorkReferences(ctx.sessionManager);
		workReferences.set(id, refs);
		eventManager()?.setPrimaryWorkRefs(id, refs);
	});
	const effortRun = async (ctx: ExtensionContext) => {
		const current = branchAwareness(ctx.sessionManager);
		let prompt: ReturnType<typeof effortPrompt> | undefined;
		if (!current?.stale || current.compacted) {
			try {
				prompt = effortPrompt(await getManager().awareness(ctx.sessionManager.getSessionId(), ctx.cwd, "prompt"));
			} catch {
				prompt = undefined;
			}
		}
		return ordinaryEffortRun(current, prompt);
	};
	pi.on("before_agent_start", async (event, ctx) => {
		refreshPreferences(ctx);
		event.systemPromptOptions.sections["agent-preferences"] = renderAgentPreferences(promptPreferences);
		let update: ReturnType<typeof ordinaryEffortRun>["update"];
		if (!unregistered) {
			event.systemPromptOptions.sections["agent-delivery"] = PEER_DELIVERY_GUIDANCE;
			const efforts = await effortRun(ctx);
			event.systemPromptOptions.sections["agent-efforts"] = efforts.section;
			if (efforts.baseline) pi.appendEntry(EFFORT_BASELINE_ENTRY, efforts.baseline);
			update = efforts.update;
		}
		const blocks = providerWindow.read(ctx.sessionManager, providerBlocks, Date.now());
		if (blocks !== undefined) event.systemPromptOptions.sections[PROVIDER_BLOCK_SECTION] = blocks;
		return update ? { message: update } : undefined;
	});
	pi.on("input", (event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const manager = eventManager();
		manager?.touchPrimary(id);
		// The first input of any source ends capture; only an interactive one supplies the first request.
		const open = firstRequestOpen.get(id) === true;
		firstRequestOpen.set(id, false);
		if (open && event.source === "interactive" && manager?.recordPrimaryInput(id, event.text, event.source))
			pi.appendEntry(EFFORT_PURPOSE_ENTRY, { source: "interactive", text: purposeExcerpt(event.text) });
	});
	// Pi emits input before it starts the run of a prompt. A run that starts without input, such as one that a
	// custom message triggers, leaves history before any typed request, so it ends capture too.
	pi.on("before_agent_start", (_event, ctx) => {
		firstRequestOpen.set(ctx.sessionManager.getSessionId(), false);
	});
	pi.on("context_with_system", (event, ctx) => continuity.context(event, ctx));
	pi.on("turn_end", (event, ctx) => continuity.turnEnd(event, ctx, selfCompaction.requested));
	const inboxBoundary = (event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) => {
		const inbox = primaryDeliveries.get(ctx.sessionManager.getSessionId())?.inbox.boundary();
		for (const entry of inbox?.entries ?? [])
			placed(ctx, entry.details, typeof entry.content === "string" ? entry.content : "");
		if (inbox) return { entries: [...event.entries, ...inbox.entries], continue: event.continue || inbox.continue };
	};
	pi.on("turn_end", async (event, ctx) => {
		const inbox = inboxBoundary(event, ctx);
		if (unregistered || event.outcome !== "completed" || !(event.context.canContinue || inbox?.continue)) return inbox;
		const update = await ordinaryLocalMainUpdate(ctx.sessionManager, ctx.cwd, ctx.signal);
		return update
			? { ...inbox, entries: [...(inbox?.entries ?? event.entries), { type: "custom_message", ...update }] }
			: inbox;
	});
	pi.on("agent_before_settle", inboxBoundary);
	// Pi stops for a tool batch only when every result requests termination. The finalised results
	// expose that flag at tool_execution_end, but the persisted tool messages do not carry it.
	const terminatingCalls = new Set<string>();
	let yieldedLastTurn = false;
	pi.on("tool_execution_end", (event, ctx) => {
		if (event.parentToolCallId === undefined && event.result?.terminate === true)
			terminatingCalls.add(event.toolCallId);
		eventManager()?.touchPrimary(ctx.sessionManager.getSessionId());
	});
	pi.on("agent_settled", (_event, ctx) => {
		selfCompaction.clear();
		eventManager()?.touchPrimary(ctx.sessionManager.getSessionId());
	});
	// Pi emits an extension message_end for a peer message that starts a run or a steer taken at a boundary;
	// a steer dropped by an abort never gets one. A message that starts no run gets none: sendPeer counts its
	// immediate append, and one held to the end of a turn counts at the next turn start or settlement.
	pi.on("turn_start", (_event, ctx) => {
		terminatingCalls.clear();
		yieldedLastTurn = false;
		placeHeld(ctx);
	});
	// Pi names the custom message that starts a run while it prepares that run.
	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "custom" || event.message.customType !== "agent.peer") return;
		const details = event.message.details as { sourceId?: unknown } | undefined;
		primaryDeliveries.get(ctx.sessionManager.getSessionId())?.inbox.runStarting(details?.sourceId);
	});
	pi.on("message_end", (event, ctx) => {
		observeSaved(ctx);
		const message = event.message as { role?: unknown; customType?: unknown; details?: unknown; content?: unknown };
		if (message.role !== "custom" || message.customType !== "agent.peer") return;
		placed(ctx, message.details, typeof message.content === "string" ? message.content : "");
		showAgentCell(ctx);
	});
	// A later turn (including an automatic continuation) supersedes this turn's yield.
	pi.on("turn_end", (event, ctx) => {
		yieldedLastTurn =
			event.outcome === "completed" &&
			event.toolResults.some((result) => result.toolName === ORDINARY_YIELD_TOOL && !result.isError) &&
			event.toolResults.every((result) => terminatingCalls.has(result.toolCallId));
		terminatingCalls.clear();
		observeSaved(ctx);
		showAgentCell(ctx);
	});
	pi.on("agent_settled", (event, ctx) => {
		deferredByYield = yieldedLastTurn && !event.aborted;
		yieldedLastTurn = false;
		terminatingCalls.clear();
		observeSaved(ctx);
		const delivery = primaryDeliveries.get(ctx.sessionManager.getSessionId());
		delivery?.retention.settled();
		delivery?.inbox.settled();
		// After an abort, queued messages are placed without starting a run, so no run will answer a question
		// among them; its notice is due with those of the run that settled.
		delivery?.flush(!event.aborted);
		placeHeld(ctx);
		if (!deferredByYield) noticeUnanswered(ctx);
		showAgentCell(ctx);
	});
	pi.on("session_shutdown", async (event, ctx) => {
		operatorProvenance.clear();
		resetThreadNotices();
		disposeFactorySettings();
		selfCompaction.clear();
		const id = ctx.sessionManager.getSessionId();
		primaryDeliveries.get(id)?.retention.clear();
		primaryDeliveries.get(id)?.inbox.close();
		primaryDeliveries.delete(id);
		unsavedSessions.delete(id);
		workReferences.delete(id);
		firstRequestOpen.delete(id);
		heldPlacements.delete(id);
		const waiting = event.reason === "reload" && deferredByYield ? peerQuestions.get(id) : undefined;
		const deferred = waiting?.questions.unanswered().filter((question) => !waiting.notices.owes(question.id));
		endQuestions(id);
		continuity.end(id);
		const abort = primaries.get(id);
		if (abort === undefined) return;
		primaries.delete(id);
		// A reload suspends the old channel without ending the live session. Transfer only questions
		// still deferred by a yield, and only while that registration remains suspended.
		if (event.reason === "reload" && observedManager?.suspendPrimary(id, abort)) {
			if (deferred?.length) {
				reloadedQuestions.set(ctx.sessionManager, {
					signal: abort.signal,
					deferred: new Set(deferred.map(({ id }) => id)),
				});
			}
			return;
		}
		abort.abort();
		await observedManager?.closePrimary(id, abort.signal);
	});
}

export default registerOrdinaryAgentExtension;
