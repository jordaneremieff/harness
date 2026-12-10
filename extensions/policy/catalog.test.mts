import assert from "node:assert/strict";
import { test } from "node:test";
import { PACKAGE_CATALOG } from "./catalog.ts";
import { compileRule } from "./compiler.ts";
import { planInput } from "./program.ts";
import type { RuleRecord } from "./rule.ts";

function installed(id: string): RuleRecord {
	const row = PACKAGE_CATALOG.find((entry) => entry.id === id);
	assert.ok(row, id);
	return {
		id,
		source: { kind: "package" },
		matcher: row.matcher,
		definition: { ...row, state: "active" },
		matcherAvailable: true,
		staleOverride: false,
	};
}

test("installed argument guard refuses only known-invalid final arguments", () => {
	const rules = [compileRule(installed("arguments.schema"))];
	const schema = {
		type: "object",
		properties: { count: { type: "integer" } },
		required: ["count"],
		additionalProperties: false,
	};
	assert.equal(planInput(rules, { count: 2 }, { tool: "sample", schema }).denied, false);
	const invalid = planInput(rules, { count: "two" }, { tool: "sample", schema });
	assert.equal(invalid.denied, true);
	assert.deepEqual(invalid.candidate, { count: "two" });
	assert.equal(invalid.evaluations[0].inputView, "effective");
	const unavailable = planInput(rules, { count: "two" }, { tool: "sample" });
	assert.equal(unavailable.denied, false);
	assert.equal(unavailable.evaluations[0].truth, "unknown");
});
