import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { Api, AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import { type DecisionInput, type DecisionRequest, preflightParticipants, runDecision } from "./decision.mts";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const model: Model<Api> = {
	id: "fixture",
	provider: "fixture",
	api: "openai-completions",
	name: "Fixture",
	contextWindow: 2048,
	maxTokens: 256,
	input: ["text"],
	reasoning: true,
	baseUrl: "https://fixture.invalid",
	cost,
};
const input: DecisionInput = {
	extensions: [],
	tools: ["read"],
	history: [{ role: "user", text: "Check the map." }],
	cue: { kind: "notice", text: "The map is ready." },
	cueSource: { notice: "fixture" },
	participant: { id: "fixture", provider: model.provider, model: model.id, thinking: "high" },
	limits: { timeoutMs: 30_000, maxTurns: 2, maxOutputTokens: 30 },
};
const call: ToolCall = { type: "toolCall", id: "fixture-call", name: "read", arguments: { path: "not-present.md" } };
function answer(call?: ToolCall, output = 10): AssistantMessage {
	return {
		role: "assistant",
		model: model.id,
		api: model.api,
		provider: model.provider,
		timestamp: 99,
		content: call ? [call] : [{ type: "text", text: "Done." }],
		stopReason: call ? "toolUse" : "stop",
		usage: { input: 5, output, cacheRead: 0, cacheWrite: 0, totalTokens: 5 + output, cost: { ...cost, total: 0 } },
	};
}

test("preflight rejects an unsupported later reasoning level without inference", () => {
	const requested: string[] = [];
	const lookup = {
		getPhysicalModel(provider: string, id: string) {
			requested.push(`${provider}/${id}`);
			return provider === model.provider && id === model.id ? model : undefined;
		},
	};
	const participants = [input.participant, { ...input.participant, id: "later", thinking: "xhigh" as const }];
	assert.throws(() => preflightParticipants(lookup, participants), /does not support xhigh reasoning/);
	assert.deepEqual(requested, [`${model.provider}/${model.id}`, `${model.provider}/${model.id}`]);
});

test("public candidate and core tool declarations form a stable synthetic request", async () => {
	const extensions = ["agent", "jobs", "memory"].map((name) =>
		fileURLToPath(new URL(`../extensions/${name}/index.ts`, import.meta.url)),
	);
	const requests: DecisionRequest[] = [];
	const transport = {
		model,
		async complete(request: DecisionRequest) {
			requests.push(request);
			return answer(call);
		},
	};
	const subject = {
		...input,
		extensions,
		tools: ["agent_send", "bash", "memory_read", "read"],
		mode: "next-action" as const,
	};
	for (let repetition = 0; repetition < 2; repetition++) {
		const run = await runDecision(subject, { transport });
		assert.deepEqual(run.errors, []);
		assert.deepEqual(run.exposure.core, ["read"]);
		assert.deepEqual(
			run.exposure.requests[0].tools.map(({ name }) => name),
			subject.tools,
		);
		assert.match(JSON.stringify(run.exposure.requests[0].tools[1].parameters), /"background"/);
		assert.deepEqual(run.exposure.requests[0].sections, {});
		assert.deepEqual(run.choice.results, []);
		assert.equal(run.choice.calls[0].id, call.id);
		assert.equal(run.choice.complete, true);
	}
	assert.equal(requests[0].reasoning, "high");
	assert.deepEqual(requests[0].context, requests[1].context);
	assert.match(requests[0].sessionId, /^[0-9a-f-]{36}$/u);
	assert.notEqual(requests[0].sessionId, requests[1].sessionId, "each decision has its own request identity");
});

test("knockouts change only the selected declaration or public section", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-decision-test-"));
	try {
		const extension = join(root, "index.mjs");
		writeFileSync(
			extension,
			`export default (pi) => {
			const unexpected = () => { throw Error('Unexpected lifecycle or execution'); };
			pi.on('session_start', unexpected);
			pi.on('before_agent_start', unexpected);
			pi.registerTool({ name: 'fixture', description: 'Keep. Remove.', parameters: {type: 'object'}, execute: unexpected });
		};`,
		);
		const subject = { ...input, tools: ["fixture"], extensions: [extension], sections: { guide: "Keep. Omit." } };
		const options = { candidateRoot: root, transport: { model, complete: async () => answer() } };
		const baseline = await runDecision(subject, options);
		assert.deepEqual(baseline.errors, []);
		const original = baseline.exposure.requests[0];
		for (const knockout of [
			{ tool: "fixture" },
			{ tool: "fixture", sentence: " Remove." },
			{ section: "guide" },
			{ section: "guide", sentence: " Omit." },
		] as const) {
			const result = await runDecision({ ...subject, knockout }, options);
			assert.deepEqual(result.errors, []);
			const changed = result.exposure.requests[0];
			if ("section" in knockout) {
				assert.deepEqual(changed.tools, original.tools);
				assert.deepEqual(changed.sections, "sentence" in knockout ? { guide: "Keep." } : {});
			} else {
				assert.equal(changed.systemPrompt, original.systemPrompt);
				assert.deepEqual(changed.tools, "sentence" in knockout ? [{ ...original.tools[0], description: "Keep." }] : []);
			}
		}
		const leak = await runDecision(
			{
				...subject,
				history: [{ role: "user", text: "A prior instruction: Omit." }],
				knockout: { section: "guide", sentence: " Omit." },
			},
			options,
		);
		assert.equal(leak.errors[0]?.type, "surface");
		assert.deepEqual(leak.exposure.requests, []);
		const missing = await runDecision({ ...subject, knockout: { section: "absent" } }, options);
		assert.equal(missing.errors[0]?.type, "surface");
		assert.deepEqual(missing.exposure.requests, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("scripts alone return results, with correlated IDs, request budgets and explicit failures", async () => {
	const counterparts = { read: [{ when: { path: "not-present.md" }, text: "Fixture data" }] };
	const budgets: number[] = [];
	const complete = async ({ maxTokens, context }: DecisionRequest) => {
		budgets.push(maxTokens);
		return answer(context.messages.at(-1)?.role === "toolResult" ? undefined : call);
	};
	const subject = { ...input, counterparts };
	const result = await runDecision(subject, { transport: { model, complete } });
	assert.deepEqual(result.errors, []);
	assert.equal(result.usage.outputTokens, 20);
	assert.deepEqual(budgets, [30, 20]);
	assert.deepEqual(result.choice.results, [{ callId: call.id, name: "read", text: "Fixture data", error: false }]);
	for (const [type, changes, respond] of [
		["counterpart", { counterparts: {} }, async () => answer(call)],
		["output-limit", {}, async () => answer(call, 31)],
		["turn-limit", { limits: { ...input.limits, maxTurns: 1 } }, async () => answer(call)],
		["protocol", {}, async () => ({ ...answer(), model: "other" })],
	] as const) {
		const run = await runDecision({ ...subject, ...changes }, { transport: { model, complete: respond } });
		assert.equal(run.errors[0]?.type, type);
		assert.equal(run.choice.complete, false);
		assert.equal(run.choice.results.length, type === "turn-limit" ? 1 : 0);
	}
	const timed = await runDecision(
		{ ...subject, limits: { ...input.limits, timeoutMs: 100 } },
		{
			transport: { model, complete: () => new Promise<AssistantMessage>(() => {}) },
		},
	);
	assert.equal(timed.errors[0]?.type, "timeout");
	assert.equal(timed.exposure.requests.length, 1);
	assert.equal(timed.usage.metadata?.cost, null);
	assert.deepEqual(timed.choice.results, []);
});

test("model failures retain HTTP status or stop reason without transport text", async () => {
	for (const [status, kind, unknownCost] of [
		[429, "error", true],
		[200, "length", false],
		[Number.NaN, "aborted", true],
		[undefined, "request-exception", true],
	] as const) {
		const privateText = "unretained fixture text";
		const result = await runDecision(input, {
			transport: {
				model,
				async complete({ onHttpStatus }) {
					if (status !== undefined) onHttpStatus(status);
					if (kind === "request-exception") throw new Error(privateText);
					return { ...answer(), content: [], stopReason: kind, errorMessage: privateText };
				},
			},
		});
		assert.equal(result.errors[0]?.type, "model");
		assert.deepEqual(result.errors[0]?.diagnostic, {
			kind,
			...(Number.isInteger(status) ? { httpStatus: status } : {}),
		});
		assert.equal(result.usage.metadata?.cost, unknownCost ? null : 0);
		assert.equal(result.choice.complete, false);
		assert.doesNotMatch(JSON.stringify(result), new RegExp(privateText));
	}
});
