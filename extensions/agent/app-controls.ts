/**
 * The Agent app's fixed list of agent controls and the reads their sheets need. Each control runs
 * through the Agent extension's own manager with the opening session as the caller, and answers
 * with the same outcome wording as the matching /agent command.
 */
import { randomUUID } from "node:crypto";
import { configureOutcome, releaseCommandOutcome, type ActionOutcome } from "./action-outcome.ts";
import type { AppController } from "./app-runtime.ts";
import {
	cancelAgentTimer,
	readAgentTimerRows,
	resetAgentContext,
	scheduleAgentInput,
	type ResetTimerDeps,
} from "./durable-reset-timers.ts";
import { AgentProfileSchema, ProfileUpdateSchema, type AgentProfile } from "./profile-schema.ts";
import { matchesSchema } from "./schema-check.ts";

/** Controls the page may run. Anything else is refused. */
export const APP_CONTROLS = [
	"configure",
	"fork",
	"rewind",
	"compact",
	"reset",
	"command",
	"schedule",
	"timer-cancel",
	"release",
] as const;
export type AppControl = (typeof APP_CONTROLS)[number];

/** Why an excluded model runs anyway: the operator picked it himself. */
const CONFIGURE_CITATION = "The operator chose this model in the Agent app's Configure sheet.";

/** A control's answer. `sessionId` names a new branch that the page opens. */
export interface AppControlResult {
	readonly text: string;
	readonly kind: NonNullable<ActionOutcome["kind"]>;
	readonly sessionId?: string;
}

/** One scheduled message as the Timers sheet lists it. */
export interface AppTimer {
	readonly timerId: number;
	readonly deadline: number;
	readonly status: string;
	readonly mode: string;
	readonly preview: string;
}

/** A native command the agent's live host lists. */
export interface AppCommand {
	readonly name: string;
	readonly description: string;
}

const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

function text(input: Record<string, unknown>, field: string, required = false): string | undefined {
	const value = input[field];
	if (value === undefined || value === "") {
		if (required) throw new Error(`The ${field} is missing.`);
		return undefined;
	}
	if (typeof value !== "string" || value.length > 100_000) throw new Error(`The ${field} is not text.`);
	return value;
}

function entry(input: Record<string, unknown>, required: boolean): string | undefined {
	const value = text(input, "entryId", required);
	if (value !== undefined && !/^\d+$/u.test(value)) throw new Error("The message has no committed entry.");
	return value;
}

/** The commands a `status` answer's inventory lists, or undefined without an inventory. */
function inventoryCommands(status: unknown): AppCommand[] | undefined {
	const inventory = record(status) && record(status.inventory) ? status.inventory : undefined;
	if (!inventory) return undefined;
	const contributions = Array.isArray(inventory.contributions) ? inventory.contributions.filter(record) : [];
	return contributions.flatMap((contribution) =>
		(Array.isArray(contribution.commands) ? contribution.commands.filter(record) : [])
			.filter((command) => typeof command.name === "string")
			.map((command) => ({
				name: command.name as string,
				description: typeof command.description === "string" ? command.description : "",
			})),
	);
}

export class AppControls {
	private readonly controller: Pick<AppController, "manager" | "caller">;
	private readonly label: (sessionId: string) => string;

	constructor(controller: Pick<AppController, "manager" | "caller">, label: (sessionId: string) => string) {
		this.controller = controller;
		this.label = label;
	}

	private control(method: string, input: Record<string, unknown>, launch?: boolean): Promise<unknown> {
		return this.controller.manager.control(
			method,
			input,
			this.controller.caller,
			launch === undefined ? undefined : { launch },
		);
	}

	private deps(): ResetTimerDeps {
		return { control: (method, input) => this.control(method, input), label: async (id) => this.label(id) };
	}

	async run(sessionId: string, action: unknown, value: unknown): Promise<AppControlResult> {
		if (!APP_CONTROLS.includes(action as AppControl)) throw new Error(`Unknown control: ${String(action)}`);
		const input = record(value) ? value : {};
		const result = await this.execute(sessionId, action as AppControl, input);
		return {
			text: result.text,
			kind: result.kind ?? "info",
			...(result.sessionId ? { sessionId: result.sessionId } : {}),
		};
	}

	private execute(sessionId: string, action: AppControl, input: Record<string, unknown>): Promise<ActionOutcome> {
		const label = this.label(sessionId);
		const handlers: Record<AppControl, typeof this.fork> = {
			configure: this.configure,
			fork: this.fork,
			rewind: this.rewind,
			compact: this.compact,
			reset: this.reset,
			command: this.command,
			schedule: this.schedule,
			"timer-cancel": this.cancelTimer,
			release: this.release,
		};
		return handlers[action].call(this, sessionId, input, label);
	}

	private async configure(sessionId: string, input: Record<string, unknown>, label: string): Promise<ActionOutcome> {
		const patch: Record<string, unknown> = {};
		const name = input.name;
		if (name !== undefined) {
			if (typeof name !== "string" || name.length > 256) throw new Error("The name is not text.");
			patch.name = name;
		}
		for (const field of ["label", "model", "thinkingLevel"] as const) {
			const value = text(input, field);
			if (value !== undefined) patch[field] = value;
		}
		if (!Object.keys(patch).length) throw new Error("Nothing changed; edit a field or Cancel.");
		if (input.override === true) patch.exclusionOverride = CONFIGURE_CITATION;
		const outcome = await configureOutcome(sessionId, label, () =>
			this.control("configure", { sessionId, ...patch, requestId: `app-configure:${randomUUID()}` }),
		);
		if (outcome.kind === "error") throw new Error(outcome.text);
		return outcome;
	}

	private async fork(sessionId: string, input: Record<string, unknown>, label: string): Promise<ActionOutcome> {
		const entryId = entry(input, false);
		const forked = (await this.control("fork", { sessionId, ...(entryId ? { entryId } : {}) })) as {
			identity?: string;
			status?: { name?: string };
		};
		if (!forked?.identity) throw new Error("The host did not return a branch identity.");
		return {
			text: `Created branch “${forked.status?.name ?? label}”. The source conversation is unchanged.`,
			sessionId: forked.identity,
			kind: "success",
		};
	}

	private async rewind(sessionId: string, input: Record<string, unknown>, label: string): Promise<ActionOutcome> {
		const entryId = entry(input, true);
		const correction = text(input, "correction", true)?.trim();
		if (!correction) throw new Error("Write the correction first.");
		const result = (await this.control("rewind", {
			sessionId,
			entryId,
			correction,
			origin: "operator",
		})) as { identity?: string };
		if (!result?.identity) throw new Error("The host did not return a rewind identity.");
		return {
			text: `Rewound “${label}” before that message; the new branch starts your correction.`,
			sessionId: result.identity,
			kind: "success",
		};
	}

	private async compact(sessionId: string, input: Record<string, unknown>, label: string): Promise<ActionOutcome> {
		const instructions = text(input, "instructions")?.trim();
		const result = (await this.control("compact", { sessionId, ...(instructions ? { instructions } : {}) })) as {
			status?: string;
		};
		const status = typeof result?.status === "string" ? result.status : "requested";
		return status === "completed"
			? { text: `Compacted “${label}”.`, kind: "success" }
			: { text: `Compaction ${status} for “${label}”.`, kind: "info" };
	}

	private async reset(sessionId: string, input: Record<string, unknown>): Promise<ActionOutcome> {
		const handoff = text(input, "handoff");
		const { text: answer, kind } = await resetAgentContext(this.deps(), {
			sessionId,
			...(handoff === undefined ? {} : { handoff }),
			operatorNotice: true,
		});
		return { text: answer, kind: kind ?? "info" };
	}

	private async command(sessionId: string, input: Record<string, unknown>, label: string): Promise<ActionOutcome> {
		const name = text(input, "name", true)?.trim();
		if (!name || /\s/u.test(name)) throw new Error("Choose or type one command name.");
		const result = (await this.control("command", {
			sessionId,
			name,
			args: text(input, "args") ?? "",
			origin: "operator",
		})) as { reloaded?: boolean; text?: string };
		if (result?.reloaded === true) return { text: `Reloaded host registrations for “${label}”.`, kind: "success" };
		if (typeof result?.text !== "string") throw new Error(`The host did not return a result for ${name}.`);
		return { text: result.text || `Ran ${name} on “${label}”.`, kind: "read" };
	}

	private async schedule(sessionId: string, input: Record<string, unknown>): Promise<ActionOutcome> {
		const message = text(input, "message", true) ?? "";
		const deliverAt = text(input, "deliverAt", true) ?? "";
		const { text: answer, kind } = await scheduleAgentInput(this.deps(), {
			sessionId,
			message,
			deliverAt,
			mode: input.mode === "steer" ? "steer" : "followUp",
		});
		return { text: answer, kind: kind ?? "info" };
	}

	private async cancelTimer(sessionId: string, input: Record<string, unknown>): Promise<ActionOutcome> {
		const timerId = input.timerId;
		if (!Number.isSafeInteger(timerId) || (timerId as number) < 1) throw new Error("Choose a scheduled message.");
		const { text: answer, kind } = await cancelAgentTimer(this.deps(), { sessionId, timerId: timerId as number });
		return { text: answer, kind: kind ?? "info" };
	}

	private async release(sessionId: string, _input: Record<string, unknown>, label: string): Promise<ActionOutcome> {
		const outcome = releaseCommandOutcome(await this.control("release", { sessionId }), label, sessionId);
		return { text: outcome.text, kind: outcome.kind ?? "info" };
	}

	/** The agent's scheduled messages, newest deadline last. */
	async timers(sessionId: string): Promise<AppTimer[]> {
		const rows = await readAgentTimerRows(this.deps(), sessionId);
		return rows
			.map((row) => ({
				timerId: row.timerId,
				deadline: row.deadline,
				status: row.live && row.status === "pending" ? "pending" : row.status,
				mode: row.mode,
				preview: row.messagePreview,
			}))
			.sort((a, b) => a.deadline - b.deadline);
	}

	/**
	 * The native commands the agent's running host lists. A host that is not running is never
	 * started for this list: the answer is undefined and the sheet takes a typed name.
	 */
	async commands(sessionId: string): Promise<AppCommand[] | undefined> {
		let status: unknown;
		try {
			status = await this.control("status", { sessionId }, false);
		} catch {
			return undefined;
		}
		const commands = inventoryCommands(status);
		if (!commands) return undefined;
		commands.push({ name: "reload", description: "Reload host registrations (needs an idle storage)" });
		return commands;
	}

	async profile(sessionId: string): Promise<AgentProfile> {
		const value = await this.control("profile-read", { sessionId });
		if (!matchesSchema(AgentProfileSchema, value)) throw new Error("The host answered with an invalid profile.");
		return value;
	}

	/**
	 * Save role and expertise against the revision the sheet read. A conflict saves nothing and
	 * answers with the current profile, so the sheet keeps the operator's text beside it.
	 */
	async saveProfile(
		sessionId: string,
		value: unknown,
	): Promise<{ outcome: "applied" | "conflict"; profile: AgentProfile }> {
		const input = record(value) ? value : {};
		const expectedRevision = text(input, "expectedRevision", true);
		const patch: Record<string, unknown> = {};
		for (const field of ["role", "expertise"] as const) {
			const given = input[field];
			if (given === undefined) continue;
			if (typeof given !== "string" || given.length > 16_384) throw new Error(`The ${field} is not text.`);
			patch[field] = given;
		}
		if (!Object.keys(patch).length) throw new Error("Nothing changed; edit the role or expertise.");
		const result = await this.control("profile-update", { sessionId, expectedRevision, ...patch });
		if (!matchesSchema(ProfileUpdateSchema, result)) throw new Error("The host answered with an invalid update.");
		return { outcome: result.outcome, profile: result.profile };
	}
}
