import type { Context } from "@earendil-works/chord/context";
import type * as Durable from "@earendil-works/pi-durable";
import { createNativeBriefTool } from "./brief-tool.ts";
import { documentsFolderFor } from "./documents-folder.ts";
import { nativeConversationConnection, nativeLive } from "./live-host.ts";
import { createNativeLiveTool, createNativeShow } from "./live-tool.ts";
import { paneInventory } from "./pane-state.ts";
import { createNativePublishTool, NATIVE_PUBLISH_GUIDANCE } from "./publish.ts";
import { createNativeReadTool } from "./read.ts";
import { publishSettings, readSettings, type SettingsBus } from "./settings.ts";
import { MarkdownStore } from "./store.ts";
import { writingOptions } from "./writing-config.ts";

export interface MarkdownHost {
	readonly durable: typeof Durable;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storageId: string;
	readonly harness: Durable.Harness;
	onClose(dispose: () => void | Promise<void>): void;
}
export function markdownContribution(source: string, bus: SettingsBus, stopFactoryPublisher: () => void) {
	return {
		name: "markdown",
		source,
		display: { version: 1 as const, entry: "./display.ts", export: "toolDisplay" as const },
		create(host: MarkdownHost): Durable.Extension {
			stopFactoryPublisher();
			host.onClose(publishSettings(bus, { agentDir: host.agentDir }));
			const snapshot = readSettings({ agentDir: host.agentDir });
			const settings = snapshot.values;
			const writing = writingOptions(host.agentDir, snapshot);
			const store = new MarkdownStore(settings.dir);
			const live = nativeLive(host);
			const connection = async (id: Durable.ConversationId, context: Context) => {
				const conversation = await host.harness.conversation(id, context);
				if (!conversation) throw new Error("The exact invoking conversation is unavailable.");
				return nativeConversationConnection(host, conversation);
			};
			const findBridge = (conversation: string) => live.bridges.find(conversation);
			const showOptions = { store, app: settings.app, connection, cwd: host.cwd };
			return host.durable.defineExtension({
				name: "markdown",
				tools: [
					createNativeBriefTool(host, writing),
					createNativePublishTool(
						{ durable: host.durable, cwd: host.cwd, storageId: host.storageId, harness: host.harness },
						{
							store,
							app: settings.app,
							writing,
							panes: async (conversation) => paneInventory(await live.bridges.find(String(conversation))),
							show: createNativeShow(findBridge, showOptions),
						},
					),
					createNativeReadTool(host.durable, { store }),
					createNativeLiveTool(host.durable, findBridge, showOptions),
				],
				sections: [
					host.durable.section("markdown", async () => NATIVE_PUBLISH_GUIDANCE(await documentsFolderFor(host.cwd))),
				],
			});
		},
	};
}
