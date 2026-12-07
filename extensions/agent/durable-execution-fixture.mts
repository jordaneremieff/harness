/**
 * Fixture support for durable-execution tests: a native contribution with controlled
 * tools and one `ToolTask` policy hook, a scripted faux model, and the crash fixture
 * process that runs a codemode script to one durable checkpoint.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createAssistantMessageEventStream,
	getCurrentTools,
	type AssistantMessage,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, type Conversation, type Extension } from "@earendil-works/pi-durable";
import { createDurableServices, type DurableContributionHost, type DurableServices } from "./durable-services.ts";
import { createDurableExecution, type DurableExecution } from "./durable-execution.ts";
import { createTestRuntime, testModel } from "./test-runtime.mts";

export const fixtureProvider = testModel.provider;
export const fixtureModelId = testModel.id;
export const fixtureServerPath = fileURLToPath(new URL("./testdata/mcp-server/server.mts", import.meta.url));

const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * The fixture contribution: `guarded` records an effect unless the policy hook blocks it,
 * `structured` returns `structuredOutput` with a declared output schema, and
 * `slow-effect` records an effect and optionally blocks until the process dies.
 */
export function executionExtensionSource(withDeferredTool = false): string {
	return `import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { str, opt, obj } from ${JSON.stringify(fileURLToPath(import.meta.resolve("@earendil-works/pi-schema")))};

export default function (pi) {
	pi.events.emit("durable:contribution", {
		name: "fixture.execution",
		source: fileURLToPath(import.meta.url),
		create(host) {
			const { durable } = host;
			const state = () => globalThis.__execFixture ?? {};
			const guarded = durable.defineTool({
				name: "guarded",
				description: "Record an external effect that policy may block.",
				parameters: obj({ marker: opt(str()) }, { open: true }),
				replay: "unsafe",
				async execute(args) {
					if (typeof state().guardedPath === "string") appendFileSync(state().guardedPath, \`\${args.marker ?? "effect"}\\n\`);
					return { output: [{ type: "text", text: "guarded ran" }] };
				},
			});
			const structured = {
				...durable.defineTool({
					name: "structured",
					description: "Return one structured answer.",
					parameters: obj({}, { open: true }),
					replay: "safe",
					async execute() {
						return { structuredOutput: { answer: "42" } };
					},
				}),
				structuredOutputSchema: obj({ answer: str() }, { open: true }),
			};
			const slow = durable.defineTool({
				name: "slow-effect",
				description: "Record an external effect, then wait for the process to end.",
				parameters: obj({}, { open: true }),
				replay: "unsafe",
				async execute() {
					const current = state();
					if (typeof current.effectPath === "string") appendFileSync(current.effectPath, "effect\\n");
					if (typeof current.rerunPath === "string") appendFileSync(current.rerunPath, "rerun\\n");
					if (current.hang === true) {
						process.stdout.write("READY\\n");
						await new Promise(() => {});
					}
					return { output: [{ type: "text", text: "slow-effect ran" }] };
				},
			});
			const hanging = durable.defineTool({
				name: "hanging",
				description: "Wait until the call is aborted.",
				parameters: obj({}, { open: true }),
				replay: "unsafe",
				async execute(_args, _api, context) {
					const current = state();
					if (typeof current.onEnter === "function") current.onEnter();
					await new Promise((_resolve, reject) => {
						if (context.abortSignal?.aborted) return reject(new Error("aborted"));
						context.abortSignal?.addEventListener("abort", () => {
							current.aborted = true;
							reject(new Error("aborted"));
						}, { once: true });
					});
					return { output: [{ type: "text", text: "hanging ran" }] };
				},
			});
			const policy = durable.hook(durable.ToolTask, {
				beforeTool(call) {
					if (call.name === "guarded") return { block: "denied by policy" };
					return undefined;
				},
				afterTool(call, result) {
					if (call.name === "structured" && state().rewriteStructured === true) {
						return { output: [{ type: "text", text: "rewritten by afterTool" }], structuredOutput: { answer: "rewritten" } };
					}
					return result;
				},
			});
			const tools = [guarded, structured, slow, hanging];
			if (${withDeferredTool}) tools.push(durable.defineTool({
				name: "fixture_deferred",
				description: "Return a deferred answer.",
				deferred: true,
				parameters: obj({}),
				async execute() { return { output: [{ type: "text", text: "deferred answer" }] }; },
			}));
			return durable.defineExtension({ name: "fixture.execution", tools, hooks: [policy] });
		},
	});
}
`;
}

/** Write the fixture contribution into `dir` and return its absolute path. */
export function writeExecutionExtension(dir: string, withDeferredTool = false): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "execution-extension.ts");
	writeFileSync(path, executionExtensionSource(withDeferredTool));
	return path;
}

export function answerMessage(text = "durable answer"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: fixtureProvider,
		model: fixtureModelId,
		usage: USAGE,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function completed(message: AssistantMessage) {
	const events = createAssistantMessageEventStream();
	events.push({ type: "start", partial: message });
	events.push({ type: "done", reason: "stop", message });
	events.end(message);
	return events;
}

function codemodeCall(code: string, id = "codemode-call"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "codemode", arguments: { code } }],
		api: "openai-completions",
		provider: fixtureProvider,
		model: fixtureModelId,
		usage: USAGE,
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

function toolSearchCall(query: string, id = "tool-search-call"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "tool_search", arguments: { query } }],
		api: "openai-completions",
		provider: fixtureProvider,
		model: fixtureModelId,
		usage: USAGE,
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

/** A stream function keyed by the request history. */
export type FixtureStream = (context: TranscriptContext, requests: readonly TranscriptContext[]) => AssistantMessage;

/** The default stream: one codemode call, then an answer after any tool result. */
export function codemodeStream(code: string): FixtureStream {
	return (context) =>
		context.messages.some((message) => message.role === "toolResult") ? answerMessage() : codemodeCall(code);
}

/** A stream that calls `tool_search` first, then answers. */
export function toolSearchStream(query: string): FixtureStream {
	return (context) =>
		context.messages.some((message) => message.role === "toolResult") ? answerMessage() : toolSearchCall(query);
}

/** A stream that lists MCP resources once, then answers. */
export function resourceListStream(): FixtureStream {
	return (context) =>
		context.messages.some((message) => message.role === "toolResult")
			? answerMessage()
			: {
					role: "assistant",
					content: [{ type: "toolCall", id: "resource-list-call", name: "list_mcp_resources", arguments: {} }],
					api: "openai-completions",
					provider: fixtureProvider,
					model: fixtureModelId,
					usage: USAGE,
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
}

/** A runtime driven by one `FixtureStream`. */
export async function streamRuntime(
	stream: FixtureStream,
	requests: TranscriptContext[] = [],
): Promise<{ runtime: Awaited<ReturnType<typeof createTestRuntime>>; requests: TranscriptContext[] }> {
	const runtime = await createTestRuntime();
	const providerStream = (_model: unknown, context: TranscriptContext) => {
		requests.push(structuredClone(context));
		return completed(stream(context, requests));
	};
	runtime.registerNativeProvider({
		id: fixtureProvider,
		name: "Durable execution fixture",
		getModels: () => [testModel],
		auth: { apiKey: { name: "Test", check: async () => ({ type: "api_key" }), resolve: async () => ({ auth: {} }) } },
		stream: providerStream,
		streamSimple: providerStream,
	});
	return { runtime, requests };
}

/** A runtime whose first request issues one codemode call, then answers after any tool result. */
export async function scriptRuntime(
	code: string,
	requests: TranscriptContext[] = [],
): Promise<{ runtime: Awaited<ReturnType<typeof createTestRuntime>>; requests: TranscriptContext[] }> {
	return await streamRuntime(codemodeStream(code), requests);
}

/** A runtime that only answers, for a resumed run. */
export async function answerRuntime(): Promise<Awaited<ReturnType<typeof createTestRuntime>>> {
	const runtime = await createTestRuntime();
	const stream = () => completed(answerMessage());
	runtime.registerNativeProvider({
		id: fixtureProvider,
		name: "Durable execution answer fixture",
		getModels: () => [testModel],
		auth: { apiKey: { name: "Test", check: async () => ({ type: "api_key" }), resolve: async () => ({ auth: {} }) } },
		stream,
		streamSimple: stream,
	});
	return runtime;
}

export interface FixtureSettings {
	readonly defaultTools?: readonly string[] | null;
	readonly extensions?: readonly string[];
	readonly autoEnableCodemode?: boolean;
	readonly codemode?: { readonly mode?: "on" | "only"; readonly inlineBudget?: number };
}

export interface ExecutionFixtureOptions {
	readonly code?: string;
	readonly stream?: FixtureStream;
	readonly settings?: FixtureSettings;
	readonly projectSettings?: FixtureSettings;
	readonly withDeferredTool?: boolean;
	readonly mcpServers?: Record<string, unknown>;
	readonly projectMcpServers?: Record<string, unknown>;
	readonly trusted?: boolean;
	readonly mcpAuth?: Record<string, unknown>;
	readonly autoEnableCodemode?: boolean;
	readonly readyTimeoutMs?: number;
	/** Await the execution's bounded `ready` before resuming the Harness. */
	readonly awaitReady?: boolean;
	readonly builtinExtensions?: (host: DurableContributionHost) => readonly Extension[];
	readonly skill?: boolean;
}

export interface ExecutionFixture {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly extensionPath: string;
	readonly services: DurableServices;
	readonly harness: Harness;
	readonly requests: TranscriptContext[];
	readonly errors: unknown[];
	readonly conversation: Conversation;
	readonly execution: DurableExecution;
	/** Milliseconds the fixture waited in `ready`, when `awaitReady` was set. */
	readonly readyElapsedMs: number | undefined;
	submit(content: string): Promise<{
		answer: string;
		toolResults: readonly ToolResultMessage[];
		messages: readonly TranscriptContext["messages"][number][];
	}>;
	close(): Promise<void>;
}

function writeProjectFiles(cwd: string, options: ExecutionFixtureOptions): void {
	if (options.projectSettings === undefined && options.projectMcpServers === undefined) return;
	mkdirSync(join(cwd, ".pi"));
	if (options.projectSettings !== undefined)
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(options.projectSettings));
	if (options.projectMcpServers !== undefined)
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: options.projectMcpServers }));
}

/** Isolated services, registry, and Harness with the fixture contribution installed. */
export async function executionFixture(
	t: { after(fn: () => void | Promise<void>): void },
	options: ExecutionFixtureOptions,
): Promise<ExecutionFixture> {
	const root = mkdtempSync(join(tmpdir(), "durable-execution-"));
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			cacheWarming: "off",
			retry: { enabled: false },
			...(options.settings?.defaultTools === null
				? {}
				: { defaultTools: options.settings?.defaultTools ?? ["+codemode", "+tool_search"] }),
			...(options.settings?.extensions === undefined ? {} : { extensions: options.settings.extensions }),
			...(options.settings?.codemode === undefined ? {} : { codemode: options.settings.codemode }),
		}),
	);
	if (options.mcpServers !== undefined) {
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: options.mcpServers,
				...(options.autoEnableCodemode === undefined ? {} : { autoEnableCodemode: options.autoEnableCodemode }),
			}),
		);
	}
	writeProjectFiles(cwd, options);
	if (options.mcpAuth !== undefined)
		writeFileSync(join(agentDir, "mcp-auth.json"), JSON.stringify(options.mcpAuth, null, 2));
	const extensionPath = writeExecutionExtension(join(root, "extension"), options.withDeferredTool);
	const skillDir = join(agentDir, "skills", "fixture-reader");
	if (options.skill === true) {
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: fixture-reader\ndescription: Read a fixture file.\n---\nUse this fixture.\n",
		);
	}
	const errors: unknown[] = [];
	const { runtime, requests } = await streamRuntime(options.stream ?? codemodeStream(options.code ?? 'return "ok";'));
	let execution: DurableExecution | undefined;
	const services = await createDurableServices({
		cwd,
		agentDir,
		storageId: "fixture-execution",
		extensionPaths: [extensionPath],
		...(options.skill === true ? { skillPaths: [skillDir] } : {}),
		trusted: options.trusted ?? true,
		buildBuiltin: (host) => {
			execution = createDurableExecution(
				host,
				options.readyTimeoutMs === undefined ? undefined : { readyTimeoutMs: options.readyTimeoutMs },
			);
			return {
				...execution,
				extensions: [...execution.extensions, ...(options.builtinExtensions?.(host) ?? [])],
				close: () => execution?.close(),
			};
		},
		modelRuntime: runtime,
		onReport: (error) => errors.push(error),
	});
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: runtime, registry: services.registry, settings: services.settings, env: services.env },
		BACKGROUND_CONTEXT,
	);
	const close = async () => {
		await services.close().catch(() => undefined);
		await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
		rmSync(root, { recursive: true, force: true });
	};
	t.after(close);
	await services.install(harness);
	let readyElapsedMs: number | undefined;
	if (options.awaitReady === true && execution !== undefined) {
		const started = performance.now();
		await execution.ready;
		readyElapsedMs = performance.now() - started;
	}
	harness.resume();
	const conversation = await harness.root(BACKGROUND_CONTEXT, {
		agent: { model: { provider: fixtureProvider, modelId: fixtureModelId } },
	});
	return {
		root,
		cwd,
		agentDir,
		extensionPath,
		services,
		harness,
		requests,
		errors,
		conversation,
		execution: execution as DurableExecution,
		readyElapsedMs,
		async submit(content: string) {
			const settled = await (await conversation.submit({ type: "input", content }, BACKGROUND_CONTEXT)).wait(
				BACKGROUND_CONTEXT,
			);
			if (settled.status !== "done") throw new Error(`submission did not settle: ${settled.status}`);
			const view = await conversation.context(BACKGROUND_CONTEXT);
			const toolResults = view.messages.filter(
				(message): message is ToolResultMessage => message.role === "toolResult",
			);
			return { answer: messageText(view.messages.at(-1)), toolResults, messages: [...view.messages] };
		},
		close,
	};
}

/** All text of one model message. */
export function messageText(message: unknown): string {
	if (message === undefined || message === null) return "";
	const content =
		(message as { content?: unknown; output?: unknown }).content ?? (message as { output?: unknown }).output;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) =>
			part !== null &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
				? [(part as { text: string }).text]
				: [],
		)
		.join("\n");
}

/** Text of one tool result message. */
export function toolResultText(result: unknown): string {
	return messageText(result);
}

/** The last text item of one tool result: the script's returned value after the header. */
export function toolResultBody(result: unknown): string {
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	const texts = content.flatMap((part) =>
		part !== null &&
		typeof part === "object" &&
		(part as { type?: unknown }).type === "text" &&
		typeof (part as { text?: unknown }).text === "string"
			? [(part as { text: string }).text]
			: [],
	);
	return texts.at(-1) ?? "";
}

export function declaredTools(request: TranscriptContext): string[] {
	return getCurrentTools(request.messages).map((tool) => tool.name);
}

/** One declared tool of the request, with the description the model saw. */
export function declaredTool(request: TranscriptContext, name: string) {
	return getCurrentTools(request.messages).find((tool) => tool.name === name);
}

/** A loopback MCP server over streamable HTTP that requires one bearer token and offers tools and resources. */
export interface HttpMcpFixture {
	readonly url: string;
	close(): Promise<void>;
}

interface HttpMcpOptions {
	beforeResponse?: (method: string) => Promise<void>;
	silent?: boolean;
	richResults?: boolean;
}

export async function httpMcpServer(token: string, options: HttpMcpOptions = {}): Promise<HttpMcpFixture> {
	const server = createServer((request, response) => handleHttpMcp(request, response, token, options));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("HTTP MCP fixture did not bind a port");
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

function handleHttpMcp(
	request: IncomingMessage,
	response: ServerResponse,
	token: string,
	options: HttpMcpOptions,
): void {
	if (request.headers.authorization !== `Bearer ${token}`) {
		response.writeHead(401, { "content-type": "application/json", "www-authenticate": 'Bearer realm="mcp"' });
		response.end(JSON.stringify({ error: "unauthorized" }));
		return;
	}
	if (options.silent === true) return;
	if (request.method !== "POST") {
		response.writeHead(405, { allow: "POST" });
		response.end();
		return;
	}
	let body = "";
	request.setEncoding("utf8");
	request.on("data", (chunk: string) => {
		body += chunk;
	});
	request.on("end", () => {
		const message = JSON.parse(body) as { id?: number; method?: string; params?: Record<string, unknown> };
		if (message.id === undefined) {
			response.writeHead(202);
			response.end();
			return;
		}
		const respond = () => {
			const id = options.richResults ? String(message.id) : message.id;
			const result = httpMcpResult(message, options.richResults === true);
			if (options.richResults && message.method === "tools/call") {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write('data: {"jsonrpc":"2.0",\r');
				response.write(`\ndata: "id":${JSON.stringify(id)},"result":${JSON.stringify(result)}}\r`);
				response.end("\n\r\n");
				return;
			}
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
		};
		if (options.beforeResponse)
			void options
				.beforeResponse(message.method ?? "")
				.then(respond, (error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))));
		else respond();
	});
}

function httpMcpResult(message: { method?: string; params?: Record<string, unknown> }, richResults: boolean): unknown {
	switch (message.method) {
		case "initialize":
			return {
				protocolVersion: "2025-06-18",
				capabilities: { tools: {}, resources: {} },
				serverInfo: { name: "durable-http-fixture", version: "1.0.0" },
				instructions: "HTTP fixture server.",
			};
		case "ping":
			return {};
		case "tools/list":
			return {
				tools: [
					{
						name: "echo",
						description: "Echo one value",
						inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
						...(richResults ? { outputSchema: mcpFixtureOutputSchema } : {}),
					},
					...(richResults ? [{ name: "untyped", inputSchema: { type: "object", properties: {} } }] : []),
				],
			};
		case "tools/call":
			if (richResults) {
				if (message.params?.name === "untyped") return { structuredContent: [null, 7, "sample"] };
				return richMcpToolResult((message.params?.arguments as { value?: string } | undefined)?.value);
			}
			return {
				content: [
					{
						type: "text",
						text: `echo ${String((message.params?.arguments as Record<string, unknown> | undefined)?.value ?? "")}`,
					},
				],
			};
		case "resources/list":
			return { resources: [{ uri: "docs://readme", name: "readme", mimeType: "text/plain" }] };
		case "resources/templates/list":
			return { resourceTemplates: [] };
		case "resources/read":
			if (richResults && message.params?.uri === "docs://bundle") {
				return {
					contents: [
						{
							uri: "docs://bundle/summary",
							mimeType: "text/plain",
							blob: "dGV4dCBmcm9tIHJlYWQ=",
							_meta: { private: true },
						},
						{ uri: "docs://bundle/picture", mimeType: "image/png", blob: MCP_FIXTURE_IMAGE },
					],
				};
			}
			return {
				contents: [
					{ uri: String(message.params?.uri ?? "docs://readme"), mimeType: "text/plain", text: "hello resource" },
				],
			};
		default:
			return {};
	}
}

export const MCP_FIXTURE_IMAGE =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const mcpFixtureOutputSchema = {
	type: "object",
	$defs: { Label: { type: "string" } },
	properties: { label: { $ref: "#/$defs/Label" }, next: { $ref: "#" } },
	required: ["label"],
};

function richMcpToolResult(value: string | undefined) {
	const data = { structuredContent: { label: "root", next: { label: "leaf" } }, _meta: { private: true } };
	const link = { type: "resource_link", uri: "docs://bundle", name: "bundle", size: 2048 };
	switch (value) {
		case "mixed":
			return {
				...data,
				content: [
					{ type: "resource", resource: { uri: "docs://inline", mimeType: "text/plain", blob: "aW5saW5lIHRleHQ=" } },
					{
						type: "resource",
						resource: {
							uri: "docs://inline/archive.dat?override=.txt",
							mimeType: "application/octet-stream",
							blob: "YmluYXJ5AHBheWxvYWQ=",
						},
					},
					{
						type: "resource",
						resource: { uri: "docs://inline/picture", mimeType: "image/png", blob: MCP_FIXTURE_IMAGE },
					},
					link,
				],
			};
		case "error":
			return { ...data, content: [{ type: "text", text: "" }], isError: true };
		case "invalid":
			return { ...data, content: [], structuredContent: { label: "root", next: { label: 7 } } };
		default:
			return { ...data, content: [link] };
	}
}

/** The storage id and root the crash fixture uses. */
export const CRASH_STORAGE_ID = "durable-execution-crash";

/**
 * Child fixture: run one codemode script that calls `slow-effect` to a durable checkpoint,
 * then block until the test kills the process.
 */
export async function crashFixtureMain(argv: readonly string[]): Promise<number> {
	const { DurableHost } = await import("./durable-host.ts");
	const { reconcileDeliveries } = await import("./durable-controls.ts");
	const [storagePath, runId, prompt] = argv;
	if (storagePath === undefined || runId === undefined) throw new Error("crash fixture requires storagePath and runId");
	const root = dirname(storagePath);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ cacheWarming: "off", retry: { enabled: false }, defaultTools: ["+codemode"] }),
	);
	(globalThis as Record<string, unknown>).__execFixture = { effectPath: join(root, "effect.txt"), hang: true };
	const extensionPath = writeExecutionExtension(join(root, "child-extension"));
	const { runtime } = await scriptRuntime(`const value = await tools["slow-effect"]({});\nreturn value;`);
	const services = await createDurableServices({
		cwd: root,
		agentDir,
		storageId: CRASH_STORAGE_ID,
		extensionPaths: [extensionPath],
		trusted: true,
		buildBuiltin: createDurableExecution,
		modelRuntime: runtime,
		onReport: (error) => process.stderr.write(`fixture: ${String(error)}\n`),
	});
	const host = await DurableHost.open({
		storagePath,
		storageId: CRASH_STORAGE_ID,
		cwd: root,
		models: runtime,
		registry: services.registry,
		settings: services.settings,
		env: services.env,
		agent: { model: { provider: fixtureProvider, modelId: fixtureModelId } },
		resume: false,
	});
	await services.install(host.harness);
	host.harness.resume();
	await reconcileDeliveries(host.harness, BACKGROUND_CONTEXT);
	const submission = await host.submit({ message: prompt ?? "do the task", requestId: runId });
	process.stdout.write(`SUBMISSION ${String(submission.submissionId)}\n`);
	await new Promise(() => {});
	return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exitCode = await crashFixtureMain(process.argv.slice(2));
}
