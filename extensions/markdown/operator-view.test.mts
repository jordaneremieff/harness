import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { Browser } from "./browser.ts";
import { Frame, keyMatches, type View, type ViewHost } from "./frame.ts";
import { type LivePane, PANE_PROTOCOL } from "./live-protocol.ts";
import { type MarkdownOperations, type MarkdownRow, markdownView } from "./operator-view.ts";

const unexpectedReadHere = async () => assert.fail("Only an explicit Read here action acquires terminal source");

initTheme("dark");
setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
const theme = {
	fg: (_: string, text: string) => text,
	bg: (_: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
} as Theme;
const row = (id: string): MarkdownRow => ({
	kind: "response",
	response: {
		entryId: id,
		preview: `Preview ${id}`,
		bytes: id === "substantial" ? 4096 : 100,
		timestamp: Date.now() - 15 * 60 * 1000,
		stop: "stop",
		completeness: { state: "complete" },
	},
});
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function fixture(
	ops: Omit<MarkdownOperations, "newScratchpad" | "edit" | "readHere"> &
		Partial<Pick<MarkdownOperations, "newScratchpad" | "edit" | "readHere">>,
) {
	const controller = new AbortController();
	const notices: string[] = [];
	const host: ViewHost = {
		theme,
		target: { id: "captured", label: "Selected conversation" },
		signal: controller.signal,
		requestRender: () => {},
		notify: (message) => notices.push(message),
		push: () => {},
	};
	return {
		view: markdownView(host, {
			newScratchpad: async () => "new",
			edit: async () => "edit",
			readHere: unexpectedReadHere,
			...ops,
		}),
		controller,
		notices,
	};
}
function action(view: View, id: string) {
	const candidate = view.actions?.().find((item) => item.id === id);
	assert.ok(candidate);
	assert.equal(candidate.disabled, undefined);
	candidate.run();
}
test("the search shortcut accepts plain, Kitty and xterm input but not Ctrl or Alt", () => {
	for (const data of ["/", "\u001b[47u", "\u001b[27;1;47~"])
		assert.equal(keyMatches(data, "/"), true, JSON.stringify(data));
	for (const data of ["\u001b[47;5u", "\u001b[27;3;47~"])
		assert.equal(keyMatches(data, "/"), false, JSON.stringify(data));
});

test("the view lists prior responses and exposes matching read, recent and published actions", async () => {
	const read: string[] = [];
	const f = fixture({
		load: async () => ({ rows: [row("ack"), row("substantial")], coverage: "2 responses" }),
		read: async (item) => {
			read.push(item.kind === "response" ? item.response.entryId : "document");
			return "opened";
		},
		latest: async () => "latest",
	});
	await tick();
	const screen = f.view.render(120, 24).join("\n");
	assert.match(screen, /substantial/u);
	assert.match(screen, /4\.0 KB · 15m/u);
	assert.match(screen, /100 B · 15m/u);
	assert.match(screen, /Preview only/u);
	assert.deepEqual(
		f.view
			.actions?.()
			.slice(0, 7)
			.map((item) => [item.id, item.key]),
		[
			["read", "enter"],
			["new", "w"],
			["read-here", "h"],
			["edit", "e"],
			["latest", "l"],
			["recent", "n"],
			["published", "p"],
		],
	);
	assert.equal(read.length, 0, "list, render and initial selection do not reveal");
	action(f.view, "read");
	await tick();
	assert.deepEqual(read, ["ack"]);
	f.controller.abort();
});
test("Enter checks the exact live pane without opening a stored copy or showing a draft title", async () => {
	const base: LivePane = {
		handle: "workspace:document",
		workspace: "workspace",
		document: "document",
		live: PANE_PROTOCOL,
		launchId: "original-launch",
		pid: 42,
		origin: "operator",
		reportedAt: Date.now(),
		view: {
			kind: "published",
			title: "Saved title",
			mode: "reading",
			root: "/srv/code",
			dirty: false,
			conflict: false,
			documentId: "md-0123456789abcdef0123",
			revision: 2,
		},
	};
	let panes = [base];
	const calls: string[] = [];
	const frame = new Frame({
		theme,
		target: { id: "session", label: "This session" },
		expandKey: "ctrl+o",
		rows: () => 18,
		requestRender: () => {},
		close: () => {},
		open: (host) =>
			markdownView(host, {
				load: async () => ({ rows: [row("response")], coverage: "1 response" }),
				listLive: async () => {
					calls.push("list");
					return panes;
				},
				read: async () => assert.fail("Live inspection must not open any document"),
				readHere: unexpectedReadHere,
				edit: async () => assert.fail("Live inspection must not edit any document"),
				newScratchpad: async () => "new",
				latest: async () => {
					calls.push("latest");
					return "latest";
				},
			}),
	});
	const screen = () => frame.render(120).join("\n");
	try {
		assert.match(screen(), /l latest/u);
		frame.handleInput("v");
		await tick();
		assert.match(screen(), /1 connected pane/u);
		assert.match(screen(), /Saved title/u);
		assert.deepEqual(calls, ["list"]);
		panes = [
			{
				...base,
				view: { ...base.view, title: "Private draft title", revision: 3, mode: "writing", dirty: true, conflict: true },
			},
		];
		frame.handleInput("\r");
		await tick();
		assert.match(screen(), /Live pane details/u);
		assert.match(screen(), /base revision 3/u);
		assert.match(screen(), /unsaved changes.*save conflict/u);
		assert.doesNotMatch(screen(), /Saved title|Private draft title/u);
		assert.deepEqual(calls, ["list", "list"]);
		frame.handleInput("\x1b");
		panes = [{ ...base, launchId: "replacement", view: { ...base.view, title: "Other pane" } }];
		frame.handleInput("\r");
		await tick();
		assert.match(screen(), /pane changed documents or disconnected/u);
		assert.doesNotMatch(screen(), /Other pane/u);
		frame.handleInput("\x1b");
		frame.handleInput("l");
		await tick();
		assert.deepEqual(calls, ["list", "list", "list", "latest"]);
	} finally {
		frame.dispose();
	}
});

test("a published row shows the full stable ID, the revision and the age of its last change", async () => {
	const document: MarkdownRow = {
		kind: "document",
		root: "/store",
		storeId: "store",
		document: {
			id: "md-0123456789abcdef0123",
			title: "Release notes",
			revision: 3,
			bytes: 2048,
			kind: "published",
			digest: "sha256:0",
			updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
			standing: "kept",
		},
	};
	const f = fixture({
		load: async () => ({ rows: [document], coverage: "1 document" }),
		read: async () => "opened",
		latest: async () => "latest",
	});
	await tick();
	const screen = f.view.render(150, 24).join("\n");
	assert.match(screen, /md-0123456789abcdef0123 · r3 · 2h · kept {2}Release notes/u);
	f.controller.abort();
});
test("Read latest pressed before the first list arrives completes", async () => {
	let finishLoad: () => void = () => {};
	let received: AbortSignal | undefined;
	let finishRead: () => void = () => {};
	const f = fixture({
		load: () =>
			new Promise((resolve) => {
				finishLoad = () => resolve({ rows: [row("one"), row("two")], coverage: "responses" });
			}),
		read: async () => "read",
		latest: async (signal) => {
			received = signal;
			await new Promise<void>((resolve) => {
				finishRead = resolve;
			});
			return "latest opened";
		},
	});
	await tick();
	action(f.view, "latest");
	finishLoad();
	await tick();
	await tick();
	assert.equal(received?.aborted, false, "the arriving list keeps the read");
	finishRead();
	await tick();
	assert.ok(f.notices.includes("latest opened"));
	f.controller.abort();
});
for (const [change, apply] of [
	[
		"a row change",
		(view: View) => {
			view.handleInput("\u001b[B");
		},
	],
	["a scope change", (view: View) => action(view, "published")],
	[
		"a query change",
		(view: View) => {
			view.handleInput("/");
			view.handleInput("t");
		},
	],
	["a closed view", (_view: View, controller: AbortController) => controller.abort()],
] as const)
	test(`${change} withdraws Read latest`, async () => {
		let received: AbortSignal | undefined;
		let finishRead: () => void = () => {};
		const f = fixture({
			load: async () => ({ rows: [row("one"), row("two")], coverage: "responses" }),
			read: async () => "read",
			latest: async (signal) => {
				received = signal;
				await new Promise<void>((resolve) => {
					finishRead = resolve;
				});
				return "late latest";
			},
		});
		await tick();
		f.view.render(120, 24);
		action(f.view, "latest");
		apply(f.view, f.controller);
		assert.equal(received?.aborted, true);
		finishRead();
		await tick();
		assert.ok(!f.notices.includes("late latest"));
		f.controller.abort();
	});

test("New and Edit require explicit actions and preserve the response copy label", async () => {
	const calls: string[] = [];
	const f = fixture({
		load: async () => ({ rows: [row("original")], coverage: "one response" }),
		read: async () => "read",
		latest: async () => "latest",
		newScratchpad: async () => {
			calls.push("new");
			return "scratchpad requested";
		},
		edit: async (item) => {
			calls.push(item.kind === "response" ? item.response.entryId : "document");
			return "copy requested";
		},
	});
	await tick();
	f.view.render(120, 24);
	assert.deepEqual(calls, []);
	assert.equal(f.view.actions?.().find((item) => item.id === "edit")?.label, "Edit a Copy");
	action(f.view, "new");
	await tick();
	action(f.view, "edit");
	await tick();
	assert.deepEqual(calls, ["new", "original"]);
	f.controller.abort();
});

test("a cancelled Read ends its pending notice and drops its late result", async () => {
	let finish!: (notice: string) => void;
	let readSignal: AbortSignal | undefined;
	const frame = new Frame({
		theme,
		target: { id: "session", label: "This session" },
		expandKey: "ctrl+o",
		rows: () => 18,
		requestRender: () => {},
		close: () => {},
		open: (host) =>
			markdownView(host, {
				load: async () => ({ rows: [row("one"), row("two")], coverage: "2 responses" }),
				readHere: unexpectedReadHere,
				read: async (_row, signal) => {
					readSignal = signal;
					return new Promise<string>((resolve) => {
						finish = resolve;
					});
				},
				latest: async () => "latest",
				newScratchpad: async () => "new",
				edit: async () => "edit",
			}),
	});
	try {
		await tick();
		const screen = () => frame.render(110).join("\n");
		screen();
		frame.handleInput("\r");
		assert.match(screen(), /Preparing the document/);
		frame.handleInput("\u001b[B");
		assert.equal(readSignal?.aborted, true);
		assert.doesNotMatch(screen(), /Preparing the document/);
		finish("Late reveal notice");
		await tick();
		assert.doesNotMatch(screen(), /Preparing the document|Late reveal notice/);
	} finally {
		frame.dispose();
	}
});

test("a search click places the cursor after a wide character in a scrolled query", () => {
	const changes: string[] = [];
	const browser = new Browser<string>({
		title: "Search",
		host: { theme } as ViewHost,
		key: (value) => value,
		line: (value) => value,
		detail: () => "",
		actions: () => [],
		scopes: [],
		scope: () => "",
		onScope: () => {},
		onSelect: () => {},
		search: { placeholder: "Filter", value: "01234567890123456界bcdef", change: (query) => changes.push(query) },
		status: () => "",
		empty: () => "",
	});
	const width = 22;
	const height = 8;
	assert.match(browser.render(width, height)[0], /123456界b/);
	const x = 8 + 6 + 2;
	browser.handleMouse({
		type: "click",
		button: "left",
		x,
		y: 0,
		screenX: x,
		screenY: 0,
		width,
		height,
		ctrl: false,
		alt: false,
		shift: false,
	});
	browser.handleInput("X");
	assert.deepEqual(changes, ["01234567890123456界Xbcdef"]);
});

test("a click in More runs the displayed command after the frame shrinks", async () => {
	let height = 18;
	const calls: string[] = [];
	const frame = new Frame({
		theme,
		target: { id: "session", label: "This session" },
		expandKey: "ctrl+o",
		rows: () => height,
		requestRender: () => {},
		close: () => {},
		open: (host) =>
			markdownView(host, {
				load: async () => ({ rows: [row("one"), row("two")], coverage: "2 responses" }),
				readHere: unexpectedReadHere,
				read: async () => {
					calls.push("Read");
					return "Read";
				},
				latest: async () => {
					calls.push("Read latest");
					return "Read latest";
				},
				newScratchpad: async () => "new",
				edit: async () => "edit",
			}),
	});
	try {
		await tick();
		const width = 38;
		frame.render(width);
		frame.handleInput("x");
		assert.ok(frame.render(width).some((line) => line.trim() === "More"));
		height = 13;
		const y = frame.render(width).findIndex((line) => /read latest/i.test(line));
		assert.ok(y > 0);
		frame.handleMouse({
			type: "click",
			button: "left",
			x: 12,
			y,
			screenX: 12,
			screenY: y,
			width,
			height,
			ctrl: false,
			alt: false,
			shift: false,
		});
		await tick();
		assert.deepEqual(calls, ["Read latest"]);
	} finally {
		frame.dispose();
	}
});

test("Read here opens from More, strips controls, reaches late text and restores the filtered row", async () => {
	const width = 40;
	const height = 19;
	const calls: string[] = [];
	const start = "# Literal Markdown\r\n\t  indented";
	const controls = "A\x1b]52;clipboard\x07B\x1b[2JC\x9b2KD\x90payload\x9cE\x00\x7f\u202eF";
	const excluded = row("excluded");
	assert.equal(excluded.kind, "response");
	excluded.response.preview = "Filtered out";
	const source = `${start}\n${controls}\n${"abcdefghijklmnopqrstuvwxyz ".repeat(43000)}\n界é END OF SOURCE\n`;
	const frame = new Frame({
		theme,
		target: { id: "session", label: "This session" },
		expandKey: "ctrl+o",
		rows: () => height,
		requestRender: () => {},
		close: () => assert.fail("Escape returns to the list"),
		open: (host) =>
			markdownView(host, {
				load: async () => ({ rows: [row("one"), row("two"), excluded], coverage: "3 responses" }),
				read: async (item) => {
					calls.push(`native:${item.kind === "response" ? item.response.entryId : "document"}`);
					return "Native read requested.";
				},
				readHere: async (item) => {
					calls.push(item.kind === "response" ? item.response.entryId : "document");
					return { text: source, completeness: { state: "partial", reason: "aborted" } };
				},
				latest: async () => "latest",
				newScratchpad: async () => "new",
				edit: async () => "edit",
			}),
	});
	const screen = () => frame.render(width).join("\n");
	try {
		await tick();
		frame.handleInput("/");
		for (const key of "Preview ") frame.handleInput(key);
		frame.handleInput("\r");
		frame.handleInput("\x1b[B");
		assert.doesNotMatch(screen(), /Filtered out/u);
		assert.deepEqual(calls, []);
		frame.handleInput("x");
		const y = frame.render(width).findIndex((line) => /read here/iu.test(line));
		assert.ok(y > 0, "the narrow More menu lists Read here");
		frame.handleMouse({
			type: "click",
			button: "left",
			x: 12,
			y,
			screenX: 12,
			screenY: y,
			width,
			height,
			ctrl: false,
			alt: false,
			shift: false,
		});
		assert.match(screen(), /Reading exact source/u);
		await tick();
		assert.deepEqual(calls, ["two"]);
		assert.match(screen(), /Response two · partial \(aborted\)/u);
		assert.match(screen(), /# Literal Markdown/u);
		assert.match(screen(), /\n {4}indented/u);
		assert.match(screen(), /ABCDEF/u);
		assert.doesNotMatch(screen(), /clipboard|payload|[\x00\x1b\x7f-\x9f\u202e]/u);
		frame.handleInput("\x1b[6~");
		assert.doesNotMatch(screen(), /Literal Markdown|END OF SOURCE/u);
		frame.handleInput("\x1b[F");
		assert.match(screen(), /界é END OF SOURCE/u);
		frame.handleInput("\x1b[H");
		assert.match(screen(), /Literal Markdown/u);
		frame.handleInput("\x1b");
		assert.match(frame.render(100).join("\n"), /Search +Preview/u);
		assert.doesNotMatch(screen(), /Filtered out/u);
		frame.handleInput("\r");
		await tick();
		assert.deepEqual(calls, ["two", "native:two"]);
	} finally {
		frame.dispose();
	}
});

test("Escape cancels pending Read here from a narrow detail and ignores its late result", async () => {
	let resolveRead!: (value: Awaited<ReturnType<MarkdownOperations["readHere"]>>) => void;
	let readSignal: AbortSignal | undefined;
	let requests = 0;
	const frame = new Frame({
		theme,
		target: { id: "session", label: "This session" },
		expandKey: "ctrl+o",
		rows: () => 19,
		requestRender: () => requests++,
		close: () => assert.fail("The frame remains open"),
		open: (host) =>
			markdownView(host, {
				load: async () => ({ rows: [row("one")], coverage: "1 response" }),
				read: async () => assert.fail("Read here must not use native Read"),
				readHere: async (_row, signal) => {
					readSignal = signal;
					return new Promise((resolve) => {
						resolveRead = resolve;
					});
				},
				latest: async () => "latest",
				newScratchpad: async () => "new",
				edit: async () => "edit",
			}),
	});
	const screen = () => frame.render(44).join("\n");
	try {
		await tick();
		screen();
		frame.handleInput("\x1b[C");
		assert.match(screen(), /Preview only/u);
		frame.handleInput("h");
		assert.match(screen(), /Reading exact source/u);
		assert.equal(readSignal?.aborted, false);
		frame.handleInput("\x1b");
		assert.equal(readSignal?.aborted, true);
		const renders = requests;
		resolveRead({ text: "LATE SOURCE", completeness: { state: "complete" } });
		await tick();
		assert.equal(requests, renders);
		assert.match(screen(), /Preview only/u);
		assert.doesNotMatch(screen(), /LATE SOURCE/u);
		frame.handleInput("\x1b");
		assert.match(screen(), /1 response/u);
	} finally {
		frame.dispose();
	}
});

test("Read here refuses an oversized response instead of displaying its preview", async () => {
	const selected = row("oversized");
	assert.equal(selected.kind, "response");
	selected.response.bytes = 2 * 1024 * 1024 + 1;
	const frame = new Frame({
		theme,
		target: { id: "session", label: "This session" },
		expandKey: "ctrl+o",
		rows: () => 12,
		requestRender: () => {},
		close: () => {},
		open: (host) =>
			markdownView(host, {
				load: async () => ({ rows: [selected], coverage: "1 response" }),
				read: async () => assert.fail("Read here must not use native Read"),
				readHere: unexpectedReadHere,
				latest: async () => "latest",
				newScratchpad: async () => "new",
				edit: async () => "edit",
			}),
	});
	try {
		await tick();
		frame.render(100);
		frame.handleInput("h");
		const screen = frame.render(100).join("\n");
		assert.match(screen, /Source exceeds the 2 MiB limit\. No text was displayed\./u);
		assert.doesNotMatch(screen, /Preview oversized/u);
	} finally {
		frame.dispose();
	}
});

test("key conflicts, More, and Escape follow the focus in the Markdown frame", () => {
	let closed = 0;
	let effect = 0;
	let typed = "";
	let editing = false;
	const frame = new Frame({
		theme,
		target: { id: "session", label: "This session" },
		expandKey: "ctrl+o",
		rows: (expanded) => (expanded ? 24 : 12),
		requestRender: () => {},
		close: () => closed++,
		open: () => ({
			title: "Markdown",
			render: () => [],
			keys: () => [
				{ keys: ["e"], label: "view key" },
				{ keys: ["pageUp", "pageDown"], label: "page" },
			],
			actions: () => [{ id: "edit", label: "Edit", key: "e", primary: true, run: () => effect++ }],
			editing: () => editing,
			escape: () => {
				if (!editing) return false;
				editing = false;
				return true;
			},
			handleInput: (data) => {
				if (data === "/") editing = true;
				else typed += data;
				return true;
			},
		}),
	});
	const screen = (width = 100) => frame.render(width).join("\n");
	assert.match(screen(), /e view key/);
	assert.doesNotMatch(screen(), /e edit/);
	frame.handleInput("e");
	assert.equal(typed, "e");
	assert.equal(effect, 0);
	frame.handleInput("x");
	assert.match(screen(), /More/);
	frame.handleInput("\r");
	assert.equal(effect, 1);
	frame.handleInput("/");
	frame.handleInput("x");
	assert.equal(typed, "ex");
	assert.match(screen(35), /ctrl\+n more/);
	frame.handleInput("\u000e");
	assert.match(screen(35), /More/);
	frame.handleInput("\u001b");
	assert.equal(editing, true);
	frame.handleInput("\u001b");
	assert.equal(editing, false);
	assert.equal(closed, 0);
	frame.handleInput("\u000f");
	assert.equal(frame.render(100).length, 24);
	frame.handleInput("\u001b");
	assert.equal(closed, 1);
});
