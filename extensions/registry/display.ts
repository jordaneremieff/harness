import type { AgentToolResult, Theme, ToolDefinition, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";

type ToolDisplayPublication = {
	version: 1;
	tools: Array<{
		name: string;
		renderCall?: ToolDefinition["renderCall"];
		renderResult?: ToolDefinition["renderResult"];
		renderShell?: ToolDefinition["renderShell"];
	}>;
};

function clean(value: string): string {
	return stripVTControlCharacters(value).replace(/\s+/gu, " ").trim();
}

function summarizeArgs(args: Record<string, unknown> | undefined): string {
	if (!args || Object.keys(args).length === 0) return "host summary";
	const parts: string[] = [];
	if (typeof args.kind === "string") parts.push(args.kind);
	if (typeof args.name === "string") parts.push(args.name);
	if (typeof args.search === "string") parts.push(`search=${JSON.stringify(args.search)}`);
	if (typeof args.provider === "string") parts.push(`provider=${args.provider}`);
	if (args.health === true) parts.push("health");
	if (args.detail === true) parts.push("detail");
	return clean(parts.join(" ") || JSON.stringify(args));
}

function renderRegistryCall(args: Record<string, unknown>, theme: Theme) {
	return new Text(theme.fg("toolTitle", theme.bold("registry ")) + theme.fg("muted", summarizeArgs(args)), 0, 0);
}

function renderRegistryResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context?: { isError?: boolean },
) {
	const textBlock = result.content.find((block) => block.type === "text");
	const raw = textBlock && "text" in textBlock ? textBlock.text : "";
	if (options.expanded) return new Text(stripVTControlCharacters(raw), 0, 0);
	const firstLine = clean(raw.split("\n").find((line) => line.trim().length > 0) ?? "(empty)");
	const color = context?.isError ? "error" : "toolOutput";
	return new Text(theme.fg(color, firstLine), 0, 0);
}

/** Pure renderer records for ordinary and standalone tool cards. */
export function toolDisplay(): ToolDisplayPublication {
	return {
		version: 1,
		tools: [
			{
				name: "registry",
				renderCall: renderRegistryCall as ToolDefinition["renderCall"],
				renderResult: renderRegistryResult as ToolDefinition["renderResult"],
			},
		],
	};
}
