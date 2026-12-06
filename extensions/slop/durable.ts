import type { Context } from "@earendil-works/chord/context";
import type * as Durable from "@earendil-works/pi-durable";
import { checkPrompt, checkUsage, parseCheckHint } from "./command.ts";
import {
	CHECK_DESCRIPTION,
	catalogSection,
	check,
	inspectCatalog,
	RECORD_DESCRIPTION,
	RECORD_GUIDELINES,
	record,
	VIEW_DESCRIPTION,
} from "./operations.ts";
import { publishSettings, type SettingsBus } from "./settings.ts";
import { retryCatalogLock } from "./store.ts";
import { CheckParams, RecordParams, ViewParams } from "./tool-contract.ts";
import { DurableSystemWindow } from "./window.ts";

interface Host {
	readonly durable: typeof Durable;
	readonly harness: Durable.Harness;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storageId: string;
	onClose(dispose: () => void): void;
}

const slopCommand = {
	name: "slop",
	description: "Check this conversation's work for slop with an optional hint.",
	async run(call: {
		args: string;
		origin?: "operator" | "model";
		conversation: Durable.Conversation;
		context: Context;
		invocationId: string;
	}) {
		const hint = parseCheckHint(call.args);
		if (hint === undefined) return checkUsage;
		if (call.origin !== "operator") return "Only the operator can invoke /slop check.";
		const submission = await call.conversation.submit(
			{ type: "input", content: checkPrompt(hint), requestId: `slop:${call.invocationId}`, whenBusy: "steer" },
			call.context,
		);
		return `Submitted the slop check as submission ${String(submission.id)}.`;
	},
};

export function slopContribution(source: string, bus: SettingsBus, stopOrdinaryPublications: () => void) {
	return {
		name: "slop",
		source,
		commands: [slopCommand],
		display: { version: 1, entry: "./display.ts", export: "toolDisplay" } as const,
		create(host: Host): Durable.Extension {
			const { defineExtension, defineTool, section } = host.durable;
			const options = { agentDir: host.agentDir };
			const systemWindow = new DurableSystemWindow(() => host.harness, host.onClose);
			stopOrdinaryPublications();
			host.onClose(publishSettings(bus, options));
			const result = (value: { content: { type: "text"; text: string }[]; details: Durable.JsonObject }) => ({
				output: value.content,
				details: value.details,
			});
			return defineExtension({
				name: "slop",
				sections: [
					section("slop", (input, context) => systemWindow.read(input, () => catalogSection(options), context), {
						tag: false,
					}),
					section("slop_record", ({ agent }) =>
						agent.tools.some((tool) => tool.name === "slop_record") ? RECORD_GUIDELINES.join("\n") : undefined,
					),
				],
				tools: [
					defineTool({
						name: "slop",
						description: VIEW_DESCRIPTION,
						parameters: ViewParams,
						replay: "safe",
						execute: async (args, _api, context) =>
							result(await retryCatalogLock(() => inspectCatalog(options, args), context.abortSignal)),
					}),
					defineTool({
						name: "slop_check",
						description: CHECK_DESCRIPTION,
						parameters: CheckParams,
						replay: "safe",
						execute: async (args, api, context) => {
							const agent = await api.agent(context);
							return result(await check(options, agent.cwd ?? host.cwd, args, context.abortSignal));
						},
					}),
					defineTool({
						name: "slop_record",
						description: RECORD_DESCRIPTION,
						parameters: RecordParams,
						replay: "unsafe",
						execute: async (args, api, context) => {
							const agent = await api.agent(context);
							return result(
								await retryCatalogLock(
									() =>
										record(options, args, {
											session: `${host.storageId}:${api.conversationId}`,
											model: agent.model ? `${agent.model.provider}/${agent.model.modelId}` : null,
										}),
									context.abortSignal,
								),
							);
						},
					}),
				],
			});
		},
	};
}
