/** Inspection of and interaction with already-open Chromium-family browser sessions on macOS. */

import { fileURLToPath } from "node:url";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	ACT_PARAMETERS,
	CAPTURE_PARAMETERS,
	EVALUATE_PARAMETERS,
	GUIDELINES,
	INSPECT_PARAMETERS,
	offeredTools,
	productionDeps,
	SAVE_PARAMETERS,
	TABS_PARAMETERS,
	TOOL_TEXT,
	type ToolName,
} from "./capability.ts";
import { toolDisplay } from "./display.ts";
import { browserDurableContribution } from "./durable.ts";
import {
	type ActParams,
	type BrowserDeps,
	browserAct,
	browserCapture,
	browserEvaluate,
	browserInspect,
	browserSave,
	browserTabs,
	type CaptureParams,
	type EvaluateParams,
	type InspectParams,
	type SaveParams,
	type TabsParams,
} from "./operations.ts";
import { publishSettings } from "./settings.ts";

export default function registerBrowser(
	pi: ExtensionAPI,
	createDeps: (agentDir: string) => BrowserDeps = productionDeps,
) {
	const agentDir = getAgentDir();
	const disposeSettings = publishSettings(pi.events, { agentDir });
	pi.on("session_shutdown", disposeSettings);
	pi.events.emit(
		"durable:contribution",
		browserDurableContribution(fileURLToPath(import.meta.url), pi.events, disposeSettings),
	);
	const deps = createDeps(agentDir);
	pi.on("session_shutdown", () => deps.watchFocus?.dispose?.());
	const offered = offeredTools(deps.readAccess());
	const display = toolDisplay();
	const renderers = new Map(display.tools.map((record) => [record.name, record]));
	const publishDisplay = () => pi.events.emit("harness:tool-display:publish", display);
	const disposeDisplay = pi.events.on("harness:tool-display:request", (request) => {
		if (typeof request === "object" && request !== null && "version" in request && request.version === 1) {
			publishDisplay();
		}
	});
	pi.on("session_shutdown", disposeDisplay);
	publishDisplay();
	// Every offered tool carries the shared guidance, so whichever one a request
	// loads brings the handling constraints with it. Pi renders one copy of an
	// identical guideline, so several active browser tools add no repetition.
	const text = (name: ToolName) => ({
		...renderers.get(name),
		name,
		label: TOOL_TEXT[name].label,
		description: TOOL_TEXT[name].description,
		promptSnippet: TOOL_TEXT[name].snippet,
		promptGuidelines: [...GUIDELINES],
	});

	if (offered.has("browser_tabs")) {
		pi.registerTool({
			...text("browser_tabs"),
			exposure: "deferred",
			parameters: TABS_PARAMETERS,
			async execute(_id, params, signal) {
				return browserTabs(params as TabsParams, signal, deps);
			},
		});
	}
	if (offered.has("browser_inspect")) {
		pi.registerTool({
			...text("browser_inspect"),
			exposure: "deferred",
			parameters: INSPECT_PARAMETERS,
			async execute(_id, params, signal) {
				return browserInspect(params as InspectParams, signal, deps);
			},
		});
	}
	if (offered.has("browser_act")) {
		pi.registerTool({
			...text("browser_act"),
			exposure: "deferred",
			parameters: ACT_PARAMETERS,
			executionMode: "sequential",
			async execute(_id, params, signal) {
				return browserAct(params as ActParams, signal, deps);
			},
		});
	}
	if (offered.has("browser_evaluate")) {
		pi.registerTool({
			...text("browser_evaluate"),
			exposure: "deferred",
			parameters: EVALUATE_PARAMETERS,
			executionMode: "sequential",
			async execute(_id, params, signal) {
				return browserEvaluate(params as EvaluateParams, signal, deps);
			},
		});
	}
	if (offered.has("browser_save")) {
		pi.registerTool({
			...text("browser_save"),
			exposure: "deferred",
			parameters: SAVE_PARAMETERS,
			executionMode: "sequential",
			async execute(_id, params, signal) {
				return browserSave(params as SaveParams, signal, deps);
			},
		});
	}
	if (offered.has("browser_capture")) {
		pi.registerTool({
			...text("browser_capture"),
			exposure: "deferred",
			parameters: CAPTURE_PARAMETERS,
			async execute(_id, params, signal) {
				return browserCapture(params as CaptureParams, signal, deps);
			},
		});
	}
}
