import assert from "node:assert/strict";
import { it } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { EffortPrompt } from "./effort-awareness.ts";
import { NativeEffortNotes } from "./effort-notes-native.ts";
import { effortRowKey, type EffortPromptRow } from "./effort-update.ts";

const conversation = 1 as ConversationId;
const row = (id: string, purpose = "work"): EffortPromptRow => ({
	key: effortRowKey("Related effort", id),
	label: "Related effort",
	value: { id, purposeClaim: purpose },
});
const prompt = (...rows: EffortPromptRow[]): EffortPrompt => ({
	text: ["Header.", ...rows.map((item) => `${item.label}: ${JSON.stringify(item.value)}`), "Pointer."].join("\n"),
	rows,
});
const user = (text: string, timestamp: number): Message => ({ role: "user", content: text, timestamp });
const noteTexts = (messages: readonly Message[] | undefined) =>
	(messages ?? []).flatMap((message) =>
		message.role === "user" && Array.isArray(message.content)
			? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
			: [],
	);
const notes = (messages: readonly Message[] | undefined) =>
	(messages ?? []).flatMap((message, index) =>
		message.role === "user" &&
		Array.isArray(message.content) &&
		message.content.some((part) => part.type === "text" && part.text.startsWith("<agent-efforts-update>"))
			? [index]
			: [],
	);
const stale = (messages: readonly Message[] | undefined) =>
	noteTexts(messages).some((text) => text.includes("out of date"));
const shownSection = (text: string) => ({ "agent-efforts": `<agent-efforts>\n${text}\n</agent-efforts>` });

/**
 * The fixture keeps the section Durable would have committed in context. A conversation's first
 * render is a fresh window; a later render is established. An explicit `fresh` overrides that.
 */
function host(limit = 256) {
	const native = new NativeEffortNotes(limit);
	let current = prompt(row("a"));
	let reads = 0;
	const shown: Record<string, string> = {};
	const started = new Set<ConversationId>();
	const section = async (run: string, override?: Record<string, string>, id = conversation, fresh?: boolean) => {
		const context = override ?? shown;
		const text = await native.section(
			{ conversationId: id, shown: context, run, fresh: fresh ?? !started.has(id) },
			async () => {
				reads++;
				return current;
			},
			"unavailable",
		);
		started.add(id);
		if (id === conversation && text !== undefined)
			shown["agent-efforts"] = `<agent-efforts>\n${text}\n</agent-efforts>`;
		return text;
	};
	return {
		native,
		section,
		shown,
		set: (next: EffortPrompt) => {
			current = next;
		},
		reads: () => reads,
	};
}

it("reads once per run, keeps the section and anchors the change after the run's last message", async () => {
	const fixture = host();
	const baseline = await fixture.section("run-1");
	assert.equal(baseline, prompt(row("a")).text);
	assert.equal(await fixture.section("run-1"), baseline, "a later round of the same run keeps the section");
	assert.equal(fixture.reads(), 1, "a later round reads nothing");
	const first = [user("start", 1)];
	assert.equal(fixture.native.request(conversation, first), undefined, "no change, no note");
	fixture.set(prompt(row("a"), row("b")));
	const second = [...first, { role: "assistant", content: [], timestamp: 2 } as unknown as Message, user("next", 3)];
	assert.equal(await fixture.section("run-2"), baseline);
	const withNote = fixture.native.request(conversation, second);
	assert.deepEqual(notes(withNote), [3], "the note follows the message that started the run");
	const third = [...second, { role: "assistant", content: [], timestamp: 4 } as unknown as Message];
	const later = fixture.native.request(conversation, third);
	assert.deepEqual(notes(later), [3], "later requests keep the note in place");
	assert.equal(JSON.stringify(later?.slice(0, withNote?.length)), JSON.stringify(withNote));
	assert.equal(await fixture.section("run-3"), baseline);
	assert.deepEqual(notes(fixture.native.request(conversation, third)), [3], "an unchanged run adds no note");
});

it("reports again a change whose note left the context", async () => {
	const fixture = host();
	await fixture.section("run-1");
	fixture.native.request(conversation, [user("start", 1)]);
	fixture.set(prompt(row("a"), row("b")));
	await fixture.section("run-2");
	assert.deepEqual(notes(fixture.native.request(conversation, [user("start", 1), user("next", 2)])), [2]);
	// A compaction summarized the message the note followed but kept the section.
	const compacted = [user("summary", 5), user("again", 6)];
	assert.equal(fixture.native.request(conversation, compacted), undefined, "the note left with its anchor");
	await fixture.section("run-3");
	const restated = fixture.native.request(conversation, compacted);
	assert.deepEqual(notes(restated), [2]);
	assert.match(JSON.stringify(restated), /\\"id\\":\\"b\\"/u, "the change is reported again");
});

it("sizes the change against the notes the request still contains", async () => {
	const fixture = host();
	const baseline = await fixture.section("run-1");
	const first = user("start", 1);
	fixture.native.request(conversation, [first]);
	const rows = Array.from({ length: 18 }, (_, index) => row(`e${index}`, "x".repeat(110)));
	fixture.set(prompt(...rows));
	await fixture.section("run-2");
	const second = user("second", 2);
	const update = fixture.native.request(conversation, [first, second]);
	assert.equal(stale(update), false);
	assert.deepEqual(notes(update), [2]);

	// The section sees the old anchor; the request hook sees the selected context without it.
	assert.equal(await fixture.section("run-3"), baseline);
	const retained = fixture.native.request(conversation, [first, user("third", 3)]);
	assert.deepEqual(notes(retained), [2]);
	assert.deepEqual(noteTexts(retained), noteTexts(update), "the visible change is complete after the lost anchor");
});

it("closes the window with one stale notice and keeps the section", async () => {
	const fixture = host();
	const baseline = await fixture.section("run-1");
	const messages: Message[] = [user("start", 1)];
	let run = 1;
	let staleAt: number | undefined;
	for (let index = 0; index < 40 && staleAt === undefined; index++) {
		fixture.set(prompt(row("a", `purpose ${index} ${"x".repeat(900)}`)));
		assert.equal(await fixture.section(`run-${++run}`), baseline, "the section keeps its bytes");
		messages.push(user(`input ${index}`, 10 + index));
		const request = fixture.native.request(conversation, messages);
		if (stale(request)) staleAt = notes(request).length;
	}
	assert.ok(staleAt, "a change that cannot fit closes the window");
	const afterStale = notes(fixture.native.request(conversation, messages)).length;
	fixture.set(prompt(row("a", "later"), row("b")));
	assert.equal(await fixture.section(`run-${++run}`), baseline, "a closed window never changes the section");
	messages.push(user("later input", 60));
	const closed = fixture.native.request(conversation, messages);
	assert.equal(notes(closed).length, afterStale, "no reminder notes follow");
	assert.equal(stale(closed), true, "the one notice stays in place");
});

it("closes the window at one change larger than an update", async () => {
	const fixture = host();
	const baseline = await fixture.section("run-1");
	const rows = Array.from({ length: 40 }, (_, index) => row(`e${index}`, "x".repeat(200)));
	fixture.set(prompt(...rows));
	await fixture.section("run-2");
	const placed = notes(fixture.native.request(conversation, [user("start", 1)]));
	assert.deepEqual(placed, [1]);
	assert.match(JSON.stringify(fixture.native.request(conversation, [user("start", 1)])), /out of date/u);
	assert.equal(await fixture.section("run-3"), baseline);
	fixture.set(prompt(...rows, row("later")));
	assert.equal(await fixture.section("run-4"), baseline);
	assert.deepEqual(notes(fixture.native.request(conversation, [user("start", 1)])), [1], "one notice only");
});

it("keeps the section when the request hook never runs", async () => {
	const fixture = host();
	const baseline = await fixture.section("run-1");
	fixture.set(prompt(row("a"), row("b")));
	assert.equal(await fixture.section("run-2"), baseline, "the change waits for the hook");
	fixture.set(prompt(row("a"), row("b"), row("c")));
	const reads = fixture.reads();
	assert.equal(await fixture.section("run-3"), baseline, "no hook, no replacement");
	assert.equal(fixture.reads(), reads, "the closed window reads nothing");
	assert.equal(await fixture.section("run-4"), baseline);
});

it("opens a fresh window at a retained head and keeps an established missing section missing", async () => {
	const retained = new NativeEffortNotes();
	const old = prompt(row("a"));
	const next = prompt(row("a"), row("b"));
	const section = (
		shown: Record<string, string>,
		fresh: boolean,
		read: (() => Promise<EffortPrompt | undefined>) | undefined,
	) =>
		retained.section(
			{ conversationId: conversation, shown, run: "run-1", fresh },
			read ?? (async () => next),
			"unavailable",
		);
	assert.equal(
		await section(shownSection(old.text), true, async () => next),
		next.text,
		"a fresh head refreshes even when the old section was retained",
	);
	assert.equal(
		await section(shownSection(old.text), true, async () => undefined),
		"unavailable",
		"a fresh head with a failed read uses the unavailable text, not the old section",
	);
	const cold = new NativeEffortNotes();
	assert.equal(
		await cold.section(
			{ conversationId: 2 as ConversationId, shown: {}, run: "run-2", fresh: false },
			async () => next,
			"unavailable",
		),
		undefined,
		"an established window with no prior section stays missing",
	);
});

it("adopts a shown section after eviction, including the text of a failed read", async () => {
	const unavailable = "Current effort awareness is unavailable.";
	const working = prompt(row("a"));

	const first = new NativeEffortNotes();
	assert.equal(
		await first.section(
			{ conversationId: conversation, shown: {}, run: "run-1", fresh: true },
			async () => undefined,
			unavailable,
		),
		unavailable,
	);
	assert.equal(
		await first.section(
			{ conversationId: conversation, shown: shownSection(unavailable), run: "run-2", fresh: false },
			async () => working,
			unavailable,
		),
		unavailable,
		"the working read keeps the failed text",
	);
	assert.deepEqual(notes(first.request(conversation, [user("start", 1)])), [1], "its rows arrive as a note");
	assert.equal(
		await first.section(
			{ conversationId: conversation, shown: shownSection(unavailable), run: "run-3", fresh: false },
			async () => undefined,
			unavailable,
		),
		unavailable,
		"a failed read after adoption keeps the shown text",
	);

	const restarted = new NativeEffortNotes();
	assert.equal(
		await restarted.section(
			{ conversationId: conversation, shown: shownSection(unavailable), run: "run-3", fresh: false },
			async () => working,
			unavailable,
		),
		unavailable,
		"a new host adopts the failed text",
	);

	const fixture = host(1);
	const baseline = await fixture.section("run-1");
	assert.ok(baseline);
	await fixture.section("other-run", {}, 2 as ConversationId); // evicts the first conversation
	assert.equal(
		await fixture.section("run-2", shownSection(baseline)),
		baseline,
		"an evicted conversation keeps the shown text",
	);
});
