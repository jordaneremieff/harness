import assert from "node:assert/strict";
import { it } from "node:test";
import { toolDisplay } from "./display.ts";

const NAMES = [
	"stash_write",
	"stash_preview",
	"stash_list",
	"stash_read",
	"stash_edit",
	"stash_complete",
	"stash_rotate",
];

it("toolDisplay() returns version 1 with function renderers for every stash tool", () => {
	const publication = toolDisplay();
	assert.equal(publication.version, 1);
	assert.deepEqual(
		publication.tools.map((tool) => tool.name),
		NAMES,
	);
	for (const record of publication.tools) {
		assert.equal(typeof record.renderCall, "function");
		assert.equal(typeof record.renderResult, "function");
		assert.deepEqual(Object.keys(record).sort(), ["name", "renderCall", "renderResult"]);
	}
});
