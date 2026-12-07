import { isDeepStrictEqual } from "node:util";

import {
	type AssistantMessage,
	contentText,
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	getCurrentTools,
	type Message,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createBashToolDefinition,
	createReadToolDefinition,
	type LoadExtensionsResult,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import type { DecisionChildAnswer, DecisionChildInput, DecisionChildMessage, DecisionExposure } from "./decision.mts";
import type { Feature } from "./expectation.mts";

function send(message: DecisionChildMessage): void {
	process.send?.(message);
}

function report(type: Extract<DecisionChildMessage, { kind: "error" }>["error"]["type"], message: string): void {
	send({ kind: "error", error: { type, message } });
}

function waitFor<T>(match: (message: T) => boolean): Promise<T> {
	return new Promise((settle) => {
		const listener = (raw: unknown) => {
			const message = raw as T;
			if (!match(message)) return;
			process.off("message", listener);
			settle(message);
		};
		process.on("message", listener);
	});
}

function assistant(
	input: DecisionChildInput,
	timestamp: number,
	content: AssistantMessage["content"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		provider: input.model.provider,
		model: input.model.id,
		api: input.model.api,
		stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp,
	};
}

function stageHistory(input: DecisionChildInput, session: SessionManager): void {
	const first = 1_700_000_000_000;
	for (const [index, turn] of input.history.entries()) {
		const timestamp = first + index;
		session.appendMessage(
			turn.role === "user"
				? { role: "user", content: turn.text, timestamp }
				: assistant(input, timestamp, [{ type: "text", text: turn.text }]),
		);
	}
	if (input.cue.kind === "tool" && input.cueSource && "tool" in input.cueSource) {
		const { id, name, args, error } = input.cueSource.tool;
		const timestamp = first + input.history.length;
		session.appendMessage(assistant(input, timestamp, [{ type: "toolCall", id, name, arguments: args }]));
		session.appendMessage({
			role: "toolResult",
			content: [{ type: "text", text: input.cue.text }],
			toolCallId: id,
			toolName: name,
			isError: error === true,
			timestamp: timestamp + 1,
		});
	}
}

function removeFeature(
	messages: Message[],
	feature: Feature,
): {
	messages: Message[];
	removed: NonNullable<DecisionExposure["knockout"]>["removed"];
} {
	if ("tool" in feature) {
		const removed = getCurrentTools(messages).find((tool) => tool.name === feature.tool);
		const matches = messages
			.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
			.filter((tool) => tool.name === feature.tool);
		if (!removed || matches.length !== 1)
			throw new Error(`Tool knockout needs one exact model declaration: ${feature.tool}.`);
		return {
			messages: messages.map((message) =>
				message.role === "system" && message.toolsAdded
					? { ...message, toolsAdded: message.toolsAdded.filter((tool) => tool.name !== feature.tool) }
					: message,
			),
			removed,
		};
	}
	if (!("section" in feature)) throw new Error("Notice knockout is not available on this host.");
	const current = getCurrentSystemMessage(messages)?.sections?.[feature.section];
	const locations = messages.flatMap((message, index) =>
		message.role === "system" && typeof message.sections?.[feature.section] === "string" ? [index] : [],
	);
	if (!current?.trim() || locations.length !== 1) {
		throw new Error(`Prompt section knockout requires one exact candidate match: ${feature.section}.`);
	}
	const removed = feature.sentence ?? current;
	const start = current.indexOf(removed);
	if (start < 0 || current.indexOf(removed, start + 1) !== -1) {
		throw new Error(`Prompt sentence knockout requires one exact candidate match: ${feature.section}.`);
	}
	return {
		messages: messages.map((message, index) => {
			if (message.role !== "system" || index !== locations[0]) return message;
			const sections = { ...message.sections };
			if (feature.sentence === undefined) delete sections[feature.section];
			else sections[feature.section] = current.slice(0, start) + current.slice(start + removed.length);
			return { ...message, sections };
		}),
		removed,
	};
}

function projectCue(messages: Message[], input: DecisionChildInput): Message[] {
	if (input.cue.kind !== "tool" || !input.cueSource || !("tool" in input.cueSource)) return messages;
	const { id } = input.cueSource.tool;
	const origin = messages.findIndex((message) => message.role === "toolResult" && message.toolCallId === id);
	const trigger = messages.findIndex(
		(message, index) => index > origin && message.role === "user" && contentText(message.content) === input.cue.text,
	);
	if (origin === -1 || trigger === -1)
		throw new Error("The staged tool cue lost its origin or trigger in context projection.");
	// A custom message starts the ordinary run; the already staged tool result supplies the cue to the model.
	return messages.filter((_message, offset) => offset !== trigger);
}

function counterpartExecutors(input: DecisionChildInput, scripted: Set<string>) {
	const remaining = new Map(Object.entries(input.counterparts ?? {}).map(([name, replies]) => [name, [...replies]]));
	const toolRemoved = input.knockout && "tool" in input.knockout ? input.knockout.tool : undefined;
	const selected = new Set(input.mode === "trial" ? input.tools.filter((name) => name !== toolRemoved) : []);
	return (name: string) => async (id: string, args: unknown) => {
		if (!selected.has(name)) throw new Error(`Tool ${name} is not available.`);
		const replies = remaining.get(name);
		if (!replies?.length) {
			report("counterpart", `No scripted reply remains for ${name}.`);
			throw new Error(`No service response for ${name}.`);
		}
		scripted.add(id);
		const supplied = args as Record<string, unknown>;
		const index = replies.findIndex(
			({ when }) =>
				!when ||
				Object.entries(when).every(
					([key, value]) => Object.hasOwn(supplied, key) && isDeepStrictEqual(supplied[key], value),
				),
		);
		if (index === -1) throw new Error("No matching service entry.");
		const [reply] = replies.splice(index, 1);
		if (reply.error) throw new Error(reply.text);
		return { content: [{ type: "text" as const, text: reply.text }], details: undefined };
	};
}

function replaceExecution(base: LoadExtensionsResult, execute: ReturnType<typeof counterpartExecutors>) {
	for (const extension of base.extensions) {
		for (const [name, registration] of extension.tools) {
			extension.tools.set(name, {
				...registration,
				definition: { ...registration.definition, execute: execute(name) },
			});
		}
	}
	return base;
}

function coreCounterparts(
	cwd: string,
	input: DecisionChildInput,
	loaded: LoadExtensionsResult,
	execute: ReturnType<typeof counterpartExecutors>,
): ToolDefinition[] {
	const registered = new Set(loaded.extensions.flatMap((extension) => [...extension.tools.keys()]));
	const core = [createReadToolDefinition(cwd), createBashToolDefinition(cwd)];
	return core
		.filter(({ name }) => input.tools.includes(name) && !registered.has(name))
		.map((definition) => ({
			...definition,
			execute: execute(definition.name),
			renderCall: undefined,
			renderResult: undefined,
		}));
}

function modelRequest(context: TranscriptContext, input: DecisionChildInput) {
	let messages = projectCue(context.messages, input);
	let knockout: DecisionExposure["knockout"];
	const feature = input.knockout;
	if (feature) {
		const changed = removeFeature(messages, feature);
		messages = changed.messages;
		knockout = { feature, removed: changed.removed };
	}
	const current = getCurrentTools(messages).map(({ name }) => name);
	const removedTool = feature && "tool" in feature ? feature.tool : undefined;
	const omitted = input.tools.filter((name) => name !== removedTool && !current.includes(name));
	if (omitted.length) throw new Error(`Selected ordinary tools were not declared to the model: ${omitted.join(", ")}.`);
	return { context: { messages }, knockout };
}

function streamThroughParent(
	session: AgentSession,
	input: DecisionChildInput,
	cue: DecisionExposure["cue"],
	hookFailed: () => boolean,
) {
	let index = 0;
	return async (...[model, context, options]: Parameters<AgentSession["agent"]["streamFunction"]>) => {
		let chosen: AssistantMessage | undefined;
		try {
			if (hookFailed()) throw new Error("A candidate hook failed before the model request.");
			if (model.id !== input.model.id || model.provider !== input.model.provider)
				throw new Error("Candidate changed the selected model.");
			const projection = modelRequest(context, input);
			const requestIndex = ++index;
			const pending = waitFor<DecisionChildAnswer>((value) => value.kind === "answer" && value.index === requestIndex);
			send({
				kind: "request",
				index: requestIndex,
				...projection,
				thinking: session.thinkingLevel,
				reasoning: options?.reasoning,
				thinkingBudgets: options?.thinkingBudgets,
				cue,
			});
			chosen = (await pending).message;
		} catch (error) {
			report("surface", error instanceof Error ? error.message : String(error));
		}
		return replyStream(input, chosen);
	};
}

function replyStream(input: DecisionChildInput, chosen?: AssistantMessage) {
	const stream = createAssistantMessageEventStream();
	// The parent retains the real next action. Pi receives no tool calls to execute in this mode.
	const reply =
		chosen && input.mode === "trial"
			? chosen
			: assistant(input, Date.now(), chosen?.content.filter((part) => part.type === "text") ?? []);
	stream.push({ type: "start", partial: reply });
	stream.push({ type: "done", reason: reply.stopReason === "toolUse" ? "toolUse" : "stop", message: reply });
	return stream;
}

function verifyInventory(session: AgentSession, input: DecisionChildInput, core: string[]): boolean {
	const { extensions, errors } = session.resourceLoader.getExtensions();
	const loaded = extensions.map((extension) => ({
		path: extension.resolvedPath,
		registrations: [...extension.tools.keys()],
	}));
	send({ kind: "inventory", loaded, core });
	for (const { error } of errors) report("extension-load", error);
	if (
		errors.length ||
		loaded.length !== input.extensions.length ||
		loaded.some(({ path }) => !input.extensions.includes(path))
	) {
		report("extension-load", "The ordinary SDK did not load exactly the named candidate entrypoints.");
		return false;
	}
	const names = [...loaded.flatMap(({ registrations }) => registrations), ...core];
	for (const name of input.tools) {
		const count = names.filter((registered) => name === registered).length;
		if (count === 1) continue;
		if (count === 0) report("unsupported", `No ordinary candidate or supported Pi core registration for: ${name}.`);
		else report("surface", `Multiple ordinary candidate registrations for: ${name}.`);
		return false;
	}
	return true;
}

async function run(input: DecisionChildInput): Promise<void> {
	const sessionManager = SessionManager.inMemory(input.world);
	stageHistory(input, sessionManager);
	const scripted = new Set<string>();
	const execute = counterpartExecutors(input, scripted);
	let core: string[] = [];
	const runtime = await createAgentSessionRuntime(
		async ({ cwd, sessionManager, sessionStartEvent }) => {
			const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false, modelsPath: null });
			// Ordinary user prompts require configured auth even when the stream is an IPC broker.
			modelRuntime.registerProvider(input.model.provider, {
				api: input.model.api,
				baseUrl: "https://decision.invalid",
				apiKey: "local-decision-broker",
				models: [input.model],
			});
			const services = await createAgentSessionServices({
				cwd,
				agentDir: input.agentDir,
				modelRuntime,
				settingsManager: SettingsManager.inMemory({
					compaction: { enabled: false },
					retry: { enabled: false },
					cacheWarming: "off",
				}),
				resourceLoaderOptions: {
					additionalExtensionPaths: input.extensions,
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					extensionsOverride: (base) => replaceExecution(base, execute),
				},
			});
			// SDK custom tools take precedence. Never put a core counterpart over a candidate registration.
			const customTools = coreCounterparts(cwd, input, services.resourceLoader.getExtensions(), execute);
			core = customTools.map(({ name }) => name);
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: input.model,
					thinkingLevel: input.thinking,
					tools: input.tools,
					customTools,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		},
		{ cwd: input.world, agentDir: input.agentDir, sessionManager },
	);
	const { session } = runtime;
	try {
		if (!verifyInventory(session, input, core)) return;
		let hookError = false;
		await session.bindExtensions({
			mode: "rpc",
			onError: ({ event, error }) => {
				hookError = true;
				report("extension-hook", `${event}: ${error}`);
			},
		});
		if (hookError) return;
		session.setActiveToolsByName(input.tools);
		session.agent.toolExecution = "sequential";
		const notice = input.cueSource && "notice" in input.cueSource ? input.cueSource.notice : undefined;
		const cue: DecisionExposure["cue"] = {
			kind: input.cue.kind,
			role: input.cue.kind === "tool" ? "toolResult" : "user",
			...(notice ? { notice } : {}),
		};
		session.agent.streamFunction = streamThroughParent(session, input, cue, () => hookError);
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "message_end" || event.message.role !== "toolResult") return;
			if (input.mode === "next-action") report("surface", "Next-action mode produced a tool result.");
			else send({ kind: "result", message: event.message, scripted: scripted.has(event.message.toolCallId) });
		});
		try {
			if (input.cue.kind === "user")
				await session.prompt(input.cue.text, { source: "rpc", expandPromptTemplates: false });
			else
				await session.sendCustomMessage(
					{ customType: notice ?? "eval.cue", content: input.cue.text, display: false, details: undefined },
					{ triggerTurn: true },
				);
		} finally {
			unsubscribe();
		}
	} finally {
		await runtime.dispose();
	}
}

const input = await waitFor<DecisionChildInput>((value: DecisionChildInput) => value.kind === "start");
try {
	await run(input);
} catch (error) {
	report("extension-load", error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
	process.send?.({ kind: "done" }, () => process.exit(0));
}
