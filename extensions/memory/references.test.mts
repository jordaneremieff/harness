import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readMemory } from "./retrieval.ts";
import { capturedSource } from "./source-fixture.mts";

function corpus(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "memory-references-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "README.md"), "See `past-rule`.\n");
	return root;
}

function fixture(
	root: string,
	slug: string,
	body = "",
	status = "active",
	supersededBy: string | null = null,
	supersedes: string[] = ["header-only"],
) {
	const source = `---\ntitle: ${slug}\nstatus: ${status}\nsuperseded_by: ${supersededBy ?? "null"}\nsupersedes: ${JSON.stringify(supersedes)}\n---\n# ${slug}\n\n${body}\n`;
	writeFileSync(join(root, `${slug}.md`), source);
	return source;
}

test("a first current page reports exact stale body references even beyond the page", async (t) => {
	const root = corpus(t);
	const body = `${"Padding. ".repeat(1600)}\nSee [old](./past-rule.md), \`withdrawn-rule\`, PAST-CASE, prefix-short-rule and symlink-rule. See oversized-rule and origin-rule.`;
	const prior = fixture(root, "origin-rule", body, "active", null, []);
	const { revision } = capturedSource(
		root,
		"origin-rule",
		"20260928T000000000Z-00000000-0000-0000-0000-000000000001",
		prior,
	);
	fixture(root, "origin-rule", body, "retired", null, []);
	fixture(root, "past-rule", "", "superseded", "new-rule");
	fixture(root, "new-rule");
	for (const slug of ["withdrawn-rule", "past-case", "short-rule", "header-only"]) fixture(root, slug, "", "retired");
	fixture(root, "header-check");
	writeFileSync(
		join(root, "oversized-rule.md"),
		`---\nstatus: retired\nsuperseded_by: null\n---\n${"x".repeat(65536)}`,
	);
	mkdirSync(join(root, "subdir"));
	fixture(join(root, "subdir"), "symlink-rule", "", "retired");
	symlinkSync(join(root, "subdir", "symlink-rule.md"), join(root, "symlink-rule.md"));

	const first = await readMemory(root, { slug: "origin-rule" });
	assert.doesNotMatch(first.content as string, /past-rule/);
	assert.deepEqual(first.staleReferences, [
		{ slug: "past-rule", status: "superseded", supersededBy: "new-rule" },
		{ slug: "withdrawn-rule", status: "retired", supersededBy: null },
	]);
	assert.match(first.staleReferenceGuidance as string, /read its replacement/);
	assert.equal((first.staleReferenceCoverage as { complete: boolean }).complete, false);
	const continuation = await readMemory(root, {
		slug: "origin-rule",
		digest: first.digest as string,
		offset: first.nextOffset as number,
	});
	assert.match(continuation.content as string, /past-rule/);
	const historical = await readMemory(root, { slug: "origin-rule", revision });
	assert.equal(historical.source, "history");
	for (const page of [
		continuation,
		historical,
		await readMemory(root, { slug: "README" }),
		await readMemory(root, { slug: "header-check" }),
	]) {
		for (const field of ["staleReferences", "staleReferenceGuidance", "staleReferenceCoverage"])
			assert.equal(Object.hasOwn(page, field), false);
	}
});

test("a current read omits its declared predecessors and verified ancestors but keeps unrelated stale references", async (t) => {
	const root = corpus(t);
	fixture(root, "current", "Compare earliest, withdrawn, one-way and different.", "active", null, [
		"middle",
		"withdrawn",
	]);
	fixture(root, "earliest", "", "superseded", "middle");
	fixture(root, "middle", "", "superseded", "current", ["earliest"]);
	fixture(root, "withdrawn", "", "retired");
	fixture(root, "one-way", "", "superseded", "middle");
	fixture(root, "different", "", "superseded", "other");
	fixture(root, "other", "", "active", null, ["different"]);
	const page = await readMemory(root, { slug: "current" });
	assert.deepEqual(page.staleReferences, [
		{ slug: "different", status: "superseded", supersededBy: "other" },
		{ slug: "one-way", status: "superseded", supersededBy: "middle" },
	]);
	assert.equal(page.staleReferenceCoverage, undefined);
});

test("reference lists are bounded separately from the observed count", async (t) => {
	const root = corpus(t);
	const slugs = Array.from({ length: 27 }, (_, index) => `past-${index}`);
	fixture(root, "origin-rule", slugs.join(" "), "active", null, []);
	for (const slug of slugs) fixture(root, slug, "", "retired");
	const first = await readMemory(root, { slug: "origin-rule" });
	assert.equal((first.staleReferences as unknown[]).length, 25);
	const coverage = first.staleReferenceCoverage as { complete: boolean; count: number; notesChecked: number };
	assert.equal(coverage.complete, true);
	assert.equal(coverage.count, 27);
	assert.equal(coverage.notesChecked, 27);
});
