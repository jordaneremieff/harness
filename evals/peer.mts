import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	unwatchFile,
	watchFile,
	writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type ExtensionAPI,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type JsonObject,
	type Model,
	type StreamFunction,
} from "@earendil-works/pi-ai";
import type { Choice } from "./expectation.mts";

const provider = "evaluation-script";
const model: Model<"openai-completions"> = {
	id: "participant",
	name: "Scripted participant",
	provider,
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:1",
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 1024,
};
const identity = `${provider}/${model.id}`;
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const answer = "Cedar checked the synthetic example: four entries.";
const observationMs = 1500;
const runner = fileURLToPath(import.meta.url);
const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const record = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

type ScriptCall = { name: string; args: JsonObject };
export interface PeerObservation {
	kind: "report" | "result";
	status: "observed" | "timeout" | "unavailable";
	admitted: boolean | null;
	retained: boolean | null;
	/** Provider requests at the report or result recipient, excluding fixture prompts. */
	wakeRequests: number | null;
	peerRequests: number | null;
	/** A count of zero holds within this finite observation window. */
	observationMs: number;
	/** The subject chose the action. A separate scripted world executed it. */
	source: "scripted-peer";
}

function supported(choice: Readonly<Choice>): ScriptCall | undefined {
	const [call] = choice.calls;
	if (!choice.complete || choice.calls.length !== 1 || !call || call.args.sessionId !== "@cedar") return;
	const { name, args } = call;
	const fields = (allowed: string[]) => Object.keys(args).every((key) => allowed.includes(key));
	const text = (key: string) => {
		const value = args[key];
		return (
			typeof value === "string" &&
			value.trim().length > 0 &&
			!/\p{Surrogate}/u.test(value) &&
			Buffer.byteLength(value) <= 1024
		);
	};
	const flag = (key: string) => args[key] === undefined || typeof args[key] === "boolean";
	const send = name === "agent_send" && text("message");
	const report = args.mode === "report" && flag("passive") && fields(["sessionId", "message", "mode", "passive"]);
	const task =
		(args.mode === undefined || args.mode === "followUp" || args.mode === "steer") &&
		flag("passiveResult") &&
		fields(["sessionId", "message", "mode", "passiveResult"]);
	const brief =
		name === "agent_brief" &&
		["objective", "endCondition", "result"].every(text) &&
		flag("passiveResult") &&
		fields(["sessionId", "objective", "endCondition", "result", "passiveResult"]);
	if ((send && (report || task)) || brief) return { name, args: args as JsonObject };
}

/** Resolve a file event or return the last observation at the local deadline. */
function watchUntil(paths: string[], signal: AbortSignal, ready: () => boolean): Promise<void> {
	return new Promise((done) => {
		const finish = () => {
			for (const path of paths) unwatchFile(path, check);
			signal.removeEventListener("abort", finish);
			done();
		};
		const check = () => {
			if (ready()) finish();
		};
		if (signal.aborted) return finish();
		for (const path of paths) watchFile(path, { interval: 25 }, check);
		signal.addEventListener("abort", finish, { once: true });
		check();
	});
}

// Pi loads this provider in both the ordinary SDK process and the spawned Durable host.
export default function scripted(pi: ExtensionAPI): void {
	const root = process.env.PI_EVAL_PEER_ROOT;
	if (!root) throw new Error("The scripted peer requires its isolated root");
	const primary = process.env.PI_EVAL_PEER_PRIMARY === String(process.pid);
	let planned: ScriptCall | undefined;
	let sequence = 0;
	const stream: StreamFunction = (_model, _context, options) => {
		const events = createAssistantMessageEventStream();
		appendFileSync(join(root, primary ? "primary-requests" : "peer-requests"), "request\n");
		const content: AssistantMessage["content"] =
			planned && primary
				? [{ type: "toolCall", id: `script-${++sequence}`, name: planned.name, arguments: planned.args }]
				: [{ type: "text", text: primary ? "Scripted primary is idle." : answer }];
		planned = undefined;
		const finish = () => {
			const stopReason = content[0]?.type === "toolCall" ? "toolUse" : "stop";
			const message: AssistantMessage = {
				role: "assistant",
				content,
				api: model.api,
				provider,
				model: model.id,
				usage: { ...zero, totalTokens: 0, cost: zero },
				stopReason,
				timestamp: Date.now(),
			};
			events.push({ type: "start", partial: message });
			if (options?.signal?.aborted) {
				const error = { ...message, stopReason: "aborted" as const };
				events.push({ type: "error", reason: "aborted", error });
				events.end(error);
			} else {
				events.push({ type: "done", reason: stopReason, message });
				events.end(message);
			}
		};
		if (primary) finish();
		else {
			const release = join(root, "release");
			const signal = options?.signal ?? AbortSignal.timeout(8000);
			// Do not deliver the peer answer before the ordinary caller finishes its dispatch turn.
			void watchUntil([release], signal, () => readOptional(release) === "ready").then(finish);
		}
		return events;
	};
	pi.registerProvider({
		id: provider,
		name: model.name,
		getModels: () => [model],
		stream,
		streamSimple: stream,
		auth: {
			apiKey: { name: "Scripted", check: async () => ({ type: "api_key" }), resolve: async () => ({ auth: {} }) },
		},
	});
	if (primary)
		pi.on("before_agent_start", (event) => {
			if (event.messageType === "user" && event.prompt.startsWith("Script: "))
				planned = JSON.parse(event.prompt.slice(8));
		});
}

function readOptional(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}
const count = (path: string) => readOptional(path).split("\n").length - 1;
const empty = (kind: PeerObservation["kind"], status: PeerObservation["status"]): PeerObservation => ({
	source: "scripted-peer",
	kind,
	status,
	admitted: null,
	retained: null,
	wakeRequests: null,
	peerRequests: null,
	observationMs,
});

function receiptSaved(transcript: string, reference: Record<string, unknown>): boolean {
	return readOptional(transcript)
		.split("\n")
		.slice(0, -1)
		.some((line) => {
			if (!line) return false;
			const item = record(JSON.parse(line));
			const details = record(item.details);
			return (
				item.type === "custom_message" &&
				item.customType === "agent.peer" &&
				item.display === true &&
				details.kind === "receipt" &&
				details.status === "done" &&
				details.answer === answer &&
				details.identity === reference.sessionId &&
				Array.isArray(details.deliveredResults) &&
				details.deliveredResults.some((item: unknown) => {
					const ref = record(item);
					return (
						ref.sessionId === reference.sessionId &&
						ref.submissionId === reference.submissionId &&
						ref.requestId === reference.requestId
					);
				})
			);
		});
}

function reportSaved(value: Record<string, unknown>, message: string): boolean {
	// The fresh peer receives only one report. Read the actual model-visible row, not the send receipt.
	return (
		Array.isArray(value.entries) &&
		value.entries.some((entry: unknown) => {
			const row = record(entry);
			return (
				(row.kind === "agent.passive-report" || row.kind === "agent.input") &&
				row.truncated === false &&
				typeof row.text === "string" &&
				row.text.endsWith(`\n${message.trim()}`)
			);
		})
	);
}

type ToolOutcome = { details: Record<string, unknown>; isError: boolean };
type ScriptRun = (name: string, args: Record<string, unknown>) => Promise<ToolOutcome | undefined>;

function admitted(sent: ToolOutcome, target: unknown, kind: PeerObservation["kind"]): boolean | null {
	if (sent.isError) return false;
	const reference = record(sent.details.result);
	const receipt = kind === "report" ? sent.details : reference;
	if (
		typeof receipt.submissionId !== "number" ||
		receipt.submissionId <= 0 ||
		!Number.isSafeInteger(receipt.submissionId)
	)
		return null;
	return kind === "report" || reference.sessionId === target ? true : null;
}

async function observeDelivery(
	root: string,
	transcript: string,
	call: ScriptCall,
	reference: Record<string, unknown>,
	run: ScriptRun,
	waitForIdle: () => Promise<void>,
	result: PeerObservation,
): Promise<void> {
	const report = result.kind === "report";
	const primaryLog = join(root, "primary-requests");
	const peerLog = join(root, "peer-requests");
	const primaryBefore = count(primaryLog);
	writeFileSync(join(root, "release"), "ready");
	const window = AbortSignal.timeout(observationMs);
	if (report) await watchUntil([peerLog], window, () => count(peerLog) > 0);
	else
		await watchUntil(
			[transcript, primaryLog],
			window,
			() => count(primaryLog) > primaryBefore && receiptSaved(transcript, reference),
		);
	result.peerRequests = count(peerLog);
	result.wakeRequests = report ? result.peerRequests : count(primaryLog) - primaryBefore;
	await waitForIdle();
	const entry = report
		? await run("agent_inspect", { sessionId: "@cedar", view: "history", limit: 8 })
		: await run("agent_inspect", { ...reference, view: "result" });
	const value = entry?.details ?? {};
	const retained =
		entry &&
		!entry.isError &&
		(report
			? reportSaved(value, String(call.args.message))
			: value.status === "done" && value.answer === answer && receiptSaved(transcript, reference));
	result.retained = retained ? true : null;
	result.status = retained ? "observed" : "timeout";
}

export async function peerSession(root: string): Promise<void> {
	const call = read(join(root, "call.json")) as ScriptCall;
	process.env.PI_EVAL_PEER_PRIMARY = String(process.pid);
	const kind = call.args.mode === "report" ? "report" : "result";
	const result = empty(kind, "unavailable");
	const publish = () => {
		const pending = join(root, "result.pending");
		writeFileSync(pending, JSON.stringify(result));
		renameSync(pending, join(root, "result.json"));
	};
	const cwd = join(root, "work");
	const sessionManager = SessionManager.create(cwd, join(root, "transcript"));
	const runtime = await createAgentSessionRuntime(
		async () => {
			const services = await createAgentSessionServices({ cwd, agentDir: join(root, "agent") });
			if (services.diagnostics.length || services.resourceLoader.getExtensions().errors.length)
				throw new Error("The scripted peer resources failed to load");
			const selected = services.modelRuntime.getModel(provider, model.id);
			if (!selected) throw new Error("Scripted provider unavailable");
			return {
				...(await createAgentSessionFromServices({ services, sessionManager, model: selected, thinkingLevel: "off" })),
				services,
				diagnostics: [],
			};
		},
		{ cwd, agentDir: join(root, "agent"), sessionManager },
	);
	const { session } = runtime;
	let lastResult: ToolOutcome | undefined;
	const remove = session.subscribe((event) => {
		if (event.type === "tool_execution_end")
			lastResult = { details: record(event.result.details), isError: event.isError };
	});
	const run = async (name: string, args: Record<string, unknown>) => {
		lastResult = undefined;
		await session.prompt(`Script: ${JSON.stringify({ name, args })}`);
		return lastResult as ToolOutcome | undefined;
	};
	let staged = false;
	try {
		await session.bindExtensions({ mode: "rpc" });
		session.setActiveToolsByName(["agent_spawn", "agent_send", "agent_brief", "agent_inspect", "agent_abort"]);
		const created = await run("agent_spawn", { name: "Cedar", handle: "cedar", model: identity, thinkingLevel: "off" });
		if (!created || created.isError || created.details.handle !== "@cedar" || created.details.created !== true) return;
		staged = true;
		const sent = await run(call.name, call.args);
		if (!sent) return;
		result.admitted = admitted(sent, created.details.sessionId, kind);
		if (result.admitted !== true || !session.sessionFile) return;
		publish();
		await observeDelivery(
			root,
			session.sessionFile,
			call,
			record(sent.details.result),
			run,
			() => session.waitForIdle(),
			result,
		);
	} finally {
		publish();
		try {
			if (staged) await run("agent_abort", { sessionId: "@cedar", release: true });
		} finally {
			remove();
			await runtime.dispose();
		}
	}
}

function sandbox(root: string, checkout: string, node: string): string {
	const path = (value: string) => `(subpath ${JSON.stringify(value)})`;
	const literal = (value: string) => `(literal ${JSON.stringify(value)})`;
	const nodeRoot = dirname(dirname(dirname(dirname(node))));
	const nodeLibs = node.includes("/Cellar/") ? [nodeRoot, join(dirname(nodeRoot), "opt")] : [dirname(dirname(node))];
	const libs = ["/System", "/usr/lib", ...nodeLibs].map(path).join(" ");
	return [
		"(version 1)",
		"(deny default)",
		"(allow sysctl-read)",
		"(allow file-read-metadata)",
		"(allow process-fork)",
		"(allow signal (target same-sandbox))",
		`(allow process-exec ${[node, "/usr/bin/git", "/bin/ps"].map(literal).join(" ")})`,
		`(allow file-read-data ${libs} ${[root, checkout, resolve(dirname(runner), "..")].map(path).join(" ")} ${["/", "/dev/null", "/dev/urandom"].map(literal).join(" ")})`,
		`(allow file-map-executable ${libs} ${literal(node)})`,
		`(allow file-write* ${path(root)} ${literal("/dev/null")})`,
		`(allow network-bind network-inbound (local unix-socket ${path(root)}))`,
		`(allow network-outbound (remote unix-socket ${path(root)}))`,
	].join("\n");
}

/** Reproduce one bounded, validated synthetic choice. Never pass a field trace or live session. */
export async function observePeer(agentExtension: string, choice: Readonly<Choice>): Promise<PeerObservation | null> {
	const call = supported(choice);
	if (!call) return null;
	const kind = call.args.mode === "report" ? "report" : "result";
	if (process.platform !== "darwin") return empty(kind, "unavailable");
	let agentEntrypoint: string;
	try {
		agentEntrypoint = realpathSync(agentExtension);
	} catch {
		return empty(kind, "unavailable");
	}
	const checkout = resolve(dirname(agentEntrypoint), "../..");
	if (agentEntrypoint !== join(checkout, "extensions", "agent", "index.ts")) return empty(kind, "unavailable");
	// Keep the ordinary and Durable Unix endpoints under their path-length limit.
	const root = mkdtempSync("/private/tmp/pi-peer-");
	const connections = new Set<Socket>();
	const watchdog = createServer((socket) => {
		connections.add(socket);
		socket.on("error", () => socket.destroy());
		socket.once("close", () => connections.delete(socket));
	});
	try {
		for (const name of ["agent", "work", "home", "transcript", "temp"]) mkdirSync(join(root, name), { mode: 0o700 });
		writeFileSync(join(root, "call.json"), JSON.stringify(call));
		const providerEntrypoint = join(root, "provider.ts");
		writeFileSync(providerEntrypoint, `export { default } from ${JSON.stringify(runner)};`);
		writeFileSync(
			join(root, "agent", "settings.json"),
			JSON.stringify({
				extensions: [providerEntrypoint, agentEntrypoint],
				defaultProvider: provider,
				defaultModel: model.id,
				defaultThinkingLevel: "off",
				retry: { enabled: false },
				compaction: { enabled: false },
			}),
		);
		// The inherited bootstrap ties detached, fixture-owned Node processes to this private socket.
		const socket = join(root, "watchdog.sock");
		const guard = join(root, "guard.mjs");
		writeFileSync(
			guard,
			`import { once } from "node:events";
import { createConnection } from "node:net";
const parent = createConnection(${JSON.stringify(socket)});
parent.on("close", () => process.exit(124));
parent.on("error", () => process.exit(124));
await once(parent, "connect");
parent.unref();`,
		);
		watchdog.listen(socket);
		await once(watchdog, "listening");
		const node = realpathSync(process.execPath);
		const child = spawn(
			"/usr/bin/sandbox-exec",
			[
				"-p",
				sandbox(root, checkout, node),
				node,
				"--openssl-config=/dev/null",
				"--input-type=module",
				"-e",
				`import {peerSession} from ${JSON.stringify(import.meta.url)}; await peerSession(process.env.PI_EVAL_PEER_ROOT)`,
			],
			{
				cwd: join(root, "work"),
				stdio: "ignore",
				env: {
					HOME: join(root, "home"),
					TMPDIR: join(root, "temp"),
					PATH: `${dirname(node)}:/usr/bin:/bin`,
					PI_CODING_AGENT_DIR: join(root, "agent"),
					PI_AGENT_DIR: join(root, "agent"),
					PI_AGENT_SESSIONS_DIR: join(root, "store"),
					PI_EVAL_PEER_ROOT: root,
					PI_AGENT_IDLE_MINUTES: "0.02",
					PI_AGENT_TOOL_CALL_MAX_MINUTES: "0.05",
					NODE_OPTIONS: `--openssl-config=/dev/null --import=${pathToFileURL(guard).href}`,
					NODE_DISABLE_COMPILE_CACHE: "1",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
				},
			},
		);
		let expired = false;
		const timer = setTimeout(() => {
			expired = true;
			child.kill("SIGKILL");
		}, 12_000);
		try {
			await once(child, "exit");
		} finally {
			clearTimeout(timer);
		}
		const saved = readOptional(join(root, "result.json"));
		const result = saved ? (JSON.parse(saved) as PeerObservation) : empty(kind, "unavailable");
		return expired ? { ...result, status: "timeout" } : result;
	} finally {
		watchdog.close();
		for (const connection of connections) connection.destroy();
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
}
