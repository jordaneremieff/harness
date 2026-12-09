import assert from "node:assert/strict";
import { it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { deferred, fixture, row, source, turn } from "./dashboard-test-fixture.mts";
import type { OwnerView } from "./panel-modules.ts";

type Fixture = ReturnType<typeof fixture>;

/** Visible text: styling and the zero-width cursor markers removed, so columns match the screen. */
const visible = (f: Fixture) =>
	f.ui.render(f.tui.terminal.columns).map((line) => stripVTControlCharacters(line.replace(/\x1b_[^\x07]*\x07/g, "")));
const shown = (f: Fixture) => visible(f).join("\n");

function press(f: Fixture, ...keys: string[]): void {
	for (const key of keys) {
		f.ui.render(f.tui.terminal.columns);
		f.ui.handleInput(key);
	}
}

function type(f: Fixture, text: string): void {
	for (const character of text) f.ui.handleInput(character);
}

/** An owner view whose label is all it shows. */
const destination = (label: string): OwnerView => ({
	key: label.toLocaleLowerCase(),
	contribution: label.toLocaleLowerCase(),
	label,
	open: () => ({ title: label, render: (width) => [label.padEnd(width)], handleInput: () => true }),
});

it("an owner-view read that finishes after Configure opened leaves the form and its staged name", async () => {
	const panels = deferred<readonly OwnerView[]>();
	const f = fixture(140, 40, source([row("one", { state: "idle", name: "Alpha" })]), { panels: () => panels.promise });
	try {
		await turn();
		await turn();
		press(f, "o");
		assert.match(shown(f), /Reading the owner views of Alpha/u);
		press(f, "c");
		await turn();
		assert.equal(f.ui.focus.inspector, "Configure");
		type(f, "Re");
		assert.match(shown(f), /Name +AlphaRe/u, "the staged name is shown");
		panels.resolve([destination("Stash")]);
		await turn();
		await turn();
		assert.equal(f.ui.focus.inspector, "Configure", "the newer form keeps the view");
		assert.match(shown(f), /Configure Alpha/u);
		assert.match(shown(f), /Name +AlphaRe/u, "the staged name survives the late read");
		assert.doesNotMatch(shown(f), /Reading the owner views|Owner views could not be read/u);
		assert.deepEqual(f.calls, [], "opening a form and a late read send nothing");
	} finally {
		f.ui.dispose();
	}
});

for (const outcome of ["resolves", "fails"] as const) {
	it(`an owner-view read that ${outcome} after the operator returns to the agent opens nothing`, async () => {
		let finish!: (opened: boolean) => void;
		const panels = new Promise<readonly OwnerView[]>((resolve, reject) => {
			finish = (opened) => (opened ? resolve([destination("Stash")]) : reject(new Error("host unavailable")));
		});
		const f = fixture(
			140,
			40,
			source([row("one", { state: "idle", name: "Alpha" }), row("two", { state: "idle", name: "Bravo" })]),
			{
				panels: () => panels,
			},
		);
		try {
			await turn();
			await turn();
			press(f, "o");
			assert.match(shown(f), /Reading the owner views of Alpha/u);
			press(f, "\x1b[B");
			assert.equal(f.state.selected, "two");
			assert.doesNotMatch(shown(f), /Reading the owner views/u, "a pending line for another target goes");
			press(f, "\x1b[A");
			assert.equal(f.state.selected, "one");
			if (outcome === "resolves") finish(true);
			else finish(false);
			await turn();
			await turn();
			assert.equal(f.ui.focus.inspector, undefined, "no inspector opens for the earlier request");
			assert.equal(f.ui.focus.region, "list");
			assert.equal(f.state.selected, "one");
			assert.doesNotMatch(shown(f), /Owner views could not be read|Reading the owner views/u);
		} finally {
			f.ui.dispose();
		}
	});
}

it("several owner views open as a list, and Open shows the chosen one alone with Escape back to the list", async () => {
	const body = (label: string): OwnerView => ({
		key: label.toLocaleLowerCase(),
		contribution: label.toLocaleLowerCase(),
		label,
		open: () => ({ title: label, render: (width) => [`${label} body`.padEnd(width)], handleInput: () => true }),
	});
	const f = fixture(140, 40, source([row("one", { state: "idle", name: "Alpha" })]), {
		panels: async () => [body("Stash"), body("Notes")],
	});
	try {
		await turn();
		await turn();
		press(f, "o");
		await turn();
		await turn();
		assert.equal(f.ui.focus.inspector, "Owner views");
		assert.match(shown(f), /Owner views of Alpha/u);
		assert.match(shown(f), /● Stash/u, "the list names each owner view");
		assert.match(shown(f), /○ Notes/u);
		assert.doesNotMatch(shown(f), /Stash body|Notes body/u, "choosing waits for Open");
		assert.match(visible(f).at(-1) ?? "", /↑↓ choose · enter open/u, "the key row shows the list's keys");
		press(f, "\x1b[B");
		assert.doesNotMatch(shown(f), /Notes body/u, "selection alone opens nothing");
		press(f, "\r");
		assert.equal(f.ui.focus.inspector, "Notes");
		assert.match(shown(f), /Notes body/u, "the chosen owner view opens");
		assert.doesNotMatch(shown(f), /Stash body|○ Stash/u, "it shows alone");
		assert.match(shown(f), /Owner views › Notes/u, "the trail names the way back");
		press(f, "\x1b");
		assert.equal(f.ui.focus.inspector, "Owner views", "Escape returns to the list");
		assert.doesNotMatch(shown(f), /Notes body/u);
		assert.deepEqual(f.calls, [], "choosing and opening an owner view send nothing");
	} finally {
		f.ui.dispose();
	}
});

it("one owner view opens alone under its own title, and Escape returns to the agent", async () => {
	const stash: OwnerView = {
		key: "stash",
		contribution: "stash",
		label: "Stash",
		open: () => ({ title: "Stashes", render: (width) => ["Stash body".padEnd(width)], handleInput: () => true }),
	};
	const f = fixture(140, 40, source([row("one", { state: "idle", name: "Alpha" })]), { panels: async () => [stash] });
	try {
		await turn();
		await turn();
		press(f, "o");
		await turn();
		await turn();
		assert.equal(f.ui.focus.inspector, "Stashes");
		assert.match(shown(f), /─ Stash ─+ +Alpha · work ─/u, "the title row names the owner view and its bound agent");
		assert.match(shown(f), /Stash body/u);
		assert.match(visible(f).at(-1) ?? "", /esc close stash/u, "the way out names the view");
		press(f, "\x1b");
		assert.equal(f.ui.focus.inspector, undefined);
		assert.deepEqual(f.calls, []);
	} finally {
		f.ui.dispose();
	}
});
