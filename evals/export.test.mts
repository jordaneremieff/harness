import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type ExportInput, type Group, compareExports, writeExport } from "./export.mts";
import { boundedMeanInterval } from "./interval.mts";

const participant = "fixture/private-alias:off";
const control = { worlds: 20, used: 0, missing: 0 };
const group: Group = {
	expectation: "reply-when-needed",
	participant,
	uptake: { control, required: { worlds: 20, used: 10, missing: 2 } },
	cost: 0.2,
	tokens: 120,
};
const other: Group = { ...group, expectation: "record-receipt" };
const plan: ExportInput = {
	commit: "a".repeat(40),
	set: "b".repeat(64),
	split: "acceptance",
	variant: null,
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
	assert.doesNotMatch(bytes, /private-alias|secret|arbitrary|path/);
	assert.throws(() => writeExport(a, { ...plan, commit: "d".repeat(40) }), /Refusing/);
	assert.equal(readFileSync(a, "utf8"), bytes);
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
	assert.deepEqual(
		result.rows.map(({ status }) => status),
		["left-only", "matched"],
	);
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
	]) {
		writeFileSync(c, JSON.stringify(broken));
		assert.throws(() => compareExports(a, c), /Invalid synthetic/);
	}
});
