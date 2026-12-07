import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	getCurrentSystemMessage,
	getSystemMessageText,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createEventBus,
	DefaultResourceLoader,
	parseFrontmatter,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import { createMemoryContribution, type MemoryDurableContribution } from "./durable.ts";
import { failSelectedReads, proactiveCorpus, recallText, writeRecall } from "./proactive-fixture.mts";
import { isolateMachineSettings } from "./settings-fixture.mts";

isolateMachineSettings();
function textOf(message: TranscriptContext["messages"][number]): string {
	if (message.role !== "user") return "";
	return typeof message.content === "string"
		? message.content
		: message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
}
function notices(request: TranscriptContext): string[] {
	return request.messages.map(textOf).filter((text) => text.startsWith("Memory notice."));
}
type BeforeRequest = Durable.GenerationHooks["beforeRequest"];
type WrapRequest = (hook: BeforeRequest, fresh: BeforeRequest) => BeforeRequest;

async function loadContribution(root: string): Promise<MemoryDurableContribution> {
	const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
	const bus = createEventBus();
	const contributions: MemoryDurableContribution[] = [];
	const unsubscribe = bus.on("durable:contribution", (contribution) => {
		contributions.push(contribution as MemoryDurableContribution);
	});
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir: root,
		settingsManager: SettingsManager.inMemory(),
		eventBus: bus,
		noSkills: true,
		noPromptTemplates: true,
		noContextFiles: true,
		additionalExtensionPaths: [entry],
	});
	try {
		await loader.reload();
	} finally {
		unsubscribe();
	}
	assert.deepEqual(loader.getExtensions().errors, []);
	assert.equal(contributions.length, 1);
	const [contribution] = contributions;
	assert.equal(contribution.name, "memory");
	assert.equal(contribution.source, entry);
	return contribution;
}

async function fixture(t: TestContext, options: { loadEntry?: boolean; wrapRequest?: WrapRequest } = {}) {
	const root = mkdtempSync(join(tmpdir(), "memory-durable-boundaries-"));
	const corpus = proactiveCorpus(root);
	const previous = { PI_MEMORY_DIR: process.env.PI_MEMORY_DIR, PI_MEMORY_PROACTIVE: process.env.PI_MEMORY_PROACTIVE };
	process.env.PI_MEMORY_DIR = corpus;
	process.env.PI_MEMORY_PROACTIVE = "true";
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = Durable.createRegistry();
	const harness = await Durable.Harness.open(
		new Durable.MemoryStorage(),
		{ models, registry, settings: { steeringMode: "all", followUpMode: "all" } },
		BACKGROUND_CONTEXT,
	);
	const closers: Array<() => void | Promise<void>> = [];
	const controller = new AbortController();
	t.after(async () => {
		try {
			controller.abort();
			for (const close of closers.reverse()) await close();
			await harness.close(BACKGROUND_CONTEXT);
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		}
	});
	const contribution = options.loadEntry
		? await loadContribution(root)
		: createMemoryContribution("memory-fixture", { emit: () => {}, on: () => () => {} }, () => {});
	const host = {
		durable: Durable,
		services: {} as never,
		cwd: root,
		agentDir: root,
		storageId: "memory-boundary-fixture",
		harness,
		signal: controller.signal,
		onClose: (close: () => void | Promise<void>) => closers.push(close),
		inventory: {
			contributions: [{ name: contribution.name, source: contribution.source, commands: [] }],
			ordinaryOnly: [],
		},
	};
	const extension = await contribution.create(host);
	const { wrapRequest } = options;
	if (wrapRequest) {
		const hook = extension.hooks?.[0];
		const fresh = (await contribution.create(host)).hooks?.[0];
		assert.ok(hook && fresh);
		const handlers = hook.handlers as Durable.GenerationHooks;
		registry.install({
			...extension,
			hooks: [
				{
					...hook,
					handlers: {
						...handlers,
						beforeRequest: wrapRequest(
							handlers.beforeRequest,
							(fresh.handlers as Durable.GenerationHooks).beforeRequest,
						),
					},
				},
			],
		});
	} else registry.install(extension);
	const agent = { model: { provider: "faux", modelId: "faux-1" } };
	const requests: TranscriptContext[] = [];
	const create = () => harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT);
	const drive = async (conversation: Durable.Conversation, content: string, ...calls: ToolCall[]) => {
		faux.setResponses(
			[...calls, undefined].map((call) => (request: TranscriptContext) => {
				requests.push(structuredClone(request));
				return call ? fauxAssistantMessage(call, { stopReason: "toolUse" }) : fauxAssistantMessage("done");
			}),
		);
		const result = await (await conversation.submit({ type: "input", content }, BACKGROUND_CONTEXT)).wait(
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.status, "done");
		return requests.at(-1) as TranscriptContext;
	};
	return { harness, corpus, faux, agent, requests, create, drive };
}

test("Durable prompts expose Memory guidance and results from scripted recall and storage calls", {
	timeout: 15000,
}, async (t) => {
	const { corpus, requests, create, drive } = await fixture(t, { loadEntry: true });
	const conversation = await create();
	const sourceSlug = recallText.replaceAll(" ", "-");
	const source = readFileSync(join(corpus, `${sourceSlug}.md`), "utf8");
	const sourceDigest = createHash("sha256").update(source).digest("hex");
	const toolText = (request: TranscriptContext, id: string, name: string): string => {
		const result = request.messages.find((message) => message.role === "toolResult" && message.toolCallId === id);
		assert.ok(result?.role === "toolResult", `No provider-visible result for ${name}`);
		const text = result.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
		assert.equal(result.toolName, name);
		assert.equal(result.isError, false, text);
		return text;
	};
	const recallInput = `What do we know about ${recallText}?`;
	const recallResult = await drive(
		conversation,
		recallInput,
		fauxToolCall("memory_read", { slug: sourceSlug, digest: sourceDigest }, { id: "recall-source" }),
	);
	assert.equal(requests.length, 2);
	const [recallRequest] = requests;
	const recallSystem = getCurrentSystemMessage(recallRequest.messages);
	assert.ok(recallSystem);
	assert.match(
		recallSystem.sections?.memory_index ?? "",
		/portable-amber-cobalt-quartz-violet-cedar: Portable amber cobalt quartz violet cedar/,
	);
	assert.match(getSystemMessageText(recallSystem), /<memory_index>/);
	assert.doesNotMatch(JSON.stringify(recallRequest), /Later qualifications belong here/);
	const recallIndex = recallRequest.messages.findIndex((message) => textOf(message) === recallInput);
	assert.ok(recallIndex >= 0);
	const recallNotice = textOf(recallRequest.messages[recallIndex + 1]);
	assert.match(recallNotice, /^Memory notice\. Source class: unknown admitted task input[\s\S]*Memory candidate/);
	assert.ok(recallNotice.includes(sourceSlug) && recallNotice.includes(sourceDigest));
	const read = JSON.parse(toolText(recallResult, "recall-source", "memory_read"));
	assert.equal(read.content, source);
	assert.equal(read.digest, sourceDigest);

	const statement = "From now on I prefer specimen labels in sentence case.";
	const note = {
		slug: "specimen-labels",
		title: "Specimen labels",
		tags: ["specimen"],
		summary: "Use sentence case on specimen labels.",
		details: statement,
		sources: `Synthetic admitted input: ${statement}`,
		verified: true,
		reviewPolicy: "on-change",
	};
	const notePath = join(corpus, `${note.slug}.md`);
	assert.equal(existsSync(notePath), false);
	const storeStart = requests.length;
	const storageResult = await drive(
		conversation,
		statement,
		fauxToolCall("memory_write", note, { id: "store-fact" }),
		fauxToolCall("memory_read", { slug: note.slug }, { id: "read-fact" }),
	);
	assert.equal(requests.length, storeStart + 3);
	const storageRequest = requests[storeStart];
	assert.ok(storageRequest.messages.some((message) => textOf(message) === statement));
	assert.ok(notices(storageRequest).every((notice) => !notice.includes("Memory check:")));
	const guidance = getCurrentSystemMessage(storageRequest.messages)?.sections?.memory ?? "";
	assert.match(guidance, /Automatically store concise, durable operator preferences/);
	assert.match(guidance, /Set verified:true only after checking the whole result against an operator statement/);
	const write = toolText(requests[storeStart + 1], "store-fact", "memory_write");
	assert.match(write, /^Memory updated: specimen-labels\.md\n/);
	const saved = readFileSync(notePath, "utf8");
	const { frontmatter, body } = parseFrontmatter(saved);
	assert.equal(frontmatter.verified, true);
	assert.equal(frontmatter.review_policy, note.reviewPolicy);
	assert.equal(frontmatter.status, "active");
	assert.equal(
		body,
		`# ${note.title}\n\n## Summary\n\n${note.summary}\n\n## Details\n\n${note.details}\n\n## Sources\n\n${note.sources}`,
	);
	const readback = JSON.parse(toolText(storageResult, "read-fact", "memory_read"));
	assert.equal(readback.content, saved);
	assert.equal(readback.digest, createHash("sha256").update(saved).digest("hex"));
});

test("identical queued Durable inputs at one boundary receive one occurrence-bound notice", {
	timeout: 15000,
}, async (t) => {
	const { harness, faux, agent, requests } = await fixture(t);
	const conversation = await harness.root(BACKGROUND_CONTEXT, { agent });
	let entered!: () => void;
	let release!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	t.after(() => release());
	faux.setResponses([
		async (request) => {
			requests.push(structuredClone(request));
			entered();
			await gate;
			return fauxAssistantMessage("first answer");
		},
		(request) => {
			requests.push(structuredClone(request));
			return fauxAssistantMessage("done");
		},
	]);
	const initial = await conversation.submit({ type: "input", content: "Unrelated start" }, BACKGROUND_CONTEXT);
	await started;
	const one = await conversation.submit({ type: "input", content: recallText, whenBusy: "steer" }, BACKGROUND_CONTEXT);
	const two = await conversation.submit({ type: "input", content: recallText, whenBusy: "steer" }, BACKGROUND_CONTEXT);
	release();
	for (const submission of [initial, one, two])
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
	const admitted = requests.find(
		(request) => request.messages.filter((message) => textOf(message) === recallText).length === 2,
	);
	assert.ok(admitted);
	const duplicates = admitted.messages.filter((message) => textOf(message) === recallText);
	assert.deepEqual(duplicates[0], duplicates[1]);
	assert.equal(notices(admitted).length, 1);
	const first = admitted.messages.findIndex((message) => textOf(message) === recallText);
	assert.match(textOf(admitted.messages[first + 1]), /^Memory notice\./);
	assert.equal(textOf(admitted.messages[first + 2]), recallText);
	const entries = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
	assert.equal(entries.items.filter((entry) => entry.kind === "memory.notice").length, 1);
});

test("Durable preserves visible notices across completed matching and watermark-only conversations", {
	timeout: 20000,
}, async (t) => {
	const { create, drive } = await fixture(t);
	const conversations: Durable.Conversation[] = [];
	const original: string[][] = [];
	for (let i = 0; i < 32; i++) {
		const conversation = await create();
		conversations.push(conversation);
		original.push(notices(await drive(conversation, i % 2 === 0 ? recallText : "Unrelated input")));
	}
	const active = notices(await drive(conversations[0], "Refresh the oldest conversation"));
	assert.equal(active.length, 1);
	for (const content of [recallText, "Unrelated input"]) await drive(await create(), content);
	assert.deepEqual(notices(await drive(conversations[0], "Return to the recently used conversation")), active);
	assert.deepEqual(notices(await drive(conversations[2], "Return after conversation churn")), original[2]);
	assert.equal(notices(await drive(conversations[2], recallText)).length, 1);
	assert.equal(notices(await drive(conversations[1], "Return without a match")).length, 0);
});

test("Durable recalls from a long task brief through bounded extraction", async (t) => {
	const { create, drive } = await fixture(t);
	const brief = `${recallText}. From now on I prefer long briefs.\n${"Unrelated filler words. ".repeat(120)}${recallText}.`;
	assert.ok(brief.length > 2000);
	const conversation = await create();
	const request = await drive(conversation, brief);
	const found = notices(request);
	assert.equal(found.length, 1);
	assert.match(found[0], /Source class: unknown admitted task input/);
	assert.match(found[0], /Memory candidate, not a new instruction: portable-amber-cobalt-quartz-violet-cedar/);
	assert.doesNotMatch(found[0], /Memory check/);
	const index = request.messages.findIndex((message) => textOf(message) === brief);
	assert.equal(textOf(request.messages[index + 1]), found[0]);
	const entries = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
	assert.equal(entries.items.filter((entry) => entry.kind === "memory.notice").length, 1);
});

test("a failed notice memo retries without loss or a duplicate audit entry", { timeout: 15000 }, async (t) => {
	for (const cold of [false, true]) {
		await t.test(cold ? "fresh hook cache" : "same hook cache", async (t) => {
			let faults = 0;
			const { create, drive } = await fixture(t, {
				wrapRequest: (hook, fresh) => async (request, api, context) => {
					const memo = ((...args: unknown[]) => {
						if (args.length === 3) {
							faults++;
							throw new Error("memo commit interrupted");
						}
						return Reflect.apply(api.memo, api, args);
					}) as typeof api.memo;
					await hook(request, { ...api, memo }, context);
					return await (cold ? fresh : hook)(request, api, context);
				},
			});
			const conversation = await create();
			const found = notices(await drive(conversation, recallText));
			assert.equal(faults, 1);
			assert.equal(found.length, 1, "memo failure does not advance the recall watermark");
			const entries = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
			assert.equal(
				entries.items.filter((entry) => entry.kind === "memory.notice").length,
				1,
				"retry uses the same transaction identity after the entry committed",
			);
		});
	}
});

test("a failed selected read preserves earlier Durable notices and a later request recovers", async (t) => {
	const { corpus, create, drive } = await fixture(t);
	const conversation = await create();
	const first = notices(await drive(conversation, recallText));
	assert.equal(first.length, 1);
	writeRecall(corpus, "Changed before a failed source read.");
	const fault = failSelectedReads(t);
	assert.deepEqual(notices(await drive(conversation, recallText)), first);
	assert.ok(fault.failures() > 0);
	fault.restore();
	const recovered = notices(await drive(conversation, recallText));
	assert.equal(recovered.length, 2);
	assert.equal(recovered[0], first[0]);
	assert.notEqual(recovered[1], first[0]);
});
