import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { initTheme, type ExtensionAPI, type ToolDefinition, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { publishToolDisplay } from "./tool-display.ts";
import registerAgentExtension from "./index.ts";

initTheme("dark");
const renderCall: NonNullable<ToolDefinition["renderCall"]> = () => new Text("Published call", 0, 0);
const renderResult: NonNullable<ToolDefinition["renderResult"]> = () => new Text("Published result", 0, 0);

class FakeBus {
	readonly handlers = new Map<string, Set<(data: unknown) => void>>();
	readonly emitted: Array<{ channel: string; data: unknown }> = [];
	scope() {
		const releases: Array<() => void> = [];
		const events: ExtensionAPI["events"] = {
			emit: (channel, data) => {
				this.emitted.push({ channel, data });
				for (const handler of [...(this.handlers.get(channel) ?? [])]) handler(data);
			},
			on: (channel, handler) => {
				let handlers = this.handlers.get(channel);
				if (!handlers) {
					handlers = new Set();
					this.handlers.set(channel, handlers);
				}
				handlers.add(handler);
				const release = () => {
					handlers.delete(handler);
				};
				releases.push(release);
				return release;
			},
		};
		return {
			events,
			invalidate: () => {
				for (const release of releases) release();
			},
		};
	}
}

it("agent publication emits only card fields and responds only to current requests", () => {
	const bus = new FakeBus();
	const { events } = bus.scope();
	publishToolDisplay(events, [{ name: "fixture_tool", renderCall, renderResult, renderShell: "default" }]);
	const first = bus.emitted[0];
	assert.equal(first.channel, "harness:tool-display:publish");
	assert.deepEqual(first.data, {
		version: 1,
		tools: [{ name: "fixture_tool", renderCall, renderResult, renderShell: "default" }],
	});
	for (const request of [null, {}, { version: 2 }]) events.emit("harness:tool-display:request", request);
	assert.equal(bus.emitted.filter((event) => event.channel === first.channel).length, 1);
	events.emit("harness:tool-display:request", { version: 1 });
	assert.equal(bus.emitted.filter((event) => event.channel === first.channel).length, 2);
});

it("agent factory publishes actual registered card references", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "agent-tool-display-"));
	const previousAgentDir = process.env.PI_AGENT_DIR;
	const previousHarnessFile = process.env.PI_HARNESS_FILE;
	process.env.PI_AGENT_DIR = root;
	process.env.PI_HARNESS_FILE = join(root, "absent.json");
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previousAgentDir;
		if (previousHarnessFile === undefined) delete process.env.PI_HARNESS_FILE;
		else process.env.PI_HARNESS_FILE = previousHarnessFile;
		rmSync(root, { recursive: true, force: true });
	});
	const bus = new FakeBus();
	const { events } = bus.scope();
	const definitions: ToolDefinition[] = [];
	await registerAgentExtension({
		events,
		on() {},
		registerToolRenderer() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerCommand() {},
		registerFlag() {},
		registerTool: (definition: ToolDefinition) => definitions.push(definition),
	} as unknown as ExtensionAPI);
	const displaySequence = bus.emitted
		.filter(
			(event) => event.channel === "harness:tool-display:request" || event.channel === "harness:tool-display:publish",
		)
		.map((event) => event.channel);
	assert.deepEqual(displaySequence, ["harness:tool-display:publish"], "the agent requests no publications");
	const publication = bus.emitted.find((event) => event.channel === "harness:tool-display:publish")?.data as {
		tools: Array<{ name: string } & ToolRenderers>;
	};
	assert.ok(publication);
	for (const definition of definitions.filter((tool) => tool.renderCall || tool.renderResult)) {
		const display = publication.tools.find((tool) => tool.name === definition.name);
		assert.ok(display, definition.name);
		assert.equal(display.renderCall, definition.renderCall);
		assert.equal(display.renderResult, definition.renderResult);
		assert.equal("execute" in display, false);
		assert.equal("prepareLoadout" in display, false);
	}
});
