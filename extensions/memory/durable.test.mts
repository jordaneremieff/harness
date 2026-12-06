import { isolateMachineSettings } from "./settings-fixture.mts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue, ToolResultMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import * as Durable from "@earendil-works/pi-durable";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { AgentSessionServices, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MemoryDurableContribution, MemoryDurableContributionHost } from "./durable.ts";
import memory from "./index.ts";
import { memorySearchOutputSchema } from "./search-output.ts";
import { proactiveCorpus, recallText, writeRecall } from "./proactive-fixture.mts";

isolateMachineSettings();

function emitContribution(): MemoryDurableContribution {
	const contributions: unknown[] = [];
	memory({
		registerTool: () => {},
		on: () => () => {},
		events: {
			on: () => () => {},
			emit: (channel: string, data: unknown) => {
				if (channel === "durable:contribution") contributions.push(data);
			},
		},
	} as unknown as ExtensionAPI);
	assert.equal(contributions.length, 1);
	return contributions[0] as MemoryDurableContribution;
}

function hostFor(
	contribution: MemoryDurableContribution,
	cwd: string,
	harness: Durable.Harness,
): MemoryDurableContributionHost {
	return {
		durable: Durable,
		// The slice reads no service field; the empty object proves the host contract holds without one.
		services: {} as AgentSessionServices,
		cwd,
		agentDir: cwd,
		storageId: "memory-durable-test",
		harness,
		signal: new AbortController().signal,
		onClose: () => {},
		inventory: {
			contributions: [{ name: contribution.name, source: contribution.source, commands: [] }],
			ordinaryOnly: [],
		},
	};
}

function note(title: string): string {
	return [
		"---",
		`title: "${title}"`,
		'tags: ["editor"]',
		'status: "active"',
		'created: "2026-01-01"',
		'updated: "2026-01-01"',
		"verified: false",
		"verified_date: null",
		"supersedes: []",
		"superseded_by: null",
		"---",
		"",
		`# ${title}`,
		"",
		"## Summary",
		"",
		"Use editor A.",
		"",
		"## Details",
		"",
		"Original detail.",
		"",
		"## Sources",
		"",
		"- Operator statement.",
		"",
	].join("\n");
}

function sourceDigest(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function messageText(message: ToolResultMessage): string {
	return message.content.map((item) => (item.type === "text" ? item.text : "")).join("");
}

/** The native details object, which equals the ordinary tool details. */
function nativeDetails(message: ToolResultMessage): Record<string, unknown> {
	assert.ok(message.details !== undefined, "tool result carries details");
	return message.details as Record<string, unknown>;
}

function sectionsOf(messages: readonly { role: string; sections?: Record<string, string | null> }[]) {
	const sections: Record<string, string> = {};
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const [key, value] of Object.entries(message.sections ?? {})) {
			if (value === null) delete sections[key];
			else sections[key] = value;
		}
	}
	return sections;
}

async function toolResults(conversation: Durable.Conversation) {
	const page = await conversation.entries({}, 1000, undefined, BACKGROUND_CONTEXT);
	const results: Array<{ name: string; message: ToolResultMessage }> = [];
	for (const entry of [...page.items].reverse()) {
		if (!Durable.ToolResultEntry.is(entry)) continue;
		const message = entry.model?.[0];
		assert.ok(message !== undefined && message.role === "toolResult");
		results.push({ name: message.toolName, message });
	}
	return results;
}

test("the ordinary factory emits one memory contribution with native contracts", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "memory-native-settings-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const contribution = emitContribution();
	assert.equal(contribution.name, "memory");
	assert.equal(contribution.source, fileURLToPath(new URL("./index.ts", import.meta.url)));

	const registry = Durable.createRegistry();
	const harness = await Durable.Harness.open(
		new Durable.MemoryStorage(),
		{ models: createModels(), registry },
		BACKGROUND_CONTEXT,
	);
	try {
		const extension = await contribution.create(hostFor(contribution, agentDir, harness));
		assert.deepEqual(
			extension.sections?.map((section) => section.key),
			["memory", "memory_index"],
		);
		assert.deepEqual(
			(extension.tools ?? []).map((tool) => [tool.name, tool.replay]),
			[
				["memory_search", "safe"],
				["memory_read", "safe"],
				["memory_history", "safe"],
				["memory_write", "unsafe"],
				["memory_edit", "unsafe"],
				["memory_review", "unsafe"],
				["memory_retire", "unsafe"],
			],
		);
		const search = (extension.tools ?? []).find((tool) => tool.name === "memory_search");
		assert.equal(search?.structuredOutputSchema, memorySearchOutputSchema);
		for (const tool of extension.tools ?? []) {
			assert.equal(Object.hasOwn(tool, "outputSchema"), false);
			if (tool.name !== "memory_search") assert.equal(tool.structuredOutputSchema, undefined);
		}
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("drives one model-issued call per memory tool in a real Harness over MemoryStorage", async () => {
	const root = mkdtempSync(join(tmpdir(), "memory-durable-"));
	const corpus = join(root, "corpus");
	mkdirSync(corpus);
	writeFileSync(join(corpus, "README.md"), "# Memory corpus\n");
	writeFileSync(
		join(corpus, "editor-choice.md"),
		`${note("Editor choice")}\nSee \`past-editor\` and \`durable-note\`.\n`,
	);
	writeFileSync(
		join(corpus, "past-editor.md"),
		note("Prior choice")
			.replace('status: "active"', 'status: "superseded"')
			.replace("superseded_by: null", 'superseded_by: "editor-choice"'),
	);
	const previous = process.env.PI_MEMORY_DIR;
	process.env.PI_MEMORY_DIR = corpus;

	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = Durable.createRegistry();
	const harness = await Durable.Harness.open(new Durable.MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);

	// MemoryStorage is closed by Harness.close(), so an in-process recovery rerun
	// cannot be exercised. The probe records the replay policy of the committed
	// tool intent, which is the durable input to rerun classification.
	const intents: Array<{ name: string; replay?: string }> = [];
	let lastWriteTask: Durable.TaskId | undefined;
	try {
		const contribution = emitContribution();
		const extension = await contribution.create(hostFor(contribution, corpus, harness));
		registry.install(extension);
		registry.install(
			Durable.defineExtension({
				name: "memory-durable-probe",
				hooks: [
					Durable.hook(Durable.ToolTask, {
						beforeTool: (call, api) => {
							if (call.name === "memory_write") lastWriteTask = api.taskId;
							return undefined;
						},
						afterTool: async (call, _result, api, context) => {
							const task = await harness.getTask(api.taskId, context);
							const checkpoint = (task?.state as { checkpoint?: { replay?: string } } | undefined)?.checkpoint;
							intents.push({ name: call.name, replay: checkpoint?.replay });
							return undefined;
						},
					}),
				],
			}),
		);
		const conversation = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		const requests: TranscriptContext[] = [];

		const drive = async (name: string, args: Record<string, JsonValue>) => {
			faux.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
				},
				fauxAssistantMessage("done"),
			]);
			const settled = await (
				await conversation.submit({ type: "input", content: `call ${name}` }, BACKGROUND_CONTEXT)
			).wait(BACKGROUND_CONTEXT);
			assert.equal(settled.status, "done");
		};

		await drive("memory_search", {});
		await drive("memory_read", { slug: "editor-choice" });
		await drive("memory_history", { slug: "editor-choice" });
		await drive("memory_write", {
			slug: "durable-note",
			title: "Durable note",
			tags: ["durable"],
			summary: "A note created by a durable tool call.",
			details: "Original detail.",
			sources: "- Durable test.",
			verified: false,
			reviewPolicy: "on-change",
		});
		const notePath = join(corpus, "durable-note.md");
		await drive("memory_edit", {
			slug: "durable-note",
			expectedDigest: sourceDigest(notePath),
			verified: true,
			edits: [{ oldText: "Original detail.", newText: "Edited detail." }],
		});
		await drive("memory_review", {
			slug: "durable-note",
			expectedDigest: sourceDigest(notePath),
			outcome: "confirmed",
			sources: "Current source inspected by the durable test.",
		});
		await drive("memory_retire", {
			slug: "durable-note",
			expectedDigest: sourceDigest(notePath),
			reason: "The durable test withdraws the note.",
			sources: "Durable test.",
		});

		const sections = sectionsOf(requests[0]?.messages ?? []);
		assert.match(sections.memory ?? "", /^<memory>\n- Consult memory.*operator preferences/);
		assert.match(sections.memory_index ?? "", /editor-choice: Editor choice/);

		const results = await toolResults(conversation);
		assert.deepEqual(
			results.map((result) => result.name),
			[
				"memory_search",
				"memory_read",
				"memory_history",
				"memory_write",
				"memory_edit",
				"memory_review",
				"memory_retire",
			],
		);
		for (const result of results) {
			assert.equal(result.message.isError, false);
			assert.doesNotMatch(messageText(result.message), /<harness>/);
		}
		const byName = new Map(results.map((result) => [result.name, result.message]));
		const resultFor = (name: string): ToolResultMessage => {
			const message = byName.get(name);
			assert.ok(message, `missing ${name} tool result`);
			return message;
		};
		const search = resultFor("memory_search");
		const read = resultFor("memory_read");
		const history = resultFor("memory_history");
		const write = resultFor("memory_write");
		const mutations = ["memory_write", "memory_edit", "memory_review", "memory_retire"].map(resultFor);

		const searchPage = JSON.parse(messageText(search)) as Record<string, unknown>;
		assert.equal(searchPage.coverage, "complete");
		assert.equal(nativeDetails(search).detail, false);
		for (const note of searchPage.notes as Array<Record<string, unknown>>) {
			assert.equal(note.formulations, undefined);
			assert.equal((note.freshness as Record<string, unknown> | undefined)?.evaluatedOn, undefined);
		}
		assert.equal(searchPage.nextCursor, nativeDetails(search).nextCursor);
		assert.equal(Object.hasOwn(nativeDetails(search), "structuredContent"), false);

		const readPage = JSON.parse(messageText(read)) as Record<string, unknown>;
		assert.equal(readPage.source, "note");
		assert.equal(readPage.hasMore, false);
		assert.equal(readPage.nextOffset, null);
		assert.deepEqual(readPage.staleReferences, [
			{ slug: "past-editor", status: "superseded", supersededBy: "editor-choice" },
		]);
		assert.match(readPage.staleReferenceGuidance as string, /read its replacement/);
		assert.equal(readPage.content, nativeDetails(read).content);
		assert.equal(Object.hasOwn(nativeDetails(read), "structuredContent"), false);

		const historyPage = JSON.parse(messageText(history)) as Record<string, unknown>;
		assert.equal(historyPage.slug, nativeDetails(history).slug);
		assert.deepEqual(historyPage.revisions, nativeDetails(history).revisions);
		assert.equal(Object.hasOwn(nativeDetails(history), "structuredContent"), false);

		for (const message of mutations) {
			const details = nativeDetails(message);
			assert.equal(details.ok, true);
			assert.equal(Object.hasOwn(details, "structuredContent"), false);
			assert.equal(JSON.parse(messageText(message).split("\n").at(-1) as string).digest, details.digest);
		}
		assert.match(messageText(write), /^Memory updated: durable-note\.md\n/);
		const retireMessage = resultFor("memory_retire");
		assert.deepEqual((nativeDetails(retireMessage).affectedReferences as { notes: string[] }).notes, ["editor-choice"]);
		assert.match(messageText(retireMessage), /Review affected statements in this pass/);

		const retired = readFileSync(notePath, "utf8");
		assert.match(retired, /Edited detail\./);
		assert.match(retired, /status: "retired"/);
		assert.doesNotMatch(retired, /Original detail\./);

		assert.deepEqual(intents, [
			{ name: "memory_search", replay: "safe" },
			{ name: "memory_read", replay: "safe" },
			{ name: "memory_history", replay: "safe" },
			{ name: "memory_write", replay: "unsafe" },
			{ name: "memory_edit", replay: "unsafe" },
			{ name: "memory_review", replay: "unsafe" },
			{ name: "memory_retire", replay: "unsafe" },
		]);
		await drive("memory_search", { query: ["editor choice", "editor"], detail: true });
		const detailedResult = (await toolResults(conversation)).at(-1)?.message;
		assert.ok(detailedResult);
		assert.equal(detailedResult.isError, false);
		const detailedPage = JSON.parse(messageText(detailedResult)) as Record<string, unknown>;
		assert.equal(nativeDetails(detailedResult).detail, true);
		assert.equal(detailedPage.nextCursor, nativeDetails(detailedResult).nextCursor);
		const detailedNote = (detailedPage.notes as Array<Record<string, unknown>>)[0];
		assert.equal(
			(detailedNote.freshness as Record<string, unknown>).evaluatedOn,
			new Date().toISOString().slice(0, 10),
		);
		assert.equal((detailedNote.formulations as unknown[]).length, 2);

		await drive("memory_write", {
			slug: "durable-note",
			title: "Durable note",
			tags: [],
			summary: "Summary.",
			details: "Details.",
			sources: "Test.",
			verified: false,
			reviewPolicy: "on-change",
			expectedDigest: "0".repeat(64),
		});
		const refusal = (await toolResults(conversation)).at(-1)?.message;
		assert.ok(refusal?.isError);
		const receipt = nativeDetails(refusal);
		assert.equal(receipt.ok, false);
		assert.deepEqual(receipt.written, []);
		assert.match(String(receipt.error), /digest changed/);
		assert.equal(
			messageText(refusal),
			`<harness>\n[error] Memory write stopped; no live files were written: ${JSON.stringify(receipt)}\n</harness>`,
		);
		assert.ok(lastWriteTask);
		const task = await harness.getTask(lastWriteTask, BACKGROUND_CONTEXT);
		assert.equal(task?.state.status, "terminal");
		assert.equal(task?.state.status === "terminal" && task.state.outcome.status, "failed");
		assert.equal(readFileSync(notePath, "utf8"), retired);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		if (previous === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
});

test("keeps the native index across tool rounds and runs until a new conversation or compaction", async () => {
	const root = mkdtempSync(join(tmpdir(), "memory-durable-run-"));
	const corpus = join(root, "corpus");
	mkdirSync(corpus);
	writeFileSync(join(corpus, "README.md"), "# Memory corpus\n");
	writeFileSync(join(corpus, "editor-choice.md"), note("Editor choice"));
	const previous = process.env.PI_MEMORY_DIR;
	process.env.PI_MEMORY_DIR = corpus;
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = Durable.createRegistry();
	const harness = await Durable.Harness.open(new Durable.MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
	try {
		const contribution = emitContribution();
		registry.install(await contribution.create(hostFor(contribution, corpus, harness)));
		const agent = { model: { provider: "faux", modelId: "faux-1" }, compaction: { keepRecentTokens: 1 } };
		const conversation = await harness.root(BACKGROUND_CONTEXT, { agent });
		const requests: TranscriptContext[] = [];
		const reply = (context: TranscriptContext) => {
			requests.push(context);
			return fauxAssistantMessage("done");
		};
		faux.setResponses([
			(context) => {
				requests.push(context);
				writeFileSync(join(corpus, "later-note.md"), note("Later note"));
				return fauxAssistantMessage(fauxToolCall("memory_search", { query: "later note" }), { stopReason: "toolUse" });
			},
			reply,
			reply,
			reply,
			fauxAssistantMessage("Earlier exchanges summarised."),
			reply,
		]);
		const run = async (target = conversation) =>
			(await target.submit({ type: "input", content: "check memory" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		assert.equal((await run()).status, "done");
		assert.equal(requests.length, 2);
		const indexPatches = (context: TranscriptContext | undefined) =>
			(context?.messages ?? []).filter(
				(message) => message.role === "system" && message.sections?.memory_index !== undefined,
			).length;
		const first = sectionsOf(requests[0].messages).memory_index ?? "";
		assert.match(first, /editor-choice: Editor choice/);
		assert.doesNotMatch(first, /later-note/);
		assert.equal(sectionsOf(requests[1].messages).memory_index, first);
		assert.equal(indexPatches(requests[1]), indexPatches(requests[0]));
		const result = (await toolResults(conversation)).at(-1)?.message;
		assert.ok(result);
		assert.match(messageText(result), /later-note/);
		assert.equal((await run()).status, "done");
		assert.equal(sectionsOf(requests[2].messages).memory_index, first);
		assert.equal(indexPatches(requests[2]), indexPatches(requests[0]));

		const second = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT);
		assert.equal((await run(second)).status, "done");
		assert.match(sectionsOf(requests[3].messages).memory_index ?? "", /later-note: Later note/);

		const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
		await harness.waitForTask(task, BACKGROUND_CONTEXT);
		await conversation.waitForIdle(BACKGROUND_CONTEXT);
		assert.ok((await conversation.context(BACKGROUND_CONTEXT)).head);
		assert.equal((await run()).status, "done");
		assert.match(sectionsOf(requests[4].messages).memory_index ?? "", /later-note: Later note/);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		if (previous === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
});

test("the native index evicts the least recently used snapshot at capacity", async () => {
	const corpus = mkdtempSync(join(tmpdir(), "memory-durable-index-"));
	writeFileSync(join(corpus, "README.md"), "# Memory corpus\n");
	writeFileSync(join(corpus, "editor-choice.md"), note("Editor choice"));
	const previous = process.env.PI_MEMORY_DIR;
	process.env.PI_MEMORY_DIR = corpus;
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = Durable.createRegistry();
	const harness = await Durable.Harness.open(new Durable.MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
	try {
		const contribution = emitContribution();
		registry.install(await contribution.create(hostFor(contribution, corpus, harness)));
		const createConversation = () =>
			harness.createConversation(
				{ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } },
				BACKGROUND_CONTEXT,
			);
		const run = async (conversation: Durable.Conversation) => {
			let index: string | undefined;
			faux.setResponses([
				(context) => {
					index = sectionsOf(context.messages).memory_index;
					return fauxAssistantMessage("done");
				},
			]);
			const submission = await conversation.submit({ type: "input", content: "check memory" }, BACKGROUND_CONTEXT);
			assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
			assert.ok(index);
			return index;
		};

		const first = await createConversation();
		const initial = await run(first);
		const second = await createConversation();
		assert.equal(await run(second), initial);
		for (let i = 2; i < 64; i++) await run(await createConversation());

		writeFileSync(join(corpus, "later-note.md"), note("Later note"));
		assert.equal(await run(first), initial);
		const fresh = await run(await createConversation());
		assert.match(fresh, /later-note: Later note/);
		assert.equal(await run(first), initial);
		assert.equal(await run(second), fresh);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		if (previous === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = previous;
		rmSync(corpus, { recursive: true, force: true });
	}
});

test("native codemode receives memory pages and errors through nested tool tasks and hooks", async () => {
	const root = mkdtempSync(join(tmpdir(), "memory-native-codemode-"));
	const corpus = join(root, "corpus");
	mkdirSync(corpus);
	writeFileSync(join(corpus, "README.md"), "# Memory corpus\n");
	writeFileSync(join(corpus, "editor-choice.md"), note("Editor choice"));
	const previous = process.env.PI_MEMORY_DIR;
	process.env.PI_MEMORY_DIR = corpus;
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = Durable.createRegistry();
	const reports: unknown[] = [];
	const harness = await Durable.Harness.open(
		new Durable.MemoryStorage(),
		{
			models,
			registry,
			onReport: (error) => {
				reports.push(error);
			},
		},
		BACKGROUND_CONTEXT,
	);
	const sandbox = new CodemodeSandbox();
	const calls: Array<{ name: string; parent: string; taskId: Durable.TaskId }> = [];
	let searchError = false;
	try {
		const contribution = emitContribution();
		registry.install(await contribution.create(hostFor(contribution, root, harness)));
		const codemode = createCodemodeExtension({ sandbox, models: false });
		registry.install(codemode);
		registry.install(
			Durable.defineExtension({
				name: "memory-hook-probe",
				hooks: [
					Durable.hook(Durable.ToolTask, {
						beforeTool: async (call, api) => {
							if (!call.parent) return undefined;
							calls.push({ name: call.name, parent: call.parent.callId, taskId: api.taskId });
							if (call.name === "memory_write") return { block: "Corpus writes blocked by test hook" };
							return undefined;
						},
						afterTool: async (call, result) => {
							if (call.name !== "memory_search" || !call.parent) return undefined;
							assert.ok(result.output?.[0]?.type === "text");
							assert.equal(JSON.parse(result.output[0].text).coverage, "complete");
							assert.deepEqual(result.details, result.structuredOutput);
							return searchError ? { ...result, isError: true } : undefined;
						},
					}),
				],
			}),
		);
		const conversation = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "faux", modelId: "faux-1" }, modelTools: codemode.tools },
		});
		const requests: TranscriptContext[] = [];
		const drive = async (code: string) => {
			faux.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
				},
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("done");
				},
			]);
			const settled = await (
				await conversation.submit({ type: "input", content: "Read the corpus" }, BACKGROUND_CONTEXT)
			).wait(BACKGROUND_CONTEXT);
			assert.equal(settled.status, "done");
		};
		await drive(
			'const page = await tools.memory_search({}); const read = await tools.memory_read({ slug: "editor-choice" }); text({ kind: page.kind, slug: page.notes[0].slug, readSource: JSON.parse(read).source });',
		);
		searchError = true;
		await drive("const page = await tools.memory_search({}); text({ kind: page.kind, slug: page.notes[0].slug });");
		await drive(
			'try { await tools.memory_read({ slug: "missing-note" }); throw new Error("Read unexpectedly succeeded"); } catch (error) { text(String(error)); }',
		);
		await drive(
			'try { await tools.memory_write({ slug: "blocked-note", title: "Blocked note", tags: [], summary: "Summary", details: "Details", sources: "Test", verified: false, reviewPolicy: "on-change" }); throw new Error("Write unexpectedly succeeded"); } catch (error) { text(String(error)); }',
		);
		const results = await toolResults(conversation);
		assert.deepEqual(
			results.map((result) => result.name),
			["codemode", "codemode", "codemode", "codemode"],
		);
		for (const result of results) assert.equal(result.message.isError, false);
		assert.match(messageText(results[0].message), /"kind":\s*"index"/);
		assert.match(messageText(results[0].message), /"slug":\s*"editor-choice"/);
		assert.match(messageText(results[0].message), /"readSource":\s*"note"/);
		assert.match(messageText(results[1].message), /"kind":\s*"index"/);
		assert.match(messageText(results[2].message), /missing-note/);
		assert.doesNotMatch(messageText(results[2].message), /Read unexpectedly succeeded/);
		assert.match(messageText(results[3].message), /Corpus writes blocked by test hook/);
		assert.equal(existsSync(join(corpus, "blocked-note.md")), false);
		const details = results.map(
			(result) => nativeDetails(result.message) as { calls: Array<{ name: string; status: string }> },
		);
		assert.deepEqual(
			details[0].calls.map((call) => [call.name, call.status]),
			[
				["memory_search", "ok"],
				["memory_read", "ok"],
			],
		);
		assert.deepEqual(
			details[1].calls.map((call) => [call.name, call.status]),
			[["memory_search", "error"]],
		);
		assert.deepEqual(
			details[2].calls.map((call) => [call.name, call.status]),
			[["memory_read", "error"]],
		);
		assert.deepEqual(
			details[3].calls.map((call) => [call.name, call.status]),
			[["memory_write", "error"]],
		);
		assert.deepEqual(
			calls.map((call) => call.name),
			["memory_search", "memory_read", "memory_search", "memory_read", "memory_write"],
		);
		assert.equal(new Set(calls.map((call) => call.taskId)).size, calls.length);
		assert.ok(calls.every((call) => call.parent.length > 0));
		for (const request of requests) {
			const sections = sectionsOf(request.messages);
			assert.match(sections.memory ?? "", /Consult memory.*operator preferences/);
			assert.match(sections.memory_index ?? "", /editor-choice: Editor choice/);
		}
		assert.equal(new Set(requests.map((request) => sectionsOf(request.messages).memory_index)).size, 1);
		assert.deepEqual(reports, []);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		await sandbox.close();
		if (previous === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
});

test("Durable notices stay stable through tool rounds and later tasks while their input remains visible", async () => {
	const root = mkdtempSync(join(tmpdir(), "memory-durable-recall-"));
	const corpus = proactiveCorpus(root);
	const oldDir = process.env.PI_MEMORY_DIR;
	const oldSwitch = process.env.PI_MEMORY_PROACTIVE;
	process.env.PI_MEMORY_DIR = corpus;
	process.env.PI_MEMORY_PROACTIVE = "true";
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = Durable.createRegistry();
	const harness = await Durable.Harness.open(
		new Durable.MemoryStorage(),
		{ models, registry, settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } } },
		BACKGROUND_CONTEXT,
	);
	try {
		const contribution = emitContribution();
		registry.install(await contribution.create(hostFor(contribution, root, harness)));
		const conversation = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		const requests: TranscriptContext[] = [];
		faux.setResponses([
			(context) => {
				requests.push(structuredClone(context));
				writeRecall(corpus, "Changed after the first request.");
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 temporarily unavailable" });
			},
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage(fauxToolCall("memory_search", { query: "ordinary" }), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("done");
			},
		]);
		await (await conversation.submit({ type: "input", content: recallText }, BACKGROUND_CONTEXT)).wait(
			BACKGROUND_CONTEXT,
		);
		const texts = (request: TranscriptContext) =>
			request.messages.flatMap((message) =>
				message.role === "user"
					? [
							typeof message.content === "string"
								? message.content
								: message.content
										.filter((part) => part.type === "text")
										.map((part) => part.text)
										.join("\n"),
						]
					: [],
			);
		const notices = requests.map((request) => texts(request).filter((text) => text.startsWith("Memory notice.")));
		assert.equal(notices[0].length, 1);
		assert.deepEqual(notices[1], notices[0]);
		assert.deepEqual(notices[2], notices[0]);
		assert.match(notices[0][0], /unknown admitted task input/);
		assert.doesNotMatch(notices[0][0], /Memory check:/);
		const entries = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
		const records = entries.items.filter((entry) => entry.kind === "memory.notice");
		assert.equal(records.length, 1);
		assert.equal(records[0].model, undefined);
		assert.doesNotMatch(JSON.stringify(records[0].data), /portable amber/);
		faux.setResponses([
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("done");
			},
		]);
		await (await conversation.submit({ type: "input", content: "Unrelated next task" }, BACKGROUND_CONTEXT)).wait(
			BACKGROUND_CONTEXT,
		);
		assert.deepEqual(
			texts(requests.at(-1) as TranscriptContext).filter((text) => text.startsWith("Memory notice.")),
			notices[0],
		);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		if (oldDir === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = oldDir;
		if (oldSwitch === undefined) delete process.env.PI_MEMORY_PROACTIVE;
		else process.env.PI_MEMORY_PROACTIVE = oldSwitch;
		rmSync(root, { recursive: true, force: true });
	}
});
