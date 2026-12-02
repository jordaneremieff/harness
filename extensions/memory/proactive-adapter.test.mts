import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
	type InputSource,
} from "@earendil-works/pi-coding-agent";
import { registerProactive } from "./proactive-ordinary.ts";
import { memoryNotice } from "./proactive.ts";
import { failSelectedReads, proactiveCorpus, recallText, writeRecall } from "./proactive-fixture.mts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type NoticeRecord = { kind: string; slug: string | null };
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "memory-admission-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const corpus = proactiveCorpus(root);
	const manager = SessionManager.inMemory(root);
	const hooks = new Map<string, Handler>();
	const records: NoticeRecord[] = [];
	const ctx = { signal: new AbortController().signal, sessionManager: manager } as unknown as ExtensionContext;
	registerProactive(
		{
			on: (name: string, handler: Handler) => hooks.set(name, handler),
			appendEntry: (_name: string, record: NoticeRecord) => records.push(record),
		} as unknown as ExtensionAPI,
		() => ({ dir: corpus, proactive: true }),
	);
	const runContext = hooks.get("context_with_system");
	assert.ok(runContext);
	assert.equal(hooks.has("context"), false);
	const current = () => structuredClone(manager.buildSessionProjection().messages);
	return {
		corpus,
		manager,
		records,
		current,
		event: (name: string, event = {}) => hooks.get(name)?.(event, ctx),
		input(text: string, source: InputSource = "interactive", streamingBehavior?: "steer" | "followUp") {
			hooks.get("input")?.({ text, source, streamingBehavior }, ctx);
		},
		start(prompt: string) {
			hooks.get("before_agent_start")?.({ messageType: "user", prompt }, ctx);
		},
		async context(messages = current()) {
			const result = (await runContext({ messages }, ctx)) as { messages: AgentMessage[] } | undefined;
			return result?.messages ?? messages;
		},
	};
}
function user(content: string, timestamp: number): Extract<AgentMessage, { role: "user" }> {
	return { role: "user", content, timestamp };
}
function notices(messages: AgentMessage[]) {
	return messages.filter(
		(message): message is Extract<AgentMessage, { role: "custom" }> =>
			message.role === "custom" && message.customType === "memory_notice",
	);
}

test("ordinary correlation waits for admission, preserves bytes, deduplicates and resets at compaction", async (t) => {
	const f = fixture(t);
	f.input(recallText, "interactive", "steer");
	assert.deepEqual(await f.context(), []);
	f.manager.appendMessage(user(recallText, 1));
	const [first, prior] = await f.context();
	assert.deepEqual(first, user(recallText, 1));
	assert.ok(prior);
	assert.equal(notices(await f.context())[0], prior);
	f.input(recallText, "interactive", "steer");
	const second = f.manager.appendMessage(user(recallText, 2));
	assert.deepEqual(notices(await f.context()), [prior]);
	assert.equal(f.records.length, 1);
	f.manager.appendCompaction("Earlier conversation", second, 100);
	f.event("session_compact");
	f.input(recallText, "interactive", "steer");
	const third = user(recallText, 3);
	f.manager.appendMessage(third);
	const restored = await f.context();
	assert.equal(restored[0]?.role, "compactionSummary");
	assert.deepEqual(restored.slice(1, 3), [user(recallText, 2), third]);
	assert.equal(notices(restored).length, 1);
	assert.equal(f.records.length, 2);
});

test("a persisted custom message bounds how far back a new input capture applies", async (t) => {
	const f = fixture(t);
	f.manager.appendCustomMessageEntry("fixture", "Intervening custom message", false);
	const entry = f.manager.getBranch().at(-1);
	assert.equal(entry?.type, "custom_message");
	f.input(recallText, "interactive", "steer");
	f.manager.appendMessage(user(recallText, Date.parse(entry.timestamp) - 1));
	const pristine = f.current();
	assert.equal(await f.context(pristine), pristine);
	assert.deepEqual(f.records, []);
});

test("handled, rejected, aborted, transformed and expanded input never lend provenance to later equal text", async (t) => {
	const text = "I prefer durable source checks";
	for (const path of ["handled", "rejected", "aborted", "transformed", "expanded"] as const) {
		const f = fixture(t);
		let timestamp = 0;
		const admit = () => {
			f.manager.appendMessage(user(text, ++timestamp));
			return f.context();
		};
		f.input(path === "expanded" ? "/fixture" : text);
		if (path === "transformed") f.start("Transformed input");
		if (path === "expanded") f.start(text);
		if (path === "aborted") {
			f.start(text);
			f.event("agent_end");
		}
		assert.equal(notices(await admit()).length, 0, path);
		// A command expansion reuses exactly the text of the discarded capture.
		f.input("/fixture");
		f.start(text);
		assert.equal(notices(await admit()).length, 0, path);
		assert.equal(f.records.length, 0, path);
		f.event("agent_end");
		f.input(text);
		f.start(text);
		assert.equal(notices(await admit()).length, 1, path);
		assert.equal(f.records.length, 1, path);
	}
});

test("distinct queued captures each retain a notice while duplicate provenance remains ambiguous", async (t) => {
	const f = fixture(t);
	const older = "I prefer the older text";
	const newer = "I prefer the newer text";
	for (const text of [older, newer]) f.input(text, "interactive", "steer");
	f.manager.appendMessage(user(older, 1));
	f.manager.appendMessage(user(newer, 2));
	const result = await f.context();
	assert.equal(result.length, 4);
	assert.deepEqual(result[2], user(newer, 2));
	const repeated = "I prefer an unambiguous source";
	for (const source of ["extension", "interactive"] as const) f.input(repeated, source, "steer");
	f.manager.appendMessage(user(repeated, 3));
	f.manager.appendMessage(user(repeated, 3));
	assert.deepEqual(notices(await f.context()), notices(result));
});

test("ordinary admission recalls from a long brief and withholds its storage cue", async (t) => {
	const f = fixture(t);
	const brief = `${recallText}. From now on I prefer long briefs.\n${"Unrelated filler words. ".repeat(120)}${recallText}.`;
	assert.ok(brief.length > 2000);
	f.input(brief);
	f.start(brief);
	f.manager.appendMessage(user(brief, 1));
	const result = await f.context();
	assert.equal(result.length, 2);
	const notice = notices(result)[0];
	assert.equal(notice?.role, "custom");
	assert.match(String(notice.content), /Source class: direct interactive input/);
	assert.match(
		String(notice.content),
		/Memory candidate, not a new instruction: portable-amber-cobalt-quartz-violet-cedar/,
	);
	assert.doesNotMatch(String(notice.content), /Memory check/);
	assert.deepEqual(
		f.records.map(({ kind, slug }) => ({ kind, slug })),
		[{ kind: "recall", slug: "portable-amber-cobalt-quartz-violet-cedar" }],
	);
});

test("a failed selected read preserves earlier ordinary notices and later requests recover", async (t) => {
	const f = fixture(t);
	const submit = async (timestamp: number) => {
		f.input(recallText);
		f.start(recallText);
		f.manager.appendMessage(user(recallText, timestamp));
		return f.context();
	};
	const first = await submit(1);
	assert.equal(first.length, 2);
	writeRecall(f.corpus, "Changed source before a failed full read.");
	const fault = failSelectedReads(t);
	const failed = await submit(2);
	assert.ok(fault.failures() > 0);
	assert.equal(failed[1], first[1]);
	assert.equal(failed.length, 3);
	fault.restore();
	const recovered = await submit(3);
	assert.equal(recovered[1], first[1]);
	assert.equal(recovered.length, 5);
});

test("successful own reads satisfy recall; failed reads do not", async (t) => {
	for (const isError of [false, true]) {
		const f = fixture(t);
		const notice = await memoryNotice(f.corpus, recallText, "direct input", false, new Set());
		assert.ok(notice);
		f.event("tool_result", { toolName: "memory_read", isError, details: { slug: notice.slug, digest: notice.digest } });
		f.input(recallText);
		f.start(recallText);
		f.manager.appendMessage(user(recallText, 1));
		assert.equal(notices(await f.context()).length, isError ? 1 : 0);
	}
});

test("retained IDs survive reorder, insertion and temporary omission of a delivered input", async (t) => {
	const f = fixture(t);
	f.input(recallText);
	f.start(recallText);
	f.manager.appendMessage(user(recallText, 1));
	const [old, firstNotice] = await f.context();
	assert.ok(firstNotice);
	writeRecall(f.corpus, "Changed source for the next input.");
	f.input(recallText);
	f.start(recallText);
	f.manager.appendMessage(user(recallText, 2));
	const [, latest] = f.current();
	const fake = user(recallText, 3);
	const other: AgentMessage = {
		role: "custom",
		customType: "fixture",
		display: false,
		content: recallText,
		timestamp: 2,
	};
	const reordered = await f.context([fake, latest, other, old]);
	assert.equal(reordered[0], fake);
	assert.equal(reordered[1], latest);
	assert.equal(reordered[3], other);
	assert.equal(reordered[4], old);
	assert.equal(reordered[5], firstNotice);
	const latestNotice = reordered[2];
	assert.deepEqual(notices(reordered), [latestNotice, firstNotice]);
	assert.deepEqual(await f.context([latest, fake]), [latest, latestNotice, fake]);
	assert.deepEqual(await f.context([old, latest]), [old, firstNotice, latest, latestNotice]);
	assert.equal(f.records.length, 2);
});

test("equal retained rows at the same timestamp map by order only when multiplicities agree", async (t) => {
	const f = fixture(t);
	const input = user(recallText, 1);
	f.input(recallText);
	f.start(recallText);
	f.manager.appendMessage(input);
	const firstNotice = notices(await f.context())[0];
	assert.ok(firstNotice);
	writeRecall(f.corpus, "A second recall at the same timestamp.");
	f.input(recallText);
	f.start(recallText);
	f.manager.appendMessage(structuredClone(input));
	const [first, second] = f.current();
	const both = await f.context([first, second]);
	assert.equal(both[0], first);
	assert.equal(both[1], firstNotice);
	assert.equal(both[2], second);
	const secondNotice = both[3];
	assert.ok(secondNotice);
	assert.notDeepEqual(secondNotice, firstNotice);
	for (const ambiguous of [[first], [first, second, structuredClone(first)]]) {
		assert.equal(await f.context(ambiguous), ambiguous);
	}
	assert.deepEqual(await f.context([first, second]), both);
	assert.equal(f.records.length, 2);
});

test("a queued capture in the same clock tick permits recall without a storage cue", async (t) => {
	const f = fixture(t);
	const input = `${recallText}. I prefer durable source checks`;
	f.manager.appendMessage(user("Earlier input", 1));
	f.input(input, "interactive", "steer");
	f.manager.appendMessage(user(input, 1));
	const delivered = notices(await f.context());
	assert.equal(delivered.length, 1);
	assert.match(String(delivered[0].content), /queued input; admission source is not resolved/);
	assert.doesNotMatch(String(delivered[0].content), /Memory check/);
});

test("a custom task rewrite without a source ID has no match if it runs before Memory", async (t) => {
	for (const rewriteFirst of [true, false]) {
		const f = fixture(t);
		const task = {
			role: "custom",
			customType: "fixture-task",
			display: false,
			content: recallText,
			details: { fixture: true },
			timestamp: Date.now(),
		} as const;
		const { customType, content, display, details } = task;
		f.event("before_agent_start", { messageType: "custom", message: task });
		f.manager.appendCustomMessageEntry(customType, content, display, details);
		const [retained] = f.current();
		assert.equal(retained?.role, "custom");
		const rewrite = { ...retained, content: `Preface\n\n${content}`, details: { ...details, projected: true } };
		if (rewriteFirst) {
			const transformed = [rewrite];
			assert.equal(await f.context(transformed), transformed);
			f.manager.appendCustomMessageEntry(customType, content, display, details);
			assert.deepEqual(notices(await f.context()), []);
			assert.deepEqual(f.records, []);
		} else {
			const delivered = await f.context([retained]);
			const transformed = delivered.map((row) => (row === retained ? rewrite : row));
			assert.deepEqual(transformed, [rewrite, notices(delivered)[0]]);
			const notice = notices(transformed)[0];
			assert.match(String(notice.content), /Source class: custom task/);
			assert.doesNotMatch(String(notice.content), /Memory check/);
			assert.equal(f.records.length, 1);
		}
	}
});

test("a retained content edit cannot substitute for the raw input", async (t) => {
	const f = fixture(t);
	const text = "I prefer changed context";
	f.input(text);
	f.start(text);
	const id = f.manager.appendMessage(user("Different raw content", 1));
	f.manager.appendContextEdit(id, { content: text });
	const edited = f.current();
	assert.deepEqual(edited, [user(text, 1)]);
	assert.equal(await f.context(edited), edited);
	assert.deepEqual(f.records, []);
});

test("system, tool call and tool result rows remain unchanged on a no-op", async (t) => {
	const f = fixture(t);
	const frames: Parameters<SessionManager["appendMessage"]>[0][] = [
		{
			role: "system",
			content: "Prompt",
			toolsAdded: [{ name: "fixture", description: "Fixture", parameters: { type: "object" } }],
			timestamp: 1,
		},
		{ role: "system", content: "Patch", timestamp: 2 },
		user(recallText, 3),
		{
			role: "assistant",
			api: "openai-completions",
			provider: "openai",
			model: "fixture",
			content: [{ type: "toolCall", id: "fixture-call", name: "fixture", arguments: {} }],
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 4,
		},
		{
			role: "toolResult",
			toolName: "fixture",
			toolCallId: "fixture-call",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: 5,
		},
	];
	for (const frame of frames) f.manager.appendMessage(frame);
	const pristine = f.current();
	assert.equal(await f.context(pristine), pristine);
	assert.deepEqual(f.records, []);
});
