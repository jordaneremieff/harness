import type * as Durable from "@earendil-works/pi-durable";
import { calendarTools } from "./calendar.ts";
import { docsTools } from "./docs.ts";
import { driveTools } from "./drive.ts";
import { gmailTools } from "./gmail.ts";
import { RESULT_MAX_BYTES } from "./result.ts";
import { publishSettings, type SettingsBus } from "./settings.ts";
import { googleToolRuntime } from "./setup.ts";
import { sheetsTools } from "./sheets.ts";
import { slidesTools } from "./slides.ts";
import { tasksTools } from "./tasks.ts";
import { invoke, toolDescription } from "./tools.ts";

interface DurableContributionHost {
	readonly durable: typeof Durable;
	readonly agentDir: string;
	onClose(dispose: () => void | Promise<void>): void;
}

export function googleContribution(source: string, bus: SettingsBus, stopFactoryPublisher: () => void) {
	const tools = [
		...gmailTools,
		...driveTools,
		...sheetsTools,
		...calendarTools,
		...docsTools,
		...slidesTools,
		...tasksTools,
	];
	return {
		name: "google",
		source,
		create(host: DurableContributionHost): Durable.Extension {
			stopFactoryPublisher();
			host.onClose(publishSettings(bus, { agentDir: host.agentDir }));
			const runtime = googleToolRuntime(host.agentDir);
			const durable = host.durable;
			return durable.defineExtension({
				name: "google",
				namespace: {
					name: "google",
					description: "Read and manage Gmail, Drive, Calendar, Docs, Sheets, Slides, and Tasks",
				},
				tools: tools.map((tool) =>
					durable.defineTool({
						name: tool.name,
						description: toolDescription(tool),
						parameters: tool.parameters,
						replay: tool.replay,
						deferred: true,
						// The result is one line within this byte cap, so the host's output bound
						// never cuts a tool envelope.
						outputLimits: { maxBytes: RESULT_MAX_BYTES, maxLines: 2000, retain: "head" },
						execute: async (args, _api, context) => {
							const result = await invoke(tool, args, runtime, context.abortSignal);
							return { output: result.content, details: result.details, ...(result.isError ? { isError: true } : {}) };
						},
					}),
				),
			});
		},
	};
}
