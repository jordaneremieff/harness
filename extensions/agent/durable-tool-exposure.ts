import type { Agent, ToolRegistration } from "@earendil-works/pi-durable";

export const CODEMODE_TOOL_NAME = "codemode";
export const TOOL_SEARCH_TOOL_NAME = "tool_search";

/** A replacement can use the same name without providing the built-in's discovery or execution route. */
function offersBuiltin(agent: Agent, name: string, extension: string): boolean {
	return (
		agent.tools.some((tool) => tool.name === name) &&
		agent.extensions.findLast((item) => item.tools?.some((tool) => tool.name === name))?.name === extension
	);
}

export function offersCodemode(agent: Agent): boolean {
	return offersBuiltin(agent, CODEMODE_TOOL_NAME, "codemode");
}

export function offersToolSearch(agent: Agent): boolean {
	return offersBuiltin(agent, TOOL_SEARCH_TOOL_NAME, "tool-search");
}

/** A tool's registration exposure, independent of which deferred tools the model has loaded. */
export function isDirectRegistration(tool: ToolRegistration): boolean {
	return tool.deferred !== true && (tool.callers === undefined || tool.callers.includes("model"));
}

/** Script-only mode hides direct script-callable tools, not tools reached by model discovery. */
export function scriptOnlyHiddenTools(agent: Agent): ReadonlySet<string> {
	return new Set(agent.callable.filter(isDirectRegistration).map((tool) => tool.name));
}

/** Match Pi's skill-file reader preference using the routes available in this request. */
export function skillFileReader(agent: Agent, codemodeOnly: boolean): "read" | "bash" | "indirect" | undefined {
	const readers = ["read", "bash"] as const;
	const script = offersCodemode(agent);
	const hidden = script && codemodeOnly ? scriptOnlyHiddenTools(agent) : undefined;
	const direct = readers.find((name) => !hidden?.has(name) && agent.tools.some((tool) => tool.name === name));
	return (
		direct ??
		(script && agent.callable.some((tool) => readers.some((name) => name === tool.name)) ? "indirect" : undefined)
	);
}
