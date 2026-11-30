import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scratchPath, swap } from "./native/build.mts";

test("a replaced bundle stays installed if disposal of the previous bundle fails", {
	skip: process.getuid?.() === 0,
}, (t) => {
	const root = mkdtempSync(join(tmpdir(), "app-pane-swap-"));
	const app = join(root, "Installed");
	const staged = join(root, "Staged");
	const previous = `${staged}.previous`;
	t.after(() => {
		for (const path of [join(app, "old"), join(previous, "old")]) if (existsSync(path)) chmodSync(path, 0o700);
		rmSync(root, { recursive: true, force: true });
	});
	mkdirSync(app);
	mkdirSync(staged);
	mkdirSync(join(app, "old"));
	writeFileSync(join(app, "old", "marker"), "old");
	writeFileSync(join(staged, "new"), "new");
	chmodSync(join(app, "old"), 0o500);
	swap(staged, app);
	assert.equal(readFileSync(join(app, "new"), "utf8"), "new");
	assert.equal(readFileSync(join(previous, "old", "marker"), "utf8"), "old");
});

test("the Swift scratch name uses the full bundle basename even at the filesystem root", () => {
	assert.equal(scratchPath("/AppPane.app"), "/.AppPane.app-swift");
	assert.equal(scratchPath("/apps/AppPane.app"), "/apps/.AppPane.app-swift");
});
