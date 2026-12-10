import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEventBus, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { toolDisplay } from "./display.ts";
import configExtension from "./index.ts";

type Tool = {
	name: string;
	execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }>;
};

test("ordinary tools run the shared backend with the session's own controls", { timeout: 20000 }, async () => {
	const root = await mkdtemp(join(tmpdir(), "config-ordinary-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	const saved = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_HARNESS_FILE: process.env.PI_HARNESS_FILE };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_HARNESS_FILE;
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
	const tools = new Map<string, Tool>();
	const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const contributions: unknown[] = [];
	const events = createEventBus();
	events.on("durable:contribution", (value) => contributions.push(value));
	const pi = {
		events,
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
			handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		registerCommand: (
			name: string,
			definition: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
		) => commands.set(name, definition.handler),
		getSettings: () => ({ theme: "dark" }),
	};
	const ctx = {
		cwd,
		mode: "print",
		isProjectTrusted: () => false,
		sessionManager: { getSessionId: () => "session-1", getSessionName: () => undefined },
		ui: { notify: () => {} },
	};
	const call = async (name: string, input: unknown) => {
		const result = await tools.get(name)?.execute("call", input, undefined, undefined, ctx);
		assert.ok(result);
		return { error: result.isError === true, value: JSON.parse(result.content[0].text) };
	};
	try {
		configExtension(pi as never);
		assert.deepEqual([...tools.keys()], ["config_find", "config_get", "config_edit", "config_tools"]);
		assert.deepEqual([...commands.keys()], ["doctor"]);
		assert.equal(contributions.length, 1);
		assert.deepEqual(
			toolDisplay().tools.map((tool) => tool.name),
			[...tools.keys()],
		);
		for (const presentation of toolDisplay().tools) {
			const { renderCall, renderResult } = tools.get(presentation.name) as Tool & typeof presentation;
			assert.equal(renderCall, presentation.renderCall);
			assert.equal(renderResult, presentation.renderResult);
		}
		for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);

		const get = await call("config_get", { ids: ["pi:/theme"] });
		assert.equal(get.value.context.projectTrusted, false);
		assert.equal(get.value.entries[0].applyState.state, "applied");
		const project = await call("config_edit", {
			mode: "commit",
			changes: [{ id: "pi:/theme", scope: "project", action: "set", value: "light", base: { present: false } }],
		});
		assert.equal(project.value.outcome, "rejected");
		const bad = await call("config_get", { ids: ["nonsense"] });
		assert.deepEqual(bad.value.missing, ["nonsense"]);
		assert.equal(bad.error, false);
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({ theme: "dark", sampleA: "x".repeat(30_000), sampleB: "y".repeat(30_000) }),
		);
		const oversized = await call("config_get", { ids: ["pi:/sampleA", "pi:/sampleB"] });
		assert.deepEqual(oversized, {
			error: true,
			value: { error: "The result exceeds 98304 bytes; request fewer ids or a smaller page." },
		});

		const command = commands.get("doctor");
		assert.ok(command);
		const notices: [string, string][] = [];
		const ui = { notify: (text: string, level: string) => notices.push([text, level]) };
		await command("", { ...ctx, ui } as never);
		assert.equal(notices.length, 1);
		assert.equal(notices[0][1], "warning");
		assert.match(notices[0][0], /pi:\/sampleA: Pi's settings schema does not declare this key\./);
	} finally {
		for (const handler of handlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(root, { recursive: true, force: true });
	}
});
