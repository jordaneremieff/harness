import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
	defineDoc,
	defineDocFamily,
	ROOT_CONVERSATION_ID,
	type Harness,
	type Session,
	type Tx,
} from "@earendil-works/pi-durable";
import {
	COLLABORATION_CHARTER_FIELDS,
	COLLABORATION_THREAD_ID,
	CollaborationReadError,
	MAX_COLLABORATION_MEMBERS,
	MAX_COLLABORATION_EVENT_MESSAGE_UNITS,
	MAX_COLLABORATION_MESSAGE_UNITS,
	MAX_COLLABORATION_PAGE_BYTES,
	MAX_COLLABORATION_THREADS,
	collaborationMutationMethod,
	collaborationStorage,
	collaborationSummary,
	collaborationText as text,
	validateCollaborationTextLimits,
	validateCollaborationAction,
	type CollaborationEvent,
	type CollaborationEventView,
	type CollaborationForwardPage,
	type CollaborationFrame,
	type CollaborationHandover,
	type CollaborationList,
	type CollaborationMutationMethod,
	type CollaborationPage,
	type CollaborationProjection,
	type CollaborationSummary,
	type CollaborationThread,
} from "./collaboration-contract.ts";
import { ThreadDeliveryDoc, type DeliveryReport } from "./durable-controls.ts";
import { storeDeliveryRow } from "./delivery-store.ts";
import { threadNoticeText, utcTime } from "./thread-notice-projection.ts";
import { threadNoticeDisplayText } from "./thread-notice-display.ts";

const MAX_THREADS = MAX_COLLABORATION_THREADS;
const MAX_MEMBERS = MAX_COLLABORATION_MEMBERS;
const MAX_PAGE_BYTES = MAX_COLLABORATION_PAGE_BYTES;
const MAX_EVENT_BYTES = 20 * 1024;
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?::[1-9][0-9]*)?$/u;
const THREAD_ID = COLLABORATION_THREAD_ID;

type ThreadIndex = { keys: string[] };
type StoredThread = { thread: CollaborationThread | null };
type StoredEvent = { event: CollaborationEvent | null };
type StoredMutation = { digest: string; threadId: string; sequence: number };
export const CollaborationIndex = defineDoc<ThreadIndex>({
	kind: "agent.collaboration.index",
	version: 1,
	scope: "session",
	checkpointWhen: () => false,
	initial: () => ({ keys: [] }),
});
export const CollaborationThreads = defineDocFamily<StoredThread, null>({
	kind: "agent.collaboration.thread",
	version: 1,
	scope: "session",
	family: true,
	checkpointWhen: () => false,
	initial: () => ({ thread: null }),
});
export const CollaborationEvents = defineDocFamily<StoredEvent, null>({
	kind: "agent.collaboration.event",
	version: 1,
	scope: "session",
	family: true,
	checkpointWhen: () => false,
	initial: () => ({ event: null }),
});
const CollaborationHandoverBindings = defineDocFamily<
	{ binding: Omit<CollaborationHandover, "handoverId"> | null },
	null
>({
	kind: "agent.collaboration.handover-binding",
	version: 1,
	scope: "session",
	family: true,
	checkpointWhen: () => false,
	initial: () => ({ binding: null }),
});
const CollaborationCustody = defineDocFamily<{ handoverKey: string | null }, null>({
	kind: "agent.collaboration.custody",
	version: 1,
	scope: "session",
	family: true,
	checkpointWhen: () => false,
	initial: () => ({ handoverKey: null }),
});
const CollaborationMutations = defineDocFamily<StoredMutation, null>({
	kind: "agent.collaboration.mutation",
	version: 1,
	scope: "session",
	family: true,
	checkpointWhen: () => false,
	initial: () => ({ digest: "", threadId: "", sequence: 0 }),
});

export function collaborationIdentity(value: unknown, field: string): string {
	const requirement = `${field} requires an exact discovered identity: a canonical lowercase UUID for a bare root, or UUID:positive nonroot conversation ID (a safe integer greater than ${ROOT_CONVERSATION_ID}); a root uses the bare storage ID${field === "integrator" ? ". Call agent_list and copy the discovered identity into integrator; omit integrator if no new integrator is needed" : ""}`;
	if (typeof value !== "string" || !ID.test(value)) throw new Error(requirement);
	const suffix = value.split(":")[1];
	if (suffix !== undefined && (!Number.isSafeInteger(Number(suffix)) || Number(suffix) <= ROOT_CONVERSATION_ID))
		throw new Error(requirement);
	return value;
}
function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}
function frame(input: Record<string, unknown>, previous?: CollaborationFrame): CollaborationFrame {
	const next: CollaborationFrame = { title: text(input, "title", 160) };
	for (const key of Object.keys(COLLABORATION_CHARTER_FIELDS) as (keyof typeof COLLABORATION_CHARTER_FIELDS)[]) {
		const value = input[key] === undefined ? previous?.[key] : text(input, key, COLLABORATION_CHARTER_FIELDS[key]);
		if (value !== undefined) next[key] = value;
	}
	const integrator =
		input.integrator === undefined ? previous?.integrator : collaborationIdentity(input.integrator, "integrator");
	if (integrator !== undefined) next.integrator = integrator;
	return next;
}

function custodyKey(threadId: string, successorId: string): string {
	return hash(JSON.stringify([threadId, successorId]));
}

async function hasCustody(tx: Tx, threadId: string, actor: string): Promise<boolean> {
	const { handoverKey } = await tx.doc(CollaborationCustody, custodyKey(threadId, actor), null);
	if (handoverKey === null) return false;
	const { binding } = await tx.doc(CollaborationHandoverBindings, handoverKey, null);
	return binding?.threadId === threadId && binding.successorId === actor;
}

/** Only the checked pickup path submits a binding. Thread authority is decided by the canonical writer. */
export async function acceptCollaborationHandover(
	harness: Harness,
	storageId: string,
	input: Record<string, unknown> = {},
	context: Context,
): Promise<void> {
	if (Object.keys(input).some((key) => !["threadId", "handoverId", "predecessorId", "successorId"].includes(key)))
		throw new Error("Unexpected field in collaboration handover binding");
	const threadId = text(input, "threadId", 128);
	if (collaborationStorage(threadId) !== storageId) throw new Error("The thread belongs to a different storage host");
	const handoverKey = hash(text(input, "handoverId", 256));
	const predecessorId = collaborationIdentity(input.predecessorId, "predecessorId");
	const successorId = collaborationIdentity(input.successorId, "successorId");
	if (predecessorId === successorId) throw new Error("Thread custody requires a distinct successor");
	await harness.commit(async (tx) => {
		const receipt = await tx.doc(CollaborationHandoverBindings, handoverKey, null);
		if (receipt.binding !== null) {
			if (
				receipt.binding.threadId !== threadId ||
				receipt.binding.predecessorId !== predecessorId ||
				receipt.binding.successorId !== successorId
			)
				throw new Error("This handover already binds a different thread, predecessor or successor");
			return;
		}
		const stored = await tx.doc(CollaborationThreads, threadId, null);
		const thread = readThread(stored, threadId);
		requireOpenThread(thread, threadId, storageId);
		if (
			predecessorId !== thread.creator &&
			predecessorId !== thread.integrator &&
			!(await hasCustody(tx, threadId, predecessorId))
		)
			throw new Error("The predecessor does not hold custody of this thread");
		const custody = await tx.doc(CollaborationCustody, custodyKey(threadId, successorId), null);
		receipt.binding = { threadId, predecessorId, successorId };
		custody.handoverKey ??= handoverKey;
	}, context);
}
function recipients(input: Record<string, unknown>, actor: string): string[] {
	if (input.notify === undefined) return [];
	if (!Array.isArray(input.notify) || input.notify.length > 16)
		throw new Error("notify requires an array of at most 16 exact identities");
	return [...new Set(input.notify.map((value, index) => collaborationIdentity(value, `notify[${index}]`)))].filter(
		(value) => value !== actor,
	);
}

/** Called inside the commit that stores the notices, before it, with each recipient of one. */
export type NoticeRouteStaging = (recipients: readonly string[]) => void;

/** Thread events and notification intents share the source storage's atomic commit. */
async function appendEvents(
	tx: Tx,
	thread: CollaborationThread,
	events: [CollaborationEvent, ...CollaborationEvent[]],
	stage?: NoticeRouteStaging,
): Promise<void> {
	const [first] = events;
	const event = events.at(-1) ?? first;
	if (!Number.isSafeInteger(event.sequence + 1)) throw new Error("This thread reached its event sequence bound");
	thread.sequence = event.sequence;
	thread.updatedAt = event.at;
	byteBound(thread, 24 * 1024, "Thread frame and participants");
	for (const part of events) byteBound(part, MAX_EVENT_BYTES, "Thread event");
	for (const part of events) {
		const stored = await tx.doc(CollaborationEvents, `${thread.id}:${part.sequence}`, null);
		stored.event = part;
	}
	const displayEvent =
		first === event
			? event
			: { ...event, message: `Events ${first.sequence} through ${event.sequence}.\n\n${first.message}` };
	const audience = [...new Set([...thread.members.map((member) => member.identity), ...event.notify])].filter(
		(recipient) => recipient !== event.sender,
	);
	if (audience.length === 0) return;
	stage?.(audience);
	const notices = await tx.doc(ThreadDeliveryDoc, thread.id, null);
	notices.pending += audience.length;
	for (const recipient of audience) {
		const passive = !event.notify.includes(recipient);
		const requestId = `thread:${thread.id}:${event.sequence}:${recipient}`;
		const message = threadNoticeText(event, passive, first);
		const report: DeliveryReport = {
			sourceId: `report:${requestId}`,
			requestId,
			ownerId: recipient,
			senderIdentity: event.sender,
			message,
			replyTo: null,
			acknowledged: false,
			createdAt: event.at,
			direct: true,
			steer: !passive,
			passive,
			threadId: thread.id,
			threadTitle: thread.title,
			threadEvent: event.sequence,
			threadFrameRevision: event.revision,
			threadEventKind: event.kind,
			operatorMessage: threadNoticeDisplayText(displayEvent, passive),
		};
		await storeDeliveryRow(tx, "report", report, true);
	}
}

function byteBound(value: unknown, maximum: number, label: string): void {
	if (Buffer.byteLength(JSON.stringify(value)) > maximum) throw new Error(`${label} exceeds its ${maximum}-byte bound`);
}
async function createThread(
	tx: Tx,
	id: string,
	input: Record<string, unknown>,
	actor: string,
	now: number,
): Promise<CollaborationThread> {
	const index = await tx.doc(CollaborationIndex);
	if (index.keys.length >= MAX_THREADS)
		throw new Error("This storage reached its thread bound; create a thread in another participant storage");
	index.keys.push(id);
	return {
		...frame(input),
		id,
		creator: actor,
		createdAt: now,
		updatedAt: now,
		revision: 1,
		closed: false,
		sequence: 0,
		members: [{ identity: actor, contribution: participation(input) ?? "", joinedAt: now }],
	};
}
function participation(input: Record<string, unknown>): string | undefined {
	if (input.participation === undefined) return undefined;
	if (input.participation === "") return "";
	return text(input, "participation", 256);
}
function joinThread(thread: CollaborationThread, input: Record<string, unknown>, actor: string, now: number): string {
	const member = thread.members.find((item) => item.identity === actor);
	const contribution = participation(input) ?? member?.contribution ?? "";
	if (member) member.contribution = contribution;
	else {
		if (thread.members.length >= MAX_MEMBERS)
			throw new Error(
				`The thread reached its participant bound; call agent_collaborate with action: read and threadId: ${thread.id}, then action: create without sessionId, with title and any charter fields copied from the returned thread`,
			);
		thread.members.push({ identity: actor, contribution, joinedAt: now });
	}
	return contribution || "Joined the thread.";
}
function unchangedJoin(
	thread: CollaborationThread,
	input: Record<string, unknown>,
	actor: string,
	action: string,
): boolean {
	if (action !== "join") return false;
	const member = thread.members.find((item) => item.identity === actor);
	return member !== undefined && (participation(input) ?? member.contribution) === member.contribution;
}
function reviseThread(
	thread: CollaborationThread,
	input: Record<string, unknown>,
	actor: string,
	origin: string,
	custody: boolean,
): string {
	if (actor !== thread.creator && actor !== thread.integrator && origin !== "operator" && !custody)
		throw new Error(
			`Only the creator, integrator, verified successor or operator revises the governing frame; call agent_collaborate with action: post, threadId: ${thread.id}, and message containing your proposal`,
		);
	const revised = frame(input, thread);
	Object.assign(thread, revised);
	thread.revision += 1;
	return JSON.stringify(revised);
}
function postContent(input: Record<string, unknown>): { kind: string; message: string; source: string } {
	const kind = input.kind === undefined ? "contribution" : text(input, "kind", 32);
	if (kind !== "contribution" && kind !== "carried-authority")
		throw new Error("Post kind must be contribution or carried-authority");
	return {
		kind,
		message: text(input, "message", MAX_COLLABORATION_MESSAGE_UNITS),
		source: text(input, "source", 2000, kind !== "carried-authority"),
	};
}
function applyThreadAction(
	thread: CollaborationThread,
	input: Record<string, unknown>,
	action: string,
	actor: string,
	origin: string,
	now: number,
	custody: boolean,
): { kind: string; message: string; source: string } {
	const source = text(input, "source", 2000, true);
	switch (action) {
		case "create":
			return { kind: action, message: JSON.stringify(frame(input)), source };
		case "join":
			return { kind: action, message: joinThread(thread, input, actor, now), source };
		case "leave":
			thread.members = thread.members.filter((item) => item.identity !== actor);
			return {
				kind: action,
				message: text(input, "message", MAX_COLLABORATION_EVENT_MESSAGE_UNITS, true) || "Left the thread.",
				source,
			};
		case "post":
			return postContent(input);
		case "revise":
			return { kind: action, message: reviseThread(thread, input, actor, origin, custody), source };
		case "close":
			thread.closed = true;
			return { kind: action, message: text(input, "message", MAX_COLLABORATION_MESSAGE_UNITS), source };
		default:
			throw new Error("Unknown collaboration mutation");
	}
}
function requireOpenThread(
	thread: CollaborationThread | null,
	id: string,
	storageId: string,
): asserts thread is CollaborationThread {
	if (thread === null) throw new Error("Thread not found; repeat discovery or check threadId");
	if (thread.closed)
		throw new Error(
			`This thread is closed; call agent_collaborate with action: read and threadId: ${id}, then action: create with sessionId: ${storageId} and title and any charter fields copied from the returned thread`,
		);
}
function requireParticipation(
	thread: CollaborationThread,
	action: string,
	actor: string,
	origin: string,
	custody: boolean,
): void {
	if (["create", "join"].includes(action) || origin === "operator" || custody) return;
	if (thread.members.some((item) => item.identity === actor)) return;
	if (action === "revise" && actor !== thread.creator && actor !== thread.integrator)
		throw new Error(
			`Join the thread before proposing a frame change; call agent_collaborate with action: join and threadId: ${thread.id}, then action: post with the same threadId and message containing your proposal`,
		);
	throw new Error(
		`Join the thread before changing it; call agent_collaborate with action: join and threadId: ${thread.id}, then repeat action: ${action}`,
	);
}
function mutationCustody(tx: Tx, threadId: string, action: string, actor: string): boolean | Promise<boolean> {
	return (action === "revise" || action === "close") && hasCustody(tx, threadId, actor);
}
function replyReference(input: Record<string, unknown>, sequence: number): number | null {
	const replyTo = input.replyTo ?? null;
	if (replyTo === null) return null;
	if (typeof replyTo !== "number" || !Number.isSafeInteger(replyTo) || replyTo < 1 || replyTo > sequence)
		throw new Error("replyTo must name an earlier event in this thread");
	return replyTo;
}

/** Split at Unicode code point boundaries and preserve every input unit. */
function eventMessageParts(message: string, byteBudget: number): [string, ...string[]] {
	const points = [...message];
	const units = [0];
	const bytes = [0];
	for (const point of points) {
		units.push(units[units.length - 1] + point.length);
		bytes.push(bytes[bytes.length - 1] + Buffer.byteLength(JSON.stringify(point)) - 2);
	}

	// Work backward so each cut leaves a suffix that also fits into nonblank events.
	// The farthest viable end only moves left as the start moves left.
	const next = new Uint32Array(points.length);
	let end = points.length;
	let firstText = points.length;
	for (let start = points.length - 1; start >= 0; start--) {
		if (points[start].trim() !== "") firstText = start;
		while (
			end > start &&
			(units[end] - units[start] > MAX_COLLABORATION_EVENT_MESSAGE_UNITS ||
				bytes[end] - bytes[start] > byteBudget ||
				(end !== points.length && next[end] === 0))
		)
			end--;
		if (firstText < end) next[start] = end;
	}
	if (!next[0])
		throw new Error(
			"The message does not fit into nonblank thread events. Write it to a file under the working directory and post a summary with its path.",
		);
	const parts: [string, ...string[]] = [message.slice(0, units[next[0]])];
	for (let start = next[0]; start < points.length; start = next[start])
		parts.push(message.slice(units[start], units[next[start]]));
	return parts;
}

function segmentMessage(event: CollaborationEvent): [CollaborationEvent, ...CollaborationEvent[]] {
	// Reserve space for the largest part envelope, including source and final recipients.
	const continuationKind = event.kind === "close" ? "contribution" : event.kind;
	const bytes = Buffer.byteLength(
		JSON.stringify({
			...event,
			kind: continuationKind,
			message: "",
			sequence: Number.MAX_SAFE_INTEGER,
			replyTo: Number.MAX_SAFE_INTEGER,
		}),
	);
	const [first, ...rest] = eventMessageParts(event.message, MAX_EVENT_BYTES - bytes);
	const part = (message: string, index: number): CollaborationEvent => ({
		...event,
		message,
		kind: index === rest.length ? event.kind : continuationKind,
		sequence: event.sequence + index,
		replyTo: index === 0 ? event.replyTo : event.sequence + index - 1,
		notify: index === rest.length ? event.notify : [],
	});
	return [part(first, 0), ...rest.map((message, index) => part(message, index + 1))];
}

/** Mutations use the actual caller identity supplied by the tool or operator adapter. */
export async function mutateCollaboration(
	harness: Harness,
	storageId: string,
	input: Record<string, unknown>,
	context: Context,
	stage?: NoticeRouteStaging,
	method: CollaborationMutationMethod = "collaboration-mutate",
): Promise<{ threadId: string; sequence: number; deduped: boolean }> {
	if (method !== collaborationMutationMethod(input)) {
		if (method === "collaboration-mutate") text(input, "message", MAX_COLLABORATION_EVENT_MESSAGE_UNITS);
		throw new CollaborationReadError(
			"invalid_request",
			`The segmented operation accepts only post or close with message above ${MAX_COLLABORATION_EVENT_MESSAGE_UNITS} UTF-16 units`,
		);
	}
	validateCollaborationTextLimits(input);
	const actor = collaborationIdentity(input.senderIdentity, "senderIdentity");
	recipients(input, actor);
	validateCollaborationAction(input, "host");
	const origin = input.origin;
	if (origin !== "operator" && origin !== "model") throw new Error("Collaboration requires an explicit caller origin");
	const requestId = text(input, "requestId", 512);
	const action = text(input, "action", 32);
	const requestKey = hash(JSON.stringify([actor, requestId]));
	const digest = hash(
		JSON.stringify(
			Object.fromEntries(
				Object.entries(input)
					.filter(([key]) => key !== "requestId")
					.sort(([a], [b]) => a.localeCompare(b)),
			),
		),
	);
	const id = action === "create" ? `${storageId}/${requestKey.slice(0, 32)}` : text(input, "threadId", 128);
	if (collaborationStorage(id) !== storageId) throw new Error("The thread belongs to a different storage host");
	return harness.commit(async (tx) => {
		const receipt = await tx.doc(CollaborationMutations, requestKey, null);
		if (receipt.digest !== "") {
			if (receipt.digest !== digest) throw new Error("Collaboration request ID already belongs to different content");
			return { threadId: receipt.threadId, sequence: receipt.sequence, deduped: true };
		}
		const stored = await tx.doc(CollaborationThreads, id, null);
		const now = Date.now();
		if (action === "create") {
			if (stored.thread !== null) throw new Error("Thread identity already exists");
			stored.thread = await createThread(tx, id, input, actor, now);
		}
		const thread = stored.thread;
		requireOpenThread(thread, id, storageId);
		const custody = await mutationCustody(tx, id, action, actor);
		requireParticipation(thread, action, actor, origin, custody);
		if (unchangedJoin(thread, input, actor, action)) {
			receipt.digest = digest;
			receipt.threadId = id;
			receipt.sequence = thread.sequence;
			return { threadId: id, sequence: thread.sequence, deduped: false };
		}
		const content = applyThreadAction(thread, input, action, actor, origin, now, custody);
		const replyTo = replyReference(input, thread.sequence);
		const event: CollaborationEvent = {
			...content,
			threadId: id,
			sequence: thread.sequence + 1,
			at: now,
			sender: actor,
			origin,
			replyTo,
			revision: thread.revision,
			notify: recipients(input, actor),
		};
		const events: [CollaborationEvent, ...CollaborationEvent[]] =
			method === "collaboration-message-parts" ? segmentMessage(event) : [event];
		await appendEvents(tx, thread, events, stage);
		receipt.digest = digest;
		receipt.threadId = id;
		receipt.sequence = thread.sequence;
		return { threadId: id, sequence: thread.sequence, deduped: false };
	}, context);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validText(value: unknown, maximum: number, empty = false): value is string {
	return typeof value === "string" && value.length <= maximum && ((empty && value === "") || value.trim() !== "");
}
function validThreadId(value: unknown): value is string {
	return typeof value === "string" && THREAD_ID.exec(value)?.[0] === value;
}
function validIdentity(value: unknown): value is string {
	if (typeof value !== "string" || ID.exec(value)?.[0] !== value) return false;
	const suffix = value.split(":")[1];
	return suffix === undefined || (Number.isSafeInteger(Number(suffix)) && Number(suffix) > ROOT_CONVERSATION_ID);
}
function validInteger(value: unknown, minimum: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}
function readText(input: Record<string, unknown>, key: string, maximum: number, optional = false): string {
	const value = input[key];
	if (value === undefined && optional) return "";
	if (typeof value !== "string" || value.trim() === "")
		throw new CollaborationReadError("invalid_request", `${key} is required and must be nonblank text`);
	if (value.length > maximum)
		throw new CollaborationReadError("invalid_request", `${key} exceeds the maximum length of ${maximum} characters`);
	return value;
}
function readLimit(input: Record<string, unknown>): number {
	const limit = input.limit === undefined ? 10 : input.limit;
	if (!validInteger(limit, 1) || limit > 20) throw new CollaborationReadError("invalid_request", "limit must be 1..20");
	return limit;
}
function readBytes(value: unknown, maximum: number, label: string): number {
	const bytes = Buffer.byteLength(JSON.stringify(value));
	if (bytes > maximum)
		throw new CollaborationReadError("source_unreadable", `${label} exceeds its ${maximum}-byte bound`);
	return bytes;
}
function readSelectedStorage(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	let identity: string;
	try {
		identity = collaborationIdentity(value, "sessionId");
	} catch (error) {
		if (error instanceof Error) throw new CollaborationReadError("invalid_request", error.message);
		throw error;
	}
	if (!validIdentity(identity))
		throw new CollaborationReadError("invalid_request", "sessionId requires an exact discovered identity");
	return identity.split(":")[0];
}
async function readIndex(session: Session, context: Context, storageId?: string): Promise<string[]> {
	const snapshot: unknown = await session.snapshot(CollaborationIndex, context);
	if (snapshot === undefined) return [];
	if (!isRecord(snapshot) || !Array.isArray(snapshot.keys) || snapshot.keys.length > MAX_THREADS)
		throw new CollaborationReadError("source_unreadable", "Thread index is malformed");
	const keys: string[] = [];
	const seen = new Set<string>();
	for (const key of snapshot.keys) {
		if (!validThreadId(key) || seen.has(key))
			throw new CollaborationReadError("source_unreadable", "Thread index is malformed");
		if (storageId !== undefined && !key.startsWith(`${storageId}/`))
			throw new CollaborationReadError("source_unreadable", "Thread index refers to a different storage host");
		seen.add(key);
		keys.push(key);
	}
	return keys;
}
function validGoverningFrame(thread: Record<string, unknown>): boolean {
	return (
		validText(thread.title, 160) &&
		Object.entries(COLLABORATION_CHARTER_FIELDS).every(
			([key, max]) => thread[key] === undefined || validText(thread[key], max),
		) &&
		(thread.integrator === undefined || validIdentity(thread.integrator))
	);
}
function validThreadState(thread: Record<string, unknown>): boolean {
	return (
		validIdentity(thread.creator) &&
		validInteger(thread.createdAt, 0) &&
		validInteger(thread.updatedAt, 0) &&
		validInteger(thread.sequence, 1) &&
		Number.isSafeInteger(thread.sequence + 1) &&
		validInteger(thread.revision, 1) &&
		thread.revision <= thread.sequence &&
		typeof thread.closed === "boolean"
	);
}
function validThreadMembers(members: unknown): boolean {
	if (!Array.isArray(members) || members.length > MAX_MEMBERS) return false;
	const identities = new Set<string>();
	for (const member of members) {
		if (
			!isRecord(member) ||
			!validIdentity(member.identity) ||
			!validText(member.contribution, 256, true) ||
			!validInteger(member.joinedAt, 0) ||
			identities.has(member.identity)
		)
			return false;
		identities.add(member.identity);
	}
	return true;
}
function readThread(snapshot: unknown, id: string, indexed = false): CollaborationThread {
	if (snapshot === undefined || (isRecord(snapshot) && snapshot.thread === null))
		throw new CollaborationReadError(
			indexed ? "source_unreadable" : "not_found",
			indexed ? "Thread index refers to an unavailable thread" : "Thread not found",
		);
	const thread = isRecord(snapshot) ? snapshot.thread : undefined;
	if (
		!isRecord(thread) ||
		thread.id !== id ||
		!validGoverningFrame(thread) ||
		!validThreadState(thread) ||
		!validThreadMembers(thread.members)
	)
		throw new CollaborationReadError("source_unreadable", "Thread frame and participants are malformed");
	readBytes(thread, 24 * 1024, "Thread frame and participants");
	return thread as CollaborationThread;
}
function validEventReferences(event: Record<string, unknown>, thread: CollaborationThread, sequence: number): boolean {
	return (
		event.threadId === thread.id &&
		event.sequence === sequence &&
		(event.replyTo === null || (validInteger(event.replyTo, 1) && event.replyTo < sequence)) &&
		validInteger(event.revision, 1) &&
		event.revision <= thread.revision &&
		event.revision <= sequence
	);
}
function validEventAudience(event: Record<string, unknown>): boolean {
	if (!Array.isArray(event.notify) || event.notify.length > 16) return false;
	return (
		!event.notify.some((identity) => !validIdentity(identity) || identity === event.sender) &&
		new Set(event.notify).size === event.notify.length
	);
}
function validEventProvenance(event: Record<string, unknown>): boolean {
	return (
		validInteger(event.at, 0) &&
		validIdentity(event.sender) &&
		(event.origin === "operator" || event.origin === "model")
	);
}
function validEventContent(event: Record<string, unknown>): boolean {
	if (
		typeof event.kind !== "string" ||
		!["create", "join", "leave", "contribution", "carried-authority", "revise", "close"].includes(event.kind)
	)
		return false;
	const messageMaximum =
		event.kind === "create" || event.kind === "revise" ? MAX_EVENT_BYTES : MAX_COLLABORATION_EVENT_MESSAGE_UNITS;
	return validText(event.message, messageMaximum) && validText(event.source, 2000, event.kind !== "carried-authority");
}
function readEvent(snapshot: unknown, thread: CollaborationThread, sequence: number): CollaborationEvent {
	const event = isRecord(snapshot) ? snapshot.event : undefined;
	if (event === undefined || event === null)
		throw new CollaborationReadError(
			"source_unreadable",
			`Thread event ${sequence} is unavailable; no complete history is claimed`,
		);
	if (
		!isRecord(event) ||
		!validEventReferences(event, thread, sequence) ||
		!validEventProvenance(event) ||
		!validEventContent(event) ||
		!validEventAudience(event)
	)
		throw new CollaborationReadError("source_unreadable", `Thread event ${sequence} is malformed`);
	readBytes(event, MAX_EVENT_BYTES, "Thread event");
	return event as CollaborationEvent;
}

function eventView(event: CollaborationEvent, returnedFrameRevision: number | undefined): CollaborationEventView {
	return {
		...event,
		atUtc: utcTime(event.at),
		...(event.kind === "create" && event.revision === returnedFrameRevision
			? { message: "", frameOmitted: "current-frame-returned-separately" as const }
			: {}),
	};
}
function pageBytes<T extends { coverage: { bytes: number } }>(page: T): number {
	for (;;) {
		const bytes = Buffer.byteLength(JSON.stringify(page));
		if (bytes === page.coverage.bytes) return bytes;
		page.coverage.bytes = bytes;
	}
}
async function readPending(session: Session, id: string, context: Context): Promise<number> {
	const delivery: unknown = await session.snapshot(ThreadDeliveryDoc, id, context);
	const pending = delivery === undefined ? 0 : isRecord(delivery) ? delivery.pending : undefined;
	if (!validInteger(pending, 0))
		throw new CollaborationReadError("source_unreadable", "Thread delivery pending count is malformed");
	return pending;
}
export function readCollaboration(
	session: Session,
	input: Record<string, unknown> & { after: number },
	context: Context,
): Promise<CollaborationForwardPage>;
export function readCollaboration(
	session: Session,
	input: Record<string, unknown> & { after?: undefined },
	context: Context,
): Promise<CollaborationPage>;
export function readCollaboration(
	session: Session,
	input: Record<string, unknown>,
	context: Context,
): Promise<CollaborationPage | CollaborationForwardPage>;
export async function readCollaboration(
	session: Session,
	input: Record<string, unknown>,
	context: Context,
): Promise<CollaborationPage | CollaborationForwardPage> {
	validateCollaborationTextLimits(input);
	const id = readText(input, "threadId", 128);
	if (!validThreadId(id))
		throw new CollaborationReadError("invalid_request", "threadId must be an identity returned by agent_collaborate");
	const limit = readLimit(input);
	if (input.action !== undefined && input.action !== "read")
		throw new CollaborationReadError("invalid_request", "Thread read requires action read");
	validateCollaborationAction({ ...input, action: "read" }, "host");
	const thread = readThread(await session.snapshot(CollaborationThreads, id, context), id);
	const pending = await readPending(session, id, context);
	if (typeof input.after === "number") return readForward(session, input, thread, pending, limit, context);
	return readBackward(session, input, thread, pending, limit, context);
}
async function readBackward(
	session: Session,
	input: Record<string, unknown>,
	thread: CollaborationThread,
	pending: number,
	limit: number,
	context: Context,
): Promise<CollaborationPage> {
	const id = thread.id;
	const before = input.before === undefined ? thread.sequence + 1 : (input.before as number);
	if (before > thread.sequence + 1)
		throw new CollaborationReadError(
			"invalid_request",
			`before must be a retained event cursor: the newest event is ${thread.sequence}, so before is at most ${thread.sequence + 1}. Omit before to read the newest events`,
		);
	const page: CollaborationPage = {
		thread,
		events: [],
		nextBefore: before > 1 ? before : null,
		pending,
		coverage: { complete: before === 1, bytes: 0 },
	};
	readBytes(page, MAX_PAGE_BYTES, "Thread read metadata");
	for (let sequence = before - 1; sequence > 0 && page.events.length < limit; sequence--) {
		const event = eventView(
			readEvent(await session.snapshot(CollaborationEvents, `${id}:${sequence}`, context), thread, sequence),
			thread.revision,
		);
		const candidate: CollaborationPage = {
			...page,
			events: [event, ...page.events],
			nextBefore: sequence > 1 ? sequence : null,
			coverage: { complete: sequence === 1, bytes: 0 },
		};
		if (pageBytes(candidate) > MAX_PAGE_BYTES) {
			if (!page.events.length)
				throw new CollaborationReadError(
					"source_unreadable",
					"Thread event and read metadata exceed the page byte bound; no progress is claimed",
				);
			break;
		}
		Object.assign(page, candidate);
	}
	pageBytes(page);
	return page;
}
async function readForward(
	session: Session,
	input: Record<string, unknown>,
	thread: CollaborationThread,
	pending: number,
	limit: number,
	context: Context,
): Promise<CollaborationForwardPage> {
	const after = input.after as number;
	if (
		after > thread.sequence ||
		(typeof input.knownFrameRevision === "number" && input.knownFrameRevision > thread.revision)
	)
		throw new CollaborationReadError(
			"invalid_request",
			"after and knownFrameRevision must not exceed the retained sequence and revision",
		);
	const page: CollaborationForwardPage = {
		direction: "forward",
		threadId: thread.id,
		frameRevision: thread.revision,
		sequence: thread.sequence,
		closed: thread.closed,
		...(input.knownFrameRevision !== thread.revision ? { thread } : {}),
		events: [],
		next: null,
		pending,
		coverage: { complete: after === thread.sequence, bytes: 0, after, through: after },
	};
	readBytes(page, MAX_PAGE_BYTES, "Thread read metadata");
	for (let sequence = after + 1; sequence <= thread.sequence && page.events.length < limit; sequence++) {
		const event = eventView(
			readEvent(await session.snapshot(CollaborationEvents, `${thread.id}:${sequence}`, context), thread, sequence),
			page.thread?.revision,
		);
		const candidate: CollaborationForwardPage = {
			...page,
			events: [...page.events, event],
			next:
				sequence < thread.sequence
					? {
							tool: "agent_collaborate",
							action: "read",
							threadId: thread.id,
							after: sequence,
							knownFrameRevision: thread.revision,
							limit,
						}
					: null,
			coverage: { complete: sequence === thread.sequence, bytes: 0, after, through: sequence },
		};
		if (pageBytes(candidate) > MAX_PAGE_BYTES) {
			if (!page.events.length)
				throw new CollaborationReadError(
					"source_unreadable",
					"Thread event and read metadata exceed the page byte bound; no progress is claimed",
				);
			break;
		}
		Object.assign(page, candidate);
	}
	pageBytes(page);
	return page;
}

function readListCursor(input: Record<string, unknown>): number {
	const start =
		input.cursor === undefined
			? 0
			: typeof input.cursor === "string" && input.cursor.length <= 2048
				? Number(input.cursor)
				: NaN;
	if (!Number.isSafeInteger(start) || start < 0 || (input.cursor !== undefined && String(start) !== input.cursor))
		throw new CollaborationReadError("invalid_request", "Invalid local thread cursor");
	return start;
}
export async function listCollaboration(
	session: Session,
	input: Record<string, unknown>,
	context: Context,
): Promise<CollaborationList> {
	validateCollaborationTextLimits(input);
	if (input.action !== undefined && input.action !== "list")
		throw new CollaborationReadError("invalid_request", "Thread list requires action list");
	validateCollaborationAction({ ...input, action: "list" });
	const storageId = readSelectedStorage(input.sessionId);
	const limit = readLimit(input);
	const query = readText(input, "query", 256, true).toLocaleLowerCase();
	const start = readListCursor(input);
	const keys = await readIndex(session, context, storageId);
	if (start > keys.length) throw new CollaborationReadError("invalid_request", "Invalid local thread cursor");
	const items: CollaborationSummary[] = [];
	let offset = start;
	for (; offset < keys.length && offset - start < 64 && items.length < limit; offset++) {
		const thread = readThread(await session.snapshot(CollaborationThreads, keys[offset], context), keys[offset], true);
		if (
			!query ||
			[thread.title, thread.purpose ?? "", thread.id].some((value) => value.toLocaleLowerCase().includes(query))
		)
			items.push(collaborationSummary(thread));
	}
	return {
		items,
		nextCursor: offset < keys.length ? String(offset) : null,
		coverage: { complete: offset === keys.length, visited: offset - start, omitted: 0 },
	};
}

/** Catalog hints are bounded discovery data; the native thread remains authoritative. */
export async function projectCollaboration(session: Session, context: Context): Promise<CollaborationProjection> {
	const keys = await readIndex(session, context);
	const items: CollaborationSummary[] = [];
	for (const key of keys) {
		const snapshot = await session.snapshot(CollaborationThreads, key, context);
		if (snapshot?.thread) items.push(collaborationSummary(readThread(snapshot, key, true)));
	}
	items.sort(
		(a, b) =>
			Number(a.closed) - Number(b.closed) || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
	items.splice(8);
	while (Buffer.byteLength(JSON.stringify(items)) > 4000) items.pop();
	return { items, omitted: keys.length - items.length, updatedAt: new Date().toISOString() };
}
