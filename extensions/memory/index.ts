import type { Static } from "@earendil-works/pi-schema";
import type { JsonObject } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { publishSettings, readMemoryConfiguration, requireMemoryRoot } from "./settings.ts";
import { registerProactive } from "./proactive-ordinary.ts";
import { createMemoryContribution } from "./durable.ts";
import { toolDisplay } from "./display.ts";
import { historyMemory, memoryIndex, readMemory, searchMemory } from "./retrieval.ts";
import { memorySourceCache } from "./source-cache.ts";
import { memorySearchOutputSchema } from "./search-output.ts";
import { editMemory, MemoryWriteError, retireMemory, reviewMemory, type WriteReceipt, writeMemory } from "./store.ts";
import {
	MEMORY_REVIEW_GUIDELINES,
	MEMORY_SEARCH_GUIDELINES,
	MEMORY_TOOL_DESCRIPTIONS,
	MEMORY_WRITE_GUIDELINES,
	memoryHistoryText,
	memoryMutationResult,
	memoryReadText,
	memorySearchText,
	memoryToolArguments,
} from "./tool-contract.ts";

async function mutation(root: string, signal: AbortSignal | undefined, operation: () => WriteReceipt) {
	const abortedBeforeExecution = signal?.aborted;
	try {
		const details = await withFileMutationQueue(join(root, ".memory-write.lock"), async () => operation());
		return memoryMutationResult(details);
	} catch (error) {
		if (abortedBeforeExecution || !(error instanceof MemoryWriteError)) throw error;
		return { isError: true, content: [{ type: "text" as const, text: error.message }], details: error.receipt };
	}
}

export default function memory(pi: ExtensionAPI): void {
	const configuration = () => readMemoryConfiguration({ agentDir: getAgentDir() });
	const configuredRoot = () => requireMemoryRoot(configuration());
	/** The private default reads as an empty corpus until a write creates it. */
	const readableRoot = (): [string, boolean] => {
		const config = configuration();
		return [requireMemoryRoot(config), config.mode === "private"];
	};
	registerProactive(pi, () => {
		const { dir, proactive } = configuration();
		return { dir, proactive: dir !== undefined && proactive };
	});
	const disposeSettings = publishSettings(pi.events, { agentDir: getAgentDir() });
	pi.on("session_shutdown", () => {
		disposeSettings();
		memorySourceCache.clear();
	});
	const displays = new Map(toolDisplay().tools.map((tool) => [tool.name, tool]));
	const registerTool: ExtensionAPI["registerTool"] = (tool) => {
		pi.registerTool({ ...tool, ...displays.get(tool.name) });
	};
	pi.events.emit(
		"durable:contribution",
		createMemoryContribution(fileURLToPath(import.meta.url), pi.events, disposeSettings),
	);
	let index: Promise<string | undefined> | undefined;
	const resetIndex = () => {
		index = undefined;
	};
	pi.on("session_start", resetIndex);
	pi.on("session_compact", resetIndex);
	pi.on("before_agent_start", async (event, ctx) => {
		delete event.systemPromptOptions.sections.memory_index;
		if (index === undefined) {
			const config = configuration();
			index = memoryIndex(config.dir, ctx.signal, config.proactive, ctx.cwd, config.mode === "private");
		}
		const pending = index;
		const section = await pending;
		if ((section === undefined || ctx.signal?.aborted) && index === pending) resetIndex();
		if (section !== undefined) event.systemPromptOptions.sections.memory_index = section;
	});
	registerTool({
		name: "memory_search",
		label: "Memory search",
		description: MEMORY_TOOL_DESCRIPTIONS.search,
		promptGuidelines: [...MEMORY_SEARCH_GUIDELINES],
		...memoryToolArguments.search,
		outputSchema: memorySearchOutputSchema,
		async execute(_id, args: Static<typeof memoryToolArguments.search.parameters>, signal) {
			const [root, empty] = readableRoot();
			const details = await searchMemory(root, args, signal, empty);
			return {
				content: [{ type: "text", text: memorySearchText(details) }],
				details,
				structuredContent: details as JsonObject,
			};
		},
	});
	registerTool({
		name: "memory_read",
		label: "Memory read",
		description: MEMORY_TOOL_DESCRIPTIONS.read,
		...memoryToolArguments.read,
		async execute(_id, args: Static<typeof memoryToolArguments.read.parameters>, signal) {
			const [root, empty] = readableRoot();
			const details = await readMemory(root, args, signal, empty);
			return { content: [{ type: "text", text: memoryReadText(details) }], details };
		},
	});
	registerTool({
		name: "memory_history",
		label: "Memory history",
		description: MEMORY_TOOL_DESCRIPTIONS.history,
		...memoryToolArguments.history,
		async execute(_id, args: Static<typeof memoryToolArguments.history.parameters>, signal) {
			const [root, empty] = readableRoot();
			const details = await historyMemory(root, args, signal, empty);
			return { content: [{ type: "text", text: memoryHistoryText(details) }], details };
		},
	});
	registerTool({
		name: "memory_write",
		label: "Memory write",
		description: MEMORY_TOOL_DESCRIPTIONS.write,
		promptGuidelines: [...MEMORY_WRITE_GUIDELINES],
		...memoryToolArguments.write,
		async execute(_id, args: Static<typeof memoryToolArguments.write.parameters>, signal) {
			const root = configuredRoot();
			return mutation(root, signal, () => writeMemory(root, args, signal));
		},
	});
	registerTool({
		name: "memory_edit",
		label: "Memory edit",
		description: MEMORY_TOOL_DESCRIPTIONS.edit,
		...memoryToolArguments.edit,
		async execute(_id, args: Static<typeof memoryToolArguments.edit.parameters>, signal) {
			const root = configuredRoot();
			return mutation(root, signal, () => editMemory(root, args, signal));
		},
	});
	registerTool({
		name: "memory_review",
		label: "Memory review",
		description: MEMORY_TOOL_DESCRIPTIONS.review,
		promptGuidelines: [...MEMORY_REVIEW_GUIDELINES],
		...memoryToolArguments.review,
		async execute(_id, args: Static<typeof memoryToolArguments.review.parameters>, signal) {
			const root = configuredRoot();
			return mutation(root, signal, () => reviewMemory(root, args, signal));
		},
	});
	registerTool({
		name: "memory_retire",
		label: "Memory retire",
		description: MEMORY_TOOL_DESCRIPTIONS.retire,
		...memoryToolArguments.retire,
		async execute(_id, args: Static<typeof memoryToolArguments.retire.parameters>, signal) {
			const root = configuredRoot();
			return mutation(root, signal, () => retireMemory(root, args, signal));
		},
	});
	const publishDisplay = () => pi.events.emit("harness:tool-display:publish", toolDisplay());
	pi.events.on("harness:tool-display:request", (request) => {
		if (typeof request === "object" && request !== null && "version" in request && request.version === 1) {
			publishDisplay();
		}
	});
	publishDisplay();
}
