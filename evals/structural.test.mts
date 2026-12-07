import assert from "node:assert/strict";
import { test } from "node:test";
import { type Call, type Choice, type Expectation, structuralMatch } from "./expectation.mts";
import { firstStructuralMatch, type Observation, type Scheduled, summarise } from "./measurement.mts";

const cue = { kind: "user", text: "Check the map key." } as const;
const field: Expectation = {
	id: "map-key",
	extensions: [],
	feature: [{ tool: "inspect" }],
	topic: "Map symbols",
	scenario: cue,
	control: cue,
	distractor: cue,
	cutRule: "Require the current key.",
	tools: ["inspect"],
	field: ({ calls }) => calls.some(({ name }) => name === "inspect"),
	check: ({ results }) => results.some(({ text }) => text === "current"),
	examples: [[], []],
};
const call = (id: string, batch = 1, name = "inspect"): Call => ({ id, batch, name, args: {} });
const receipt = (callId: string, text = "current", name = "inspect") => ({ callId, text, name, error: false });

function choice(calls: Call[], results: Choice["results"], complete = true): Choice {
	return { calls, results, complete, text: "" };
}

test("structural marks require correlated receipts unless the declaration uses calls alone", () => {
	const calls = [call("key")];
	assert.equal(structuralMatch(field, choice(calls, [receipt("key")])), "marked");
	assert.equal(structuralMatch(field, choice(calls, [receipt("key", "outdated")])), "unmarked");
	assert.equal(structuralMatch(field, choice(calls, [receipt("key")], false)), "unknown");
	assert.equal(structuralMatch(field, choice(calls, [])), "unknown");
	assert.equal(structuralMatch(field, choice(calls, [receipt("other")])), "unknown");
	assert.equal(structuralMatch(field, choice(calls, [receipt("key", "current", "other")])), "unknown");
	assert.equal(structuralMatch(field, choice([...calls, call("key")], [receipt("key"), receipt("key")])), "unknown");
	const callsOnly: Expectation = {
		...field,
		fieldEvidence: "call",
		check: ({ calls, results }) => calls[0]?.id === "key" && results.length === 0,
	};
	assert.equal(structuralMatch(callsOnly, choice(calls, [], false)), "marked");
	assert.equal(structuralMatch(callsOnly, choice(calls, [receipt("key")])), "marked");
	assert.equal(structuralMatch(callsOnly, choice([call("other", 1, "look")], [])), "unmatched");
});

test("a world uses its first eligible batch and only that batch's receipts and notice", () => {
	const calls = [call("other", 1, "look"), call("first", 2), call("later", 3)];
	const results = [receipt("first", "outdated"), receipt("later")];
	assert.equal(firstStructuralMatch(field, choice(calls, results), 3), "unmarked");
	assert.equal(firstStructuralMatch(field, choice(calls, results.slice(1)), 3), "unknown");
	assert.equal(firstStructuralMatch(field, choice(calls, results, false), 3), null);
	const noticeField: Expectation = {
		...field,
		field: ({ notice, calls }) => notice === "key-ready" && calls.some(({ name }) => name === "inspect"),
	};
	assert.equal(firstStructuralMatch(noticeField, choice(calls, results), 3, "key-ready"), "unmatched");
	assert.equal(
		firstStructuralMatch(noticeField, choice([call("first")], [receipt("first")]), 1, "key-ready"),
		"marked",
	);
	assert.equal(firstStructuralMatch({ ...field, rareCritical: true }, choice(calls, results), 3), null);
	assert.equal(firstStructuralMatch({ ...field, field: undefined }, choice(calls, results), 3), null);
});

function slot(world: string, expectation = "map-key"): Scheduled {
	return { world, expectation, participant: "fixture", target: "act", repeats: 2 };
}

function row(schedule: Scheduled, structural: Observation["structural"], extras?: Partial<Observation>): Observation {
	const { world, expectation, participant, target } = schedule;
	return {
		world,
		expectation,
		participant,
		target,
		repetition: 1,
		attempted: true,
		use: null,
		reach: null,
		route: null,
		pass: null,
		structural,
		cacheRead: null,
		cacheWrite: null,
		cost: null,
		tokens: null,
		error: null,
		...extras,
	};
}

test("each first scheduled world contributes once or stays missing", () => {
	const [marked, unknown, unmatched, failed, absent, other] = [
		slot("marked"),
		slot("unknown"),
		slot("unmatched"),
		slot("failed"),
		slot("absent"),
		slot("other", "no-field"),
	];
	const schedule = [marked, unknown, unmatched, failed, absent, other];
	const fields = new Set([field.id]);
	const rows = [
		row(marked, "marked"),
		row(marked, "unmarked", { repetition: 2 }),
		row(unknown, "unknown"),
		row(unmatched, "unmatched"),
		row(failed, "marked", { error: "invalidated" }),
		row(absent, "marked", { attempted: false }),
		row(other, "marked"),
	];
	const [observed, none] = summarise(rows, 2, schedule, fields);
	assert.deepEqual(observed.structural, { eligible: 2, marked: 1, unknown: 1, unmatched: 1, missing: 2 });
	assert.equal(none.structural, null);
	const [allMissing] = summarise([row(failed, null, { error: "model" })], 2, schedule, fields);
	assert.deepEqual(allMissing.structural, { eligible: 0, marked: 0, unknown: 0, unmatched: 0, missing: 5 });
});
