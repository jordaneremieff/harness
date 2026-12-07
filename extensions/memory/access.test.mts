import assert from "node:assert/strict";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { recallMemory } from "./access.ts";
import { addEpisode } from "./episodes.ts";
import { readAccounts, readMemory, searchMemory } from "./retrieval.ts";
import { capturedSource, digestOf } from "./source-fixture.mts";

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

const publication = `---\ntitle: Registry release\nstatus: active\nsuperseded_by: null\n---\n# Registry release\n\n## Summary\nPreflight reviewers can place every build in the external registry after unit checks pass.\n\n## Sources\nOnboarding digest GB-34, page 4.\n`;
const corrections = {
	subject: "distribution-control",
	kind: "saw",
	context: "Public destination only. Sandbox upload is a separate test action.",
	observation: "A designated signer must authorise public distribution.",
	source: "Distribution control DC-47, section 3.2.",
} as const;

function correctionOf(target: string) {
	return {
		...corrections,
		links: [
			{ kind: "narrows" as const, target, reason: "The claim omits the approval boundary for public distribution." },
		],
	};
}

function qualificationIds(result: Record<string, unknown>) {
	return (result.accountQualifications as { entries: { id: string }[] } | undefined)?.entries.map(({ id }) => id);
}

test("a correction follows the exact account, not a search hit, reused slug or different capture", async (t) => {
	const { root } = fixture(t);
	const slug = "registry-release";
	const note = join(root, `${slug}.md`);
	writeFileSync(note, publication);
	const captured = capturedSource(root, slug, "20261001T000000000Z-00000000-0000-0000-0000-000000000001", publication);
	const target = `${slug}@${captured.digest}`;
	const first = await addEpisode(root, correctionOf(target), "release-reader");
	assert.equal(readFileSync(note, "utf8"), publication);
	assert.equal(readFileSync(captured.path, "utf8"), publication);

	const byScene = await recallMemory(root, {
		scene: "Preflight reviewers can place every build in the external registry.",
	});
	assert.equal(byScene.evidence[0].id, target);
	assert.equal(byScene.evidence[0].use, "qualified");
	assert.equal(byScene.related[0].id, first.id);
	assert.equal(byScene.related[0].contributor, "release-reader");
	const byCorrection = await recallMemory(root, { anchor: first.id });
	assert.equal(byCorrection.related[0].id, target);
	const bySubject = await recallMemory(root, { anchor: corrections.subject });
	assert.equal(bySubject.evidence[0].id, first.id);
	assert.equal(bySubject.related[0].id, target);
	const search = await searchMemory(root, { query: "external registry" });
	assert.ok(JSON.stringify(search).includes(captured.digest));
	assert.ok(!JSON.stringify(search).includes(first.id));
	assert.deepEqual(qualificationIds(await readMemory(root, { slug })), [first.id]);

	const changed = publication.replace("every build", "the sandbox build");
	writeFileSync(note, changed);
	const changedTarget = `${slug}@${digestOf(changed)}`;
	await assert.rejects(addEpisode(root, correctionOf(target), "release-reader"), /bytes changed/);
	const second = await addEpisode(root, correctionOf(changedTarget), "release-reader");
	assert.deepEqual(qualificationIds(await readMemory(root, { slug })), [second.id]);
	assert.deepEqual(qualificationIds(await readMemory(root, { slug, revision: captured.revision })), [first.id]);
	assert.equal((await recallMemory(root, { anchor: first.id })).anchor?.kind, "not-found");
	assert.ok(!(await recallMemory(root, { anchor: slug })).related.some(({ id }) => id === first.id));

	writeFileSync(join(root, "registry-copy.md"), publication);
	assert.equal(qualificationIds(await readMemory(root, { slug: "registry-copy" })), undefined);
	unlinkSync(note);
	await assert.rejects(addEpisode(root, correctionOf(target), "release-reader"), /exact slug/);
	writeFileSync(note, publication.replace("status: active", "status: retired"));
	const retired = await readMemory(root, { slug });
	await assert.rejects(
		addEpisode(root, correctionOf(String(retired.accountId)), "release-reader"),
		/must be an active/,
	);
	assert.equal(qualificationIds(retired), undefined);
	writeFileSync(note, publication);
	assert.deepEqual(qualificationIds(await readMemory(root, { slug })), [first.id]);
});

test("a qualification has its own attribution, and only the same account stream supplies prior targets", async (t) => {
	const { root } = fixture(t);
	const slug = "registry-release";
	const target = `${slug}@${digestOf(publication)}`;
	writeFileSync(join(root, `${slug}.md`), publication);
	writeFileSync(join(root, "other.md"), publication);
	const input = correctionOf(target);
	const initial = await addEpisode(root, input, "reader-a");
	const next = {
		...input,
		context: "Stable channel only, not preview.",
		links: [
			...input.links,
			{ kind: "replaces" as const, target: initial.id, reason: "The duties table excludes preview." },
		],
	};
	await assert.rejects(
		addEpisode(
			root,
			{ ...next, links: [...correctionOf(`other@${digestOf(publication)}`).links, next.links[1]] },
			"reader-b",
		),
		/prior witnessed episode or a qualification/,
	);
	await assert.rejects(
		addEpisode(root, { ...next, links: [next.links[1]] }, "reader-b"),
		/requires its exact earlier account ID/,
	);
	await assert.rejects(
		addEpisode(root, { ...input, links: [{ ...input.links[0], kind: "replaces" }] }, "reader-b"),
		/Use one narrows or contradicts/,
	);
	await assert.rejects(
		addEpisode(root, { ...next, links: [next.links[0], { ...next.links[1], kind: "withdraws" }] }, "reader-b"),
		/original contributor/,
	);
	const replacement = await addEpisode(root, next, "reader-b");
	const { evidence, related } = await recallMemory(root, { anchor: initial.id });
	assert.equal(evidence[0].use, "historical-for-linked-scope");
	assert.equal(evidence[0].contributor, "reader-a");
	assert.equal(related.find(({ id }) => id === replacement.id)?.contributor, "reader-b");
	const exact = await readMemory(root, { slug });
	assert.deepEqual(qualificationIds(exact), [replacement.id, initial.id]);
	const entries = (exact.accountQualifications as { entries: unknown[] }).entries;
	assert.deepEqual(entries, [replacement, { ...initial, use: "historical-for-linked-scope" }]);
});

test("an exact read returns the whole condition, source and link reason, not their scene excerpts", async (t) => {
	const { root } = fixture(t);
	const slug = "registry-release";
	writeFileSync(join(root, `${slug}.md`), publication);
	const target = `${slug}@${digestOf(publication)}`;
	const input = correctionOf(target);
	const added = await addEpisode(
		root,
		{
			...input,
			context: `${"Work order. ".repeat(24)}Only the public copy.`,
			observation: `${"Signed build. ".repeat(32)}Not a preview.`,
			source: `${"Duties table. ".repeat(22)}Row 7, not row 8.`,
			links: [{ ...input.links[0], reason: `${"Release conditions. ".repeat(11)}Except previews.` }],
		},
		"reader-a",
	);
	const panel = (await readMemory(root, { slug })).accountQualifications as {
		complete: boolean;
		entries: unknown[];
		file: string;
	};
	assert.equal(panel.complete, true);
	assert.deepEqual(panel.entries, [added]);
	assert.ok(readFileSync(join(root, panel.file), "utf8").includes(added.id));

	const large = await addEpisode(
		root,
		{ ...input, context: "量".repeat(900), observation: "量".repeat(2400) },
		"reader-b",
	);
	const bounded = (await readMemory(root, { slug })).accountQualifications as {
		complete: boolean;
		entries: unknown[];
		file: string;
		omitted: number;
	};
	assert.equal(bounded.complete, false);
	assert.ok(bounded.omitted > 0);
	assert.ok(!bounded.entries.some((row) => (row as { id: string }).id === large.id));
	assert.ok(readFileSync(join(root, bounded.file), "utf8").includes(large.observation));
});

test("qualification bounds are visible in recall and exact reads", async (t) => {
	const { root } = fixture(t);
	const slug = "registry-release";
	const target = `${slug}@${digestOf(publication)}`;
	writeFileSync(join(root, `${slug}.md`), publication);
	for (let i = 0; i < 11; i++) {
		await addEpisode(root, { ...correctionOf(target), source: `Control sheet ${i + 1}` }, "reader");
	}
	const recall = await recallMemory(root, { anchor: target });
	assert.equal(recall.coverage.complete, false);
	assert.equal(recall.evidence[0].omittedQualifications, 6);
	const read = await readMemory(root, { slug });
	assert.equal(read.content, publication);
	const panel = read.accountQualifications as { entries: unknown[]; complete: boolean; omitted: number };
	assert.equal(panel.complete, false);
	assert.equal(panel.omitted + panel.entries.length, 11);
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
