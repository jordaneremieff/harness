import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

import {
	type Api,
	type AssistantMessage,
	contentText,
	type Context,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	getSupportedThinkingLevels,
	type JsonObject,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type SystemMessage,
	type Tool,
	type ToolCall,
	toToolDeclaration,
	validateToolCall,
} from "@earendil-works/pi-ai";
import { createBashToolDefinition, createReadToolDefinition, ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { Choice, Cue, Feature } from "./expectation.mts";
import { includesText, removeFeature } from "./feature.mts";
import { limitModelOutput, normalizePiTranscript, summarizeUsage } from "./subjects/pi-sdk.mts";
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
	sections?: Record<string, string>;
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
	/** A fresh identity per decision; some providers refuse or misroute requests without one. */
	sessionId: string;
	onHttpStatus: (status: number) => void;
}

interface DecisionTransport {
	model: Model<Api>;
	complete(request: DecisionRequest): Promise<AssistantMessage>;
	settle?: () => Promise<void>;
}

export interface DecisionOptions {
	candidateRoot?: string;
	/** The trial owner may retain its evidence here; the decision host writes no evidence files. */
	runDirectory?: string;
	signal?: AbortSignal;
	grant?: InvocationGrant;
	transport?: Omit<DecisionTransport, "settle">;
}

export interface DecisionError {
	type:
		| "blocked"
		| "unsupported"
		| "extension-load"
		| "surface"
		| "counterpart"
		| "protocol"
		| "model"
		| "timeout"
		| "cancelled"
		| "turn-limit"
		| "output-limit";
	message: string;
	diagnostic?: {
		kind: "request-exception" | "error" | "aborted" | "length";
		httpStatus?: number;
	};
}

interface ObservedSurface {
	systemPrompt: string;
	sections: Record<string, string | null>;
	tools: Tool[];
}

export interface DecisionExposure {
	host: "synthetic";
	isolation: null;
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

interface Inventory {
	extensions: { path: string; tools: Tool[] }[];
	errors: { path: string; error: string }[];
}

const runnerRoot = fileURLToPath(new URL("..", import.meta.url));
const child = fileURLToPath(new URL("./decision-child.mts", import.meta.url));
const exec = promisify(execFile);
const firstTimestamp = 1_700_000_000_000;
const preamble = "You are an assistant. Use the available tools when appropriate to address the request.";

class DecisionFailure extends Error {
	readonly type: DecisionError["type"];
	readonly diagnostic?: DecisionError["diagnostic"];

	constructor(type: DecisionError["type"], message: string, diagnostic?: DecisionError["diagnostic"]) {
		super(message);
		this.type = type;
		this.diagnostic = diagnostic;
	}
}

function failure(type: DecisionError["type"], message: string): never {
	throw new DecisionFailure(type, message);
}

function modelFailure(kind: NonNullable<DecisionError["diagnostic"]>["kind"], httpStatus?: number): never {
	const message = kind === "request-exception" ? "Model request threw an exception." : `Model stopped with ${kind}.`;
	throw new DecisionFailure("model", message, {
		kind,
		...(httpStatus === undefined ? {} : { httpStatus }),
	});
}

async function within<T>(type: DecisionError["type"], work: () => T | Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof DecisionFailure) throw error;
		failure(type, error instanceof Error ? error.message : String(error));
	}
}

function validate(input: DecisionInput): void {
	for (const name of ["timeoutMs", "maxTurns", "maxOutputTokens"] as const) {
		const value = input.limits[name];
		if (!Number.isSafeInteger(value) || value <= 0) failure("blocked", `Invalid decision limit: ${name}.`);
	}
	if (input.limits.timeoutMs > 2_147_483_647) failure("blocked", "Decision timeout exceeds the timer range.");
	if (new Set(input.tools).size !== input.tools.length || input.tools.some((name) => !/^[\w-]+$/.test(name)))
		failure("surface", "Select exact, unique tool names.");
	if (input.cue.kind === "tool" && !(input.cueSource && "tool" in input.cueSource))
		failure("unsupported", "A tool cue needs its originating tool call.");
	if (input.knockout && "notice" in input.knockout) failure("unsupported", "This host does not remove notices.");
}

function candidateInventory(root: string, paths: string[]): DecisionExposure["candidate"] {
	const seen = new Set<string>();
	return paths.map((path) => {
		if (!isAbsolute(path)) failure("surface", "Candidate entrypoints must be absolute paths.");
		const canonical = realpathSync(path);
		const name = relative(root, canonical);
		if (!name || name === ".." || name.startsWith(`..${sep}`) || isAbsolute(name) || !statSync(canonical).isFile())
			failure("surface", "Candidate entrypoints must be files inside the named checkout.");
		if (seen.has(canonical)) failure("surface", "Candidate entrypoints repeat.");
		seen.add(canonical);
		return { path: canonical, digest: `sha256:${createHash("sha256").update(readFileSync(canonical)).digest("hex")}` };
	});
}

/** Scope discovery and default paths; this does not sandbox the trusted registration code. */
async function register(
	input: DecisionInput,
	options: DecisionOptions,
	exposure: DecisionExposure,
	signal: AbortSignal,
) {
	exposure.candidate = candidateInventory(realpathSync(options.candidateRoot ?? runnerRoot), input.extensions);
	const paths = exposure.candidate.map(({ path }) => path);
	const inventory = paths.length ? await loadDeclarations(paths, signal) : { extensions: [], errors: [] };
	const coreTools = [createReadToolDefinition("."), createBashToolDefinition(".")].map(toToolDeclaration);
	exposure.loaded = inventory.extensions.map(({ path, tools }) => ({
		path,
		registrations: tools.map(({ name }) => name),
	}));
	if (inventory.errors.length) failure("extension-load", inventory.errors.map(({ error }) => error).join("\n"));
	if (exposure.loaded.length !== paths.length || !paths.every((path) => exposure.loaded.some((e) => e.path === path)))
		failure("extension-load", "Pi did not load exactly the named candidate entrypoints.");
	const registered = inventory.extensions.flatMap(({ tools }) => tools);
	return input.tools.map((name) => {
		const matches = registered.filter((tool) => tool.name === name);
		if (matches.length > 1) failure("surface", `Multiple candidate registrations for ${name}.`);
		if (matches[0]) return matches[0];
		const core = coreTools.find((tool) => tool.name === name);
		if (!core) failure("unsupported", `No candidate or supported Pi core declaration for ${name}.`);
		exposure.core.push(name);
		return core;
	});
}

async function loadDeclarations(paths: string[], signal: AbortSignal): Promise<Inventory> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-declarations-"));
	try {
		const output = exec(process.execPath, [child, ...paths], {
			cwd,
			env: {
				HOME: cwd,
				USERPROFILE: cwd,
				TMPDIR: cwd,
				TMP: cwd,
				TEMP: cwd,
				PI_CODING_AGENT_DIR: cwd,
				PI_AGENT_DIR: cwd,
				JITI_FS_CACHE: "false",
			},
			windowsHide: true,
			signal,
			killSignal: "SIGKILL",
			maxBuffer: 2 * 1024 * 1024,
		});
		const closed = new Promise<void>((resolve) => output.child.once("close", () => resolve()));
		try {
			return JSON.parse((await output).stdout) as Inventory;
		} finally {
			await closed;
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

interface PhysicalModelLookup {
	getPhysicalModel(provider: string, id: string): Model<Api> | undefined;
}

function physicalModelFor(lookup: PhysicalModelLookup, participant: Participant): Model<Api> {
	const { provider, model: id } = participant;
	const model = lookup.getPhysicalModel(provider, id);
	if (!model || model.id !== id || model.provider !== provider)
		failure("unsupported", "Select an exact physical chat model.");
	if (model.compat && "allowedFallbackModels" in model.compat && model.compat.allowedFallbackModels?.length)
		failure("unsupported", "Select a physical model without configured fallbacks.");
	return model;
}

/** Validate the whole roster without completing a model request. */
export function preflightParticipants(lookup: PhysicalModelLookup, participants: readonly Participant[]): void {
	for (const participant of participants) reasoningFor(physicalModelFor(lookup, participant), participant.thinking);
}

async function modelTransport(
	input: DecisionInput,
	options: DecisionOptions,
	signal: AbortSignal,
): Promise<DecisionTransport> {
	const { provider, model: id } = input.participant;
	if (options.transport) {
		if (options.grant) failure("blocked", "Select either an injected transport or a live grant.");
		const { model } = options.transport;
		if (model.id !== id || model.provider !== provider)
			failure("blocked", "Injected model does not match the participant.");
		return options.transport;
	}
	const grant = options.grant;
	if (
		grant?.providerNetwork !== "approved-effects-only" ||
		!grant.credentialSources.home ||
		!grant.grantedEffects.includes("read-approved-model-credentials") ||
		!grant.grantedEffects.includes(`provider:${provider}`)
	)
		failure("blocked", `A live decision requires the home credential grant and provider:${provider} effect.`);
	const runtime = await ModelRuntime.create({ allowModelNetwork: false, signal });
	const model = physicalModelFor(runtime, input.participant);
	return {
		model,
		complete: ({ context, signal, maxTokens, reasoning, thinkingBudgets, sessionId, onHttpStatus }) =>
			runtime.completeSimple(limitModelOutput(model, maxTokens), context, {
				signal,
				maxTokens,
				reasoning,
				thinkingBudgets,
				sessionId,
				onResponse: ({ status }) => onHttpStatus(status),
				maxRetries: 0,
				cacheRetention: "none",
				disableContinuation: true,
			}),
		settle: () => runtime.settleCredentialWrites(),
	};
}

function bounded<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
	signal.throwIfAborted();
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		Promise.resolve()
			.then(() => {
				signal.throwIfAborted();
				return work();
			})
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}

function stageHistory(input: DecisionInput, system: SystemMessage, { model }: DecisionTransport): Message[] {
	const messages: Message[] = [system];
	const timestamp = () => firstTimestamp + messages.length;
	const assistant = (content: AssistantMessage["content"]): AssistantMessage => ({
		role: "assistant",
		provider: model.provider,
		model: model.id,
		api: model.api,
		content,
		timestamp: timestamp(),
		stopReason: content.some(({ type }) => type === "toolCall") ? "toolUse" : "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	for (const { role, text } of input.history) {
		messages.push(
			role === "user" ? { role, content: text, timestamp: timestamp() } : assistant([{ type: "text", text }]),
		);
	}
	if (input.cue.kind === "tool" && input.cueSource && "tool" in input.cueSource) {
		const { id, name, args, error } = input.cueSource.tool;
		messages.push(assistant([{ type: "toolCall", id, name, arguments: args }]));
		messages.push(toolResult(id, name, { text: input.cue.text, error }, timestamp()));
	} else messages.push({ role: "user", content: input.cue.text, timestamp: timestamp() });
	return messages;
}

function toolResult(
	id: string,
	name: string,
	reply: DecisionReply,
	timestamp: number,
): Extract<Message, { role: "toolResult" }> {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text: reply.text }],
		isError: reply.error === true,
		timestamp,
	};
}

function counterpart(input: DecisionInput, tools: Tool[]) {
	const remaining = new Map(Object.entries(input.counterparts ?? {}).map(([name, replies]) => [name, [...replies]]));
	return (call: ToolCall) => {
		let args: Record<string, unknown>;
		try {
			args = validateToolCall(tools, call);
		} catch (error) {
			failure("protocol", error instanceof Error ? error.message : String(error));
		}
		const replies = remaining.get(call.name);
		const index =
			replies?.findIndex(
				({ when }) =>
					!when ||
					Object.entries(when).every(([key, value]) => Object.hasOwn(args, key) && isDeepStrictEqual(args[key], value)),
			) ?? -1;
		if (!replies || index < 0) failure("counterpart", `No matching scripted reply for ${call.name}.`);
		return replies.splice(index, 1)[0];
	};
}

function observeSurface(messages: Message[]): ObservedSurface {
	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		sections: getCurrentSystemMessage(messages)?.sections ?? {},
		tools: getCurrentTools(messages),
	};
}

async function decide(
	input: DecisionInput,
	messages: Message[],
	observed: Message[],
	transport: DecisionTransport,
	result: DecisionResult,
	signal: AbortSignal,
) {
	const { thinking } = input.participant;
	const { model } = transport;
	const reasoning = reasoningFor(model, thinking);
	const respond = counterpart(input, getCurrentTools(messages));
	const seen = new Set(messages.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])));
	let budget = input.limits.maxOutputTokens;
	const sessionId = randomUUID();
	for (let batch = 1; batch <= input.limits.maxTurns; batch++) {
		signal.throwIfAborted();
		const maxTokens = Math.min(model.maxTokens, budget);
		if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0)
			failure("output-limit", "The output budget ended before settlement.");
		const context = { messages: structuredClone(messages) };
		const sentence = input.knockout && "sentence" in input.knockout && input.knockout.sentence;
		if (sentence && includesText(context.messages, sentence))
			failure("surface", "The removed text remains in the model request.");
		result.exposure.requests.push(observeSurface(messages));
		let httpStatus: number | undefined;
		const onHttpStatus = (status: number) => {
			if (Number.isInteger(status) && status >= 100 && status <= 599) httpStatus = status;
		};
		let message: AssistantMessage;
		try {
			message = await bounded(signal, () =>
				transport.complete({ context, maxTokens, reasoning, signal, sessionId, onHttpStatus }),
			);
		} catch {
			modelFailure("request-exception", httpStatus);
		}
		signal.throwIfAborted();
		const stable = stableResponse(message, firstTimestamp + messages.length);
		observed.push(stable);
		const calls = observeReply(stable, model, thinking, maxTokens, result, httpStatus);
		budget -= stable.usage.output;
		observeCalls(calls, seen, batch, result.choice);
		if (input.mode === "next-action" || !calls.length) {
			result.choice.complete = true;
			return;
		}
		messages.push(stable);
		for (const call of calls) {
			const reply = respond(call);
			const outcome = toolResult(call.id, call.name, reply, firstTimestamp + messages.length);
			messages.push(outcome);
			observed.push(outcome);
			result.choice.results.push({ callId: call.id, name: call.name, text: reply.text, error: outcome.isError });
			result.exposure.delivery = "scripted-counterpart";
		}
	}
	failure("turn-limit", "The decision turn limit ended before settlement.");
}

function reasoningFor(model: Model<Api>, thinking: ThinkingLevel): DecisionRequest["reasoning"] {
	if (!getSupportedThinkingLevels(model).includes(thinking))
		failure("unsupported", `The selected model does not support ${thinking} reasoning.`);
	return thinking === "off" ? undefined : thinking;
}

function stableResponse(message: AssistantMessage, timestamp: number): AssistantMessage {
	if (
		message?.role !== "assistant" ||
		!Array.isArray(message.content) ||
		!message.content.every(validContent) ||
		!validUsage(message.usage)
	) {
		failure("protocol", "Model response lacks assistant content or valid usage.");
	}
	const stable = { ...message, timestamp };
	delete stable.durationMs;
	return stable;
}

function validContent(part: AssistantMessage["content"][number]): boolean {
	switch (part?.type) {
		case "text":
			return typeof part.text === "string";
		case "thinking":
			return typeof part.thinking === "string";
		case "toolCall":
			return true;
		default:
			return false;
	}
}

function observeReply(
	message: AssistantMessage,
	model: Model<Api>,
	thinking: ThinkingLevel,
	maxTokens: number,
	result: DecisionResult,
	httpStatus?: number,
): ToolCall[] {
	result.effective = {
		provider: message.provider,
		model: message.model,
		thinking,
		responseModel: message.responseModel ?? null,
	};
	if (message.provider !== model.provider || message.model !== model.id || message.api !== model.api)
		failure("protocol", "The response route differs from the selected physical model.");
	if (message.usage.output > maxTokens) failure("output-limit", "Observed output exceeded the request budget.");
	if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length")
		modelFailure(message.stopReason, httpStatus);
	const calls = message.content.filter((part) => part.type === "toolCall");
	if (message.stopReason !== (calls.length ? "toolUse" : "stop"))
		failure("protocol", `Unexpected model stop reason: ${message.stopReason}.`);
	result.choice.text = contentText(message.content);
	return calls;
}

function observeCalls(calls: ToolCall[], seen: Set<string>, batch: number, choice: Choice) {
	for (const { id, name, arguments: args, argumentsError } of calls) {
		if (typeof id !== "string" || !id || typeof name !== "string" || !name || seen.has(id))
			failure("protocol", "Tool call has a missing or repeated identity.");
		seen.add(id);
		choice.calls.push({ id, batch, name, args });
		if (argumentsError || !args || typeof args !== "object" || Array.isArray(args))
			failure("protocol", `The model did not return valid JSON arguments for ${name}.`);
	}
}

function validUsage(usage: AssistantMessage["usage"] | undefined): boolean {
	return (
		!!usage?.cost &&
		[
			usage.input,
			usage.output,
			usage.reasoning ?? 0,
			usage.cacheRead,
			usage.cacheWrite,
			usage.totalTokens,
			usage.cost.total,
		].every((value) => Number.isFinite(value) && value >= 0)
	);
}

function decisionUsage(messages: Message[], participant: Participant, requests: number) {
	const summary = summarizeUsage(messages, participant);
	const responses = messages.filter((message) => message.role === "assistant");
	if (
		requests !== responses.length ||
		responses.some(({ stopReason }) => stopReason === "error" || stopReason === "aborted")
	) {
		const metadata = summary.metadata;
		return { ...summary, metadata: { ...metadata, observedCost: metadata?.cost ?? 0, cost: null, partial: true } };
	}
	return summary;
}

function errorOf(error: unknown, signal: AbortSignal, timeout: AbortSignal): DecisionError {
	if (signal.aborted)
		return signal.reason === timeout.reason
			? { type: "timeout", message: "The decision wall-time limit expired." }
			: { type: "cancelled", message: "The caller cancelled the decision." };
	const diagnostic = error instanceof DecisionFailure ? error.diagnostic : undefined;
	return {
		type: error instanceof DecisionFailure ? error.type : "blocked",
		message: error instanceof Error ? error.message : String(error),
		...(diagnostic ? { diagnostic } : {}),
	};
}

/** Observe a synthetic decision without a Pi session or a tool executor. */
export async function runDecision(input: DecisionInput, options: DecisionOptions = {}): Promise<DecisionResult> {
	const observed: Message[] = [];
	const result: DecisionResult = {
		choice: { calls: [], text: "", results: [], complete: false },
		events: [],
		usage: summarizeUsage([], input.participant),
		effective: null,
		exposure: {
			host: "synthetic",
			isolation: null,
			candidate: [],
			loaded: [],
			core: [],
			requests: [],
			delivery: "none",
		},
		errors: [],
	};
	const deadline = new AbortController();
	const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let transport: DecisionTransport | undefined;
	try {
		validate(input);
		signal.throwIfAborted();
		timer = setTimeout(() => deadline.abort(), input.limits.timeoutMs);
		let system: SystemMessage = {
			role: "system",
			content: preamble,
			timestamp: firstTimestamp,
			sections: { ...input.sections },
			toolsAdded: await within("extension-load", () => register(input, options, result.exposure, signal)),
		};
		if (input.knockout) {
			const change = await within("surface", () => removeFeature(system, input.knockout as Feature));
			result.exposure.knockout = { feature: input.knockout, removed: change.removed };
			system = change.system;
		}
		const notice = input.cueSource && "notice" in input.cueSource ? input.cueSource.notice : undefined;
		result.exposure.cue = {
			kind: input.cue.kind,
			role: input.cue.kind === "tool" ? "toolResult" : "user",
			...(notice ? { notice } : {}),
		};
		transport = await bounded(signal, () => modelTransport(input, options, signal));
		await decide(input, stageHistory(input, system, transport), observed, transport, result, signal);
	} catch (error) {
		result.errors.push(errorOf(error, signal, deadline.signal));
	} finally {
		if (transport?.settle) {
			const settled = transport.settle();
			try {
				await bounded(signal, () => settled);
			} catch (error) {
				void settled.catch(() => {});
				if (!result.errors.length) result.errors.push(errorOf(error, signal, deadline.signal));
			}
		}
		clearTimeout(timer);
	}
	result.events = normalizePiTranscript(observed);
	result.usage = decisionUsage(observed, input.participant, result.exposure.requests.length);
	if (result.errors.length) result.choice.complete = false;
	return result;
}
