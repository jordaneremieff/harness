import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { accessErrorText, agentView, matchingEntries } from "./agent-view.ts";

const runtimeImports = (file: string) =>
	[...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(/^import (?!type)[^;]*from "([^"]+)";/gmu)].map(
		(match) => match[1],
	);

test("the view module has the agent view shape and loads only browser-safe modules", () => {
	const module = agentView();
	assert.deepEqual([module.version, module.title, typeof module.mount], [1, "Pillars", "function"]);
	assert.deepEqual(runtimeImports("./agent-view.ts"), ["./view-protocol.ts"]);
	assert.deepEqual(runtimeImports("./view-protocol.ts"), []);
});

test("find keeps entries that hold every word in title, resource, type or index", () => {
	const entries = [
		{ resource: "governance", title: "Governance", type: "meta", index: "How the corpus applies" },
		{ resource: "verify", title: "Verification", type: "pillar", index: "Prove the change works" },
	];
	assert.deepEqual(
		matchingEntries(entries, "pillar prove").map((entry) => entry.resource),
		["verify"],
	);
	assert.equal(matchingEntries(entries, "").length, 2);
});

test("unreadable pages explain themselves", () => {
	assert.match(accessErrorText({ schema: "pillars-source-error", code: "source_changed" }), /changed/u);
	assert.equal(accessErrorText({ schema: "pillars-source-error", code: "invalid_input", message: "bad" }), "bad");
});
