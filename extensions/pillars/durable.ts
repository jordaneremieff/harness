import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import { type AgentSessionServices, VERSION } from "@earendil-works/pi-coding-agent";
import type * as Durable from "@earendil-works/pi-durable";
import { int, obj, opt, type Schema, str } from "@earendil-works/pi-schema";
import { ACCESS_DESCRIPTION, type AccessPage, access, CONSULT_GUIDANCE, digest, parseAccess } from "./access.ts";
import { type Catalog, createCatalogLookup, readBody, type Resource, resourceById, resourceByPath } from "./catalog.ts";
import { JUDGMENT_REQUEST_MESSAGE, judgmentPrompt, parseJudgmentRequest } from "./commands.ts";
import {
	commandReadingTurn,
	DRAFT_GUIDANCE,
	DraftInputError,
	DraftSchema,
	draftAssessment,
	extractOperativeExcerpts,
	freshReading,
	isReadingResult,
	type OperativeExcerpt,
	type Reading,
	type ReadingResult,
	type ReadingRoute,
	type ReadingTurn,
	type RequestEvidence,
	readingAccounting,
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
import { publishSettings, readSettings, type SettingsBus } from "./settings.ts";
import {
	appendUsageEvent,
	formatUsageJson,
	parseUsageArgs,
	readUsageReport,
	USAGE_TOOL_DESCRIPTION,
	type UsageStage,
	utcDay,
} from "./usage.ts";
import { type PillarsViewAnswer, readViewRequest } from "./view-protocol.ts";

const StringEnum = <const T extends readonly string[]>(values: T): Schema<T[number]> => ({
	type: "string",
	enum: [...values],
});

interface DurableContribution {
	readonly name: string;
	readonly source: string;
	readonly view?: {
		readonly version: 1;
		readonly title: string;
		readonly entry: string;
		readonly export: "agentView";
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
	readonly inventory: {
		readonly contributions: readonly {
			readonly name: string;
			readonly source: string;
			readonly commands: readonly { readonly name: string; readonly description: string }[];
		}[];
		readonly ordinaryOnly: readonly string[];
	};
}

interface DurableCommand {
	readonly name: string;
	readonly description: string;
	run(call: DurableCommandCall): Promise<string | { text: string; data?: JsonValue }>;
}

export interface DurableCommandCall {
	readonly args: string;
	readonly data?: JsonValue;
	readonly conversation: Durable.Conversation;
	readonly harness: Durable.Harness;
	readonly context: Context;
	readonly host: DurableContributionHost;
	readonly invocationId: string;
}

const HOST_RESULT_CODES = new Set([
	"tool_unavailable",
	"invalid_arguments",
	"blocked",
	"interrupted",
	"restart_limit",
	"aborted",
	"abandoned",
]);

const READING_MEMO = "pillars.reading";
const NO_READING: Reading = { status: "unavailable", reason: "the call recorded no reading" };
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

function assessmentDiagnostics(
	draft: string,
	reading: Reading,
	excerpts: readonly OperativeExcerpt[],
	signal: AbortSignal | undefined,
): Durable.ToolDiagnostic[] {
	if (signal?.aborted === true) return [];
	return [{ severity: "info", message: draftAssessment(draft, reading, "model", excerpts) }];
}

const catalogs = new WeakMap<DurableContributionHost, ReturnType<typeof createCatalogLookup>>();

async function readerAnswer(call: DurableCommandCall): Promise<{ text: string; data: JsonValue }> {
	const request = readViewRequest(call.data);
	const signal = call.context.abortSignal;
	const catalog = await catalogs.get(call.host)?.lookup(signal);
	if (!catalog) throw new Error("The Pillars catalogue is unavailable");
	const read = (input: Parameters<typeof access>[1], readSignal?: AbortSignal) => access(catalog, input, readSignal);
	const answer: PillarsViewAnswer =
		request.op === "inventory"
			? { op: "inventory", entries: await browserEntries(catalog, read, signal) }
			: {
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
	description:
		"Ask the conversation to check Pillars alignment, derive candidates, or review guidance. Accepts an optional hint.",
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

function buildDurableUsageEvent(
	resource: Resource,
	stage: UsageStage,
	agent: Durable.Agent | undefined,
	bodyDigest: string | undefined,
	isError: boolean | undefined,
) {
	return {
		day: utcDay(),
		resource: resource.resourceId,
		resourceClass: resource.resourceClass,
		stage,
		outcome: (stage === "tool_request" ? "requested" : isError ? "error" : "complete") as
			| "requested"
			| "error"
			| "complete",
		...(agent?.model ? { model: `${agent.model.provider}/${agent.model.modelId}` } : {}),
		...(agent?.thinkingLevel ? { reasoning: agent.thinkingLevel } : {}),
		...(bodyDigest ? { digest: bodyDigest } : {}),
		piVersion: VERSION,
	};
}

export function pillarsDurableContribution(
	source: string,
	publisher: { bus: SettingsBus; stopFactory: () => void },
): DurableContribution {
	return {
		name: "pillars",
		source,
		view: { version: 1, title: "Pillars", entry: "./agent-view.ts", export: "agentView", command: "pillars" },
		commands: [pillarsCommand],
		async create(host) {
			const { ProviderDoc, ToolTask, defineExtension, defineTool, hook, section } = host.durable;
			publisher.stopFactory();
			const stopSettings = publishSettings(publisher.bus, { agentDir: host.agentDir });
			host.onClose(stopSettings);

			const snapshot = readSettings({ agentDir: host.agentDir });
			const usageDir = snapshot.values.dir;
			const invalidCollect = snapshot.records.find((record) => record.key === "collect")?.status === "invalid";
			const enabled = snapshot.values.collect && !invalidCollect;
			for (const issue of snapshot.diagnostics) process.stderr.write(`${issue.field}: ${issue.message}\n`);
			if (invalidCollect) process.stderr.write("pillars.collect requires a boolean; collection disabled.\n");

			const catalogSource = createCatalogLookup(snapshot.values.corpus);
			catalogs.set(host, catalogSource);
			host.onClose(() => void catalogs.delete(host));
			if (!(await catalogSource.lookup(host.signal))) {
				process.stderr.write("The loaded Pillars source is unavailable.\n");
			}

			async function conversationRequest(api: Durable.ToolExecutionApi, context: Context): Promise<RequestEvidence> {
				const conversation = await host.harness.conversation(api.conversationId, context);
				if (conversation === undefined) return {};
				const view = await conversation.context(context);
				return requestEvidence(
					view.entries.flatMap((entry, index) => nativeReadingTurns(entry, view.contributions[index] ?? [])),
				);
			}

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
				if (model === undefined) {
					return {
						model: { provider: reference.provider, id: reference.modelId },
						reason: "the conversation's model is not in the model catalog",
					};
				}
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

			async function storedReading(
				api: Pick<Durable.HookApi, "memo">,
				context: Context,
			): Promise<ReadingResult | undefined> {
				const stored = await api.memo(READING_MEMO, context);
				return isReadingResult(stored) ? stored : undefined;
			}

			async function resolvedAgent(api: Durable.HookApi, context: Context): Promise<Durable.Agent | undefined> {
				const conversation = await host.harness.conversation(api.conversationId, context);
				return conversation?.agent(context);
			}

			async function resourceFor(call: ToolCall, cwd: string, signal?: AbortSignal): Promise<Resource | undefined> {
				if (call.name !== "pillars" && call.name !== "read") return undefined;
				const catalog = await catalogSource.lookup(signal);
				if (!catalog) return undefined;
				return call.name === "pillars"
					? resourceById(catalog, call.arguments.resource ?? "inventory")
					: resourceByPath(catalog, call.arguments.path, cwd);
			}

			async function safeDigest(path: string, signal?: AbortSignal): Promise<string | undefined> {
				try {
					return digest(await readBody(path, signal));
				} catch {
					return undefined;
				}
			}

			async function claimUsageSlot(stage: UsageStage, api: Durable.HookApi, context: Context): Promise<boolean> {
				const memoKey = stage === "tool_request" ? "pillars.obs.req" : "pillars.obs.res";
				if ((await api.memo(memoKey, context)) !== undefined) return false;
				await api.memo(memoKey, true, context);
				return true;
			}

			async function recordUsage(
				call: ToolCall,
				stage: UsageStage,
				api: Durable.HookApi,
				context: Context,
				result?: Durable.ToolExecutionResult,
			): Promise<void> {
				if (!enabled || !(await claimUsageSlot(stage, api, context))) return;
				try {
					const agent = await resolvedAgent(api, context);
					const resource = await resourceFor(call, agent?.cwd ?? host.cwd, context.abortSignal);
					if (!resource) return;
					const bodyDigest = await safeDigest(resource.path, context.abortSignal);
					await appendUsageEvent(usageDir, buildDurableUsageEvent(resource, stage, agent, bodyDigest, result?.isError));
				} catch {
					/* Never fail tool hooks on telemetry append error. */
				}
			}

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
				const catalog: Catalog | undefined = await catalogSource.lookup(context.abortSignal);
				const excerpts = await extractOperativeExcerpts(reading?.reading ?? NO_READING, catalog, context.abortSignal);
				await conversation.submit(
					{
						type: "write",
						requestId: `pillars:draft:${String(api.taskId)}`,
						entry: {
							kind: "pillars-draft",
							model: [
								{
									role: "user",
									content: draftAssessment(draft, reading?.reading ?? NO_READING, "nested", excerpts),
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
					resource: opt(str({ maxLength: 64, description: "Inventory identifier, not a filename or path." })),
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

			async function runDraftCheck(
				draft: string | undefined,
				inventoryText: string,
				catalog: Catalog | undefined,
				api: Durable.ToolExecutionApi,
				context: Context,
			): Promise<{ reading: ReadingResult | undefined; diagnostics: Durable.ToolDiagnostic[] }> {
				if (draft === undefined) return { reading: undefined, diagnostics: [] };
				const reading = await readDraft(draft, inventoryText, api, context);
				const excerpts = context.abortSignal?.aborted
					? []
					: await extractOperativeExcerpts(reading?.reading ?? NO_READING, catalog, context.abortSignal);
				return {
					reading,
					diagnostics: assessmentDiagnostics(draft, reading?.reading ?? NO_READING, excerpts, context.abortSignal),
				};
			}

			async function executePillarsTool(args: unknown, api: Durable.ToolExecutionApi, context: Context) {
				const input = parsedInput(args);
				const catalog = await catalogSource.lookup(context.abortSignal);
				const result = await access(catalog, input.source, context.abortSignal);
				if (result.schema === "pillars-source-error") {
					const prior = input.draft === undefined ? undefined : await storedReading(api, context);
					const accounting = readingAccounting(result, prior);
					return {
						output: [{ type: "text" as const, text: JSON.stringify(result) }],
						isError: true,
						...accounting,
						details: asDetails(accounting.details),
					};
				}
				const { reading, diagnostics } = await runDraftCheck(input.draft, result.text, catalog, api, context);
				const accounting = readingAccounting(result, reading);
				return {
					output: [{ type: "text" as const, text: JSON.stringify(result) }],
					...accounting,
					details: asDetails(accounting.details),
					diagnostics,
				};
			}

			return defineExtension({
				name: "pillars",
				tools: [
					defineTool({
						name: "pillars",
						description: ACCESS_DESCRIPTION,
						parameters,
						replay: "safe",
						prepareArguments(input) {
							try {
								const { source, draft } = splitDraft(input);
								if (draft !== undefined) return { draft };
								parseAccess(source, catalogSource.current, { checkMembership: !catalogSource.live });
								return source as Record<string, unknown>;
							} catch (error) {
								if (!(error instanceof InputError) && !(error instanceof DraftInputError)) throw error;
								throw new Error(
									JSON.stringify({ schema: "pillars-source-error", code: "invalid_input", message: error.message }),
								);
							}
						},
						execute: (args, api, context) => executePillarsTool(args, api, context),
					}),
					defineTool({
						name: "pillars_usage",
						description: USAGE_TOOL_DESCRIPTION,
						deferred: true,
						parameters: obj(
							{
								view: opt(StringEnum(["overview", "revisions"])),
								windowDays: opt(int({ minimum: 1, maximum: 30 })),
							},
							{ open: false },
						),
						replay: "safe",
						prepareArguments(input) {
							try {
								return parseUsageArgs(input);
							} catch (error) {
								if (!(error instanceof InputError)) throw error;
								throw new Error(
									JSON.stringify({
										schema: "pillars-usage-response",
										kind: "error",
										code: "invalid_input",
										message: error.message,
									}),
								);
							}
						},
						async execute(args) {
							const report = await readUsageReport(usageDir, args, { collectionEnabled: enabled });
							return {
								output: [{ type: "text", text: formatUsageJson(report) }],
								details: asDetails(report),
								isError: report.kind === "error",
							};
						},
					}),
				],
				sections: [section("pillars", () => [CONSULT_GUIDANCE, DRAFT_GUIDANCE].join("\n"))],
				hooks: [
					hook(ToolTask, {
						beforeTool: async (call, api, context) => {
							await recordUsage(call, "tool_request", api, context);
							return undefined;
						},
						afterTool: async (call, result, api, context) => {
							if (result.diagnostics?.some((diag) => diag.code !== undefined && HOST_RESULT_CODES.has(diag.code))) {
								return retainReading(call, result, api, context);
							}
							const delivered = await suppressRepeatInventory(call, result, api, context);
							await recordUsage(call, "tool_result", api, context, delivered);
							await assessNested(call, delivered, api, context);
							return delivered === result ? undefined : delivered;
						},
					}),
				],
			});
		},
	};
}
