import assert from "node:assert/strict";
import { it } from "node:test";
import type { UsageState } from "@earendil-works/pi-durable";
import { agentCacheShare, agentContextBar } from "./agent-footer.ts";

const usage = (input: number, cacheRead: number, cacheWrite: number) => ({
	input,
	output: 20,
	cacheRead,
	cacheWrite,
	totalTokens: input + cacheRead + cacheWrite + 20,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
it("cache share includes every model call and excludes tools", () => {
	assert.deepEqual(
		agentCacheShare({
			models: { main: usage(100, 300, 100), summary: usage(100, 400, 0) },
			tools: { nested: usage(10000, 0, 0) },
		}),
		{ percent: 70, read: true },
	);
	assert.deepEqual(agentCacheShare({ models: { main: usage(10, 0, 90) }, tools: {} }), { percent: 0, read: false });
	for (const value of [
		undefined,
		{ models: {}, tools: {} },
		{ models: { main: usage(10, 0, 0) }, tools: {} },
		{ models: { main: usage(Number.NaN, 1, 0) }, tools: {} },
	] as (UsageState | undefined)[])
		assert.equal(agentCacheShare(value), undefined);
});
it("context bar keeps ten cells, display bands, zero and overflow", () => {
	for (const [percent, expected, color] of [
		[0, "░░░░░░░░░░ 0%", "success"],
		[60, "██████░░░░ 60%", "success"],
		[61, "██████░░░░ 61%", "warning"],
		[80, "████████░░ 80%", "warning"],
		[81, "████████░░ 81%", "error"],
		[120, "██████████ 120%", "error"],
	] as const) {
		const colors: string[] = [];
		assert.equal(
			agentContextBar(percent, {
				fg: (key, text) => {
					colors.push(key);
					return text;
				},
			}),
			expected,
		);
		assert.deepEqual(colors, [color, "dim", color]);
	}
});
