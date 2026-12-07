import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatch } from "./dispatch.mts";

test("dispatch accounts for each observed charge before it starts the next slot", async () => {
	const limits = { maxExecutions: 4, maxUsd: 1, timeoutMs: 60_000, unknownCost: "stop" as const };
	const seen: number[] = [];
	const costs = [0.25, 0.75, 1];
	const exact = await dispatch(costs, limits, async (cost, ms, prior) => {
		assert.ok(ms > 0 && ms <= limits.timeoutMs);
		seen.push(prior.cost);
		return { cost };
	});
	assert.deepEqual(seen, [0, 0.25]);
	assert.deepEqual(exact, { executions: 2, cost: 1, unknownCharges: 0, stopped: "cost" });
	const run = (unknownCost: "stop" | "continue") =>
		dispatch([null, 0, 0.25, 0], { ...limits, maxUsd: 0, unknownCost }, async (cost) => ({ cost }));
	assert.deepEqual(await run("stop"), { executions: 1, cost: 0, unknownCharges: 1, stopped: "unknown-cost" });
	assert.deepEqual(await run("continue"), { executions: 3, cost: 0.25, unknownCharges: 1, stopped: "cost" });
	assert.equal(
		(await dispatch(costs, { ...limits, maxExecutions: 1 }, async (cost) => ({ cost }))).stopped,
		"executions",
	);
	assert.equal(
		(await dispatch(costs, { ...limits, timeoutMs: 0 }, async () => assert.fail("Unexpected execution"))).executions,
		0,
	);
});
