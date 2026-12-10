import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import { type MarkdownHost, markdownContribution } from "./durable.ts";
import { createNativeReadTool, READ_PAGE_BYTES, type ReadInput, readStored, readText } from "./read.ts";
import { digest, MarkdownStore } from "./store.ts";

test("a native agent reads an exact revision and recovers from a stale update through the model tools", {
	timeout: 20000,
}, async () => {
	const root = await mkdtemp(join(tmpdir(), "markdown-native-read-"));
	const previous = {
		dir: process.env.PI_MARKDOWN_DIR,
		app: process.env.PI_MARKDOWN_APP,
		file: process.env.PI_HARNESS_FILE,
	};
	process.env.PI_MARKDOWN_DIR = join(root, "documents");
	process.env.PI_MARKDOWN_APP = join(root, "missing.app");
	process.env.PI_HARNESS_FILE = join(root, "harness.json");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = Durable.createRegistry();
	const harness = await Durable.Harness.open(new Durable.MemoryStorage(), { models, registry }, context);
	const disposers: (() => void | Promise<void>)[] = [];
	try {
		const host: MarkdownHost = {
			durable: Durable,
			agentDir: root,
			cwd: root,
			storageId: "synthetic",
			harness,
			onClose: (callback) => disposers.push(callback),
		};
		const extension = markdownContribution(
			fileURLToPath(new URL("./index.ts", import.meta.url)),
			createEventBus(),
			() => {},
		).create(host);
		assert.deepEqual(
			extension.tools?.map((tool) => [tool.name, tool.replay]),
			[
				["markdown_brief", "safe"],
				["markdown_publish", "safe"],
				["markdown_read", "safe"],
				["markdown_live", "safe"],
			],
		);
		registry.install(extension);
		const conversation = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		const store = new MarkdownStore(process.env.PI_MARKDOWN_DIR);
		const document = (
			await store.create({
				title: "Plan",
				source: "# Plan\n\nFirst.\n",
				contentOrigin: { kind: "tool", capturedAt: new Date().toISOString() },
			})
		).document.id;
		await store.update(document, 1, {
			title: "Plan",
			source: "# Plan\n\nSecond.\n",
			contentOrigin: { kind: "tool", capturedAt: new Date().toISOString() },
		});
		const identity = await store.identity();
		assert.ok(identity);
		const results = async () =>
			(await conversation.entries({}, 100, undefined, context)).items
				.filter((entry) => Durable.ToolResultEntry.is(entry))
				.sort((a, b) => Number(a.id) - Number(b.id))
				.map((entry) => {
					const model = entry.model?.[0];
					return model?.role === "toolResult"
						? { isError: model.isError, parts: model.content.map((part) => (part.type === "text" ? part.text : "")) }
						: undefined;
				});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("markdown_read", { query: "plan" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(
				fauxToolCall("markdown_publish", { title: "Plan", text: "# Plan\n\nStale.\n", document, expectedRevision: 1 }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxToolCall("markdown_read", { document, revision: 2 }), { stopReason: "toolUse" }),
			fauxAssistantMessage(
				fauxToolCall("markdown_publish", {
					title: "Plan",
					text: "# Plan\n\nSecond.\n\nThird.\n",
					document,
					expectedRevision: 2,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				fauxToolCall("markdown_read", {
					proof: {
						base: {
							storeId: identity.storeId,
							document,
							revision: 1,
							digest: digest("# Plan\n\nFirst.\n"),
						},
						appliedDigest: digest("# Plan\n\nSecond.\n"),
					},
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Corrected."),
		]);
		assert.equal(
			(await (await conversation.submit({ type: "input", content: "Correct the plan." }, context)).wait(context))
				.status,
			"done",
		);
		const [find, stale, read, update, proof] = await results();
		assert.match(
			find?.parts[0] ?? "",
			new RegExp(`^Published document matches "plan"\\.\\n${document} · revision 2 · `, "u"),
		);
		assert.equal(stale?.isError, true);
		assert.match(
			stale?.parts.join("") ?? "",
			/Revision 2 \(sha256:[a-f0-9]{64}\) is current\. Read it with markdown_read/u,
		);
		assert.equal(read?.isError, false);
		assert.equal(read?.parts.length, 2);
		assert.equal(read?.parts[1], "# Plan\n\nSecond.\n");
		assert.match(
			read?.parts[0] ?? "",
			/To correct it, publish with document md-[a-f0-9]{20} and expectedRevision 2\./u,
		);
		assert.equal(update?.isError, false);
		assert.equal(proof?.isError, false);
		assert.equal(proof?.parts.length, 1);
		assert.match(
			proof?.parts[0] ?? "",
			new RegExp(`^Exact source confirmed in ${document} revision 2 .*Observed head: 3`, "u"),
		);
		const current = await store.get(document);
		assert.equal(current.revision.revision, 3);
		assert.equal(current.source, "# Plan\n\nSecond.\n\nThird.\n");
	} finally {
		for (const dispose of disposers) await dispose();
		await harness.close(context);
		for (const [key, value] of Object.entries({
			PI_MARKDOWN_DIR: previous.dir,
			PI_MARKDOWN_APP: previous.app,
			PI_HARNESS_FILE: previous.file,
		})) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(root, { recursive: true, force: true });
	}
});

for (const [name, source] of [
	["a page filled with newlines", `${"\n".repeat(READ_PAGE_BYTES - 1)}x`],
	["multiple pages with Unicode boundaries", `${"a".repeat(READ_PAGE_BYTES - 1)}🦘${"b\n".repeat(READ_PAGE_BYTES)}end`],
])
	test(`native stored reads retain exact headers and source for ${name}`, { timeout: 20000 }, async () => {
		const root = await mkdtemp(join(tmpdir(), "markdown-native-page-"));
		const store = new MarkdownStore(root);
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const registry = Durable.createRegistry();
		registry.install(Durable.defineExtension({ name: "markdown", tools: [createNativeReadTool(Durable, { store })] }));
		const harness = await Durable.Harness.open(new Durable.MemoryStorage(), { models, registry }, context);
		try {
			const saved = await store.create({
				title: "Exact source",
				source,
				contentOrigin: { kind: "tool", capturedAt: new Date().toISOString() },
			});
			const inputs: ReadInput[] = [];
			const expected: { header: string; source?: string }[] = [];
			let offset: number | null = 0;
			do {
				const input: ReadInput = { document: saved.document.id, revision: 1, offset };
				const page = await readStored(store, input);
				assert.ok(page.ok && page.op === "read");
				inputs.push(input);
				expected.push(readText(page));
				offset = page.nextOffset;
			} while (offset !== null);
			const conversation = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
			faux.setResponses([
				...inputs.map((input) => fauxAssistantMessage(fauxToolCall("markdown_read", input), { stopReason: "toolUse" })),
				fauxAssistantMessage("Read complete."),
			]);
			assert.equal(
				(await (await conversation.submit({ type: "input", content: "Read every exact page." }, context)).wait(context))
					.status,
				"done",
			);
			const entries = (await conversation.entries({}, 100, undefined, context)).items
				.filter(Durable.ToolResultEntry.is)
				.sort((a, b) => Number(a.id) - Number(b.id));
			assert.equal(entries.length, expected.length);
			let acquired = "";
			for (const [index, entry] of entries.entries()) {
				assert.deepEqual(entry.data.diagnostics, []);
				const message = entry.model?.[0];
				assert.ok(message?.role === "toolResult" && !message.isError);
				assert.deepEqual(message.content, [
					{ type: "text", text: expected[index].header },
					{ type: "text", text: expected[index].source },
				]);
				acquired += expected[index].source;
			}
			assert.ok(acquired === source, "the model-visible pages retain the complete source");
		} finally {
			await harness.close(context);
			await rm(root, { recursive: true, force: true });
		}
	});
