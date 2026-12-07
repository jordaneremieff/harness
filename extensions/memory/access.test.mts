import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { recallMemory } from "./access.ts";
import { addEpisode } from "./episodes.ts";
import { readAccounts } from "./retrieval.ts";
import { digestOf } from "./source-fixture.mts";

function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "memory-recall-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const root = join(dir, "notes");
	mkdirSync(root);
	writeFileSync(join(root, "README.md"), "# Records\n");
	return { root, dir };
}

const report = `---\ntitle: Finish report\nstatus: active\nsuperseded_by: null\nverified: true\nverified_date: 2025-03-10\n---\n# Finish report\n\n## Summary\nThe Sable-31 finish absorbed at 430 nm.\n\n## Sources\nOriginal swatch report SF-26, page 8.\n`;

test("a digest-bound earlier account and a separately witnessed source can furnish one path", async (t) => {
	const { root } = fixture(t);
	const note = join(root, "finish-report.md");
	writeFileSync(note, report);
	const other = await addEpisode(
		root,
		{
			subject: "optical-gauge",
			kind: "saw",
			context: "The original lamp on the gauge, not its replacement.",
			observation: "The original lamp emitted at 430 nm.",
			source: "Gauge drawing QP-12, drawing note 4.",
		},
		"reader-a",
	);
	const result = await recallMemory(root, { scene: "Inspect a sample of the Sable-31 finish." });
	const account = result.evidence.find(({ kind }) => kind === "account");
	assert.equal(account?.id, `finish-report@${digestOf(report)}`);
	assert.match(account.source, /Cited by the account: Original swatch report SF-26/);
	assert.equal(account.contributor, undefined);
	assert.equal(account.recorded, undefined);
	assert.equal(account.use, "earlier-account");
	const path = result.evidence.find(({ id }) => other.id === id)?.path;
	assert.ok(path?.some((step) => step.kind === "association" && step.from === account.id));
	assert.equal(readFileSync(note, "utf8"), report);

	const revised = report.replace("430 nm", "510 nm");
	writeFileSync(note, revised);
	const next = await recallMemory(root, { anchor: "finish-report" });
	assert.equal(next.evidence[0].digest, digestOf(revised));
	assert.ok(!next.evidence.some(({ id }) => id === other.id));
});

test("unavailable or unclassified files leave a coverage gap without becoming recollection sources", async (t) => {
	const { root, dir } = fixture(t);
	writeFileSync(join(root, "good.md"), report);
	writeFileSync(join(root, "earlier.md"), report.replace("status: active", "status: retired"));
	writeFileSync(join(root, "unclassified.md"), report.replace("status: active", "status: uncertain"));
	const external = join(dir, "outside.md");
	writeFileSync(external, report);
	symlinkSync(external, join(root, "linked.md"));
	linkSync(external, join(root, "alias.md"));
	writeFileSync(join(root, "occupied.entries.md"), report);
	const accounts = await readAccounts(root);
	assert.equal(accounts.complete, false);
	assert.deepEqual(
		accounts.items.map(({ subject }) => subject),
		["good"],
	);
	const recalled = await recallMemory(root, { anchor: "good" });
	assert.equal(recalled.coverage.callerComplete, false);
	assert.equal(recalled.coverage.episodesExamined, 0);
	assert.equal(recalled.evidence[0].subject, "good");
});
