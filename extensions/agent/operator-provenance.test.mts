import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveAgentControlDispatch } from "./durable-agents.ts";
import { createDurableRuntime } from "./durable-runtime.ts";
import { runtimeFixture } from "./durable-runtime-fixture.mts";
import { createTestRuntime, testModel } from "./test-runtime.mts";
import {
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
	type InputEvent,
} from "@earendil-works/pi-coding-agent";
import { AgentManager } from "./manager.ts";
import { InspectToolOutputSchema, structuredObservation } from "./observation-schema.ts";
import { inspectOperatorSnapshot, OPERATOR_ORIGINAL_MARK, registerOperatorProvenance } from "./operator-provenance.ts";

const view = "operator";
const channels = {
	ask: "harness:operator-ask",
	capture: "harness:handover-capture",
	pickup: "harness:handover-pickup",
};
type Source = { sessionId: string; snapshotId: string };

function required<T>(value: T | undefined): T {
	assert.ok(value !== undefined);
	return value;
}

function fixture(t: TestContext, sharedRoot?: string) {
	const root = sharedRoot ?? mkdtempSync(join(tmpdir(), "operator-source-"));
	if (sharedRoot === undefined) t.after(() => rmSync(root, { recursive: true, force: true }));
	const session = SessionManager.create(root, join(root, "transcripts"));
	const successor = SessionManager.inMemory(root);
	const sessionId = session.getSessionId();
	const bus = new EventEmitter();
	const notices: string[] = [];
	const carry: unknown[] = [];
	let selected = session;
	let input: ((event: InputEvent, ctx: ExtensionContext) => void) | undefined;
	const pi: Pick<ExtensionAPI, "on" | "events" | "appendEntry"> = {
		on(_type: string, handler: unknown) {
			input = handler as NonNullable<typeof input>;
			return () => {
				input = undefined;
			};
		},
		events: {
			on(channel, listener) {
				bus.on(channel, listener);
				return () => bus.off(channel, listener);
			},
			emit(channel, value) {
				bus.emit(channel, value);
			},
		},
		appendEntry(customType, data) {
			selected.appendCustomEntry(customType, data);
		},
	};
	const context = (sessionManager: SessionManager, mode: ExtensionContext["mode"] = "tui") =>
		({
			sessionManager,
			mode,
			ui: { notify: (message: string) => notices.push(message) },
		}) as unknown as ExtensionContext;
	const provenance = registerOperatorProvenance(
		pi,
		() => root,
		async (event) => {
			carry.push(event);
		},
	);
	const bind = (target: SessionManager, mode: ExtensionContext["mode"] = "tui") => {
		selected = target;
		provenance.bind(context(target, mode));
	};
	bind(session);
	return {
		root,
		session,
		sessionId,
		successor,
		carry,
		notices,
		bind,
		clear: provenance.clear,
		input(text: string, options: Partial<InputEvent> = {}, mode: ExtensionContext["mode"] = "tui", target = selected) {
			required(input)({ type: "input", source: "interactive", text, ...options }, context(target, mode));
		},
		emit(channel: string, value: Record<string, unknown>) {
			pi.events.emit(channel, { version: 1, sessionId: selected.getSessionId(), ...value });
		},
		capture(threadId?: string): Source | undefined {
			let source: Source | undefined;
			pi.events.emit(channels.capture, {
				version: 1,
				sessionId: selected.getSessionId(),
				threadId,
				accept: (receipt: Source) => {
					source = receipt;
				},
			});
			return source;
		},
		read(source: Source, args = {}) {
			return inspectOperatorSnapshot(root, { view, ...source, ...args });
		},
		appendUnmarked(text: string) {
			return selected.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		},
		files(kind: string) {
			return join(root, "operator-provenance", sessionId, kind);
		},
	};
}

test("operator snapshots use the originating selected branch and survive a large closed transcript", async (t) => {
	const h = fixture(t);
	const original = "  first synthetic input\t\n\u0000e\u0301 & 優🙂\r\n  ";
	h.input(original, { images: [{ type: "image", mimeType: "image/png", data: "synthetic-image-payload" }] });
	const branching = h.appendUnmarked(original);
	h.input("sibling branch");
	h.appendUnmarked("sibling branch");
	h.session.branch(branching);
	h.input(original, { source: "extension", streamingBehavior: "steer" });
	h.input(original, { source: "rpc", streamingBehavior: "followUp" });
	for (const mode of ["print", "json", "rpc"] as const) h.input(original, {}, mode);
	h.input(original, {}, "tui", h.successor);
	h.input("synthetic queued follow-up", { streamingBehavior: "followUp" });
	h.input("synthetic queued steer", { streamingBehavior: "steer" });
	h.emit(channels.ask, { sessionId: h.successor.getSessionId(), id: randomUUID(), part: 0, text: original });
	h.appendUnmarked("unmarked filler".repeat(45_000));
	const transcript = required(h.session.getSessionFile());
	assert.ok(statSync(transcript).size > 528 * 1024);
	assert.ok(!readFileSync(transcript, "utf8").includes("synthetic-image-payload"));
	const snapshot = required(h.capture());
	assert.equal(snapshot.sessionId, h.sessionId);
	const manager = new AgentManager({ root: h.root, agentDir: h.root, packageDir: h.root });
	t.after(() => manager.close());
	const input = { view, ...snapshot };
	const live = await manager.control("inspect", input, { id: h.sessionId, cwd: h.root });
	assert.deepEqual(structuredObservation(InspectToolOutputSchema, live), h.read(snapshot));
	assert.deepEqual(
		h.read(snapshot).entries.map(({ source, text }) => [source, text]),
		[
			["interactive", original],
			["interactive", "synthetic queued follow-up"],
			["interactive", "synthetic queued steer"],
		],
	);
	h.input("later branch entry");
	assert.equal(h.read(required(h.capture())).coverage.selected, 4);
	h.clear();
	rmSync(transcript);
	await manager.close();
	const reader = new AgentManager({ root: h.root, agentDir: h.root, packageDir: h.root });
	t.after(() => reader.close());
	assert.deepEqual(await reader.control("inspect", input, { id: h.successor.getSessionId(), cwd: h.root }), live);
});

test("native dispatch reads a closed ordinary snapshot without resolving its transcript or acquiring a writer", async (t) => {
	let runtime: Awaited<ReturnType<typeof createDurableRuntime>> | undefined;
	t.after(() => runtime?.close());
	const native = runtimeFixture(t);
	const h = fixture(t, native.root);
	h.input("synthetic remembered text");
	const snapshot = required(h.capture());
	h.clear();
	const expected = h.read(snapshot);
	const model = { provider: testModel.provider, modelId: testModel.id };
	runtime = await createDurableRuntime({ ...native.metadata, model }, { modelRuntime: await createTestRuntime() });
	const resolver = t.mock.method(AgentManager.prototype, "resolveTarget", async () => {
		throw new Error("operator read must not discover the predecessor");
	});
	const dispatch = resolveAgentControlDispatch();
	assert.deepEqual(await dispatch("inspect", { view, ...snapshot }), expected);
	await assert.rejects(dispatch("inspect", { view: "history", ...snapshot }), /snapshotId requires/u);
	assert.equal(resolver.mock.callCount(), 0);
});

test("Ask parts are exact and retry-safe; quoted bodies and invalid source events are not marked", (t) => {
	const h = fixture(t);
	const id = randomUUID().toUpperCase();
	const text = "\n  synthetic authored part\r\n\t🙂 \u200d  ";
	h.emit(channels.ask, { id, part: 0, text });
	h.emit(channels.ask, { id, part: 0, text });
	h.emit(channels.ask, { id, part: 0, text: "this changed body must not be retained" });
	h.emit(channels.ask, { id, part: 1, text });
	h.emit(channels.ask, { id, part: -1, text });
	h.emit(channels.ask, { id, text });
	h.emit(channels.ask, { version: 2, id, part: 2, text });
	h.appendUnmarked(text);
	h.session.appendCustomMessageEntry("application-message", text, true, { id, part: 2 });
	const page = h.read(required(h.capture()));
	assert.equal(page.coverage.selected, 2);
	assert.deepEqual(
		page.entries.map(({ ask, source, text }) => ({ ask, source, text })),
		[0, 1].map((part) => ({
			ask: { id: id.toLowerCase(), part },
			source: "markdown-ask",
			text,
		})),
	);
	assert.notEqual(page.entries[0]?.id, page.entries[1]?.id);
	assert.equal(readdirSync(h.files("originals")).length, 2);
	assert.equal(h.notices.length, 1);
	assert.ok(
		h.session
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === OPERATOR_ORIGINAL_MARK)
			.every((entry) => !JSON.stringify(entry).includes("synthetic authored part")),
	);
});

test("pages reconstruct a 128 KiB original exactly, without splitting Unicode or retargeting a cursor", (t) => {
	const h = fixture(t);
	const long = `${"\n\t🤖".repeat(Math.floor((128 * 1024) / 6))}é`;
	assert.equal(Buffer.byteLength(long), 128 * 1024);
	h.emit(channels.ask, { id: randomUUID(), part: 0, text: long });
	h.input("another input after the long original");
	const snapshot = required(h.capture());
	const first = h.read(snapshot);
	assert.ok(first.nextCursor);
	assert.equal(first.entries[0]?.offset, 0);
	assert.throws(() => h.read(required(h.capture()), { cursor: first.nextCursor }), /Invalid cursor/u);
	assert.throws(() => h.read(snapshot, { cursor: { ...first.nextCursor, offset: 3 } }), /Invalid text offset/u);
	assert.throws(() => h.read(snapshot, { cursor: { ...first.nextCursor, index: 129 } }), /Invalid cursor/u);
	assert.throws(() => h.read({ ...snapshot, snapshotId: "../../transcript.jsonl" }), /requires the exact/u);
	assert.throws(() => h.read({ ...snapshot, sessionId: h.successor.getSessionId() }), /unavailable/u);
	assert.throws(() => h.read({ ...snapshot, snapshotId: randomUUID() }), /unavailable/u);
	const joined = createHash("sha256");
	let page = first;
	let offset = 0;
	for (let pages = 0; pages < 64; pages++) {
		assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 24 * 1024);
		for (const part of page.entries) {
			assert.doesNotMatch(part.text, /[\uD800-\uDFFF]/u);
			if (part.source !== "markdown-ask") continue;
			assert.equal(part.offset, offset);
			joined.update(part.text);
			offset += part.text.length;
		}
		if (!page.nextCursor) break;
		page = h.read(snapshot, { cursor: page.nextCursor });
	}
	assert.equal(page.nextCursor, undefined);
	assert.equal(offset, long.length);
	assert.equal(joined.digest("hex"), createHash("sha256").update(long).digest("hex"));
	assert.equal(page.entries.at(-1)?.text, "another input after the long original");
});

test("snapshots retain the opening original, count exclusions, and report a damaged original without replacing it", (t) => {
	const h = fixture(t);
	const disguisedCredential = `Authorization: Bearer ${"z".repeat(20)}`;
	h.input("opening synthetic request");
	h.input(disguisedCredential);
	h.input("a".repeat(128 * 1024 + 1));
	h.input("\uD800");
	for (let i = 1; i <= 129; i++) h.input(`synthetic item ${i}`);
	const snapshot = required(h.capture());
	const page = h.read(snapshot, { limit: 2 });
	assert.equal(page.coverage.selected, 133);
	assert.equal(page.coverage.retained, 128);
	assert.deepEqual(page.coverage.omitted, { limit: 2, credentials: 1, oversize: 1, invalidText: 1, unavailable: 0 });
	assert.deepEqual(
		page.entries.map((entry) => entry.text),
		["opening synthetic request", "synthetic item 3"],
	);
	const first = required(page.entries[0]);
	for (const file of readdirSync(h.files("originals"))) {
		const path = join(h.files("originals"), file);
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.ok(!readFileSync(path, "utf8").includes(disguisedCredential));
	}
	writeFileSync(join(h.files("originals"), `${first.id}.json`), '{"text":"not the original"}');
	const damaged = h.read(snapshot, { limit: 2 });
	assert.deepEqual(damaged.unavailable, [first.id]);
	assert.deepEqual(
		damaged.entries.map((entry) => entry.text),
		["synthetic item 3"],
	);
});

test("only a trusted pickup in the successor with the exact source and thread reaches the custody handler", (t) => {
	const h = fixture(t);
	const threadId = `${randomUUID()}/${"a".repeat(32)}`;
	const snapshot = required(h.capture(threadId));
	const noThread = required(h.capture());
	const payload = { handoverId: "synthetic-handover", operatorSource: snapshot, threadId };
	h.emit(channels.pickup, payload);
	assert.deepEqual(h.carry, []);
	h.bind(h.successor);
	h.emit(channels.pickup, { ...payload, sessionId: h.sessionId });
	h.emit(channels.pickup, { ...payload, operatorSource: { ...snapshot, snapshotId: randomUUID() } });
	h.emit(channels.pickup, { ...payload, operatorSource: noThread });
	h.emit(channels.pickup, { ...payload, threadId: undefined });
	assert.deepEqual(h.carry, []);
	h.emit(channels.pickup, payload);
	assert.deepEqual(
		h.carry,
		[{ ...payload, operatorSource: snapshot }].map(({ operatorSource, ...rest }) => ({
			...rest,
			predecessorId: operatorSource.sessionId,
			successorId: h.successor.getSessionId(),
		})),
	);
	h.clear();
	assert.equal(h.capture(), undefined);
});
