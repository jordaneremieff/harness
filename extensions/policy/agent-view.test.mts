import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { activityLines, agentView, policyRows } from "./agent-view.ts";

const runtimeImports = (file: string) =>
	[...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(/^import (?!type)[^;]*from "([^"]+)";/gmu)].map(
		(match) => match[1],
	);

test("the view module has the agent view shape and loads only browser-safe modules", () => {
	const module = agentView();
	assert.deepEqual([module.version, module.title, typeof module.mount], [1, "Policy", "function"]);
	assert.deepEqual(runtimeImports("./agent-view.ts"), ["./view-protocol.ts"]);
	assert.deepEqual(runtimeImports("./view-protocol.ts"), []);
});

const record = (purpose: string, extra: Record<string, unknown> = {}) => ({
	source: { kind: "package" },
	definition: { purpose, state: "active", effect: "block", revision: "r1", note: "", authority: {} },
	matcherAvailable: true,
	staleOverride: false,
	...extra,
});

test("rule rows sort by id and name state, provenance, effect and fires", () => {
	const rows = policyRows({
		snapshot: {
			records: [
				["b-rule", record("Keep output bounded")],
				["a-rule", record("Never force-push", { override: { state: "disabled", reason: "x" } })],
				["c-rule", record("", { matcherAvailable: false })],
			],
			pending: [],
			data: [],
			health: { status: "ok" },
		},
		fireSummary: { fires: [["b-rule", 3]], firesByModel: [], partial: true },
	} as never);
	assert.deepEqual(
		rows.map((row) => [row.id, row.state, row.tone]),
		[
			["a-rule", "disabled", "warn"],
			["b-rule", "active", "ok"],
			["c-rule", "active", "err"],
		],
	);
	assert.equal(rows[1]?.meta, "b-rule · package · block · 3 fires (partial)");
	assert.equal(rows[2]?.title, "c-rule");
	assert.match(rows[0]?.meta ?? "", /overridden/u);
});

test("activity lists newest first with its outcome", () => {
	const lines = activityLines({
		activity: {
			records: [
				{ at: "t1", tool: "bash", classes: [], blocked: true, error: false, model: null },
				{ at: "t2", tool: "read", classes: ["file"], blocked: false, error: false, model: "m" },
			],
			partial: false,
			byteLimited: false,
			recordLimited: false,
			bytesRead: 1,
		},
	} as never);
	assert.deepEqual(lines, ["t2 · read · allowed · file · m", "t1 · bash · blocked"]);
});
