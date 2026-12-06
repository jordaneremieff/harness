import assert from "node:assert/strict";
import { test } from "node:test";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { type Raw, resolveRef, validateValue } from "./json-schema.ts";
import { loadPiSchema, parseReference } from "./pi-schema.ts";

test("the installed schema becomes form descriptors without dropping a property", () => {
	const schema = loadPiSchema(getPackageDir());
	const top = Object.keys(schema.root.properties as object);
	for (const key of top)
		assert.ok(
			schema.leaves.some((leaf) => leaf.path[0] === key),
			`${key} has an entry`,
		);
	const quiet = schema.leaves.find((leaf) => leaf.path.join(".") === "quietStartup");
	assert.deepEqual(quiet?.value, {
		type: "union",
		options: [{ type: "boolean" }, { type: "enum", choices: ["header"] }],
	});
	const skills = schema.leaves.find((leaf) => leaf.path.join(".") === "skills");
	assert.deepEqual(skills?.value, { type: "array", items: { type: "string" } });
	const mermaid = schema.leaves.find((leaf) => leaf.path.join(".") === "markdown.mermaid");
	assert.deepEqual(mermaid?.value, { type: "enum", choices: ["off", "final", "streaming"] });
	assert.equal(schema.leaves.find((leaf) => leaf.path.join(".") === "cacheWarming")?.globalOnly, true);
	for (const name of ["extensions", "skills"])
		assert.equal(schema.leaves.find((leaf) => leaf.path.join(".") === name)?.combined, true, name);
	const docs = ["lastChangelogVersion", "thinkingBudgets.low"].map(
		(name) => schema.leaves.find((leaf) => leaf.path.join(".") === name)?.documented,
	);
	assert.deepEqual(docs, [false, true]);
});

test("values are checked against the selected installation's schema", () => {
	const schema = loadPiSchema(getPackageDir());
	const node = (path: string[]) => {
		const leaf = schema.leaves.find((leaf) => leaf.path.join(".") === path.join("."));
		assert.ok(leaf);
		return leaf.schema;
	};
	assert.deepEqual(validateValue(schema.root, node(["httpIdleTimeoutMs"]), "disabled", "x"), []);
	assert.deepEqual(validateValue(schema.root, node(["httpIdleTimeoutMs"]), 1000, "x"), []);
	assert.equal(validateValue(schema.root, node(["httpIdleTimeoutMs"]), -1, "x").length > 0, true);
	assert.deepEqual(validateValue(schema.root, node(["modelThinkingLevels"]), { "anthropic/claude": "high" }, "x"), []);
	assert.match(validateValue(schema.root, node(["modelThinkingLevels"]), { "a/b": "loud" }, "x").join(" "), /one of/);
	assert.match(validateValue(schema.root, node(["packages"]), [{ autoload: false }], "x").join(" "), /does not match/);
	assert.deepEqual(
		validateValue(schema.root, node(["packages"]), ["npm:pkg", { source: "git:x", autoload: false }], "x"),
		[],
	);
	const members = node(["modelThinkingLevels"]).patternProperties as Record<string, Raw>;
	const member = Object.entries(members).find(([pattern]) => new RegExp(pattern).test("openai/gpt"))?.[1];
	assert.ok(member);
	const thinkingLevels = resolveRef(schema.root, member).enum;
	assert.ok(Array.isArray(thinkingLevels) && thinkingLevels.includes("high"));
});

test("the settings reference supplies sections, defaults and descriptions", () => {
	const rows = parseReference(
		[
			"## Model and thinking",
			"| Setting | Type | Default | Description |",
			"|---|---|---|---|",
			"| `defaultModel` | string | Automatic | Startup model ID. |",
			"### Compaction",
			"| `compaction.enabled` | boolean | `true` | Enable automatic compaction. Uses `a \\| b` forms. |",
		].join("\n"),
	);
	assert.deepEqual(rows.get("defaultModel"), {
		section: "Model and thinking",
		defaultText: "Automatic",
		description: "Startup model ID.",
	});
	assert.equal(rows.get("compaction.enabled")?.section, "Compaction");
	assert.match(rows.get("compaction.enabled")?.description ?? "", /a \| b/);
});
