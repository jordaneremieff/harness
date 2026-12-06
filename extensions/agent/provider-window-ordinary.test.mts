import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { PROVIDER_BLOCK_SECTION, type ProviderBlockNotes } from "./provider-block-notes.ts";
import { OrdinaryProviderBlockWindow } from "./provider-window-ordinary.ts";

const KEY = PROVIDER_BLOCK_SECTION;

function tagged(text: string): string {
	return `<${KEY}>\n${text}\n</${KEY}>`;
}

function system(id: string, parentId: string | null, sections?: Record<string, string | null>): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "1970-01-01T00:00:00.000Z",
		message: { role: "system", content: "", timestamp: 0, ...(sections === undefined ? {} : { sections }) },
	} as unknown as SessionEntry;
}

function user(id: string, parentId: string | null): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "1970-01-01T00:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text: "task" }], timestamp: 0 },
	} as unknown as SessionEntry;
}

function assistant(id: string, parentId: string | null): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "1970-01-01T00:00:00.000Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "answer" }],
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			stopReason: "stop",
			timestamp: 0,
		},
	} as unknown as SessionEntry;
}

function compaction(id: string, parentId: string | null, systemText?: string): SessionEntry {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: "1970-01-01T00:00:00.000Z",
		summary: "summary",
		firstKeptEntryId: id,
		tokensBefore: 10,
		...(systemText === undefined
			? {}
			: { systemMessage: { role: "system", content: "", timestamp: 0, sections: { [KEY]: tagged(systemText) } } }),
	} as unknown as SessionEntry;
}

function sessionOf(entries: readonly SessionEntry[], leaf: string | null) {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	return {
		getLeafId: () => leaf,
		getEntry: (id: string) => byId.get(id),
	};
}

function notes(text: string): ProviderBlockNotes {
	return {
		current: () => [{ provider: text, modelId: "m", timestamp: 1, evidence: "quota", conversationId: "agent" }],
	} as unknown as ProviderBlockNotes;
}

it("reads the first request of a window and reuses its text", () => {
	const window = new OrdinaryProviderBlockWindow();
	const session = sessionOf([], null);
	const first = window.read(session, notes("alpha"), 1_000);
	assert.match(first ?? "", /alpha\/m/u);
	assert.equal(window.read(session, notes("beta"), 2_000), first, "a later note does not edit the window");
	window.invalidate();
	assert.match(window.read(session, notes("beta"), 3_000) ?? "", /beta\/m/u);
});

it("returns the explicit system section the transcript shows", () => {
	const window = new OrdinaryProviderBlockWindow();
	const entries = [system("s1", null, { [KEY]: tagged("old") })];
	const session = sessionOf(entries, "s1");
	assert.equal(window.read(session, notes("next"), 1_000), "old");
});

it("reads the notes in the window a compaction starts before the new window runs", () => {
	const entries = [system("s1", null, { [KEY]: tagged("old") }), compaction("c1", "s1", "old")];
	const text = new OrdinaryProviderBlockWindow().read(sessionOf(entries, "c1"), notes("next"), 1_000);
	assert.match(text ?? "", /next\/m/u, "the retained system message does not hold stale evidence");
	const afterUser = [...entries, user("u1", "c1")];
	assert.match(
		new OrdinaryProviderBlockWindow().read(sessionOf(afterUser, "u1"), notes("next"), 1_000) ?? "",
		/next\/m/u,
		"a user message alone does not show that the new window ran",
	);
});

it("uses the compaction snapshot once the window ran", () => {
	for (const after of [system("s2", "c1"), assistant("a1", "c1")]) {
		const entries = [system("s1", null, { [KEY]: tagged("old") }), compaction("c1", "s1", "old"), after];
		assert.equal(
			new OrdinaryProviderBlockWindow().read(sessionOf(entries, after.id), notes("next"), 1_000),
			"old",
			`${after.type === "message" ? after.message.role : after.type} shows the window ran`,
		);
	}
});

it("keeps a section that the window removed from returning", () => {
	const entries = [
		system("s1", null, { [KEY]: tagged("old") }),
		compaction("c1", "s1", "old"),
		system("s2", "c1", { [KEY]: null }),
	];
	assert.equal(
		new OrdinaryProviderBlockWindow().read(sessionOf(entries, "s2"), notes("next"), 1_000),
		undefined,
		"a null section patch stops the walk instead of reviving the compaction snapshot",
	);
});

it("keeps a window that started without the section absent", () => {
	const entries = [system("s1", null), user("u1", "s1")];
	assert.equal(new OrdinaryProviderBlockWindow().read(sessionOf(entries, "u1"), notes("alpha"), 1_000), undefined);
});
