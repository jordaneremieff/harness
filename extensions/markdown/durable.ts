import type { Context } from "@earendil-works/chord/context";
import type * as Durable from "@earendil-works/pi-durable";
import { createNativeBriefTool } from "./brief-tool.ts";
import { documentsFolderFor } from "./documents-folder.ts";
import { nativeConnection, nativeConversationConnection, nativeLive } from "./live-host.ts";
import { createNativeLiveTool, createNativeShow } from "./live-tool.ts";
import { type NativeSource, readNative, recentNative } from "./native-responses.ts";
import { paneInventory } from "./pane-state.ts";
import { type MarkdownAnswer, readPanelRequest, responsePage } from "./panel-protocol.ts";
import { createNativePublishTool, NATIVE_PUBLISH_GUIDANCE } from "./publish.ts";
import { createNativeReadTool } from "./read.ts";
import { publishSettings, readSettings, type SettingsBus } from "./settings.ts";
import { MarkdownStore } from "./store.ts";
import { writingOptions } from "./writing-config.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface MarkdownHost {
	readonly durable: typeof Durable;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storageId: string;
	readonly harness: Durable.Harness;
	onClose(dispose: () => void | Promise<void>): void;
}
export interface MarkdownCommandCall {
	readonly args: string;
	readonly data?: JsonValue;
	readonly origin?: "operator" | "model";
	readonly conversation: Durable.Conversation;
	readonly context: Context;
	readonly host: MarkdownHost;
	readonly invocationId: string;
}
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
const line = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 180);
function nativeSource(call: MarkdownCommandCall): NativeSource {
	return {
		durable: call.host.durable,
		conversation: call.conversation,
		storageId: call.host.storageId,
		cwd: call.host.cwd,
	};
}
async function published(store: MarkdownStore): Promise<Extract<MarkdownAnswer, { op: "published" }>> {
	const identity = await store.identity();
	if (!identity) return { op: "published", rows: [], root: store.root, limited: false, unreadable: 0 };
	const result = await store.list({ kind: "published" });
	return {
		op: "published",
		rows: result.documents,
		root: store.root,
		storeId: identity.storeId,
		limited: result.bounded,
		unreadable: result.unreadable,
	};
}
/** Source requests only read. A local operator separately acquires an exact-conversation live capability. */
export async function runMarkdownCommand(
	call: MarkdownCommandCall,
): Promise<string | { text: string; data: JsonValue }> {
	const source = nativeSource(call);
	const store = new MarkdownStore(readSettings({ agentDir: call.host.agentDir }).values.dir);
	if (call.data === undefined) {
		const [recent, documents] = await Promise.all([recentNative(source, call.context), published(store)]);
		return [
			`Markdown: ${recent.rows.length} recent responses (stop: ${recent.stop}, ${recent.visited} entries visited). Previews only.`,
			...recent.rows
				.slice(0, 10)
				.map((row) => `${row.entryId} · ${row.bytes} bytes · ${row.completeness.state} · ${line(row.preview)}`),
			`${documents.rows.length} published documents${documents.limited ? " (scan limit reached)" : ""}${documents.unreadable ? ` (${documents.unreadable} unreadable, not listed)` : ""}:`,
			...documents.rows
				.slice(0, 10)
				.map(
					(row) =>
						`${row.id} · revision ${row.revision}${row.standing === "kept" ? " · kept" : ""} · ${line(row.title)}`,
				),
			"Use the Markdown owner view to read a complete response or document. No model turn or window was started.",
		].join("\n");
	}
	const request = readPanelRequest(call.data);
	let answer: MarkdownAnswer;
	switch (request.op) {
		case "recent":
			answer = { op: "recent", ...(await recentNative(source, call.context)) };
			break;
		case "response":
			answer = responsePage(await readNative(source, request.entryId, call.context), request.offset);
			break;
		case "published":
			answer = await published(store);
			break;
		case "live":
			answer = { op: "live", connection: await nativeConnection(call) };
			break;
	}
	return { text: `Markdown ${answer.op}: bounded source data; no window or model turn started.`, data: json(answer) };
}
export function markdownContribution(source: string, bus: SettingsBus, stopFactoryPublisher: () => void) {
	return {
		name: "markdown",
		source,
		display: { version: 1 as const, entry: "./display.ts", export: "toolDisplay" as const },
		panel: { version: 1 as const, entry: "./operator-panel.ts", export: "operatorPanel" as const, command: "markdown" },
		commands: [
			{
				name: "markdown",
				description: "Read retained assistant responses and list published Markdown documents without a model turn",
				run: runMarkdownCommand,
			},
		],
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
