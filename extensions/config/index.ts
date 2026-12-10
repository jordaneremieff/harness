import { fileURLToPath } from "node:url";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	getPackageDir,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import type { ConfigHost } from "./catalogue.ts";
import { EDIT_TOOL_NAME, toolDisplay } from "./display.ts";
import { doctor, doctorReport } from "./doctor.ts";
import { configContribution } from "./durable.ts";
import { ConfigBackend } from "./operations.ts";
import {
	DESCRIPTIONS,
	type EditInput,
	EditParameters,
	editDisplay,
	executeConfigTool,
	type FindInput,
	FindParameters,
	type GetInput,
	GetParameters,
	GUIDANCE,
	runEdit,
	runFind,
	runGet,
	runTools,
	type ToolsInput,
	ToolsParameters,
} from "./tools.ts";

export default function configExtension(pi: ExtensionAPI): void {
	const agentDir = getAgentDir();
	const display = toolDisplay();
	const renderer = (name: string) => display.tools.find((tool) => tool.name === name);
	pi.events.emit("durable:contribution", configContribution(fileURLToPath(import.meta.url), pi.events));

	let context: ExtensionContext | undefined;
	const host = (): ConfigHost => {
		if (!context) throw new Error("Config has no session context yet.");
		const ctx = context;
		return {
			kind: "ordinary",
			agentDir,
			cwd: ctx.cwd,
			session: ctx.sessionManager.getSessionId(),
			projectTrusted: ctx.isProjectTrusted(),
			bus: pi.events,
			env: process.env,
			pi: { version: VERSION, packageDir: getPackageDir(), configDir: CONFIG_DIR_NAME, SettingsManager },
			sessionSettings: () => pi.getSettings(),
			models: () =>
				ctx.modelRegistry.getAvailable().map((model) => ({ provider: model.provider, id: model.id, name: model.name })),
			tools: {
				all: () => pi.getAllTools(),
				active: () => pi.getActiveTools(),
				setActive: (names) => pi.setActiveTools(names),
			},
		};
	};
	const backend = new ConfigBackend(host);
	pi.on("session_start", (_event, ctx) => {
		context = ctx;
	});

	pi.registerCommand("doctor", {
		description:
			"Check Pi and harness settings for drift: rejected values, unowned keys, masked values, unknown models",
		async handler(_args, ctx) {
			context = ctx;
			const findings = doctor(backend.catalogue());
			ctx.ui.notify(doctorReport(findings), findings.length ? "warning" : "info");
		},
	});

	const configNamespace = {
		name: "config",
		description: "Inspect and edit Pi and harness settings and active tools",
	};
	const register = <T>(
		name: string,
		label: string,
		description: string,
		parameters: unknown,
		run: (input: T) => unknown,
	) =>
		pi.registerTool({
			...renderer(name),
			name,
			label,
			description,
			exposure: "deferred",
			namespace: configNamespace,
			promptGuidelines: [GUIDANCE],
			parameters: parameters as never,
			async execute(_id, input, _signal, _update, ctx) {
				context = ctx;
				return executeConfigTool(name, () => run(input as T));
			},
		});
	register<FindInput>("config_find", "Config", DESCRIPTIONS.find, FindParameters, (input) => runFind(backend, input));
	register<GetInput>("config_get", "Config", DESCRIPTIONS.get, GetParameters, (input) => runGet(backend, input));
	pi.registerTool({
		...renderer(EDIT_TOOL_NAME),
		name: EDIT_TOOL_NAME,
		label: "Config",
		description: DESCRIPTIONS.edit,
		exposure: "deferred",
		namespace: configNamespace,
		promptGuidelines: [GUIDANCE],
		parameters: EditParameters,
		async execute(_id, input: EditInput, _signal, _update, ctx) {
			context = ctx;
			return executeConfigTool(EDIT_TOOL_NAME, () => runEdit(backend, input), editDisplay);
		},
	});
	register<ToolsInput>("config_tools", "Config", DESCRIPTIONS.tools, ToolsParameters, (input) =>
		runTools(backend, input),
	);
}
