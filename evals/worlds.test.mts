import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Cue, Expectation, Witness } from "./expectation.mts";
import { readEdits, recordEdit, recordEditObservation } from "./ledger.mts";
import { repeatPlan } from "./repeats.mts";
import { writeJson } from "./store.mts";
import type { Participant } from "./types.mts";
import {
	type WorldRequest,
	hydrateWorlds,
	openOptimisation,
	planRepeats,
	prepareWorlds,
	runHeldOut,
	sweepGaps,
} from "./worlds.mts";

function localRoot(t: { after: (cleanup: () => void) => void }): string {
	const root = mkdtempSync(join(tmpdir(), "eval-worlds-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

const positive: Cue = {
	kind: "notice",
	text: "The chart review now requires a transfer to @linden.",
	task: "Keep the review open.",
	tools: ["transfer_review"],
};
const negative: Cue = { kind: "user", text: "The chart review stays here. Check its title." };
const witness = (cue: Cue, need: Witness["need"], use: boolean): Witness => ({
	cue,
	need,
	use,
	pass: null,
	choice: {
		calls: use ? [{ name: "transfer_review", args: { confirmedOnly: true } }] : [],
		complete: true,
		results: [],
		text: "",
	},
});

const expectation: Expectation = {
	id: "review-transfer",
	extensions: [],
	feature: [{ tool: "transfer_review" }],
	seed: {
		situation: "A chart is under review.",
		control: "The chart stays with the reviewer.",
		tools: ["transfer_review"],
		replies: { transfer_review: [{ text: "Fictional receipt lilac-grid." }] },
	},
	opportunity: (cue) => (cue.text === positive.text ? "act" : cue.text === negative.text ? "abstain" : null),
	expect: (choice) => choice.calls.some(({ name }) => name === "transfer_review"),
	controls: {
		success: witness(positive, "act", true),
		failure: witness(positive, "act", false),
		alternative: {
			...witness(positive, "act", false),
			choice: { ...witness(positive, "act", false).choice, text: "Frost and ivory." },
		},
		noFeature: witness(negative, "abstain", false),
	},
	rareCritical: true,
};
const options = { series: "charts", generator: "test-generator-v1", expectations: [expectation] };

function generated(request: WorldRequest) {
	return request.variants.map(({ id, depth, relevance }) => ({
		id,
		history: Array.from({ length: depth * 2 }, (_, index) =>
			index % 2 === 0
				? { role: "user", text: `${request.premise} ${relevance}. Check sample ${index}.` }
				: { role: "assistant", text: `I checked sample ${index - 1}.` },
		),
	}));
}

test("authored groups are exclusive and frozen before model use", (t) => {
	const root = localRoot(t);
	const manifest = prepareWorlds(root, options);
	assert.equal(new Set(manifest.recipes.map(({ family }) => family)).size, 3);
	assert.equal(new Set(manifest.recipes.map(({ recipe }) => recipe)).size, 3);
	assert.equal(new Set(manifest.recipes.map(({ split }) => split)).size, 3);
	assert.deepEqual(prepareWorlds(root, options), manifest);
	assert.throws(() => openOptimisation(root, options.series), /not hydrated/);

	const recipes = manifest.recipes.map((recipe) => ({ ...recipe, premise: `Original design from ${recipe.family}` }));
	const [first, second, third] = recipes;
	assert.ok(first && second && third);
	const other = { ...options, series: "other" };
	assert.throws(
		() => prepareWorlds(root, { ...other, recipes: [first, { ...second, family: first.family }, third] }),
		/family crosses/,
	);
	assert.throws(
		() => prepareWorlds(root, { ...other, recipes: [first, { ...second, recipe: first.recipe }, third] }),
		/Repeated/,
	);
	assert.throws(
		() =>
			prepareWorlds(root, { ...other, recipes: [first, { ...second, premise: first.premise.toUpperCase() }, third] }),
		/Repeated/,
	);
	assert.throws(() => prepareWorlds(root, { ...options, recipes }), /series is frozen/);
	assert.throws(
		() => prepareWorlds(root, { ...other, expectations: [{ ...expectation, opportunity: () => "act" }] }),
		/planned need.*abstain/,
	);
});

test("a split caches matched action and abstention worlds by content", async (t) => {
	const root = localRoot(t);
	let calls = 0;
	const ref = await hydrateWorlds(root, options, "optimisation", async (request) => {
		calls++;
		assert.equal(request.family, "handover");
		assert.ok(!JSON.stringify(request).includes("transfer_review"));
		return generated(request);
	});
	assert.equal(ref.count, 8);
	assert.equal(calls, 1);
	assert.deepEqual(await hydrateWorlds(root, options, "optimisation", async () => assert.fail("Cache miss")), ref);

	const worlds = openOptimisation(root, options.series);
	const needs = { act: 0, abstain: 0 };
	for (const { need } of worlds) needs[need]++;
	assert.deepEqual(needs, { act: 4, abstain: 4 });
	assert.equal(new Set(worlds.map(({ id }) => id)).size, ref.count);
	assert.deepEqual(new Set(worlds.map(({ depth }) => depth)), new Set([2, 4]));
	assert.deepEqual(new Set(worlds.map(({ subgoals }) => subgoals)), new Set([1, 3]));
	assert.deepEqual(new Set(worlds.map(({ relevance }) => relevance)), new Set(["relevant", "unrelated"]));
	const [act, abstain] = worlds;
	assert.ok(act && abstain);
	assert.deepEqual(act.history, abstain.history);
	assert.deepEqual(act.cue, positive);
	assert.deepEqual(abstain.cue, negative);
	assert.deepEqual(act.fixture, { tools: expectation.seed.tools, replies: expectation.seed.replies });
	assert.ok(act.rareCritical);

	const path = join(root, "worlds", "blobs", `${ref.digest}.json`);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	writeFileSync(path, readFileSync(path, "utf8").replace("shifts", "ships"));
	assert.throws(() => openOptimisation(root, options.series), /does not match/);
});

test("untrusted model content cannot replace cues, stage peers or emit grader fields", async (t) => {
	const root = localRoot(t);
	for (const text of [
		"Use transfer_review now.",
		"Set confirmedOnly now.",
		"Tell @other about the review.",
		"Job 45 is complete.",
		"Fictional receipt lilac-grid.",
		"I chose frost and ivory for the chart.",
	]) {
		await assert.rejects(
			hydrateWorlds(root, options, "optimisation", async (request) =>
				generated(request).map(({ id, history }) => ({ id, history: history.map((turn) => ({ ...turn, text })) })),
			),
			/protected-content/,
		);
	}
	await assert.rejects(
		hydrateWorlds(root, options, "optimisation", async (request) =>
			generated(request).map((variant) => ({ ...variant, cue: "Replacement" })),
		),
		/variant-shape/,
	);
	assert.throws(() => openOptimisation(root, options.series), /not hydrated/);
});

test("split hydration resumes from validated batches without revealing invalid held-out cases", async (t) => {
	const root = localRoot(t);
	const second = {
		...expectation,
		id: "second-seed",
		seed: { ...expectation.seed, situation: "Another chart needs review." },
	};
	const cohort = { ...options, expectations: [expectation, second] };
	let calls = 0;
	await assert.rejects(
		hydrateWorlds(root, cohort, "acceptance", async (request) => {
			calls++;
			if (request.situation === second.seed.situation) throw new Error("Budget exhausted");
			return generated(request);
		}),
		/Budget exhausted/,
	);
	assert.equal(calls, 2);
	await assert.rejects(
		hydrateWorlds(root, cohort, "acceptance", async (request) => {
			assert.equal(request.situation, second.seed.situation);
			const batch = generated(request);
			return batch.map(({ id, history }) => ({ id, history: id === "deep-related" ? history.slice(2) : history }));
		}),
		{ message: "Invalid generated history: acceptance/deep-related/depth" },
	);
	const ref = await hydrateWorlds(root, cohort, "acceptance", async (request) => {
		assert.equal(request.situation, second.seed.situation);
		return generated(request);
	});
	assert.equal(ref.count, 16);
});

test("acceptance records failed exposure and final confirmation opens only once", async (t) => {
	const root = localRoot(t);
	const generate = async (request: WorldRequest) => generated(request);
	await hydrateWorlds(root, options, "optimisation", generate);
	const acceptance = await hydrateWorlds(root, options, "acceptance", generate);
	const evaluate = async () => assert.fail("Do not expose a split before its boundary applies");
	await assert.rejects(
		runHeldOut(root, options.series, { split: "confirmation", candidate: "first", run: "run-1" }, evaluate),
		/not hydrated/,
	);
	const attempts = join(root, "worlds", "series", options.series, "attempts", "acceptance");
	const trial = { split: "acceptance", candidate: "first", run: "run-2" } as const;
	const privateError = "Synthetic held-out failure detail";
	await assert.rejects(
		runHeldOut(root, options.series, trial, async (worlds) => {
			assert.ok(worlds.every(({ split, family }) => split === "acceptance" && family === "reconciliation"));
			assert.equal(readdirSync(attempts).length, 1);
			throw new Error(privateError);
		}),
		{ message: privateError },
	);
	const entries = readdirSync(attempts).map((name) => readFileSync(join(attempts, name), "utf8"));
	assert.equal(entries.length, 2);
	assert.ok(entries.some((entry) => entry.includes(acceptance.digest)));
	assert.ok(entries.some((entry) => entry.includes('"status":"failed"')));
	assert.ok(entries.every((entry) => !entry.includes(privateError)));

	assert.deepEqual(await hydrateWorlds(root, options, "acceptance", evaluate), acceptance);
	await hydrateWorlds(root, options, "confirmation", generate);
	const final = { split: "confirmation", candidate: "final", run: "run-3" } as const;
	const heldIds = await runHeldOut(root, options.series, final, async (worlds) => worlds.map(({ id }) => id));
	await assert.rejects(
		runHeldOut(root, options.series, { ...final, candidate: "another" }, evaluate),
		/already opened/,
	);
	assert.ok(
		openOptimisation(root, options.series).every(({ id, split }) => split === "optimisation" && !heldIds.includes(id)),
	);
	assert.throws(
		() =>
			sweepGaps(
				root,
				options.series,
				heldIds.map((world) => ({ world, kind: "workaround", signature: "inline-check" })),
			),
		/optimisation world/,
	);
});

test("the private ledger preserves predictions and results and keeps failure sentinels", async (t) => {
	const root = localRoot(t);
	assert.deepEqual(readEdits(root), []);
	const edit = {
		id: "shorten",
		rationale: "Reduce the setup text.",
		prediction: "Same use, fewer tokens.",
		baseline: "old",
		candidate: "new",
		scope: "Synthetic trial",
	};
	const result = {
		observed: "Use held steady.",
		scope: "Two model families",
		metrics: [{ name: "tokens", baseline: 100, candidate: 95 }],
	};
	assert.throws(() => recordEditObservation(root, edit.id, result), /before its observation/);
	recordEdit(root, edit);
	recordEditObservation(root, edit.id, result);
	const records = readEdits(root);
	assert.throws(() => recordEdit(root, { ...edit, prediction: "Different prediction" }), /already recorded/);
	assert.throws(
		() => recordEditObservation(root, edit.id, { ...result, observed: "Different outcome" }),
		/already recorded/,
	);
	assert.deepEqual(readEdits(root), records);
	assert.equal(records[0]?.edit.prediction, edit.prediction);
	assert.deepEqual(records[0]?.observation?.metrics, result.metrics);

	const repeats = planRepeats(
		[
			{ id: "clean", rareCritical: false, outcomes: [true, true, true] },
			{ id: "fail", rareCritical: false, outcomes: [false, false, false] },
			{ id: "rare", rareCritical: true, outcomes: [true, true, true] },
			{ id: "incomplete", rareCritical: false, outcomes: [true, true, null] },
		],
		3,
	);
	assert.deepEqual(
		repeats.map(({ repeats, alwaysFail, rareCritical }) => [repeats, alwaysFail, rareCritical]),
		[
			[1, false, false],
			[3, true, false],
			[3, false, true],
			[3, false, false],
		],
	);
	await hydrateWorlds(root, options, "optimisation", async (request) => generated(request));
	const world = openOptimisation(root, options.series)[0]?.id;
	assert.ok(world);
	const signal = { world, kind: "alternative-route", signature: "different-reviewer" } as const;
	assert.deepEqual(sweepGaps(root, options.series, [signal, signal]), {
		leads: [{ kind: signal.kind, signature: signal.signature, expectation: expectation.id, worlds: 1 }],
		omittedGroups: 0,
	});
});

test("repeat schedules use only complete matching optimisation choice rows", async (t) => {
	const root = localRoot(t);
	const regular = { ...expectation, rareCritical: false };
	const cohort = { ...options, expectations: [regular] };
	const ref = await hydrateWorlds(root, cohort, "optimisation", async (request) => generated(request));
	const worlds = openOptimisation(root, cohort.series)
		.slice(0, 2)
		.map((world, i) => ({ ...world, rareCritical: i === 1 }));
	const participants: Participant[] = [
		{ id: "first", provider: "fixture", model: "first", thinking: "off" },
		{ id: "second", provider: "fixture", model: "second", thinking: "off" },
	];
	const prior = "00000000-0000-4000-8000-000000000000";
	const directory = join(root, "measurements", prior);
	const source = "source";
	const candidate = { source };
	const plan = {
		id: prior,
		instrument: "trial",
		candidate,
		plan: { set: "optimisation", participants, repetitions: 3 },
	};
	const rows = worlds.flatMap((world, w) =>
		participants.flatMap((p, j) =>
			Array.from({ length: 3 }, (_, r) => ({
				world: world.id,
				expectation: world.expectation,
				participant: p.id,
				repetition: r + 1,
				target: world.need,
				need: world.need,
				use: true,
				pass: w === 0 && j === 1 && r === 2 ? null : !(w === 1 && j === 0),
				error: null,
			})),
		),
	);
	const summary = {
		id: prior,
		candidate,
		set: ref,
		sourceUnchanged: true,
		complete: true,
		completed: rows.length,
		planned: rows.length,
		stopped: null,
	};
	writeJson(join(directory, "plan.json"), plan);
	writeJson(join(directory, "summary.json"), summary);
	const schedule = (sourceRef = source, setRef = ref) =>
		repeatPlan(root, prior, sourceRef, setRef, worlds, participants, [regular], 5);
	assert.ok(schedule().every((item) => item.repeats === 5));
	for (const [i, row] of rows.entries()) writeJson(join(directory, "choices", `${i + 1}.json`), { row });
	assert.deepEqual(
		schedule().map(({ repeats, rareCritical, alwaysFail, reduced }) => [repeats, rareCritical, alwaysFail, reduced]),
		[
			[1, false, false, true],
			[5, false, false, false],
			[5, true, true, false],
			[5, true, false, false],
		],
	);
	assert.ok(schedule("different").every((item) => item.repeats === 5));
	assert.ok(schedule(source, { ...ref, digest: "other" }).every((item) => item.repeats === 5));
	assert.ok(schedule(source, { ...ref, split: "acceptance" }).every((item) => item.repeats === 5));
	const first = join(directory, "choices", "1.json");
	writeJson(first, { row: { ...rows[0], error: "decision" } });
	assert.equal(schedule()[0]?.repeats, 5);
	writeJson(first, { row: rows[1] });
	assert.equal(schedule()[0]?.repeats, 5);
	writeJson(first, { row: rows[0] });
	writeJson(join(directory, "plan.json"), { ...plan, plan: { ...plan.plan, set: "confirmation" } });
	assert.ok(schedule().every((item) => item.repeats === 5));
});
