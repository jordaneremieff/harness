/**
 * agent/durable-controls: native control operations and durable delivery records
 * over one Pi Durable Harness.
 *
 * The caller owns storage exclusivity; every function here treats the Harness as
 * the single mutation line. Control operations (submit, outcome, fork, rewind,
 * compact, configure, abort) and the delivery ledger (intents, receipts,
 * acknowledgement) are ordinary Harness commits. No function decodes private
 * SQL and no function opens a second writer.
 *
 * Document fields are required and nullable rather than optional: a stored
 * document value must satisfy the durable JSON object contract, which admits no
 * `undefined` member. The document tokens are the shared runtime identity for
 * every consumer in the host process; a contribution imports them instead of
 * defining a second copy.
 */
import { randomUUID } from "node:crypto";
import { parseReportIntervention, type ReportIntervention } from "./report-intervention.ts";
import { NATIVE_COMPACTION_SEED } from "./control-guidance.ts";
import { validateReportIntervention } from "./native-report-intervention.ts";
import {
	DeliveryRowDoc,
	automaticDeliveryPage,
	deliveryState,
	migrateDeliveryStore,
	readDeliveryDraft,
	receiptKey,
	reportKey,
	retainedIntent,
	retainedReceipt,
	retainedReport,
	retainedReportRequest,
	storeDeliveryRow,
	writeDeliveryDraft,
} from "./delivery-store.ts";
import { inputEntry, isInputClass, sentInputClass, type InputClass, type InputLabel } from "./input-entry.ts";
import {
	admissionQuietness,
	quietWhileStopped,
	noteExplicitInput,
	observeStoppedResult,
	quietInputEntry,
	QUIET_INPUT_ENTRY_KIND,
	type QuietReason,
} from "./conversation-stop.ts";
import {
	configureProviderRecovery,
	captureProviderRecovery,
	linkProviderRecovery,
	readInputRecovery,
	readInputProviderBlock,
	snapshotProviderBlock,
	snapshotInputProviderBlock,
	snapshotInputRecovery,
	type ProviderRetryNotice,
} from "./provider-block.ts";
import { modelFailureText, type ProviderBlockFact } from "./provider-block-facts.ts";
import { AwaitDoc, acknowledgeProviderRetry, forgetFailedAdmission, recordInputProvenance } from "./awaited-results.ts";
import { prepareAdmittedCapture } from "./communication-retention.ts";
import { placementOf, prepareQueuedInputs, type Placement } from "./unplaced-inputs.ts";
import { admissionSource } from "./firing-timer.ts";
import { clearCheckInPause, createCheckIn, pausedCheckInResume } from "./durable-checkins.ts";
import {
	cleanupRequestContexts,
	recordRequestContext,
	RequestContextDoc,
	type RequestContext,
} from "./request-context.ts";
import { recoverFailedDelegations } from "./delegated-recovery.ts";
import { recordDependencyMarks, requestHasOpenWork, type PassiveResult } from "./open-work.ts";
import { ProfileDoc, refreshManagedInstructions } from "./profile.ts";
import { existsSync } from "node:fs";
import type { PrimaryIntentClaim } from "./effort-presence.ts";
import type { PrimaryRepositoryState } from "./primary-channel.ts";
import { matchesSchema } from "./schema-check.ts";
import { NativeIntentMetadataSchema } from "./effort-schema.ts";
import { canonicalIdentity } from "./native-identity.ts";
import { COMMUNICATION_BODY_BYTES } from "./communication.ts";
import type { CatalogIntentClaims, CatalogViewRow } from "./catalog-view.ts";
import { admitPassiveWrite } from "./stranded-inputs.ts";
import type { Context } from "@earendil-works/chord/context";
import type { ResultReference } from "./result-schema.ts";
import { awaitWithContext, withAbortSignal, BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { clampThinkingLevel, type Message, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	InboxDoc,
	CompactionEntry,
	CompactionTask,
	LiveDoc,
	defineDoc,
	defineDocFamily,
	type AgentChange,
	type CompactionResult,
	type Conversation,
	type ConversationId,
	type EntryId,
	type Harness,
	type HarnessInspection,
	type ModelRef,
	type SubmissionId,
	type SubmissionRecord,
	type TaskId,
	type TaskOwnership,
	type Tx,
	type UsageState,
	type UserInput,
} from "@earendil-works/pi-durable";
import {
	boundedConfigurationResult,
	configurationModel,
	configurationThinkingLevel,
	validateConfigurationPatch,
	type ConfigurationPatch,
	type ConfigurationResult,
	type ConfigurationState,
} from "./configuration.ts";

export type NativeIntentMetadata = {
	claim: PrimaryIntentClaim | null;
	cwd: string;
	repository: string | null;
	repositoryState: PrimaryRepositoryState;
	hostname: string;
	startedAt: string;
	taskId: number;
};

/** Conversation metadata retained beside the transcript: display name, creating owner, and title fallback. */
export type AgentMeta = {
	/** An absent field means this metadata owner has not published native intent support. */
	intent?: NativeIntentMetadata | null;
	name: string | null;
	/** External identity of the creating agent: the storage ID, or `storageId:conversationId`. */
	owner: string | null;
	/** First input text, retained so a bounded dashboard read does not scan the whole transcript. */
	firstMessage: string | null;
	/** Last submission time in epoch milliseconds. */
	updatedAt: number | null;
};

const EMPTY_META: AgentMeta = { name: null, owner: null, firstMessage: null, updatedAt: null, intent: null };

/**
 * Shared conversation metadata. `fork: "initial"` keeps a fork's name and owner
 * separate from its parent's until the fork writes its own values.
 */
export const AgentMetaDoc = defineDoc<AgentMeta>({
	kind: "agent.meta",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ ...EMPTY_META }),
	checkpointWhen: () => false,
});

/** Publish only at the invoking native conversation; an older replay never replaces a newer native write. */
export async function publishConversationIntent(
	tx: Tx,
	conversationId: ConversationId,
	input: NativeIntentMetadata,
): Promise<NativeIntentMetadata> {
	const meta = await tx.doc(AgentMetaDoc, conversationId);
	if (!meta.intent || meta.intent.taskId < input.taskId)
		meta.intent = { ...input, startedAt: meta.intent?.startedAt ?? input.startedAt };
	return JSON.parse(JSON.stringify(meta.intent)) as NativeIntentMetadata;
}

function selectConversationIntent(
	metadata: NativeIntentMetadata | null | undefined,
	cwd: string | undefined,
): { value?: NativeIntentMetadata | null; omitted: boolean } {
	if (metadata === undefined) return { omitted: false };
	if (cwd === undefined) return { omitted: metadata?.claim != null };
	if (metadata !== null && (!matchesSchema(NativeIntentMetadataSchema, metadata) || metadata.cwd !== cwd))
		return { omitted: true };
	return {
		value: metadata?.claim ? (JSON.parse(JSON.stringify(metadata)) as NativeIntentMetadata) : null,
		omitted: false,
	};
}

/** Project only this writer's public conversation metadata; unavailable metadata stays explicit. */
export async function projectConversationIntents(
	harness: Harness,
	storageId: string,
	publishedRows: readonly CatalogViewRow[],
	context: Context,
): Promise<CatalogIntentClaims> {
	return harness.commit(async (tx) => {
		const page = await tx.scanConversations({}, 200);
		const visible = new Map(publishedRows.map((row) => [row.id, row.cwd]));
		const rows: Record<string, NativeIntentMetadata | null> = Object.create(null);
		let omitted = 0;
		for (const conversation of page.items) {
			const id = canonicalIdentity(storageId, conversation.id);
			const metadata = (await tx.doc(AgentMetaDoc, conversation.id)).intent;
			const selected = selectConversationIntent(metadata, visible.get(id));
			if (selected.omitted) omitted++;
			if (selected.value !== undefined) rows[id] = selected.value;
		}
		return { rows, coverage: { complete: !page.next && omitted === 0, omitted } };
	}, context);
}

/** JSON-safe stored form of one user input. */
type DeliveryMessagePart = {
	readonly type: string;
	/** Text content; empty for an image part. */
	readonly text: string;
	/** Image base64 payload; empty for a text part. */
	readonly data: string;
	/** Image media type; empty for a text part. */
	readonly mimeType: string;
};
export type DeliveryMessage = string | DeliveryMessagePart[];

/**
 * Who caused one admission. An operator action from the board or the
 * `/agent` command is `operator`; an agent tool from a model is `model`.
 * Each owned admission requires an explicit origin. A receipt with a missing
 * or malformed origin retains a terminal delivery reason instead of choosing
 * whether to wake its recipient.
 */
export type DeliveryOrigin = "operator" | "model";

/** Retained delivery diagnostics; terminal decisions survive process reopen. */
export type DeliveryDisposition = { readonly state: "parked" | "terminal"; readonly reason: string };

/** One durable delivery intent, written in the commit that admits its submission or, for a scheduled input, before it. */
export type DeliveryIntent = {
	readonly delivery?: DeliveryDisposition;
	readonly requestId: string;
	readonly ownerId: string;
	readonly conversationId: ConversationId;
	readonly message: DeliveryMessage;
	readonly whenBusy: "steer" | "followUp" | "reject" | null;
	readonly operationId: string | null;
	readonly submissionId: SubmissionId | null;
	readonly origin: DeliveryOrigin;
	readonly passiveResult?: true;
};

/** One settled result waiting for its owner to acknowledge it. */
export type DeliveryReceipt = {
	readonly recoveredWork?: true;
	readonly delivery?: DeliveryDisposition;
	readonly submissionId: SubmissionId;
	readonly requestId: string;
	readonly ownerId: string;
	readonly conversationId: ConversationId;
	readonly operationId: string | null;
	/** Admission origin copied from the intent; the reader rejects a missing or malformed value. */
	readonly origin?: DeliveryOrigin;
	readonly passiveResult?: true;
	readonly status: "done" | "unanswered";
	readonly entryId: EntryId | null;
	readonly answerEntryId: EntryId | null;
	/** Bounded answer text retained with the receipt. */
	readonly answer: string | null;
	/** UTF-16 units in the complete retained answer, before the inline limit. */
	readonly answerLength?: number;
	readonly answerTruncated?: boolean;
	/** Terminal reason for an unanswered submission. */
	readonly reason: string | null;
	readonly providerBlock?: ProviderBlockFact;
	readonly recoveryOf?: string;
	readonly acknowledged: boolean;
};

/** One recorded outbound report from a Durable agent to an owner session. */
export type DeliveryReport = {
	readonly recoveryWork?: { conversationId: ConversationId; requestId: string };
	readonly delivery?: DeliveryDisposition;
	/** Stable source identity: `report:<requestId>`. */
	readonly sourceId: string;
	readonly requestId: string;
	readonly ownerId: string;
	/** External identity of the sending agent. */
	readonly senderIdentity: string;
	readonly message: string;
	readonly replyTo: string | null;
	/** Direct thread notices never broadcast to unrelated primary sessions. */
	readonly direct?: boolean;
	/** Explicit peer attention interrupts at the next native boundary, not the next answer. */
	readonly steer?: boolean;
	/** Passive reports carry no result. A quiet final report still delivers its request's result. */
	readonly passive?: boolean;
	readonly passiveResult?: true;
	/** Thread-keyed pending projection updated in the acknowledgment transaction. */
	readonly threadId?: string;
	/** Title and display body from the defining thread event, not parsed notice text. */
	readonly threadTitle?: string;
	readonly threadEvent?: number;
	readonly threadFrameRevision?: number;
	readonly threadEventKind?: string;
	readonly operatorMessage?: string;
	readonly acknowledged: boolean;
	readonly createdAt: number;
	readonly providerRetry?: ProviderRetryNotice;
	readonly intervention?: ReportIntervention;
	readonly checkIn?: {
		readonly origin: DeliveryOrigin;
		readonly elapsedMs: number;
		readonly cost: number | null;
		readonly conversationId: number;
		readonly requestId: string;
	};
};

export type AgentDeliveryState = {
	readonly intents: DeliveryIntent[];
	readonly receipts: Record<string, DeliveryReceipt>;
	readonly reports: DeliveryReport[];
};

/** One bounded pending-notice count avoids reading the whole report ledger during observation. */
export const ThreadDeliveryDoc = defineDocFamily<{ pending: number }, null>({
	kind: "agent.thread-delivery",
	version: 1,
	scope: "session",
	family: true,
	checkpointWhen: () => false,
	initial: () => ({ pending: 0 }),
});

/** Session-scoped fork markers: request key to the conversation it created. */
type AgentForkState = {
	readonly forks: Record<string, ConversationId>;
};

/** Fork markers that make a retried fork or rewind return its retained fork. */
export const AgentForkDoc = defineDoc<AgentForkState>({
	kind: "agent.forks",
	version: 1,
	scope: "session",
	initial: () => ({ forks: {} }),
	checkpointWhen: () => true,
});

/** One conversation cannot accept a configuration change while it is running. */
class DurableConversationBusyError extends Error {
	readonly conversationId: ConversationId;
	constructor(conversationId: ConversationId, sessionId: string) {
		super(
			`conversation ${sessionId} is busy; configuration requires an idle conversation. After its current work ends, repeat agent_configure with sessionId: ${sessionId}`,
		);
		this.name = "DurableConversationBusyError";
		this.conversationId = conversationId;
	}
}

/** A provider retry notice that the recipient's current inputs already showed is not admitted again. */
export class AwaitInputSuppressed extends Error {
	constructor() {
		super("The recipient already received this provider retry notice");
	}
}

export interface DurableSubmitParams {
	readonly provenance?: Omit<
		import("./awaited-results.ts").InputProvenance,
		"conversationId" | "requestId" | "submissionId"
	>;
	readonly message: UserInput;
	readonly requestId: string;
	/** When absent, the submission runs but retains no external receipt. */
	readonly ownerId?: string;
	/** The requester opted out of a wake for a successful answer. */
	readonly passiveResult?: boolean;
	/** On the return route only: evidence for a result whose requester opted out. */
	readonly quietResult?: PassiveResult;
	readonly whenBusy?: "steer" | "followUp" | "reject";
	readonly operationId?: string;
	readonly origin?: DeliveryOrigin;
	readonly checkInMinutes?: number;
	readonly senderIdentity?: string;
	/** Class of the input when the caller knows it; absent: derived from the envelope, the provenance and the busy mode. */
	readonly inputClass?: InputClass;
	/** Identity of the sender when no request route, task sender or provenance names it. */
	readonly inputSender?: string;
	/** Host-authored metadata; base submit callers need not supply it. */
	readonly requestContext?: RequestContext;
	/**
	 * Host-derived from the delivery's dependency marks: every result this input delivers is a state note, the answer
	 * of a request whose declared work continues. Such an input is kept as context and starts no run.
	 */
	readonly stateNotesOnly?: boolean;
	/** Exact results of this host-authored delivery, for a quiet arrival or stop conversion. */
	readonly arrivedResults?: readonly ResultReference[];
	/** Writes that belong to the input's admission and commit with it, also when a replay finds the input admitted. */
	readonly withAdmission?: (tx: Tx) => Promise<unknown>;
	readonly providerRetry?: ProviderRetryNotice;
	/** Trusted owner value, captured inside the existing post-admission bookkeeping commit. */
	readonly communication?: {
		readonly storageId: string;
		readonly value: unknown;
		readonly taskSender?: import("./task-senders.ts").TaskInputSender;
	};
}

interface RichSubmitParams {
	readonly communication?: DurableSubmitParams["communication"];
	readonly message: UserInput;
	readonly requestId: string;
	readonly requester: string;
	readonly replyTo?: string;
	readonly passiveResult?: boolean;
	readonly origin: DeliveryOrigin;
	readonly whenBusy?: "steer" | "followUp" | "reject";
	readonly operationId?: string;
	readonly checkInMinutes?: number;
	/** Worker identity used by check-ins, not the requester. */
	readonly senderIdentity?: string;
	readonly inputClass?: InputClass;
}

/** Enriched admission is independent of the unchanged base submit operation. */
export async function richSubmitConversation(
	conversation: Conversation,
	params: RichSubmitParams,
	context: Context,
	now: () => number = Date.now,
): Promise<DurableSubmitResult> {
	const request: RequestContext = {
		requestId: params.requestId,
		requester: params.requester,
		replyTo: params.replyTo ?? params.requester,
		origin: params.origin,
	};
	return submitConversation(
		conversation,
		{ ...params, ownerId: request.replyTo, requestContext: request },
		context,
		now,
	);
}

export interface DurableSubmitResult {
	readonly submissionId: SubmissionId;
	readonly conversationId: ConversationId;
	/** True when an earlier submission with this request ID already existed. */
	readonly deduped: boolean;
	readonly recipient?: string;
	/** Committed state at admission: `unplaced` while the input waits in the recipient's inbox for the end of its current tool round. */
	readonly placement: Placement;
	/** A stopped conversation kept the input as context: it started no run and gets no answer. */
	readonly quiet?: true;
}

/** Committed placement of one input that an earlier admission already recorded. */
async function inputPlacement(tx: Tx, submissionId: SubmissionId): Promise<Placement> {
	return placementOf(await tx.submission(submissionId));
}

/** One admission's delivery identity, written in the commit that admits the submission it describes or before it. */
interface DeliveryAdmission {
	readonly requestId: string;
	readonly ownerId: string;
	readonly passiveResult?: boolean;
	readonly message: UserInput;
	readonly whenBusy?: "steer" | "followUp" | "reject";
	readonly operationId?: string;
	readonly origin: DeliveryOrigin;
	readonly checkInMinutes?: number;
	readonly senderIdentity?: string;
	readonly requestContext?: RequestContext;
}

/** What the admission intent lookup found: no record, an unlinked record, or a retained submission. */
type DeliveryIntentState =
	| { readonly kind: "new" }
	| { readonly kind: "unlinked" }
	| { readonly kind: "linked"; readonly submissionId: SubmissionId };

/** Write the conversation's display metadata for one admitted input on the caller's session transaction. */
export async function recordAdmissionMeta(
	tx: Tx,
	conversationId: ConversationId,
	message: UserInput | DeliveryMessage,
): Promise<void> {
	const meta = await tx.doc(AgentMetaDoc, conversationId);
	writeFirstMessage(meta, message);
	(meta as { updatedAt: number | null }).updatedAt = Date.now();
}

/**
 * Record one delivery intent on the caller's session transaction. A repeated
 * request ID returns the retained state instead of writing a second intent.
 * The timer task uses this through its own task commit, so a fired input and
 * its answer keep the same origin rule as any other admission.
 *
 * With `admit`, the native admission (`Conversation.admit(tx, draft)`) runs in
 * the same commit after every table read and before the check-in task, and the
 * intent is stored linked to its submission. A refusal from `admit` throws, so
 * the commit stores neither the intent, its request route nor its check-in.
 */
export async function recordDeliveryIntent(
	tx: Tx,
	conversationId: ConversationId,
	admission: DeliveryAdmission,
	admittedAt = Date.now(),
	admissionKind: "new" | "retained" = "new",
	admit?: () => Promise<SubmissionId>,
): Promise<DeliveryIntentState> {
	const prior = await retainedIntent(tx, conversationId, admission.requestId);
	if (prior !== undefined && (prior.ownerId !== admission.ownerId || prior.origin !== admission.origin))
		throw new Error("The request ID already identifies another delivery recipient or origin");
	if (admission.requestContext !== undefined) {
		if (
			admissionKind === "new" &&
			(admission.requestContext.requestId !== admission.requestId ||
				admission.requestContext.replyTo !== admission.ownerId ||
				admission.requestContext.origin !== admission.origin)
		)
			throw new Error("The request context does not match its delivery admission");
		await recordRequestContext(tx, conversationId, admission.requestContext, admissionKind);
	}
	const submissionId = admit === undefined ? null : await admit();
	if (prior !== undefined) return retainedIntentState(tx, prior, submissionId);
	await recordAdmissionMeta(tx, conversationId, admission.message);
	const message = admission.message;
	await createDeliveryCheckIn(tx, conversationId, admission, admittedAt);
	await storeDeliveryRow(
		tx,
		"intent",
		{
			requestId: admission.requestId,
			ownerId: admission.ownerId,
			conversationId,
			message: storedMessage(message),
			whenBusy: admission.whenBusy ?? null,
			operationId: admission.operationId ?? null,
			submissionId,
			origin: admission.origin,
			...(admission.passiveResult === true && admission.origin === "model" ? { passiveResult: true } : {}),
		},
		true,
	);
	return { kind: "new" };
}

async function retainedIntentState(
	tx: Tx,
	prior: DeliveryIntent,
	submissionId: SubmissionId | null,
): Promise<DeliveryIntentState> {
	if (prior.submissionId !== null && submissionId !== null && prior.submissionId !== submissionId)
		throw new Error("The retained delivery intent identifies another native submission");
	if (prior.submissionId !== null) return { kind: "linked", submissionId: prior.submissionId };
	if (submissionId === null) return { kind: "unlinked" };
	await storeDeliveryRow(tx, "intent", { ...prior, submissionId });
	return { kind: "linked", submissionId };
}

async function createDeliveryCheckIn(
	tx: Tx,
	conversationId: ConversationId,
	admission: DeliveryAdmission,
	admittedAt: number,
): Promise<void> {
	await createCheckIn(
		tx,
		{
			conversationId,
			requestId: admission.requestId,
			ownerId: admission.ownerId,
			senderIdentity: admission.senderIdentity ?? String(conversationId),
			message: storedMessage(admission.message),
			whenBusy: admission.whenBusy ?? "steer",
			origin: admission.origin,
			admittedAt,
			...(admission.requestContext === undefined ? {} : { requester: admission.requestContext.requester }),
		},
		admission.checkInMinutes ?? 0,
	);
}

/** Link one retained intent to its submission; true when a different submission was already linked. */
export async function linkDeliveryIntent(
	tx: Tx,
	conversationId: ConversationId,
	requestId: string,
	submissionId: SubmissionId,
): Promise<boolean> {
	const intent = await retainedIntent(tx, conversationId, requestId);
	if (intent === undefined) return false;
	if (intent.submissionId === null) {
		await storeDeliveryRow(tx, "intent", { ...intent, submissionId });
		return false;
	}
	return intent.submissionId !== submissionId;
}

function storedMessage(message: UserInput): DeliveryMessage {
	if (typeof message === "string") return message;
	return message.map((part) =>
		part.type === "text"
			? { type: "text", text: part.text, data: "", mimeType: "" }
			: { type: part.type, text: "", data: part.data, mimeType: part.mimeType },
	);
}

function deliveredMessage(message: DeliveryMessage): UserInput {
	if (typeof message === "string") return message;
	return message.map((part) =>
		part.type === "image"
			? { type: "image" as const, data: part.data, mimeType: part.mimeType }
			: { type: "text" as const, text: part.text },
	);
}

/** Plain text of one stored input, for display-only metadata. */
function inputText(message: UserInput | DeliveryMessage): string {
	if (typeof message === "string") return message;
	return message.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function writeFirstMessage(meta: AgentMeta, message: UserInput | DeliveryMessage): void {
	if (meta.firstMessage !== null) return;
	const text = inputText(message);
	if (text === "") return;
	let end = 1200;
	const last = text.charCodeAt(end - 1);
	const next = text.charCodeAt(end);
	if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
	(meta as { firstMessage: string | null }).firstMessage = text.slice(0, end);
}

function admissionProvenance(
	conversationId: ConversationId,
	params: DurableSubmitParams,
): import("./awaited-results.ts").InputProvenance {
	const provenance: import("./awaited-results.ts").InputProvenance = {
		conversationId,
		requestId: params.requestId,
		...(params.provenance ?? {
			classification: "explicit",
			...(params.requestContext === undefined ? {} : { sender: params.requestContext.requester }),
		}),
	};
	delete provenance.communicationIntent;
	if (provenance.intervention !== undefined) {
		provenance.intervention = parseReportIntervention(provenance.intervention);
		if (
			provenance.classification !== "report" ||
			!provenance.intervention.producerResults.every((result) => result.sessionId === provenance.sender)
		)
			throw new Error("Intervention provenance must be an active report from its exact producer");
	}
	return provenance;
}
/**
 * Busy mode of every native input submit. Pi places a queued input at the
 * boundary after the current tool round only when its mode is `steer`; every
 * other value, an omitted one included, waits for the run end. Each active
 * input therefore submits as an explicit `steer`. `reject` keeps its meaning.
 */
export function placementMode(mode: "steer" | "followUp" | "reject" | null | undefined): "steer" | "reject" {
	return mode === "reject" ? "reject" : "steer";
}
/** Link the admitted submission to its provenance and retain its communication record in one commit. */
async function recordAdmittedInput(
	conversation: Conversation,
	submissionId: SubmissionId,
	provenance: import("./awaited-results.ts").InputProvenance,
	context: Context,
	communication: DurableSubmitParams["communication"],
	now: () => number,
	deduped: boolean,
): Promise<void> {
	await conversation.commit(async (tx) => {
		const capture =
			communication === undefined
				? undefined
				: await prepareAdmittedCapture(
						tx,
						communication.storageId,
						conversation.id,
						provenance.requestId,
						submissionId,
						communication.value,
						now,
						deduped,
						communication.taskSender,
					);
		await recordInputProvenance(tx, provenance);
		if (capture !== undefined) await capture();
		else {
			const row = (await tx.doc(AwaitDoc)).provenance.find(
				(item) => item.conversationId === conversation.id && item.requestId === provenance.requestId,
			);
			if (row !== undefined) row.submissionId = submissionId;
		}
	}, context);
}

/**
 * Admit one input. The native admission, the supplied owner's linked delivery
 * intent and the unplaced row share one commit; a refusal stores none of them,
 * and a retry of the request ID finds the admission or admits it once.
 */
export async function submitConversation(
	conversation: Conversation,
	params: DurableSubmitParams,
	context: Context,
	now: () => number = Date.now,
): Promise<DurableSubmitResult> {
	try {
		return await admitConversation(conversation, params, context, now);
	} catch (error) {
		try {
			await conversation.commit(
				(tx) => forgetFailedAdmission(tx, conversation.id, params.requestId),
				BACKGROUND_CONTEXT,
			);
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "Input admission failed and its provenance cleanup was unavailable");
		}
		throw error;
	}
}

const ProviderNoticeAdmissionDoc = defineDocFamily<{ authorized: boolean }, null>({
	kind: "agent.provider-notice-admission",
	family: true,
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => false,
	initial: () => ({ authorized: false }),
});

/** Authorization and visibility claims share a commit; replay completes an authorized native admission. */
async function authorizeProviderNotice(
	tx: Tx,
	conversationId: ConversationId,
	requestId: string,
	notice: ProviderRetryNotice,
): Promise<{ suppressed: boolean; existing?: SubmissionId }> {
	const existing = await tx.submissionByRequest(conversationId, requestId);
	if (existing?.type === "input") return { suppressed: false, existing: existing.id };
	const intent = await tx.doc(ProviderNoticeAdmissionDoc, conversationId, requestId, null);
	if (intent.authorized) return { suppressed: false };
	const decision = await acknowledgeProviderRetry(tx, conversationId, notice);
	if (decision.acknowledged) return { suppressed: true };
	intent.authorized = true;
	return { suppressed: false };
}

function inputAuthor(params: DurableSubmitParams): string | undefined {
	return params.requestContext?.requester ?? params.communication?.taskSender?.identity ?? params.provenance?.sender;
}

const ENVELOPE_CLASSES: Readonly<Record<string, InputClass>> = {
	notice: "thread-notice",
	report: "report",
	result: "result",
	"check-in": "check-in",
};

/** Class, sender and request identity of one admission, for its entry data and route note. */
function admissionLabel(params: DurableSubmitParams): InputLabel {
	const envelope = params.communication?.value as
		| { kind?: unknown; sender?: { identity?: unknown } }
		| null
		| undefined;
	const provenance = params.provenance;
	const enveloped = typeof envelope?.kind === "string" ? ENVELOPE_CLASSES[envelope.kind] : undefined;
	const automatic =
		provenance?.classification !== "automatic"
			? undefined
			: provenance.automaticKind === "checkIn"
				? "check-in"
				: provenance.automaticKind === "timer"
					? "timer"
					: "result";
	const inputClass =
		(isInputClass(params.inputClass) ? params.inputClass : undefined) ??
		enveloped ??
		automatic ??
		(provenance?.classification === "report" ? "report" : sentInputClass(params.origin, params.whenBusy));
	const sender =
		params.inputSender ??
		inputAuthor(params) ??
		(typeof envelope?.sender?.identity === "string" ? envelope.sender.identity : undefined);
	return { class: inputClass, ...(sender === undefined ? {} : { sender }), requestId: params.requestId };
}

function validateReplayRequest(
	request: RequestContext | undefined,
	requestId: string,
	intent: DeliveryIntent,
	route: RequestContext | undefined,
): void {
	if (request === undefined) return;
	if (
		request.requestId !== requestId ||
		request.replyTo !== intent.ownerId ||
		request.origin !== intent.origin ||
		(route !== undefined && route.requester !== request.requester)
	)
		throw new Error("The request ID already identifies a different request route");
}

async function originalAdmission(
	tx: Tx,
	conversationId: ConversationId,
	params: DurableSubmitParams,
	ownerId: string,
): Promise<DurableSubmitResult | undefined> {
	const input = await tx.submissionByRequest(conversationId, params.requestId);
	if (input === undefined) return undefined;
	const intent = await retainedIntent(tx, conversationId, params.requestId);
	if (input.type !== "input" || intent === undefined)
		throw new Error("The existing request has no retained answer route");
	if (intent.ownerId !== ownerId || intent.origin !== params.origin)
		throw new Error("The request ID already identifies another delivery recipient or origin");
	const route = (await tx.doc(RequestContextDoc, conversationId)).requests.find(
		(item) => item.requestId === params.requestId,
	);
	validateReplayRequest(params.requestContext, params.requestId, intent, route);
	return {
		submissionId: input.id,
		conversationId,
		deduped: true,
		recipient: intent.ownerId,
		placement: placementOf(input),
	};
}

async function ownedAdmissionIntent(
	tx: Tx,
	conversationId: ConversationId,
	params: DurableSubmitParams,
	ownerId: string,
	now: () => number,
	admit: () => Promise<SubmissionId>,
): Promise<DeliveryIntentState> {
	const { message, requestId, whenBusy, operationId, origin } = params;
	if (origin === undefined)
		throw new Error(
			"This request carries no admission origin, so the calling Pi runs older agent code. Restart that Pi window, then retry.",
		);
	return recordDeliveryIntent(
		tx,
		conversationId,
		{
			requestId,
			ownerId,
			message,
			...(whenBusy === undefined ? {} : { whenBusy }),
			...(operationId === undefined ? {} : { operationId }),
			...(params.passiveResult === true ? { passiveResult: true } : {}),
			origin,
			...(params.checkInMinutes === undefined ? {} : { checkInMinutes: params.checkInMinutes }),
			...(params.senderIdentity === undefined ? {} : { senderIdentity: params.senderIdentity }),
			...(params.requestContext === undefined ? {} : { requestContext: params.requestContext }),
		},
		now(),
		"new",
		admit,
	);
}

async function providerNoticeReplay(
	conversation: Conversation,
	params: DurableSubmitParams,
	context: Context,
): Promise<DurableSubmitResult | undefined> {
	const notice = params.providerRetry;
	if (notice === undefined) return undefined;
	const decision = await conversation.commit(
		(tx) => authorizeProviderNotice(tx, conversation.id, params.requestId, notice),
		context,
	);
	if (decision.suppressed) throw new AwaitInputSuppressed();
	const existing = decision.existing;
	if (existing !== undefined)
		return {
			submissionId: existing,
			conversationId: conversation.id,
			deduped: true,
			placement: await conversation.commit((tx) => inputPlacement(tx, existing), context),
		};
	return undefined;
}

/** A quiet replay must identify a write of the same input class, not a reset or another entry. */
async function quietReplayId(
	tx: Tx,
	existing: SubmissionRecord | undefined,
	inputClass: InputClass,
	expectsAnswer: boolean,
): Promise<SubmissionId | undefined> {
	if (existing?.type !== "write" || !quietWhileStopped(inputClass, expectsAnswer)) return undefined;
	const entry =
		existing.status === "queued"
			? (await tx.doc(InboxDoc, existing.conversationId)).items.find(
					(item) => item.id === existing.id && item.mode === "write",
				)?.entry
			: existing.entry === undefined
				? undefined
				: await tx.entry(existing.entry);
	const data = entry?.data;
	return entry?.kind === QUIET_INPUT_ENTRY_KIND &&
		data !== null &&
		typeof data === "object" &&
		"class" in data &&
		data.class === inputClass
		? existing.id
		: undefined;
}

async function admitConversation(
	conversation: Conversation,
	params: DurableSubmitParams,
	context: Context,
	now: () => number,
): Promise<DurableSubmitResult> {
	const { message, requestId, ownerId, whenBusy, origin } = params;
	if (ownerId !== undefined) {
		const original = await conversation.commit(async (tx) => {
			const found = await originalAdmission(tx, conversation.id, params, ownerId);
			if (found?.placement === "unplaced")
				await (await prepareQueuedInputs(tx, conversation.id, params.senderIdentity))([
					{ submissionId: found.submissionId, requestId, admittedAt: now() },
				]);
			return found;
		}, context);
		if (original !== undefined) return original;
	}
	const providerNotice = await providerNoticeReplay(conversation, params, context);
	if (providerNotice !== undefined) return providerNotice;
	await conversation.commit((tx) => refreshManagedInstructions(tx, conversation.id), context);
	const provenance = admissionProvenance(conversation.id, params);
	await conversation.commit((tx) => recordInputProvenance(tx, provenance), context);
	const recoveryOf = await conversation.commit(
		(tx) => captureProviderRecovery(tx, conversation.id, requestId),
		context,
	);
	const label = admissionLabel(params);
	const quietness = {
		inputClass: label.class,
		expectsAnswer: ownerId !== undefined || params.requestContext !== undefined,
		stateNotesOnly: params.stateNotesOnly === true,
		quietResult: params.quietResult,
	};
	const preserveOnStop = quietWhileStopped(label.class, quietness.expectsAnswer);
	const results = preserveOnStop ? (params.arrivedResults ?? []) : [];
	const draft = {
		type: "input" as const,
		content: message,
		requestId,
		whenBusy: placementMode(whenBusy),
		entry: inputEntry(origin, inputAuthor(params), label, preserveOnStop),
	};
	const admitQuiet = async (tx: Tx, reason: QuietReason): Promise<SubmissionId> => {
		const at = now();
		const entry = quietInputEntry(message, { ...label, requestId }, reason, at);
		// A declaration after this write sees the arrival even before the transport acknowledges the body.
		if (reason === "passive-result" && params.quietResult)
			await recordDependencyMarks(tx, conversation.id, params.quietResult.marks);
		const admitted = await admitPassiveWrite(tx, conversation, requestId, entry);
		if (reason === "stopped" && params.senderIdentity !== undefined && (label.class === "result" || results.length > 0))
			await observeStoppedResult(tx, conversation.id, params.senderIdentity, results, at);
		return admitted;
	};
	let deduped = false;
	let quiet = false;
	// One commit admits the input with its delivery intent, request route, check-in and unplaced row; a refusal stores none of them.
	const submissionId = await conversation.commit(async (tx) => {
		await params.withAdmission?.(tx);
		const existing = await tx.submissionByRequest(conversation.id, requestId);
		deduped = existing !== undefined;
		const replay = await quietReplayId(tx, existing, label.class, quietness.expectsAnswer);
		if (replay !== undefined) {
			quiet = true;
			return replay;
		}
		const reason = deduped ? undefined : await admissionQuietness(tx, conversation.id, quietness);
		if (reason !== undefined) {
			quiet = true;
			return admitQuiet(tx, reason);
		}
		const retain = await prepareQueuedInputs(tx, conversation.id, params.senderIdentity);
		let admitted: SubmissionId | undefined;
		const admit = async () => (admitted = await conversation.admit(tx, draft));
		if (ownerId !== undefined) await ownedAdmissionIntent(tx, conversation.id, params, ownerId, now, admit);
		else {
			if (params.requestContext !== undefined) await recordRequestContext(tx, conversation.id, params.requestContext);
			await admit();
			await recordAdmissionMeta(tx, conversation.id, message);
		}
		if (admitted === undefined) throw new Error("The input admission did not run");
		if (!deduped && !quietWhileStopped(quietness.inputClass, quietness.expectsAnswer))
			await noteExplicitInput(tx, conversation.id, admitted);
		await linkProviderRecovery(tx, admitted, recoveryOf);
		await retain([{ submissionId: admitted, requestId, admittedAt: now(), label, arrivedResults: results }]);
		return admitted;
	}, context);
	if (quiet) {
		const placement = await conversation.commit(
			async (tx) => placementOf(await tx.submission(submissionId), conversation.id),
			context,
		);
		return { submissionId, conversationId: conversation.id, deduped, placement, quiet: true };
	}
	await recordAdmittedInput(conversation, submissionId, provenance, context, params.communication, now, deduped);
	const placement = await conversation.commit(
		async (tx) => placementOf(await tx.submission(submissionId), conversation.id),
		context,
	);
	return {
		submissionId,
		conversationId: conversation.id,
		deduped,
		...(ownerId === undefined ? {} : { recipient: ownerId }),
		placement,
	};
}

export function assistantTextOf(messages: readonly Message[] | undefined): string {
	if (!messages) return "";
	return messages
		.flatMap((message) => {
			const content = (message as { readonly content?: unknown }).content;
			if (typeof content === "string") return [content];
			if (!Array.isArray(content)) return [];
			return content.flatMap((part) =>
				part !== null &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string"
					? [(part as { text: string }).text]
					: [],
			);
		})
		.join("");
}

/** Terminal result of one submitted input, read from committed state. */
export interface DurableRunOutcome {
	readonly submissionId: SubmissionId;
	readonly conversationId: ConversationId;
	readonly status: "done" | "unanswered";
	readonly requestId?: string;
	readonly entryId?: EntryId;
	readonly answerEntryId?: EntryId;
	readonly reason?: string;
	readonly providerBlock?: ProviderBlockFact;
	readonly recoveryOf?: string;
	readonly answer?: string;
	readonly usage: UsageState;
}

/**
 * Wait for settlement and read the retained answer, source IDs, and usage. A
 * settled submission whose answer entry is absent reports `unanswered`.
 */
export async function readOutcome(
	harness: Harness,
	submissionId: SubmissionId,
	context: Context,
): Promise<DurableRunOutcome> {
	const outcome = await readNativeOutcome(harness, submissionId, context);
	const recoveryOf = await snapshotInputRecovery(harness, submissionId, context);
	return { ...outcome, ...(recoveryOf === undefined ? {} : { recoveryOf }) };
}
async function readNativeOutcome(
	harness: Harness,
	submissionId: SubmissionId,
	context: Context,
): Promise<DurableRunOutcome> {
	const submission = await harness.submission(submissionId, context);
	if (!submission) throw new Error(`durable submission ${submissionId} is not retained`);
	const settled = await submission.wait(context);
	const usage = await harness.usage(context);
	if (settled.type !== "input")
		return {
			submissionId: settled.id,
			conversationId: settled.conversationId,
			status: "unanswered",
			...(settled.requestId === undefined ? {} : { requestId: settled.requestId }),
			reason: "durable submit retained a write submission",
			usage,
		};
	if (settled.status === "unanswered") {
		const providerBlock = await snapshotInputProviderBlock(harness, settled.id, context);
		return {
			submissionId: settled.id,
			conversationId: settled.conversationId,
			status: "unanswered",
			...(settled.requestId === undefined ? {} : { requestId: settled.requestId }),
			...(settled.entry === undefined ? {} : { entryId: settled.entry }),
			reason: modelFailureText(settled.reason, settled.detail, providerBlock),
			...(providerBlock === undefined ? {} : { providerBlock }),
			usage,
		};
	}
	const entry = await harness.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
	if (!entry) {
		return {
			submissionId: settled.id,
			conversationId: settled.conversationId,
			status: "unanswered",
			...(settled.requestId === undefined ? {} : { requestId: settled.requestId }),
			entryId: settled.entry,
			reason: `durable answer entry ${settled.answer} is not retained`,
			usage,
		};
	}
	return {
		submissionId: settled.id,
		conversationId: settled.conversationId,
		status: "done",
		...(settled.requestId === undefined ? {} : { requestId: settled.requestId }),
		entryId: settled.entry,
		answerEntryId: settled.answer,
		answer: assistantTextOf(entry.model),
		usage,
	};
}

/** True when the conversation has no live ordinary task and no admitted input waiting to run. */
function conversationIsIdle(inspection: HarnessInspection, conversationId: ConversationId): boolean {
	const liveTask = inspection.tasks.some(
		(task) =>
			task.record.conversationId === conversationId &&
			!task.record.background &&
			task.record.state.status !== "terminal",
	);
	const waiting = inspection.submissions.some(
		(submission) =>
			submission.conversationId === conversationId &&
			(submission.status === "queued" || submission.status === "placed"),
	);
	return !liveTask && !waiting;
}

async function assertConversationIdle(
	harness: Harness,
	conversationId: ConversationId,
	context: Context,
	sessionId: string,
): Promise<void> {
	const inspection = await harness.inspect(context);
	if (!conversationIsIdle(inspection, conversationId))
		throw new DurableConversationBusyError(conversationId, sessionId);
}

interface DurableForkOptions {
	readonly name?: string;
	/** External identity of the creating agent. */
	readonly owner?: string;
	/** Stable request key: a repeated key returns the fork created by the first call. */
	readonly requestId?: string;
}

/** Thrown inside a creating commit when another fork already claimed the request key. */
class DuplicateForkError extends Error {
	readonly conversationId: ConversationId;
	constructor(conversationId: ConversationId) {
		super(`fork request already created conversation ${conversationId}`);
		this.name = "DuplicateForkError";
		this.conversationId = conversationId;
	}
}

/**
 * Fork through one visible entry, or through the newest visible entry when
 * `at` is absent. The fork is ownerless; metadata and the request marker are
 * written in the creating commit, so a retry after any crash returns the same
 * fork instead of a duplicate. The marker is re-read inside the creating commit
 * under the Session's single mutation line, so concurrent requests with one key
 * create one fork even though the initial snapshot read is only a fast path.
 */
export async function forkConversation(
	harness: Harness,
	conversation: Conversation,
	at: EntryId | undefined,
	options: DurableForkOptions,
	context: Context,
): Promise<{ readonly conversation: Conversation; readonly deduped: boolean }> {
	const requestId = options.requestId;
	if (requestId !== undefined) {
		const retainedId = (await harness.snapshot(AgentForkDoc, context))?.forks[requestId];
		if (retainedId !== undefined) {
			const retained = await harness.conversation(retainedId, context);
			if (retained) return { conversation: retained, deduped: true };
		}
	}
	let entry = at;
	if (entry === undefined) {
		const page = await conversation.entries({}, 1, undefined, context);
		entry = page.items[0]?.id;
		if (entry === undefined) throw new Error(`conversation ${conversation.id} has no entries to fork`);
	}
	try {
		const created = await conversation.fork(
			entry,
			{
				ownership: { kind: "ownerless" },
				init: async (tx, childId) => {
					if (requestId !== undefined) {
						const forks = await tx.doc(AgentForkDoc);
						const existing = (forks as { forks: Record<string, ConversationId> }).forks[requestId];
						if (existing !== undefined && existing !== childId) throw new DuplicateForkError(existing);
						(forks as { forks: Record<string, ConversationId> }).forks[requestId] = childId;
					}
					const meta = await tx.doc(AgentMetaDoc, childId);
					if (options.name !== undefined) (meta as { name: string | null }).name = options.name;
					if (options.owner !== undefined) (meta as { owner: string | null }).owner = options.owner;
					await refreshManagedInstructions(tx, childId);
				},
			},
			context,
		);
		return { conversation: created, deduped: false };
	} catch (error) {
		if (!(error instanceof DuplicateForkError)) throw error;
		const retained = await harness.conversation(error.conversationId, context);
		if (retained) return { conversation: retained, deduped: true };
		throw error;
	}
}

interface DurableRewindParams {
	readonly entryId: EntryId;
	readonly correction: string;
	readonly requestId?: string;
	readonly name?: string;
	readonly owner?: string;
	/** Resolve result ownership after the fork exists, independently of fork provenance. */
	readonly ownerId?: string | ((conversationId: ConversationId) => string);
	readonly whenBusy?: "steer" | "followUp" | "reject";
	readonly operationId?: string;
	readonly origin?: DeliveryOrigin;
}

interface DurableRewindResult {
	readonly conversation: Conversation;
	readonly predecessorEntryId: EntryId;
	readonly submissionId: SubmissionId;
	readonly deduped: boolean;
}

/**
 * Drop the decision entry and its descendants into a native fork, then admit the
 * correction there. The source conversation is unchanged. Only a supplied
 * request ID is a stable key: it marks the fork and is the correction's native
 * request ID, so a repeated key returns the retained fork and admission. An
 * absent key is a fresh invocation identity, so two rewinds of one entry with
 * different corrections create distinct forks.
 */
export async function rewindConversation(
	harness: Harness,
	conversation: Conversation,
	params: DurableRewindParams,
	context: Context,
): Promise<DurableRewindResult> {
	const suppliedRequestId = params.requestId;
	const submissionRequestId = suppliedRequestId ?? `rewind:${randomUUID()}`;
	const page = await conversation.entries({ maxEntryId: params.entryId }, 2, undefined, context);
	const target = page.items[0];
	if (target === undefined || target.id !== params.entryId) {
		throw new Error(`entry ${params.entryId} is not visible from conversation ${conversation.id}`);
	}
	const predecessor = page.items[1];
	if (predecessor === undefined) throw new Error(`entry ${params.entryId} has no visible predecessor to fork at`);
	const forked = await forkConversation(
		harness,
		conversation,
		predecessor.id,
		{
			...(params.name === undefined ? {} : { name: params.name }),
			...(params.owner === undefined ? {} : { owner: params.owner }),
			...(suppliedRequestId === undefined ? {} : { requestId: suppliedRequestId }),
		},
		context,
	);
	const ownerId = typeof params.ownerId === "function" ? params.ownerId(forked.conversation.id) : params.ownerId;
	const submitted = await submitConversation(
		forked.conversation,
		{
			message: params.correction,
			requestId: submissionRequestId,
			...(ownerId === undefined ? {} : { ownerId }),
			...(params.whenBusy === undefined ? {} : { whenBusy: params.whenBusy }),
			...(params.operationId === undefined ? {} : { operationId: params.operationId }),
			...(params.origin === undefined ? {} : { origin: params.origin }),
		},
		context,
	);
	return {
		conversation: forked.conversation,
		predecessorEntryId: predecessor.id,
		submissionId: submitted.submissionId,
		deduped: forked.deduped,
	};
}

type SummaryFacts = {
	summaryPlacement: "placed" | "queued" | "unanswered" | "none" | "unknown";
	summaryReason?: string;
	summaryChars?: number;
	summarySizeError?: string;
};

/** Task completion and placement of its exact summary are separate observations. */
async function compactionSummaryFacts(
	harness: Harness,
	result: { entryId?: EntryId; submissionId?: SubmissionId },
	context: Context,
): Promise<SummaryFacts> {
	let entryId = result.entryId;
	try {
		if (result.submissionId !== undefined) {
			const record = await (await harness.submission(result.submissionId, context))?.status(context);
			if (record?.type !== "write") return { summaryPlacement: "unknown" };
			if (record.status === "unanswered") return { summaryPlacement: "unanswered", summaryReason: record.reason };
			if (record.status === "queued") return { summaryPlacement: "queued" };
			entryId = record.entry;
		}
		if (entryId === undefined) return { summaryPlacement: "none" };
		const placed = entryId;
		const summary = await harness.commit((tx) => tx.entry(CompactionEntry, placed), context);
		const summaryChars = summary?.model?.reduce(
			(size, message) =>
				size +
				(typeof message.content === "string"
					? message.content.length
					: message.content.reduce((chars, part) => chars + (part.type === "text" ? part.text.length : 0), 0)),
			0,
		);
		return { summaryPlacement: "placed", ...(summaryChars === undefined ? {} : { summaryChars }) };
	} catch (error) {
		return {
			summaryPlacement: entryId === undefined ? "unknown" : "placed",
			summarySizeError: error instanceof Error ? error.message : String(error),
		};
	}
}

/** The summarizer receives the continuity seed first; the caller's instructions follow byte for byte. */
function seededCompactionInstructions(instructions: string | undefined): string {
	return instructions === undefined ? NATIVE_COMPACTION_SEED : `${NATIVE_COMPACTION_SEED}\n\n${instructions}`;
}

const compactionTokens = { CompactionTask, CompactionEntry, LiveDoc, InboxDoc };

/** A second request while one compaction runs or awaits placement starts nothing; the first one still applies. */
const COMPACTION_IN_PROGRESS =
	"This conversation already has a compaction in progress. Do not request another: its summary applies at a later boundary. Continue the work; agent_status shows the compaction state.";
const COMPACTION_AWAITS_PLACEMENT =
	"A compaction summary already awaits placement in this conversation. Do not request another: it applies at the next tool or answer boundary. Continue the work.";

/** A completed conversation-owned summary can still await placement at a tool or answer boundary. */
export async function admitManualCompaction(
	tx: Tx,
	conversationId: ConversationId,
	ownership: TaskOwnership,
	instructions: string | undefined,
	tokens = compactionTokens,
): Promise<{ taskId: TaskId<CompactionResult> } | { refusal: string }> {
	const live = await tx.doc(tokens.LiveDoc, conversationId);
	if (live.compactions?.length) return { refusal: COMPACTION_IN_PROGRESS };
	const inbox = await tx.doc(tokens.InboxDoc, conversationId);
	if (inbox.items.some((item) => item.mode === "write" && item.entry.kind === tokens.CompactionEntry.kind))
		return { refusal: COMPACTION_AWAITS_PLACEMENT };
	const taskId = await tx.createTask(
		tokens.CompactionTask,
		{ reason: "manual", instructions: seededCompactionInstructions(instructions) },
		{ ownership, conversationId },
	);
	live.compactions = [{ taskId, trigger: "manual", blocking: ownership.kind === "task", attempt: 1 }];
	return { taskId };
}

type CompactionObservation = {
	readonly taskId: TaskId<CompactionResult>;
	readonly status: "task" | "completed" | "aborted" | "failed" | "orphaned" | "faulted";
	readonly summaryPlacement?: SummaryFacts["summaryPlacement"];
	readonly summaryReason?: string;
	readonly summaryChars?: number;
	readonly summarySizeError?: string;
	readonly entryId?: EntryId;
	readonly submissionId?: SubmissionId;
	readonly error?: string;
};

/** Admit one manual request without stopping the conversation's active work. */
export async function compactConversation(
	harness: Harness,
	conversation: Conversation,
	instructions: string | undefined,
	wait: boolean,
	context: Context,
): Promise<CompactionObservation> {
	harness.resume();
	const admitted = await harness.commit(
		(tx) => admitManualCompaction(tx, conversation.id, { kind: "conversation" }, instructions),
		context,
	);
	if ("refusal" in admitted) throw new Error(admitted.refusal);
	return wait ? observeCompaction(harness, admitted.taskId, context) : { taskId: admitted.taskId, status: "task" };
}

/** End this wait at the deadline; the summariser still owns its native task. */
export async function observeCompaction(
	harness: Harness,
	taskId: TaskId<CompactionResult>,
	context: Context,
	waitMs = 45_000,
): Promise<CompactionObservation> {
	const budget = AbortSignal.timeout(waitMs);
	const waitContext = withAbortSignal(
		context.abortSignal ? AbortSignal.any([context.abortSignal, budget]) : budget,
		context,
	);
	const settled = await awaitWithContext(harness.waitForTask(taskId, waitContext), waitContext).catch(
		(error: unknown) => {
			context.abortSignal?.throwIfAborted();
			if (budget.aborted) return undefined;
			throw error;
		},
	);
	if (!settled) return { taskId, status: "task" };
	const outcome = settled.state.outcome;
	if (outcome.status === "completed") {
		return {
			taskId,
			status: "completed",
			...(await compactionSummaryFacts(harness, outcome.result, context)),
			...(outcome.result.entryId === undefined ? {} : { entryId: outcome.result.entryId }),
			...(outcome.result.submissionId === undefined ? {} : { submissionId: outcome.result.submissionId }),
		};
	}
	if (outcome.status === "failed" || outcome.status === "faulted") {
		return { taskId, status: outcome.status, error: outcome.error.message };
	}
	return { taskId, status: outcome.status };
}

export interface DurableConfigureParams {
	readonly model?: ModelRef | null;
	readonly thinkingLevel?: ModelThinkingLevel | null;
	readonly name?: string | null;
}

/** Runtime inputs the caller supplies for one native configuration attempt. */
interface DurableConfigureOptions {
	/** External identity returned in the result. */
	readonly sessionId: string;
	/** The host's model catalog, for resolving and clamping the selected model. */
	readonly models: Models;
	/** Storage file whose existence the persistence field reports. */
	readonly storagePath?: string;
}

const CONFIGURATION_PERSISTENCE_NOTE =
	"Durable commits are atomic per transaction; storage contents are not independently verified. No rollback or replay.";

/** No native configuration hook exists; extension failures reach the host report channel instead. */
function configurationHookErrors(): ConfigurationResult["hookErrors"] {
	return {
		count: 0,
		events: [],
		omitted: 0,
		observation:
			"Durable configuration runs no model-selection or tool hooks; extension failures reach the host report channel instead.",
	};
}

/** Committed configuration state: display name, exact model identity, and reasoning level. */
async function readConfigurationState(
	harness: Harness,
	conversation: Conversation,
	context: Context,
): Promise<ConfigurationState> {
	const agent = await conversation.agent(context);
	const meta = await harness.snapshot(AgentMetaDoc, conversation.id, context);
	return {
		name: meta?.name ?? "",
		model: agent.model === undefined ? null : `${agent.model.provider}/${agent.model.modelId}`,
		thinkingLevel: agent.thinkingLevel ?? null,
	};
}

/** Validate host configure parameters into the shared patch contract. */
function configurationPatch(params: DurableConfigureParams): ConfigurationPatch {
	const input: Record<string, unknown> = {};
	if (params.name !== undefined) input.name = params.name ?? "";
	if (params.model !== undefined) {
		if (params.model === null) throw new TypeError("model cannot be cleared; supply an exact provider/model identity");
		input.model = `${params.model.provider}/${params.model.modelId}`;
	}
	if (params.thinkingLevel !== undefined) {
		if (params.thinkingLevel === null) throw new TypeError("thinkingLevel cannot be cleared; supply a level");
		input.thinkingLevel = params.thinkingLevel;
	}
	return validateConfigurationPatch(input);
}

interface ResolvedConfiguration {
	readonly requestedLevel?: ModelThinkingLevel;
	readonly effectiveLevel?: ModelThinkingLevel;
	readonly error?: string;
}

/** Resolve the reasoning request against the target model's supported levels. */
function resolveConfiguration(
	patch: ConfigurationPatch,
	before: ConfigurationState,
	models: Models,
): ResolvedConfiguration {
	const requestedLevel = configurationThinkingLevel(patch, before.thinkingLevel);
	if (requestedLevel === undefined) return {};
	const target = patch.model ?? before.model;
	if (target === null) return { error: "The conversation has no model to clamp the reasoning level against." };
	const identity = configurationModel(target);
	const resolved = models.getModel(identity.provider, identity.modelId);
	if (resolved === undefined) return { error: "The requested model is not available in the configured model catalog." };
	return { requestedLevel, effectiveLevel: clampThinkingLevel(resolved, requestedLevel) };
}

interface AppliedConfiguration {
	readonly writes: boolean;
	readonly error?: string;
}

/** Commit the selected agent change and then the name; each commit is atomic on its own. */
async function applyConfiguration(
	conversation: Conversation,
	patch: ConfigurationPatch,
	effectiveLevel: ModelThinkingLevel | undefined,
	expectedBlockId: string | undefined,
	context: Context,
): Promise<AppliedConfiguration> {
	const change: { model?: ModelRef; thinkingLevel?: ModelThinkingLevel } = {};
	if (patch.model !== undefined) change.model = configurationModel(patch.model);
	if (effectiveLevel !== undefined) change.thinkingLevel = effectiveLevel;
	let writes = false;
	if (Object.keys(change).length > 0) {
		writes = true;
		try {
			await conversation.commit(
				(tx) => configureProviderRecovery(tx, conversation.id, change as AgentChange, expectedBlockId),
				context,
			);
		} catch {
			return {
				writes,
				error:
					patch.model === undefined ? "The reasoning update was not retained." : "The model update was not retained.",
			};
		}
	}
	if (patch.name === undefined) return { writes };
	try {
		await writeConversationName(conversation, patch.name, context);
	} catch {
		return { writes: true, error: "The name update was not retained." };
	}
	return { writes: true };
}

function configurationResult(
	sessionId: string,
	before: ConfigurationState,
	patch: ConfigurationPatch,
	after: ConfigurationState,
	resolved: ResolvedConfiguration,
	applied: AppliedConfiguration | undefined,
	fileExists: boolean,
): ConfigurationResult {
	const error = resolved.error ?? applied?.error;
	const outcome = error === undefined ? "applied" : "failed";
	const effective = resolved.effectiveLevel ?? before.thinkingLevel;
	return boundedConfigurationResult({
		sessionId,
		outcome,
		before,
		beforeSource: "live",
		requested: patch,
		after,
		afterSource: "live",
		...(resolved.requestedLevel === undefined
			? {}
			: {
					reasoning: { requested: resolved.requestedLevel, effective, clamped: resolved.requestedLevel !== effective },
				}),
		hookErrors: configurationHookErrors(),
		persistence: {
			nativeWrites:
				applied === undefined || !applied.writes ? "not-attempted" : outcome === "applied" ? "completed" : "uncertain",
			fileExists,
			note: CONFIGURATION_PERSISTENCE_NOTE,
		},
		...(error === undefined ? {} : { error }),
	});
}

/**
 * Change model, reasoning level, or display name and return the configuration outcome.
 * Requires an idle conversation. The requested reasoning level is clamped with the
 * resolved model's supported levels, and the clamped value is what the commit retains.
 */
export async function configureConversation(
	harness: Harness,
	conversation: Conversation,
	options: DurableConfigureOptions,
	params: DurableConfigureParams,
	context: Context,
): Promise<ConfigurationResult> {
	await assertConversationIdle(harness, conversation.id, context, options.sessionId);
	const patch = configurationPatch(params);
	const before = await readConfigurationState(harness, conversation, context);
	const fileExists = options.storagePath !== undefined && existsSync(options.storagePath);
	const resolved = resolveConfiguration(patch, before, options.models);
	if (resolved.error !== undefined)
		return configurationResult(options.sessionId, before, patch, before, resolved, undefined, fileExists);
	const expectedBlock = await snapshotProviderBlock(harness, conversation.id, context);
	const applied = await applyConfiguration(
		conversation,
		patch,
		resolved.effectiveLevel,
		expectedBlock?.blockId,
		context,
	);
	const after = await readConfigurationState(harness, conversation, context);
	return configurationResult(options.sessionId, before, patch, after, resolved, applied, fileExists);
}

export async function writeConversationName(
	conversation: Conversation,
	name: string | null,
	context: Context,
): Promise<void> {
	await conversation.commit(async (tx) => {
		const meta = await tx.doc(AgentMetaDoc, conversation.id);
		(meta as { name: string | null }).name = name;
		await refreshManagedInstructions(tx, conversation.id);
	}, context);
}

/** Delivery rows the owner has not acknowledged, after settling every known receipt. */
async function undeliveredReceipts(harness: Harness, ownerId: string, context: Context): Promise<DeliveryReceipt[]> {
	await settleDeliveries(harness, context);
	const state = await deliveryState(harness, context);
	if (!state) return [];
	return Object.values(state.receipts).filter((receipt) => receipt.ownerId === ownerId && !receipt.acknowledged);
}

/** Recorded outbound reports the owner has not acknowledged. */
export async function undeliveredReports(
	harness: Harness,
	ownerId: string,
	context: Context,
): Promise<DeliveryReport[]> {
	const state = await deliveryState(harness, context);
	const candidates = state.reports.filter((report) => report.ownerId === ownerId && !report.acknowledged);
	return harness.commit(async (tx) => {
		// An explicit owner query checks its returned candidates, independent of the watcher cursor.
		await retireAutomaticReports(tx, candidates);
		const reports: DeliveryReport[] = [];
		for (const candidate of candidates) {
			const current = await retainedReport(tx, candidate.ownerId, candidate.sourceId);
			if (current && !current.acknowledged) reports.push(current);
		}
		return reports;
	}, context);
}

interface OwnerDeliveries {
	readonly receipts: DeliveryReceipt[];
	readonly reports: DeliveryReport[];
}

/** Both delivery kinds awaiting one owner in a single committed read. */
export async function undeliveredForOwner(
	harness: Harness,
	ownerId: string,
	context: Context,
): Promise<OwnerDeliveries> {
	return {
		receipts: await undeliveredReceipts(harness, ownerId, context),
		reports: await undeliveredReports(harness, ownerId, context),
	};
}

/**
 * Retain one outbound report from a Durable agent to an owner session. A
 * repeated request ID returns the retained report unchanged, including its
 * acknowledgement, so a retry never reopens a delivered report.
 */
type RecordReportParams = {
	/** Drop this result notice if the request no longer has open work. */
	readonly recoveryWork?: DeliveryReport["recoveryWork"];
	readonly ownerId: string;
	readonly senderIdentity: string;
	readonly message: string;
	readonly requestId: string;
	readonly replyTo?: string;
	readonly passive?: boolean;
	readonly passiveResult?: true;
	/** The report reaches only its owner; while the owner has no live endpoint it waits without a fallback copy. */
	readonly direct?: boolean;
	readonly intervention?: ReportIntervention;
	readonly storageId?: string;
};
export async function recordReport(
	harness: Harness,
	params: RecordReportParams,
	context: Context,
): Promise<DeliveryReport> {
	await migrateDeliveryStore(harness, context);
	return harness.commit((tx) => recordReportInTransaction(tx, params), context);
}

function reportDeliveryOptions(params: RecordReportParams) {
	return {
		...(params.direct === true ? { direct: true as const } : {}),
		...(params.passiveResult === true ? { passiveResult: true as const } : {}),
		...(params.recoveryWork === undefined ? {} : { recoveryWork: params.recoveryWork }),
	};
}

/** Capacity capture and source validation share one commit with their retained report. */
export async function recordReportInTransaction(tx: Tx, params: RecordReportParams): Promise<DeliveryReport> {
	const { ownerId, senderIdentity, message, requestId, replyTo, passive } = params;
	const intervention = params.intervention === undefined ? undefined : parseReportIntervention(params.intervention);
	if (intervention !== undefined && passive === true) throw new Error("An intervention report must remain active");
	const found = await retainedReportRequest(tx, ownerId, requestId);
	if (found !== undefined) {
		if (
			(intervention !== undefined || found.intervention !== undefined) &&
			(found.senderIdentity !== senderIdentity ||
				JSON.stringify(found.intervention) !== JSON.stringify(intervention) ||
				found.passive === true)
		)
			throw new Error("Report requestId already has another intervention association");
		return found;
	}
	if (intervention !== undefined) {
		if (params.storageId === undefined) throw new Error("A fresh intervention requires its source storage identity");
		await validateReportIntervention(tx, params.storageId, senderIdentity, ownerId, intervention);
	}
	const report: DeliveryReport = {
		sourceId: `report:${requestId}`,
		requestId,
		ownerId,
		senderIdentity,
		message,
		replyTo: replyTo ?? null,
		...(passive === undefined ? {} : { passive }),
		...reportDeliveryOptions(params),
		...(intervention === undefined ? {} : { intervention }),
		acknowledged: false,
		createdAt: Date.now(),
	};
	return storeDeliveryRow(tx, "report", report, true);
}

/** Number of known delivery intents that have no settled receipt yet. */
export async function pendingDeliveries(harness: Harness, ownerId: string, context: Context): Promise<number> {
	const state = await deliveryState(harness, context);
	if (!state) return 0;
	const settled = new Set(Object.keys(state.receipts));
	return state.intents.filter(
		(intent) =>
			intent.ownerId === ownerId && (intent.submissionId === null || !settled.has(String(intent.submissionId))),
	).length;
}

type SettledInputRecord = Extract<SubmissionRecord, { readonly type: "input" }> & {
	readonly status: "done" | "unanswered";
};

type ReceiptAnswer = Pick<DeliveryReceipt, "answer" | "answerTruncated" | "answerLength">;
/**
 * UTF-16 units of answer text that a result notice carries inline. A longer answer names the call that reads the
 * rest, and a recipient that needs the rest spends one more request on it; most answers fit below this bound.
 */
export const RECEIPT_ANSWER_UNITS = 8000;

/** UTF-8 bytes of one code point inside a JSON string. */
function serializedPointBytes(point: string): number {
	const code = point.codePointAt(0) as number;
	if (code === 0x22 || code === 0x5c) return 2;
	if (code < 0x20) return code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
	if (code < 0x80) return 1;
	if (code < 0x800) return 2;
	if (code >= 0xd800 && code <= 0xdfff) return 6;
	return code < 0x10000 ? 3 : 4;
}

/**
 * End of the inline excerpt of an answer: at most `RECEIPT_ANSWER_UNITS`, at a code point boundary, and within the
 * byte bound of a communication body in serialized form. The notice text and its structured body then end at the
 * same unit, and the continuation offset names the first unit that neither of them carries.
 */
export function receiptAnswerEnd(text: string): number {
	let end = 0;
	let bytes = 0;
	for (const point of text) {
		bytes += serializedPointBytes(point);
		if (end + point.length > RECEIPT_ANSWER_UNITS || bytes > COMMUNICATION_BODY_BYTES) break;
		end += point.length;
	}
	return end;
}

function receiptRow(intent: DeliveryIntent, record: SettledInputRecord, answer: ReceiptAnswer): DeliveryReceipt {
	return {
		submissionId: record.id,
		requestId: intent.requestId,
		ownerId: intent.ownerId,
		conversationId: intent.conversationId,
		operationId: intent.operationId,
		origin: intent.origin,
		...(intent.passiveResult === true ? { passiveResult: true } : {}),
		status: record.status,
		entryId: record.entry ?? null,
		answerEntryId: record.status === "done" ? record.answer : null,
		...answer,
		reason: record.status === "unanswered" ? record.reason : null,
		acknowledged: false,
	};
}

function receiptIsRetainedOrTerminal(state: AgentDeliveryState, intent: DeliveryIntent): boolean {
	return (
		intent.delivery?.state === "terminal" ||
		(intent.submissionId !== null && state.receipts[String(intent.submissionId)] !== undefined)
	);
}

async function receiptAnswer(tx: Tx, record: SettledInputRecord): Promise<ReceiptAnswer> {
	if (record.status !== "done") return { answer: null };
	const entry = await tx.entry(AssistantEntry, record.answer);
	if (!entry) return { answer: null };
	const text = assistantTextOf(entry.model);
	const end = receiptAnswerEnd(text);
	return { answer: text.slice(0, end) || null, answerTruncated: end < text.length, answerLength: text.length };
}

async function finalizeReceipt(
	tx: Tx,
	state: AgentDeliveryState,
	intent: DeliveryIntent,
	index: number,
): Promise<void> {
	if (receiptIsRetainedOrTerminal(state, intent)) return;
	const record = await tx.submissionByRequest(intent.conversationId, intent.requestId);
	if (record === undefined || record.type !== "input") return;
	if (intent.submissionId !== null && record.id !== intent.submissionId) return;
	if (intent.submissionId === null) state.intents[index] = { ...intent, submissionId: record.id };
	if (record.status !== "done" && record.status !== "unanswered") return;
	if (state.receipts[String(record.id)] !== undefined) return;
	const retained = await retainedReceipt(tx, record.id);
	if (retained) {
		state.receipts[String(record.id)] = retained;
		return;
	}
	const recoveredWork = await recoverFailedDelegations(tx, record, Date.now());
	const answer = await receiptAnswer(tx, record);
	const providerBlock = record.status === "unanswered" ? await readInputProviderBlock(tx, record.id) : undefined;
	const recoveryOf = await readInputRecovery(tx, record.id);
	state.receipts[String(record.id)] = {
		...receiptRow(intent, record, answer),
		...(recoveredWork ? { recoveredWork: true } : {}),
		...(providerBlock === undefined ? {} : { providerBlock }),
		...(recoveryOf === undefined ? {} : { recoveryOf }),
	};
}

/** Absence is not terminal evidence; every native result and request ID must still match. */
export async function providerRetryReportSettled(tx: Tx, report: DeliveryReport): Promise<boolean> {
	const execution = report.providerRetry?.fact.execution;
	if (
		execution === undefined ||
		execution.results.length === 0 ||
		report.providerRetry?.fact.sessionId !== report.senderIdentity
	)
		return false;
	const run = await tx.task(execution.runId as TaskId);
	if (run === undefined) return false;
	for (const result of execution.results) {
		if (result.sessionId !== report.senderIdentity || result.requestId === undefined) return false;
		const input = await tx.submissionByRequest(run.conversationId, result.requestId);
		if (
			input?.type !== "input" ||
			input.id !== result.submissionId ||
			(input.status !== "done" && input.status !== "unanswered")
		)
			return false;
	}
	return true;
}
async function retireAutomaticReports(tx: Tx, reports: readonly DeliveryReport[]): Promise<void> {
	for (const candidate of reports) {
		const report = await retainedReport(tx, candidate.ownerId, candidate.sourceId);
		if (!report || report.acknowledged) continue;
		if (report.providerRetry !== undefined && (await providerRetryReportSettled(tx, report))) {
			await storeDeliveryRow(tx, "report", { ...report, acknowledged: true });
			continue;
		}
		if (report.checkIn === undefined) continue;
		const watched = await tx.submissionByRequest(
			report.checkIn.conversationId as ConversationId,
			report.checkIn.requestId,
		);
		if (
			(watched?.status === "done" || watched?.status === "unanswered") &&
			!(await requestHasOpenWork(tx, report.checkIn.conversationId as ConversationId, report.checkIn.requestId))
		) {
			await storeDeliveryRow(tx, "report", { ...report, acknowledged: true });
			await clearCheckInPause(tx, report.ownerId, report.checkIn);
		}
	}
}
/** Settle answer groups atomically. A null cursor skips a completed automatic traversal. */
export async function settleDeliveries(
	harness: Harness,
	context: Context,
	automaticCursor?: string | null,
	acceptOwner?: (ownerId: string) => boolean,
): Promise<string | null> {
	await migrateDeliveryStore(harness, context);
	const reports =
		automaticCursor === null
			? { reports: [], next: null }
			: await automaticDeliveryPage(harness, context, automaticCursor);
	await harness.commit(async (tx) => {
		const state = await readDeliveryDraft(tx, false, "intent", false, acceptOwner);
		for (const [index, intent] of state.intents.entries()) await finalizeReceipt(tx, state, intent, index);
		for (const conversationId of new Set(
			state.intents.filter((intent) => intent.delivery?.state !== "terminal").map((intent) => intent.conversationId),
		)) {
			if ((await tx.conversation(conversationId)) !== undefined) await cleanupRequestContexts(tx, conversationId);
		}
		await retireAutomaticReports(
			tx,
			acceptOwner ? reports.reports.filter((report) => acceptOwner(report.ownerId)) : reports.reports,
		);
		await writeDeliveryDraft(tx, state);
	}, context);
	return reports.next;
}

/** Mark receipts delivered by their owner. Only the owning caller can acknowledge its rows. */
export async function acknowledgeDeliveries(
	harness: Harness,
	ownerId: string,
	submissionIds: readonly SubmissionId[],
	context: Context,
): Promise<SubmissionId[]> {
	await settleDeliveries(harness, context);
	const acknowledged: SubmissionId[] = [];
	const existing: SubmissionId[] = [];
	for (const id of new Set(submissionIds))
		if ((await harness.snapshot(DeliveryRowDoc, receiptKey(id), context))?.value != null) existing.push(id);
	await harness.commit(async (tx) => {
		for (const id of existing) {
			const receipt = await retainedReceipt(tx, id);
			if (!receipt || receipt.ownerId !== ownerId || receipt.acknowledged) continue;
			await storeDeliveryRow(tx, "receipt", { ...receipt, acknowledged: true });
			acknowledged.push(receipt.submissionId);
		}
	}, context);
	return acknowledged;
}

/** Acknowledge one retained report; a check-in notice returns the re-arm step of its paused watch. */
async function acknowledgeReport(
	tx: Tx,
	ownerId: string,
	sourceId: string,
	now: number,
): Promise<{ sourceId: string; rearm?: () => Promise<void> } | undefined> {
	const report = await retainedReport(tx, ownerId, sourceId);
	if (!report || report.acknowledged) return undefined;
	if (report.threadId !== undefined) {
		const notices = await tx.doc(ThreadDeliveryDoc, report.threadId, null);
		if (notices.pending < 1) throw new Error("The pending thread-notice projection is inconsistent");
		notices.pending -= 1;
	}
	await storeDeliveryRow(tx, "report", { ...report, acknowledged: true });
	const rearm = report.checkIn === undefined ? undefined : await pausedCheckInResume(tx, ownerId, report.checkIn, now);
	return { sourceId: report.sourceId, ...(rearm === undefined ? {} : { rearm }) };
}

/**
 * Report acknowledgement, the thread projection change and the re-arm of a check-in watch that the notice paused, in
 * the same native commit. `now` is the host clock that the re-arm schedules from.
 */
export async function acknowledgeReports(
	harness: Harness,
	ownerId: string,
	sourceIds: readonly string[],
	context: Context,
	now: number,
): Promise<string[]> {
	await migrateDeliveryStore(harness, context);
	const acknowledged: string[] = [];
	const existing: string[] = [];
	for (const sourceId of new Set(sourceIds))
		if ((await harness.snapshot(DeliveryRowDoc, reportKey(ownerId, sourceId), context))?.value != null)
			existing.push(sourceId);
	await harness.commit(async (tx) => {
		// Every re-arm reads before the first task creation of the commit.
		const rearms: (() => Promise<void>)[] = [];
		for (const sourceId of existing) {
			const outcome = await acknowledgeReport(tx, ownerId, sourceId, now);
			if (outcome === undefined) continue;
			if (outcome.rearm !== undefined) rearms.push(outcome.rearm);
			acknowledged.push(outcome.sourceId);
		}
		for (const rearm of rearms) await rearm();
	}, context);
	return acknowledged;
}

/** A busy-reject admission holds only for the moment it was refused or admitted; a later replay would change its meaning. */
async function endUnreplayableIntent(
	harness: Harness,
	intent: DeliveryIntent,
	absent: boolean,
	context: Context,
): Promise<void> {
	const reason = absent
		? "replay target conversation does not exist"
		: "a busy-reject admission without a native submission is never replayed";
	await harness.commit(async (tx) => {
		const current = await retainedIntent(tx, intent.conversationId, intent.requestId);
		if (current && current.submissionId === null)
			await storeDeliveryRow(tx, "intent", { ...current, delivery: { state: "terminal", reason } });
	}, context);
}

async function reconcileAdmission(harness: Harness, intent: DeliveryIntent, now: () => number, context: Context) {
	const source = await harness.commit((tx) => admissionSource(tx, intent), context);
	if (source.timerId !== undefined) return;
	let submissionId = source.submissionId;
	const request = (await harness.snapshot(RequestContextDoc, intent.conversationId, context))?.requests.find(
		(item) => item.requestId === intent.requestId,
	);
	const inputClass = sentInputClass(intent.origin, intent.whenBusy);
	if (submissionId === undefined) {
		const conversation = await harness.conversation(intent.conversationId, context);
		if (!conversation || intent.whenBusy === "reject") {
			await endUnreplayableIntent(harness, intent, conversation === undefined, context);
			return;
		}
		const admitted = await conversation.submit(
			{
				type: "input",
				content: deliveredMessage(intent.message),
				entry: inputEntry(intent.origin, request?.requester, {
					class: inputClass,
					...(request === undefined ? {} : { sender: request.requester }),
					requestId: intent.requestId,
				}),
				requestId: intent.requestId,
				whenBusy: placementMode(intent.whenBusy),
			},
			context,
		);
		submissionId = admitted.id;
	}
	const resolved = submissionId;
	await harness.commit((tx) => linkDeliveryIntent(tx, intent.conversationId, intent.requestId, resolved), context);
	// The admission that this replay completes ended before its unplaced record; a queued input still counts and is still watched.
	// The retained intent keeps no admission time, so the wait is counted from the replay. The profile holds the recipient's external identity.
	// The native input's label keeps its class and sender; the class derived from the intent applies only to an unlabelled entry.
	const recipient = (await harness.snapshot(ProfileDoc, intent.conversationId, context))?.identity ?? undefined;
	await harness.commit(async (tx) => {
		const retain = await prepareQueuedInputs(tx, intent.conversationId, recipient);
		await retain([
			{
				submissionId: resolved,
				requestId: intent.requestId,
				admittedAt: now(),
				fallback: { class: inputClass, sender: request?.requester ?? "" },
			},
		]);
	}, context);
}

/** Reacquire unlinked admissions through Durable's request dedupe before any replay. */
export async function reconcileDeliveries(
	harness: Harness,
	context: Context,
	now: () => number = Date.now,
): Promise<void> {
	const state = await deliveryState(harness, context, false, false);
	for (const intent of state.intents) {
		if (intent.submissionId === null && intent.delivery?.state !== "terminal")
			await reconcileAdmission(harness, intent, now, context);
	}
	await settleDeliveries(harness, context);
}
