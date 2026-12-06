import { onStoredCommit } from "./commit-observation.ts";
/**
 * Host-level reset tests over a real Harness and SQLite storage: boundary
 * placement, retained history, retained timers, request deduplication, and no
 * model turn from the reset itself.
 */
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { InboxDoc, type ConversationId, type Harness, type SubmissionRecord } from "@earendil-works/pi-durable";
import { OpenWorkDoc } from "./open-work.ts";
import { reconcileResetClosures, type ResetResult } from "./durable-reset.ts";
import { scheduleFixture } from "./durable-schedule-fixture.mts";

/** Event-based wait for a reset write to leave the queued state; the caller sees the placed record. */
async function waitForPlacedReset(
	harness: Harness,
	conversationId: ConversationId,
	requestId: string,
): Promise<Extract<SubmissionRecord, { readonly type: "write" }>> {
	for (;;) {
		let wake: () => void = () => {};
		const woke = new Promise<void>((resolve) => {
			wake = resolve;
		});
		const unsubscribe = onStoredCommit(harness, () => {
			queueMicrotask(wake);
		});
		try {
			const record = await harness.commit(
				(tx) => tx.submissionByRequest(conversationId, requestId),
				BACKGROUND_CONTEXT,
			);
			if (record !== undefined && record.type === "write" && record.status !== "queued") return record;
			await woke;
		} finally {
			unsubscribe();
		}
	}
}

function messageText(messages: readonly Message[] | undefined): string {
	if (messages === undefined) return "";
	return messages
		.flatMap((message) => {
			const content = (message as { readonly content?: unknown }).content;
			if (typeof content === "string") return [content];
			if (!Array.isArray(content)) return [];
			return content.flatMap((part) =>
				part !== null &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string"
					? [(part as { text: string }).text]
					: [],
			);
		})
		.join("\n");
}

it("places one idle reset per request and keeps old history inspectable", { timeout: 60000 }, async (t) => {
	const f = await scheduleFixture(t);
	const conversation = await f.conversation();
	await (await conversation.submit({ type: "input", content: "REMEMBER_OLD_FACT" }, BACKGROUND_CONTEXT)).wait(
		BACKGROUND_CONTEXT,
	);
	assert.ok(messageText((await conversation.context(BACKGROUND_CONTEXT)).messages).includes("REMEMBER_OLD_FACT"));
	const requestsBefore = f.modelRequestCount();
	const reset = () =>
		f.host.request("reset", {
			sessionId: f.storageId,
			handoff: "NEW_CONTEXT_HANDOFF",
			requestId: "reset-idle",
		}) as Promise<ResetResult>;
	const result = await reset();
	assert.equal(result.status, "placed");
	assert.ok(result.entryId !== null, "the committed reset names its entry");
	assert.deepEqual(await reset(), { ...result, deduped: true });
	assert.equal(f.modelRequestCount(), requestsBefore, "a reset starts no model turn");
	const active = messageText((await conversation.context(BACKGROUND_CONTEXT)).messages);
	assert.match(active, /NEW_CONTEXT_HANDOFF/u);
	assert.doesNotMatch(active, /REMEMBER_OLD_FACT/u);
	const page = await conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT);
	assert.ok(
		page.items.some((entry) => entry.kind === "pi.user" && messageText(entry.model).includes("REMEMBER_OLD_FACT")),
		"old history stays inspectable",
	);
	assert.equal(page.items.filter((entry) => entry.kind === "pi.reset").length, 1);
});

it("keeps an idle inbox with stranded user input quiet on repeated reset", async (t) => {
	const f = await scheduleFixture(t);
	const conversation = await f.conversation();
	const queued = await conversation.commit(async (tx) => {
		const { id } = await tx.createSubmission({ conversationId: conversation.id, type: "input", status: "queued" });
		(await tx.doc(InboxDoc, conversation.id)).items.push({ id, mode: "followUp", content: "stranded" });
		return id;
	}, BACKGROUND_CONTEXT);
	const reset = () =>
		f.host.request("reset", { sessionId: f.storageId, requestId: "behind-queue" }) as Promise<ResetResult>;
	const first = await reset();
	assert.equal(first.status, "queued");
	assert.deepEqual(await reset(), { ...first, deduped: true });
	assert.equal((await conversation.commit((tx) => tx.submission(queued), BACKGROUND_CONTEXT))?.status, "queued");
	assert.equal(f.modelRequestCount(), 0);
});

it("queues a busy reset until the next boundary and then places it", { timeout: 60000 }, async (t) => {
	const f = await scheduleFixture(t, { deferFirstAnswer: true });
	const conversation = await f.conversation();
	const run = await conversation.submit({ type: "input", content: "BLOCKING_TASK" }, BACKGROUND_CONTEXT);
	await f.waitForFirstRequest();
	const declared = {
		requestId: "before-reset",
		submissionId: run.id,
		requester: f.ownerId,
		replyTo: f.ownerId,
		origin: "model" as const,
		results: [],
		note: "await result",
		declaredAt: 1,
		updatedAt: 1,
	};
	await conversation.commit(async (tx) => {
		(await tx.doc(OpenWorkDoc, conversation.id)).items.push(declared);
	}, BACKGROUND_CONTEXT);
	const result = (await f.host.request("reset", {
		sessionId: f.storageId,
		handoff: "AFTER_HANDOFF",
		requestId: "reset-busy",
	})) as ResetResult;
	assert.equal(result.status, "queued", "a busy conversation queues the reset");
	const queued = await f.host.harness.commit(
		(tx) => tx.submissionByRequest(conversation.id, "reset-busy"),
		BACKGROUND_CONTEXT,
	);
	assert.ok(queued?.type === "write" && queued.status === "queued");
	assert.equal(
		(await f.host.harness.snapshot(OpenWorkDoc, conversation.id, BACKGROUND_CONTEXT))?.items[0].close,
		undefined,
	);
	f.releaseAnswer();
	await run.wait(BACKGROUND_CONTEXT);
	const placed = await waitForPlacedReset(f.host.harness, conversation.id, "reset-busy");
	assert.equal(placed.status, "done");
	assert.ok(placed.entry !== undefined);
	await reconcileResetClosures(f.host.harness, f.storageId, Date.now, BACKGROUND_CONTEXT);
	assert.equal(
		(await f.host.harness.snapshot(OpenWorkDoc, conversation.id, BACKGROUND_CONTEXT))?.items[0].close?.status,
		"reset",
	);
	const later = await conversation.submit(
		{ type: "input", requestId: "after-reset", content: "New work" },
		BACKGROUND_CONTEXT,
	);
	await later.wait(BACKGROUND_CONTEXT);
	await conversation.commit(async (tx) => {
		(await tx.doc(OpenWorkDoc, conversation.id)).items.push({
			...declared,
			requestId: "after-reset",
			submissionId: later.id,
		});
	}, BACKGROUND_CONTEXT);
	await f.host.request("reset", { sessionId: f.storageId, requestId: "reset-busy" });
	assert.equal(
		(await f.host.harness.snapshot(OpenWorkDoc, conversation.id, BACKGROUND_CONTEXT))?.items.at(-1)?.close,
		undefined,
	);
	const after = await conversation.context(BACKGROUND_CONTEXT);
	assert.match(messageText(after.messages), /AFTER_HANDOFF/u);
	assert.doesNotMatch(messageText(after.messages), /BLOCKING_TASK/u, "the old run leaves the active context");
});

it("keeps a pending timer across a reset", { timeout: 60000 }, async (t) => {
	const f = await scheduleFixture(t, { agentExtension: true });
	const conversation = await f.conversation();
	const scheduled = (await f.host.request("timer-schedule", {
		sessionId: f.storageId,
		message: "RESET_KEEPS_TIMER",
		deliverAt: Date.now() + 30000,
		mode: "followUp",
		origin: "operator",
		ownerId: f.ownerId,
		scheduleId: "reset-timer",
		requestId: "reset-timer-delivery",
	})) as { timerId: number };
	await (await conversation.submit({ type: "input", content: "RESET_TIMER_SOURCE" }, BACKGROUND_CONTEXT)).wait(
		BACKGROUND_CONTEXT,
	);
	const result = (await f.host.request("reset", {
		sessionId: f.storageId,
		handoff: "TIMER_RESET_HANDOFF",
		requestId: "reset-timer-source",
	})) as ResetResult;
	assert.equal(result.status, "placed");
	const page = (await f.host.request("timer-list", { sessionId: f.storageId })) as {
		timers: Array<{ timerId: number; status: string; live: boolean }>;
	};
	const row = page.timers.find((timer) => timer.timerId === scheduled.timerId);
	assert.equal(row?.status, "pending", "a reset does not cancel background timers");
	assert.equal(row?.live, true);
	const cancelled = (await f.host.request("timer-cancel", { sessionId: f.storageId, timerId: scheduled.timerId })) as {
		status: string;
	};
	assert.equal(cancelled.status, "cancelled");
});
