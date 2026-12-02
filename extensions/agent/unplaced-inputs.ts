/** Admitted inputs that the recipient conversation holds in its inbox, not yet in its transcript. */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	defineDoc,
	defineTask,
	InboxDoc,
	LiveDoc,
	type ConversationId,
	type InboxItem,
	type Harness,
	type SubmissionId,
	type SubmissionRecord,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { onStoredCommit } from "./commit-observation.ts";
import { retainedReport, storeDeliveryRow } from "./delivery-store.ts";
import { openWorkItems } from "./open-work.ts";
import { RequestContextDoc } from "./request-context.ts";
import { inputLabel, type InputLabel } from "./input-entry.ts";
import type { ResultReference } from "./result-schema.ts";

export type InputClass =
	| "operator"
	| "steer"
	| "followUp"
	| "report"
	| "result"
	| "check-in"
	| "timer"
	| "thread-notice";

export type UnplacedInput = {
	requestId: string;
	submissionId: number;
	class: InputClass;
	/** External identity of the conversation that sent the input; empty when no session sent it. */
	sender: string;
	admittedAt: number;
	/** Exact result references from the admission, while the input remains in the inbox. */
	arrivedResults?: ResultReference[];
	/** True after the sender received the one notice about this recipient. */
	noticed: boolean;
};

export type UnplacedInputsState = {
	/** External identity of the conversation that holds these inputs, when an admission supplied it. */
	recipient?: string;
	/** The live `agent.unplaced-watch` task of the conversation. */
	watch?: number;
	inputs: UnplacedInput[];
};

export interface UnplacedAdmission {
	readonly submissionId: number;
	readonly class: InputClass;
	readonly sender: string;
	readonly admittedAt: number;
	/** External identity of the recipient conversation: the storage ID, or `storageId:conversationId`. */
	readonly recipient?: string;
}

/**
 * Where an admitted input is. `unplaced`: in the recipient's inbox. `placed`: in its transcript.
 * `withdrawn`: in neither; it left the inbox before placement, or the conversation has no such submission.
 */
export type Placement = "placed" | "unplaced" | "withdrawn";

/** Placement that a committed submission record states; `conversationId` rejects a record of another conversation. */
export function placementOf(record: SubmissionRecord | undefined, conversationId?: ConversationId): Placement {
	if (record === undefined || (conversationId !== undefined && record.conversationId !== conversationId))
		return "withdrawn";
	if (record.status === "queued") return "unplaced";
	// A settled input has an entry exactly when a boundary placed it before it ended.
	return record.status === "unanswered" && record.entry === undefined ? "withdrawn" : "placed";
}

export interface UnplacedSummary {
	readonly unplaced: number;
	/** Admission time of the oldest queued input; absent when none is queued. */
	readonly oldestAdmittedAt?: number;
}

export const UnplacedInputsDoc = defineDoc<UnplacedInputsState>({
	kind: "agent.unplaced-inputs",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => false,
	initial: () => ({ inputs: [] }),
});

async function queued(
	inputs: readonly UnplacedInput[],
	submission: (id: SubmissionId) => Promise<{ readonly status: string } | undefined>,
): Promise<UnplacedInput[]> {
	const retained: UnplacedInput[] = [];
	for (const input of inputs)
		if ((await submission(input.submissionId as SubmissionId))?.status === "queued") retained.push(input);
	return retained;
}

/** Drop every row whose submission left the inbox: placed, settled, or absent. */
export async function pruneUnplacedInputs(tx: Tx, conversationId: ConversationId): Promise<UnplacedInput[]> {
	const state = await tx.doc(UnplacedInputsDoc, conversationId);
	const retained = await queued(state.inputs, (id) => tx.submission(id));
	if (retained.length !== state.inputs.length) state.inputs.splice(0, state.inputs.length, ...retained);
	return state.inputs;
}

/**
 * Report the committed placement of one admitted submission and retain it while it is queued.
 * Call in a commit after the submit. A repeat for the same submission keeps the first admission time.
 * A submission that is absent or that left the inbox without an entry reads `withdrawn`, never `placed`.
 */
export async function recordUnplacedInput(
	tx: Tx,
	conversationId: ConversationId,
	admission: UnplacedAdmission,
): Promise<Placement> {
	const inputs = await pruneUnplacedInputs(tx, conversationId);
	const submission = await tx.submission(admission.submissionId as SubmissionId);
	if (submission?.status !== "queued" || submission.conversationId !== conversationId)
		return placementOf(submission, conversationId);
	const state = await tx.doc(UnplacedInputsDoc, conversationId);
	if (admission.recipient !== undefined) state.recipient = admission.recipient;
	if (!inputs.some((input) => input.submissionId === admission.submissionId))
		inputs.push({
			requestId: submission.requestId ?? "",
			submissionId: admission.submissionId,
			class: admission.class,
			sender: admission.sender,
			admittedAt: admission.admittedAt,
			noticed: false,
		});
	const watch = state.watch === undefined ? undefined : await tx.task(state.watch as TaskId);
	if (watch === undefined || watch.state.status === "terminal")
		state.watch = await tx.createTask(
			UnplacedWatchTask,
			{ conversationId },
			{ ownership: { kind: "conversation" }, conversationId, background: true },
		);
	return "unplaced";
}

/** Row fields of one queued input that its admission supplies; a repair without them reads its native entry. */
export interface QueuedInputRow {
	readonly submissionId: number;
	readonly requestId: string;
	readonly admittedAt: number;
	readonly label?: Pick<InputLabel, "class" | "sender">;
	readonly arrivedResults?: readonly ResultReference[];
	/**
	 * Class and sender for a native entry without a label; the sender also names the author of an operator entry,
	 * which carries no data. A labelled entry keeps its own class and sender.
	 */
	readonly fallback?: Pick<InputLabel, "class" | "sender">;
}

/** True when the inbox holds the row's input; a missing row is added once. */
function retainQueuedRow(inputs: UnplacedInput[], inbox: readonly InboxItem[], row: QueuedInputRow): boolean {
	const item = inbox.find((candidate) => candidate.id === row.submissionId);
	if (item === undefined || item.mode === "write") return false;
	if (inputs.some((input) => input.submissionId === row.submissionId)) return true;
	const label =
		row.label ?? inputLabel(item.entry ?? { kind: "pi.user" }, row.requestId, row.fallback?.sender) ?? row.fallback;
	inputs.push({
		requestId: row.requestId,
		submissionId: row.submissionId,
		class: label?.class ?? "followUp",
		sender: label?.sender ?? "",
		admittedAt: row.admittedAt,
		...(row.arrivedResults?.length ? { arrivedResults: [...row.arrivedResults] } : {}),
		noticed: false,
	});
	return true;
}

/**
 * Retain queued inputs in the commit that admits them, or in a repair commit. The table reads (prune and watch)
 * run now, before a `Conversation.admit(tx, draft)` admission; the returned write reads only documents, so it runs
 * after that admission in the same commit. An input that the native inbox does not hold is placed or withdrawn and
 * gets no row. A row keeps the label of its admission, else the class and sender of its native entry.
 */
export async function prepareQueuedInputs(
	tx: Tx,
	conversationId: ConversationId,
	recipient?: string,
): Promise<(rows: readonly QueuedInputRow[]) => Promise<boolean>> {
	const inputs = await pruneUnplacedInputs(tx, conversationId);
	const state = await tx.doc(UnplacedInputsDoc, conversationId);
	const watch = state.watch === undefined ? undefined : await tx.task(state.watch as TaskId);
	let watched = watch !== undefined && watch.state.status !== "terminal";
	return async (rows) => {
		const inbox = (await tx.doc(InboxDoc, conversationId)).items;
		let queuedAny = false;
		for (const row of rows) queuedAny = retainQueuedRow(inputs, inbox, row) || queuedAny;
		if (!queuedAny) return false;
		if (recipient !== undefined) state.recipient = recipient;
		if (!watched) {
			state.watch = await tx.createTask(
				UnplacedWatchTask,
				{ conversationId },
				{ ownership: { kind: "conversation" }, conversationId, background: true },
			);
			watched = true;
		}
		return true;
	};
}

/**
 * Restore the rows and the watch of queued inputs that have none, for example after an interruption between an
 * earlier admission and its bookkeeping. Each conversation with a queued input gets one commit; a row's wait counts
 * from this repair because the native record keeps no admission time.
 */
export async function repairQueuedInputs(
	harness: Harness,
	context: Context,
	now: () => number = Date.now,
	recipient?: (conversationId: ConversationId) => Promise<string | undefined>,
): Promise<void> {
	const queuedIds = new Map<ConversationId, SubmissionId[]>();
	for (const submission of (await harness.inspect(context)).submissions) {
		if (submission.status !== "queued" || submission.type !== "input") continue;
		queuedIds.set(submission.conversationId, [...(queuedIds.get(submission.conversationId) ?? []), submission.id]);
	}
	for (const [conversationId, ids] of queuedIds) {
		const identity = await recipient?.(conversationId);
		await harness.commit((tx) => repairConversation(tx, conversationId, ids, now(), identity), context);
	}
}

async function repairConversation(
	tx: Tx,
	conversationId: ConversationId,
	ids: readonly SubmissionId[],
	now: number,
	recipient: string | undefined,
): Promise<void> {
	const present = new Set((await tx.doc(UnplacedInputsDoc, conversationId)).inputs.map((input) => input.submissionId));
	const routes = (await tx.doc(RequestContextDoc, conversationId)).requests;
	const rows: QueuedInputRow[] = [];
	for (const id of ids) {
		if (present.has(id)) continue;
		const record = await tx.submission(id);
		if (record?.status !== "queued") continue;
		const requester = routes.find((route) => route.requestId === record.requestId)?.requester;
		rows.push({
			submissionId: id,
			requestId: record.requestId ?? "",
			admittedAt: now,
			...(requester === undefined ? {} : { fallback: { class: "followUp", sender: requester } }),
		});
	}
	const retain = await prepareQueuedInputs(tx, conversationId, recipient);
	const waiting = (await tx.doc(UnplacedInputsDoc, conversationId)).inputs.filter((input) => !input.noticed);
	if (rows.length === 0 && waiting.length === 0) return;
	await retain([
		...rows,
		...waiting.map((input) => ({
			submissionId: input.submissionId,
			requestId: input.requestId,
			admittedAt: input.admittedAt,
		})),
	]);
}

function summary(inputs: readonly UnplacedInput[]): UnplacedSummary {
	return inputs.length === 0
		? { unplaced: 0 }
		: { unplaced: inputs.length, oldestAdmittedAt: Math.min(...inputs.map((input) => input.admittedAt)) };
}

/** Count and oldest admission time of the rows that are still queued, without a write. */
export async function unplacedSummary(tx: Tx, conversationId: ConversationId): Promise<UnplacedSummary> {
	return summary(await queued((await tx.doc(UnplacedInputsDoc, conversationId)).inputs, (id) => tx.submission(id)));
}

/** Committed snapshot read of `unplacedSummary()` for observation code. */
export async function readUnplacedSummary(
	harness: Harness,
	conversationId: ConversationId,
	context: Context,
): Promise<UnplacedSummary> {
	const state = await harness.snapshot(UnplacedInputsDoc, conversationId, context);
	return summary(
		await queued(state?.inputs ?? [], async (id) => (await harness.submission(id, context))?.status(context)),
	);
}

/** An input that stays queued this long produces one notice to its sender. */
export const UNPLACED_NOTICE_MS = 5 * 60_000;

/** Classes that an agent or the operator sends on purpose; only these produce a notice. */
const EXPLICIT_CLASSES: ReadonlySet<InputClass> = new Set<InputClass>([
	"operator",
	"steer",
	"followUp",
	"report",
	"thread-notice",
]);

function at(time: number | undefined): string {
	return time === undefined ? "start unknown" : `first started at ${new Date(time).toISOString()}`;
}

/**
 * What the conversation does now, from its live state and task records: each running tool with the first start of its
 * task, else a blocking compaction, else a provider retry with its attempt, else the model step.
 */
export async function currentStep(tx: Tx, conversationId: ConversationId, maxAttempts?: number): Promise<string> {
	const live = await tx.doc(LiveDoc, conversationId);
	const started = async (taskId: TaskId | undefined): Promise<number | undefined> =>
		taskId === undefined ? undefined : (await tx.task(taskId))?.startedAt;
	const tools = [...(live.tools ?? []), ...(live.nestedTools ?? [])]
		.filter((tool) => tool.status === "running")
		.slice(0, 4);
	if (tools.length > 0) {
		const lines: string[] = [];
		for (const tool of tools) lines.push(`tool ${tool.name.slice(0, 80)}, ${at(await started(tool.taskId))}`);
		return lines.join("; ");
	}
	const compaction = live.compactions?.find((status) => status.blocking);
	if (compaction !== undefined)
		return `compaction, attempt ${compaction.attempt}, ${at(await started(compaction.taskId))}${compaction.retry === undefined ? "" : `, next attempt at ${new Date(compaction.retry.at).toISOString()}`}`;
	if (live.run === undefined) return "no run";
	const run = at(await started(live.run.taskId));
	if (live.generation?.retry !== undefined)
		return `provider retry, attempt ${live.generation.attempt}${maxAttempts === undefined ? "" : ` of ${maxAttempts}`}, next attempt at ${new Date(live.generation.retry.at).toISOString()}; model step ${run}`;
	return live.generation === undefined ? `between steps; run ${run}` : `model step, ${run}`;
}

/** Why a session is a requester of the conversation: the current run serves its request, or the conversation holds open declared work for it. */
type RequesterKind = "run" | "work";

/**
 * Reply recipients of the routed requests that the current run serves, and of the open declared work of the
 * conversation. A run that a result, a report or a check-in started has no routed input; its requesters are
 * the reply recipients of the open work.
 */
async function requestersOf(tx: Tx, conversationId: ConversationId): Promise<Map<string, RequesterKind>> {
	const requesters = new Map<string, RequesterKind>();
	const run = (await tx.doc(LiveDoc, conversationId)).run;
	const routes = (await tx.doc(RequestContextDoc, conversationId)).requests;
	for (const id of run?.inputs ?? []) {
		const requestId = (await tx.submission(id))?.requestId;
		const route = requestId === undefined ? undefined : routes.find((request) => request.requestId === requestId);
		if (route !== undefined) requesters.set(route.replyTo, "run");
	}
	for (const item of await openWorkItems(tx, conversationId))
		if (!requesters.has(item.replyTo)) requesters.set(item.replyTo, "work");
	return requesters;
}

async function writeNotice(
	tx: Tx,
	ownerId: string,
	senderIdentity: string,
	sourceId: string,
	message: string,
	passive: boolean,
	now: number,
): Promise<void> {
	if ((await retainedReport(tx, ownerId, sourceId)) !== undefined) return;
	await storeDeliveryRow(
		tx,
		"report",
		{
			sourceId,
			requestId: sourceId,
			ownerId,
			senderIdentity,
			message,
			replyTo: null,
			direct: true,
			...(passive ? { passive } : {}),
			acknowledged: false,
			createdAt: now,
		},
		true,
	);
}

type NoticeContext = {
	readonly tx: Tx;
	readonly conversationId: ConversationId;
	readonly state: UnplacedInputsState;
	readonly recipient: string;
	readonly now: number;
	readonly step: string;
};

function plural(count: number): string {
	return `${count} admitted input${count === 1 ? "" : "s"}`;
}

/**
 * The rows that stayed queued for the whole notice period, oldest first, and the count of the newer rows. Only the first
 * group is said to wait "for more than 5 minutes".
 */
function stuck(rows: readonly UnplacedInput[], now: number): { due: UnplacedInput[]; newer: number } {
	const due = rows
		.filter((row) => row.admittedAt + UNPLACED_NOTICE_MS <= now)
		.sort((left, right) => left.admittedAt - right.admittedAt);
	return { due, newer: rows.length - due.length };
}

function newerText(newer: number, owner: string): string {
	return newer === 0
		? ""
		: `; ${newer} newer input${newer === 1 ? "" : "s"}${owner} ${newer === 1 ? "waits" : "wait"} there too`;
}

/**
 * Mark every queued explicit row of the sender; write the notice unless an earlier explicit row of that sender already
 * produced it. An event row that was marked without a notice does not count as a notice to its sender. The one notice
 * stands for every marked row, so it is passive only when each of them is a thread notice.
 */
async function noticeSender(notice: NoticeContext, row: UnplacedInput): Promise<void> {
	const { state, recipient } = notice;
	const own = state.inputs.filter((input) => input.sender === row.sender && EXPLICIT_CLASSES.has(input.class));
	const repeat = own.some((input) => input.noticed);
	for (const input of own) input.noticed = true;
	if (repeat || row.sender === "" || row.sender === recipient) return;
	const { due, newer } = stuck(own, notice.now);
	const oldest = due[0] ?? row;
	const message = `Unplaced input notice: ${recipient} did not place ${plural(due.length)} from you for more than 5 minutes (oldest admitted ${new Date(oldest.admittedAt).toISOString()}, request ${oldest.requestId})${newerText(newer, " from you")}. Current step: ${notice.step}. The recipient places queued inputs at the end of its current tool round; nothing was withdrawn.`;
	await writeNotice(
		notice.tx,
		row.sender,
		recipient,
		`unplaced:${notice.conversationId}:${row.requestId}`,
		message,
		own.every((input) => input.class === "thread-notice"),
		notice.now,
	);
}

const REQUESTER_RELATION: Record<RequesterKind, string> = {
	run: "which serves your request",
	work: "which holds open declared work for your request",
};

/** One notice for each requester of the conversation that is not a noticed sender. */
async function noticeRequesters(notice: NoticeContext): Promise<void> {
	const { tx, conversationId, state, recipient } = notice;
	const run = (await tx.doc(LiveDoc, conversationId)).run;
	const requesters = [...(await requestersOf(tx, conversationId))].filter(
		([requester]) =>
			requester !== recipient &&
			!state.inputs.some((input) => input.sender === requester && input.noticed && EXPLICIT_CLASSES.has(input.class)),
	);
	if (requesters.length === 0) return;
	const { due, newer } = stuck(state.inputs, notice.now);
	if (due.length === 0) return;
	// One notice for each run. Without a run, inputs wait behind a stop or a failed run; the oldest waiting input
	// names that wait, so a later wait of other inputs sends its own notice.
	const wait = run === undefined ? `no-run:${due[0].submissionId}` : `run:${run.taskId}`;
	const childResult = due.some((row) => row.class === "result") ? " A child result is still in the inbox." : "";
	for (const [requester, kind] of requesters) {
		const message = `Unplaced input notice: ${recipient}, ${REQUESTER_RELATION[kind]}, did not place ${plural(due.length)} for more than 5 minutes (oldest admitted ${new Date(due[0].admittedAt).toISOString()})${newerText(newer, "")}.${childResult} Current step: ${notice.step}. The recipient places queued inputs at the end of its current tool round.`;
		await writeNotice(tx, requester, recipient, `unplaced:${conversationId}:${wait}`, message, false, notice.now);
	}
}

/**
 * Notify each sender of a due explicit input. A due explicit input or result also notifies the conversation's
 * requesters, except those covered by a sender notice. A result does not notify its producer as a sender.
 */
async function noticeDue(
	tx: Tx,
	conversationId: ConversationId,
	state: UnplacedInputsState,
	now: number,
	maxAttempts: number,
): Promise<void> {
	const due = state.inputs.filter((input) => !input.noticed && input.admittedAt + UNPLACED_NOTICE_MS <= now);
	const explicit = due.filter((input) => EXPLICIT_CLASSES.has(input.class));
	for (const row of due) if (!EXPLICIT_CLASSES.has(row.class)) row.noticed = true;
	if (explicit.length === 0 && !due.some((input) => input.class === "result")) return;
	const notice: NoticeContext = {
		tx,
		conversationId,
		state,
		recipient: state.recipient ?? String(conversationId),
		now,
		step: await currentStep(tx, conversationId, maxAttempts),
	};
	for (const row of explicit) if (!row.noticed) await noticeSender(notice, row);
	await noticeRequesters(notice);
}

/** One background task for each conversation; it ends when no queued row waits for its notice time. */
export const UnplacedWatchTask = defineTask<{ conversationId: number }, { phase: "watch" }, null>({
	name: "agent.unplaced-watch",
	version: 1,
	initial: () => ({ phase: "watch" }),
	phases: {
		watch: async (task, runtime, context) => {
			const id = task.input.conversationId as ConversationId;
			const now = runtime.now();
			const maxAttempts = runtime.settings.retry.enabled ? runtime.settings.retry.maxRetries + 1 : 1;
			await runtime.commit(async (tx) => {
				await pruneUnplacedInputs(tx, id);
				const state = await tx.doc(UnplacedInputsDoc, id);
				await noticeDue(tx, id, state, now, maxAttempts);
				const waiting = state.inputs.filter((input) => !input.noticed);
				if (waiting.length === 0) {
					if (state.watch === task.id) delete state.watch;
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}
				return {
					status: "sleeping",
					until: Math.min(...waiting.map((input) => input.admittedAt)) + UNPLACED_NOTICE_MS,
					checkpoint: { phase: "watch" },
				};
			}, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/**
 * End the watch of a conversation when no queued row waits for its notice any more. Returns true when a
 * watch was ended. The next queued admission starts a new watch.
 */
export async function endSettledWatch(
	harness: Harness,
	conversationId: ConversationId,
	context: Context,
): Promise<boolean> {
	if ((await harness.snapshot(UnplacedInputsDoc, conversationId, context))?.watch === undefined) return false;
	let watch: TaskId | undefined;
	await harness.commit(async (tx) => {
		const rows = await pruneUnplacedInputs(tx, conversationId);
		const state = await tx.doc(UnplacedInputsDoc, conversationId);
		if (state.watch === undefined || rows.some((row) => !row.noticed)) return;
		watch = state.watch as TaskId;
		delete state.watch;
	}, context);
	if (watch === undefined) return false;
	await harness.abortTask(watch, context);
	return true;
}

/**
 * Keeps no watch asleep behind a placed input. The watch sleeps to its notice time, and a sleeping task is live
 * work of its host; a stored change of a submission that is no longer queued (a boundary placed it, or a
 * settlement withdrew it) is the event that ends the watch of its conversation when nothing waits there.
 */
export class UnplacedWatchEnd {
	private readonly harness: Harness;
	private readonly report: (error: unknown) => void;
	private readonly pending = new Set<ConversationId>();
	private readonly detach: () => void;
	private running?: Promise<void>;
	private closed = false;

	constructor(harness: Harness, report: (error: unknown) => void) {
		this.harness = harness;
		this.report = report;
		this.detach = onStoredCommit(harness, (publication) => {
			for (const change of publication.changes)
				if (change.type === "submission" && change.value.status !== "queued")
					this.pending.add(change.value.conversationId);
			this.schedule();
		});
	}

	private schedule(): void {
		if (this.running !== undefined || this.closed || this.pending.size === 0) return;
		this.running = this.drain().finally(() => {
			this.running = undefined;
			this.schedule();
		});
	}

	private async drain(): Promise<void> {
		for (;;) {
			const next = this.pending.values().next();
			if (next.done || this.closed) return;
			this.pending.delete(next.value);
			try {
				await endSettledWatch(this.harness, next.value, BACKGROUND_CONTEXT);
			} catch (error) {
				// A closing Harness refuses the commit; the watch then ends at its own notice time after reopen.
				if (!this.closed)
					try {
						this.report(
							new Error("The unplaced-input watch of a conversation was not ended after its inputs left the inbox", {
								cause: error,
							}),
						);
					} catch {
						/* no further route */
					}
			}
		}
	}

	/** Resolves when no check is in flight. */
	async flush(): Promise<void> {
		while (this.running !== undefined) await this.running;
	}

	/** Stops observation and waits for the check in flight. */
	async close(): Promise<void> {
		this.closed = true;
		this.detach();
		this.pending.clear();
		await this.flush();
	}
}
