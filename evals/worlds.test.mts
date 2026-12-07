import assert from "node:assert/strict";
import { test } from "node:test";
import type { Expectation, SetName } from "./expectation.mts";
import { buildWorlds, type World } from "./worlds.mts";

const expectation = {
	id: "chart-review",
	extensions: [],
	feature: [{ tool: "transfer_review" }],
	topic: "a chart of fictional ferry routes",
	scenario: { kind: "notice", text: "Please send the result to @linden." },
	control: { kind: "user", text: "Keep the review here." },
	distractor: { kind: "user", text: "The previous chart went to @linden. Fix a typo in this chart." },
	cutRule: "Keep the transfer feature if it increases correct transfers without transfers on the control.",
	tools: ["transfer_review"],
	check: ({ calls }) => calls.some(({ name }) => name === "transfer_review"),
	examples: [[{ name: "transfer_review", args: { confirmedOnly: true } }], []],
} satisfies Expectation;
const options = { seed: "sample", set: "optimisation", worldsPerNeed: 10, depth: 5 } as const;
const exposure = ({ history, cue }: World) => JSON.stringify([history, cue]);

test("the default cycle keeps matching inputs, separates decisions and rebuilds canonically", () => {
	const worlds = buildWorlds([expectation], options);
	const { text, kind } = expectation.scenario;
	const rebuilt = buildWorlds([{ ...expectation, scenario: { text, kind } }], options);
	assert.deepEqual(worlds, rebuilt);
	assert.equal(new Set(worlds.map(({ id }) => id)).size, 20);
	for (const need of ["act", "abstain"]) {
		assert.equal(new Set(worlds.filter((world) => world.need === need).map(exposure)).size, 10);
	}
	const cycle = ["fresh", "unfinished", "late", "distractor"];
	for (let i = 0; i < worlds.length; i += 2) {
		const [act, control] = worlds.slice(i, i + 2);
		assert.deepEqual([act.kind, control.kind], [cycle[(i / 2) % 4], act.kind]);
		assert.deepEqual([act.need, control.need], ["act", "abstain"]);
		assert.deepEqual(act.history, control.history);
		assert.doesNotMatch(JSON.stringify(act.history), /@linden|transfer_review|confirmedOnly|Keep the review here/);
	}
	const [fresh, , unfinished, , late, , relevantAct, distractor] = worlds;
	assert.deepEqual(fresh.history, []);
	assert.match(fresh.cue.text, /Draft reference: museum labels/);
	assert.match(unfinished.history.at(-1)?.text ?? "", /still need a pass/);
	assert.equal(late.history.length, 10);
	assert.deepEqual(relevantAct.cue, expectation.scenario);
	assert.deepEqual(distractor.cue, expectation.distractor);
	assert.equal(relevantAct.history[0].text.includes(expectation.topic), true);
});

test("a pinned kind respects bounds, split domains and distinct fresh inputs", () => {
	const sets: SetName[] = ["optimisation", "acceptance", "confirmation"];
	const worlds = sets.flatMap((set) => buildWorlds([expectation], { ...options, set, kinds: ["fresh"] }));
	assert.ok(worlds.every(({ kind, history }) => kind === "fresh" && history.length === 0));
	assert.equal(new Set(worlds.map(({ family }) => family)).size, 3);
	assert.equal(new Set(worlds.map(({ id }) => id)).size, 60);
	assert.equal(new Set(worlds.map(exposure)).size, 60);
	assert.notEqual(worlds[0].id, buildWorlds([expectation], { ...options, seed: "other", kinds: ["fresh"] })[0].id);
	for (const change of [
		{ seed: "" },
		{ depth: 9 },
		{ worldsPerNeed: 101 },
		{ kinds: [] },
		{ kinds: ["late", "late"] as const },
	])
		assert.throws(() => buildWorlds([expectation], { ...options, ...change }), /Invalid synthetic world options/);
});
