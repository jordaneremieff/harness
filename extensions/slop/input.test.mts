import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileInput } from "./input.ts";

function fixture(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "slop-input-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

test("an extensionless missing file is not found while directory errors stay distinct", (t) => {
	const root = fixture(t);
	assert.throws(() => fileInput(root, "missing"), { message: "missing: file does not exist" });
	assert.throws(() => fileInput(root, "missing.md"), { message: "missing.md: file does not exist" });
	mkdirSync(join(root, "folder"));
	assert.throws(() => fileInput(root, "folder"), { message: "folder: not a regular file" });
});

test("permission denial for an extensionless file does not become not found", (t) => {
	if (!process.getuid || process.getuid() === 0) {
		t.skip("Requires a non-root POSIX user.");
		return;
	}
	const root = fixture(t);
	const locked = join(root, "locked");
	mkdirSync(locked);
	writeFileSync(join(locked, "notes"), "Extensionless text.\n");
	chmodSync(locked, 0o600);
	try {
		assert.throws(() => fileInput(root, join("locked", "notes")), { code: "EACCES" });
	} finally {
		chmodSync(locked, 0o700);
	}
});

test("an existing extensionless regular file is still skipped as an unsupported kind", (t) => {
	const root = fixture(t);
	writeFileSync(join(root, "notes"), "Plain text.\n");
	assert.deepEqual(fileInput(root, "notes"), { lines: [], skipped: ["notes: unsupported file kind"] });
});
