/**
 * pillars/durable: the native Pi Durable form of the pillars extension.
 *
 * The ordinary entrypoint emits one contribution; an agent session host
 * installs it beside the host's built-in extensions. Both entrypoints share
 * the slice's corpus access, draft assessment, access-evidence store, and
 * readback functions. Attribution runs as native ToolTask hooks; each tool
 * round flushes the collected evidence through a GenerationTask `afterTools`
 * hook, the host signal releases the store on shutdown, and the close
 * registration makes the host await the final flush. The contribution also
 * supplies the `pillars` command for the judgment actions.
 */

import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { AgentSessionServices } from "@earendil-works/pi-coding-agent";
import { VERSION } from "@earendil-works/pi-coding-agent";
import type * as Durable from "@earendil-works/pi-durable";
import { int, obj, opt, type Schema, str } from "@earendil-works/pi-schema";
import {
	ACCESS_DESCRIPTION,
	type AccessPage,
	access,
	CONSULT_GUIDANCE,
	GOVERNANCE_GUIDANCE,
	parseAccess,
} from "./access.ts";
import type { Stage } from "./capacity.ts";
import { createCatalogLookup, type Resource, readBody, resourceById, resourceByPath } from "./catalog.ts";
import { Collector, utcDay } from "./collector.ts";
import { JUDGMENT_REQUEST_MESSAGE, judgmentPrompt, parseJudgmentRequest } from "./commands.ts";
import {
	commandReadingTurn,
	DRAFT_GUIDANCE,
	DraftInputError,
	DraftSchema,
	draftAssessment,
	freshReading,
	isReadingResult,
	type Reading,
	readingAccounting,
	type ReadingResult,
	type ReadingRoute,
	type ReadingTurn,
	type RequestEvidence,
	requestEvidence,
	splitDraft,
} from "./draft.ts";
import { InputError } from "./input.ts";
import { browserEntries } from "./inventory.ts";
import {
	fullInventoryFromContent,
	inventoryAlreadyInDurableEntries,
	isDefaultInventoryRequest,
	MAX_INSPECTED_DURABLE_ENTRIES,
	repeatInventoryDetails,
	repeatInventoryReceipt,
} from "./inventory-repeat.ts";
import { accessEvidence, type DeliveryExtent, extract, type ResultEvidence, readEvidence } from "./observation.ts";
import { type PillarsPanelAnswer, readPanelRequest } from "./panel-protocol.ts";
import { usageResultText } from "./presentation.ts";
import { createReader, errorResponse, parseRequest, TOOL_DESCRIPTION } from "./readback.ts";
import { publishSettings, readSettings, type SettingsBus } from "./settings.ts";
import { PillarsStore } from "./store.ts";

const USAGE_CAPTURES_PER_HOST = 4;

const StringEnum = <const T extends readonly string[]>(values: T): Schema<T[number]> => ({
	type: "string",
	enum: [...values],
});

interface DurableContribution {
	readonly name: string;
	readonly source: string;
	/** Presentation-only module the standalone Agent terminal imports locally; see docs/conventions/tool-display.md. */
	readonly display?: { readonly version: 1; readonly entry: string; readonly export: string };
	/** The read-only reader module for the attached terminal and the command that serves it; see docs/conventions/operator-panels.md. */
	readonly panel?: {
		readonly version: 1;
		readonly entry: string;
		readonly export: "operatorPanel";
		readonly command: string;
	};
	create(host: DurableContributionHost): Durable.Extension | Promise<Durable.Extension>;
	readonly commands?: readonly DurableCommand[];
}

export interface DurableContributionHost {
	readonly durable: typeof Durable;
	readonly services: AgentSessionServices;
	readonly cwd: string;
	readonly agentDir: string;
	readonly storageId: string;
	readonly harness: Durable.Harness;
	readonly signal: AbortSignal;
	onClose(dispose: () => void | Promise<void>): void;
	readonly inventory: DurableInventory;
}

interface DurableInventory {
	readonly contributions: readonly {
		readonly name: string;
		readonly source: string;
		readonly commands: readonly { readonly name: string; readonly description: string }[];
	}[];
	readonly ordinaryOnly: readonly string[];
}

interface DurableCommand {
	readonly name: string;
	readonly description: string;
	run(call: DurableCommandCall): Promise<string | { text: string; data?: JsonValue }>;
}

export interface DurableCommandCall {
	readonly args: string;
	/** Structured input of the reader route; absent for the judgment verbs. */
	readonly data?: JsonValue;
	readonly conversation: Durable.Conversation;
	readonly harness: Durable.Harness;
	readonly context: Context;
	readonly host: DurableContributionHost;
	readonly invocationId: string;
}

/** Host settlements do not establish a completed corpus read or an admitted draft. */
const HOST_RESULT_CODES = new Set([
	"tool_unavailable",
	"invalid_arguments",
	"blocked",
	"interrupted",
	"restart_limit",
	"aborted",
	"abandoned",
]);

/** Pi Durable details are JSON values; the corpus page and usage response are plain JSON objects. */
const asDetails = (value: unknown): JsonValue => value as JsonValue;

function retainedDetails(details: JsonValue | undefined): Record<string, JsonValue> {
	return typeof details === "object" && details !== null && !Array.isArray(details)
		? (details as Record<string, JsonValue>)
		: {};
}

function isRepeatCandidate(call: Durable.ToolHookCall, result: Durable.ToolExecutionResult): boolean {
	return (
		call.name === "pillars" &&
		call.parent === undefined &&
		result.isError !== true &&
		isDefaultInventoryRequest(call.arguments)
	);
}

function repeatInventoryResult(
	page: AccessPage,
	details: JsonValue | undefined,
): Pick<Durable.ToolExecutionResult, "output" | "details"> {
	const retained = retainedDetails(details);
	return {
		output: [{ type: "text", text: repeatInventoryReceipt(page) }],
		details: asDetails({
			...repeatInventoryDetails(page),
			...(retained.reading === undefined ? {} : { reading: retained.reading }),
		}),
	};
}

function parsedInput(args: unknown): ReturnType<typeof splitDraft> {
	try {
		return splitDraft(args);
	} catch (error) {
		if (!(error instanceof DraftInputError)) throw error;
		throw new Error(JSON.stringify({ schema: "pillars-source-error", code: "invalid_input", message: error.message }));
	}
}

/**
 * The assessment rides the result as a diagnostic, so the source content stays pure JSON. Only a
 * model-issued call's diagnostic reaches the model, and its draft stands in the transcript, so the
 * task names the call instead of repeating the draft.
 */
function assessmentDiagnostics(
	draft: string,
	reading: Reading,
	signal: AbortSignal | undefined,
): Durable.ToolDiagnostic[] {
	if (signal?.aborted === true) return [];
	return [{ severity: "info", message: draftAssessment(draft, reading, "model") }];
}

/** The memo that keeps one reading per call, so a replay after process loss does not request another. */
const READING_MEMO = "pillars.reading";
const NO_READING: Reading = { status: "unavailable", reason: "the call recorded no reading" };

const PILLARS_COMMAND_DESCRIPTION =
	"Ask the conversation to check Pillars alignment, derive candidates, or review guidance. Accepts an optional hint.";

/** The native host binds the source selection once; tool and panel lookups share it. */
const catalogs = new WeakMap<DurableContributionHost, ReturnType<typeof createCatalogLookup>>();
/** The reader's requests: an inventory listing and bounded source pages with exact digests. No judgment action starts here. */
async function readerAnswer(call: DurableCommandCall): Promise<{ text: string; data: JsonValue }> {
	const request = readPanelRequest(call.data);
	const signal = call.context.abortSignal;
	const catalog = await catalogs.get(call.host)?.lookup(signal);
	if (!catalog) throw new Error("The Pillars catalogue is unavailable");
	const read = (input: Parameters<typeof access>[1], readSignal?: AbortSignal) => access(catalog, input, readSignal);
	let answer: PillarsPanelAnswer;
	if (request.op === "inventory") answer = { op: "inventory", entries: await browserEntries(catalog, read, signal) };
	else
		answer = {
			op: "read",
			page: await read(
				{ resource: request.resource, offset: request.offset, referenceBodyDigest: request.referenceBodyDigest },
				signal,
			),
		};
	const text =
		answer.op === "inventory"
			? `${answer.entries.length} Pillars sources`
			: answer.page.schema === "pillars-source"
				? `${answer.page.resource} bytes ${answer.page.offset}-${answer.page.endOffset} of ${answer.page.bodyBytes}`
				: `source read refused: ${answer.page.code}`;
	return { text, data: JSON.parse(JSON.stringify(answer)) as JsonValue };
}

function nativeReadingTurns(entry: Durable.EntryRecord, messages: readonly Message[]): ReadingTurn[] {
	if (entry.kind === "pillars-draft" || entry.kind === "pi.compaction") return [];
	return messages.flatMap((message): ReadingTurn[] => {
		if (message.role === "assistant" && entry.kind === "pi.assistant" && message.stopReason === "stop")
			return [{ kind: "reply", content: message.content }];
		if (message.role !== "user") return [];
		if (entry.kind === "pi.user") return [{ kind: "input", content: message.content }];
		if (entry.kind === JUDGMENT_REQUEST_MESSAGE) {
			const original = entry.model?.[0];
			const command = commandReadingTurn(entry.data, original?.role === "user" && original.content === message.content);
			if (command !== undefined) return [command];
		}
		return [{ kind: "unclassified", content: message.content }];
	});
}

const pillarsCommand: DurableCommand = {
	name: "pillars",
	description: PILLARS_COMMAND_DESCRIPTION,
	async run(call) {
		if (call.data !== undefined) return readerAnswer(call);
		const request = parseJudgmentRequest(call.args);
		if (!request) return "The pillars command accepts check, derive, or review with an optional hint.";
		const submission = await call.conversation.submit(
			{
				type: "input",
				content: judgmentPrompt(request),
				requestId: `pillars:${call.invocationId}`,
				whenBusy: "steer",
				entry: { kind: JUDGMENT_REQUEST_MESSAGE, data: request },
			},
			call.context,
		);
		return `Submitted the Pillars ${request.action} request as submission ${String(submission.id)}.`;
	},
};

/**
 * Build one contribution for this slice. `source` is the absolute path of the
 * entrypoint that emits it; the agent session host matches it to Pi's loaded
 * extension paths.
 */
export function pillarsDurableContribution(
	source: string,
	publisher: { bus: SettingsBus; stopFactory: () => void },
): DurableContribution {
	return {
		name: "pillars",
		source,
		display: { version: 1, entry: "./display.ts", export: "toolDisplay" },
		panel: { version: 1, entry: "./operator-panel.ts", export: "operatorPanel", command: "pillars" },
		commands: [pillarsCommand],
		async create(host) {
			const { GenerationTask, ProviderDoc, ToolTask, defineExtension, defineTool, hook, section } = host.durable;
			publisher.stopFactory();
			const stopSettings = publishSettings(publisher.bus, { agentDir: host.agentDir });
			host.onClose(stopSettings);
			const snapshot = readSettings({ agentDir: host.agentDir });
			const store = new PillarsStore(snapshot.values.dir);
			const invalidCollect = snapshot.records.find((record) => record.key === "collect")?.status === "invalid";
			const enabled = snapshot.values.collect && !invalidCollect;
			for (const issue of snapshot.diagnostics) process.stderr.write(`${issue.field}: ${issue.message}\n`);
			if (invalidCollect)
				process.stderr.write(
					"pillars.collect requires a boolean (environment: 0, 1, false, or true). The collector is disabled.\n",
				);
			const collector = enabled
				? new Collector(store, { diagnostic: (message) => process.stderr.write(`${message}\n`) })
				: undefined;
			const createUsageReader = () =>
				createReader((signal) => store.capture(utcDay(), signal), { enabled: () => enabled });
			const readers = new Map<Durable.ConversationId, ReturnType<typeof createUsageReader>>();
			function usageReader(id: Durable.ConversationId, continuation: boolean) {
				const existing = readers.get(id);
				if (!existing && continuation) return createUsageReader();
				const reader = existing ?? createUsageReader();
				readers.delete(id);
				readers.set(id, reader);
				if (readers.size > USAGE_CAPTURES_PER_HOST) {
					const oldest = readers.keys().next().value;
					if (oldest !== undefined) {
						readers.get(oldest)?.clear();
						readers.delete(oldest);
					}
				}
				return reader;
			}
			const catalogSource = createCatalogLookup(snapshot.values.corpus);
			catalogs.set(host, catalogSource);
			host.onClose(() => void catalogs.delete(host));
			if (!(await catalogSource.lookup(host.signal)))
				process.stderr.write("The loaded Pillars source is unavailable. Access attribution remains unavailable.\n");
			let closing = false;
			let flushChain: Promise<void> = Promise.resolve();
			let releaseWork: Promise<void> | undefined;
			function release(): Promise<void> {
				if (releaseWork !== undefined) return releaseWork;
				closing = true;
				stopSettings();
				for (const reader of readers.values()) reader.clear();
				readers.clear();
				releaseWork = collector?.shutdown() ?? Promise.resolve();
				return releaseWork;
			}
			host.signal.addEventListener("abort", () => void release(), { once: true });
			host.onClose(() => release());

			/** One delivered page is recorded for its result-stage observation; a replay keeps the first extent. */
			async function recordDelivery(page: AccessPage, api: Durable.ToolExecutionApi, context: Context): Promise<void> {
				if (collector === undefined || closing) return;
				await api.memo(
					"pillars.delivery",
					{
						resource: page.resource,
						offset: page.offset,
						endOffset: page.endOffset,
						bodyBytes: page.bodyBytes,
						referenceBodyDigest: page.referenceBodyDigest,
					},
					context,
				);
			}

			async function conversationRequest(api: Durable.ToolExecutionApi, context: Context): Promise<RequestEvidence> {
				const conversation = await host.harness.conversation(api.conversationId, context);
				if (conversation === undefined) return {};
				const view = await conversation.context(context);
				return requestEvidence(
					view.entries.flatMap((entry, index) => nativeReadingTurns(entry, view.contributions[index] ?? [])),
				);
			}

			/**
			 * The conversation's recent, fork-aware committed entries. A nested call's result does not
			 * enter that history, so nested calls keep the full page. Missing or uncertain evidence
			 * keeps the full page too.
			 */
			async function inventoryAlreadyInContext(
				page: AccessPage,
				api: Durable.HookApi,
				context: Context,
			): Promise<boolean> {
				try {
					const recent = await api.entries({ order: "descending" }, MAX_INSPECTED_DURABLE_ENTRIES, undefined, context);
					return inventoryAlreadyInDurableEntries(recent.items, page);
				} catch (error) {
					if (context.abortSignal?.aborted) throw error;
					return false;
				}
			}

			async function conversationModel(api: Durable.ToolExecutionApi, context: Context): Promise<ReadingRoute> {
				const reference = (await api.agent(context)).model;
				if (reference === undefined) return { reason: "the conversation has no selected model" };
				const model = api.models.getModel(reference.provider, reference.modelId);
				if (model === undefined)
					return {
						model: { provider: reference.provider, id: reference.modelId },
						reason: "the conversation's model is not in the model catalog",
					};
				const sessionId = (await api.snapshot(ProviderDoc, api.conversationId, context))?.sessionId;
				if (!sessionId) return { model, reason: "the conversation has no provider session identity" };
				return {
					model,
					async complete(modelContext, options) {
						const message = await api.models.completeSimple(model, modelContext, { ...options, sessionId });
						const notDispatched =
							(message.stopReason === "error" || message.stopReason === "aborted") &&
							message.diagnostics?.some((item) => item.type === "harness.provider.not_dispatched");
						return { message, notDispatched };
					},
				};
			}

			/** The conversation's own model reads the request, the draft and the inventory without the conversation. */
			async function readDraft(
				draft: string,
				inventory: string,
				api: Durable.ToolExecutionApi,
				context: Context,
			): Promise<ReadingResult | undefined> {
				const prior = await api.memo(READING_MEMO, context);
				if (prior !== undefined) return isReadingResult(prior) ? prior : undefined;
				const reading = await freshReading(
					await conversationModel(api, context),
					{ request: await conversationRequest(api, context), draft, inventory },
					context.abortSignal,
				);
				if (context.abortSignal?.aborted) return reading;
				const stored = await api.memo(READING_MEMO, reading, context);
				return isReadingResult(stored) ? stored : undefined;
			}

			/** HookApi exposes no agent; the contract resolves it through the host Harness. */
			async function resolvedAgent(api: Durable.HookApi, context: Context): Promise<Durable.Agent | undefined> {
				const conversation = await host.harness.conversation(api.conversationId, context);
				return conversation?.agent(context);
			}

			/** Resolve one observed call's corpus resource, by name for pillars and by path for read. */
			async function resourceFor(call: ToolCall, cwd: string, signal?: AbortSignal): Promise<Resource | undefined> {
				if (call.name !== "pillars" && call.name !== "read") return undefined;
				const catalog = await catalogSource.lookup(signal);
				if (catalog === undefined) return undefined;
				if (call.name === "pillars") return resourceById(catalog, call.arguments.resource ?? "inventory");
				if (call.name === "read") return resourceByPath(catalog, call.arguments.path, cwd);
				return undefined;
			}

			/** A replay after process loss repeats no admitted observation: the memo gates admission first. */
			async function admitted(name: string, api: Durable.HookApi, context: Context): Promise<boolean> {
				if ((await api.memo(name, context)) !== undefined) return false;
				await api.memo(name, true, context);
				return true;
			}

			async function admit(
				resource: Resource,
				stage: Stage,
				agent: Durable.Agent | undefined,
				evidence: (reference: Buffer | undefined) => ResultEvidence | undefined,
				context: Context,
			): Promise<void> {
				let reference: Buffer | undefined;
				try {
					reference = await readBody(resource.path, context.abortSignal);
				} catch {
					collector?.incident("unresolvedAccessEvents");
				}
				const cell = extract({
					stage,
					day: utcDay(),
					resource,
					model: agent?.model === undefined ? undefined : `${agent.model.provider}/${agent.model.modelId}`,
					reasoning: agent?.thinkingLevel,
					piVersion: VERSION,
					reference,
					result: evidence(reference),
				});
				collector?.admit(cell);
			}

			let warnedObservation = false;
			async function observeSafely(context: Context, operation: () => Promise<void>): Promise<void> {
				try {
					await operation();
				} catch {
					if (context.abortSignal?.aborted || warnedObservation) return;
					warnedObservation = true;
					process.stderr.write("Pillars observation was unavailable. Unpersisted loss remains unknown.\n");
				}
			}

			/**
			 * A model-issued default inventory read keeps its source identity but not the body when the
			 * conversation's recent entries already hold the same complete inventory. A nested result
			 * never enters that history, so it keeps the full page its script reads. Explicit reads
			 * always return the requested page.
			 */
			async function suppressRepeatInventory(
				call: Durable.ToolHookCall,
				result: Durable.ToolExecutionResult,
				api: Durable.HookApi,
				context: Context,
			): Promise<Durable.ToolExecutionResult> {
				if (!isRepeatCandidate(call, result)) return result;
				const page = fullInventoryFromContent(result.output);
				if (page === undefined) return result;
				return (await inventoryAlreadyInContext(page, api, context))
					? { ...result, ...repeatInventoryResult(page, result.details) }
					: result;
			}

			async function observeRequest(call: ToolCall, api: Durable.HookApi, context: Context): Promise<void> {
				if (closing || collector === undefined) return;
				const agent = await resolvedAgent(api, context);
				const resource = await resourceFor(call, agent?.cwd ?? host.cwd, context.abortSignal);
				if (resource === undefined) return;
				if (!(await admitted("pillars.observed.request", api, context))) return;
				await admit(resource, "tool_request", agent, () => undefined, context);
			}

			async function observeResult(
				call: ToolCall,
				result: Durable.ToolExecutionResult,
				api: Durable.HookApi,
				context: Context,
			): Promise<void> {
				if (closing || collector === undefined) return;
				const agent = await resolvedAgent(api, context);
				const resource = await resourceFor(call, agent?.cwd ?? host.cwd, context.abortSignal);
				if (resource === undefined) return;
				if (!(await admitted("pillars.observed.result", api, context))) return;
				const delivered =
					call.name === "pillars" ? await api.memo<DeliveryExtent>("pillars.delivery", context) : undefined;
				await admit(
					resource,
					"tool_result",
					agent,
					(reference) =>
						call.name === "pillars"
							? accessEvidence(result.output, resource.resourceId, result.isError === true, delivered)
							: readEvidence(result.output, reference, result.isError === true),
					context,
				);
			}

			async function storedReading(
				api: Pick<Durable.HookApi, "memo">,
				context: Context,
			): Promise<ReadingResult | undefined> {
				const stored = await api.memo(READING_MEMO, context);
				return isReadingResult(stored) ? stored : undefined;
			}

			/** A host-written settlement can replace the tool's own result after its provider response was memoized. */
			async function retainReading(
				call: Durable.ToolHookCall,
				result: Durable.ToolExecutionResult,
				api: Durable.HookApi,
				context: Context,
			) {
				if (call.name !== "pillars" || result.usage !== undefined) return undefined;
				const reading = await storedReading(api, context);
				if (reading === undefined) return undefined;
				return { ...result, ...readingAccounting({ ...(result.details as Record<string, JsonValue>) }, reading) };
			}

			/**
			 * Nested diagnostics stay with the caller; admit the assessment into the conversation instead.
			 * The transcript holds no nested arguments, so this task carries the draft itself.
			 */
			async function assessNested(
				call: Durable.ToolHookCall,
				result: Durable.ToolExecutionResult,
				api: Durable.HookApi,
				context: Context,
			): Promise<void> {
				if (call.name !== "pillars" || call.parent === undefined || result.isError || context.abortSignal?.aborted)
					return;
				if ((result.details as { schema?: string } | undefined)?.schema !== "pillars-source") return;
				const { draft } = splitDraft(call.arguments);
				if (draft === undefined) return;
				const reading = await storedReading(api, context);
				const conversation = await host.harness.conversation(api.conversationId, context);
				if (conversation === undefined) return;
				await conversation.submit(
					{
						type: "write",
						requestId: `pillars:draft:${String(api.taskId)}`,
						entry: {
							kind: "pillars-draft",
							model: [
								{
									role: "user",
									content: draftAssessment(draft, reading?.reading ?? NO_READING, "nested"),
									timestamp: Date.now(),
								},
							],
						},
					},
					context,
				);
			}

			const parameters = obj(
				{
					resource: opt(
						str({
							maxLength: 64,
							description: "Inventory identifier, not a filename or path.",
						}),
					),
					offset: opt(
						int({
							minimum: 0,
							maximum: 1048576,
							description: "Continue with nextOffset and referenceBodyDigest from the same page.",
						}),
					),
					referenceBodyDigest: opt(str({ pattern: "^[a-f0-9]{64}$" })),
					draft: opt(DraftSchema),
				},
				{ open: false },
			);

			return defineExtension({
				name: "pillars",
				tools: [
					{
						...defineTool({
							name: "pillars",
							description: ACCESS_DESCRIPTION,
							parameters,
							replay: "safe",
							prepareArguments(input) {
								try {
									const { source, draft } = splitDraft(input);
									if (draft !== undefined) return { draft };
									// Live identifiers are checked at execution, after the asynchronous catalogue lookup.
									parseAccess(source, catalogSource.current, { checkMembership: !catalogSource.live });
									// Keep the caller's explicit fields: only an omitted source is a default inventory read.
									return source as Record<string, unknown>;
								} catch (error) {
									if (!(error instanceof InputError) && !(error instanceof DraftInputError)) throw error;
									throw new Error(
										JSON.stringify({ schema: "pillars-source-error", code: "invalid_input", message: error.message }),
									);
								}
							},
							async execute(args, api, context) {
								const input = parsedInput(args);
								const result = await access(
									await catalogSource.lookup(context.abortSignal),
									input.source,
									context.abortSignal,
								);
								if (result.schema === "pillars-source-error") {
									const prior = input.draft === undefined ? undefined : await storedReading(api, context);
									const accounting = readingAccounting(result, prior);
									return {
										output: [{ type: "text", text: JSON.stringify(result) }],
										isError: true,
										...accounting,
										details: asDetails(accounting.details),
									};
								}
								await recordDelivery(result, api, context);
								const reading =
									input.draft === undefined ? undefined : await readDraft(input.draft, result.text, api, context);
								const accounting = readingAccounting(result, reading);
								return {
									output: [{ type: "text", text: JSON.stringify(result) }],
									...accounting,
									details: asDetails(accounting.details),
									diagnostics:
										input.draft === undefined
											? []
											: assessmentDiagnostics(input.draft, reading?.reading ?? NO_READING, context.abortSignal),
								};
							},
						}),
					},
					{
						...defineTool({
							name: "pillars_usage",
							description: TOOL_DESCRIPTION,
							parameters: obj(
								{
									view: opt(StringEnum(["overview", "revisions"])),
									windowDays: opt(int({ minimum: 1, maximum: 30 })),
									cursor: opt(str({ minLength: 4, maxLength: 256, pattern: "^[-_A-Za-z0-9]+$" })),
								},
								{ open: false },
							),
							replay: "safe",
							prepareArguments(input) {
								try {
									return parseRequest(input);
								} catch (error) {
									if (!(error instanceof InputError)) throw error;
									throw new Error(usageResultText(errorResponse("invalid_input", error.message)));
								}
							},
							async execute(args, api, context) {
								const reader = usageReader(api.conversationId, args.cursor !== undefined);
								const result = await reader.read(args, context.abortSignal);
								return {
									output: [{ type: "text", text: usageResultText(result) }],
									details: asDetails(result),
									isError: result.kind === "error",
								};
							},
						}),
					},
				],
				sections: [section("pillars", () => [CONSULT_GUIDANCE, GOVERNANCE_GUIDANCE, DRAFT_GUIDANCE].join("\n"))],
				hooks: [
					hook(ToolTask, {
						beforeTool: async (call, api, context) => {
							await observeSafely(context, () => observeRequest(call, api, context));
							return undefined;
						},
						afterTool: async (call, result, api, context) => {
							if (
								result.diagnostics?.some(
									(diagnostic) => diagnostic.code !== undefined && HOST_RESULT_CODES.has(diagnostic.code),
								)
							)
								return retainReading(call, result, api, context);
							const delivered = await suppressRepeatInventory(call, result, api, context);
							await observeSafely(context, () => observeResult(call, delivered, api, context));
							await assessNested(call, delivered, api, context);
							return delivered === result ? undefined : delivered;
						},
					}),
					hook(GenerationTask, {
						afterTools: async (_assistant, _results, _api, context) => {
							if (collector === undefined || closing) return undefined;
							const flush = flushChain.then(() => collector.flush(true, context.abortSignal));
							flushChain = flush.catch(() => undefined);
							await observeSafely(context, () => flush);
							return undefined;
						},
					}),
				],
			});
		},
	};
}
