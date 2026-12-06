import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { toolDisplay } from "./display.ts";
import { toolSpecs } from "./schema.ts";

test("display.ts is a pure presentation module: one export, no operational imports", async () => {
	const namespace = await import("./display.ts");
	assert.deepEqual(Object.keys(namespace).sort(), ["toolDisplay"]);
	const source = await readFile(new URL("./display.ts", import.meta.url), "utf8");
	assert.equal(/from "\.\/(index|durable)\.ts"/.test(source), false, "display.ts must not import the factory");
	assert.equal(
		/registerTool|registerCommand|events\.|emit\(/.test(source),
		false,
		"display.ts must not register or emit",
	);
});

test("toolDisplay() returns version 1 with a renderer record for every Rex tool", () => {
	const publication = toolDisplay();
	assert.equal(publication.version, 1);
	assert.deepEqual(
		publication.tools.map((tool) => tool.name),
		toolSpecs.map((spec) => spec.name),
	);
	for (const record of publication.tools) {
		assert.equal(typeof record.renderCall, "function");
		assert.equal(typeof record.renderResult, "function");
		assert.equal(record.renderShell, "default");
	}
	assert.notEqual(toolDisplay().tools, publication.tools, "each call returns a fresh record array");
});
