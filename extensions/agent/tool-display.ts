import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

// Package contract: docs/conventions/tool-display.md. Copy this shape in each slice.
type ToolDisplayPublication = {
	version: 1;
	tools: Array<{
		name: string;
		renderCall?: ToolDefinition["renderCall"];
		renderResult?: ToolDefinition["renderResult"];
		renderShell?: ToolDefinition["renderShell"];
	}>;
};

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Renderer references are trusted extension code, but execution fields never cross this boundary. */
function display(value: unknown): ToolDisplayPublication["tools"][number] | undefined {
	if (!record(value) || typeof value.name !== "string" || value.name.length === 0) return undefined;
	const { name, renderCall, renderResult, renderShell } = value;
	if (renderCall !== undefined && typeof renderCall !== "function") return undefined;
	if (renderResult !== undefined && typeof renderResult !== "function") return undefined;
	if (renderShell !== undefined && renderShell !== "default" && renderShell !== "self") return undefined;
	if (renderCall === undefined && renderResult === undefined && renderShell === undefined) return undefined;
	return {
		name,
		...(renderCall === undefined ? {} : { renderCall: renderCall as ToolDefinition["renderCall"] }),
		...(renderResult === undefined ? {} : { renderResult: renderResult as ToolDefinition["renderResult"] }),
		...(renderShell === undefined ? {} : { renderShell }),
	};
}

/** Publish the same agent cards that own ordinary tool registration. */
export function publishToolDisplay(events: ExtensionAPI["events"], tools: ToolDisplayPublication["tools"]): void {
	const publication: ToolDisplayPublication = { version: 1, tools: tools.flatMap((tool) => display(tool) ?? []) };
	const publish = () => events.emit("harness:tool-display:publish", publication);
	events.on("harness:tool-display:request", (request) => {
		if (record(request) && request.version === 1) publish();
	});
	publish();
}
