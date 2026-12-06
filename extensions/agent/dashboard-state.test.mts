import assert from "node:assert/strict";
import { it } from "node:test";
import { createDashboardState, agentState, dashboardSessionState } from "./dashboard-state.ts";
it("selection and drafts stay local to the primary identity across reopen", () => {
	const state = dashboardSessionState("primary-a");
	state.selected = "one";
	agentState(state, "one").draft = "kept";
	assert.equal(dashboardSessionState("primary-a"), state);
	assert.notEqual(dashboardSessionState("primary-b"), state);
});

it("new reading states show thinking and keep an explicit per-agent choice", () => {
	const state = createDashboardState();
	const existing = agentState(state, "existing").view;
	assert.equal(existing.showThinking, true);
	assert.equal(existing.expanded, false);
	existing.showThinking = false;
	assert.equal(agentState(state, "existing").view.showThinking, false);
	assert.equal(agentState(state, "new").view.showThinking, true);
});
it("tool expansion choices survive process-local dashboard close and reopen", () => {
	const state = dashboardSessionState("expansion-primary");
	const reading = agentState(state, "one").view;
	reading.toolExpanded.set("call", true);
	reading.showThinking = false;
	const reopened = dashboardSessionState("expansion-primary");
	assert.equal(agentState(reopened, "one").view, reading);
	assert.deepEqual([...reading.toolExpanded], [["call", true]]);
	assert.equal(reading.showThinking, false);
	assert.equal(agentState(reopened, "other").view.toolExpanded.size, 0);
});
