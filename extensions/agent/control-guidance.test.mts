import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentControlGuidanceLines } from "./control-guidance.ts";
import register from "./index.ts";

it("registers ordinary controls at their declared exposure and names only available controls", async () => {
	const tools = new Map<string, { description: string; exposure?: string; promptGuidelines?: string[] }>();
	await register({
		events: { emit() {}, on: () => () => {} },
		on: () => () => {},
		registerFlag() {},
		registerTool: (tool: NonNullable<ReturnType<typeof tools.get>> & { name: string }) => tools.set(tool.name, tool),
		registerShortcut() {},
		registerMessageRenderer() {},
		registerToolRenderer() {},
		registerCommand() {},
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI);
	const names = (exposure: string) =>
		[...tools]
			.filter(([, tool]) => (tool.exposure ?? "direct") === exposure)
			.map(([name]) => name)
			.sort();
	assert.deepEqual(names("direct"), [
		"agent_abort",
		"agent_brief",
		"agent_collaborate",
		"agent_inspect",
		"agent_intent",
		"agent_list",
		"agent_profile",
		"agent_send",
		"agent_spawn",
		"agent_status",
		"agent_steer",
	]);
	assert.deepEqual(names("deferred"), [
		"agent_attach",
		"agent_command",
		"agent_configure",
		"agent_fork",
		"agent_place",
		"agent_reset",
		"agent_rewind",
	]);
	assert.deepEqual(names("model-only"), ["agent_compact", "agent_yield"]);
	assert.equal(tools.has("agent_work"), false);
	for (const [name, tool] of tools) {
		const text = [tool.description, ...(tool.promptGuidelines ?? [])].join("\n");
		for (const mentioned of text.matchAll(/\bagent_[a-z]+\b/gu))
			assert.ok(tools.has(mentioned[0]), `${name} names unavailable ${mentioned[0]}`);
	}
});

it("shows deferred discovery only when native tool search is offered", () => {
	const text = agentControlGuidanceLines(["agent_status"], true).join("\n");
	for (const name of [
		"agent_attach",
		"agent_command",
		"agent_configure",
		"agent_fork",
		"agent_place",
		"agent_reset",
		"agent_rewind",
	]) {
		assert.ok(text.includes(name), name);
	}
	assert.match(text, /tool_search/u);
	assert.doesNotMatch(agentControlGuidanceLines(["agent_status"], false).join("\n"), /tool_search/u);
});
