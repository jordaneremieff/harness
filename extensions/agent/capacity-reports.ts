/** Native child continuity facts, and capacity and planning-budget reports for exact reply recipients. */
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	AssistantEntry,
	InboxDoc,
	LiveDoc,
	type CommitPublication,
	type Conversation,
	type ConversationId,
	type Cursor,
	type EntryId,
	type EntryRecord,
	type Harness,
	type LiveState,
	type SubmissionId,
	type SubmissionRecord,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { onStoredCommit } from "./commit-observation.ts";
import {
	planningBudgetBody,
	planningBudgetCrossed,
	planningBudgetEscalationBody,
	planningBudgetEscalationId,
	planningBudgetOverrun,
	planningBudgetSelfBody,
	planningBudgetSelfId,
	planningBudgetSourceId,
} from "./continuity-budget.ts";
import { retainedReportRequest, unsettledIntentReader } from "./delivery-store.ts";
import { recordReportInTransaction } from "./durable-controls.ts";
import { canonicalIdentity } from "./native-identity.ts";
import { safeProviderError } from "./primary-observation.ts";
import { RequestContextDoc } from "./request-context.ts";
import type { ResultReference } from "./result-schema.ts";

const CHILD_CAPACITY_REPORT_PERCENT = 90;
/** Entry kind of the notice a conversation receives when it crosses its own planning budget. */
export const PLANNING_BUDGET_NOTICE_KIND = "agent.planning-budget";
const PREDECESSOR_SCAN_ENTRIES = 64;

/** `producerRunId` is `runIdentity()` of the producer's run, so one run has one identity for all its tool rounds. */
export function childCapacityRequestId(ownerId: string, producerIdentity: string, producerRunId: number): string {
	return `child-capacity:${createHash("sha256")
		.update(JSON.stringify([ownerId, producerIdentity, producerRunId]))
		.digest("hex")}`;
}

/**
 * A run is named by the first input it started with. Durable starts every run with at least one input,
 * only appends later ones, and empties the list once the run answered; `LiveRun.taskId` moves to a new
 * generation after each tool round and `LiveRun.first` can appear after the run started, so neither names
 * the run. Undefined for a run that answered and only waits for its after-run tasks.
 */
export function runIdentity(run: { readonly inputs: readonly number[] }): number | undefined {
	return run.inputs[0];
}

/** Exact-model planning budget in tokens; undefined when the operator configured none. */
export type PlanningBudgetLookup = (provider: string, modelId: string) => number | undefined;

type ChildContinuityFact = {
	tokens?: number;
	window?: number;
	compactionFailure?: { trigger: string; error: string };
	unavailable?: string;
};

/** Context tokens of a completed provider response; an unfinished or failed response measures nothing. */
function completedUsage(message: AssistantMessage): number | undefined {
	if (
		message.stopReason === "pending" ||
		message.stopReason === "error" ||
		message.stopReason === "aborted" ||
		message.stopReason === "deferred"
	)
		return undefined;
	const tokens = calculateContextTokens(message.usage);
	return Number.isFinite(tokens) && tokens > 0 ? tokens : undefined;
}

function positive(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

function modelWindow(models: () => Models, provider: string, modelId: string): number | undefined {
	try {
		return positive(models().getModel(provider, modelId)?.contextWindow);
	} catch {
		return undefined;
	}
}

function usedPercent(tokens: number, window: number): number {
	return Math.floor((tokens / window) * 100);
}

/** The active context supplies the newest usage; a context without a completed response has none. */
export async function childContinuityFact(
	harness: Harness,
	conversationId: ConversationId,
	models: () => Models,
	context: Context,
): Promise<ChildContinuityFact> {
	try {
		const conversation = await harness.conversation(conversationId, context);
		if (conversation === undefined) return { unavailable: "the native conversation is not retained" };
		const view = await conversation.context(context);
		const message = view.messages.findLast(
			(item): item is AssistantMessage => item.role === "assistant" && completedUsage(item) !== undefined,
		);
		const tokens = message === undefined ? undefined : completedUsage(message);
		const window = message === undefined ? undefined : modelWindow(models, message.provider, message.model);
		const failure = (await harness.snapshot(LiveDoc, conversationId, context))?.compactionFailure;
		return {
			...(tokens === undefined ? {} : { tokens }),
			...(window === undefined ? {} : { window }),
			...(failure === undefined
				? {}
				: { compactionFailure: { trigger: failure.trigger, error: safeProviderError(failure.error, 512).text } }),
		};
	} catch {
		return { unavailable: "the native continuity fact read failed" };
	}
}

const UNUSABLE_ANSWER =
	"The child returned no usable answer. The facts above are its last observed state; they do not predict the next attempt. Inspect the child (agent_inspect) before another send. If its context is near the window or a compaction failed, agent_compact with instructions or agent_reset with a handoff that names its latest handover or checkpoint can restore room.";

/** Lines for a delivered child result; `unusable` marks an unanswered result or an empty answer. */
export function continuityLines(fact: ChildContinuityFact, unusable = false): string[] {
	const lines: string[] = [];
	if (fact.unavailable !== undefined) lines.push(`Child continuity facts are unavailable: ${fact.unavailable}.`);
	if (fact.tokens !== undefined)
		lines.push(
			fact.window === undefined
				? `Child context use: ${fact.tokens} tokens; context window unavailable.`
				: `Child context use: ${fact.tokens} of ${fact.window} tokens (${usedPercent(fact.tokens, fact.window)}%, newest assistant usage).`,
		);
	if (fact.compactionFailure !== undefined)
		lines.push(`Last child compaction failure (${fact.compactionFailure.trigger}): ${fact.compactionFailure.error}`);
	if (unusable) lines.push(UNUSABLE_ANSWER);
	return lines;
}

type RunRef = { taskId: TaskId; id?: number };
type Usage = { tokens: number; runId?: number };
/** `seeded` means the predecessor of the next sample is known in memory, also when there is none. */
type Track = { run?: RunRef; last?: Usage; seeded: boolean };
type Sample = {
	entryId: EntryId;
	tokens: number;
	model: string;
	window?: number;
	budget?: number;
	runId?: number;
};
type CapacityReport = Sample & { runId: number; window: number };
type BudgetReport = Sample & { runId: number; budget: number };
type SelfNotice = Sample & { budget: number; observedAt: number };
/** One slot per report kind: a newer run replaces an ended one, whose report can no longer name a live run. */
type Pending = {
	capacity?: CapacityReport;
	budget?: BudgetReport;
	overrun?: BudgetReport;
	self?: SelfNotice;
	seed?: SelfNotice;
};
type Changes = { live?: LiveState; retired?: true; entries: EntryRecord[] };
type ReportKey = (ownerId: string) => string;
type ReportDraft = { key: ReportKey; message: string; passive?: true; supersededBy?: ReportKey };

/** A run that answered keeps its task and loses its inputs; it stays the run observed before. */
function runRef(live: LiveState, before: RunRef | undefined): RunRef | undefined {
	if (live.run === undefined) return undefined;
	const id = runIdentity(live.run) ?? (before?.taskId === live.run.taskId ? before.id : undefined);
	return { taskId: live.run.taskId, ...(id === undefined ? {} : { id }) };
}

/**
 * Whether an entry was appended after a live run started. A run that an input started begins at the
 * entry that placed that input. A run that an idle continue started places no entry: the commit that
 * creates the continue also starts its run, and every ID of a storage comes from one increasing
 * sequence, so an entry with a greater ID than the continue was appended in that run.
 */
async function inRun(tx: Tx, runId: number, entryId: EntryId): Promise<boolean> {
	const first = await tx.submission(runId as SubmissionId);
	if (first?.type === "input") return first.entry !== undefined && entryId > first.entry;
	return first?.type === "continue" && entryId > first.id;
}

/** An assistant entry belongs to the run whose generation appended it. */
function owningRun(entry: EntryRecord, after: RunRef | undefined, before: RunRef | undefined): RunRef | undefined {
	if (entry.byTaskId === undefined) return undefined;
	if (after?.taskId === entry.byTaskId) return after;
	return before?.taskId === entry.byTaskId ? before : undefined;
}

function groupChanges(publication: CommitPublication): Map<ConversationId, Changes> {
	const groups = new Map<ConversationId, Changes>();
	const group = (id: ConversationId): Changes => {
		const found = groups.get(id) ?? { entries: [] };
		groups.set(id, found);
		return found;
	};
	for (const change of publication.changes) {
		if (change.type === "entry") group(change.value.conversationId).entries.push(change.value);
		else if (change.type === "document" && change.record.kind === "pi.live" && change.conversationId !== undefined) {
			if (change.kind === "retire") group(change.conversationId).retired = true;
			else group(change.conversationId).live = change.value as LiveState;
		}
	}
	return groups;
}

function entryUsage(entry: EntryRecord): { message: AssistantMessage; tokens: number } | undefined {
	if (!AssistantEntry.is(entry)) return undefined;
	for (const message of entry.model ?? []) {
		if (message.role !== "assistant") continue;
		const tokens = completedUsage(message);
		if (tokens !== undefined) return { message, tokens };
	}
	return undefined;
}

/** Newest completed usage before `before` in the same context episode, within a bounded scan. */
async function previousUsage(
	tx: Tx,
	conversationId: ConversationId,
	before: EntryId,
): Promise<{ entryId: EntryId; tokens: number } | undefined> {
	if (before <= 1) return undefined;
	let cursor: Cursor | undefined;
	let visited = 0;
	do {
		const page = await tx.scanEntries(
			{ conversationId, maxEntryId: (before - 1) as EntryId, order: "descending" },
			32,
			cursor,
		);
		for (const entry of page.items) {
			if (entry.head !== undefined) return undefined;
			const usage = entryUsage(entry);
			if (usage !== undefined) return { entryId: entry.id, tokens: usage.tokens };
		}
		visited += page.items.length;
		cursor = page.next;
	} while (cursor !== undefined && visited < PREDECESSOR_SCAN_ENTRIES);
	return undefined;
}

/** Model-origin reply recipients of a run's inputs, each with every exact input it owns in that run. */
async function runRecipients(
	tx: Tx,
	conversationId: ConversationId,
	sender: string,
	inputs: readonly SubmissionId[],
): Promise<Map<string, ResultReference[]>> {
	const routes = (await tx.doc(RequestContextDoc, conversationId)).requests;
	const owners = new Map<string, ResultReference[]>();
	const submissions: Extract<SubmissionRecord, { type: "input" }>[] = [];
	for (const id of inputs) {
		const input = await tx.submission(id);
		if (input?.type === "input" && input.conversationId === conversationId) submissions.push(input);
	}
	// The inputs of a live run have not settled, so the reader finds each retained intent and creates no row.
	const intentOf = await unsettledIntentReader(tx);
	for (const input of submissions) {
		if (input.requestId === undefined) continue;
		const intent = await intentOf(conversationId, input.requestId);
		const route = routes.find((item) => item.requestId === input.requestId);
		const ownerId = intent?.ownerId ?? route?.replyTo;
		if (ownerId === undefined || (intent?.origin ?? route?.origin) !== "model") continue;
		const results = owners.get(ownerId) ?? [];
		owners.set(ownerId, results);
		results.push({ sessionId: sender, submissionId: input.id, requestId: input.requestId });
	}
	return owners;
}

function currentSample<T extends Sample>(sample: T | undefined, runId: number, headId: number): T | undefined {
	return sample?.runId === runId && sample.entryId > headId ? sample : undefined;
}

async function selfNoticePrecedes(
	tx: Tx,
	conversationId: ConversationId,
	headId: number,
	sample: Sample,
): Promise<boolean> {
	const notice = await tx.submissionByRequest(conversationId, planningBudgetSelfId(headId));
	// Admission can queue a write. Only its placed entry proves it precedes the sampled response.
	return (
		notice?.type === "write" &&
		notice.status === "done" &&
		notice.entry !== undefined &&
		notice.entry > headId &&
		notice.entry < sample.entryId
	);
}

async function reportDrafts(
	tx: Tx,
	conversationId: ConversationId,
	sender: string,
	runId: number,
	pending: Pending,
): Promise<ReportDraft[]> {
	const headId = (await tx.latestHeadMarker(conversationId))?.id ?? 0;
	const drafts: ReportDraft[] = [];
	const budget = currentSample(pending.budget, runId, headId);
	if (budget !== undefined)
		drafts.push({
			key: (ownerId) => planningBudgetSourceId(ownerId, sender, runId),
			message: planningBudgetBody(sender, budget.tokens, budget.budget, budget.model),
			passive: true,
		});
	const windowKey: ReportKey = (ownerId) => childCapacityRequestId(ownerId, sender, runId);
	const capacity = currentSample(pending.capacity, runId, headId);
	if (capacity !== undefined) {
		drafts.push({
			key: windowKey,
			message: `Child ${sender} reported context use of ${usedPercent(capacity.tokens, capacity.window)}% (${capacity.tokens} of ${capacity.window} tokens, newest assistant usage) in its current run. This report does not stop or change the child. If it needs room, agent_compact with instructions or agent_reset with a handoff can provide it.`,
		});
	} else {
		const overrun = currentSample(pending.overrun, runId, headId);
		if (overrun !== undefined && (await selfNoticePrecedes(tx, conversationId, headId, overrun)))
			drafts.push({
				key: (ownerId) => planningBudgetEscalationId(ownerId, sender, runId, headId),
				message: planningBudgetEscalationBody(sender, overrun.tokens, overrun.budget, overrun.model),
				supersededBy: windowKey,
			});
	}
	return drafts;
}

async function newReportKey(tx: Tx, ownerId: string, draft: ReportDraft): Promise<string | undefined> {
	const requestId = draft.key(ownerId);
	// A later round of the same run names another current task; it must not rewrite the retained report.
	if ((await retainedReportRequest(tx, ownerId, requestId)) !== undefined) return undefined;
	const supersedingId = draft.supersededBy?.(ownerId);
	if (supersedingId !== undefined && (await retainedReportRequest(tx, ownerId, supersedingId)) !== undefined)
		return undefined;
	return requestId;
}

/**
 * A planning-budget crossing sends a passive report to the live run's model-origin reply recipients.
 * The run sends an active alert at 90% of the window, or on a budget overrun measured after its own
 * notice was placed in this context episode. A final answer instead carries continuity facts. This
 * observer does not stop or compact a run; a failed observation reports once and ends for this host.
 */
export class ChildCapacityReports {
	private readonly harness: Harness;
	private readonly storageId: string;
	private readonly models: () => Models;
	private readonly budgetOf: PlanningBudgetLookup;
	private readonly report: (error: unknown) => void;
	private readonly now: () => number;
	private readonly tracks = new Map<ConversationId, Track>();
	private readonly pending = new Map<ConversationId, Pending>();
	private readonly unsubscribe: () => void;
	private running?: Promise<void>;
	private closing = false;
	private failed = false;

	constructor(
		harness: Harness,
		storageId: string,
		models: () => Models,
		planningBudget: PlanningBudgetLookup,
		report: (error: unknown) => void,
		now: () => number = Date.now,
	) {
		this.harness = harness;
		this.storageId = storageId;
		this.models = models;
		this.budgetOf = planningBudget;
		this.report = report;
		this.now = now;
		this.unsubscribe = onStoredCommit(harness, (publication) => this.observe(publication));
	}

	private observe(publication: CommitPublication): void {
		if (this.closing || this.failed) return;
		try {
			for (const [conversationId, changes] of groupChanges(publication))
				this.observeConversation(conversationId, changes);
		} catch (error) {
			this.fail(error);
			return;
		}
		this.schedule();
	}

	private observeConversation(conversationId: ConversationId, changes: Changes): void {
		if (changes.retired) {
			this.tracks.delete(conversationId);
			this.pending.delete(conversationId);
			return;
		}
		const track: Track = this.tracks.get(conversationId) ?? { seeded: false };
		this.tracks.set(conversationId, track);
		const after = changes.live === undefined ? track.run : runRef(changes.live, track.run);
		for (const entry of changes.entries.sort((left, right) => left.id - right.id)) {
			if (entry.head !== undefined) {
				track.last = undefined;
				track.seeded = true;
				this.pending.delete(conversationId);
			} else this.observeEntry(conversationId, track, entry, owningRun(entry, after, track.run));
		}
		track.run = after;
	}

	private sample(entry: EntryRecord, run: RunRef | undefined): Sample | undefined {
		const usage = entryUsage(entry);
		if (usage === undefined) return undefined;
		const { provider, model } = usage.message;
		const window = modelWindow(this.models, provider, model);
		const budget = this.planningBudget(provider, model);
		return {
			entryId: entry.id,
			tokens: usage.tokens,
			model: `${provider}/${model}`,
			...(window === undefined ? {} : { window }),
			...(budget === undefined ? {} : { budget }),
			...(run?.id === undefined ? {} : { runId: run.id }),
		};
	}

	private planningBudget(provider: string, modelId: string): number | undefined {
		try {
			return positive(this.budgetOf(provider, modelId));
		} catch {
			return undefined;
		}
	}

	private observeEntry(
		conversationId: ConversationId,
		track: Track,
		entry: EntryRecord,
		run: RunRef | undefined,
	): void {
		const sample = this.sample(entry, run);
		if (sample === undefined) return;
		const previous = track.last;
		const seeded = track.seeded;
		track.last = { tokens: sample.tokens, ...(sample.runId === undefined ? {} : { runId: sample.runId }) };
		track.seeded = true;
		this.queueCapacity(conversationId, sample);
		if (!seeded) this.queueSeed(conversationId, sample);
		else if (previous !== undefined) this.queueCrossing(conversationId, sample, previous);
	}

	private slot(conversationId: ConversationId): Pending {
		const pending = this.pending.get(conversationId) ?? {};
		this.pending.set(conversationId, pending);
		return pending;
	}

	private queueCapacity(conversationId: ConversationId, sample: Sample): void {
		const { runId, budget, window, tokens } = sample;
		if (runId === undefined || window === undefined) return;
		if (tokens * 100 >= window * CHILD_CAPACITY_REPORT_PERCENT) {
			this.slot(conversationId).capacity = { ...sample, runId, window };
		} else if (budget !== undefined && planningBudgetOverrun(tokens, budget, window)) {
			this.slot(conversationId).overrun = { ...sample, runId, budget };
		}
	}

	/** Only a sample at or above a budget below its window can end a crossing that began before host open. */
	private queueSeed(conversationId: ConversationId, sample: Sample): void {
		if (
			sample.budget === undefined ||
			sample.window === undefined ||
			sample.budget >= sample.window ||
			sample.tokens < sample.budget
		)
			return;
		this.slot(conversationId).seed = { ...sample, budget: sample.budget, observedAt: this.now() };
	}

	private queueCrossing(conversationId: ConversationId, sample: Sample, previous: Usage): void {
		if (
			sample.budget === undefined ||
			!planningBudgetCrossed(previous.tokens, sample.tokens, sample.budget, sample.window)
		)
			return;
		const pending = this.slot(conversationId);
		// The first crossing of a run keeps its measurement; a later sample of that run does not replace it.
		if (sample.runId !== undefined && previous.runId === sample.runId && pending.budget?.runId !== sample.runId)
			pending.budget = { ...sample, runId: sample.runId, budget: sample.budget };
		pending.self ??= { ...sample, budget: sample.budget, observedAt: this.now() };
	}

	private schedule(): void {
		if (this.running !== undefined || this.closing || this.failed || this.pending.size === 0) return;
		this.running = this.drain()
			.catch((error) => this.fail(error))
			.finally(() => {
				this.running = undefined;
				this.schedule();
			});
	}

	private fail(error: unknown): void {
		if (this.failed) return;
		this.failed = true;
		this.unsubscribe();
		this.pending.clear();
		// The callback is the only route for this failure; a throw from it must not reach the storage publication.
		try {
			this.report(
				new Error(
					"Child capacity and planning-budget observation stopped after a failure; reopen the host to resume these reports. Result continuity facts remain separate.",
					{ cause: error },
				),
			);
		} catch {
			/* no further route */
		}
	}

	private async drain(): Promise<void> {
		while (!this.failed) {
			const next = this.pending.entries().next();
			if (next.done) return;
			const [conversationId, pending] = next.value;
			this.pending.delete(conversationId);
			await this.emit(conversationId, pending);
		}
	}

	private async emit(conversationId: ConversationId, pending: Pending): Promise<void> {
		const conversation = await this.harness.conversation(conversationId, BACKGROUND_CONTEXT);
		if (conversation === undefined) return;
		const seed = pending.seed;
		if (seed !== undefined)
			await this.harness.commit((tx) => this.resolveSeed(tx, conversationId, pending, seed), BACKGROUND_CONTEXT);
		if (pending.capacity !== undefined || pending.budget !== undefined || pending.overrun !== undefined)
			await this.harness.commit((tx) => this.retainChildReports(tx, conversationId, pending), BACKGROUND_CONTEXT);
		if (pending.self !== undefined) await this.retainSelfNotice(conversation, pending.self);
	}

	private async resolveSeed(tx: Tx, conversationId: ConversationId, pending: Pending, seed: SelfNotice): Promise<void> {
		const previous = await previousUsage(tx, conversationId, seed.entryId);
		if (previous === undefined || !planningBudgetCrossed(previous.tokens, seed.tokens, seed.budget, seed.window))
			return;
		if (seed.runId !== undefined && (await inRun(tx, seed.runId, previous.entryId)))
			pending.budget ??= { ...seed, runId: seed.runId };
		pending.self = seed;
	}

	/** The association names the run's current task and inputs, so it is written only while that run is live. */
	private async retainChildReports(tx: Tx, conversationId: ConversationId, pending: Pending): Promise<void> {
		const run = (await tx.doc(LiveDoc, conversationId)).run;
		const runId = run === undefined ? undefined : runIdentity(run);
		if (run === undefined || runId === undefined) return;
		const sender = canonicalIdentity(this.storageId, conversationId);
		const drafts = await reportDrafts(tx, conversationId, sender, runId, pending);
		if (drafts.length === 0) return;
		for (const [ownerId, producerResults] of await runRecipients(tx, conversationId, sender, run.inputs)) {
			for (const draft of drafts) {
				const requestId = await newReportKey(tx, ownerId, draft);
				if (requestId === undefined) continue;
				await recordReportInTransaction(tx, {
					storageId: this.storageId,
					ownerId,
					senderIdentity: sender,
					requestId,
					replyTo: ownerId,
					...(draft.passive === true
						? { passive: true }
						: { intervention: { producerRunId: run.taskId, producerResults } }),
					message: draft.message,
				});
			}
		}
	}

	/**
	 * A write with model content joins a busy run at its next boundary and settles at once on an idle
	 * conversation; neither starts a run. Behind queued inputs of an idle conversation the same write
	 * would place them and start one, so the notice is not written there.
	 */
	private async retainSelfNotice(conversation: Conversation, notice: SelfNotice): Promise<void> {
		const conversationId = conversation.id;
		await this.harness.commit(async (tx) => {
			const headId = (await tx.latestHeadMarker(conversationId))?.id ?? 0;
			if (notice.entryId <= headId) return;
			const live = await tx.doc(LiveDoc, conversationId);
			const { items } = await tx.doc(InboxDoc, conversationId);
			if (live.run === undefined && items.length > 0) return;
			if (items.some((item) => item.mode === "write" && item.entry.head !== undefined)) return;
			const text = planningBudgetSelfBody(notice.tokens, notice.budget, notice.model, notice.observedAt);
			await conversation.admit(tx, {
				type: "write",
				requestId: planningBudgetSelfId(headId),
				entry: {
					kind: PLANNING_BUDGET_NOTICE_KIND,
					model: [{ role: "user", content: text, timestamp: notice.observedAt }],
				},
			});
		}, BACKGROUND_CONTEXT);
	}

	/** Resolves when no retention is in flight. */
	async flush(): Promise<void> {
		while (this.running !== undefined) await this.running;
	}

	/** Stops observation, then retains what was observed before the call. */
	async close(): Promise<void> {
		this.closing = true;
		this.unsubscribe();
		await this.flush();
		if (this.failed || this.pending.size === 0) return;
		try {
			await this.drain();
		} catch (error) {
			this.fail(error);
		}
	}
}
