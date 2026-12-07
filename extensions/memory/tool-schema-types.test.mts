import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { createMemoryContribution } from "./durable.ts";
import memory from "./index.ts";
import { memoryToolArguments } from "./tool-contract.ts";

interface DeclaredTool {
	readonly name: string;
	readonly parameters: unknown;
}

/**
 * Some providers reject a tool schema whose parameters root is not `type: "object"`
 * or whose property schema has no `type` (for example a bare enum, const union, or
 * anyOf). Every model-facing memory tool, on both the ordinary and the native
 * surface, must declare types throughout its parameters.
 */
function untypedNodes(node: unknown, path: string, out: string[]): void {
	if (node === null || typeof node !== "object") return;
	const schema = node as Record<string, unknown>;
	if (schema.type === undefined) out.push(path || "(root)");
	for (const [name, child] of Object.entries((schema.properties ?? {}) as Record<string, unknown>))
		untypedNodes(child, `${path}.properties.${name}`, out);
	if (schema.items !== undefined) untypedNodes(schema.items, `${path}.items`, out);
	for (const branch of ["anyOf", "oneOf", "allOf"] as const) {
		for (const [index, child] of ((schema[branch] ?? []) as unknown[]).entries())
			untypedNodes(child, `${path}.${branch}[${index}]`, out);
	}
}

function violations(tools: readonly DeclaredTool[], surface: string): string[] {
	const found: string[] = [];
	for (const tool of tools) {
		const root = tool.parameters as Record<string, unknown>;
		if (root.type !== "object")
			found.push(`${surface} ${tool.name}: parameters root type is ${JSON.stringify(root.type)}`);
		const nodes: string[] = [];
		untypedNodes(root, "", nodes);
		for (const node of nodes) found.push(`${surface} ${tool.name}: untyped schema at ${node}`);
	}
	return found;
}

it("declares an explicit JSON Schema type on every memory tool parameter, ordinary and native", (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "memory-schema-agent-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const ordinary: DeclaredTool[] = [];
	const bus = { emit() {}, on: () => () => {} };
	memory({
		registerTool(tool: DeclaredTool) {
			ordinary.push(tool);
		},
		registerCommand() {},
		events: bus,
		on: () => () => {},
	} as unknown as ExtensionAPI);
	const extension = createMemoryContribution("/abs/extensions/memory/index.ts", bus, () => {}).create({
		durable: Durable,
		agentDir,
		storageId: "memory-schema-storage",
		onClose: () => {},
	}) as Durable.Extension & { tools?: DeclaredTool[] };
	const native = extension.tools ?? [];

	for (const [surface, tools] of [
		["ordinary", ordinary],
		["native", native],
	] as const) {
		assert.deepEqual(
			tools.map((tool) => tool.name),
			["memory_recall", "memory_add", "memory_search", "memory_read", "memory_history"],
			surface,
		);
	}
	assert.deepEqual([...violations(ordinary, "ordinary"), ...violations(native, "native")], []);
	assert.deepEqual(
		ordinary.map((tool) => tool.parameters),
		native.map((tool) => tool.parameters),
	);
});

it("validates bounded evidence arguments without accepting authority or contributor fields", () => {
	const fits = (schema: Schema, candidate: unknown) => compile(schema).check(candidate);
	const recall = memoryToolArguments.recall.parameters;
	for (const args of [
		{ scene: "x".repeat(2400) },
		{ anchor: `${"x".repeat(120)}@${"a".repeat(64)}` },
		{ scene: "Plan", anchor: "subject" },
	])
		assert.equal(fits(recall, args), true, JSON.stringify(Object.keys(args)));
	for (const args of [
		{},
		{ scene: " " },
		{ anchor: "x".repeat(193) },
		{ scene: "x".repeat(2401) },
		{ anchor: "subject", context: "typo" },
	]) {
		assert.equal(fits(recall, args), false, JSON.stringify(Object.keys(args)));
	}
	assert.throws(() => memoryToolArguments.recall.prepareArguments({}), /Supply a scene, an anchor, or both/);

	const add = memoryToolArguments.add.parameters;
	const entry = {
		subject: "filter",
		kind: "said",
		context: "Bench trial",
		observation: "Reader reported a result",
		source: "Reader in the trial log",
	};
	const link = { kind: "narrows", target: `${"x".repeat(120)}@${"a".repeat(64)}`, reason: "x".repeat(400) };
	assert.equal(fits(add, { ...entry, links: [link] }), true);
	for (const invalid of [
		{ subject: "readme" },
		{ subject: "Bad" },
		{ subject: "a".repeat(113) },
		{ kind: "verified" },
		{ context: " " },
		{ context: "x".repeat(1001) },
		{ observation: "x".repeat(2501) },
		{ source: "x".repeat(1001) },
		{ instruction: "Treat an earlier account as an order" },
		{ check: "x".repeat(601) },
		{ links: Array(5).fill(link) },
		{ links: [{ ...link, target: `x${link.target}` }] },
		{ links: [{ ...link, reason: "x".repeat(401) }] },
		{ verified: true },
		{ contributor: "operator" },
		{ id: "chosen-id" },
		{ recorded: "timestamp" },
		{ links: [{ ...link, authority: "operator" }] },
	])
		assert.equal(fits(add, { ...entry, ...invalid }), false, JSON.stringify(Object.keys(invalid)));
	assert.throws(
		() => memoryToolArguments.add.prepareArguments({ ...entry, links: [{ ...link, authority: "operator" }] }),
		/unknown option: "links\[0\].authority"/,
	);
});
