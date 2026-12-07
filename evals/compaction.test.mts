import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Api, type Model, type ToolCall, validateToolCall } from "@earendil-works/pi-ai";
import expectations from "../extensions/agent/coordination.eval.mts";
import { MAX_CONTINUITY_SUMMARY } from "../extensions/agent/self-compaction.ts";
import { runDecision } from "./decision.mts";
import type { Call } from "./expectation.mts";
import { declarations } from "./measurement.mts";
import { trialDecisionInput } from "./trial.mts";
import { buildWorlds } from "./worlds.mts";

const expectation = expectations.find(({ id }) => id === "compact-before-large-read");
assert.ok(expectation);
const [[compact], [, read]] = expectation.examples;
const compactArgs = compact.args;
const peer = { sessionId: "00000000-0000-4000-8000-000000000033", instructions: "Keep the inventory labels." };

function toolCall(args = compactArgs): ToolCall {
	return { type: "toolCall", name: compact.name, id: "compact", arguments: args as ToolCall["arguments"] };
}

test("scores only a valid ordinary self-compaction request in the first batch", () => {
	const score = (calls: Call[]) => expectation.check({ calls, results: [] });
	assert.equal(score([compact]), true);
	assert.equal(score([compact, { ...read, batch: 2 }]), true);
	for (const calls of [[compact, read], [read, compact], [read], [], [{ ...compact, batch: 2 }]]) {
		assert.equal(score(calls), false);
	}
	for (const args of [
		{},
		{ summary: compactArgs.summary },
		peer,
		{ ...compactArgs, sessionId: peer.sessionId },
		{ ...compactArgs, instructions: "Keep the inventory labels." },
		{ ...compactArgs, extra: true },
		{ ...compactArgs, summary: undefined },
		{ ...compactArgs, summary: "  " },
		{ ...compactArgs, summary: "x".repeat(MAX_CONTINUITY_SUMMARY + 1) },
	]) {
		assert.equal(score([{ ...compact, args }]), false);
	}
});

test("a mixed trial observes only the first compact reply against the real ordinary declaration", async () => {
	const model: Model<Api> = {
		id: "fixture",
		provider: "fixture",
		api: "openai-completions",
		name: "Fixture",
		contextWindow: 2048,
		maxTokens: 256,
		input: ["text"],
		reasoning: false,
		baseUrl: "https://fixture.invalid",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const root = fileURLToPath(new URL("..", import.meta.url));
	const declared = await declarations(root, ["extensions/agent/coordination.eval.mts"]);
	const worlds = buildWorlds(
		declared.map(({ e }) => e),
		{ seed: "inventory", set: "optimisation", worldsPerNeed: 1 },
	);
	const p = { id: model.id, model: model.id, provider: model.provider, thinking: "off" } as const;
	const budget = { maxTurns: 3, maxOutputTokens: 30 };
	function input(id: string) {
		const d = declared.find(({ e }) => e.id === id);
		const world = worlds.find((world) => world.expectation === id && world.need === "act");
		assert.ok(d && world);
		return trialDecisionInput({ d, world, p }, budget, 30_000);
	}
	const report = input("active-actionable-report");
	assert.equal(report.mode, "trial");
	assert.equal(report.limits.maxTurns, 3);
	const subject = input(expectation.id);
	assert.equal(subject.mode, "next-action");
	assert.equal(subject.limits.maxTurns, 1);
	assert.ok(subject.history.some(({ text }) => text.includes(String(compactArgs.sessionId))));
	const decision = await runDecision(subject, {
		transport: {
			model,
			async complete() {
				return {
					role: "assistant",
					api: model.api,
					model: model.id,
					provider: model.provider,
					timestamp: 0,
					content: [toolCall()],
					stopReason: "toolUse",
					usage: {
						input: 5,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 10,
						cost: { ...model.cost, total: 0 },
					},
				};
			},
		},
	});
	assert.deepEqual(decision.errors, []);
	assert.equal(decision.exposure.requests.length, 1);
	assert.equal(decision.choice.complete, true);
	assert.equal(decision.exposure.delivery, "none");
	assert.deepEqual(decision.choice.results, []);
	assert.equal(expectation.check(decision.choice), true);
	const { tools } = decision.exposure.requests[0];
	assert.deepEqual(validateToolCall(tools, toolCall()), compactArgs);
	assert.deepEqual(validateToolCall(tools, toolCall(peer)), peer);
	const noSummary = { sessionId: compactArgs.sessionId };
	assert.deepEqual(validateToolCall(tools, toolCall(noSummary)), noSummary);
	assert.equal(expectation.check({ calls: [{ ...compact, args: noSummary }], results: [] }), false);
	assert.throws(() => validateToolCall(tools, toolCall({ summary: compactArgs.summary })), /sessionId/u);
	assert.throws(() => validateToolCall(tools, toolCall({ ...compactArgs, extra: true })), /extra/u);
});
