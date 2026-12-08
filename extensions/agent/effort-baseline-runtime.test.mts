import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { type AssistantMessage, type Context, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	branchAwareness,
	EFFORT_AWARENESS_UNAVAILABLE,
	EFFORT_BASELINE_ENTRY,
	EFFORT_UPDATE_MESSAGE,
} from "./effort-baseline.ts";
import { seenInSection } from "./effort-update.ts";
import type { PrimaryIntentClaim } from "./effort-presence.ts";
import register from "./index.ts";
import { AgentManager } from "./manager.ts";
import { PRIMARY_ENDPOINT_VERSION, primaryEndpointPath } from "./primary-channel.ts";
import { ProviderBlockNotes } from "./provider-block-notes.ts";
import { machineConfig } from "./settings-fixture.mts";
import { createTestRuntime, testModel } from "./test-runtime.mts";

// Pi offline mode keeps loaded extensions from automatic network reads during these tests.
process.env.PI_OFFLINE = "1";

function completed() {
	const message: AssistantMessage = {
		role: "assistant",
		api: testModel.api,
		provider: testModel.provider,
		model: testModel.id,
		content: [{ type: "text", text: "Fixture answer" }],
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const events = createAssistantMessageEventStream();
	events.push({ type: "start", partial: message });
	events.push({ type: "done", reason: "stop", message });
	events.end(message);
	return events;
}

/** One isolated agent directory, sessions root and working directory, with environment restored after. */
function isolated(t: TestContext) {
	const parent = realpathSync(tmpdir());
	// Short private parents keep the canonical root within the primary socket path bound.
	const root = realpathSync(mkdtempSync(join(Buffer.byteLength(parent) <= 28 ? parent : realpathSync("/tmp"), "b-")));
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	const sessionsRoot = join(root, "sessions");
	for (const path of [cwd, agentDir, sessionsRoot]) mkdirSync(path);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false } }),
	);
	const harnessFile = join(agentDir, "harness.json");
	writeFileSync(harnessFile, JSON.stringify(machineConfig({ presets: {} })));
	const keys = ["PI_AGENT_DIR", "PI_CODING_AGENT_DIR", "PI_AGENT_SESSIONS_DIR", "PI_HARNESS_FILE"];
	const saved = new Map(keys.map((key) => [key, process.env[key]]));
	process.env.PI_AGENT_DIR = agentDir;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_AGENT_SESSIONS_DIR = sessionsRoot;
	process.env.PI_HARNESS_FILE = harnessFile;
	const owners = (globalThis as unknown as Record<symbol, { managers: Map<string, { close(): Promise<void> }> }>)[
		Symbol.for("pi.extension.agent.owners")
	];
	t.after(async () => {
		await owners?.managers.get(sessionsRoot)?.close();
		owners?.managers.delete(sessionsRoot);
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	return { cwd, agentDir, sessionsRoot };
}

async function openSession(
	t: TestContext,
	paths: ReturnType<typeof isolated>,
	sessionManager: SessionManager,
	requests: Context[],
): Promise<AgentSession> {
	const { cwd, agentDir } = paths;
	const runtime = await createTestRuntime();
	const stream = (_model: unknown, context: Context) => {
		requests.push(structuredClone(context));
		return completed();
	};
	runtime.registerNativeProvider({
		id: testModel.provider,
		name: "Awareness fixture",
		getModels: () => [testModel],
		auth: { apiKey: { name: "Test", check: async () => ({ type: "api_key" }), resolve: async () => ({ auth: {} }) } },
		stream,
		streamSimple: stream,
	});
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [register],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		settingsManager,
		sessionManager,
		model: testModel,
		resourceLoader: loader,
		tools: [],
	});
	await session.bindExtensions({});
	t.after(async () => {
		await session.abort();
		session.dispose();
	});
	return session;
}

/** A live peer session in the same working directory, as its endpoint record publishes it. */
function publishPeer(
	sessionsRoot: string,
	cwd: string,
	id: string,
	name: string,
	extra: { intentClaim?: PrimaryIntentClaim; hostname?: string } = {},
): void {
	writeFileSync(
		primaryEndpointPath(sessionsRoot, id),
		JSON.stringify({
			id,
			version: PRIMARY_ENDPOINT_VERSION,
			serverId: randomUUID(),
			cwd,
			hostname: hostname(),
			pid: process.pid,
			socketPath: join(sessionsRoot, "missing.sock"),
			startedAt: new Date().toISOString(),
			name,
			...extra,
		}),
	);
}

type Messages = Context["messages"];
const sectionPatches = (messages: Messages) =>
	messages.filter(
		(message) =>
			message.role === "system" &&
			(message as { sections?: Record<string, unknown> }).sections?.["agent-efforts"] !== undefined,
	).length;
const sectionText = (messages: Messages) => {
	for (const message of messages) {
		if (message.role !== "system") continue;
		const sections = (message as { sections?: Record<string, string> }).sections;
		if (sections?.["agent-efforts"] !== undefined) return sections["agent-efforts"];
	}
	return undefined;
};
const updateTexts = (messages: Messages) =>
	messages.flatMap((message) =>
		message.role === "user" && Array.isArray(message.content)
			? message.content.flatMap((part) =>
					part.type === "text" && part.text.startsWith("<agent-efforts-update>") ? [part.text] : [],
				)
			: [],
	);

it("keeps a failed first read's section and sends the recovered rows as an update", { timeout: 30000 }, async (t) => {
	const paths = isolated(t);
	const requests: Context[] = [];
	const sessionManager = SessionManager.create(paths.cwd, paths.sessionsRoot);
	const peer = randomUUID();
	const awareness = t.mock.method(AgentManager.prototype, "awareness");
	awareness.mock.mockImplementationOnce(async () => {
		throw new Error("awareness unavailable");
	});
	const session = await openSession(t, paths, sessionManager, requests);
	const prompt = async (text: string) => {
		await session.prompt(text);
		await session.waitForIdle();
	};
	await prompt("First task");
	const baselines = () =>
		sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === EFFORT_BASELINE_ENTRY);
	assert.equal(baselines().length, 1, "the failed text is the window's baseline");
	assert.deepEqual((baselines()[0] as { data?: unknown }).data, {
		version: 1,
		text: EFFORT_AWARENESS_UNAVAILABLE,
		seen: {},
	});
	const first = sectionText(requests[0].messages);
	assert.match(first ?? "", /awareness is unavailable/u);

	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Peer started while unaware");
	await prompt("Second task");
	assert.equal(sectionText(requests[1].messages), first, "the working read keeps the failed text");
	assert.equal(sectionPatches(requests[1].messages), 1, "the section is not patched");
	const [update] = updateTexts(requests[1].messages);
	assert.match(update ?? "", new RegExp(`Related effort: \\{"id":"${peer}"`, "u"));
	assert.equal(baselines().length, 1, "no replacement baseline is appended");
});

it("keeps the agent-efforts section between runs and sends a changed peer as one hidden update", {
	timeout: 30000,
}, async (t) => {
	const paths = isolated(t);
	const requests: Context[] = [];
	const sessionManager = SessionManager.create(paths.cwd, paths.sessionsRoot);
	const session = await openSession(t, paths, sessionManager, requests);
	const prompt = async (text: string) => {
		await session.prompt(text);
		await session.waitForIdle();
	};
	await prompt("First task");
	const baselines = () =>
		sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === EFFORT_BASELINE_ENTRY);
	assert.equal(baselines().length, 1);
	assert.equal(sectionPatches(requests[0].messages), 1);
	await prompt("Second task");
	assert.equal(sectionPatches(requests[1].messages), 1, "an unchanged run adds no section patch");
	assert.deepEqual(updateTexts(requests[1].messages), []);

	const peer = randomUUID();
	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Peer ledger work");
	await prompt("Third task");
	assert.equal(sectionPatches(requests[2].messages), 1, "a peer that starts never patches the section");
	const [update] = updateTexts(requests[2].messages);
	assert.match(update ?? "", new RegExp(`Related effort: \\{"id":"${peer}"`, "u"));
	const hidden = sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom_message" && entry.customType === EFFORT_UPDATE_MESSAGE);
	assert.equal(hidden.length, 1);
	assert.equal((hidden[0] as { display?: boolean }).display, false, "the update is not shown in the transcript");
	assert.equal(baselines().length, 1);
	await prompt("Fourth task");
	assert.equal(updateTexts(requests[3].messages).length, 1, "the update stays in place and is not repeated");
	assert.ok(
		JSON.stringify(requests[3].messages).startsWith(JSON.stringify(requests[2].messages).slice(0, -1)),
		"each request extends the previous one",
	);

	unlinkSync(primaryEndpointPath(paths.sessionsRoot, peer));
	await prompt("Fifth task");
	const updates = updateTexts(requests[4].messages);
	assert.equal(updates.length, 2);
	assert.match(updates[1], new RegExp(`Related effort removed: \\{"id":"${peer}"\\}`, "u"));
	assert.equal(sectionPatches(requests[4].messages), 1);
});

it("withdraws a peer after a partial read and preserves normal removals after a complete read", {
	timeout: 30000,
}, async (t) => {
	const paths = isolated(t);
	const requests: Context[] = [];
	const session = await openSession(t, paths, SessionManager.create(paths.cwd, paths.sessionsRoot), requests);
	const prompt = async (text: string) => {
		await session.prompt(text);
		await session.waitForIdle();
		return requests.at(-1)?.messages ?? [];
	};
	const peer = randomUUID();
	const malformed = primaryEndpointPath(paths.sessionsRoot, randomUUID());
	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Current peer");
	const first = sectionText(await prompt("First task"));
	assert.ok(first?.includes(peer));
	unlinkSync(primaryEndpointPath(paths.sessionsRoot, peer));
	writeFileSync(malformed, "{");
	const partial = await prompt("Partial refresh");
	assert.equal(sectionText(partial), first);
	const [withdrawal] = updateTexts(partial);
	assert.ok(withdrawal?.includes(`Related effort not shown: {"id":"${peer}","reason":"partial read"}`));
	assert.deepEqual(updateTexts(await prompt("Same partial refresh")), [withdrawal]);
	unlinkSync(malformed);
	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Current peer");
	const returned = updateTexts(await prompt("Peer returned"));
	assert.equal(returned.length, 2);
	assert.ok(returned[1].includes(`Related effort: {"id":"${peer}"`));
	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Current peer", { hostname: "unconfirmed-host" });
	const unconfirmed = updateTexts(await prompt("Peer liveness unconfirmed"));
	assert.equal(unconfirmed.length, 3);
	assert.ok(unconfirmed[2].includes(`Related effort not shown: {"id":"${peer}","reason":"liveness unconfirmed"}`));
	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Current peer");
	assert.equal(updateTexts(await prompt("Peer liveness confirmed")).length, 4);
	unlinkSync(primaryEndpointPath(paths.sessionsRoot, peer));
	const complete = updateTexts(await prompt("Complete refresh"));
	assert.equal(complete.length, 5);
	assert.ok(complete[4].includes(`Related effort removed: {"id":"${peer}"}`));
});

it("stores only projected rows and leaves hidden claim edits out of updates", { timeout: 30000 }, async (t) => {
	const paths = isolated(t);
	const requests: Context[] = [];
	const manager = SessionManager.create(paths.cwd, paths.sessionsRoot);
	const session = await openSession(t, paths, manager, requests);
	const peers = Array.from({ length: 20 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
	const largeClaim: PrimaryIntentClaim = {
		purpose: "p".repeat(1000),
		integration: "i".repeat(1800),
		authority: "a".repeat(1800),
		scope: { paths: Array.from({ length: 12 }, (_, index) => `${index}/${"x".repeat(112)}`), branches: [] },
		updatedAt: new Date().toISOString(),
	};
	for (const peer of peers)
		publishPeer(paths.sessionsRoot, paths.cwd, peer, "Current peer", { intentClaim: largeClaim });
	const prompt = async (text: string) => {
		await session.prompt(text);
		await session.waitForIdle();
		return requests.at(-1)?.messages ?? [];
	};
	const first = sectionText(await prompt("First task"));
	assert.ok(first);
	const shortened = first.split("\n").find((line) => line.includes('"intentOmitted":true'));
	assert.ok(shortened);
	const shown = seenInSection(first);
	assert.ok(Object.keys(shown).length < peers.length, "some peers are absent from the section");
	assert.deepEqual(branchAwareness(manager)?.seen, shown);
	assert.deepEqual(updateTexts(await prompt("Unchanged refresh")), []);
	for (const peer of peers.slice(1))
		publishPeer(paths.sessionsRoot, paths.cwd, peer, "Current peer", {
			intentClaim: { ...largeClaim, purpose: "q".repeat(1000) },
		});
	assert.deepEqual(updateTexts(await prompt("Hidden claims changed")), []);
	const { id } = JSON.parse(shortened.slice("Related effort: ".length));
	publishPeer(paths.sessionsRoot, paths.cwd, id, "Short peer");
	const [replacement] = updateTexts(await prompt("Small row becomes visible"));
	assert.ok(replacement?.includes(`Related effort: {"id":"${id}"`));
	assert.match(replacement, /Short peer/u);
});

it("keeps model directions without automatic peer reads in unregistered sessions", { timeout: 30000 }, async (t) => {
	const paths = isolated(t);
	const requests: Context[] = [];
	const manager = SessionManager.create(paths.cwd, paths.sessionsRoot);
	manager.appendCustomEntry("agent.unregistered");
	const awareness = t.mock.method(AgentManager.prototype, "awareness");
	t.mock.method(ProviderBlockNotes.prototype, "current", () => [
		{ provider: "limited", modelId: "example", timestamp: Date.now(), conversationId: "peer", evidence: "quota" },
	]);
	const session = await openSession(t, paths, manager, requests);
	for (const task of ["First task", "Second task"]) {
		await session.prompt(task);
		await session.waitForIdle();
	}
	assert.equal(awareness.mock.callCount(), 0);
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.equal(sectionPatches(request.messages), 0);
		assert.deepEqual(updateTexts(request.messages), []);
		const sections = Object.assign(
			{},
			...request.messages.flatMap((message) =>
				message.role === "system" ? [(message as { sections?: Record<string, unknown> }).sections] : [],
			),
		);
		assert.ok(sections["agent-preferences"]);
		assert.match(String(sections["agent-provider-blocks"]), /limited\/example/);
	}
	assert.ok(
		!manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === EFFORT_BASELINE_ENTRY),
	);
});

it("restores the branch's section on resume so the prompt keeps its bytes", { timeout: 30000 }, async (t) => {
	const paths = isolated(t);
	const requests: Context[] = [];
	const first = SessionManager.create(paths.cwd, paths.sessionsRoot);
	const session = await openSession(t, paths, first, requests);
	await session.prompt("First task");
	await session.waitForIdle();
	const file = first.getSessionFile();
	assert.ok(file);
	await session.abort();
	session.dispose();
	publishPeer(paths.sessionsRoot, paths.cwd, randomUUID(), "Started while away");
	const resumed = await openSession(t, paths, SessionManager.open(file, paths.sessionsRoot), requests);
	await resumed.prompt("Resumed task");
	await resumed.waitForIdle();
	const last = requests.at(-1)?.messages ?? [];
	assert.equal(sectionPatches(last), 1, "the resumed run keeps the stored section");
	assert.equal(updateTexts(last).length, 1, "the peer that started meanwhile arrives as an update");
});

it("keeps retained peer replacements across a failed refresh after compaction", { timeout: 30000 }, async (t) => {
	const paths = isolated(t);
	const requests: Context[] = [];
	const manager = SessionManager.create(paths.cwd, paths.sessionsRoot);
	const session = await openSession(t, paths, manager, requests);
	const prompt = async (active: AgentSession, text: string) => {
		await active.prompt(text);
		await active.waitForIdle();
		return requests.at(-1)?.messages ?? [];
	};
	const peer = randomUUID();
	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Original peer");
	const first = sectionText(await prompt(session, "First task"));
	assert.match(first ?? "", /Original peer/u);
	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Revised peer");
	const [revision] = updateTexts(await prompt(session, "Second task"));
	assert.match(revision ?? "", /Revised peer/u);
	const kept = manager
		.getEntries()
		.find((entry) => entry.type === "custom_message" && entry.customType === EFFORT_UPDATE_MESSAGE);
	assert.ok(kept);
	const file = manager.getSessionFile();
	assert.ok(file);
	await session.abort();
	session.dispose();
	manager.appendCompaction("Fixture summary", kept.id, 100);
	const awareness = t.mock.method(AgentManager.prototype, "awareness");
	awareness.mock.mockImplementationOnce(async () => {
		throw new Error("awareness unavailable");
	});
	const resumed = await openSession(t, paths, SessionManager.open(file, paths.sessionsRoot), requests);
	const failed = await prompt(resumed, "Failed refresh");
	assert.equal(sectionText(failed), first);
	assert.deepEqual(updateTexts(failed), [revision]);
	const unchanged = await prompt(resumed, "Same peer");
	assert.deepEqual(updateTexts(unchanged), [revision]);
	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Original peer");
	const reverted = updateTexts(await prompt(resumed, "Peer returns to its original name"));
	assert.equal(reverted.length, 2);
	assert.match(reverted[1], /Original peer/u);
});

it("derives what the model saw from the branch after tree navigation", { timeout: 30000 }, async (t) => {
	const paths = isolated(t);
	const requests: Context[] = [];
	const sessionManager = SessionManager.create(paths.cwd, paths.sessionsRoot);
	const session = await openSession(t, paths, sessionManager, requests);
	await session.prompt("First task");
	await session.waitForIdle();
	const before = sessionManager.getLeafId();
	assert.ok(before);
	const peer = randomUUID();
	publishPeer(paths.sessionsRoot, paths.cwd, peer, "Peer ledger work");
	await session.prompt("Second task");
	await session.waitForIdle();
	assert.equal(updateTexts(requests[1].messages).length, 1);
	await session.navigateTree(before);
	await session.prompt("Other branch");
	await session.waitForIdle();
	const last = requests.at(-1)?.messages ?? [];
	const updates = updateTexts(last);
	assert.equal(updates.length, 1, "the branch that never saw the peer gets it as its own update");
	assert.match(updates[0], new RegExp(`Related effort: \\{"id":"${peer}"`, "u"));
	assert.equal(sectionPatches(last), 1);
});
