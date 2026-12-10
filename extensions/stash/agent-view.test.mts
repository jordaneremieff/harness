import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { actionRequest, agentView, stashActions, stashFacts } from "./agent-view.ts";

const runtimeImports = (file: string) =>
	[...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(/^import (?!type)[^;]*from "([^"]+)";/gmu)].map(
		(match) => match[1],
	);

test("the view module has the agent view shape and loads only browser-safe modules", () => {
	const module = agentView();
	assert.deepEqual([module.version, module.title, typeof module.mount], [1, "Stash", "function"]);
	assert.deepEqual(runtimeImports("./agent-view.ts"), ["./view-protocol.ts"]);
	assert.deepEqual(runtimeImports("./view-protocol.ts"), []);
});

test("each lifecycle state offers only the actions the store allows", () => {
	const ops = (state: Parameters<typeof stashActions>[0]) => stashActions(state).map((action) => action.op);
	assert.deepEqual(ops("open"), ["pickup", "close", "rotate"]);
	assert.deepEqual(ops("active"), ["close", "release"]);
	assert.deepEqual(ops("closed"), ["reopen", "rotate"]);
	assert.deepEqual(ops("unknown"), []);
});

test("actions send their text: an optional note, a required outcome", () => {
	const [pickup, close] = stashActions("open");
	assert.ok(pickup && close);
	assert.deepEqual(actionRequest(pickup, "s1", "  "), { op: "pickup", id: "s1" });
	assert.deepEqual(actionRequest(pickup, "s1", "start with tests"), {
		op: "pickup",
		id: "s1",
		note: "start with tests",
	});
	assert.throws(() => actionRequest(close, "s1", " "), /Write the outcome first/u);
	assert.deepEqual(actionRequest(close, "s1", "done"), { op: "close", id: "s1", outcome: "done" });
});

test("facts name the state, creation, project, branch and tags", () => {
	const facts = stashFacts({
		meta: {
			id: "s1",
			title: "T",
			created: "not a date",
			project: "harness",
			branch: "zoom",
			tags: ["agent", "app"],
			state: "open",
		},
		path: "/x",
	});
	assert.equal(facts, "open · not a date · harness · zoom · agent, app");
});
