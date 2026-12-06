import {
	deliveryState as readRetainedDelivery,
	storeDeliveryRow,
	retainedReceipt,
	receiptReferencePage,
	receiptDeliveryRequestId,
	receiptSourceIdentity,
} from "./delivery-store.ts";
import { machineConfig } from "./settings-fixture.mts";
/**
 * durable-agents tests: the native agent contribution in a real Harness.
 *
 * Pi-ai's faux provider drives native calls over MemoryStorage and retained
 * tasks over isolated SQLite. Reopen checks verify that accepted child work,
 * delivery, and reports do not duplicate.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { ExecutionSelection } from "./agent-preferences.ts";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, beforeEach, it } from "node:test";

const preferenceOverride = process.env.PI_HARNESS_FILE;
delete process.env.PI_HARNESS_FILE;
after(() => {
	if (preferenceOverride !== undefined) process.env.PI_HARNESS_FILE = preferenceOverride;
});
import { awaitWithContext, BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	getCurrentSystemPrompt,
	type AssistantMessage,
	type Message,
	type Models,
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import * as Durable from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { declareOpenWork, openWorkStatus, openWorkItems, completeOpenWork } from "./open-work.ts";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { compile, obj } from "@earendil-works/pi-schema";
import { type AgentContributionHost, type AgentControlDispatch, createAgentContribution } from "./durable-agents.ts";
import { runtimeFixture, trackHost } from "./durable-runtime-fixture.mts";
import { acquireHost, connectHost } from "./host-client.ts";
import { AgentCatalog, hostMetadata } from "./catalog.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerAgentExtension from "./index.ts";
import { CheckInTask, CheckInDeadlineTask } from "./durable-checkins.ts";
import { THINKING_LEVELS } from "./configuration.ts";
import { ProfileDoc, readProfile } from "./profile.ts";
import {
	readRequestContexts,
	recordRequestContext,
	REQUEST_CONTEXT_LIMIT,
	requestContextHooks,
	requestContextSection,
	type ActiveRequestContext,
} from "./request-context.ts";
import { handleStorageId } from "./identity.ts";
import {
	AgentMetaDoc,
	compactConversation,
	readOutcome,
	richSubmitConversation,
	submitConversation,
	settleDeliveries,
	type DeliveryReceipt,
} from "./durable-controls.ts";
import { AwaitDoc } from "./awaited-results.ts";

import { DurableHost, stopLiveConversation } from "./durable-host.ts";
import { deferred, fixtureRegistry } from "./durable-host-fixture.mts";
import { ContinuityDoc } from "./continuity-native.ts";
import { NATIVE_COMPACTION_SEED, REPORT_DELIVERY_BOUNDARY } from "./control-guidance.ts";
import { modelFailureText } from "./provider-block-facts.ts";
import { renderBrief } from "./brief.ts";
import type { ResultReference } from "./result-schema.ts";

const context = BACKGROUND_CONTEXT;
const storageId = "test-storage";
const model = { provider: "faux", modelId: "faux-1" } as const;
const testCwdAlias = mkdtempSync(join(tmpdir(), "durable-agents-cwd-"));
const testCwd = realpathSync(testCwdAlias);
const testAgentDir = mkdtempSync(join(tmpdir(), "durable-agents-config-"));
const priorAgentDir = process.env.PI_AGENT_DIR;
process.env.PI_AGENT_DIR = testAgentDir;
after(() => {
	if (priorAgentDir === undefined) delete process.env.PI_AGENT_DIR;
	else process.env.PI_AGENT_DIR = priorAgentDir;
});
beforeEach(() =>
	writeFileSync(
		join(testAgentDir, "harness.json"),
		JSON.stringify(
			machineConfig({
				presets: { standard: { model: `${model.provider}/${model.modelId}` } },
				preferences: { defaultPreset: "standard" },
			}),
		),
	),
);
process.on("exit", () => {
	rmSync(testCwd, { recursive: true, force: true });
	rmSync(testAgentDir, { recursive: true, force: true });
});

type ChildRecord = {
	readonly name: string;
	readonly conversationId?: Durable.ConversationId;
	readonly anchorTaskId?: Durable.TaskId;
	readonly foreignSessionId?: string;
	readonly createdBy: Durable.TaskId;
	readonly reported?: Durable.EntryId[];
};
type ChildrenState = { children: ChildRecord[]; reporters: Record<string, number> };

/** Read tokens for the contribution's documents; storage identity is the kind. */
const TestChildren = Durable.defineDoc<ChildrenState>({
	kind: "agent.children",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ children: [], reporters: {} }),
	checkpointWhen: () => false,
});

const CONTROL_TOOLS = [
	"agent_abort",
	"agent_attach",
	"agent_brief",
	"agent_collaborate",
	"agent_command",
	"agent_compact",
	"agent_configure",
	"agent_fork",
	"agent_inspect",
	"agent_intent",
	"agent_list",
	"agent_place",
	"agent_profile",
	"agent_reset",
	"agent_rewind",
	"agent_send",
	"agent_spawn",
	"agent_status",
	"agent_steer",
	"agent_work",
];

const REPLAY_CLASSIFICATION: Record<string, string> = {
	agent_collaborate: "safe",
	agent_spawn: "safe",
	agent_brief: "safe",
	agent_send: "safe",
	agent_steer: "safe",
	agent_fork: "safe",
	agent_rewind: "safe",
	agent_place: "safe",
	agent_profile: "safe",
	agent_inspect: "safe",
	agent_intent: "safe",
	agent_status: "safe",
	agent_list: "safe",
	agent_reset: "safe",
	agent_work: "safe",
	agent_abort: "unsafe",
	agent_attach: "unsafe",
	agent_command: "unsafe",
	agent_compact: "unsafe",
	agent_configure: "unsafe",
};

function messageText(message: Message | undefined): string {
	if (message === undefined) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/** Declaration source for the tool-call script and the child answer hold. */
type RouteState = {
	route: Exclude<FauxResponseStep, AssistantMessage>;
	script: Array<{ tool: string; args: Durable.JsonObject }>;
	batch: Array<Array<{ tool: string; args: Durable.JsonObject }>>;
	requests: Message[][];
	hold: { children: boolean };
};

type AnswerKind = "contract" | "report" | "correction" | "summary" | "script";

function classifyAnswer(text: string): AnswerKind {
	if (text.includes("conversation to summarize")) return "summary";
	if (text.includes("CONTRACT")) return "contract";
	if (text.startsWith("[agent ")) return "report";
	if (text.startsWith("CORRECTION")) return "correction";
	return "script";
}

type DirectAnswerKind = Exclude<AnswerKind, "script">;

function scriptedAnswer(
	batch: Array<Array<{ tool: string; args: Durable.JsonObject }>>,
	script: Array<{ tool: string; args: Durable.JsonObject }>,
): AssistantMessage {
	const queued = batch.shift();
	if (queued !== undefined) {
		return fauxAssistantMessage(
			queued.map((call) => fauxToolCall(call.tool, call.args)),
			{ stopReason: "toolUse" },
		);
	}
	const call = script.shift();
	return call === undefined
		? fauxAssistantMessage("IDLE")
		: fauxAssistantMessage([fauxToolCall(call.tool, call.args)], { stopReason: "toolUse" });
}

function contentAnswer(
	text: string,
	kind: DirectAnswerKind,
	hold: boolean,
): AssistantMessage | Promise<AssistantMessage> {
	if (kind === "summary") return fauxAssistantMessage("SUMMARY-OF-EARLIER-CONTEXT");
	if (kind === "contract") {
		if (hold) return new Promise<AssistantMessage>(() => {});
		return fauxAssistantMessage(`ANSWER-${/reply (\w+)/u.exec(text)?.[1] ?? "UNKNOWN"}`);
	}
	if (kind === "report") return fauxAssistantMessage("NOTED");
	return fauxAssistantMessage(`CORRECTED-${/CORRECTION (\w+)/u.exec(text)?.[1] ?? "UNKNOWN"}`);
}

function createRoute(): RouteState {
	const script: Array<{ tool: string; args: Durable.JsonObject }> = [];
	const batch: Array<Array<{ tool: string; args: Durable.JsonObject }>> = [];
	const requests: Message[][] = [];
	const hold = { children: false };
	const route: FauxResponseStep = (request) => {
		requests.push([...request.messages]);
		const last = request.messages.findLast((message) => message.role !== "system");
		if (last === undefined) return fauxAssistantMessage("no input");
		if (last.role !== "user") return fauxAssistantMessage("DONE");
		const text = messageText(last);
		const kind = classifyAnswer(text);
		return kind === "script" ? scriptedAnswer(batch, script) : contentAnswer(text, kind, hold.children);
	};
	return { route, script, batch, requests, hold };
}

function createTestModels(route: FauxResponseStep): Models {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(Array.from({ length: 500 }, () => route));
	return models;
}

type DispatchCalls = Array<{ method: string; params: Record<string, unknown> }>;
type DispatchHolder = {
	harness?: Durable.Harness;
	spawnSessionId?: string;
	spawnThinking?: { requested: string; effective: string };
	placeSessionId?: string;
	inspectPages?: Array<Record<string, unknown>>;
	configureOutcome?: "applied" | "failed";
};

/** Resolve an external identity used by the test dispatch against the opened harness. */
function sessionConversation(sessionId: unknown): Durable.ConversationId {
	if (typeof sessionId !== "string" || sessionId.length === 0) throw new Error("a session id is required");
	if (sessionId === storageId) return Durable.ROOT_CONVERSATION_ID;
	if (sessionId.startsWith(`${storageId}:`))
		return Number(sessionId.slice(storageId.length + 1)) as Durable.ConversationId;
	throw new Error(`unknown storage: ${sessionId}`);
}

function modelOfString(value: string): Durable.ModelRef {
	const split = value.indexOf("/");
	if (split < 1 || split === value.length - 1) throw new Error("model must be provider/model");
	return { provider: value.slice(0, split), modelId: value.slice(split + 1) };
}

function agentChange(params: Record<string, unknown>): Durable.AgentChange {
	return {
		...(typeof params.model === "string" ? { model: modelOfString(params.model) } : {}),
		...(typeof params.thinkingLevel === "string" ? { thinkingLevel: params.thinkingLevel as ModelThinkingLevel } : {}),
		...(typeof params.instructions === "string" ? { instructions: params.instructions } : {}),
		...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}),
	};
}

async function testConversation(holder: DispatchHolder, sessionId: unknown): Promise<Durable.Conversation> {
	const harness = holder.harness;
	if (harness === undefined) throw new Error("no harness is open");
	const conversation = await harness.conversation(sessionConversation(sessionId), context);
	if (conversation === undefined) throw new Error("conversation is not retained");
	return conversation;
}

/** Minimal value that satisfies the exported ConversationStatusSchema. */
function conversationStatus(conversationId: Durable.ConversationId): Record<string, unknown> {
	return {
		conversationId,
		identity: `${storageId}:${conversationId}`,
		busy: false,
		lastText: null,
		live: null,
		inbox: null,
		agent: { thinkingLevel: "off", extensions: [], tools: [] },
		tasks: [],
		submissions: [],
	};
}

const OBSERVED_AT = "2026-10-02T00:00:00.000Z";

function statusObservation(params: Record<string, unknown>): Record<string, unknown> {
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	if (sessionId === undefined)
		return {
			conversations: [],
			coverage: { complete: true, returned: 0, scanned: 0, next: null },
			inventory: { contributions: [], ordinaryOnly: [] },
			pid: 123,
			storageId,
		};
	return {
		conversation: conversationStatus(sessionConversation(sessionId)),
		inventory: { contributions: [], ordinaryOnly: [] },
		pid: 123,
		storageId,
	};
}

function listObservation(): Record<string, unknown> {
	return {
		rows: [],
		nextCursor: null,
		coverage: {
			complete: true,
			storagesVisited: 0,
			unavailable: [],
			catalog: { storages: 0, pass: "candidates", pending: 0, settled: 0 },
			basis: "Every storage in scope was observed.",
			next: null,
			profileHints: { complete: true, unknownStorages: 0, omitted: 0 },
		},
		observedAt: OBSERVED_AT,
		authority: "native catalog scan",
	};
}

function inspectObservation(holder: DispatchHolder): Record<string, unknown> {
	return (
		holder.inspectPages?.shift() ?? {
			view: "history",
			format: "compact",
			sessionId: `${storageId}:1`,
			conversationId: 1,
			entries: [],
			nextCursor: null,
			order: "newestFirst",
			detail: "inspection-evidence",
		}
	);
}

function dispatchedSpawn(holder: DispatchHolder, params: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const sessionId = holder.spawnSessionId ?? "other-storage:1";
	return {
		sessionId,
		...(holder.spawnThinking === undefined ? {} : { thinking: holder.spawnThinking }),
		...(params.prompt === undefined ? {} : { result: { sessionId, submissionId: 23, requestId: params.requestId } }),
	};
}

async function nativeDispatchResult(
	holder: DispatchHolder,
	params: Readonly<Record<string, unknown>>,
	callContext: import("@earendil-works/chord/context").Context,
): Promise<unknown> {
	assert.ok(holder.harness);
	const reference = params.result as { submissionId: number; requestId?: string; sessionId: string };
	const input = await holder.harness.submission(reference.submissionId as Durable.SubmissionId, callContext);
	const record = await input?.status(callContext);
	assert.equal(record?.conversationId, sessionConversation(reference.sessionId));
	if (reference.requestId !== undefined) assert.equal(record?.requestId, reference.requestId);
	const outcome = await readOutcome(holder.harness, reference.submissionId as Durable.SubmissionId, callContext);
	await settleDeliveries(holder.harness, callContext);
	const delivery = await holder.harness.commit(async (tx) => {
		const receipt = await retainedReceipt(tx, reference.submissionId);
		if (receipt === undefined) return undefined;
		assert.equal(receipt.ownerId, params.ownerId);
		const group = await receiptReferencePage(tx, storageId, receipt);
		return {
			requestId: receiptDeliveryRequestId(storageId, receipt),
			sourceId: receiptSourceIdentity(storageId, receipt),
			recipient: receipt.ownerId,
			...(receipt.answerEntryId === null ? {} : { answerEntryId: receipt.answerEntryId }),
			results: group.results,
			complete: group.complete,
		};
	}, callContext);
	return { outcome, ...(delivery === undefined ? {} : { delivery }) };
}

function dispatchedPlace(holder: DispatchHolder, params: Readonly<Record<string, unknown>>) {
	const sessionId = holder.placeSessionId ?? "place-storage";
	return {
		sessionId,
		...(params.prompt === undefined
			? {}
			: {
					submissionId: 1,
					requestId: params.requestId,
					result: { sessionId, submissionId: 1, requestId: params.requestId },
				}),
	};
}

function createDispatch(holder: DispatchHolder, calls: DispatchCalls): AgentControlDispatch {
	return async (method, params, callContext = context) => {
		calls.push({ method, params: { ...params } });
		switch (method) {
			case "status":
				return statusObservation(params);
			case "receipts":
				return nativeDispatchResult(holder, params, callContext);
			case "abort": {
				assert.ok(holder.harness);
				const target = await testConversation(holder, params.sessionId);
				return stopLiveConversation(
					holder.harness,
					storageId,
					target,
					params.background === true,
					Date.now,
					(error) => assert.fail(String(error)),
					context,
				);
			}
			case "profile-list":
				return listObservation();
			case "profile-read": {
				const conversation = await testConversation(holder, params.sessionId);
				assert.ok(holder.harness);
				return readProfile(holder.harness, storageId, conversation.id, context, true);
			}
			case "collaboration-list":
				return { items: [], nextCursor: null, coverage: { complete: true, visited: 0, omitted: 0 } };
			case "inspect":
				return inspectObservation(holder);
			case "compact":
				return { taskId: 7, status: "task" };
			case "spawn":
				return dispatchedSpawn(holder, params);
			case "place":
				return dispatchedPlace(holder, params);
			case "command":
				return { name: params.name, text: `command:${String(params.name)}`, conversationId: params.sessionId ?? null };
			case "reset":
				return {
					conversationId: 5,
					requestId: params.requestId ?? "test-reset",
					submissionId: 11,
					status: "placed",
					entryId: 12,
					reason: null,
					deduped: false,
				};
			case "timer-list":
				return { timers: [] };
			case "timer-cancel":
				return { timerId: params.timerId ?? 3, outcome: "marked", status: "cancelled" };
			case "fork":
				return { conversationId: 9, identity: "other-storage:9" };
			case "rewind":
				return { conversationId: 10, identity: "other-storage:10" };
			case "configure": {
				const conversation = await testConversation(holder, params.sessionId);
				const change = agentChange(params);
				if (Object.keys(change).length > 0) await conversation.configure(change, context);
				return { sessionId: params.sessionId, outcome: holder.configureOutcome ?? "applied" };
			}
			case "attach": {
				const conversation = await testConversation(holder, params.sessionId);
				const change = agentChange(params);
				if (Object.keys(change).length > 0) await conversation.configure(change, context);
				return { sessionId: params.sessionId, status: "attached" };
			}
			default:
				throw new Error(`unexpected control method ${method}`);
		}
	};
}

const testServices: AgentContributionHost["services"] = {
	modelRuntime: {
		getModel: (provider, modelId) => (provider === model.provider ? fauxProvider().getModel(modelId) : undefined),
	},
};

const fixtureHarnesses = new WeakMap<Durable.Registry, Durable.Harness>();

/** A host built before its Harness opens reads it lazily, as the real contribution host does. */
function fixtureHost(
	registry: () => Durable.Registry,
	host: Omit<AgentContributionHost, "harness">,
): AgentContributionHost {
	return {
		...host,
		get harness(): Durable.Harness {
			const opened = fixtureHarnesses.get(registry());
			if (!opened) throw new Error("the fixture harness is not open");
			return opened;
		},
	};
}

/** A test tool that shares the batch with agent_compact. */
const siblingExtension = Durable.defineExtension({
	name: "test-sibling",
	tools: [
		Durable.defineTool({
			name: "sibling-probe",
			description: "Return a fixed marker.",
			parameters: obj({}, { open: true }),
			replay: "safe",
			execute: async () => ({ output: [{ type: "text" as const, text: "SIBLING-OK" }] }),
		}),
	],
});

function buildRegistry(
	dispatch?: AgentControlDispatch,
	checkIns = true,
	sourceStorageId = storageId,
	catalogRoot?: string,
	stopWaitMs?: number,
): { registry: Durable.Registry; extension: Durable.Extension } {
	const registry = Durable.createRegistry();
	if (checkIns)
		registry.install(Durable.defineExtension({ name: "test.host", tasks: [CheckInTask, CheckInDeadlineTask] }));
	const contribution = createAgentContribution({
		configureSettings: () => {},
		stopWaitMs,
		source: "/abs/extensions/agent/index.ts",
		...(dispatch === undefined ? {} : { dispatch }),
	});
	const extension: Durable.Extension = contribution.create(
		fixtureHost(() => registry, {
			onClose() {},
			durable: Durable,
			storageId: sourceStorageId,
			catalogRoot,
			cwd: testCwd,
			agentDir: testAgentDir,
			services: testServices,
		}),
	);
	registry.install(extension);
	registry.install(siblingExtension);
	return { registry, extension };
}

async function openHarness(
	storage: Durable.Storage,
	registry: Durable.Registry,
	models: Models,
	settings?: Durable.HarnessSettings,
): Promise<{ harness: Durable.Harness; root: Durable.Conversation }> {
	const harness = await Durable.Harness.open(
		storage,
		{ models, registry, ...(settings === undefined ? {} : { settings }) },
		context,
	);
	fixtureHarnesses.set(registry, harness);
	harness.resume();
	const deferred = registry
		.snapshot()
		.installed()
		.flatMap((entry) => (entry.tools ?? []).filter((tool) => tool.deferred === true));
	const root = await harness.root(context, { agent: { model, modelTools: { add: deferred } } });
	return { harness, root };
}

async function say(root: Durable.Conversation, text: string): Promise<void> {
	const submission = await root.submit({ type: "input", content: text }, context);
	await submission.wait(context);
}

async function entriesOf(
	harness: Durable.Harness,
	conversationId: Durable.ConversationId,
): Promise<readonly Durable.EntryRecord[]> {
	const page = await harness.commit((tx) => tx.scanEntries({ conversationId }, 200), context);
	return page.items;
}

async function userTexts(harness: Durable.Harness, conversationId: Durable.ConversationId): Promise<string[]> {
	const entries = await entriesOf(harness, conversationId);
	return entries.flatMap((entry) => {
		const message = entry.model?.[0];
		return message?.role === "user" ? [messageText(message)] : [];
	});
}

async function assistantTexts(harness: Durable.Harness, conversationId: Durable.ConversationId): Promise<string[]> {
	const entries = await entriesOf(harness, conversationId);
	return entries.flatMap((entry) => {
		const message = entry.model?.[0];
		return message?.role === "assistant" ? [messageText(message)] : [];
	});
}

type ToolOutcome = { name: string; isError: boolean; text: string; details?: unknown };

async function toolOutcomes(harness: Durable.Harness, conversationId: Durable.ConversationId): Promise<ToolOutcome[]> {
	const entries = await entriesOf(harness, conversationId);
	return entries.flatMap((entry) => {
		const message = entry.model?.[0];
		return message?.role === "toolResult"
			? [{ name: message.toolName, isError: message.isError, text: messageText(message), details: message.details }]
			: [];
	});
}

/** Wait for every reporter started by the owner registry, then for the owner's ordinary work. */
async function settle(harness: Durable.Harness, rootId: Durable.ConversationId): Promise<void> {
	const children = await harness.snapshot(TestChildren, rootId, context);
	for (const reporter of Object.values(children?.reporters ?? {})) {
		await harness.waitForTask(reporter as Durable.TaskId, context);
	}
	const root = await harness.conversation(rootId, context);
	await root?.waitForIdle(context);
}

/** Resolve once a child generation of the owner runs; driven by the task-graph watch, not polling. */
async function waitForChildGeneration(harness: Durable.Harness, rootId: Durable.ConversationId): Promise<void> {
	const running = (graph: Durable.TaskGraph): boolean =>
		Object.values(graph.tasks).some(
			(node) => node.kind === "pi.generation" && node.conversationId !== rootId && node.state.status === "running",
		);
	const watch = await harness.watchTaskGraph(context);
	if (running(watch.value)) {
		await watch.stop();
		return;
	}
	try {
		await new Promise<void>((resolve) => {
			watch.start(async (call) => {
				if (call.kind === "value" && running(call.value)) resolve();
			});
		});
	} finally {
		await watch.stop();
	}
}

async function spawnChild(
	harness: Durable.Harness,
	root: Durable.Conversation,
	route: RouteState,
	name: string,
	reply: string,
): Promise<ChildRecord & { readonly conversationId: Durable.ConversationId; readonly anchorTaskId: Durable.TaskId }> {
	route.script.push({ tool: "agent_spawn", args: { name, prompt: `CONTRACT: reply ${reply}` } });
	await say(root, "SPAWN");
	await settle(harness, root.id);
	const state = await harness.snapshot(TestChildren, root.id, context);
	const child = state?.children.find((candidate) => candidate.name === name);
	assert.ok(child, `child ${name} is registered`);
	assert.ok(child.conversationId !== undefined && child.anchorTaskId !== undefined, `child ${name} is local`);
	return { ...child, conversationId: child.conversationId, anchorTaskId: child.anchorTaskId };
}

it("declares every control tool with an explicit replay classification", () => {
	const { extension } = buildRegistry();
	const tools = extension.tools ?? [];
	assert.deepEqual(tools.map((tool) => tool.name).sort(), CONTROL_TOOLS);
	for (const tool of tools) {
		assert.equal(tool.replay, REPLAY_CLASSIFICATION[tool.name], `${tool.name} declares replay`);
	}
	assert.deepEqual((extension.tasks ?? []).map((task) => task.definition.name).sort(), [
		"agent.anchor",
		"agent.reporter",
		"agent.timer",
	]);
	const reporter = extension.tasks?.find((task) => task.definition.name === "agent.reporter");
	assert.equal(reporter?.definition.version, 2);
	assert.equal(reporter?.definition.migrate, undefined, "old active Reporter tasks must drain before adoption");
	assert.deepEqual(Object.keys(reporter?.definition.phases ?? {}), ["deliver"]);
	const contribution = createAgentContribution({
		configureSettings: () => {},
		source: "/abs/extensions/agent/index.ts",
	});
	assert.equal(contribution.name, "agent");
	assert.equal(contribution.source, "/abs/extensions/agent/index.ts");
});

it("dispatches a checked brief through native spawn and send, and retains its source decision on replay", async (t) => {
	const route = createRoute();
	const { registry, extension } = buildRegistry();
	const source = join(testCwd, "brief-source.md");
	writeFileSync(source, "Reference");
	t.after(() => rmSync(source, { force: true }));
	const spawn = extension.tools?.find((tool) => tool.name === "agent_spawn");
	const brief = extension.tools?.find((tool) => tool.name === "agent_brief");
	assert.ok(brief && spawn);
	const properties = (tool: typeof brief) => (tool.parameters as { properties: Record<string, unknown> }).properties;
	for (const field of ["handle", "preset", "role", "cwd", "name", "model", "thinkingLevel", "checkInMinutes"]) {
		assert.deepEqual(properties(brief)[field], properties(spawn)[field], field);
	}
	assert.equal(properties(brief).trust, undefined);
	let replayChecked = false;
	registry.install({
		...extension,
		tools: extension.tools?.map((tool) =>
			tool.name !== "agent_brief"
				? tool
				: {
						...tool,
						async execute(args, api, ctx) {
							const first = await tool.execute(args, api, ctx);
							if ((args as { name?: string }).name !== "brief-child") return first;
							assert.equal(first.isError, undefined);
							rmSync(source);
							const replay = await tool.execute(args, api, ctx);
							assert.equal(replay.isError, undefined, "replay keeps the first path decision after the file disappears");
							assert.deepEqual(
								(replay.details as { result: ResultReference }).result,
								(first.details as { result: ResultReference }).result,
							);
							assert.deepEqual(replay.structuredOutput, replay.details);
							replayChecked = true;
							return replay;
						},
					},
		),
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	const call = async (args: Durable.JsonObject) => {
		route.script.push({ tool: "agent_brief", args });
		await say(root, "Dispatch a structured brief");
		await settle(harness, root.id);
		const outcome = (await toolOutcomes(harness, root.id)).find((result) => result.name === "agent_brief");
		assert.ok(outcome);
		return outcome;
	};
	const base = { endCondition: "Stop after the reply.", result: "Reply once." };
	const initial = {
		...base,
		objective: "CONTRACT: reply INITIAL",
		sources: ["brief-source.md"],
		name: "brief-child",
		preset: "standard",
	};
	const spawned = await call(initial);
	assert.ok(replayChecked);
	assert.equal(spawned.isError, false);
	assert.match(spawned.text, /Reused the agent created by this call: brief-child \(/u);
	assert.doesNotMatch(spawned.text, /CONTRACT: reply INITIAL/u);
	const childList = (await harness.snapshot(TestChildren, root.id, context))?.children;
	assert.equal(childList?.length, 1);
	const childId = childList?.[0].conversationId;
	assert.ok(childId);
	const sessionId = `${storageId}:${childId}`;
	const creation = spawned.details as {
		result: ResultReference;
		placement: string;
		sessionId: string;
		brief: unknown;
		selection: ExecutionSelection;
	};
	assert.equal(creation.sessionId, sessionId);
	assert.equal(creation.result.sessionId, sessionId);
	assert.equal(creation.placement, "placed");
	assert.equal(creation.selection.origins.model, "preset");
	assert.deepEqual(creation.brief, renderBrief(initial).brief);
	assert.deepEqual(await userTexts(harness, childId), [renderBrief(initial).text]);
	const localMissing = await call({
		...base,
		objective: "Refuse a missing local source.",
		sessionId,
		sources: ["brief-source.md"],
	});
	assert.equal(localMissing.isError, true);
	assert.match(localMissing.text, /Source path does not exist: brief-source\.md/u);
	const followUpSource = "brief-follow-up.md";
	const followUpPath = join(testCwd, followUpSource);
	writeFileSync(followUpPath, "Follow-up source");
	t.after(() => rmSync(followUpPath, { force: true }));
	for (const mode of ["followUp", "steer"] as const) {
		const args = { ...base, objective: `CONTRACT: reply ${mode}`, sessionId, mode, sources: [followUpSource] };
		const sent = await call(args);
		assert.equal(sent.isError, false);
		const details = sent.details as { result: ResultReference; placement: string; brief: unknown };
		assert.equal(details.result.sessionId, sessionId);
		assert.ok(details.result.requestId);
		assert.equal(details.placement, "placed");
		assert.deepEqual(details.brief, renderBrief(args).brief);
		const received: Durable.EntryRecord | undefined = (await entriesOf(harness, childId)).find(
			(entry) => messageText(entry.model?.[0]) === renderBrief(args).text,
		);
		assert.equal((received?.data as { class?: string } | undefined)?.class, mode);
	}
	const previewArgs = {
		...base,
		objective: "Do not start another agent.",
		sources: [source],
		preview: true,
		mode: "steer",
	};
	const preview = await call(previewArgs);
	assert.equal(preview.isError, false);
	const rendered = renderBrief(previewArgs);
	const missing = `Source path does not exist: ${source} (resolved ${source})`;
	assert.deepEqual(preview.details, {
		preview: true,
		brief: { ...rendered.brief, text: rendered.text },
		problems: ["mode requires sessionId.", missing],
	});
	assert.equal(preview.text, `${rendered.text}\n\nNothing was sent.\nmode requires sessionId.\n${missing}`);
	const refused = await call({ ...base, objective: "Refuse missing sources.", sources: [source] });
	assert.equal(refused.isError, true);
	assert.equal(
		refused.text,
		`${missing}\nCorrect each path, or move a path that does not exist yet from sources into context.`,
	);
	assert.equal((await harness.snapshot(TestChildren, root.id, context))?.children.length, 1);
});

it("checks native brief sources in the retained foreign directory without admitting previews", async (t) => {
	const sessions = join(testCwd, "brief-sessions");
	const recipientCwd = join(testCwd, "brief-recipient");
	mkdirSync(recipientCwd);
	writeFileSync(join(recipientCwd, "recipient.md"), "Recipient source");
	const callerSource = "brief-caller.md";
	writeFileSync(join(testCwd, callerSource), "Caller source");
	const catalog = new AgentCatalog(sessions);
	const { record } = catalog.createHandled(
		{ cwd: recipientCwd, model, thinkingLevel: "off", ownerId: storageId, agentDir: testAgentDir, packageDir: testCwd },
		"reader",
		"Read the source",
	);
	const resolveCalls: unknown[] = [];
	const { registry } = buildRegistry(
		async (method, params) => {
			assert.equal(method, "resolve-target");
			assert.equal(params.sessionId, "@reader");
			resolveCalls.push(params);
			return record.storageId;
		},
		true,
		storageId,
		catalog.root,
	);
	const route = createRoute();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	const base = { objective: "Read the source.", endCondition: "Stop after reading.", result: "Report what it says." };
	const call = async (args: Durable.JsonObject) => {
		route.script.push({ tool: "agent_brief", args: { ...base, ...args } });
		await say(root, "Check a brief");
		await settle(harness, root.id);
		const outcome = (await toolOutcomes(harness, root.id)).find((result) => result.name === "agent_brief");
		assert.ok(outcome);
		return outcome;
	};
	const preview = await call({ sessionId: "@reader", sources: ["recipient.md"], preview: true });
	assert.deepEqual((preview.details as { problems: string[] }).problems, []);
	const refused = await call({ sessionId: record.storageId, sources: [callerSource] });
	assert.equal(refused.isError, true);
	assert.ok(refused.text.includes(join(recipientCwd, callerSource)));
	const mismatch = await call({ handle: "reader", sources: ["recipient.md"], preview: true });
	assert.match(
		(mismatch.details as { problems: string[] }).problems[0] ?? "",
		/@reader is retained in a different cwd/u,
	);
	const explicit = await call({ handle: "reader", cwd: recipientCwd, sources: ["recipient.md"], preview: true });
	assert.deepEqual((explicit.details as { problems: string[] }).problems, []);
	assert.equal(resolveCalls.length, 1);
	assert.equal((await harness.snapshot(TestChildren, root.id, context))?.children.length ?? 0, 0);
});

it("labels a spawn prompt and a send without a mode as new work, and only a steer as a correction", async (t) => {
	const route = createRoute();
	const { registry, extension } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(async () => {
		await harness.close(context);
	});
	const child = await spawnChild(harness, root, route, "labelled", "SPAWNED");
	const sessionId = `${storageId}:${child.conversationId}`;
	const call = async (tool: string, args: Durable.JsonObject): Promise<void> => {
		route.script.push({ tool, args });
		await say(root, `RUN ${tool}`);
		await settle(harness, root.id);
	};
	await call("agent_send", { sessionId, message: "CONTRACT: reply DEFAULT" });
	await call("agent_send", { sessionId, message: "CONTRACT: reply FOLLOW", mode: "followUp" });
	await call("agent_send", { sessionId, message: "CONTRACT: reply CORRECT", mode: "steer" });
	await call("agent_steer", { sessionId, message: "CONTRACT: reply STEERED" });
	const classes: Record<string, unknown> = {};
	for (const entry of await entriesOf(harness, child.conversationId)) {
		if (entry.kind === "agent.input")
			classes[messageText(entry.model?.[0])] = (entry.data as { class?: unknown }).class;
	}
	assert.deepEqual(classes, {
		"CONTRACT: reply SPAWNED": "followUp",
		"CONTRACT: reply DEFAULT": "followUp",
		"CONTRACT: reply FOLLOW": "followUp",
		"CONTRACT: reply CORRECT": "steer",
		"CONTRACT: reply STEERED": "steer",
	});
	const send = extension.tools?.find((tool) => tool.name === "agent_send");
	assert.ok(send);
	const mode = (send.parameters as { properties: Record<string, { description?: string }> }).properties.mode;
	assert.match(mode.description ?? "", /Default followUp: new work/u, "the schema states the default class");
});

it("states the tool-round boundary for a steer and the check-in default of zero in the native tool descriptions", () => {
	const { extension } = buildRegistry();
	const description = (name: string): string => extension.tools?.find((tool) => tool.name === name)?.description ?? "";
	assert.match(description("agent_steer"), /placed at its next tool boundary, the end of its current tool round/u);
	assert.doesNotMatch(description("agent_steer"), /next step/u);
	for (const name of ["agent_send", "agent_spawn"]) {
		const schema = extension.tools?.find((tool) => tool.name === name)?.parameters as {
			properties: Record<string, { description?: string }>;
		};
		assert.match(
			schema.properties.checkInMinutes.description ?? "",
			/Default configured agent\.checkInMinutes, which is 0 \(no check-ins\) unless set/u,
			name,
		);
		assert.doesNotMatch(description(name), /send automatic owner check-ins/u, name);
	}
});

it("saves an explicit handle-less creation role and documents it in both schemas", async (t) => {
	const ordinary: { name: string; parameters: { properties: Record<string, { description?: string }> } }[] = [];
	await registerAgentExtension({
		events: { on: () => () => {}, emit() {} },
		on() {},
		registerFlag() {},
		registerTool(tool: (typeof ordinary)[number]) {
			ordinary.push(tool);
		},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerToolRenderer() {},
	} as unknown as ExtensionAPI);
	const { extension, registry } = buildRegistry();
	for (const tools of [ordinary, extension.tools ?? []]) {
		const spawn = tools.find((tool) => tool.name === "agent_spawn");
		assert.ok(spawn);
		const schema = spawn.parameters as { properties: Record<string, { description?: string }> };
		assert.equal(
			schema.properties.role.description,
			"Durable role text saved on the new agent's profile, with or without a handle. Reuse does not change the role.",
		);
	}
	const route = createRoute();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_spawn", args: { role: "Review source" } });
	await say(root, "Create a role without a handle");
	const result = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_spawn");
	assert.ok(result && !result.isError, result?.text);
	const children = (await harness.snapshot(TestChildren, root.id, context))?.children ?? [];
	assert.equal(children.length, 1);
	const childId = children[0].conversationId as Durable.ConversationId;
	const profile = await readProfile(harness, storageId, childId, context);
	assert.equal(profile.role, "Review source");
	assert.equal(profile.handle, null);
	const child = await harness.conversation(childId, context);
	assert.ok(child);
	assert.match((await child.agent(context)).instructions ?? "", /Your role: Review source/u);
});

it("preserves closed control objects, optional fields, enums and inspect cursors", async () => {
	const { extension } = buildRegistry();
	const ordinary: Array<{ name: string; parameters: object }> = [];
	await registerAgentExtension({
		events: { on: () => () => {}, emit() {} },
		on() {},
		registerFlag() {},
		registerTool(tool: (typeof ordinary)[number]) {
			ordinary.push(tool);
		},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerToolRenderer() {},
	} as unknown as ExtensionAPI);
	for (const tools of [ordinary, extension.tools ?? []]) {
		const schemaFor = (name: string) => {
			const tool = tools.find((candidate) => candidate.name === name);
			assert.ok(tool, name);
			return compile(tool.parameters);
		};
		for (const [name, input] of [
			["agent_steer", { sessionId: storageId, message: "Continue" }],
			["agent_reset", { sessionId: storageId }],
			["agent_command", { sessionId: storageId, name: "reload" }],
			["agent_inspect", { sessionId: storageId }],
		] as const) {
			const schema = schemaFor(name);
			assert.equal(schema.check(input), true, name);
			assert.equal(schema.check({ ...input, extra: true }), false, name);
			assert.equal(schema.check({ ...input, sessionId: "" }), false, name);
		}
		for (const [name, input] of [
			["agent_spawn", {}],
			["agent_place", {}],
			["agent_configure", { sessionId: storageId }],
		] as const) {
			const schema = schemaFor(name);
			assert.equal(schema.check(input), true, name);
			assert.equal(schema.check({ ...input, preset: "standard" }), true, name);
			assert.equal(schema.check({ ...input, preset: 7 }), false, name);
			assert.equal(schema.check({ ...input, preset: "" }), false, name);
			assert.equal(schema.check({ ...input, extra: true }), false, name);
		}
		const status = schemaFor("agent_status");
		assert.equal(status.check({}), true);
		assert.equal(status.check({ view: "fleet" }), true);
		assert.equal(status.check({ view: "fleet", model: "sample/a", provider: "sample" }), true);
		assert.equal(status.check({ view: "fleet", provider: 7 }), false);
		assert.equal(status.check({ view: "fleet", model: "" }), false);
		const inspect = schemaFor("agent_inspect");
		assert.equal(
			inspect.check({
				sessionId: storageId,
				view: "history",
				source: "toolResult",
				cursor: { position: 2, nested: { token: "page" } },
			}),
			true,
		);
		assert.equal(inspect.check({ sessionId: storageId, view: "unsupported" }), false);
		assert.equal(inspect.check({ sessionId: storageId, cursor: "page" }), false);
		assert.equal(inspect.check({ sessionId: storageId, offset: -1 }), false);
	}
});

it("accepts every shared thinking level in native spawn, configure, and attach schemas", () => {
	const { extension } = buildRegistry();
	for (const name of ["agent_spawn", "agent_configure", "agent_attach"]) {
		const tool = extension.tools?.find((candidate) => candidate.name === name);
		assert.ok(tool, `${name} is declared`);
		for (const thinkingLevel of THINKING_LEVELS) {
			const args = { ...(name === "agent_spawn" ? {} : { sessionId: storageId }), thinkingLevel };
			assert.deepEqual(validateToolArguments(tool, fauxToolCall(name, args)), args);
		}
		assert.throws(
			() =>
				validateToolArguments(
					tool,
					fauxToolCall(name, {
						...(name === "agent_spawn" ? {} : { sessionId: storageId }),
						thinkingLevel: "unsupported",
					}),
				),
			/Validation failed/u,
		);
	}
});

it("releases failed admission provenance before preparation exhausts its bound", async (t) => {
	let providerCalls = 0;
	const route = createRoute();
	const models = createTestModels((...args) => {
		providerCalls++;
		return route.route(...args);
	});
	const { registry } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, models);
	t.after(() => harness.close(context));
	for (let index = 0; index < 256; index++)
		await assert.rejects(
			submitConversation(
				root,
				{ message: "Not admitted", requestId: `failed-prepare:${index}`, ownerId: "requester" },
				context,
			),
			/no admission origin/u,
		);
	assert.equal((await harness.snapshot(AwaitDoc, context))?.provenance.length, 0);
	assert.equal(providerCalls, 0);
});

for (const tool of ["agent_spawn", "agent_send"])
	it(`${tool} returns an admitted exact result before the background answer and arms one configured check-in`, async (t) => {
		const route = createRoute();
		let finish!: (answer: AssistantMessage) => void;
		const producer = new Promise<AssistantMessage>((resolve) => {
			finish = resolve;
		});
		const models = createTestModels((...args) => {
			const last = args[0].messages.findLast((message) => message.role !== "system");
			return last?.role === "user" && messageText(last) === "CONTRACT: reply EXACT" ? producer : route.route(...args);
		});
		const { registry } = buildRegistry();
		const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, models);
		t.after(async () => {
			finish(fauxAssistantMessage("ANSWER-EXACT"));
			await harness.close(context);
		});
		const existing = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model } }, context);
		route.script.push({
			tool,
			args:
				tool === "agent_spawn"
					? { name: "exact-result", prompt: "CONTRACT: reply EXACT", checkInMinutes: 30 }
					: { sessionId: `${storageId}:${existing.id}`, message: "CONTRACT: reply EXACT", checkInMinutes: 30 },
		});
		await say(root, "Dispatch background work");
		const outcome = (await toolOutcomes(harness, root.id)).find((candidate) => candidate.name === tool);
		assert.equal(outcome?.isError, false, outcome?.text);
		const reference = (outcome?.details as { result?: { sessionId: string; submissionId: number; requestId: string } })
			?.result;
		assert.ok(reference);
		assert.ok(outcome?.text.includes(JSON.stringify(reference)));
		const conversationId = Number(reference.sessionId.split(":")[1]) as Durable.ConversationId;
		const admitted = await harness.commit((tx) => tx.submissionByRequest(conversationId, reference.requestId), context);
		assert.equal(admitted?.id, reference.submissionId);
		assert.equal(admitted?.conversationId, conversationId);
		assert.ok(admitted?.status === "queued" || admitted?.status === "placed");
		const checkIns = (await harness.inspect(context)).tasks.filter(
			(task) => task.record.kind === CheckInTask.definition.name,
		);
		assert.equal(checkIns.length, 1, "the tool and Reporter share one admission marker");
		const state = await readRetainedDelivery(harness, context, true);
		const intent = state.intents.find(
			(item) => item.requestId === reference.requestId && item.conversationId === conversationId,
		);
		assert.ok(intent, "the producer retains its delivery intent before its answer");
		assert.equal(intent.ownerId, storageId);
		assert.equal(intent.submissionId, reference.submissionId);
		assert.equal(intent.origin, "model");
		const request = (await readRequestContexts(harness, conversationId, context)).find(
			(item) => item.requestId === reference.requestId,
		);
		assert.equal(request?.requester, storageId);
		assert.equal(request?.replyTo, storageId);
	});

it("recovers one routed delegation after the integrator fails without forwarding the child answer", {
	timeout: 10000,
}, async (t) => {
	const route = createRoute();
	route.script.push({ tool: "agent_spawn", args: { prompt: "CONTRACT: reply PRIVATE" } });
	const models = createTestModels((...args) =>
		args[0].messages.at(-1)?.role === "toolResult"
			? fauxAssistantMessage([], { stopReason: "error", errorMessage: "model refused" })
			: route.route(...args),
	);
	const { registry } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, models);
	t.after(() => harness.close(context));
	const parent = await richSubmitConversation(
		root,
		{
			message: "Dispatch background work",
			requestId: "routed",
			requester: "caller",
			replyTo: "recipient",
			origin: "model",
		},
		context,
	);
	const status = await (await harness.submission(parent.submissionId, context))?.wait(context);
	assert.equal(status?.status, "unanswered");
	await settleDeliveries(harness, context);
	const [item] = await openWorkItems({ harness, context }, root.id);
	assert.ok(item);
	const outcome = (await toolOutcomes(harness, root.id)).find((r) => r.name === "agent_spawn");
	assert.deepEqual(item.results, [(outcome?.details as { result?: unknown } | undefined)?.result]);
	assert.equal(item.requester, "caller");
	assert.equal(item.replyTo, "recipient");
	const receipt = await harness.commit((tx) => retainedReceipt(tx, parent.submissionId), context);
	assert.equal(receipt?.recoveredWork, true);
	assert.equal(receipt.answer, null);
	await harness.commit(
		(tx) => completeOpenWork(tx, storageId, root.id, { request: "routed", status: "done", message: "synthesis" }, 123),
		context,
	);
	await settleDeliveries(harness, context);
	const after = await readRetainedDelivery(harness, context, true);
	const reports = after.reports.filter((r) => r.ownerId === "recipient");
	assert.equal(reports.length, 1);
	assert.match(reports[0].message, /synthesis/u);
	assert.doesNotMatch(reports[0].message, /PRIVATE/u);
});

it("arms no check-in for a model task that names no interval", async (t) => {
	const route = createRoute();
	let finish!: (answer: AssistantMessage) => void;
	const producer = new Promise<AssistantMessage>((resolve) => {
		finish = resolve;
	});
	const models = createTestModels((...args) => {
		const last = args[0].messages.findLast((message) => message.role !== "system");
		return last?.role === "user" && messageText(last) === "CONTRACT: reply QUIET" ? producer : route.route(...args);
	});
	const { registry } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, models);
	t.after(async () => {
		finish(fauxAssistantMessage("ANSWER-QUIET"));
		await harness.close(context);
	});
	route.script.push({ tool: "agent_spawn", args: { name: "quiet-result", prompt: "CONTRACT: reply QUIET" } });
	await say(root, "Dispatch unsupervised work");
	const outcome = (await toolOutcomes(harness, root.id)).find((candidate) => candidate.name === "agent_spawn");
	assert.equal(outcome?.isError, false, outcome?.text);
	assert.ok(
		(outcome?.details as { result?: { submissionId: number } })?.result,
		"the task is admitted with an exact result reference",
	);
	const checkIns = (await harness.inspect(context)).tasks.filter(
		(task) => task.record.kind === CheckInTask.definition.name,
	);
	assert.equal(checkIns.length, 0, "the default interval of zero arms no watchdog");
});

for (const contentRefusal of [true, false])
	it(`retains ${contentRefusal ? "content refusal" : "unclassified failure"} receipts without a second Reporter input`, {
		timeout: 10000,
	}, async (t) => {
		const raw = `${contentRefusal ? "This content was flagged for possible cybersecurity risk" : "Unknown request rejection"}; api_key=sk-abcdefghijklmnopqrstuv; ${"x".repeat(2000)}`;
		const route = createRoute();
		let finish!: (message: AssistantMessage) => void;
		let calls = 0;
		const held = new Promise<AssistantMessage>((resolve) => {
			finish = resolve;
		});
		const models = createTestModels((...args) => {
			const last = args[0].messages.findLast((message) => message.role !== "system");
			if (last?.role === "user" && messageText(last) === "REFUSED-TASK") {
				calls++;
				return held;
			}
			return route.route(...args);
		});
		const holder: DispatchHolder = {};
		const { registry } = buildRegistry(createDispatch(holder, []));
		const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, models, {
			retry: { enabled: true, maxRetries: 3 },
		});
		holder.harness = harness;
		t.after(async () => {
			finish(fauxAssistantMessage("FINISHED"));
			await harness.close(context);
		});
		route.script.push({ tool: "agent_spawn", args: { name: "refused-task", prompt: "REFUSED-TASK" } });
		await say(root, "Dispatch a task");
		const spawned = (await toolOutcomes(harness, root.id)).find((item) => item.name === "agent_spawn");
		assert.ok(spawned);
		const result = (spawned.details as { result: { sessionId: string; submissionId: number; requestId: string } })
			.result;
		finish(fauxAssistantMessage([], { stopReason: "error", errorMessage: raw }));
		const input = await harness.submission(result.submissionId as Durable.SubmissionId, context);
		assert.ok(input);
		const native = await input.wait(context);
		assert.equal(native.status, "unanswered");
		if (native.status !== "unanswered") assert.fail("Expected a native model failure");
		assert.equal(native.reason, "model_error");
		assert.equal(native.detail, raw);
		const expected = modelFailureText("model_error", raw);
		await settle(harness, root.id);
		assert.equal(
			(await userTexts(harness, root.id)).some((text) => text.includes(expected)),
			false,
			"Reporter posts no second failure body",
		);
		await settleDeliveries(harness, context);
		const receipt = await harness.commit((tx) => retainedReceipt(tx, result.submissionId), context);
		assert.equal(receipt?.status, "unanswered");
		assert.equal(receipt?.ownerId, storageId);
		assert.equal(calls, 1, "the native host does not retry or substitute the model");
		assert.ok(Buffer.byteLength(expected) <= 1024);
		assert.doesNotMatch(expected, /abcdefghijkl/u);
	});

for (const ownership of ["unowned", "owned", "mismatching-reference"] as const)
	it(`checks exact receipt ownership with ${ownership} native request identity`, { timeout: 10000 }, async (t) => {
		const directory = mkdtempSync(join(tmpdir(), "exact-receipt-"));
		t.after(() => rmSync(directory, { recursive: true, force: true }));
		const foreign = await DurableHost.open(
			{
				storageId: "foreign",
				storagePath: join(directory, "source.sqlite"),
				cwd: directory,
				registry: fixtureRegistry(),
				models: createTestModels(() => fauxAssistantMessage("EXACT")),
				agent: { model },
			},
			context,
		);
		t.after(() => foreign.close());
		const input = await foreign.root().submit({ type: "input", content: "native work" }, context);
		const terminal = await input.wait(context);
		assert.ok(terminal.type === "input" && terminal.status === "done");
		assert.equal(terminal.requestId, undefined);
		const retainedRequestId = "retained-admission";
		if (ownership !== "unowned") {
			// Receipt ownership uses the submission identity, independently of the optional native request key.
			const receipt: DeliveryReceipt = {
				submissionId: terminal.id,
				requestId: retainedRequestId,
				ownerId: storageId,
				conversationId: terminal.conversationId,
				operationId: null,
				origin: "operator",
				status: "done",
				entryId: terminal.entry ?? null,
				answerEntryId: terminal.answer,
				answer: "EXACT",
				reason: null,
				acknowledged: false,
			};
			await foreign.harness.commit((tx) => storeDeliveryRow(tx, "receipt", receipt, true), context);
		}
		const result = {
			sessionId: "foreign",
			submissionId: terminal.id,
			...(ownership === "mismatching-reference" ? { requestId: retainedRequestId } : {}),
		};
		if (ownership === "unowned")
			await assert.rejects(foreign.request("receipts", { ownerId: storageId, result }, context), /not addressed/u);
		else if (ownership === "mismatching-reference")
			await assert.rejects(
				foreign.request("receipts", { ownerId: storageId, result }, context),
				/does not identify the selected native input/u,
			);
		else {
			const selected = (await foreign.request("receipts", { ownerId: storageId, result }, context)) as {
				outcome: { submissionId: number; requestId?: string; answer?: string };
				delivery: { results: Array<{ sessionId: string; submissionId: number; requestId: string }> };
			};
			assert.equal(selected.outcome.submissionId, terminal.id);
			assert.equal(selected.outcome.requestId, undefined);
			assert.equal(selected.outcome.answer, "EXACT");
			assert.deepEqual(selected.delivery.results, [
				{ sessionId: "foreign", submissionId: terminal.id, requestId: retainedRequestId },
			]);
			assert.equal(
				(await input.status(context)).requestId,
				undefined,
				"receipt lookup never adds a native request key",
			);
		}
	});

it("reports the requested and effective thinking level when native creation clamps it", async (t) => {
	const route = createRoute();
	const { registry } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(async () => {
		await harness.close(context);
	});
	route.script.push({ tool: "agent_spawn", args: { name: "max-child", thinkingLevel: "max", checkInMinutes: 0 } });
	await say(root, "Create a child at max thinking.");
	const spawn = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_spawn");
	assert.equal(spawn?.isError, false, spawn?.text);
	const children = await harness.snapshot(TestChildren, root.id, context);
	const child = children?.children.find((record) => record.name === "max-child");
	assert.ok(child?.conversationId !== undefined, "the native child exists");
	assert.equal((await harness.snapshot(Durable.AgentDoc, child.conversationId, context))?.thinkingLevel, "off");
	assert.match(spawn?.text ?? "", /requested max; effective off/u);
	assert.ok(spawn);
	assert.deepEqual((spawn.details as { thinking: unknown }).thinking, { requested: "max", effective: "off" });
});

it("retains native preset selection through replay after a machine file edit", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "native-preset-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const path = join(agentDir, "harness.json");
	writeFileSync(
		path,
		JSON.stringify(
			machineConfig({
				presets: { review: { model: "faux/faux-1", thinkingLevel: "max", role: "Review", checkInMinutes: 0 } },
			}),
		),
	);
	const registry = Durable.createRegistry();
	const route = createRoute();
	const extension = createAgentContribution({
		configureSettings: () => {},
		source: "/abs/extensions/agent/index.ts",
	}).create(
		fixtureHost(() => registry, {
			onClose() {},
			durable: Durable,
			storageId,
			cwd: testCwd,
			agentDir,
			services: testServices,
		}),
	);
	let original: ExecutionSelection | undefined;
	registry.install({
		...extension,
		tools: extension.tools?.map((tool) =>
			tool.name !== "agent_spawn"
				? tool
				: {
						...tool,
						execute: async (args, api, ctx) => {
							const first = await tool.execute(args, api, ctx);
							original = (first.details as { selection: ExecutionSelection }).selection;
							writeFileSync(path, "invalid json");
							return tool.execute(args, api, ctx);
						},
					},
		),
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_spawn", args: { preset: "review" } });
	await say(root, "Create a preset child");
	const outcome = (await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_spawn");
	assert.ok(outcome && !outcome.isError, outcome?.text);
	const selection = (outcome.details as { selection: ExecutionSelection }).selection;
	assert.deepEqual(selection, original);
	assert.equal(selection.preset, "review");
	assert.deepEqual(selection.unapplied, ["role", "checkInMinutes"]);
	assert.deepEqual(selection.thinking, { requested: "max", effective: "off" });
	assert.equal((await harness.snapshot(TestChildren, root.id, context))?.children.length, 1);
	assert.match(getCurrentSystemPrompt(route.requests.at(-1) ?? []), /Machine document is invalid/u);
});

it("forwards native preset inputs and snapshots through handle, foreign, place, and configure dispatch", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "native-preset-dispatch-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	writeFileSync(
		join(agentDir, "harness.json"),
		JSON.stringify(machineConfig({ presets: { review: { model: "faux/faux-1", checkInMinutes: 2 } } })),
	);
	const seen: Array<{ method: string; params: Readonly<Record<string, unknown>>; signal: AbortSignal | undefined }> =
		[];
	const extension = createAgentContribution({
		configureSettings: () => {},
		source: "/abs/extensions/agent/index.ts",
		dispatch: async (method, params, callContext) => {
			seen.push({ method, params, signal: callContext?.abortSignal });
			return {
				sessionId: "foreign-storage",
				selection: { marker: "retained" },
				...(method === "place"
					? { submissionId: 1, result: { sessionId: "foreign-storage", submissionId: 1, requestId: params.requestId } }
					: {}),
			};
		},
	}).create(
		fixtureHost(() => registry, {
			onClose() {},
			durable: Durable,
			storageId,
			cwd: testCwd,
			agentDir,
			services: testServices,
		}),
	);
	const registry = Durable.createRegistry();
	registry.install(extension);
	const route = createRoute();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push(
		{ tool: "agent_spawn", args: { handle: "reviewer", preset: "review" } },
		{ tool: "agent_spawn", args: { cwd: agentDir, preset: "review" } },
		{
			tool: "agent_place",
			args: { area: agentDir, preset: "review", model: "faux/faux-1", thinkingLevel: "high", prompt: "Task" },
		},
		{ tool: "agent_configure", args: { sessionId: "foreign-storage", preset: "review", thinkingLevel: "low" } },
	);
	for (let index = 0; index < 4; index++) await say(root, "Use preset controls");
	assert.deepEqual(
		seen.map((entry) => entry.method),
		["resolve-agent", "spawn", "place", "configure"],
	);
	for (const entry of seen) {
		assert.ok(entry.signal instanceof AbortSignal, `${entry.method} tool context has no abort signal`);
		assert.equal(entry.params.preset, "review");
		assert.ok(entry.params.preferenceSnapshot);
	}
	assert.equal(
		seen[2].params.checkInMinutes,
		undefined,
		"place must not override a preset with an early environment default",
	);
	assert.equal(seen[2].params.thinkingLevel, "high");
	assert.equal(seen[3].params.thinkingLevel, "low");
	assert.match(
		(await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_place")?.text ?? "",
		/retained/u,
	);
});

it("renders native staffing notes only when the request can reach a model-choice control", async (t) => {
	writeFileSync(
		join(testAgentDir, "harness.json"),
		JSON.stringify(
			machineConfig({
				presets: { standard: { model: `${model.provider}/${model.modelId}`, notes: "PRESET-NOTE" } },
				preferences: {
					defaultPreset: "standard",
					enforceRoster: true,
					reportingNotes: "STAFFING-NOTE",
					contextBudgetTokens: { "faux/faux-1": 4000, "other/worker": 8000 },
				},
			}),
		),
	);
	const route = createRoute();
	const { registry, extension } = buildRegistry();
	const sandbox = new CodemodeSandbox();
	t.after(() => sandbox.close());
	const toolSearch = createToolSearchExtension();
	const codemode = createCodemodeExtension({ sandbox });
	registry.install(toolSearch);
	registry.install(codemode);
	const control = (extension: Durable.Extension, name: string) => {
		const tool = extension.tools?.find((candidate) => candidate.name === name);
		assert.ok(tool);
		return tool;
	};
	const spawn = control(extension, "agent_spawn");
	const send = control(extension, "agent_send");
	const search = control(toolSearch, "tool_search");
	const script = control(codemode, "codemode");
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	const peer = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model } }, context);
	const cases = [
		{ name: "send only", modelTools: [send], visible: false },
		{ name: "direct staffing", modelTools: [spawn], visible: true },
		{ name: "deferred staffing via search", modelTools: [search], visible: true },
		{ name: "nested staffing via codemode", modelTools: [script], visible: true, conversation: peer },
		{
			name: "discovery without enabled staffing tools",
			modelTools: [search, script, send],
			tools: [search, script, send],
			visible: false,
		},
	];
	for (const entry of cases) {
		const conversation = entry.conversation ?? root;
		await conversation.configure({ modelTools: entry.modelTools, tools: entry.tools ?? null }, context);
		await say(conversation, entry.name);
		const prompt = getCurrentSystemPrompt(route.requests.at(-1) ?? []);
		assert.equal(prompt.includes("STAFFING-NOTE"), entry.visible, entry.name);
		assert.equal(prompt.includes("PRESET-NOTE"), entry.visible, entry.name);
		assert.equal(prompt.includes("Default preset: standard"), entry.visible, entry.name);
		assert.equal(prompt.includes("other/worker"), entry.visible, entry.name);
		if (!entry.visible) assert.match(prompt, /Planning context budget: 4000 tokens for faux\/faux-1/u);
	}
});

it("uses isolated preferences despite an ambient agent directory", async (t) => {
	const ambientDir = mkdtempSync(join(tmpdir(), "native-ambient-preferences-"));
	const previous = process.env.PI_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previous;
		rmSync(ambientDir, { recursive: true, force: true });
	});
	writeFileSync(
		join(ambientDir, "harness.json"),
		JSON.stringify(
			machineConfig({
				presets: { ambient: { model: "faux/faux-1" } },
				preferences: { reportingNotes: "AMBIENT-PREFERENCES-MARKER" },
			}),
		),
	);
	process.env.PI_AGENT_DIR = ambientDir;
	const route = createRoute();
	const { registry } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_spawn", args: {} });
	await say(root, "Create an isolated child");
	const outcome = (await toolOutcomes(harness, root.id)).find((result) => result.name === "agent_spawn");
	assert.ok(outcome && !outcome.isError, outcome?.text);
	assert.doesNotMatch(getCurrentSystemPrompt(route.requests.at(-1) ?? []), /AMBIENT-PREFERENCES-MARKER/u);
	const selection = (outcome.details as { selection: ExecutionSelection }).selection;
	assert.equal(selection.source.status, "loaded");
	assert.equal(selection.origins.model, "defaultPreset");
	assert.equal(selection.source.path, join(testAgentDir, "harness.json"));
});

it("returns retained native creation facts without revalidating a later catalog", async (t) => {
	let available = true;
	let catalogReads = 0;
	const route = createRoute();
	const registry = Durable.createRegistry();
	const extension = createAgentContribution({
		configureSettings: () => {},
		source: "/abs/extensions/agent/index.ts",
	}).create(
		fixtureHost(() => registry, {
			onClose() {},
			durable: Durable,
			storageId,
			cwd: testCwd,
			agentDir: testAgentDir,
			services: {
				modelRuntime: {
					getModel: (_provider, id) => {
						catalogReads++;
						return available ? fauxProvider().getModel(id) : undefined;
					},
				},
			},
		}),
	);
	registry.install({
		...extension,
		tools: extension.tools?.map((tool) =>
			tool.name !== "agent_spawn"
				? tool
				: {
						...tool,
						execute: async (args, api, ctx) => {
							const first = await tool.execute(args, api, ctx);
							assert.equal(first.isError, undefined);
							available = false;
							const beforeReplay = catalogReads;
							const replay = await tool.execute(args, api, ctx);
							assert.equal(catalogReads, beforeReplay, "replay does not revalidate the retained selection");
							return replay;
						},
					},
		),
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_spawn", args: { thinkingLevel: "max" } });
	await say(root, "Create a worker");
	const outcome = (await toolOutcomes(harness, root.id)).find((result) => result.name === "agent_spawn");
	assert.ok(outcome && !outcome.isError, outcome?.text);
	assert.match(outcome.text, /Reused the agent created by this call/u);
	assert.match(outcome.text, /requested max; effective off/u);
	assert.equal((await harness.snapshot(TestChildren, root.id, context))?.children.length, 1);
	assert.ok(catalogReads > 0);
});

it("replays the original foreign spawn receipt through the native tool", { timeout: 30000 }, async (t) => {
	const fixture = runtimeFixture(t, { withAgentExtension: true });
	const source = await acquireHost(fixture.metadata, { env: fixture.env("request") });
	trackHost(t, source.pid);
	t.after(() => source.close());
	const dispatches: string[] = [];
	const route = createRoute();
	const registry = Durable.createRegistry();
	const extension = createAgentContribution({
		configureSettings: () => {},
		source: "/abs/extensions/agent/index.ts",
		dispatch: async (method, args) => {
			dispatches.push(method);
			return source.request(method, JSON.parse(JSON.stringify(args)), { requestId: String(args.requestId) });
		},
	}).create(
		fixtureHost(() => registry, {
			onClose() {},
			durable: Durable,
			storageId: fixture.metadata.storageId,
			cwd: fixture.cwd,
			agentDir: fixture.agentDir,
			services: testServices,
		}),
	);
	registry.install({
		...extension,
		tools: extension.tools?.map((tool) =>
			tool.name !== "agent_spawn"
				? tool
				: {
						...tool,
						execute: async (args, api, ctx) => {
							const first = await tool.execute(args, api, ctx);
							assert.equal(first.isError, undefined, JSON.stringify(first.output));
							const id = (first.details as { sessionId: string }).sessionId;
							const target = await connectHost(hostMetadata(new AgentCatalog(fixture.root).read(id)));
							trackHost(t, target.pid);
							try {
								assert.deepEqual(await tool.execute(args, api, ctx), first);
								assert.ok(args !== null && typeof args === "object" && !Array.isArray(args));
								for (const changed of [{ ...args, handle: "other" }]) {
									const refused = await tool.execute(changed, api, ctx);
									assert.equal(refused.isError, true);
									assert.match(JSON.stringify(refused.output), /different inputs/u);
								}
							} finally {
								await target.close();
							}
							return first;
						},
					},
		),
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_spawn", args: { cwd: fixture.childCwd } });
	await say(root, "Create a foreign worker");
	const outcome = (await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_spawn");
	assert.ok(outcome && !outcome.isError, outcome?.text);
	assert.deepEqual(dispatches, ["spawn"]);
	assert.equal((await harness.snapshot(TestChildren, root.id, context))?.children.length, 1);
});

it("refuses an absent native spawn model before child or reporter creation", async (t) => {
	const route = createRoute();
	const { registry } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(async () => {
		await harness.close(context);
	});
	route.script.push({
		tool: "agent_spawn",
		args: { model: "faux/absent", prompt: "Do the review", checkInMinutes: 0 },
	});
	await say(root, "Delegate the review.");
	const spawn = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_spawn");
	assert.equal(spawn?.isError, true);
	assert.match(spawn?.text ?? "", /Model is not in the configured catalog: faux\/absent/u);
	const children = await harness.snapshot(TestChildren, root.id, context);
	assert.equal(children?.children.length ?? 0, 0);
	assert.equal(Object.keys(children?.reporters ?? {}).length, 0);
});

it("spawns an anchor-owned child and reports its answer once", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	const child = await spawnChild(harness, root, route, "alpha", "ALPHA");

	const record = await harness.commit((tx) => tx.conversation(child.conversationId), context);
	assert.equal(record?.owner?.conversationId, root.id, "the owner conversation owns the child");
	assert.equal(record?.owner?.taskId, child.anchorTaskId, "the anchor task owns the child");
	const rootAgent = await root.agent(context);
	const childAgent = await harness.snapshot(Durable.AgentDoc, child.conversationId, context);
	assert.equal(
		(await harness.snapshot(AgentMetaDoc, child.conversationId, context))?.firstMessage,
		"CONTRACT: reply ALPHA",
		"the historical first input contains only task text",
	);
	assert.deepEqual(childAgent?.model, rootAgent.model, "the child stores the resolved model");
	assert.equal(childAgent?.thinkingLevel, rootAgent.thinkingLevel, "the child stores the resolved thinking level");
	const anchor = await harness.getTask(child.anchorTaskId, context);
	assert.equal(anchor?.kind, "agent.anchor");
	assert.equal(anchor?.background, true, "the anchor is background work");
	assert.equal(anchor?.owner, undefined, "the anchor belongs to the owner conversation");

	const deliveries = (await userTexts(harness, child.conversationId)).filter((text) =>
		text.includes("CONTRACT: reply ALPHA"),
	);
	assert.equal(deliveries.length, 1, "the child received the prompt once");
	const answers = await assistantTexts(harness, child.conversationId);
	assert.ok(
		answers.some((text) => text.includes("ANSWER-ALPHA")),
		"the child answered",
	);
	const reports = (await userTexts(harness, root.id)).filter(
		(text) => text.includes("[agent alpha answered]") && text.includes("ANSWER-ALPHA"),
	);
	assert.equal(reports.length, 0, "Reporter leaves answer delivery to the common receipt watcher");

	const state = await harness.snapshot(TestChildren, root.id, context);
	const reporters = Object.values(state?.reporters ?? {});
	assert.equal(reporters.length, 1, "one reporter task");
	const receipt = await harness.getTask(reporters[0] as Durable.TaskId, context);
	assert.equal(receipt?.state.status, "terminal");
	assert.equal(Object.hasOwn(child, "reported"), false, "new children do not track answer delivery");
	await settleDeliveries(harness, context);
	const delivered = await readRetainedDelivery(harness, context, true);
	assert.equal(
		Object.values(delivered.receipts).filter(
			(row) => row.conversationId === child.conversationId && row.ownerId === storageId,
		).length,
		1,
	);
});

it("keeps two children when the same name is used deliberately", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	await spawnChild(harness, root, route, "reader", "ONE");
	await spawnChild(harness, root, route, "reader", "TWO");
	const state = await harness.snapshot(TestChildren, root.id, context);
	assert.equal(state?.children.filter((child) => child.name === "reader").length, 2, "names may repeat");
	const reports = (await userTexts(harness, root.id)).filter((text) => text.includes("[agent reader answered]"));
	assert.equal(reports.length, 0, "Reporter never posts a second answer input");
	await settleDeliveries(harness, context);
	const receipts = Object.values((await readRetainedDelivery(harness, context, true)).receipts);
	assert.equal(
		receipts.filter((receipt) => state.children.some((child) => child.conversationId === receipt.conversationId))
			.length,
		2,
	);
});

it("resumes a child answer with one delivery intent across a second harness open", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const models = createTestModels(route.route);
	const storage = new Durable.MemoryStorage();
	route.hold.children = true;
	const first = await openHarness(storage, registry, models);
	holder.harness = first.harness;
	route.script.push({
		tool: "agent_spawn",
		args: { name: "crash", prompt: "CONTRACT: reply CRASH", checkInMinutes: 0 },
	});
	await say(first.root, "SPAWN");
	const before = await first.harness.snapshot(TestChildren, first.root.id, context);
	assert.equal(before?.children.length, 1, "the child is committed before the crash");
	await waitForChildGeneration(first.harness, first.root.id);
	const reporter = Object.values(before?.reporters ?? {})[0] as Durable.TaskId;

	// Abandon the first Harness without close; reopen the same storage.
	route.hold.children = false;
	const second = await openHarness(storage, registry, models);
	holder.harness = second.harness;
	t.after(async () => {
		await second.harness.close(context);
	});
	await settle(second.harness, second.root.id);

	const children = await second.harness.snapshot(TestChildren, second.root.id, context);
	assert.equal(children?.children.length, 1, "exactly one child after reopen");
	const child = children.children[0];
	assert.ok(child.conversationId !== undefined, "the child is local");
	const childConversation = child.conversationId;
	const deliveries = (await userTexts(second.harness, childConversation)).filter((text) =>
		text.includes("CONTRACT: reply CRASH"),
	);
	assert.equal(deliveries.length, 1, "exactly one delivery after reopen");
	const answers = await assistantTexts(second.harness, childConversation);
	assert.ok(
		answers.some((text) => text.includes("ANSWER-CRASH")),
		"the child answered after reopen",
	);
	const reports = (await userTexts(second.harness, second.root.id)).filter((text) =>
		text.includes("[agent crash answered]"),
	);
	assert.equal(reports.length, 0, "Reporter does not post an answer input after reopen");
	assert.equal(Object.values(children?.reporters ?? {}).length, 1, "one reporter task after reopen");
	const receipt = await second.harness.getTask(reporter, context);
	assert.equal(receipt?.state.status, "terminal");
	const deliverySubmission = await storage.submissionByRequest(childConversation, `agent-deliver:${reporter}`, context);
	assert.ok(deliverySubmission, "the delivery request ID is retained");
	const reportSubmission = await storage.submissionByRequest(second.root.id, `agent-report:${reporter}`, context);
	assert.equal(reportSubmission, undefined, "the retired Reporter answer route is absent");
	await settleDeliveries(second.harness, context);
	const retained = await second.harness.commit((tx) => retainedReceipt(tx, deliverySubmission.id), context);
	assert.equal(retained?.ownerId, storageId);
});

it("reconciles an existing local child before Reporter admission", { timeout: 10000 }, async (t) => {
	const route = createRoute();
	const { registry } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	registry.install({
		name: "request-routes",
		sections: [requestContextSection(harness)],
		hooks: [Durable.hook(Durable.GenerationTask, requestContextHooks(harness))],
	});
	const child = await harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { model, instructions: "OLD CHILD INSTRUCTIONS" } },
		context,
	);
	await child.commit(async (tx) => {
		const meta = await tx.doc(AgentMetaDoc, child.id);
		meta.name = "Retained child";
		meta.owner = "original-founder";
	}, context);
	route.script.push({
		tool: "agent_send",
		args: { sessionId: `${storageId}:${child.id}`, message: "CONTRACT: reply RETAINED", checkInMinutes: 0 },
	});
	await say(root, "Contact the retained child");
	await settle(harness, root.id);
	const messages = route.requests.find((messages) =>
		messages.some((message) => message.role === "user" && messageText(message) === "CONTRACT: reply RETAINED"),
	);
	assert.ok(messages);
	const prompt = getCurrentSystemPrompt(messages);
	assert.doesNotMatch(prompt, /OLD CHILD INSTRUCTIONS/u);
	assert.ok(prompt.includes(`${storageId}:${child.id}`));
	assert.ok(prompt.includes("Retained child"));
	assert.ok(JSON.stringify(messages).includes(`\\"requester\\":\\"${storageId}\\"`));
	assert.ok(JSON.stringify(messages).includes(`\\"replyTo\\":\\"${storageId}\\"`));
	assert.match(prompt, /mode: report/u);
	assert.equal((await readProfile(harness, storageId, child.id, context)).creator, "original-founder");
});

for (const conflictingProfile of [false, true])
	it(`resumes an accepted Reporter beyond explicit-route capacity with profile conflict=${conflictingProfile}`, {
		timeout: 10000,
	}, async (t) => {
		assert.equal(REQUEST_CONTEXT_LIMIT, 128);
		const directory = mkdtempSync(join(tmpdir(), "retained-reporter-"));
		const storagePath = join(directory, "agent.sqlite");
		const { registry, extension } = buildRegistry(undefined, false);
		const reporter = extension.tasks?.find((task) => task.definition.name === "agent.reporter");
		assert.ok(reporter, "use the native contribution's actual Reporter task");
		let resumed: Durable.Harness | undefined;
		let childId: Durable.ConversationId;
		let observedRoutes: ActiveRequestContext[] = [];
		const warnings: unknown[] = [];
		const taskText = "Retained Reporter task";
		const models = createTestModels(async (request) => {
			const text = messageText(request.messages.findLast((message) => message.role === "user"));
			if (text === taskText) {
				assert.ok(resumed);
				observedRoutes = await readRequestContexts(resumed, childId, context);
				return fauxAssistantMessage("RETAINED-REPORTER-ANSWER");
			}
			return fauxAssistantMessage("NOTED");
		});
		const first = await Durable.Harness.open(await openNodeSqliteStorage(storagePath), { models, registry }, context);
		fixtureHarnesses.set(registry, first);
		t.after(async () => {
			await resumed?.close(context);
			await first.close(context);
			rmSync(directory, { recursive: true, force: true });
		});
		const owner = await first.root(context, { agent: { model } });
		const child = await first.createConversation(
			{ ownership: { kind: "ownerless" }, agent: { model, instructions: "Retained child instructions" } },
			context,
		);
		childId = child.id;
		const recipient = await first.createConversation({ ownership: { kind: "ownerless" }, agent: { model } }, context);
		const taskId = await owner.commit(
			(tx) =>
				tx.createTask(
					reporter as Durable.Task<Durable.JsonObject, { phase: string }, null, object>,
					{
						name: "Retained child",
						conversationId: child.id,
						message: taskText,
						whenBusy: "followUp",
						reportTo: recipient.id,
						checkInMinutes: 0,
					},
					{ ownership: { kind: "conversation" }, conversationId: owner.id, background: true },
				),
			context,
		);
		await child.commit(async (tx) => {
			const meta = await tx.doc(AgentMetaDoc, child.id);
			meta.name = "Retained child";
			meta.owner = "retained-founder";
			if (conflictingProfile) (await tx.doc(ProfileDoc, child.id)).identity = "different-storage";
			for (let index = 0; index < REQUEST_CONTEXT_LIMIT; index++)
				await recordRequestContext(tx, child.id, {
					requestId: `occupied-${index}`,
					requester: "queued-requester",
					replyTo: "queued-recipient",
					origin: "model",
				});
		}, context);
		assert.equal((await readRequestContexts(first, child.id, context)).length, REQUEST_CONTEXT_LIMIT);
		await first.close(context);

		resumed = await Durable.Harness.open(
			await openNodeSqliteStorage(storagePath),
			{ models, registry, onReport: (report) => warnings.push(report.error) },
			context,
		);
		fixtureHarnesses.set(registry, resumed);
		registry.install({ name: "retained-request-routes", sections: [requestContextSection(resumed)] });
		const settled = await resumed.waitForTask(taskId, context);
		assert.equal(settled.state.outcome.status, "completed");
		const reopenedRecipient = await resumed.conversation(recipient.id, context);
		await reopenedRecipient?.waitForIdle(context);
		const requestId = `agent-deliver:${taskId}`;
		assert.equal(
			observedRoutes.length,
			REQUEST_CONTEXT_LIMIT + 1,
			"accepted Reporter retains its route without evicting the occupied slots",
		);
		assert.deepEqual(
			observedRoutes.find((route) => route.requestId === requestId),
			{ requestId, requester: storageId, replyTo: `${storageId}:${recipient.id}`, origin: "model", status: "placed" },
		);
		assert.equal((await userTexts(resumed, child.id)).filter((text) => text === taskText).length, 1);
		assert.equal(
			(await userTexts(resumed, recipient.id)).filter((text) => text.includes("RETAINED-REPORTER-ANSWER")).length,
			0,
			"Reporter does not deliver answer bodies",
		);
		assert.equal(
			(await userTexts(resumed, owner.id)).length,
			0,
			"an explicit reply recipient does not become the requester",
		);
		const delivery = await resumed.commit((tx) => tx.submissionByRequest(child.id, requestId), context);
		const report = await resumed.commit(
			(tx) => tx.submissionByRequest(recipient.id, `agent-report:${taskId}`),
			context,
		);
		assert.equal(delivery?.status, "done");
		assert.equal(report, undefined);
		await settleDeliveries(resumed, context);
		assert.ok(delivery);
		const receipt = await resumed.commit((tx) => retainedReceipt(tx, delivery.id), context);
		assert.equal(receipt?.ownerId, `${storageId}:${recipient.id}`);
		assert.equal((await readRequestContexts(resumed, child.id, context)).length, REQUEST_CONTEXT_LIMIT);
		await assert.rejects(
			resumed.commit(
				(tx) =>
					recordRequestContext(tx, child.id, {
						requestId: "new-over-capacity",
						requester: "new-requester",
						replyTo: "new-recipient",
						origin: "model",
					}),
				context,
			),
			/unfinished request routes/u,
		);
		if (conflictingProfile)
			assert.ok(
				warnings.some((warning) => String(warning).includes("Profile identity differs")),
				"optional profile repair reports its failure without failing the retained task",
			);
		else assert.deepEqual(warnings, []);
	});

it("resolves a namespaced native handle before applying self-control restrictions", async (t) => {
	const route = createRoute();
	const id = handleStorageId("native", testCwd);
	const { registry } = buildRegistry(
		async (method) => {
			assert.equal(method, "resolve-target");
			return id;
		},
		true,
		id,
		testCwd,
	);
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_abort", args: { sessionId: "@native" } });
	await say(root, "Try self abort");
	const outcome = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_abort");
	assert.equal(outcome?.isError, true);
	assert.match(outcome?.text ?? "", /self|calling|itself/iu);
});

it("checks the resolved identity before an alias can abort the caller", async (t) => {
	const route = createRoute();
	const calls: string[] = [];
	const { registry } = buildRegistry(async (method) => {
		calls.push(method);
		if (method === "resolve-target") return storageId;
		throw new Error("unexpected abort dispatch");
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_abort", args: { sessionId: "remote-alias", background: true } });
	await say(root, "Try alias abort");
	const outcome = (await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_abort");
	assert.match(outcome?.text ?? "", /abort scope includes the calling conversation/u);
	assert.deepEqual(calls, ["resolve-target"]);
});

it("dispatches release to the resolved target and refuses a timer combination", async (t) => {
	const route = createRoute();
	const calls: Array<{ method: string; params: Readonly<Record<string, unknown>> }> = [];
	let resolving: AbortSignal | undefined;
	const { registry } = buildRegistry(async (method, params, invocation) => {
		calls.push({ method, params });
		assert.ok(invocation?.abortSignal, "target resolution and stop carry a cancellable wait");
		if (method === "resolve-target") {
			resolving = invocation.abortSignal;
			return "canonical-remote";
		}
		assert.equal(invocation.abortSignal, resolving);
		if (method === "release") return { retiring: false, blockers: ["active work"], writesPlaced: 0 };
		if (method === "abort") return { identity: "canonical-remote", background: true };
		throw new Error(`unexpected ${method}`);
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_abort", args: { sessionId: "alias", release: true } });
	await say(root, "Release the remote host");
	assert.deepEqual(
		calls.map((call) => call.method),
		["resolve-target", "release"],
	);
	assert.equal(calls[1].params.sessionId, "canonical-remote");
	route.script.push({ tool: "agent_abort", args: { sessionId: "alias", release: true, timerId: 1 } });
	await say(root, "Reject release with a timer");
	assert.match(
		(await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_abort")?.text ?? "",
		/cannot be combined with timerId/u,
	);
	assert.equal(calls.length, 2);
	route.script.push({ tool: "agent_abort", args: { sessionId: "alias", release: true, background: true } });
	await say(root, "Reject release with background");
	assert.match(
		(await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_abort")?.text ?? "",
		/release cannot be combined with background; abort with background first, then release/u,
	);
	assert.equal(calls.length, 2);
	route.script.push({ tool: "agent_abort", args: { sessionId: "alias", background: true } });
	await say(root, "Abort background work");
	assert.deepEqual(
		calls.slice(2).map((call) => call.method),
		["resolve-target", "abort"],
	);
	assert.equal(calls.at(-1)?.params.background, true);
});

it("refuses background abort with a timer before dispatch", async (t) => {
	const route = createRoute();
	const { registry } = buildRegistry(async (method) => {
		assert.fail(`unexpected ${method}`);
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_abort", args: { sessionId: "other-storage", timerId: 1, background: true } });
	await say(root, "Refuse competing stop modes");
	const outcome = (await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_abort");
	assert.equal(outcome?.isError, true);
	assert.match(outcome?.text ?? "", /background cannot be combined with timerId/u);
});

it("reports an unconfirmed stop when its local deadline expires after dispatch", async (t) => {
	const route = createRoute();
	const { registry } = buildRegistry(
		async (method, _params, call) => {
			if (method === "resolve-target") return "canonical-remote";
			assert.equal(method, "abort");
			const signal = call?.abortSignal;
			assert.ok(signal);
			await new Promise<void>((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				if (signal.aborted) reject(signal.reason);
			});
		},
		true,
		storageId,
		undefined,
		80,
	);
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_abort", args: { sessionId: "alias" } });
	await say(root, "Stop the remote task");
	const outcome = (await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_abort");
	assert.match(outcome?.text ?? "", /unconfirmed/iu);
	assert.match(outcome?.text ?? "", /expired/iu);
});

it("reports unavailable native release without inferring global host absence", async (t) => {
	const route = createRoute();
	const { registry } = buildRegistry(async (method) => {
		if (method === "resolve-target") return "canonical-remote";
		if (method === "release") throw new Error("No verified native host endpoint; writer release is unconfirmed");
		throw new Error(`unexpected ${method}`);
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_abort", args: { sessionId: "alias", release: true } });
	await say(root, "Release a cold host");
	const output = (await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_abort")?.text ?? "";
	assert.match(output, /writer release is unconfirmed/u);
	assert.doesNotMatch(output, /not running/u);
});

it("a local abort closes the open work of the target and of each conversation below it", async (t) => {
	/** A live task that owns a conversation below the abort target and ends only at an abort. */
	const HoldTask = Durable.defineTask<Record<string, never>, { phase: "hold" }, null>({
		name: "fixture.hold",
		version: 1,
		initial: () => ({ phase: "hold" }),
		phases: {
			hold: async (task, runtime, taskContext) => {
				await runtime.sleepUntil(Number.MAX_SAFE_INTEGER, task.state.checkpoint, taskContext);
			},
		},
		abort: (_task, runtime, taskContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext),
	});
	const route = createRoute();
	const holder: DispatchHolder = {};
	const dispatch: AgentControlDispatch = async (method, params, callContext) =>
		method === "resolve-target" ? params.sessionId : createDispatch(holder, [])(method, params, callContext);
	const { registry } = buildRegistry(dispatch);
	registry.install(Durable.defineExtension({ name: "fixture.hold", tasks: [HoldTask] }));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	const child = await spawnChild(harness, root, route, "stopped-parent", "PARENT");
	const childIdentity = `${storageId}:${child.conversationId}`;
	const owner = await harness.commit(
		(tx) => tx.createTask(HoldTask, {}, { ownership: { kind: "conversation" }, conversationId: child.conversationId }),
		context,
	);
	const below = await harness.commit(
		async (tx) => (await tx.createConversation({ ownership: { kind: "task", taskId: owner } })).id,
		context,
	);
	// Each conversation has one placed routed input and its declared open work without a dependency.
	for (const [conversationId, requestId, replyTo] of [
		[child.conversationId, "parent-task", "requester-outside"],
		[below, "below-task", childIdentity],
	] as const) {
		await harness.commit(async (tx) => {
			await recordRequestContext(tx, conversationId, { requestId, requester: replyTo, replyTo, origin: "model" });
			const entry = await tx.appendEntry(conversationId, {
				kind: "agent.input",
				data: { author: { role: "agent", identity: replyTo } },
				model: [{ role: "user", content: "Task", timestamp: 1 }],
			});
			const submission = await tx.createSubmission({
				conversationId,
				requestId,
				type: "input",
				status: "placed",
				entry: entry.id,
			});
			(await tx.doc(Durable.LiveDoc, conversationId)).run = {
				taskId: 999_999 as Durable.TaskId,
				inputs: [submission.id],
				turns: 0,
			};
		}, context);
		const declared = await harness.commit(
			(tx) => declareOpenWork(tx, storageId, conversationId, { results: [], note: "owes a final result" }, 10),
			context,
		);
		assert.ok(!("error" in declared), JSON.stringify(declared));
	}
	const work = async (conversationId: Durable.ConversationId) => {
		const [item] = await harness.commit((tx) => openWorkStatus(tx, storageId, conversationId), context);
		assert.ok(item);
		return {
			state: item.state,
			...(item.close === undefined ? {} : { status: item.close.status, delivery: item.close.delivery }),
		};
	};
	route.script.push({ tool: "agent_abort", args: { sessionId: childIdentity } });
	await say(root, "ABORT");
	const outcome = (await toolOutcomes(harness, root.id)).find((entry) => entry.name === "agent_abort");
	assert.equal(outcome?.isError, false, outcome?.text);
	assert.deepEqual(
		await work(child.conversationId),
		{ state: "closed", status: "stopped", delivery: "active" },
		"the requester outside the scope gets the final report",
	);
	assert.deepEqual(
		await work(below),
		{ state: "closed", status: "stopped", delivery: "terminal" },
		"a report to the stopped target is kept out of delivery",
	);
});

it("refuses an owner abort that crosses the caller's background anchor", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const dispatch: AgentControlDispatch = async (method, params, callContext) =>
		method === "resolve-target" ? params.sessionId : createDispatch(holder, [])(method, params, callContext);
	const { registry } = buildRegistry(dispatch);
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(() => harness.close(context));
	const child = await spawnChild(harness, root, route, "owner-abort", "ready");
	const conversation = await harness.conversation(child.conversationId, context);
	assert.ok(conversation);
	route.script.push({ tool: "agent_abort", args: { sessionId: storageId, background: true } });
	await say(conversation, "Try owner abort");
	let outcome = (await toolOutcomes(harness, child.conversationId)).find((entry) => entry.name === "agent_abort");
	assert.match(outcome?.text ?? "", /abort scope includes the calling conversation/u);
	route.script.push({ tool: "agent_abort", args: { sessionId: storageId } });
	await say(conversation, "Abort owner without background");
	outcome = (await toolOutcomes(harness, child.conversationId)).find((entry) => entry.name === "agent_abort");
	assert.equal(outcome?.isError, false, outcome?.text);
});

it("drives one model-issued call per control tool", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const calls: DispatchCalls = [];
	const { registry } = buildRegistry(createDispatch(holder, calls), true, storageId, join(testCwd, "durable"));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	const child = await spawnChild(harness, root, route, "alpha", "ALPHA");
	const childSessionId = `${storageId}:${child.conversationId}`;

	const run = async (tool: string, args: Durable.JsonObject): Promise<void> => {
		route.script.push({ tool, args });
		await say(root, `RUN ${tool}`);
	};

	await run("agent_brief", {
		sessionId: childSessionId,
		objective: "Preview the brief.",
		endCondition: "Stop after preview.",
		result: "Return the preview.",
		preview: true,
	});
	await run("agent_send", { sessionId: childSessionId, message: "CONTRACT: reply BETA" });
	await settle(harness, root.id);
	await run("agent_steer", { sessionId: childSessionId, message: "CONTRACT: reply GAMMA" });
	await settle(harness, root.id);
	await run("agent_fork", { sessionId: childSessionId, name: "forked", prompt: "CONTRACT: reply FORK" });
	await settle(harness, root.id);
	const childEntries = await entriesOf(harness, child.conversationId);
	const lastAssistant = childEntries.find((entry) => entry.model?.[0]?.role === "assistant");
	assert.ok(lastAssistant, "the child has an assistant entry to rewind to");
	await run("agent_rewind", {
		sessionId: childSessionId,
		entryId: String(lastAssistant.id),
		correction: "CORRECTION reply DELTA",
		name: "repaired",
	});
	await settle(harness, root.id);
	await run("agent_configure", { sessionId: childSessionId, thinkingLevel: "high" });
	await run("agent_abort", { sessionId: childSessionId });
	await run("agent_attach", { sessionId: childSessionId });
	await run("agent_place", { area: `${testCwd}/.`, topic: "area-x", prompt: "CONTRACT: reply PLACE" });
	await settle(harness, root.id);
	await run("agent_status", { sessionId: childSessionId });
	await run("agent_profile", { action: "read", sessionId: childSessionId });
	await run("agent_intent", {
		action: "publish",
		purpose: "Tool contract",
		integration: "Compose the fixture",
		authority: "Synthetic fixture authority",
		scope: { paths: ["extensions/agent"], branches: ["topic"] },
	});
	await run("agent_list", {});
	await run("agent_collaborate", { action: "list" });
	await run("agent_inspect", { sessionId: childSessionId, view: "history" });
	await run("agent_compact", {});
	await run("agent_command", { sessionId: storageId, name: "echo", args: "hi" });
	await run("agent_reset", { sessionId: childSessionId, handoff: "fresh context" });
	await run("agent_abort", { sessionId: childSessionId, timerId: 3 });
	// Declared work needs the retained route of a placed input of the run.
	route.script.push({ tool: "agent_work", args: { action: "continue", results: [], note: "The child still works" } });
	const routed = await richSubmitConversation(
		root,
		{ message: "RUN agent_work", requestId: "work-request", requester: "work-requester", origin: "model" },
		context,
	);
	await (await harness.submission(routed.submissionId, context))?.wait(context);

	const outcomes = await toolOutcomes(harness, root.id);
	for (const tool of CONTROL_TOOLS) {
		const found = outcomes.filter((outcome) => outcome.name === tool);
		assert.ok(found.length >= 1, `${tool} was called`);
		assert.ok(
			found.some((outcome) => !outcome.isError),
			`${tool} succeeded`,
		);
	}
	const inspected = outcomes.find((outcome) => outcome.name === "agent_inspect");
	assert.match(inspected?.text ?? "", /inspection-evidence/u);
	const statusDetails = outcomes.find((outcome) => outcome.name === "agent_status")?.details as
		| { conversation?: { conversationId?: number } }
		| undefined;
	assert.ok(statusDetails?.conversation, "status carries validated structured content");
	const listDetails = outcomes.find((outcome) => outcome.name === "agent_list")?.details as
		| { rows?: unknown[] }
		| undefined;
	assert.ok(Array.isArray(listDetails?.rows), "list carries validated structured content");
	const inspectDetails = inspected?.details as { view?: string } | undefined;
	assert.equal(inspectDetails?.view, "history", "inspect carries validated structured content");
	const commanded = outcomes.find((outcome) => outcome.name === "agent_command");
	assert.match(commanded?.text ?? "", /command:echo/u);

	const agentState = await harness.snapshot(Durable.AgentDoc, child.conversationId, context);
	assert.equal(agentState?.thinkingLevel, "high", "configure applied the thinking level");

	const children = await harness.snapshot(TestChildren, root.id, context);
	assert.equal(children?.children.length, 3, "spawn, fork, and rewind each recorded one child");
	for (const childRecord of children?.children ?? []) {
		if (childRecord.conversationId === undefined) continue;
		const stored = await harness.snapshot(Durable.AgentDoc, childRecord.conversationId, context);
		assert.ok(stored?.model, `${childRecord.name} stores an explicit model`);
		assert.ok(stored?.thinkingLevel, `${childRecord.name} stores an explicit thinking level`);
	}
	const placed = calls.find((call) => call.method === "place");
	assert.ok(placed, "place used the host dispatch");
	assert.equal(placed.params.area, testCwd, "the place area is normalized");
	assert.equal(placed.params.topic, "area-x");
	assert.match(String(placed.params.requestId), /^place:test-storage:\d+$/u);
	assert.equal(placed.params.senderIdentity, storageId);

	assert.ok(
		calls.some((call) => call.method === "status"),
		"status used the host observation",
	);
	assert.ok(
		calls.some((call) => call.method === "profile-list"),
		"list used the host observation",
	);
	assert.ok(
		calls.some((call) => call.method === "inspect"),
		"inspect used the host observation",
	);
	const listed = calls.find((call) => call.method === "profile-list");
	assert.equal(listed?.params.global, true, "list requests the global catalog");
	const configured = calls.find((call) => call.method === "configure");
	assert.ok(configured, "configure used the host dispatch");
	assert.equal(configured.params.senderIdentity, storageId);
	assert.match(String(configured.params.requestId), /^configure:test-storage:\d+$/u);
	const compact = calls.find((call) => call.method === "compact");
	assert.equal(compact, undefined, "self-compaction stays native");
	const command = calls.find((call) => call.method === "command");
	assert.equal(command?.params.name, "echo");
});

it("returns an explicit error result for a missing conversation and a missing dispatch", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	route.script.push({ tool: "agent_attach", args: { sessionId: `${storageId}:999999` } });
	await say(root, "MISSING");
	const missing = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_attach");
	assert.equal(missing?.isError, true, "a missing conversation is an error result");
	assert.match(missing?.text ?? "", /not retained/u);

	const routeBare = createRoute();
	const bare = buildRegistry();
	const opened = await openHarness(new Durable.MemoryStorage(), bare.registry, createTestModels(routeBare.route));
	routeBare.script.push({ tool: "agent_status", args: {} });
	await say(opened.root, "STATUS");
	const unavailable = (await toolOutcomes(opened.harness, opened.root.id)).find(
		(outcome) => outcome.name === "agent_status",
	);
	assert.equal(unavailable?.isError, true, "a missing dispatch callback is an error result");
	assert.match(unavailable?.text ?? "", /unavailable/u);
	await opened.harness.close(context);
});

it("retains native command output, reload count, and fork identity without changing model text", async (t) => {
	const route = createRoute();
	const target = "another-storage";
	const commandResult = {
		name: "inspect",
		conversationId: 7,
		identity: target,
		text: "line one\nline two",
		data: { outputKind: "listing" },
	};
	const reloadResult = { sessionId: target, inventory: { contributions: [{ name: "agent" }] }, reloaded: true };
	const forkResult = { conversationId: 8, identity: `${target}:8`, deduped: false };
	const uncountedReload = { sessionId: target, reloaded: true };
	const cases = [
		{
			name: "inspect",
			result: commandResult,
			details: { name: "inspect", identity: target, text: commandResult.text },
		},
		{ name: "reload", result: reloadResult, details: { sessionId: target, reloaded: true, contributionCount: 1 } },
		{ name: "tree", result: forkResult, details: { forkedIdentity: forkResult.identity, deduped: false } },
		{ name: "reload", result: uncountedReload, details: uncountedReload },
	];
	let calls = 0;
	const { registry } = buildRegistry(async (method, params) => {
		assert.equal(method, "command");
		assert.equal(params.name, cases[calls].name);
		assert.equal(params.sessionId, target);
		assert.equal(params.origin, "model");
		assert.match(String(params.invocationId), /^task:\d+$/u);
		return cases[calls++].result;
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	for (const { name } of cases) {
		route.script.push({ tool: "agent_command", args: { name, sessionId: target } });
		await say(root, `Run ${name}`);
	}
	const results = (await toolOutcomes(harness, root.id)).filter(({ name }) => name === "agent_command");
	assert.equal(results.length, cases.length);
	for (const { result, details } of cases) {
		const text = JSON.stringify(result);
		assert.deepEqual(
			results.find((outcome) => outcome.text === text),
			{
				name: "agent_command",
				isError: false,
				text,
				details,
			},
		);
	}
});

it("retains remote compaction task settlement separately from summary placement", async (t) => {
	const route = createRoute();
	const target = "another-storage";
	const compaction = { identity: target, name: "Worker", before: { contextWindow: 1000 } };
	const outcome = {
		taskId: 7,
		status: "completed",
		summaryPlacement: "unanswered",
		summaryReason: "withdrawn",
		submissionId: 11,
		compaction,
	};
	const { registry } = buildRegistry(async (method, params) => {
		assert.equal(method, "compact");
		assert.deepEqual(params, { sessionId: target, instructions: "Keep the parser notes." });
		return { ...outcome, compaction: { ...compaction, internal: [1, 2] } };
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_compact", args: { sessionId: target, instructions: "Keep the parser notes." } });
	await say(root, "Request remote compaction");
	const result = (await toolOutcomes(harness, root.id)).find(({ name }) => name === "agent_compact");
	assert.deepEqual(result, {
		name: "agent_compact",
		isError: false,
		text: JSON.stringify({ ...outcome, compaction: { ...compaction, internal: [1, 2] } }),
		details: outcome,
	});
});

it("applies a self-compaction after the whole tool batch and continues the run", async (t) => {
	const route = createRoute();
	route.batch.push([
		{ tool: "agent_compact", args: {} },
		{ tool: "sibling-probe", args: {} },
	]);
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route), {
		compaction: { keepRecentTokens: 1 },
	});
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	await say(root, "SELFTEST");

	const entries = await entriesOf(harness, root.id);
	const compaction = entries.find((entry) => entry.kind === "pi.compaction");
	assert.ok(compaction, "the batch placed a compaction entry");
	assert.ok(compaction.head !== undefined, "the compaction sets the kept range");
	assert.match(messageText(compaction.model?.[0]), /SUMMARY-OF-EARLIER-CONTEXT/u);

	const postBatch = route.requests.find((messages) =>
		messages.some((message) => message.role === "user" && messageText(message).includes("SUMMARY-OF-EARLIER-CONTEXT")),
	);
	assert.ok(postBatch, "the next request carries the summary");
	const text = postBatch.map((message) => messageText(message)).join("\n");
	assert.match(text, /SIBLING-OK/u, "the next request carries the sibling result");
	assert.match(text, /Self-compaction requested/u, "the next request carries the compact result");
	const receipt = (await toolOutcomes(harness, root.id)).find(({ name }) => name === "agent_compact");
	assert.ok(receipt);
	assert.equal(
		receipt.text,
		"Self-compaction requested for the end of this tool batch. The summary applies after the whole batch, and this run continues. This receipt does not establish that compaction occurred.",
	);
	const details = receipt.details as { taskId: number; status: string; compaction: unknown; summaryPlacement?: string };
	assert.equal(details.status, "task");
	assert.ok(Number.isInteger(details.taskId));
	assert.deepEqual(details.compaction, { identity: storageId, self: true });
	assert.equal(details.summaryPlacement, undefined);
	assert.ok(
		postBatch.some(
			(message) =>
				message.role === "assistant" &&
				message.content.some((part) => part.type === "toolCall" && part.name === "sibling-probe"),
		),
		"the whole batch assistant entry is kept",
	);
	assert.ok(
		!postBatch.some((message) => message.role === "user" && messageText(message).includes("SELFTEST")),
		"the dropped prefix is gone",
	);
});

it("refuses self and external requests during self-compaction and retains its failure", {
	timeout: 15000,
}, async (t) => {
	const route = createRoute();
	route.batch.push([
		{ tool: "agent_compact", args: {} },
		{ tool: "agent_compact", args: { instructions: "Do not duplicate the first compaction." } },
	]);
	const { registry } = buildRegistry();
	const toolsFinished = deferred();
	const releaseSummary = deferred();
	let results = 0;
	registry.install(
		Durable.defineExtension({
			name: "test.compaction-gate",
			hooks: [
				Durable.hook(Durable.CompactionTask, {
					beforeCompact: async (_compaction, _api, ctx) => {
						await awaitWithContext(releaseSummary.promise, ctx);
						return undefined;
					},
				}),
				Durable.hook(Durable.ToolTask, {
					afterTool: (call) => {
						if (call.name === "agent_compact" && ++results === 2) toolsFinished.resolve();
						return undefined;
					},
				}),
			],
		}),
	);
	let summaries = 0;
	const models = createTestModels((...args) => {
		if (args[0].messages.some((message) => messageText(message).includes("conversation to summarize"))) {
			summaries++;
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
		}
		return route.route(...args);
	});
	const storage = new Durable.MemoryStorage();
	const { harness, root } = await openHarness(storage, registry, models, { compaction: { keepRecentTokens: 1 } });
	t.after(() => harness.close(context));
	const submission = await root.submit({ type: "input", content: "SELFTEST" }, context);
	try {
		await toolsFinished.promise;
		await assert.rejects(
			compactConversation(harness, root, "External request with different instructions.", false, context),
			/already|in progress/iu,
		);
	} finally {
		releaseSummary.resolve();
	}
	assert.equal((await submission.wait(context)).status, "done");

	const tasks = (await storage.scanTasks({ kind: Durable.CompactionTask.definition.name }, 10, undefined, context))
		.items;
	assert.equal(tasks.length, 1);
	assert.equal(summaries, 1);
	const live = await harness.snapshot(Durable.LiveDoc, root.id, context);
	assert.equal(live?.compactions, undefined);
	assert.deepEqual(live?.compactionFailure, {
		taskId: tasks[0].id,
		trigger: "manual",
		error: "Summarization failed: prompt is too long",
	});
	const rejected = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.isError);
	assert.match(rejected?.text ?? "", /already has a compaction in progress\. Do not request another/u);
});

it("refuses external and self requests while a completed external summary awaits placement", {
	timeout: 15000,
}, async (t) => {
	const route = createRoute();
	const { registry } = buildRegistry();
	const atSelfTool = deferred();
	const releaseSelfTool = deferred();
	registry.install(
		Durable.defineExtension({
			name: "test.hold-before-self-compact",
			hooks: [
				Durable.hook(Durable.ToolTask, {
					beforeTool: async (call, _api, ctx) => {
						if (call.name === "agent_compact") {
							atSelfTool.resolve();
							await awaitWithContext(releaseSelfTool.promise, ctx);
						}
						return undefined;
					},
				}),
			],
		}),
	);
	const storage = new Durable.MemoryStorage();
	const { harness, root } = await openHarness(storage, registry, createTestModels(route.route), {
		compaction: { keepRecentTokens: 1 },
	});
	t.after(() => harness.close(context));
	await say(root, "Earlier work.");
	route.script.push({ tool: "agent_compact", args: { instructions: "Self request." } });
	const submission = await root.submit({ type: "input", content: "Next task." }, context);
	try {
		await atSelfTool.promise;
		const first = await compactConversation(harness, root, "First external request.", true, context);
		assert.equal(first.status, "completed");
		assert.equal(first.summaryPlacement, "queued");
		assert.equal((await harness.snapshot(Durable.LiveDoc, root.id, context))?.compactions, undefined);
		await assert.rejects(
			compactConversation(harness, root, "Different external request.", false, context),
			/already|pending|queued|awaiting placement/iu,
		);
	} finally {
		releaseSelfTool.resolve();
	}
	assert.equal((await submission.wait(context)).status, "done");
	const self = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_compact");
	assert.equal(self?.isError, true);
	assert.match(self.text, /already awaits placement in this conversation\. Do not request another/u);
	const tasks = await storage.scanTasks({ kind: Durable.CompactionTask.definition.name }, 10, undefined, context);
	assert.equal(tasks.items.length, 1);
	assert.equal((await entriesOf(harness, root.id)).filter(Durable.CompactionEntry.is).length, 1);
});

it("reopens a self-compaction admitted before its tool result and clears its slot without duplicate work", async (t) => {
	const route = createRoute();
	route.batch.push([{ tool: "agent_compact", args: {} }]);
	const { registry } = buildRegistry();
	const beforeToolResult = deferred();
	const hold = new Promise<void>(() => {});
	registry.install(
		Durable.defineExtension({
			name: "test.compaction-interrupt",
			hooks: [
				Durable.hook(Durable.CompactionTask, {
					beforeCompact: async (_compaction, _api, ctx) => {
						await awaitWithContext(hold, ctx);
						return undefined;
					},
				}),
				Durable.hook(Durable.ToolTask, {
					afterTool: async (call, _result, _api, ctx) => {
						if (call.name !== "agent_compact") return undefined;
						beforeToolResult.resolve();
						await awaitWithContext(hold, ctx);
						return undefined;
					},
				}),
			],
		}),
	);
	const storage = new Durable.MemoryStorage();
	t.mock.method(storage, "close", () => Promise.resolve());
	const settings = { compaction: { keepRecentTokens: 1 } };
	const models = createTestModels(route.route);
	const first = await openHarness(storage, registry, models, settings);
	t.after(() => first.harness.close(context));
	const submission = await first.root.submit({ type: "input", content: "SELFTEST" }, context);
	await beforeToolResult.promise;
	assert.equal((await toolOutcomes(first.harness, first.root.id)).length, 0);
	const before = await first.harness.snapshot(Durable.LiveDoc, first.root.id, context);
	const [compaction] = before?.compactions ?? [];
	assert.ok(compaction);
	assert.equal(compaction.trigger, "manual");
	assert.equal(compaction.blocking, true);
	await first.harness.close(context);

	const second = await openHarness(storage, buildRegistry().registry, models, settings);
	t.after(() => second.harness.close(context));
	assert.equal((await (await second.harness.submission(submission.id, context))?.wait(context))?.status, "done");
	const tasks = (await storage.scanTasks({ kind: Durable.CompactionTask.definition.name }, 10, undefined, context))
		.items;
	assert.deepEqual(
		tasks.map((task) => [task.id, task.state.status]),
		[[compaction.taskId, "terminal"]],
	);
	assert.equal((await second.harness.snapshot(Durable.LiveDoc, second.root.id, context))?.compactions, undefined);
	const tool = (await toolOutcomes(second.harness, second.root.id)).find((outcome) => outcome.name === "agent_compact");
	assert.equal(tool?.isError, true);
	assert.match(tool?.text ?? "", /interrupted/u);
});

it("spawns a native child through the existing temporary-directory alias", async (t) => {
	if (testCwdAlias === testCwd) {
		t.skip("the system temporary directory has no distinct canonical spelling");
		return;
	}
	const linkedCwd = testCwdAlias;
	const route = createRoute();
	const calls: DispatchCalls = [];
	const { registry } = buildRegistry(createDispatch({}, calls));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(async () => {
		await harness.close(context);
	});
	route.script.push({
		tool: "agent_spawn",
		args: { name: "linked", cwd: linkedCwd, prompt: "CONTRACT: reply LINKED", checkInMinutes: 0 },
	});
	await say(root, "SPAWN");
	await settle(harness, root.id);
	const child = (await harness.snapshot(TestChildren, root.id, context))?.children[0];
	assert.ok(child?.conversationId !== undefined, "the child uses the caller's storage");
	assert.equal(child.foreignSessionId, undefined);
	assert.equal(
		calls.some((call) => call.method === "spawn"),
		false,
		"no foreign host spawn occurs",
	);
	const outcome = (await toolOutcomes(harness, root.id)).find((result) => result.name === "agent_spawn");
	assert.ok(outcome);
	assert.equal(outcome.isError, false);
	const reference = (outcome.details as { result: { sessionId: string; submissionId: number; requestId: string } })
		.result;
	assert.equal(reference.sessionId, `${storageId}:${child.conversationId}`);
	const admitted = await harness.commit(
		(tx) => tx.submissionByRequest(child.conversationId as Durable.ConversationId, reference.requestId),
		context,
	);
	assert.equal(admitted?.id, reference.submissionId);
	assert.ok(outcome.text.startsWith(`Spawned linked as ${reference.sessionId} in your storage.\n`));
	assert.match(outcome.text, /^Working directory: /m);
	assert.match(outcome.text, /^The prompt was admitted and the answer will report back\.$/m);
	assert.ok(outcome.text.includes(`\nResult: ${JSON.stringify(reference)}\n`));
	assert.match(outcome.text, /^Placement: placed\.$/m);
	assert.doesNotMatch(outcome.text, /Execution selection/u);
	assert.equal(
		(outcome.details as { placement?: string }).placement,
		"placed",
		"an idle child places its prompt at admission",
	);
});

it("includes the busy-run boundary in native report receipts", async (t) => {
	const route = createRoute();
	const calls: DispatchCalls = [];
	const { registry } = buildRegistry(async (method, params) => {
		calls.push({ method, params: { ...params } });
		return { sourceId: "report-source", acknowledged: false };
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(async () => {
		await harness.close(context);
	});
	route.script.push({ tool: "agent_send", args: { sessionId: "other-storage", message: "Progress", mode: "report" } });
	await say(root, "REPORT");
	assert.equal(calls[0]?.method, "report");
	const outcome = (await toolOutcomes(harness, root.id)).find((result) => result.name === "agent_send");
	assert.ok(outcome && !outcome.isError);
	assert.ok(
		outcome.text.endsWith(`\n${REPORT_DELIVERY_BOUNDARY}`),
		"the receipt ends with the report delivery boundary",
	);
	assert.match(outcome.text, /placed at the recipient's next tool boundary, not at the end of its run/u);
	assert.match(outcome.text, /does not interrupt a running tool/u);
	assert.match(outcome.text, /Use steer when the recipient must change its current work/u);
	assert.doesNotMatch(outcome.text, /waits for the current run to end|releases the wait/u);
	const details = outcome.details as { placement?: string; delivery?: string };
	assert.deepEqual(
		{ placement: details.placement, delivery: details.delivery },
		{ placement: "unplaced", delivery: "pending" },
		"a report row that its recipient has not admitted is unplaced",
	);
});

for (const adjusted of [false, true])
	it(`spawns a child in a new storage and preserves its thinking adjustment (${adjusted})`, async (t) => {
		const route = createRoute();
		const holder: DispatchHolder = {};
		const calls: DispatchCalls = [];
		const { registry } = buildRegistry(createDispatch(holder, calls));
		const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
		holder.harness = harness;
		holder.spawnSessionId = "other-storage:7";
		if (adjusted) holder.spawnThinking = { requested: "max", effective: "off" };
		t.after(async () => {
			await harness.close(context);
		});
		route.script.push({
			tool: "agent_spawn",
			args: { name: "remote", cwd: "/elsewhere", prompt: "CONTRACT: reply REMOTE" },
		});
		await say(root, "SPAWN");

		const spawn = calls.find((call) => call.method === "spawn");
		assert.ok(spawn, "spawn used the host dispatch");
		assert.equal(spawn.params.senderIdentity, storageId, "the root identity is the bare storage id");
		assert.match(String(spawn.params.requestId), /^spawn:test-storage:\d+$/u);
		assert.equal(spawn.params.cwd, "/elsewhere");
		const state = await harness.snapshot(TestChildren, root.id, context);
		const child = state?.children.find((candidate) => candidate.name === "remote");
		assert.equal(child?.foreignSessionId, "other-storage:7");
		assert.equal(child?.conversationId, undefined, "no local conversation is created");
		const outcome = (await toolOutcomes(harness, root.id)).find((result) => result.name === "agent_spawn");
		assert.ok(outcome && !outcome.isError, "the spawn result is not an error");
		const reference = (outcome.details as { result: { sessionId: string; submissionId: number; requestId: string } })
			.result;
		assert.deepEqual(reference, { sessionId: "other-storage:7", submissionId: 23, requestId: spawn.params.requestId });
		assert.equal(
			outcome.text,
			`Spawned remote as other-storage:7 with its own storage and host.\nWorking directory: /elsewhere.\nThe prompt was admitted and the answer will report back.\n${adjusted ? "Thinking level: requested max; effective off.\n" : ""}Result: ${JSON.stringify(reference)}`,
		);
		assert.deepEqual((outcome.details as { thinking?: unknown }).thinking, holder.spawnThinking);
	});

it("omits retained creation detail from compact storage status without changing child records", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = { spawnSessionId: "foreign-child" };
	const calls: DispatchCalls = [];
	const { registry } = buildRegistry(createDispatch(holder, calls));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	const status = async (caller = root, args: Durable.JsonObject = {}) => {
		route.script.push({ tool: "agent_status", args });
		await say(caller, "STATUS");
		const outcome = (await toolOutcomes(harness, caller.id)).find((result) => result.name === "agent_status");
		assert.ok(outcome && !outcome.isError, outcome?.text);
		return outcome;
	};
	const empty = await status();
	assert.ok(!empty.text.includes("Created agents"));
	route.script.push({ tool: "agent_spawn", args: { name: "native" } });
	await say(root, "SPAWN");
	route.script.push({ tool: "agent_spawn", args: { name: "foreign", cwd: "/elsewhere" } });
	await say(root, "SPAWN");
	const local = (await harness.snapshot(TestChildren, root.id, context))?.children[0];
	assert.ok(local?.conversationId !== undefined);
	const populated = await status();
	assert.equal(populated.text, empty.text);
	assert.deepEqual(populated.details, empty.details);
	assert.equal((populated.details as { format: string }).format, "compact");
	assert.ok((populated.details as { omitted: string[] }).omitted.includes("created-agent detail"));
	assert.equal(
		(await harness.snapshot(TestChildren, root.id, context))?.children.length,
		2,
		"presentation leaves creation records intact",
	);
	assert.deepEqual(
		calls.filter((call) => call.method === "status").map((call) => call.params),
		[{}, {}],
	);
	const child = await harness.conversation(local.conversationId, context);
	assert.ok(child);
	assert.ok(
		!(await status(child)).text.includes("Created agents"),
		"a childless caller does not inherit its owner's registry",
	);
	assert.ok(
		!(await status(root, { sessionId: storageId })).text.includes("Created agents"),
		"selected status stays unchanged",
	);
});

it("refuses a self abort and continues the run", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	route.script.push({ tool: "agent_abort", args: { sessionId: storageId } });
	await say(root, "ABORT-SELF");
	const outcome = (await toolOutcomes(harness, root.id)).find((result) => result.name === "agent_abort");
	assert.equal(outcome?.isError, true, "a self abort is refused");
	assert.match(outcome?.text ?? "", /calling conversation/u);
	const answers = await assistantTexts(harness, root.id);
	assert.ok(
		answers.some((text) => text.includes("DONE")),
		"the run continued after the refusal",
	);
});

it("keeps the name, owner and prompt when branching a foreign conversation", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const calls: DispatchCalls = [];
	const fallback = createDispatch(holder, calls);
	const { registry } = buildRegistry(async (method, params, callContext) => {
		if (method !== "submit") return fallback(method, params, callContext);
		calls.push({ method, params: { ...params } });
		return {
			submissionId: 12,
			result: { sessionId: params.sessionId, submissionId: 12, requestId: params.requestId },
		};
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	route.script.push({
		tool: "agent_fork",
		args: { sessionId: "other-storage:1", name: "named fork", prompt: "start work" },
	});
	await say(root, "FORK-FOREIGN");
	route.script.push({
		tool: "agent_rewind",
		args: { sessionId: "other-storage:1", entryId: "5", correction: "fix", name: "named rewind" },
	});
	await say(root, "REWIND-FOREIGN");

	const fork = calls.find((call) => call.method === "fork");
	assert.ok(fork, "foreign fork used dispatch");
	assert.match(String(fork.params.requestId), /^fork:test-storage:\d+$/u);
	assert.equal(fork.params.sessionId, "other-storage:1");
	assert.equal(fork.params.name, "named fork");
	assert.equal(fork.params.ownerId, storageId);
	const prompt = calls.find((call) => call.method === "submit");
	assert.ok(prompt, "foreign fork admitted its prompt");
	assert.equal(prompt.params.sessionId, "other-storage:9");
	assert.equal(prompt.params.ownerId, storageId);
	assert.equal(prompt.params.message, "start work");
	assert.equal(prompt.params.requestId, `${fork.params.requestId}:prompt`);
	const rewind = calls.find((call) => call.method === "rewind");
	assert.ok(rewind, "foreign rewind used dispatch");
	assert.match(String(rewind.params.requestId), /^rewind:test-storage:\d+$/u);
	assert.equal(rewind.params.entryId, "5");
	assert.equal(rewind.params.correction, "fix");
	assert.equal(rewind.params.name, "named rewind");
	assert.equal(rewind.params.ownerId, storageId);
	const outcomes = await toolOutcomes(harness, root.id);
	assert.equal(outcomes.find((row) => row.name === "agent_fork")?.isError, false);
	assert.equal(outcomes.find((row) => row.name === "agent_rewind")?.isError, false);
});

for (const minutes of [undefined, 0, 2.5])
	it(`dispatches place with interval ${minutes}, resolved area, and stable request ID`, async (t) => {
		const prior = process.env.PI_AGENT_CHECK_IN_MINUTES;
		process.env.PI_AGENT_CHECK_IN_MINUTES = "7";
		t.after(() => {
			if (prior === undefined) delete process.env.PI_AGENT_CHECK_IN_MINUTES;
			else process.env.PI_AGENT_CHECK_IN_MINUTES = prior;
		});
		const route = createRoute();
		const holder: DispatchHolder = {};
		const calls: DispatchCalls = [];
		const { registry } = buildRegistry(createDispatch(holder, calls));
		const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
		holder.harness = harness;
		holder.placeSessionId = "place-storage:7";
		const area = realpathSync(mkdtempSync(join(testCwd, "place-")));
		await root.configure({ cwd: testCwd }, context);
		t.after(async () => {
			await harness.close(context);
			rmSync(area, { recursive: true, force: true });
		});
		route.script.push({
			tool: "agent_place",
			args: {
				area: minutes === undefined ? basename(area) : `${area}/.`,
				topic: "far",
				prompt: "CONTRACT: reply FAR",
				...(minutes === undefined ? {} : { checkInMinutes: minutes }),
			},
		});
		await say(root, "PLACE");

		const place = calls.find((call) => call.method === "place");
		assert.ok(place, "agent_place used the host dispatch");
		assert.equal(place.params.area, area, "the dispatched area is resolved");
		assert.equal(place.params.topic, "far");
		assert.equal(place.params.checkInMinutes, minutes, "the manager resolves absent intervals after preset selection");
		assert.ok(place.params.preferenceSnapshot);
		assert.match(String(place.params.requestId), /^place:test-storage:\d+$/u);
		assert.equal(place.params.senderIdentity, storageId);
		const outcome = (await toolOutcomes(harness, root.id)).find((result) => result.name === "agent_place");
		assert.ok(outcome && !outcome.isError, "the place result is not an error");
		assert.match(outcome.text, /place-storage:7/u);
	});

it("forwards an object inspect cursor for pagination", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const calls: DispatchCalls = [];
	const { registry } = buildRegistry(createDispatch(holder, calls));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	holder.inspectPages = [
		{
			view: "history",
			format: "compact",
			sessionId: `${storageId}:1`,
			conversationId: 1,
			entries: [],
			nextCursor: { at: 7, tag: "more" },
			order: "newestFirst",
			detail: "page-one",
		},
		{
			view: "history",
			format: "compact",
			sessionId: `${storageId}:1`,
			conversationId: 1,
			entries: [],
			nextCursor: null,
			order: "newestFirst",
			detail: "page-two",
		},
	];
	t.after(async () => {
		await harness.close(context);
	});
	route.script.push({ tool: "agent_inspect", args: { view: "history", limit: 1 } });
	await say(root, "INSPECT-PAGE-ONE");
	const first = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_inspect");
	assert.ok(first, "the first inspect returned a result");
	const page = JSON.parse(first.text) as { nextCursor?: { at: number; tag: string } };
	assert.deepEqual(page.nextCursor, { at: 7, tag: "more" });
	const firstDetails = first.details as { nextCursor?: { at: number; tag: string } } | undefined;
	assert.deepEqual(
		firstDetails?.nextCursor,
		{ at: 7, tag: "more" },
		"the validated structured content carries the cursor",
	);

	route.script.push({
		tool: "agent_inspect",
		args: { view: "history", cursor: page.nextCursor, limit: 1 },
	});
	await say(root, "INSPECT-PAGE-TWO");
	const inspects = calls.filter((call) => call.method === "inspect");
	assert.equal(inspects.length, 2, "both inspect calls reached the host");
	assert.deepEqual(inspects[1]?.params.cursor, { at: 7, tag: "more" }, "the object cursor is forwarded unchanged");
	const results = (await toolOutcomes(harness, root.id)).filter((outcome) => outcome.name === "agent_inspect");
	assert.equal(results.length, 2, "both inspect calls produced results");
	assert.ok(
		results.every((outcome) => !outcome.isError),
		"both inspect calls succeeded",
	);
});

it("renders the delegation guidance into the model-facing section", async () => {
	const { extension } = buildRegistry();
	const section = (extension.sections ?? []).find((candidate) => candidate.key === "agent-controls");
	assert.ok(section, "the contribution has the control section");
	const read = {
		snapshot: async () => undefined,
		snapshotAsOf: async () => undefined,
	} as unknown as Durable.PromptInput["read"];
	const input = {
		conversationId: Durable.ROOT_CONVERSATION_ID,
		agent: {
			thinkingLevel: "off" as const,
			extensions: [],
			tools: (extension.tools ?? []).filter((tool) => tool.deferred !== true),
			callable: (extension.tools ?? []).filter((tool) => tool.callers === undefined || tool.callers.includes("tools")),
			deferred: [],
			sections: [],
		},
		env: undefined,
		shown: {},
		read,
	};
	const text = await section.render(input, context);
	assert.ok(text, "the section renders when agent_spawn is offered");
	assert.match(text, /^- agent_spawn:$/mu);
	assert.match(text, /carry each operator decision with its source, scope, and restrictions/u);
	assert.match(text, /Never poll with sleeps/u);
	assert.match(text, /Every conversation has an external identity/u);
	assert.doesNotMatch(text, /agent_detach/u);
	const exposed = extension.tools ?? [];
	assert.deepEqual(
		exposed
			.filter((tool) => tool.deferred === true)
			.map((tool) => tool.name)
			.sort(),
		["agent_attach", "agent_command", "agent_configure", "agent_fork", "agent_place", "agent_reset", "agent_rewind"],
	);
	for (const name of ["agent_inspect", "agent_list", "agent_profile"])
		assert.ok(
			input.agent.tools.some((tool) => tool.name === name),
			`${name} is offered`,
		);
	assert.match(text, /^- agent_profile:$/mu, "a control with standing guidance has its block");
	assert.deepEqual(
		exposed
			.filter((tool) => tool.callers?.includes("model") && !tool.callers.includes("tools"))
			.map((tool) => tool.name)
			.sort(),
		["agent_compact"],
	);
	for (const name of [
		"agent_attach",
		"agent_place",
		"agent_fork",
		"agent_rewind",
		"agent_reset",
		"agent_configure",
		"agent_command",
	])
		assert.doesNotMatch(text ?? "", new RegExp(`^- ${name}:`, "mu"), `${name} contributes no guidance until offered`);
	const deferredOnly = await section.render(
		{ ...input, agent: { ...input.agent, tools: exposed.filter((tool) => tool.name === "agent_command") } },
		context,
	);
	assert.ok(deferredOnly, "an offered control renders the section");
	assert.doesNotMatch(
		deferredOnly,
		/^- agent_command:/mu,
		"a deferred control carries its guidance in its description",
	);
	assert.doesNotMatch(deferredOnly, /- agent_spawn:/u);
	const withoutSpawn = await section.render(
		{
			...input,
			agent: { ...input.agent, tools: (extension.tools ?? []).filter((tool) => tool.name === "agent_status") },
		},
		context,
	);
	assert.ok(withoutSpawn, "status-only guidance still renders");
	assert.match(withoutSpawn, /^- agent_status:$/mu);
	assert.match(withoutSpawn, /Never poll with sleeps/u);
	assert.doesNotMatch(withoutSpawn, /- agent_spawn:/u);
	const withoutControls = await section.render(
		{
			...input,
			agent: { ...input.agent, tools: (extension.tools ?? []).filter((tool) => !CONTROL_TOOLS.includes(tool.name)) },
		},
		context,
	);
	assert.equal(withoutControls, undefined, "no delegation section without any control");
});

it("returns the host configure outcome and refuses self configuration", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const calls: DispatchCalls = [];
	const { registry } = buildRegistry(createDispatch(holder, calls));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(async () => {
		await harness.close(context);
	});
	const child = await spawnChild(harness, root, route, "alpha", "ALPHA");
	const childSessionId = `${storageId}:${child.conversationId}`;
	holder.configureOutcome = "failed";
	route.script.push({ tool: "agent_configure", args: { sessionId: childSessionId, thinkingLevel: "high" } });
	await say(root, "CONFIGURE-FAILED");
	const failed = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_configure");
	assert.equal(failed?.isError, true, "a failed outcome is an error result");
	const details = failed?.details as { outcome?: string } | undefined;
	assert.equal(details?.outcome, "failed", "the outcome is structured");

	holder.configureOutcome = "applied";
	route.script.push({ tool: "agent_configure", args: { sessionId: storageId, thinkingLevel: "high" } });
	await say(root, "CONFIGURE-SELF");
	const selfOutcome = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_configure");
	assert.equal(selfOutcome?.isError, true, "self configuration is refused");
	assert.match(selfOutcome?.text ?? "", /calling conversation/u);
	assert.equal(calls.filter((call) => call.method === "configure").length, 1, "the self guard runs before dispatch");
});

it("arms native Reporter check-ins with the model default and releases them on settlement", async (t) => {
	const route = createRoute();
	let releaseAnswer: (message: AssistantMessage) => void = () => {};
	const answer = new Promise<AssistantMessage>((resolve) => {
		releaseAnswer = resolve;
	});
	const models = createTestModels((request, options, state, model) => {
		const last = request.messages.findLast((message) => message.role === "user");
		if (messageText(last).includes("CONTRACT: reply CHECKIN")) return answer;
		return typeof route.route === "function" ? route.route(request, options, state, model) : route.route;
	});
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, models);
	holder.harness = harness;
	const previous = process.env.PI_AGENT_CHECK_IN_MINUTES;
	process.env.PI_AGENT_CHECK_IN_MINUTES = "7";
	t.after(async () => {
		releaseAnswer(fauxAssistantMessage("ANSWER-CHECKIN"));
		await harness.close(context);
		if (previous === undefined) delete process.env.PI_AGENT_CHECK_IN_MINUTES;
		else process.env.PI_AGENT_CHECK_IN_MINUTES = previous;
	});
	route.script.push({ tool: "agent_spawn", args: { name: "native-check", prompt: "CONTRACT: reply CHECKIN" } });
	await say(root, "SPAWN");
	await waitForChildGeneration(harness, root.id);
	const task = (await harness.inspect(context)).tasks.find((row) => row.record.kind === "agent.check-in");
	assert.ok(task);
	const input = task.record.input as { intervalMs: number; ownerId: string; senderIdentity: string };
	assert.equal(input.intervalMs, 420000);
	assert.equal(input.ownerId, storageId);
	assert.notEqual(input.senderIdentity, input.ownerId);
	releaseAnswer(fauxAssistantMessage("ANSWER-CHECKIN"));
	await harness.waitForTask(task.record.id, context);
	await settle(harness, root.id);
	assert.equal(
		(await harness.inspect(context)).tasks.some((row) => row.record.kind === "agent.check-in"),
		false,
	);
});

it("leaves native check-ins absent when the host registry supplies no deadline task", async (t) => {
	const route = createRoute();
	const storage = new Durable.MemoryStorage();
	const { registry } = buildRegistry(undefined, false);
	const { harness, root } = await openHarness(storage, registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	await spawnChild(harness, root, route, "plain-host", "HOST");
	const tasks = await storage.scanTasks({ kind: "agent.check-in" }, 10, undefined, context);
	assert.equal(tasks.items.length, 0, "the native contribution never supplies or faults a host-owned deadline task");
});

it("namespaces foreign admissions by source storage even when task IDs coincide", async (t) => {
	const keys: string[] = [];
	const receiver = new Set<string>();
	for (const source of ["left-storage", "right-storage"]) {
		const route = createRoute();
		const { registry } = buildRegistry(
			async (method, params) => {
				assert.equal(method, "submit");
				const key = String(params.requestId);
				keys.push(key);
				const deduped = receiver.has(key);
				receiver.add(key);
				return { submissionId: receiver.size, deduped };
			},
			true,
			source,
		);
		const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
		t.after(() => harness.close(context));
		route.script.push({
			tool: "agent_send",
			args: { sessionId: "remote-storage", message: "Independent contribution", checkInMinutes: 0 },
		});
		await say(root, "SEND");
	}
	assert.equal(keys.length, 2);
	assert.equal(
		keys[0].split(":").at(-1),
		keys[1].split(":").at(-1),
		"the independent storages reused the same tool task number",
	);
	assert.notEqual(keys[0], keys[1]);
	assert.equal(receiver.size, 2);
});

for (const mode of [undefined, "steer", "followUp"])
	it(`honors immediate send disposition ${mode ?? "default followUp"}`, async (t) => {
		const route = createRoute();
		const calls: DispatchCalls = [];
		const { registry } = buildRegistry(async (method, params) => {
			calls.push({ method, params });
			return { submissionId: 1, deduped: false };
		});
		const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
		t.after(() => harness.close(context));
		route.script.push({
			tool: "agent_send",
			args: {
				sessionId: "remote-storage",
				message: "A time-sensitive correction",
				checkInMinutes: 0,
				...(mode === undefined ? {} : { mode }),
			},
		});
		await say(root, "SEND");
		assert.equal(calls[0].method, "submit");
		assert.equal(calls[0].params.whenBusy, mode ?? "followUp", "a send without a mode is new work");
		assert.match(String(calls[0].params.requestId), /^agent-deliver:test-storage:\d+$/u);
	});

it("dispatches collaboration with actual caller identity and a source-qualified replay key", async (t) => {
	const route = createRoute();
	const calls: DispatchCalls = [];
	const { registry } = buildRegistry(async (method, params) => {
		calls.push({ method, params });
		return { threadId: "thread", sequence: 1, deduped: false };
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({
		tool: "agent_collaborate",
		args: { action: "post", threadId: "thread", message: "A supported finding", notify: [] },
	});
	await say(root, "COLLABORATE");
	assert.equal(calls[0].method, "collaboration-mutate");
	assert.equal(calls[0].params.senderIdentity, storageId);
	assert.equal(calls[0].params.origin, "model");
	assert.match(String(calls[0].params.requestId), /^collaboration:test-storage:\d+$/u);
});

it("keeps the fake model helpers honest", () => {
	assert.equal(messageText(fauxAssistantMessage("text")), "text");
	assert.equal(messageText(fauxAssistantMessage([fauxText("one"), fauxToolCall("t", {})])), "one");
});

/** Retained continuity facts of one conversation as [phase, target, request, submission or timer]. */
async function continuityFacts(
	harness: Durable.Harness,
	conversationId: Durable.ConversationId,
): Promise<Array<[string, string, string, number | undefined]>> {
	const state = await harness.snapshot(ContinuityDoc, conversationId, context);
	return (state?.events ?? []).map((event) => [
		event.phase,
		event.sessionId,
		event.requestId,
		event.submissionId ?? event.timerId,
	]);
}

it("records a local request before its admission and then the admission with its exact submission", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(() => harness.close(context));
	const child = await spawnChild(harness, root, route, "worker", "FIRST");
	const target = `${storageId}:${child.conversationId}`;
	const spawned = await continuityFacts(harness, root.id);
	assert.deepEqual(
		spawned.map(([phase, sessionId]) => [phase, sessionId]),
		[
			["requested", target],
			["admitted", target],
		],
	);
	const requestId = spawned[0][2];
	assert.match(requestId, /^agent-deliver:\d+$/u);
	assert.equal(spawned[1][2], requestId);
	const submission = await harness.commit((tx) => tx.submissionByRequest(child.conversationId, requestId), context);
	assert.equal(spawned[1][3], submission?.id, "the admitted fact names the target's submission of that request");
	assert.equal(
		(await harness.snapshot(ContinuityDoc, root.id, context))?.events.every((event) => event.replyTo === storageId),
		true,
	);

	route.script.push({
		tool: "agent_send",
		args: { sessionId: target, message: "CONTRACT: reply SECOND", checkInMinutes: 0 },
	});
	await say(root, "SEND");
	await settle(harness, root.id);
	const sent = (await continuityFacts(harness, root.id)).slice(2);
	assert.deepEqual(
		sent.map(([phase, sessionId]) => [phase, sessionId]),
		[
			["requested", target],
			["admitted", target],
		],
	);
	assert.notEqual(sent[0][2], requestId);
	assert.deepEqual(
		await continuityFacts(harness, child.conversationId),
		[],
		"the producer keeps no outgoing fact for work it received",
	);
});

it("records a foreign request before the dispatch and closes or keeps it by what the receipt proves", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const before: Array<Array<[string, string, string, number | undefined]>> = [];
	const { registry } = buildRegistry(async (method, params) => {
		if (method !== "submit") return createDispatch(holder, [])(method, params);
		assert.ok(holder.harness);
		before.push(await continuityFacts(holder.harness, Durable.ROOT_CONVERSATION_ID));
		const requestId = String(params.requestId);
		if (params.sessionId === "remote-storage")
			return { submissionId: 41, deduped: false, result: { sessionId: "remote-storage", submissionId: 41, requestId } };
		if (params.sessionId === "primary-session") return { admitted: true, sourceId: "report:primary" };
		throw new Error("target unavailable");
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(() => harness.close(context));
	for (const sessionId of ["remote-storage", "primary-session", "broken-storage"]) {
		route.script.push({ tool: "agent_send", args: { sessionId, message: "A bounded task", checkInMinutes: 0 } });
		await say(root, `SEND ${sessionId}`);
	}
	const facts = await continuityFacts(harness, root.id);
	const requestOf = (sessionId: string): string =>
		facts.find(([phase, target]) => phase === "requested" && target === sessionId)?.[2] ?? "";
	assert.deepEqual(
		before.map((seen) => seen.map(([phase]) => phase)),
		[
			["requested"],
			["requested", "admitted", "requested"],
			["requested", "admitted", "requested", "refused", "requested"],
		],
		"each request is retained before its dispatch",
	);
	assert.deepEqual(facts, [
		["requested", "remote-storage", requestOf("remote-storage"), undefined],
		["admitted", "remote-storage", requestOf("remote-storage"), 41],
		["requested", "primary-session", requestOf("primary-session"), undefined],
		["refused", "primary-session", requestOf("primary-session"), undefined],
		["requested", "broken-storage", requestOf("broken-storage"), undefined],
	]);
	for (const sessionId of ["remote-storage", "primary-session", "broken-storage"])
		assert.match(requestOf(sessionId), /^agent-deliver:test-storage:\d+$/u);
	const outcomes = await toolOutcomes(harness, root.id);
	const failed = outcomes.filter((outcome) => outcome.isError);
	assert.equal(failed.length, 1);
	assert.match(failed[0].text, /target unavailable/u, "a failed dispatch keeps its request listed as unconfirmed");
});

it("records the prompt of an agent created in another storage once its identity exists", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(() => harness.close(context));
	route.script.push({
		tool: "agent_spawn",
		args: { name: "foreign", cwd: "/elsewhere", prompt: "CONTRACT: reply FOREIGN", checkInMinutes: 0 },
	});
	await say(root, "SPAWN");
	const facts = await continuityFacts(harness, root.id);
	assert.equal(facts.length, 1);
	assert.deepEqual([facts[0][0], facts[0][1], facts[0][3]], ["admitted", "other-storage", 23]);
	assert.match(facts[0][2], /^spawn:test-storage:\d+$/u);
});

it("lists a scheduled input with its timer and closes it only on a cancellation before firing", async (t) => {
	const route = createRoute();
	const holder: DispatchHolder = {};
	let timerId = 8;
	const { registry } = buildRegistry(async (method, params) => {
		if (method === "timer-schedule")
			return {
				timerId: ++timerId,
				conversationId: 1,
				identity: "remote-storage",
				deadline: params.deliverAt,
				mode: params.mode,
				origin: "model",
				scheduleId: params.scheduleId,
				deduped: false,
				disposition: "scheduled",
				status: "sleeping",
			};
		// Timer IDs are local to a storage: the other storage has its own timer 10, and one receipt names no identity.
		if (method === "timer-cancel")
			return {
				timerId: params.timerId,
				outcome: "marked",
				status: params.timerId === 11 ? "fired" : "cancelled",
				...(params.sessionId === "unnamed-storage"
					? {}
					: { identity: params.sessionId === "@handle" ? "remote-storage" : params.sessionId }),
			};
		return createDispatch(holder, [])(method, params);
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	holder.harness = harness;
	t.after(() => harness.close(context));
	const deliverAt = new Date(Date.now() + 3_600_000).toISOString();
	const calls: Array<{ tool: string; args: Durable.JsonObject }> = [
		{ tool: "agent_send", args: { sessionId: "@handle", message: "Later task", deliverAt } },
		{ tool: "agent_send", args: { sessionId: "@handle", message: "Second later task", deliverAt } },
		{ tool: "agent_send", args: { sessionId: "@handle", message: "Third later task", deliverAt } },
		{ tool: "agent_abort", args: { sessionId: "other-storage", timerId: 10 } },
		{ tool: "agent_abort", args: { sessionId: "unnamed-storage", timerId: 10 } },
		{ tool: "agent_abort", args: { sessionId: "@handle", timerId: 11 } },
		{ tool: "agent_abort", args: { sessionId: "@handle", timerId: 9 } },
	];
	for (const call of calls) {
		route.script.push(call);
		await say(root, `TIMER ${call.tool}`);
	}
	const facts = await continuityFacts(harness, root.id);
	assert.deepEqual(
		facts.map(([phase, sessionId, , id]) => [phase, sessionId, id]),
		[
			["requested", "remote-storage", 9],
			["requested", "remote-storage", 10],
			["requested", "remote-storage", 11],
			["refused", "remote-storage", undefined],
		],
		"a cancelled timer of another storage, a receipt without an identity and a fired timer close nothing",
	);
	assert.match(facts[0][2], /^timer:test-storage:\d+:delivery$/u);
	assert.equal(
		facts[3][2],
		facts[0][2],
		"the handle's cancellation closes the request listed under the identity that the host resolved",
	);
	assert.equal(
		(await toolOutcomes(harness, root.id)).filter((outcome) => outcome.name === "agent_abort" && !outcome.isError)
			.length,
		4,
		"every cancellation itself succeeded",
	);
});

it("starts a self-compaction's summarizer instructions with the continuity seed", async (t) => {
	const route = createRoute();
	route.batch.push([{ tool: "agent_compact", args: { instructions: "Keep the parser notes." } }]);
	const holder: DispatchHolder = {};
	const { registry } = buildRegistry(createDispatch(holder, []));
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route), {
		compaction: { keepRecentTokens: 1 },
	});
	holder.harness = harness;
	t.after(() => harness.close(context));
	await say(root, "SELFTEST");
	const summarizer = route.requests
		.map((messages) => messages.map((message) => messageText(message)).join("\n"))
		.find((text) => text.includes("conversation to summarize"));
	assert.ok(summarizer, "the compaction asked the model for a summary");
	assert.ok(summarizer.includes(`${NATIVE_COMPACTION_SEED}\n\nKeep the parser notes.`), summarizer.slice(-600));
	const description =
		registry
			.snapshot()
			.tools()
			.find(({ tool }) => tool.name === "agent_compact")?.tool.description ?? "";
	assert.ok(description.includes(NATIVE_COMPACTION_SEED));
});

it("retains semantic input refusals as tool results and continues the run", async (t) => {
	const route = createRoute();
	const calls: string[] = [];
	const { registry } = buildRegistry(async (method) => {
		calls.push(method);
		return {};
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	for (const [tool, args, reason] of [
		["agent_intent", { action: "publish" }, /Publish intent requires/u],
		["agent_fork", { sessionId: storageId, entryId: "not-an-entry" }, /entry id/iu],
		["agent_rewind", { sessionId: storageId, entryId: "not-an-entry", correction: "Correct this" }, /entry id/iu],
		["agent_send", { sessionId: `${storageId}:invalid`, message: "Hello" }, /conversation id/iu],
		["agent_configure", { sessionId: `${storageId}:invalid`, thinkingLevel: "low" }, /conversation id/iu],
	] as const) {
		route.script.push({ tool, args });
		await say(root, `Call ${tool}`);
		const result = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === tool);
		assert.equal(result?.isError, true, `${tool}: ${result?.text}`);
		assert.match(result.text, reason);
		assert.doesNotMatch(result.text, /<harness>/u, `${tool} faulted instead of returning a refusal`);
	}
	assert.deepEqual(calls, []);
	assert.ok((await assistantTexts(harness, root.id)).includes("DONE"));
});

it("asks an ordinary session without an admission fact and returns refusals and invalid handles as results", async (t) => {
	const route = createRoute();
	const calls: DispatchCalls = [];
	let fail = false;
	const { registry } = buildRegistry(async (method, params) => {
		calls.push({ method, params });
		if (fail) throw new Error("primary channel is unreachable");
		return { sessionId: "remote-storage", admitted: true, sourceId: String(params.requestId) };
	});
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({
		tool: "agent_send",
		args: { sessionId: "remote-storage", message: "Are retries idempotent?", expectReply: true },
	});
	await say(root, "ASK");
	fail = true;
	route.script.push({
		tool: "agent_send",
		args: { sessionId: "remote-storage", message: "Which region?", expectReply: true },
	});
	await say(root, "ASK AGAIN");
	route.script.push({
		tool: "agent_send",
		args: { sessionId: "@Not A Handle!", message: "Hello?", expectReply: true },
	});
	await say(root, "ASK A HANDLE");
	route.script.push({
		tool: "agent_send",
		args: { sessionId: "remote-storage", message: "Later?", expectReply: true, passive: true },
	});
	await say(root, "ASK PASSIVE");
	const sends = (await toolOutcomes(harness, root.id)).filter((outcome) => outcome.name === "agent_send").reverse();
	assert.equal(sends.length, 4);
	assert.equal(sends[0].isError, false, sends[0].text);
	assert.equal(calls[0].params.expectReply, true);
	assert.match(String(calls[0].params.requestId), /^question:test-storage:\d+$/u);
	assert.equal(sends[1].isError, true);
	assert.match(sends[1].text, /primary channel is unreachable/u);
	assert.equal(sends[2].isError, true, "an invalid handle is a refusal result, not a thrown call");
	assert.match(sends[2].text, /Handle resolution requires the host catalog namespace/u);
	assert.equal(sends[3].isError, true);
	assert.match(sends[3].text, /omit mode report, deliverAt, replyTo, passive and checkInMinutes/u);
	assert.equal(calls.length, 2, "refusals dispatch nothing");
	assert.deepEqual(
		await continuityFacts(harness, root.id),
		[],
		"a question is tracked by its question document, so neither a delivered nor a failed one leaves an admission fact",
	);
});

it("creates idle native children for blank spawn and fork prompts", { timeout: 20000 }, async (t) => {
	const route = createRoute();
	const { registry } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push({ tool: "agent_spawn", args: { name: "blank", prompt: " " } });
	await say(root, "SPAWN BLANK");
	await settle(harness, root.id);
	route.script.push({ tool: "agent_fork", args: { sessionId: storageId, name: "blank-fork", prompt: "" } });
	await say(root, "FORK BLANK");
	await settle(harness, root.id);
	const state = await harness.snapshot(TestChildren, root.id, context);
	const spawned = state?.children.find((child) => child.name === "blank");
	const forked = state?.children.find((child) => child.name === "blank-fork");
	assert.ok(spawned?.conversationId !== undefined && forked?.conversationId !== undefined);
	assert.deepEqual(await userTexts(harness, spawned.conversationId), [], "the spawned child starts idle");
	const forkTexts = await userTexts(harness, forked.conversationId);
	assert.ok(!forkTexts.some((text) => text.trim() === ""), "the fork receives no blank input");
	assert.deepEqual(Object.keys(state?.reporters ?? {}).length, 0, "no reporter delivers a blank prompt");
});

it("refuses native sends, steers and reports addressed to the calling conversation", { timeout: 20000 }, async (t) => {
	const route = createRoute();
	const { registry } = buildRegistry();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.batch.push([
		{ tool: "agent_send", args: { sessionId: storageId, message: "CONTRACT: reply SELF" } },
		{ tool: "agent_steer", args: { sessionId: storageId, message: "CORRECTION SELF" } },
		{ tool: "agent_send", args: { sessionId: `${storageId}:${root.id}`, message: "Progress", mode: "report" } },
	]);
	await say(root, "SELF");
	await settle(harness, root.id);
	const outcomes = (await toolOutcomes(harness, root.id)).filter((outcome) => outcome.name !== "agent_work");
	assert.equal(outcomes.length, 3);
	for (const outcome of outcomes) {
		assert.equal(outcome.isError, true, outcome.text);
		assert.match(outcome.text, /A session cannot send to itself/u);
	}
	assert.deepEqual(await userTexts(harness, root.id), ["SELF"], "no input reaches the calling conversation");
});

it("keeps the request identity of a blank-prompt spawn over the arguments as given", { timeout: 20000 }, async (t) => {
	const { createHash } = await import("node:crypto");
	const seen: Array<{ method: string; params: Readonly<Record<string, unknown>> }> = [];
	const extension = createAgentContribution({
		configureSettings: () => {},
		source: "/abs/extensions/agent/index.ts",
		dispatch: async (method, params) => {
			seen.push({ method, params });
			return { sessionId: "foreign-storage" };
		},
	}).create(
		fixtureHost(() => registry, {
			onClose() {},
			durable: Durable,
			storageId,
			cwd: testCwd,
			agentDir: testAgentDir,
			services: testServices,
		}),
	);
	// A receipt document holds the digest of the spawn arguments that the call received, and its retained outcome.
	const Receipt = Durable.defineDocFamily<{ digest?: string; outcome?: string }, null>({
		kind: "agent.foreign-spawn-receipt",
		family: true,
		version: 1,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		checkpointWhen: () => false,
		initial: () => ({}),
	});
	const registry = Durable.createRegistry();
	registry.install({
		...extension,
		tools: extension.tools?.map((tool) =>
			tool.name !== "agent_spawn"
				? tool
				: {
						...tool,
						execute: async (args, api, ctx) => {
							const given = args as Record<string, unknown>;
							if (given.name === "retained") {
								const digest = createHash("sha256")
									.update(
										JSON.stringify([
											storageId,
											given.handle,
											given.cwd,
											given.name,
											given.role,
											given.prompt,
											given.preset,
											given.model,
											given.thinkingLevel,
											given.checkInMinutes,
										]),
									)
									.digest("hex");
								const child = { name: "retained", foreignSessionId: "retained-storage", createdBy: api.taskId };
								await api.commit(async (tx) => {
									const receipt = await tx.doc(Receipt, api.conversationId, String(api.taskId), null);
									receipt.digest = digest;
									receipt.outcome = JSON.stringify({
										outcome: { kind: "foreign", child, sessionId: "retained-storage", deduped: false },
										cwd: given.cwd,
									});
								}, ctx);
							}
							return tool.execute(args, api, ctx);
						},
					},
		),
	});
	const route = createRoute();
	const { harness, root } = await openHarness(new Durable.MemoryStorage(), registry, createTestModels(route.route));
	t.after(() => harness.close(context));
	route.script.push(
		{ tool: "agent_spawn", args: { cwd: testAgentDir, name: "retained", prompt: "" } },
		{ tool: "agent_spawn", args: { cwd: testAgentDir, name: "fresh", prompt: "  " } },
		{ tool: "agent_spawn", args: { handle: "blank-handle", prompt: "" } },
		{ tool: "agent_place", args: { area: testAgentDir, prompt: "  " } },
	);
	for (let index = 0; index < 4; index++) await say(root, "Spawn with a blank prompt");
	const place = (await toolOutcomes(harness, root.id)).find((outcome) => outcome.name === "agent_place");
	assert.equal(place?.isError, false, place?.text);
	const spawns = (await toolOutcomes(harness, root.id)).filter((outcome) => outcome.name === "agent_spawn").reverse();
	assert.equal(spawns.length, 3);
	for (const outcome of spawns) assert.equal(outcome.isError, false, outcome.text);
	assert.match(spawns[0].text, /retained-storage/u, "the retained outcome answers the replay");
	assert.doesNotMatch(spawns[1].text, /prompt was admitted/u);
	assert.deepEqual(
		seen.map((entry) => [entry.method, entry.params.prompt]),
		[
			["spawn", "  "],
			["resolve-agent", ""],
			["place", "  "],
		],
		"the host receives the prompt as given; its creation key covers the same input as before",
	);
});
