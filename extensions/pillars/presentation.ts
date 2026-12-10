import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult, KeybindingHints, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { AccessError, AccessPage } from "./access.ts";
import type { UsageReport } from "./usage.ts";

interface RenderContext extends Partial<KeybindingHints> {
	isError?: boolean;
	expanded?: boolean;
}

export function displayText(text: string): string {
	return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, (character) =>
		character === "\n" || character === "\t" ? character : "",
	);
}

export const oneLine = (text: string) => displayText(text).replace(/\s+/gu, " ").trim();

export function clipRow(line: string, width: number): string {
	return truncateToWidth(line, Math.max(0, width), "…").replace(
		/\x1b\[0m…\x1b\[0m$/u,
		"…\x1b[22;23;24;25;27;28;29;39m",
	);
}

export function disclosureHint(theme: Theme, keys: Partial<KeybindingHints>, hidden = 0, clickable = true): string {
	const key = keys.keyText?.("app.tools.expand");
	if (!key && !clickable) return "";
	const action = key
		? (keys.keyHint?.("app.tools.expand", "to expand") ?? theme.fg("dim", key) + theme.fg("muted", " to expand"))
		: theme.fg("muted", "click to expand");
	return (
		theme.fg("muted", `... (${hidden ? `${hidden} more line${hidden === 1 ? "" : "s"}, ` : ""}`) +
		action +
		theme.fg("muted", ")")
	);
}

function textFromResult(result: AgentToolResult<unknown>): string {
	const part = result.content.find((block) => block.type === "text");
	return part && "text" in part ? part.text : "";
}

function summarizeAccessCall(args: Record<string, unknown> | undefined): string {
	if (!args || Object.keys(args).length === 0) return "inventory";
	if (typeof args.draft === "string") return "assess draft";
	if (typeof args.resource === "string") {
		const offset = typeof args.offset === "number" && args.offset > 0 ? ` @${args.offset}` : "";
		return `${oneLine(args.resource)}${offset}`;
	}
	return oneLine(JSON.stringify(args));
}

function summarizeAccessResult(result: AgentToolResult<unknown>): string {
	const details = result.details as (Partial<AccessPage> & Partial<AccessError> & { unchanged?: boolean }) | undefined;
	if (details?.schema === "pillars-source-error")
		return `${details.code ?? "error"}: ${oneLine(details.message ?? "")}`;
	if (details?.unchanged) return `inventory unchanged (${details.referenceBodyDigest?.slice(0, 12) ?? ""})`;
	if (details?.schema === "pillars-source" && details.resource) {
		return `${details.resource} (${details.endOffset ?? 0}/${details.bodyBytes ?? 0} bytes)`;
	}
	return oneLine(textFromResult(result).slice(0, 140) || "(empty)");
}

function lineComponent(line: string) {
	return {
		render: (width: number) => [clipRow(line, width)],
		invalidate() {},
	};
}

export function accessRenderers() {
	return {
		renderCall(args: Record<string, unknown>, theme: Theme, _ctx?: RenderContext) {
			return lineComponent(
				theme.fg("toolTitle", theme.bold("pillars ")) + theme.fg("muted", summarizeAccessCall(args)),
			);
		},
		renderResult(
			result: AgentToolResult<unknown>,
			options: ToolRenderResultOptions,
			theme: Theme,
			ctx?: RenderContext,
		) {
			if (options.expanded) return new Text(displayText(textFromResult(result)), 0, 0);
			const color = ctx?.isError ? "error" : "toolOutput";
			return lineComponent(theme.fg(color, summarizeAccessResult(result)));
		},
	};
}

export function usageRenderers() {
	return {
		renderCall(args: Record<string, unknown>, theme: Theme, _ctx?: RenderContext) {
			const view = typeof args?.view === "string" ? args.view : "overview";
			const days = typeof args?.windowDays === "number" ? ` (${args.windowDays}d)` : "";
			return lineComponent(theme.fg("toolTitle", theme.bold("pillars_usage ")) + theme.fg("muted", `${view}${days}`));
		},
		renderResult(
			result: AgentToolResult<unknown>,
			options: ToolRenderResultOptions,
			theme: Theme,
			ctx?: RenderContext,
		) {
			const text = displayText(textFromResult(result));
			if (options.expanded) return new Text(text, 0, 0);
			const details = result.details as Partial<UsageReport> | undefined;
			const summary =
				details?.kind === "ok"
					? `${details.view}: ${details.totalEvents} events (${details.windowDays}d)`
					: oneLine(text.split("\n")[0] ?? "(empty)");
			const color = ctx?.isError || details?.kind === "error" ? "error" : "toolOutput";
			return lineComponent(theme.fg(color, summary));
		},
	};
}
