import { fileURLToPath } from "node:url";
import type { JsonObject } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { toolDisplay } from "./display.ts";
import { createMemoryContribution } from "./durable.ts";
import { memoryTools, type MemoryArguments } from "./host-tools.ts";
import { memorySearchOutputSchema } from "./search-output.ts";
import { publishSettings } from "./settings.ts";
import { memorySourceCache } from "./source-cache.ts";
import { MEMORY_TOOL_DESCRIPTIONS, memoryToolArguments } from "./tool-contract.ts";

function ordinaryResult<T>({ text, details }: { text: string; details: T }) {
	return { content: [{ type: "text" as const, text }], details };
}

export default function memory(pi: ExtensionAPI): void {
	const tools = memoryTools(getAgentDir);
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
	registerTool({
		name: "memory_recall",
		label: "Memory recall",
		description: MEMORY_TOOL_DESCRIPTIONS.recall,
		...memoryToolArguments.recall,
		async execute(_id, args: MemoryArguments<"recall">, signal) {
			return ordinaryResult(await tools.recall(args, signal));
		},
	});
	registerTool({
		name: "memory_add",
		label: "Memory add",
		description: MEMORY_TOOL_DESCRIPTIONS.add,
		...memoryToolArguments.add,
		async execute(_id, args: MemoryArguments<"add">, signal, _update, ctx) {
			const sessionId = ctx.sessionManager.getSessionId();
			return ordinaryResult(await tools.add(args, `ordinary:${sessionId}`, signal));
		},
	});
	registerTool({
		name: "memory_search",
		label: "Memory search",
		description: MEMORY_TOOL_DESCRIPTIONS.search,
		...memoryToolArguments.search,
		outputSchema: memorySearchOutputSchema,
		async execute(_id, args: MemoryArguments<"search">, signal) {
			const result = ordinaryResult(await tools.search(args, signal));
			return { ...result, structuredContent: result.details as JsonObject };
		},
	});
	registerTool({
		name: "memory_read",
		label: "Memory read",
		description: MEMORY_TOOL_DESCRIPTIONS.read,
		...memoryToolArguments.read,
		async execute(_id, args: MemoryArguments<"read">, signal) {
			return ordinaryResult(await tools.read(args, signal));
		},
	});
	registerTool({
		name: "memory_history",
		label: "Memory history",
		description: MEMORY_TOOL_DESCRIPTIONS.history,
		...memoryToolArguments.history,
		async execute(_id, args: MemoryArguments<"history">, signal) {
			return ordinaryResult(await tools.history(args, signal));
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
