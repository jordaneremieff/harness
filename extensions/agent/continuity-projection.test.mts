import assert from "node:assert/strict";
import { it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { projectNativeContinuity, projectOrdinaryContinuity } from "./continuity-projection.ts";

const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const system: Message = { role: "system", content: "baseline", timestamp: 0 };
const head = (id: number, model: readonly Message[]): Pick<EntryRecord, "id" | "model"> => ({
	id: id as EntryId,
	model,
});

it("projects at s+k for a summary and for an empty reset with or without a system baseline", () => {
	for (const baseline of [[], [system]])
		for (const model of [[], [user("summary")]]) {
			const messages = [...baseline, ...model, user("tail")];
			const projected = projectNativeContinuity(messages, head(2, model), "facts");
			assert.equal(projected.mismatch, undefined);
			assert.equal(projected.messages[baseline.length + model.length].content, "facts");
			assert.deepEqual(messages, [...baseline, ...model, user("tail")]);
		}
	const empty = projectNativeContinuity([system], head(8, []), "facts").messages;
	const next = projectNativeContinuity([system, user("later")], head(8, []), "facts").messages;
	assert.equal(empty.at(-1)?.content, "facts");
	assert.deepEqual(next.slice(0, empty.length), empty);
});

it("reports a head-shape mismatch for a native head with multiple model messages", () => {
	assert.equal(projectNativeContinuity([system], head(1, [user("a"), user("b")]), "facts").mismatch, "head-shape");
});

it("projects ordinary summaries without deriving head identity from duplicate summary text", () => {
	const summary: AgentMessage = { role: "compactionSummary", summary: "same", tokensBefore: 5, timestamp: 1 };
	const first = projectOrdinaryContinuity([summary, user("input")], { id: "a", summary: "same" }, "head a");
	const second = projectOrdinaryContinuity(
		[summary, user("input"), user("later")],
		{ id: "a", summary: "same" },
		"head a",
	);
	assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
	assert.deepEqual(projectOrdinaryContinuity([summary], { id: "b", summary: "same" }, "head b").messages[1], {
		role: "user",
		content: "head b",
		timestamp: 0,
	});
	assert.equal(
		projectOrdinaryContinuity([summary], { id: "c", summary: "different" }, "facts").mismatch,
		"head-message",
	);
	assert.equal(projectOrdinaryContinuity([], { id: "c", summary: "same" }, "facts").mismatch, "missing-summary");
});
