import assert from "node:assert/strict";
import { test } from "node:test";
import { plain, scripts } from "../../test/load.mts";

const api = scripts(["app/ui/highlight.ts", "app/project/model.ts"], { reader: {} }).reader;
const model = api.projectModel;
// Values from the script realm compare by structure through JSON.
const same = (actual: unknown, expected: unknown) => assert.deepEqual(plain(actual), expected);
const syntax = api.syntax;

const entries: ProjectEntry[] = [
	{ path: "README.md", kind: "file" },
	{ path: "a.txt", kind: "file" },
	{ path: "a", kind: "dir" },
	{ path: "a/b.ts", kind: "file" },
	{ path: "src", kind: "dir" },
	{ path: "src/core", kind: "dir" },
	{ path: "src/core/controller.ts", kind: "file" },
	{ path: "src/core/Exact.ts", kind: "file" },
	{ path: "src/main.ts", kind: "file" },
	{ path: "link", kind: "link" },
];
const tree = model.buildTree(entries);
const names = (rows: ProjectTreeRow[]) => rows.map((row) => tree.nodes[row.node].path);
const fresh = (): ProjectTreeView => ({ openFolders: false, toggled: new Set(), collapsed: new Set(), terms: [] });

test("the tree puts directories first, then names without case", () => {
	same(names(model.visibleRows(tree, fresh())), ["a", "src", "a.txt", "link", "README.md"]);
	const view = fresh();
	view.toggled.add("src");
	view.toggled.add("src/core");
	same(names(model.visibleRows(tree, view)), [
		"a",
		"src",
		"src/core",
		"src/core/controller.ts",
		"src/core/Exact.ts",
		"src/main.ts",
		"a.txt",
		"link",
		"README.md",
	]);
	assert.equal(tree.nodes[tree.index.get("src/core/controller.ts") as number].depth, 2);
});

test("numbers in names sort in numeric order", () => {
	const numbered = model.buildTree(["d10", "d9", "D1", "d2"].map((path) => ({ path, kind: "dir" as const })));
	same(
		numbered.roots.map((index) => numbered.nodes[index].path),
		["D1", "d2", "d9", "d10"],
	);
});

test("a file git does not track keeps its new status in the tree", () => {
	const marked = model.buildTree([
		{ path: "fresh", kind: "dir", status: "new" },
		{ path: "fresh/a.ts", kind: "file", status: "new" },
		{ path: "old.ts", kind: "file" },
	]);
	same(
		marked.nodes.map((node) => [node.path, node.status ?? null]),
		[
			["fresh", "new"],
			["fresh/a.ts", "new"],
			["old.ts", null],
		],
	);
});

test("an ignored entry keeps its status, and a lazy ignored folder is marked", () => {
	const marked = model.buildTree([
		{ path: "build.log", kind: "file", status: "ignored" },
		{ path: "vendor", kind: "dir", status: "ignored", lazy: true },
		{ path: "cache", kind: "dir", status: "ignored" },
		{ path: "cache/a.js", kind: "file", status: "ignored" },
	]);
	same(
		marked.nodes.map((node) => [node.path, node.status ?? null, node.lazy ?? false]),
		[
			["build.log", "ignored", false],
			["vendor", "ignored", true],
			["cache", "ignored", false],
			["cache/a.js", "ignored", false],
		],
	);
});

test("a listing cut at its limit still places a file under its folders", () => {
	const cut = model.buildTree([{ path: "x/y/z.ts", kind: "file" }]);
	same(
		cut.nodes.map((node) => [node.path, node.kind, node.depth]),
		[
			["x", "dir", 0],
			["x/y", "dir", 1],
			["x/y/z.ts", "file", 2],
		],
	);
});

test("the filter matches fragments in any order without case and opens their folders", () => {
	const view = fresh();
	view.terms = model.filterTerms("  CTRL src ");
	same(view.terms, ["ctrl", "src"]);
	assert.ok(model.matches("src/core/controller.ts", model.filterTerms("src ctrl")));
	assert.ok(model.matches("src/core/controller.ts", model.filterTerms("ctrl SRC")));
	assert.ok(model.matches("src/core/controller.ts", model.filterTerms("core/con")));
	assert.ok(!model.matches("src/core/controller.ts", model.filterTerms("src lrtc")));
	assert.ok(!model.matches("src/core/controller.ts", model.filterTerms("score")));
	view.terms = model.filterTerms("src ctrl");
	same(names(model.visibleRows(tree, view)), ["src", "src/core", "src/core/controller.ts"]);
	view.terms = model.filterTerms("src contr");
	same(names(model.visibleRows(tree, view)), ["src", "src/core", "src/core/controller.ts"]);
	view.terms = model.filterTerms("exact");
	same(names(model.visibleRows(tree, view)), ["src", "src/core", "src/core/Exact.ts"]);
	view.collapsed.add("src/core");
	same(names(model.visibleRows(tree, view)), ["src", "src/core"]);
	view.terms = model.filterTerms("nothing-here");
	same(model.visibleRows(tree, view), []);
});

// A changed-file listing: nested folders, a chain of single folders, a rename, a deletion, an
// untracked file and two files of one name in different folders.
const changed: ProjectChangedFile[] = [
	{ path: "src/core/controller.ts", status: "M", added: 3, removed: 2 },
	{ path: "src/core/index.ts", status: "A", added: 1 },
	{ path: "src/new.ts", status: "A", added: 1 },
	{ path: "lib/parse/deep/index.ts", status: "A", added: 4 },
	{ path: "lib/parse/deep/reader.ts", status: "M", added: 2, removed: 5 },
	{ path: "notes/renamed.txt", oldPath: "notes/rename-me.txt", status: "R", added: 0, removed: 0 },
	{ path: "old.txt", status: "D", removed: 1 },
];
const changeTree = model.buildTree(
	changed.map((file) => ({ path: file.path, kind: "file" as const })),
	true,
);
const open = (): ProjectTreeView => ({ openFolders: true, toggled: new Set(), collapsed: new Set(), terms: [] });
const shownRows = (view: ProjectTreeView) =>
	model.visibleRows(changeTree, view).map((row) => `${row.depth}:${changeTree.nodes[row.node].name}`);

test("a chain of single folders is one row, and folders come before files by name", () => {
	same(shownRows(open()), [
		"0:lib/parse/deep",
		"1:index.ts",
		"1:reader.ts",
		"0:notes",
		"1:renamed.txt",
		"0:src",
		"1:core",
		"2:controller.ts",
		"2:index.ts",
		"1:new.ts",
		"0:old.txt",
	]);
	const chain = changeTree.folders.get("lib/parse/deep") as number;
	assert.equal(changeTree.folders.get("lib"), chain);
	assert.equal(changeTree.folders.get("lib/parse"), chain);
	same(changeTree.nodes[chain].chain, ["lib", "lib/parse", "lib/parse/deep"]);
	assert.equal(changeTree.nodes[chain].path, "lib/parse/deep");
	// Files keep their whole tree: compaction is the changed-file tree's only.
	assert.equal(tree.nodes[tree.folders.get("src") as number].name, "src");
});

test("folders start open in Changes; a toggled folder closes and opens again", () => {
	const view = open();
	view.toggled.add("src");
	same(shownRows(view), [
		"0:lib/parse/deep",
		"1:index.ts",
		"1:reader.ts",
		"0:notes",
		"1:renamed.txt",
		"0:src",
		"0:old.txt",
	]);
	view.toggled.delete("src");
	assert.equal(shownRows(view).length, 11);
});

test("folder sums add the counts of every file below and count the reviewed ones", () => {
	const reviewed = new Set(["src/new.ts", "src/core/index.ts"]);
	const sums = model.folderSums(changeTree, changed, (path) => reviewed.has(path));
	const at = (path: string) => sums[changeTree.folders.get(path) ?? (changeTree.index.get(path) as number)];
	same(at("src"), { added: 5, removed: 2, files: 3, reviewed: 2, uncounted: 0 });
	same(at("src/core"), { added: 4, removed: 2, files: 2, reviewed: 1, uncounted: 0 });
	same(at("lib/parse/deep"), { added: 6, removed: 5, files: 2, reviewed: 0, uncounted: 0 });
	same(at("notes"), { added: 0, removed: 0, files: 1, reviewed: 0, uncounted: 0 });
	same(at("old.txt"), { added: 0, removed: 0, files: 0, reviewed: 0, uncounted: 0 });
});

test("a sum says how many of its files native did not count, and a binary file counts as counted", () => {
	const listed: ProjectChangedFile[] = [
		{ path: "big/a.ts", status: "M", added: 2, removed: 1 },
		{ path: "big/b.ts", status: "M" },
		{ path: "big/c.png", status: "A", binary: true },
		{ path: "big/d.ts", status: "R", added: 0, removed: 0 },
	];
	const big = model.buildTree(
		listed.map((file) => ({ path: file.path, kind: "file" as const })),
		true,
	);
	const sum = model.folderSums(big, listed, () => false)[big.folders.get("big") as number];
	same(sum, { added: 2, removed: 1, files: 4, reviewed: 0, uncounted: 1 });
	same(
		listed.map((file) => model.counted(file)),
		[true, false, true, true],
	);
});

test("a file replaced by a folder keeps both: the deleted file and the folder with the added file", () => {
	const replaced: ProjectChangedFile[] = [
		{ path: "a/b", status: "D", removed: 1 },
		{ path: "a/b/c.ts", status: "A", added: 2 },
		{ path: "z.ts", status: "M", added: 1, removed: 1 },
	];
	const both = model.buildTree(
		replaced.map((file) => ({ path: file.path, kind: "file" as const })),
		true,
	);
	const rows = model
		.visibleRows(both, open())
		.map((row) => `${row.depth}:${both.nodes[row.node].kind}:${both.nodes[row.node].name}`);
	same(rows, ["0:dir:a", "1:dir:b", "2:file:c.ts", "1:file:b", "0:file:z.ts"]);
	same(model.fileOrder(both, []), ["a/b/c.ts", "a/b", "z.ts"]);
	const sums = model.folderSums(both, replaced, () => false);
	same(sums[both.folders.get("a/b") as number], { added: 2, removed: 0, files: 1, reviewed: 0, uncounted: 0 });
	same(sums[both.folders.get("a") as number], { added: 2, removed: 1, files: 2, reviewed: 0, uncounted: 0 });
});

test("a closed chain stays closed when it grows or shrinks, as any folder of it was closed", () => {
	const chainTree = (paths: string[]) =>
		model.buildTree(
			paths.map((path) => ({ path, kind: "file" as const })),
			true,
		);
	const view = open();
	const before = chainTree(["a/b/y.ts", "a/b/c/x.ts", "keep.ts"]);
	view.toggled.add(before.nodes[before.folders.get("a/b") as number].path);
	const rowsOf = (t: ProjectTree) => model.visibleRows(t, view).map((row) => t.nodes[row.node].name);
	same(rowsOf(before), ["a/b", "keep.ts"]);
	// a/b/y.ts is no longer changed: the chain becomes a/b/c.
	same(rowsOf(chainTree(["a/b/c/x.ts", "keep.ts"])), ["a/b/c", "keep.ts"]);
	// Closed as a/b/c, the folder c stays closed when a/b gains a file and the chain splits.
	const grown = chainTree(["a/b/c/x.ts", "keep.ts"]);
	view.toggled = new Set([grown.nodes[grown.folders.get("a/b/c") as number].path]);
	same(rowsOf(chainTree(["a/b/y.ts", "a/b/c/x.ts", "keep.ts"])), ["a/b", "c", "y.ts", "keep.ts"]);
});

test("next and previous step from the shown file's place in the full order, past files the filter hides", () => {
	const stepTree = model.buildTree(
		["a/match.ts", "m/shown.ts", "z/match2.ts"].map((path) => ({ path, kind: "file" as const })),
		true,
	);
	const terms = model.filterTerms("match");
	assert.equal(model.stepFile(stepTree, terms, "m/shown.ts", 1), "z/match2.ts");
	assert.equal(model.stepFile(stepTree, terms, "m/shown.ts", -1), "a/match.ts");
	assert.equal(model.stepFile(stepTree, terms, "z/match2.ts", 1), undefined);
	assert.equal(model.stepFile(stepTree, [], "a/match.ts", 1), "m/shown.ts");
	assert.equal(model.stepFile(stepTree, terms, "a/match.ts", 1), "z/match2.ts");
});

test("the filter takes letters in order by code point, across characters outside the basic plane", () => {
	assert.ok(model.matches("emoji/\u{1F600}x.ts", model.filterTerms("\u{1F600}t")));
	assert.ok(model.matches("math/\u{1D453}unc.ts", model.filterTerms("\u{1D453}c")));
	assert.ok(!model.matches("math/\u{1D453}unc.ts", model.filterTerms("c\u{1D453}")));
});

test("the filter shows matches with their folders open, even closed ones, and clearing it restores them", () => {
	const view = open();
	view.toggled.add("src");
	view.toggled.add("lib/parse/deep");
	view.terms = model.filterTerms("index");
	same(shownRows(view), ["0:lib/parse/deep", "1:index.ts", "0:src", "1:core", "2:index.ts"]);
	view.terms = model.filterTerms("deep ix");
	same(shownRows(view), ["0:lib/parse/deep", "1:index.ts"]);
	view.terms = [];
	same(shownRows(view), ["0:lib/parse/deep", "0:notes", "1:renamed.txt", "0:src", "0:old.txt"]);
});

test("next and previous file follow the tree's order through closed folders and the filter", () => {
	same(model.fileOrder(changeTree, []), [
		"lib/parse/deep/index.ts",
		"lib/parse/deep/reader.ts",
		"notes/renamed.txt",
		"src/core/controller.ts",
		"src/core/index.ts",
		"src/new.ts",
		"old.txt",
	]);
	same(model.fileOrder(changeTree, model.filterTerms("index")), ["lib/parse/deep/index.ts", "src/core/index.ts"]);
});

test("50,000 entries build and filter quickly", () => {
	const many: ProjectEntry[] = [];
	for (let d = 0; d < 100; d++) {
		many.push({ path: `dir${d}`, kind: "dir" });
		for (let f = 0; f < 499; f++) many.push({ path: `dir${d}/file${f}.ts`, kind: "file" });
	}
	const start = performance.now();
	const big = model.buildTree(many);
	const view = { openFolders: false, toggled: new Set(["dir7"]), collapsed: new Set<string>(), terms: [] as string[] };
	assert.equal(model.visibleRows(big, view).length, 100 + 499);
	view.terms = model.filterTerms("file12 dir3");
	const found = model.visibleRows(big, view);
	assert.ok(found.length > 0);
	assert.ok(performance.now() - start < 2000);
});

test("the tree keys move, expand, enter, collapse, climb, open and filter", () => {
	const view = fresh();
	view.toggled.add("src");
	const rows = model.visibleRows(tree, view);
	// a, src, src/core, src/main.ts, a.txt, link, README.md
	const key = (active: number, k: string, extra = {}) => model.treeKey(tree, rows, active, { key: k, ...extra });
	same(key(0, "ArrowDown"), { move: 1 });
	same(key(0, "ArrowUp"), { move: 0 });
	same(key(6, "ArrowDown"), { move: 6 });
	same(key(0, "End"), { move: 6 });
	same(key(5, "Home"), { move: 0 });
	same(key(0, "ArrowRight"), { expand: "a" });
	same(key(1, "ArrowRight"), { move: 2 });
	same(key(1, "ArrowLeft"), { collapse: "src" });
	same(key(3, "ArrowLeft"), { move: 1 });
	assert.equal(key(0, "ArrowLeft"), null);
	assert.equal(key(4, "ArrowRight"), null);
	same(key(3, "Enter"), { open: "src/main.ts" });
	same(key(2, "Enter"), { expand: "src/core" });
	same(key(1, "Enter"), { collapse: "src" });
	same(key(1, "x"), { filter: "x" });
	assert.equal(key(1, "x", { metaKey: true }), null);
	same(model.treeKey(tree, rows, 0, { key: "PageDown" }, 4), { move: 4 });
	same(model.ancestors("src/core/controller.ts"), ["src", "src/core"]);
});

test("the place line says the state in words", () => {
	const at = (compare?: ProjectCompare, resolved?: ProjectCompareReply["resolved"]) =>
		model.placeState({ root: "/srv/p", view: "changes", compare }, resolved);
	const id = "0123456789abcdef0123456789abcdef01234567",
		other = "fedcba9876543210fedcba9876543210fedcba98";
	assert.equal(model.placeState({ root: "/srv/p", view: "files" }), "Read-only");
	assert.equal(at(), "Uncommitted");
	assert.equal(at({ kind: "staged" }), "Staged");
	assert.equal(at({ kind: "unstaged" }), "Not staged");
	assert.equal(
		at(
			{ kind: "commit", rev: "HEAD" },
			{ base: { kind: "commit", label: "" }, head: { kind: "commit", id, label: "HEAD" } },
		),
		"0123456 against parent",
	);
	assert.equal(at({ kind: "commit", rev: id }), "0123456 against parent");
	assert.equal(at({ kind: "range", base: "v1.0", head: "main" }), "v1.0..main");
	assert.equal(at({ kind: "range", base: id, head: other }), "0123456..fedcba9");
	assert.equal(at({ kind: "branch", base: "main", head: "feature/x" }), "Branch feature/x against main");
});

test("the picker names a commit by short id and subject, and a range or branch as the place line", () => {
	const id = "0123456789abcdef0123456789abcdef01234567",
		base = "fedcba9876543210fedcba9876543210fedcba98";
	const commits = [{ id, short: "0123456", subject: "Add store size" }];
	const resolved = { base: { kind: "commit", label: "" }, head: { kind: "commit", id, label: "0123456" } };
	assert.equal(model.pickLabel({ kind: "commit", rev: "HEAD" }, resolved, commits), "0123456 Add store size");
	assert.equal(model.pickLabel({ kind: "commit", rev: "HEAD" }, resolved, []), "0123456");
	assert.equal(model.pickLabel({ kind: "commit", rev: id }, undefined, commits), "0123456 Add store size");
	const branch = { kind: "branch" as const, base: "main", head: "feature" },
		sides = { base: { kind: "commit", id: base, label: "main" }, head: { kind: "commit", id, label: "feature" } };
	assert.equal(
		model.pickLabel(branch, sides, commits),
		model.placeState({ root: "/srv/p", view: "changes", compare: branch }, sides),
	);
	assert.equal(model.pickLabel({ kind: "range", base: "v1", head: "v2" }, undefined, []), "v1..v2");
	assert.equal(model.pickLabel({ kind: "unstaged" }, undefined, []), "Not staged");
});

test("revisions are checked and resolved comparisons carry full ids", () => {
	for (const good of ["main", "v1.2", "HEAD~2", "feature/x", "a@{1}", "HEAD^"]) assert.ok(model.validRev(good), good);
	for (const bad of ["-x", "--output=x", "a b", "", "x".repeat(201), "a;b", "a\nb"])
		assert.ok(!model.validRev(bad), bad);
	const id = "0123456789abcdef0123456789abcdef01234567",
		base = "fedcba9876543210fedcba9876543210fedcba98";
	const resolved = { base: { kind: "commit", id: base, label: "main" }, head: { kind: "commit", id, label: "x" } };
	same(model.resolvedCompare({ kind: "branch", base: "main", head: "x" }, resolved), {
		kind: "branch",
		base,
		head: id,
	});
	same(model.resolvedCompare({ kind: "commit", rev: "HEAD" }, resolved), { kind: "commit", rev: id });
	same(model.resolvedCompare({ kind: "staged" }, resolved), { kind: "staged" });
	assert.ok(model.sameCompare(undefined, { kind: "uncommitted" }));
	assert.ok(!model.sameCompare({ kind: "staged" }, { kind: "unstaged" }));
	assert.ok(model.relativePath("src/a.ts"));
	for (const bad of ["/abs", "a/../b", "./a", "a//b", ""]) assert.ok(!model.relativePath(bad), bad);
});

test("the language comes from native, then the extension, then the text", () => {
	assert.equal(model.languageFor("a/b.swift", "", "", syntax), "swift");
	assert.equal(model.languageFor("a/b.unknown", "python", "", syntax), "python");
	assert.equal(model.languageFor("data", "", '{"a": 1}', syntax), "json");
	assert.equal(model.languageFor("notes", "", "plain words", syntax), "");
	assert.equal(model.languageFor(".bashrc", "", "", syntax), "");
});

test("tokens split into lines keep a comment's colour across lines and join to the text", () => {
	const text = "/* one\ntwo */ const x = 1;\n\nlast";
	const lines = model.tokenLines(text, "ts", syntax);
	assert.equal(lines.length, 4);
	same(
		lines.map((line) => line.map((token) => token.text).join("")),
		text.split("\n"),
	);
	assert.equal(lines[1][0].kind, "c");
	assert.equal(lines[1][0].text, "two */");
	same(lines[2], []);
	same(model.tokenLines("a\nb", "", syntax), [[{ text: "a" }], [{ text: "b" }]]);
});

test("changed words split syntax tokens so each piece has one colour and one tint", () => {
	const segments = model.segments(
		[{ text: "const ", kind: "k" }, { text: "value" }, { text: " = 2;", kind: "o" }],
		[[8, 13]],
	);
	same(segments, [
		{ text: "const ", kind: "k", word: false },
		{ text: "va", word: false },
		{ text: "lue", word: true },
		{ text: " =", kind: "o", word: true },
		{ text: " 2;", kind: "o", word: false },
	]);
	assert.equal(segments.map((s) => s.text).join(""), "const value = 2;");
	same(model.segments([{ text: "x" }]), [{ text: "x", word: false }]);
});

const rows: ProjectDiffRow[] = [
	{ kind: "gap", text: "", count: 4 },
	{ kind: "context", old: 5, new: 5, text: "/* start" },
	{ kind: "removed", old: 6, text: "end */ old();" },
	{ kind: "added", new: 6, text: "end */ fresh();" },
	{ kind: "context", old: 7, new: 7, text: "keep" },
	{ kind: "gap", text: "", count: 2 },
	{ kind: "context", old: 10, new: 10, text: "ten" },
	{ kind: "removed", old: 11, text: "gone" },
];

test("diff rows take syntax colour from their own side and give one number per row", () => {
	const tokens = model.diffTokens(rows, "ts", syntax);
	assert.equal(tokens[2][0].kind, "c");
	assert.equal(tokens[3][0].kind, "c");
	assert.equal(tokens[0].length, 0);
	same(
		tokens.map((line) => line.map((t) => t.text).join("")),
		rows.map((row) => row.text),
	);
	same(
		rows.map((row) => model.rowNumber(row)),
		[null, 5, 6, 6, 7, null, 10, 11],
	);
	same(
		rows.map((row) => model.rowSide(row)),
		["new", "new", "old", "new", "new", "new", "new", "old"],
	);
	same(
		model.diffLines(rows, "old").map((line) => line.row),
		[2, 7],
	);
	same(
		model.diffLines(rows, "new").map((line) => [line.row, line.number]),
		[
			[1, 5],
			[3, 6],
			[4, 7],
			[6, 10],
		],
	);
});

// A 60-line file with line 20 and line 45 replaced, as native sends it: the whole file, and the
// diff with three unchanged lines around each change and a gap for each longer run.
function wholeFile() {
	const full: ProjectDiffRow[] = [];
	for (let n = 1; n <= 60; n++) {
		if (n === 20 || n === 45) {
			full.push({ kind: "removed", old: n, text: `old ${n}` }, { kind: "added", new: n, text: `new ${n}` });
		} else full.push({ kind: "context", old: n, new: n, text: `line ${n}` });
	}
	return full;
}
function collapsed(full: ProjectDiffRow[], context = 3) {
	const out: ProjectDiffRow[] = [];
	for (let index = 0; index < full.length; ) {
		if (full[index].kind !== "context") {
			out.push(full[index++]);
			continue;
		}
		let end = index;
		while (end < full.length && full[end].kind === "context") end++;
		const head = index === 0 ? 0 : context,
			tail = end === full.length ? 0 : context;
		if (end - index > head + tail) {
			const first = full[index + head];
			out.push(...full.slice(index, index + head));
			out.push({ kind: "gap", old: first.old, new: first.new, text: "", count: end - index - head - tail });
			out.push(...full.slice(end - tail, end));
		} else out.push(...full.slice(index, end));
		index = end;
	}
	return out;
}
const whole = wholeFile(),
	base = collapsed(whole);
/** The shown rows in short: a line by its new (or old) number, a gap as its first line and size. */
const brief = (rows: ProjectShownRow[]) =>
	rows.map((row) => (row.kind === "gap" ? `gap ${row.new}+${row.count}` : String(model.rowNumber(row))));

test("the gaps of a diff know their lines and their place in the whole file", () => {
	same(
		model.contextGaps(base).map((gap) => [gap.row, gap.at, gap.new, gap.count, gap.start, gap.end]),
		[
			[0, 0, 1, 16, true, false],
			[9, 24, 24, 18, false, false],
			[18, 50, 49, 12, false, true],
		],
	);
	const rows = model.contextRows(base, [], null);
	same(brief(rows), brief(base.map((row, at) => ({ ...row, at }))));
	for (const row of rows) if (row.kind !== "gap") assert.equal(whole[row.at].text, row.text);
	same(model.hiddenRuns(rows), [
		{ old: 1, new: 1, count: 16 },
		{ old: 24, new: 24, count: 18 },
		{ old: 49, new: 49, count: 12 },
	]);
});

test("ranges merge where they overlap or touch, in order", () => {
	same(
		model.mergeRanges([
			[5, 8],
			[1, 3],
			[4, 4],
			[11, 20],
			[10, 12],
			[30, 29],
		]),
		[
			[1, 8],
			[10, 20],
		],
	);
	same(model.mergeRanges([]), []);
});

test("Show 10 lines below and above reveal from each end, and ten or fewer open whole", () => {
	const middle = () =>
		model.contextRows(base, revealed, whole).find((row) => row.kind === "gap" && !row.start && !row.end);
	let revealed: ProjectRange[] = [];
	const gap = middle() as ProjectShownRow;
	same(model.revealStep(gap, "below"), [24, 33]);
	same(model.revealStep(gap, "above"), [32, 41]);
	same(model.revealStep(gap, "all"), [24, 41]);
	revealed = [model.revealStep(gap, "below")];
	const once = model.contextRows(base, revealed, whole);
	same(brief(once).slice(6, 21), [
		"21",
		"22",
		"23",
		"24",
		"25",
		"26",
		"27",
		"28",
		"29",
		"30",
		"31",
		"32",
		"33",
		"gap 34+8",
		"42",
	]);
	const rest = middle() as ProjectShownRow;
	assert.ok(rest.tail);
	same(model.revealStep(rest, "above"), [34, 41]);
	revealed.push(model.revealStep(rest, "above"));
	assert.equal(middle(), undefined);
	same(model.mergeRanges(revealed), [[24, 41]]);
	for (const row of model.contextRows(base, revealed, whole))
		if (row.kind !== "gap")
			same(row, { ...whole[row.at], at: row.at, ...(row.base === undefined ? {} : { base: row.base }) });
});

test("the last hidden run of a gap carries the next hunk's header while any line of the gap is hidden", () => {
	const runs = (revealed: ProjectRange[]) =>
		model
			.contextRows(base, revealed, whole)
			.filter((row) => row.kind === "gap" && row.base === 9)
			.map((row) => `${row.new}+${row.count}${row.tail ? " header" : ""}`);
	same(runs([]), ["24+18 header"]);
	same(runs([[32, 41]]), ["24+8 header"]);
	same(runs([[24, 33]]), ["34+8 header"]);
	same(runs([[30, 30]]), ["24+6", "31+11 header"]);
	same(runs([[30, 41]]), ["24+6 header"]);
	same(runs([[24, 41]]), []);
});

test("the file's first gap reveals upward and its last gap downward", () => {
	let rows = model.contextRows(base, [], whole);
	const first = rows[0],
		last = rows[rows.length - 1];
	assert.ok(first.start && !first.end && last.end && !last.start);
	same(model.revealStep(first, "above"), [7, 16]);
	same(model.revealStep(last, "below"), [49, 58]);
	rows = model.contextRows(base, [model.revealStep(first, "above"), model.revealStep(last, "below")], whole);
	same(brief(rows).slice(0, 3), ["gap 1+6", "7", "8"]);
	assert.ok(rows[0].start);
	same(brief(rows).slice(-3), ["57", "58", "gap 59+2"]);
	assert.ok(rows[rows.length - 1].end);
});

test("a line revealed inside a gap splits it, and the row of any line is found", () => {
	const rows = model.contextRows(base, [[30, 30]], whole);
	const at = rows.findIndex((row) => row.kind !== "gap" && row.new === 30);
	same(brief(rows.slice(at - 1, at + 2)), ["gap 24+6", "30", "gap 31+11"]);
	assert.ok(!rows[at - 1].tail && rows[at + 1].tail);
	same(
		model.shownIndex(
			rows,
			whole.findIndex((row) => row.new === 30),
		),
		{ index: at, hidden: false },
	);
	same(
		model.shownIndex(
			rows,
			whole.findIndex((row) => row.new === 35),
		),
		{ index: at + 1, hidden: true },
	);
	same(
		model.shownIndex(
			rows,
			whole.findIndex((row) => row.new === 24),
		),
		{ index: at - 1, hidden: true },
	);
	assert.throws(() => model.contextRows(base, [[30, 30]], null));
});

test("Show all reveals every gap as the whole file, and revealed lines outside gaps change nothing", () => {
	const rows = model.contextRows(base, model.allRanges(base), whole);
	same(
		rows.map((row) => [row.at, row.text]),
		whole.map((row, at) => [at, row.text]),
	);
	same(model.hiddenRuns(rows), []);
	same(brief(model.contextRows(base, [[19, 23]], whole)), plain(brief(model.contextRows(base, [], whole))));
});

test("the hidden lines of an anchor map to new-side lines through the gaps that hide them", () => {
	const rows = model.contextRows(base, [[30, 33]], whole);
	same(model.hiddenParts(rows, "new", 28, 35), [
		[28, 29],
		[34, 35],
	]);
	same(model.hiddenParts(rows, "new", 30, 33), []);
	same(model.hiddenParts(rows, "new", 20, 22), []);
	// Old and new numbers of the gap after the second change differ by the change's size: zero here.
	same(model.hiddenParts(rows, "old", 50, 52), [[50, 52]]);
	const shifted: ProjectDiffRow[] = [
		{ kind: "added", new: 1, text: "new" },
		{ kind: "gap", old: 1, new: 2, text: "", count: 10 },
	];
	same(model.hiddenParts(model.contextRows(shifted, [], null), "old", 4, 5), [[5, 6]]);
});

test("revealed lines stay across a refresh only while both sides of the file are unchanged", () => {
	const saved = { oldDigest: "sha256:1", newDigest: "sha256:2", ranges: [[24, 33]] as ProjectRange[] };
	same(model.keptRanges(saved, "sha256:1", "sha256:2"), [[24, 33]]);
	same(model.keptRanges(saved, "sha256:1", "sha256:9"), []);
	same(model.keptRanges(saved, "sha256:9", "sha256:2"), []);
	same(model.keptRanges(undefined, "sha256:1", "sha256:2"), []);
});

test("hunk navigation finds the next and previous hunk from the view", () => {
	const starts = [0, 5, 12];
	assert.equal(model.hunkTarget(starts, 0, 1), 1);
	assert.equal(model.hunkTarget(starts, 3, 1), 1);
	assert.equal(model.hunkTarget(starts, 12, 1), -1);
	assert.equal(model.hunkTarget(starts, 5, -1), 0);
	assert.equal(model.hunkTarget(starts, 5.5, -1), 1);
	assert.equal(model.hunkTarget(starts, 0, -1), -1);
	assert.equal(model.hunkTarget([], 0, 1), -1);
});

test("after a refresh the first line keeps its place by text, nearest its old number", () => {
	const lines = [
		{ number: 1, text: "a" },
		{ number: 2, text: "x" },
		{ number: 3, text: "b" },
		{ number: 9, text: "x" },
		{ number: 10, text: "c" },
	];
	assert.equal(model.findAnchor(lines, { number: 8, text: "x" }), 3);
	assert.equal(model.findAnchor(lines, { number: 3, text: "x" }), 1);
	assert.equal(model.findAnchor(lines, { number: 4, text: "gone" }), 2);
	assert.equal(model.findAnchor([], { number: 4, text: "gone" }), -1);
});

test("reviewed marks hold only while both digests match", () => {
	const items = [{ path: "a", oldDigest: "sha256:1", newDigest: "sha256:2" }];
	assert.ok(model.isReviewed(items, "a", "sha256:1", "sha256:2"));
	assert.ok(!model.isReviewed(items, "a", "sha256:1", "sha256:3"));
	assert.ok(!model.isReviewed(items, "b", "sha256:1", "sha256:2"));
});

test("paths elide their folders first, and Find matches without case", () => {
	same(model.elide("/srv/p/src/core/a.ts"), { head: "/srv/p/src", end: "/core/a.ts" });
	same(model.elide("a.ts"), { head: "", end: "a.ts" });
	same(model.find(["Foo foo", "bar"], "FOO"), [
		{ line: 0, start: 0, end: 3 },
		{ line: 0, start: 4, end: 7 },
	]);
	same(model.find(["x"], ""), []);
	assert.equal(model.statusWord("R"), "Renamed");
	for (const path of ["README.md", "docs/a.MARKDOWN", "b.mdown", "c.mkd"]) assert.ok(model.isMarkdown(path), path);
	for (const path of ["a.ts", "md", "a.md.txt", "b.mdx"]) assert.ok(!model.isMarkdown(path), path);
});
