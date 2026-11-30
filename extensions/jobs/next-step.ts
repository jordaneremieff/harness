/**
 * The next step an agent takes while a background job runs, and the guard on checks in a row. When the host delivers
 * completions at the next tool boundary (`boundary`), a finished job arrives automatically after the current tool round
 * without interrupting in-flight tools, or starts the next turn/run when idle. Under end-of-turn delivery (`end`), the
 * completion waits until the agent stops calling tools. In either mode, repeated checks of a running job waste turns
 * without finishing the command sooner, so the third check of the same job in a row is refused.
 */

/** Where the completion arrives: `turn` for an ordinary session that offers `jobs_yield`, `run` for a Durable conversation. */
export type CompletionRoute = "turn" | "run";

/** When a queued completion enters a busy session: at the next tool boundary (`boundary`) or after the turn/run ends (`end`). */
export type DeliveryTiming = "boundary" | "end";

/** The number of the first check of one running job in a row that the guard refuses. */
export const CHECK_LIMIT = 3;

const ARRIVAL: Readonly<Record<CompletionRoute, Readonly<Record<DeliveryTiming, string>>>> = {
	turn: {
		boundary: "its completion arrives automatically at your next tool boundary once it finishes",
		end: "its completion message arrives only after your turn ends",
	},
	run: {
		boundary: "its completion arrives automatically at your next tool boundary once it finishes",
		end: "its completion arrives as a new input only after this run ends",
	},
};

const END: Readonly<Record<CompletionRoute, string>> = {
	turn: "call jobs_yield now, and the completion starts your next turn",
	run: "end this run now, and the completion starts the next run",
};

const START: Readonly<Record<CompletionRoute, string>> = {
	turn: "to start your next turn",
	run: "to start the next run",
};

const defaultTiming = (route: CompletionRoute): DeliveryTiming => (route === "run" ? "boundary" : "end");

/**
 * The `timeout` parameter text of both hosts. A command without a limit runs until it exits or is cancelled, so a hung
 * job never sends its completion.
 */
export const TIMEOUT_DESCRIPTION =
	"Time limit in seconds. No default: a command without one runs until it exits or is cancelled, so set one for every command that should finish.";

/**
 * How to choose a limit, for the guidance of each host: generous enough that a normal run on a loaded machine never
 * meets it, small enough that a hang ends within minutes instead of hours.
 */
export function timeoutGuidance(route: CompletionRoute): string {
	return `Unless you are asked otherwise, set timeout on every bash command that should finish, foreground or background: about three times its usual duration and at least 60 seconds, or a generous limit when you cannot estimate the duration. A hung command without a limit holds the ${route}, and a hung background job never sends its completion. Leave the limit out only for a server or watcher that you stop through jobs.`;
}

/**
 * The next step after `bash` admits a background job. A job without a time limit also gets the consequence of a hang
 * and distinguishes a concrete reason to intervene from an omitted limit alone.
 */
export function admittedNextStep(
	id: string,
	route: CompletionRoute,
	timeoutSeconds?: number,
	timing: DeliveryTiming = defaultTiming(route),
): string {
	const limit =
		timeoutSeconds === undefined
			? ` It has no time limit: if it hangs, no completion ever arrives ${START[route]}. Do not cancel solely because the limit was omitted. If continuing poses a concrete cost or hang risk, cancel the job if safe. Restart with timeout set only if the command is safe to repeat.`
			: "";
	return `Job ${id} runs in the background. ${capitalize(ARRIVAL[route][timing])}; do not check its status or logs to wait for it.${limit} Continue other ready work; if none is ready, ${END[route]}.`;
}

/** The next step after an allowed check of a running job; `check` is its number in the current streak. */
export function runningNextStep(
	id: string,
	check: number,
	route: CompletionRoute,
	timing: DeliveryTiming = defaultTiming(route),
): string {
	const arrival = ARRIVAL[route][timing];
	const opening =
		check > 1
			? `This is check ${check} of job ${id} in a row while it runs, and check ${CHECK_LIMIT} in a row is refused. If you are waiting for it to finish, stop checking: ${arrival}.`
			: timing === "boundary"
				? `Job ${id} still runs. Checking it again wastes turns and does not make it finish sooner: ${arrival}.`
				: `Job ${id} still runs. If you are waiting for it to finish, do not check it again: ${arrival}, so another check only postpones it.`;
	return `${opening} Continue other ready work; if none is ready, ${END[route]}.`;
}

/** The refusal of a check at or past the limit. */
export function refusedCheck(
	id: string,
	check: number,
	route: CompletionRoute,
	timing: DeliveryTiming = defaultTiming(route),
): string {
	const reason =
		timing === "boundary"
			? "and checks in a row waste turns without making it finish sooner"
			: `and checks in a row only hold the ${route} open as a timed wait`;
	return `Refused: this would be check ${check} of job ${id} in a row while it runs, ${reason}. This call returns nothing. ${capitalize(ARRIVAL[route][timing])}. Continue other ready work; if none is ready, ${END[route]}. A job that never exits, such as a server, sends no completion: to wait for a condition such as its readiness, start a finite job that exits once the condition holds.`;
}

/** A call of `jobs` that only reads: status, logs and list. Any other call, cancellation included, is other work. */
export function isJobRead(name: unknown, args: unknown): boolean {
	if (name !== "jobs" || typeof args !== "object" || args === null) return false;
	const action = (args as { action?: unknown }).action;
	return action === "status" || action === "logs" || action === "list";
}

/** Whether a model reply calls no tool: an answer, which ends every streak. */
export function callsNoTool(content: unknown): boolean {
	return !(
		Array.isArray(content) &&
		content.some(
			(part) => typeof part === "object" && part !== null && (part as { type?: unknown }).type === "toolCall",
		)
	);
}

/**
 * Checks of running jobs in a row, counted per job for one conversation. A check is a status read of a job whose
 * completion is still due, or a logs read of such a job that reaches the end of the readable output. A call of any
 * other tool that runs ends the streak, and so does a model reply without tool calls; an ordinary session also ends it
 * when a run starts. A call that never runs, because it was blocked, invalid or unknown, is no work and leaves the
 * streak as it was.
 */
export class CheckStreak {
	readonly #counts = new Map<string, number>();

	/** Records one check of a running job and returns its number in the streak. */
	check(id: string): number {
		const count = (this.#counts.get(id) ?? 0) + 1;
		this.#counts.set(id, count);
		return count;
	}

	end(): void {
		this.#counts.clear();
	}

	/** A settled or cancelled job sends its completion or none; its checks no longer wait for anything. */
	forget(id: string): void {
		this.#counts.delete(id);
	}

	get empty(): boolean {
		return this.#counts.size === 0;
	}
}

function capitalize(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}
