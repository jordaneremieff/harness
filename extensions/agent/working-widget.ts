/**
 * The ordinary session's working-agents widget above the editor: one line per working agent of
 * the session's tree, nested agents indented under the agents that created them. It shows only
 * while some agent works, so an idle session keeps its editor area.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { agentDisplayName } from "./action-outcome.ts";
import type { WorkingAgent } from "./footer.ts";
import { plainLine } from "./view-text.ts";

/** Lines the widget shows before it summarises the rest. */
export const WORKING_ROWS = 4;

/** The widget's lines at `width`; empty when nothing works. */
export function workingLines(agents: readonly WorkingAgent[], width: number, theme: Pick<Theme, "fg">): string[] {
	if (!agents.length) return [];
	const shown = agents.length > WORKING_ROWS ? agents.slice(0, WORKING_ROWS - 1) : agents;
	const lines = shown.map((agent) => {
		const indent = agent.depth > 1 ? `${"  ".repeat(Math.min(agent.depth, 4) - 2)}↳ ` : "";
		const name = plainLine(agentDisplayName({ id: agent.id, name: agent.name, firstMessage: agent.firstMessage }));
		const details = [agent.model, agent.tool].filter(Boolean).map((part) => plainLine(String(part)));
		const text = `${theme.fg("muted", indent)}${theme.fg("accent", "●")} ${name}${details.length ? theme.fg("muted", ` · ${details.join(" · ")}`) : ""}`;
		return truncateToWidth(text, Math.max(1, width));
	});
	const rest = agents.length - shown.length;
	if (rest > 0)
		lines.push(truncateToWidth(theme.fg("muted", `+${rest} more working · /agent shows all`), Math.max(1, width)));
	return lines;
}

/** One value for the widget's content, so an unchanged list is not drawn again. */
export function workingKey(agents: readonly WorkingAgent[]): string {
	return JSON.stringify(agents);
}
