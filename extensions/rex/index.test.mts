import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createEventBus,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Schema } from "@earendil-works/pi-schema";
import { registerRex } from "./index.ts";
import { toolDisplay } from "./display.ts";
import { RexCore, resultByteLimit, type RexRequest, type RexResult } from "./core.ts";
import { REX_GUIDANCE, ResultSchema, toolSpecs } from "./schema.ts";
import { createTabLabelProjector, type TabLabelProjector } from "./tab-label.ts";
import type { CliCall, CliResult, RexTransport } from "./transport.ts";

test("ordinary Rex registers each tool with its description, its schema and the shared guidance", async () => {
	const tools = new Map<string, ToolDefinition<Schema>>();
	const handlers = new Map<string, () => unknown>();
	const pi = {
		events: createEventBus(),
		on: (name: string, handler: () => unknown) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool: (tool: ToolDefinition<Schema>) => tools.set(tool.name, tool),
		registerCommand: () => {},
	} as unknown as ExtensionAPI;
	registerRex(pi);
	try {
		assert.equal(tools.size, toolSpecs.length);
		for (const spec of toolSpecs) {
			const tool = tools.get(spec.name);
			assert.ok(tool, spec.name);
			assert.equal(tool.promptSnippet, undefined, spec.name);
			assert.equal(tool.description, spec.description);
			assert.equal(tool.parameters, spec.parameters);
			assert.equal(tool.outputSchema, ResultSchema);
			assert.deepEqual(tool.promptGuidelines, [REX_GUIDANCE]);
		}
	} finally {
		await handlers.get("session_shutdown")?.();
	}
});

test("ordinary shutdown drains owned calls before reload replaces live-call state", async () => {
	const tools = new Map<string, ToolDefinition<Schema>>();
	const handlers = new Map<string, () => unknown>();
	const pi = {
		events: createEventBus(),
		on: (name: string, handler: () => unknown) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool: (tool: ToolDefinition<Schema>) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry: () => {},
	} as unknown as ExtensionAPI;
	let signal: AbortSignal | undefined;
	let disposed = 0;
	let live: ((ownerId: string, callId: string) => boolean) | undefined;
	let activeAtAbort = false;
	let started!: () => void;
	const active = new Promise<void>((resolve) => {
		started = resolve;
	});
	let releaseDrain!: () => void;
	const drain = new Promise<void>((resolve) => {
		releaseDrain = resolve;
	});
	registerRex(pi, {
		createCore: (options) => ({
			dispose: () => {
				disposed++;
			},
			execute: async (_request, context) =>
				new Promise<RexResult>((resolve) => {
					signal = context.signal;
					live = options.isCallActive;
					assert.equal(live?.(context.ownerId, context.callId), true);
					context.signal?.addEventListener(
						"abort",
						() => {
							activeAtAbort = live?.(context.ownerId, context.callId) ?? false;
							void drain.then(() =>
								resolve({
									ok: false,
									outcome: "cancelled",
									error: "Observer cancelled.",
									effects: { state: "none" },
									coverage: { bounded: true, note: "The terminal remains available." },
								}),
							);
						},
						{ once: true },
					);
					started();
				}),
		}),
	});
	assert.deepEqual(
		[...tools.keys()],
		["rex_environment", "rex_terminal", "rex_wait", "rex_native", "rex_owned", "rex_status"],
	);
	assert.ok([...tools.values()].every((tool) => tool.outputSchema));
	const ctx = {
		cwd: "/test",
		isIdle: () => false,
		sessionManager: { getSessionId: () => "ordinary-session", getEntries: () => [], getSessionFile: () => undefined },
	} as unknown as ExtensionToolContext;
	const tool = tools.get("rex_environment");
	assert.ok(tool);
	const pending = tool.execute("call", { op: "environment" }, undefined, undefined, ctx);
	await active;
	assert.equal(signal?.aborted, false);
	let shutdownSettled = false;
	const shutdown = Promise.resolve(handlers.get("session_shutdown")?.()).then(() => {
		shutdownSettled = true;
	});
	await Promise.resolve();
	assert.equal(shutdownSettled, false, "the awaited host shutdown hook must not finish before the old call drains");
	assert.equal(live?.("ordinary:ordinary-session", "call"), true);
	releaseDrain();
	await shutdown;
	const result = await pending;
	assert.equal(signal?.aborted, true);
	assert.equal(activeAtAbort, true, "abort does not remove a still-draining invocation");
	assert.equal(live?.("ordinary:ordinary-session", "call"), false, "finally releases live invocation identity");
	assert.equal(result.isError, true);
	assert.equal((result.structuredContent as unknown as RexResult).outcome, "cancelled");
	assert.deepEqual(result.details, { outcome: "cancelled", effects: "none" });
	assert.match(JSON.stringify(result.content), /terminal remains available/);
	assert.ok(disposed >= 1);
});

test("the final ordinary adapter bounds status composition into one canonical result", async () => {
	const tools = new Map<string, ToolDefinition<Schema>>();
	const handlers = new Map<string, () => unknown>();
	const pi = {
		events: createEventBus(),
		on: (name: string, handler: () => unknown) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool: (tool: ToolDefinition<Schema>) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry: () => {},
	} as unknown as ExtensionAPI;
	const server = { endpoint: "unix:///test-rex", hostId: "host", instanceId: "instance", selection: "test" };
	const resource = {
		kind: "block" as const,
		sessionId: "session:00000000-0000-0000-0000-000000000001",
		blockId: "block:00000000-0000-0000-0000-000000000002",
	};
	let budget = 0;
	registerRex(pi, {
		createCore: (options) => ({
			dispose: () => {},
			execute: async () => {
				budget = resultByteLimit(options.maxOutputBytes ?? 32768);
				const result: RexResult = {
					ok: true,
					outcome: "snapshot",
					target: { server, source: "explicit", sessionId: resource.sessionId, blockId: resource.blockId },
					data: { payload: "" },
					records: [{ recordId: "record", server, resources: [resource] }],
					effects: { state: "none", note: "Reported status grants no permission." },
					coverage: { bounded: true, note: "Source status qualification." },
				};
				(result.data as { payload: string }).payload = "x".repeat(
					budget - Buffer.byteLength(JSON.stringify(result), "utf8") - 64,
				);
				assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= budget);
				return result;
			},
		}),
	});
	const ctx = {
		cwd: "/test",
		isIdle: () => false,
		sessionManager: { getSessionId: () => "status-session", getEntries: () => [], getSessionFile: () => undefined },
	} as unknown as ExtensionToolContext;
	try {
		const tool = tools.get("rex_status");
		assert.ok(tool);
		const result = await tool.execute(
			"status-call",
			{ op: "snapshot", target: { server: server.endpoint, session: resource.sessionId, block: resource.blockId } },
			undefined,
			undefined,
			ctx,
		);
		const text = result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("");
		const model = JSON.parse(text);
		assert.equal(model.data.omitted, true, "host activity added after core execution reaches the final semantic bound");
		assert.equal(model.dataOmitted, true);
		assert.match(model.coverage, /Source status qualification/);
		assert.doesNotMatch(model.coverage, /not permission, ownership or task acceptance/);
		assert.deepEqual(model.records, [{ recordId: "record", server, resources: [resource] }]);
		assert.deepEqual(model.effects, { state: "none", note: "Reported status grants no permission." });
		const structured = result.structuredContent as unknown as RexResult;
		assert.deepEqual(structured.data, model.data);
		assert.match(structured.coverage.note ?? "", /not permission, ownership or task acceptance/);
		assert.ok(Buffer.byteLength(text, "utf8") <= budget);
	} finally {
		await handlers.get("session_shutdown")?.();
	}
});

test("ordinary owned observation preserves the shared request and canonical read-only evidence", async () => {
	const tools = new Map<string, ToolDefinition<Schema>>();
	const handlers = new Map<string, () => unknown>();
	let writes = 0;
	const pi = {
		events: createEventBus(),
		on: (name: string, handler: () => unknown) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool: (tool: ToolDefinition<Schema>) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry: () => {
			writes++;
		},
	} as unknown as ExtensionAPI;
	const request = { op: "observe", recordId: "retained-call", maxBytes: 256 };
	const expected: RexResult = {
		ok: true,
		outcome: "observed",
		effects: { state: "none" },
		coverage: { bounded: true },
		data: {
			reports: [
				{
					recordId: "retained-call",
					phase: "unknown",
					complete: true,
					observedAt: "2026-01-01T00:00:00.000Z",
					observations: [
						{
							presence: "present",
							childState: "exited",
							process: { last_exit: { exit_code: 7 } },
							capture: { content: "final output", start: 0, end: 12, total: 12 },
						},
					],
				},
			],
		},
	};
	registerRex(pi, {
		createCore: () => ({
			dispose: () => {},
			execute: async (received, call) => {
				assert.equal(received, request);
				assert.equal(call.ownerId, "ordinary:observation-session");
				assert.ok(call.budget);
				assert.equal(call.signal, call.budget.signal);
				return expected;
			},
		}),
	});
	const ctx = {
		cwd: "/test",
		isIdle: () => true,
		sessionManager: {
			getSessionId: () => "observation-session",
			getEntries: () => [],
			getSessionFile: () => undefined,
		},
	} as unknown as ExtensionToolContext;
	try {
		const tool = tools.get("rex_owned");
		assert.ok(tool);
		const response = await tool.execute("observe", request, undefined, undefined, ctx);
		assert.equal(response.isError, false);
		const received = response.structuredContent as unknown as RexResult;
		assert.equal(received.coverage.deadline?.effectiveMs, 30000);
		assert.deepEqual({ ...received, coverage: expected.coverage }, expected);
		const model = JSON.parse(response.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
		assert.deepEqual(model.data, received.data);
		assert.deepEqual(model.effects, received.effects);
		assert.equal(model.coverage, "complete");
		assert.equal(writes, 0);
	} finally {
		await handlers.get("session_shutdown")?.();
	}
});

test("ordinary native verified reads leave ownership storage untouched", async () => {
	const tools = new Map<string, ToolDefinition<Schema>>();
	const handlers = new Map<string, () => unknown>();
	let writes = 0;
	const sessionManager = SessionManager.inMemory("/test");
	sessionManager.getSessionId = () => "native-read-session";
	sessionManager.getSessionFile = () => undefined;
	const pi = {
		events: createEventBus(),
		on: (name: string, handler: () => unknown) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool: (tool: ToolDefinition<Schema>) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry: (customType: string, data: unknown) => {
			writes++;
			sessionManager.appendCustomEntry(customType, data);
		},
	} as unknown as ExtensionAPI;
	const cliReply = (value: unknown): CliResult => ({
		outcome: "exited",
		exitCode: 0,
		signal: null,
		stdout: JSON.stringify(value),
		stderr: "",
		bytes: 0,
		truncated: false,
		started: true,
	});
	const padding = "x".repeat(40000);
	const transport: RexTransport = {
		dispose: () => {},
		run: async (args) => {
			if (args.includes("whoami"))
				return cliReply({ endpoint: "unix:///test-rex", host_id: "host", instance_id: "instance" });
			const index = args.indexOf("call");
			return index >= 0 && args[index + 1] === "block_creator.list"
				? cliReply({ creators: [], padding })
				: cliReply({});
		},
	};
	registerRex(pi, { createCore: (options) => new RexCore({ ...options, transport }) });
	const ctx = { cwd: "/test", isIdle: () => false, sessionManager } as unknown as ExtensionToolContext;
	try {
		const tool = tools.get("rex_native");
		assert.ok(tool);
		const read = await tool.execute(
			"read-call",
			{ op: "native", kind: "api", method: "block_creator.list", args: {} },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(read.isError, false);
		const readText = read.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("");
		assert.ok(
			Buffer.byteLength(readText, "utf8") > 32768,
			"the ordinary channel keeps a verified read above the previous capture default",
		);
		const readModel = JSON.parse(readText) as RexResult;
		assert.equal(readModel.effects.state, "none");
		assert.equal((readModel.data as { value: { padding: string } }).value.padding.length, 40000);
		assert.deepEqual((read.structuredContent as unknown as RexResult).data, readModel.data);
		assert.equal(writes, 0, "a verified read writes no ordinary ownership entry");
		const mutation = await tool.execute(
			"mutate-call",
			{ op: "native", kind: "api", method: "new.capability", args: {} },
			undefined,
			undefined,
			ctx,
		);
		assert.equal((mutation.structuredContent as unknown as RexResult).effects.state, "confirmed");
		assert.ok(writes > 0, "an unclassified native API call keeps effect admission");
	} finally {
		await handlers.get("session_shutdown")?.();
	}
});

test("ordinary registration publishes only identical display references and cleans up requests on reload", async () => {
	type Publication = {
		version: number;
		tools: Array<Pick<ToolDefinition<Schema>, "name" | "renderCall" | "renderResult" | "renderShell">>;
	};
	const tools = new Map<string, ToolDefinition<Schema>>();
	const handlers = new Map<string, () => unknown>();
	const events = createEventBus();
	const publications: Publication[] = [];
	const contributions: Array<{ name: string; display?: unknown }> = [];
	events.on("harness:tool-display:publish", (value) => {
		publications.push(value as Publication);
	});
	events.on("durable:contribution", (value) => {
		contributions.push(value as (typeof contributions)[number]);
	});
	const pi = {
		events,
		on: (name: string, handler: () => unknown) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool: (tool: ToolDefinition<Schema>) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry: () => {},
	} as unknown as ExtensionAPI;
	let executions = 0;
	const options = {
		createCore: () => {
			executions++;
			throw new Error("Display requests must not execute tools.");
		},
		createTabLabelProjector: () => ({
			start: () => {},
			refresh: () => {},
			input: () => {},
			idle: async () => {},
			shutdown: async () => {},
		}),
		createSessionPaneRegistrar: () => ({ start: () => {}, shutdown: () => {} }),
	};
	registerRex(pi, options);
	try {
		assert.equal(publications.length, 1, "the factory publishes before session_start");
		const initial = publications[0];
		assert.ok(initial);
		assert.equal(initial.version, 1);
		const records = toolDisplay().tools;
		assert.deepEqual(initial.tools, records);
		assert.deepEqual(
			initial.tools.map((display) => display.name),
			[...tools.keys()],
		);
		for (const display of initial.tools) {
			assert.deepEqual(Object.keys(display).sort(), ["name", "renderCall", "renderResult", "renderShell"]);
			const registered = tools.get(display.name);
			assert.ok(registered);
			assert.equal(display.renderCall, registered.renderCall);
			assert.equal(display.renderResult, registered.renderResult);
			assert.equal(display.renderShell, registered.renderShell);
		}
		const contribution = contributions.at(-1);
		assert.equal(contribution?.name, "rex");
		assert.deepEqual(contribution?.display, { version: 1, entry: "./display.ts", export: "toolDisplay" });
		for (const request of [undefined, null, [], {}, { version: 2 }, { version: "1" }])
			events.emit("harness:tool-display:request", request);
		assert.equal(publications.length, 1);
		await handlers.get("session_start")?.();
		events.emit("harness:tool-display:request", { version: 1 });
		assert.equal(publications.length, 2);
		assert.equal(publications[1]?.tools[0]?.renderCall, initial.tools[0]?.renderCall);
		await handlers.get("session_shutdown")?.();
		events.emit("harness:tool-display:request", { version: 1 });
		assert.equal(publications.length, 2, "shutdown removes the old publication listener");
		tools.clear();
		registerRex(pi, options);
		assert.equal(publications.length, 3);
		events.emit("harness:tool-display:request", { version: 1 });
		assert.equal(publications.length, 4, "reload has one current request listener");
		// The pure display module owns one record set: reload republishes the same renderer references.
		assert.equal(publications[3]?.tools[0]?.renderCall, initial.tools[0]?.renderCall);
		assert.equal(publications[3]?.tools[0]?.renderCall, toolDisplay().tools[0]?.renderCall);
		assert.equal(publications[3]?.tools[0]?.renderCall, tools.values().next().value?.renderCall);
		assert.equal(executions, 0);
	} finally {
		await handlers.get("session_shutdown")?.();
	}
});

test("ordinary registration wires tab labels without changing the tool surface", async () => {
	type Handler = (event?: unknown, ctx?: unknown) => unknown;
	const tools = new Map<string, ToolDefinition<Schema>>();
	const handlers = new Map<string, Handler>();
	const events: string[] = [];
	const projector = {
		start: () => {
			events.push("start");
		},
		refresh: () => {
			events.push("refresh");
		},
		input: () => {
			events.push("input");
		},
		idle: async () => {},
		shutdown: async () => {
			events.push("shutdown");
		},
	};
	const pi = {
		events: createEventBus(),
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool: (tool: ToolDefinition<Schema>) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry: () => {},
		getSessionName: () => undefined,
	} as unknown as ExtensionAPI;
	const keeper = {
		start: () => {
			events.push("keeper start");
		},
		floated: (panes: readonly { blockId: string }[]) => {
			events.push(`floated ${panes.map((pane) => pane.blockId).join(",")}`);
		},
		attention: () => {
			events.push("attention");
		},
		idle: async () => {},
		shutdown: async () => {
			events.push("keeper shutdown");
		},
	};
	const panes = {
		start: (ctx: { mode?: string }) => {
			events.push(`panes start ${ctx.mode}`);
		},
		shutdown: () => {
			events.push("panes shutdown");
		},
	};
	registerRex(pi, {
		createTabLabelProjector: () => projector,
		createConversationKeeper: () => keeper,
		createSessionPaneRegistrar: () => panes,
	});
	assert.deepEqual(
		[...tools.keys()],
		["rex_environment", "rex_terminal", "rex_wait", "rex_native", "rex_owned", "rex_status"],
	);
	assert.deepEqual([...handlers.keys()].sort(), [
		"agent_settled",
		"input",
		"session_info_changed",
		"session_shutdown",
		"session_start",
		"ui_prompt_start",
	]);
	const answer = {
		type: "message",
		message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "The result." }] },
	};
	const call = {
		type: "message",
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "call", name: "note", arguments: {} }],
		},
	};
	const quiet = {
		type: "message",
		message: { role: "toolResult", toolCallId: "call", content: [{ type: "text", text: "Noted." }] },
	};
	let branch: unknown[] = [answer];
	const ctx = { mode: "tui", sessionManager: { getBranch: () => branch } };
	await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
	handlers.get("session_info_changed")?.({ type: "session_info_changed", name: "Named" }, ctx);
	handlers.get("input")?.({ type: "input", source: "rpc" }, ctx);
	handlers.get("input")?.({ type: "input", source: "interactive" }, ctx);
	handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false }, ctx);
	handlers.get("agent_settled")?.({ type: "agent_settled", aborted: true }, ctx);
	branch = [answer, call, quiet];
	handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false }, ctx);
	handlers.get("ui_prompt_start")?.({ type: "ui_prompt_start" }, ctx);
	await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" });
	assert.deepEqual(
		events,
		[
			"start",
			"keeper start",
			"panes start tui",
			"refresh",
			"input",
			"attention",
			"attention",
			"panes shutdown",
			"shutdown",
			"keeper shutdown",
		],
		"an answer and a dialog need the operator; an aborted run and a run that ended in a tool call do not; the session's pane record follows the session",
	);
});

test("a confirmed floating pane that rex_terminal creates is handed to the conversation keeper", async () => {
	type Handler = (event?: unknown, ctx?: unknown) => unknown;
	const tools = new Map<string, ToolDefinition<Schema>>();
	const handlers = new Map<string, Handler>();
	const floated: unknown[][] = [];
	const keeper = {
		start: () => {},
		floated: (panes: readonly unknown[]) => {
			floated.push([...panes]);
		},
		attention: () => {},
		idle: async () => {},
		shutdown: async () => {},
	};
	const projector = {
		start: () => {},
		refresh: () => {},
		input: () => {},
		idle: async () => {},
		shutdown: async () => {},
	};
	const pi = {
		events: createEventBus(),
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool: (tool: ToolDefinition<Schema>) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry: () => {},
		getSessionName: () => undefined,
	} as unknown as ExtensionAPI;
	const created = (blockId: string) => ({
		ok: true,
		outcome: "created",
		data: {},
		effects: {
			state: "confirmed",
			recordId: "call",
			resources: [{ kind: "block", sessionId: "session:test", windowId: "window:test", blockId }],
		},
		coverage: { bounded: true },
	});
	registerRex(pi, {
		createTabLabelProjector: () => projector,
		createConversationKeeper: () => keeper,
		createCore: () =>
			({
				dispose: () => {},
				execute: async (request: { kind?: string }) =>
					created(request.kind === "float" ? "block:float" : "block:split"),
			}) as never,
	});
	const ctx = {
		mode: "tui",
		cwd: "/tmp",
		sessionManager: { getSessionId: () => "session", getEntries: () => [], getSessionFile: () => undefined },
	};
	const terminal = tools.get("rex_terminal");
	await terminal?.execute(
		"call-1",
		{
			op: "create",
			kind: "float",
			label: "reader",
			target: { session: "session:test", block: "block:anchor" },
		} as never,
		undefined,
		undefined,
		ctx as never,
	);
	await terminal?.execute(
		"call-2",
		{
			op: "create",
			kind: "split",
			label: "split",
			target: { session: "session:test", block: "block:anchor" },
		} as never,
		undefined,
		undefined,
		ctx as never,
	);
	await terminal?.execute(
		"call-3",
		{
			op: "create",
			kind: "float",
			label: "kept",
			keepFloating: true,
			target: { session: "session:test", block: "block:anchor" },
		} as never,
		undefined,
		undefined,
		ctx as never,
	);
	assert.deepEqual(
		floated,
		[[{ blockId: "block:float", bounds: [0.1, 0.06, 0.8, 0.88] }], [], []],
		"the default float bounds are the creation bounds, and a float created to stay floating is not handed over",
	);
	await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" });
});

const LABEL_CHECKS = ["whoami", "target.resolve", "com.superlogical.terminal.process", "session.view"];

class LabelTransport implements RexTransport {
	readonly methods: string[] = [];
	label = "Window 00000000";
	private readonly pid: number;

	constructor(pid: number) {
		this.pid = pid;
	}

	async run(args: readonly string[], _call: CliCall): Promise<CliResult> {
		const method = args.includes("whoami") ? "whoami" : (args.at(-2) ?? "");
		this.methods.push(method);
		if (method === "whoami") return reply({ host_id: "host", instance_id: "instance" });
		if (method === "target.resolve")
			return reply({
				results: [
					{ status: "resolved", target: { kind: "block", block_id: "block:test", session_id: "session:test" } },
				],
			});
		if (method === "com.superlogical.terminal.process")
			return reply({ foreground: { pid: this.pid }, last_exit: null });
		if (method === "session.view")
			return reply({
				revision: 1,
				session_id: "session:test",
				windows: [
					{ window_id: "window:00000000", label: this.label, layers: [{ blocks: [{ block_id: "block:test" }] }] },
				],
			});
		if (method === "session.set_window_label") {
			const input = JSON.parse(args.at(-1) ?? "{}") as { label: string };
			this.label = input.label;
			return reply({ revision: 2 });
		}
		throw new Error(`Unexpected Rex method: ${method}`);
	}

	dispose(): void {}
}

function reply(value: unknown): CliResult {
	return {
		outcome: "exited",
		exitCode: 0,
		signal: null,
		stdout: JSON.stringify(value),
		stderr: "",
		bytes: 0,
		truncated: false,
		started: true,
	};
}

test("ordinary tab label wiring runs no process for an unchanged name event and one pass per input", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "rex-index-label-"));
	const transport = new LabelTransport(process.pid);
	const state = { name: undefined as string | undefined };
	const handlers = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();
	let projector: TabLabelProjector | undefined;
	const pi = {
		events: createEventBus(),
		on: (name: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool: () => {},
		registerCommand: () => {},
		appendEntry: () => {},
		getSessionName: () => state.name,
	} as unknown as ExtensionAPI;
	registerRex(pi, {
		createTabLabelProjector: (options) => {
			const created = createTabLabelProjector({
				...options,
				agentDir,
				env: { REX_BLOCK: "block:test" },
				createTransport: () => transport,
			});
			projector = created;
			return created;
		},
		createSessionPaneRegistrar: () => ({ start: () => {}, shutdown: () => {} }),
	});
	const ctx = { mode: "tui", cwd: "/work/fixture", ui: { notify: () => {} } } as unknown as ExtensionContext;
	try {
		await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
		await projector?.idle();
		assert.deepEqual(transport.methods, [...LABEL_CHECKS, ...LABEL_CHECKS, "session.set_window_label"]);
		assert.equal(transport.label, "fixture");

		const settled = transport.methods.length;
		handlers.get("session_info_changed")?.({ type: "session_info_changed", name: undefined }, ctx);
		await projector?.idle();
		assert.equal(transport.methods.length, settled);

		state.name = "Named";
		handlers.get("session_info_changed")?.({ type: "session_info_changed", name: "Named" }, ctx);
		await projector?.idle();
		assert.deepEqual(transport.methods.slice(settled), [...LABEL_CHECKS, ...LABEL_CHECKS, "session.set_window_label"]);
		assert.equal(transport.label, "Named");

		const named = transport.methods.length;
		handlers.get("input")?.({ type: "input", source: "rpc" }, ctx);
		await projector?.idle();
		assert.equal(transport.methods.length, named);

		handlers.get("input")?.({ type: "input", source: "interactive" }, ctx);
		await projector?.idle();
		assert.deepEqual(transport.methods.slice(named), LABEL_CHECKS);
	} finally {
		await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" });
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("ordinary Pi prepares a create sent without op before validation, policy and execution", {
	timeout: 30000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "rex-ordinary-prepare-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const saved = ["PI_CODING_AGENT_DIR", "PI_HARNESS_FILE"].map((key) => [key, process.env[key]] as const);
	t.after(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	process.env.PI_HARNESS_FILE = join(root, "agent", "harness.json");
	const faux = fauxProvider({
		provider: "rex-prepare-fixture",
		models: [{ id: "fixture", contextWindow: 100_000, maxTokens: 512 }],
	});
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
		cacheWarming: "off",
	});
	const executed: RexRequest[] = [];
	const inputs: Array<{ toolName: string; input: unknown }> = [];
	const ending = (request: RexRequest): RexResult =>
		request.op === "create"
			? {
					ok: true,
					outcome: "created",
					data: { label: request.label },
					effects: { state: "confirmed", recordId: "split" },
					coverage: { bounded: true },
				}
			: {
					ok: false,
					outcome: request.op === "wait" && request.condition === "text" ? "not_observed" : "observation_failed",
					data: { condition: request.op === "wait" ? request.condition : undefined },
					effects: { state: "none" },
					coverage: { bounded: true },
				};
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir: join(root, "agent"),
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Synthetic Rex argument preparation test.",
		extensionFactories: [
			(pi) =>
				registerRex(pi, {
					createCore: () => ({
						dispose: () => {},
						execute: async (request) => {
							executed.push(request);
							return ending(request);
						},
					}),
					createTabLabelProjector: () => ({
						start: () => {},
						refresh: () => {},
						input: () => {},
						idle: async () => {},
						shutdown: async () => {},
					}),
					createConversationKeeper: () => ({
						start: () => {},
						floated: () => {},
						attention: () => {},
						idle: async () => {},
						shutdown: async () => {},
					}),
					createSessionPaneRegistrar: () => ({ start: () => {}, shutdown: () => {} }),
				}),
			(pi) => {
				pi.on("tool_call", (event) => {
					if (event.toolName.startsWith("rex_"))
						inputs.push({ toolName: event.toolName, input: structuredClone(event.input) });
				});
			},
		],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: join(root, "agent"),
		modelRuntime,
		model: faux.getModel(),
		thinkingLevel: "off",
		settingsManager,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(root),
		tools: ["rex_terminal", "rex_wait"],
	});
	t.after(() => session.dispose());
	await session.bindExtensions({ mode: "print" });
	const split = {
		kind: "split",
		direction: "right",
		focus: false,
		keepOpen: false,
		label: "Reader",
		command: ["reader", "/docs/report.md"],
	};
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("rex_terminal", split, { id: "split" }),
				fauxToolCall("rex_wait", { op: "wait", condition: "text", text: "READY" }, { id: "text-wait" }),
				fauxToolCall("rex_wait", { op: "wait", condition: "status", state: "done" }, { id: "status-wait" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Done."),
	]);
	await session.prompt("Open the published document beside the conversation.", { expandPromptTemplates: false });
	const create = executed.find((request) => request.op === "create");
	assert.deepEqual(create, { op: "create", ...split }, "the core executes the prepared create");
	assert.deepEqual(inputs.find((entry) => entry.toolName === "rex_terminal")?.input, { op: "create", ...split });
	const result = (id: string) => {
		const message = session.messages.find((entry) => entry.role === "toolResult" && entry.toolCallId === id);
		assert.ok(message?.role === "toolResult", id);
		return message;
	};
	assert.equal(result("split").isError, false);
	assert.equal(result("text-wait").isError, false, "not_observed is a normal wait ending");
	assert.equal(result("status-wait").isError, true, "other wait endings stay tool errors");
});
