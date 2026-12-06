import assert from "node:assert/strict";
import { test } from "node:test";
import { CheckStreak } from "./next-step.ts";

test("a streak counts checks per job until other work ends it", () => {
	const streak = new CheckStreak();
	assert.equal(streak.empty, true);
	assert.deepEqual([streak.check("a"), streak.check("b"), streak.check("a"), streak.check("a")], [1, 1, 2, 3]);
	streak.forget("a");
	assert.equal(streak.check("a"), 1, "a settled job's checks no longer count");
	assert.equal(streak.check("b"), 2);
	streak.end();
	assert.equal(streak.empty, true);
	assert.equal(streak.check("b"), 1);
});
