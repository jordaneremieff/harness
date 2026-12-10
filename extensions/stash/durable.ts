import type * as Durable from "@earendil-works/pi-durable";
import { publishSettings, type SettingsBus } from "./settings.ts";
import {
	CompleteParams,
	DESCRIPTIONS,
	GUIDANCE,
	ListParams,
	ReadParams,
	runComplete,
	runList,
	runRead,
	runWrite,
	WriteParams,
} from "./tools.ts";

interface StashDurableHost {
	readonly durable: typeof Durable;
	readonly cwd: string;
	readonly agentDir: string;
	readonly storageId: string;
	onClose(dispose: () => void | Promise<void>): void;
}

/** The Durable form: the same tools over the same stores, without pickup or capacity notices. */
export function stashContribution(source: string, bus: SettingsBus, stopFactorySettings: () => void) {
	return {
		name: "stash",
		source,
		create(host: StashDurableHost): Durable.Extension {
			stopFactorySettings();
			host.onClose(publishSettings(bus, { agentDir: host.agentDir }));
			const tool = (
				name: string,
				description: string,
				parameters: Parameters<typeof host.durable.defineTool>[0]["parameters"],
				replay: "safe" | "unsafe",
				run: (input: never) => Promise<{ text: string }>,
			) =>
				host.durable.defineTool({
					name,
					description,
					parameters,
					replay,
					async execute(input) {
						return { output: [{ type: "text", text: (await run(input as never)).text }] };
					},
				});
			const { agentDir } = host;
			return host.durable.defineExtension({
				name: "stash",
				namespace: { name: "stash", description: "List, read and complete session handovers and checkpoints" },
				tools: [
					// An interrupted write may have published; list before writing again.
					tool("stash_write", DESCRIPTIONS.write, WriteParams as never, "unsafe", (input) =>
						runWrite(agentDir, input, { project: host.cwd, sessionId: host.storageId }),
					),
					{
						...tool("stash_list", DESCRIPTIONS.list, ListParams as never, "safe", (input) => runList(agentDir, input)),
						deferred: true,
					},
					{
						...tool("stash_read", DESCRIPTIONS.read, ReadParams as never, "safe", (input) => runRead(agentDir, input)),
						deferred: true,
					},
					{
						...tool("stash_complete", DESCRIPTIONS.complete, CompleteParams as never, "unsafe", (input) =>
							runComplete(agentDir, input),
						),
						deferred: true,
					},
				],
				sections: [host.durable.section("stash", () => GUIDANCE)],
			});
		},
	};
}
