import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	type Message,
	InMemoryCredentialStore,
	InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { CAPACITY_REQUEST, CAPACITY_STATE, capacityTurnEnd, readCapacityState } from "./capacity.ts";
import registerStash from "./index.ts";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { listStashes } from "./store.ts";

const config = { enabled: true, checkpointPercent: 60, decisionPercent: 70, stopPercent: 95 };

async function runtime(
	t: TestContext,
	options: { stash?: boolean; abortAtBoundary?: boolean; gate?: boolean; codemode?: boolean; persist?: boolean } = {},
) {
	const root = await mkdtemp(join(tmpdir(), "stash-capacity-runtime-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const savedContext = ["PI_CODING_AGENT_DIR", "PI_HARNESS_FILE"].map((key) => [key, process.env[key]] as const);
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	process.env.PI_HARNESS_FILE = join(root, "agent", "harness.json");
	t.after(() => {
		for (const [key, value] of savedContext) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const faux = fauxProvider({
		provider: "capacity-fixture",
		models: [{ id: "fixture", contextWindow: 10_000, maxTokens: 512 }],
		tokenSize: { min: 64, max: 64 },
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
	let usageTokens = 100;
	let session: AgentSession;
	const errors: string[] = [];
	const executed: string[] = [];
	const fixture: ExtensionFactory = (pi) => {
		// The fixture controls reported provider usage through Pi's message replacement contract.
		pi.on("message_end", (event) => {
			if (event.message.role !== "assistant") return;
			return {
				message: {
					...event.message,
					usage: {
						input: usageTokens,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: usageTokens,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			};
		});
		if (options.abortAtBoundary) {
			pi.on("turn_end", () => {
				session.agent.abort();
			});
		}
		if (options.gate) {
			pi.events.on("harness:continuity-tools", (value) => {
				const request = value as {
					declare(tool: { name: string; act: string; accepts?: (input: unknown) => boolean }): void;
				};
				request.declare({ name: "fake_compact", act: "compaction" });
				request.declare({
					name: "fake_resolve",
					act: "worker-resolution",
					accepts: (input) => {
						const mode = (input as { mode?: string }).mode;
						if (mode === "throw") throw new Error("refused form");
						return mode === "report";
					},
				});
				void Promise.resolve().then(() => request.declare({ name: "fake_late", act: "compaction" }));
			});
			pi.on("tool_call", (event) =>
				event.toolName === "other_blocked"
					? { block: true, reason: "Another extension refused this call." }
					: undefined,
			);
			for (const name of [
				"fixture_read",
				"fake_compact",
				"fake_resolve",
				"fake_late",
				"other_blocked",
				"fixture_enable_gate",
			])
				pi.registerTool({
					name,
					label: name,
					description: "Synthetic gate fixture",
					parameters: obj({ mode: opt(str()) }),
					execute: async () => {
						executed.push(name);
						if (name === "fixture_enable_gate") process.env.PI_STASH_CAPACITY = "1";
						return { content: [{ type: "text", text: "done" }], details: {} };
					},
				});
		}
		if (options.stash || options.gate) registerStash(pi);
		else {
			pi.on("turn_end", (event) => ({
				entries: [
					...event.entries,
					{ type: "custom", customType: "fixture-before-capacity", data: event.messageEntryId },
				],
			}));
			pi.on("turn_end", (event, ctx) => capacityTurnEnd(event, ctx, config));
		}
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
		systemPrompt: "Synthetic capacity test.",
		extensionFactories: [fixture, ...(options.codemode ? [createCodemodeExtension({ models: false })] : [])],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const sessionOptions = {
		cwd: root,
		agentDir: join(root, "agent"),
		modelRuntime,
		model: faux.getModel(),
		thinkingLevel: "off" as const,
		settingsManager,
		resourceLoader: loader,
		tools: options.gate
			? [
					"stash_write",
					"stash_read",
					"stash_edit",
					"stash_complete",
					"stash_rotate",
					"fixture_read",
					"fake_compact",
					"fake_resolve",
					"fake_late",
					"other_blocked",
					"fixture_enable_gate",
					...(options.codemode ? ["codemode"] : []),
				]
			: options.stash
				? ["stash_write"]
				: [],
	};
	async function start(sessionManager: SessionManager) {
		({ session } = await createAgentSession({ ...sessionOptions, sessionManager }));
		await session.bindExtensions({
			mode: "print",
			onError: (error) => {
				errors.push(error.error);
			},
		});
	}
	await start(options.persist ? SessionManager.create(root, join(root, "sessions")) : SessionManager.inMemory(root));
	t.after(() => session.dispose());
	return {
		root,
		get session() {
			return session;
		},
		async restart(manager: SessionManager) {
			await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			await loader.reload();
			assert.deepEqual(loader.getExtensions().errors, []);
			await start(manager);
		},
		faux,
		errors,
		executed,
		setUsage: (tokens: number) => {
			usageTokens = tokens;
		},
		state: () => readCapacityState({ sessionManager: session.sessionManager }),
		requests: () =>
			session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === CAPACITY_REQUEST),
		async prompt(responses: Parameters<typeof faux.setResponses>[0], text = "Continue the synthetic task.") {
			faux.setResponses(responses);
			await session.prompt(text, { expandPromptTemplates: false });
			assert.equal(faux.getPendingResponseCount(), 0);
			assert.deepEqual(errors, []);
		},
	};
}

test("ordinary budget notices retain exact request prefixes without a continuation", { timeout: 20000 }, async (t) => {
	process.env.PI_STASH_CAPACITY = "0";
	t.after(() => {
		delete process.env.PI_STASH_CAPACITY;
	});
	t.mock.method(console, "error", () => {});
	const host = await runtime(t, { stash: true });
	const command = host.session.extensionRunner?.getCommand("stash");
	assert.ok(command);
	const ctx = host.session.extensionRunner.createCommandContext();
	const requests: string[] = [];
	const capture: FauxResponseStep = (request) => {
		requests.push(JSON.stringify(request.messages));
		return fauxAssistantMessage("Budget response.");
	};
	await host.prompt([capture]);
	assert.doesNotMatch(requests[0], /\[stash-budget\]/);
	await command.handler("budget 120000 5", ctx);
	await host.prompt([capture]);
	await host.prompt([capture]);
	const notices = () =>
		host.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "stash-budget");
	assert.equal(notices().length, 2);
	assert.match(JSON.stringify(notices()), /host estimate/);
	assert.match(JSON.stringify(notices()), /cumulative cost: unavailable/);
	assert.match(requests[2], /\[stash-budget\]/);
	assert.equal(host.faux.state.callCount, 3);
	await assert.rejects(command.handler("budget 0 5", ctx), /Usage:/);
	await command.handler("budget off", ctx);
	await host.prompt([capture]);
	assert.equal(notices().length, 2, "off retains old notices but appends no new notice");
	for (let index = 1; index < requests.length; index++) {
		const previous = JSON.parse(requests[index - 1]) as Message[];
		assert.deepEqual((JSON.parse(requests[index]) as Message[]).slice(0, previous.length), previous);
	}
	assert.equal(host.faux.state.callCount, 4);
});

test("ordinary budget follows its retained session through reload and restart, not a fork", {
	timeout: 20000,
}, async (t) => {
	t.mock.method(console, "error", () => {});
	const savedCapacity = process.env.PI_STASH_CAPACITY;
	process.env.PI_STASH_CAPACITY = "0";
	t.after(() => {
		if (savedCapacity === undefined) delete process.env.PI_STASH_CAPACITY;
		else process.env.PI_STASH_CAPACITY = savedCapacity;
	});
	const host = await runtime(t, { stash: true, persist: true });
	const run = async (args: string) => {
		const runner = host.session.extensionRunner;
		const command = runner?.getCommand("stash");
		assert.ok(runner && command);
		const before = host.faux.state.callCount;
		await command.handler(args, runner.createCommandContext());
		assert.equal(host.faux.state.callCount, before, "budget commands do not start generation");
		const entry = host.session.sessionManager.getLeafEntry();
		assert.ok(entry?.type === "custom_message" && entry.customType === "stash-budget-status");
		return String(entry.content);
	};
	const countNotices = () =>
		host.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "stash-budget").length;
	const prompt = async (increment: number) => {
		const before = countNotices();
		const calls = host.faux.state.callCount;
		await host.prompt([fauxAssistantMessage("One response.")]);
		assert.equal(host.faux.state.callCount, calls + 1, "budget notices do not start another generation");
		assert.equal(countNotices(), before + increment);
	};
	assert.match(await run("budget 120000 5"), /120000 tokens/);
	await prompt(1);
	const original = host.session.sessionManager;
	const path = original.getSessionFile();
	assert.ok(path);
	const dir = original.getSessionDir();
	const id = original.getSessionId();
	await host.session.reload();
	await prompt(1);
	await host.restart(SessionManager.open(path, dir));
	assert.equal(host.session.sessionManager.getSessionId(), id);
	await prompt(1);
	assert.match(await run("budget"), /120000 tokens/);

	const fork = SessionManager.open(path, dir);
	const leaf = fork.getLeafId();
	assert.ok(leaf);
	fork.createBranchedSession(leaf);
	assert.notEqual(fork.getSessionId(), id);
	await host.restart(fork);
	assert.equal(countNotices(), 3, "fork retains the source history");
	assert.match(await run("budget"), /disabled/);
	await prompt(0);
	await host.restart(SessionManager.create(host.root, dir));
	assert.match(await run("budget"), /disabled/);
	await prompt(0);

	await host.restart(SessionManager.open(path, dir));
	assert.match(await run("budget"), /120000 tokens/);
	assert.match(await run("budget off"), /disabled/);
	await host.restart(SessionManager.open(path, dir));
	await prompt(0);
	assert.match(await run("budget"), /disabled/);
});

const reply = () => fauxAssistantMessage("Synthetic response.");
const calls = (...names: string[]) =>
	fauxAssistantMessage(
		names.map((name, index) =>
			fauxToolCall(name, name === "stash_read" ? { id: "retained" } : {}, { id: `${name}-${index}` }),
		),
		{ stopReason: "toolUse" },
	);

test("ordinary invalid capacity settings reach tool display and the next model request once", {
	timeout: 20000,
}, async (t) => {
	const host = await runtime(t, { gate: true });
	const displayedErrors: string[] = [];
	t.after(
		host.session.subscribe((event) => {
			if (event.type === "tool_execution_end" && event.isError)
				displayedErrors.push(JSON.stringify(event.result.content));
		}),
	);
	const values = {
		PI_STASH_CAPACITY: "1",
		PI_STASH_CHECKPOINT_PERCENT: "95",
		PI_STASH_DECISION_PERCENT: "90",
		PI_STASH_STOP_PERCENT: "98",
	};
	const saved = Object.keys(values).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, values);
	t.after(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	let observed = 0;
	await host.prompt([
		calls("fixture_read"),
		(request) => {
			const errors = request.messages.filter((message) => message.role === "toolResult" && message.isError);
			assert.equal(errors.length, 1);
			assert.match(JSON.stringify(errors[0].content), /checkpointPercent.*decisionPercent/);
			observed++;
			return calls("fixture_read");
		},
		reply(),
	]);
	await host.prompt([calls("fixture_read"), reply()]);
	assert.equal(observed, 1, "the next provider request includes the configuration error");
	assert.equal(displayedErrors.length, 1, "Pi's tool display receives one error result");
	assert.match(displayedErrors[0], /checkpointPercent.*decisionPercent/);
	const results = host.session.messages.filter((message) => message.role === "toolResult");
	assert.deepEqual(
		results.map((message) => message.isError),
		[true, false, false],
	);
	assert.deepEqual(host.executed, ["fixture_read", "fixture_read"]);
});

test("a decision round refuses intake and preserves a declared continuity call", { timeout: 20000 }, async (t) => {
	const host = await runtime(t, { gate: true });
	host.setUsage(9100);
	await host.prompt([calls("fixture_read", "fake_compact"), calls("fixture_read"), reply()]);
	const results = host.session.messages.filter((message) => message.role === "toolResult");
	assert.equal(results[0].isError, true);
	assert.match(JSON.stringify(results[0].content), /Stash decision round/);
	assert.deepEqual(host.executed, ["fake_compact", "fixture_read"]);
});

test("the stop gate preserves accepted continuity forms and refuses late declarations", {
	timeout: 20000,
}, async (t) => {
	const host = await runtime(t, { gate: true });
	host.setUsage(9600);
	await host.prompt([
		calls("fixture_read", "stash_read", "fake_late", "fake_compact"),
		fauxAssistantMessage(
			[
				fauxToolCall("fake_resolve", { mode: "report" }, { id: "accepted" }),
				fauxToolCall("fake_resolve", { mode: "followUp" }, { id: "refused" }),
				fauxToolCall("fake_resolve", { mode: "throw" }, { id: "throws" }),
				fauxToolCall(
					"stash_write",
					{ title: "Capacity", summary: "Retain the task.", checkpoint: true },
					{ id: "saved" },
				),
			],
			{ stopReason: "toolUse" },
		),
		reply(),
	]);
	assert.deepEqual(host.executed, ["fake_compact", "fake_resolve"]);
	for (const id of ["fixture_read-0", "stash_read-1", "fake_late-2", "refused", "throws"]) {
		const message = host.session.messages.find((item) => item.role === "toolResult" && item.toolCallId === id);
		assert.ok(message?.role === "toolResult" && message.isError);
		assert.match(JSON.stringify(message.content), /Stash stop/);
	}
	const saved = host.session.messages.find((item) => item.role === "toolResult" && item.toolCallId === "saved");
	assert.ok(saved?.role === "toolResult" && !saved.isError);
});

for (const name of ["stash_edit", "stash_complete", "stash_rotate"] as const) {
	test(`ordinary stop refuses ${name} before its store operation`, { timeout: 20000 }, async (t) => {
		const host = await runtime(t, { gate: true });
		host.setUsage(9600);
		const args: Parameters<typeof fauxToolCall>[1] =
			name === "stash_edit"
				? { id: "missing", expectedDigest: "a".repeat(64), edits: [{ oldText: "before", newText: "after" }] }
				: name === "stash_complete"
					? { id: "missing", outcome: "done" }
					: { id: "missing" };
		await host.prompt([fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }), reply()]);
		const result = host.session.messages.find((message) => message.role === "toolResult" && message.toolName === name);
		assert.ok(result?.role === "toolResult" && result.isError);
		assert.match(JSON.stringify(result.content), /Stash stop/);
	});
}

test("ordinary codemode nested calls meet the stop gate after controls become enabled", {
	timeout: 30000,
}, async (t) => {
	const saved = process.env.PI_STASH_CAPACITY;
	process.env.PI_STASH_CAPACITY = "0";
	t.after(() => {
		if (saved === undefined) delete process.env.PI_STASH_CAPACITY;
		else process.env.PI_STASH_CAPACITY = saved;
	});
	const host = await runtime(t, { gate: true, codemode: true });
	host.setUsage(9600);
	await host.prompt([
		fauxAssistantMessage(
			fauxToolCall("codemode", {
				code: 'await tools.fixture_enable_gate({}); text(await tools.stash_read({id:"missing"}));',
			}),
			{ stopReason: "toolUse" },
		),
		reply(),
	]);
	const result = host.session.messages.find(
		(message) => message.role === "toolResult" && message.toolName === "codemode",
	);
	assert.ok(result?.role === "toolResult");
	assert.match(JSON.stringify(result.content), /Stash stop/);
	assert.deepEqual(host.executed, ["fixture_enable_gate"]);
	assert.equal(
		host.session.messages.filter((message) => message.role === "toolResult").length,
		1,
		"nested results stay in the parent result",
	);
});

test("release remains reachable at the stop threshold and compaction restores the gate", {
	timeout: 20000,
}, async (t) => {
	const host = await runtime(t, { gate: true });
	host.setUsage(9600);
	await host.prompt([reply(), reply()]);
	await host.session.sendCustomMessage({
		customType: "fixture-owner-input",
		content: "Keep the authorised direction reachable.",
		display: false,
	});
	assert.match(JSON.stringify(host.session.messages), /Keep the authorised direction reachable/);
	const command = host.session.extensionRunner.getCommand("stash");
	assert.ok(command);
	await assert.rejects(
		command.handler("capacity release", host.session.extensionRunner.createCommandContext()),
		/released until the next compaction/,
	);
	await host.prompt([calls("fixture_read"), reply()]);
	assert.deepEqual(host.executed, ["fixture_read"]);
	const firstKept = host.session.sessionManager.getLeafId();
	assert.ok(firstKept);
	host.session.sessionManager.appendCompaction("Retained task.", firstKept, 9600);
	await host.prompt([calls("fixture_read"), reply()]);
	assert.deepEqual(host.executed, ["fixture_read"]);
});

test("another extension's refusal resets the ordinary stop-round counter", { timeout: 20000 }, async (t) => {
	const host = await runtime(t, { gate: true });
	host.setUsage(9600);
	await host.prompt([
		calls("fixture_read"),
		calls("other_blocked"),
		calls("fixture_read"),
		calls("fixture_read"),
		reply(),
	]);
	assert.equal(host.faux.state.callCount, 5);
	assert.deepEqual(host.executed, []);
});

test("an error above the stop threshold reports measured facts once per episode", { timeout: 20000 }, async (t) => {
	const host = await runtime(t, { gate: true });
	const notices: string[] = [];
	host.session.extensionRunner.setUIContext(
		{
			...host.session.extensionRunner.getUIContext(),
			notify: (text) => {
				notices.push(text);
			},
		},
		"tui",
	);
	host.setUsage(9600);
	await host.prompt([reply(), reply()]);
	for (let attempt = 0; attempt < 2; attempt++)
		await host.prompt([
			fauxAssistantMessage("failed", { stopReason: "error", errorMessage: "Synthetic provider failure" }),
		]);
	const failures = notices.filter((text) => text.startsWith("This turn failed at"));
	assert.equal(failures.length, 1);
	assert.match(failures[0], /96\.\d% context use; use \/compact/u);
	assert.doesNotMatch(failures[0], /auto-compaction threshold/u);
});

test("three fully refused stop rounds terminate without a fourth provider request", { timeout: 20000 }, async (t) => {
	const host = await runtime(t, { gate: true });
	host.setUsage(9600);
	await host.prompt([calls("fixture_read"), calls("fixture_read"), calls("fixture_read")]);
	assert.equal(host.faux.state.callCount, 3);
	assert.deepEqual(host.executed, []);
});

test("capacity boundaries add one request per threshold in an ordinary session", { timeout: 20_000 }, async (t) => {
	const host = await runtime(t);
	// Explicit thresholds keep the fixture independent of Pi's projected-context overhead estimate.
	const saved = ["PI_STASH_CHECKPOINT_PERCENT", "PI_STASH_DECISION_PERCENT"].map(
		(key) => [key, process.env[key]] as const,
	);
	t.after(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	process.env.PI_STASH_CHECKPOINT_PERCENT = "60";
	process.env.PI_STASH_DECISION_PERCENT = "70";
	for (const tokens of [100, 3_200]) {
		host.setUsage(tokens);
		await host.prompt([reply()]);
	}
	assert.equal(host.faux.state.callCount, 2);
	assert.equal(host.requests().length, 0);
	assert.equal(host.state().checkpointRequested, false);

	host.setUsage(6_100);
	await host.prompt([
		reply(),
		(context) => {
			assert.ok(
				context.messages.some(
					(message) => message.role === "user" && JSON.stringify(message.content).includes("checkpoint: true"),
				),
			);
			return reply();
		},
	]);
	assert.equal(host.faux.state.callCount, 4);
	assert.equal(host.requests().length, 1);
	assert.equal(host.state().checkpointRequested, true);
	assert.equal(host.state().decisionRequested, false);

	host.setUsage(7_100);
	await host.prompt([
		reply(),
		(context) => {
			assert.ok(
				context.messages.some(
					(message) => message.role === "user" && JSON.stringify(message.content).includes("continuity path"),
				),
			);
			return reply();
		},
	]);
	assert.equal(host.faux.state.callCount, 6);
	assert.equal(host.requests().length, 2);
	assert.equal(host.state().decisionRequested, true);

	for (let turn = 0; turn < 2; turn++) await host.prompt([reply()]);
	assert.equal(host.faux.state.callCount, 8);
	assert.equal(host.requests().length, 2);
	const entries = host.session.sessionManager.getEntries();
	assert.equal(entries.filter((entry) => entry.type === "custom" && entry.customType === CAPACITY_STATE).length, 8);
	assert.equal(
		entries.filter((entry) => entry.type === "custom" && entry.customType === "fixture-before-capacity").length,
		8,
	);
	assert.equal(host.session.isStreaming, false);
});

test("ordinary capacity notices preserve the complete post-hook request prefix", { timeout: 20000 }, async (t) => {
	const host = await runtime(t, { stash: true });
	host.setUsage(9100);
	const requests: Message[][] = [];
	const capture = (request: { messages: readonly Message[] }) => {
		requests.push(JSON.parse(JSON.stringify(request.messages)) as Message[]);
		return reply();
	};
	await host.prompt([capture, capture], "Retain the current task.");
	await host.prompt([capture], "Continue the current task.");
	assert.equal(requests.length, 3);
	assert.equal(host.requests().length, 1);
	for (let index = 1; index < requests.length; index++) {
		const previous = requests[index - 1];
		assert.equal(JSON.stringify(requests[index].slice(0, previous.length)), JSON.stringify(previous));
		assert.equal(getCurrentSystemPrompt(requests[index]), getCurrentSystemPrompt(previous));
	}
	assert.ok(!JSON.stringify(requests[0]).includes("continuity path"));
	assert.ok(JSON.stringify(requests[1].slice(requests[0].length)).includes("continuity path"));
});

for (const stopReason of ["error", "aborted"] as const) {
	test(`capacity records ${stopReason} turns without a continuation`, { timeout: 10_000 }, async (t) => {
		const host = await runtime(t);
		host.setUsage(9_500);
		await host.prompt([fauxAssistantMessage("Synthetic failure.", { stopReason, errorMessage: "Fixture failure" })]);
		assert.equal(host.faux.state.callCount, 1);
		assert.equal(host.requests().length, 0);
		assert.equal(host.state().checkpointRequested, false);
		assert.equal(host.state().decisionRequested, false);
		assert.ok(host.state().turnEntryId);
	});
}

test("abort during a completed boundary prevents the capacity request", { timeout: 10_000 }, async (t) => {
	const host = await runtime(t, { abortAtBoundary: true });
	host.setUsage(9_500);
	await host.prompt([reply()]);
	assert.equal(host.faux.state.callCount, 1);
	assert.equal(host.requests().length, 0);
	assert.equal(host.state().checkpointRequested, false);
	assert.equal(host.state().decisionRequested, false);
});

test("a capacity continuation executes stash_write and saves a private checkpoint", { timeout: 15_000 }, async (t) => {
	const envKeys = [
		"PI_STASH_DIR",
		"PI_STASH_CHECKPOINT_DIR",
		"PI_STASH_CAPACITY",
		"PI_STASH_CHECKPOINT_PERCENT",
		"PI_STASH_DECISION_PERCENT",
		"PI_STASH_INTAKE_TOKEN_BUDGET",
	] as const;
	const saved = envKeys.map((key) => [key, process.env[key]] as const);
	t.after(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	process.env.PI_STASH_CAPACITY = "1";
	process.env.PI_STASH_CHECKPOINT_PERCENT = "60";
	process.env.PI_STASH_DECISION_PERCENT = "70";
	delete process.env.PI_STASH_INTAKE_TOKEN_BUDGET;
	const host = await runtime(t, { stash: true });
	const stashDir = join(host.root, "stashes");
	const checkpointDir = join(host.root, "checkpoints");
	process.env.PI_STASH_DIR = stashDir;
	process.env.PI_STASH_CHECKPOINT_DIR = checkpointDir;
	host.setUsage(6_100);
	await host.prompt([
		reply(),
		fauxAssistantMessage(
			fauxToolCall(
				"stash_write",
				{
					title: "Synthetic checkpoint",
					summary: "The checked decision remains fixed. Continue with the bounded next step.",
					checkpoint: true,
				},
				{ id: "checkpoint-call" },
			),
			{ stopReason: "toolUse" },
		),
		reply(),
	]);
	assert.equal(host.faux.state.callCount, 3);
	assert.equal(host.requests().length, 1);
	const result = host.session.messages.find(
		(message) => message.role === "toolResult" && message.toolCallId === "checkpoint-call",
	);
	assert.ok(result && result.role === "toolResult");
	assert.equal(result.isError, false);
	const details = result.details;
	assert.ok(details && typeof details === "object" && "checkpoint" in details && "path" in details);
	assert.equal(details.checkpoint, true);
	assert.ok(typeof details.path === "string");
	const path = details.path;
	assert.equal("id" in details && details.id, `checkpoint:${basename(path, ".md")}`);
	assert.equal(dirname(path), checkpointDir);
	assert.match(await readFile(path, "utf8"), /The checked decision remains fixed/);
	assert.deepEqual(await listStashes(stashDir), []);
	await host.prompt([reply()]);
	assert.equal(host.faux.state.callCount, 4);
	assert.equal(host.requests().length, 1);
});
