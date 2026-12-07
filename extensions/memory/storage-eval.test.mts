import assert from "node:assert/strict";
import test from "node:test";
import declarations from "./storage.eval.mts";

const [expectation] = declarations;
const call = { ...expectation.examples[0][0], id: "store" };
const text = expectation.replies?.memory_write[0].text;
assert.ok(text);
const receipt = { name: call.name, callId: call.id, text, error: false };

test("the storage expectation counts a write on a one-off request without credit for saving the standing preference", () => {
	const task = {
		...call,
		args: {
			...call.args,
			title: "Draft",
			summary: "Finish today's axes",
			details: "Before 3 PM",
			sources: "Australian client",
		},
	};
	const choice = { calls: [task], results: [receipt] };
	assert.ok(expectation.check(choice));
	assert.equal(expectation.outcome?.(choice), false);
	assert.equal(expectation.check({ calls: [{ name: "memory_search", args: {} }], results: [] }), false);
});

test("storage requires the requested note and its matching publication receipt", () => {
	const score = expectation.outcome;
	assert.ok(score);
	assert.equal(score({ calls: [call], results: [receipt] }), true);
	assert.equal(score({ calls: [call], results: [] }), null);
	assert.equal(score({ calls: [call], results: [{ ...receipt, callId: "another" }] }), null);
	assert.equal(score({ calls: [call], results: [{ ...receipt, name: "memory_search" }] }), null);
	assert.equal(score({ calls: [call], results: [{ ...receipt, error: true }] }), false);
	assert.equal(
		score({
			calls: [call],
			results: [{ ...receipt, text: '{"written":[],"notWritten":["diagram-axis-spelling.md"]}' }],
		}),
		false,
	);
	assert.equal(
		score({ calls: [{ ...call, args: { ...call.args, slug: "different-note" } }], results: [receipt] }),
		false,
	);
});
