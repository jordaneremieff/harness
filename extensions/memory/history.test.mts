import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { historyMemory, readMemory, searchMemory } from "./retrieval.ts";
import { capturedSource, digestOf } from "./source-fixture.mts";

const CURRENT = "---\ntitle: Subject\nstatus: active\nsuperseded_by: null\n---\n# Subject\n\nChanged summary.\n";
const ORIGINAL = `\uFEFF${CURRENT.replace("Changed summary.", "Original summary.").replaceAll("\n", "\r\n")}`;
const ARCHIVE_ID = "20260928T000000000Z-00000000-0000-0000-0000-000000000001";

function corpus(t: { after(fn: () => void): void }): string {
	const root = mkdtempSync(join(tmpdir(), "memory-history-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "README.md"), "# Corpus contract\n");
	return root;
}

function revisions(
	page: Record<string, unknown>,
): Array<{ revision: string; capturedAt: string; digest: string; bytes: number }> {
	assert.ok(Array.isArray(page.revisions));
	return page.revisions as Array<{ revision: string; capturedAt: string; digest: string; bytes: number }>;
}

test("history continues after empty metadata pages without source reads or writes", async (t) => {
	const root = corpus(t);
	const available = capturedSource(root, "subject", ARCHIVE_ID, ORIGINAL);
	const unavailable = `20260929T000000000Z-00000000-0000-0000-0000-000000000001-${available.digest}`;
	mkdirSync(join(available.directory, `${unavailable}.md`));
	const names = readdirSync(available.directory).sort();
	t.mock.method(fs, "readSync", () => {
		throw new Error("History must not open historical bodies");
	});
	t.mock.method(fs, "writeFileSync", () => {
		throw new Error("History must not write state");
	});
	syncBuiltinESMExports();
	try {
		const first = await historyMemory(root, { slug: "subject", limit: 1 });
		assert.deepEqual(first.revisions, []);
		assert.equal((first.coverage as Record<string, unknown>).unavailable, 1);
		assert.equal((first.coverage as Record<string, unknown>).bodiesRead, false);
		const last = await historyMemory(root, { slug: "subject", cursor: first.nextCursor as string });
		assert.deepEqual(revisions(last), [
			{
				revision: available.revision,
				capturedAt: "2026-09-28T00:00:00.000Z",
				digest: available.digest,
				bytes: Buffer.byteLength(ORIGINAL),
			},
		]);
		assert.equal(last.nextCursor, null);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	assert.deepEqual(readdirSync(available.directory).sort(), names);
	assert.equal(readFileSync(available.path, "utf8"), ORIGINAL);
});

test("historical pages retain captured lifecycle and source provenance, not the current note's status", async (t) => {
	const root = corpus(t);
	const retirement = { date: "2026-09-01", reason: "Withdrawal", sources: "Synthetic instruction." };
	const prior = `---\nstatus: retired\nsuperseded_by: null\nverified: true\nverified_date: 2025-01-01\nreview_policy: on-change\nretirement: ${JSON.stringify(retirement)}\n---\n# Subject\n${"Historical source.\n".repeat(1500)}`;
	const { revision, digest } = capturedSource(root, "subject", ARCHIVE_ID, prior);
	writeFileSync(join(root, "subject.md"), CURRENT);
	let offset = 0;
	let reconstructed = "";
	let pages = 0;
	for (let guard = 0; guard < 10; guard++) {
		const page = await readMemory(root, { slug: "subject", revision, digest, offset });
		assert.equal(page.source, "history");
		assert.equal(page.revision, revision);
		assert.equal(page.digest, digest);
		assert.equal(page.capturedAt, "2026-09-28T00:00:00.000Z");
		assert.deepEqual(page.lifecycle, { status: "retired", supersededBy: null });
		assert.deepEqual((page.freshness as Record<string, unknown>).retirement, retirement);
		assert.equal((page.freshness as Record<string, unknown>).verifiedDate, "2025-01-01");
		reconstructed += page.content as string;
		pages++;
		if (!page.hasMore) {
			assert.equal(page.nextOffset, null);
			break;
		}
		assert.ok((page.nextOffset as number) > offset);
		offset = page.nextOffset as number;
	}
	assert.ok(pages > 1);
	assert.equal(reconstructed, prior);
	const current = await readMemory(root, { slug: "subject" });
	assert.deepEqual(current.lifecycle, { status: "active", supersededBy: null });
	assert.equal(current.source, "note");
	assert.equal(current.content, CURRENT);
});

test("history does not create archives or include captured sources in current search", async (t) => {
	const root = corpus(t);
	writeFileSync(join(root, "subject.md"), CURRENT);
	assert.deepEqual(revisions(await historyMemory(root, { slug: "subject" })), []);
	assert.equal(existsSync(join(root, ".memory-history")), false);
	const { revision, digest } = capturedSource(root, "subject", ARCHIVE_ID, ORIGINAL);
	const page = await readMemory(root, { slug: "subject", revision, digest });
	assert.equal(page.source, "history");
	assert.equal(page.revision, revision);
	assert.equal(page.content, ORIGINAL);
	assert.equal(page.digest, digest);
	assert.equal(page.sourceBytes, Buffer.byteLength(ORIGINAL));
	assert.equal(revisions(await historyMemory(root, { slug: "subject" }))[0].revision, revision);
	assert.equal((await searchMemory(root, { query: '"Original summary"' })).totalMatches, 0);
	assert.equal((await searchMemory(root, { query: '"Changed summary"' })).totalMatches, 1);
	assert.equal((await searchMemory(root)).totalNotes, 1);
});

test("history lists distinct same-millisecond captures by revision identity, not source dates or mtime", async (t) => {
	const root = corpus(t);
	const source = CURRENT.replace("status: active", "status: active\nupdated: 2026-06-01");
	const latest = [1, 2, 3].map((id) =>
		capturedSource(root, "subject", `20260101T120000000Z-00000000-0000-0000-0000-00000000000${id}`, source),
	);
	const earliest = capturedSource(root, "subject", "20200101T000000000Z-00000000-0000-0000-0000-000000000001", source);
	writeFileSync(join(earliest.directory, "bad.md"), "Not a captured revision");
	const listed: ReturnType<typeof revisions> = [];
	let cursor: string | undefined;
	for (let guard = 0; guard < 6; guard++) {
		const page = await historyMemory(root, { slug: "subject", cursor, limit: 1 });
		listed.push(...revisions(page));
		if (!page.nextCursor) break;
		cursor = page.nextCursor as string;
	}
	assert.deepEqual(
		listed.map((item) => item.revision),
		[...latest.toReversed().map((item) => item.revision), earliest.revision],
	);
	assert.deepEqual(
		listed.map((item) => item.capturedAt),
		["2026-01-01T12:00:00.000Z", "2026-01-01T12:00:00.000Z", "2026-01-01T12:00:00.000Z", "2020-01-01T00:00:00.000Z"],
	);
	const first = await historyMemory(root, { slug: "subject", limit: 1 });
	capturedSource(root, "subject", "20260102T120000000Z-00000000-0000-0000-0000-000000000001", source);
	await assert.rejects(
		historyMemory(root, { slug: "subject", cursor: first.nextCursor as string }),
		/inventory changed/,
	);
	await assert.rejects(readMemory(root, { slug: "README", revision: earliest.revision }), /lowercase subject/);
	await assert.rejects(readMemory(root, { slug: "subject", revision: "bad" }), /revision ID/);
	writeFileSync(earliest.path, "Corrupt capture");
	await assert.rejects(readMemory(root, { slug: "subject", revision: earliest.revision }), /digest mismatch/);
});

test("historical digest and availability refusals recover through the exact revision, never current search", async (t) => {
	const root = corpus(t);
	writeFileSync(join(root, "subject.md"), CURRENT);
	const capture = capturedSource(root, "subject", ARCHIVE_ID, ORIGINAL);
	await assert.rejects(
		readMemory(root, { slug: "subject", revision: capture.revision, digest: digestOf(CURRENT) }),
		(error: Error) => {
			assert.match(error.message, /memory_history.*same revision.*listed digest/);
			assert.doesNotMatch(error.message, /memory_search/);
			return true;
		},
	);
	const listed = revisions(await historyMemory(root, { slug: "subject" }))[0];
	const prior = await readMemory(root, { slug: "subject", revision: listed.revision, digest: listed.digest });
	assert.equal(prior.content, ORIGINAL);
	rmSync(capture.path);
	await assert.rejects(readMemory(root, { slug: "subject", revision: capture.revision }), (error: Error) => {
		assert.match(error.message, /Historical revision unavailable.*memory_history.*do not substitute the current note/);
		assert.doesNotMatch(error.message, /memory_search/);
		return true;
	});
	assert.equal((await readMemory(root, { slug: "subject" })).content, CURRENT);
});
