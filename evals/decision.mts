import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
	type Api,
	type AssistantMessage,
	contentText,
	type Context,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	type JsonObject,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type Tool,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { Choice, Cue, Feature } from "./expectation.mts";
import { limitModelOutput, normalizePiTranscript, resolveExactModel, summarizeUsage } from "./subjects/pi-sdk.mts";
import type { InvocationGrant, Participant, ThinkingLevel } from "./types.mts";

export interface DecisionTurn {
	role: "user" | "assistant";
	text: string;
}

export interface DecisionReply {
	text: string;
	error?: boolean;
	/** Exact fields of the staged request; other arguments do not affect the reply. */
	when?: JsonObject;
}

export interface DecisionInput {
	extensions: string[];
	tools: string[];
	history: DecisionTurn[];
	cue: Cue;
	cueSource?: { notice: string } | { tool: { id: string; name: string; args: JsonObject; error?: boolean } };
	counterparts?: Record<string, DecisionReply[]>;
	participant: Participant;
	limits: { timeoutMs: number; maxTurns: number; maxOutputTokens: number };
	mode?: "trial" | "next-action";
	knockout?: Feature;
}

export interface DecisionRequest {
	context: Context;
	maxTokens: number;
	reasoning?: SimpleStreamOptions["reasoning"];
	thinkingBudgets?: SimpleStreamOptions["thinkingBudgets"];
	signal: AbortSignal;
}

interface InjectedTransport {
	model: Model<Api>;
	complete(request: DecisionRequest): Promise<AssistantMessage>;
}

export interface DecisionOptions {
	candidateRoot?: string;
	runDirectory?: string;
	signal?: AbortSignal;
	grant?: InvocationGrant;
	transport?: InjectedTransport;
}

export interface DecisionError {
	type:
		| "blocked"
		| "isolation"
		| "unsupported"
		| "extension-load"
		| "extension-hook"
		| "surface"
		| "counterpart"
		| "model"
		| "timeout"
		| "cancelled"
		| "turn-limit"
		| "output-limit";
	message: string;
}

interface ObservedSurface {
	systemPrompt: string;
	sections: Record<string, string | null>;
	tools: Tool[];
}

export interface DecisionExposure {
	host: "ordinary-sdk";
	isolation: "macos-seatbelt" | null;
	candidate: { path: string; digest: string }[];
	loaded: { path: string; registrations: string[] }[];
	core: string[];
	requests: ObservedSurface[];
	cue?: { kind: Cue["kind"]; role: "user" | "toolResult"; notice?: string };
	knockout?: { feature: Feature; removed: string | Tool };
	delivery: "scripted-counterpart" | "none";
}

export interface DecisionResult {
	choice: Choice;
	events: ReturnType<typeof normalizePiTranscript>;
	usage: ReturnType<typeof summarizeUsage>;
	effective: { provider: string; model: string; thinking: ThinkingLevel; responseModel: string | null } | null;
	exposure: DecisionExposure;
	errors: DecisionError[];
}

export interface DecisionChildInput {
	kind: "start";
	world: string;
	agentDir: string;
	extensions: string[];
	tools: string[];
	history: DecisionTurn[];
	cue: Pick<Cue, "kind" | "text">;
	cueSource?: DecisionInput["cueSource"];
	counterparts?: DecisionInput["counterparts"];
	mode: "trial" | "next-action";
	knockout?: Feature;
	model: Model<Api>;
	thinking: ThinkingLevel;
}

export type DecisionChildMessage =
	| { kind: "inventory"; loaded: DecisionExposure["loaded"]; core: string[] }
	| {
			kind: "request";
			index: number;
			context: Context;
			cue?: DecisionExposure["cue"];
			knockout?: DecisionExposure["knockout"];
			thinking: ThinkingLevel;
			reasoning?: DecisionRequest["reasoning"];
			thinkingBudgets?: DecisionRequest["thinkingBudgets"];
	  }
	| { kind: "result"; message: Extract<Message, { role: "toolResult" }>; scripted: boolean }
	| { kind: "error"; error: DecisionError }
	| { kind: "done" };

export interface DecisionChildAnswer {
	kind: "answer";
	index: number;
	message?: AssistantMessage;
}

const runnerRoot = fileURLToPath(new URL("..", import.meta.url));
const childPath = fileURLToPath(new URL("./decision-child.mts", import.meta.url));
const exec = promisify(execFile);

function failure(type: DecisionError["type"], message: string): Error {
	return Object.assign(new Error(message), { decisionType: type });
}

function asError(error: unknown, type: DecisionError["type"]): DecisionError {
	if (!(error instanceof Error)) return { type, message: String(error) };
	return {
		type: (error as Error & { decisionType?: DecisionError["type"] }).decisionType ?? type,
		message: error.message,
	};
}

function contained(root: string, path: string): boolean {
	const name = relative(root, path);
	return name !== "" && name !== ".." && !name.startsWith(`..${sep}`) && !isAbsolute(name);
}

function validate(input: DecisionInput): void {
	for (const name of ["timeoutMs", "maxTurns", "maxOutputTokens"] as const) {
		const value = input.limits[name];
		if (!Number.isSafeInteger(value) || value <= 0) throw failure("blocked", `Invalid decision limit: ${name}.`);
	}
	if (input.limits.timeoutMs > 2_147_483_647) throw failure("blocked", "Decision timeout exceeds the timer range.");
	if (input.extensions.length === 0) throw failure("blocked", "Name at least one candidate extension entrypoint.");
	if (new Set(input.tools).size !== input.tools.length || input.tools.some((name) => !/^[\w-]+$/.test(name))) {
		throw failure("surface", "Select exact, unique ordinary tool names.");
	}
	if (input.cue.kind === "tool" && (!input.cueSource || !("tool" in input.cueSource))) {
		throw failure("unsupported", "A tool cue needs its originating tool call ID, name and arguments.");
	}
	if (input.knockout) validateKnockout(input.knockout, input.tools);
}

function validateKnockout(feature: Feature, tools: string[]): void {
	if ("notice" in feature) {
		throw failure("unsupported", "This ordinary decision host does not remove candidate notice delivery.");
	}
	if ("tool" in feature && !tools.includes(feature.tool)) {
		throw failure("surface", `Tool knockout is outside the selected loadout: ${feature.tool}.`);
	}
	if ("section" in feature && feature.sentence === "") {
		throw failure("surface", "An exact sentence knockout needs a nonempty selector.");
	}
}

async function modelTransport(
	input: DecisionInput,
	options: DecisionOptions,
	signal: AbortSignal,
): Promise<{ transport: InjectedTransport; settle?: () => Promise<void> }> {
	if (options.transport && options.grant)
		throw failure("blocked", "Select either an injected transport or a live grant.");
	if (options.transport) {
		const { model } = options.transport;
		if (model.id !== input.participant.model || model.provider !== input.participant.provider) {
			throw failure("blocked", "Injected model does not match the selected participant.");
		}
		return { transport: options.transport };
	}
	const { provider } = input.participant;
	if (
		!options.grant?.credentialSources.home ||
		!options.grant.grantedEffects.includes("read-approved-model-credentials") ||
		!options.grant.grantedEffects.includes(`provider:${provider}`)
	) {
		throw failure("blocked", `A live decision requires the home credential grant and provider:${provider} effect.`);
	}
	const runtime = await ModelRuntime.create({ allowModelNetwork: false, signal });
	const model = await resolveExactModel(runtime, input.participant, signal);
	if (!runtime.getPhysicalModel(provider, model.id)) throw failure("unsupported", "Select a physical chat model.");
	const sessionId = randomUUID();
	return {
		transport: {
			model,
			complete: ({ context, signal, maxTokens, reasoning, thinkingBudgets }) =>
				runtime.completeSimple(limitModelOutput(model, maxTokens), context, {
					signal,
					maxTokens,
					reasoning,
					thinkingBudgets,
					sessionId,
					maxRetries: 0,
					cacheRetention: "none",
					disableContinuation: true,
				}),
		},
		settle: () => runtime.settleCredentialWrites(),
	};
}

function childModel(model: Model<Api>): Model<Api> {
	return {
		id: model.id,
		name: model.id,
		provider: model.provider,
		api: model.api,
		baseUrl: "https://decision.invalid",
		input: model.input,
		cost: model.cost,
		reasoning: model.reasoning,
		thinkingLevelMap: model.thinkingLevelMap,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
}

async function makeWorld(sandbox: string, socketRoot: string, signal: AbortSignal) {
	const world = join(sandbox, "project");
	const agentDir = join(sandbox, "agent");
	const home = join(sandbox, "home");
	const scratch = join(sandbox, "tmp");
	for (const path of [world, agentDir, home, scratch]) mkdirSync(path);
	const env = {
		HOME: home,
		TMPDIR: scratch,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_DATA_HOME: join(home, ".local", "share"),
		XDG_CACHE_HOME: join(home, ".cache"),
		PI_CODING_AGENT_DIR: agentDir,
		PI_AGENT_SESSIONS_DIR: socketRoot,
		PATH: "/usr/bin:/bin",
		LC_ALL: "C",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
	try {
		await exec("git", ["init", "--quiet", "--initial-branch=main", "--template="], {
			cwd: world,
			env,
			signal,
			timeout: 5000,
		});
	} catch {
		signal.throwIfAborted();
		throw failure("isolation", "Git did not initialise the isolated project.");
	}
	return { world, agentDir, env };
}

function sandboxProfile(sandbox: string, socketRoot: string, candidateRoot: string, node: string): string {
	const subtree = (path: string) => `(subpath ${JSON.stringify(path)})`;
	const literal = (path: string) => `(literal ${JSON.stringify(path)})`;
	// Homebrew-linked Node resolves its dylibs from the package cellar and opt links.
	const cellar = dirname(dirname(dirname(dirname(node))));
	const nodeLibs = node.includes("/Cellar/") ? [cellar, join(dirname(cellar), "opt")] : [dirname(dirname(node))];
	const read = [
		sandbox,
		socketRoot,
		candidateRoot,
		resolve(runnerRoot, "evals"),
		realpathSync(resolve(runnerRoot, "node_modules")),
		"/System",
		"/usr/lib",
		...nodeLibs,
	];
	return [
		"(version 1)",
		"(deny default)",
		`(allow process-exec ${literal(node)})`,
		"(allow sysctl-read)",
		"(allow file-read-metadata)",
		`(allow file-read-data ${read.map(subtree).join(" ")} ${["/", "/dev/null", "/dev/urandom"].map(literal).join(" ")})`,
		`(allow file-map-executable ${["/System", "/usr/lib", ...nodeLibs].map(subtree).join(" ")} ${literal(node)})`,
		`(allow file-write* ${subtree(sandbox)} ${subtree(socketRoot)} ${literal("/dev/null")})`,
		`(allow network-bind network-inbound (local unix-socket ${subtree(socketRoot)}))`,
		`(allow network-outbound (remote unix-socket ${subtree(socketRoot)}))`,
	].join("\n");
}

function recordSurface(context: Context): ObservedSurface {
	const { messages } = context;
	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		sections: getCurrentSystemMessage(messages)?.sections ?? {},
		tools: getCurrentTools(messages),
	};
}

type ChildRequest = Extract<DecisionChildMessage, { kind: "request" }>;

function observeRequest(request: ChildRequest, init: DecisionChildInput, evidence: DecisionExposure): void {
	const observed = recordSurface(request.context);
	const feature = init.knockout;
	const removed = feature && "tool" in feature ? feature.tool : undefined;
	if (observed.tools.some(({ name }) => !init.tools.includes(name) || name === removed)) {
		throw failure("surface", "Candidate exposed a tool outside the selected loadout or removed by the knockout.");
	}
	evidence.requests.push(observed);
	evidence.cue ??= request.cue;
	evidence.knockout ??= request.knockout;
}

function observeReply(message: AssistantMessage, request: ChildRequest, result: DecisionResult): void {
	result.effective = {
		provider: message.provider,
		model: message.model,
		thinking: request.thinking,
		responseModel: message.responseModel ?? null,
	};
	for (const part of message.content) {
		if (part.type === "toolCall") {
			result.choice.calls.push({ id: part.id, batch: request.index, name: part.name, args: part.arguments });
		}
	}
	if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length") {
		throw failure("model", message.errorMessage ?? `Model stopped with ${message.stopReason}.`);
	}
	result.choice.text = contentText(message.content);
}

function askModel(
	init: DecisionChildInput,
	limits: DecisionInput["limits"],
	transport: InjectedTransport,
	result: DecisionResult,
	messages: Message[],
	signal: AbortSignal,
) {
	let turns = 0;
	let output = 0;
	return async (request: ChildRequest): Promise<AssistantMessage | undefined> => {
		if (init.mode === "next-action" && turns > 0) throw failure("turn-limit", "The next-action boundary ended.");
		if (turns >= limits.maxTurns) throw failure("turn-limit", "The decision turn limit ended before settlement.");
		const maxTokens = Math.min(transport.model.maxTokens, limits.maxOutputTokens - output);
		if (maxTokens <= 0) throw failure("output-limit", "The output budget ended before settlement.");
		observeRequest(request, init, result.exposure);
		turns++;
		const { context, reasoning, thinkingBudgets } = request;
		const message = await transport.complete({ context, maxTokens, reasoning, thinkingBudgets, signal });
		if (signal.aborted) return;
		messages.push(message);
		output += message.usage.output;
		observeReply(message, request, result);
		if (message.usage.output > maxTokens)
			throw failure("output-limit", "Observed output tokens exceeded the request budget.");
		result.choice.complete = init.mode === "next-action" || !message.content.some((part) => part.type === "toolCall");
		return message;
	};
}

async function runChild(
	init: DecisionChildInput,
	world: Awaited<ReturnType<typeof makeWorld>>,
	profile: string,
	node: string,
	input: DecisionInput,
	transport: InjectedTransport,
	result: DecisionResult,
	messages: Message[],
	signal: AbortSignal,
): Promise<void> {
	signal.throwIfAborted();
	const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, node, "--openssl-config=/dev/null", childPath], {
		cwd: world.world,
		env: world.env,
		stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	let stderr = "";
	let spawnError: Error | undefined;
	let done = false;
	let busy = false;
	let lastIndex = 0;
	const complete = askModel(init, input.limits, transport, result, messages, signal);
	const kill = () => {
		child.kill("SIGKILL");
	};
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString()).slice(-1600);
	});
	child.on("error", (error) => {
		spawnError ??= error;
	});
	signal.addEventListener("abort", kill, { once: true });
	const send = (answer: DecisionChildAnswer | DecisionChildInput) => {
		if (child.connected) child.send(answer, () => {});
	};
	const answerRequest = async (request: ChildRequest) => {
		const answer: DecisionChildAnswer = { kind: "answer", index: request.index };
		if (signal.aborted) return;
		if (busy || request.index !== lastIndex + 1) {
			result.errors.push({ type: "model", message: "Unexpected request sequence from decision host." });
			kill();
			return;
		}
		busy = true;
		lastIndex = request.index;
		try {
			answer.message = await complete(request);
		} catch (error) {
			if (!signal.aborted) result.errors.push(asError(error, "model"));
		} finally {
			busy = false;
			if (!signal.aborted) send(answer);
		}
	};
	child.on("message", (raw: unknown) => {
		const event = raw as DecisionChildMessage;
		switch (event.kind) {
			case "inventory":
				result.exposure.loaded = event.loaded;
				result.exposure.core = event.core;
				break;
			case "error":
				result.errors.push(event.error);
				break;
			case "request":
				void answerRequest(event);
				break;
			case "result": {
				messages.push(event.message);
				const { toolCallId, toolName, content, isError } = event.message;
				result.choice.results.push({ callId: toolCallId, name: toolName, text: contentText(content), error: isError });
				if (event.scripted) result.exposure.delivery = "scripted-counterpart";
				break;
			}
			case "done":
				done = true;
				break;
		}
	});
	try {
		const closed = new Promise<{ code: number | null; received: NodeJS.Signals | null }>((settle) => {
			child.once("close", (code, received) => settle({ code, received }));
		});
		send(init);
		const { code, received } = await closed;
		signal.throwIfAborted();
		if (!done || code !== 0) {
			throw failure(
				"isolation",
				`Isolated host did not settle (${code ?? received ?? "no exit status"}). ${spawnError?.message ?? stderr}`.trim(),
			);
		}
	} finally {
		signal.removeEventListener("abort", kill);
	}
}

function candidateInventory(root: string, paths: string[]): DecisionExposure["candidate"] {
	const home = homedir();
	if (root === home || contained(root, home))
		throw failure("isolation", "The candidate root must not contain the caller's home.");
	const extensions = paths.map((path) => {
		if (!isAbsolute(path)) throw failure("surface", "Candidate entrypoints must be absolute paths.");
		const canonical = realpathSync(path);
		if (!contained(root, canonical) || !statSync(canonical).isFile()) {
			throw failure("surface", "Candidate entrypoints must be files inside the named checkout.");
		}
		return canonical;
	});
	if (new Set(extensions).size !== extensions.length) throw failure("surface", "Candidate entrypoints repeat.");
	return extensions.map((path) => ({
		path,
		digest: `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`,
	}));
}

function terminalError(error: unknown, caller?: AbortSignal, timeout?: AbortSignal): DecisionError {
	if (caller?.aborted && caller.reason === error)
		return { type: "cancelled", message: "The caller cancelled the decision." };
	if (timeout?.aborted && timeout.reason === error)
		return { type: "timeout", message: "The decision wall-time limit expired." };
	return asError(error, "blocked");
}

/** Run trusted candidate code only in the child. Only the calling process can use a provider. */
export async function runDecision(input: DecisionInput, options: DecisionOptions = {}): Promise<DecisionResult> {
	const messages: Message[] = [];
	const result: DecisionResult = {
		choice: { calls: [], text: "", results: [], complete: false },
		events: [],
		usage: summarizeUsage([], input.participant),
		effective: null,
		exposure: {
			host: "ordinary-sdk",
			isolation: null,
			candidate: [],
			loaded: [],
			core: [],
			requests: [],
			delivery: "none",
		},
		errors: [],
	};
	let sandbox: string | undefined;
	let socketRoot: string | undefined;
	let settle: (() => Promise<void>) | undefined;
	let timeout: AbortSignal | undefined;
	try {
		validate(input);
		timeout = AbortSignal.timeout(input.limits.timeoutMs);
		const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
		signal.throwIfAborted();
		if (process.platform !== "darwin")
			throw failure("isolation", "No supported isolated decision host on this platform.");
		const candidateRoot = realpathSync(options.candidateRoot ?? runnerRoot);
		result.exposure.candidate = candidateInventory(candidateRoot, input.extensions);
		const baseDirectory = options.runDirectory ?? tmpdir();
		mkdirSync(baseDirectory, { recursive: true });
		sandbox = realpathSync(mkdtempSync(join(baseDirectory, "decision-")));
		// Unix sockets have a short path limit. Do not send a candidate to a shared fallback directory.
		socketRoot = mkdtempSync("/private/tmp/d-");
		const world = await makeWorld(sandbox, socketRoot, signal);
		const node = realpathSync(process.execPath);
		const profile = sandboxProfile(sandbox, socketRoot, candidateRoot, node);
		const prepared = await modelTransport(input, options, signal);
		settle = prepared.settle;
		result.exposure.isolation = "macos-seatbelt";
		await runChild(
			{
				kind: "start",
				world: world.world,
				agentDir: world.agentDir,
				extensions: result.exposure.candidate.map(({ path }) => path),
				tools: input.tools,
				history: input.history,
				cue: { kind: input.cue.kind, text: input.cue.text },
				cueSource: input.cueSource,
				counterparts: input.counterparts,
				mode: input.mode ?? "trial",
				knockout: input.knockout,
				model: childModel(prepared.transport.model),
				thinking: input.participant.thinking,
			},
			world,
			profile,
			node,
			input,
			prepared.transport,
			result,
			messages,
			signal,
		);
	} catch (error) {
		result.errors.push(terminalError(error, options.signal, timeout));
	} finally {
		try {
			await settle?.();
		} finally {
			if (sandbox) rmSync(sandbox, { recursive: true, force: true });
			if (socketRoot) rmSync(socketRoot, { recursive: true, force: true });
		}
	}
	result.events = normalizePiTranscript(messages);
	result.usage = summarizeUsage(messages, input.participant);
	if (result.exposure.requests.length === 0 && result.errors.length === 0) {
		result.errors.push({ type: "surface", message: "The ordinary host did not request a model decision." });
	}
	if (result.errors.length > 0) result.choice.complete = false;
	return result;
}
