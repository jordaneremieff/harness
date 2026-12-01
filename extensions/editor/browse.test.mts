import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, opendir, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { gitPaneBase, gitPaneChanges, gitPaneCommitFiles, gitPaneCommits, gitPaneCommitText } from "./browse-git.ts";
import { browse } from "./browse.ts";
import { PaneGitWatch } from "./pane-git-watch.ts";
import { startPaneService } from "./pane-service.ts";
import { browsePage } from "./results.ts";

async function fixture(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
	const path = await realpath(await mkdtemp(join(tmpdir(), "editor-browse-")));
	t.after(() => rm(path, { recursive: true, force: true }));
	return path;
}

function git(root: string, ...args: string[]): string {
	return execFileSync("/usr/bin/git", args, {
		cwd: root,
		env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
		encoding: "utf8",
		timeout: 5000,
	}).trimEnd();
}

function commit(root: string, ...args: string[]): string {
	git(root, "-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "commit", "-q", ...args);
	return git(root, "rev-parse", "HEAD");
}

async function repo(root: string, branch: string, tracked = "tracked.txt"): Promise<void> {
	git(root, "init", "-q", "-b", branch);
	await writeFile(join(root, tracked), "original\n");
	git(root, "add", "--", tracked);
	git(root, "-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "commit", "-qm", "Initial");
}

test("directory pages list immediate children without reading protected folders or symlinks", async (t) => {
	const outer = await fixture(t);
	const root = join(outer, "root");
	await mkdir(join(root, "docs"), { recursive: true });
	await mkdir(join(root, ".git"));
	await writeFile(join(root, "docs", "only-child.txt"), "child");
	await writeFile(join(outer, "outside.txt"), "outside");
	await symlink(outer, join(root, "outside"));
	await symlink(join(outer, "outside.txt"), join(root, "outside.txt"));
	await Promise.all(Array.from({ length: 173 }, (_, i) => writeFile(join(root, `item-${i}.txt`), "")));

	const first = await browse(root, { op: "tree" });
	assert.equal((first.entries as unknown[]).length, 160);
	assert.equal(typeof first.next, "number");
	const second = await browse(root, { op: "tree", offset: first.next });
	assert.equal(second.next, null);
	const all = [...(first.entries as { path: string }[]), ...(second.entries as { path: string }[])].map(
		({ path }) => path,
	);
	assert.equal(new Set(all).size, 174);
	assert.ok(all.includes("docs"));
	assert.ok(all.every((path) => !path.includes("/") && !path.includes(".git") && !path.includes("outside")));
	assert.deepEqual(await browse(root, { op: "tree", path: "docs" }), {
		entries: [{ path: "docs/only-child.txt", name: "only-child.txt", dir: false }],
		next: null,
	});
	for (const path of ["..", "/etc", ".GIT", "outside", "docs/../outside"]) {
		await assert.rejects(browse(root, { op: "tree", path }));
	}
});

test("byte-limited directory pages continue at the first omitted entry despite skipped symlinks", async (t) => {
	const root = await fixture(t);
	const names = Array.from({ length: 120 }, (_, i) => `item-${i}-${"x".repeat(231)}`);
	await Promise.all(
		names.flatMap((name, i) => [writeFile(join(root, name), ""), symlink(name, join(root, `item-${i}-link`))]),
	);
	const raw: { name: string; index: number }[] = [];
	let index = 0;
	for await (const entry of await opendir(root)) {
		if (entry.isFile()) raw.push({ name: entry.name, index });
		index++;
	}
	const page = async (offset: number) => {
		const input = { op: "tree", offset };
		return browsePage(await browse(root, input), input);
	};
	const first = await page(0);
	const entries = first.entries as { name: string }[];
	assert.ok(entries.length > 0 && entries.length < raw.length);
	const omitted = raw[entries.length];
	assert.ok(omitted.index > entries.length);
	assert.equal(first.next, omitted.index);
	const second = await page(omitted.index);
	assert.equal(second.next, null);
	assert.deepEqual(
		[...entries, ...(second.entries as { name: string }[])].map(({ name }) => name),
		raw.map(({ name }) => name),
	);
});

test("search matches relative paths and literal text and does not read protected or external content", async (t) => {
	const outer = await fixture(t);
	const root = join(outer, "root");
	await mkdir(join(root, "repo-a", ".git"), { recursive: true });
	await mkdir(join(root, "repo-b", "source"), { recursive: true });
	await writeFile(join(root, "repo-a", ".git", "hidden.txt"), "[a.b]* secret\n");
	await writeFile(join(root, "repo-a", "sample.txt"), "discard\r[a.b]* hit\r\n[A.B]* wrong case\rsecond [a.b]* hit\n");
	await writeFile(join(root, "repo-b", "source", "sample.txt"), "discard\n");
	await writeFile(join(root, "repo-b", "binary"), "\0[a.b]* binary\n");
	await writeFile(join(outer, "external.txt"), "[a.b]* outside\n");
	await symlink(join(outer, "external.txt"), join(root, "repo-a", "external.txt"));
	await symlink(outer, join(root, "repo-a", "external"));

	assert.deepEqual(await browse(root, { op: "search", kind: "paths", query: "B/SOURCE/SAM" }), {
		hits: [{ path: "repo-b/source/sample.txt" }],
		limited: false,
	});
	const found = await browse(root, { op: "search", kind: "text", query: "[a.b]*" });
	assert.equal(found.limited, false);
	assert.deepEqual(
		(found.hits as { path: string; line: number; column: number; length: number; text: string }[]).map(
			({ path, line, column, length, text }) => ({ path, line, column, length, text }),
		),
		[
			{ path: "repo-a/sample.txt", line: 2, column: 0, length: 6, text: "[a.b]* hit" },
			{ path: "repo-a/sample.txt", line: 4, column: 7, length: 6, text: "second [a.b]* hit" },
		],
	);
});

test("search yields to other work, rejects cancellation, and marks capped results as partial", async (t) => {
	const root = await fixture(t);
	await writeFile(join(root, "many.txt"), "hit\n".repeat(350));
	await writeFile(join(root, "wide.txt"), "x".repeat(2 * 1024 * 1024 + 1));
	const bounded = await browse(root, { op: "search", kind: "text", query: "hit" });
	assert.equal(bounded.limited, true);
	assert.equal((bounded.hits as unknown[]).length, 150);
	assert.deepEqual(await browse(root, { op: "search", kind: "text", query: "no match" }), { hits: [], limited: true });
	await Promise.all(Array.from({ length: 170 }, (_, i) => writeFile(join(root, `item-${i}.txt`), "")));
	const paths = await browse(root, { op: "search", kind: "paths", query: ".txt" });
	assert.equal(paths.limited, true);
	assert.equal((paths.hits as unknown[]).length, 150);
	const stop = new AbortController();
	let settled = false;
	const search = browse(root, { op: "search", kind: "text", query: "not present" }, stop.signal).finally(() => {
		settled = true;
	});
	const rejected = assert.rejects(search, { name: "AbortError" });
	await setImmediate();
	assert.equal(settled, false);
	stop.abort();
	await rejected;
});

test("Git reports the root and nearest nested repository without refreshing the index", async (t) => {
	const root = await fixture(t);
	const nested = join(root, "nested");
	await mkdir(join(nested, "lib"), { recursive: true });
	await repo(root, "outer");
	await repo(nested, "inner", "lib/special[1].txt");
	await writeFile(join(root, "tracked.txt"), "outer change\n");
	await writeFile(join(nested, "lib", "special[1].txt"), "inner change\n");
	await writeFile(join(nested, "lib", "special1.txt"), "not the selected path\n");
	const index = join(nested, ".git", "index");
	const original = await readFile(index);
	const before = await stat(index, { bigint: true });
	const outer = await browse(root, { op: "git" });
	assert.equal(outer.branch, "outer");
	assert.ok((outer.files as { path: string }[]).some(({ path }) => path === "tracked.txt"));
	const child = await browse(root, { op: "git", doc: "nested/lib/special[1].txt" });
	assert.equal(child.branch, "inner");
	assert.equal(child.limited, false);
	assert.deepEqual(child.files, [
		{ path: "nested/lib/special[1].txt", status: " M" },
		{ path: "nested/lib/special1.txt", status: "??" },
	]);
	assert.match(String(child.diff), /--- a\/lib\/special\[1\]\.txt\n\+\+\+ b\/lib\/special\[1\]\.txt\n/);
	assert.match(String(child.diff), /-original\n\+inner change/);
	assert.doesNotMatch(String(child.diff), /not the selected path|outer change/);
	assert.deepEqual(await readFile(index), original);
	assert.equal((await stat(index, { bigint: true })).mtimeNs, before.mtimeNs);
	assert.equal(await readFile(join(nested, "lib", "special[1].txt"), "utf8"), "inner change\n");

	const untracked = await browse(root, { op: "git", doc: "nested/lib/special1.txt" });
	assert.match(String(untracked.diff), /--- \/dev\/null\n/);
	assert.match(String(untracked.diff), /\+not the selected path/);
	await unlink(join(root, "tracked.txt"));
	const deleted = await browse(root, { op: "git", doc: "tracked.txt" });
	assert.match(String(deleted.diff), /deleted file mode/);
});

test("Git does not discover a parent outside the folder and refuses external metadata", async (t) => {
	const outer = await fixture(t);
	await repo(outer, "outer");
	const root = join(outer, "folder");
	await mkdir(root);
	await writeFile(join(root, "actual.txt"), "data\n");
	const none = { branch: "", files: [], limited: false, repo: false };
	assert.deepEqual(await browse(root, { op: "git" }), none);
	assert.deepEqual(await browse(root, { op: "git", doc: "actual.txt" }), none);
	await assert.rejects(browse(root, { op: "git", doc: "../tracked.txt" }));
	await symlink(join(outer, "tracked.txt"), join(root, "linked.txt"));
	await assert.rejects(browse(root, { op: "git", doc: "linked.txt" }), /without symlinks/);
	await writeFile(join(root, ".git"), "gitdir: ../.git\n");
	await assert.rejects(browse(root, { op: "git" }), /outside the selected folder/);
	await mkdir(join(root, "inner"));
	await repo(join(root, "inner"), "inside");
	assert.equal((await browse(root, { op: "git", doc: "inner/tracked.txt" })).branch, "inside");
});

test("Git scopes a registered linked worktree even when shared metadata is outside the selected folder", async (t) => {
	const root = await fixture(t);
	const primary = join(root, "primary");
	const linked = join(root, "linked");
	await mkdir(primary);
	await repo(primary, "main");
	git(primary, "worktree", "add", "-q", "-b", "linked", linked);
	await writeFile(join(linked, "tracked.txt"), "linked worktree change\n");
	await writeFile(join(primary, "tracked.txt"), "private primary worktree change\n");
	await writeFile(join(primary, "only-primary.txt"), "private primary file\n");
	const inFolder = await browse(root, { op: "git", doc: "linked/tracked.txt" });
	assert.deepEqual(inFolder.files, [{ path: "linked/tracked.txt", status: " M" }]);

	const index = join(primary, ".git", "worktrees", "linked", "index");
	const originalIndex = await readFile(index);
	const indexTime = (await stat(index, { bigint: true })).mtimeNs;
	const status = await browse(linked, { op: "git" });
	const result = await browse(linked, { op: "git", doc: "tracked.txt" });
	assert.deepEqual(await readFile(index), originalIndex);
	assert.equal((await stat(index, { bigint: true })).mtimeNs, indexTime);
	assert.deepEqual(status, {
		repo: true,
		branch: "linked",
		files: [{ path: "tracked.txt", status: " M" }],
		limited: false,
	});
	assert.match(String(result.diff), /-original\n\+linked worktree change/);
	assert.doesNotMatch(String(result.diff), /private primary/);
	assert.deepEqual(await browse(linked, { op: "search", kind: "text", query: "private primary" }), {
		hits: [],
		limited: false,
	});
	await assert.rejects(browse(linked, { op: "git", doc: "../primary/only-primary.txt" }));

	const config = join(primary, ".git", "config");
	const base = await readFile(config, "utf8");
	await writeFile(config, `${base}\n[include]\n\tpath = ../only-primary.txt\n`);
	await assert.rejects(browse(linked, { op: "git" }), /Operation not permitted/);
});

test("Git validates both registered pointers in a relative linked worktree", async (t) => {
	const root = await fixture(t);
	const primary = join(root, "primary");
	const linked = join(root, "linked");
	await mkdir(primary);
	await repo(primary, "main");
	git(primary, "worktree", "add", "-q", "--relative-paths", "-b", "linked", linked);
	await writeFile(join(linked, "tracked.txt"), "relative linked change\n");
	const result = await browse(linked, { op: "git", doc: "tracked.txt" });
	assert.equal(result.branch, "linked");
	assert.match(String(result.diff), /\+relative linked change/);

	const metadata = join(primary, ".git", "worktrees", "linked");
	const backlink = join(metadata, "gitdir");
	const original = await readFile(backlink, "utf8");
	await writeFile(backlink, `${join(primary, ".git")}\n`);
	await assert.rejects(browse(linked, { op: "git" }), /not registered to this worktree/);
	await writeFile(backlink, original);
	const other = join(root, "other");
	await mkdir(other);
	await repo(other, "other");
	await writeFile(join(metadata, "commondir"), `${join(other, ".git")}\n`);
	await assert.rejects(browse(linked, { op: "git" }), /not registered to this worktree/);
});

test("Git in an unborn repository returns staged and untracked changes and reports a capped patch", async (t) => {
	const root = await fixture(t);
	git(root, "init", "-q", "-b", "unborn");
	await writeFile(join(root, "staged.txt"), "first\n");
	git(root, "add", "staged.txt");
	await writeFile(join(root, "staged.txt"), "second\n");
	const staged = await browse(root, { op: "git", doc: "staged.txt" });
	assert.equal(staged.branch, "unborn");
	assert.match(String(staged.diff), /\+first\n/);
	assert.match(String(staged.diff), /\+second\n/);

	await writeFile(join(root, "big.txt"), "ABCD0123456789\n".repeat(14000));
	const big = await browse(root, { op: "git", doc: "big.txt" });
	assert.equal(big.limited, true);
	assert.ok(Buffer.byteLength(String(big.diff)) <= 128 * 1024);
});

test("Git still diffs a selected untracked file past the status list cap", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	await Promise.all(Array.from({ length: 410 }, (_, i) => writeFile(join(root, `file-${i}`), "")));
	await writeFile(join(root, "z.txt"), "outside status page\n");
	const result = await browse(root, { op: "git", doc: "z.txt" });
	assert.equal(result.limited, true);
	assert.equal((result.files as unknown[]).length, 400);
	assert.match(String(result.diff), /\+outside status page/);
});

test("project files list only existing regular tracked and unignored paths", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	await writeFile(join(root, ".gitignore"), "hidden*\n");
	await writeFile(join(root, "hidden-tracked"), "kept by the index");
	await writeFile(join(root, "hidden-untracked"), "ignored");
	await writeFile(join(root, "untracked"), "shown");
	await symlink("tracked.txt", join(root, "link"));
	git(root, "add", "-f", "--", "hidden-tracked", "link");
	await unlink(join(root, "tracked.txt"));
	const result = await browse(root, { op: "files" });
	assert.equal(result.limited, false);
	assert.deepEqual((result.files as string[]).sort(), [".gitignore", "hidden-tracked", "untracked"]);
});

test("project file walk skips dependency folders and symlinks outside Git", async (t) => {
	const root = await fixture(t);
	await mkdir(join(root, "src"));
	await mkdir(join(root, "node_modules"));
	await writeFile(join(root, "src/index.ts"), "export {};\n");
	await writeFile(join(root, "node_modules/internal"), "dependency");
	await symlink("src", join(root, "alias"));
	assert.deepEqual(await browse(root, { op: "files" }), { files: ["src/index.ts"], limited: false });
});

test("Git base reads a regular file from HEAD instead of disk or the index", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	await mkdir(join(root, "sub"));
	await writeFile(join(root, "sub/base[1].txt"), "\uFEFFhead text\r\n");
	await writeFile(join(root, "large"), Buffer.alloc(2 * 1024 * 1024 + 1, "a"));
	await symlink("tracked.txt", join(root, "link"));
	git(root, "add", "--", "sub/base[1].txt", "large", "link");
	git(root, "-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "commit", "-qm", "Base files");
	await writeFile(join(root, "sub/base[1].txt"), "index text\n");
	git(root, "add", "--", "sub/base[1].txt");
	await writeFile(join(root, "sub/base[1].txt"), "disk text\n");
	await unlink(join(root, "link"));
	assert.deepEqual(await browse(root, { op: "git", doc: "sub/base[1].txt", base: true }), {
		repo: true,
		tracked: true,
		limited: false,
		text: "head text\n",
	});
	assert.deepEqual(await browse(root, { op: "git", doc: "untracked", base: true }), {
		repo: true,
		tracked: false,
		limited: false,
	});
	assert.deepEqual(await browse(root, { op: "git", doc: "link", base: true }), {
		repo: true,
		tracked: false,
		limited: false,
	});
	assert.deepEqual(await browse(root, { op: "git", doc: "large", base: true }), {
		repo: true,
		tracked: true,
		limited: true,
	});
});

test("pane Git reports disk changes against HEAD instead of staged changes", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	await writeFile(join(root, "deleted"), "one\ntwo");
	await writeFile(join(root, "binary"), Buffer.from([0, 1]));
	await writeFile(join(root, "restored"), "original\n");
	await writeFile(join(root, "recreated"), "old\n");
	git(root, "add", "deleted", "binary", "restored", "recreated");
	git(root, "-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "commit", "-qm", "More files");
	await writeFile(join(root, "tracked.txt"), "staged\n");
	await writeFile(join(root, "restored"), "staged\n");
	git(root, "add", "tracked.txt", "restored");
	await writeFile(join(root, "tracked.txt"), "disk\nsecond line\n");
	await writeFile(join(root, "restored"), "original\n");
	git(root, "rm", "recreated");
	await writeFile(join(root, "recreated"), "new\ncontent");
	await writeFile(join(root, "new"), "draft\r\nlast line");
	await writeFile(join(root, "staged-add"), "first\n");
	git(root, "add", "staged-add");
	await writeFile(join(root, "staged-add"), "new\nlast\n");
	await writeFile(join(root, "binary"), Buffer.from([0, 2]));
	await unlink(join(root, "deleted"));
	const index = join(root, ".git", "index");
	const before = await stat(index, { bigint: true });
	assert.deepEqual(await gitPaneChanges(root, undefined), {
		repo: true,
		prefix: "",
		branch: "main",
		limited: false,
		files: [
			{ path: "binary", status: "modified", source: "present" },
			{ path: "deleted", status: "deleted", source: "absent", added: 0, removed: 2 },
			{ path: "recreated", status: "modified", source: "present" },
			{ path: "staged-add", status: "added", source: "present", added: 2, removed: 0 },
			{ path: "tracked.txt", status: "modified", source: "present", added: 2, removed: 1 },
			{ path: "new", status: "untracked", source: "present", added: 2, removed: 0 },
		],
	});
	assert.equal((await stat(index, { bigint: true })).mtimeNs, before.mtimeNs);
	assert.deepEqual(await gitPaneBase(root, "deleted"), { state: "text", prefix: "", text: "one\ntwo" });
	assert.deepEqual(await gitPaneBase(root, "binary"), { state: "unavailable", prefix: "" });
});

test("pane Git counts unborn files from disk, leaves unsupported rows visible and reports limits", async (t) => {
	const root = await fixture(t);
	git(root, "init", "-q", "-b", "unborn");
	await writeFile(join(root, "staged"), "original index\n");
	git(root, "add", "staged");
	await writeFile(join(root, "staged"), "one\ntwo\n");
	await writeFile(join(root, "big"), Buffer.alloc(2 * 1024 * 1024 + 1, "a"));
	await writeFile(join(root, "empty"), "");
	await symlink("staged", join(root, "link"));
	assert.deepEqual(await gitPaneChanges(root, undefined), {
		repo: true,
		prefix: "",
		branch: "unborn",
		limited: true,
		files: [
			{ path: "staged", status: "added", source: "present", added: 2, removed: 0 },
			{ path: "big", status: "untracked", source: "present" },
			{ path: "empty", status: "untracked", source: "present", added: 0, removed: 0 },
			{ path: "link", status: "untracked", source: "unavailable" },
		],
	});
	assert.deepEqual(await gitPaneBase(root, "staged"), { state: "absent", prefix: "" });
	git(root, "add", "big", "link");
	git(root, "-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "commit", "-qm", "Initial");
	assert.deepEqual(await gitPaneBase(root, "big"), { state: "limited", prefix: "" });
	assert.deepEqual(await gitPaneBase(root, "link"), { state: "unavailable", prefix: "" });
	assert.deepEqual(await gitPaneBase(root, "empty"), { state: "absent", prefix: "" });
	await writeFile(join(root, ".git", "refs", "heads", "unborn"), `${"1".repeat(40)}\n`);
	assert.deepEqual(await gitPaneBase(root, "empty"), { state: "unavailable", prefix: "" });
});

test("pane Git compares current bytes against one selected commit, even with a clean HEAD", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	await writeFile(join(root, "deleted.txt"), "one\ntwo");
	await writeFile(join(root, "returned.txt"), "old\n");
	await writeFile(join(root, "restored.txt"), "same\n");
	git(root, "add", ".");
	commitFixture(root);
	const commit = git(root, "rev-parse", "HEAD").trim();
	const comparisonBase = { prefix: "", commit };
	git(root, "rm", "deleted.txt", "returned.txt", "restored.txt");
	await writeFile(join(root, "tracked.txt"), "committed\nsecond line\n");
	await writeFile(join(root, "added.txt"), "new tracked\n");
	git(root, "add", ".");
	commitFixture(root);

	const pane = await freshnessPane(t, root);
	assert.deepEqual((await pane.call("gitChanges", { observe: false })).files, []);
	const clean = await pane.call("gitChanges", { prefix: "", comparisonBase, observe: false });
	assert.equal(clean.comparedWith, commit);
	assert.equal(clean.limited, false);
	assert.deepEqual(clean.files, [
		{ path: "added.txt", status: "added", source: "present", added: 1, removed: 0 },
		{ path: "deleted.txt", status: "deleted", source: "absent", added: 0, removed: 2 },
		{ path: "restored.txt", status: "deleted", source: "absent", added: 0, removed: 1 },
		{ path: "returned.txt", status: "deleted", source: "absent", added: 0, removed: 1 },
		{ path: "tracked.txt", status: "modified", source: "present", added: 2, removed: 1 },
	]);
	await writeFile(join(root, "tracked.txt"), "working\n");
	await writeFile(join(root, "returned.txt"), "new\nlast line");
	await writeFile(join(root, "restored.txt"), "same\n");
	await writeFile(join(root, "untracked.txt"), "untracked\n");
	const working = await pane.call("gitChanges", { doc: "deleted.txt", comparisonBase, observe: false });
	assert.equal(working.comparedWith, commit);
	assert.equal(working.limited, false);
	assert.deepEqual(working.files, [
		{ path: "added.txt", status: "added", source: "present", added: 1, removed: 0 },
		{ path: "deleted.txt", status: "deleted", source: "absent", added: 0, removed: 2 },
		{ path: "returned.txt", status: "modified", source: "present", added: 2, removed: 1 },
		{ path: "tracked.txt", status: "modified", source: "present", added: 1, removed: 1 },
		{ path: "untracked.txt", status: "untracked", source: "present", added: 1, removed: 0 },
	]);
	assert.deepEqual(await pane.call("gitBase", { doc: "deleted.txt", comparisonBase }), {
		state: "text",
		prefix: "",
		text: "one\ntwo",
		comparedWith: commit,
	});
	assert.deepEqual(await pane.call("gitBase", { doc: "added.txt", comparisonBase }), {
		state: "absent",
		prefix: "",
		comparedWith: commit,
	});
	assert.deepEqual(await pane.call("gitBase", { doc: "deleted.txt" }), { state: "absent", prefix: "" });
	await assert.rejects(
		pane.call("gitBase", { doc: "tracked.txt", comparisonBase: { prefix: "", commit: `${commit}^` } }),
	);
	await assert.rejects(pane.call("gitChanges", { doc: "tracked.txt", prefix: "", comparisonBase, observe: false }));
});

test("pane Git resolves an exact nested checkout without borrowing a one-shot base or lease", async (t) => {
	const root = await fixture(t);
	const inner = join(root, "nested");
	await mkdir(inner);
	await repo(root, "outer");
	await repo(inner, "inner");
	const outerCommit = git(root, "rev-parse", "HEAD").trim();
	const innerCommit = git(inner, "rev-parse", "HEAD").trim();
	git(inner, "checkout", "--detach", "-q");
	await writeFile(join(inner, "tracked.txt"), "nested text\n");
	git(inner, "add", "tracked.txt");
	commitFixture(inner);
	const pane = await freshnessPane(t, root);
	await pane.call("watch", { docs: [], changes: true, version: 1 });
	await pane.call("gitChanges", { prefix: "" });
	const fallback = await pane.call("gitChanges", {
		prefix: "nested",
		comparisonBase: { prefix: "", commit: outerCommit },
		observe: false,
	});
	assert.deepEqual(fallback, { repo: true, prefix: "nested", branch: "HEAD (no branch)", limited: false, files: [] });
	assert.deepEqual(
		await pane.call("gitBase", {
			doc: "nested/tracked.txt",
			comparisonBase: { prefix: "", commit: outerCommit },
		}),
		{ state: "text", prefix: "nested", text: "nested text\n" },
	);
	const moved = await pane.call("gitChanges", {
		prefix: "nested",
		comparisonBase: { prefix: "nested", commit: innerCommit },
		observe: false,
	});
	assert.equal(moved.comparedWith, innerCommit);
	assert.deepEqual(moved.files, [
		{ path: "nested/tracked.txt", status: "modified", source: "present", added: 1, removed: 1 },
	]);
	const reset = await pane.call("events", { since: Number.MAX_SAFE_INTEGER });
	assert.deepEqual(
		reset.events.filter(({ type }: { type: string }) => type === "git"),
		[{ type: "git", prefixes: [""] }],
	);
});

test("pane Git marks a sparse or row-limited moved comparison partial", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	await mkdir(join(root, "omitted"));
	await writeFile(join(root, "omitted", "example.txt"), "before\n");
	git(root, "add", ".");
	commitFixture(root);
	const commit = git(root, "rev-parse", "HEAD").trim();
	const input = { comparisonBase: { prefix: "", commit } };
	await writeFile(join(root, "omitted", "example.txt"), "after\n");
	git(root, "add", ".");
	commitFixture(root);
	git(root, "sparse-checkout", "set", "included");
	const sparse = await gitPaneChanges(root, undefined, undefined, undefined, undefined, input);
	assert.equal(sparse.comparedWith, commit);
	assert.equal(sparse.limited, true);
	assert.ok(sparse.files.every(({ path }) => path !== "omitted/example.txt"));

	git(root, "sparse-checkout", "disable");
	await Promise.all(
		Array.from({ length: 410 }, (_, i) => writeFile(join(root, `added-${String(i).padStart(3, "0")}`), "a\n")),
	);
	git(root, "add", ".");
	commitFixture(root);
	const capped = await gitPaneChanges(root, undefined, undefined, undefined, undefined, input);
	assert.equal(capped.comparedWith, commit);
	assert.equal(capped.files.length, 400);
	assert.equal(capped.limited, true);
});

test("pane Git scopes both replies to the nearest repository over its private API", async (t) => {
	const root = await fixture(t);
	const agentDir = await fixture(t);
	const primary = await fixture(t);
	const linked = join(root, "linked");
	await repo(primary, "main");
	git(primary, "worktree", "add", "-q", "-b", "linked", linked);
	await writeFile(join(linked, "tracked.txt"), "linked\nchange");
	const service = await startPaneService({
		root,
		agentDir,
		paneId: randomUUID(),
		participant: { id: "ordinary:git-test", label: "Pi", kind: "ordinary" },
		appPid: process.pid,
	});
	t.after(() => service.close());
	const request = async (op: string, doc?: string, fields?: Record<string, unknown>) => {
		const response = await fetch(`http://127.0.0.1:${service.port}/api`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${service.token}` },
			body: JSON.stringify({ op, doc, ...fields }),
			signal: AbortSignal.timeout(3000),
		});
		assert.equal(response.status, 200);
		return response.json();
	};
	assert.deepEqual(await request("gitChanges"), { repo: false, prefix: "", branch: "", files: [], limited: false });
	assert.deepEqual(await request("gitBase", "not-in-a-worktree"), { state: "notRepository" });
	assert.deepEqual(await request("gitChanges", "linked/tracked.txt"), {
		repo: true,
		prefix: "linked",
		branch: "linked",
		limited: false,
		files: [{ path: "linked/tracked.txt", status: "modified", source: "present", added: 2, removed: 1 }],
	});
	assert.deepEqual(await request("gitBase", "linked/tracked.txt"), {
		state: "text",
		prefix: "linked",
		text: "original\n",
	});
	const history = await request("gitCommits", "linked/tracked.txt");
	assert.equal(history.prefix, "linked");
	assert.equal(history.anchor, git(linked, "rev-parse", "HEAD"));
	assert.deepEqual(await request("gitCommits", "not-in-a-worktree"), { commits: [], limited: false });
	assert.deepEqual(await request("gitCommitFiles", undefined, { prefix: history.prefix, commit: history.anchor }), {
		limited: false,
		files: [{ path: "linked/tracked.txt", status: "added", added: 1, removed: 0 }],
	});
	assert.deepEqual(
		await request("gitCommitText", "linked/tracked.txt", { prefix: history.prefix, commit: history.anchor }),
		{
			state: "text",
			prefix: "linked",
			text: "original\n",
		},
	);
	for (const op of ["gitChanges", "gitCommits", "gitCommitFiles", "gitCommitText"]) {
		await assert.rejects(browse(root, { op }), /Unknown file navigation operation/);
	}
});

test("pane Git history pages stay on the original HEAD after the branch moves", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	const initial = git(root, "rev-parse", "HEAD");
	const tree = git(root, "rev-parse", "HEAD^{tree}");
	let tip = initial;
	for (let i = 1; i <= 51; i++) {
		tip = git(
			root,
			"-c",
			"user.name=Tester",
			"-c",
			"user.email=test@example.invalid",
			"commit-tree",
			tree,
			"-p",
			tip,
			"-m",
			`Commit ${i}`,
		);
	}
	git(root, "update-ref", "HEAD", tip);
	const first = await gitPaneCommits(root, { prefix: "" });
	assert.equal(first.anchor, tip);
	assert.equal(first.prefix, "");
	assert.equal(first.next, 50);
	assert.equal(first.limited, false);
	assert.equal(first.commits.length, 50);
	assert.deepEqual(first.commits[0], {
		id: tip,
		subject: "Commit 51",
		author: "Tester",
		time: Number(git(root, "show", "-s", "--format=%ct", tip)),
	});
	const intervening = commit(root, "--allow-empty", "-m", "New HEAD");
	const second = await gitPaneCommits(root, { prefix: "", anchor: first.anchor, offset: first.next });
	assert.equal(second.anchor, tip);
	assert.equal(second.next, undefined);
	assert.equal(second.limited, false);
	assert.deepEqual(
		second.commits.map(({ subject }) => subject),
		["Commit 1", "Initial"],
	);
	assert.equal(second.commits[1].id, initial);
	assert.equal((await gitPaneCommits(root, { prefix: "" })).anchor, intervening);
	await assert.rejects(gitPaneCommits(root, { prefix: "", offset: 1 }), /requires its snapshot/);
	await assert.rejects(gitPaneCommits(root, { prefix: "", anchor: tip, offset: 10_001 }), /history offset/);
});

test("pane Git history resolves a nested repository only on initial file history", async (t) => {
	const root = await fixture(t);
	const nested = join(root, "nested");
	await mkdir(join(nested, "lib"), { recursive: true });
	await mkdir(join(root, "plain"));
	await repo(root, "outer");
	await repo(nested, "inner", "lib/special[1].txt");
	const initial = git(nested, "rev-parse", "HEAD");
	await writeFile(join(nested, "lib/special1.txt"), "unrelated commit\n");
	git(nested, "add", "lib/special1.txt");
	const tip = commit(nested, "-m", "Other path");
	await rm(join(nested, "lib"), { recursive: true });
	await symlink("nested", join(root, "linked-folder"));
	const doc = "nested/lib/special[1].txt";
	const byFile = await gitPaneCommits(root, { doc });
	assert.equal(byFile.prefix, "nested");
	assert.equal(byFile.anchor, tip);
	assert.deepEqual(
		byFile.commits.map(({ id }) => id),
		[initial],
	);
	assert.deepEqual(await gitPaneCommits(root, { prefix: "nested", anchor: tip, doc }), byFile);
	assert.deepEqual((await gitPaneCommits(root, { prefix: "", doc })).commits, []);
	assert.deepEqual(await gitPaneCommits(root, { prefix: "plain", doc: "plain/x" }), { commits: [], limited: false });
	assert.deepEqual(await gitPaneCommitText(root, { prefix: "nested", doc, commit: initial }), {
		state: "text",
		prefix: "nested",
		text: "original\n",
	});
	assert.deepEqual(await gitPaneCommitFiles(root, { prefix: "nested", commit: initial }), {
		limited: false,
		files: [{ path: doc, status: "added", added: 1, removed: 0 }],
	});
	await assert.rejects(gitPaneCommits(root, { doc, anchor: tip }), /Select a Git folder/);
	await assert.rejects(gitPaneCommits(root, { doc, offset: 0 }), /Select a Git folder/);
	await assert.rejects(
		gitPaneCommits(root, { prefix: "nested", doc: "tracked.txt" }),
		/inside the selected Git folder/,
	);
	await assert.rejects(gitPaneCommits(root, { prefix: "../nested" }), /folder-relative/);
	await assert.rejects(gitPaneCommits(root, { prefix: "linked-folder/missing" }), /without symlinks/);
});

test("pane Git commit files compare merges to their first actual parent and omit nontext counts", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	const initial = git(root, "rev-parse", "HEAD");
	await writeFile(join(root, "delete"), "delete me\n");
	await writeFile(join(root, "becomes-link"), "regular\n");
	git(root, "add", "--", "delete", "becomes-link");
	const first = commit(root, "-m", "First parent");
	git(root, "checkout", "-qb", "side", initial);
	await writeFile(join(root, "tracked.txt"), "replacement\nnew line\n");
	await writeFile(join(root, "binary"), Buffer.from([0, 1]));
	await writeFile(join(root, "large"), Buffer.alloc(2 * 1024 * 1024 + 1, "a"));
	git(root, "add", ".");
	const side = commit(root, "-m", "Second parent");
	git(root, "checkout", "-q", "main");
	git(
		root,
		"-c",
		"user.name=Tester",
		"-c",
		"user.email=test@example.invalid",
		"merge",
		"--no-ff",
		"--no-commit",
		"side",
	);
	await unlink(join(root, "delete"));
	await unlink(join(root, "becomes-link"));
	await symlink("tracked.txt", join(root, "becomes-link"));
	git(root, "add", "-A");
	const merge = commit(root, "-m", "Merge changes");
	assert.equal(git(root, "rev-parse", "HEAD^2"), side);
	await writeFile(join(root, ".gitattributes"), "tracked.txt -diff\n");
	await writeFile(join(root, "tracked.txt"), "uncommitted working text\n");
	const input = { prefix: "", commit: merge };
	const facts = await gitPaneCommitFiles(root, input);
	assert.equal(facts.parent, first);
	assert.equal(facts.limited, false);
	assert.deepEqual(
		facts.files.filter(({ path }) => path !== "large"),
		[
			{ path: "becomes-link", status: "typeChanged" },
			{ path: "binary", status: "added" },
			{ path: "delete", status: "deleted", added: 0, removed: 1 },
			{ path: "tracked.txt", status: "modified", added: 2, removed: 1 },
		],
	);
	assert.deepEqual(await gitPaneCommitText(root, { ...input, doc: "tracked.txt" }), {
		state: "text",
		prefix: "",
		text: "replacement\nnew line\n",
	});
	for (const [doc, state] of [
		["becomes-link", "unavailable"],
		["binary", "unavailable"],
		["delete", "absent"],
		["large", "limited"],
	]) {
		assert.deepEqual(await gitPaneCommitText(root, { ...input, doc }), { state, prefix: "" });
	}
	const blob = git(root, "rev-parse", "HEAD:tracked.txt");
	git(root, "-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "tag", "-am", "Annotated", "tag");
	const tag = git(root, "rev-parse", "refs/tags/tag");
	const wrongWidth = "a".repeat(64);
	git(root, "update-ref", `refs/tags/${wrongWidth}`, merge);
	for (const id of [blob, tag, wrongWidth]) {
		await assert.rejects(gitPaneCommitFiles(root, { prefix: "", commit: id }), /does not identify a commit/);
		assert.deepEqual(await gitPaneCommitText(root, { prefix: "", doc: "tracked.txt", commit: id }), {
			state: "unavailable",
			prefix: "",
		});
	}
	for (const id of ["HEAD", `${merge}^`, merge.slice(1), merge.toUpperCase()]) {
		await assert.rejects(gitPaneCommits(root, { prefix: "", anchor: id }), /full lowercase/);
	}
	await writeFile(join(root, ".git", "shallow"), `${merge}\n`);
	await unlink(join(root, ".git", "objects", first.slice(0, 2), first.slice(2)));
	assert.equal((await gitPaneCommits(root, { prefix: "" })).commits.length, 1);
	await assert.rejects(gitPaneCommitFiles(root, input), /does not identify a commit/);
});

test("pane Git history accepts SHA-256 IDs and distinguishes a root from an unborn branch", async (t) => {
	const root = await fixture(t);
	git(root, "init", "-q", "-b", "main", "--object-format=sha256");
	assert.deepEqual(await gitPaneCommits(root, { prefix: "" }), { prefix: "", commits: [], limited: false });
	await writeFile(join(root, "first"), "text\n");
	git(root, "add", "first");
	const id = commit(root, "-m", "Root");
	assert.equal(id.length, 64);
	assert.equal((await gitPaneCommits(root, { prefix: "", anchor: id })).commits[0].id, id);
	assert.deepEqual(await gitPaneCommitFiles(root, { prefix: "", commit: id }), {
		limited: false,
		files: [{ path: "first", status: "added", added: 1, removed: 0 }],
	});
	assert.deepEqual(await gitPaneCommitText(root, { prefix: "", commit: id, doc: "first" }), {
		prefix: "",
		state: "text",
		text: "text\n",
	});
	const short = id.slice(0, 40);
	await assert.rejects(gitPaneCommitFiles(root, { prefix: "", commit: short }), /does not identify a commit/);
	await assert.rejects(gitPaneCommits(root, { prefix: "" }, AbortSignal.abort()), { name: "AbortError" });
	git(root, "update-ref", "refs/tags/HEAD", id);
	git(root, "symbolic-ref", "HEAD", "refs/heads/unborn");
	assert.deepEqual(await gitPaneCommits(root, { prefix: "" }), { prefix: "", commits: [], limited: false });
});

test("pane Git history reports limits without incomplete records", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	await Promise.all(
		Array.from({ length: 405 }, (_, i) => writeFile(join(root, `item-${String(i).padStart(3, "0")}`), "new\n")),
	);
	git(root, "add", ".");
	const largeCommit = commit(root, "-m", "Many files");
	const first = await gitPaneCommitFiles(root, { prefix: "", commit: largeCommit });
	assert.equal(first.limited, true);
	assert.equal(first.files.length, 400);
	assert.deepEqual(first.files[399], { path: "item-399", status: "added", added: 1, removed: 0 });
	await writeFile(join(root, "message"), `${"X".repeat(300 * 1024)}\n`);
	const oversized = commit(root, "--allow-empty", "-F", "message");
	assert.deepEqual(await gitPaneCommits(root, { prefix: "" }), {
		prefix: "",
		anchor: oversized,
		limited: true,
		commits: [],
	});
});

async function freshnessPane(t: Parameters<typeof fixture>[0], root: string) {
	const service = await startPaneService({
		root,
		agentDir: await fixture(t),
		paneId: randomUUID(),
		participant: { id: "ordinary:git-freshness", label: "Pi", kind: "ordinary" },
		appPid: process.pid,
	});
	t.after(() => service.close());
	const call = async (op: string, fields: Record<string, unknown> = {}, signal = AbortSignal.timeout(4000)) => {
		const response = await fetch(`http://127.0.0.1:${service.port}/api`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${service.token}` },
			body: JSON.stringify({ op, ...fields }),
			signal,
		});
		assert.equal(response.status, 200);
		return response.json();
	};
	let { cursor } = await call("events", { since: 0 });
	return {
		call,
		async nextGit(expected: string[]) {
			const signal = AbortSignal.timeout(8000);
			for (;;) {
				const batch = await call("events", { since: cursor }, signal);
				cursor = batch.cursor;
				const invalidations = (batch.events as { type: string; prefixes?: string[] }[]).filter(
					({ type }) => type === "git",
				);
				if (!invalidations.length) continue;
				assert.deepEqual(invalidations, [{ type: "git", prefixes: expected }]);
				return;
			}
		},
	};
}

function commitFixture(root: string): void {
	git(root, "-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "commit", "-qm", "Fixture change");
}

test("pane Git invalidates an open file after an external fixture commit without a disk change", async (t) => {
	const root = await fixture(t);
	await repo(root, "main");
	const tracked = join(root, "tracked.txt");
	await writeFile(tracked, "now committed\n");
	git(root, "add", "tracked.txt");
	const pane = await freshnessPane(t, root);
	await pane.call("watch", { docs: ["tracked.txt"], version: 1 });
	assert.equal((await pane.call("gitBase", { doc: "tracked.txt" })).text, "original\n");
	const before = await stat(tracked, { bigint: true });
	commitFixture(root);
	const after = await stat(tracked, { bigint: true });
	assert.deepEqual(
		[after.ino, after.mtimeNs, after.ctimeNs, after.size],
		[before.ino, before.mtimeNs, before.ctimeNs, before.size],
	);
	await pane.nextGit([""]);
	assert.equal((await pane.call("gitBase", { doc: "tracked.txt" })).text, "now committed\n");
});

test("pane Git watches only the selected linked Changes scope and notices loose refs, index and known paths", async (t) => {
	const root = await fixture(t);
	const primary = await fixture(t);
	const linked = join(root, "linked");
	await repo(root, "outer");
	await repo(primary, "main");
	git(primary, "worktree", "add", "-q", "-b", "linked", linked);
	const pane = await freshnessPane(t, root);
	await pane.call("gitBase", { doc: "tracked.txt" });
	await pane.call("watch", { docs: [], changes: true, version: 1 });
	await writeFile(join(linked, "tracked.txt"), "linked change\n");
	assert.equal((await pane.call("gitChanges", { doc: "linked/tracked.txt" })).prefix, "linked");

	await writeFile(join(root, "tracked.txt"), "unselected root\n");
	git(root, "add", "tracked.txt");
	commitFixture(root);
	await writeFile(join(linked, "tracked.txt"), "disk bytes\n");
	await pane.nextGit(["linked"]);

	git(linked, "add", "tracked.txt");
	await pane.nextGit(["linked"]);
	commitFixture(linked);
	await pane.nextGit(["linked"]);
	assert.deepEqual((await pane.call("gitChanges", { doc: "linked/tracked.txt" })).files, []);

	// Packing refs changes shared metadata without editing this worktree or changing its index.
	git(primary, "pack-refs", "--all");
	await pane.nextGit(["linked"]);
	const reset = await pane.call("events", { since: Number.MAX_SAFE_INTEGER });
	assert.deepEqual(
		reset.events.filter(({ type }: { type: string }) => type === "git"),
		[{ type: "git", prefixes: ["linked"] }],
	);
	await pane.call("watch", { docs: [], changes: false, version: 2 });
	const hidden = await pane.call("events", { since: Number.MAX_SAFE_INTEGER });
	assert.ok(hidden.events.every(({ type }: { type: string }) => type !== "git"));
});

test("a one-shot Git Changes read leaves the observing repository unchanged", async (t) => {
	const root = await fixture(t);
	const nested = join(root, "nested");
	await mkdir(nested);
	await repo(root, "outer");
	await repo(nested, "inner");
	await writeFile(join(root, "tracked.txt"), "outer edit\n");
	await writeFile(join(nested, "tracked.txt"), "first nested edit\n");
	const pane = await freshnessPane(t, root);
	await pane.call("watch", { docs: [], changes: true, version: 1 });
	assert.equal((await pane.call("gitChanges", { doc: "nested/tracked.txt" })).prefix, "nested");
	const other = await pane.call("gitChanges", { doc: "tracked.txt", observe: false });
	assert.equal(other.prefix, "");
	assert.equal(other.branch, "outer");
	assert.ok(other.files.some(({ path }: { path: string }) => path === "tracked.txt"));

	const reset = await pane.call("events", { since: Number.MAX_SAFE_INTEGER });
	assert.deepEqual(
		reset.events.filter(({ type }: { type: string }) => type === "git"),
		[{ type: "git", prefixes: ["nested"] }],
	);
	await writeFile(join(nested, "tracked.txt"), "second nested edit\n");
	await pane.nextGit(["nested"]);
});

test("pane Git keeps live scopes past idle expiry and coalesces exact repository prefixes", async (t) => {
	let now = 1;
	t.mock.method(performance, "now", () => now);
	const watch = new PaneGitWatch();
	let state = "before";
	let offScopeReads = 0;
	const read = async () => state;
	await watch.observeDoc("source.txt", "", read);
	await watch.observeDoc("other/source.txt", "other", async () => {
		offScopeReads++;
		return state;
	});
	watch.setWatches(new Set(["source.txt"]), true);
	const request = watch.beginChanges();
	await watch.observeChanges(request, "linked", read);
	watch.finishChanges(request, "linked", new Map([["linked/changed.txt", "before"]]));
	now += 60_000;
	state = "after";
	watch.fileChanged("source.txt");
	assert.deepEqual(await watch.scan(() => state), ["", "linked"]);
	assert.equal(offScopeReads, 1);
	assert.deepEqual(await watch.scan(() => state), []);
	watch.setWatches(new Set(), false);
	assert.deepEqual(watch.prefixes(), []);
	watch.stop();
	assert.deepEqual(await watch.scan(() => state), []);
});

test("Git ignores project diff helpers and does not read an external config include", async (t) => {
	const outer = await fixture(t);
	const root = join(outer, "root");
	await mkdir(root);
	await repo(root, "main");
	const marker = join(outer, "unexpected");
	const helper = `touch '${marker}'`;
	const config = join(root, ".git", "config");
	const base = await readFile(config, "utf8");
	await writeFile(
		config,
		`${base}\n[core]\n\tfsmonitor = ${helper}\n[diff]\n\texternal = ${helper}\n[diff "viewer"]\n\ttextconv = ${helper}\n[filter "viewer"]\n\tclean = printf transformed\n`,
	);
	await writeFile(join(root, ".gitattributes"), "*.txt diff=viewer filter=viewer\n");
	await writeFile(join(root, "tracked.txt"), "plain patch\n");
	const result = await browse(root, { op: "git", doc: "tracked.txt" });
	assert.match(String(result.diff), /\+plain patch/);
	await assert.rejects(stat(marker), { code: "ENOENT" });

	await writeFile(join(outer, "external-config"), "[broken\n");
	await writeFile(config, `${base}\n[include]\n\tpath = ../../external-config\n`);
	await assert.rejects(browse(root, { op: "git" }), /Operation not permitted/);
});
