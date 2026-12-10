import assert from "node:assert/strict";
import { test } from "node:test";
import { plain, scripts } from "../../test/load.mts";

const model = scripts(["app/library/model.ts"], { reader: {} }).reader.libraryModel;
const same = (actual: unknown, expected: unknown) => assert.deepEqual(plain(actual), expected);

function stored(id: string, patch: Partial<LibraryStoredRow> = {}): LibraryStoredRow {
	const full = `md-${id.padStart(20, "0")}`;
	return {
		id: full,
		ref: `stored:${full}`,
		kind: "published",
		title: `Title ${id}`,
		folder: "harness",
		revision: 1,
		updatedAt: "2026-12-01T00:00:00Z",
		readAt: null,
		standing: "inbox",
		...patch,
	};
}
const draft = (ref: string, title: string): LibraryDraftRow => ({
	ref,
	kind: "draft",
	title,
	subtitle: "Retained draft",
	age: "2026-12-01T00:00:00Z",
});
const repo = (ref: string, path: string, title: string): LibraryRepositoryRow => ({
	ref,
	kind: "repository",
	path,
	title,
	updatedAt: "2026-12-01T00:00:00Z",
	readAt: null,
});

test("an age reads in a few characters and the year only when it differs", () => {
	const now = Date.parse("2026-12-10T12:00:00Z");
	assert.equal(model.age("2026-12-10T11:59:40Z", now), "now");
	assert.equal(model.age("2026-12-10T11:55:00Z", now), "5 min");
	assert.equal(model.age("2026-12-10T09:00:00Z", now), "3 h");
	assert.equal(model.age("2026-12-08T12:00:00Z", now), "2 d");
	assert.match(model.age("2026-03-12T12:00:00Z", now), /^1[12] Mar$/u);
	assert.match(model.age("2025-03-12T12:00:00Z", now), /^1[12] Mar 2025$/u);
	assert.equal(model.age(null, now), "");
	assert.equal(model.age("not a date", now), "");
});

test("the quiet line names the folder and the revision, or the kind when no folder is known", () => {
	assert.equal(model.meta(stored("1", { revision: 3 })), "harness · revision 3");
	assert.equal(model.meta(stored("2", { folder: null, kind: "response" })), "Response capture · revision 1");
	assert.equal(model.meta(draft("d", "Notes")), "Retained draft");
	assert.equal(model.meta(repo("r", "reviews/plan.md", "Plan")), "reviews/plan.md");
	assert.equal(model.stored(repo("r", "reviews/plan.md", "Plan")), false);
});

test("title matches come first and matches in text follow under In text, without repeats", () => {
	const rows = [stored("1", { title: "Release notes" }), stored("2", { title: "Plan" })];
	const search: LibrarySearch = {
		rows: [
			{
				id: rows[0].id,
				ref: rows[0].ref,
				kind: "published",
				title: "Release notes",
				standing: "inbox",
				excerpt: { line: 2, text: "notes" },
			},
			{
				id: rows[1].id,
				ref: rows[1].ref,
				kind: "published",
				title: "Plan",
				standing: "inbox",
				excerpt: { line: 9, text: "the notes" },
			},
		],
		searched: 2,
		candidates: 2,
		complete: true,
	};
	same(
		model
			.entries(rows, "NOTES", search)
			.map((entry) => (entry.type === "head" ? entry.text : `${entry.type}:${entry.row.title}`)),
		["row:Release notes", "In text", "match:Plan"],
	);
	assert.equal(model.entries(rows, "", search).length, 2);
	assert.equal(model.entries(rows, "notes", { ...search, rows: search.rows.slice(0, 1) }).length, 1);
});

test("Recent merges Inbox and Kept, last read first, then by update, filtered and capped", () => {
	const inbox = [
		stored("1", { readAt: "2026-12-02T00:00:00Z" }),
		stored("2", { updatedAt: "2026-12-05T00:00:00Z" }),
		stored("3", { readAt: "2026-12-09T00:00:00Z", title: "Other" }),
	];
	const kept = [stored("4", { standing: "kept", readAt: "2026-12-04T00:00:00Z" }), inbox[0]];
	same(
		model.recent(inbox, kept, "", 10).map((row) => row.id.slice(-1)),
		["3", "4", "1", "2"],
	);
	same(
		model.recent(inbox, kept, "title", 2).map((row) => row.id.slice(-1)),
		["4", "1"],
	);
});

test("a selection is one row, a Command toggle or a Shift range that skips the In text heading", () => {
	const entries: LibraryEntry[] = [
		{ type: "row", row: stored("1") },
		{ type: "row", row: stored("2") },
		{ type: "head", text: "In text" },
		{
			type: "match",
			row: {
				id: stored("3").id,
				ref: stored("3").ref,
				kind: "file",
				title: "T",
				standing: "kept",
				excerpt: { line: 1, text: "x" },
			},
		},
	];
	const key = (i: number) => stored(String(i)).id;
	let selection = model.select(entries, { keys: [], anchor: -1, focus: -1 }, 0, "one");
	same(selection, { keys: [key(1)], anchor: 0, focus: 0 });
	selection = model.select(entries, selection, 3, "range");
	same(selection, { keys: [key(1), key(2), key(3)], anchor: 0, focus: 3 });
	selection = model.select(entries, selection, 1, "toggle");
	same(selection.keys, [key(1), key(3)]);
	same(model.select(entries, selection, 2, "one"), plain(selection));
});

test("the nearest row skips the In text heading and is -1 for an empty list", () => {
	const row = (id: string): LibraryEntry => ({ type: "row", row: stored(id) });
	const head: LibraryEntry = { type: "head", text: "In text" };
	const match: LibraryEntry = {
		type: "match",
		row: {
			id: stored("9").id,
			ref: stored("9").ref,
			kind: "file",
			title: "T",
			standing: "inbox",
			excerpt: { line: 1, text: "x" },
		},
	};
	assert.equal(model.nearest([row("1"), row("2")], 0), 0);
	assert.equal(model.nearest([row("1"), row("2")], -1), 0);
	assert.equal(model.nearest([row("1"), row("2")], 7), 1);
	assert.equal(model.nearest([head, match], 0), 1);
	assert.equal(model.nearest([row("1"), head], 1), 0);
	assert.equal(model.nearest([], 0), -1);
});

test("Keep and Trash actions follow the standing of every selected document", () => {
	const inbox = { standing: "inbox" as const },
		kept = { standing: "kept" as const },
		trash = { standing: "trash" as const };
	assert.equal(model.keepAction([inbox, kept]), "keep");
	assert.equal(model.keepAction([kept, kept]), "unkeep");
	assert.equal(model.keepAction([kept, trash]), null);
	assert.equal(model.keepAction([]), null);
	assert.equal(model.trashAction([inbox, kept]), "trash");
	assert.equal(model.trashAction([trash, trash]), "restore");
	assert.equal(model.trashAction([trash, inbox]), null);
});

test("limits and standing read in words", () => {
	assert.equal(model.boundLine({ bounded: false, shown: 10, total: 10 }), "");
	assert.equal(
		model.boundLine({ bounded: true, shown: 2000, total: 2400 }),
		"Showing 2,000 of 2,400 documents. The Library reads at most 2,000 entries of the store.",
	);
	assert.equal(
		model.searchLine({ rows: [], searched: 20, candidates: 340, complete: false }),
		"Searched the text of 20 of 340 documents.",
	);
	assert.equal(model.searchLine({ rows: [], searched: 3, candidates: 3, complete: true }), "");
	assert.equal(model.standingWords("kept"), "Kept");
	assert.equal(model.standingWords("trash"), "In Trash");
	assert.equal(model.standingWords("inbox"), "");
	assert.equal(model.standingWords(null), "");
	assert.equal(model.documentOf(`store:${"a".repeat(32)}:md-0123456789abcdef0123`), "md-0123456789abcdef0123");
	assert.equal(model.documentOf("md-0123456789abcdef0123"), "md-0123456789abcdef0123");
	assert.equal(model.documentOf("file:/tmp/a.md"), null);
});
