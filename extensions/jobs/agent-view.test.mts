import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { agentView, cancellable, jobFacts, jobTone, mergeJobs } from "./agent-view.ts";
import { displayText } from "./view-protocol.ts";

const runtimeImports = (file: string) =>
	[...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(/^import (?!type)[^;]*from "([^"]+)";/gmu)].map(
		(match) => match[1],
	);

test("the view module has the agent view shape and loads only browser-safe modules", () => {
	const module = agentView();
	assert.deepEqual([module.version, module.title, typeof module.mount], [1, "Jobs", "function"]);
	assert.deepEqual(runtimeImports("./agent-view.ts"), ["./view-protocol.ts"]);
	assert.deepEqual(runtimeImports("./view-protocol.ts"), []);
	assert.doesNotMatch(readFileSync(new URL("./view-protocol.ts", import.meta.url), "utf8"), /\bBuffer\b/u);
});

test("job states, facts and Cancel follow the job", () => {
	const job = { id: 4, state: "Running" as const, command: "npm test", startedAt: 1000, cwd: "/work" };
	assert.equal(jobTone("Running"), "accent");
	assert.equal(jobTone("Succeeded"), "ok");
	assert.equal(jobTone("Timed out"), "warn");
	assert.equal(jobTone("Lost"), "err");
	assert.equal(jobFacts(job, 6000), "#4 · running 5s · /work");
	assert.equal(jobFacts({ ...job, state: "Failed", endedAt: 3000, exitCode: 1 }, 9000), "#4 · ran 2s · exit 1 · /work");
	assert.equal(cancellable(job), true);
	assert.equal(cancellable({ ...job, state: "Stopping" }), false);
});

test("an older page appends unseen jobs and a fresh page replaces", () => {
	const a = { id: 1, state: "Succeeded" as const, command: "a" };
	const b = { id: 2, state: "Failed" as const, command: "b" };
	assert.deepEqual(mergeJobs([a], { jobs: [a, b], observedAt: 1 }, true), [a, b]);
	assert.deepEqual(mergeJobs([a], { jobs: [b], observedAt: 1 }, false), [b]);
});

test("shown text loses terminal sequences and control characters but keeps lines and tabs", () => {
	assert.equal(displayText("\u001b[31mred\u001b[0m\tok\nnext\u0007\u200b"), "red\tok\nnext");
});
