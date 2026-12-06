import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { test } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import { validateFactsProgram } from "./program.ts";
import { PolicyProposeParams, validateInspectionParams } from "./tools.ts";

const proposal = compile(PolicyProposeParams);

test("documented JSON requests satisfy the current policy contracts", async () => {
	const path = new URL("./AUTHORING.md", import.meta.url);
	assert.ok((await stat(path)).size <= 128 * 1024, "documentation exceeds the example scan bound");
	const markdown = await readFile(path, "utf8");
	const exercised = new Set<string>();
	for (const block of markdown.matchAll(/^[\t ]*```json[\t ]*\r?\n([\s\S]*?)^[\t ]*```[\t ]*$/gm)) {
		const value = JSON.parse(block[1]);
		if (value.view) {
			validateInspectionParams(value);
			exercised.add("inspection");
		}
		const draft = value.view === "check" ? value.draft : value;
		if (!draft.operation) continue;
		assert.equal(proposal.check(draft), true, JSON.stringify(draft));
		exercised.add("proposal");
		if (draft.program) {
			assert.equal(validateFactsProgram(draft.program), undefined);
			exercised.add("program");
		}
	}
	assert.deepEqual(exercised, new Set(["inspection", "proposal", "program"]));
});
