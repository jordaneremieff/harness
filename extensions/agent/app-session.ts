/**
 * The Agent app's backend: one JSON line per message on stdio between the native app and the
 * Agent extension's own roster, creation, observation and admission. Creation takes the same input
 * and checks as /agent new (new-agent.ts) and runs through the app's controller (app-runtime.ts); the
 * Pi session that opened the app is the creating owner and the caller of every control.
 */
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { appConversation, entryItems, type AppItem } from "./app-conversation.ts";
import type { AppRoster, AppRosterView } from "./app-roster.ts";
import type { AppRoute } from "./app-window.ts";
import type { AgentConversationEntry } from "./dashboard-types.ts";
import { expectedExecution, newAgentRequest, type NewAgentDefaults } from "./new-agent.ts";
import type { AppController, AppCreation } from "./app-runtime.ts";
import type { AppControls } from "./app-controls.ts";
import type { AppViews } from "./app-views.ts";
import type { AppThreads } from "./app-threads.ts";
import type { AppEfforts } from "./app-efforts.ts";
import {
	appDetailFacts,
	appTasks,
	appWork,
	readResult,
	resultCall,
	type AppDetails,
	type AppTasks,
} from "./app-work.ts";

/** Operations the page may ask for. Anything else is refused. */
export const APP_OPERATIONS = [
	"init",
	"preview",
	"start",
	"agents",
	"more",
	"watch",
	"unwatch",
	"earlier",
	"send",
	"stop",
	"reconnect",
	"control",
	"timers",
	"commands",
	"profile",
	"profile-save",
	"details",
	"result",
	"task-graph",
	"task-graph-stop",
	"views",
	"view-module",
	"view-request",
	"view-pane",
	"threads",
	"thread",
	"thread-post",
	"efforts",
	"effort-observe",
	"effort-message",
] as const;
type Operation = (typeof APP_OPERATIONS)[number];

export interface AppRequest {
	readonly id: number;
	readonly op: Operation;
	readonly [field: string]: unknown;
}

export interface AppSessionOptions {
	readonly controller: Pick<AppController, "create" | "caller" | "admit" | "source" | "manager" | "connect">;
	readonly creation: Pick<AppCreation, "trustUndecided">;
	readonly defaults: () => Promise<NewAgentDefaults>;
	readonly roster: Pick<AppRoster, "start" | "more" | "listed" | "close">;
	readonly controls: Pick<AppControls, "run" | "timers" | "commands" | "profile" | "saveProfile">;
	readonly views: Pick<AppViews, "views" | "module" | "request" | "openPane">;
	readonly threads: Pick<AppThreads, "list" | "read" | "post">;
	readonly efforts: Pick<AppEfforts, "read" | "observe" | "message">;
	readonly owner: string;
	/** Where the window opens first. */
	readonly route?: AppRoute;
	/** The agent this session's window showed last, and where the window records the next one. */
	readonly remembered?: string;
	readonly remember?: (sessionId: string) => void;
	readonly write: (message: Record<string, unknown>) => void;
}

const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** One parsed request line, or the reason it is refused. */
export function parseAppRequest(line: string): AppRequest | string {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return "The request is not JSON.";
	}
	if (!record(value) || !Number.isSafeInteger(value.id) || (value.id as number) < 1) return "The request has no id.";
	if (!APP_OPERATIONS.includes(value.op as Operation)) return `Unknown operation: ${String(value.op)}`;
	return value as AppRequest;
}

/**
 * Splits stdin into request lines at "\n" only. JSON escapes "\n" inside strings, while U+2028
 * and U+2029 may stay raw in JSON text, so a line reader that also ends lines there would cut a
 * request in two.
 */
export class RequestLines {
	private pending = "";

	push(chunk: string): string[] {
		const parts = (this.pending + chunk).split("\n");
		this.pending = parts.pop() ?? "";
		return parts.map((line) => line.replace(/\r$/u, "")).filter((line) => line.trim());
	}

	/** The text after the last newline, when the input ends without one. */
	end(): string[] {
		const rest = this.pending.trim() ? [this.pending] : [];
		this.pending = "";
		return rest;
	}
}

function values(value: unknown): Record<string, string> {
	if (!record(value)) throw new Error("The form values are missing.");
	const result: Record<string, string> = {};
	for (const [key, field] of Object.entries(value)) {
		if (typeof field !== "string") throw new Error(`The field ${key} is not text.`);
		result[key] = field;
	}
	return result;
}

function identity(value: unknown): string {
	if (typeof value !== "string" || !value || value.length > 512) throw new Error("The agent identity is missing.");
	return value;
}

/** Live frames can change many times a second; the page needs at most this rate. */
const EMIT_INTERVAL_MS = 150;
/** While the watched host is not live, how often the view rereads and tries to follow a new host. */
const RECONNECT_MS = 3000;
/** Committed entries the view keeps across live frames, which carry only a recent window. */
const KEPT_ENTRIES = 400;
/** Earlier entries one page of history reads. */
const EARLIER_ENTRIES = 100;

function startText(place: string, prompt: boolean, unconfirmed: boolean): string {
	if (unconfirmed)
		return `Created the agent in ${place}, but its first message was not confirmed. The text is in the message box; check the conversation before you send it again.`;
	return prompt ? `Started in ${place}.` : `Created an idle agent in ${place}.`;
}

export class AppSession {
	private watched?: {
		readonly id: string;
		readonly off: () => void;
		readonly timer: ReturnType<typeof setInterval>;
		readonly entries: Map<number, AgentConversationEntry>;
		nextBefore: number | null;
	};
	private emitTimer?: ReturnType<typeof setTimeout>;
	private emitting = false;
	private defaults?: NewAgentDefaults;
	/** One request identity per form until a start succeeds, so a retry never creates a second agent. */
	private creationId = randomUUID();

	private readonly options: AppSessionOptions;

	constructor(options: AppSessionOptions) {
		this.options = options;
	}

	async handle(line: string): Promise<void> {
		const request = parseAppRequest(line);
		if (typeof request === "string") {
			const id = (() => {
				try {
					const parsed = JSON.parse(line) as { id?: unknown };
					return Number.isSafeInteger(parsed.id) ? parsed.id : undefined;
				} catch {
					return undefined;
				}
			})();
			this.options.write(
				id === undefined ? { event: "protocol-error", error: request } : { id, ok: false, error: request },
			);
			return;
		}
		try {
			this.options.write({ id: request.id, ok: true, result: await this.run(request) });
		} catch (error) {
			this.options.write({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	}

	private async run(request: AppRequest): Promise<unknown> {
		switch (request.op) {
			case "init":
				this.defaults = await this.options.defaults();
				return {
					defaults: this.defaults,
					owner: this.options.owner,
					route: this.options.route ?? { view: "agents" },
					...(this.options.remembered ? { remembered: this.options.remembered } : {}),
				};
			case "agents":
				return this.options.roster.start();
			case "more":
				return this.options.roster.more();
			case "preview":
				return this.preview(values(request.values));
			case "start":
				return this.start(values(request.values));
			case "watch":
				return this.watch(identity(request.sessionId));
			case "send":
				return this.send(identity(request.sessionId), request.text, request.mode);
			case "unwatch":
				this.unwatch();
				return {};
			case "stop":
				return this.stop(identity(request.sessionId));
			case "reconnect":
				return this.reconnect(identity(request.sessionId));
			case "earlier":
				return this.earlier(identity(request.sessionId), request.before);
			case "control": {
				const id = identity(request.sessionId);
				const result = await this.options.controls.run(id, request.action, request.input);
				this.options.controller.source.refresh(id);
				return result;
			}
			case "timers":
				return this.options.controls.timers(identity(request.sessionId));
			case "commands":
				return { commands: (await this.options.controls.commands(identity(request.sessionId))) ?? null };
			case "profile":
				return this.options.controls.profile(identity(request.sessionId));
			case "profile-save":
				return this.options.controls.saveProfile(identity(request.sessionId), request.input);
			case "details":
				return this.details(identity(request.sessionId));
			case "result":
				return readResult(
					(call) => this.options.controller.manager.control("inspect", { ...call }, this.options.controller.caller),
					resultCall(request.call),
				);
			case "task-graph":
				return this.taskGraph(identity(request.sessionId));
			case "task-graph-stop":
				this.stopTaskGraph();
				return {};
			case "views":
				return this.options.views.views(identity(request.sessionId));
			case "view-module":
				return this.options.views.module(request.path);
			case "view-request":
				return this.options.views.request(request.token, request.data);
			case "view-pane":
				return this.options.views.openPane(request.token, request.argv);
			case "threads":
				return this.options.threads.list();
			case "thread":
				return this.options.threads.read(request.threadId, request.before);
			case "thread-post":
				return this.options.threads.post(request.input);
			case "efforts":
				return this.options.efforts.read();
			case "effort-observe":
				return this.options.efforts.observe(request.sessionId);
			case "effort-message":
				return this.options.efforts.message(request.sessionId, request.text);
		}
	}

	/** One passive status observation: the facts of the Details tab and the declared work. */
	private async details(id: string): Promise<AppDetails> {
		const status = await this.options.controller.manager.status(id);
		return { sessionId: id, facts: appDetailFacts(status), ...appWork(status) };
	}

	/** The agent whose live task graph the page shows; each graph change is sent as a `tasks` event. */
	private graph?: { readonly id: string; readonly off: () => void };

	/** Attach the live task graph of the agent's storage; it never starts a host. */
	private async taskGraph(id: string): Promise<AppTasks> {
		const source = this.options.controller.source;
		if (this.graph?.id !== id) {
			this.stopTaskGraph();
			let last = -1;
			const off = source.subscribe(() => {
				if (this.graph?.id !== id) return;
				void source.tasks(id).then((frame) => {
					if (this.graph?.id !== id || frame.revision === last) return;
					last = frame.revision;
					this.options.write({ event: "tasks", tasks: appTasks(id, frame) });
				});
			});
			this.graph = { id, off };
		}
		source.refreshTasks(id);
		try {
			return appTasks(id, await source.tasks(id));
		} catch (error) {
			return appTasks(id, undefined, error instanceof Error ? error.message : String(error));
		}
	}

	stopTaskGraph(): void {
		this.graph?.off();
		this.graph = undefined;
		this.options.controller.source.releaseTasks();
	}

	/** A roster change; the page keeps its scope, filter and selection. */
	roster(view: AppRosterView): void {
		this.options.write({ event: "agents", agents: view });
	}

	/** A later /agent from the opening session hands this window a route. */
	route(route: AppRoute): void {
		this.options.write({ event: "route", route });
	}

	/** One page of committed entries before `before`, oldest first, read from storage. */
	private async earlier(id: string, before: unknown): Promise<{ items: AppItem[]; before: number | null }> {
		if (!Number.isSafeInteger(before) || (before as number) < 1) throw new Error("The history position is missing.");
		const page = await this.options.controller.manager.snapshot(id, {
			before: before as number,
			limit: EARLIER_ENTRIES,
		});
		return { items: page.entries.flatMap((entry) => entryItems(entry)), before: page.nextBefore ?? null };
	}

	/** Start the agent's host if it is not live; retained unfinished work resumes and no input starts. */
	private async reconnect(id: string): Promise<{ text: string }> {
		await this.options.controller.connect(id);
		this.options.controller.source.refresh(id);
		this.scheduleEmit(id, true);
		return { text: "Reconnected. Unfinished work resumes; nothing new was sent." };
	}

	/**
	 * Show one conversation: the stored transcript first, then each live change at a bounded rate.
	 * Entries accumulate by id, so earlier messages stay while live frames carry only recent ones.
	 * While the host is not live, the view rereads storage and follows a restarted host.
	 */
	private async watch(id: string): Promise<{ sessionId: string }> {
		this.unwatch();
		try {
			this.options.remember?.(id);
		} catch {
			// The next window then opens on its first row; this one still shows the agent.
		}
		const { source, manager } = this.options.controller;
		source.select(id);
		const off = source.subscribe(() => this.scheduleEmit(id));
		const timer = setInterval(() => {
			if (source.availability(id)?.state === "live") return;
			source.refresh(id);
			this.scheduleEmit(id, true);
		}, RECONNECT_MS);
		timer.unref?.();
		const watched = {
			id,
			off,
			timer,
			entries: new Map<number, AgentConversationEntry>(),
			nextBefore: null as number | null,
		};
		this.watched = watched;
		const stored = await manager.snapshot(id).catch(() => undefined);
		if (stored && this.watched === watched) {
			this.keep(stored.entries);
			watched.nextBefore = stored.nextBefore ?? null;
		}
		await this.emit(id);
		return { sessionId: id };
	}

	unwatch(): void {
		if (this.watched) {
			this.watched.off();
			clearInterval(this.watched.timer);
		}
		this.watched = undefined;
		if (this.emitTimer) clearTimeout(this.emitTimer);
		this.emitTimer = undefined;
	}

	private keep(entries: readonly AgentConversationEntry[]): void {
		const kept = this.watched?.entries;
		if (!kept) return;
		for (const entry of entries) {
			const id = Number(entry.id);
			if (Number.isSafeInteger(id)) kept.set(id, entry);
		}
		if (kept.size <= KEPT_ENTRIES) return;
		const oldest = [...kept.keys()].sort((a, b) => a - b).slice(0, kept.size - KEPT_ENTRIES);
		for (const key of oldest) kept.delete(key);
		if (this.watched) this.watched.nextBefore = oldest.at(-1) ?? null;
	}

	private stored = false;

	private scheduleEmit(id: string, fromStorage = false): void {
		if (fromStorage) this.stored = true;
		if (this.emitTimer || this.watched?.id !== id) return;
		this.emitTimer = setTimeout(() => {
			this.emitTimer = undefined;
			void this.emit(id);
		}, EMIT_INTERVAL_MS);
	}

	private async emit(id: string): Promise<void> {
		if (this.emitting) {
			this.scheduleEmit(id);
			return;
		}
		this.emitting = true;
		const reread = this.stored;
		this.stored = false;
		try {
			const conversation = await this.read(id, reread);
			if (conversation) this.options.write({ event: "conversation", conversation });
		} catch (error) {
			if (this.watched?.id === id)
				this.options.write({
					event: "conversation-error",
					sessionId: id,
					error: error instanceof Error ? error.message : String(error),
				});
		} finally {
			this.emitting = false;
		}
	}

	/** The live frame while the host is live; otherwise the kept entries, reread from storage on request. */
	private async read(id: string, reread: boolean) {
		const source = this.options.controller.source;
		const frame = source.frame(id);
		const availability = source.availability(id)?.state ?? "pending";
		const live = frame !== undefined && availability === "live";
		const page = live ? frame : reread ? await this.options.controller.manager.snapshot(id) : undefined;
		const watched = this.watched;
		if (watched?.id !== id) return undefined;
		if (page) this.keep(page.entries);
		const entries = [...watched.entries.entries()].sort(([a], [b]) => a - b).map(([, entry]) => entry);
		return appConversation(
			id,
			{ entries, nextBefore: watched.nextBefore },
			live ? frame : undefined,
			availability,
			this.options.roster.listed(id),
		);
	}

	/** Operator input whose answer stays in the agent's own conversation; a stopped host restarts for it. */
	private async send(id: string, text: unknown, mode: unknown): Promise<{ text: string }> {
		if (typeof text !== "string" || !text.trim()) throw new Error("Write a message first.");
		const steer = mode === "steer";
		const receipt = (await this.options.controller.admit(id, text, steer ? "steer" : "followUp")) as {
			deduped?: boolean;
		} | null;
		this.options.controller.source.refresh(id);
		if (receipt?.deduped === true) return { text: "This message was already admitted." };
		return {
			text: steer
				? "Correction sent. The agent reads it at its next step."
				: "Message sent. The agent reads it when its current work allows.",
		};
	}

	/** Stop the agent's current work; history and the conversation stay. */
	private async stop(id: string): Promise<{ text: string }> {
		await this.options.controller.manager.control("abort", { sessionId: id }, this.options.controller.caller);
		return { text: "Stop requested for the current work. The conversation and its history stay." };
	}

	private async currentDefaults(): Promise<NewAgentDefaults> {
		this.defaults ??= await this.options.defaults();
		return this.defaults;
	}

	/** What Start would select and the first problem it would refuse, from the same checks as Start. */
	private async preview(staged: Record<string, string>): Promise<{ runsAs: string; problem?: string }> {
		const defaults = await this.currentDefaults();
		const runsAs = expectedExecution(staged, defaults);
		try {
			this.checked(staged, defaults);
			return { runsAs };
		} catch (error) {
			return { runsAs, problem: error instanceof Error ? error.message : String(error) };
		}
	}

	/** The New agent checks, then the directory and trust checks that creation itself would make. */
	private checked(staged: Record<string, string>, defaults: NewAgentDefaults) {
		const checked = newAgentRequest(staged, defaults);
		const typed = checked.spawn.cwd;
		const cwd = resolve(this.options.controller.caller.cwd, typeof typed === "string" ? typed : ".");
		if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
			throw new Error(`Directory: ${cwd} is not a directory.`);
		if (checked.spawn.trust === undefined && this.options.creation.trustUndecided(cwd))
			throw new Error(
				`Trust: ${cwd} has project files and no saved trust decision. Choose Trust or Do not trust under Directory and trust.`,
			);
		// A directory left at its default binds nothing, so an idle handle reuse keeps its own.
		return { cwd, request: typed === undefined ? checked : { ...checked, spawn: { ...checked.spawn, cwd } } };
	}

	private async start(
		staged: Record<string, string>,
	): Promise<{ sessionId?: string; text: string; unconfirmed?: boolean }> {
		const { cwd, request } = this.checked(staged, await this.currentDefaults());
		const result = await this.options.controller.create({ request, requestId: this.creationId, onCreated: () => {} });
		this.creationId = randomUUID();
		const prompt = typeof request.spawn.prompt === "string";
		// The controller keeps a receipt only when the first message was admitted.
		const unconfirmed = prompt && result.receipt === undefined && result.sessionId !== undefined;
		const text = startText(basename(cwd) || cwd, prompt, unconfirmed);
		return {
			...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
			text,
			...(unconfirmed ? { unconfirmed } : {}),
		};
	}
}
