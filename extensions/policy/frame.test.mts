import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { Frame } from "./frame.ts";
import { viewTheme } from "./view-fixture.mts";

initTheme("dark");
setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));

function makeFrame(open: ConstructorParameters<typeof Frame>[0]["open"]) {
	return new Frame({
		theme: viewTheme,
		target: { id: "session", label: "This session" },
		rows: (expanded) => (expanded ? 20 : 14),
		expandKey: "ctrl+o",
		requestRender: () => {},
		close: () => {},
		open,
	});
}

const screen = (frame: Frame, width = 120) => frame.render(width).map(stripVTControlCharacters);

function click(frame: Frame, x: number, y: number, width: number, height: number, fields: Partial<TuiMouseEvent> = {}) {
	return frame.handleMouse({
		type: "click",
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height,
		shift: false,
		alt: false,
		ctrl: false,
		...fields,
	});
}

test("the view owns a claimed key; its action moves to More without that key", () => {
	const ran: string[] = [];
	const frame = makeFrame(() => ({
		title: "Policy",
		render: () => [],
		keys: () => [{ keys: ["r"], label: "read" }],
		handleInput: (data) => {
			ran.push(data);
			return true;
		},
		actions: () => [{ id: "change", label: "Change rules", key: "r", primary: true, run: () => ran.push("action") }],
	}));
	const row = screen(frame).at(-1) ?? "";
	assert.match(row, /r read/);
	assert.doesNotMatch(row, /r change rules/);
	const x = row.indexOf("r read");
	assert.equal(click(frame, x, 13, 120, 14, { type: "press" }), undefined);
	assert.equal(click(frame, x, 13, 119, 14), undefined);
	click(frame, x, 13, 120, 14);
	frame.handleInput("r");
	assert.deepEqual(ran, ["r", "r"]);
	frame.handleInput("x");
	const menu = screen(frame).join("\n");
	assert.match(menu, /Change rules/);
	assert.doesNotMatch(menu, /r\s+Change rules/);
	frame.handleInput("\r");
	assert.deepEqual(ran, ["r", "r", "action"]);
	frame.handleInput("\u000f");
	assert.equal(screen(frame).length, 20, "the Pi expand binding expands the frame");
});

test("the More shortcut accepts plain, Kitty and xterm input but not Ctrl or Alt", () => {
	for (const data of ["x", "\u001b[120u", "\u001b[27;1;120~"]) {
		const frame = makeFrame(() => ({
			title: "Policy",
			render: () => [],
			handleInput: () => false,
			actions: () => [{ id: "change", label: "Change rules", run: () => assert.fail("action ran") }],
		}));
		screen(frame);
		for (const modified of ["\u001b[120;5u", "\u001b[27;3;120~"]) {
			frame.handleInput(modified);
			assert.doesNotMatch(screen(frame).at(-1) ?? "", /esc close menu/u, JSON.stringify(modified));
		}
		frame.handleInput(data);
		assert.match(screen(frame).at(-1) ?? "", /esc close menu/u, JSON.stringify(data));
	}
});
