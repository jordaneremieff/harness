import assert from "node:assert/strict";
import { test } from "node:test";
import { scripts } from "../../test/load.mts";

const ID = "0123456789abcdef0123456789abcdef01234567";
const DIGEST = `sha256:${"a".repeat(64)}`;
function bridge() {
	return scripts(["app/host/native.ts"]).reader as ReaderNamespace;
}
const project = (fields: Record<string, unknown> = {}) => ({
	v: 2,
	type: "project",
	subject: { root: "/srv/p", view: "files", path: "src/a.ts", line: 3 },
	title: "p",
	rootDisplay: "/srv/p",
	git: { available: true, head: { id: ID, short: "0123456", subject: "Start" } },
	capabilities: { chrome: "window", live: false },
	...fields,
});

test("project and projectNavigate carry a checked subject", () => {
	const { bridge: b } = bridge();
	assert.equal(b.native(project()).type, "project");
	b.native(project({ recent: [{ root: "/srv/q", name: "q" }] }));
	b.native(
		project({
			subject: { root: "/srv/p", view: "changes", compare: { kind: "commit", rev: "HEAD" }, compareDefault: true },
		}),
	);
	b.native({
		v: 2,
		type: "projectNavigate",
		subject: { root: "/srv/p", view: "changes", compare: { kind: "branch", base: "main", head: "x" } },
	});
	const bad = [
		{ subject: { root: "srv/p", view: "files" } },
		{ subject: { root: "/srv/p", view: "files", path: "../etc/passwd" } },
		{ subject: { root: "/srv/p", view: "files", path: "/etc/passwd" } },
		{ subject: { root: "/srv/p", view: "tree" } },
		{ subject: { root: "/srv/p", view: "files", line: 0 } },
		{ subject: { root: "/srv/p", view: "changes", compare: { kind: "commit", rev: "--output=/x" } } },
		{ subject: { root: "/srv/p", view: "changes", compare: { kind: "range", base: "a" } } },
		{ subject: { root: "/srv/p", view: "files", extra: 1 } },
		{ capabilities: { chrome: "tab" } },
		{ git: { available: "yes" } },
		{ recent: new Array(11).fill({ root: "/srv/q", name: "q" }) },
	];
	for (const fields of bad) assert.throws(() => b.native(project(fields)), JSON.stringify(fields));
});

test("a project sets the window chrome that Escape and Return to terminal use", () => {
	const api = bridge(),
		host = api.createNativeHost(() => undefined);
	let seen = 0;
	host.on("project", () => seen++);
	assert.equal(api.receive(project()), true);
	assert.equal(host.capabilities.returnFocus, false);
	assert.equal(api.receive(project({ capabilities: { chrome: "pane" } })), true);
	assert.equal(host.capabilities.returnFocus, true);
	assert.equal(api.receive(project({ subject: { root: "/srv/p", view: "nope" } })), false);
	assert.equal(seen, 2);
	host.dispose();
});

test("page requests for a project are closed shapes", () => {
	const { bridge: b } = bridge();
	const ok = [
		{ type: "projectTree" },
		{ type: "projectLog" },
		{ type: "projectFile", path: "a/b.ts" },
		{ type: "projectFile", path: "a/b.ts", side: ID },
		{ type: "projectCompare", compare: { kind: "uncommitted" } },
		{ type: "projectToken", compare: { kind: "range", base: ID, head: ID } },
		{ type: "projectDiff", compare: { kind: "staged" }, path: "a", oldPath: "b", context: "full" },
		{ type: "projectDiff", compare: { kind: "staged" }, path: "a", context: 3 },
		{ type: "projectOpenFile", path: "README.md", line: 4 },
		{ type: "projectReviewed", compare: { kind: "commit", rev: ID } },
		{
			type: "projectSetReviewed",
			compare: { kind: "staged" },
			path: "a",
			oldDigest: "",
			newDigest: DIGEST,
			reviewed: true,
		},
		{ type: "command", name: "openFolder", args: {} },
		{ type: "command", name: "openProject", args: { root: "/srv/q" } },
	];
	for (const fields of ok) b.page({ v: 2, id: "r1", ...fields });
	const bad = [
		{ type: "projectTree", extra: 1 },
		{ type: "projectFile", path: "../x" },
		{ type: "projectFile", path: "a", side: "-x" },
		{ type: "projectCompare", compare: { kind: "all" } },
		{ type: "projectCompare", compare: { kind: "staged", rev: "x" } },
		{ type: "projectDiff", compare: { kind: "staged" }, path: "a", context: "all" },
		{
			type: "projectSetReviewed",
			compare: { kind: "staged" },
			path: "a",
			oldDigest: "x",
			newDigest: DIGEST,
			reviewed: true,
		},
		{ type: "command", name: "openProject", args: { root: "relative" } },
		{ type: "command", name: "openFolder", args: { root: "/x" } },
	];
	for (const fields of bad) assert.throws(() => b.page({ v: 2, id: "r1", ...fields }), JSON.stringify(fields));
});

async function answer(type: string, fields: Record<string, unknown>, replyFields: Record<string, unknown>) {
	const api = bridge(),
		host = api.createNativeHost((m) => ({ v: 2, type: "reply", id: m.id, ok: true, ...replyFields }));
	try {
		return (await host.request(type, fields)) as Record<string, unknown>;
	} finally {
		host.dispose();
	}
}

test("project replies are checked by their request", async () => {
	const tree = await answer(
		"projectTree",
		{},
		{
			entries: [
				{ path: "a", kind: "dir" },
				{ path: "a/b", kind: "file", size: 3 },
			],
			truncated: false,
		},
	);
	assert.equal((tree.entries as unknown[]).length, 2);
	await answer(
		"projectFile",
		{ path: "a/b" },
		{ path: "a/b", absolute: "/srv/p/a/b", text: "x\n", size: 2, state: "text", language: "", digest: DIGEST },
	);
	await answer(
		"projectFile",
		{ path: "a/b" },
		{ path: "a/b", absolute: "/srv/p/a/b", size: 2, state: "binary", language: "", digest: DIGEST },
	);
	await answer(
		"projectCompare",
		{ compare: { kind: "uncommitted" } },
		{
			resolved: { base: { kind: "head", id: ID, label: "HEAD" }, head: { kind: "worktree", label: "Working tree" } },
			files: [
				{ path: "a", status: "M", added: 1, removed: 2 },
				{ path: "b", oldPath: "c", status: "R" },
			],
			truncated: false,
			token: "t1",
		},
	);
	await answer(
		"projectDiff",
		{ compare: { kind: "staged" }, path: "a" },
		{
			rows: [
				{ kind: "gap", text: "", count: 3 },
				{ kind: "removed", old: 4, text: "abc", words: [[0, 2]] },
				{ kind: "added", new: 4, text: "abd", words: [[2, 3]] },
			],
			hunks: [{ rowIndex: 1, header: "@@ -4 +4 @@" }],
			language: "ts",
			oldDigest: DIGEST,
			newDigest: DIGEST,
			state: "text",
		},
	);
	await answer(
		"projectLog",
		{},
		{ commits: [{ id: ID, short: "0123456", subject: "Start", time: 1 }], branch: "main", defaultBase: null },
	);
	await answer(
		"projectReviewed",
		{ compare: { kind: "staged" } },
		{ items: [{ path: "a", oldDigest: DIGEST, newDigest: "" }] },
	);
	await answer(
		"projectSetReviewed",
		{ compare: { kind: "staged" }, path: "a", oldDigest: DIGEST, newDigest: DIGEST, reviewed: false },
		{ stored: true },
	);
	await answer("projectOpenFile", { path: "README.md" }, {});
});

test("malformed project replies reject the request", async () => {
	const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
		["projectTree", {}, { entries: [{ path: "/abs", kind: "file" }], truncated: false }],
		[
			"projectFile",
			{ path: "a" },
			{ path: "b", absolute: "/srv/p/b", size: 1, state: "text", text: "", language: "", digest: DIGEST },
		],
		[
			"projectFile",
			{ path: "a" },
			{ path: "a", absolute: "/srv/p/a", size: 1, state: "text", language: "", digest: DIGEST },
		],
		[
			"projectCompare",
			{ compare: { kind: "staged" } },
			{
				resolved: { base: { kind: "x", label: "" }, head: { kind: "y", label: "" } },
				files: [{ path: "a", status: "X" }],
				truncated: false,
				token: "",
			},
		],
		[
			"projectDiff",
			{ compare: { kind: "staged" }, path: "a" },
			{
				rows: [{ kind: "added", new: 1, text: "ab", words: [[1, 5]] }],
				hunks: [],
				language: "",
				oldDigest: "",
				newDigest: "",
				state: "text",
			},
		],
		[
			"projectDiff",
			{ compare: { kind: "staged" }, path: "a" },
			{ rows: [{ kind: "gap", text: "" }], hunks: [], language: "", oldDigest: "", newDigest: "", state: "text" },
		],
		[
			"projectDiff",
			{ compare: { kind: "staged" }, path: "a" },
			{ rows: [], hunks: [{ rowIndex: 0, header: "" }], language: "", oldDigest: "", newDigest: "", state: "text" },
		],
		["projectLog", {}, { commits: [{ id: "short", short: "s", subject: "", time: 1 }] }],
		[
			"projectSetReviewed",
			{ compare: { kind: "staged" }, path: "a", oldDigest: "", newDigest: "", reviewed: true },
			{},
		],
	];
	for (const [type, fields, reply] of cases) await assert.rejects(answer(type, fields, reply), type);
});

test("new files, unavailable objects and the way back to a project validate", async () => {
	await answer("projectTree", {}, { entries: [{ path: "n", kind: "file", status: "new" }], truncated: false });
	await assert.rejects(
		answer("projectTree", {}, { entries: [{ path: "n", kind: "file", status: "old" }], truncated: false }),
	);
	await answer(
		"projectFile",
		{ path: "a" },
		{ path: "a", absolute: "/srv/p/a", size: 0, state: "unavailable", language: "", digest: "" },
	);
	await answer(
		"projectDiff",
		{ compare: { kind: "staged" }, path: "a" },
		{ rows: [], hunks: [], language: "", oldDigest: "", newDigest: DIGEST, state: "unavailable" },
	);
	const { bridge: b } = bridge();
	b.page({ v: 2, id: "r1", type: "command", name: "back", args: {} });
	assert.throws(() => b.page({ v: 2, id: "r1", type: "command", name: "back", args: { to: "x" } }));
	const metadata = (back: unknown) => ({
		v: 2,
		type: "documentMetadata",
		presentation: "p",
		previousDocumentKey: "k",
		meta: {
			documentKey: "k",
			documentId: "d",
			kind: "localFile",
			title: "T",
			shortId: "s",
			revision: null,
			revisions: [],
			digest: "g",
			capturedSource: false,
			back,
		},
	});
	b.native(metadata({ label: "Back to project" }));
	b.native(metadata(undefined));
	for (const bad of [{}, { label: "" }, { label: "x", to: "/srv" }, "Back"])
		assert.throws(() => b.native(metadata(bad)), JSON.stringify(bad));
});

test("a large tree reply passes its body limit, not the metadata limit", async () => {
	const entries = Array.from({ length: 20000 }, (_, i) => ({
		path: `dir/file-with-a-longer-name-${i}.ts`,
		kind: "file",
	}));
	const tree = await answer("projectTree", {}, { entries, truncated: false });
	assert.equal((tree.entries as unknown[]).length, 20000);
});
