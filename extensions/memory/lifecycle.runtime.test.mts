import { isolateMachineSettings } from "./settings-fixture.mts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type JsonObject,
	type ToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { compile } from "@earendil-works/pi-schema";
import { memorySearchOutputSchema } from "./search-output.ts";
import { capturedSource, digestOf } from "./source-fixture.mts";

const searchOutput = compile(memorySearchOutputSchema);

isolateMachineSettings();

function text(result: ToolResultMessage): string {
	return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}
function details(result: ToolResultMessage): JsonObject {
	assert.equal(result.isError, false, text(result));
	assert.ok(result.details && typeof result.details === "object" && !Array.isArray(result.details));
	return result.details as JsonObject;
}
function digest(value: unknown): string {
	assert.equal(typeof value, "string");
	assert.match(value as string, /^[a-f0-9]{64}$/);
	return value as string;
}

function scriptValue(result: ToolResultMessage): JsonObject {
	assert.equal(result.isError, false, text(result));
	const output = result.content.filter((part) => part.type === "text");
	assert.equal(output.length, 2);
	return JSON.parse(output[1].text) as JsonObject;
}

type Invoke = (name: string, args: JsonObject) => Promise<ToolResultMessage>;

async function readPages(invoke: Invoke, slug: string, digest: string, revision?: string): Promise<string> {
	let offset = 0;
	let collected = "";
	for (let pageNumber = 1; pageNumber <= 8; pageNumber++) {
		const result = await invoke("memory_read", { slug, digest, offset, ...(revision ? { revision } : {}) });
		const page = details(result);
		assert.equal(JSON.parse(text(result)).content, page.content);
		assert.equal(page.offset, offset);
		assert.equal(page.digest, digest);
		assert.deepEqual(page.lifecycle, { status: "active", supersededBy: null });
		assert.ok(Buffer.byteLength(JSON.stringify(page)) + 1 <= 48 * 1024);
		assert.equal(typeof page.content, "string");
		assert.equal(page.source, revision ? "history" : "note");
		if (revision) assert.equal(page.revision, revision);
		collected += page.content;
		if (pageNumber === 1) assert.equal(page.contentCodePoints, 12000);
		if (!page.hasMore) {
			assert.ok(pageNumber > 1);
			return collected;
		}
		assert.equal(typeof page.nextOffset, "number");
		assert.ok((page.nextOffset as number) > offset);
		offset = page.nextOffset as number;
	}
	throw new Error("Source continuation exceeded fixture bound");
}

async function listCaptures(invoke: Invoke, slug: string): Promise<string[]> {
	const captures: string[] = [];
	let cursor: string | undefined;
	for (let guard = 0; guard < 4; guard++) {
		const page = details(await invoke("memory_history", { slug, limit: 1, ...(cursor ? { cursor } : {}) }));
		captures.push(...(page.revisions as JsonObject[]).map((item) => item.revision as string));
		if (!page.nextCursor) return captures;
		cursor = page.nextCursor as string;
	}
	throw new Error("History continuation exceeded fixture bound");
}

test("loaded tools search and read exact current and captured accounts", {
	timeout: 40000,
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "memory-lifecycle-runtime-"));
	const corpus = join(root, "corpus");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const previousRoot = process.env.PI_MEMORY_DIR;
	process.env.PI_MEMORY_DIR = corpus;
	const errors: string[] = [];
	let pending: ToolCall | undefined;
	let sequence = 0;
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		const settingsManager = SettingsManager.inMemory({
			defaultProvider: "memory-lifecycle-fixture",
			defaultModel: "controlled",
			compaction: { enabled: false },
			retry: { enabled: false },
		});
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(agentDir, "models-cache.json"),
			refreshOnCreate: false,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			noSkills: true,
			noPromptTemplates: true,
			noContextFiles: true,
			additionalExtensionPaths: [fileURLToPath(new URL("./index.ts", import.meta.url))],
			extensionFactories: [
				createCodemodeExtension({ models: false }),
				(pi) => {
					pi.on("tool_result", (event) => {
						if (event.toolName !== "memory_search") return;
						if (event.isError) {
							assert.equal(event.structuredContent, undefined);
							return;
						}
						assert.deepEqual(searchOutput.errors(event.structuredContent), []);
						assert.deepEqual(event.structuredContent, event.details);
						const text = JSON.parse(event.content[0].type === "text" ? event.content[0].text : "");
						assert.equal(text.nextCursor, (event.structuredContent as JsonObject).nextCursor);
					});
					pi.registerProvider("memory-lifecycle-fixture", {
						baseUrl: "https://memory.invalid",
						api: "memory-lifecycle-fixture",
						apiKey: "synthetic-fixture-not-a-credential",
						models: [
							{
								id: "controlled",
								name: "Controlled fixture",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 1024,
							},
						],
						streamSimple(model) {
							const call = pending;
							pending = undefined;
							const reason = call ? "toolUse" : "stop";
							const message: AssistantMessage = {
								role: "assistant",
								api: model.api,
								provider: model.provider,
								model: model.id,
								timestamp: Date.now(),
								content: call ? [call] : [{ type: "text", text: "Controlled reply." }],
								stopReason: reason,
								usage: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 0,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
								},
							};
							const stream = createAssistantMessageEventStream();
							stream.push({ type: "done", reason, message });
							stream.end();
							return stream;
						},
					});
				},
			],
		});
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getExtensions().errors, []);
		({ session } = await createAgentSession({
			cwd: root,
			agentDir,
			modelRuntime,
			settingsManager,
			resourceLoader,
			sessionManager: SessionManager.inMemory(root),
			tools: ["codemode", "memory_search", "memory_read", "memory_history"],
		}));
		await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
		const model = modelRuntime.getModel("memory-lifecycle-fixture", "controlled");
		assert.ok(model);
		await session.setModel(model);
		assert.deepEqual(session.getActiveToolNames().sort(), [
			"codemode",
			"memory_history",
			"memory_read",
			"memory_search",
		]);
		const active = session;
		const invoke = async (name: string, args: JsonObject): Promise<ToolResultMessage> => {
			const id = `memory-call-${++sequence}`;
			pending = { type: "toolCall", id, name, arguments: args };
			await active.prompt(`Execute controlled call ${sequence}`);
			const result = active.messages.find((message) => message.role === "toolResult" && message.toolCallId === id);
			assert.ok(result?.role === "toolResult", `Missing native result for ${name}`);
			return result;
		};

		const unavailable = await invoke("memory_search", {});
		assert.equal(unavailable.isError, true);
		assert.equal(existsSync(corpus), false);
		mkdirSync(corpus);
		writeFileSync(join(corpus, "README.md"), "# Corpus contract\n");
		const slug = "configuration-notes";
		const path = join(corpus, `${slug}.md`);
		const firstSource = `---
title: Configuration notes
tags: [configuration]
status: active
superseded_by: null
review_policy: before-use
review_after: 2000-01-01
verified: true
verified_date: 2000-01-01
---
# Configuration notes

## Summary

Use environment references in technical examples.

## Details

Introductory qualification.

\`api_key=api_key\`

\`\`\`js
password=process.env.PASSWORD
# Fenced example
\`\`\`

${"Unicode 😀 context. ".repeat(900)}
TAIL qualification.

## Sources

Synthetic operator statement for this example only.
`;
		writeFileSync(path, firstSource);
		const firstDigest = digestOf(firstSource);
		const contract = details(await invoke("memory_read", { slug: "README" }));
		assert.equal(contract.source, "contract");
		assert.equal(contract.content, "# Corpus contract\n");
		const found = details(
			await invoke("memory_search", { query: ["api_key configuration", "environment references"] }),
		);
		assert.ok(Array.isArray(found.notes));
		const hit = found.notes[0] as JsonObject;
		assert.equal(hit.slug, slug);
		assert.equal(hit.digest, firstDigest);
		const composed = scriptValue(
			await invoke("codemode", {
				code: `
const page = await tools.memory_search({ query: ["api_key configuration", "environment references"] });
const browse = await tools.memory_search({});
const detailed = await tools.memory_search({ query: ["api_key configuration", "environment references"], detail: true });
let refused = false;
try { await tools.memory_search({query: "configuration", cursor: "invalid"}); }
catch (error) { refused = /cursor/.test(error.message); }
const sample = ALL_TOOLS.find(tool => tool.name === "memory_search").description;
return {
  type: typeof page,
  selected: page.notes.filter(note => note.lifecycle.status === "active").map(note => ({
    slug: note.slug, digest: note.digest, deadline: note.freshness.deadline,
    rank: note.rank, hasCompactMatches: "matched" in note
  })),
  detailed: { policy: detailed.notes[0].freshness.policy, formulations: detailed.notes[0].formulations.length,
    matched: detailed.notes[0].formulations[0].matched.map(item => item.term) },
  browseHasDigest: "digest" in browse.notes[0],
  scope: page.countScope, snapshot: page.coverage.frozenSnapshot,
  privateState: "details" in page || "sourceEvidence" in page.notes[0] || "analysis" in page.notes[0],
  declared: sample.includes("digest?: string") && sample.includes("nextCursor:") && sample.includes("freshness?:"),
  refused
};`,
			}),
		);
		assert.deepEqual(composed, {
			type: "object",
			selected: [{ slug, digest: firstDigest, deadline: "due", rank: 1, hasCompactMatches: false }],
			detailed: { policy: "before-use", formulations: 2, matched: ["api_key", "configuration"] },
			browseHasDigest: false,
			scope: "source-window",
			snapshot: false,
			privateState: false,
			declared: true,
			refused: true,
		});
		assert.equal(await readPages(invoke, slug, firstDigest), firstSource);
		const earlier = capturedSource(
			corpus,
			slug,
			"20261001T000000000Z-00000000-0000-0000-0000-000000000001",
			firstSource,
		);
		const retirement = {
			date: "2026-10-02",
			reason: "The example does not apply to these settings.",
			sources: "Synthetic withdrawal for this example.",
		};
		const retired = firstSource.replace("status: active", `status: retired\nretirement: ${JSON.stringify(retirement)}`);
		const later = capturedSource(corpus, slug, "20261003T000000000Z-00000000-0000-0000-0000-000000000001", retired);
		writeFileSync(path, retired);
		const staleRead = await invoke("memory_read", { slug, digest: firstDigest, offset: 4000 });
		assert.equal(staleRead.isError, true);
		assert.match(
			text(staleRead),
			/source changed.*Restart memory_read.*without digest.*do not continue the previous page/,
		);
		const withoutRetired = details(await invoke("memory_search", { query: "configuration" }));
		assert.deepEqual(withoutRetired.notes, []);
		assert.equal(withoutRetired.excludedRetired, 1);
		const withRetired = details(await invoke("memory_search", { query: "configuration", includeRetired: true }));
		assert.deepEqual((withRetired.notes as JsonObject[])[0].lifecycle, { status: "retired", supersededBy: null });
		assert.deepEqual(((withRetired.notes as JsonObject[])[0].freshness as JsonObject).retirement, retirement);

		assert.deepEqual(await listCaptures(invoke, slug), [later.revision, earlier.revision]);
		const history = details(await invoke("memory_history", { slug, limit: 1 }));
		const latest = (history.revisions as JsonObject[])[0];
		assert.equal(latest.digest, later.digest);
		assert.equal(latest.revision, later.revision);
		assert.equal(await readPages(invoke, slug, firstDigest, earlier.revision), firstSource);
		const historical = details(await invoke("memory_read", { slug, revision: later.revision, digest: later.digest }));
		assert.equal(historical.source, "history");
		assert.deepEqual(historical.lifecycle, { status: "retired", supersededBy: null });
		assert.deepEqual((historical.freshness as JsonObject).retirement, retirement);

		const superseded = firstSource
			.replace("status: active", "status: superseded")
			.replace("superseded_by: null", "superseded_by: configuration-choice");
		writeFileSync(path, superseded);
		writeFileSync(
			join(corpus, "configuration-choice.md"),
			"---\nstatus: active\nsupersedes: [configuration-notes]\nsuperseded_by: null\n---\n# Configuration choice\n",
		);
		const oldPage = details(await invoke("memory_read", { slug }));
		assert.deepEqual(oldPage.lifecycle, { status: "superseded", supersededBy: "configuration-choice" });
		const oldContinuation = details(
			await invoke("memory_read", { slug, digest: digest(oldPage.digest), offset: oldPage.nextOffset }),
		);
		assert.deepEqual(oldContinuation.lifecycle, oldPage.lifecycle);
		assert.equal(readFileSync(path, "utf8"), superseded);

		for (let index = 0; index < 4096; index++)
			writeFileSync(join(corpus, `filler-${String(index).padStart(4, "0")}.md`), "# Ordinary subject\n");
		for (const suffix of ["a", "b", "c"])
			writeFileSync(join(corpus, `zz-${suffix}.md`), "# Late subject\nlatewindowtoken\n");
		const query = "latewindowtoken";
		const empty = details(await invoke("memory_search", { query, limit: 1 }));
		assert.deepEqual(empty.notes, []);
		assert.equal((empty.scan as JsonObject).windowEnd, 4096);
		assert.equal(typeof empty.nextCursor, "string");
		const next = details(await invoke("memory_search", { query, limit: 1, cursor: empty.nextCursor }));
		assert.equal((next.notes as JsonObject[]).length, 1);
		assert.equal((next.coverage as JsonObject).frozenSnapshot, false);
		const slugs = (next.notes as JsonObject[]).map((note) => note.slug);
		let cursor = next.nextCursor;
		for (let guard = 0; cursor && guard < 5; guard++) {
			const page = details(await invoke("memory_search", { query, limit: 1, cursor }));
			slugs.push(...(page.notes as JsonObject[]).map((note) => note.slug));
			cursor = page.nextCursor;
		}
		assert.deepEqual(slugs, ["zz-a", "zz-b", "zz-c"]);
		const combined = scriptValue(
			await invoke("codemode", {
				code: `
let cursor;
const notes = [], windows = [];
for (let guard = 0; guard < 8; guard++) {
  const page = await tools.memory_search({ query: "latewindowtoken", limit: 1, ...(cursor ? {cursor} : {}) });
  if (typeof page !== "object") throw new Error("Expected a structured page");
  notes.push(...page.notes.map(note => ({slug: note.slug, digest: note.digest, status: note.lifecycle.status})));
  windows.push({returned: page.returned, end: page.scan.windowEnd, complete: page.coverage.traversalComplete});
  cursor = page.nextCursor;
  if (cursor === null) break;
}
if (cursor !== null) throw new Error("Fixture page limit reached");
return {notes, windows};`,
			}),
		);
		assert.deepEqual(
			(combined.notes as JsonObject[]).map((note) => note.slug),
			slugs,
		);
		for (const note of combined.notes as JsonObject[]) {
			digest(note.digest);
			assert.equal(note.status, "unknown");
		}
		assert.equal((combined.windows as JsonObject[])[0].returned, 0);
		assert.equal((combined.windows as JsonObject[])[0].end, 4096);
		assert.equal((combined.windows as JsonObject[])[0].complete, false);
		assert.equal((combined.windows as JsonObject[]).at(-1)?.complete, true);
		assert.equal((await invoke("memory_search", { query: "changedquery", cursor: next.nextCursor })).isError, true);
		writeFileSync(join(corpus, "zz-b.md"), "# Changed source\nlatewindowtoken\n");
		assert.match(text(await invoke("memory_search", { query, cursor: next.nextCursor })), /Source window changed/);
		writeFileSync(join(corpus, "zz-d.md"), "# Inventory change\n");
		assert.match(text(await invoke("memory_search", { query, cursor: empty.nextCursor })), /inventory changed/);
		assert.deepEqual(errors, []);
	} finally {
		if (session) {
			await session.abort();
			session.dispose();
		}
		if (previousRoot === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = previousRoot;
		rmSync(root, { recursive: true, force: true });
	}
});
