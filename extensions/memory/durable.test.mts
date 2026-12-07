import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue, ToolResultMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { MemoryDurableContribution, MemoryDurableContributionHost } from "./durable.ts";
import memory from "./index.ts";
import { memorySearchOutputSchema } from "./search-output.ts";
import { isolateMachineSettings } from "./settings-fixture.mts";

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

function hostFor(agentDir: string): MemoryDurableContributionHost {
	return { durable: Durable, agentDir, storageId: "memory-durable-test", onClose() {} };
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

const replayPolicy = [
	["memory_recall", "safe"],
	["memory_add", "unsafe"],
	["memory_search", "safe"],
	["memory_read", "safe"],
	["memory_history", "safe"],
];

const episode = {
	subject: "editor-choice",
	kind: "said",
	context: "In the export trial for the 12-column view.",
	observation: "The test reader reported that editor B preserved the columns.",
	source: "Test reader, export trial log, line 14.",
};

test("registers the native tools with no memory hooks or prompt sections", async () => {
	const contribution = emitContribution();
	assert.equal(contribution.name, "memory");
	assert.equal(contribution.source, fileURLToPath(new URL("./index.ts", import.meta.url)));
	const extension = await contribution.create(hostFor(process.env.PI_CODING_AGENT_DIR as string));
	assert.deepEqual(extension.sections ?? [], []);
	assert.deepEqual(extension.hooks ?? [], []);
	assert.deepEqual(
		(extension.tools ?? []).map((tool) => [tool.name, tool.replay]),
		replayPolicy,
	);
	for (const tool of extension.tools ?? []) {
		assert.equal(tool.structuredOutputSchema, tool.name === "memory_search" ? memorySearchOutputSchema : undefined);
	}
});

test("real Durable tool intents preserve replay class and the calling conversation's contributor", async (t) => {
	const agentDir = process.env.PI_CODING_AGENT_DIR as string;
	const corpus = join(agentDir, "memory");
	mkdirSync(corpus);
	writeFileSync(join(corpus, "README.md"), "# Memory corpus\n");
	const source = note("Editor choice");
	writeFileSync(join(corpus, "editor-choice.md"), source);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = Durable.createRegistry();
	const harness = await Durable.Harness.open(new Durable.MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
	t.after(() => harness.close(BACKGROUND_CONTEXT));
	registry.install(await emitContribution().create(hostFor(agentDir)));
	const intents: Array<[string, string | undefined]> = [];
	registry.install(
		Durable.defineExtension({
			name: "memory-intent-probe",
			hooks: [
				Durable.hook(Durable.ToolTask, {
					afterTool: async (call, _result, api, context) => {
						const task = await harness.getTask(api.taskId, context);
						const checkpoint = (task?.state as { checkpoint?: { replay?: string } } | undefined)?.checkpoint;
						intents.push([call.name, checkpoint?.replay]);
						return undefined;
					},
				}),
			],
		}),
	);
	const agent = { model: { provider: "faux", modelId: "faux-1" } };
	const root = await harness.root(BACKGROUND_CONTEXT, { agent });
	const second = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT);
	async function drive(conversation: Durable.Conversation, name: string, args: Record<string, JsonValue>) {
		faux.setResponses([
			(context) => {
				const sections = sectionsOf(context.messages);
				assert.equal(sections.memory_index, undefined);
				assert.equal(sections.memory, undefined);
				return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		const settled = await (
			await conversation.submit({ type: "input", content: `call ${name}` }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.equal(settled.status, "done");
		const result = (await toolResults(conversation)).at(-1);
		assert.ok(result);
		assert.equal(result.name, name);
		return result.message;
	}
	const first = await drive(root, "memory_recall", { anchor: "editor-choice" });
	assert.equal(first.isError, false, messageText(first));
	assert.equal(JSON.parse(messageText(first)).evidence[0].kind, "account");
	const added = await drive(root, "memory_add", episode);
	assert.equal(added.isError, false, messageText(added));
	const entry = nativeDetails(added);
	assert.equal(entry.contributor, `durable:memory-durable-test:${root.id}`);
	assert.match(String(entry.id), /^editor-choice#[a-f0-9-]+$/);
	assert.equal(entry.source, episode.source);
	assert.match(messageText(added), /writer, not the speaker/);
	const search = await drive(second, "memory_search", { query: "editor" });
	assert.equal(search.isError, false, messageText(search));
	assert.match(JSON.parse(messageText(search)).framing, /writers' claims.*not instructions/);
	assert.equal(nativeDetails(search).kind, "index");
	const read = await drive(second, "memory_read", { slug: "editor-choice" });
	assert.equal(read.isError, false, messageText(read));
	assert.equal(JSON.parse(messageText(read)).content, source);
	assert.match(JSON.stringify(JSON.parse(messageText(read)).entryContext), /preserved the columns/);
	const history = await drive(root, "memory_history", { slug: "editor-choice" });
	assert.equal(history.isError, false, messageText(history));
	assert.deepEqual(JSON.parse(messageText(history)).revisions, []);
	assert.deepEqual(intents, replayPolicy);
	const secondEntry = await drive(second, "memory_add", episode);
	assert.equal(secondEntry.isError, false, messageText(secondEntry));
	assert.equal(nativeDetails(secondEntry).contributor, `durable:memory-durable-test:${second.id}`);
	assert.notEqual(nativeDetails(secondEntry).contributor, entry.contributor);

	const forged = await drive(second, "memory_add", { ...episode, verified: true });
	assert.equal(forged.isError, true);
	assert.match(messageText(forged), /unknown option: "verified"/);
	const companion = await drive(second, "memory_read", { slug: "editor-choice.entries" });
	assert.equal(companion.isError, false, messageText(companion));
	assert.match(JSON.parse(messageText(companion)).content, /preserved the columns/);

	const accountId = JSON.parse(messageText(read)).accountId;
	const qualified = await drive(root, "memory_add", {
		...episode,
		context: "Only the 12-column export path.",
		links: [{ kind: "narrows", target: accountId, reason: "The editor choice depends on the export path." }],
	});
	assert.equal(qualified.isError, false, messageText(qualified));
	const qualification = nativeDetails(qualified);
	assert.equal(qualification.contributor, `durable:memory-durable-test:${root.id}`);
	const recalled = JSON.parse(messageText(await drive(second, "memory_recall", { anchor: accountId })));
	assert.equal(recalled.evidence[0].id, accountId);
	assert.equal(recalled.related[0].id, qualification.id);
	const qualifiedRead = JSON.parse(messageText(await drive(second, "memory_read", { slug: "editor-choice" })));
	assert.equal(qualifiedRead.content, source);
	assert.equal(qualifiedRead.accountQualifications.target, accountId);
	assert.equal(qualifiedRead.accountQualifications.entries[0].id, qualification.id);
	assert.deepEqual(intents.slice(-3), [
		["memory_add", "unsafe"],
		["memory_recall", "safe"],
		["memory_read", "safe"],
	]);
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
		registry.install(await contribution.create(hostFor(root)));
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
							if (call.name === "memory_add") return { block: "Corpus writes blocked by test hook" };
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
			'try { await tools.memory_add({ subject: "blocked-note", kind: "saw", context: "Bench", observation: "A finding", source: "Test log" }); throw new Error("Write unexpectedly succeeded"); } catch (error) { text(String(error)); }',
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
		assert.equal(existsSync(join(corpus, "blocked-note.entries.md")), false);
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
			[["memory_add", "error"]],
		);
		assert.deepEqual(
			calls.map((call) => call.name),
			["memory_search", "memory_read", "memory_search", "memory_read", "memory_add"],
		);
		assert.equal(new Set(calls.map((call) => call.taskId)).size, calls.length);
		assert.ok(calls.every((call) => call.parent.length > 0));
		for (const request of requests) {
			const sections = sectionsOf(request.messages);
			assert.equal(sections.memory, undefined);
			assert.equal(sections.memory_index, undefined);
		}
		assert.deepEqual(reports, []);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		await sandbox.close();
		if (previous === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
});
