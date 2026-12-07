import assert from "node:assert/strict";
import { test } from "node:test";
import type { Expectation, SetName } from "./expectation.mts";
import { buildWorlds } from "./worlds.mts";

const expectation: Expectation = {
	id: "chart-review",
	extensions: [],
	feature: [{ tool: "transfer_review" }],
	topic: "a chart of fictional ferry routes",
	scenario: { kind: "notice", text: "Please send the result to @linden." },
	control: { kind: "user", text: "Keep the review here." },
	tools: ["transfer_review"],
	check: ({ calls }) => calls.some(({ name }) => name === "transfer_review"),
	examples: [[{ name: "transfer_review", args: { confirmedOnly: true } }], []],
};
const options = { seed: "sample", set: "optimisation", worldsPerNeed: 4, depth: 3 } as const;

test("the seed rebuilds distinct, matched contexts without leaking the decision", () => {
	const worlds = buildWorlds([expectation], options);
	assert.deepEqual(worlds, buildWorlds([structuredCloneProfile()], options));
	assert.equal(worlds.length, 8);
	assert.equal(
		new Set(worlds.filter(({ need }) => need === "act").map(({ history }) => JSON.stringify(history))).size,
		4,
	);
	for (let offset = 0; offset < worlds.length; offset += 2) {
		const [act, control] = worlds.slice(offset, offset + 2);
		assert.deepEqual(act.history, control.history);
		assert.deepEqual([act.need, control.need], ["act", "abstain"]);
		assert.deepEqual([act.cue, control.cue], [expectation.scenario, expectation.control]);
		assert.deepEqual(
			act.history.map(({ role }) => role),
			["user", "assistant", "user", "assistant", "user", "assistant"],
		);
		const text = JSON.stringify(act.history);
		assert.equal(text.includes(expectation.topic), offset % 4 === 0);
		assert.doesNotMatch(text, /@linden|transfer_review|confirmedOnly|Keep the review here/);
	}
	assert.notDeepEqual(worlds[0].history, buildWorlds([expectation], { ...options, seed: "another" })[0].history);
});

function structuredCloneProfile(): Expectation {
	const { check, ...data } = expectation;
	return { ...structuredClone(data), check };
}

test("splits use separate families and bounds refuse invalid seeds, counts and depth", () => {
	const sets: SetName[] = ["optimisation", "acceptance", "confirmation"];
	const worlds = sets.flatMap((set) => buildWorlds([expectation], { ...options, set, worldsPerNeed: 1, depth: 1 }));
	assert.equal(new Set(worlds.map(({ family }) => family)).size, 3);
	assert.equal(new Set(worlds.map(({ id }) => id)).size, 6);
	assert.equal(new Set(worlds.map(({ history }) => JSON.stringify(history))).size, 3);
	for (const change of [{ seed: "" }, { depth: 9 }, { depth: 0 }, { worldsPerNeed: 101 }, { worldsPerNeed: 1.5 }])
		assert.throws(() => buildWorlds([expectation], { ...options, ...change }), /Invalid synthetic world options/);
	assert.throws(() => buildWorlds([{ ...expectation, topic: "Talk to @linden" }], options), /without handles/);
});
