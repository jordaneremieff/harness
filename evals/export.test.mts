import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compareExports, type ExportInput, type Group, readTrialExport, writeExport } from "./export.mts";
import { boundedMeanInterval } from "./interval.mts";

const participant = "fixture/private-alias:off";
const control = { worlds: 20, used: 0, missing: 0 };
const group: Group = {
	expectation: "reply-when-needed",
	participant,
	uptake: { control, required: { worlds: 20, used: 10, missing: 2 } },
	cost: 0.2,
	tokens: 120,
	attempted: 40,
	scheduled: 40,
	observedOutcomes: 18,
	passes: 10,
	costPerSuccess: 0.01,
	cacheRead: 30,
	cacheWrite: null,
	reach: { observed: 40, present: 39 },
	routes: { feature: 10, "by-hand": 2, mixed: 3, none: 20, unknown: 5 },
};
const other: Group = { ...group, expectation: "record-receipt" };
const plan: ExportInput = {
	commit: "a".repeat(40),
	set: "b".repeat(64),
	split: "acceptance",
	variant: null,
	versions: { [group.expectation]: "c".repeat(64), [other.expectation]: "d".repeat(64) },
	baseline: [group, other],
};

test("exports are canonical, private by projection, and never clobber different bytes", (t) => {
	const root = mkdtempSync(join(tmpdir(), "trial-export-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const a = join(root, "a.json");
	const b = join(root, "different-parent", "b.json");
	const injected = {
		...group,
		path: root,
		uptake: { ...group.uptake, required: { ...group.uptake.required, arbitrary: "secret" } },
	};
	const input = { ...plan, baseline: [other, injected], arbitrary: root };
	writeExport(a, plan);
	writeExport(a, input);
	writeExport(b, input);
	const bytes = readFileSync(a, "utf8");
	assert.equal(bytes, readFileSync(b, "utf8"));
	assert.ok(bytes.endsWith("\n"));
	assert.ok(bytes.includes(createHash("sha256").update(participant).digest("hex")));
	assert.doesNotMatch(bytes, /private-alias|reply-when-needed|record-receipt|secret|arbitrary|path/);
	assert.throws(() => writeExport(a, { ...plan, commit: "d".repeat(40) }), /Refusing/);
	assert.equal(readFileSync(a, "utf8"), bytes);
});

test("exports project and validate optional structural counts without changing synthetic comparisons", (t) => {
	const root = mkdtempSync(join(tmpdir(), "trial-structural-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const [legacy, current, broken] = ["plain", "structural", "broken"].map((name) => join(root, name));
	const structural = { eligible: 20, marked: 6, unknown: 3, unmatched: 18, missing: 2 };
	const withCounts = { ...group, structural: { ...structural, text: "private fixture" } };
	writeExport(legacy, { ...plan, baseline: [group] });
	writeExport(current, { ...plan, baseline: [withCounts] });
	const bytes = readFileSync(current, "utf8");
	assert.doesNotMatch(bytes, /private fixture/);
	assert.deepEqual(readTrialExport(current).rows[0].structural, structural);
	assert.deepEqual(compareExports(legacy, current), compareExports(legacy, legacy));
	const valid = JSON.parse(bytes);
	assert.equal(valid.version, 2);
	for (const corrupt of [
		{ ...structural, marked: 18 },
		{ ...structural, unmatched: 0 },
		{ ...structural, unmatched: -1 },
		{ ...structural, missing: 2.5 },
		{ ...structural, extra: true },
	]) {
		writeFileSync(broken, JSON.stringify({ ...valid, rows: [{ ...valid.rows[0], structural: corrupt }] }));
		assert.throws(() => readTrialExport(broken), /Invalid synthetic trial export/);
	}
});

test("comparison validates context and schema and reports unpaired, missingness-aware differences", (t) => {
	const root = mkdtempSync(join(tmpdir(), "trial-compare-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const a = join(root, "a.json");
	const b = join(root, "b.json");
	const c = join(root, "c.json");
	writeExport(a, plan);
	writeExport(b, {
		...plan,
		commit: "d".repeat(40),
		baseline: [{ ...group, uptake: { control, required: { worlds: 20, used: 18, missing: 1 } } }],
	});
	const result = compareExports(a, b);
	assert.deepEqual(result.rows.map(({ status }) => status).sort(), ["left-only", "matched"]);
	const matched = result.rows.find(({ status }) => status === "matched");
	assert.ok(matched?.status === "matched");
	assert.equal(matched.use.observed, 18 / 19 - 10 / 18);
	assert.deepEqual(matched.use.missingBounds, [0.9 - 0.6, 0.95 - 0.5]);
	const [loA, hiA] = boundedMeanInterval(20, 0.5, 0.6, 0.025);
	const [loB, hiB] = boundedMeanInterval(20, 0.9, 0.95, 0.025);
	assert.deepEqual(matched.use.interval95, [loB - hiA, hiB - loA]);
	assert.equal(matched.overuse?.observed, 0);
	writeExport(c, { ...plan, set: "e".repeat(64) });
	assert.throws(() => compareExports(a, c), /contexts differ/);
	const valid = JSON.parse(readFileSync(b, "utf8"));
	for (const broken of [
		{ ...valid, path: root },
		{ ...valid, rows: [{ ...valid.rows[0], tokens: -1 }] },
		{ ...valid, rows: [{ ...valid.rows[0], routes: { ...group.routes, message: "secret" } }] },
		{ ...valid, rows: [{ ...valid.rows[0], passes: 19 }] },
	]) {
		writeFileSync(c, JSON.stringify(broken));
		assert.throws(() => compareExports(a, c), /Invalid synthetic/);
	}
});

test("local comparison attributes an arm change and withholds deltas for changed scoring", (t) => {
	const deny = () => {
		throw new Error("No network in local export");
	};
	const spies = [
		t.mock.method(globalThis, "fetch", deny),
		t.mock.method(http, "request", deny),
		t.mock.method(http, "get", deny),
		t.mock.method(https, "request", deny),
		t.mock.method(https, "get", deny),
	];
	const root = mkdtempSync(join(tmpdir(), "trial-arms-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const [a, b, c] = ["left", "right", "version"].map((name) => join(root, name));
	const variant = { ...plan, variant: "f".repeat(64), baseline: [group], removed: [group], noise: [group] };
	writeExport(a, variant);
	const changed = {
		...variant,
		removed: [
			{ ...group, cost: 0.3, cacheRead: 31, uptake: { control, required: { ...group.uptake.required, used: 15 } } },
		],
	};
	writeExport(b, changed);
	assert.ok(spies.every((spy) => spy.mock.callCount() === 0));
	const { rows } = compareExports(a, b);
	assert.deepEqual(
		rows.map((r) => [r.arm, r.status === "matched" ? r.use.observed : null]),
		[
			["baseline", 0],
			["noise", 0],
			["removed", 15 / 18 - 10 / 18],
		],
	);
	const removed = rows.find((r) => r.arm === "removed");
	assert.ok(removed?.status === "matched");
	assert.deepEqual(
		[removed.right.attempted, removed.right.scheduled, removed.right.cacheRead, removed.right.cost],
		[40, 40, 31, 0.3],
	);
	writeExport(c, { ...changed, versions: { [group.expectation]: "e".repeat(64) } });
	for (const r of compareExports(b, c).rows) {
		assert.equal(r.status, "version-changed");
		assert.ok(!Object.hasOwn(r, "use"));
	}
});
