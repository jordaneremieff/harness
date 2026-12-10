import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { EDITOR_OPEN, editorCommand, PANE_MODE, paneCommand } from "./pane-command.ts";
import { openEditorFile, openEditorStored, openLibrary, openScratchpad, type RevealRuntime } from "./reveal.ts";
import { MarkdownStore } from "./store.ts";

const origin = {
	version: 1,
	terminal: "Rex",
	application: { bundleId: "com.superlogical.rex" },
	exact: { opaque: "invoking-conversation" },
};
async function fixture(t: TestContext, build: unknown = { contract: 1, pane: PANE_MODE, editorOpen: EDITOR_OPEN }) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "markdown-editor-reveal-")));
	const app = join(root, "Reader.app");
	const dir = join(root, "selected-store");
	await mkdir(join(app, "Contents", "Resources"), { recursive: true });
	await writeFile(join(app, "Contents", "Resources", "build.json"), JSON.stringify(build));
	const prior = { app: process.env.PI_MARKDOWN_APP, dir: process.env.PI_MARKDOWN_DIR };
	process.env.PI_MARKDOWN_APP = app;
	process.env.PI_MARKDOWN_DIR = dir;
	t.after(async () => {
		if (prior.app === undefined) delete process.env.PI_MARKDOWN_APP;
		else process.env.PI_MARKDOWN_APP = prior.app;
		if (prior.dir === undefined) delete process.env.PI_MARKDOWN_DIR;
		else process.env.PI_MARKDOWN_DIR = prior.dir;
		await rm(root, { recursive: true, force: true });
	});
	return { root, app, dir };
}

test("New dispatches a fixed editor command beside the captured conversation without publishing a scratchpad", async (t) => {
	const f = await fixture(t);
	let dispatches = 0;
	const runtime: RevealRuntime = {
		run: async (executable, args, options) => {
			assert.equal(executable, process.execPath);
			if (args[1] === "capture") return { stdout: JSON.stringify(origin) };
			dispatches++;
			assert.match(args[0], /extensions\/rex\/terminal-pane\.ts$/u);
			const request = JSON.parse(options.input ?? "null");
			assert.deepEqual(request.origin, origin);
			assert.deepEqual(request.placement, { side: "left", share: 0.5 });
			assert.deepEqual(request.argv, [
				join(f.app, "Contents", "MacOS", "MarkdownReader"),
				"--editor",
				"--surface",
				"pane",
				"--store",
				f.dir,
				"--root",
				f.root,
				"--intent",
				"scratchpad",
				"--origin",
				JSON.stringify(origin),
			]);
			return {
				stdout: JSON.stringify({
					version: 1,
					outcome: "created",
					detail: "Created.",
					receipt: { opaque: "placement" },
				}),
			};
		},
	};
	const notice = await openScratchpad(new AbortController().signal, { runtime, cwd: f.root });
	assert.equal(dispatches, 1);
	assert.match(notice, /focus and readiness are not yet confirmed/u);
	assert.equal(await new MarkdownStore(f.dir).identity(), undefined);
});

test("explicit file editing passes the literal absolute path to the editor pane", async (t) => {
	const f = await fixture(t);
	const path = join(f.root, "notes $(no-shell); spaces.md");
	await writeFile(path, "\uFEFFfirst\r\nsecond\n");
	const before = await readFile(path);
	const argv: string[][] = [];
	const runtime: RevealRuntime = {
		run: async (_exe, args, options) => {
			if (args[1] === "capture") return { stdout: JSON.stringify(origin) };
			argv.push(JSON.parse(options.input ?? "null").argv);
			return { stdout: JSON.stringify({ version: 1, outcome: "created", detail: "Created.", receipt: {} }) };
		},
	};
	await openEditorFile(path, new AbortController().signal, { runtime });
	assert.equal(argv.length, 1);
	assert.deepEqual(argv[0].slice(1, 4), ["--editor", "--surface", "pane"]);
	assert.equal(argv[0].at(-1), path);
	assert.ok(argv[0].includes("--origin"));
	assert.deepEqual(await readFile(path), before);
	assert.equal(await new MarkdownStore(f.dir).identity(), undefined);
});

test("Edit refuses a snapshot before it records a request or dispatches the editor", async (t) => {
	const f = await fixture(t);
	const store = new MarkdownStore(f.dir);
	const created = await store.snapshot("read-only", "response", {
		title: "Snapshot",
		source: "Read only",
		contentOrigin: { kind: "tool", capturedAt: "2026-01-01T00:00:00Z" },
	});
	let dispatches = 0;
	const runtime: RevealRuntime = {
		acceptanceMs: 1,
		run: async (_exe, args) => {
			if (args[1] === "capture") return { stdout: JSON.stringify(origin) };
			dispatches++;
			return { stdout: JSON.stringify({ version: 1, outcome: "unavailable", detail: "Not opened." }) };
		},
	};
	await assert.rejects(
		openEditorStored(f.dir, created.document.id, "edit", new AbortController().signal, { runtime }),
		new RegExp(`/markdown copy ${created.document.id}`),
	);
	assert.equal(dispatches, 0);
	assert.deepEqual(await readdir(join(f.dir, "opens")), []);
});

test("Edit a Copy passes an exact pinned revision and never edits the stored source", async (t) => {
	const f = await fixture(t);
	const store = new MarkdownStore(f.dir);
	const first = await store.create({
		title: "Stored",
		source: "first source",
		contentOrigin: { kind: "tool", capturedAt: "2026-01-01T00:00:00Z" },
	});
	const identity = await store.initialise();
	await store.update(first.document.id, 1, {
		title: "Stored",
		source: "later source",
		contentOrigin: { kind: "tool", capturedAt: "2026-01-02T00:00:00Z" },
	});
	const runtime: RevealRuntime = {
		acceptanceMs: 5,
		run: async (_exe, args, options) => {
			if (args[1] === "capture") return { stdout: JSON.stringify(origin) };
			const payload = JSON.parse(options.input ?? "null");
			assert.equal(payload.argv[payload.argv.indexOf("--intent") + 1], "copy");
			const requestPath = payload.argv.at(-1);
			const request = JSON.parse(await readFile(requestPath, "utf8"));
			assert.equal(request.document, first.document.id);
			assert.equal(request.revision, 1);
			assert.equal(request.digest, first.revision.digest);
			assert.equal(request.storeId, identity.storeId);
			assert.deepEqual(request.launchOrigin, origin);
			await rm(requestPath);
			return {
				stdout: JSON.stringify({
					version: 1,
					outcome: "created",
					detail: "Created.",
					receipt: { opaque: "placement" },
				}),
			};
		},
	};
	const uses: string[] = [];
	const result = await openEditorStored(f.dir, first.document.id, "copy", new AbortController().signal, {
		runtime,
		used: ({ id }) => uses.push(id),
		storeId: identity.storeId,
		pin: { revision: 1, digest: first.revision.digest },
	});
	assert.match(result, /accepted the selected revision/u);
	assert.deepEqual(uses, [first.document.id]);
	assert.equal((await store.get(first.document.id, 1)).source, "first source");
	assert.equal((await store.get(first.document.id)).source, "later source");
	assert.equal((await store.list()).documents.length, 1);
	assert.deepEqual(await readdir(join(f.dir, "opens")), []);
});

test("an unconfirmed editor open does not report use of the selected revision", async (t) => {
	const f = await fixture(t);
	const stored = await new MarkdownStore(f.dir).create({
		title: "Saved",
		source: "Source",
		contentOrigin: { kind: "tool", capturedAt: "2026-01-01T00:00:00Z" },
	});
	const uses: string[] = [];
	const runtime: RevealRuntime = {
		run: async (_exe, args) => ({
			stdout:
				args[1] === "capture"
					? JSON.stringify(origin)
					: JSON.stringify({ version: 1, outcome: "uncertain", detail: "Unconfirmed." }),
		}),
	};
	const notice = await openEditorStored(f.dir, stored.document.id, "edit", new AbortController().signal, {
		runtime,
		used: ({ id }) => uses.push(id),
	});
	assert.match(notice, /unconfirmed/u);
	assert.deepEqual(uses, []);
});

for (const state of ["unavailable", "stale", "uncertain"] as const)
	test(`an editor pane ${state} result never retries or opens another target`, async (t) => {
		await fixture(t);
		let dispatches = 0;
		const runtime: RevealRuntime = {
			run: async (exe, args) => {
				assert.equal(exe, process.execPath);
				if (args[1] === "capture") return { stdout: JSON.stringify(origin) };
				dispatches++;
				return { stdout: JSON.stringify({ version: 1, outcome: state, detail: "No exact origin." }) };
			},
		};
		const notice = await openScratchpad(new AbortController().signal, { runtime });
		assert.equal(dispatches, 1);
		assert.equal(
			notice,
			state === "uncertain" ? "Editor pane creation is unconfirmed. Do not retry automatically." : "No exact origin.",
		);
	});

test("outside Rex every editor action refuses in one sentence before it writes or dispatches anything", async (t) => {
	const f = await fixture(t);
	const store = new MarkdownStore(f.dir);
	const published = await store.create({
		title: "Published",
		source: "Editable",
		contentOrigin: { kind: "tool", capturedAt: "2026-01-01T00:00:00Z" },
	});
	const path = join(f.root, "notes.md");
	await writeFile(path, "notes\n");
	let dispatches = 0;
	const runtime: RevealRuntime = {
		run: async (_exe, args) => {
			if (args[1] !== "capture") dispatches++;
			return { stdout: "null" };
		},
	};
	const refusal = "The Markdown reader opens only in a Rex pane, and this session has no Rex pane to open it beside.";
	const signal = new AbortController().signal;
	assert.equal(await openScratchpad(signal, { runtime }), refusal);
	assert.equal(await openEditorFile(path, signal, { runtime }), refusal);
	assert.equal(await openEditorStored(f.dir, published.document.id, "edit", signal, { runtime }), refusal);
	assert.equal(dispatches, 0);
	assert.deepEqual(await readdir(join(f.dir, "opens")), []);
});

test("old installed readers do not accept editor requests and cancelled actions never launch", async (t) => {
	const f = await fixture(t, { contract: 1, pane: PANE_MODE });
	assert.ok("showUnavailable" in editorCommand(f.app, f.dir, f.dir, "scratchpad"));
	let calls = 0;
	const controller = new AbortController();
	const runtime: RevealRuntime = {
		run: async () => {
			calls++;
			controller.abort();
			return { stdout: JSON.stringify(origin) };
		},
	};
	await assert.rejects(openScratchpad(controller.signal, { runtime }));
	assert.equal(calls, 1);
	assert.equal(await new MarkdownStore(f.dir).identity(), undefined);
});

test("the Library opens in a pane on Explorer > Library, or navigates the connected operator pane", async (t) => {
	const f = await fixture(t, { contract: 1, pane: PANE_MODE });
	const argv: string[][] = [];
	const runtime = (captured: unknown): RevealRuntime => ({
		run: async (_exe, args, options) => {
			if (args[1] === "capture") return { stdout: JSON.stringify(captured) };
			argv.push(JSON.parse(options.input ?? "null").argv);
			return { stdout: JSON.stringify({ version: 1, outcome: "created", detail: "Created.", receipt: {} }) };
		},
	});
	assert.equal(
		await openLibrary(new AbortController().signal, { runtime: runtime(origin), cwd: f.root }),
		"Rex created a Library pane. Readiness is not yet confirmed.",
	);
	assert.deepEqual(argv, [
		[
			join(f.app, "Contents", "MacOS", "MarkdownReader"),
			"--pane",
			"--store",
			f.dir,
			"--root",
			f.root,
			"--explorer",
			"library",
		],
	]);
	assert.equal(
		await openLibrary(new AbortController().signal, { runtime: runtime(null), cwd: f.root }),
		"The Markdown reader opens only in a Rex pane, and this session has no Rex pane to open it beside.",
	);
	assert.equal(argv.length, 1);
	await writeFile(join(f.app, "Contents", "Resources", "build.json"), JSON.stringify({ contract: 1, pane: 1 }));
	const refused = paneCommand(f.app, f.dir, f.root, { explorer: "library" });
	assert.ok("showUnavailable" in refused && /cannot show documents in a pane/u.test(refused.showUnavailable));
	await assert.rejects(
		openLibrary(new AbortController().signal, { runtime: runtime(origin), cwd: f.root }),
		/cannot show documents in a pane/u,
	);
});
