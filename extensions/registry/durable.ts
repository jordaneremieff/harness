import type { Usage } from "@earendil-works/pi-ai";
import { calculateContextTokens, type SourceInfo } from "@earendil-works/pi-coding-agent";
import type * as Durable from "@earendil-works/pi-durable";
import type { SettingsBus } from "./configuration-protocol.ts";
import { REGISTRY_DESCRIPTION, RegistryOutputSchema, RegistryParams } from "./contract.ts";
import type { ContextSnapshot } from "./host.ts";
import {
	lookup,
	lookupIsError,
	settingsReader,
	type HostSnapshot,
	type LookupResult,
	type RawParams,
} from "./lookup.ts";
import { readDurableModels, readSettingsScope, type DurableModelReader } from "./models.ts";

interface DurableSkillFact {
	readonly name: string;
	readonly description: string;
	readonly filePath: string;
	readonly baseDir: string;
	readonly sourceInfo: SourceInfo;
	readonly disableModelInvocation: boolean;
}

interface DurablePromptFact {
	readonly name: string;
	readonly description: string;
	readonly sourceInfo: SourceInfo;
}

interface DurableLoadedExtensionFact {
	readonly path: string;
	readonly resolvedPath: string;
	readonly sourceInfo: SourceInfo;
}

export interface RegistryDurableServices {
	readonly resourceLoader: {
		getSkills(): { skills: readonly DurableSkillFact[] };
		getPrompts(): { prompts: readonly DurablePromptFact[] };
		getAgentsFiles(): { agentsFiles: readonly { path: string; content: string }[] };
		getExtensions(): { extensions: readonly DurableLoadedExtensionFact[] };
		getSystemPrompt(): string | undefined;
		getAppendSystemPrompt(): readonly string[];
	};
	readonly modelRuntime: DurableModelReader;
	readonly settingsManager: { isProjectTrusted(): boolean };
}

interface DurableInventoryContribution {
	readonly name: string;
	readonly source: string;
	readonly commands: readonly { readonly name: string; readonly description: string }[];
}

interface RegistryDurableInventory {
	readonly contributions: readonly DurableInventoryContribution[];
	readonly ordinaryOnly: readonly string[];
}

export interface RegistryDurableHost {
	readonly durable: typeof Durable;
	readonly services: RegistryDurableServices;
	readonly cwd: string;
	readonly agentDir: string;
	readonly storageId: string;
	readonly signal: AbortSignal;
	readonly inventory: RegistryDurableInventory;
	onClose(dispose: () => void | Promise<void>): void;
}

interface RegistryDurableContribution {
	readonly name: "registry";
	readonly source: string;
	create(host: RegistryDurableHost): Durable.Extension | Promise<Durable.Extension>;
}

type ToolContext = Parameters<Durable.ToolExecutionApi["agent"]>[0];

function extensionSourceInfo(source: string, extensions: readonly DurableLoadedExtensionFact[]): SourceInfo {
	const match = extensions.find(
		(ext) => ext.resolvedPath === source || ext.path === source || ext.sourceInfo.path === source,
	);
	return match ? { ...match.sourceInfo } : { path: source, source: "local", scope: "temporary", origin: "top-level" };
}

function installedToolSourceInfo(
	extensionName: string,
	inventory: RegistryDurableInventory,
	extensions: readonly DurableLoadedExtensionFact[],
): SourceInfo {
	const contribution = inventory.contributions.find((entry) => entry.name === extensionName);
	if (contribution) return extensionSourceInfo(contribution.source, extensions);
	return { path: `<durable:${extensionName}>`, source: "durable", scope: "temporary", origin: "top-level" };
}

function readDurableSnapshot(
	host: RegistryDurableHost,
	registry: Durable.RegistrySnapshot,
	agent: Durable.Agent | undefined,
	at: number,
): HostSnapshot {
	let skills: readonly DurableSkillFact[] = [];
	let prompts: readonly DurablePromptFact[] = [];
	let contextFiles: string[] | null = null;
	let extensions: readonly DurableLoadedExtensionFact[] = [];
	let commandsAvailable = false;
	try {
		const loader = host.services.resourceLoader;
		skills = loader.getSkills().skills;
		prompts = loader.getPrompts().prompts;
		contextFiles = loader.getAgentsFiles().agentsFiles.map((file) => file.path);
		extensions = loader.getExtensions().extensions;
		commandsAvailable = true;
	} catch {
		/* Resource loader failure stays unavailable. */
	}

	let tools: HostSnapshot["tools"] = [];
	let toolsAvailable = false;
	try {
		tools = registry.tools().map(({ extension, tool }) => ({
			name: tool.name,
			description: tool.description,
			sourceInfo: installedToolSourceInfo(extension.name, host.inventory, extensions),
			parameters: tool.parameters,
			...(tool.structuredOutputSchema === undefined ? {} : { outputSchema: tool.structuredOutputSchema }),
		}));
		toolsAvailable = true;
	} catch {
		/* Registry tool failure stays unavailable. */
	}

	const commands: HostSnapshot["commands"] = [];
	for (const contribution of host.inventory.contributions) {
		const sourceInfo = extensionSourceInfo(contribution.source, extensions);
		for (const command of contribution.commands) {
			commands.push({
				name: command.name,
				description: command.description,
				source: "extension",
				sourceInfo,
				invocation: null,
			});
		}
	}
	for (const skill of skills) {
		commands.push({
			name: skill.name,
			description: skill.description,
			source: "skill",
			sourceInfo: skill.sourceInfo,
			invocation: `skill:${skill.name}`,
		});
	}
	for (const prompt of prompts) {
		commands.push({
			name: prompt.name,
			description: prompt.description,
			source: "prompt",
			sourceInfo: prompt.sourceInfo,
			invocation: null,
		});
	}

	return {
		tools,
		activeTools: agent?.tools.map((tool) => tool.name) ?? [],
		callableTools: agent?.callable.map((tool) => tool.name) ?? [],
		commands,
		contextFiles,
		availability: {
			tools: toolsAvailable,
			activeTools: agent !== undefined,
			callableTools: agent !== undefined,
			commands: commandsAvailable,
		},
		at,
	};
}

function durableContext(agent: Durable.Agent | undefined, at: number): ContextSnapshot {
	return {
		at,
		evidence: "host_estimate",
		state: "unavailable",
		model: agent?.model ? `${agent.model.provider}/${agent.model.modelId}` : null,
		thinkingLevel: agent?.thinkingLevel ?? null,
		tokens: null,
		contextWindow: null,
		percent: null,
	};
}

function assistantUsageInEntry(host: RegistryDurableHost, entry: Durable.EntryRecord): Usage | undefined {
	if (!host.durable.AssistantEntry.is(entry)) return undefined;
	for (const message of entry.model ?? []) {
		if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") continue;
		if (calculateContextTokens(message.usage) > 0) return message.usage;
	}
	return undefined;
}

function scanPageUsage(
	host: RegistryDurableHost,
	entries: readonly Durable.EntryRecord[],
): { done: boolean; usage?: Usage } {
	for (const entry of entries) {
		if (entry.head !== undefined) return { done: true };
		const usage = assistantUsageInEntry(host, entry);
		if (usage !== undefined) return { done: true, usage };
	}
	return { done: false };
}

async function newestAssistantUsage(
	host: RegistryDurableHost,
	api: Durable.ToolExecutionApi,
	context: ToolContext,
): Promise<Usage | undefined> {
	return api.commit(async (tx) => {
		let cursor: Durable.Cursor | undefined;
		for (let page = 0; page < 4; page += 1) {
			const scanned = await tx.scanEntries({ conversationId: api.conversationId }, 50, cursor);
			const hit = scanPageUsage(host, scanned.items);
			if (hit.done || scanned.next === undefined) return hit.usage;
			cursor = scanned.next;
		}
		return undefined;
	}, context);
}

export async function readContextEstimate(
	host: RegistryDurableHost,
	api: Durable.ToolExecutionApi,
	agent: Durable.Agent | undefined,
	at: number,
	context: ToolContext,
): Promise<ContextSnapshot> {
	const snapshot = durableContext(agent, at);
	const ref = agent?.model;
	if (ref === undefined) return snapshot;
	let contextWindow: number | undefined;
	try {
		contextWindow = host.services.modelRuntime.getModel(ref.provider, ref.modelId)?.contextWindow;
	} catch {
		/* Leave context window unavailable. */
	}
	if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) return snapshot;
	snapshot.contextWindow = contextWindow;
	let usage: Usage | undefined;
	try {
		usage = await newestAssistantUsage(host, api, context);
	} catch {
		return snapshot;
	}
	if (usage === undefined) {
		snapshot.state = "unknown";
		return snapshot;
	}
	const tokens = calculateContextTokens(usage);
	if (!Number.isFinite(tokens) || tokens <= 0) {
		snapshot.state = "unknown";
		return snapshot;
	}
	snapshot.state = "available";
	snapshot.tokens = tokens;
	snapshot.percent = (tokens / contextWindow) * 100;
	return snapshot;
}

function agentIdentity(host: RegistryDurableHost, conversationId: Durable.ConversationId): string {
	return conversationId === host.durable.ROOT_CONVERSATION_ID
		? `<${host.storageId}>`
		: `<${host.storageId}:${String(conversationId)}>`;
}

function toolResult(result: LookupResult) {
	return {
		output: [{ type: "text" as const, text: result.text }],
		structuredOutput: JSON.parse(JSON.stringify(result.structuredContent)) as Durable.JsonObject,
		details: JSON.parse(JSON.stringify(result.details)) as Durable.JsonObject,
		isError: lookupIsError(result.outcome),
	};
}

async function resolveAgent(
	api: Durable.ToolExecutionApi,
	context: ToolContext,
	signal: AbortSignal,
): Promise<Durable.Agent | undefined> {
	if (signal.aborted) return undefined;
	try {
		return await api.agent(context);
	} catch {
		return undefined;
	}
}

async function executeDurableLookup(
	host: RegistryDurableHost,
	configuredSettings: ReturnType<typeof settingsReader>,
	params: RawParams,
	api: Durable.ToolExecutionApi,
	context: ToolContext,
) {
	const at = Date.now();
	const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, host.signal]) : host.signal;
	const agent = await resolveAgent(api, context, signal);
	const kind = typeof params.kind === "string" ? params.kind : undefined;
	const isSummary = Object.keys(params).filter((key) => params[key] !== undefined).length === 0;
	const contextSnapshot =
		isSummary && !signal.aborted ? await readContextEstimate(host, api, agent, at, context) : undefined;
	const result = lookup({
		params,
		snapshot: readDurableSnapshot(host, api.registry, agent, at),
		session: {
			cwd: host.cwd,
			storageId: host.storageId,
			conversationId: String(api.conversationId),
			agentId: agentIdentity(host, api.conversationId),
		},
		readContext: () => contextSnapshot ?? durableContext(agent, at),
		settings: kind === "setting" ? configuredSettings.read() : undefined,
		models:
			kind === "model"
				? readDurableModels(
						host.services.modelRuntime,
						agent ?? {},
						at,
						readSettingsScope(host.cwd, host.agentDir, at, host.services.settingsManager.isProjectTrusted()),
					)
				: undefined,
		durable: {
			contributions: host.inventory.contributions.map((entry) => entry.name),
			ordinaryOnly: [...host.inventory.ordinaryOnly],
		},
		signal,
	});
	return toolResult(result);
}

export function createRegistryDurableContribution(
	source: string,
	bus: SettingsBus,
	stopFactorySettings?: () => void,
): RegistryDurableContribution {
	return {
		name: "registry",
		source,
		create(host) {
			const durable = host.durable;
			stopFactorySettings?.();
			const configuredSettings = settingsReader(bus);
			configuredSettings.read();
			host.onClose(() => {
				configuredSettings.dispose();
			});

			const tool = durable.defineTool({
				name: "registry",
				description: REGISTRY_DESCRIPTION,
				parameters: RegistryParams,
				deferred: true,
				structuredOutputSchema: RegistryOutputSchema,
				replay: "safe",
				execute: (args, api, context) =>
					executeDurableLookup(host, configuredSettings, args as RawParams, api, context),
			});

			return durable.defineExtension({
				name: "registry",
				namespace: {
					name: "registry",
					description: "Read-only metadata lookup for host facts, settings, chat models, and session resources",
				},
				tools: [tool],
			});
		},
	};
}
