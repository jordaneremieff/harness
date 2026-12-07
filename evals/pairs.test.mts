import assert from "node:assert/strict";
import { test } from "node:test";
import { type PairRow, summarisePairs } from "./pairs.mts";

const families = ["first", "second"];
const control = families.map(
	(family): PairRow => ({
		world: "control",
		family,
		need: "abstain",
		repetition: 1,
		baseline: false,
		removed: false,
		noise: null,
	}),
);
const rows = (n: number, baseline: boolean, removed: boolean) =>
	Array.from({ length: n }, (_, i) =>
		families.map(
			(family): PairRow => ({
				world: `world-${i}`,
				family,
				need: "act",
				repetition: 1,
				baseline,
				removed,
				noise: null,
			}),
		),
	).flat();
const summary = (input: PairRow[]) => summarisePairs([...control, ...input], families, 0.15, 0.05, 1);

test("fixed-look use effects preserve direction by family and count only first repetitions", () => {
	const input = rows(12, true, false).map((row) =>
		row.family === families[1] ? { ...row, baseline: false, removed: true } : row,
	);
	const result = summary([...input, ...input.map((row) => ({ ...row, repetition: 2 }))]);
	assert.equal(result.alphaPerFamily, 0.025);
	assert.deepEqual(
		result.families.map((f) => f.effect),
		["helps", "hurts"],
	);
	assert.deepEqual(result.families[0].act, {
		worlds: 12,
		paired: 12,
		missing: 0,
		baselineUses: 12,
		removedUses: 0,
		observed: 1,
	});
	assert.equal(result.equivalent, false);
	assert.throws(() => summary([...input, input[0]]), /Duplicate/);
});

test("repeat spread qualifies the effect only on common complete triples", () => {
	const input = rows(12, true, false).map((row) => ({
		...row,
		noise: row.world === "world-0" ? null : row.family === families[1],
	}));
	const result = summary(input);
	assert.deepEqual(
		result.families.map(({ effect, noise }) => [effect, noise]),
		[
			["cant-tell", { triples: 11, main: 1, repeat: 1 }],
			["helps", { triples: 11, main: 1, repeat: 0 }],
		],
	);
	assert.equal(result.families[0].act.paired, 12);
	assert.deepEqual(result.families[0].interval, result.families[1].interval);
});

test("null, missingness and controls do not license equivalence without evidence", () => {
	assert.equal(summary(rows(12, true, true)).families[0].effect, "inconclusive");
	const positive = rows(12, true, false);
	const complete = summary(positive).families[0];
	const partial = summary(positive.slice(1)).families[0];
	assert.equal(partial.act.missing, 1);
	assert.ok(partial.interval[0] < complete.interval[0]);
	assert.equal(partial.effect, "inconclusive");
	const agreement = rows(500, true, true);
	assert.equal(summary(agreement).equivalent, true);
	assert.equal(summary(agreement.slice(1)).equivalent, false);
	assert.equal(summary(rows(500, false, false)).equivalent, false);
	const badControl = { ...control[0], removed: true };
	assert.equal(summarisePairs([badControl, control[1], ...agreement], families, 0.15, 0.05, 1).equivalent, false);
	assert.equal(summarisePairs(agreement, families, 0.15, 0.05, 1).equivalent, false);
	assert.equal(
		summarisePairs(
			[...control, ...agreement].filter((r) => r.family === families[0]),
			[families[0]],
			0.15,
			0.05,
			1,
		).equivalent,
		false,
	);
});
