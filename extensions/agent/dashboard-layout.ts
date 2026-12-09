import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
type Paint = Pick<Theme, "fg" | "bg" | "bold">;
export const MIN_ROSTER_COLUMNS = 32;
export const MAX_ROSTER_COLUMNS = 60;
/** Widest readable text column in the agent views. */
const READING_TEXT_MAX_COLUMNS = 100;
/**
 * Body text column of a pane: two plain margin columns, then text up to the readable maximum.
 * The pane's last column stays free for the scrollbar; unused space stays on the right.
 */
export function readingGeometry(paneWidth: number): { margin: number; textWidth: number } {
	const margin = 2;
	return { margin, textWidth: Math.max(1, Math.min(READING_TEXT_MAX_COLUMNS, paneWidth - margin - 1)) };
}
export function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.round(value)));
}
export function fitLine(text: string, width: number): string {
	const limit = Math.max(1, width);
	if (text.length <= 4096) {
		const measured = visibleWidth(text);
		if (measured <= limit) return text + " ".repeat(Math.max(0, width - measured));
	}
	const value = truncateToWidth(text, limit, "…");
	return value + " ".repeat(Math.max(0, width - visibleWidth(value)));
}
export function dashboardHeading(title: string, position: string, width: number, theme: Paint, bottom = false): string {
	const right = position ? ` ${position.replace(/\s+/g, " ").trim()} ` : "";
	const label = title
		? ` ${truncateToWidth(title.replace(/\s+/g, " ").trim(), Math.max(1, width - visibleWidth(right) - 6), "…")} `
		: "";
	const fill = "─".repeat(Math.max(0, width - visibleWidth(label) - visibleWidth(right) - 3));
	return fitLine(
		theme.fg("borderMuted", bottom ? "╰─" : "╭─") +
			theme.bold(theme.fg("accent", label)) +
			theme.fg("borderMuted", fill) +
			theme.fg("muted", right) +
			theme.fg("borderMuted", bottom ? "╯" : "╮"),
		width,
	);
}

/** The selection background from `prefix` to the right edge; the rail and glyph columns keep the pane colour. */
export function highlightRow(line: string, width: number, prefix: number, theme: Paint): string {
	// Column slices can omit closing SGR codes at the right edge.
	const background = theme.bg("selectedBg", fitLine(sliceByColumn(line, prefix, width - prefix), width - prefix));
	return `${sliceByColumn(line, 0, prefix)}${background}\x1b[0m`;
}

interface ListItem {
	readonly title: string;
	readonly glyph: string;
	readonly glyphColor: ThemeColor;
	readonly detail: string;
	/** A time at the right of the title row, or of the detail row for a long date. */
	readonly time?: string;
	readonly timeOnDetail?: boolean;
	readonly selected: boolean;
}

/** Title, detail and gap rows in the effort list. */
export const LIST_BLOCK_ROWS = 3;

export function listBlock(item: ListItem, width: number, theme: Paint): string[] {
	const rail = item.selected ? theme.fg("accent", "▌ ") : "  ";
	const time = item.time ?? "";
	const timeWidth = time ? Math.min(visibleWidth(time), Math.max(0, width - 6)) : 0;
	const onTitle = timeWidth > 0 && !item.timeOnDetail;
	const onDetail = timeWidth > 0 && item.timeOnDetail === true;
	const stamp = theme.fg("muted", truncateToWidth(time, timeWidth, ""));
	const title = truncateToWidth(
		item.title.replace(/\s+/gu, " ").trim(),
		Math.max(1, width - 4 - (onTitle ? timeWidth + 1 : 0)),
		"…",
	);
	const titleRow = `${rail}${theme.fg(item.glyphColor, `${item.glyph} `)}${theme.bold(theme.fg("text", title))}`;
	const detail = `${rail}  ${theme.fg("muted", truncateToWidth(item.detail, Math.max(1, width - 4 - (onDetail ? timeWidth + 1 : 0)), "…"))}`;
	return [
		onTitle ? `${fitLine(titleRow, width - timeWidth)}${stamp}` : titleRow,
		onDetail ? `${fitLine(detail, width - timeWidth)}${stamp}` : detail,
		"",
	].map((line) => (item.selected && line ? highlightRow(line, width, 4, theme) : fitLine(line, width)));
}
