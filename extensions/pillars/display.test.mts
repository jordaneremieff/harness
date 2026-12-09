import assert from "node:assert/strict";
import { it } from "node:test";
import { toolDisplay } from "./display.ts";

it("toolDisplay() returns version 1 with the two tool renderer records", () => {
	const publication = toolDisplay();
	assert.equal(publication.version, 1);
	assert.deepEqual(
		publication.tools.map((tool) => tool.name),
		["pillars", "pillars_usage"],
	);
	for (const record of publication.tools) {
		assert.equal(typeof record.renderCall, "function");
		assert.equal(typeof record.renderResult, "function");
		assert.deepEqual(Object.keys(record).sort(), ["name", "renderCall", "renderResult"]);
	}
	assert.notEqual(toolDisplay().tools, publication.tools, "each call returns a fresh record array");
});
