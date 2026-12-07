import { join } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { Static } from "@earendil-works/pi-schema";
import { entryContext, recallMemory } from "./access.ts";
import type { EpisodeInput } from "./episode.ts";
import { addEpisode } from "./episodes.ts";
import { historyMemory, readMemory, searchMemory } from "./retrieval.ts";
import { readMemoryConfiguration, requireMemoryRoot } from "./settings.ts";
import {
	memoryAddText,
	memoryHistoryText,
	memoryReadText,
	memoryRecallText,
	memorySearchText,
	type memoryToolArguments,
	recallView,
} from "./tool-contract.ts";

export type MemoryArguments<T extends keyof typeof memoryToolArguments> = Static<
	(typeof memoryToolArguments)[T]["parameters"]
>;

export function memoryTools(agentDir: () => string) {
	const configuration = () => readMemoryConfiguration({ agentDir: agentDir() });
	const readableRoot = (): [root: string, allowUninitialised: boolean] => {
		const config = configuration();
		return [requireMemoryRoot(config), config.mode === "private"];
	};
	return {
		async recall(args: MemoryArguments<"recall">, signal?: AbortSignal) {
			const [root, empty] = readableRoot();
			const details = await recallMemory(root, args, signal, empty);
			return { text: memoryRecallText(details), details };
		},
		async add(args: EpisodeInput, contributor: string, signal?: AbortSignal) {
			const root = requireMemoryRoot(configuration());
			const entry = await withFileMutationQueue(join(root, ".memory-write.lock"), async () => {
				signal?.throwIfAborted();
				return addEpisode(root, args, contributor, signal);
			});
			return { text: memoryAddText(entry), details: { ...entry } };
		},
		async search(args: MemoryArguments<"search">, signal?: AbortSignal) {
			const [root, empty] = readableRoot();
			const details = await searchMemory(root, args, signal, empty);
			return { text: memorySearchText(details), details };
		},
		async read(args: MemoryArguments<"read">, signal?: AbortSignal) {
			const [root, empty] = readableRoot();
			const account = await readMemory(root, args, signal, empty);
			const qualifications =
				account.source === "contract" ? undefined : await entryContext(root, args.slug, signal, empty);
			if (qualifications === undefined) return { text: memoryReadText(account), details: account };
			const entry = "evidence" in qualifications ? recallView(qualifications) : qualifications;
			return {
				text: memoryReadText({ ...account, entryContext: entry }),
				details: { ...account, entryContext: qualifications },
			};
		},
		async history(args: MemoryArguments<"history">, signal?: AbortSignal) {
			const [root, empty] = readableRoot();
			const details = await historyMemory(root, args, signal, empty);
			return { text: memoryHistoryText(details), details };
		},
	};
}
