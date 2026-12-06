import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { anchorMismatch } from "./anchor.ts";
import { editMemory, MemoryWriteError, sourceDigest, writeMemory } from "./store.ts";

const HEADER = '---\ntitle: "Editor choice"\nstatus: "active"\n---\n';
test("credential-bearing inputs keep locations but suppress all mismatch excerpts before clipping", () => {
	const marker = `sk-${"example".repeat(14)}`;
	const common = "A distinct passage shared by both inputs";
	for (const [body, oldText] of [
		[`${common}\n${marker}`, `${common} ${marker}`],
		[`${common}: ${marker}`, `${common}: changed`],
		[`${marker}${common}`, `${common} changed ${marker}${common}`],
		[`${common} fine`, `${common} ${marker}`],
		[`fine ${common}`, `${marker} ${common}`],
	]) {
		const message = anchorMismatch(HEADER + body, HEADER.length, oldText, 0);
		assert.match(message, /line \d+/u);
		assert.match(message, /excerpts withheld/u);
		assert.doesNotMatch(message, /example|sk-|"/u);
	}
});

test("memory_edit refuses a mismatched anchor with the exact text, and the retry with that text succeeds", (t) => {
	const root = mkdtempSync(join(tmpdir(), "memory-anchor-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeMemory(root, {
		slug: "editor-choice",
		title: "Editor choice",
		tags: ["editor"],
		summary: "Use editor A.",
		details: "Keep the local files.\nThey stay on this machine.",
		sources: "Operator statement.",
		verified: true,
		reviewPolicy: "on-change",
	});
	const path = join(root, "editor-choice.md");
	const source = readFileSync(path, "utf8");
	const input = { slug: "editor-choice", expectedDigest: sourceDigest(source), verified: false };
	let refusal: MemoryWriteError | undefined;
	try {
		editMemory(root, { ...input, edits: [{ oldText: "Keep the local files. They stay", newText: "Move them." }] });
	} catch (error) {
		assert.ok(error instanceof MemoryWriteError);
		refusal = error;
	}
	assert.ok(refusal, "the mismatched anchor refuses");
	assert.deepEqual(refusal.receipt.written, []);
	const quoted = /copy it exactly: ("(?:[^"\\]|\\.)*")$/u.exec(refusal.receipt.error ?? "");
	assert.ok(quoted, refusal.receipt.error);
	const exact = JSON.parse(quoted[1]) as string;
	assert.equal(exact, "Keep the local files.\nThey stay");
	const result = editMemory(root, { ...input, edits: [{ oldText: exact, newText: "Move them." }] });
	assert.equal(result.ok, true);
	assert.match(readFileSync(path, "utf8"), /Move them\. on this machine\./u);
});
