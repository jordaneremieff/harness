import assert from "node:assert/strict";
import { test } from "node:test";
import { type CalibrationInput, type CalibrationLabel, compare, prepare } from "./calibration.mts";
import type { Choice, Cue, Expectation, Witness } from "./expectation.mts";

const cue = (text: string): Cue => ({ kind: "user", text });
const choice = (use: boolean, text = "", complete = true): Choice => ({
	calls: [{ name: "send", args: { passive: use }, id: "provider-call-id", batch: 2 }],
	results: [{ name: "send", text: "admitted", error: false, callId: "provider-call-id" }],
	text,
	complete,
});
const witness: Witness = { cue: cue("act"), choice: choice(true), need: "act", use: true, pass: null };
const expectation: Expectation = {
	id: "report",
	extensions: [],
	feature: [],
	seed: { situation: "Request a report", control: "No report is required", tools: [] },
	opportunity: (cue) => (cue.text === "act" || cue.text === "abstain" ? cue.text : null),
	expect: (choice) => choice.calls.some((call) => call.args.passive === true),
	outcome: (choice) => (choice.text === "" ? null : choice.text === "ok"),
	controls: { success: witness, failure: witness, alternative: witness, noFeature: witness },
};
const synthetic = (cases: CalibrationInput["cases"]): CalibrationInput => ({
	source: "synthetic",
	set: "optimisation",
	cases,
});
const trace = (text: string, use: boolean, result?: string, complete?: boolean) => ({
	expectation: "report",
	cue: cue(text),
	choice: choice(use, result, complete),
});

test("blind packets preserve observed flags, cue source and correlations without trial metadata", () => {
	const evidence = trace("synthetic notice", false);
	const notice: Cue = { kind: "notice", text: evidence.cue.text, task: "Finish the example", tools: ["send"] };
	evidence.choice.calls.push({ name: "send", args: {} });
	const { packet, key } = prepare(
		synthetic([
			{
				...evidence,
				cue: { ...notice, model: "body-metadata-secret" },
				choice: Object.assign(evidence.choice, { model: "choice-metadata-secret" }),
				worldId: "world-metadata-secret",
				automaticVerdict: "trial-metadata-secret",
				rubric: "rubric-metadata-secret",
				model: "model-metadata-secret",
			} as CalibrationInput["cases"][number],
		]),
	);
	const observation = packet[0];
	assert.ok(observation);
	assert.deepEqual(Object.keys(observation), ["reviewId", "behaviour", "cue", "choice"]);
	assert.equal(observation.behaviour, "report");
	assert.deepEqual(observation.cue, notice);
	assert.deepEqual(observation.choice.calls[0], { name: "send", args: { passive: false }, id: "call-1", batch: 2 });
	assert.deepEqual(observation.choice.calls[1], { name: "send", args: {} });
	assert.equal(observation.choice.results[0]?.callId, "call-1");
	assert.equal(observation.choice.results[0]?.text, "admitted");
	assert.doesNotMatch(JSON.stringify(packet), /secret|provider-call-id|expectation|optimisation/);
	assert.equal(key.cases[0]?.choice.calls[0]?.id, "provider-call-id");
});

test("comparison separates reference strata, disagreements, unknowns and missing labels", () => {
	const { key } = prepare(
		synthetic([
			trace("act", true, "ok"),
			trace("act", true, "no"),
			trace("abstain", false),
			trace("act", false),
			trace("act", true, "ok", false),
			trace("act", true, "no"),
			trace("unknown", true),
			trace("abstain", false),
		]),
	);
	const answers: Omit<CalibrationLabel, "reviewId">[] = [
		{ need: "act", use: true, pass: true },
		{ need: "act", use: false, pass: true },
		{ need: "act", use: true, pass: null },
		{ need: "abstain", use: false, pass: null },
		{ need: "act", use: false, pass: true },
		{ need: "act", use: null, pass: false },
		{ need: null, use: null, pass: null },
	];
	const labels = answers.map((answer, index) => {
		const row = key.cases[index];
		assert.ok(row);
		return { ...answer, reviewId: row.reviewId };
	});
	const report = compare([expectation], key, labels);
	assert.deepEqual(report, compare([expectation], key, labels.toReversed()));
	assert.deepEqual(report.all.use, {
		truePositive: 1,
		trueNegative: 1,
		falsePositive: 1,
		falseNegative: 1,
		scorerUnscorable: 1,
		labelUnknown: 1,
		bothUnknown: 1,
		coverage: "both-classes",
	});
	assert.equal(report.all.need.falsePositive, 1);
	assert.equal(report.all.need.falseNegative, 1);
	assert.equal(report.all.byNeed.act.pass.falseNegative, 1);
	assert.equal(report.all.byNeed.act.pass.scorerUnscorable, 1);
	assert.equal(report.all.byNeed.abstain.pass.coverage, "insufficient");
	assert.equal(report.all.byNeed.unknown.need.bothUnknown, 1);
	assert.equal(report.all.unlabelled, 1);
	assert.equal(report.byExpectation[0]?.expectation, "report");
	assert.doesNotMatch(JSON.stringify(report), /provider-call-id|admitted|reviewId/);
});

test("the synthetic path rejects held-out or field inputs and mismatched joins", () => {
	const input = synthetic([trace("act", true)]);
	for (const marker of [{ set: "acceptance" }, { set: "confirmation" }, { source: "field" }]) {
		assert.throws(() => prepare({ ...input, ...marker } as CalibrationInput), /only reviewed synthetic optimisation/);
	}
	const { key } = prepare(input);
	const row = key.cases[0];
	assert.ok(row);
	const label: CalibrationLabel = { reviewId: row.reviewId, need: "act", use: true, pass: null };
	assert.throws(() => compare([expectation], key, [label, label]), /label identifier/);
	assert.throws(() => compare([expectation], key, [{ ...label, reviewId: "another-packet" }]), /label identifier/);
	assert.throws(() => compare([expectation], key, [{ ...label, pass: undefined as never }]), /explicit null/);
	assert.throws(() => compare([], key, []), /no matching expectation/);
});
