import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { access } from "./access.ts";
import { defaultCorpusRoot, loadCatalog } from "./catalog.ts";
import { draftAssessment, extractOperativeExcerpts, readingAccounting } from "./draft.ts";
import {
	appendUsageEvent,
	formatUsageReport,
	type OverviewRow,
	parseUsageCommand,
	readUsageReport,
	type RevisionRow,
	USAGE_FILE,
	utcDay,
} from "./usage.ts";

test("appendUsageEvent and readUsageReport aggregate overview and revisions while ignoring legacy files", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pillars-usage-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, "day-00.json"), '{"legacy":true}');
	await writeFile(join(dir, "store.lock"), "");

	const now = Date.UTC(2026, 11, 10, 12, 0, 0);
	const today = utcDay(now);
	const oldDay = "2026-10-01";
	await appendUsageEvent(dir, {
		day: today,
		resource: "heuristic-verification-reach",
		resourceClass: "entry",
		stage: "tool_request",
		outcome: "requested",
		model: "anthropic/claude-opus-5-5",
		reasoning: "high",
		digest: "a".repeat(64),
	});
	await appendUsageEvent(dir, {
		day: today,
		resource: "heuristic-verification-reach",
		resourceClass: "entry",
		stage: "tool_result",
		outcome: "complete",
		model: "anthropic/claude-opus-5-5",
		reasoning: "high",
		digest: "a".repeat(64),
	});
	await appendUsageEvent(dir, {
		day: oldDay,
		resource: "inventory",
		resourceClass: "inventory",
		stage: "tool_request",
		outcome: "requested",
	});
	await writeFile(join(dir, USAGE_FILE), `${await readFile(join(dir, USAGE_FILE), "utf8")}not-json\n`);

	const overview = await readUsageReport(dir, { view: "overview", windowDays: 7 }, { now });
	assert.equal(overview.kind, "ok");
	assert.equal(overview.totalEvents, 2);
	assert.equal(overview.malformedLines, 1);
	const rows = overview.rows as OverviewRow[];
	assert.equal(rows.length, 1);
	assert.equal(rows[0].resource, "heuristic-verification-reach");
	assert.equal(rows[0].requests, 1);
	assert.equal(rows[0].results, 1);
	assert.equal(rows[0].complete, 1);
	assert.match(formatUsageReport(overview), /heuristic-verification-reach/);

	const revisions = await readUsageReport(dir, { view: "revisions", windowDays: 7 }, { now });
	assert.equal(revisions.kind, "ok");
	assert.equal((revisions.rows as RevisionRow[]).length, 2);
	assert.match(formatUsageReport(revisions), /anthropic\/claude-opus-5-5/);

	assert.equal(await readFile(join(dir, "day-00.json"), "utf8"), '{"legacy":true}');
	assert.deepEqual(parseUsageCommand("usage --days 7"), { view: "overview", windowDays: 7 });
	assert.deepEqual(parseUsageCommand("revisions"), { view: "revisions", windowDays: 30 });
	assert.equal(parseUsageCommand("export /tmp/x.json"), undefined);
});

test("catalog exposes both governance and governance-maintenance resources", async () => {
	const catalog = await loadCatalog(undefined, { agentDir: tmpdir(), env: { PI_PILLARS_CORPUS: defaultCorpusRoot() } });
	const gov = await access(catalog, { resource: "governance" });
	assert.equal(gov.schema, "pillars-source");
	if (gov.schema === "pillars-source") {
		assert.ok(gov.bodyBytes < 4500, `operational GOVERNANCE.md stays compact (${gov.bodyBytes} bytes)`);
		assert.doesNotMatch(gov.text, /armory/i);
	}
	const maint = await access(catalog, { resource: "governance-maintenance" });
	assert.equal(maint.schema, "pillars-source");
	if (maint.schema === "pillars-source") {
		assert.match(maint.text, /## Supplying doctrine to subagents/);
		assert.match(maint.text, /## Mutation Rules/);
		assert.doesNotMatch(maint.text, /armory/i);
	}
});

test("extractOperativeExcerpts embeds top 3 matched entries inline in draftAssessment and logs usage on details.reading", async () => {
	const catalog = await loadCatalog(undefined, { agentDir: tmpdir(), env: { PI_PILLARS_CORPUS: defaultCorpusRoot() } });
	const leads = [
		"heuristic-verification-reach: verify claim reach.",
		"pattern-divide-and-rejoin: keep coupled edits together.",
		"principle-empirical-scope: separate past counts from target structure.",
		"heuristic-framed-menu: fourth lead should be capped at 3.",
	].join("\n");
	const excerpts = await extractOperativeExcerpts({ status: "read", leads }, catalog);
	assert.equal(excerpts.length, 3);
	assert.deepEqual(
		excerpts.map((item) => item.resourceId),
		["heuristic-verification-reach", "pattern-divide-and-rejoin", "principle-empirical-scope"],
	);
	assert.ok(excerpts.every((item) => /^[a-f0-9]{64}$/.test(item.digest)));
	const assessment = draftAssessment("Propose shipping now.", { status: "read", leads }, "model", excerpts);
	assert.match(assessment, /Operative excerpts from matched Pillars/);
	assert.match(assessment, /### heuristic-verification-reach/);
	assert.doesNotMatch(assessment, /### heuristic-framed-menu/);

	const usage = {
		input: 100,
		output: 25,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 125,
		cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
	};
	const accounted = readingAccounting(
		{ schema: "pillars-source" },
		{
			reading: { status: "read", leads: "none" },
			attempt: { dispatch: "responded", outcome: "stop", provider: "test", model: "m-1" },
			usage,
		},
	);
	assert.ok("usage" in accounted);
	assert.deepEqual(accounted.usage, usage);
	assert.ok("reading" in accounted.details);
	assert.deepEqual(accounted.details.reading.usage, usage);
});
