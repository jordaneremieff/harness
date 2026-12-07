import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { obj } from "@earendil-works/pi-schema";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	getSystemMessageText,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	parseFrontmatter,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { isolateMachineSettings } from "./settings-fixture.mts";
import { proactiveCorpus, recallText, writeRecall } from "./proactive-fixture.mts";
isolateMachineSettings();

test("ordinary requests splice notices at admitted inputs and preserve system and tool rows", {
	timeout: 20000,
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "memory-proactive-native-"));
	const corpus = proactiveCorpus(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const templates = join(root, ".pi", "prompts");
	mkdirSync(templates, { recursive: true });
	writeFileSync(join(templates, "fixture-reuse.md"), "I prefer scoped evidence");
	writeFileSync(join(templates, "fixture-transformed.md"), "I prefer transformed evidence");
	const oldDir = process.env.PI_MEMORY_DIR;
	const oldSwitch = process.env.PI_MEMORY_PROACTIVE;
	process.env.PI_MEMORY_DIR = corpus;
	process.env.PI_MEMORY_PROACTIVE = "true";
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	const requests: TranscriptContext[] = [];
	const errors: string[] = [];
	const memoryCalls: ToolCall[] = [];
	const toolNames = ["fixture_step", "memory_read", "memory_write"];
	const manager = SessionManager.inMemory(root);
	try {
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(agentDir, "models.json"),
			refreshOnCreate: false,
		});
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			noSkills: true,
			noPromptTemplates: false,
			noContextFiles: true,
			additionalExtensionPaths: [fileURLToPath(new URL("./index.ts", import.meta.url))],
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						if (event.text === "I prefer scoped evidence") return { action: "handled" };
						if (event.text === "I prefer transformed evidence")
							return { action: "transform", text: "Transformed fixture input" };
					});
					pi.registerTool({
						name: "fixture_step",
						label: "Fixture",
						description: "Queue controlled input.",
						parameters: obj({}, { open: true }),
						async execute() {
							assert.ok(session);
							await session.prompt("I prefer durable plain words", { streamingBehavior: "steer" });
							await session.prompt("From now on use short paragraphs", { streamingBehavior: "followUp" });
							return { content: [{ type: "text", text: "done" }], details: {} };
						},
					});
					pi.registerProvider("memory-proactive-fixture", {
						api: "memory-proactive-fixture",
						baseUrl: "https://memory.invalid",
						apiKey: "synthetic-fixture-not-a-credential",
						models: [
							{
								id: "controlled",
								name: "Fixture",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 1024,
							},
						],
						streamSimple(model, context) {
							requests.push(structuredClone(context));
							const call: ToolCall | undefined =
								requests.length === 1
									? { type: "toolCall", id: "fixture-call", name: "fixture_step", arguments: {} }
									: memoryCalls.shift();
							const message: AssistantMessage = {
								role: "assistant",
								api: model.api,
								provider: model.provider,
								model: model.id,
								timestamp: Date.now(),
								content: call ? [call] : [{ type: "text", text: "Controlled reply." }],
								stopReason: call ? "toolUse" : "stop",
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
							stream.push({ type: "done", reason: call ? "toolUse" : "stop", message });
							stream.end();
							return stream;
						},
					});
				},
			],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		({ session } = await createAgentSession({
			cwd: root,
			agentDir,
			modelRuntime,
			settingsManager,
			resourceLoader: loader,
			sessionManager: manager,
			tools: toolNames,
		}));
		await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
		const model = modelRuntime.getModel("memory-proactive-fixture", "controlled");
		assert.ok(model);
		await session.setModel(model);
		session.setActiveToolsByName(toolNames);
		await session.prompt(recallText);
		const textOf = (message: TranscriptContext["messages"][number]) =>
			"content" in message
				? typeof message.content === "string"
					? message.content
					: message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n")
				: "";
		const noticeTexts = (request: TranscriptContext) =>
			request.messages.map(textOf).filter((text) => text.includes("Memory notice."));
		assert.ok(
			requests.length >= 3,
			JSON.stringify({
				errors,
				requests: requests.map((request) =>
					request.messages.map((message) => ({ role: message.role, text: textOf(message).slice(0, 200) })),
				),
			}),
		);
		const firstNotice = noticeTexts(requests[0]);
		assert.equal(firstNotice.length, 1);
		assert.match(firstNotice[0], /Memory candidate/);
		assert.doesNotMatch(JSON.stringify(requests[0]), /durable plain words|short paragraphs/);
		const firstSystem = requests[0].messages[0];
		assert.equal(firstSystem?.role, "system");
		assert.ok(firstSystem.toolsAdded?.some(({ name }) => name === "fixture_step"));
		for (const request of requests.slice(1)) {
			assert.equal(noticeTexts(request)[0], firstNotice[0]);
			assert.deepEqual(request.messages[0], firstSystem);
			const resultIndex = request.messages.findIndex(
				(message) => message.role === "toolResult" && message.toolCallId === "fixture-call",
			);
			assert.ok(resultIndex > 0);
			const call = request.messages[resultIndex - 1];
			assert.equal(call.role, "assistant");
			assert.ok(call.content.some((part) => part.type === "toolCall" && part.id === "fixture-call"));
		}
		for (const input of [recallText, "I prefer durable plain words", "From now on use short paragraphs"]) {
			const request = requests.find((request) => request.messages.some((message) => textOf(message) === input));
			assert.ok(request);
			const index = request.messages.findIndex((message) => textOf(message) === input);
			assert.match(textOf(request.messages[index + 1]), /Memory notice\./);
		}
		const entries = manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "memory_notice");
		assert.equal(entries.length, 3);
		assert.doesNotMatch(JSON.stringify(entries), /durable plain words|short paragraphs/);
		const beforeHandled = requests.length;
		await session.prompt("I prefer scoped evidence");
		assert.equal(requests.length, beforeHandled);
		await session.prompt("/fixture-reuse");
		assert.ok(requests.at(-1)?.messages.some((message) => textOf(message) === "I prefer scoped evidence"));
		await session.prompt("I prefer transformed evidence");
		assert.ok(requests.at(-1)?.messages.some((message) => textOf(message) === "Transformed fixture input"));
		await session.prompt("/fixture-transformed");
		assert.ok(requests.at(-1)?.messages.some((message) => textOf(message) === "I prefer transformed evidence"));
		await session.prompt("/unknown-template I prefer expanded text");
		assert.equal(
			manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "memory_notice").length,
			3,
		);
		writeRecall(corpus, "Changed source permits another recall.");
		await session.sendCustomMessage(
			{ customType: "fixture-task", content: `${recallText}. I prefer carried text`, display: false },
			{ triggerTurn: true },
		);
		const customNotices = noticeTexts(requests.at(-1) as TranscriptContext);
		assert.match(customNotices.at(-1) as string, /Source class: custom task/);
		assert.doesNotMatch(customNotices.at(-1) as string, /Memory check:/);
		writeRecall(corpus, "Changed source permits recall from a long brief.");
		const brief = `${recallText}. From now on I prefer long briefs.\n${"Unrelated filler words. ".repeat(120)}${recallText}.`;
		await session.prompt(brief);
		const briefRequest = requests.at(-1) as TranscriptContext;
		const briefIndex = briefRequest.messages.findIndex((message) => textOf(message) === brief);
		assert.ok(briefIndex >= 0);
		assert.match(textOf(briefRequest.messages[briefIndex + 1]), /^Memory notice\.[\s\S]*Memory candidate/);
		assert.doesNotMatch(textOf(briefRequest.messages[briefIndex + 1]), /Memory check/);

		const sourceSlug = recallText.replaceAll(" ", "-");
		const sourceDetail = "The fixture uses a second calibration point at dusk.";
		writeRecall(corpus, sourceDetail);
		const source = readFileSync(join(corpus, `${sourceSlug}.md`), "utf8");
		const sourceDigest = createHash("sha256").update(source).digest("hex");
		const toolText = (request: TranscriptContext, id: string, name: string): string => {
			const result = request.messages.find((message) => message.role === "toolResult" && message.toolCallId === id);
			assert.ok(result?.role === "toolResult", `No provider-visible result for ${name}`);
			assert.equal(result.toolName, name);
			assert.equal(result.isError, false, textOf(result));
			return textOf(result);
		};
		const recallInput = `What do we know about ${recallText}?`;
		const recallStart = requests.length;
		memoryCalls.push({
			type: "toolCall",
			id: "recall-source",
			name: "memory_read",
			arguments: { slug: sourceSlug, digest: sourceDigest },
		});
		await session.prompt(recallInput, { source: "rpc" });
		assert.equal(requests.length, recallStart + 2);
		const recallRequest = requests[recallStart];
		const recallSystem = getCurrentSystemMessage(recallRequest.messages);
		assert.ok(recallSystem);
		assert.match(
			recallSystem.sections?.memory_index ?? "",
			/portable-amber-cobalt-quartz-violet-cedar: Portable amber cobalt quartz violet cedar/,
		);
		assert.match(getSystemMessageText(recallSystem), /<memory_index>/);
		assert.doesNotMatch(JSON.stringify(recallRequest), /second calibration point at dusk/);
		const recallIndex = recallRequest.messages.findIndex(
			(message) => message.role === "user" && textOf(message) === recallInput,
		);
		assert.ok(recallIndex >= 0);
		const recallNotice = textOf(recallRequest.messages[recallIndex + 1]);
		assert.match(recallNotice, /^Memory notice\.[\s\S]*Memory candidate/);
		assert.ok(recallNotice.includes(sourceSlug) && recallNotice.includes(sourceDigest));
		const read = JSON.parse(toolText(requests[recallStart + 1], "recall-source", "memory_read"));
		assert.equal(read.content, source);
		assert.equal(read.digest, sourceDigest);

		const statement = "From now on I prefer specimen labels in sentence case.";
		const note = {
			slug: "specimen-labels",
			title: "Specimen labels",
			tags: ["specimen"],
			summary: "Use sentence case on specimen labels.",
			details: statement,
			sources: `Synthetic RPC input: ${statement}`,
			verified: true,
			reviewPolicy: "on-change",
		};
		const notePath = join(corpus, `${note.slug}.md`);
		assert.equal(existsSync(notePath), false);
		const storeStart = requests.length;
		memoryCalls.push(
			{ type: "toolCall", id: "store-fact", name: "memory_write", arguments: note },
			{ type: "toolCall", id: "read-fact", name: "memory_read", arguments: { slug: note.slug } },
		);
		await session.prompt(statement, { source: "rpc" });
		assert.equal(requests.length, storeStart + 3);
		const storageRequest = requests[storeStart];
		const statementIndex = storageRequest.messages.findIndex(
			(message) => message.role === "user" && textOf(message) === statement,
		);
		assert.ok(statementIndex >= 0);
		const storageNotice = textOf(storageRequest.messages[statementIndex + 1]);
		assert.match(storageNotice, /^Memory notice\. Source class: direct rpc input\./);
		assert.match(storageNotice, /Memory check:/);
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
		const readback = JSON.parse(toolText(requests[storeStart + 2], "read-fact", "memory_read"));
		assert.equal(readback.content, saved);
		assert.equal(readback.digest, createHash("sha256").update(saved).digest("hex"));

		process.env.PI_MEMORY_PROACTIVE = "false";
		delete process.env.PI_MEMORY_DIR;
		await session.prompt("I prefer no notices here");
		assert.equal(noticeTexts(requests.at(-1) as TranscriptContext).length, 0);
		assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Memory is unavailable/);
		assert.deepEqual(errors, []);
	} finally {
		await session?.dispose();
		if (oldDir === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = oldDir;
		if (oldSwitch === undefined) delete process.env.PI_MEMORY_PROACTIVE;
		else process.env.PI_MEMORY_PROACTIVE = oldSwitch;
		rmSync(root, { recursive: true, force: true });
	}
});
