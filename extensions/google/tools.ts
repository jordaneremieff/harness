import type { Schema } from "@earendil-works/pi-schema";
import type { GoogleRuntime } from "./gws.ts";
import { errorResult, type Result, toolResult } from "./result.ts";

type ToolResult = ReturnType<typeof toolResult>;

export type ToolSpec = {
	name: string;
	label: string;
	description: string;
	parameters: Schema;
	replay: "safe" | "unsafe";
	execute: (args: unknown, runtime: GoogleRuntime, signal?: AbortSignal) => Promise<Result<unknown>>;
};

export async function invoke(
	tool: ToolSpec,
	args: unknown,
	runtime: GoogleRuntime,
	signal?: AbortSignal,
): Promise<ToolResult> {
	try {
		return toolResult(await tool.execute(args, runtime, signal));
	} catch (error) {
		return toolResult(errorResult(error));
	}
}

const takes = (tool: ToolSpec, ...names: string[]): boolean => {
	const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
	return names.some((name) => Object.hasOwn(properties, name));
};

/** Shared guidance and the tools it applies to. */
const GUIDANCE: readonly { text: string; applies(tool: ToolSpec): boolean }[] = [
	{
		text: "Use the returned cursor or offset to continue.",
		applies: (tool) => takes(tool, "cursor", "offset"),
	},
	{
		text: "After an unknown send outcome, use gmail_operation_status with the same operationId. Do not start a new send.",
		applies: (tool) => takes(tool, "operationId") && tool.name !== "gmail_operation_status",
	},
	{
		text: "Docs writes require the revisionId that docs_get returned. Google refuses a write when the document changed; read it again before another write.",
		applies: (tool) => tool.name === "docs_append" || tool.name === "docs_replace_text",
	},
];

/**
 * The description a host declares for a tool: its own text, then the shared guidance that applies to it.
 * Every tool is deferred, so its declaration carries all of its guidance and its activation changes no prompt section.
 */
export function toolDescription(tool: ToolSpec): string {
	return [tool.description, ...GUIDANCE.filter((entry) => entry.applies(tool)).map((entry) => entry.text)].join(" ");
}
