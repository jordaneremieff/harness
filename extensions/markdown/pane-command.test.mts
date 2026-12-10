import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { paneCommand, paneRequestCommand } from "./pane-command.ts";

const reader = (app: string) => join(app, "Contents", "MacOS", "MarkdownReader");

test("a pane launch names its store, its Explorer root and one subject", async () => {
	const app = await mkdtemp(join(tmpdir(), "markdown-pane-pin-"));
	try {
		const resources = join(app, "Contents", "Resources");
		await mkdir(resources, { recursive: true });
		const manifest = join(resources, "build.json");
		const build = { contract: 1, pane: 2 };
		const id = "md-0123456789abcdef0123";
		const base = [reader(app), "--pane", "--store", "/store", "--root", "/code"];
		const pin = { revision: 2, digest: `sha256:${"b".repeat(64)}` };
		await writeFile(manifest, JSON.stringify(build));
		assert.deepEqual(paneCommand(app, "/store", "/code"), { show: base });
		assert.deepEqual(paneCommand(app, "/store", "/code", { explorer: "library" }), {
			show: [...base, "--explorer", "library"],
		});
		assert.deepEqual(paneCommand(app, "/store", "/code", { explorer: "files" }), {
			show: [...base, "--explorer", "files"],
		});
		assert.deepEqual(paneCommand(app, "/store", "/code", { document: id }), { show: [...base, id] });
		const file = join(app, "notes.md");
		assert.deepEqual(paneCommand(app, "/store", "/code", { file }), {
			show: [...base, "--file", file],
		});
		const relative = paneCommand(app, "/store", "/code", { file: "notes.md" });
		assert.ok("showUnavailable" in relative && !("show" in relative));
		assert.match(relative.showUnavailable, /absolute/u);
		const refused = paneCommand(app, "/store", "/code", { document: id, pin });
		assert.ok("showUnavailable" in refused && !("show" in refused));
		assert.match(refused.showUnavailable, /exact revision/u);
		await writeFile(manifest, JSON.stringify({ ...build, paneRevision: 1 }));
		assert.deepEqual(paneCommand(app, "/store", "/code", { document: id, pin }), {
			show: [...base, id, "--revision", "2", "--digest", pin.digest],
		});
		await writeFile(manifest, JSON.stringify({ contract: 1, pane: 1, paneRevision: 1 }));
		for (const subject of [{ document: id }, { file }, { explorer: "library" as const }])
			assert.ok("showUnavailable" in paneCommand(app, "/store", "/code", subject), "pane mode 2 is required");
	} finally {
		await rm(app, { recursive: true, force: true });
	}
});

test("pinned pane commands require the explicit native request capability", async () => {
	const root = await mkdtemp(join(tmpdir(), "markdown-pane-command-"));
	try {
		const resources = join(root, "Contents", "Resources");
		await mkdir(resources, { recursive: true });
		for (const build of [
			{ contract: 1, pane: 2, paneOpen: 1 },
			{ contract: 1, pane: 2, paneOpenRequest: 2 },
			{ contract: 1, pane: 1, paneOpenRequest: 1 },
		]) {
			await writeFile(join(resources, "build.json"), JSON.stringify(build));
			assert.ok("showUnavailable" in paneRequestCommand(root, "/code", "/store/opens/request.json"));
		}
		await writeFile(join(resources, "build.json"), JSON.stringify({ contract: 1, pane: 2, paneOpenRequest: 1 }));
		assert.deepEqual(paneRequestCommand(root, "/code", "/store/opens/request.json"), {
			show: [reader(root), "--pane", "--root", "/code", "/store/opens/request.json"],
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
