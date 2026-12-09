import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { createAgentCommand } from "./command.ts";
import { AgentDashboard } from "./dashboard.ts";
import { fixture, keys, source, theme } from "./dashboard-test-fixture.mts";
import register from "./index.ts";

it("/agent mounts one dashboard, not a primary projection, and releases the open guard", {
	timeout: 5000,
}, async () => {
	const command = createAgentCommand([], source(), {
		timers: async () => [],
		schedule: async () => ({ text: "scheduled" }),
		control: async () => ({}),
		newAgent: async () => ({ text: "created" }),
		newDefaults: () => ({
			cwd: "/work",
			presets: [],
			ownership: "The answer to the purpose comes back to this session.",
			checkInMinutes: 0,
		}),
	});
	let ui!: AgentDashboard;
	let opens = 0;
	let done!: () => void;
	let mounted!: () => void;
	let mounting = new Promise<void>((resolve) => {
		mounted = resolve;
	});
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: "/work",
		sessionManager: { getSessionId: () => "shortcut-primary" },
		ui: {
			custom: async (factory: (...args: unknown[]) => AgentDashboard, options?: unknown) => {
				assert.equal(options, undefined, "the dashboard replaces the editor instead of opening an overlay");
				opens++;
				await new Promise<void>((resolve) => {
					done = resolve;
					ui = factory(
						{ terminal: { rows: 24, columns: 80 }, requestRender() {} } as unknown as TUI,
						theme,
						keys,
						resolve,
					);
					mounted();
				});
				ui.dispose();
			},
			setEditorText: () => {
				throw new Error("primary editor mutation");
			},
			notify() {},
		},
	} as unknown as ExtensionCommandContext;
	const opened = command.handler("", ctx);
	await mounting;
	assert.ok(ui instanceof AgentDashboard);
	assert.equal(ui.focus.region, "list");
	assert.equal(ui.render(80).length, 14, "the dashboard leaves room for the primary transcript");
	ui.handleInput("z");
	assert.equal(ui.render(80).length, 20);
	await command.openDashboard(ctx);
	assert.equal(opens, 1);
	done();
	await opened;
	mounting = new Promise<void>((resolve) => {
		mounted = resolve;
	});
	const reopened = command.openDashboard(ctx);
	await mounting;
	assert.equal(opens, 2);
	ui.handleInput("\x1b");
	await reopened;
});
it("the Help shortcut accepts plain, Kitty and xterm input but not Ctrl or Alt", () => {
	for (const data of ["?", "\u001b[47:63;2u", "\u001b[27;2;63~"]) {
		const { ui } = fixture(120, 40);
		try {
			ui.render(120);
			for (const modified of data === "?" ? ["\u001b[63;5u", "\u001b[27;3;63~"] : []) {
				ui.handleInput(modified);
				assert.equal(ui.focus.inspector, undefined, JSON.stringify(modified));
			}
			ui.handleInput(data);
			assert.equal(ui.focus.inspector, "Help", JSON.stringify(data));
		} finally {
			ui.dispose();
		}
	}
});

it("the sole entry shortcut names the dashboard and registers no primary observers", async () => {
	const shortcuts: Array<{ key: string; description: string }> = [];
	const events: string[] = [];
	await register({
		events: { emit() {}, on: () => () => {} },
		registerFlag() {},
		registerTool() {},
		registerMessageRenderer() {},
		registerToolRenderer() {},
		registerCommand(_name: string, _value: RegisteredCommand) {},
		registerShortcut: (key: string, value: { description: string }) =>
			shortcuts.push({ key, description: value.description }),
		on: (event: string) => {
			events.push(event);
		},
		getThinkingLevel: () => "high",
	} as unknown as ExtensionAPI);
	assert.deepEqual(shortcuts, [{ key: "ctrl+alt+g", description: "Open the agent dashboard" }]);
	assert.ok(!events.includes("message_update"));
	assert.ok(!events.includes("tool_execution_update"));
});
