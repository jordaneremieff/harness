/**
 * Prefix stability of native provider requests with the harness's context and discovery extensions.
 * The provider records the full message array after every request hook in an isolated Durable runtime.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-ai";
import {
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
} from "@earendil-works/pi-ai/utils/transcript";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { SubmissionId } from "@earendil-works/pi-durable";
import { AgentCatalog, hostMetadata } from "../extensions/agent/catalog.ts";
import { DurableHost } from "../extensions/agent/durable-host.ts";
import { answerMessage, completed, toolCallMessage } from "../extensions/agent/durable-host-fixture.mts";
import { createDurableRuntime } from "../extensions/agent/durable-runtime.ts";
import { assertPreferenceEdits } from "../extensions/agent/settings-fixture.mts";
import { createTestRuntime, testModel } from "../extensions/agent/test-runtime.mts";
import { processProviderBlockNotes } from "../extensions/agent/provider-block-notes.ts";
import { checkPromptWindow, windowClock } from "./prompt-window-fixture.mts";

const extensions = ["agent", "memory", "pillars", "policy", "registry", "slop", "stash"].map((name) =>
	realpathSync(fileURLToPath(new URL(`../extensions/${name}/index.ts`, import.meta.url))),
);
const NOTE = /^Host-held continuity facts for context head entry (\d+)\./u;
const memorySubject = "portable amber cobalt quartz violet cedar";
const memoryNote = "portable-amber-cobalt-quartz-violet-cedar.md";
const memoryAccount = `---\nstatus: active\nsuperseded_by: null\ntitle: ${memorySubject}\n---\n## Summary\nAmber and cobalt differed under reflected light.\n`;

function text(message: Message | undefined): string {
	if (message === undefined) return "";
	return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

function noteIndexes(messages: readonly Message[]): number[] {
	return messages.flatMap((message, index) => (message.role === "user" && NOTE.test(text(message)) ? [index] : []));
}

/**
 * Requires `later` to begin with exactly the messages of `earlier`. A failure names the first
 * differing index and a bounded excerpt of both values; a whole-array assertion would diff the
 * complete system prompt.
 */
function assertPrefix(earlier: readonly Message[], later: readonly Message[], label: string): void {
	assert.ok(
		later.length > earlier.length,
		`${label}: the later request has ${later.length} messages, the earlier one ${earlier.length}`,
	);
	const index = earlier.findIndex((message, position) => !isDeepStrictEqual(message, later[position]));
	if (index < 0) return;
	const before = JSON.stringify(earlier[index]),
		after = JSON.stringify(later[index]);
	let offset = 0;
	while (offset < before.length && before[offset] === after[offset]) offset++;
	const from = Math.max(0, offset - 80);
	assert.fail(
		`${label}: message ${index} (${earlier[index].role}) differs at serialized offset ${offset}: ${before.slice(from, offset + 240)} became ${after.slice(from, offset + 240)}`,
	);
}

async function nativeFixture(t: TestContext, mode: "on" | "only", withEditor = false) {
	const parent = realpathSync(tmpdir());
	// A short root keeps every host socket path below the platform pathname limit.
	const root = mkdtempSync(join(Buffer.byteLength(parent) <= 28 ? parent : realpathSync("/tmp"), "ncp-"));
	const agentDir = join(root, "agent"),
		cwd = join(root, "work");
	mkdirSync(agentDir);
	mkdirSync(cwd);
	const memoryDir = join(root, "memory");
	mkdirSync(memoryDir);
	writeFileSync(join(memoryDir, "README.md"), "# Fixture corpus\n");
	writeFileSync(join(memoryDir, memoryNote), memoryAccount);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			extensions: withEditor
				? [...extensions, realpathSync(new URL("../extensions/editor/index.ts", import.meta.url))]
				: extensions,
			defaultTools: ["+codemode", "+tool_search", ...(withEditor ? ["+editor"] : [])],
			codemode: { mode },
			cacheWarming: "off",
			retry: { enabled: false },
			// A manual compaction of a short conversation needs a cut point.
			compaction: { keepRecentTokens: 1 },
		}),
	);
	writeFileSync(join(agentDir, "harness.json"), JSON.stringify({ version: 1 }));
	const env = {
		PI_CODING_AGENT_DIR: agentDir,
		PI_HARNESS_FILE: join(agentDir, "harness.json"),
		PI_MEMORY_DIR: memoryDir,
		PI_PILLARS_CORPUS: realpathSync(new URL("../pillars", import.meta.url)),
		PI_PILLARS_DIR: join(root, "pillars"),
		PI_POLICY_DIR: join(root, "policy"),
		PI_POLICY_MODE: "annotate",
		PI_SLOP_DIR: join(root, "slop"),
		PI_STASH_DIR: join(root, "stash"),
		PI_STASH_CHECKPOINT_DIR: join(root, "stash-checkpoints"),
	};
	const previous = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
	Object.assign(process.env, env);

	const requests: Message[][] = [];
	const responses: AssistantMessage[] = [];
	const models = await createTestRuntime();
	const stream = (_model: unknown, transcript: TranscriptContext) => {
		requests.push(structuredClone(transcript.messages));
		return completed(responses.shift() ?? answerMessage(`answer ${requests.length}`));
	};
	models.registerNativeProvider({
		id: testModel.provider,
		name: "Prefix stability fixture",
		getModels: () => [testModel],
		auth: { apiKey: { name: "Test", check: async () => ({ type: "api_key" }), resolve: async () => ({ auth: {} }) } },
		stream,
		streamSimple: stream,
	});

	const open = DurableHost.open.bind(DurableHost);
	let native: DurableHost | undefined;
	t.mock.method(DurableHost, "open", async (...args: Parameters<typeof open>) => {
		native = await open(...args);
		return native;
	});
	let runtime: Awaited<ReturnType<typeof createDurableRuntime>>;
	t.after(async () => {
		try {
			await runtime?.close();
		} finally {
			for (const [name, value] of previous) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			rmSync(root, { recursive: true, force: true });
		}
	});
	const record = new AgentCatalog(root).create({
		cwd,
		agentDir,
		packageDir: getPackageDir(),
		model: { provider: testModel.provider, modelId: testModel.id },
		thinkingLevel: "off",
		trust: true,
	});
	runtime = await createDurableRuntime(hostMetadata(record), { modelRuntime: models });
	assert.ok(native);
	const context = withAbortSignal(t.signal, BACKGROUND_CONTEXT);
	let sequence = 0;

	return {
		get runtime() {
			return runtime;
		},
		harnessFile: env.PI_HARNESS_FILE,
		memoryDir,
		slopDir: env.PI_SLOP_DIR,
		async reopen() {
			await runtime.close();
			runtime = await createDurableRuntime(hostMetadata(record), { modelRuntime: models });
		},
		async ask(input: string, ...steps: AssistantMessage[]): Promise<Message[][]> {
			responses.push(...steps);
			const from = requests.length;
			assert.ok(native);
			if (withEditor) {
				// Direct submissions do not introduce host-specific route notes across a cold reopen.
				const conversation = await native.harness.root(context);
				const submission = await conversation.submit({ type: "input", content: input }, context);
				assert.equal((await submission.wait(context)).status, "done");
			} else {
				const id = `input-${++sequence}`;
				const receipt = (await runtime.request("submit", { message: input, requestId: id }, id, t.signal)) as {
					submissionId: number;
				};
				assert.equal((await native.wait(receipt.submissionId as SubmissionId, context)).status, "done");
			}
			const generated = requests.slice(from);
			assert.equal(generated.length, steps.length + 1, `unexpected provider request count for "${input}"`);
			return generated;
		},
	};
}

it("keeps native prompt sections within their context window", { timeout: 60000 }, async (t) => {
	const start = windowClock(t);
	const f = await nativeFixture(t, "on", true);
	const notes = processProviderBlockNotes();
	t.after(() => notes.clear());
	let callId = 0;
	await checkPromptWindow(
		t,
		{
			native: true,
			slopDir: f.slopDir,
			async ask(input, call) {
				if (!call) return (await f.ask(input))[0];
				const step = toolCallMessage(call[0]);
				step.content = [{ type: "toolCall", id: `window-${++callId}`, name: call[0], arguments: call[1] }];
				return (await f.ask(input, step))[1];
			},
			refuse: (block) => assert.ok(notes.observeBlock(block)),
			reopen: f.reopen,
			async compact() {
				const compacted = (await f.runtime.request("compact", { wait: true }, "compact", t.signal)) as {
					status: string;
				};
				assert.equal(compacted.status, "completed");
			},
		},
		start,
	);
});

for (const mode of ["on", "only"] as const) {
	it(`keeps the native provider prefix across idle inputs, tool discovery, and compaction in ${mode} mode`, {
		timeout: 60000,
	}, async (t) => {
		const fixture = await nativeFixture(t, mode);
		const [first] = await fixture.ask("first input");
		const [search, found, used] = await fixture.ask(
			"discover and call the registry",
			toolCallMessage("tool_search", { query: "registry", limit: 1 }),
			toolCallMessage("registry", { kind: "tool", name: "agent_compact" }),
		);
		const statement = `From now on, I prefer ${memorySubject} for diagrams.`;
		const [idle] = await fixture.ask(statement);
		assert.ok(idle.some((message) => message.role === "user" && text(message).includes(statement)));
		assert.doesNotMatch(getCurrentSystemPrompt(idle), /<memory_index>|portable-amber-cobalt-quartz-violet-cedar/);
		assert.ok(idle.every((message) => !text(message).includes("Memory notice.")));
		assert.deepEqual(readdirSync(fixture.memoryDir, { recursive: true }).sort(), ["README.md", memoryNote]);
		assert.equal(readFileSync(join(fixture.memoryDir, memoryNote), "utf8"), memoryAccount);
		assertPrefix(first, search, "input after idle");
		assertPrefix(search, found, "request after discovery");
		assertPrefix(found, used, "request after use of the discovered tool");
		assertPrefix(used, idle, "input after discovery and idle");
		assert.deepEqual(noteIndexes(idle), [], "a conversation without a context head carries no continuity note");

		const status = (await fixture.runtime.request("status", {}, "status", t.signal)) as {
			inventory: { contributions: { name: string; source: string }[] };
		};
		const sources = new Set(status.inventory.contributions.map((item) => item.source));
		for (const path of extensions) assert.ok(sources.has(path), `${path} contributes to Durable`);
		const initial = getCurrentTools(first);
		for (const name of ["agent_compact", "codemode", "tool_search"])
			assert.ok(
				initial.some((tool) => tool.name === name),
				`${name} is offered`,
			);
		for (const name of ["agent_send", "read", "memory_search", "memory_recall", "memory_add", "pillars", "stash_write"])
			assert.equal(
				initial.some((tool) => tool.name === name),
				mode === "on",
				`${name} follows the script mode`,
			);
		assert.ok(!initial.some((tool) => tool.name === "registry"));
		assert.deepEqual(getCurrentTools(search), initial);
		const discovered = getCurrentTools(found);
		assert.deepEqual(discovered.slice(0, -1), initial);
		assert.equal(discovered.at(-1)?.name, "registry");
		assert.deepEqual(getCurrentTools(idle), discovered);
		const result = used.find((message) => message.role === "toolResult" && message.toolName === "registry");
		assert.ok(result?.role === "toolResult" && !result.isError, "the discovered registry tool ran successfully");
		assert.equal(
			getCurrentSystemMessage(found)?.sections?.codemode,
			getCurrentSystemMessage(search)?.sections?.codemode,
			"discovery does not change the effective script listing",
		);

		await assertPreferenceEdits(fixture.harnessFile, idle, fixture.ask, assertPrefix);

		const compacted = (await fixture.runtime.request("compact", { wait: true }, "compact", t.signal)) as {
			status: string;
		};
		assert.equal(compacted.status, "completed");
		const [base] = await fixture.ask("first input after compaction");
		const [after] = await fixture.ask("second input after compaction");
		assert.deepEqual(getCurrentTools(base), discovered, "the new baseline preserves the discovered loadout");
		const notes = noteIndexes(base);
		assert.equal(notes.length, 1, "the first request after the compaction carries one continuity note");
		assertPrefix(base, after, "second request after the compaction");
		assert.deepEqual(noteIndexes(after), notes, "the continuity note keeps its position");
	});
}
