import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	documentsFolder,
	installDocumentsFolder,
	prepareDocumentsFolder,
	repositoryRoots,
} from "./documents-folder.ts";

function git(dir: string, ...args: string[]): string {
	return execFileSync("/usr/bin/git", ["-C", dir, ...args], {
		encoding: "utf8",
		env: { ...process.env, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
	});
}
function repository(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "markdown-documents-")));
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.name", "Check");
	git(dir, "config", "user.email", "check@example.invalid");
	writeFileSync(join(dir, "README.md"), "Read me\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", "Add README");
	return dir;
}
function plainFolder(): string {
	return realpathSync(mkdtempSync(join(tmpdir(), "markdown-plain-")));
}
const reader = (path: string) => readFileSync(path, "utf8");

test("a write inside the repository documents folder creates the folder and its ignore file", async () => {
	const root = repository();
	try {
		const roots = await repositoryRoots(root);
		assert.ok(roots, "a repository resolves its roots");
		assert.deepEqual(roots, { main: root, toplevel: root });
		const folder = documentsFolder(root);
		const target = join(folder, "review-notes.md");
		assert.equal(prepareDocumentsFolder({ cwd: root, path: ".pi/markdown/review-notes.md", roots }), folder);
		assert.equal(reader(join(folder, ".gitignore")), "*\n");
		assert.equal(existsSync(target), false, "the hook never writes the document itself");
		// A nested target creates its own folder inside the documents folder.
		prepareDocumentsFolder({ cwd: root, path: ".pi/markdown/plans/next.md", roots });
		assert.ok(existsSync(join(folder, "plans")));
		// An existing ignore file is never overwritten or edited.
		writeFileSync(join(folder, ".gitignore"), "keep\n");
		prepareDocumentsFolder({ cwd: root, path: ".pi/markdown/other.md", roots });
		assert.equal(reader(join(folder, ".gitignore")), "keep\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a target outside the documents folder, or reached through a link, changes nothing", async () => {
	const root = repository();
	const elsewhere = plainFolder();
	try {
		const roots = await repositoryRoots(root);
		assert.ok(roots);
		assert.equal(prepareDocumentsFolder({ cwd: root, path: "README.md", roots }), undefined);
		assert.equal(prepareDocumentsFolder({ cwd: root, path: "notes/plan.md", roots }), undefined);
		assert.equal(existsSync(join(root, "notes")), false);
		symlinkSync(elsewhere, join(root, ".pi"));
		assert.equal(prepareDocumentsFolder({ cwd: root, path: ".pi/markdown/plan.md", roots }), undefined);
		assert.equal(existsSync(join(elsewhere, "markdown")), false, "a linked component is never followed");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(elsewhere, { recursive: true, force: true });
	}
});

test("a linked worktree reaches its own documents folder and the main worktree's", async () => {
	const root = repository();
	const worktree = join(plainFolder(), "topic");
	try {
		git(root, "worktree", "add", "-q", "-b", "topic", worktree);
		const main = await repositoryRoots(root);
		const linked = await repositoryRoots(worktree);
		assert.ok(main && linked);
		assert.deepEqual(main, { main: root, toplevel: root });
		assert.deepEqual(linked, { main: root, toplevel: worktree });
		// The linked worktree writes into the main worktree's folder by absolute path.
		prepareDocumentsFolder({ cwd: worktree, path: join(documentsFolder(root), "shared.md"), roots: linked });
		assert.equal(reader(join(documentsFolder(root), ".gitignore")), "*\n");
		// Its own folder is created for a relative path.
		assert.equal(
			prepareDocumentsFolder({ cwd: worktree, path: ".pi/markdown/local.md", roots: linked }),
			documentsFolder(worktree),
		);
		assert.equal(reader(join(documentsFolder(worktree), ".gitignore")), "*\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(join(worktree, ".."), { recursive: true, force: true });
	}
});

test("a folder that holds no repository resolves no roots and the hook does nothing", async () => {
	const plain = plainFolder();
	try {
		assert.equal(await repositoryRoots(plain), undefined);
		// A resolution failure reaches no folder: the write hook returns without touching the file system.
		const hooks = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
		installDocumentsFolder({
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => {
				hooks.set(name, handler);
			},
		} as unknown as Pick<ExtensionAPI, "on">);
		const handler = hooks.get("tool_call");
		assert.ok(handler);
		await handler({ toolName: "write", input: { path: "plan.md" } }, { cwd: plain } as ExtensionContext);
		assert.equal(existsSync(join(plain, ".pi")), false);
	} finally {
		rmSync(plain, { recursive: true, force: true });
	}
});

test("the write hook prepares the folder for a write and ignores every other tool", async () => {
	const root = repository();
	try {
		const hooks = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
		installDocumentsFolder({
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => {
				hooks.set(name, handler);
			},
		} as unknown as Pick<ExtensionAPI, "on">);
		const handler = hooks.get("tool_call");
		assert.ok(handler);
		const context = { cwd: root, signal: undefined } as ExtensionContext;
		await handler({ toolName: "bash", input: { command: "ls" } }, context);
		await handler({ toolName: "write", input: { path: "README.md" } }, context);
		assert.equal(existsSync(join(root, ".pi")), false, "another tool and another target change nothing");
		await handler({ toolName: "write", input: { path: ".pi/markdown/plan.md" } }, context);
		assert.equal(reader(join(documentsFolder(root), ".gitignore")), "*\n");
		// The resolution is reused: a second write in the same session creates nothing new.
		mkdirSync(join(documentsFolder(root), "gone"), { recursive: true });
		await handler({ toolName: "write", input: { path: ".pi/markdown/second.md" } }, context);
		assert.equal(reader(join(documentsFolder(root), ".gitignore")), "*\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a rooted folder never contains a sibling with the same prefix", async () => {
	const root = repository();
	try {
		const roots = await repositoryRoots(root);
		assert.ok(roots);
		assert.equal(
			prepareDocumentsFolder({ cwd: root, path: ".pi/markdown-other/plan.md", roots }),
			undefined,
			"a sibling folder is not the documents folder",
		);
		assert.equal(existsSync(join(root, ".pi", "markdown-other")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
