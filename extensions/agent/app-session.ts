/**
 * The New agent app's backend: one JSON line per message on stdio between the native app and the
 * Agent extension's own creation, observation and admission. Creation takes the same input and
 * checks as /agent new in the terminal (new-agent.ts) and runs through the attached terminal's
 * controller; the Pi session that opened the app is the creating owner.
 */
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { appConversation } from "./app-conversation.ts";
import { expectedExecution, newAgentRequest, type NewAgentDefaults } from "./new-agent.ts";
import type { TerminalController, TerminalCreation } from "./terminal-client.ts";

/** Operations the page may ask for. Anything else is refused. */
export const APP_OPERATIONS = ["init", "preview", "start", "watch", "send", "stop"] as const;
type Operation = (typeof APP_OPERATIONS)[number];

export interface AppRequest {
	readonly id: number;
	readonly op: Operation;
	readonly [field: string]: unknown;
}

export interface AppSessionOptions {
	readonly controller: Pick<TerminalController, "create" | "caller" | "admit" | "source" | "manager">;
	readonly creation: Pick<TerminalCreation, "trustUndecided">;
	readonly defaults: () => Promise<NewAgentDefaults>;
	readonly owner: string;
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

export class AppSession {
	private watched?: { readonly id: string; readonly off: () => void };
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
			this.options.write({ ...(id === undefined ? {} : { id }), ok: false, error: request });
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
				return { defaults: this.defaults, owner: this.options.owner };
			case "preview":
				return this.preview(values(request.values));
			case "start":
				return this.start(values(request.values));
			case "watch":
				return this.watch(identity(request.sessionId));
			case "send":
				return this.send(identity(request.sessionId), request.text, request.mode);
			case "stop":
				return this.stop(identity(request.sessionId));
		}
	}

	/** Show one conversation: the stored transcript first, then each live change, at a bounded rate. */
	private async watch(id: string): Promise<{ sessionId: string }> {
		this.unwatch();
		const source = this.options.controller.source;
		source.select(id);
		const off = source.subscribe(() => this.scheduleEmit(id));
		this.watched = { id, off };
		await this.emit(id);
		return { sessionId: id };
	}

	unwatch(): void {
		this.watched?.off();
		this.watched = undefined;
		if (this.emitTimer) clearTimeout(this.emitTimer);
		this.emitTimer = undefined;
	}

	private scheduleEmit(id: string): void {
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
		try {
			const source = this.options.controller.source;
			const frame = source.frame(id);
			const availability = source.availability(id)?.state ?? "pending";
			const page = frame && availability === "live" ? frame : await source.snapshot(id);
			if (this.watched?.id !== id) return;
			this.options.write({ event: "conversation", conversation: appConversation(id, page, frame, availability) });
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

	/** Operator input whose answer stays in the agent's own conversation; a stopped host restarts for it. */
	private async send(id: string, text: unknown, mode: unknown): Promise<{ text: string }> {
		if (typeof text !== "string" || !text.trim()) throw new Error("Write a message first.");
		const receipt = await this.options.controller.admit(id, text, mode === "steer" ? "steer" : "followUp");
		this.options.controller.source.refresh(id);
		return { text: receipt.text };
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
			newAgentRequest(staged, defaults);
			return { runsAs };
		} catch (error) {
			return { runsAs, problem: error instanceof Error ? error.message : String(error) };
		}
	}

	private async start(staged: Record<string, string>): Promise<{ sessionId?: string; text: string }> {
		const defaults = await this.currentDefaults();
		const checked = newAgentRequest(staged, defaults);
		const typed = checked.spawn.cwd;
		const cwd = resolve(this.options.controller.caller.cwd, typeof typed === "string" ? typed : ".");
		if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not a directory: ${cwd}`);
		if (checked.spawn.trust === undefined && this.options.creation.trustUndecided(cwd))
			throw new Error(
				`${cwd} has project resources and no saved trust decision. Choose Trust project files or Do not trust.`,
			);
		// A directory left at its default binds nothing, so an idle handle reuse keeps its own.
		const request = typed === undefined ? checked : { ...checked, spawn: { ...checked.spawn, cwd } };
		const result = await this.options.controller.create({ request, requestId: this.creationId, onCreated: () => {} });
		this.creationId = randomUUID();
		return { ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }), text: result.text };
	}
}
