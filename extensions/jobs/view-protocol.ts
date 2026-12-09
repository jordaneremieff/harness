/**
 * Request and answer shapes of the Jobs agent view and the `jobs` command that serves it. The view
 * loads this module in the Agent app's page, so it imports nothing at run time.
 */
import type { JsonValue } from "@earendil-works/chord/json";

export const OPEN_LIMIT = 8;
export const FINISHED_LIMIT = 12;
export const OUTPUT_MAX_BYTES = 16 * 1024;
export const COMPLETION_SCAN_LIMIT = 200;
const JOB_STATES = ["Queued", "Running", "Stopping", "Succeeded", "Failed", "Cancelled", "Timed out", "Lost"] as const;
const OUTPUT_SOURCES = ["live", "completion", "unavailable"] as const;

export type ViewJob = {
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
export type ViewRequest = { op: "list"; cursor?: Cursor } | { op: "output"; id: number } | { op: "cancel"; id: number };
export type ViewSnapshot = {
	jobs: ViewJob[];
	observedAt: number;
	next?: Cursor;
	openIncomplete?: true;
};
type PanelOutputSource = (typeof OUTPUT_SOURCES)[number];
export type ViewOutput = {
	id: number;
	job: ViewJob;
	observedAt: number;
	available: boolean;
	source: PanelOutputSource;
	text: string;
	omitted: boolean;
	outputBytes: number;
};
type ViewCancel = {
	job: ViewJob;
	observedAt: number;
};

const bytes = (text: string) => new TextEncoder().encode(text).length;
// Terminal sequences, then the remaining control and format characters except newline and tab.
const SEQUENCE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/gu;

/** Text that is safe to show: no terminal sequences and no control characters but newline and tab. */
export function displayText(text: string): string {
	return text
		.replace(SEQUENCE, "")
		.replace(/[\p{Cc}\p{Cf}]/gu, (character) => (character === "\n" || character === "\t" ? character : ""));
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cursor(value: unknown): value is Cursor {
	return object(value) && Object.keys(value).length > 0 && bytes(JSON.stringify(value)) <= 256;
}

function positiveId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function viewText(value: string, max: number): string {
	const plain = displayText(value)
		.replace(/[\uD800-\uDFFF]/gu, "\uFFFD")
		.replace(/\s+/gu, " ")
		.trim();
	return plain.length <= max ? plain : `${plain.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

export function readViewRequest(value: JsonValue): ViewRequest {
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

function readJob(value: unknown): ViewJob {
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
		state: value.state as ViewJob["state"],
		command: viewText(value.command, 512),
		...(typeof value.cwd === "string" ? { cwd: viewText(value.cwd, 320) } : {}),
		...(finite(value.startedAt) ? { startedAt: value.startedAt } : {}),
		...(finite(value.endedAt) ? { endedAt: value.endedAt } : {}),
		...(value.exitCode === null || (finite(value.exitCode) && Number.isSafeInteger(value.exitCode))
			? { exitCode: value.exitCode }
			: {}),
		...(typeof value.error === "string" ? { error: viewText(value.error, 320) } : {}),
		...(finite(value.timeoutSeconds) ? { timeoutSeconds: value.timeoutSeconds } : {}),
	};
}

export function readViewSnapshot(value: unknown, older: boolean): ViewSnapshot {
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

export function readViewOutput(value: unknown): ViewOutput {
	if (
		!object(value) ||
		!positiveId(value.id) ||
		!finite(value.observedAt) ||
		typeof value.available !== "boolean" ||
		typeof value.source !== "string" ||
		!OUTPUT_SOURCES.some((source) => source === value.source) ||
		typeof value.text !== "string" ||
		bytes(value.text) > OUTPUT_MAX_BYTES * 2 ||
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

export function readViewCancel(value: unknown): ViewCancel {
	if (!object(value) || !finite(value.observedAt)) throw new Error("Invalid job cancellation response from the host.");
	return { job: readJob(value.job), observedAt: value.observedAt };
}
