import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPACITY_REQUEST, CAPACITY_STATE, capacityTurnEnd, checkpointPercent, piAutoThreshold } from "./capacity.ts";

type Entry = { id: string; parentId: string | null; type: string; customType?: string; data?: unknown };

function session(entries: Entry[], percent: number | undefined) {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	return {
		sessionManager: {
			getLeafId: () => entries.at(-1)?.id ?? null,
			getEntry: (id: string) => byId.get(id),
		},
		getContextUsage: () =>
			percent === undefined ? undefined : { tokens: percent * 1000, contextWindow: 100_000, percent },
	} as never;
}
const config = { enabled: true, checkpointPercent: 85, decisionPercent: 90 };
const event = (entries: unknown[] = []) => ({ outcome: "completed", entries, messageEntryId: "m" }) as never;

test("requests a checkpoint once per episode and never forces a turn", () => {
	assert.equal(capacityTurnEnd(event(), session([], 50), config), undefined);
	assert.equal(capacityTurnEnd(event(), session([], undefined), config), undefined);
	const result = capacityTurnEnd(event(), session([], 86), config);
	assert.ok(result);
	assert.equal("continue" in result, false);
	const [notice, state] = result.entries as { customType: string; content?: string; data?: unknown }[];
	assert.equal(notice.customType, CAPACITY_REQUEST);
	assert.match(notice.content ?? "", /checkpoint: true/);
	assert.doesNotMatch(notice.content ?? "", /continuity path/);
	assert.deepEqual(state, { type: "custom", customType: CAPACITY_STATE, data: { checkpoint: true, decision: false } });
	const latched: Entry[] = [{ id: "a", parentId: null, type: "custom", customType: CAPACITY_STATE, data: state.data }];
	assert.equal(capacityTurnEnd(event(), session(latched, 87), config), undefined);
	const decision = capacityTurnEnd(event(), session(latched, 91), config);
	assert.ok(decision);
	const [decisionNotice] = (decision.entries ?? []) as { content?: string }[];
	assert.match(decisionNotice?.content ?? "", /continuity path/);
	const compacted: Entry[] = [...latched, { id: "c", parentId: "a", type: "compaction" }];
	assert.ok(capacityTurnEnd(event(), session(compacted, 86), config), "compaction re-arms the requests");
	assert.equal(capacityTurnEnd({ outcome: "aborted", entries: [] } as never, session([], 95), config), undefined);
	assert.equal(capacityTurnEnd(event(), session([], 95), { ...config, enabled: false }), undefined);
});

test("leads Pi's automatic compaction by five points", () => {
	const threshold = piAutoThreshold({ reserveTokens: 20_000 }, { provider: "p", id: "m", contextWindow: 100_000 });
	assert.equal(threshold, 80);
	assert.equal(checkpointPercent(config, threshold), 75);
	assert.equal(piAutoThreshold({ enabled: false }, { provider: "p", id: "m", contextWindow: 100_000 }), undefined);
	assert.equal(checkpointPercent(config, undefined), 85);
	assert.ok(capacityTurnEnd(event(), session([], 76), config, threshold));
});
