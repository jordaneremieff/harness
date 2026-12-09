import assert from "node:assert/strict";
import { it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	attentionReason,
	dashboardRecords,
	groupRows,
	modelLabel,
	readableError,
	recoveryHint,
	rosterGroup,
} from "./dashboard-roster.ts";
import { row, theme } from "./dashboard-test-fixture.mts";

it("roster order follows recent activity across states and breaks ties by identity", () => {
	const rows = [
		row("done", { state: "done", modifiedAt: 4 }),
		row("failed", { state: "failed", error: "failure", modifiedAt: 1 }),
		row("working", { modifiedAt: 2 }),
		row("stopped", { state: "stopped", modifiedAt: 2 }),
	];
	assert.deepEqual(
		dashboardRecords(rows, "").map((item) => item.id),
		["done", "stopped", "working", "failed"],
	);
	assert.equal(dashboardRecords(rows, "test model").length, 4);
});
it("provider errors read as plain words", () => {
	assert.equal(
		readableError('429: {"code":"1308","message":"Usage limit reached for 5 hour."}'),
		"429 Usage limit reached for 5 hour.",
	);
	assert.equal(readableError('{"error":{"message":"Overloaded"}}'), "Overloaded");
	assert.equal(readableError("plain failure"), "plain failure");
	assert.equal(readableError("400: {not json}"), "400: {not json}");
	assert.equal(
		readableError('xai API error (403): 403 "No credits available'),
		"xai API error 403: No credits available",
	);
	assert.equal(
		attentionReason(row("x", { state: "failed", error: '429: {"message":"Usage limit"}' })),
		"429 Usage limit",
	);
});

it("section membership uses active state and the last-day boundary", () => {
	const now = 2 * 86400000;
	assert.equal(rosterGroup(row("work", { modifiedAt: 0 }), now), "working");
	assert.equal(rosterGroup(row("start", { state: "starting", modifiedAt: 0 }), now), "working");
	assert.equal(rosterGroup(row("recent", { state: "idle", modifiedAt: now - 86400000 + 1 }), now), "recent");
	assert.equal(rosterGroup(row("earlier", { state: "done", modifiedAt: now - 86400000 }), now), "earlier");
});
it("grouping preserves section order across refreshes and moves changed states", () => {
	const now = 2 * 86400000;
	const rows = [
		row("first", { modifiedAt: 1 }),
		row("second", { modifiedAt: 2 }),
		row("recent", { state: "idle", modifiedAt: now }),
		row("earlier", { state: "done", modifiedAt: 0 }),
	];
	const ids = (items: typeof rows) => groupRows(items, now).map((item) => item.id);
	assert.deepEqual(ids(rows), ["first", "second", "recent", "earlier"]);
	assert.deepEqual(ids(rows.map((item) => (item.id === "second" ? { ...item, modifiedAt: now } : item))), [
		"first",
		"second",
		"recent",
		"earlier",
	]);
	assert.deepEqual(
		ids(rows.map((item) => (item.id === "first" ? { ...item, state: "done", modifiedAt: now } : item))),
		["second", "first", "recent", "earlier"],
	);
});
it("model labels preserve provider identity and a supported thinking level", () => {
	assert.equal(modelLabel(row(), theme, 60), "test/model [high]");
	assert.equal(
		modelLabel(row(), theme, 60, () => false),
		"test/model",
	);
	assert.equal(modelLabel(row("unknown", { model: undefined }), theme, 60), "model unknown");
	assert.equal(
		modelLabel(row("invalid", { model: { provider: "test", modelId: "model", thinkingLevel: "invalid" } }), theme, 60),
		"test/model",
	);
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
		const item = row("one", { model: { provider: "provider", modelId: "long-model-identity", thinkingLevel: level } });
		const label = modelLabel(item, theme, 20);
		assert.ok(label.endsWith(` [${level}]`));
		assert.match(label, /…/);
		assert.ok(visibleWidth(label) <= 20);
	}
});

it("working agents and ordinary replies do not suggest recovery", () => {
	assert.equal(recoveryHint(row("working", { attention: "provider-blocked" })), undefined);
	assert.equal(recoveryHint(row("idle", { state: "idle", latestReply: "Ready" })), undefined);
});
