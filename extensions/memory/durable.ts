import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type * as Durable from "@earendil-works/pi-durable";
import type { AgentSessionServices } from "@earendil-works/pi-coding-agent";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { publishSettings, readMemoryConfiguration, requireMemoryRoot, type SettingsBus } from "./settings.ts";
import { durableRecall } from "./proactive-durable.ts";
import { historyMemory, memoryIndex, readMemory, searchMemory } from "./retrieval.ts";
import { memorySourceCache } from "./source-cache.ts";
import { memorySearchOutputSchema } from "./search-output.ts";
import { editMemory, MemoryWriteError, retireMemory, reviewMemory, type WriteReceipt, writeMemory } from "./store.ts";
import {
	MEMORY_GUIDELINES,
	MEMORY_TOOL_DESCRIPTIONS,
	memoryHistoryText,
	memoryMutationText,
	memoryReadText,
	memorySearchText,
	memoryToolArguments,
} from "./tool-contract.ts";

/**
 * Native Pi Durable form of the memory extension.
 *
 * The corpus and its revision history stay outside the conversation store.
 * Task memos retain bounded discovery notices for request retries. Every tool keeps
 * the ordinary name, parameter schema, details, and execution against the configured corpus; the
 * ordinary same-process mutation queue serializes corpus writes.
 *
 * Replay classes are explicit per tool. Reads rescan current sources and
 * repeat no external effect, so they are replay-safe. Mutations publish a
 * planned set of files without a durable operation identity: a rerun after
 * process loss can refuse after a partial publication or capture history
 * again, so they stay unsafe and an interruption produces an interrupted
 * result. The model inspects the corpus before retrying.
 */

interface MemoryDurableInventory {
	readonly contributions: readonly {
		readonly name: string;
		readonly source: string;
		readonly commands: readonly { readonly name: string; readonly description: string }[];
	}[];
	readonly ordinaryOnly: readonly string[];
}

export interface MemoryDurableContributionHost {
	/** The host's pi-durable module; every pi-durable runtime value comes from it. */
	readonly durable: typeof Durable;
	readonly services: AgentSessionServices;
	readonly cwd: string;
	readonly agentDir: string;
	readonly storageId: string;
	/** The host's open Harness, available from `create()`. */
	readonly harness: Durable.Harness;
	readonly signal: AbortSignal;
	onClose(dispose: () => void | Promise<void>): void;
	readonly inventory: MemoryDurableInventory;
}

export interface MemoryDurableContribution {
	readonly name: string;
	/** Absolute path of the emitting entrypoint, resolved by the host against loaded extensions. */
	readonly source: string;
	readonly display: { readonly version: 1; readonly entry: "./display.ts"; readonly export: "toolDisplay" };
	create(host: MemoryDurableContributionHost): Durable.Extension | Promise<Durable.Extension>;
}

const INDEX_CONVERSATION_LIMIT = 64;

/** Model-facing usage guidance as one section, because Durable tools carry no promptGuidelines. */
function memoryGuidance(): string {
	return MEMORY_GUIDELINES.map((line) => `- ${line}`).join("\n");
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
			const { defineExtension, defineTool, section } = host.durable;
			const configuration = () => readMemoryConfiguration({ agentDir: host.agentDir });
			const configuredRoot = () => requireMemoryRoot(configuration());
			/** The private default reads as an empty corpus until a write creates it. */
			const readableRoot = (): [string, boolean] => {
				const config = configuration();
				return [requireMemoryRoot(config), config.mode === "private"];
			};
			const recallConfiguration = () => {
				const { dir, proactive } = configuration();
				return { dir, proactive: dir !== undefined && proactive };
			};
			const noticeAudit = host.durable.defineDoc<{ recorded: Record<string, true> }>({
				kind: "memory.notice-audit",
				version: 1,
				scope: "task",
				checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 31,
				initial: () => ({ recorded: {} }),
			});
			const indexes = new Map<Durable.ConversationId, Promise<string | undefined>>();
			let observation: Durable.CommitObservation | undefined;
			host.onClose(() => observation?.detach());
			const retryIndex = (text: string | undefined, signal: AbortSignal | undefined) =>
				text === undefined || signal?.aborted === true;
			// Invalidate on the committed compaction marker, not when compaction starts.
			const observeCompaction = () => {
				observation ??= host.harness.observeCommits({
					advance({ changes }) {
						for (const change of changes) {
							if (change.type === "entry" && change.value.head !== undefined) {
								indexes.delete(change.value.conversationId);
							}
						}
					},
					end() {},
				});
			};
			const indexSection = async (input: Durable.PromptInput, context: Context) => {
				observeCompaction();
				const id = input.conversationId;
				const existing = indexes.get(id);
				if (existing !== undefined) {
					indexes.delete(id);
					indexes.set(id, existing);
					return existing;
				}
				const config = configuration();
				const pending = memoryIndex(
					config.dir,
					context.abortSignal,
					config.proactive,
					input.agent.cwd ?? host.cwd,
					config.mode === "private",
				);
				indexes.set(id, pending);
				if (indexes.size > INDEX_CONVERSATION_LIMIT) {
					const oldest = indexes.keys().next().value;
					if (oldest !== undefined) indexes.delete(oldest);
				}
				const text = await pending;
				if (retryIndex(text, context.abortSignal) && indexes.get(id) === pending) indexes.delete(id);
				return text;
			};
			// The ordinary memory_search returns the page as both details and structuredContent.
			const searchResult = (details: Record<string, unknown>) => {
				const structured = details as Durable.JsonObject;
				return {
					output: [{ type: "text" as const, text: memorySearchText(details) }],
					structuredOutput: structured,
					details: structured,
				};
			};
			// The other ordinary reads return the page as details only.
			const plainResult = (text: string, details: Record<string, unknown>) => ({
				output: [{ type: "text" as const, text }],
				details: details as Durable.JsonObject,
			});
			const mutation = async (
				root: string,
				api: Durable.ToolExecutionApi,
				context: Context,
				operation: () => WriteReceipt,
			) => {
				try {
					const details = await withFileMutationQueue(join(root, ".memory-write.lock"), async () => operation());
					return {
						output: [{ type: "text" as const, text: memoryMutationText(details) }],
						details: { ...details },
					};
				} catch (error) {
					if (error instanceof MemoryWriteError && !context.abortSignal?.aborted) {
						// Report the receipt without replacing the thrown error that fails the task.
						await api.details({ ...error.receipt }, context).catch(() => {});
					}
					throw error;
				}
			};
			const searchTool = defineTool({
				name: "memory_search",
				description: MEMORY_TOOL_DESCRIPTIONS.search,
				...memoryToolArguments.search,
				structuredOutputSchema: memorySearchOutputSchema,
				replay: "safe",
				execute: async (args, _api, context) => {
					const [root, empty] = readableRoot();
					const details = await searchMemory(root, args, context.abortSignal, empty);
					return searchResult(details);
				},
			});
			return defineExtension({
				name: "memory",
				hooks: [
					host.durable.hook(
						host.durable.GenerationTask,
						durableRecall(recallConfiguration, async (occurrence, data, api, context) => {
							await host.harness.commit(async (tx) => {
								const audit = await tx.doc(noticeAudit, api.taskId);
								if (Object.hasOwn(audit.recorded, occurrence)) return;
								await tx.appendEntry(api.conversationId, { kind: "memory.notice", data });
								audit.recorded[occurrence] = true;
							}, context);
						}),
					),
				],
				sections: [section("memory", () => memoryGuidance()), section("memory_index", indexSection)],
				tools: [
					searchTool,
					defineTool({
						name: "memory_read",
						description: MEMORY_TOOL_DESCRIPTIONS.read,
						...memoryToolArguments.read,
						replay: "safe",
						execute: async (args, _api, context) => {
							const [root, empty] = readableRoot();
							const details = await readMemory(root, args, context.abortSignal, empty);
							return plainResult(memoryReadText(details), details);
						},
					}),
					defineTool({
						name: "memory_history",
						description: MEMORY_TOOL_DESCRIPTIONS.history,
						...memoryToolArguments.history,
						replay: "safe",
						execute: async (args, _api, context) => {
							const [root, empty] = readableRoot();
							const details = await historyMemory(root, args, context.abortSignal, empty);
							return plainResult(memoryHistoryText(details), details);
						},
					}),
					defineTool({
						name: "memory_write",
						description: MEMORY_TOOL_DESCRIPTIONS.write,
						...memoryToolArguments.write,
						replay: "unsafe",
						execute: async (args, api, context) => {
							const root = configuredRoot();
							return mutation(root, api, context, () => writeMemory(root, args, context.abortSignal));
						},
					}),
					defineTool({
						name: "memory_edit",
						description: MEMORY_TOOL_DESCRIPTIONS.edit,
						...memoryToolArguments.edit,
						replay: "unsafe",
						execute: async (args, api, context) => {
							const root = configuredRoot();
							return mutation(root, api, context, () => editMemory(root, args, context.abortSignal));
						},
					}),
					defineTool({
						name: "memory_review",
						description: MEMORY_TOOL_DESCRIPTIONS.review,
						...memoryToolArguments.review,
						replay: "unsafe",
						execute: async (args, api, context) => {
							const root = configuredRoot();
							return mutation(root, api, context, () => reviewMemory(root, args, context.abortSignal));
						},
					}),
					defineTool({
						name: "memory_retire",
						description: MEMORY_TOOL_DESCRIPTIONS.retire,
						...memoryToolArguments.retire,
						replay: "unsafe",
						execute: async (args, api, context) => {
							const root = configuredRoot();
							return mutation(root, api, context, () => retireMemory(root, args, context.abortSignal));
						},
					}),
				],
			});
		},
	};
}
