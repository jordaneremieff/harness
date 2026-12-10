import type * as Durable from "@earendil-works/pi-durable";
import {
	CLIPBOARD_GUIDANCE,
	COPY_DESCRIPTION,
	CopyParams,
	clipboardCopy,
	clipboardGet,
	clipboardList,
	clipboardPaste,
	clipboardRestore,
	GET_DESCRIPTION,
	GetParams,
	LIST_DESCRIPTION,
	ListParams,
	PASTE_DESCRIPTION,
	PasteParams,
	RESTORE_DESCRIPTION,
	RestoreParams,
} from "./operations.ts";
import { publishSettings, type SettingsBus } from "./settings.ts";
import { resolveClipboardDir } from "./store.ts";

/** Durable extension name; unique across contributions. */
export interface DurableContribution {
	readonly name: string;
	/** Absolute path of the emitting extension's entrypoint. */
	readonly source: string;
	/** Build the native extension for one session host; called once per host. */
	create(host: DurableContributionHost): Durable.Extension | Promise<Durable.Extension>;
}

/** The host members this contribution uses. */
export interface DurableContributionHost {
	/** The host's pi-durable module. Take every pi-durable runtime value from it. */
	readonly durable: typeof Durable;
	readonly agentDir: string;
	onClose(dispose: () => void | Promise<void>): void;
}

async function nativeResult(
	operation: Promise<{
		content: NonNullable<Durable.ToolExecutionResult["output"]>;
		details: Durable.ToolExecutionResult["details"];
	}>,
): Promise<Durable.ToolExecutionResult> {
	const { content, details } = await operation;
	return { output: content, details };
}

/** The ordinary entrypoint this contribution speaks for, as its factory resolves it. */
export function clipboardContribution(
	source: string,
	bus: SettingsBus,
	stopFactoryPublisher: () => void,
): DurableContribution {
	return {
		name: "clipboard",
		source,
		create(host) {
			stopFactoryPublisher();
			host.onClose(publishSettings(bus, { agentDir: host.agentDir }));
			const durable = host.durable;
			const storeDir = () => resolveClipboardDir(process.env, host.agentDir);
			return durable.defineExtension({
				name: "clipboard",
				namespace: { name: "clipboard", description: "Copy, paste, search, and restore macOS clipboard entries" },
				tools: [
					durable.defineTool({
						name: "clipboard_copy",
						description: COPY_DESCRIPTION,
						parameters: CopyParams,
						deferred: true,
						replay: "unsafe",
						execute: (args, _api, context) => nativeResult(clipboardCopy(storeDir(), args, context.abortSignal)),
					}),
					durable.defineTool({
						name: "clipboard_paste",
						description: PASTE_DESCRIPTION,
						parameters: PasteParams,
						deferred: true,
						replay: "safe",
						execute: (args, _api, context) => nativeResult(clipboardPaste(args, context.abortSignal)),
					}),
					durable.defineTool({
						name: "clipboard_list",
						description: LIST_DESCRIPTION,
						parameters: ListParams,
						deferred: true,
						replay: "safe",
						execute: (args, _api, context) => nativeResult(clipboardList(storeDir(), args, context.abortSignal)),
					}),
					durable.defineTool({
						name: "clipboard_get",
						description: GET_DESCRIPTION,
						parameters: GetParams,
						deferred: true,
						replay: "safe",
						execute: (args, _api, context) => nativeResult(clipboardGet(storeDir(), args, context.abortSignal)),
					}),
					durable.defineTool({
						name: "clipboard_restore",
						description: RESTORE_DESCRIPTION,
						parameters: RestoreParams,
						deferred: true,
						replay: "unsafe",
						execute: (args, _api, context) => nativeResult(clipboardRestore(storeDir(), args, context.abortSignal)),
					}),
				],
				sections: [
					durable.section("clipboard", (input) =>
						input.agent.tools.some((tool) => tool.name.startsWith("clipboard_")) ? CLIPBOARD_GUIDANCE : undefined,
					),
				],
			});
		},
	};
}
