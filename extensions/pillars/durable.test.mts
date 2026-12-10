import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	AssistantMessage,
	FauxResponseStep,
	SimpleStreamOptions,
	ToolResultMessage,
	Usage,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createEventBus, VERSION } from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { compile, obj } from "@earendil-works/pi-schema";
import { type Cell, zero } from "./capacity.ts";
import { Collector, utcDay } from "./collector.ts";
import { FRAME_CHECK, JUDGMENT_REQUEST_MESSAGE } from "./commands.ts";
import { draftAssessment, MAX_DRAFT_CHARACTERS, READING_SYSTEM_PROMPT, type Reading } from "./draft.ts";
import { type DurableContributionHost, pillarsDurableContribution } from "./durable.ts";
import { PAGE_ROWS } from "./readback.ts";
import { publishSettings, type SettingsBus, type SettingsPublication } from "./settings.ts";
import { PillarsStore } from "./store.ts";

const ENTRY_SOURCE = fileURLToPath(new URL("./index.ts", import.meta.url));
const LEAD_TEXT = "heuristic-proof-burden: the draft ships the change without the check it names.";
const LEADS: Reading = { status: "read", leads: LEAD_TEXT };

function plainText(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content)
		? content
				.map((block: { type?: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : ""))
				.join("")
		: "";
}

/** The fresh reading: one request whose leading system message is the reading prompt and holds no conversation. */
function readingStep(draft: string, request: string | ((body: string) => void)) {
	return (context: { messages: readonly { role: string; content: unknown; toolsAdded?: readonly unknown[] }[] }) => {
		assert.deepEqual(
			context.messages.map((message) => message.role),
			["system", "user"],
		);
		assert.equal(plainText(context.messages[0].content), READING_SYSTEM_PROMPT);
		assert.ok(!context.messages[0].toolsAdded?.length, "the reading offers no tools");
		const body = plainText(context.messages[1].content);
		if (typeof request === "string") {
			assert.ok(
				body.includes(
					`Most recent user-role input (possible request; authorship unverified):\n\n${JSON.stringify(request)}`,
				),
				body.slice(0, 400),
			);
		} else request(body);
		assert.ok(body.includes(`Draft (agent-authored):\n\n${draft}`));
		assert.ok(body.includes("Pillars inventory:\n\n# Inventory"));
		return fauxAssistantMessage(LEAD_TEXT);
	};
}

interface Fixture {
	root: string;
	corpus: string;
	store: string;
}

interface TestScope {
	after(fn: () => void | Promise<void>): void;
}

async function makeFixture(t: TestScope): Promise<Fixture> {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pillars-durable-test-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const corpus = join(root, "corpus");
	await mkdir(corpus, { recursive: true });
	await writeFile(
		join(corpus, "README.md"),
		"# Inventory\n\n- [Governance](GOVERNANCE.md)\n- [Principle one](principle-one.md)\n",
	);
	await writeFile(join(corpus, "GOVERNANCE.md"), "# Governance\n\nRead the matching body.\n");
	await writeFile(join(corpus, "principle-one.md"), "# Principle one\n\nChecked evidence.\n");
	return { root, corpus, store: join(root, "store") };
}

function useFixtureEnvironment(t: TestScope, fixture: Fixture): void {
	const previous = {
		corpus: process.env.PI_PILLARS_CORPUS,
		dir: process.env.PI_PILLARS_DIR,
		collect: process.env.PI_PILLARS_COLLECT,
	};
	process.env.PI_PILLARS_CORPUS = fixture.corpus;
	process.env.PI_PILLARS_DIR = fixture.store;
	process.env.PI_PILLARS_COLLECT = "1";
	t.after(() => {
		for (const [key, value] of [
			["PI_PILLARS_CORPUS", previous.corpus],
			["PI_PILLARS_DIR", previous.dir],
			["PI_PILLARS_COLLECT", previous.collect],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

function testHost(durable: typeof Durable, fixture: Fixture, harness: Durable.Harness, signal: AbortSignal) {
	const disposers: Array<() => void | Promise<void>> = [];
	const host: DurableContributionHost = {
		durable,
		services: {} as DurableContributionHost["services"],
		cwd: fixture.corpus,
		agentDir: join(fixture.root, "agent"),
		storageId: "pillars-durable-test",
		harness,
		signal,
		onClose(dispose) {
			disposers.push(dispose);
		},
		inventory: { contributions: [{ name: "pillars", source: ENTRY_SOURCE, commands: [] }], ordinaryOnly: [] },
	};
	return {
		host,
		async closeAll(): Promise<void> {
			for (const dispose of [...disposers].reverse()) await dispose();
		},
	};
}

/** Open the host's Harness first, then install the contribution, matching the host bootstrap. */
async function openContribution(
	fixture: Fixture,
	options: {
		readonly storage?: Durable.Storage;
		readonly extra?: readonly Durable.Extension[];
		readonly publisher?: Parameters<typeof pillarsDurableContribution>[1];
		readonly reading?: (options: SimpleStreamOptions | undefined) => AssistantMessage;
	} = {},
) {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	if (options.reading !== undefined) {
		const reading = options.reading;
		models.completeSimple = async (_model, _context, request) => reading(request);
	}
	const registry = Durable.createRegistry();
	registry.install(CodingTools);
	for (const extra of options.extra ?? []) registry.install(extra);
	const reports: unknown[] = [];
	const harness = await Durable.Harness.open(
		options.storage ?? new Durable.MemoryStorage(),
		{
			models,
			registry,
			onReport: (error) => reports.push(error),
			settings: { compaction: { enabled: false }, retry: { enabled: false } },
			env: () => new NodeExecutionEnv({ cwd: fixture.corpus }),
		},
		BACKGROUND_CONTEXT,
	);
	const controller = new AbortController();
	const { host, closeAll } = testHost(Durable, fixture, harness, controller.signal);
	const bus = createEventBus();
	const publisher = options.publisher ?? {
		bus,
		stopFactory: publishSettings(bus, { agentDir: host.agentDir }),
	};
	const contribution = pillarsDurableContribution(ENTRY_SOURCE, publisher);
	const extension = await contribution.create(host);
	const publications = captureSettings(publisher.bus);
	try {
		assert.equal(publications.snapshots().length, 1);
	} finally {
		publications.dispose();
	}
	registry.install(extension);
	const root = await harness.root(BACKGROUND_CONTEXT, {
		agent: { model: { provider: faux.provider.id, modelId: "faux-1" }, modelTools: { add: extension.tools ?? [] } },
	});
	return { faux, harness, root, host, closeAll, controller, contribution, extension, registry, reports };
}

function toolResults(messages: readonly { role: string }[]): ToolResultMessage[] {
	return messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
}

function textOf(message: ToolResultMessage): string {
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function detailsSchema(message: ToolResultMessage): string | undefined {
	return (message.details as { schema?: string } | undefined)?.schema;
}

function aborted(signal: AbortSignal | undefined): Promise<void> {
	if (signal === undefined) return new Promise(() => {});
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

/** Wrap one tool so its first execution blocks after intent until the harness closes. */
function blockingExtension(sourceTool: Durable.ToolRegistration) {
	let blockNext = true;
	const state = { entered: 0, blocked: 0, executed: 0 };
	let release!: () => void;
	const started = new Promise<void>((resolve) => {
		release = resolve;
	});
	const extension = Durable.defineExtension({
		name: "pillars-test-blocker",
		wraps: [
			Durable.wrapTool(sourceTool, (tool) => ({
				...tool,
				execute: async (args, api, context) => {
					state.entered += 1;
					if (blockNext) {
						blockNext = false;
						state.blocked += 1;
						release();
						await aborted(context.abortSignal);
						return {};
					}
					state.executed += 1;
					return tool.execute(args, api, context);
				},
			})),
		],
	});
	return { extension, started, state };
}

async function storedCells(store: string) {
	const snapshot = await new PillarsStore(store).capture(utcDay());
	return Object.values(snapshot.shards).flatMap((shard) => shard.cells);
}

function sumCounter(
	cells: Awaited<ReturnType<typeof storedCells>>,
	counter: "readRequests" | "readResults" | "bodyVerifiedAtObservation",
): number {
	return cells.reduce((total, cell) => total + cell.counters[counter], 0);
}

test("native settings replace the factory snapshot with the host agent directory", async (t) => {
	const fixture = await makeFixture(t);
	const keys = ["PI_PILLARS_CORPUS", "PI_PILLARS_DIR", "PI_PILLARS_COLLECT", "PI_HARNESS_FILE"] as const;
	const previous = keys.map((key) => [key, process.env[key]] as const);
	for (const key of keys) delete process.env[key];
	t.after(() => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const nativeDir = join(fixture.root, "agent");
	const factoryDir = join(fixture.root, "factory-agent");
	await mkdir(nativeDir);
	await mkdir(factoryDir);
	await writeFile(
		join(factoryDir, "harness.json"),
		JSON.stringify({ version: 1, pillars: { corpus: join(fixture.root, "absent"), collect: true } }),
	);
	await writeFile(
		join(nativeDir, "harness.json"),
		JSON.stringify({ version: 1, pillars: { corpus: fixture.corpus, collect: false } }),
	);
	const bus = createEventBus();
	const collected = captureSettings(bus);
	const stopFactory = publishSettings(bus, { agentDir: factoryDir, env: {} });
	assert.equal(collected.snapshots()[0].source.path, join(factoryDir, "harness.json"));
	const opened = await openContribution(fixture, { publisher: { bus, stopFactory } });
	try {
		collected.refresh();
		const snapshots = collected.snapshots();
		assert.equal(snapshots.length, 1);
		assert.equal(snapshots[0].source.path, join(nativeDir, "harness.json"));
		assert.equal(snapshots[0].records.find((record) => record.key === "dir")?.value, join(nativeDir, "pillars"));
		assert.equal(snapshots[0].records.find((record) => record.key === "corpus")?.value, fixture.corpus);
		opened.faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("pillars", { resource: "principle-one" }), fauxToolCall("pillars_usage", {})],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Consulted."),
		]);
		const result = await (await opened.root.submit({ type: "input", content: "Consult." }, BACKGROUND_CONTEXT)).wait(
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.status, "done");
		const results = toolResults((await opened.root.context(BACKGROUND_CONTEXT)).messages);
		assert.ok(results.some((message) => detailsSchema(message) === "pillars-source"));
		const usage = results.find((message) => detailsSchema(message) === "pillars-usage-response");
		assert.ok(usage);
		assert.equal(JSON.parse(textOf(usage)).enabled, false);
		await opened.closeAll();
		collected.refresh();
		assert.deepEqual(collected.snapshots(), []);
	} finally {
		opened.controller.abort();
		await opened.harness.close(BACKGROUND_CONTEXT);
		stopFactory();
		collected.dispose();
	}
});

test("native lookups refresh the selected corpus; a replacement host uses the new selection", async (t) => {
	const original = await makeFixture(t);
	useFixtureEnvironment(t, original);
	const replacement = await makeFixture(t);
	const first = await openContribution(original);
	async function source(opened: typeof first, resource: string) {
		opened.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("pillars", { resource })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Consulted."),
		]);
		const run = await opened.root.submit({ type: "input", content: `Consult ${resource}.` }, BACKGROUND_CONTEXT);
		assert.equal((await run.wait(BACKGROUND_CONTEXT)).status, "done");
		const result = toolResults((await opened.root.context(BACKGROUND_CONTEXT)).messages).at(-1);
		assert.ok(result);
		return JSON.parse(textOf(result));
	}
	async function close(opened: typeof first) {
		await opened.closeAll();
		opened.controller.abort();
		await opened.harness.close(BACKGROUND_CONTEXT);
	}
	try {
		assert.equal((await source(first, "principle-one")).resource, "principle-one");
		await rename(join(original.corpus, "principle-one.md"), join(original.corpus, "principle-two.md"));
		await writeFile(join(original.corpus, "README.md"), "# Inventory\n[Principle two](principle-two.md)\n");
		process.env.PI_PILLARS_CORPUS = replacement.corpus;
		assert.equal((await source(first, "principle-two")).resource, "principle-two");
		assert.equal((await source(first, "principle-one")).code, "invalid_input");
	} finally {
		await close(first);
	}
	const second = await openContribution(replacement);
	try {
		assert.equal((await source(second, "principle-one")).resource, "principle-one");
		assert.equal((await source(second, "principle-two")).code, "invalid_input");
	} finally {
		await close(second);
	}
});

test("a Durable observation fault does not change the source tool result", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const opened = await openContribution(fixture);
	try {
		const admit = t.mock.method(Collector.prototype, "admit", () => {
			throw new Error("Test observation fault");
		});
		opened.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("pillars", { resource: "principle-one" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Consulted."),
		]);
		const submission = await opened.root.submit({ type: "input", content: "Consult." }, BACKGROUND_CONTEXT);
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
		const [result] = toolResults((await opened.root.context(BACKGROUND_CONTEXT)).messages);
		assert.ok(result);
		assert.equal(result.isError, false);
		assert.equal(detailsSchema(result), "pillars-source");
		assert.equal(JSON.parse(textOf(result)).text, "# Principle one\n\nChecked evidence.\n");
		assert.equal(admit.mock.callCount(), 2);
		assert.equal(opened.reports.length, 0);
	} finally {
		await opened.closeAll();
		opened.controller.abort();
		await opened.harness.close(BACKGROUND_CONTEXT);
	}
});

test("Durable usage captures belong to the conversation that started them", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const day = utcDay();
	const cells: Cell[] = Array.from({ length: PAGE_ROWS + 1 }, (_, index) => ({
		day,
		observationStage: "tool_request",
		resourceClass: "entry",
		resourceId: `principle-${index}`,
		model: "test/model",
		reasoning: "high",
		referenceBodyDigest: "a".repeat(64),
		observerVersion: "1.0.0",
		piVersion: "1.0.0",
		counters: { ...zero(), readRequests: 1 },
	}));
	assert.equal(
		await new PillarsStore(fixture.store).commit({ owner: "a".repeat(32), seq: 1, day, cells }, day),
		"committed",
	);
	const opened = await openContribution(fixture);
	t.after(async () => {
		await opened.closeAll();
		await opened.harness.close(BACKGROUND_CONTEXT);
	});
	const other = await opened.harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: {
				model: { provider: opened.faux.provider.id, modelId: "faux-1" },
				modelTools: { add: opened.extension.tools ?? [] },
			},
		},
		BACKGROUND_CONTEXT,
	);
	const call = async (conversation: Durable.Conversation, args: { cursor?: string }) => {
		const id = `usage-${conversation.id}-${args.cursor ?? "first"}`;
		opened.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("pillars_usage", args, { id }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Read."),
		]);
		const submission = await conversation.submit({ type: "input", content: "Read usage." }, BACKGROUND_CONTEXT);
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
		const result = toolResults((await conversation.context(BACKGROUND_CONTEXT)).messages).find(
			(message) => message.toolCallId === id,
		);
		assert.ok(result);
		return JSON.parse(textOf(result));
	};
	const first = await call(opened.root, {});
	const cursor = first.pagination?.nextCursor;
	assert.equal(typeof cursor, "string");
	assert.equal((await call(other, {})).pagination?.pageNumber, 1);
	assert.equal((await call(opened.root, { cursor })).pagination?.pageNumber, 2);
	assert.equal((await call(other, { cursor })).code, "cursor_invalid");
});

test("usage failures retain diagnostics through model, script and direct native calls", {
	timeout: 30000,
}, async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
	t.after(() => sandbox.close());
	const direct: Durable.NestedToolExecutionResult[] = [];
	const probe = Durable.defineExtension({
		name: "usage-result-probe",
		tools: [
			Durable.defineTool({
				name: "usage-probe",
				description: "Read the retained usage result.",
				parameters: obj({}, { open: false }),
				async execute(_args, api, context) {
					direct.push(await api.executeTool("pillars_usage", {}, context));
					return { output: [{ type: "text", text: "Direct result retained." }] };
				},
			}),
		],
	});
	const opened = await openContribution(fixture, {
		extra: [createCodemodeExtension({ sandbox, models: false }), probe],
	});
	t.after(() => opened.controller.abort());
	const call = async (name: string, args: Durable.JsonObject) => {
		opened.faux.setResponses([
			fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }),
			fauxAssistantMessage("Synthetic usage checked."),
		]);
		const settled = await (
			await opened.root.submit({ type: "input", content: "Read access evidence." }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.equal(settled.status, "done");
		const message = toolResults((await opened.root.context(BACKGROUND_CONTEXT)).messages).at(-1);
		assert.ok(message);
		return message;
	};
	try {
		await writeFile(fixture.store, "Unreadable synthetic aggregate root.");
		try {
			const unreadable = await call("pillars_usage", {});
			const diagnostic = textOf(unreadable);
			assert.equal(unreadable.isError, true);
			assert.match(diagnostic, /"kind":"error".*"code":"store_unreadable"/);
			assert.partialDeepStrictEqual(unreadable.details, JSON.parse(diagnostic));
			const caught = await call("codemode", {
				code: 'try { await tools.pillars_usage({}); throw new Error("expected rejection"); } catch (error) { if (JSON.parse(error.message).code !== "store_unreadable") throw error; text(error.message); }',
			});
			assert.equal(caught.isError, false, textOf(caught));
			assert.ok(textOf(caught).includes(diagnostic));
			const uncaught = await call("codemode", { code: "await tools.pillars_usage({});" });
			assert.equal(uncaught.isError, true);
			assert.ok(textOf(uncaught).includes(diagnostic));
			const outer = await call("usage-probe", {});
			assert.equal(outer.isError, false);
			assert.equal(direct.length, 1);
			assert.equal(direct[0].isError, true);
			assert.equal(direct[0].structuredOutput, diagnostic);
			assert.deepEqual(direct[0].details, unreadable.details);
			assert.equal("output" in direct[0], false);
		} finally {
			await rm(fixture.store, { force: true });
		}
		assert.deepEqual(opened.reports, []);
	} finally {
		await opened.harness.close(BACKGROUND_CONTEXT);
		await opened.closeAll();
	}
});

test("a model-issued call reaches each tool and both declare safe replay", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const opened = await openContribution(fixture);
	t.after(() => opened.controller.abort());
	const { faux, harness, root } = opened;
	try {
		const tools = opened.extension.tools ?? [];
		assert.equal(tools.find((tool) => tool.name === "pillars")?.replay, "safe");
		assert.equal(tools.find((tool) => tool.name === "pillars_usage")?.replay, "safe");
		assert.equal(tools.find((tool) => tool.name === "pillars")?.structuredOutputSchema, undefined);
		assert.equal(tools.find((tool) => tool.name === "pillars_usage")?.structuredOutputSchema, undefined);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("pillars", { resource: "principle-one" }, { id: "source-call" }),
					fauxToolCall("pillars_usage", {}, { id: "usage-call" }),
					fauxToolCall("read", { path: "principle-one.md" }, { id: "read-call" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Consulted."),
		]);
		const settled = await (
			await root.submit({ type: "input", content: "Consult the corpus." }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.equal(settled.status, "done");
		const results = toolResults((await root.context(BACKGROUND_CONTEXT)).messages);
		assert.equal(results.length, 3);
		const source = results.find((result) => result.toolCallId === "source-call");
		assert.ok(source);
		const page = JSON.parse(textOf(source));
		assert.equal(page.schema, "pillars-source");
		assert.equal(page.resource, "principle-one");
		assert.equal(detailsSchema(source), "pillars-source");
		assert.equal((source.details as { structuredContent?: unknown }).structuredContent, undefined);
		const usage = results.find((result) => result.toolCallId === "usage-call");
		assert.ok(usage);
		assert.equal(JSON.parse(textOf(usage)).view, "overview");
		assert.equal(detailsSchema(usage), "pillars-usage-response");
		const read = results.find((result) => result.toolCallId === "read-call");
		assert.ok(read);
		assert.match(textOf(read), /Checked evidence/u);
		const system = (await root.context(BACKGROUND_CONTEXT)).messages.find(
			(message) => message.role === "system" && typeof message.sections?.pillars === "string",
		);
		assert.ok(system?.role === "system" && system.sections?.pillars?.length);
		assert.equal(
			results.some((result) => textOf(result).includes("<harness>")),
			false,
			"a call without a draft delivers no assessment diagnostic",
		);
		const resolved = await root.agent(BACKGROUND_CONTEXT);
		const cells = await storedCells(fixture.store);
		assert.equal(sumCounter(cells, "readRequests"), 2);
		assert.equal(sumCounter(cells, "readResults"), 2);
		assert.equal(sumCounter(cells, "bodyVerifiedAtObservation"), 2);
		assert.ok(cells.every((cell) => cell.piVersion === VERSION));
		assert.equal(resolved.model?.provider, faux.provider.id);
		assert.ok(cells.every((cell) => cell.model === `${resolved.model?.provider}/${resolved.model?.modelId}`));
		assert.ok(cells.every((cell) => cell.reasoning === resolved.thinkingLevel));
		assert.notEqual(resolved.thinkingLevel, "unknown");
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("native draft semantic errors pass the schema and retain specific handler messages", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const { faux, harness, root, controller } = await openContribution(fixture);
	t.after(() => controller.abort());
	try {
		const tool = (await root.agent(BACKGROUND_CONTEXT)).tools.find((entry) => entry.name === "pillars");
		assert.ok(tool);
		const parameters = tool.parameters as { properties: { draft: { minLength: number; maxLength: number } } };
		assert.equal(Object.hasOwn(parameters.properties.draft, "pattern"), false);
		assert.equal(parameters.properties.draft.minLength, 1);
		assert.equal(Object.hasOwn(parameters.properties.draft, "maxLength"), false);
		for (const draft of [" \n", "\ud800"]) assert.equal(compile(tool.parameters).check({ draft }), true);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("pillars", { draft: " \n" }, { id: "blank-draft" }),
					fauxToolCall("pillars", { draft: "\ud800" }, { id: "malformed-draft" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Stopped."),
		]);
		const settled = await (
			await root.submit({ type: "input", content: "Check draft validation." }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.equal(settled.status, "done");
		const results = toolResults((await root.context(BACKGROUND_CONTEXT)).messages);
		for (const [id, condition] of [
			["blank-draft", /blank text/],
			["malformed-draft", /malformed Unicode: unpaired surrogate/],
		] as const) {
			const result = results.find((entry) => entry.toolCallId === id);
			assert.ok(result);
			assert.equal(result.isError, true);
			assert.match(textOf(result), condition);
			assert.doesNotMatch(textOf(result), /must match pattern/);
		}
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("host-written settlements bypass corpus observation and draft assessment", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const opened = await openContribution(fixture);
	t.after(() => opened.controller.abort());
	try {
		const handlers = opened.extension.hooks?.find(
			(registration) => registration.task === Durable.ToolTask.definition.name,
		)?.handlers as Partial<Durable.ToolHooks>;
		assert.ok(handlers?.afterTool);
		for (const code of [
			"tool_unavailable",
			"invalid_arguments",
			"blocked",
			"interrupted",
			"restart_limit",
			"aborted",
			"abandoned",
		]) {
			const call = { type: "toolCall", name: "pillars", id: code, arguments: null } as unknown as Durable.ToolHookCall;
			assert.equal(
				await handlers.afterTool(
					call,
					{
						isError: true,
						diagnostics: [{ code, severity: "error", message: "Host settlement." }],
						details: { schema: "pillars-source" },
					},
					{ memo: async () => undefined } as unknown as Durable.HookApi,
					BACKGROUND_CONTEXT,
				),
				undefined,
			);
		}
		await opened.closeAll();
		assert.equal(sumCounter(await storedCells(fixture.store), "readResults"), 0);
		assert.deepEqual(opened.reports, []);
	} finally {
		await opened.harness.close(BACKGROUND_CONTEXT);
	}
});

test("Durable answers a repeat draft with a receipt while the fresh reading keeps the full inventory", {
	timeout: 30000,
}, async (t) => {
	const fixture = await makeFixture(t);
	const body = `# Inventory\n\n${"Inventory note. ".repeat(80)}\n[Example](principle-one.md)\n`;
	await writeFile(join(fixture.corpus, "README.md"), body);
	useFixtureEnvironment(t, fixture);
	const opened = await openContribution(fixture);
	t.after(() => opened.controller.abort());
	const { faux, harness, root } = opened;
	const call = async (id: string, args: Durable.JsonObject, steps: FauxResponseStep[]): Promise<ToolResultMessage> => {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("pillars", args, { id }), { stopReason: "toolUse" }),
			...steps,
		]);
		const submission = await root.submit({ type: "input", content: "Read the inventory." }, BACKGROUND_CONTEXT);
		assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
		const result = toolResults((await root.context(BACKGROUND_CONTEXT)).messages).find(
			(message) => message.toolCallId === id,
		);
		assert.ok(result);
		return result;
	};
	try {
		const firstMessage = await call("durable-first", {}, [fauxAssistantMessage("Read.")]);
		const first = JSON.parse(textOf(firstMessage).split("<harness>")[0]);
		assert.equal(first.text, body);
		const draftMessage = await call("durable-draft", { draft: "Check this proposal before delivery." }, [
			(context) => {
				const expected = JSON.stringify(`Pillars inventory:\n\n${body}`).slice(1, -1);
				assert.ok(JSON.stringify(context.messages).includes(expected), "the fresh reading sees the full body");
				return fauxAssistantMessage("One lead.");
			},
			fauxAssistantMessage("Draft assessed."),
		]);
		const draftText = textOf(draftMessage).split("<harness>")[0];
		assert.ok(!draftText.includes('"schema":"pillars-source"'), "the draft repeat is a plain receipt");
		assert.match(draftText, new RegExp(first.referenceBodyDigest));
		assert.match(textOf(draftMessage), /Pillars extension assessment task/u);
		assert.equal(opened.reports.length, 0);
	} finally {
		await opened.closeAll();
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("a draft returns one assessment diagnostic beside the unchanged source page", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const opened = await openContribution(fixture);
	t.after(() => opened.controller.abort());
	const { faux, harness, root } = opened;
	const draft = `Ship the change unchecked. ${"The report repeats this claim. ".repeat(300)}`;
	const provider = await harness.snapshot(Durable.ProviderDoc, root.id, BACKGROUND_CONTEXT);
	assert.ok(provider?.sessionId);
	try {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("pillars", { draft }, { id: "draft-call" })], {
				stopReason: "toolUse",
			}),
			(context, options) => {
				assert.equal(options?.cacheRetention, "none");
				assert.equal(options?.sessionId, provider?.sessionId);
				return readingStep(draft, "Check this plan.")(context);
			},
			fauxAssistantMessage("Corrected."),
		]);
		const settled = await (await root.submit({ type: "input", content: "Check this plan." }, BACKGROUND_CONTEXT)).wait(
			BACKGROUND_CONTEXT,
		);
		assert.equal(settled.status, "done");
		const [result] = toolResults((await root.context(BACKGROUND_CONTEXT)).messages);
		assert.equal(result.isError, false);
		const page = JSON.parse(textOf(result).split("<harness>")[0]);
		assert.equal(page.schema, "pillars-source");
		assert.equal(page.resource, "inventory");
		assert.match(textOf(result), /Pillars extension assessment task/u);
		assert.ok(textOf(result).includes(draftAssessment(draft, LEADS, "model")));
		assert.match(textOf(result), /the draft in your pillars call \(/u);
		assert.ok(textOf(result).includes(LEAD_TEXT));
		assert.equal(faux.state.callCount, 3, "one turn, one reading, one continuation");
		assert.match(textOf(result), /beginning "Ship the change unchecked\./u);
		assert.ok(!textOf(result).includes(draft), "the model-issued call already holds the draft");
		assert.equal(detailsSchema(result), "pillars-source");
		assert.ok(result.usage && result.usage.input > 0);
		assert.deepEqual((await harness.usage(BACKGROUND_CONTEXT)).tools.pillars, result.usage);
		assert.deepEqual((result.details as { reading?: unknown }).reading, {
			dispatch: "responded",
			outcome: "stop",
			provider: faux.provider.id,
			model: "faux-1",
		});
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

const PARTIAL_USAGE: Usage = {
	input: 231,
	output: 7,
	cacheRead: 2,
	cacheWrite: 1,
	cacheWrite1h: 1,
	reasoning: 4,
	totalTokens: 241,
	cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.031, totalFromProvider: true },
};

for (const [stopReason, marker, usage, dispatch] of [
	["error", true, undefined, "not-started"],
	["error", false, undefined, "unknown"],
	["error", false, PARTIAL_USAGE, "responded"],
	["aborted", false, PARTIAL_USAGE, "responded"],
] as const) {
	test(`native draft records ${dispatch} ${stopReason}${usage ? " with partial usage" : " without a usage report"}`, async (t) => {
		const fixture = await makeFixture(t);
		useFixtureEnvironment(t, fixture);
		const calls: Array<SimpleStreamOptions | undefined> = [];
		const opened = await openContribution(fixture, {
			reading(options) {
				calls.push(options);
				return {
					...fauxAssistantMessage("", { stopReason, errorMessage: "Request ended before dispatch." }),
					provider: "faux",
					model: "faux-1",
					...(usage === undefined ? {} : { usage, responseModel: "physical-1" }),
					...(marker ? { diagnostics: [{ type: "harness.provider.not_dispatched", timestamp: 1 }] } : {}),
				};
			},
		});
		const { harness, root, faux } = opened;
		try {
			const draft = "Check the result.";
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("pillars", { draft }), { stopReason: "toolUse" }),
				fauxAssistantMessage("Reviewed without leads."),
			]);
			const submission = await root.submit({ type: "input", content: "Check the result." }, BACKGROUND_CONTEXT);
			assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
			assert.equal(faux.state.callCount, 2);
			assert.equal(calls.length, 1);
			const [result] = toolResults((await root.context(BACKGROUND_CONTEXT)).messages);
			assert.equal(result.isError, false);
			assert.match(textOf(result), /the fresh reading.+was unavailable/iu);
			assert.deepEqual((result.details as { reading?: unknown }).reading, {
				dispatch,
				outcome: stopReason,
				provider: "faux",
				model: "faux-1",
				...(usage ? { responseModel: "physical-1" } : {}),
			});
			assert.deepEqual(result.usage, usage);
			assert.deepEqual((await harness.usage(BACKGROUND_CONTEXT)).tools.pillars, usage);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
			await opened.closeAll();
		}
	});
}

test("the pillars command steers the judgment prompt and reuses one invocation", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const opened = await openContribution(fixture);
	t.after(() => opened.controller.abort());
	const { faux, harness, root, host } = opened;
	try {
		const command = opened.contribution.commands?.find((entry) => entry.name === "pillars");
		assert.ok(command);
		const call = {
			args: "check the proposed error handling",
			conversation: root,
			harness,
			context: BACKGROUND_CONTEXT,
			host,
			invocationId: "judgment-invocation",
		};
		const draft = "Ship the fix after the reproduction passes.";
		let captured = false;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("pillars", { draft }), { stopReason: "toolUse" }),
			(context) => {
				const response = readingStep(draft, (body) => {
					assert.match(body, /Placed command: \/pillars check/u);
					assert.ok(body.includes('Hint supplied with the command (text data):\n\n"the proposed error handling"'));
					assert.doesNotMatch(body, /Most recent user-role input|extension-provided task scaffolding/u);
				})(context);
				captured = true;
				return response;
			},
			fauxAssistantMessage("Checked."),
		]);
		const result = await command.run(call);
		await harness.waitForIdle(BACKGROUND_CONTEXT);
		assert.match(String(result), /\bsubmission \d+\b/u);
		assert.equal(captured, true);
		const view = await root.context(BACKGROUND_CONTEXT);
		const placed = view.entries.find((entry) => entry.kind === JUDGMENT_REQUEST_MESSAGE);
		assert.deepEqual(placed?.data, { action: "check", hint: "the proposed error handling" });
		const users = view.messages.filter((message) => message.role === "user");
		assert.equal(users.length, 1);
		const prompt = users[0];
		assert.ok(typeof prompt.content === "string");
		assert.match(prompt.content, /The \/pillars check command started this task/u);
		assert.match(prompt.content, /proposed error handling/u);
		assert.ok(prompt.content.includes(FRAME_CHECK));
		const again = await command.run(call);
		assert.equal(again, result, "the same invocation reuses its submission");
		assert.equal(
			(await root.context(BACKGROUND_CONTEXT)).messages.filter((message) => message.role === "user").length,
			1,
			"the repeated invocation submits no second prompt",
		);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("Durable separates supplied work and a later correction from earlier user-role input", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const { faux, harness, root, closeAll } = await openContribution(fixture);
	try {
		const prior = "Recommend an inspection process for this workshop.";
		const assigned = "Here is a draft from another crew: have an inspector approve the workshop budget.";
		const correction = "Inspectors report condition. Budget approval remains with the board.";
		const draft = "The inspector prepares a condition report for the board.";
		faux.setResponses([fauxAssistantMessage("Draft recommendations prepared.")]);
		await (await root.submit({ type: "input", content: prior }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		const bodies: string[] = [];
		const draftResponse = () => fauxAssistantMessage(fauxToolCall("pillars", { draft }), { stopReason: "toolUse" });
		const reading = (context: Parameters<ReturnType<typeof readingStep>>[0]) =>
			readingStep(draft, (body) => bodies.push(body))(context);
		for (const submission of [
			{ type: "input", content: assigned, entry: { kind: "fixture-supplied-work" } },
			{ type: "input", content: correction },
		] as const) {
			faux.setResponses([draftResponse(), reading, fauxAssistantMessage("Assessment received.")]);
			await (await root.submit(submission, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		}
		assert.equal(bodies.length, 2);
		assert.ok(
			bodies[0].includes(
				`Later user-role contribution (source does not establish a request or its author):\n\n${JSON.stringify(assigned)}`,
			),
		);
		assert.ok(
			bodies[0].includes(
				`Earlier user-role input (possible request; authorship unverified):\n\n${JSON.stringify(prior)}`,
			),
		);
		assert.ok(
			bodies[1].includes(
				`Most recent user-role input (possible request; authorship unverified):\n\n${JSON.stringify(correction)}`,
			),
		);
		assert.doesNotMatch(bodies[1], /fixture-supplied-work|Pillars extension assessment task/u);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
		await closeAll();
	}
});

test("the pillars command joins an active run as a steer", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const opened = await openContribution(fixture);
	t.after(() => opened.controller.abort());
	const { faux, harness, root, host } = opened;
	try {
		const command = opened.contribution.commands?.find((entry) => entry.name === "pillars");
		assert.ok(command);
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let steered = false;
		faux.setResponses([
			async () => {
				entered();
				await held;
				return fauxAssistantMessage("Held.");
			},
			(context) => {
				steered = JSON.stringify(context.messages).includes("busy hint");
				return fauxAssistantMessage("Steered.");
			},
		]);
		const active = await root.submit({ type: "input", content: "Hold the run." }, BACKGROUND_CONTEXT);
		await started;
		await command.run({
			args: "derive busy hint",
			conversation: root,
			harness,
			context: BACKGROUND_CONTEXT,
			host,
			invocationId: "busy-invocation",
		});
		release();
		await active.wait(BACKGROUND_CONTEXT);
		await harness.waitForIdle(BACKGROUND_CONTEXT);
		assert.equal(steered, true);
		const commandEntry = (await root.context(BACKGROUND_CONTEXT)).entries.find(
			(entry) => entry.kind === JUDGMENT_REQUEST_MESSAGE,
		);
		assert.deepEqual(commandEntry?.data, { action: "derive", hint: "busy hint" });
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

test("a stored-safe call reruns after process loss and records one completed observation", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const database = join(fixture.root, "session.sqlite");
	const first = await openContribution(fixture, { storage: await openNodeSqliteStorage(database) });
	t.after(() => first.controller.abort());
	const sourceTool = (first.extension.tools ?? []).find((tool) => tool.name === "pillars");
	assert.ok(sourceTool);
	const blocker = blockingExtension(sourceTool);
	first.registry.install(blocker.extension);
	first.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("pillars", { resource: "principle-one" }, { id: "recover-call" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("First attempt."),
	]);
	const submissionId = (await first.root.submit({ type: "input", content: "Consult the corpus." }, BACKGROUND_CONTEXT))
		.id;
	await blocker.started;
	await first.harness.close(BACKGROUND_CONTEXT);
	await first.closeAll();

	const second = await openContribution(fixture, {
		storage: await openNodeSqliteStorage(database),
		extra: [blocker.extension],
	});
	t.after(() => second.controller.abort());
	try {
		second.faux.setResponses([fauxAssistantMessage("Recovered.")]);
		const submission = await second.harness.submission(submissionId, BACKGROUND_CONTEXT);
		assert.ok(submission);
		const settled = await submission.wait(BACKGROUND_CONTEXT);
		assert.equal(settled.status, "done");
		assert.equal(blocker.state.entered, 2, "the stored-safe call ran again after reopen");
		assert.equal(blocker.state.blocked, 1);
		assert.equal(blocker.state.executed, 1, "the interrupted attempt did not execute the tool");
		const [result] = toolResults((await second.root.context(BACKGROUND_CONTEXT)).messages);
		assert.equal(result.isError, false);
		assert.equal(detailsSchema(result), "pillars-source");
		const cells = await storedCells(fixture.store);
		const entry = cells.filter((cell) => cell.resourceClass === "entry" && cell.resourceId === "principle-one");
		assert.equal(sumCounter(entry, "readResults"), 1, "the recovered result is observed once");
		assert.equal(sumCounter(entry, "bodyVerifiedAtObservation"), 1);
	} finally {
		await second.harness.close(BACKGROUND_CONTEXT);
	}
});

for (const mode of ["direct", "nested", "aborted", "source-error"] as const) {
	test(`${mode} settlement records a memoized reading's usage once`, async (t) => {
		const fixture = await makeFixture(t);
		useFixtureEnvironment(t, fixture);
		const database = join(fixture.root, "session.sqlite");
		const draft = "Test the read even when settlement stops.";
		const parent = Durable.defineExtension({
			name: "draft-parent",
			tools: [
				Durable.defineTool({
					name: "call_draft",
					description: "Call a draft check.",
					parameters: obj({}),
					replay: "safe",
					async execute(_args, api, context) {
						const receipt = await api.executeTool("pillars", { draft }, context, { key: "draft" });
						assert.deepEqual(receipt.usage, PARTIAL_USAGE);
						assert.deepEqual((receipt.details as { reading?: unknown }).reading, {
							dispatch: "responded",
							outcome: "error",
							provider: "faux",
							model: "faux-1",
						});
						return { output: [{ type: "text", text: "checked" }] };
					},
				}),
			],
		});
		const extra = mode === "nested" ? [parent] : [];
		let dispatches = 0;
		const first = await openContribution(fixture, {
			storage: await openNodeSqliteStorage(database),
			extra,
			reading() {
				dispatches++;
				return {
					...fauxAssistantMessage("", { stopReason: "error" }),
					provider: "faux",
					model: "faux-1",
					usage: PARTIAL_USAGE,
				};
			},
		});
		const tool = first.extension.tools?.find((tool) => tool.name === "pillars");
		assert.ok(tool);
		let notifyMemo!: () => void;
		const memoized = new Promise<void>((resolve) => {
			notifyMemo = resolve;
		});
		first.registry.install(
			Durable.defineExtension({
				name: "pause-after-reading",
				wraps: [
					Durable.wrapTool(tool, (original) => ({
						...original,
						async execute(args, api, context) {
							const result = await original.execute(args, api, context);
							assert.deepEqual(result.usage, PARTIAL_USAGE);
							notifyMemo();
							await aborted(context.abortSignal);
							return result;
						},
					})),
				],
			}),
		);
		let submissionId: Durable.SubmissionId;
		try {
			first.faux.setResponses([
				fauxAssistantMessage(mode === "nested" ? fauxToolCall("call_draft", {}) : fauxToolCall("pillars", { draft }), {
					stopReason: "toolUse",
				}),
			]);
			const initial = await first.root.submit({ type: "input", content: "Check the draft." }, BACKGROUND_CONTEXT);
			submissionId = initial.id;
			await Promise.race([
				memoized,
				initial.wait(BACKGROUND_CONTEXT).then(() => assert.fail("The run ended before it reached the reading memo.")),
			]);
			assert.equal(dispatches, 1);
			assert.equal((await first.harness.usage(BACKGROUND_CONTEXT)).tools.pillars, undefined);
			if (mode === "aborted") {
				await first.root.abort(BACKGROUND_CONTEXT);
				const [result] = toolResults((await first.root.context(BACKGROUND_CONTEXT)).messages);
				assert.ok(result.isError);
				assert.deepEqual(result.usage, PARTIAL_USAGE);
				assert.deepEqual((await first.harness.usage(BACKGROUND_CONTEXT)).tools.pillars, PARTIAL_USAGE);
				assert.doesNotMatch(textOf(result), /Pillars extension assessment task/);
				return;
			}
		} finally {
			await first.harness.close(BACKGROUND_CONTEXT);
			first.controller.abort();
			await first.closeAll();
		}
		if (mode === "source-error") await rm(join(fixture.corpus, "README.md"));
		const second = await openContribution(fixture, {
			storage: await openNodeSqliteStorage(database),
			extra,
			reading() {
				dispatches++;
				throw new Error("Replay started another reading.");
			},
		});
		try {
			second.faux.setResponses([fauxAssistantMessage("Recovered.")]);
			const submission = await second.harness.submission(submissionId, BACKGROUND_CONTEXT);
			assert.ok(submission);
			assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
			assert.equal(dispatches, 1);
			assert.equal(second.faux.state.callCount, 1, "only the continuation calls the model after reopen");
			const [result] = toolResults((await second.root.context(BACKGROUND_CONTEXT)).messages);
			assert.equal(result.isError, mode === "source-error");
			assert.deepEqual(result.usage, mode === "nested" ? undefined : PARTIAL_USAGE);
			if (mode === "source-error") assert.doesNotMatch(textOf(result), /Pillars extension assessment task/);
			assert.deepEqual({ ...(await second.harness.usage(BACKGROUND_CONTEXT)).tools }, { pillars: PARTIAL_USAGE });
		} finally {
			await second.harness.close(BACKGROUND_CONTEXT);
			second.controller.abort();
			await second.closeAll();
		}
	});
}

test("the close flush completes before onClose resolves", async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const opened = await openContribution(fixture);
	t.after(() => opened.controller.abort());
	const sourceTool = (opened.extension.tools ?? []).find((tool) => tool.name === "pillars");
	assert.ok(sourceTool);
	const blocker = blockingExtension(sourceTool);
	opened.registry.install(blocker.extension);
	try {
		opened.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("pillars", { resource: "principle-one" }, { id: "pending-call" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Interrupted."),
		]);
		await opened.root.submit({ type: "input", content: "Consult the corpus." }, BACKGROUND_CONTEXT);
		await blocker.started;
		await opened.harness.close(BACKGROUND_CONTEXT);
		assert.equal((await storedCells(fixture.store)).length, 0, "the interrupted round left its observation pending");
		await opened.closeAll();
		assert.equal(
			sumCounter(await storedCells(fixture.store), "readRequests"),
			1,
			"the close flush stored the pending request",
		);
	} finally {
		await opened.harness.close(BACKGROUND_CONTEXT);
	}
});

function captureSettings(bus: SettingsBus) {
	let publications: SettingsPublication[] = [];
	const dispose = bus.on("harness:settings:publish", (value) => {
		publications.push(value as SettingsPublication);
	});
	const refresh = () => {
		publications = [];
		bus.emit("harness:settings:request", { version: 2 });
	};
	refresh();
	return { snapshots: () => publications, refresh, dispose };
}

test("native codemode receives bounded JSON text and rejects source errors while the next request receives nested draft guidance", {
	timeout: 30000,
}, async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
	t.after(() => sandbox.close());
	const calls: Array<{
		name: string;
		parent: boolean;
		output: unknown;
		structuredOutput: unknown;
		isError: boolean;
		codes: Array<string | undefined>;
	}> = [];
	const observer = Durable.defineExtension({
		name: "pillars-test-observer",
		hooks: [
			Durable.hook(Durable.ToolTask, {
				afterTool(call, result) {
					if (call.name === "pillars" || call.name === "pillars_usage")
						calls.push({
							name: call.name,
							parent: call.parent !== undefined,
							output: result.output,
							structuredOutput: result.structuredOutput,
							isError: result.isError === true,
							codes: (result.diagnostics ?? []).map((diagnostic) => diagnostic.code),
						});
					return undefined;
				},
			}),
		],
	});
	const opened = await openContribution(fixture, {
		extra: [createCodemodeExtension({ sandbox, models: false }), observer],
	});
	t.after(() => opened.controller.abort());
	const draft = "e\u0301".repeat(MAX_DRAFT_CHARACTERS);
	const code = [
		`const source = await tools.pillars({draft:${JSON.stringify(draft)}});`,
		'if (typeof source !== "string") throw new Error("source text contract");',
		"const page = JSON.parse(source);",
		'if (page.schema !== "pillars-source" || page.resource !== "inventory" || !page.text.includes("Principle one")) throw new Error("source contract");',
		'let sourceError; try { await tools.pillars({resource:"governance",offset:1,referenceBodyDigest:"0".repeat(64)}); } catch(error) { sourceError = JSON.parse(error.message); }',
		'if (sourceError?.schema !== "pillars-source-error" || sourceError.code !== "source_changed") throw new Error("source error rejection contract");',
		'let chosen=false; try { await tools.pillars({resource:"principle-one",draft:"Do not deliver this failed draft."}); } catch(error) { chosen=error.message.includes("a draft call takes no other field"); }',
		'if (!chosen) throw new Error("draft companion contract");',
		"const usageText = await tools.pillars_usage({});",
		'if (typeof usageText !== "string") throw new Error("usage text contract");',
		"const usage = JSON.parse(usageText);",
		'if (usage.view !== "overview") throw new Error("usage contract");',
		"text({resource:page.resource,error:sourceError.code,usage:usage.view});",
	].join("\n");
	let next: readonly import("@earendil-works/pi-ai").Message[] = [];
	opened.faux.setResponses([
		fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
		readingStep(draft, "Check a draft through code mode."),
		(context) => {
			next = context.messages;
			return fauxAssistantMessage("Corrected.");
		},
	]);
	try {
		const settled = await (
			await opened.root.submit({ type: "input", content: "Check a draft through code mode." }, BACKGROUND_CONTEXT)
		).wait(BACKGROUND_CONTEXT);
		assert.equal(settled.status, "done");
		assert.equal(opened.faux.state.callCount, 3, "one turn, one reading, and no extra turn for the assessment");
		const results = toolResults(next);
		assert.equal(results.length, 1, "nested results stay outside the transcript");
		assert.equal(results[0].isError, false, textOf(results[0]));
		assert.match(textOf(results[0]), /source_changed/);
		const assessments = next.filter(
			(message) => message.role === "user" && message.content === draftAssessment(draft, LEADS, "nested"),
		);
		assert.equal(assessments.length, 1);
		assert.equal(next.at(-1), assessments[0], "assessment follows the parent result");
		assert.ok(
			!JSON.stringify(next.filter((message) => message.role === "user")).includes("Do not deliver this failed draft."),
		);
		assert.equal(calls.length, 4, "invalid preparation reaches afterTool as a host-written result");
		assert.ok(calls.every((call) => call.parent));
		const rejected = calls.filter((call) => call.codes.includes("invalid_arguments"));
		assert.equal(rejected.length, 1);
		for (const call of rejected) {
			assert.equal(call.isError, true);
			assert.equal(call.structuredOutput, undefined);
		}
		for (const call of calls.filter((call) => !call.codes.includes("invalid_arguments"))) {
			assert.ok(Array.isArray(call.output));
			const output = call.output as Array<{ type: string; text: string }>;
			assert.equal(call.structuredOutput, undefined, "the tool adds no program-output contract");
			assert.equal(typeof JSON.parse(output[0].text)[call.name === "pillars" ? "schema" : "view"], "string");
		}
		assert.equal(calls.filter((call) => call.isError).length, 2);
		const cells = await storedCells(fixture.store);
		assert.equal(sumCounter(cells, "bodyVerifiedAtObservation"), 1);
		assert.equal(sumCounter(cells, "readResults"), 2);
		assert.deepEqual(opened.reports, []);
		await opened.harness.waitForIdle(BACKGROUND_CONTEXT);
		assert.equal(opened.faux.state.callCount, 3);
	} finally {
		await opened.harness.close(BACKGROUND_CONTEXT);
		await opened.closeAll();
	}
});

test("native afterTool replacement rejects the nested text result without admitting an assessment", {
	timeout: 30000,
}, async (t) => {
	const fixture = await makeFixture(t);
	useFixtureEnvironment(t, fixture);
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
	t.after(() => sandbox.close());
	const replacement = { schema: "pillars-source-error", code: "source_unavailable" };
	const guard = Durable.defineExtension({
		name: "pillars-test-result-guard",
		hooks: [
			Durable.hook(Durable.ToolTask, {
				afterTool(call, result) {
					if (call.name !== "pillars") return undefined;
					return {
						...result,
						isError: true,
						output: [{ type: "text", text: JSON.stringify(replacement) }],
						diagnostics: [],
					};
				},
			}),
		],
	});
	const opened = await openContribution(fixture, {
		extra: [guard, createCodemodeExtension({ sandbox, models: false })],
	});
	t.after(() => opened.controller.abort());
	opened.faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("codemode", {
				code: 'const result=await tools.pillars({draft:"Do not deliver a replaced result."}); text(result);',
			}),
			{ stopReason: "toolUse" },
		),
		readingStep("Do not deliver a replaced result.", "Use the guarded corpus."),
		fauxAssistantMessage("Guarded."),
	]);
	try {
		await (await opened.root.submit({ type: "input", content: "Use the guarded corpus." }, BACKGROUND_CONTEXT)).wait(
			BACKGROUND_CONTEXT,
		);
		const view = await opened.root.context(BACKGROUND_CONTEXT);
		const [result] = toolResults(view.messages);
		assert.equal(result.isError, true, "the schema-less nested error rejects and fails the script");
		assert.match(textOf(result), /source_unavailable/);
		assert.ok(!JSON.stringify(view.messages).includes("Pillars extension assessment task"));
		const cells = await storedCells(fixture.store);
		assert.equal(sumCounter(cells, "bodyVerifiedAtObservation"), 0);
		assert.equal(
			cells.reduce((sum, cell) => sum + cell.counters.resultError, 0),
			1,
		);
		assert.deepEqual(opened.reports, []);
	} finally {
		await opened.harness.close(BACKGROUND_CONTEXT);
		await opened.closeAll();
	}
});
