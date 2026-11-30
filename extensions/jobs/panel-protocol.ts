import type { JsonValue } from "@earendil-works/chord/json";
import { displayText } from "./completion.ts";

export const OPEN_LIMIT = 8;
export const FINISHED_LIMIT = 12;
export const OUTPUT_MAX_BYTES = 16 * 1024;
export const COMPLETION_SCAN_LIMIT = 200;
export const JOB_STATES = [
	"Queued",
	"Running",
	"Stopping",
	"Succeeded",
	"Failed",
	"Cancelled",
	"Timed out",
	"Lost",
] as const;
export const OUTPUT_SOURCES = ["live", "completion", "unavailable"] as const;

export type PanelJob = {
	id: number;
	state: (typeof JOB_STATES)[number];
	command: string;
	cwd?: string;
	startedAt?: number;
	endedAt?: number;
	exitCode?: number | null;
	error?: string;
	timeoutSeconds?: number;
};

type Cursor = Record<string, JsonValue>;
export type PanelRequest =
	| { op: "list"; cursor?: Cursor }
	| { op: "output"; id: number }
	| { op: "cancel"; id: number };
export type PanelSnapshot = {
	jobs: PanelJob[];
	observedAt: number;
	next?: Cursor;
	openIncomplete?: true;
};
export type PanelOutputSource = (typeof OUTPUT_SOURCES)[number];
export type PanelOutput = {
	id: number;
	job: PanelJob;
	observedAt: number;
	available: boolean;
	source: PanelOutputSource;
	text: string;
	omitted: boolean;
	outputBytes: number;
};
export type PanelCancel = {
	job: PanelJob;
	observedAt: number;
};

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cursor(value: unknown): value is Cursor {
	return object(value) && Object.keys(value).length > 0 && Buffer.byteLength(JSON.stringify(value)) <= 256;
}

function positiveId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function panelText(value: string, max: number): string {
	const plain = displayText(value)
		.replace(/[\uD800-\uDFFF]/gu, "\uFFFD")
		.replace(/\s+/gu, " ")
		.trim();
	return plain.length <= max ? plain : `${plain.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

export function readPanelRequest(value: JsonValue): PanelRequest {
	if (!object(value) || typeof value.op !== "string")
		throw new Error("Jobs accepts { op: 'list', cursor? }, { op: 'output', id }, or { op: 'cancel', id }.");
	const keys = Object.keys(value);
	if (value.op === "list") {
		if (keys.some((key) => key !== "op" && key !== "cursor"))
			throw new Error("Jobs list accepts only { op: 'list', cursor? }.");
		if (!Object.hasOwn(value, "cursor")) return { op: "list" };
		if (!cursor(value.cursor)) throw new Error("Use the continuation from the last Jobs page.");
		return { op: "list", cursor: value.cursor };
	}
	if (value.op === "output" || value.op === "cancel") {
		if (keys.some((key) => key !== "op" && key !== "id") || !positiveId(value.id))
			throw new Error(`Jobs ${value.op} requires a positive integer job id.`);
		return { op: value.op, id: value.id };
	}
	throw new Error("Jobs accepts { op: 'list', cursor? }, { op: 'output', id }, or { op: 'cancel', id }.");
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function readJob(value: unknown): PanelJob {
	if (
		!object(value) ||
		!positiveId(value.id) ||
		typeof value.command !== "string" ||
		typeof value.state !== "string" ||
		!JOB_STATES.some((state) => state === value.state)
	)
		throw new Error("Invalid job in host response.");
	return {
		id: value.id,
		state: value.state as PanelJob["state"],
		command: panelText(value.command, 512),
		...(typeof value.cwd === "string" ? { cwd: panelText(value.cwd, 320) } : {}),
		...(finite(value.startedAt) ? { startedAt: value.startedAt } : {}),
		...(finite(value.endedAt) ? { endedAt: value.endedAt } : {}),
		...(value.exitCode === null || (finite(value.exitCode) && Number.isSafeInteger(value.exitCode))
			? { exitCode: value.exitCode }
			: {}),
		...(typeof value.error === "string" ? { error: panelText(value.error, 320) } : {}),
		...(finite(value.timeoutSeconds) ? { timeoutSeconds: value.timeoutSeconds } : {}),
	};
}

export function readPanelSnapshot(value: unknown, older: boolean): PanelSnapshot {
	if (
		!object(value) ||
		!finite(value.observedAt) ||
		!Array.isArray(value.jobs) ||
		value.jobs.length > FINISHED_LIMIT + (older ? 0 : 2 * OPEN_LIMIT) ||
		(value.next !== undefined && !cursor(value.next)) ||
		(value.openIncomplete !== undefined && (older || value.openIncomplete !== true))
	)
		throw new Error("Invalid Jobs page from the host.");
	const jobs = value.jobs.map(readJob);
	if (jobs.some((job, index) => jobs.findIndex(({ id }) => id === job.id) !== index))
		throw new Error("Duplicate job in host response.");
	return {
		jobs,
		observedAt: value.observedAt,
		...(value.next === undefined ? {} : { next: value.next }),
		...(value.openIncomplete === true ? { openIncomplete: true } : {}),
	};
}

export function readPanelOutput(value: unknown): PanelOutput {
	if (
		!object(value) ||
		!positiveId(value.id) ||
		!finite(value.observedAt) ||
		typeof value.available !== "boolean" ||
		typeof value.source !== "string" ||
		!OUTPUT_SOURCES.some((source) => source === value.source) ||
		typeof value.text !== "string" ||
		Buffer.byteLength(value.text) > OUTPUT_MAX_BYTES * 2 ||
		typeof value.omitted !== "boolean" ||
		!finite(value.outputBytes) ||
		value.outputBytes < 0
	)
		throw new Error("Invalid job output from the host.");
	const job = readJob(value.job);
	if (job.id !== value.id) throw new Error("Job output has a different job ID.");
	return {
		id: value.id,
		job,
		observedAt: value.observedAt,
		available: value.available,
		source: value.source as PanelOutputSource,
		text: displayText(value.text),
		omitted: value.omitted,
		outputBytes: Math.floor(value.outputBytes),
	};
}

export function readPanelCancel(value: unknown): PanelCancel {
	if (!object(value) || !finite(value.observedAt)) throw new Error("Invalid job cancellation response from the host.");
	return { job: readJob(value.job), observedAt: value.observedAt };
}
