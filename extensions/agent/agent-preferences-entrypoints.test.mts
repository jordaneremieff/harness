import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import type { Schema } from "@earendil-works/pi-schema";
import { machineConfig } from "./settings-fixture.mts";

const preferenceOverride = process.env.PI_HARNESS_FILE;
delete process.env.PI_HARNESS_FILE;
after(() => {
	if (preferenceOverride !== undefined) process.env.PI_HARNESS_FILE = preferenceOverride;
});

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { isJsonValue } from "@earendil-works/chord/json";
import { getCurrentSystemPrompt, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ExecutionSelection, PreferenceSnapshot } from "./agent-preferences.ts";
import { renderBrief } from "./brief.ts";
import { AgentCatalog, hostMetadata } from "./catalog.ts";
import { createAgentContribution } from "./durable-agents.ts";
import { runtimeFixture, trackHost } from "./durable-runtime-fixture.mts";
import { acquireHost, type HostConnection, waitForHostRelease } from "./host-client.ts";
import registerAgentExtension from "./index.ts";
import { AgentManager } from "./manager.ts";
import { matchesSchema } from "./schema-check.ts";
import { CONTROL_BINDING_CONTRACT, HOST_CONTRACT, MANAGER_CONTRACT } from "./version-contract.ts";

type RegisteredTool = {
	name: string;
	parameters: Schema;
	execute(
		id: string,
		input: Record<string, unknown>,
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: ExtensionContext,
	): Promise<unknown>;
};

it("ordinary and native callers share delegation settings and receive the machine guidance", async (t) => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "ordinary-labels-")));
	const root = join(directory, "sessions");
	mkdirSync(root);
	const previous = { agent: process.env.PI_AGENT_DIR, sessions: process.env.PI_AGENT_SESSIONS_DIR };
	process.env.PI_AGENT_DIR = directory;
	process.env.PI_AGENT_SESSIONS_DIR = root;
	const manager = new AgentManager({ root, agentDir: directory, packageDir: directory });
	const owners = (globalThis as unknown as Record<symbol, { managers: Map<string, AgentManager> }>)[
		Symbol.for("pi.extension.agent.owners")
	];
	owners.managers.set(root, manager);
	t.after(async () => {
		await manager.close();
		owners.managers.delete(root);
		if (previous.agent === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previous.agent;
		if (previous.sessions === undefined) delete process.env.PI_AGENT_SESSIONS_DIR;
		else process.env.PI_AGENT_SESSIONS_DIR = previous.sessions;
		rmSync(directory, { recursive: true, force: true });
	});
	const seen: Array<{ method: string; input: unknown; signal?: AbortSignal }> = [];
	const receipt = { result: { sessionId: "target", submissionId: 7, requestId: "test:7" }, placement: "placed" };
	manager.spawn = async (input) => {
		seen.push({ method: "spawn", input });
		return receipt;
	};
	manager.place = async (input) => {
		seen.push({ method: "place", input });
		return {};
	};
	manager.control = async (method, input, _caller, options) => {
		seen.push({ method, input, ...(options?.signal === undefined ? {} : { signal: options.signal }) });
		return method === "submit" ? receipt : {};
	};
	const tools = new Map<string, RegisteredTool>();
	const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
	type StartEvent = { systemPromptOptions: { sections: Record<string, string> } };
	type StartHandler = (event: StartEvent, ctx: ExtensionContext) => Promise<void> | void;
	// Pi runs every before_agent_start handler of the extension in registration order.
	const startHandlers: StartHandler[] = [];
	const beforeStart = async (event: StartEvent, ctx: ExtensionContext) => {
		for (const handler of startHandlers) await handler(event, ctx);
	};
	await registerAgentExtension({
		events: { on: () => () => {}, emit() {} },
		on(name: string, handler: StartHandler) {
			if (name === "before_agent_start") startHandlers.push(handler);
		},
		registerFlag() {},
		registerTool(tool: RegisteredTool) {
			tools.set(tool.name, tool);
		},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerToolRenderer() {},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data: structuredClone(data) });
		},
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI);
	const ctx = {
		cwd: directory,
		sessionManager: {
			getSessionId: () => "primary",
			getSessionName: () => undefined,
			getBranch: () => entries,
			getLeafId: () => null,
			getEntry: () => undefined,
		},
		modelRegistry: { find: () => undefined, getAll: () => [] },
	} as unknown as ExtensionContext;
	const settings = () => ({
		labels: { review: { model: "acme/model-x" }, alternate: { model: "other/model-y" } },
		excludedProviders: ["blocked"],
		guidance: "Current note",
	});
	writeFileSync(join(directory, "harness.json"), JSON.stringify(machineConfig(settings())));
	for (const name of ["agent_spawn", "agent_place", "agent_configure"]) {
		const tool = tools.get(name);
		assert.ok(tool);
		const input = {
			label: "review",
			model: "acme/model-x",
			thinkingLevel: "high",
			...(name === "agent_configure" ? { sessionId: "target" } : {}),
		};
		assert.equal(matchesSchema(tool.parameters, input), true);
		assert.equal(matchesSchema(tool.parameters, { ...input, preset: "review" }), false);
		await tool.execute(name, input, undefined, undefined, ctx);
	}
	assert.deepEqual(
		seen.map((entry) => entry.method),
		["spawn", "place", "configure"],
	);
	for (const entry of seen) assert.equal((entry.input as { label: string }).label, "review");
	const snapshots = seen.map((entry) => (entry.input as { preferenceSnapshot: unknown }).preferenceSnapshot);
	for (const snapshot of snapshots)
		assert.deepEqual((snapshot as PreferenceSnapshot).document?.labels, settings().labels);
	writeFileSync(join(directory, "harness.json"), "malformed");
	for (const name of ["agent_spawn", "agent_place", "agent_configure"]) {
		const input = {
			model: "acme/model-x",
			thinkingLevel: "high",
			...(name === "agent_configure" ? { sessionId: "target" } : {}),
		};
		const tool = tools.get(name);
		assert.ok(tool);
		await tool.execute(`${name}-malformed`, input, undefined, undefined, ctx);
		assert.equal(matchesSchema(tool.parameters, { ...input, label: "INVALID" }), false);
	}
	const malformed = seen
		.slice(3)
		.map((entry) => (entry.input as { preferenceSnapshot: PreferenceSnapshot }).preferenceSnapshot);
	for (const snapshot of malformed) {
		assert.equal(snapshot.source.status, "invalid");
		assert.equal(snapshot.source.path, (snapshots[0] as PreferenceSnapshot).source.path);
		assert.equal(snapshot.source.digest, malformed[0].source.digest);
	}
	const spawn = tools.get("agent_spawn");
	const send = tools.get("agent_send");
	assert.ok(spawn && send);
	await assert.rejects(
		spawn.execute("agent_spawn", { model: "other/model-y" }, undefined, undefined, ctx),
		/different inputs/u,
		"a call ID keeps the inputs of its first admission",
	);
	assert.equal(matchesSchema(send.parameters, { sessionId: "target", message: "hello", label: "review" }), false);
	writeFileSync(join(directory, "harness.json"), JSON.stringify(machineConfig(settings())));
	const first: StartEvent = { systemPromptOptions: { sections: {} } };
	await beforeStart(first, ctx);
	assert.match(first.systemPromptOptions.sections["agent-preferences"], /Current note/u);
	await spawn.execute("shared-document", { label: "review" }, undefined, undefined, ctx);
	const admitted = seen.at(-1);
	assert.ok(admitted);
	assert.equal((admitted.input as { label: string }).label, "review");
	const ordinarySnapshot = (admitted.input as { preferenceSnapshot: PreferenceSnapshot }).preferenceSnapshot;
	await t.test("carries each tool call's signal to the agent control it dispatches", async () => {
		const calls: Array<[string, Record<string, unknown>, string]> = [
			["agent_abort", { sessionId: "target" }, "abort"],
			["agent_abort", { sessionId: "target", release: true }, "release"],
			["agent_steer", { sessionId: "target", message: "Stop." }, "submit"],
			["agent_send", { sessionId: "target", message: "Next." }, "submit"],
			["agent_attach", { sessionId: "target" }, "attach"],
		];
		for (const [name, input, method] of calls) {
			const tool = tools.get(name);
			assert.ok(tool);
			const signal = new AbortController().signal;
			await tool.execute(`${name}-signal`, input, signal, undefined, ctx);
			const dispatched = seen.at(-1);
			assert.equal(dispatched?.method, method);
			assert.equal(dispatched?.signal, signal, `${name} withdraws its wait when its tool call is aborted`);
		}
	});
	await t.test(
		"checks and dispatches ordinary briefs with the label and exclusion citation of the creation",
		async () => {
			const brief = tools.get("agent_brief");
			assert.ok(brief);
			const fields = { objective: "Review the source.", endCondition: "Stop after review.", result: "List findings." };
			const briefCall = (id: string, input: Record<string, unknown>) =>
				brief.execute(id, { ...fields, ...input }, undefined, undefined, ctx) as Promise<AgentToolResult>;
			const props = (schema: Schema) => schema.properties as Record<string, Schema>;
			for (const field of [
				"handle",
				"label",
				"exclusionOverride",
				"role",
				"cwd",
				"name",
				"model",
				"thinkingLevel",
				"trust",
				"checkInMinutes",
			]) {
				assert.deepEqual(
					props(brief.parameters)[field],
					props(tools.get("agent_spawn")?.parameters ?? {})[field],
					field,
				);
			}
			assert.equal(matchesSchema(brief.parameters, { objective: "Incomplete" }), false);
			assert.equal(matchesSchema(brief.parameters, { ...fields, label: "review", sources: ["harness.json"] }), true);
			const choice = { model: "acme/model-x", exclusionOverride: "Use acme/model-x for this review." };
			const created = await briefCall("brief-create", { ...choice, sources: ["harness.json"], trust: true });
			const expected = renderBrief({ ...fields, sources: ["harness.json"] });
			assert.deepEqual(created.details, { ...receipt, brief: expected.brief });
			assert.deepEqual(created.structuredContent, created.details);
			assert.doesNotMatch(JSON.stringify(created.content), /Review the source/u);
			const briefSpawn = seen.at(-1);
			assert.ok(briefSpawn);
			assert.equal(briefSpawn.method, "spawn");
			const { preferenceSnapshot, ...dispatchedInput } = briefSpawn.input as Record<string, unknown> & {
				preferenceSnapshot: PreferenceSnapshot;
			};
			assert.equal(preferenceSnapshot.source.digest, ordinarySnapshot.source.digest);
			assert.equal(preferenceSnapshot.source.path, ordinarySnapshot.source.path);
			assert.deepEqual(preferenceSnapshot.document, ordinarySnapshot.document);
			assert.deepEqual(dispatchedInput, {
				...choice,
				trust: true,
				prompt: expected.text,
				origin: "model",
				requestId: "spawn:primary:brief-create",
			});
			for (const [mode, interval] of [
				[undefined, undefined],
				["steer", undefined],
				["steer", 2],
			] as const) {
				const dispatched = await briefCall(`reach-${mode}-${interval}`, {
					sessionId: "@target",
					mode,
					checkInMinutes: interval,
				});
				assert.deepEqual(dispatched.details, { ...receipt, brief: renderBrief(fields).brief });
				const submission = seen.at(-1);
				assert.ok(submission);
				assert.equal(submission.method, "submit");
				assert.equal((submission.input as Record<string, unknown>).message, renderBrief(fields).text);
				assert.equal((submission.input as Record<string, unknown>).whenBusy, mode ?? "followUp");
				assert.equal(isJsonValue(submission.input), true, "an omitted mode or interval reaches the host as absent");
				if (mode === undefined) assert.equal(Object.hasOwn(submission.input as object, "mode"), false);
				if (interval !== undefined)
					assert.equal((submission.input as Record<string, unknown>).checkInMinutes, interval);
				else if (mode === "steer") assert.equal(Object.hasOwn(submission.input as object, "checkInMinutes"), false);
			}
			const beforePreview = { calls: seen.length, entries: entries.length };
			const missing = `Source path does not exist: missing.ts (resolved ${join(directory, "missing.ts")})`;
			const unplaced = await briefCall("preview", {
				preview: true,
				mode: "steer",
				objective: " ",
				sources: ["missing.ts"],
			});
			const previewBrief = renderBrief({ ...fields, objective: " ", sources: ["missing.ts"] });
			assert.deepEqual(unplaced.details, {
				preview: true,
				brief: { ...previewBrief.brief, text: previewBrief.text },
				problems: ["mode requires sessionId.", "objective must not be blank.", missing],
			});
			assert.deepEqual(unplaced.content, [
				{
					type: "text",
					text: `${previewBrief.text}\n\nNothing was sent.\nmode requires sessionId.\nobjective must not be blank.\n${missing}`,
				},
			]);
			await assert.rejects(briefCall("missing", { sources: ["missing.ts"] }), {
				message: `${missing}\nCorrect each path, or move a path that does not exist yet from sources into context.`,
			});
			await assert.rejects(briefCall("conflict", { sessionId: "@target", label: "review" }), {
				message: "sessionId cannot be combined with creation fields: label.",
			});
			assert.deepEqual({ calls: seen.length, entries: entries.length }, beforePreview);
		},
	);
	await t.test("checks ordinary brief sources against the recipient directory", async () => {
		const brief = tools.get("agent_brief");
		assert.ok(brief);
		const fields = { objective: "Read the source.", endCondition: "Stop after review.", result: "List findings." };
		const briefCall = (id: string, input: Record<string, unknown>) =>
			brief.execute(id, { ...fields, ...input }, undefined, undefined, ctx) as Promise<AgentToolResult>;
		const beforePreview = { calls: seen.length, entries: entries.length };
		const recipientCwd = join(directory, "recipient");
		mkdirSync(recipientCwd);
		writeFileSync(join(recipientCwd, "recipient.md"), "Recipient source");
		manager.catalog.createHandled(
			{
				cwd: recipientCwd,
				model: { provider: "acme", modelId: "model-x" },
				thinkingLevel: "off",
				ownerId: "primary",
				agentDir: directory,
				packageDir: directory,
			},
			"reader",
			"Read the source",
		);
		const target = { sessionId: "@reader" };
		const targetedPreview = await briefCall("target-preview", { ...target, preview: true, sources: ["recipient.md"] });
		assert.deepEqual((targetedPreview.details as { problems: string[] }).problems, []);
		await assert.rejects(briefCall("target-missing", { ...target, sources: ["harness.json"] }), (error: Error) => {
			assert.ok(error.message.includes(join(recipientCwd, "harness.json")));
			return true;
		});
		const handle = { handle: "reader", sources: ["recipient.md"] };
		const mismatch = await briefCall("handle-mismatch-preview", { ...handle, preview: true });
		assert.match(
			(mismatch.details as { problems: string[] }).problems[0] ?? "",
			/@reader is retained in a different cwd/u,
		);
		await assert.rejects(briefCall("handle-mismatch", handle), /@reader is retained in a different cwd/u);
		assert.deepEqual({ calls: seen.length, entries: entries.length }, beforePreview);
		await briefCall("reuse-brief", { ...handle, cwd: "recipient" });
		assert.equal(seen.at(-1)?.method, "spawn");
		await briefCall("target-brief", { ...target, sources: ["recipient.md"] });
		assert.equal(seen.at(-1)?.method, "submit");
	});
	const models = createModels();
	const primaryProvider = fauxProvider({ provider: "acme", models: [{ id: "model-x" }] });
	const otherProvider = fauxProvider({ provider: "other", models: [{ id: "model-y" }] });
	models.setProvider(primaryProvider.provider);
	models.setProvider(otherProvider.provider);
	const requests: Message[][] = [];
	primaryProvider.setResponses([
		(request) => {
			requests.push([...request.messages]);
			return fauxAssistantMessage([fauxToolCall("agent_spawn", { label: "review" })], { stopReason: "toolUse" });
		},
		(request) => {
			requests.push([...request.messages]);
			return fauxAssistantMessage("Done");
		},
	]);
	const registry = Durable.createRegistry();
	registry.install(
		createAgentContribution({ configureSettings: () => {}, source: "/abs/extensions/agent/index.ts" }).create({
			get harness(): Durable.Harness {
				return harness;
			},
			onClose() {},
			durable: Durable,
			storageId: "shared-machine",
			cwd: directory,
			agentDir: directory,
			services: { modelRuntime: models },
		}),
	);
	const harness = await Durable.Harness.open(new Durable.MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
	harness.resume();
	try {
		const native = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "acme", modelId: "model-x" } },
		});
		await (await native.submit({ type: "input", content: "Create the review worker" }, BACKGROUND_CONTEXT)).wait(
			BACKGROUND_CONTEXT,
		);
		const messages = requests.flat();
		const outcome = messages.find((message) => message.role === "toolResult" && message.toolName === "agent_spawn");
		assert.ok(outcome?.role === "toolResult" && !outcome.isError);
		const result = outcome.details as { selection: ExecutionSelection; conversationId: Durable.ConversationId };
		assert.equal(result.selection.source.path, ordinarySnapshot.source.path);
		assert.equal(result.selection.source.digest, ordinarySnapshot.source.digest);
		assert.equal(result.selection.values.model, ordinarySnapshot.document?.labels.review?.model);
		assert.deepEqual(result.selection.origins, { model: "label", thinkingLevel: "default" });
		assert.equal(result.selection.label, "review");
		assert.deepEqual(
			(await harness.snapshot(Durable.AgentDoc, result.conversationId, BACKGROUND_CONTEXT))?.model,
			{ provider: "acme", modelId: "model-x" },
			"another label does not retune the new child",
		);
		assert.deepEqual(
			(await native.agent(BACKGROUND_CONTEXT)).model,
			{ provider: "acme", modelId: "model-x" },
			"guidance does not retune its caller",
		);
		assert.equal(otherProvider.state.callCount, 0);
		const nativePrompt = getCurrentSystemPrompt(requests[0]);
		const preferences = first.systemPromptOptions.sections["agent-preferences"];
		assert.ok(nativePrompt.includes(preferences), "both callers receive the same staffing preferences");
		assert.match(preferences, /Excluded providers: "blocked"/u);
		assert.match(preferences, /Labels:\n- review = acme\/model-x\n- alternate = other\/model-y/u);
		assert.match(preferences, /Guidance: "Current note"/u);
		writeFileSync(
			join(directory, "harness.json"),
			JSON.stringify(machineConfig({ ...settings(), labels: { review: { model: "other/model-y" } } })),
		);
		primaryProvider.appendResponses([
			() => fauxAssistantMessage([fauxToolCall("agent_spawn", { label: "review" })], { stopReason: "toolUse" }),
			(request) => {
				requests.push([...request.messages]);
				return fauxAssistantMessage("Done");
			},
		]);
		await (await native.submit({ type: "input", content: "Create another review worker" }, BACKGROUND_CONTEXT)).wait(
			BACKGROUND_CONTEXT,
		);
		const latest = requests
			.at(-1)
			?.findLast((message) => message.role === "toolResult" && message.toolName === "agent_spawn");
		assert.ok(latest?.role === "toolResult" && !latest.isError);
		const replacement = latest.details as { selection: ExecutionSelection; conversationId: Durable.ConversationId };
		assert.notEqual(replacement.conversationId, result.conversationId);
		assert.notEqual(replacement.selection.source.digest, result.selection.source.digest);
		assert.equal(replacement.selection.values.model, "other/model-y");
		assert.deepEqual(
			(await harness.snapshot(Durable.AgentDoc, replacement.conversationId, BACKGROUND_CONTEXT))?.model,
			{ provider: "other", modelId: "model-y" },
		);
		assert.deepEqual((await harness.snapshot(Durable.AgentDoc, result.conversationId, BACKGROUND_CONTEXT))?.model, {
			provider: "acme",
			modelId: "model-x",
		});
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
	writeFileSync(join(directory, "harness.json"), "malformed");
	const next: StartEvent = { systemPromptOptions: { sections: {} } };
	await beforeStart(next, ctx);
	assert.match(next.systemPromptOptions.sections["agent-preferences"], /Diagnostic "document":.*invalid/u);
	assert.doesNotMatch(next.systemPromptOptions.sections["agent-preferences"], /Current note/u);
});

it("native local creation needs a model or label, resolves labels, and refuses excluded models", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "native-label-selection-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "harness.json");
	const models = createModels();
	const parent = fauxProvider({ provider: "acme", models: [{ id: "model-x" }] });
	const worker = fauxProvider({ provider: "other", models: [{ id: "model-y" }] });
	models.setProvider(parent.provider);
	models.setProvider(worker.provider);
	const write = (excluded = false) =>
		writeFileSync(
			path,
			JSON.stringify(
				machineConfig({
					labels: { standard: { model: "other/model-y", thinkingLevel: "low" } },
					...(excluded ? { excludedProviders: ["other"] } : {}),
				}),
			),
		);
	write();
	const registry = Durable.createRegistry();
	const extension = createAgentContribution({
		configureSettings: () => {},
		source: "/abs/extensions/agent/index.ts",
	}).create({
		get harness(): Durable.Harness {
			return harness;
		},
		onClose() {},
		durable: Durable,
		storageId: "native-default",
		cwd: directory,
		agentDir: directory,
		services: { modelRuntime: models },
	});
	registry.install(extension);
	for (const name of ["agent_spawn", "agent_place", "agent_configure"])
		assert.match(JSON.stringify(extension.tools?.find((tool) => tool.name === name)?.parameters), /standard/u);
	const harness = await Durable.Harness.open(new Durable.MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
	t.after(() => harness.close(BACKGROUND_CONTEXT));
	harness.resume();
	const root = await harness.root(BACKGROUND_CONTEXT, {
		agent: { model: { provider: "acme", modelId: "model-x" }, thinkingLevel: "high" },
	});
	const run = async (input: Durable.JsonObject): Promise<Message> => {
		let observed: Message[] = [];
		parent.setResponses([
			() => fauxAssistantMessage([fauxToolCall("agent_spawn", input)], { stopReason: "toolUse" }),
			(request) => {
				observed = [...request.messages];
				return fauxAssistantMessage("Done");
			},
		]);
		await (await root.submit({ type: "input", content: "Create an idle child" }, BACKGROUND_CONTEXT)).wait(
			BACKGROUND_CONTEXT,
		);
		const result = observed.findLast((message) => message.role === "toolResult" && message.toolName === "agent_spawn");
		assert.ok(result);
		return result;
	};
	const selectionOf = (result: Message) => {
		assert.ok(result.role === "toolResult" && !result.isError, JSON.stringify(result));
		return result.details as { selection: ExecutionSelection; conversationId: Durable.ConversationId };
	};
	const parentModel = { provider: "acme", modelId: "model-x" };
	const bare = await run({});
	assert.ok(bare.role === "toolResult" && bare.isError);
	assert.match(JSON.stringify(bare), /Creation requires a model or label: choose one for this task\..*harness\.json/u);
	const first = selectionOf(await run({ label: "standard" }));
	assert.equal(first.selection.values.model, "other/model-y");
	assert.equal(first.selection.origins.model, "label");
	assert.equal(first.selection.origins.thinkingLevel, "label");
	assert.equal(first.selection.label, "standard");
	assert.deepEqual(first.selection.labelNames, ["standard"]);
	assert.equal(first.selection.values.role, undefined, "a label carries no role");
	assert.equal(first.selection.values.checkInMinutes, undefined);
	assert.deepEqual((await harness.snapshot(Durable.AgentDoc, first.conversationId, BACKGROUND_CONTEXT))?.model, {
		provider: "other",
		modelId: "model-y",
	});
	const explicit = selectionOf(await run({ model: "acme/model-x" }));
	assert.equal(explicit.selection.origins.model, "explicit");
	assert.equal(explicit.selection.values.thinkingLevel, "off");
	assert.ok(!explicit.selection.diagnostics.some((fact) => fact.field === "selection.exclusionOverride"));
	assert.equal(explicit.selection.label, undefined);
	const mixed = selectionOf(await run({ label: "standard", model: "acme/model-x", thinkingLevel: "high" }));
	assert.equal(mixed.selection.origins.thinkingLevel, "explicit");
	assert.equal(mixed.selection.values.thinkingLevel, "high");
	assert.equal(mixed.selection.origins.model, "explicit");
	const unknown = await run({ label: "absent" });
	assert.ok(unknown.role === "toolResult" && unknown.isError);
	assert.match(JSON.stringify(unknown), /Unknown label .*absent.*standard = other\/model-y at low.*harness\.json/u);
	write(true);
	for (const input of [{ label: "standard" }, { model: "other/model-y" }] as Durable.JsonObject[]) {
		const refused = await run(input);
		assert.ok(refused.role === "toolResult" && refused.isError);
		assert.match(
			JSON.stringify(refused),
			/Selection refused: other\/model-y is excluded in .*harness\.json\..*exclusionOverride.*Labels: .*standard = other\/model-y at low.*harness\.json/u,
		);
	}
	const granted = selectionOf(await run({ label: "standard", exclusionOverride: "Use other/model-y for this task." }));
	assert.equal(granted.selection.diagnostics[0].field, "selection.exclusionOverride");
	assert.equal(granted.selection.origins.model, "label");
	assert.deepEqual((await harness.snapshot(Durable.AgentDoc, granted.conversationId, BACKGROUND_CONTEXT))?.model, {
		provider: "other",
		modelId: "model-y",
	});
	const missing = await run({ model: "acme/absent", exclusionOverride: "Use acme/absent for this task." });
	assert.ok(missing.role === "toolResult" && missing.isError);
	assert.match(JSON.stringify(missing), /catalog/u);
	writeFileSync(path, JSON.stringify(machineConfig({})));
	const unlabelled = await run({});
	assert.ok(unlabelled.role === "toolResult" && unlabelled.isError, JSON.stringify(unlabelled));
	assert.match(JSON.stringify(unlabelled), /Creation requires a model or label:.*Labels: \[\].*harness\.json/u);
	assert.deepEqual((await root.agent(BACKGROUND_CONTEXT)).model, parentModel);
	assert.equal(worker.state.callCount, 0, "idle children start no model work");
});

it("configure resolves a label against its target and retains the snapshot across retries", {
	timeout: 30000,
}, async (t) => {
	const fixture = runtimeFixture(t);
	const path = join(fixture.agentDir, "harness.json");
	writeFileSync(
		path,
		JSON.stringify(
			machineConfig({
				labels: {
					review: {
						model: `${fixture.metadata.model.provider}/${fixture.metadata.model.modelId}`,
						thinkingLevel: "high",
					},
				},
			}),
		),
	);
	const client = await acquireHost(fixture.metadata, { env: fixture.env("tool-round") });
	trackHost(t, client.pid);
	t.after(() => client.close());
	const first = (await client.request("configure", {
		label: "review",
		thinkingLevel: "low",
		role: "Review",
		checkInMinutes: 3,
		requestId: "label-configure",
	})) as { outcome: string; after: { thinkingLevel: string }; selection: ExecutionSelection };
	assert.equal(first.outcome, "applied");
	assert.equal(first.after.thinkingLevel, "low");
	assert.equal(first.selection.origins.thinkingLevel, "explicit");
	assert.deepEqual(first.selection.unapplied, ["role", "checkInMinutes"]);
	writeFileSync(path, "malformed");
	for (let index = 0; index < 65; index++)
		await client.request("configure", { name: `Name ${index}`, requestId: `another-configure-${index}` });
	const replay = (await client.request("configure", {
		label: "review",
		thinkingLevel: "low",
		role: "Review",
		checkInMinutes: 3,
		requestId: "label-configure",
	})) as typeof first;
	assert.deepEqual(replay.selection, first.selection);
	await assert.rejects(
		client.request("configure", { label: "review", requestId: "new-configure" }),
		/review.*harness.json/u,
	);
	const plain = (await client.request("configure", { name: "Renamed", requestId: "plain-configure" })) as typeof first;
	assert.equal(plain.outcome, "applied");
	assert.equal(plain.selection.source.status, "invalid");
	assert.equal(plain.selection.origins.model, "retained");
	assert.equal(plain.after.thinkingLevel, "low");
});

/** Resolve when the host reports the native input as settled, observed through its commit notifications. */
async function settledResult(host: HostConnection, submissionId: number): Promise<void> {
	if (!host.subscribeChanges) throw new Error("host connection does not publish commit notifications");
	const signal = AbortSignal.timeout(30000);
	let wake = (): void => {};
	const aborted = new Promise<never>((_resolve, reject) =>
		signal.addEventListener("abort", () => reject(new Error(`no settled result for submission ${submissionId}`)), {
			once: true,
		}),
	);
	aborted.catch(() => {});
	const unsubscribe = await host.subscribeChanges(() => wake(), signal);
	try {
		for (;;) {
			const changed = new Promise<void>((resolve) => {
				wake = resolve;
			});
			const result = (await host.request("inspect", { view: "result", submissionId }, { signal })) as {
				status: string;
			};
			if (result.status === "done" || result.status === "unanswered") return;
			await Promise.race([changed, aborted]);
		}
	} finally {
		unsubscribe();
	}
}

for (const method of ["resolve-agent", "place"] as const)
	it(`native ${method} replay retains its selection after a lost result, file edit, and target configure`, {
		timeout: 60000,
	}, async (t) => {
		const f = runtimeFixture(t, { withAgentExtension: true });
		const path = join(f.agentDir, "harness.json");
		const model = `${f.metadata.model.provider}/${f.metadata.model.modelId}`;
		const writeLabel = (thinkingLevel: string) =>
			writeFileSync(
				path,
				JSON.stringify(
					machineConfig({
						labels: { review: { model, thinkingLevel } },
						excludedModels: [model],
					}),
				),
			);
		writeLabel("low");
		const args: Record<string, string> = {
			label: "review",
			model,
			exclusionOverride: `Use ${model} for this review.`,
			prompt: "Review this input",
			senderIdentity: f.metadata.storageId,
			origin: "model",
			...(method === "resolve-agent" ? { handle: "reviewer", cwd: f.childCwd } : { area: f.childCwd }),
		};
		let caller = await acquireHost(f.metadata, { env: f.env("answer") });
		trackHost(t, caller.pid);
		t.after(() => caller.close());
		type Outcome = { sessionId: string; selection: ExecutionSelection; result: { submissionId: number } };
		const first = (await caller.request(method, args, { requestId: "retained-creation" }).catch((cause: unknown) => {
			throw new Error("Initial native creation failed", { cause });
		})) as Outcome;
		assert.equal(first.selection.origins.model, "explicit");
		assert.equal(first.selection.diagnostics[0].field, "selection.exclusionOverride");
		await assert.rejects(
			caller.request(
				method,
				{ ...args, exclusionOverride: "Use the model for another task." },
				{ requestId: "retained-creation" },
			),
			/different inputs/u,
		);
		assert.equal(first.selection.values.thinkingLevel, "low");
		const record = new AgentCatalog(f.root).read(first.sessionId);
		assert.equal("selection" in record, false);
		const target = await acquireHost(hostMetadata(record), { env: f.env("answer") });
		trackHost(t, target.pid);
		t.after(() => target.close());
		// The caller's host is live, so the delivery acknowledges the receipt at once; the settled result is the stable fact.
		await settledResult(target, first.result.submissionId);
		await target.request("acknowledge", { ownerId: f.metadata.storageId, submissionIds: [first.result.submissionId] });
		writeLabel("high");
		const configured = (await target
			.request("configure", { thinkingLevel: "medium", requestId: "retune-target" })
			.catch((cause: unknown) => {
				throw new Error("Target configuration failed", { cause });
			})) as { outcome: string };
		assert.equal(configured.outcome, "applied");
		// No tool result is committed in the caller. A clean restart excludes process-local state from replay.
		await waitForHostRelease(hostMetadata(record), {
			after: target.request("close"),
			exit: target.ownedExit,
			signal: AbortSignal.timeout(10000),
		});
		await target.close();
		const previousCallerPid = caller.pid;
		await waitForHostRelease(f.metadata, {
			after: caller.request("close"),
			exit: caller.ownedExit,
			signal: AbortSignal.timeout(10000),
		});
		await caller.close();
		caller = await acquireHost(f.metadata, { env: f.env("answer") });
		trackHost(t, caller.pid);
		assert.notEqual(caller.pid, previousCallerPid);
		const replay = (await caller.request(method, args, { requestId: "retained-creation" }).catch((cause: unknown) => {
			throw new Error("Native creation replay failed", { cause });
		})) as Outcome;
		assert.equal(replay.sessionId, first.sessionId);
		assert.deepEqual(replay.selection, first.selection);
		assert.equal(replay.result.submissionId, first.result.submissionId);
		const resumedTarget = await acquireHost(hostMetadata(record), { env: f.env("answer") });
		trackHost(t, resumedTarget.pid);
		t.after(() => resumedTarget.close());
		const { prompt, cwd: _cwd, ...reuseArgs } = args;
		if (method === "resolve-agent")
			await assert.rejects(
				caller.request(method, { ...reuseArgs, prompt }, { requestId: "wrong-directory" }),
				/@reviewer is retained in a different cwd/u,
			);
		const fresh = (await caller.request(method, reuseArgs, { requestId: "fresh-reuse" }).catch((cause: unknown) => {
			throw new Error("Fresh native reuse failed", { cause });
		})) as Outcome;
		assert.equal(fresh.sessionId, first.sessionId);
		assert.equal(fresh.selection.origins.model, "retained");
		assert.ok(!fresh.selection.diagnostics.some((fact) => fact.field === "selection.exclusionOverride"));
		assert.equal(fresh.selection.values.thinkingLevel, "medium");
		assert.notEqual(fresh.selection.source.digest, first.selection.source.digest);
		assert.ok(fresh.selection.unapplied.includes("model"));
		assert.ok(fresh.selection.unapplied.includes("thinkingLevel"));
	});

it("native place creation without a prompt returns a JSON-safe selection receipt", { timeout: 30000 }, async (t) => {
	const f = runtimeFixture(t, { withAgentExtension: true });
	const caller = await acquireHost(f.metadata, { env: f.env("answer") });
	trackHost(t, caller.pid);
	t.after(() => caller.close());
	const outcome = (await caller.request(
		"place",
		{ area: f.childCwd, label: "standard", senderIdentity: f.metadata.storageId },
		{ requestId: "idle-place" },
	)) as { sessionId: string; selection: ExecutionSelection };
	assert.equal(outcome.selection.label, "standard");
	assert.equal(outcome.selection.origins.model, "label");
	assert.equal("admission" in outcome, false);
	const target = await acquireHost(hostMetadata(new AgentCatalog(f.root).read(outcome.sessionId)), {
		env: f.env("answer"),
	});
	trackHost(t, target.pid);
	t.after(() => target.close());
});

for (const operation of ["creation", "configure"] as const)
	it(`native ${operation} retains only a SHA-256 comparison digest for long inputs and rejects changed replay inputs`, {
		timeout: 30000,
	}, async (t) => {
		const f = runtimeFixture(t, { withAgentExtension: true });
		const caller = await acquireHost(f.metadata, { env: f.env("answer") });
		trackHost(t, caller.pid);
		t.after(() => caller.close());
		const prompt = "Review neutral fixture input. ".repeat(4096);
		const name = "Fixture name ".repeat(20).slice(0, 256);
		const requestId = "bounded-comparison";
		const method = operation === "creation" ? "resolve-agent" : "configure";
		const input =
			operation === "creation"
				? {
						handle: "reviewer",
						prompt,
						label: "standard",
						checkInMinutes: 0,
						senderIdentity: f.metadata.storageId,
						origin: "operator",
					}
				: { name };
		type Outcome = {
			sessionId: string;
			selection: ExecutionSelection;
			result?: { submissionId: number };
			outcome?: string;
		};
		const first = (await caller.request(method, input, { requestId })) as Outcome;
		const replay = (await caller.request(method, input, { requestId })) as Outcome;
		assert.deepEqual(replay.selection, first.selection);
		await assert.rejects(
			caller.request(
				method,
				{
					...input,
					...(operation === "creation" ? { prompt: `${prompt}Changed` } : { name: `${name.slice(0, -1)}X` }),
				},
				{ requestId },
			),
			/request ID belongs to different inputs/u,
		);
		if (operation === "creation") {
			assert.equal(replay.result?.submissionId, first.result?.submissionId);
			assert.ok(first.result);
			const metadata = hostMetadata(new AgentCatalog(f.root).read(first.sessionId));
			const target = await acquireHost(metadata, { env: f.env("answer") });
			trackHost(t, target.pid);
			t.after(() => target.close());
			await target.request("abort", { sessionId: first.sessionId });
			await target.request("acknowledge", {
				ownerId: f.metadata.storageId,
				submissionIds: [first.result.submissionId],
			});
			await waitForHostRelease(metadata, { after: target.request("close"), exit: target.ownedExit });
			await target.close();
		} else assert.equal(first.outcome, "applied");
		await waitForHostRelease(f.metadata, { after: caller.request("close"), exit: caller.ownedExit });
		await caller.close();
		const storage = await openNodeSqliteStorage(f.storagePath);
		try {
			const conversations = await storage.scanConversations({}, 2, undefined, BACKGROUND_CONTEXT);
			assert.equal(conversations.items.length, 1);
			assert.equal(conversations.next, undefined);
			const documents = await storage.scanDocuments(
				{
					scope: { kind: "conversation", conversationId: conversations.items[0].id },
					at: "current",
					kind: "agent.execution-selection",
				},
				2,
				undefined,
				BACKGROUND_CONTEXT,
			);
			assert.equal(documents.items.length, 1, "replay and rejection retain one request document");
			assert.equal(documents.next, undefined);
			const retained = await storage.document(documents.items[0].id, "current", BACKGROUND_CONTEXT);
			assert.ok(retained);
			const comparison =
				operation === "creation"
					? [
							"reviewer",
							undefined,
							undefined,
							undefined,
							undefined,
							prompt,
							"standard",
							undefined,
							undefined,
							undefined,
							0,
						]
					: [undefined, undefined, undefined, name];
			assert.equal(retained.value.input, createHash("sha256").update(JSON.stringify(comparison)).digest("hex"));
		} finally {
			await storage.close(BACKGROUND_CONTEXT);
		}
	});

it("advertises selection-aware manager controls without changing message admission", () => {
	assert.equal(MANAGER_CONTRACT, "manager/11.0.0");
	assert.match(CONTROL_BINDING_CONTRACT, /^native-controls\/4\.1\.0;durable=/u);
	for (const method of ["spawn", "resolve-agent"])
		assert.deepEqual(HOST_CONTRACT.operations[method], { request: `${method}/3.1.0`, response: `${method}/3.0.0` });
	assert.deepEqual(HOST_CONTRACT.operations.place, { request: "place/2.2.0", response: "place/2.3.0" });
	assert.deepEqual(HOST_CONTRACT.operations.configure, { request: "configure/1.3.0", response: "configure/1.3.0" });
	assert.deepEqual(HOST_CONTRACT.operations["task-submit"], {
		request: "task-submit/1.1.0",
		response: "task-submit/1.4.0",
	});
	assert.deepEqual(HOST_CONTRACT.operations.submit, { request: "submit/1.7.0", response: "submit/1.4.0" });
	assert.deepEqual(HOST_CONTRACT.operations.receipts, {
		request: "receipts/3.0.0",
		response: "receipts/3.0.0",
		durable: HOST_CONTRACT.upstream.durable,
	});
});

it("keeps the ordinary preference section bytes when a provider's model list changes", async (t) => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "ordinary-preference-section-")));
	const root = join(directory, "sessions");
	mkdirSync(root);
	const previous = { agent: process.env.PI_AGENT_DIR, sessions: process.env.PI_AGENT_SESSIONS_DIR };
	process.env.PI_AGENT_DIR = directory;
	process.env.PI_AGENT_SESSIONS_DIR = root;
	const manager = new AgentManager({ root, agentDir: directory, packageDir: directory });
	const owners = (globalThis as unknown as Record<symbol, { managers: Map<string, AgentManager> }>)[
		Symbol.for("pi.extension.agent.owners")
	];
	owners.managers.set(root, manager);
	t.after(async () => {
		await manager.close();
		owners.managers.delete(root);
		if (previous.agent === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previous.agent;
		if (previous.sessions === undefined) delete process.env.PI_AGENT_SESSIONS_DIR;
		else process.env.PI_AGENT_SESSIONS_DIR = previous.sessions;
		rmSync(directory, { recursive: true, force: true });
	});
	writeFileSync(
		join(directory, "harness.json"),
		JSON.stringify(machineConfig({ labels: { review: { model: "acme/model-new" } } })),
	);
	type StartEvent = { systemPromptOptions: { sections: Record<string, string> } };
	type StartHandler = (event: StartEvent, ctx: ExtensionContext) => Promise<void> | void;
	const startHandlers: StartHandler[] = [];
	await registerAgentExtension({
		events: { on: () => () => {}, emit() {} },
		on(name: string, handler: StartHandler) {
			if (name === "before_agent_start") startHandlers.push(handler);
		},
		registerFlag() {},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerToolRenderer() {},
		appendEntry() {},
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI);
	const listed: Array<{ provider: string; id: string; reasoning: boolean }> = [];
	const ctx = {
		cwd: directory,
		sessionManager: {
			getSessionId: () => "primary",
			getSessionName: () => undefined,
			getBranch: () => [],
			getLeafId: () => null,
			getEntry: () => undefined,
		},
		modelRegistry: {
			find: (provider: string, id: string) => listed.find((model) => model.provider === provider && model.id === id),
			getAll: () => listed,
		},
	} as unknown as ExtensionContext;
	const section = async () => {
		const event: StartEvent = { systemPromptOptions: { sections: {} } };
		for (const handler of startHandlers) await handler(event, ctx);
		return event.systemPromptOptions.sections["agent-preferences"];
	};
	const before = await section();
	listed.push({ provider: "acme", id: "model-new", reasoning: false });
	const after = await section();
	assert.match(before, /- review = acme\/model-new/u);
	assert.equal(after, before);
	assert.doesNotMatch(before, /Unknown model/u);
});
