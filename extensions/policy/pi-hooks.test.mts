/** Controlled real Pi dispatcher tests. No provider, credential, or external tool executes. */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentEvent, AgentMessage, AgentTurnContext } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";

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
const _inputSchema = obj(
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
				finishTurn: ({ message }: AgentTurnContext) =>
					options.endAfterTurn && message.stopReason !== "error" && message.stopReason !== "aborted"
						? { action: "end" }
						: undefined,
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
			assert.equal(requestCount - initialRequests, 1, "The loop must not make a request after the end decision");
		}
		return { messages };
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

const _observeProgram: FactsProgram = {
	phase: "completion",
	when: { op: "exists", path: ["outcome"] },
	action: { kind: "observe", label: "completed" },
	onUnavailable: "skip",
	state: { observe },
};
const _renameProgram: FactsProgram = {
	phase: "input",
	selector: { tools: ["sample"] },
	when: { op: "exists", path: ["input", "old"] },
	action: { kind: "rename-key", path: [], from: "old", to: "name" },
	onUnavailable: "skip",
};
const _errorProgram: FactsProgram = {
	phase: "result",
	when: { op: "eq", path: ["result", "details", "failed"], value: true },
	action: { kind: "assert-error" },
	onUnavailable: "skip",
};
const _contextProgram: FactsProgram = {
	phase: "context",
	selector: { tools: ["sample"] },
	when: { op: "gte", path: ["state", "count"], value: 1 },
	action: { kind: "guide", text: "Review the completed calls." },
	onUnavailable: "skip",
	state: { observe: { op: "eq", path: ["outcome", "kind"], value: "success" }, once: "period" },
};

describe(`ordinary Pi ${version} policy hooks`, () => {});
