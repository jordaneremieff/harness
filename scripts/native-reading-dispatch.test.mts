import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { DurableHost } from "../extensions/agent/durable-host.ts";
import {
	answerMessage,
	fixtureRegistry,
	hostOptions,
	toolCallMessage,
} from "../extensions/agent/durable-host-fixture.mts";
import { createTestRuntime, testModel } from "../extensions/agent/test-runtime.mts";
import { pillarsDurableContribution } from "../extensions/pillars/durable.ts";

it("uses the conversation's guard for a fresh reading and charges only the supplied usage", {
	timeout: 15000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "native-reading-"));
	const agentDir = join(root, "agent"),
		corpus = join(root, "corpus");
	await Promise.all([mkdir(agentDir), mkdir(corpus)]);
	await writeFile(
		join(corpus, "README.md"),
		"# Inventory\n\n- [Governance](GOVERNANCE.md)\n- [Scope](principle-scope.md)\n",
	);
	await writeFile(join(corpus, "GOVERNANCE.md"), "# Governance\n");
	await writeFile(join(corpus, "principle-scope.md"), "# Scope\n");
	const env = {
		PI_PILLARS_DIR: join(root, "usage"),
		PI_PILLARS_COLLECT: "0",
		PI_PILLARS_CORPUS: corpus,
		PI_HARNESS_FILE: join(agentDir, "harness.json"),
	};
	const previous = Object.keys(env).map((name) => [name, process.env[name]] as const);
	Object.assign(process.env, env);
	const cleanup: Array<() => void | Promise<void>> = [];
	t.after(async () => {
		try {
			for (const stop of cleanup.reverse()) await stop();
		} finally {
			for (const [name, value] of previous)
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			await rm(root, { recursive: true, force: true });
		}
	});

	const receipts: Durable.NestedToolExecutionResult[] = [];
	const drafts = ["successful", "partial", "aborted", "quota", "blocked"];
	const registry = fixtureRegistry([
		Durable.defineTool({
			name: "read_series",
			description: "Read each proposal in order.",
			parameters: obj({}),
			replay: "safe",
			async execute(_args, api, context) {
				for (const draft of drafts) receipts.push(await api.executeTool("pillars", { draft }, context, { key: draft }));
				return { output: [{ type: "text", text: "Readings complete." }] };
			},
		}),
	]);
	const success = answerMessage("none");
	const partial = { ...success, stopReason: "error" as const, errorMessage: "response cut short" };
	const aborted = { ...success, stopReason: "aborted" as const, errorMessage: "provider cancelled" };
	const quota = {
		...partial,
		errorMessage: "weekly usage limit reached",
		content: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const script: AssistantMessage[] = [toolCallMessage("read_series"), success, partial, aborted, quota];
	const calls: { sessionId?: string; cacheRetention?: string; roles: string[] }[] = [];
	const models = await createTestRuntime({ modelsStorePath: join(agentDir, "models.json") });
	const stream = (_model: unknown, transcript: TranscriptContext, options?: StreamOptions) => {
		calls.push({
			sessionId: options?.sessionId,
			cacheRetention: options?.cacheRetention,
			roles: transcript.messages.map((m) => m.role),
		});
		const message = script.shift();
		assert.ok(message, "a retained block must not reach the delegate");
		const events = createAssistantMessageEventStream();
		if (message.stopReason === "error" || message.stopReason === "aborted")
			events.push({ type: "error", reason: message.stopReason, error: message });
		else events.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
		events.end(message);
		return events;
	};
	models.registerNativeProvider({
		id: testModel.provider,
		name: "Reading fixture",
		getModels: () => [testModel],
		auth: {
			apiKey: { name: "Fixture", check: async () => ({ type: "api_key" }), resolve: async () => ({ auth: {} }) },
		},
		stream,
		streamSimple: stream,
	});
	const host = await DurableHost.open({
		...hostOptions(join(root, "storage.sqlite"), models, registry, root),
		resume: false,
		settings: { retry: { enabled: false } },
	});
	const controller = new AbortController();
	cleanup.push(
		() => host.close(),
		() => controller.abort(),
	);
	const source = new URL("../extensions/pillars/index.ts", import.meta.url).pathname;
	const contribution = pillarsDurableContribution(source, { bus: createEventBus(), stopFactory() {} });
	registry.install(
		await contribution.create({
			durable: Durable,
			cwd: root,
			agentDir,
			storageId: host.storageId,
			harness: host.harness,
			signal: controller.signal,
			services: {} as Parameters<typeof contribution.create>[0]["services"],
			inventory: { contributions: [], ordinaryOnly: [] },
			onClose: (fn) => cleanup.push(fn),
		}),
	);
	await host.resume();
	const ctx = BACKGROUND_CONTEXT;
	const conversation = await host.harness.root(ctx);
	const provider = await host.harness.snapshot(Durable.ProviderDoc, conversation.id, ctx);
	assert.ok(provider?.sessionId);
	const submission = await host.submit({ message: "Read each draft.", requestId: "read-series" });
	assert.equal(
		(await host.wait(submission.submissionId)).status,
		"unanswered",
		"the retained quota block ends the main continuation",
	);
	assert.equal(script.length, 0);
	assert.equal(calls.length, drafts.length, "one main request and four reads reach the delegate");
	assert.ok(calls.every((call) => call.sessionId === provider.sessionId));
	assert.notEqual(calls[0].cacheRetention, "none");
	for (const call of calls.slice(1)) {
		assert.deepEqual(call.roles, ["system", "user"]);
		assert.equal(call.cacheRetention, "none");
	}
	const attempts = receipts.map(
		(result) =>
			(result.details as { reading: { provider: string; model: string; dispatch: string; outcome: string } }).reading,
	);
	assert.deepEqual(
		attempts.map((a) => [a.dispatch, a.outcome]),
		[
			["responded", "stop"],
			["responded", "error"],
			["responded", "aborted"],
			["unknown", "error"],
			["not-started", "error"],
		],
	);
	assert.ok(attempts.every((a) => a.provider === testModel.provider && a.model === testModel.id));
	assert.deepEqual(
		receipts.map((r) => r.usage),
		[success.usage, partial.usage, aborted.usage, undefined, undefined],
	);
	const { tools } = await host.harness.usage(ctx);
	assert.deepEqual(Object.keys(tools), ["pillars"]);
	assert.equal(tools.pillars.totalTokens, success.usage.totalTokens * 3);
	assert.equal(tools.pillars.cost.total, success.usage.cost.total * 3);
});
