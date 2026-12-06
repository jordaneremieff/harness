import assert from "node:assert/strict";
import { it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	KeybindingsManager,
	type TUI,
	TUI_KEYBINDINGS,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { CollaborationEvent, CollaborationPage, CollaborationSummary } from "./collaboration-contract.ts";
import { type DashboardOperations, dashboardRows } from "./dashboard.ts";
import { fixture, theme as fixtureTheme, row, source, turn } from "./dashboard-test-fixture.mts";
import { ThreadsView } from "./threads-view.ts";

const theme = Object.assign(Object.create(fixtureTheme), {
	getBgAnsi: (color: string) => (color === "selectedBg" ? "\u001b[48;5;24m" : "\u001b[48;5;236m"),
}) as typeof fixtureTheme;

const thread = (id: string, patch: Partial<CollaborationSummary> = {}): CollaborationSummary => ({
	id,
	title: `Thread ${id}`,
	purpose: `Purpose of ${id}`,
	updatedAt: 1_000,
	closed: false,
	members: 2,
	...patch,
});

function event(sequence: number, patch: Partial<CollaborationEvent> = {}): CollaborationEvent {
	return {
		threadId: "t1",
		sequence,
		at: sequence * 1000,
		sender: "one",
		origin: "model",
		kind: "contribution",
		message: `Message ${sequence}`,
		source: "",
		replyTo: null,
		revision: 1,
		notify: [],
		...patch,
	};
}

function page(
	id: string,
	events: CollaborationEvent[],
	patch: Partial<CollaborationPage["thread"]> = {},
	nextBefore: number | null = null,
): CollaborationPage {
	return {
		thread: {
			id,
			title: `Thread ${id}`,
			purpose: `Purpose of ${id}`,
			authority: "Operator direction",
			source: "Brief",
			restrictions: "None",
			acceptance: "Works",
			integrator: "one",
			creator: "one",
			revision: 1,
			sequence: events.at(-1)?.sequence ?? 0,
			closed: false,
			createdAt: 1,
			updatedAt: 2,
			members: [
				{ identity: "one", contribution: "Design", joinedAt: 1 },
				{ identity: "two", contribution: "Review", joinedAt: 1 },
			],
			...patch,
		},
		events: events.map((event) => ({ ...event, atUtc: new Date(event.at).toISOString() })),
		nextBefore,
		pending: 0,
		coverage: { complete: true, bytes: 100 },
	};
}

type Collaborate = (input: Record<string, unknown>) => Promise<unknown>;

function setup(
	collaborate: Collaborate,
	width = 140,
	height = 40,
	paint: typeof theme = theme,
	operations: Partial<DashboardOperations> = {},
) {
	const calls: Record<string, unknown>[] = [];
	const observed = source([row("one", { name: "Designer" }), row("two", { name: "Reviewer" })]);
	const f = fixture(
		width,
		height,
		observed,
		{
			collaborate: async (input) => {
				calls.push(input);
				return collaborate(input);
			},
			...operations,
		},
		undefined,
		paint,
	);
	const text = () => stripVTControlCharacters(f.ui.render(width).join("\n"));
	const click = (x: number, y: number, eventHeight = height) =>
		f.ui.handleMouse({
			type: "click",
			button: "left",
			x,
			y,
			screenX: x,
			screenY: y,
			width,
			height: eventHeight,
			shift: false,
			alt: false,
			ctrl: false,
		} as TuiMouseEvent);
	return { ...f, calls, text, click, width, height };
}

const settle = async () => {
	for (let step = 0; step < 6; step++) await turn();
};

it("Threads reads every discovery page itself and lists open threads first, newest first", async () => {
	const pages: Record<string, { items: CollaborationSummary[]; nextCursor: string | null }> = {
		start: { items: [thread("old", { updatedAt: 1_000 })], nextCursor: "b" },
		b: { items: [], nextCursor: "c" },
		c: {
			items: [thread("new", { updatedAt: 3_000 }), thread("done", { updatedAt: 5_000, closed: true })],
			nextCursor: null,
		},
	};
	const f = setup(async (input) => {
		if (input.action === "list") {
			const current = pages[(input.cursor as string | undefined) ?? "start"];
			return { ...current, coverage: { complete: current?.nextCursor === null, visited: 8, omitted: 0 } };
		}
		const updatedAt = { new: 3_000, old: 1_000, done: 5_000 }[String(input.threadId)] ?? 1_000;
		return page(String(input.threadId), [event(1)], { updatedAt });
	});
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	const lines = f.text().split("\n");
	assert.equal(
		f.calls.filter((call) => call.action === "list").length,
		3,
		"no Load more: the view follows every cursor",
	);
	assert.ok(
		lines.findIndex((line) => line.includes("Thread new")) < lines.findIndex((line) => line.includes("Thread old")),
		"open threads lead, newest first",
	);
	assert.doesNotMatch(f.text(), /Thread done/, "closed threads start collapsed");
	assert.match(f.text(), /3 threads/);
	f.click(
		3,
		lines.findIndex((line) => line.includes("▸ Closed · 1")),
	);
	await settle();
	assert.ok(f.text().indexOf("Thread done") > f.text().indexOf("Thread old"), "closed threads follow the open ones");
	assert.match(f.text(), /3 threads/);
});

it("selecting a thread shows posts with names and no routing metadata", async () => {
	const f = setup(async (input) => {
		if (input.action === "list")
			return { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
		return page("t1", [
			event(1, { sender: "two", message: "Challenge the boundary" }),
			event(2, { sender: "one", replyTo: 1, notify: ["two"], origin: "operator", message: "Keep the restriction" }),
		]);
	});
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	const screen = f.text();
	assert.match(screen, /Reviewer/);
	assert.match(screen, /Challenge the boundary/);
	assert.doesNotMatch(screen, /#\d|↳|notified|integrator|operator/, "post headers omit routing metadata");
	assert.match(screen, /Keep the restriction/);
	assert.ok(f.calls.some((call) => call.action === "read" && call.threadId === "t1"));
});

it("a list read over several pages is complete when its last page is", async () => {
	const f = setup(async (input) => ({
		items: [],
		nextCursor: input.cursor === undefined ? "b" : null,
		coverage: { complete: input.cursor === "b", visited: 8, omitted: 0, unavailable: 0 },
	}));
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		assert.match(f.text(), /No threads yet\./);
		assert.doesNotMatch(f.text(), /could not be read|partial/);
	} finally {
		f.ui.dispose();
	}
});

it("a list read over several pages counts the catalog's unavailable records once", async () => {
	const f = setup(async (input) => ({
		items: [],
		sources: [{ sessionId: "source-a", omitted: 0, unavailable: true }],
		nextCursor: input.cursor === undefined ? "b" : input.cursor === "b" ? "c" : null,
		coverage: { complete: false, visited: 8, omitted: 0, unavailable: 2 },
	}));
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		const text = f.text().replace(/[\s│]+/gu, " ");
		assert.match(text, /1 source storage is unavailable, 2 records are unavailable;/);
	} finally {
		f.ui.dispose();
	}
});

it("clicking a thread's age shows its date", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("one")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("one", [event(1)]),
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		const rail = () =>
			f
				.text()
				.split("\n")
				.map((line) => line.split("│")[0] ?? "");
		const row = rail().findIndex((line) => line.includes("2 members") && line.includes("ago"));
		assert.ok(row >= 0);
		f.click(rail()[row].lastIndexOf("ago"), row);
		await settle();
		assert.match(rail()[row] ?? "", /2 members/);
		assert.doesNotMatch(rail()[row] ?? "", /ago/);
	} finally {
		f.ui.dispose();
	}
});

it("a post goes once with the operator origin; an unconfirmed post keeps the draft and reuses its request ID", async () => {
	let fail = true;
	const f = setup(async (input) => {
		if (input.action === "list")
			return { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
		if (input.action === "read") return page("t1", [event(1)]);
		if (fail) {
			fail = false;
			throw new Error("connection lost");
		}
		return { threadId: "t1", sequence: 2, deduped: false };
	});
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	f.ui.handleInput("\r");
	f.ui.handleInput("\r");
	for (const char of "Ship it") f.ui.handleInput(char);
	f.ui.handleInput("\r");
	await settle();
	const posts = () => f.calls.filter((call) => call.action === "post");
	assert.equal(posts().length, 1);
	assert.equal(posts()[0]?.origin, "operator");
	assert.equal(posts()[0]?.message, "Ship it");
	assert.match(f.text(), /not confirmed/);
	assert.equal(f.state.threads?.drafts.get("t1")?.text, "Ship it", "the draft stays after an unconfirmed post");
	f.ui.handleInput("\r");
	await settle();
	assert.equal(posts().length, 2);
	assert.equal(posts()[1]?.requestId, posts()[0]?.requestId, "the retry of the same content reuses the request ID");
	assert.equal(f.state.threads?.drafts.get("t1")?.text, "", "a retained post clears its draft");
	assert.match(f.text(), /Posted\./);
});

it("a closed thread takes no posts", async () => {
	const f = setup(async (input) => {
		if (input.action === "list")
			return {
				items: [thread("t1", { closed: true })],
				nextCursor: null,
				coverage: { complete: true, visited: 1, omitted: 0 },
			};
		if (input.action === "read") return page("t1", [event(1)], { closed: true });
		throw new Error("no post expected");
	});
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	f.ui.handleInput("\r");
	for (const char of "late") f.ui.handleInput(char);
	f.ui.handleInput("\r");
	await settle();
	assert.match(f.text(), /This thread is closed; posting is off\./);
	assert.equal(f.calls.filter((call) => call.action === "post").length, 0);
});

it("earlier messages load above the newer ones without losing them", async () => {
	const f = setup(
		async (input) => {
			if (input.action === "list")
				return { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
			if (input.before === 3)
				return page("t1", [event(1, { message: "First words" }), event(2, { message: "Second words" })]);
			return page("t1", [event(3, { message: "Third words" })], {}, 3);
		},
		140,
		40,
	);
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	assert.match(f.text(), /↑ Earlier posts/);
	assert.doesNotMatch(f.text(), /latest 1 of 3 events/, "event coverage stays out of the header");
	f.ui.handleInput("\t");
	f.ui.handleInput("\u001b[H");
	await settle();
	const screen = f.text();
	assert.ok(screen.indexOf("First words") < screen.indexOf("Third words"), "earlier messages sit above newer ones");
	assert.match(screen, /Start of the thread/);
});

it("thread text cannot emit terminal control sequences", async () => {
	const f = setup(async (input) => {
		if (input.action === "list")
			return {
				items: [thread("t1", { title: "Safe\u001b]0;title\u0007 title" })],
				nextCursor: null,
				coverage: { complete: true, visited: 1, omitted: 0 },
			};
		return page("t1", [event(1, { message: "Clear\u001b[2Jscreen\u001b]52;c;Y2xpcA==\u0007" })]);
	});
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	const raw = f.ui.render(140).join("\n");
	assert.doesNotMatch(raw, /\u001b\]/, "no operating system command reaches the terminal");
	assert.doesNotMatch(raw, /\u001b\[2J/, "no screen clear reaches the terminal");
	assert.match(stripVTControlCharacters(raw), /Clear\s*screen/);
});

it("the tabs switch between agents and threads with one click", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("t1", [event(1)]),
	);
	await turn();
	f.ui.render(f.width);
	const heading = () => f.text().split("\n")[0] ?? "";
	assert.match(heading(), /Agents.*Threads/);
	f.click(heading().indexOf("Threads") + 1, 0);
	await settle();
	assert.match(f.text(), /1 thread/);
	f.click(heading().indexOf("Agents") + 1, 0);
	await settle();
	assert.doesNotMatch(f.text(), /1 thread/);
	assert.match(f.text(), /Designer/);
});

it("the closed disclosure toggles by Enter and a direct selection reveals the group", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? {
					items: [thread("open", { updatedAt: 2_000 }), thread("done", { updatedAt: 1_000, closed: true })],
					nextCursor: null,
					coverage: { complete: true, visited: 1, omitted: 0 },
				}
			: page(String(input.threadId), [event(1)]),
	);
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	assert.doesNotMatch(f.text(), /Thread done/);
	assert.match(f.text(), /▸ Closed · 1/);
	f.ui.handleInput("\u001b[B");
	f.ui.handleInput("\r");
	await settle();
	assert.match(f.text(), /▾ Closed · 1/);
	assert.match(f.text(), /Thread done/);
	f.ui.handleInput("\r");
	await settle();
	assert.match(f.text(), /▸ Closed · 1/);
	assert.doesNotMatch(f.text(), /Thread done/);
	f.ui.handleInput("\u001b");
	assert.ok(f.state.threads);
	f.state.threads.selected = "done";
	f.ui.openNamedAction("threads");
	await settle();
	assert.match(f.text(), /▾ Closed · 1/);
	assert.match(f.text(), /Thread done/);
});

it("Find is a field reached by /, keeps letters as text and clears before it leaves the list", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? {
					items: [thread("open"), thread("done", { title: "Finished notes", closed: true })],
					nextCursor: null,
					coverage: { complete: true, visited: 1, omitted: 0 },
				}
			: page(String(input.threadId), [event(1)]),
	);
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	const footer = () => f.text().split("\n").at(-1) ?? "";
	// Letters over the list are not a search; the Find field takes text.
	for (const char of "notes") f.ui.handleInput(char);
	await settle();
	assert.match(f.text(), /Thread open/);
	assert.doesNotMatch(f.text(), /Finished notes/);
	f.ui.handleInput("/");
	await settle();
	assert.match(footer(), /↑↓ select · enter done · esc list/, "a focused field shows only the keys it takes");
	for (const char of "notes") f.ui.handleInput(char);
	await settle();
	assert.match(f.text(), /Finished notes/);
	assert.doesNotMatch(f.text(), /▸ Closed/);
	assert.match(footer(), /esc clear/, "Escape clears the filter before it leaves");
	f.ui.handleInput("\u001b");
	await settle();
	assert.doesNotMatch(f.text(), /Finished notes/);
	assert.match(f.text(), /▸ Closed · 1/);
	assert.match(footer(), /esc list/);
	f.ui.handleInput("\u001b");
	await settle();
	assert.match(footer(), /\/ find · x more/);
});

it("a click in Threads Find places the caret before the painted text", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? {
					items: [thread("t1", { title: "abcd notes" })],
					nextCursor: null,
					coverage: { complete: true, visited: 1, omitted: 0 },
				}
			: page("t1", [event(1)]),
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("/");
		f.ui.handleInput("bcd");
		const find = () => (f.text().split("\n")[1] ?? "").replace(/\x1b_[^\x07]*\x07/g, "");
		assert.match(find(), /^bcd\b/u);
		f.click(0, 1);
		f.ui.handleInput("a");
		assert.match(find(), /^abcd\b/u);
	} finally {
		f.ui.dispose();
	}
});

it("create, revise and leave events do not expose stored frame or membership text", async () => {
	const frame = JSON.stringify({ title: "Thread t1", purpose: "Purposes must not print" });
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("t1", [
					event(1, { kind: "create", message: frame }),
					event(2, { kind: "revise", message: frame }),
					event(3, { kind: "leave", sender: "two", message: "LEAVE_BODY" }),
					event(4, { message: "Keep the restriction" }),
				]),
	);
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	const screen = f.text();
	assert.match(screen, /Designer created the thread/);
	assert.match(screen, /Designer revised the frame/);
	assert.match(screen, /Reviewer left/);
	assert.doesNotMatch(screen, /\{"title"|Purposes must not print|LEAVE_BODY/);
});

it("join contributions stay in Members instead of the exchange", async () => {
	const f = setup(async (input) => {
		if (input.action === "list")
			return { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
		const p = page("t1", [event(1, { kind: "join", sender: "two", message: "JOIN_BODY" })]);
		p.thread.members[1].contribution = "MEMBER_CONTRIBUTION";
		return p;
	});
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	assert.match(f.text(), /Reviewer joined/);
	assert.doesNotMatch(f.text(), /JOIN_BODY|MEMBER_CONTRIBUTION/, "join text is not another exchange body");
	f.ui.handleInput("m");
	await settle();
	assert.match(f.text(), /MEMBER_CONTRIBUTION/, "Members keeps the contribution");
});

it("the exchange stays readable in a wide window and fits the compact window", async () => {
	const long = "word ".repeat(80).trim();
	for (const [width, height] of [
		[200, 56],
		[60, 20],
	]) {
		const f = setup(
			async (input) =>
				input.action === "list"
					? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
					: page("t1", [event(1, { message: long })]),
			width,
			height,
		);
		const render = () => {
			const lines = f.ui.render(width).map(stripVTControlCharacters);
			assert.ok(lines.every((line) => visibleWidth(line) <= width));
			assert.ok(lines.length <= height);
			return lines;
		};
		try {
			await turn();
			f.ui.openNamedAction("threads");
			await settle();
			if (width === 200) {
				f.ui.handleInput("\u001b[B");
				await settle();
				const body = render().filter((line) => line.includes("word"));
				assert.ok(body.length > 1, "the wide post still wraps");
				assert.ok(body.every((line) => visibleWidth(line.split("│")[1]?.trim() ?? "") <= 100));
			} else {
				render();
				f.ui.handleInput("\r");
				await settle();
				assert.doesNotMatch(render().join("\n"), /Post to Thread t1/);
				f.ui.handleInput("\r");
				await settle();
				assert.match(render().join("\n"), /Post to Thread t1/);
			}
		} finally {
			f.ui.dispose();
		}
	}
});

it("one unknown main session reads without a raw identity or notification row", async () => {
	const unknown = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("t1", [event(1, { sender: unknown, notify: [unknown], message: "Boundary note" })]),
	);
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	const screen = f.text();
	assert.match(screen, /Main session/);
	assert.doesNotMatch(screen, /aaaaaaaa|notified/);
	assert.doesNotMatch(screen, /test\/model|unknown model/, "an unknown model adds no placeholder row");
	assert.match(screen, /Boundary note/);
});

it("a close event keeps its state line and shows why the thread ended", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? {
					items: [thread("t1", { closed: true })],
					nextCursor: null,
					coverage: { complete: true, visited: 1, omitted: 0 },
				}
			: page("t1", [event(1), event(2, { kind: "close", message: "Superseded by the new thread" })], { closed: true }),
	);
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	const screen = f.text();
	assert.match(screen, /closed the thread ·/);
	assert.match(screen, /Superseded by the new thread/);
	assert.equal(screen.split("\n").filter((line) => line.includes("Superseded")).length, 1);
});

it("post bodies render Markdown, so inline code shows without its backticks", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("t1", [event(1, { message: "Run `npm test` before the push" })]),
	);
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	const screen = f.text();
	assert.match(screen, /Run npm test before the push/);
	assert.doesNotMatch(screen, /`/, "Markdown inline code loses its backticks");
});

it("Details keeps the whole purpose when the thread header abbreviates it", async () => {
	const purpose = `${"Wrap this purpose across several rows ".repeat(12)}TAIL_MARKER.`;
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("t1", { purpose })], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("t1", [event(4), event(5)], { purpose }, 4),
	);
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	assert.doesNotMatch(f.text(), /TAIL_MARKER/u);
	f.ui.handleInput("d");
	await settle();
	assert.match(f.text(), /TAIL_MARKER/, "Details keeps the complete purpose");
});

it("details omit unset charter fields and keep the creator", async () => {
	const discussion = page("t1", [event(1)]);
	for (const key of ["purpose", "authority", "source", "restrictions", "acceptance", "integrator"] as const)
		delete discussion.thread[key];
	const f = setup(async (input) =>
		input.action === "list"
			? {
					items: [thread("t1", { purpose: "" })],
					nextCursor: null,
					coverage: { complete: true, visited: 1, omitted: 0 },
				}
			: discussion,
	);
	await turn();
	f.ui.openNamedAction("threads");
	await settle();
	f.ui.handleInput("\u001b[B");
	await settle();
	f.ui.handleInput("d");
	await settle();
	assert.match(f.text(), /Created by/u);
	assert.doesNotMatch(f.text(), /Purpose|Operator direction|Source|Restrictions|Acceptance|Integrator|Not stated/u);
});

it("a long post expands in place and lets the reader reach its end", async () => {
	const paragraphs = Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1}`).join("\n\n");
	const f = setup(
		async (input) =>
			input.action === "list"
				? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
				: page("t1", [event(1, { message: paragraphs })]),
		140,
		38,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\u001b[B");
		await settle();
		const pane = () => f.ui.render(140).map((line) => stripVTControlCharacters(line).split("│")[1] ?? "");
		const preview = pane();
		const screen = preview.join("\n");
		assert.match(screen, /▸ \d+ more lines/);
		assert.doesNotMatch(screen, /Paragraph 30/, "the preview stops before the end");
		assert.match(screen, /Designer · lead/, "the newest post starts at its own header");
		const control = preview.findIndex((line) => line.includes("more lines"));
		assert.ok(control > 0, "the preview control is visible");
		f.click(f.width - 2, control);
		const grown = pane();
		assert.equal(grown[4], preview[4], "the window keeps its first row while the post grows");
		assert.match(grown.join("\n"), /↓ \d+ lines? below · End shows the latest/);
		const below = grown.findIndex((line) => line.includes("lines below"));
		f.click(f.width - 2, below);
		const bottom = pane().join("\n");
		assert.doesNotMatch(bottom, /lines below/);
		assert.match(bottom, /Paragraph 30/);
		assert.match(bottom, /▴ Show less/);
		f.ui.handleInput("\t");
		f.ui.handleInput("\u001b[A");
		await settle();
		assert.match(pane().join("\n"), /↓ \d+ lines? below · End shows the latest/);
		f.ui.handleInput("\u000f");
		await settle();
		f.ui.handleInput("\u000f");
		await settle();
		assert.match(pane().join("\n"), /▸ \d+ more lines/, "Ctrl+O closes every long post");
		assert.doesNotMatch(pane().join("\n"), /▴ Show less/);
	} finally {
		f.ui.dispose();
	}
});

it("the footer describes each focus and its way out keeps the outcome Escape has", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("t1", [event(1)]),
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		const footer = () => (f.text().split("\n").at(-1) ?? "").trimEnd();
		assert.match(footer(), /esc close$/u);
		f.ui.handleInput("\t");
		await settle();
		assert.match(footer(), /esc list$/u);
		f.ui.handleInput("m");
		await settle();
		assert.match(footer(), /esc exchange$/u);
		f.ui.handleInput("\u001b");
		await settle();
		assert.match(footer(), /esc list$/u, "the panel's way out returns to the exchange");
		f.ui.handleInput("d");
		await settle();
		assert.match(footer(), /esc exchange$/u);
		f.ui.handleInput("\u001b");
		await settle();
		f.ui.handleInput("\u001b");
		await settle();
		assert.match(footer(), /esc close$/u, "a further Escape returns to the list");
		f.ui.handleInput("\t");
		f.ui.handleInput("\t");
		await settle();
		assert.match(footer(), /esc exchange$/u);
		f.ui.handleInput("\u001b");
		await settle();
		assert.match(
			footer(),
			/^↑↓ scroll · .*esc list$/,
			"Escape leaves the message field for the exchange, not the list",
		);
		f.ui.handleInput("\u001b");
		await settle();
		assert.match(footer(), /esc close$/u, "the next Escape returns to the list");
		f.ui.handleInput("\u001b");
		await settle();
		assert.equal(f.ui.focus.surface, "work", "the last Escape closes Threads");
	} finally {
		f.ui.dispose();
	}
});

it("the Members entry in More opens the selected thread's Members panel", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("t1", [event(1, { sender: "two" })]),
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.text();
		f.ui.handleInput("x");
		const row = f
			.text()
			.split("\n")
			.findIndex((line) => /m\s+Members/u.test(line));
		assert.ok(row >= 0);
		f.click(4, row);
		await settle();
		assert.equal(f.state.threads?.selected, "t1");
		assert.match(f.text().split("\n").at(-1) ?? "", /open conversation.*esc exchange/u);
	} finally {
		f.ui.dispose();
	}
});

it("each key token of a footer control clicks that key alone", async () => {
	// Reads keep each summary's own timestamp, so the order stays stable while the clicks run.
	const updated: Record<string, number> = { one: 3_000, two: 2_000 };
	const f = setup(async (input) =>
		input.action === "list"
			? {
					items: [thread("one", { updatedAt: 3_000 }), thread("two", { updatedAt: 2_000 })],
					nextCursor: null,
					coverage: { complete: true, visited: 1, omitted: 0 },
				}
			: page(String(input.threadId), [event(1)], { updatedAt: updated[String(input.threadId)] ?? 1 }),
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		const footer = () => stripVTControlCharacters(f.ui.render(f.width).at(-1) ?? "");
		assert.match(footer(), /^↑↓ select/);
		assert.equal(f.state.threads?.selected, "one");
		f.click(footer().indexOf("↓"), f.height - 1);
		await settle();
		assert.equal(f.state.threads?.selected, "two", "a click on the down arrow selects the next thread");
		f.click(footer().indexOf("↑"), f.height - 1);
		await settle();
		assert.equal(f.state.threads?.selected, "one", "a click on the up arrow selects the previous thread");
	} finally {
		f.ui.dispose();
	}
});

/** A result the test settles later, in either direction. */
function later<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

it("a narrow window shows the pane that holds focus and gives each key its visible target", async () => {
	const f = setup(
		async (input) => {
			if (input.action === "list")
				return {
					items: [thread("one", { updatedAt: 3_000 }), thread("two", { updatedAt: 2_000 })],
					nextCursor: null,
					coverage: { complete: true, visited: 1, omitted: 0 },
				};
			return page(String(input.threadId), [event(1, { message: `Body of ${String(input.threadId)}` })], {
				updatedAt: input.threadId === "one" ? 3_000 : 2_000,
			});
		},
		80,
		24,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		const footer = () => (f.text().split("\n").at(-1) ?? "").trimEnd();
		assert.equal(f.state.threads?.selected, "one");
		assert.match(f.text(), /Thread two/, "the list is the visible pane");
		assert.match(footer(), /^↑↓ select/);
		f.ui.handleInput("\r");
		await settle();
		assert.match(footer(), /^↑↓ scroll/, "Enter opens the thread for reading");
		f.ui.handleInput("\r");
		await settle();
		assert.match(f.text(), /Body of one/);
		assert.match(f.text(), /Post to Thread one/, "the thread keeps its message field below the exchange");
		assert.doesNotMatch(f.text(), /Thread two/, "the list gives way to the thread pane");
		f.ui.handleInput("\u001b");
		await settle();
		assert.match(footer(), /^↑↓ scroll/, "Escape leaves the field for the exchange");
		assert.match(f.text(), /Body of one/);
		assert.doesNotMatch(f.text(), /Thread two/, "the list stays hidden while the exchange has focus");
		f.ui.handleInput("\u001b[B");
		await settle();
		assert.equal(f.state.threads?.selected, "one", "Down scrolls the exchange instead of an invisible list");
		f.ui.handleInput("m");
		await settle();
		assert.match(f.text(), /Designer/);
		assert.match(f.text(), /Reviewer/, "the members panel shows in the thread pane");
		assert.doesNotMatch(f.text(), /Thread two/);
		assert.match(footer(), /^↑↓ choose/);
		f.ui.handleInput("\u001b");
		await settle();
		f.ui.handleInput("d");
		await settle();
		assert.match(f.text(), /Operator direction \(as carried\)/, "the details panel shows the frame in the thread pane");
		assert.match(footer(), /^↑↓ scroll/);
		f.ui.handleInput("\u001b");
		await settle();
		f.ui.handleInput("\t");
		await settle();
		assert.match(footer(), /^enter send/);
		f.ui.handleInput("\u001b[Z");
		await settle();
		assert.match(footer(), /^↑↓ scroll/, "Shift+Tab returns to the exchange");
		f.ui.handleInput("\u001b[Z");
		await settle();
		assert.match(footer(), /^↑↓ select/, "Shift+Tab returns to the list");
		assert.match(f.text(), /Thread two/);
		f.ui.handleInput("\u001b[B");
		await settle();
		assert.equal(f.state.threads?.selected, "two", "the list selection changes where the list shows");
		f.ui.handleInput("\r");
		await settle();
		assert.match(f.text(), /Body of two/);
		assert.doesNotMatch(f.text(), /Post to Thread two/, "opening a thread leaves the field hidden");
		f.ui.handleInput("\u001b");
		await settle();
		assert.match(footer(), /^↑↓ select/);
		const listRow = () =>
			f
				.text()
				.split("\n")
				.findIndex((line) => line.includes("Thread one"));
		const one = listRow();
		assert.ok(one >= 0);
		f.click(3, one);
		await settle();
		assert.match(f.text(), /Body of one/, "a click on a thread row opens it in the thread pane");
	} finally {
		f.ui.dispose();
	}
});

it("the Members pane reveals the chosen member before a wake acts on it", async () => {
	const identities = Array.from({ length: 12 }, (_, index) => `peer-${String(index + 1).padStart(2, "0")}`);
	const f = setup(
		async (input) => {
			if (input.action === "list")
				return { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
			return page("t1", [event(1)], {
				members: identities.map((identity) => ({ identity, contribution: `Contribution of ${identity}`, joinedAt: 1 })),
			});
		},
		140,
		24,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("m");
		await settle();
		assert.match(f.text(), /Contribution of peer-01/, "the first member is visible");
		assert.doesNotMatch(f.text(), /Contribution of peer-12/, "the last member starts below the pane");
		f.ui.handleInput("\u001b[F");
		await settle();
		assert.match(f.text(), /Contribution of peer-12/, "End reveals the last member");
		assert.doesNotMatch(f.text(), /Contribution of peer-01/, "the viewport moved with the choice");
		f.ui.handleInput(" ");
		await settle();
		assert.deepEqual(f.state.threads?.drafts.get("t1")?.notify, ["peer-12"], "Space ticks the visible member");
		assert.match(f.text(), /\[x\] Main session/, "the tick shows on the visible row");
	} finally {
		f.ui.dispose();
	}
});

it("the reply panel marks and clears the exact target from the keyboard and keeps the draft", async () => {
	const f = setup(
		async (input) => {
			if (input.action === "list")
				return { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
			return page("t1", [event(1, { message: "First claim" }), event(2, { message: "Second claim" })]);
		},
		140,
		40,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\r");
		f.ui.handleInput("\r");
		for (const char of "Draft r stays") f.ui.handleInput(char);
		assert.equal(
			f.state.threads?.drafts.get("t1")?.text,
			"Draft r stays",
			"a printable key in the field is text, never the reply key",
		);
		f.ui.handleInput("\u001b");
		await settle();
		f.ui.handleInput("r");
		await settle();
		assert.equal((f.text().split("\n").at(-1) ?? "").trimEnd(), "↑↓ choose · enter reply · r exchange · esc exchange");
		assert.match(f.text(), /#2 Designer · Second claim/);
		f.ui.handleInput("\u001b[B");
		f.ui.handleInput("\r");
		await settle();
		const draft = f.state.threads?.drafts.get("t1");
		assert.equal(draft?.replyTo, 1, "the chosen post is the reply target");
		assert.equal(draft?.text, "Draft r stays", "the draft stays");
		assert.match(f.text(), /reply to #1/);
		assert.doesNotMatch(f.text(), /· replying/, "reply state stays in the field, not post headers");
		f.ui.handleInput("\u001b");
		await settle();
		f.ui.handleInput("r");
		await settle();
		f.ui.handleInput("\r");
		await settle();
		assert.equal(f.state.threads?.drafts.get("t1")?.replyTo, undefined, "Enter on the marked post clears it");
		assert.equal(f.state.threads?.drafts.get("t1")?.text, "Draft r stays");
		assert.doesNotMatch(f.text(), /reply to #/);
	} finally {
		f.ui.dispose();
	}
});

it("a late post failure stays with the thread that sent it", async () => {
	const sent = later<unknown>();
	const f = setup(
		async (input) => {
			if (input.action === "list")
				return {
					items: [thread("one", { updatedAt: 2_000 }), thread("two", { updatedAt: 1_000 })],
					nextCursor: null,
					coverage: { complete: true, visited: 1, omitted: 0 },
				};
			if (input.action === "post") return sent.promise;
			return page(String(input.threadId), [event(1, { message: `Body of ${String(input.threadId)}` })], {
				updatedAt: input.threadId === "one" ? 2_000 : 1_000,
			});
		},
		140,
		40,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\r");
		f.ui.handleInput("\r");
		for (const char of "Draft one") f.ui.handleInput(char);
		f.ui.handleInput("\r");
		await settle();
		f.ui.handleInput("\u001b");
		f.ui.handleInput("\u001b");
		f.ui.handleInput("\u001b[B");
		await settle();
		assert.equal(f.state.threads?.selected, "two");
		sent.reject(new Error("channel closed"));
		await settle();
		assert.doesNotMatch(f.text(), /not confirmed/, "thread two never shows thread one's failure");
		assert.equal(f.state.threads?.drafts.get("one")?.text, "Draft one", "the draft stays with its thread");
		f.ui.handleInput("\u001b[A");
		await settle();
		assert.match(f.text(), /not confirmed/, "returning to thread one shows its own failure");
		assert.match(f.text(), /Draft one/);
	} finally {
		f.ui.dispose();
	}
});

it("a late earlier-page failure stays with its thread and other threads keep their own state", async () => {
	const earlier = later<unknown>();
	const reread = later<unknown>();
	let readsOfOne = 0;
	const f = setup(
		async (input) => {
			if (input.action === "list")
				return {
					items: [thread("one", { updatedAt: 2_000 }), thread("two", { updatedAt: 1_000 })],
					nextCursor: null,
					coverage: { complete: true, visited: 1, omitted: 0 },
				};
			if (input.action === "read" && input.before !== undefined) return earlier.promise;
			if (input.action === "read" && input.threadId === "one") {
				readsOfOne++;
				if (readsOfOne > 1) return reread.promise;
			}
			return page(
				String(input.threadId),
				[event(3, { message: `Body of ${String(input.threadId)}` })],
				{ updatedAt: input.threadId === "one" ? 2_000 : 1_000 },
				3,
			);
		},
		140,
		40,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\r");
		await settle();
		f.ui.handleInput("\u001b[H");
		await settle();
		f.ui.handleInput("\u001b");
		f.ui.handleInput("\u001b[B");
		await settle();
		assert.equal(f.state.threads?.selected, "two");
		earlier.reject(new Error("source unreadable"));
		await settle();
		assert.doesNotMatch(
			f.text(),
			/Earlier messages could not be read/,
			"thread two does not show thread one's read failure",
		);
		f.ui.handleInput("\u001b[A");
		await settle();
		assert.equal(f.state.threads?.selected, "one");
		assert.match(f.text(), /Earlier messages could not be read/, "thread one keeps its own failure");
		reread.resolve(page("one", [event(3)], {}, null));
		await settle();
		assert.doesNotMatch(f.text(), /Earlier messages could not be read/, "a successful read replaces the failure");
	} finally {
		f.ui.dispose();
	}
});

it("a refresh above the tail keeps the reader's posts in place while a following reader stays at the newest", async () => {
	const first = Array.from({ length: 20 }, (_, index) =>
		event(index + 1, { message: `Post ${String(index + 1).padStart(2, "0")}` }),
	);
	const second = [
		...first.slice(6),
		...Array.from({ length: 6 }, (_, index) => event(21 + index, { message: `Post ${21 + index}` })),
	];
	let latest = first;
	const f = setup(
		async (input) => {
			if (input.action === "list")
				return { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
			return page("t1", latest);
		},
		140,
		40,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\r");
		await settle();
		f.ui.handleInput("\u001b[H");
		f.ui.render(140);
		for (let step = 0; step < 2; step++) {
			f.ui.handleInput("\u001b[B");
			f.ui.render(140);
		}
		await settle();
		const before = f.text();
		assert.match(before, /Post 01/);
		assert.match(before, /Post 04/);
		assert.doesNotMatch(before, /Post 20/, "the reader sits above the tail");
		latest = second;
		f.ui.handleInput("\x12");
		await settle();
		const after = f.text();
		assert.match(after, /Post 01/, "the reader's first post stays visible after six new events");
		assert.match(after, /Post 04/);
		assert.doesNotMatch(after, /Post 20/, "the window did not move toward the newest line");
		f.resize(100, 32);
		const resized = stripVTControlCharacters(f.ui.render(100).join("\n"));
		assert.match(resized, /Post 01/, "a resize keeps the reader's post at the top");
		f.ui.render(140);
		f.ui.handleInput("\u001b[F");
		await settle();
		assert.match(f.text(), /Post 26/, "End follows the newest line");
		latest = [...second.slice(7), event(27, { message: "Post 27" })];
		f.ui.handleInput("\x12");
		await settle();
		assert.match(f.text(), /Post 27/, "a reader at the newest line keeps following");
	} finally {
		f.ui.dispose();
	}
});

it("an empty partial discovery states what the read did not reach and offers retry", async () => {
	let calls = 0;
	let listing: Record<string, unknown> = {
		items: [],
		nextCursor: null,
		coverage: { complete: false, visited: 4, omitted: 2, unavailable: 1 },
		sources: [{ sessionId: "other", omitted: 3, unavailable: true }],
	};
	const f = setup(
		async (input) => {
			if (input.action !== "list") return page("t1", []);
			calls++;
			return listing;
		},
		140,
		40,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		assert.match(f.text(), /No threads found; some could not be read/, "an empty partial discovery explains the gap");
		assert.match(f.text(), /No threads in the pages read/);
		const pane = () =>
			f
				.text()
				.split("\n")
				.map((line) => line.split("│")[1] ?? "")
				.join(" ")
				.replace(/\s+/g, " ");
		assert.match(
			pane(),
			/1 source storage is unavailable, 2 threads are omitted, 1 record is unavailable/,
			"the gap names what stopped the read",
		);
		assert.match(f.text(), /ctrl\+r to read/, "the retry route is in the footer or the pane");
		assert.doesNotMatch(f.text(), /No threads yet/, "a partial read is not an absence");
		const before = calls;
		f.ui.handleInput("\x12");
		await settle();
		assert.equal(calls, before + 1, "Retry reads the list again");
		listing = { items: [], nextCursor: null, coverage: { complete: true, visited: 4, omitted: 0 } };
		f.ui.handleInput("\x12");
		await settle();
		assert.match(f.text(), /No threads yet\./, "a complete empty read says so");
	} finally {
		f.ui.dispose();
	}
});

it("an unchanged refresh of the list keeps the count row stable and still shows real changes", async () => {
	const pending = later<Record<string, unknown>>();
	const changed = later<Record<string, unknown>>();
	let reads = 0;
	const one = { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
	const two = {
		items: [thread("t1"), thread("t2")],
		nextCursor: null,
		coverage: { complete: true, visited: 2, omitted: 0 },
	};
	const f = setup(
		async (input) => {
			if (input.action !== "list") return page(String(input.threadId), [event(1)]);
			reads++;
			return reads === 1 ? one : reads === 2 ? pending.promise : changed.promise;
		},
		80,
		24,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		const row = () =>
			f
				.text()
				.split("\n")
				.find((line) => line.trim() === "1 thread") ?? "";
		assert.equal(row().trim(), "1 thread");
		const before = row();
		f.ui.handleInput("\x12");
		assert.equal(row(), before, "a pending refresh leaves the count row as it was");
		pending.resolve(one);
		await settle();
		assert.equal(row(), before, "an unchanged refresh publishes the same row");
		f.ui.handleInput("\x12");
		changed.resolve(two);
		await settle();
		assert.match(f.text(), /2 threads/, "a real change still appears");
	} finally {
		f.ui.dispose();
	}
});

it("the message field keeps every letter as text, including x, at the minimum width", async () => {
	const f = setup(
		async (input) => {
			if (input.action === "list")
				return { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
			return page("t1", [event(1)]);
		},
		60,
		20,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\r");
		f.ui.handleInput("\r");
		await settle();
		const footer = () => (f.text().split("\n").at(-1) ?? "").trimEnd();
		assert.match(footer(), /^enter send · .*esc exchange$/);
		f.ui.handleInput("x");
		assert.equal(f.state.threads?.drafts.get("t1")?.text, "x", "x inserts text instead of opening a menu");
		f.ui.handleInput("y");
		assert.equal(f.state.threads?.drafts.get("t1")?.text, "xy");
	} finally {
		f.ui.dispose();
	}
});

it("the read control in More retries failed discovery and a failed thread read", async () => {
	let listFails = false;
	let readFails = false;
	let lists = 0;
	const f = setup(
		async (input) => {
			if (input.action === "list") {
				lists++;
				if (listFails) throw new Error("store unreadable");
				return { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
			}
			if (readFails) throw new Error("page unreadable");
			return page("t1", [event(1)]);
		},
		140,
		40,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		assert.doesNotMatch(f.text().split("\n").at(-1) ?? "", /retry|read again/iu);
		f.ui.handleInput("x");
		await settle();
		assert.match(f.text(), /ctrl\+r\s+Read again/, "More lists the same action with its key");
		f.ui.handleInput("\u001b");
		await settle();
		const before = lists;
		f.ui.handleInput("\x12");
		await settle();
		assert.equal(lists, before + 1, "the key reads the list again while the control sits in More");
		listFails = true;
		f.ui.handleInput("\x12");
		await settle();
		assert.match(f.text(), /Threads could not be read/);
		listFails = false;
		readFails = true;
		f.ui.handleInput("\x12");
		await settle();
		assert.match(f.text(), /The thread could not be read/);
		readFails = false;
		f.ui.handleInput("\x12");
		await settle();
		assert.doesNotMatch(f.text(), /The thread could not be read/);
	} finally {
		f.ui.dispose();
	}
});

it("a clicked hint whose key has no terminal form warns and sends nothing", async () => {
	const custom = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.input.newLine": ["ctrl+escape"] });
	const state = { selected: undefined as string | undefined, drafts: new Map() };
	const view = new ThreadsView({
		tui: { terminal: { rows: 24, columns: 140 }, requestRender() {} } as unknown as TUI,
		theme,
		keys: custom,
		state,
		collaborate: async (input) =>
			input.action === "list"
				? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
				: page("t1", [event(1, { message: "Body of t1" })]),
		nameFor: (id) => id,
		exactTime: () => false,
		toggleTime() {},
		redraw() {},
		onExit() {},
	});
	try {
		view.open();
		await settle();
		view.handleInput("\r");
		view.handleInput("\r");
		const newline = view.footer().controls.find((control) => control.id === "newline");
		assert.ok(newline, "the message field lists its newline key");
		newline.run("ctrl+escape");
		const text = stripVTControlCharacters(view.render(140, 22, 60).join("\n"));
		assert.match(text, /The ctrl\+esc key has no clickable form here\./);
		assert.equal(state.drafts.get("t1")?.text ?? "", "", "no key reaches the draft");
	} finally {
		view.dispose();
	}
});

it("unknown main authors gain distinct short identities only when more than one posts", async () => {
	const first = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
	const second = "aaaaaaaa-cccc-dddd-eeee-ffffffffffff";
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("t1", [event(1, { sender: first }), event(2, { sender: second })], { integrator: first }),
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		assert.match(f.text(), /Main session aaaaaaaa-b · lead/);
		assert.match(f.text(), /Main session aaaaaaaa-c/);
		assert.doesNotMatch(f.text(), /aaaaaaaa-bbbb|aaaaaaaa-cccc/);
	} finally {
		f.ui.dispose();
	}
});

it("arrow scrolling to the top loads one earlier page while concurrent requests stay bounded", async () => {
	const pending = later<CollaborationPage>();
	const latest = Array.from({ length: 12 }, (_, index) => event(index + 20));
	const f = setup(
		async (input) =>
			input.action === "list"
				? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
				: input.before
					? pending.promise
					: page("t1", latest, {}, 20),
		136,
		24,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\r");
		f.ui.render(136);
		for (let step = 0; step < latest.length * 10; step++) {
			f.ui.handleInput("\u001b[A");
			f.ui.render(136);
		}
		await settle();
		assert.equal(f.calls.filter((call) => call.before === 20).length, 1, "only one earlier read stays in flight");
		pending.resolve(page("t1", [event(1, { message: "Earlier words" })]));
		await settle();
		assert.match(f.text(), /Earlier words/);
		assert.match(f.text(), /Start of the thread/);
		assert.equal(f.calls.filter((call) => call.before !== undefined).length, 1);
	} finally {
		f.ui.dispose();
	}
});

it("a click on the post time toggles its date without starting a reply", async () => {
	const f = setup(
		async (input) =>
			input.action === "list"
				? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
				: page("t1", [event(1)]),
		136,
		43,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		const rows = f.text().split("\n");
		const header = rows.findIndex((line) => line.includes("Designer · lead"));
		const ago = rows[header]?.lastIndexOf("ago") ?? -1;
		assert.ok(ago > 0);
		f.click(ago, header);
		await settle();
		assert.doesNotMatch(f.text().split("\n")[header] ?? "", /ago/);
		assert.equal(f.state.threads?.drafts.get("t1")?.replyTo, undefined);
		assert.match(f.text().split("\n").at(-1) ?? "", /↑↓ select/);
	} finally {
		f.ui.dispose();
	}
});

it("operator posts are named You with the via session tag before lead and no model row", async () => {
	const f = setup(async (input) =>
		input.action === "list"
			? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
			: page("t1", [
					event(1, { sender: "one", message: "Model post" }),
					event(2, { sender: "one", origin: "operator", message: "Operator post" }),
				]),
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		const rows = f.text().split("\n");
		const operator = rows.findIndex((line) => line.includes("You · via Designer · lead"));
		assert.ok(operator > 0, "the operator post names You and its session before the lead label");
		assert.doesNotMatch(rows[operator + 1] ?? "", /test\/model/, "an operator post has no model row");
		const model = rows.findIndex((line) => line.includes("Designer · lead") && !line.includes("You"));
		assert.ok(model > 0, "a non-operator post keeps its author name");
		assert.doesNotMatch(rows[model] ?? "", /via|You/);
		assert.match(rows[model + 1] ?? "", /test\/model/, "a non-operator post keeps its model row");
		assert.match(f.text(), /Operator post/);
	} finally {
		f.ui.dispose();
	}
});

it("the exchange follows the newest complete posts, the newest top, or the first row when all fit", async () => {
	const short = Array.from({ length: 10 }, (_, index) =>
		event(index + 1, { message: `Post ${String(index + 1).padStart(2, "0")}` }),
	);
	const open = async (events: CollaborationEvent[], height: number) => {
		const f = setup(
			async (input) =>
				input.action === "list"
					? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
					: page("t1", events),
			140,
			height,
		);
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\r");
		await settle();
		return f;
	};
	const partial = await open(short, 30);
	try {
		const following = partial.text();
		assert.doesNotMatch(following, /Post 07/, "the window starts at the earliest post whose successors all fit");
		assert.match(following, /Designer[^\n]*\n[\s\S]*Post 08[\s\S]*Post 10/);
		partial.ui.handleInput("\x1b[F");
		assert.equal(partial.text(), following, "End keeps the start of post 8, not the headerless tail of post 7");
		partial.ui.handleInput("\x1b[H");
		assert.match(partial.text(), /Post 01/, "Home moves the reader above the tail");
		partial.ui.handleInput("\x1b[F");
		assert.equal(partial.text(), following, "End follows complete posts again from the earlier position");
	} finally {
		partial.ui.dispose();
	}
	const complete = await open(short.slice(0, 5), 60);
	try {
		const screen = complete.text();
		assert.match(screen, /Start of the thread/, "a window that fits every post starts at the document top");
		for (const post of ["Post 01", "Post 02", "Post 05"]) assert.match(screen, new RegExp(post));
	} finally {
		complete.ui.dispose();
	}
	const tall = Array.from({ length: 18 }, (_, index) => `Line ${index + 1}`).join("\n\n");
	const newest = await open([event(1, { message: tall })], 34);
	try {
		const screen = newest.text();
		assert.doesNotMatch(screen, /Start of the thread/, "the newest post starts at its own top when it is too tall");
		assert.match(screen, /Line 1/);
		assert.match(screen, /↓ \d+ lines? below/, "the window sits above the newest line");
		newest.ui.handleInput("\x1b[B");
		assert.notEqual(newest.text(), screen, "a scroll moves inside the newest post");
		newest.ui.handleInput("\x1b[F");
		const end = newest.text();
		assert.doesNotMatch(end, /lines below/, "End goes to the last row inside the newest post");
		assert.match(end, /Line 18/);
		const clickBelow = () => {
			const y = newest
				.text()
				.split("\n")
				.findIndex((line) => /↓ \d+ lines? below/.test(line));
			assert.ok(y > 0);
			assert.ok(newest.click(newest.width - 2, y)?.handled);
		};
		newest.ui.handleInput("\x1b[H");
		assert.match(newest.text(), /Start of the thread/);
		clickBelow();
		assert.equal(newest.text(), screen, "from above the newest post a click follows, like End");
		newest.ui.handleInput("\x1b[B");
		clickBelow();
		assert.equal(newest.text(), end, "inside the newest post a click goes to the last row, like End");
	} finally {
		newest.ui.dispose();
	}
});

it("a post previews only when it renders more than 40 lines", async () => {
	const body = (count: number) => Array.from({ length: count }, (_, index) => `Line ${index + 1}`).join("\n\n");
	const render = async (count: number) => {
		const f = setup(
			async (input) =>
				input.action === "list"
					? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
					: page("t1", [event(1, { message: body(count) })]),
			140,
			38,
		);
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\r");
		await settle();
		return f;
	};
	const atForty = await render(20);
	try {
		assert.doesNotMatch(atForty.text(), /more lines/, "39 rendered body lines stay whole");
		assert.match(atForty.text(), /Line 1/);
	} finally {
		atForty.ui.dispose();
	}
	const aboveForty = await render(21);
	try {
		assert.match(aboveForty.text(), /▸ \d+ more lines/, "41 rendered body lines open as a preview");
	} finally {
		aboveForty.ui.dispose();
	}
});

it("the post field shows only while focused, drafted, replied or pending", async () => {
	const f = setup(
		async (input) =>
			input.action === "list"
				? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
				: page("t1", [event(1, { message: "First" }), event(2, { message: "Second" })]),
		140,
		40,
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		f.ui.handleInput("\r");
		await settle();
		assert.doesNotMatch(f.text(), /Post to Thread t1/, "the field is hidden while the exchange has focus");
		f.ui.handleInput("\r");
		await settle();
		assert.match(f.text(), /Post to Thread t1/, "the field shows while it has focus");
		for (const char of "Draft") f.ui.handleInput(char);
		f.ui.handleInput("\u001b");
		await settle();
		assert.match(f.text(), /Post to Thread t1/, "a draft keeps the field shown");
		f.ui.handleInput("\r");
		await settle();
		for (let step = 0; step < 5; step++) f.ui.handleInput("\u007f");
		f.ui.handleInput("\u001b");
		await settle();
		assert.doesNotMatch(f.text(), /Post to Thread t1/, "an empty, unfocused field hides");
		f.ui.handleInput("r");
		await settle();
		f.ui.handleInput("\r");
		await settle();
		assert.match(f.text(), /Post to Thread t1/, "a reply target keeps the field shown");
		assert.match(f.text(), /reply to #2/);
		f.ui.handleInput("\u001b");
		await settle();
		assert.match(f.text(), /Post to Thread t1/, "a reply target keeps it shown outside the field");
		f.ui.handleInput("r");
		await settle();
		f.ui.handleInput("\r");
		await settle();
		f.ui.handleInput("\u001b");
		await settle();
		assert.doesNotMatch(f.text(), /Post to Thread t1/, "clearing the reply hides an empty field");
		const draft = f.state.threads?.drafts.get("t1");
		assert.ok(draft);
		draft.pending = true;
		assert.match(f.text(), /Post to Thread t1/, "a pending post keeps the field shown");
		draft.pending = false;
		assert.doesNotMatch(f.text(), /Post to Thread t1/);
	} finally {
		f.ui.dispose();
	}
});

it("a framed Threads view resizes by click and key without taking z from the composer", async () => {
	const f = setup(
		async (input) =>
			input.action === "list"
				? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
				: page("t1", [event(1)]),
		140,
		40,
		theme,
		{ viewRows: dashboardRows },
	);
	try {
		await turn();
		f.ui.openNamedAction("threads");
		await settle();
		const footer = () => (f.text().split("\n").at(-1) ?? "").trimEnd();
		assert.match(footer(), /z expand/);
		assert.equal(f.ui.render(f.width).length, 24);
		f.click(footer().indexOf("z expand") + 1, f.ui.render(f.width).length - 1, f.ui.render(f.width).length);
		await settle();
		assert.match(footer(), /z shrink/);
		assert.equal(f.ui.render(f.width).length, 36, "the view takes most of the window");
		f.ui.handleInput("z");
		await settle();
		assert.match(footer(), /z expand/);
		assert.equal(f.ui.render(f.width).length, 24, "z restores the usual share");
		f.ui.handleInput("\r");
		await settle();
		f.ui.handleInput("\r");
		await settle();
		assert.doesNotMatch(footer(), /z (expand|shrink)/, "the field's letters hide the size action");
		f.ui.handleInput("z");
		assert.equal(f.state.threads?.drafts.get("t1")?.text, "z", "z is text while the field has focus");
	} finally {
		f.ui.dispose();
	}
});

it("a top-clipped thread does not claim the blank row after it", async () => {
	const width = 140;
	const height = 5;
	const state = { selected: undefined as string | undefined, drafts: new Map() };
	const view = new ThreadsView({
		tui: { terminal: { rows: height, columns: width }, requestRender() {} } as unknown as TUI,
		theme,
		keys: new KeybindingsManager(TUI_KEYBINDINGS),
		state,
		collaborate: async (input) =>
			input.action === "list"
				? {
						items: [thread("open"), thread("closed", { closed: true })],
						nextCursor: null,
						coverage: { complete: true, visited: 1, omitted: 0 },
					}
				: page("open", [event(1)]),
		nameFor: (id) => id,
		exactTime: () => false,
		toggleTime() {},
		redraw() {},
		onExit() {},
	});
	try {
		view.open();
		await settle();
		const lines = () =>
			view.render(width, height, 48).map((line) => stripVTControlCharacters(line.split("│")[0] ?? ""));
		const mouse = (y: number) => ({
			type: "click" as const,
			button: "left" as const,
			x: 2,
			y,
			screenX: 2,
			screenY: y,
			width,
			height,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		});
		assert.match(lines()[1], /Thread open/u);
		assert.equal(view.handleMouse({ ...mouse(1), type: "wheel", button: "none", wheelDelta: 1 })?.handled, true);
		const clipped = lines();
		assert.match(clipped[1], /2 members/u);
		assert.equal(clipped[2].trim(), "");
		assert.match(clipped[3], /Closed/u);
		assert.equal(view.handleMouse(mouse(2)), undefined, "the separator is not part of the thread");
		assert.equal(view.handleMouse(mouse(1))?.handled, true, "the visible metadata still selects the thread");
	} finally {
		view.dispose();
	}
});

it("a thread post keeps a role label that fits in cells but not in UTF-16 units", async () => {
	const width = 140;
	const height = 26;
	const visibleName = "e\u0301".repeat(45);
	const view = new ThreadsView({
		tui: { terminal: { rows: height, columns: width }, requestRender() {} } as unknown as TUI,
		theme,
		keys: new KeybindingsManager(TUI_KEYBINDINGS),
		state: { selected: undefined, drafts: new Map() },
		collaborate: async (input) =>
			input.action === "list"
				? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
				: page("t1", [event(1, { origin: "operator" })]),
		nameFor: () => visibleName,
		exactTime: () => false,
		toggleTime() {},
		redraw() {},
		onExit() {},
	});
	try {
		view.open();
		await settle();
		const rows = view.render(width, height, 48).map(stripVTControlCharacters);
		const author = rows.find((line) => line.includes("You"));
		assert.ok(author);
		assert.ok(author.includes(`You · via ${visibleName} · lead`));
		assert.equal(visibleWidth(author), width);
	} finally {
		view.dispose();
	}
});

it("an unchanged exchange frame reads each sender once and returns the assembled rows", async () => {
	const senders = ["aaaaaaaa-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000002"];
	const events = Array.from({ length: 20 }, (_, index) =>
		event(index + 1, { sender: senders[index % 2], message: `Post ${index + 1}` }),
	);
	let lookups = 0;
	const state = { selected: undefined as string | undefined, drafts: new Map() };
	const view = new ThreadsView({
		tui: { terminal: { rows: 40, columns: 140 }, requestRender() {} } as unknown as TUI,
		theme,
		keys: new KeybindingsManager(TUI_KEYBINDINGS),
		state,
		collaborate: async (input) =>
			input.action === "list"
				? { items: [thread("t1")], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } }
				: page("t1", events),
		nameFor: (id) => id,
		modelFor: () => {
			lookups++;
			return undefined;
		},
		exactTime: () => false,
		toggleTime() {},
		redraw() {},
		onExit() {},
	});
	try {
		view.open();
		await settle();
		const first = stripVTControlCharacters(view.render(140, 38, 60).join("\n"));
		assert.match(first, /Post 20/u);
		lookups = 0;
		assert.equal(stripVTControlCharacters(view.render(140, 38, 60).join("\n")), first);
		assert.ok(lookups <= senders.length);
	} finally {
		view.dispose();
	}
});
