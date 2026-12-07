import type * as Durable from "@earendil-works/pi-durable";
import { memoryTools } from "./host-tools.ts";
import { memorySearchOutputSchema } from "./search-output.ts";
import { publishSettings, type SettingsBus } from "./settings.ts";
import { memorySourceCache } from "./source-cache.ts";
import { MEMORY_TOOL_DESCRIPTIONS, memoryToolArguments } from "./tool-contract.ts";

export interface MemoryDurableContributionHost {
	/** The host's pi-durable module; every pi-durable runtime value comes from it. */
	readonly durable: typeof Durable;
	readonly agentDir: string;
	readonly storageId: string;
	onClose(dispose: () => void | Promise<void>): void;
}

export interface MemoryDurableContribution {
	readonly name: string;
	/** Absolute path of the emitting entrypoint, resolved by the host against loaded extensions. */
	readonly source: string;
	readonly display: { readonly version: 1; readonly entry: "./display.ts"; readonly export: "toolDisplay" };
	create(host: MemoryDurableContributionHost): Durable.Extension | Promise<Durable.Extension>;
}

function durableResult({ text, details }: { text: string; details: Record<string, unknown> }) {
	return { output: [{ type: "text" as const, text }], details: details as Durable.JsonObject };
}

export function createMemoryContribution(
	source: string,
	bus: SettingsBus,
	disposeOrdinarySettings: () => void,
): MemoryDurableContribution {
	return {
		name: "memory",
		source,
		display: { version: 1, entry: "./display.ts", export: "toolDisplay" },
		create(host) {
			disposeOrdinarySettings();
			host.onClose(publishSettings(bus, { agentDir: host.agentDir }));
			host.onClose(() => memorySourceCache.clear());
			const { defineExtension, defineTool } = host.durable;
			const tools = memoryTools(() => host.agentDir);
			return defineExtension({
				name: "memory",
				tools: [
					defineTool({
						name: "memory_recall",
						description: MEMORY_TOOL_DESCRIPTIONS.recall,
						...memoryToolArguments.recall,
						replay: "safe",
						execute: async (args, _api, context) => durableResult(await tools.recall(args, context.abortSignal)),
					}),
					defineTool({
						name: "memory_add",
						description: MEMORY_TOOL_DESCRIPTIONS.add,
						...memoryToolArguments.add,
						replay: "unsafe",
						execute: async (args, api, context) =>
							durableResult(
								await tools.add(args, `durable:${host.storageId}:${api.conversationId}`, context.abortSignal),
							),
					}),
					defineTool({
						name: "memory_search",
						description: MEMORY_TOOL_DESCRIPTIONS.search,
						...memoryToolArguments.search,
						structuredOutputSchema: memorySearchOutputSchema,
						replay: "safe",
						execute: async (args, _api, context) => {
							const result = durableResult(await tools.search(args, context.abortSignal));
							return { ...result, structuredOutput: result.details };
						},
					}),
					defineTool({
						name: "memory_read",
						description: MEMORY_TOOL_DESCRIPTIONS.read,
						...memoryToolArguments.read,
						replay: "safe",
						execute: async (args, _api, context) => durableResult(await tools.read(args, context.abortSignal)),
					}),
					defineTool({
						name: "memory_history",
						description: MEMORY_TOOL_DESCRIPTIONS.history,
						...memoryToolArguments.history,
						replay: "safe",
						execute: async (args, _api, context) => durableResult(await tools.history(args, context.abortSignal)),
					}),
				],
			});
		},
	};
}
