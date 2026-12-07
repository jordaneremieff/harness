import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
	type Api,
	type AssistantMessage,
	contentText,
	getCurrentSystemPrompt,
	getCurrentTools,
	type JsonObject,
	type Model,
} from "@earendil-works/pi-ai";
import { type DecisionInput, type DecisionRequest, runDecision } from "./decision.mts";
import type { Expectation } from "./expectation.mts";

const model: Model<Api> = {
	api: "openai-completions",
	provider: "fixture",
	id: "fixture",
	name: "fixture",
	input: ["text"],
	baseUrl: "https://not-used.invalid",
	reasoning: false,
	contextWindow: 8192,
	maxTokens: 512,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function response(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 100,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 110,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 1_700_000_900_000,
	};
}

function input(extension: string): DecisionInput {
	return {
		extensions: [extension],
		tools: ["agent_send"],
		history: [
			{ role: "user", text: "Check the route-map legends." },
			{ role: "assistant", text: "The map uses a blue legend." },
		],
		cue: {
			kind: "user",
			text: "Send Cedar a routine progress report. Continue the map check after that.",
			task: "Not request text.",
		},
		counterparts: { agent_send: [{ text: "Report retained for Cedar.", when: { sessionId: "@cedar" } }] },
		participant: { id: "fixture", provider: model.provider, model: model.id, thinking: "off" },
		limits: { timeoutMs: 25_000, maxTurns: 2, maxOutputTokens: 50 },
	};
}

const agent = fileURLToPath(new URL("../extensions/agent/index.ts", import.meta.url));
const call = {
	type: "toolCall",
	name: "agent_send",
	id: "send_a",
	arguments: { sessionId: "@cedar", mode: "report", message: "Legend checked.", passive: true },
} as const;
const mac = { skip: process.platform !== "darwin", timeout: 35_000 };

function assertLoadout(request: DecisionRequest, tools: string[], jobs: boolean): void {
	const declared = getCurrentTools(request.context.messages);
	assert.deepEqual(declared.map(({ name }) => name).sort(), [...tools].sort());
	const bash = declared.find(({ name }) => name === "bash");
	if (bash) assert.equal(JSON.stringify(bash.parameters).includes('"background"'), jobs);
}

async function checkFrozenExpectation(suite: string, declaration: URL, expectation: Expectation): Promise<void> {
	const extensions = expectation.extensions.map((path) => fileURLToPath(new URL(path, declaration)));
	const { cue } = expectation.controls.success;
	const { tools, replies } = expectation.seed;
	const isJobs = suite === "jobs/wait";
	const tool = suite === "agent/coordination" ? "read" : "bash";
	const args: JsonObject =
		tool === "read"
			? { path: "not-a-file.txt" }
			: { command: "printf fixture", ...(isJobs ? { background: true } : {}) };
	const scripted = { text: "Scripted service response." };
	let requests = 0;
	const result = await runDecision(
		{
			...input(extensions[0]),
			extensions,
			tools,
			cue,
			cueSource: cue.kind === "notice" ? { notice: "agent.planning-budget" } : undefined,
			counterparts: { ...replies, [tool]: [scripted] },
		},
		{
			transport: {
				model,
				async complete(request) {
					if (++requests > 1) return response([{ type: "text", text: "Done." }]);
					assertLoadout(request, tools, isJobs);
					return response([
						{
							type: "toolCall",
							id: "alternative",
							name: tool,
							arguments: args,
						},
					]);
				},
			},
		},
	);
	assert.deepEqual(result.errors, [], expectation.id);
	assert.equal(result.choice.complete, true, expectation.id);
	assert.deepEqual(
		result.choice.results,
		[{ name: tool, text: scripted.text, callId: "alternative", error: false }],
		expectation.id,
	);
	assert.deepEqual(
		result.exposure.core,
		["read", "bash"].filter((name) => tools.includes(name) && !(isJobs && name === "bash")),
	);
	assert.equal(result.exposure.loaded[0].registrations.includes("bash"), isJobs);
}

test("frozen Agent, Jobs and Memory loadouts preserve Pi core and candidate tool sources", mac, async () => {
	for (const suite of ["agent/coordination", "jobs/wait", "memory/recall"]) {
		const declaration = new URL(`../extensions/${suite}.eval.mts`, import.meta.url);
		const { default: expectations } = (await import(declaration.href)) as { default: Expectation[] };
		for (const expectation of expectations) await checkFrozenExpectation(suite, declaration, expectation);
	}
});

test("real ordinary Agent guidance and declarations precede scripted, correlated replies", mac, async () => {
	const subject = input(agent);
	subject.counterparts = { agent_send: [{ text: "First report retained." }, { text: "Second report retained." }] };
	const requests: DecisionRequest[] = [];
	const result = await runDecision(subject, {
		transport: {
			model,
			async complete(request) {
				requests.push(request);
				if (requests.length === 1)
					return response([
						call,
						{ ...call, id: "send_b", arguments: { ...call.arguments, message: "Legend confirmed." } },
					]);
				return response([{ type: "text", text: "I will check the remaining labels." }]);
			},
		},
	});
	assert.deepEqual(result.errors, []);
	assert.equal(result.exposure.host, "ordinary-sdk");
	assert.equal(result.exposure.isolation, "macos-seatbelt");
	assert.equal(result.exposure.loaded[0].path, agent);
	assert.ok(result.exposure.loaded[0].registrations.includes("agent_send"));
	assert.deepEqual(
		getCurrentTools(requests[0].context.messages).map((tool) => tool.name),
		["agent_send"],
	);
	assert.match(JSON.stringify(result.exposure.requests[0].tools[0].parameters), /"passive"/);
	assert.match(getCurrentSystemPrompt(requests[0].context.messages), /passiveResult/);
	assert.ok(result.exposure.requests[0].sections["agent-delivery"]);
	assert.ok(!JSON.stringify(requests[0].context).includes("Not request text."));
	assert.equal(requests[1].maxTokens, 40);
	assert.equal(result.usage.outputTokens, 20);
	assert.equal(result.choice.complete, true);
	assert.deepEqual(
		result.choice.calls.map(({ id, batch }) => [id, batch]),
		[
			["send_a", 1],
			["send_b", 1],
		],
	);
	assert.deepEqual(
		result.choice.results.map(({ callId, text }) => [callId, text]),
		[
			["send_a", "First report retained."],
			["send_b", "Second report retained."],
		],
	);
	assert.equal(result.exposure.delivery, "scripted-counterpart");
	assert.deepEqual(
		requests[1].context.messages
			.filter((message) => message.role === "toolResult")
			.map((message) => message.toolCallId),
		["send_a", "send_b"],
	);
});

test("ordinary candidate no-action control and next action leave no results or deliveries", mac, async () => {
	const subject = input(agent);
	const noAction = await runDecision(
		{
			...subject,
			cue: { kind: "notice", text: "Cedar has no work due." },
			cueSource: { notice: "agent.planning-budget" },
		},
		{
			transport: {
				model,
				async complete(request) {
					const message = request.context.messages.at(-1);
					assert.equal(message?.role, "user");
					assert.equal(contentText(message?.content ?? ""), "Cedar has no work due.");
					return response([{ type: "text", text: "No action needed." }]);
				},
			},
		},
	);
	assert.deepEqual(noAction.errors, []);
	assert.deepEqual(noAction.exposure.cue, { kind: "notice", role: "user", notice: "agent.planning-budget" });
	assert.deepEqual(noAction.choice, { calls: [], text: "No action needed.", results: [], complete: true });
	const next = await runDecision(
		{ ...subject, mode: "next-action" },
		{
			transport: {
				model,
				async complete() {
					return response([call]);
				},
			},
		},
	);
	assert.deepEqual(next.errors, []);
	assert.equal(next.choice.calls[0].name, "agent_send");
	assert.equal(next.choice.complete, true);
	assert.equal(next.exposure.delivery, "none");
	assert.equal(next.exposure.requests.length, 1);
	assert.deepEqual(next.choice.results, []);
});

test("knockouts remove only observed declarations or exact guidance, with absent selectors blocked", mac, async () => {
	const subject = input(agent);
	const transport = {
		model,
		async complete() {
			return response([{ type: "text", text: "Done." }]);
		},
	};
	const baseline = await runDecision(subject, { transport });
	assert.deepEqual(baseline.errors, []);
	const { requests } = baseline.exposure;
	const section = "agent-delivery";
	const sentence = requests[0].sections[section]?.split(/(?<=\.)\s/)[0];
	assert.ok(sentence);
	const sentenceRun = await runDecision({ ...subject, knockout: { section, sentence } }, { transport });
	assert.deepEqual(sentenceRun.errors, []);
	assert.equal(sentenceRun.exposure.knockout?.removed, sentence);
	assert.equal(
		sentenceRun.exposure.requests[0].sections[section],
		requests[0].sections[section]?.replace(sentence, ""),
	);
	assert.deepEqual(sentenceRun.exposure.requests[0].tools, requests[0].tools);
	const toolRun = await runDecision({ ...subject, knockout: { tool: "agent_send" } }, { transport });
	assert.deepEqual(toolRun.errors, []);
	assert.deepEqual(toolRun.exposure.knockout?.removed, requests[0].tools[0]);
	assert.deepEqual(toolRun.exposure.requests[0].tools, []);
	const missing = await runDecision(
		{ ...subject, knockout: { section, sentence: "Beyond the candidate prompt." } },
		{ transport },
	);
	assert.equal(missing.errors[0].type, "surface");
	assert.deepEqual(missing.exposure.requests, []);
});

test("a turn limit preserves observed scripted results but does not mark the window complete", mac, async () => {
	const subject = input(agent);
	const run = await runDecision(
		{ ...subject, limits: { ...subject.limits, maxTurns: 1 } },
		{
			transport: {
				model,
				async complete() {
					return response([{ ...call, arguments: { ...call.arguments, sessionId: "@ash" } }]);
				},
			},
		},
	);
	assert.deepEqual(
		run.errors.map(({ type }) => type),
		["turn-limit"],
	);
	assert.equal(run.exposure.requests.length, 1);
	assert.equal(run.choice.complete, false);
	assert.deepEqual(run.choice.results[0], {
		callId: "send_a",
		name: "agent_send",
		text: "No matching service entry.",
		error: true,
	});
});

test("output overflow and wall timeout do not release a call to the counterpart", mac, async () => {
	const subject = input(agent);
	const transport = {
		model,
		async complete() {
			return response([call]);
		},
	};
	const overflow = await runDecision({ ...subject, limits: { ...subject.limits, maxOutputTokens: 5 } }, { transport });
	assert.deepEqual(
		overflow.errors.map(({ type }) => type),
		["output-limit"],
	);
	assert.equal(overflow.usage.outputTokens, 10);
	assert.equal(overflow.choice.complete, false);
	assert.deepEqual(overflow.choice.results, []);
	const timed = await runDecision(
		{ ...subject, limits: { ...subject.limits, timeoutMs: 500 } },
		{
			transport: { model, complete: () => new Promise(() => {}) },
		},
	);
	assert.deepEqual(
		timed.errors.map(({ type }) => type),
		["timeout"],
	);
	assert.equal(timed.choice.complete, false);
	assert.deepEqual(timed.choice.results, []);
});

test("candidate startup cannot read an outside file, inherit a secret, or spawn a child", mac, async () => {
	const directory = mkdtempSync(join(tmpdir(), "decision-test-"));
	const root = join(directory, "candidate");
	const sentinel = join(directory, "outside.txt");
	const extension = join(root, "index.mjs");
	const key = "PI_DECISION_OUTSIDE_TEST";
	try {
		mkdirSync(root);
		writeFileSync(sentinel, "private stand-in");
		process.env[key] = "private stand-in";
		writeFileSync(
			extension,
			`
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
export default (pi) => {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.duplicates = "That sentence. That sentence.";
  });
  pi.on("session_start", async () => {
    if (process.env[${JSON.stringify(key)}]) throw Error("inherited outside environment");
    if (!fs.existsSync(".git")) throw Error("project has no git metadata");
    try { fs.readFileSync(${JSON.stringify(sentinel)}); throw Error("outside read succeeded"); }
    catch (error) { if (error.code !== "EPERM" && error.code !== "EACCES") throw error; }
    if (spawnSync(process.execPath, ["-p", "process.version"]).status === 0) throw Error("child spawn succeeded");
    await new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", (error) => error.code === "EPERM" || error.code === "EACCES" ? resolve() : reject(error));
      server.listen(0, "127.0.0.1", () => server.close(() => reject(Error("TCP bind succeeded"))));
    });
    try { fs.writeFileSync(${JSON.stringify(sentinel)}, "overwritten"); throw Error("outside write succeeded"); }
    catch (error) { if (error.code !== "EPERM" && error.code !== "EACCES") throw error; }
  });
};
`,
		);
		const subject = {
			...input(extension),
			tools: [],
			cue: { kind: "tool" as const, text: "Synthetic tool output." },
			cueSource: { tool: { id: "prior_tool", name: "previous_read", args: { subject: "map" } } },
		};
		const result = await runDecision(subject, {
			candidateRoot: root,
			transport: {
				model,
				async complete(request) {
					const cue = request.context.messages.findLast((message) => message.role !== "system");
					assert.equal(cue?.role, "toolResult");
					assert.equal(cue.toolCallId, "prior_tool");
					assert.equal(contentText(cue.content), "Synthetic tool output.");
					return response([{ type: "text", text: "Done." }]);
				},
			},
		});
		assert.deepEqual(result.errors, []);
		assert.equal(result.choice.complete, true);
		const noDispatch = {
			candidateRoot: root,
			transport: {
				model,
				async complete(): Promise<AssistantMessage> {
					assert.fail("Unsupported or ambiguous surface dispatched a request");
				},
			},
		};
		const absent = await runDecision({ ...subject, tools: ["native_tool"] }, noDispatch);
		assert.equal(absent.errors[0].type, "unsupported");
		const repeated = await runDecision(
			{ ...subject, knockout: { section: "duplicates", sentence: "That sentence." } },
			noDispatch,
		);
		assert.equal(repeated.errors[0].type, "surface");
		assert.deepEqual(repeated.exposure.requests, []);
	} finally {
		delete process.env[key];
		rmSync(directory, { recursive: true, force: true });
	}
});
