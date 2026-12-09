import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readLiveAction, readLiveResult, readLiveView } from "./live-protocol.ts";
import { projectCommand } from "./pane-command.ts";
import {
	commandRequest,
	compareWord,
	parseCompare,
	projectArguments,
	projectSubject,
	validProjectPath,
	validRevision,
} from "./project.ts";

test("a comparison word reads as one of six kinds", () => {
	assert.deepEqual(parseCompare("uncommitted"), { kind: "uncommitted" });
	assert.deepEqual(parseCompare("--staged"), { kind: "staged" });
	assert.deepEqual(parseCompare("unstaged"), { kind: "unstaged" });
	assert.deepEqual(parseCompare("HEAD~2"), { kind: "commit", rev: "HEAD~2" });
	assert.deepEqual(parseCompare("v1.2..main"), { kind: "range", base: "v1.2", head: "main" });
	assert.deepEqual(parseCompare("main...feature/x"), { kind: "branch", base: "main", head: "feature/x" });
	assert.equal(compareWord(parseCompare("main...topic")), "branch:main...topic");
	assert.equal(compareWord(parseCompare("a..b")), "range:a..b");
	assert.equal(compareWord(parseCompare("abc123")), "commit:abc123");
});

test("a revision never reads as an option, a shell word or a path escape", () => {
	for (const bad of ["-p", "--output=/x", "a b", "a;b", "$(x)", "a..b..c", "", "x".repeat(201)])
		assert.equal(validRevision(bad), false, bad);
	assert.throws(() => parseCompare("--output=/tmp/x"));
	assert.throws(() => parseCompare("main..--exec"));
	for (const good of ["HEAD", "HEAD^", "main@{1}", "origin/main", "v1.2.3", "a1b2c3"])
		assert.ok(validRevision(good), good);
});

test("a project path stays under its root", () => {
	for (const bad of ["", "/etc/passwd", "../x", "a/../b", "a//b", "./a", "a\u0000b"])
		assert.equal(validProjectPath(bad), false, JSON.stringify(bad));
	assert.ok(validProjectPath("src/core/controller.ts"));
});

test("a subject resolves its root and keeps line only for Files", async () => {
	const dir = mkdtempSync(join(tmpdir(), "project-subject-"));
	try {
		const real = realpathSync(dir);
		const files = await projectSubject({ root: dir, path: "a.ts", line: 4 });
		assert.deepEqual(files, { root: real, view: "files", path: "a.ts", line: 4 });
		assert.deepEqual(projectArguments(files), ["--root", real, "--view", "files", "--path", "a.ts", "--line", "4"]);
		const changes = await projectSubject({ root: dir, changes: "" });
		assert.deepEqual(changes, { root: real, view: "changes" }, "no comparison leaves the default to the reader");
		const commit = await projectSubject({ root: dir, changes: "HEAD", line: 9 });
		assert.deepEqual(projectArguments(commit), ["--root", real, "--view", "changes", "--compare", "commit:HEAD"]);
		await assert.rejects(projectSubject({ root: "relative" }), /absolute/u);
		await assert.rejects(projectSubject({ root: join(dir, "missing") }), /does not exist/u);
		writeFileSync(join(dir, "f"), "x");
		await assert.rejects(projectSubject({ root: join(dir, "f") }), /Not a folder/u);
		await assert.rejects(projectSubject({ root: dir, path: "../x" }), /relative to the root/u);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a command reads an optional folder before the comparison", async () => {
	const dir = mkdtempSync(join(tmpdir(), "project-command-"));
	try {
		mkdirSync(join(dir, "sub dir"));
		const same = (path: string) => path;
		assert.deepEqual(await commandRequest("changes", ' "sub dir" main...topic', dir, same), {
			root: join(dir, "sub dir"),
			changes: "main...topic",
		});
		const fallback = await commandRequest("changes", "HEAD~1", dir, same);
		assert.equal(fallback.changes, "HEAD~1", "a word that is not a folder is the comparison");
		const files = await commandRequest("files", "", dir, same);
		assert.equal(files.changes, undefined);
		await assert.rejects(commandRequest("files", "nowhere", dir, same), /Not a folder/u);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("only an app that declares project launches receives one", () => {
	const app = mkdtempSync(join(tmpdir(), "project-app-"));
	try {
		const resources = join(app, "Contents", "Resources");
		mkdirSync(resources, { recursive: true });
		const manifest = (fields: object) =>
			writeFileSync(join(resources, "build.json"), JSON.stringify({ contract: 1, pane: 1, ...fields }));
		manifest({});
		const old = projectCommand(app, "/srv/store", "pane", ["--root", "/srv/code", "--view", "files"]);
		assert.ok("showUnavailable" in old, "an older app is never sent --project");
		manifest({ projectOpen: 1 });
		const command = projectCommand(app, "/srv/store", "window", ["--root", "/srv/code", "--view", "files"], {
			kind: "x",
		});
		assert.ok("show" in command);
		assert.deepEqual(command.show.slice(1), [
			"--project",
			"--surface",
			"window",
			"--store",
			"/srv/store",
			"--origin",
			'{"kind":"x"}',
			"--root",
			"/srv/code",
			"--view",
			"files",
		]);
	} finally {
		rmSync(app, { recursive: true, force: true });
	}
});

test("a project pane reports its resolved subject and answers a project navigation", () => {
	const commit = "a".repeat(40);
	const view = readLiveView({
		kind: "project",
		title: "harness",
		mode: "reading",
		dirty: false,
		conflict: false,
		project: { root: "/srv/code", view: "changes", compare: { kind: "commit", rev: commit } },
	});
	assert.deepEqual(view.project, { root: "/srv/code", view: "changes", compare: { kind: "commit", rev: commit } });
	assert.throws(() =>
		readLiveView({
			...view,
			project: { root: "/srv/code", view: "changes", compare: { kind: "commit", rev: "HEAD" } },
		}),
	);
	const action = readLiveAction({
		op: "navigate",
		project: { root: "/srv/code", view: "files", path: "a.ts", line: 3 },
	});
	assert.deepEqual(action, { op: "navigate", project: { root: "/srv/code", view: "files", path: "a.ts", line: 3 } });
	assert.throws(() => readLiveAction({ op: "navigate", project: { root: "relative", view: "files" } }));
	const binding = {
		workspace: "11111111-1111-4111-8111-111111111111",
		document: "22222222-2222-4222-8222-222222222222",
	};
	const handle = `${binding.workspace}:${binding.document}`;
	const result = readLiveResult(
		{ status: "navigated", ...binding, handle, view: { ...view, project: { root: "/srv/code", view: "files" } } },
		action,
	);
	assert.equal(result.status, "navigated");
	assert.throws(
		() =>
			readLiveResult(
				{ status: "navigated", ...binding, handle, view: { ...view, project: { root: "/srv/other", view: "files" } } },
				action,
			),
		/project/u,
	);
});
