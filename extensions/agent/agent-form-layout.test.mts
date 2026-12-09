import assert from "node:assert/strict";
import { it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	CURSOR_MARKER,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { Inspector } from "./inspector.ts";
import { actionView, type AgentFormHost } from "./agent-forms.ts";
import { createDashboardState } from "./dashboard-state.ts";
import { type FormCall, fixture, formsHost, row, source, theme, turn } from "./dashboard-test-fixture.mts";
import type { AgentProfile } from "./profile-schema.ts";
import { Form } from "./view-form.ts";

initTheme("dark");
setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));

const plain = (line: string) => stripVTControlCharacters(line).trimEnd();
const TAB = "\t";
const END = "\u001b[F";

async function until(shown: () => string, pattern: RegExp, label: string): Promise<string> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const text = shown();
		if (pattern.test(text)) return text;
		await turn();
	}
	throw new Error(`the view never showed ${label}; last screen:\n${shown()}`);
}

it("the New conversation form reveals the Directory field by Tab at 60x20", async () => {
	const f = fixture(60, 20, source([row()]));
	try {
		await turn();
		await turn();
		f.ui.openNamedAction("new");
		await turn();
		const shown = () => f.ui.render(60).map(plain).join("\n");
		assert.match(shown(), /Task/, "the first field is visible");
		for (const field of ["Start as", "Preset", "Model", "Reasoning", "Name", "Handle", "Role", "Directory"]) {
			f.ui.handleInput(TAB);
			await turn();
			assert.match(shown(), new RegExp(field, "u"), `${field} is visible when it takes focus`);
		}
		const directory = f.ui.render(60).find((line) => plain(line).includes("Directory"));
		assert.ok(directory, "Directory is visible after Tab reaches it");
		assert.ok(directory.includes(CURSOR_MARKER), "and it holds the caret");
	} finally {
		f.ui.dispose();
	}
});

it("a form field click places the caret after a wide character in both full and scrolled text", () => {
	const value = "prefix-0123456789-界tail";
	for (const width of [50, 27]) {
		let changed: string | undefined;
		const frame = new Inspector({
			theme,
			target: { id: "one", label: "One" },
			title: "Edit label",
			open: (host) =>
				new Form({
					title: "Edit label",
					heading: "Change the label",
					fields: [{ kind: "text", id: "label", label: "Label", value }],
					action: { label: "Apply" },
					host,
					submit: async () => undefined,
					change: (values) => {
						changed = values.label;
					},
				}),
			rows: () => 12,
			requestRender: () => {},
			close: () => {},
		});
		const rows = frame.render(width).map(plain);
		const y = rows.findIndex((line) => line.includes("界tail"));
		assert.ok(y > 0);
		assert.equal(rows[y].includes(value), width === 50);
		const x = visibleWidth(rows[y].slice(0, rows[y].indexOf("tail")));
		frame.handleMouse({
			type: "click",
			button: "left",
			x,
			y,
			screenX: x,
			screenY: y,
			width,
			height: 12,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		});
		frame.handleInput("X");
		assert.equal(changed, value.replace("界tail", "界Xtail"));
		frame.dispose();
	}
});

it("a click edits the painted row of a scrolled multiline field even if the form clips its top", () => {
	const value = Array.from({ length: 8 }, (_, row) => `line${row}`).join("\n");
	for (const height of [12, 6]) {
		const width = 52;
		let changed: string | undefined;
		const frame = new Inspector({
			theme,
			target: { id: "one", label: "One" },
			title: "Edit notes",
			open: (host) =>
				new Form({
					title: "Edit notes",
					heading: "Change the notes",
					fields: [{ kind: "area", id: "notes", label: "Notes", value, rows: 3, hint: "Notes stay in the form" }],
					action: { label: "Apply" },
					host,
					submit: async () => undefined,
					change: (values) => {
						changed = values.notes;
					},
				}),
			rows: () => height,
			requestRender: () => {},
			close: () => {},
		});
		const rows = frame.render(width).map(plain);
		assert.equal(
			rows.some((line) => /^Notes$/.test(line)),
			height === 12,
			"the short form clips the field label",
		);
		const y = rows.findIndex((line) => line.includes(height === 12 ? "line5" : "line7"));
		assert.ok(y > 0);
		if (height === 6) {
			const hint = rows.findIndex((line) => line.includes("Notes stay in the form"));
			assert.ok(hint > y);
			assert.equal(
				frame.handleMouse({
					type: "click",
					button: "left",
					x: 3,
					y: hint,
					screenX: 3,
					screenY: hint,
					width,
					height,
					shift: false,
					alt: false,
					ctrl: false,
					clickCount: 1,
				}),
				undefined,
				"a field hit does not extend past the visible form body",
			);
		}
		const x = 3;
		frame.handleMouse({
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
			clickCount: 1,
		});
		frame.handleInput("X");
		const row = height === 12 ? "5" : "7";
		assert.equal(changed, value.replace(`line${row}`, `liXne${row}`));
		frame.dispose();
	}
});

const profile: AgentProfile = {
	identity: "storage:1",
	handle: "@history",
	name: "History expert",
	role: "Study decisions",
	expertise: "Sourced fact about a decision. ".repeat(48).trim(),
	revision: "a".repeat(64),
	updatedAt: 1,
	updatedBy: "editor",
	creator: "founder",
	model: { provider: "test", modelId: "model" },
	thinkingLevel: "high",
	cwd: "/work",
	live: false,
	requests: [],
};

it("the profile editor reveals the expertise caret at the end of a long value", async () => {
	const target = row("storage:1", { name: "Parser review" });
	const calls: FormCall[] = [];
	const host: AgentFormHost = formsHost(target, createDashboardState(), source([target]), calls, {
		profile: async (method) =>
			method === "profile-read"
				? profile
				: { outcome: "applied", deduped: false, profile: { ...profile, revision: "b".repeat(64) } },
	});
	const frame = new Inspector({
		theme,
		target: { id: target.id, label: "Parser review" },
		title: "Profile",
		open: (view) => actionView("profile", host, view),
		rows: () => 24,
		requestRender: () => {},
		close: () => {},
	});
	const raw = () => frame.render(80);
	const shown = () => raw().map(plain).join("\n");
	await until(shown, /Profile: @history/, "the profile");
	frame.render(80);
	const edit = frame.viewActions.find((action) => action.label === "Edit role or expertise");
	assert.ok(edit, "the profile offers its editor");
	edit.run();
	await until(shown, /Edit the profile of/, "the profile editor");
	frame.handleInput(TAB);
	frame.handleInput(END);
	for (let step = 0; step < 2; step++) frame.handleInput("Z");
	const lines = raw();
	assert.ok(
		lines.some((line) => plain(line).includes("ZZ") && line.includes(CURSOR_MARKER)),
		"typing at the caret is visible",
	);
	assert.ok(
		lines.some((line) => /esc cancel/.test(plain(line))),
		"the footer stays on the last row",
	);
	assert.deepEqual(
		calls.filter((call) => call.name === "profile-update"),
		[],
		"nothing was saved",
	);
});
