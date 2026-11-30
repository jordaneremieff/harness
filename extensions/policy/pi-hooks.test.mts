/** Controlled real Pi dispatcher tests. No provider, credential, or external tool executes. */
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentEvent, AgentMessage, AgentTurnContext } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionBoundaryDraft, TurnEndEvent } from "@earendil-works/pi-coding-agent";

import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { PACKAGE_CATALOG } from "./catalog.ts";
import { proposalRevision, RuleRegistry } from "./local-rules.ts";
import type { FactsProgram } from "./program.ts";

const piRoot = process.env.PI_POLICY_TEST_PI_ROOT
	? resolve(process.env.PI_POLICY_TEST_PI_ROOT)
	: resolve(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "..");
const nestedCore = join(piRoot, "node_modules/@earendil-works/pi-agent-core");
const coreRoot = existsSync(join(nestedCore, "dist/agent-loop.js")) ? nestedCore : resolve(piRoot, "../pi-agent-core");
const host = await import(pathToFileURL(join(piRoot, "dist/index.js")).href);
const { loadExtensions } = await import(pathToFileURL(join(piRoot, "dist/core/extensions/loader.js")).href);
const { runAgentLoop } = await import(pathToFileURL(join(coreRoot, "dist/agent-loop.js")).href);
const version = JSON.parse(await readFile(join(piRoot, "package.json"), "utf8")).version;
const model = {
	provider: "controlled",
	id: "controlled",
	api: "openai-completions",
	name: "Controlled",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const observe = { op: "exists" as const, path: ["outcome"] };
const audit = { session: "controlled", model: null, at: new Date().toISOString() };
const inputSchema = obj(
	{
		old: opt(str()),
		name: opt(str()),
		order: opt(int()),
		fail: opt(bool()),
	},
	{ open: false },
);
type ControlledTool = {
	name: string;
	description: string;
	parameters: unknown;
	execute: (
		id: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	) => Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown; terminate?: boolean }>;
};

async function setup(programs: Array<[string, FactsProgram]>, mode = "enforce", later?: (pi: unknown) => void) {
	const base = await mkdtemp(join(tmpdir(), "policy-hooks-"));
	const dir = join(base, "policy");
	const registry = new RuleRegistry(dir);
	for (const [id, program] of programs) {
		const proposal = await registry.proposeAdd(
			{
				id,
				purpose: "Exercise controlled tool policy behavior.",
				authority: "exact",
				matcher: { kind: "declarative", language: "facts/v1", spec: program },
				note: `Policy ${id}.`,
			},
			"Controlled test",
			{ ...audit, surface: "agent-tool" },
		);
		await registry.decide(
			proposal.id,
			"approved",
			undefined,
			{ ...audit, surface: "command" },
			proposalRevision(proposal),
		);
	}
	const previous = process.env.PI_POLICY_DIR;
	process.env.PI_POLICY_DIR = dir;
	let loaded: Awaited<ReturnType<typeof loadExtensions>>;
	try {
		loaded = await loadExtensions([resolve(import.meta.dirname, "index.ts")], base);
	} finally {
		if (previous === undefined) delete process.env.PI_POLICY_DIR;
		else process.env.PI_POLICY_DIR = previous;
	}
	assert.deepEqual(loaded.errors, []);
	assert.equal(loaded.extensions[0]?.shortcuts.get("ctrl+alt+p")?.description, "Open the policy view");
	if (later) {
		const loader = await import(pathToFileURL(join(piRoot, "dist/core/extensions/loader.js")).href);
		loaded.extensions.push(
			await loader.loadExtensionFromFactory(later, base, host.createEventBus(), loaded.runtime, "controlled-later"),
		);
	}
	const session = host.SessionManager.inMemory(base);
	const promptTimestamp = Date.now();
	const runner = new host.ExtensionRunner(loaded.extensions, loaded.runtime, base, session, {});
	const errors: unknown[] = [];
	runner.onError((error: unknown) => errors.push(error));
	const controller = new AbortController();
	let tools: ControlledTool[] = [];
	let requestCount = 0;
	const requestContexts: unknown[][] = [];
	const actions = {
		sendMessage: () => assert.fail("Policy must not send a message to force a turn"),
		sendUserMessage: () => assert.fail("Policy must not force a user turn"),
		appendEntry: (customType: string, data?: unknown) => {
			session.appendCustomEntry(customType, data);
		},
		setSessionName: () => {},
		getSessionName: () => undefined,
		setLabel: () => {},
		getActiveTools: () => tools.map((t) => t.name),
		getAllTools: () =>
			tools.map((t) => ({
				...t,
				sourceInfo: { path: "controlled", source: "sdk", scope: "temporary", origin: "top-level" },
			})),
		setActiveTools: () => {},
		refreshTools: () => {},
		getCommands: () => [],
		setModel: async () => true,
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
	};
	runner.bindCore(actions, {
		getModel: () => model,
		getScopedModels: () => [],
		isIdle: () => true,
		isProjectTrusted: () => true,
		getSignal: () => controller.signal,
		abort: () => controller.abort(),
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "Controlled policy test",
	});
	runner.setFlagValue("policy-mode", mode);
	await runner.emit({ type: "session_start", reason: "startup" });
	const invoke = async (name: string, params: unknown) => {
		const registered = runner
			.getAllRegisteredTools()
			.find((tool: { definition: { name: string } }) => tool.definition.name === name);
		assert.ok(registered);
		return registered.definition.execute("inspection", params, undefined, () => {}, runner.createContext());
	};
	const states = async () => JSON.parse((await invoke("policy_rules", { view: "state" })).content[0].text);
	const endings: string[] = [];
	const run = async (
		calls: Array<{ id: string; name?: string; arguments: Record<string, unknown> }>,
		options: { endAfterTurn?: boolean; stopReason?: AssistantMessage["stopReason"]; continueSession?: boolean } = {},
	) => {
		let supplied = false;
		let turnIndex = -1;
		const initialRequests = requestCount;
		const messageIds = new WeakMap<object, string>();
		const finishedTurns: Array<{ stopReason: AssistantMessage["stopReason"]; action: "end" | undefined }> = [];
		const entryId = (message: object) => {
			const id = messageIds.get(message);
			assert.ok(id, "Boundary messages must already have session entries");
			return id;
		};
		const stream = async (_model: unknown, context: { messages: unknown[] }) => {
			requestCount++;
			requestContexts.push(context.messages);
			const content = supplied
				? [{ type: "text", text: "Finished" }]
				: calls.map((call) => ({
						type: "toolCall",
						id: call.id,
						name: call.name ?? "sample",
						arguments: call.arguments,
					}));
			const message = {
				role: "assistant",
				content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage,
				stopReason: supplied ? "stop" : (options.stopReason ?? "toolUse"),
				timestamp: Date.now(),
			};
			supplied = true;
			return {
				async *[Symbol.asyncIterator]() {
					if (message.stopReason === "error" || message.stopReason === "aborted") {
						yield { type: "error", reason: message.stopReason, error: message };
					} else {
						yield { type: "done", reason: message.stopReason, message };
					}
				},
				result: async () => message,
			};
		};
		const prepared = await runner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "Run controlled tools" },
			{
				cwd: base,
				selectedTools: tools.map((tool) => tool.name),
			},
		);
		const preparationMessages = prepared.messages.map((message: Record<string, unknown>) => ({
			...message,
			role: "custom",
			timestamp: Date.now(),
		}));
		const messages = await runAgentLoop(
			[{ role: "user", content: "Run controlled tools", timestamp: promptTimestamp }, ...preparationMessages],
			{
				systemPrompt: "Controlled test",
				messages: options.continueSession ? session.buildSessionProjection().messages : [],
				tools,
			},
			{
				model,
				convertToLlm: (messages: AgentMessage[]) => host.convertToLlm(messages),
				transformContext: (messages: unknown[]) => runner.emitContext(messages),
				beforeToolCall: ({ toolCall, args }: { toolCall: { id: string; name: string }; args: unknown }) =>
					runner.emitToolCall({ type: "tool_call", toolCallId: toolCall.id, toolName: toolCall.name, input: args }),
				afterToolCall: ({
					toolCall,
					args,
					result,
					isError,
				}: {
					toolCall: { id: string; name: string };
					args: unknown;
					result: Record<string, unknown>;
					isError: boolean;
				}) =>
					runner.emitToolResult({
						type: "tool_result",
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						input: args,
						...result,
						isError,
					}),
				finishTurn: ({ message, toolResults }: AgentTurnContext) => {
					assert.ok(toolResults.every((result) => endings.includes(result.toolCallId)));
					const hardExit = message.stopReason === "error" || message.stopReason === "aborted";
					const action = options.endAfterTurn && !hardExit ? "end" : undefined;
					finishedTurns.push({ stopReason: message.stopReason, action });
					return action ? { action } : undefined;
				},
			},
			async (event: AgentEvent) => {
				switch (event.type) {
					case "tool_execution_end":
						endings.push(event.toolCallId);
						await runner.emit(event);
						break;
					case "message_end": {
						const replacement = await runner.emitMessageEnd(event);
						assert.equal(replacement, undefined, "This fixture does not apply message replacements");
						const message = event.message;
						const id =
							message.role === "custom"
								? session.appendCustomMessageEntry(
										message.customType,
										message.content,
										message.display,
										message.details,
									)
								: session.appendMessage(message);
						messageIds.set(message, id);
						break;
					}
					case "turn_end": {
						const stopReason = (event.message as AssistantMessage).stopReason;
						const outcome = stopReason === "error" || stopReason === "aborted" ? stopReason : "completed";
						const boundary = await runner.emitBoundary(
							{
								...event,
								turnIndex,
								messageEntryId: entryId(event.message),
								toolResultEntryIds: event.toolResults.map(entryId),
								outcome,
							},
							(entries: SessionBoundaryDraft[]) => {
								assert.deepEqual(entries, [], "Policy hook tests do not apply boundary drafts");
								const projection = session.buildSessionProjection();
								return {
									contextEntries: projection.entries,
									contextMessages: projection.messages,
									llmMessages: host.convertToLlm(projection.messages),
									pendingMessages: [],
									canContinue: outcome === "completed" && !controller.signal.aborted,
								};
							},
						);
						assert.equal(boundary.valid, true);
						assert.equal(boundary.continue, false, "Policy must not request boundary continuation");
						break;
					}
					case "turn_start":
						await runner.emit({ ...event, turnIndex: ++turnIndex, timestamp: Date.now() });
						break;
					default:
						await runner.emit(event);
				}
			},
			controller.signal,
			stream,
		);
		if (options.endAfterTurn) {
			const stopReason = options.stopReason ?? "toolUse";
			const hardExit = stopReason === "error" || stopReason === "aborted";
			assert.deepEqual(finishedTurns, [{ stopReason, action: hardExit ? undefined : "end" }]);
			assert.equal(requestCount - initialRequests, 1, "The loop must not make a request after the end decision");
		}
		return { messages, finishedTurns };
	};
	const telemetry = async () => {
		await runner.emit({ type: "session_shutdown", reason: "quit" });
		const segments = join(dir, "telemetry");
		const names = (await readdir(segments).catch(() => [] as string[]))
			.filter((name) => /^\d{4}-\d{2}-\d{2}\.\d{6}\.jsonl$/.test(name))
			.sort();
		return (
			await Promise.all(
				names.map(async (name) =>
					(
						await readFile(join(segments, name), "utf8")
					)
						.trim()
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line)),
				),
			)
		).flat();
	};
	return {
		base,
		runner,
		registry,
		controller,
		run,
		invoke,
		states,
		requestContexts,
		endings,
		errors,
		telemetry,
		setTools: (next: ControlledTool[]) => {
			tools = next;
		},
		requests: () => requestCount,
		cleanup: () => rm(base, { recursive: true, force: true }),
	};
}
it("lets valid large ordinary writes and edits pass the built-in schema rule", async () => {
	const f = await setup([]);
	try {
		f.setTools([host.createWriteTool(f.base), host.createEditTool(f.base)]);
		const secret = `private-write-marker-${"x".repeat(300_000)}`;
		await f.run([{ id: "large-write", name: "write", arguments: { path: "fixture.txt", content: secret } }]);
		assert.equal((await readFile(join(f.base, "fixture.txt"), "utf8")) === secret, true);
		await f.run([
			{
				id: "large-edit",
				name: "edit",
				arguments: { path: "fixture.txt", edits: [{ oldText: secret, newText: "done" }] },
			},
		]);
		assert.equal(await readFile(join(f.base, "fixture.txt"), "utf8"), "done");
		const records = await f.telemetry();
		for (const id of ["large-write", "large-edit"]) {
			const record = records.find((entry) => entry.callId === id);
			assert.equal(record?.outcome, "success");
			assert.equal(record?.observationComplete, false);
			const rows = record?.policy?.evaluations.filter((entry: { id: string }) => entry.id === "arguments.schema");
			assert.deepEqual(
				rows?.map((entry: { truth: unknown; deny: boolean }) => [entry.truth, entry.deny]),
				[["unknown", false]],
			);
		}
		assert.equal(JSON.stringify(records).includes("private-write-marker-"), false);
		assert.deepEqual(f.errors, []);
	} finally {
		await f.cleanup();
	}
});

const observeProgram: FactsProgram = {
	phase: "completion",
	when: { op: "exists", path: ["outcome"] },
	action: { kind: "observe", label: "completed" },
	onUnavailable: "skip",
	state: { observe },
};
const renameProgram: FactsProgram = {
	phase: "input",
	selector: { tools: ["sample"] },
	when: { op: "exists", path: ["input", "old"] },
	action: { kind: "rename-key", path: [], from: "old", to: "name" },
	onUnavailable: "skip",
};
const errorProgram: FactsProgram = {
	phase: "result",
	when: { op: "eq", path: ["result", "details", "failed"], value: true },
	action: { kind: "assert-error" },
	onUnavailable: "skip",
};
const contextProgram: FactsProgram = {
	phase: "context",
	selector: { tools: ["sample"] },
	when: { op: "gte", path: ["state", "count"], value: 1 },
	action: { kind: "guide", text: "Review the completed calls." },
	onUnavailable: "skip",
	state: { observe: { op: "eq", path: ["outcome", "kind"], value: "success" }, once: "period" },
};

describe(`ordinary Pi ${version} policy hooks`, () => {
	it("executes contextual rejection and complete native command selections against isolated state", async () => {
		const f = await setup([]);
		try {
			f.setTools(host.wrapRegisteredTools(f.runner.getAllRegisteredTools(), f.runner));
			const submit = async (id: string) => {
				await f.run([
					{
						id: `propose-${id}`,
						name: "policy_propose",
						arguments: {
							operation: "add",
							id,
							purpose: "Bound scans.",
							authority: "exact",
							reason: "Protect scans.",
							note: "Bound scans.",
							match: { command: "scan" },
						},
					},
				]);
				const p = (await f.registry.snapshot()).pending.find((p) => p.ruleId === id);
				assert.ok(p);
				return p;
			};
			const rejected = await submit("local.reject");
			await f.run([
				{
					id: "reject",
					name: "policy_control",
					arguments: {
						operation: "reject",
						proposalId: rejected.id,
						revision: proposalRevision(rejected),
						authorization: "The operator said reject that proposal; the preceding artifact is local.reject.",
					},
				},
			]);
			assert.equal((await f.registry.snapshot()).pending.length, 0);
			const p = await submit("local.complete");
			const command = f.runner.getRegisteredCommands().find((command: { name: string }) => command.name === "policy");
			assert.ok(command);
			const provider = new CombinedAutocompleteProvider([command], f.base);
			const line = "/policy approve local.complete";
			const suggestions = await provider.getSuggestions([line], 0, line.length, {
				signal: new AbortController().signal,
			});
			assert.ok(suggestions);
			const item = suggestions.items.find((item) => item.label === "local.complete · exact");
			assert.ok(item);
			assert.match(item.value, new RegExp(proposalRevision(p)));
			const applied = provider.applyCompletion([line], 0, line.length, item, suggestions.prefix);
			assert.equal(applied.lines[0].trim(), `/policy approve ${p.id} exact ${proposalRevision(p)}`);
			await command.handler(applied.lines[0].trim().slice("/policy ".length), f.runner.createCommandContext());
			assert.equal((await f.registry.snapshot()).pending.length, 0);
			assert.ok((await f.registry.snapshot()).records.has(p.ruleId));
			await submit("local.named");
			await command.handler("reject local.named", f.runner.createCommandContext());
			assert.equal((await f.registry.snapshot()).pending.length, 0);
			const reset = await f.invoke("policy_control", { operation: "reset-preview", id: "--all" });
			await f.run([
				{
					id: "reset",
					name: "policy_control",
					arguments: {
						operation: "reset",
						id: "--all",
						revision: reset.details.revision,
						reason: "Start a fresh observation period.",
						authorization: "The operator selected a reset of all observation periods.",
					},
				},
			]);
			const stale = await f.run([
				{
					id: "stale-reset",
					name: "policy_control",
					arguments: {
						operation: "reset",
						id: "--all",
						revision: reset.details.revision,
						reason: "Reset again.",
						authorization: "The operator repeated the reset.",
					},
				},
			]);
			assert.match(JSON.stringify(stale.messages), /Observation period revision changed/);
			const control = async (operation: string, input: Record<string, unknown>) => {
				const run = await f.run([
					{
						id: `control-${operation}`,
						name: "policy_control",
						arguments: {
							operation,
							...input,
							authorization: "The operator selected this exact control in the controlled conversation.",
						},
					},
				]);
				assert.ok(
					run.messages.some(
						(message: { role: string; toolName?: string; isError?: boolean }) =>
							message.role === "toolResult" && message.toolName === "policy_control" && !message.isError,
					),
					JSON.stringify(run.messages),
				);
			};
			for (const operation of ["disable", "enable", "effect", "retire"]) {
				const target = await f.invoke("policy_control", { operation: "inspect", id: "routing.cat-read" });
				await control(operation, {
					id: "routing.cat-read",
					revision: target.details.revision,
					reason: "Selected native control.",
					...(operation === "effect" ? { effect: "steer" } : {}),
				});
			}
			const plan = await f.invoke("policy_control", { operation: "import-preview", selection: "--all" });
			await control("import", { selection: "--all", revision: plan.details.revision });
			assert.equal((await f.registry.snapshot()).records.get("routing.cat-read")?.definition.state, "active");
			const artifact = {
				data: { name: "native", kind: "table", source: "controlled", capturedAt: 1, rows: [{ key: "a", value: "b" }] },
				expectedRevision: null,
			};
			const data = await f.invoke("policy_control", { operation: "data-preview", artifact });
			await control("data-set", { artifact, revision: data.details.revision });
			let binding = (await f.registry.snapshot()).data.get("native");
			assert.ok(binding);
			await control("data-remove", { name: "native", revision: binding.revision });
			const path = join(f.base, "data.json");
			await writeFile(path, JSON.stringify(artifact));
			const file = await f.invoke("policy_control", { operation: "data-preview", path });
			await control("data-set-file", { path, revision: file.details.revision });
			binding = (await f.registry.snapshot()).data.get("native");
			assert.ok(binding);
			await control("data-remove", { name: "native", revision: binding.revision });
			assert.equal((await f.registry.snapshot()).data.size, 0);
			const mode = await f.invoke("policy_control", { operation: "mode" });
			assert.equal(mode.details.mode, "enforce");
			const telemetry = await f.invoke("policy_control", {
				operation: "telemetry",
				from: "2026-01-01",
				to: "2026-01-01",
			});
			assert.match(telemetry.content[0].text, /^Policy telemetry: 2026-01-01 through 2026-01-01 /);
			assert.equal(telemetry.structuredContent.selection.kind, "dates");
			assert.equal(telemetry.structuredContent.recording.writer.scope, "this-process-since-start");
			assert.equal(telemetry.structuredContent.continuation.nextCursor, null);
			assert.deepEqual(telemetry.details, telemetry.structuredContent);
			const instants = await f.invoke("policy_control", {
				operation: "telemetry",
				since: "2026-01-01T09:00:00+11:00",
				until: "2026-01-01T10:00:00+11:00",
			});
			assert.equal(instants.structuredContent.selection.untilUtc, "2025-12-31T23:00:00.000Z");
			await assert.rejects(
				f.invoke("policy_control", {
					operation: "telemetry",
					from: "2026-01-01",
					to: "2026-01-01",
					since: "2026-01-01T09:00:00Z",
				}),
				/Invalid policy control fields/,
			);
			const inspected = await f.invoke("policy_control", { operation: "mode" });
			assert.deepEqual(inspected.structuredContent, inspected.details);
			await f.telemetry();
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
	it("activates a pending rule through the native tool pipeline and enforces its selected effect", async () => {
		const f = await setup([]);
		try {
			let executions = 0;
			f.setTools([
				...host.wrapRegisteredTools(f.runner.getAllRegisteredTools(), f.runner),
				{
					name: "sample",
					description: "controlled",
					parameters: inputSchema,
					execute: async () => {
						executions++;
						return { content: [{ type: "text" as const, text: "body" }], details: {} };
					},
				},
			]);
			await f.run([
				{
					id: "propose",
					name: "policy_propose",
					arguments: {
						operation: "add",
						id: "local.controlled",
						purpose: "Block a selected sample argument.",
						authority: "steer-or-block",
						reason: "Exercise selected effect.",
						note: "Do not pass old.",
						language: "facts/v1",
						program: {
							phase: "input",
							selector: { tools: ["sample"] },
							when: { op: "exists", path: ["input", "old"] },
							action: { kind: "deny" },
							onUnavailable: "skip",
						},
					},
				},
			]);
			const p = (await f.registry.snapshot()).pending.find((entry) => entry.ruleId === "local.controlled");
			assert.ok(p);
			await f.run([{ id: "before", arguments: { old: "value" } }]);
			assert.equal(executions, 1);
			await f.run([
				{
					id: "approve",
					name: "policy_approve",
					arguments: {
						proposalId: p.id,
						proposalRevision: proposalRevision(p),
						effect: "block",
						authorization: "The test supplies approval of this exact pending rule as a blocking rule.",
					},
				},
			]);
			assert.equal((await f.registry.snapshot()).pending.length, 0);
			assert.match(JSON.stringify(f.requestContexts), /approval-tool|Approval does not change session mode/);
			const after = await f.run([{ id: "after", arguments: { old: "value" } }]);
			assert.equal(executions, 1);
			assert.match(JSON.stringify(after.messages), /Do not pass old/);
			await f.telemetry();
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
	it("supplies the installed shell contract before the first bash selection without another request", async () => {
		const f = await setup([]);
		try {
			let executions = 0;
			f.setTools([
				{
					name: "bash",
					description: "inert shell fixture",
					parameters: obj({ command: str() }, { open: true }),
					execute: async () => {
						assert.match(JSON.stringify(f.requestContexts[0]), /Shell contract snapshot/);
						executions++;
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				},
			]);
			await f.run([{ id: "shell-first", name: "bash", arguments: { command: "printf safe" } }], { endAfterTurn: true });
			assert.equal(executions, 1);
			assert.equal(f.requests(), 1);
			assert.match(JSON.stringify(f.requestContexts[0]), /Bound rg --files/);
			await f.run([], { endAfterTurn: true, continueSession: true });
			assert.equal(f.requests(), 2);
			assert.equal(JSON.stringify(f.requestContexts[1]).match(/Shell contract snapshot/g)?.length, 1);
			await f.telemetry();
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
	it("ends a complete nonterminating tool batch through finishTurn and dispatches a populated turn boundary", async () => {
		const boundaries: TurnEndEvent[] = [];
		const f = await setup([], "enforce", (pi) => {
			(pi as ExtensionAPI).on("turn_end", (event, ctx) => {
				boundaries.push(event);
				assert.deepEqual(event.entries, []);
				assert.equal(event.continue, false);
				assert.equal(event.outcome, "completed");
				assert.equal(event.turnIndex, 0);
				const messageEntry = ctx.sessionManager.getEntry(event.messageEntryId);
				assert.ok(messageEntry?.type === "message");
				assert.deepEqual(messageEntry.message, event.message);
				assert.deepEqual(
					messageEntry,
					event.context.contextEntries.find((entry) => entry.sourceEntry.id === event.messageEntryId)?.sourceEntry,
				);
				assert.deepEqual(
					event.toolResultEntryIds.map((id) => {
						const entry = ctx.sessionManager.getEntry(id);
						assert.ok(entry?.type === "message");
						return entry.message;
					}),
					event.toolResults,
				);
				assert.deepEqual(event.context.contextMessages.slice(-2), event.toolResults);
				assert.deepEqual(event.context.llmMessages.slice(-2), event.toolResults);
				assert.deepEqual(event.context.pendingMessages, []);
				assert.equal(event.context.canContinue, true);
			});
		});
		try {
			f.setTools([
				{
					name: "sample",
					description: "controlled",
					parameters: inputSchema,
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				},
			]);
			const calls = [
				{ id: "first", arguments: {} },
				{ id: "second", arguments: {} },
			];
			const stopped = await f.run(calls, { endAfterTurn: true });
			assert.deepEqual(stopped.finishedTurns, [{ stopReason: "toolUse", action: "end" }]);
			assert.equal(f.requests(), 1);
			assert.equal(boundaries.length, 1);
			assert.deepEqual(
				boundaries[0].toolResults.map((result) => result.toolCallId),
				["first", "second"],
			);
			assert.deepEqual(stopped.messages.slice(-2), boundaries[0].toolResults);
			await f.telemetry();
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}

		const natural = await setup([]);
		try {
			natural.setTools([
				{
					name: "sample",
					description: "controlled",
					parameters: inputSchema,
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				},
			]);
			const result = await natural.run([
				{ id: "first", arguments: {} },
				{ id: "second", arguments: {} },
			]);
			assert.equal(natural.requests(), 2);
			assert.deepEqual(result.finishedTurns, [
				{ stopReason: "toolUse", action: undefined },
				{ stopReason: "stop", action: undefined },
			]);
			await natural.telemetry();
			assert.deepEqual(natural.errors, []);
		} finally {
			await natural.cleanup();
		}
	});

	for (const stopReason of ["error", "aborted"] as const) {
		it(`preserves the ${stopReason} response hard exit without an end decision`, async () => {
			const boundaries: TurnEndEvent[] = [];
			const f = await setup([], "enforce", (pi) => {
				(pi as ExtensionAPI).on("turn_end", (event) => {
					boundaries.push(event);
				});
			});
			try {
				const result = await f.run([], { endAfterTurn: true, stopReason });
				assert.deepEqual(result.finishedTurns, [{ stopReason, action: undefined }]);
				assert.equal(f.requests(), 1);
				assert.equal(boundaries.length, 1);
				assert.equal(boundaries[0].outcome, stopReason);
				assert.equal(boundaries[0].context.canContinue, false);
				assert.deepEqual(boundaries[0].toolResultEntryIds, []);
				await f.telemetry();
				assert.deepEqual(f.errors, []);
			} finally {
				await f.cleanup();
			}
		});
	}

	it("retains final chained failures through later same-batch success before the next real model request", async () => {
		let releaseSecond = () => {};
		let releaseSuccess = () => {};
		const firstEnded = new Promise<void>((resolve) => {
			releaseSecond = resolve;
		});
		const secondEnded = new Promise<void>((resolve) => {
			releaseSuccess = resolve;
		});
		const f = await setup([], "enforce", (pi: unknown) => {
			const api = pi as { on: (name: string, handler: (event: { toolCallId: string }) => unknown) => void };
			api.on("tool_result", (event) => ({ isError: event.toolCallId !== "success" }));
			api.on("tool_execution_end", (event) => {
				if (event.toolCallId === "first") releaseSecond();
				if (event.toolCallId === "second") releaseSuccess();
			});
		});
		try {
			f.setTools(
				["sample", "other"].map((name) => ({
					name,
					description: "controlled",
					parameters: inputSchema,
					execute: async (id: string) => {
						if (id === "second") await firstEnded;
						if (id === "success") await secondEnded;
						return { content: [{ type: "text" as const, text: "body" }], details: {} };
					},
				})),
			);
			await f.run([
				{ id: "success", arguments: {} },
				{ id: "second", name: "other", arguments: {} },
				{ id: "first", arguments: {} },
			]);
			assert.deepEqual(f.endings, ["first", "second", "success"]);
			assert.equal(f.requests(), 2);
			assert.match(JSON.stringify(f.requestContexts[1]), /actual failed assumption or tool contract/);
			const state = (await f.states()).observationPeriods.find(
				(row: { id: string }) => row.id === "recovery.repeated-errors",
			);
			assert.equal(state.count, 0);
			await f.run([]);
			assert.doesNotMatch(JSON.stringify(f.requestContexts[2]), /actual failed assumption or tool contract/);
			await f.telemetry();
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});

	it("does not force a model request for a stopped failing batch and clears retained guidance on reload", async () => {
		const row = PACKAGE_CATALOG.find((entry) => entry.id === "recovery.repeated-errors");
		assert.ok(row?.matcher.kind === "declarative" && row.matcher.language === "facts/v1");
		const f = await setup([]);
		try {
			f.setTools([
				{
					name: "sample",
					description: "controlled",
					parameters: inputSchema,
					execute: async () => {
						throw new Error("controlled failure");
					},
				},
			]);
			await f.run(
				[
					{ id: "first", arguments: {} },
					{ id: "second", arguments: {} },
				],
				{ endAfterTurn: true },
			);
			assert.equal(f.requests(), 1);
			assert.equal((await f.states()).retainedGuidance.length, 1);
			await f.runner.emit({ type: "session_start", reason: "reload" });
			await f.run([]);
			assert.doesNotMatch(JSON.stringify(f.requestContexts[1]), /actual failed assumption or tool contract/);
			await f.telemetry();
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
	it("qualifies decoded conditions with exact raw server and operation facts", async () => {
		const program: FactsProgram = {
			phase: "input",
			selector: {
				tools: ["gateway"],
				operations: ["send"],
				codec: { argumentsPath: ["arguments"], operationPath: ["operation"] },
			},
			when: {
				all: [
					{ op: "eq", path: ["outer", "server"], value: "alpha" },
					{ op: "eq", path: ["originalOuter", "operation"], value: "send" },
					{ op: "exists", path: ["input", "old"] },
				],
			},
			action: { kind: "deny" },
			onUnavailable: "skip",
		};
		const f = await setup([["gateway-gate", program]]);
		try {
			const received: Array<Record<string, unknown>> = [];
			f.setTools([
				{
					name: "gateway",
					description: "controlled envelope",
					parameters: obj(
						{
							server: opt(str()),
							operation: str(),
							arguments: str(),
						},
						{ open: true },
					),
					execute: async (_id, args) => {
						received.push({ ...args });
						return { content: [{ type: "text", text: "received" }], details: {} };
					},
				},
			]);
			const raw = '{"old":"value"}';
			await f.run([
				{ id: "alpha", name: "gateway", arguments: { server: "alpha", operation: "send", arguments: raw } },
				{ id: "beta", name: "gateway", arguments: { server: "beta", operation: "send", arguments: raw } },
				{ id: "missing", name: "gateway", arguments: { operation: "send", arguments: raw } },
				{ id: "malformed", name: "gateway", arguments: { server: "alpha", operation: "send", arguments: "invalid" } },
			]);
			assert.deepEqual(received, [
				{ server: "beta", operation: "send", arguments: raw },
				{ operation: "send", arguments: raw },
				{ server: "alpha", operation: "send", arguments: "invalid" },
			]);
			const records = await f.telemetry();
			assert.equal(records.find((row) => row.callId === "alpha").outcome, "denied");
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
	it("executes validated input corrections and observes final chained result patches in completion order", async () => {
		let releaseFirst = () => {};
		const secondFinalized = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const f = await setup(
			[
				["rename", renameProgram],
				["errors", errorProgram],
				["observe", observeProgram],
			],
			"enforce",
			(pi: unknown) => {
				(pi as { on: (name: string, handler: (event: { isError: boolean }) => unknown) => void }).on(
					"tool_result",
					(event) => ({ details: { failed: event.isError, private: "result-body" } }),
				);
				(pi as { on: (name: string, handler: (event: { toolCallId: string }) => unknown) => void }).on(
					"tool_execution_end",
					(event) => {
						if (event.toolCallId === "second") releaseFirst();
					},
				);
			},
		);
		try {
			const received: Array<Record<string, unknown>> = [];
			f.setTools([
				{
					name: "sample",
					description: "controlled",
					parameters: inputSchema,
					execute: async (_id, args) => {
						received.push({ ...args });
						if (args.order === 1) await secondFinalized;
						return { content: [{ type: "text", text: "private-output" }], details: { failed: args.fail === true } };
					},
				},
			]);
			await f.run(
				[
					{ id: "first", arguments: { old: "private-input", order: 1 } },
					{ id: "second", arguments: { old: "other", order: 2, fail: true } },
				],
				{ endAfterTurn: true },
			);
			assert.deepEqual(received, [
				{ name: "private-input", order: 1 },
				{ name: "other", order: 2, fail: true },
			]);
			assert.deepEqual(f.endings, ["second", "first"]);
			const records = await f.telemetry();
			assert.deepEqual(
				records.map((row) => row.callId),
				["second", "first"],
			);
			assert.equal(records[0].error, true);
			assert.equal(records[0].outcome, "execution-error");
			assert.equal(records[0].policy?.resultCorrected, true);
			assert.equal(records[1].error, false);
			assert.equal(records[1].outcome, "success");
			assert.equal(records[1].policy?.resultCorrected, undefined);
			assert.doesNotMatch(JSON.stringify(records), /private-input|private-output|result-body/);
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
	it("observes and corrects a later execution that reuses an ended provider call id", async () => {
		const f = await setup([["errors", errorProgram]], "enforce");
		try {
			let executions = 0;
			f.setTools([
				{
					name: "sample",
					description: "controlled",
					parameters: inputSchema,
					execute: async (_id, args) => {
						executions++;
						return { content: [{ type: "text", text: "ok" }], details: { failed: args.fail === true } };
					},
				},
			]);
			const first = await f.run([{ id: "reused", arguments: { name: "first" } }]);
			const second = await f.run([{ id: "reused", arguments: { name: "second", fail: true } }], {
				continueSession: true,
			});
			const errorOf = (messages: unknown[]) =>
				(messages as Array<{ role: string; isError?: boolean }>).find((message) => message.role === "toolResult")
					?.isError;
			assert.equal(executions, 2);
			assert.equal(errorOf(first.messages), false);
			assert.equal(errorOf(second.messages), true);
			const records = await f.telemetry();
			assert.deepEqual(
				records.map((row) => [row.callId, row.error, row.outcome]),
				[
					["reused", false, "success"],
					["reused", true, "execution-error"],
				],
			);
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
	it("records denied, invalid, truncated, and unknown-tool calls at the terminal fallback", async () => {
		const denial: FactsProgram = {
			phase: "input",
			when: { op: "eq", path: ["input", "name"], value: "deny" },
			action: { kind: "deny" },
			onUnavailable: "skip",
		};
		const f = await setup([
			["deny", denial],
			["observe", observeProgram],
		]);
		try {
			let executions = 0;
			f.setTools([
				{
					name: "sample",
					description: "controlled",
					parameters: obj({ name: str() }, { open: false }),
					execute: async () => {
						executions++;
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				},
			]);
			await f.run(
				[
					{ id: "denied", arguments: { name: "deny" } },
					{ id: "invalid", arguments: { bad: 1 } },
					{ id: "unknown", name: "missing", arguments: {} },
				],
				{ endAfterTurn: true },
			);
			await f.run([{ id: "truncated", arguments: { name: "ok" } }], { endAfterTurn: true, stopReason: "length" });
			const rows = await f.telemetry();
			assert.equal(executions, 0);
			assert.deepEqual(
				rows.map((row) => row.callId),
				["denied", "invalid", "unknown", "truncated"],
			);
			assert.equal(rows[0].outcome, "denied");
			assert.equal(rows[0].blocked, true);
			assert.ok(rows.slice(1).every((row) => row.outcome === "unexecuted" && row.observationComplete === false));
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
	it("projects tool-scoped context before the next real request without an extra request after a stopped batch", async () => {
		const f = await setup([["context", contextProgram]]);
		try {
			f.setTools([
				{
					name: "sample",
					description: "controlled",
					parameters: obj({}, { open: true }),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				},
			]);
			await f.run([{ id: "first", arguments: {} }], { endAfterTurn: true });
			assert.equal(f.requests(), 1);
			assert.equal(
				(await f.states()).observationPeriods.find((row: { id: string }) => row.id === "context").projected,
				0,
			);
			await f.run([], { continueSession: true });
			assert.equal(f.requests(), 2);
			assert.match(JSON.stringify(f.requestContexts[1]), /Review the completed calls/);
			await f.run([], { continueSession: true });
			assert.equal(f.requests(), 3);
			assert.match(JSON.stringify(f.requestContexts[2]), /Review the completed calls/);
			assert.equal(
				(await f.states()).observationPeriods.find((row: { id: string }) => row.id === "context").projected,
				1,
			);
			await f.telemetry();
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
	it("retains the own denial decision when Pi substitutes abort after the hook", async () => {
		let controller: AbortController;
		const f = await setup([
			[
				"deny",
				{ phase: "input", when: { op: "exists", path: ["input"] }, action: { kind: "deny" }, onUnavailable: "skip" },
			],
		]);
		controller = f.controller;
		try {
			f.setTools([
				{
					name: "sample",
					description: "controlled",
					parameters: obj({}, { open: true }),
					execute: async () => assert.fail("Denied tool must not execute"),
				},
			]);
			const original = f.runner.emitToolCall.bind(f.runner);
			f.runner.emitToolCall = async (event: unknown) => {
				const decision = await original(event);
				controller.abort();
				return decision;
			};
			await f.run([{ id: "aborted", arguments: {} }], { endAfterTurn: true });
			const rows = await f.telemetry();
			assert.equal(rows.length, 1);
			assert.equal(rows[0].outcome, "unexecuted");
			assert.equal(rows[0].abortRequested, true);
			assert.equal(rows[0].errorKind, "aborted");
			assert.equal(rows[0].policy.decision, "deny");
			assert.equal(rows[0].blocked, undefined);
			assert.deepEqual(f.errors, []);
		} finally {
			await f.cleanup();
		}
	});
});
