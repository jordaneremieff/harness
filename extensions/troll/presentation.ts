import type { KeybindingHints, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Box, MouseRegion, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ExchangeOutcome } from "./exchange.ts";

const labels: Record<ExchangeOutcome, string> = {
	answered: "Target answered",
	aborted: "Target run interrupted",
	unanswered: "Target did not answer",
	"not-run": "Target did not run the message",
	"not-started": "Target did not start a run",
	closed: "Target session closed",
	lost: "Answer connection closed",
	restarted: "Troll session restarted",
};
const localExpansion = new WeakMap<object, { global: boolean; expanded: boolean }>();

function safeText(text: string): string {
	return stripTerminalSequences(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, " ");
}

function answerText(content: string): string {
	const boundary = content.indexOf("\n\n");
	return boundary < 0 ? "" : safeText(content.slice(boundary + 2));
}

function bodyRows(rows: string[], expanded: boolean, theme: Theme): string[] {
	if (rows.length === 0) return [];
	return ["", ...(expanded ? rows : rows.slice(0, 3)).map((line) => theme.fg("customMessageText", line))];
}

function replyHint(theme: Theme, count: number, key: string): string {
	const action = key ? `${theme.fg("dim", key)} to expand` : "click to expand";
	return theme.fg("muted", `... (${count} more ${count === 1 ? "line" : "lines"}, ${action})`);
}

export const renderReply: MessageRenderer = (message, options, theme) => {
	const detail = message.details as
		| Partial<{ from: string; round: number; outcome: ExchangeOutcome; otherInputs: number; truncated: boolean }>
		| undefined;
	const label = detail?.outcome && Object.hasOwn(labels, detail.outcome) ? labels[detail.outcome] : "Round update";
	const title = `${theme.fg("customMessageLabel", theme.bold("[troll]"))} ${theme.fg("customMessageText", theme.bold(label))}`;
	const content = typeof message.content === "string" ? message.content : "";
	const body = answerText(content);
	const facts = [
		typeof detail?.from === "string" ? `from ${safeText(detail.from).replace(/\s+/gu, " ")}` : "",
		Number.isSafeInteger(detail?.round) ? `round ${detail?.round}` : "",
		detail?.otherInputs && Number.isSafeInteger(detail.otherInputs) && detail.otherInputs > 0
			? `${detail.otherInputs} other ${detail.otherInputs === 1 ? "message" : "messages"} in the target`
			: "",
	]
		.filter(Boolean)
		.join(" · ");
	const choice = localExpansion.get(message);
	if (choice && choice.global !== options.expanded) localExpansion.delete(message);
	let expanded = localExpansion.get(message)?.expanded ?? options.expanded;
	let expandable = false;
	const limit = detail?.truncated === true ? theme.fg("warning", "[Excerpt: answer limited to 64 KB]") : undefined;
	const box = new Box(options.outputPad, 1, (line) => theme.bg("customMessageBg", line));
	box.addChild(
		new MouseRegion(
			{
				render(width) {
					if (width <= 0) return [];
					const rows = body ? wrapTextWithAnsi(body, width) : [];
					expandable = rows.length > 3;
					const lines = [title];
					if (facts) lines.push(theme.fg("muted", facts));
					lines.push(...bodyRows(rows, expanded, theme));
					if (limit) lines.push(limit);
					if (!expanded && expandable)
						lines.push(replyHint(theme, rows.length - 3, options.keyText("app.tools.expand")));
					return lines.map((line) => truncateToWidth(line, width));
				},
				invalidate() {},
			},
			(event) => {
				if (!expandable || event.type !== "click" || event.button !== "left") return undefined;
				expanded = !expanded;
				localExpansion.set(message, { global: options.expanded, expanded });
				box.invalidate();
				return { handled: true };
			},
		),
	);
	return box;
};

const CALL_DISPLAY_LIMIT = 8_000;
export function renderSubmitCall(
	args: unknown,
	theme: Theme,
	context: Pick<KeybindingHints, "keyText"> & { expanded: boolean },
) {
	const { session, message } = (args ?? {}) as { session?: unknown; message?: unknown };
	const target = typeof session === "string" ? safeText(session.slice(0, 128)).replace(/\s+/gu, " ") : "";
	const body = typeof message === "string" ? message : "";
	const boundary = body.charCodeAt(CALL_DISPLAY_LIMIT - 1);
	const limitAt = boundary >= 0xd800 && boundary <= 0xdbff ? CALL_DISPLAY_LIMIT - 1 : CALL_DISPLAY_LIMIT;
	const retained = body.slice(0, limitAt);
	const excerpt = safeText(retained);
	const title = theme.fg("toolTitle", theme.bold("troll_submit"));
	const head = target ? `${title} ${theme.fg("accent", target)}` : title;
	const limit =
		retained.length < body.length
			? theme.fg("warning", `[Truncated: showing ${retained.length} of ${body.length} characters]`)
			: undefined;
	return {
		render(width: number) {
			if (width <= 0) return [];
			const rows = excerpt ? wrapTextWithAnsi(excerpt, width) : [];
			const visible = context.expanded ? rows : rows.slice(0, 5);
			const lines = [head, ...visible.map((line) => theme.fg("toolOutput", line))];
			if (limit) lines.push(limit);
			if (!context.expanded && context.keyText("app.tools.expand") && rows.length > 5)
				lines.push(replyHint(theme, rows.length - 5, context.keyText("app.tools.expand")));
			return lines.map((line) => truncateToWidth(line, width));
		},
		invalidate() {},
	};
}
