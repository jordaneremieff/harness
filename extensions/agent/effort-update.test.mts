import assert from "node:assert/strict";
import { it } from "node:test";
import {
	type BranchAwareness,
	branchAwareness,
	EFFORT_BASELINE_ENTRY,
	EFFORT_UPDATE_MESSAGE,
	ordinaryEffortRun,
} from "./effort-baseline.ts";
import {
	applyChanges,
	EFFORT_STALE_BYTES,
	EFFORT_UPDATE_BUDGET,
	EFFORT_UPDATE_BYTES,
	type EffortPromptRow,
	effortDelta,
	effortRowKey,
	formatEffortStale,
	formatEffortUpdate,
	seenInSection,
	seenOf,
} from "./effort-update.ts";

const effort = (id: string, extra: Record<string, unknown> = {}): EffortPromptRow => ({
	key: effortRowKey("Related effort", id),
	label: "Related effort",
	value: { id, cwd: "/work", ...extra },
});
const thread = (id: string, title = "Coordination"): EffortPromptRow => ({
	key: effortRowKey("Active thread", id),
	label: "Active thread",
	value: { id, title, purpose: "Shared work" },
});
const section = (rows: EffortPromptRow[]) =>
	["Header line.", ...rows.map((row) => `${row.label}: ${JSON.stringify(row.value)}`), "Pointer."].join("\n");

it("reports added, replaced and removed rows, and nothing when the model already has the rows", () => {
	const before = [effort("a"), effort("b"), thread("s/1")];
	const seen = seenOf(before);
	assert.equal(effortDelta(seen, before), undefined);
	const after = [effort("a", { sessionName: "renamed" }), effort("c"), thread("s/1")];
	const delta = effortDelta(seen, after);
	assert.deepEqual(
		delta?.rows.map((row) => row.key),
		["effort:a", "effort:c"],
	);
	assert.deepEqual(delta?.removed, [{ key: "effort:b", label: "Related effort", id: "b" }]);
	assert.ok(delta);
	const update = formatEffortUpdate(delta);
	assert.ok(update);
	assert.match(update.text, /^<agent-efforts-update>\n/u);
	assert.match(update.text, /Related effort: \{"id":"a","cwd":"\/work","sessionName":"renamed"\}/u);
	assert.match(update.text, /Related effort removed: \{"id":"b"\}/u);
	assert.equal(update.bytes, Buffer.byteLength(update.text));
	assert.deepEqual(applyChanges(seen, [update.change]), seenOf(after), "the change brings the model to the rows");
});

it("refuses an update larger than its byte bound and closes the window with one notice", () => {
	const rows = Array.from({ length: 40 }, (_, index) => effort(`e${index}`, { purposeClaim: "x".repeat(200) }));
	const delta = effortDelta({}, rows);
	assert.ok(delta);
	assert.equal(formatEffortUpdate(delta), undefined);
	assert.ok(Buffer.byteLength(JSON.stringify(rows)) > EFFORT_UPDATE_BYTES);
	const stale = formatEffortStale();
	assert.match(stale.text, /^<agent-efforts-update>\n/u);
	assert.match(stale.text, /agent_intent read/u);
	assert.match(stale.text, /out of date/u);
	assert.equal(stale.bytes, Buffer.byteLength(stale.text));
	assert.equal(stale.bytes, EFFORT_STALE_BYTES);
	assert.deepEqual(stale.change, { set: {}, removed: [] }, "the notice claims no row was sent");
	assert.deepEqual(applyChanges(seenOf([effort("old")]), [stale.change]), seenOf([effort("old")]));
});

it("reads the exact rows of a rendered section, including shortened rows", () => {
	const rows = [effort("a"), thread("s/1"), { ...effort("b"), value: { id: "b", intentOmitted: true } }];
	const text = `${section(rows)}\nRelated effort: {broken`;
	assert.deepEqual(seenInSection(text), seenOf(rows));
});

it("separates coverage, display limits and liveness from confirmed removals", () => {
	const seen = seenOf([effort("outside"), effort("hidden"), effort("unconfirmed"), thread("s/1")]);
	const delta = effortDelta(seen, [], {
		coverage: {
			presenceComplete: true,
			threadsComplete: false,
			omitted: new Map([
				["effort:hidden", "bounded display"],
				["effort:unconfirmed", "liveness unconfirmed"],
			]),
		},
	});
	assert.ok(delta);
	const update = formatEffortUpdate(delta);
	assert.ok(update);
	assert.match(update.text, /Related effort removed: \{"id":"outside"\}/u);
	assert.match(update.text, /Related effort not shown: \{"id":"hidden","reason":"bounded display"\}/u);
	assert.match(update.text, /Related effort not shown: \{"id":"unconfirmed","reason":"liveness unconfirmed"\}/u);
	assert.match(update.text, /Active thread not shown: \{"id":"s\/1","reason":"partial read"\}/u);
	assert.deepEqual(applyChanges(seen, [update.change]), {});
	assert.equal(effortDelta(seen, [], { only: "Local main" }), undefined);
});

type Entry = { id: string; parentId: string | null } & Record<string, unknown>;
function branch(entries: Entry[]) {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	return {
		getLeafId: () => entries.at(-1)?.id ?? null,
		getEntry: (id: string) => byId.get(id) as never,
	};
}
function chain(...items: Record<string, unknown>[]): Entry[] {
	return items.map((item, index) => ({ id: `e${index}`, parentId: index === 0 ? null : `e${index - 1}`, ...item }));
}
const message = { type: "message", message: { role: "user", content: "work" } };
const baselineEntry = (rows: EffortPromptRow[]) => ({
	type: "custom",
	customType: EFFORT_BASELINE_ENTRY,
	data: { version: 1, text: section(rows), seen: seenOf(rows) },
});
const updateEntry = (rows: EffortPromptRow[], removed: string[] = [], closed = false) => ({
	type: "custom_message",
	customType: EFFORT_UPDATE_MESSAGE,
	display: false,
	details: closed
		? { version: 1, set: {}, removed: [], bytes: EFFORT_STALE_BYTES }
		: { version: 1, set: seenOf(rows), removed, bytes: 100 },
});

it("derives what the model has from the branch's newest baseline and the updates its context holds", () => {
	const base = [effort("a")];
	assert.equal(branchAwareness(branch(chain(message))), undefined, "a branch without a baseline has none");
	const plain = branchAwareness(branch(chain(baselineEntry(base), message)));
	assert.deepEqual(plain, { text: section(base), seen: seenOf(base), bytes: 0, stale: false, compacted: false });
	const updated = branchAwareness(
		branch(chain(baselineEntry(base), message, updateEntry([effort("b")]), message, updateEntry([], ["effort:a"]))),
	);
	assert.deepEqual(updated?.seen, seenOf([effort("b")]));
	assert.equal(updated?.bytes, 200);
	assert.equal(updated?.text, section(base), "updates never change the section text");
	const closed = branchAwareness(branch(chain(baselineEntry(base), message, updateEntry([], [], true))));
	assert.equal(closed?.stale, true, "an empty change closes the window's updates");
	assert.deepEqual(closed?.seen, seenOf(base), "the closed notice claims no row was sent");
	const removedOnly = branchAwareness(branch(chain(baselineEntry(base), updateEntry([], ["effort:a"]))));
	assert.equal(removedOnly?.stale, false, "a removal is a regular update");
	const malformed = { ...updateEntry([effort("z")]), details: { version: 2 } };
	assert.deepEqual(branchAwareness(branch(chain(baselineEntry(base), malformed)))?.seen, seenOf(base));
});

it("drops the changes of updates that a compaction summarized away and marks a new window", () => {
	const base = [effort("a")];
	const entries = chain(baselineEntry(base), updateEntry([effort("b")]), message, updateEntry([effort("c")]), message);
	entries.push({ id: "c1", parentId: "e4", type: "compaction", firstKeptEntryId: "e3", summary: "summary" });
	entries.push({ id: "after", parentId: "c1", ...updateEntry([effort("d")]) });
	const state = branchAwareness(branch(entries));
	assert.deepEqual(state?.seen, seenOf([effort("a"), effort("c"), effort("d")]), "b left the context");
	assert.equal(state?.bytes, 200);
	assert.equal(state?.compacted, true, "the compaction opens the next window");
	assert.equal(state?.text, section(base), "finding the compaction does not change the text");

	const refreshed = chain(baselineEntry(base), message);
	refreshed.push({ id: "c1", parentId: "e1", type: "compaction", firstKeptEntryId: "e0", summary: "summary" });
	refreshed.push({ id: "next", parentId: "c1", ...baselineEntry([effort("z")]) });
	const after = branchAwareness(branch(refreshed));
	assert.equal(after?.text, section([effort("z")]), "a baseline after the compaction is the new window");
	assert.equal(after?.compacted, false);
});

it("keeps the section inside a window and closes updates instead of replacing it", () => {
	const rows = [effort("a")];
	const prompt = { text: section(rows), rows };
	const first = ordinaryEffortRun(undefined, prompt);
	assert.equal(first.section, prompt.text);
	assert.deepEqual(first.baseline, { version: 1, text: prompt.text, seen: seenOf(rows) });
	assert.equal(first.update, undefined);
	const current: BranchAwareness = { text: prompt.text, seen: seenOf(rows), bytes: 0, stale: false, compacted: false };
	assert.deepEqual(ordinaryEffortRun(current, prompt), { section: prompt.text }, "nothing changed");
	assert.deepEqual(ordinaryEffortRun(current, undefined), { section: prompt.text }, "a failed later read keeps it");
	const next = [effort("a"), effort("b")];
	const changed = ordinaryEffortRun(current, { text: section(next), rows: next });
	assert.equal(changed.section, prompt.text, "the section keeps its bytes");
	assert.equal(changed.baseline, undefined);
	assert.equal(changed.update?.display, false);
	assert.equal(changed.update?.customType, EFFORT_UPDATE_MESSAGE);
	assert.deepEqual(changed.update?.details.set, seenOf([effort("b")]));

	const updateBytes = changed.update?.details.bytes ?? 0;
	const boundary = EFFORT_UPDATE_BUDGET - EFFORT_STALE_BYTES - updateBytes;
	const reserved = ordinaryEffortRun({ ...current, bytes: boundary }, { text: section(next), rows: next });
	assert.deepEqual(
		reserved.update?.details.set,
		seenOf([effort("b")]),
		"a normal update leaves room for the closing notice",
	);
	const tight = ordinaryEffortRun({ ...current, bytes: boundary + 1 }, { text: section(next), rows: next });
	assert.deepEqual(tight.update?.details.set, {}, "the closing notice keeps the window inside its budget");
	assert.deepEqual(tight.update?.details.removed, []);

	const spent = ordinaryEffortRun({ ...current, bytes: 16 * 1024 - 10 }, { text: section(next), rows: next });
	assert.equal(spent.section, prompt.text, "past the budget the section is kept");
	assert.equal(spent.baseline, undefined);
	assert.deepEqual(spent.update?.details, { version: 1, set: {}, removed: [], bytes: EFFORT_STALE_BYTES });
	assert.match(spent.update?.content ?? "", /agent_intent read/u);

	const closed: BranchAwareness = { ...current, seen: seenOf(next), stale: true, bytes: 16 * 1024 };
	assert.deepEqual(
		ordinaryEffortRun(closed, { text: section([...next, effort("c")]), rows: [...next, effort("c")] }),
		{ section: prompt.text },
		"a closed window sends no more notices",
	);
	const oversizedRows = Array.from({ length: 40 }, (_, index) =>
		effort(`e${index}`, { purposeClaim: "x".repeat(200) }),
	);
	const oversized = ordinaryEffortRun(current, { text: section(oversizedRows), rows: oversizedRows });
	assert.equal(oversized.section, prompt.text, "a change larger than one update keeps the section");
	assert.deepEqual(oversized.update?.details.set, {});
});

it("accepts a legacy baseline without treating a digest alone as proof of a prior display", () => {
	const shown = effort("shown");
	const hidden = effort("hidden");
	const entry = baselineEntry([shown]);
	entry.data.seen = seenOf([shown, hidden]);
	const current = branchAwareness(branch(chain(entry, message)));
	assert.ok(current);
	const gone = ordinaryEffortRun(current, { text: section([]), rows: [] });
	assert.match(gone.update?.content ?? "", /Related effort removed: \{"id":"shown"\}/u);
	assert.match(
		gone.update?.content ?? "",
		/Related effort not shown: \{"id":"hidden","reason":"prior display unverified"\}/u,
	);
	const changed = effort("hidden", { sessionName: "renamed" });
	const visible = ordinaryEffortRun(current, { text: section([shown, changed]), rows: [shown, changed] });
	assert.match(visible.update?.content ?? "", /Related effort: \{"id":"hidden"/u);
});

for (const prior of ["omitted", "shortened"] as const) {
	it(`shows the full row once when a v1 baseline stored its digest but ${prior} the row`, () => {
		const full = effort("peer", { purposeClaim: "Plan" });
		const short = { ...full, value: { id: "peer", intentOmitted: true } };
		const rows = prior === "omitted" ? [] : [short];
		const entry = baselineEntry(rows);
		entry.data.seen = seenOf([full]);
		const open = chain(entry, message);
		const current = branchAwareness(branch(open));
		assert.ok(current);
		const unchanged = ordinaryEffortRun(current, { text: section(rows), rows });
		if (prior === "shortened") assert.equal(unchanged.update, undefined);
		else assert.deepEqual(unchanged.update?.details.set ?? {}, {});
		const prompt = { text: section([full]), rows: [full] };
		const run = ordinaryEffortRun(current, prompt);
		assert.equal(run.section, entry.data.text);
		assert.match(run.update?.content ?? "", /Related effort: \{"id":"peer","cwd":"\/work","purposeClaim":"Plan"\}/u);
		assert.deepEqual(run.update?.details.set, seenOf([full]));
		if (prior === "omitted") assert.match(run.update?.content ?? "", /prior display is unverified/u);
		open.push({ id: "update", parentId: "e1", type: "custom_message", ...run.update });
		const resumed = branchAwareness(branch(open));
		assert.equal(ordinaryEffortRun(resumed, prompt).update, undefined);
	});
}

it("opens the next window at a compaction, not on a change inside one", () => {
	const rows = [effort("a")];
	const current: BranchAwareness = {
		text: section(rows),
		seen: seenOf(rows),
		bytes: 0,
		stale: true,
		compacted: true,
	};
	const fresh = [effort("a"), effort("b")];
	const run = ordinaryEffortRun(current, { text: section(fresh), rows: fresh });
	assert.equal(run.section, section(fresh));
	assert.deepEqual(run.baseline?.seen, seenOf(fresh));
	assert.equal(run.update, undefined, "a compaction refreshes the whole section once");
});

it("records the compaction boundary when the refresh read fails", () => {
	const rows = [effort("a")];
	const current: BranchAwareness = {
		text: section(rows),
		seen: seenOf(rows),
		bytes: 0,
		stale: false,
		compacted: true,
	};
	const failed = ordinaryEffortRun(current, undefined);
	assert.equal(failed.section, current.text, "the section text does not change");
	assert.deepEqual(
		failed.baseline,
		{ version: 1, text: current.text, seen: current.seen },
		"the current text becomes the new window's baseline",
	);
	// With the boundary recorded, the next working read is an update against the same text.
	const recorded: BranchAwareness = { ...current, compacted: false };
	const next = [effort("a"), effort("b")];
	const recovered = ordinaryEffortRun(recorded, { text: section(next), rows: next });
	assert.equal(recovered.section, current.text);
	assert.deepEqual(recovered.update?.details.set, seenOf([effort("b")]));
});

it("uses actual retained updates across a failed compaction refresh and not the updates it dropped", () => {
	const original = effort("peer", { purposeClaim: "Original" });
	const removed = effort("removed");
	const dropped = effort("dropped");
	const added = effort("added");
	const revised = effort("peer", { purposeClaim: "Revised" });
	const entries = chain(
		baselineEntry([original, removed]),
		updateEntry([dropped]),
		message,
		updateEntry([added, revised], [removed.key]),
		message,
		{ type: "compaction", firstKeptEntryId: "e3", summary: "summary" },
	);
	const atHead = branchAwareness(branch(entries));
	assert.ok(atHead?.compacted);
	const failed = ordinaryEffortRun(atHead, undefined);
	assert.deepEqual(failed.baseline?.seen, seenOf([added, revised]));
	entries.push({ id: "restated", parentId: "e5", ...baselineEntry([]), data: failed.baseline });
	const after = branchAwareness(branch(entries));
	assert.ok(after && !after.compacted);
	assert.equal(ordinaryEffortRun(after, { text: section([revised, added]), rows: [revised, added] }).update, undefined);
	const next = ordinaryEffortRun(after, { text: section([original, dropped]), rows: [original, dropped] });
	assert.deepEqual(
		next.update?.details.set,
		seenOf([original, dropped]),
		"revert a revised row and show a dropped update again",
	);
	assert.deepEqual(next.update?.details.removed, [added.key]);
	assert.match(
		next.update?.content ?? "",
		/Related effort removed: \{"id":"added"\}/u,
		"a retained set proves prior display",
	);
});
