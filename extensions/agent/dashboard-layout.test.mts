import assert from "node:assert/strict";
import { it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { dashboardRows } from "./dashboard.ts";
import { dashboardHeading, fitLine, listBlock } from "./dashboard-layout.ts";
import { theme } from "./dashboard-test-fixture.mts";

/** Visible text: styling and the zero-width cursor markers removed, so columns match the screen. */
const visible = (lines: string[]) =>
	lines.map((line) => stripVTControlCharacters(line.replace(/\x1b_[^\x07]*\x07/g, "")));

it("line fitting preserves truncation and padding for styled and Unicode text", () => {
	const hyperlink = "\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\";
	const cases: Array<[string, number[]]> = [
		["\x1b[31mstyled row\x1b[0m", [5, 15]],
		[`${hyperlink}${CURSOR_MARKER}`, [3, 8]],
		["界e\u0301🙂", [2, 8]],
		["a\tb", [1, 5]],
		["x".repeat(4097), [80]],
	];
	for (const [text, widths] of cases)
		for (const width of widths) {
			const value = truncateToWidth(text, Math.max(1, width), "…");
			assert.equal(
				fitLine(text, width),
				value + " ".repeat(Math.max(0, width - visibleWidth(value))),
				`width ${width}, length ${text.length}`,
			);
		}
});

/** The target header state follows its left-aligned name on the same row. */
it("ordinary Pi's row share keeps room for the transcript and has a ten-row minimum", () => {
	for (const [rows, regular, expanded] of [
		[8, 10, 10],
		[17, 10, 13],
		[18, 11, 14],
		[44, 26, 40],
	]) {
		assert.equal(dashboardRows(rows, false), regular, `${rows} rows, regular`);
		assert.equal(dashboardRows(rows, true), expanded, `${rows} rows, expanded`);
	}
});

const painted = {
	...theme,
	fg: (color: string, text: string) => `\x1b[${color === "accent" ? 36 : color === "muted" ? 90 : 37}m${text}\x1b[39m`,
	bg: (color: string, text: string) => `\x1b[${color === "customMessageBg" ? 45 : 44}m${text}\x1b[49m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as Theme;

it("framed headings reserve the visible right-side position before a long title", () => {
	for (const width of [20, 60, 80, 140]) {
		const heading = dashboardHeading(`Agents > ${"界".repeat(200)}`, "2/9+", width, painted);
		assert.equal(visibleWidth(heading), width);
		const plain = stripVTControlCharacters(heading);
		assert.ok(plain.startsWith("╭─ "));
		assert.ok(plain.endsWith(" 2/9+ ╮"));
		assert.match(heading, /\x1b\[36m/);
	}
});
it("framed headings keep multiline metadata within one physical row", () => {
	for (const width of [60, 90, 120]) {
		for (const separator of ["\n", "\r\n", "\r", "\t", "\u2028", "\u2029"]) {
			const heading = dashboardHeading(`Agents > Threads > First${separator}Second`, "Frame 1", width, painted);
			const plain = stripVTControlCharacters(heading);
			assert.doesNotMatch(plain, /[\r\n\t\u2028\u2029]/);
			assert.match(plain, /First Second/);
			assert.ok(plain.endsWith(" Frame 1 ╮"));
			assert.equal(visibleWidth(heading), width);
		}
	}
});
it("a long list title truncates before the time and leaves the detail on its own row", () => {
	const title = "A very long agent name that does not fit in one list row";
	const block = listBlock(
		{ title, glyph: "○", glyphColor: "muted", detail: "model high", time: "5m ago", selected: false },
		32,
		painted,
	);
	const plain = visible(block);
	assert.match(plain[0] ?? "", /… 5m ago$/u);
	assert.equal(plain[1]?.trim(), "model high");
	assert.ok(block.every((line) => visibleWidth(line) === 32));
});
