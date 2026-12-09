import assert from "node:assert/strict";
import { test } from "node:test";
import { plain, scripts } from "../../test/load.mts";

const review = scripts(["app/project/review-model.ts"], { reader: {} }).reader.projectReviewModel;
const same = (actual: unknown, expected: unknown) => assert.deepEqual(plain(actual), expected);
const A = `sha256:${"a".repeat(64)}`,
	B = `sha256:${"b".repeat(64)}`,
	ID = "0123456789abcdef0123456789abcdef01234567";
const numbered = (...texts: string[]): ProjectLine[] => texts.map((text, index) => ({ number: index + 1, text }));
const fileView = (digest = A): ProjectReviewView => ({ subject: "file", path: "src/a.ts", digests: { file: digest } });
const diffView = (compare: ProjectCompare = { kind: "uncommitted" }): ProjectReviewView => ({
	subject: "compare",
	compare,
	path: "src/a.ts",
	digests: { old: A, new: B },
});
function code(result: ReturnType<ProjectReviewModelAPI["anchor"]>) {
	assert.ok("code" in result, JSON.stringify(result));
	return result.code;
}

test("an anchor takes the exact lines and up to two lines around them", () => {
	const lines = numbered("one", "two", "three", "four", "five", "six");
	same(code(review.anchor(fileView(), "file", lines, 5, 3)), {
		subject: "file",
		path: "src/a.ts",
		side: "file",
		digest: A,
		lines: [3, 5],
		quote: "three\nfour\nfive",
		before: "one\ntwo",
		after: "six",
	});
	same(code(review.anchor(fileView(), "file", lines, 1, 1)), {
		subject: "file",
		path: "src/a.ts",
		side: "file",
		digest: A,
		lines: [1, 1],
		quote: "one",
		before: "",
		after: "two\nthree",
	});
	const anchored = code(review.anchor(diffView({ kind: "commit", rev: ID }), "old", lines, 2, 2));
	same(
		[anchored.subject, anchored.compare, anchored.side, anchored.digest],
		["compare", { kind: "commit", rev: ID }, "old", A],
	);
});

test("an anchor refuses a side without a file, a long range, missing lines and a long quote", () => {
	const lines = numbered(...Array.from({ length: 600 }, (_, i) => `line ${i + 1}`));
	assert.ok("problem" in review.anchor(fileView(), "new", lines, 1, 1), "a file has no new side");
	assert.ok("problem" in review.anchor(diffView(), "file", lines, 1, 1), "a diff has no file side");
	assert.ok("problem" in review.anchor({ ...diffView(), digests: { old: "", new: B } }, "old", lines, 1, 1));
	assert.ok("code" in review.anchor(fileView(), "file", lines, 1, 500));
	assert.ok("problem" in review.anchor(fileView(), "file", lines, 1, 501), "500 lines at most");
	const gapped = lines.filter((line) => line.number !== 3);
	assert.ok("problem" in review.anchor(fileView(), "file", gapped, 2, 4), "every line must be shown");
	const long = numbered("x".repeat(8193));
	assert.ok("problem" in review.anchor(fileView(), "file", long, 1, 1), "a quote is at most 8 KiB");
	const wide = numbered("x".repeat(9000), "y", "target", "z", "w".repeat(9000));
	same(
		[
			code(review.anchor(fileView(), "file", wide, 3, 3)).before,
			code(review.anchor(fileView(), "file", wide, 3, 3)).after,
		],
		["y", "z"],
	);
});

test("a diff side has its unchanged rows and its own changes", () => {
	const rows: ProjectDiffRow[] = [
		{ kind: "context", old: 1, new: 1, text: "a" },
		{ kind: "removed", old: 2, text: "b" },
		{ kind: "added", new: 2, text: "B" },
		{ kind: "gap", count: 3, text: "" },
		{ kind: "context", old: 6, new: 6, text: "f" },
	];
	same(review.sideLines(rows, "old"), [
		{ number: 1, text: "a" },
		{ number: 2, text: "b" },
		{ number: 6, text: "f" },
	]);
	same(review.sideLines(rows, "new"), [
		{ number: 1, text: "a" },
		{ number: 2, text: "B" },
		{ number: 6, text: "f" },
	]);
});

test("a comment is placed only where its subject is shown and its side has the same digest", () => {
	const onFile = code(review.anchor(fileView(), "file", numbered("a"), 1, 1));
	assert.equal(review.placed(onFile, fileView()), true);
	assert.equal(review.placed(onFile, fileView(B)), false, "the file changed");
	assert.equal(review.sameSubject(onFile, fileView(B)), true);
	assert.equal(review.sameSubject(onFile, { ...fileView(), path: "src/b.ts" }), false);
	assert.equal(review.sameSubject(onFile, diffView()), false);
	const onDiff = code(review.anchor(diffView({ kind: "range", base: ID, head: "main" }), "new", numbered("a"), 1, 1));
	const reordered = { head: "main", base: ID, kind: "range" } as ProjectCompare;
	assert.equal(review.placed(onDiff, diffView(reordered)), true, "field order does not matter");
	assert.equal(review.placed(onDiff, diffView({ kind: "range", base: ID, head: "other" })), false);
	assert.equal(review.placed(onDiff, { ...diffView(reordered), digests: { old: A, new: A } }), false);
	assert.equal(review.placed({ ...onDiff, side: "old", digest: A }, diffView(reordered)), true);
});

test("Find this text lists each exact run of the quote, and a pending comment moves to one", () => {
	const lines = numbered("a", "b", "c", "a", "b", "a");
	same(review.findQuote(lines, "a\nb"), [1, 4]);
	same(review.findQuote(lines, "a"), [1, 4, 6]);
	same(review.findQuote(lines, "A"), []);
	same(review.findQuote([...lines].reverse(), "b\nc"), [2]);
	const gapped = lines.filter((line) => line.number !== 2);
	same(review.findQuote(gapped, "a\nc"), []);
	const before = code(review.anchor(fileView(), "file", lines, 1, 2));
	const moved = code(review.reanchor(before, fileView(B), lines, 4));
	same([moved.lines, moved.digest, moved.quote, moved.before, moved.after], [[4, 5], B, "a\nb", "b\nc", "a"]);
	assert.ok("problem" in review.reanchor(before, fileView(B), lines, 2), "the text at the target differs");
});

test("comparisons and places are named in words", () => {
	same(
		[
			{ kind: "uncommitted" },
			{ kind: "staged" },
			{ kind: "unstaged" },
			{ kind: "commit", rev: ID },
			{ kind: "commit", rev: "HEAD" },
			{ kind: "range", base: ID, head: "main" },
			{ kind: "branch", base: "main", head: "feature" },
		].map((compare) => review.compareWords(compare as ProjectCompare)),
		[
			"Uncommitted",
			"Staged",
			"Unstaged",
			"commit 0123456 against its parent",
			"commit HEAD against its parent",
			"0123456..main",
			"main...feature from the merge base",
		],
	);
	same([review.lineWords([4, 4]), review.lineWords([4, 6])], ["line 4", "lines 4\u20136"]);
	const onDiff = code(review.anchor(diffView(), "new", numbered("a", "b", "c", "d", "e", "f"), 4, 6));
	assert.equal(review.label(onDiff), "src/a.ts lines 4\u20136, new side of Uncommitted");
	const onFile = code(review.anchor(fileView(), "file", numbered("a", "b"), 1, 2));
	assert.equal(review.label(onFile), "src/a.ts lines 1\u20132, as it is now");
});

test("counts and the tray group pending comments by path and by comparison", () => {
	const lines = numbered("a", "b", "c", "d");
	const at = (view: ProjectReviewView, side: ProjectReviewSide, line: number, path = view.path) =>
		code(review.anchor({ ...view, path }, side, lines, line, line));
	const pending: ProjectPendingComment[] = [
		{ text: "one", code: at(diffView(), "new", 3, "src/b.ts") },
		{ text: "two", code: at(fileView(), "file", 2) },
		{ text: "three", code: at(diffView(), "old", 1, "src/b.ts") },
		{ text: "four", code: at(diffView({ kind: "staged" }), "new", 1) },
		{ text: "five", code: at(diffView(), "new", 2) },
	];
	same([...review.counts(pending.map((p) => p.code))].sort(), [
		["src/a.ts", 3],
		["src/b.ts", 2],
	]);
	same(review.tray(pending), [
		{
			words: "Uncommitted",
			items: [
				{ index: 4, path: "src/a.ts", lines: "line 2", side: "new side", text: "five" },
				{ index: 2, path: "src/b.ts", lines: "line 1", side: "old side", text: "three" },
				{ index: 0, path: "src/b.ts", lines: "line 3", side: "new side", text: "one" },
			],
		},
		{ words: "Files", items: [{ index: 1, path: "src/a.ts", lines: "line 2", side: "", text: "two" }] },
		{ words: "Staged", items: [{ index: 3, path: "src/a.ts", lines: "line 1", side: "new side", text: "four" }] },
	]);
});

test("Send names why it waits, and the batch is one prompt with every comment", () => {
	const anchored = code(review.anchor(fileView(), "file", numbered("a"), 1, 1));
	const one = [{ text: "Fix this", code: anchored }];
	assert.equal(
		review.sendProblem(one, "", false),
		"No Pi conversation is connected. Open this folder from Pi to send comments.",
	);
	assert.equal(review.sendProblem(one, "", false), review.notConnected);
	assert.match(review.sendProblem([], "", true), /Add a comment/);
	assert.match(
		review.sendProblem(
			Array.from({ length: 51 }, () => one[0]),
			"",
			true,
		),
		/at most 50/,
	);
	assert.match(review.sendProblem([{ text: " ", code: anchored }], "", true), /Comment 1 has no text/);
	assert.match(review.sendProblem([{ text: "x".repeat(129 * 1024), code: anchored }], "", true), /too long/);
	assert.match(review.sendProblem(one, "x".repeat(65 * 1024), true), /overall comment is too long/);
	assert.equal(review.sendProblem(one, "", true), "");
	same(review.packet(one, "  ", "project:/srv/p", "id"), {
		requestId: "id",
		threadId: "id",
		documentKey: "project:/srv/p",
		annotations: [{ text: "Fix this", code: plain(anchored) }],
	});
	assert.equal(review.packet(one, "Be brief", "project:/srv/p", "id").overall, "Be brief");
});
