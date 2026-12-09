import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";

it("loads the Efforts view only for an interactive request", () => {
	const script = `
		import assert from "node:assert/strict";
		import { registerHooks } from "node:module";
		const loaded = [];
		registerHooks({ load(url, context, next) {
			if (/\\/dashboard\\.ts$/.test(url)) loaded.push(url);
			return next(url, context);
		} });
		const { createAgentCommand } = await import(${JSON.stringify(new URL("./command.ts", import.meta.url).href)});
		const command = createAgentCommand([], { subscribeRoster: () => () => {} }, {}, async () => ({}), { efforts: async () => ({}), messageEffort: async () => ({ text: "" }) });
		assert.deepEqual(loaded, []);
		await command.openViews({ hasUI: false });
		await command.getArgumentCompletions("");
		assert.deepEqual(loaded, []);
		let calls = 0;
		let finish;
		const gate = new Promise(resolve => finish = resolve);
		const ctx = { hasUI: true, mode: "tui", sessionManager: { getSessionId: () => "fixture" }, ui: { custom: async () => { calls++; await gate; } } };
		const opening = command.openViews(ctx);
		await command.openViews(ctx);
		for (let attempt = 0; calls === 0 && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
		assert.equal(calls, 1, "a second request while the view is open opens nothing");
		assert.equal(loaded.length, 1);
		finish();
		await opening;
		await command.openViews(ctx);
		assert.equal(calls, 2);
		assert.equal(loaded.length, 1);
	`;
	const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
		encoding: "utf8",
		timeout: 15_000,
		maxBuffer: 512 * 1024,
	});
	assert.equal(child.status, 0, child.stderr || child.error?.message);
});

it("keeps profile text and native contribution modules deferred until command or contribution use", () => {
	const script = `
		import assert from "node:assert/strict";
		import { registerHooks } from "node:module";
		const loaded = [];
		registerHooks({ load(url, context, next) {
			if (/\\/(profile-text|dashboard|durable-agents|durable-observation|durable-services)\\.ts$/.test(url)) loaded.push(url);
			return next(url, context);
		} });
		const { default: register } = await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)});
		let contribution;
		await register({
			events: {
				emit(channel, value) {
					if (channel === "durable:contribution") contribution = value;
				},
				on: () => () => {},
			},
			on: () => () => {},
			registerTool() {},
			registerCommand() {},
			registerFlag() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			registerToolRenderer() {},
			getThinkingLevel: () => "off",
			getSettings: () => ({}),
		});
		assert.ok(contribution, "ordinary registration synchronously publishes the contribution descriptor");
		assert.deepEqual(loaded, [], "registration does not load dialog or native implementation modules");
	`;
	const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
		encoding: "utf8",
		timeout: 15_000,
		maxBuffer: 512 * 1024,
	});
	assert.equal(child.status, 0, child.stderr || child.error?.message);
});

it("the registered /agent outside Pi's interactive terminal refuses without reaching Rex or the app installer", () => {
	const script = `
		import assert from "node:assert/strict";
		import { mkdtempSync, readdirSync } from "node:fs";
		import { registerHooks } from "node:module";
		import { tmpdir } from "node:os";
		import { join } from "node:path";
		const agentDir = mkdtempSync(join(tmpdir(), "agent-refusal-"));
		process.env.PI_AGENT_DIR = agentDir;
		process.env.PI_AGENT_SESSIONS_DIR = join(agentDir, "agent-sessions");
		const loaded = [];
		registerHooks({ load(url, context, next) {
			if (/\\/(app-launch|app-window|app-update|terminal-origin|terminal-pane)\\.ts$|\\/native\\/build\\.mts$/.test(url)) loaded.push(url);
			return next(url, context);
		} });
		const { default: register } = await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)});
		let command;
		await register({
			events: { emit() {}, on: () => () => {} },
			on: () => () => {},
			registerTool() {},
			registerCommand(name, value) { if (name === "agent") command = value; },
			registerFlag() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			registerToolRenderer() {},
			getThinkingLevel: () => "off",
			getSettings: () => ({}),
		});
		const before = loaded.length;
		for (const mode of ["print", "rpc"]) {
			const notices = [];
			const ctx = {
				mode,
				hasUI: mode === "rpc",
				cwd: agentDir,
				sessionManager: { getSessionId: () => "refusal-" + mode, getSessionName: () => undefined },
				ui: { notify: (text, level) => notices.push([text, level]), custom: () => assert.fail("no view opens") },
			};
			for (const input of ["", "new"]) {
				await command.handler(input, ctx);
				assert.deepEqual(notices.pop(), ["The Agent app opens from Pi's interactive terminal in Rex.", "warning"], mode + " " + input);
			}
		}
		assert.deepEqual(loaded.slice(before), [], "no Rex helper, window file or installer module loads");
		assert.deepEqual(readdirSync(agentDir).filter((name) => name.startsWith("agent-app")), []);
	`;
	const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 512 * 1024,
	});
	assert.equal(child.status, 0, child.stderr || child.error?.message);
});
