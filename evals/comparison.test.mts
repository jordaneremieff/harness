import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { compareEvidence } from "./comparison.mts";
import { sealDigest } from "./digest.mts";
import type { Expectation } from "./expectation.mts";
import { type ExportInput, type Group, writeExport } from "./export.mts";
import { collectField } from "./field.mts";

const period = "2005-04";
const stamp = "2005-04-01T00:00:00.000Z";
const cue = { kind: "user", text: "Use the marker." } as const;
const spec: Expectation = {
	id: "mark-report",
	extensions: [],
	feature: [],
	topic: "Test marker",
	tools: [],
	examples: [[], []],
	scenario: cue,
	control: cue,
	distractor: cue,
	cutRule: "Compare marker calls with and without the rule.",
	field: ({ calls }) => calls.some((call) => call.name === "mark"),
	check: ({ calls }) => calls.some((call) => call.name === "mark" && call.args.flag === true),
};
const provider = "fixture-provider";
const model = "fixture-model";
const commit = "a".repeat(40);
const source = "b".repeat(64);
const expectation = spec.id;
const participant = "fixture/opaque-test:off";
const group: Group = {
	expectation,
	participant,
	uptake: { required: { worlds: 20, used: 10, missing: 0 }, control: { worlds: 20, used: 0, missing: 0 } },
	cost: null,
	tokens: null,
	attempted: 40,
	scheduled: 40,
	observedOutcomes: 0,
	passes: 0,
	costPerSuccess: null,
	cacheRead: null,
	cacheWrite: null,
	reach: { observed: 40, present: 39 },
	routes: { feature: 10, "by-hand": 0, mixed: 0, none: 25, unknown: 5 },
	structural: { eligible: 14, marked: 8, unknown: 2, unmatched: 23, missing: 3 },
};
const input: ExportInput = {
	commit,
	set: "c".repeat(64),
	split: "acceptance",
	variant: null,
	versions: { [expectation]: "d".repeat(64) },
	structuralSources: { [expectation]: source },
	baseline: [group],
};

function sessions(dir: string) {
	mkdirSync(dir, { mode: 0o700 });
	return Array.from({ length: 20 }, (_, i) => {
		const entry = (id: string, parentId: string | null, message: object) => ({
			type: "message",
			id,
			parentId,
			timestamp: stamp,
			message,
		});
		const eligible = i < 15;
		const records = [
			{ type: "session", version: CURRENT_SESSION_VERSION, id: `fixture-${i}`, timestamp: stamp },
			entry("1", null, {
				role: "assistant",
				provider,
				model,
				stopReason: eligible ? "toolUse" : "stop",
				content: eligible ? [{ type: "toolCall", name: "mark", id: "call-1", arguments: { flag: i < 6 } }] : [],
			}),
			...(eligible
				? [entry("2", "1", { role: "toolResult", toolName: "mark", toolCallId: "call-1", isError: false, content: [] })]
				: []),
		];
		const path = join(dir, `${i}.jsonl`);
		writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
		return path;
	});
}

test("mixed compare reads the same structural signal without joining participants to field cohorts", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "mixed-compare-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const evidenceRoot = join(root, "evidence");
	const field = join(evidenceRoot, "field-digests", `${period}.json`);
	const trial = join(root, "trial.json");
	const expectations = [spec];
	const files = sessions(join(root, "synthetic-sessions"));
	const options = { evidenceRoot, period, commit, expectations, declarations: { [expectation]: source } };
	const release = await sealDigest(options, () =>
		collectField({ files, period, expectations, cohorts: [{ provider, model, cohort: "a" }] }),
	);
	rmSync(join(root, "synthetic-sessions"), { recursive: true });
	writeExport(trial, input);
	const result = await compareEvidence(field, trial, () => evidenceRoot);
	assert.ok("mode" in result && result.mode === "field");
	assert.equal(result.status, "comparable");
	assert.equal(result.synthetic.split, "acceptance");
	assert.equal(result.field.from, "2005-04-01");
	assert.equal(result.field.untilExclusive, "2005-05-01");
	assert.equal(result.field.applicability, "unknown");
	assert.equal(result.rows[0].synthetic[0].participant.length, 64);
	assert.deepEqual(result.rows[0].synthetic[0].counts, group.structural);
	assert.deepEqual(result.rows[0].field, [
		{ cohort: "a", events: "15-24", check: "passes", marked: "5-14", unresolved: "unknown", status: "released" },
		{ cohort: "b", events: "unknown", check: "passes", marked: "unknown", unresolved: "unknown", status: "suppressed" },
		{ cohort: "c", events: "unknown", check: "passes", marked: "unknown", unresolved: "unknown", status: "suppressed" },
	]);
	assert.deepEqual(await compareEvidence(trial, field, () => evidenceRoot), result);
	assert.equal(readFileSync(field, "utf8"), release);
	assert.doesNotMatch(JSON.stringify(result), /fixture-provider|fixture-model|opaque-test|costUsd|uptake/);
	assert.deepEqual(
		await compareEvidence(trial, trial, () => assert.fail("Synthetic comparison opened field store")),
		await compareEvidence(trial, trial, () => evidenceRoot),
	);

	for (const [name, change, reason, status] of [
		["revision", { commit: "e".repeat(40) }, "analysis-commit-differs", "field-unavailable"],
		[
			"declaration",
			{ structuralSources: { [expectation]: "f".repeat(64) } },
			"no-comparable-observable",
			"declaration-not-matched",
		],
		[
			"old-export",
			{ baseline: [{ ...group, structural: undefined }] },
			"no-comparable-observable",
			"no-synthetic-counts",
		],
		[
			"unchecked",
			{ baseline: [{ ...group, structural: { eligible: 14, marked: 0, unknown: 14, unmatched: 26, missing: 0 } }] },
			"no-comparable-observable",
			"no-synthetic-checks",
		],
	] as const) {
		const other = join(root, `${name}.json`);
		writeExport(other, { ...input, ...change });
		const compared = await compareEvidence(field, other, () => evidenceRoot);
		assert.ok("mode" in compared);
		assert.equal(compared.status, "not-comparable");
		assert.equal(compared.reason, reason);
		assert.equal(compared.rows[0].status, status);
		if (name !== "unchecked") assert.deepEqual(compared.rows[0].field, []);
	}
	const allSuppressed = JSON.parse(release);
	allSuppressed.rows[0].passes = null;
	writeFileSync(field, JSON.stringify(allSuppressed));
	const unavailable = await compareEvidence(field, trial, () => evidenceRoot);
	assert.ok("mode" in unavailable);
	assert.equal(unavailable.status, "not-comparable");
	assert.equal(unavailable.rows[0].status, "field-suppressed");
	assert.equal(unavailable.rows[0].field[0].events, "15-24");
	assert.equal(unavailable.rows[0].field[0].marked, "unknown");
});

test("mixed compare refuses noncanonical, non-private, invalid, or open field digests and never reopens a prior seal", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "mixed-blocked-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const evidenceRoot = join(root, "evidence");
	const dir = join(evidenceRoot, "field-digests");
	const field = join(dir, `${period}.json`);
	const trial = join(root, "trial.json");
	const compare = (path: string) => compareEvidence(path, trial, () => evidenceRoot);
	writeExport(trial, input);
	const missing = await compare(field);
	assert.ok("mode" in missing);
	assert.equal(missing.reason, "unreleased");
	await assert.rejects(compare(join(dir, "2099-01.json")), /closed UTC month/);
	await assert.rejects(compare(join(root, "field-digests", `${period}.json`)), /canonical monthly seal path/);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const oldSeal = JSON.stringify({
		schema: "harness-field-structural-v2",
		commit,
		from: "2005-04-01",
		untilExclusive: "2005-05-01",
		rows: [{ symbol: expectation, cohort: "all", passes: "15-24", events: "25-49", costUsd: null }],
	});
	writeFileSync(field, oldSeal, { mode: 0o600 });
	const old = await compare(field);
	assert.ok("mode" in old);
	assert.equal(old.reason, "unbound-seal");
	assert.doesNotMatch(JSON.stringify(old), /15-24|25-49/);
	let collected = false;
	await assert.rejects(
		sealDigest(
			{ evidenceRoot, period, commit, expectations: [spec], declarations: { [expectation]: source } },
			async () => {
				collected = true;
				throw new Error();
			},
		),
		/No field digest released/,
	);
	assert.equal(collected, false);
	assert.equal(readFileSync(field, "utf8"), oldSeal);
	await assert.rejects(
		compareEvidence(field, field, () => evidenceRoot),
		/one field seal/,
	);
	chmodSync(field, 0o644);
	await assert.rejects(compare(field), /non-private field seal/);
	chmodSync(field, 0o600);
	for (const bad of [" ".repeat(64 * 1024 + 1), oldSeal.replace("2005-04-01", "2005-03-01"), "{}", "null"]) {
		writeFileSync(field, bad);
		await assert.rejects(compare(field), /Invalid or non-private field seal/);
	}
	rmSync(field);
	symlinkSync(trial, field);
	await assert.rejects(compare(field), /Invalid or non-private field seal/);
});
