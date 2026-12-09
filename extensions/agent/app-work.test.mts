import assert from "node:assert/strict";
import { it } from "node:test";
import { appDetailFacts, appTasks, appWork, readResult, resultCall, type AppResultCall } from "./app-work.ts";
import type { TasksFrame } from "./live-frames.ts";

const usage = { models: {}, tools: {} };

const read = {
	tool: "agent_inspect",
	sessionId: "agent-1",
	view: "result",
	submissionId: 24,
	finalReport: true,
	offset: 0,
} as const;

const status = {
	storageId: "storage-1",
	pid: 42,
	conversation: {
		identity: "agent-1",
		name: "Parser",
		owner: "primary-1",
		busy: false,
		cwd: "/work",
		unplaced: 0,
		submissions: [{ id: 1 }],
		timers: [],
		agent: { model: { provider: "anthropic", modelId: "opus" }, thinkingLevel: "high", extensions: [1, 2], tools: [1] },
		usage: { models: { "anthropic/opus": { totalTokens: 12345, cost: { total: 1.5 } } } },
		openWork: [
			{
				requestId: "closed-1",
				submissionId: 24,
				requester: "lead",
				replyTo: "lead",
				origin: "model",
				note: "Report sent",
				state: "closed",
				declaredAt: 10,
				updatedAt: 30,
				close: {
					status: "done",
					message: "Report sent",
					at: 30,
					reportRequestId: "work-final:1",
					delivery: "delivered",
					read,
				},
				dependencies: [],
			},
			{
				requestId: "open-1",
				submissionId: 25,
				requester: "lead",
				replyTo: "lead",
				origin: "operator",
				note: "Waiting for the review",
				state: "open",
				declaredAt: 20,
				updatedAt: 20,
				dependencies: [
					{
						sessionId: "reviewer",
						submissionId: 3,
						state: "arrived",
						inspect: { tool: "agent_inspect", view: "result", sessionId: "reviewer", submissionId: 3 },
					},
					{
						sessionId: "tester",
						submissionId: 4,
						state: "open",
						inspect: { tool: "agent_inspect", view: "result", sessionId: "tester", submissionId: 4 },
					},
				],
			},
			{ requestId: "broken" },
		],
	},
};

it("lists declared work open first, names states in plain words and counts unreadable items", () => {
	const { work, unreadable } = appWork(status);
	assert.equal(unreadable, 1);
	assert.deepEqual(
		work.map((item) => [item.requestId, item.state, item.arrived]),
		[
			["open-1", "open", "1 of 2 arrived"],
			["closed-1", "done", undefined],
		],
	);
	const [open, closed] = work;
	assert.match(open?.meaning ?? "", /owes a final report to lead/);
	assert.equal(open?.dependencies[0]?.label, "result arrived");
	assert.match(open?.dependencies[0]?.meaning ?? "", /not task acceptance/);
	assert.deepEqual(open?.dependencies[1]?.read, { view: "result", sessionId: "tester", submissionId: 4 });
	assert.deepEqual(closed?.report?.read, {
		sessionId: "agent-1",
		view: "result",
		submissionId: 24,
		finalReport: true,
		offset: 0,
	});
	assert.match(closed?.report?.delivery ?? "", /Delivered: lead acknowledged/);
});

it("lists only the facts the status carries", () => {
	const facts = new Map(appDetailFacts(status));
	assert.equal(facts.get("Model"), "anthropic/opus");
	assert.equal(facts.get("State"), "idle");
	assert.equal(facts.get("Queued input"), "1");
	assert.equal(facts.get("Usage · anthropic/opus"), "12,345 tokens · $1.50");
	assert.equal(facts.has("Handle"), false);
	assert.equal(facts.has("Unplaced input"), false);
	assert.equal(new Map(appDetailFacts({ conversation: { identity: "x" } })).get("State"), "not running");
});

function page(text: string, offset: number, nextOffset: number | null, next?: AppResultCall) {
	return {
		view: "result",
		sessionId: "agent-1",
		conversationId: 1,
		submissionId: 24,
		status: "done",
		finalReport: {
			requestId: "work-final:1",
			ownerId: "lead",
			status: "done",
			text,
			length: 6,
			offset,
			nextOffset,
			truncated: nextOffset !== null,
		},
		...(next ? { finalReportContinuation: { tool: "agent_inspect", ...next } } : {}),
		usage,
	};
}

it("reads a final report across its exact continuations and refuses a page that skips text", async () => {
	const calls: AppResultCall[] = [];
	const first = resultCall({ ...read });
	const second = { ...first, offset: 3 };
	const reading = await readResult(async (call) => {
		calls.push(call);
		return call.offset === 3 ? page("def", 3, null) : page("abc", 0, 3, second);
	}, first);
	assert.equal(reading.text, "abcdef");
	assert.deepEqual(reading.heading, ["Report request: work-final:1", "Status: done", "Reply recipient: lead"]);
	assert.deepEqual(calls, [first, second]);
	await assert.rejects(
		readResult(async (call) => (call.offset === 3 ? page("xyz", 4, null) : page("abc", 0, 3, second)), first),
		/started at offset 4, not at 3/,
	);
	assert.throws(() => resultCall({ view: "result", sessionId: "a", submissionId: 0 }), /no submission/);
	assert.throws(() => resultCall({ view: "history", sessionId: "a", submissionId: 1 }), /missing/);
});

it("orders the live task graph root first and names owned conversations", () => {
	const frame: TasksFrame = {
		scope: "tasks",
		storageId: "storage-1",
		revision: 3,
		observedAt: new Date(0).toISOString(),
		tasks: [
			{
				id: 2,
				kind: "pi.tool",
				conversationId: 1,
				owner: 1,
				background: false,
				abortRequested: true,
				status: "running",
				phase: "",
				waitsOn: [],
				conversations: [],
			},
			{
				id: 1,
				kind: "pi.generation",
				conversationId: 1,
				background: false,
				abortRequested: false,
				status: "waiting",
				phase: "",
				waitsOn: [2],
				conversations: [5],
			},
		],
		labels: [{ conversationId: 5, identity: "storage-1:5", name: "Helper" }],
		coverage: { complete: true, live: true },
	};
	const view = appTasks("agent-1", frame);
	assert.equal(view.coverage, "live · 2 tasks");
	assert.deepEqual(
		view.tasks.map((task) => [task.id, task.depth, task.state]),
		[
			[1, 0, "waiting on #2"],
			[2, 1, "running"],
		],
	);
	assert.deepEqual(view.tasks[0]?.conversations, [{ identity: "storage-1:5", label: "Helper · #5" }]);
	const unavailable = appTasks("agent-1", { ...frame, tasks: [], coverage: { complete: false, live: false } });
	assert.match(unavailable.empty ?? "", /No live task observation/);
});
