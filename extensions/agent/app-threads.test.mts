import assert from "node:assert/strict";
import { it } from "node:test";
import { AppThreads } from "./app-threads.ts";

const summary = (id: string, updatedAt: number, closed = false) => ({
	id,
	title: `Thread ${id}`,
	purpose: "Review the overlap",
	updatedAt,
	closed,
	members: 2,
});

function page(threadId: string, events = [1, 2]) {
	return {
		thread: {
			id: threadId,
			title: "Contact exchange",
			creator: "owner",
			purpose: "Review the overlap",
			integrator: "lead:1",
			revision: 1,
			sequence: events.length,
			closed: false,
			createdAt: 1,
			updatedAt: 2,
			members: [
				{ identity: "lead:1", contribution: "Leads", joinedAt: 1 },
				{ identity: "peer:1", contribution: "", joinedAt: 1 },
			],
		},
		events: events.map((sequence) => ({
			threadId,
			sequence,
			at: sequence,
			atUtc: null,
			sender: sequence === 1 ? "lead:1" : "peer:1",
			origin: "model",
			kind: "contribution",
			message: `Post ${sequence}`,
			source: "",
			replyTo: null,
			revision: 1,
			notify: [],
		})),
		nextBefore: null,
		pending: 0,
		coverage: { complete: true, bytes: 100 },
	};
}

it("lists every discovery page and the storages that hold omitted threads, and names what it missed", async () => {
	const calls: Record<string, unknown>[] = [];
	const threads = new AppThreads(
		async (input) => {
			calls.push(input);
			if (input.sessionId === "storage-b")
				return { items: [summary("b/1", 5)], nextCursor: null, coverage: { complete: true, visited: 1, omitted: 0 } };
			if (input.cursor === "next")
				return {
					items: [summary("a/2", 9, true)],
					nextCursor: null,
					coverage: { complete: false, visited: 4, omitted: 1 },
				};
			return {
				items: [summary("a/1", 3)],
				nextCursor: "next",
				coverage: { complete: false, visited: 4, omitted: 1 },
				sources: [
					{ sessionId: "storage-b", omitted: 1, unavailable: false },
					{ sessionId: "storage-c", omitted: 0, unavailable: true },
				],
			};
		},
		() => undefined,
		"owner",
	);
	const list = await threads.list();
	assert.deepEqual(calls, [
		{ action: "list" },
		{ action: "list", cursor: "next" },
		{ action: "list", sessionId: "storage-b" },
	]);
	assert.deepEqual(
		list.threads.map((thread) => thread.id),
		["b/1", "a/1", "a/2"],
		"open threads come first, newest first",
	);
	assert.equal(
		list.gap,
		"Some threads are not listed: 1 source storage is unavailable.",
		"the storage read covers the thread the global list omitted",
	);
});

it("refuses a thread list or page that is not in the owner's shape", async () => {
	const threads = new AppThreads(
		async () => ({ items: "no" }),
		() => undefined,
		"owner",
	);
	await assert.rejects(threads.list(), /invalid thread list/);
	await assert.rejects(threads.read("store/thread"), /invalid thread page/);
	await assert.rejects(threads.read(""), /thread identity is missing/);
	await assert.rejects(threads.read("store/thread", 0), /position is invalid/);
});

it("reads a thread page with the names the app knows and the page before an event", async () => {
	const calls: Record<string, unknown>[] = [];
	const threads = new AppThreads(
		async (input) => {
			calls.push(input);
			return page("store/thread");
		},
		(id) => (id === "lead:1" ? "Lead agent" : undefined),
		"owner",
	);
	const read = await threads.read("store/thread");
	assert.deepEqual(read.names, { "lead:1": "Lead agent" });
	assert.equal(read.self, "owner");
	assert.equal(read.events.length, 2);
	assert.equal(read.complete, true);
	await threads.read("store/thread", 7);
	assert.deepEqual(calls, [
		{ action: "read", threadId: "store/thread" },
		{ action: "read", threadId: "store/thread", before: 7 },
	]);
});

it("posts as the operator with wake choices other than its own session and a reply, and reuses the request of an unconfirmed retry", async () => {
	const calls: Record<string, unknown>[] = [];
	let fail = true;
	const threads = new AppThreads(
		async (input) => {
			calls.push(input);
			if (fail) throw new Error("socket closed");
			return { threadId: "store/thread", sequence: 3, deduped: false };
		},
		() => undefined,
		"owner",
	);
	const input = { threadId: "store/thread", message: "Check the gate", notify: ["peer:1", "owner"], replyTo: 2 };
	await assert.rejects(threads.post(input), /socket closed/);
	fail = false;
	assert.deepEqual(await threads.post(input), { sequence: 3, text: "Posted. It wakes 1 member." });
	assert.equal(calls.length, 2);
	assert.equal(calls[0]?.requestId, calls[1]?.requestId, "the retry carries the same request");
	assert.deepEqual(
		{ ...calls[1], requestId: undefined },
		{
			action: "post",
			threadId: "store/thread",
			message: "Check the gate",
			notify: ["peer:1"],
			replyTo: 2,
			origin: "operator",
			requestId: undefined,
		},
	);
	await threads.post(input);
	assert.notEqual(calls[2]?.requestId, calls[1]?.requestId, "a confirmed post frees its request");
});

it("refuses a post without text, with too many wake choices or a bad reply, and an uncertain receipt", async () => {
	const threads = new AppThreads(
		async () => ({ threadId: "other", sequence: 1, deduped: false }),
		() => undefined,
		"owner",
	);
	await assert.rejects(threads.post({ threadId: "store/thread", message: "  " }), /message is missing/);
	await assert.rejects(
		threads.post({ threadId: "store/thread", message: "Hi", notify: Array.from({ length: 17 }, (_, i) => `m${i}`) }),
		/at most 16/,
	);
	await assert.rejects(threads.post({ threadId: "store/thread", message: "Hi", replyTo: -1 }), /reply target/);
	await assert.rejects(threads.post({ threadId: "store/thread", message: "Hi" }), /invalid post receipt/);
});
