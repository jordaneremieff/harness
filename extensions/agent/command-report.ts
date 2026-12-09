/**
 * A typed /agent command's multi-line report in the editor slot of the interactive terminal. Nothing
 * is sent to chat or retained as a message; Escape closes it.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Inspector } from "./inspector.ts";
import { ReaderView } from "./view-reader.ts";
import { plainLine, plainText } from "./view-text.ts";

export async function showAgentCommandReport(ctx: ExtensionContext, action: string, report: string): Promise<void> {
	const title = `/agent ${plainLine(action)}`;
	const content = plainText(report);
	await ctx.ui.custom<void>(
		(tui, theme, _keys, done) =>
			new Inspector({
				theme,
				target: { id: ctx.sessionManager.getSessionId(), label: title },
				title,
				open: (host) => new ReaderView(title, host, () => content),
				rows: () => Math.max(4, Math.floor(tui.terminal.rows / 2)),
				requestRender: () => tui.requestRender(),
				close: () => done(),
			}),
	);
}
