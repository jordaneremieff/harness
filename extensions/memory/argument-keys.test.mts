import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import type { MemoryDurableContribution, MemoryDurableContributionHost } from "./durable.ts";
import memory from "./index.ts";
import { historyMemory, MemoryRetrievalError, readMemory, searchMemory } from "./retrieval.ts";
import { isolateMachineSettings } from "./settings-fixture.mts";

isolateMachineSettings();

type PreparedTool = { name: string; prepareArguments?: (args: unknown) => unknown };
const slug = "editor-choice";
const value = `ghp_${"x".repeat(24)}`;
const cases = [
	["memory_search", { include_retired: value }, "include_retired", "includeRetired", { includeRetired: true }],
	["memory_read", { slg: value }, "slg", "slug", { slug, offset: 0, digest: "a".repeat(64) }],
	["memory_history", { slug, limt: value }, "limt", "limit", { slug, limit: 1 }],
] as const;

function refused(error: unknown, key: string, suggestion: string): true {
	assert.ok(error instanceof MemoryRetrievalError);
	assert.equal(error.code, "input");
	assert.ok(error.message.includes(JSON.stringify(key)), error.message);
	assert.ok(error.message.includes(`Did you mean ${JSON.stringify(suggestion)}?`), error.message);
	assert.ok(!error.message.includes(value));
	return true;
}

test("ordinary and Durable tool preparation refuse unknown keys before schema validation", async () => {
	const ordinary = new Map<string, PreparedTool>();
	const contributions: MemoryDurableContribution[] = [];
	memory({
		registerTool: (tool: PreparedTool) => ordinary.set(tool.name, tool),
		on: () => () => {},
		events: {
			on: () => () => {},
			emit: (channel: string, data: MemoryDurableContribution) => {
				if (channel === "durable:contribution") contributions.push(data);
			},
		},
	} as unknown as ExtensionAPI);
	const contribution = contributions[0];
	assert.ok(contribution);
	const cwd = fileURLToPath(new URL(".", import.meta.url));
	const native = await contribution.create({
		durable: Durable,
		agentDir: process.env.PI_CODING_AGENT_DIR,
		cwd,
		onClose: () => {},
	} as unknown as MemoryDurableContributionHost);
	const durable = new Map((native.tools ?? []).map((tool) => [tool.name, tool]));
	for (const tools of [ordinary, durable]) {
		for (const [name, args, key, suggestion, valid] of cases) {
			const prepare = tools.get(name)?.prepareArguments;
			assert.ok(prepare, name);
			assert.throws(
				() => prepare(args),
				(error) => refused(error, key, suggestion),
			);
			assert.equal(prepare(Object.freeze(valid)), valid);
		}
	}
});

test("direct memory calls refuse unknown keys before corpus access", async (t) => {
	const parent = mkdtempSync(join(tmpdir(), "memory-argument-keys-"));
	t.after(() => rmSync(parent, { recursive: true, force: true }));
	const root = join(parent, "uninitialised");
	const calls: Record<string, (root: string, args: never) => unknown> = {
		memory_search: searchMemory,
		memory_read: readMemory,
		memory_history: historyMemory,
	};
	for (const [name, args, key, suggestion] of cases) {
		await assert.rejects(
			async () => calls[name](root, args as never),
			(error) => refused(error, key, suggestion),
		);
	}
	await assert.rejects(searchMemory(root, JSON.parse('{"__proto__":{}}')), /unknown option: "__proto__"/);
	assert.equal(existsSync(root), false);
});
