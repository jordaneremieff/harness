import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { list, parse, read, update, verifiedLink, write } from "./store.ts";

async function store(t: { after(fn: () => unknown): void }) {
	const dir = await mkdtemp(join(tmpdir(), "stash-store-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("writes a private capsule that reads back with its sections", async (t) => {
	const dir = await store(t);
	const now = new Date("2026-12-10T05:47:39Z");
	const capsule = {
		title: "Review plan",
		summary: "State.",
		decisions: ["Keep A.\nBecause B."],
		nextActions: ["Do C."],
	};
	const first = await write(dir, capsule, { project: "/work", sessionId: "s1" }, undefined, now);
	assert.equal(first.id, "20261210T054739Z-review-plan");
	assert.equal((await stat(first.path)).mode & 0o777, 0o600);
	const text = await readFile(first.path, "utf8");
	assert.match(text, /^---\nid: "20261210T054739Z-review-plan"\ntitle: "Review plan"\n/);
	assert.match(text, /## Decisions\n\n- Keep A\.\n {2}Because B\.\n/);
	assert.match(text, /## Next actions\n\n- Do C\.\n$/);
	const second = await write(dir, capsule, {}, undefined, now);
	assert.notEqual(second.id, first.id, "a second write never replaces the first");
	assert.equal((await read(dir, "20261210T054739Z-review-plan")).meta.project, "/work");
	await assert.rejects(read(dir, "20261210"), /matches 2 artifacts/);
});

test("lists newest first, finds literal text and filters by state", async (t) => {
	const dir = await store(t);
	await write(dir, { title: "Older", summary: "Mentions Zebra." }, {}, undefined, new Date("2026-01-01T00:00:00Z"));
	const newer = await write(
		dir,
		{ title: "Newer", summary: "Plain." },
		{},
		undefined,
		new Date("2026-02-01T00:00:00Z"),
	);
	assert.deepEqual(
		(await list(dir)).rows.map((row) => row.title),
		["Newer", "Older"],
	);
	const found = await list(dir, { query: "zebra" });
	assert.equal(found.rows[0].title, "Older");
	assert.match(found.rows[0].match ?? "", /Zebra/);
	await update(newer, { state: "closed", outcome: "Done." });
	assert.deepEqual(
		(await list(dir, { state: "open" })).rows.map((row) => row.title),
		["Older"],
	);
	const page = await list(dir, { limit: 1 });
	assert.equal(page.nextOffset, 1);
	assert.equal((await list(dir, { limit: 1, offset: 1 })).rows[0].title, "Older");
});

test("updates frontmatter only when the file is unchanged since the read", async (t) => {
	const dir = await store(t);
	const artifact = await write(dir, { title: "Edit", summary: "Body stays." }, {});
	const updated = await update(artifact, { state: "active", activatedAt: "now" });
	assert.equal(parse(updated.content).meta.state, "active");
	assert.equal(updated.body, artifact.body);
	await assert.rejects(update(artifact, { state: "closed" }), /changed while it was in use/);
});

test("verifies the operator-source link only with the store key and an unchanged tuple", async (t) => {
	const dir = await store(t);
	const link = { operatorSource: { sessionId: randomUUID(), snapshotId: randomUUID() } };
	const bound = await write(dir, { title: "Bound", summary: "S." }, {}, link);
	assert.deepEqual(await verifiedLink(dir, bound), link);
	const forged = bound.content.replace(link.operatorSource.snapshotId, randomUUID());
	await writeFile(bound.path, forged);
	assert.equal(await verifiedLink(dir, await read(dir, bound.id)), undefined);
	const plain = await write(dir, { title: "Plain", summary: "S." }, {});
	assert.equal(await verifiedLink(dir, plain), undefined);
});
