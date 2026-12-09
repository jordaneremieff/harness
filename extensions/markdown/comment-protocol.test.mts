import assert from "node:assert/strict";
import test from "node:test";
import { readCommentAction, readCommentResult } from "./comment-protocol.ts";

const threadId = "990deca7-e149-4116-803f-fbcc55c36229";
const item = {
	commentId: `${threadId}:1`,
	threadId,
	ordinal: 1,
	kind: "annotation",
	text: "Expand the example",
	quote: "milk",
	madeOnRevision: 3,
	commentState: "open",
	version: 2,
};
const page = {
	status: "comments",
	commentState: "open",
	version: 4,
	offset: 0,
	total: 2,
	nextOffset: 1,
	comments: [item],
};

test("comment pages keep origin and state, not the reader's source anchor or private inputs", () => {
	const action = readCommentAction({ op: "comments" });
	assert.deepEqual(action, { op: "comments", commentState: "open", offset: 0 });
	assert.deepEqual(
		readCommentResult({ ...page, comments: [{ ...item, sourceAnchor: "**milk**", draft: "not sent" }] }, action),
		page,
	);
	assert.throws(
		() => readCommentResult({ ...page, comments: [{ ...item, commentId: `${threadId}:2` }] }, action),
		/comments\[0\]\.commentId/u,
	);
	assert.throws(() => readCommentResult({ ...page, comments: [] }, action), /comments/u);
	assert.throws(() => readCommentResult({ ...page, nextOffset: 2 }, action), /nextOffset/u);
	assert.throws(() => readCommentAction({ op: "comments", offset: 1 }));
	const next = readCommentAction({ op: "comments", offset: 1, expectedVersion: 4 });
	assert.throws(
		() => readCommentResult({ ...page, offset: 1, total: 2, nextOffset: undefined, version: 5 }, next),
		/version/u,
	);
});

test("an addressed receipt confirms only the requested item, version and state", () => {
	const close = readCommentAction({
		op: "setComment",
		commentId: item.commentId,
		commentState: "closed",
		expectedVersion: 2,
	});
	const receipt = { status: "commentSet", commentId: item.commentId, commentState: "closed", version: 3 };
	assert.deepEqual(readCommentResult(receipt, close), receipt);
	assert.throws(() => readCommentResult({ ...receipt, version: 4 }, close), /version/u);
	assert.throws(() => readCommentResult({ ...receipt, commentState: "open" }, close), /commentState/u);
	assert.throws(() => readCommentAction({ ...close, commentId: `${threadId}:51` }));
});

test("a comment on code carries its file, side, lines and comparison", () => {
	const action = readCommentAction({ op: "comments" });
	const code = { path: "src/core/store.ts", side: "new", lines: [4, 6], comparison: "Uncommitted" };
	const row = { ...item, quote: "a\nb\nc", code };
	assert.deepEqual(readCommentResult({ ...page, comments: [row] }, action).status, "comments");
	assert.deepEqual((readCommentResult({ ...page, comments: [row] }, action) as { comments: unknown[] }).comments[0], {
		...item,
		quote: "a\nb\nc",
		code,
	});
	for (const bad of [
		{ ...code, side: "both" },
		{ ...code, lines: [6, 4] },
		{ ...code, lines: [0, 1] },
		{ ...code, lines: [4] },
		{ ...code, path: "" },
		{ ...code, hunk: "@@" },
	])
		assert.throws(
			() => readCommentResult({ ...page, comments: [{ ...item, code: bad }] }, action),
			/comments\[0\]\.code/u,
		);
	const both = { path: "src/a.ts", side: "both", lines: [9, 10], oldLines: [9, 11], comparison: "Uncommitted" };
	const changes = { path: "src/a.ts", side: "both", comparison: "Uncommitted" };
	const question = { ...item, commentId: `${threadId}:0`, ordinal: 0, kind: "question" };
	for (const place of [both, changes]) {
		const result = readCommentResult({ ...page, comments: [{ ...question, code: place }] }, action) as {
			comments: { code?: unknown }[];
		};
		assert.deepEqual(result.comments[0].code, place);
	}
	for (const bad of [
		{ ...both, oldLines: undefined },
		{ ...code, oldLines: [1, 2] },
		{ ...changes, oldLines: [1, 2] },
	])
		assert.throws(
			() => readCommentResult({ ...page, comments: [{ ...question, code: bad }] }, action),
			/code\.oldLines/u,
		);
	const overall = { ...item, commentId: `${threadId}:0`, ordinal: 0, kind: "overall", code };
	assert.throws(() => readCommentResult({ ...page, comments: [overall] }, action), /comments\[0\]\.code/u);
});
