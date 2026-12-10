import { writeSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type ProjectedSessionEntry,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import { int, obj, opt, type Schema, type Static, str } from "@earendil-works/pi-schema";
import { ACCESS_DESCRIPTION, type AccessPage, access, CONSULT_GUIDANCE, digest, parseAccess } from "./access.ts";
import { type Catalog, createCatalogLookup, readBody, type Resource, resourceById, resourceByPath } from "./catalog.ts";
import {
	COMMAND_HELP,
	commandCompletions,
	JUDGMENT_REQUEST_MESSAGE,
	judgmentPrompt,
	parseJudgmentRequest,
} from "./commands.ts";
import { toolDisplay } from "./display.ts";
import {
	commandReadingTurn,
	DRAFT_GUIDANCE,
	DraftInputError,
	DraftSchema,
	draftAssessment,
	extractOperativeExcerpts,
	freshReading,
	type OperativeExcerpt,
	type ReadingResult,
	type ReadingTurn,
	readingAccounting,
	requestEvidence,
	splitDraft,
} from "./draft.ts";
import { pillarsDurableContribution } from "./durable.ts";
import type { Frame } from "./frame.ts";
import { InputError } from "./input.ts";
import { browserEntries } from "./inventory.ts";
import {
	inventoryAlreadyInOrdinaryContext,
	isDefaultInventoryRequest,
	repeatInventoryDetails,
	repeatInventoryReceipt,
} from "./inventory-repeat.ts";
import type { PillarsViewState } from "./operator-view.ts";
import { oneLine } from "./presentation.ts";
import { renderJudgmentRequestMessage, renderViewEntry, VIEW_ENTRY, type ViewEntryData } from "./request-card.ts";
import { publishSettings, type ReadOptions, readSettings } from "./settings.ts";
import {
	appendUsageEvent,
	formatUsageJson,
	formatUsageReport,
	parseUsageArgs,
	parseUsageCommand,
	readUsageReport,
	USAGE_TOOL_DESCRIPTION,
	type UsageOutcome,
	type UsageStage,
	utcDay,
} from "./usage.ts";

const PillarsParameters = obj(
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

const StringEnum = <const T extends readonly string[]>(values: T): Schema<T[number]> => ({
	type: "string",
	enum: [...values],
});

const PillarsUsageParameters = obj(
	{
		view: opt(StringEnum(["overview", "revisions"])),
		windowDays: opt(int({ minimum: 1, maximum: 30 })),
	},
	{ open: false },
);

function nestedCall(toolCallId: string): boolean {
	return /\/\d+$/.test(toolCallId);
}

function ordinaryReadingTurns({ sourceEntry, messages }: ProjectedSessionEntry): ReadingTurn[] {
	if (sourceEntry.type === "custom_message") {
		const message = messages.find((item) => item.role === "custom");
		if (message === undefined || sourceEntry.customType === "pillars-draft") return [];
		const command =
			sourceEntry.customType === JUDGMENT_REQUEST_MESSAGE
				? commandReadingTurn(sourceEntry.details, message.content === sourceEntry.content)
				: undefined;
		return [command ?? { kind: "custom" }];
	}
	if (sourceEntry.type !== "message") return [];
	return messages.flatMap((message): ReadingTurn[] => {
		if (message.role === "user") return [{ kind: "input", content: message.content }];
		if (message.role === "assistant" && message.stopReason === "stop")
			return [{ kind: "reply", content: message.content }];
		return [];
	});
}

function writePrintOutput(text: string): void {
	const bytes = Buffer.from(text, "utf8");
	let written = 0;
	while (written < bytes.length) {
		const count = writeSync(1, bytes, written, bytes.length - written);
		if (count <= 0) throw new Error("Pillars output was unavailable.");
		written += count;
	}
}

function resultOutcome(isError: boolean | undefined, deliveredFull: boolean): UsageOutcome {
	if (isError) return "error";
	return deliveredFull ? "complete" : "partial";
}

function formatReadNotice(result: AccessPage): string {
	const continuation =
		result.nextOffset !== undefined
			? `Continue: /pillars read ${result.resource} ${result.nextOffset} ${result.referenceBodyDigest}`
			: "Read an entry: /pillars read <resource>. Read maintenance rules: /pillars read governance-maintenance. View access counts: /pillars usage.";
	return `${result.text}\n\nSource: ${result.resource}; SHA-256: ${result.referenceBodyDigest}.\n${continuation}`;
}

function buildOrdinaryUsageEvent(
	resource: Resource,
	stage: UsageStage,
	outcome: UsageOutcome,
	ctx: ExtensionContext,
	bodyDigest: string | undefined,
) {
	return {
		day: utcDay(),
		resource: resource.resourceId,
		resourceClass: resource.resourceClass,
		stage,
		outcome,
		...(ctx.model ? { model: `${ctx.model.provider}/${ctx.model.id}` } : {}),
		...(ctx.thinkingLevel ? { reasoning: ctx.thinkingLevel } : {}),
		...(bodyDigest ? { digest: bodyDigest } : {}),
		piVersion: VERSION,
	};
}

export default function pillarsExtension(pi: ExtensionAPI, options: ReadOptions = { agentDir: getAgentDir() }): void {
	const displayRecords = new Map(toolDisplay().tools.map((record) => [record.name, record]));
	const initial = readSettings(options);
	let catalogSource = createCatalogLookup(initial.values.corpus);
	let usageDir = initial.values.dir;
	let enabled =
		initial.values.collect && initial.records.find((record) => record.key === "collect")?.status !== "invalid";
	const stopSettings = publishSettings(pi.events, options);
	pi.events.emit(
		"durable:contribution",
		pillarsDurableContribution(fileURLToPath(import.meta.url), { bus: pi.events, stopFactory: stopSettings }),
	);

	const deliveredFull = new Set<string>();
	let frame: Frame | undefined;
	let closed = false;
	const viewStates = new Map<string, PillarsViewState>();
	let opening = false;

	function diagnostic(ctx: ExtensionContext, text: string, level: "warning" | "error" = "warning"): void {
		if (ctx.hasUI) ctx.ui.notify(oneLine(text), level);
		else process.stderr.write(`${text}\n`);
	}

	async function discover(signal?: AbortSignal, retainCatalog = false): Promise<boolean> {
		const selected = createCatalogLookup(readSettings(options).values.corpus);
		const found = await selected.lookup(signal);
		if (!signal?.aborted && (found || !retainCatalog)) catalogSource = selected;
		return found !== undefined;
	}

	pi.on("session_start", async (_event, ctx) => {
		const current = readSettings(options);
		usageDir = current.values.dir;
		const invalidCollect = current.records.find((record) => record.key === "collect")?.status === "invalid";
		enabled = current.values.collect && !invalidCollect;
		for (const issue of current.diagnostics) diagnostic(ctx, `${issue.field}: ${issue.message}`);
		if (invalidCollect)
			diagnostic(
				ctx,
				"The Pillars collector is disabled because pillars.collect needs a boolean (0, 1, false or true).",
			);
		deliveredFull.clear();
		if (!(await discover(ctx.signal))) {
			diagnostic(ctx, "The loaded Pillars source is unavailable.");
		}
	});

	pi.on("turn_start", () => {
		deliveredFull.clear();
	});

	pi.on("session_shutdown", async () => {
		closed = true;
		frame?.close();
		stopSettings();
		deliveredFull.clear();
	});

	function ownsPillarsTool(toolName: string): boolean {
		if (toolName !== "pillars") return true;
		const source = pi.getAllTools().find((tool) => tool.name === "pillars")?.sourceInfo;
		return source !== undefined && resolve(source.path) === fileURLToPath(import.meta.url);
	}

	async function resolveObservedResource(
		toolName: string,
		input: Record<string, unknown>,
		cwd: string,
		signal?: AbortSignal,
	): Promise<Resource | undefined> {
		const catalog = await catalogSource.lookup(signal);
		if (!catalog) return undefined;
		return toolName === "pillars"
			? resourceById(catalog, input.resource ?? "inventory")
			: resourceByPath(catalog, input.path, cwd);
	}

	async function safeDigest(path: string, signal?: AbortSignal): Promise<string | undefined> {
		try {
			return digest(await readBody(path, signal));
		} catch {
			return undefined;
		}
	}

	function observedOutcome(
		event: { toolName: string; toolCallId: string; isError?: boolean },
		stage: UsageStage,
	): UsageOutcome {
		if (stage === "tool_request") return "requested";
		const full = event.toolName === "pillars" ? deliveredFull.has(event.toolCallId) : event.isError !== true;
		deliveredFull.delete(event.toolCallId);
		return resultOutcome(event.isError, full);
	}

	async function recordObservation(
		event: { toolName: string; toolCallId: string; input: Record<string, unknown>; isError?: boolean },
		ctx: ExtensionContext,
		stage: UsageStage,
	): Promise<void> {
		if (!enabled || (event.toolName !== "pillars" && event.toolName !== "read")) return;
		if (!ownsPillarsTool(event.toolName)) return;
		try {
			const resource = await resolveObservedResource(event.toolName, event.input, ctx.cwd, ctx.signal);
			if (!resource) return;
			const bodyDigest = await safeDigest(resource.path, ctx.signal);
			const outcome = observedOutcome(event, stage);
			await appendUsageEvent(usageDir, buildOrdinaryUsageEvent(resource, stage, outcome, ctx, bodyDigest));
		} catch {
			/* Never break tool execution on telemetry append failure. */
		}
	}

	pi.on("tool_call", async (event, ctx) => {
		await recordObservation(event, ctx, "tool_request");
	});
	pi.on("tool_result", async (event, ctx) => {
		await recordObservation(event, ctx, "tool_result");
	});

	function sendAssessment(
		toolCallId: string,
		draft: string,
		reading: ReadingResult,
		excerpts: readonly OperativeExcerpt[],
	): void {
		const nested = nestedCall(toolCallId);
		pi.sendMessage(
			{
				customType: "pillars-draft",
				content: draftAssessment(draft, reading.reading, nested ? "nested" : "model", excerpts),
				display: false,
				...(nested
					? {
							details: {
								toolCallId,
								reading: { ...reading.attempt, ...(reading.usage ? { usage: reading.usage } : {}) },
								...(reading.usage ? { allocation: { countedOn: "native-tool-result", usage: reading.usage } } : {}),
							},
						}
					: {}),
			},
			{ triggerTurn: false },
		);
	}

	async function assessDraft(
		ctx: ExtensionContext,
		toolCallId: string,
		draft: string | undefined,
		inventory: string,
		catalog: Catalog | undefined,
		signal: AbortSignal | undefined,
	): Promise<ReadingResult | undefined> {
		if (draft === undefined) return undefined;
		const model = ctx.model;
		const turns = ctx.sessionManager.buildSessionProjection().entries.flatMap(ordinaryReadingTurns);
		const reading = await freshReading(
			model === undefined
				? { reason: "the session has no selected model" }
				: {
						model,
						complete: async (context, streamOptions) => ({
							message: await ctx.modelRegistry.streamSimple(model, context, streamOptions).result(),
						}),
					},
			{ request: requestEvidence(turns), draft, inventory },
			signal,
		);
		const excerpts = signal?.aborted ? [] : await extractOperativeExcerpts(reading.reading, catalog, signal);
		if (!signal?.aborted) sendAssessment(toolCallId, draft, reading, excerpts);
		return reading;
	}

	function inventoryAlreadyInContext(ctx: ExtensionContext, result: AccessPage): boolean {
		try {
			return inventoryAlreadyInOrdinaryContext(ctx.sessionManager, result);
		} catch {
			return false;
		}
	}

	pi.registerTool({
		name: "pillars",
		label: "Pillars",
		description: ACCESS_DESCRIPTION,
		promptGuidelines: [CONSULT_GUIDANCE, DRAFT_GUIDANCE],
		parameters: PillarsParameters,
		...displayRecords.get("pillars"),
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
		async execute(id, args: Static<typeof PillarsParameters>, signal, _onUpdate, ctx) {
			let input: ReturnType<typeof splitDraft>;
			try {
				input = splitDraft(args);
			} catch (error) {
				if (!(error instanceof DraftInputError)) throw error;
				throw new Error(
					JSON.stringify({ schema: "pillars-source-error", code: "invalid_input", message: error.message }),
				);
			}
			const catalog = await catalogSource.lookup(signal);
			const result = await access(catalog, input.source, signal);
			if (result.schema === "pillars-source-error") {
				return {
					content: [{ type: "text" as const, text: JSON.stringify(result) }],
					details: result,
					isError: true,
				};
			}
			const repeat =
				!nestedCall(id) && isDefaultInventoryRequest(input.source) && inventoryAlreadyInContext(ctx, result);
			if (!repeat && result.offset === 0 && result.endOffset === result.bodyBytes) deliveredFull.add(id);
			const content = [
				{ type: "text" as const, text: repeat ? repeatInventoryReceipt(result) : JSON.stringify(result) },
			];
			const reading = await assessDraft(ctx, id, input.draft, result.text, catalog, signal);
			const details = repeat ? repeatInventoryDetails(result) : result;
			return { content, ...readingAccounting(details, reading) };
		},
	});

	pi.registerTool({
		name: "pillars_usage",
		label: "Pillars access counts",
		description: USAGE_TOOL_DESCRIPTION,
		exposure: "deferred",
		namespace: { name: "pillars_usage", description: "Read retained Pillars access counts and revision usage" },
		parameters: PillarsUsageParameters,
		...displayRecords.get("pillars_usage"),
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
		async execute(_id, args: Static<typeof PillarsUsageParameters>) {
			const report = await readUsageReport(usageDir, args, { collectionEnabled: enabled });
			return {
				content: [{ type: "text" as const, text: formatUsageJson(report) }],
				details: report,
				isError: report.kind === "error",
			};
		},
	});

	pi.registerEntryRenderer<ViewEntryData>(VIEW_ENTRY, renderViewEntry);
	pi.registerMessageRenderer(JUDGMENT_REQUEST_MESSAGE, renderJudgmentRequestMessage);

	function display(content: string, view: Omit<ViewEntryData, "text">, ctx: ExtensionContext): void {
		if (ctx.mode === "print") writePrintOutput(`${content}\n`);
		else pi.appendEntry(VIEW_ENTRY, { text: content, ...view } satisfies ViewEntryData);
	}

	const READ_PATTERN = /^read ([a-z0-9][a-z0-9-]{0,63})(?: ([0-9]{1,7}) ([a-f0-9]{64}))?$/;

	async function readSource(input: string, ctx: ExtensionContext): Promise<void> {
		const explicit = input.startsWith("read ");
		const match = explicit ? READ_PATTERN.exec(input) : null;
		if (explicit && !match) throw new Error("syntax");
		const result = await access(
			catalogSource.current,
			{ resource: match?.[1], offset: Number(match?.[2] ?? 0), referenceBodyDigest: match?.[3] },
			ctx.signal,
		);
		if (result.schema === "pillars-source-error") {
			display(
				`Pillars source: ${result.code}. ${result.message ?? ""}`.trimEnd(),
				{ title: "Source read did not complete", subject: match?.[1], facts: [result.code] },
				ctx,
			);
			return;
		}
		display(
			formatReadNotice(result),
			{
				title: "Source page",
				subject: result.resource,
				facts: [
					`${result.endOffset - result.offset} of ${result.bodyBytes} bytes`,
					...(result.nextOffset !== undefined ? ["continuation available"] : []),
				],
			},
			ctx,
		);
	}

	const browserOperations = {
		inventory: async (signal: AbortSignal) => {
			const current = await catalogSource.lookup(signal);
			signal.throwIfAborted();
			if (!current) throw new Error("The Pillars catalogue is unavailable");
			return browserEntries(current, (request, readSignal) => access(current, request, readSignal), signal);
		},
		read: async (request: Parameters<typeof access>[1], signal: AbortSignal) => {
			const current = await catalogSource.lookup(signal);
			signal.throwIfAborted();
			return access(current, request, signal);
		},
	};

	async function openBrowser(ctx: ExtensionContext): Promise<boolean> {
		if (ctx.mode !== "tui" || !catalogSource.current) return false;
		if (opening || closed) return true;
		opening = true;
		try {
			const [{ openFrame }, module] = await Promise.all([import("./frame.ts"), import("./operator-view.ts")]);
			if (closed) return true;
			const id = ctx.sessionManager.getSessionId();
			const state = viewStates.get(id) ?? module.createPillarsViewState();
			viewStates.set(id, state);
			await openFrame(
				ctx,
				(host) => module.pillarsView(host, browserOperations, state),
				(current) => {
					frame = current;
				},
			);
		} finally {
			opening = false;
		}
		return true;
	}

	async function route(input: string, ctx: ExtensionContext): Promise<void> {
		const browse = !input || input === "browse";
		if (browse && (await openBrowser(ctx))) return;
		if (browse || input.startsWith("read ")) {
			await readSource(input, ctx);
			return;
		}
		const usageCmd = parseUsageCommand(input);
		if (!usageCmd) throw new Error("syntax");
		const report = await readUsageReport(usageDir, usageCmd, { collectionEnabled: enabled });
		display(
			formatUsageReport(report),
			{ title: report.kind === "error" ? "Access counts unavailable" : "Access counts", subject: report.view },
			ctx,
		);
	}

	async function refreshJudgment(ctx: ExtensionContext): Promise<void> {
		if (await discover(ctx.signal, true)) return;
		diagnostic(
			ctx,
			catalogSource.current
				? "Pillars catalogue refresh failed. The judgment uses the last available catalogue; source reads still verify current body bytes."
				: "Pillars catalogue refresh failed. No catalogue is available; check the configured corpus and retry.",
		);
	}

	pi.registerCommand("pillars", {
		description:
			"Check alignment and continue the corrected work, derive candidates, review guidance, or browse Pillars. Use /pillars for help; judgment actions accept an optional hint.",
		getArgumentCompletions: (prefix) =>
			/^read\s+[^\s]*$/.test(prefix) && catalogSource.live
				? catalogSource.lookup().then((catalog) => commandCompletions(prefix, catalog))
				: commandCompletions(prefix, catalogSource.current),
		handler: async (args, ctx) => {
			const request = parseJudgmentRequest(args);
			if (request) {
				await refreshJudgment(ctx);
				pi.sendMessage(
					{ customType: JUDGMENT_REQUEST_MESSAGE, content: judgmentPrompt(request), display: true, details: request },
					{ triggerTurn: true, deliverAs: "steer" },
				);
				return;
			}
			const input = args.trim();
			if (!input || input === "help") {
				display(COMMAND_HELP, { title: "Command help" }, ctx);
				if (input === "help") return;
			}
			await discover(ctx.signal);
			try {
				await route(input, ctx);
			} catch {
				display(`The Pillars command did not complete.\n\n${COMMAND_HELP}`, { title: "Command did not complete" }, ctx);
			}
		},
	});
}
