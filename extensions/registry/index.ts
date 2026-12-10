import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Static } from "@earendil-works/pi-schema";
import { REGISTRY_DESCRIPTION, RegistryOutputSchema, RegistryParams } from "./contract.ts";
import { toolDisplay } from "./display.ts";
import { createRegistryDurableContribution } from "./durable.ts";
import { readContext } from "./host.ts";
import { lookup, lookupIsError, settingsReader, type HostSnapshot, type RawParams } from "./lookup.ts";
import { readModels } from "./models.ts";

export { RegistryParams };

function projectTool(tool: ReturnType<ExtensionAPI["getAllTools"]>[number]): HostSnapshot["tools"][number] {
	const entry: HostSnapshot["tools"][number] = {
		name: tool.name,
		sourceInfo: tool.sourceInfo,
		parameters: tool.parameters,
	};
	if (tool.description !== undefined) entry.description = tool.description;
	if (tool.outputSchema !== undefined) entry.outputSchema = tool.outputSchema;
	if (tool.exposure !== undefined) entry.exposure = tool.exposure;
	if (tool.namespace !== undefined) {
		entry.namespace = {
			name: tool.namespace.name,
			...(tool.namespace.aliases ? { aliases: [...tool.namespace.aliases] } : {}),
			...(tool.namespace.description ? { description: tool.namespace.description } : {}),
		};
	}
	if (tool.promptGuidelines) entry.promptGuidelines = [...tool.promptGuidelines];
	return entry;
}

function readSnapshot(
	pi: ExtensionAPI,
	contextFiles: string[] | null,
	at: number,
	ctx?: Pick<ExtensionToolContext, "tools">,
): HostSnapshot {
	const availability: HostSnapshot["availability"] = { tools: false, activeTools: false, commands: false };
	let tools: HostSnapshot["tools"] = [];
	let activeTools: string[] = [];
	let callableTools: string[] | undefined;
	let commands: HostSnapshot["commands"] = [];
	if (ctx) {
		availability.callableTools = false;
		try {
			if (Array.isArray(ctx.tools)) {
				callableTools = ctx.tools.map((tool) => tool.name);
				availability.callableTools = true;
			}
		} catch {
			/* Unavailable callable snapshot stays absent. */
		}
	}
	try {
		const all = pi.getAllTools();
		if (Array.isArray(all)) {
			tools = all.map(projectTool);
			availability.tools = true;
		}
	} catch {
		/* Unavailable tools surface stays false. */
	}
	try {
		const active = pi.getActiveTools();
		if (Array.isArray(active)) {
			activeTools = [...active];
			availability.activeTools = true;
		}
	} catch {
		/* Unavailable active tools surface stays false. */
	}
	try {
		const all = pi.getCommands();
		if (Array.isArray(all)) {
			commands = all.map((cmd) => ({
				name: cmd.name,
				...(cmd.description === undefined ? {} : { description: cmd.description }),
				source: cmd.source,
				sourceInfo: cmd.sourceInfo,
			}));
			availability.commands = true;
		}
	} catch {
		/* Unavailable commands surface stays false. */
	}
	return { tools, activeTools, ...(callableTools ? { callableTools } : {}), commands, contextFiles, availability, at };
}

function sessionFacts(ctx: ExtensionContext) {
	const facts: {
		cwd?: string;
		mode?: string;
		hasUI?: boolean;
		projectTrusted?: boolean;
		sessionId?: string;
		sessionFile?: string | null;
	} = {};
	if (typeof ctx.cwd === "string") facts.cwd = ctx.cwd;
	if (typeof ctx.mode === "string") facts.mode = ctx.mode;
	if (typeof ctx.hasUI === "boolean") facts.hasUI = ctx.hasUI;
	try {
		if (typeof ctx.isProjectTrusted === "function") facts.projectTrusted = ctx.isProjectTrusted();
	} catch {
		/* Leave trust unavailable if probe throws. */
	}
	try {
		facts.sessionId = ctx.sessionManager.getSessionId();
	} catch {
		/* Leave sessionId unavailable if accessor throws. */
	}
	try {
		facts.sessionFile = ctx.sessionManager.getSessionFile() ?? null;
	} catch {
		/* Leave sessionFile unavailable if accessor throws. */
	}
	return facts;
}

export default function registerRegistry(pi: ExtensionAPI) {
	const registryDisplay = toolDisplay().tools[0];
	const configuredSettings = settingsReader(pi.events);
	configuredSettings.read();
	pi.events.emit(
		"durable:contribution",
		createRegistryDurableContribution(fileURLToPath(import.meta.url), pi.events, () => {
			configuredSettings.dispose();
		}),
	);

	let observedContextFiles: string[] | null = null;
	let sessionAbort = new AbortController();
	const reset = () => {
		sessionAbort.abort();
		sessionAbort = new AbortController();
		observedContextFiles = null;
	};

	pi.on("before_agent_start", async (event) => {
		const files = event.systemPromptOptions?.contextFiles;
		observedContextFiles = Array.isArray(files) ? files.map((file) => file.path) : null;
	});
	pi.on("session_start", async () => {
		reset();
	});
	pi.on("session_shutdown", async () => {
		reset();
		configuredSettings.dispose();
	});

	pi.registerTool<typeof RegistryParams, Record<string, unknown>>({
		name: "registry",
		label: "Registry",
		description: REGISTRY_DESCRIPTION,
		exposure: "deferred",
		namespace: {
			name: "registry",
			description: "Read-only metadata lookup for host facts, settings, chat models, and session resources",
		},
		parameters: RegistryParams,
		outputSchema: RegistryOutputSchema,
		renderCall: registryDisplay.renderCall,
		renderResult: registryDisplay.renderResult,
		async execute(_toolCallId, params: Static<typeof RegistryParams>, signal, _onUpdate, ctx) {
			const at = Date.now();
			const abortSignal = signal ? AbortSignal.any([signal, sessionAbort.signal]) : sessionAbort.signal;
			const kind = typeof params.kind === "string" ? params.kind : undefined;
			const result = lookup({
				params: params as RawParams,
				snapshot: readSnapshot(pi, observedContextFiles, at, ctx),
				session: sessionFacts(ctx),
				readContext: () => readContext(ctx, at),
				...(kind === "model" ? { models: readModels(ctx, at) } : {}),
				...(kind === "setting" ? { settings: configuredSettings.read() } : {}),
				signal: abortSignal,
			});
			return {
				content: [{ type: "text" as const, text: result.text }],
				details: result.details,
				structuredContent: JSON.parse(JSON.stringify(result.structuredContent)),
				isError: lookupIsError(result.outcome),
			};
		},
	});
}
