import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { agentView, clipboardRows, restoreOutcome } from "./agent-view.ts";
import { clipboardContribution } from "./durable.ts";

test("the contribution names its agent view and the command that serves it", () => {
	const contribution = clipboardContribution("/owner/index.ts", { emit() {}, on: () => () => {} } as never, () => {});
	assert.deepEqual(contribution.view, {
		version: 1,
		title: "Clipboard",
		entry: "./agent-view.ts",
		export: "agentView",
		command: "clipboard",
	});
	assert.ok(contribution.commands.some((command) => command.name === "clipboard"));
	assert.equal("panel" in contribution || "display" in contribution, false);
});

test("the view module has the agent view shape, imports only browser-safe modules and has no effect at load", () => {
	const module = agentView();
	assert.equal(module.version, 1);
	assert.equal(module.title, "Clipboard");
	assert.equal(typeof module.mount, "function");
	const runtime = [
		...readFileSync(new URL("./agent-view.ts", import.meta.url), "utf8").matchAll(
			/^import (?!type)[^;]*from "([^"]+)";/gmu,
		),
	].map((match) => match[1]);
	assert.deepEqual(runtime, ["./view-protocol.ts"]);
	assert.doesNotMatch(readFileSync(new URL("./view-protocol.ts", import.meta.url), "utf8"), /^import (?!type)/mu);
});

test("rows name recent entries and search matches by their archive identity", () => {
	const entry = {
		id: "e1",
		timestamp: "2026-03-04T05:06:07Z",
		preview: "first body↵second",
		content: "x",
		lines: 2,
		chars: 22,
		archiveDate: "2026-03-04",
	};
	const recent = clipboardRows({ op: "recent", entries: [entry], hasMore: false });
	assert.equal(recent[0]?.id, "e1");
	assert.equal(recent[0]?.archiveDate, "2026-03-04");
	assert.equal(recent[0]?.title, "first body↵second");
	assert.match(recent[0]?.meta ?? "", /2 lines · 22 chars$/);
	const search = clipboardRows({
		op: "search",
		page: {
			matches: [
				{
					id: "e2",
					date: "2026-03-05",
					timestamp: "2026-03-05T00:00:00Z",
					lines: 1,
					chars: 3,
					match: { field: "label", offset: 0, excerpt: "abc" },
				},
			],
			nextCursor: null,
			hasMore: false,
			stop: "end",
			scan: { directoryEntries: 1, archives: 1, files: 1, bytes: 1, records: 1, malformed: 0, oversized: 0 },
		},
	} as never);
	assert.deepEqual([search[0]?.id, search[0]?.archiveDate, search[0]?.title], ["e2", "2026-03-05", "abc"]);
	assert.match(search[0]?.meta ?? "", /matched label$/);
});

test("a restore names its effect or the owner's reason", () => {
	assert.deepEqual(restoreOutcome({ op: "restore", ok: true }), {
		text: "Restored to the host's clipboard.",
		kind: "success",
	});
	assert.deepEqual(restoreOutcome({ op: "restore", ok: false, error: "pbcopy failed" }), {
		text: "pbcopy failed",
		kind: "error",
	});
});
