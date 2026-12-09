/**
 * What the Agent app's drawer reads for one agent: its details, its declared work with the final
 * reports, the result pages behind them and its live task graph. Every read is passive: one
 * status observation, then result pages that follow the exact continuations the host returns. Nothing here admits input, acknowledges delivery or starts a host.
 */
import type { Static } from "@earendil-works/pi-schema";
import type { TasksFrame } from "./live-frames.ts";
import { ResultOutputSchema } from "./observation-schema.ts";
import {
	dependencyInspectCall,
	type FinalReportDelivery,
	type OpenWorkDependencyView,
	type OpenWorkView,
	OpenWorkViewSchema,
} from "./open-work-schema.ts";
import { matchesSchema } from "./schema-check.ts";

/** Selectors of one exact result read. */
export interface AppResultCall {
	readonly sessionId: string;
	readonly view: "result";
	readonly submissionId: number;
	readonly requestId?: string;
	readonly finalReport?: true;
	readonly offset?: number;
}

type Tone = "ok" | "accent" | "warn" | "err" | "muted";

export interface AppWorkDependency {
	readonly sessionId: string;
	readonly submissionId: number;
	readonly requestId?: string;
	readonly label: string;
	readonly meaning: string;
	readonly tone: Tone;
	readonly read: AppResultCall;
}

/** One request whose work the agent declared, in the words the drawer shows. */
export interface AppWorkItem {
	readonly requestId: string;
	readonly open: boolean;
	readonly state: string;
	readonly tone: Tone;
	/** What remains, or the closing message. */
	readonly note: string;
	readonly meaning: string;
	readonly requester: string;
	readonly origin: string;
	readonly replyTo: string;
	readonly submissionId: number;
	readonly declaredAt: number;
	readonly updatedAt: number;
	readonly arrived?: string;
	readonly dependencies: readonly AppWorkDependency[];
	readonly report?: {
		readonly requestId: string;
		readonly status: string;
		readonly at: number;
		readonly delivery: string;
		readonly read: AppResultCall;
	};
}

export interface AppDetails {
	readonly sessionId: string;
	/** Label and value pairs in display order. */
	readonly facts: ReadonlyArray<readonly [string, string]>;
	readonly work: readonly AppWorkItem[];
	/** Declared work items whose shape the drawer cannot read; counted, not shown. */
	readonly unreadable: number;
}

/** One read of a result or final report: the heading facts, the joined text, and where it continues. */
export interface AppReading {
	readonly title: string;
	readonly heading: readonly string[];
	readonly text: string;
	readonly progress: string;
	readonly more?: AppResultCall;
	/** The final report behind an answer that is a state note. */
	readonly report?: AppResultCall;
}

/** One task of the live graph, root first, with the conversations it owns. */
export interface AppTask {
	readonly id: number;
	readonly depth: number;
	readonly kind: string;
	readonly state: string;
	readonly background: boolean;
	readonly abortRequested: boolean;
	readonly conversations: ReadonlyArray<{ readonly identity?: string; readonly label: string }>;
}

export interface AppTasks {
	readonly sessionId: string;
	readonly tasks: readonly AppTask[];
	/** Live, last observed, partial or unavailable, in plain words. */
	readonly coverage: string;
	readonly empty?: string;
}

type ResultPage = Static<typeof ResultOutputSchema>;
type Close = NonNullable<OpenWorkView["close"]>;

/** Pages one read follows; a longer text stops with its exact continuation. */
const READ_PAGES = 64;

const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

function dependencyWords(dependency: OpenWorkDependencyView): { label: string; meaning: string; tone: Tone } {
	if (dependency.state === "arrived")
		return {
			label: "result arrived",
			meaning: "Its result arrived. An arrived result is not task acceptance.",
			tone: "ok",
		};
	if (dependency.state === "state-note")
		return {
			label: "state note",
			meaning:
				"Its producer answered with a state note, not a final result. The note does not establish the producer's current work state.",
			tone: "accent",
		};
	if (dependency.unavailable !== undefined)
		return {
			label: "not established",
			meaning: `No committed fact establishes its state: ${dependency.unavailable}.`,
			tone: "warn",
		};
	return { label: "pending", meaning: "Its input has not settled, so no answer has arrived.", tone: "muted" };
}

function deliveryWords(delivery: FinalReportDelivery | undefined, ownerId: string): string {
	switch (delivery) {
		case "retained":
			return "Kept here for reading: the reply recipient is this conversation, so the report never enters it as an input.";
		case "delivered":
			return `Delivered: ${ownerId} acknowledged the report. Delivery is not task acceptance.`;
		case "active":
			return `Delivery to ${ownerId} is in progress.`;
		case "parked":
			return `Delivery parked: ${ownerId} cannot be reached now. The report stays retained.`;
		case "terminal":
			return `Delivery to ${ownerId} ended without admission. The report stays readable here.`;
		case "absent":
			return `No retained report row for ${ownerId} was found.`;
		default:
			return "The status names no delivery state.";
	}
}

const CLOSE: Record<Close["status"], { meaning: string; tone: Tone }> = {
	done: { meaning: "The agent completed it.", tone: "ok" },
	failed: { meaning: "The agent completed it as failed.", tone: "err" },
	stopped: { meaning: "A host stop closed it.", tone: "warn" },
	reset: { meaning: "A context reset closed it.", tone: "warn" },
};

function selectors(call: { readonly tool?: string } & AppResultCall): AppResultCall {
	const { tool: _tool, ...rest } = call;
	return rest;
}

function workItem(item: OpenWorkView): AppWorkItem {
	const close = item.close;
	const arrived = item.dependencies.filter((dependency) => dependency.state === "arrived").length;
	return {
		requestId: item.requestId,
		open: close === undefined,
		state: close === undefined ? "open" : close.status,
		tone: close === undefined ? "accent" : CLOSE[close.status].tone,
		note: item.note,
		meaning:
			close === undefined
				? `It owes a final report to ${item.replyTo}. The answer of its input is a state note, not the result.`
				: `${CLOSE[close.status].meaning} Its final report is the result of the request.`,
		requester: item.requester,
		origin: item.origin === "operator" ? "operator request" : "model request",
		replyTo: item.replyTo,
		submissionId: item.submissionId,
		declaredAt: item.declaredAt,
		updatedAt: item.updatedAt,
		...(close === undefined && item.dependencies.length
			? { arrived: `${arrived} of ${item.dependencies.length} arrived` }
			: {}),
		dependencies: item.dependencies.map((dependency) => ({
			sessionId: dependency.sessionId,
			submissionId: dependency.submissionId,
			...(dependency.requestId === undefined ? {} : { requestId: dependency.requestId }),
			...dependencyWords(dependency),
			read: selectors(dependencyInspectCall(dependency)),
		})),
		...(close === undefined
			? {}
			: {
					report: {
						requestId: close.reportRequestId,
						status: close.status,
						at: close.at,
						delivery: deliveryWords(close.delivery, item.replyTo),
						read: selectors(close.read as AppResultCall),
					},
				}),
	};
}

/** Open work first, oldest declaration first; then closed work, newest close first. */
export function appWork(status: unknown): { work: AppWorkItem[]; unreadable: number } {
	const conversation = record(status) && record(status.conversation) ? status.conversation : status;
	const list = record(conversation) ? conversation.openWork : undefined;
	if (list === undefined) return { work: [], unreadable: 0 };
	if (!Array.isArray(list)) return { work: [], unreadable: 1 };
	const items = list.filter((item): item is OpenWorkView => matchesSchema(OpenWorkViewSchema, item));
	const open = items.filter((item) => item.state === "open").sort((a, b) => a.declaredAt - b.declaredAt);
	const closed = items
		.filter((item) => item.state === "closed")
		.sort((a, b) => (b.close?.at ?? b.updatedAt) - (a.close?.at ?? a.updatedAt));
	return { work: [...open, ...closed].map(workItem), unreadable: list.length - items.length };
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** The facts the Details tab lists, from one status. Absent facts are left out, never guessed. */
const count = (value: unknown) => (Array.isArray(value) ? String(value.length) : undefined);

function identityFacts(
	top: Record<string, unknown>,
	conversation: Record<string, unknown>,
): Array<[string, string | undefined]> {
	const handle = text(conversation.handle);
	const owner = text(conversation.owner);
	return [
		["Identity", text(conversation.identity)],
		["Name", text(conversation.name)],
		["Handle", handle && `@${handle}`],
		["State", conversation.busy === true ? "working" : top.pid === undefined ? "not running" : "idle"],
		["Creating owner", owner && `${owner} (provenance, not a reply route)`],
		["Storage", text(top.storageId)],
		["Host process", typeof top.pid === "number" ? String(top.pid) : undefined],
	];
}

function hostFacts(
	conversation: Record<string, unknown>,
	agent: Record<string, unknown>,
): Array<[string, string | undefined]> {
	const model = record(agent.model) ? agent.model : undefined;
	const unplaced = typeof conversation.unplaced === "number" && conversation.unplaced > 0 ? conversation.unplaced : 0;
	return [
		["Model", model && `${model.provider}/${model.modelId}`],
		["Reasoning", text(agent.thinkingLevel)],
		["Directory", text(conversation.cwd) ?? text(agent.cwd)],
		["Queued input", count(conversation.submissions)],
		["Unplaced input", unplaced ? String(unplaced) : undefined],
		["Scheduled messages", count(conversation.timers)],
		["Extensions", count(agent.extensions)],
		["Tools", count(agent.tools)],
	];
}

/** The facts the Details tab lists, from one status. Absent facts are left out, never guessed. */
export function appDetailFacts(status: unknown): Array<[string, string]> {
	const top = record(status) ? status : {};
	const conversation = record(top.conversation) ? top.conversation : top;
	const agent = record(conversation.agent) ? conversation.agent : {};
	const facts = [
		...identityFacts(top, conversation),
		...hostFacts(conversation, agent),
		...usageFacts(conversation.usage),
	];
	return facts.filter((fact): fact is [string, string] => typeof fact[1] === "string" && fact[1] !== "");
}

function usageFacts(usage: unknown): Array<[string, string]> {
	if (!record(usage) || !record(usage.models)) return [];
	return Object.entries(usage.models).flatMap(([model, value]): Array<[string, string]> => {
		if (!record(value)) return [];
		const tokens = typeof value.totalTokens === "number" ? `${value.totalTokens.toLocaleString("en-AU")} tokens` : "";
		const cost = record(value.cost) && typeof value.cost.total === "number" ? `$${value.cost.total.toFixed(2)}` : "";
		const words = [tokens, cost].filter(Boolean).join(" · ");
		return words ? [[`Usage · ${model}`, words]] : [];
	});
}

const INPUT_WORDS: Record<ResultPage["status"], string> = {
	queued: "queued: it waits for its turn",
	placed: "placed: the producer works on it and has not answered",
	done: "answered",
	unanswered: "ended without an answer",
	unavailable: "no retained result",
};

function answerHeading(page: ResultPage): string[] {
	const lines = [`Input: ${INPUT_WORDS[page.status]}`];
	if (page.requestId !== undefined) lines.push(`Request: ${page.requestId}`);
	if (page.status !== "unavailable" && page.work !== undefined) {
		const report = page.work.finalReport;
		lines.push(
			page.work.state === "open"
				? "Its request declared work that is still open: this answer is a state note, and the final report comes later."
				: `Its request declared work that closed${report?.status === undefined ? "" : ` (${report.status})`}: this answer is a state note, and the final report is the result.`,
		);
	}
	if (page.reason !== undefined) lines.push(page.reason);
	return lines;
}

function reportHeading(page: ResultPage): string[] {
	if (page.status !== "unavailable" && page.finalReport !== undefined) {
		const report = page.finalReport;
		return [
			`Report request: ${report.requestId}`,
			...(report.status === undefined ? [] : [`Status: ${report.status}`]),
			`Reply recipient: ${report.ownerId}`,
		];
	}
	return [page.reason ?? "The host returned no report page."];
}

interface Chunk {
	readonly text: string;
	readonly offset: number;
	readonly nextOffset: number | null;
	readonly next?: AppResultCall;
}

function chunkOf(page: ResultPage, report: boolean): Chunk | undefined {
	if (page.status === "unavailable") return undefined;
	if (report) {
		const final = page.finalReport;
		if (final === undefined) return undefined;
		return {
			text: final.text,
			offset: final.offset,
			nextOffset: final.nextOffset,
			...(page.finalReportContinuation === undefined
				? {}
				: { next: selectors(page.finalReportContinuation as AppResultCall) }),
		};
	}
	if (page.answer === undefined) return undefined;
	return {
		text: page.answer,
		offset: page.offset ?? 0,
		nextOffset: page.nextOffset ?? null,
		...(page.answerContinuation === undefined ? {} : { next: selectors(page.answerContinuation as AppResultCall) }),
	};
}

/** Validate a call the page hands back: only result selectors, nothing else reaches the manager. */
export function resultCall(value: unknown): AppResultCall {
	if (!record(value) || value.view !== "result" || typeof value.sessionId !== "string" || !value.sessionId)
		throw new Error("The result read is missing.");
	if (!Number.isSafeInteger(value.submissionId) || (value.submissionId as number) < 1)
		throw new Error("The result read names no submission.");
	if (value.requestId !== undefined && typeof value.requestId !== "string") throw new Error("The request is not text.");
	if (value.offset !== undefined && (!Number.isSafeInteger(value.offset) || (value.offset as number) < 0))
		throw new Error("The offset is not a position.");
	return {
		sessionId: value.sessionId,
		view: "result",
		submissionId: value.submissionId as number,
		...(value.requestId === undefined ? {} : { requestId: value.requestId as string }),
		...(value.finalReport === true ? { finalReport: true as const } : {}),
		...(value.offset === undefined ? {} : { offset: value.offset as number }),
	};
}

/**
 * Read one answer or final report from `call`, following each continuation that the previous page
 * returned. Each page must start where the text ended; after the page bound the reading names the
 * exact call that continues it.
 */
interface Followed {
	readonly first?: ResultPage;
	readonly text: string;
	readonly more?: AppResultCall;
}

/** Follow continuations from `call` until the text ends or the page bound leaves the next call. */
async function follow(inspect: (call: AppResultCall) => Promise<unknown>, call: AppResultCall): Promise<Followed> {
	const report = call.finalReport === true;
	let first: ResultPage | undefined;
	let joined = "";
	let expected = call.offset ?? 0;
	let next: AppResultCall | undefined = call;
	for (let pages = 1; next !== undefined; pages++) {
		if (pages > READ_PAGES) return { first, text: joined, more: next };
		const page = await inspect(next);
		if (!matchesSchema(ResultOutputSchema, page)) throw new Error("The host answered with an unreadable result page.");
		first ??= page;
		const chunk = chunkOf(page, report);
		if (chunk === undefined) break;
		if (chunk.offset !== expected) throw new Error(`A page started at offset ${chunk.offset}, not at ${expected}.`);
		joined += chunk.text;
		expected = chunk.nextOffset ?? expected + chunk.text.length;
		next = chunk.next;
	}
	return { first, text: joined };
}

/**
 * Read one answer or final report from `call`, following each continuation that the previous page
 * returned. Each page must start where the text ended; after the page bound the reading names the
 * exact call that continues it.
 */
export async function readResult(
	inspect: (call: AppResultCall) => Promise<unknown>,
	call: AppResultCall,
): Promise<AppReading> {
	const report = call.finalReport === true;
	const { first, text: joined, more } = await follow(inspect, call);
	const final = !report && first && first.status !== "unavailable" ? first.work?.finalReport?.read : undefined;
	let heading: string[] = [];
	if (first) heading = report ? reportHeading(first) : answerHeading(first);
	let progress = joined ? "" : "No text.";
	if (more) progress = `Shown ${joined.length} characters; the text continues.`;
	return {
		title: report ? "Final report" : "Result",
		heading,
		text: joined,
		progress,
		...(more ? { more } : {}),
		...(final ? { report: selectors(final as AppResultCall) } : {}),
	};
}

function stateText(row: TasksFrame["tasks"][number]): string {
	if (row.blocked !== undefined) return `blocked: ${row.blocked}`;
	if (row.status === "waiting" && row.waitsOn.length > 0)
		return `waiting on ${row.waitsOn.map((id) => `#${id}`).join(", ")}`;
	if (row.status === "sleeping" && row.until !== undefined)
		return `sleeping until ${new Date(row.until).toLocaleString("en-AU")}`;
	if (row.status === "completing" && row.outcome !== undefined) return `completing: ${row.outcome}`;
	return row.phase !== "" && row.phase !== row.status ? `${row.status}: ${row.phase}` : row.status;
}

type GraphRow = TasksFrame["tasks"][number];

function taskOf(row: GraphRow, depth: number, labels: TasksFrame["labels"]): AppTask {
	return {
		id: row.id,
		depth,
		kind: row.kind,
		state: stateText(row),
		background: row.background,
		abortRequested: row.abortRequested,
		conversations: row.conversations.map((id) => {
			const label = labels.find((candidate) => candidate.conversationId === id);
			const name = label?.name?.trim() || label?.firstMessage?.trim();
			return { ...(label ? { identity: label.identity } : {}), label: name ? `${name} · #${id}` : `#${id}` };
		}),
	};
}

/** Root first, each task before the tasks it owns; a task whose owner is not in the graph is a root. */
function ordered(frame: TasksFrame): AppTask[] {
	const byId = new Map(frame.tasks.map((row) => [row.id, row]));
	const children = new Map<number | undefined, GraphRow[]>();
	for (const row of frame.tasks) {
		const parent = row.owner !== undefined && byId.has(row.owner) ? row.owner : undefined;
		children.set(parent, [...(children.get(parent) ?? []), row]);
	}
	const tasks: AppTask[] = [];
	const walk = (parent: number | undefined, depth: number, seen: Set<number>) => {
		for (const row of children.get(parent) ?? []) {
			if (seen.has(row.id)) continue;
			seen.add(row.id);
			tasks.push(taskOf(row, depth, frame.labels));
			walk(row.id, depth + 1, seen);
			seen.delete(row.id);
		}
	};
	walk(undefined, 0, new Set());
	return tasks;
}

function emptyText(live: boolean, complete: boolean): string {
	if (!complete)
		return live
			? "No task rows arrived in this partial observation."
			: "No live task observation is available. The host may not be running.";
	return live ? "No live tasks. Finished work stays in the conversation." : "No tasks in the last observation.";
}

/** The live task graph in the drawer's words. */
export function appTasks(sessionId: string, frame: TasksFrame | undefined, error?: string): AppTasks {
	if (error) return { sessionId, tasks: [], coverage: "read failed", empty: error };
	if (!frame) return { sessionId, tasks: [], coverage: "reading", empty: "Reading the live task graph…" };
	const tasks = ordered(frame);
	const { live, complete } = frame.coverage;
	const source = live ? "live" : "last observed";
	const coverage = complete
		? `${source} · ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}`
		: `${source} · partial`;
	return { sessionId, tasks, coverage, ...(tasks.length ? {} : { empty: emptyText(live, complete) }) };
}
