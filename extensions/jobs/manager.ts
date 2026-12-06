import { randomUUID } from "node:crypto";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { commandPreview } from "./completion.ts";
import type { MatchExcerpt } from "./match.ts";
import { OutputTail } from "./output-tail.ts";

export const JOB_LIMITS = Object.freeze({
	active: 8,
	retained: 32,
	logBytes: 256 * 1024,
	minPageBytes: 4,
	pageBytes: 16 * 1024,
	pageLines: 200,
	commandBytes: 64 * 1024,
	errorBytes: 2048,
});
type JobStatus = "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
export interface JobSnapshot {
	id: string;
	/** Display identity is absent when the owning record does not supply it. */
	commandPreview?: string;
	match?: string;
	cwd?: string;
	owner?: string;
	/** Time this snapshot was read, not a live clock for retained cards. */
	observedAt?: number;
	status: JobStatus;
	startedAt: number;
	endedAt?: number;
	exitCode?: number | null;
	error?: string;
	cancellationRequested: boolean;
	timeoutSeconds?: number;
}
export interface JobLogs {
	id: string;
	text: string;
	earliest: number;
	start?: number;
	next: number;
	end: number;
	gap: boolean;
	more: boolean;
	pendingBytes: number;
}
export interface PageLogsOptions {
	readonly tail?: boolean;
	readonly maxBytes?: number;
}

/** Expected UTF-8 sequence length from a lead byte; 1 for an invalid lead. */
function expectedSequenceLength(lead: number): number {
	if (lead >= 0xc2 && lead <= 0xdf) return 2;
	if (lead >= 0xe0 && lead <= 0xef) return 3;
	if (lead >= 0xf0 && lead <= 0xf4) return 4;
	return 1;
}

/** True when a lead byte forbids its observed second byte (overlong, surrogate, or out of range). */
function invalidSecondByte(lead: number, second: number): boolean {
	if (lead === 0xe0 && second < 0xa0) return true;
	if (lead === 0xed && second > 0x9f) return true;
	if (lead === 0xf0 && second < 0x90) return true;
	if (lead === 0xf4 && second > 0x8f) return true;
	return false;
}

/** A valid unfinished suffix belongs to the next stream chunk, not a replacement character. */
function readableUtf8Length(buffer: Buffer): number {
	let start = buffer.length - 1;
	const floor = Math.max(0, buffer.length - 4);
	while (start >= floor && (buffer[start] & 0xc0) === 0x80) start--;
	if (start < 0) return buffer.length;
	const lead = buffer[start];
	const actual = buffer.length - start;
	if (actual >= expectedSequenceLength(lead)) return buffer.length;
	const second = buffer[start + 1];
	if (actual > 1 && invalidSecondByte(lead, second)) return buffer.length;
	return start;
}

interface Job {
	snapshot: JobSnapshot;
	controller: AbortController;
	stopReason?: "cancelled" | "timed_out";
	tail: OutputTail;
	notify?: (id: string, hit: MatchExcerpt) => void;
	done: Promise<void>;
}

/** Reject malformed start arguments before any process or state is created. */
function validateStartArgs(
	command: string,
	cwd: string,
	operations: BashOperations,
	timeoutSeconds: number | undefined,
	env: NodeJS.ProcessEnv | undefined,
): void {
	if (
		typeof command !== "string" ||
		!command.trim() ||
		command.includes("\0") ||
		Buffer.byteLength(command) > JOB_LIMITS.commandBytes
	)
		throw new Error("Invalid command");
	if (typeof cwd !== "string" || !cwd || cwd.includes("\0") || Buffer.byteLength(cwd) > 16 * 1024)
		throw new Error("Invalid working directory");
	if (!operations || typeof operations.exec !== "function") throw new Error("Invalid bash operations");
	if (
		timeoutSeconds !== undefined &&
		(!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds * 1000 > 2_147_483_647)
	)
		throw new Error("Invalid timeout in seconds");
	if (env !== undefined && !validEnvironment(env)) throw new Error("Invalid environment");
}

function validEnvironment(env: NodeJS.ProcessEnv): boolean {
	if (env === null || typeof env !== "object" || Array.isArray(env)) return false;
	return Object.entries(env).every(([key, value]) => {
		if (!key || key.includes("=") || key.includes("\0")) return false;
		return value === undefined || (typeof value === "string" && !value.includes("\0"));
	});
}

/** Accumulate bounded tail output for a running job; terminal and stopping jobs send no further notice. */
function appendOutput(job: Job, data: Buffer): void {
	if (job.snapshot.status !== "running") return;
	const hit = job.tail.append(data);
	if (!hit || job.stopReason) return;
	const notify = job.notify;
	job.notify = undefined;
	notify?.(job.snapshot.id, hit);
}

function failureMessage(error: unknown): string {
	return error instanceof Error ? error.message : typeof error === "string" ? error : "Bash execution failed";
}

/** Page length ending after the page-lines-th newline, or the full length. */
function lineBound(buffer: Buffer, offset: number, length: number): number {
	let lines = 0;
	for (let index = 0; index < length; index++) {
		if (buffer[offset + index] === 10 && ++lines === JOB_LIMITS.pageLines) return index + 1;
	}
	return length;
}

/** Back up to the start of a UTF-8 sequence so a page does not split one. */
function continuationBound(buffer: Buffer, offset: number, length: number): number {
	let boundary = length;
	while (boundary > 0 && (buffer[offset + boundary] & 0xc0) === 0x80) boundary--;
	return boundary > 0 ? boundary : length;
}

/** Decode and shrink the page until replacement characters also fit the byte limit. */
function fitUtf8Page(
	buffer: Buffer,
	offset: number,
	length: number,
	maxBytes: number,
): { length: number; text: string } {
	let size = length;
	let text = buffer.subarray(offset, offset + size).toString("utf8");
	while (Buffer.byteLength(text) > maxBytes) {
		const step = Math.max(1, Math.ceil((Buffer.byteLength(text) - maxBytes) / 3));
		// A one-byte slice fits even if decoding replaces it with U+FFFD.
		size = Math.max(1, size - step);
		size = continuationBound(buffer, offset, size);
		text = buffer.subarray(offset, offset + size).toString("utf8");
	}
	return { length: size, text };
}

/** Advance past UTF-8 continuation bytes so a tail slice does not start mid-character. */
function forwardUtf8Bound(buffer: Buffer, start: number, limit: number): number {
	let index = start;
	while (index < limit && (buffer[index] & 0xc0) === 0x80) index++;
	return index;
}

/** Start offset within `[minStart, end)` keeping at most `pageLines` trailing lines. */
function tailLineStart(buffer: Buffer, minStart: number, end: number): number {
	if (end <= minStart) return end;
	let lines = 0;
	// Ignore one trailing newline so `"a\nb\n"` counts as two lines, not three.
	const last = buffer[end - 1] === 10 ? end - 2 : end - 1;
	for (let index = last; index >= minStart; index--) {
		if (buffer[index] === 10 && ++lines === JOB_LIMITS.pageLines) return index + 1;
	}
	return minStart;
}

/** One bounded page of a job's retained tail, measured in original output bytes; shared by every job runtime. */
export function pageLogs(
	id: string,
	buffer: Buffer,
	end: number,
	running: boolean,
	cursor = 0,
	options: PageLogsOptions = {},
): JobLogs {
	const maxBytes = options.maxBytes ?? JOB_LIMITS.pageBytes;
	if (!Number.isSafeInteger(maxBytes) || maxBytes < JOB_LIMITS.minPageBytes || maxBytes > JOB_LIMITS.pageBytes)
		throw new Error(`Invalid maxBytes: must be an integer from ${JOB_LIMITS.minPageBytes} to ${JOB_LIMITS.pageBytes}`);
	const earliest = end - buffer.length;
	const readable = running ? readableUtf8Length(buffer) : buffer.length;
	const pendingBytes = buffer.length - readable;
	if (options.tail) {
		let windowStart = forwardUtf8Bound(buffer, Math.max(0, readable - maxBytes), readable);
		windowStart = tailLineStart(buffer, windowStart, readable);
		let text = buffer.subarray(windowStart, readable).toString("utf8");
		while (Buffer.byteLength(text) > maxBytes && windowStart < readable) {
			const step = Math.max(1, Math.ceil((Buffer.byteLength(text) - maxBytes) / 3));
			windowStart = forwardUtf8Bound(buffer, Math.min(readable, windowStart + step), readable);
			text = buffer.subarray(windowStart, readable).toString("utf8");
		}
		return {
			id,
			text,
			earliest,
			start: earliest + windowStart,
			next: earliest + readable,
			end,
			gap: false,
			more: false,
			pendingBytes,
		};
	}
	if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > end) throw new Error("Invalid log cursor");
	const start = Math.max(cursor, earliest);
	const offset = start - earliest;
	let length = Math.max(0, Math.min(readable - offset, maxBytes));
	length = lineBound(buffer, offset, length);
	// Preserve complete UTF-8 characters across ordinary page boundaries.
	if (offset + length < buffer.length) length = continuationBound(buffer, offset, length);
	const page = fitUtf8Page(buffer, offset, length, maxBytes);
	const next = start + page.length;
	return {
		id,
		text: page.text,
		earliest,
		next,
		end,
		gap: cursor < earliest,
		more: next < earliest + readable,
		pendingBytes,
	};
}

/** Owns process lifetimes and bounded output, without owning a shell implementation. */
export class JobManager {
	private readonly jobs = new Map<string, Job>();
	private closed = false;
	private disposal?: Promise<void>;

	start(
		command: string,
		cwd: string,
		operations: BashOperations,
		env?: NodeJS.ProcessEnv,
		timeoutSeconds?: number,
		owner?: string,
		preview?: string,
		match?: { literal: string; notify(id: string, hit: MatchExcerpt): void },
	): JobSnapshot {
		if (this.closed) throw new Error("Job manager is closed");
		validateStartArgs(command, cwd, operations, timeoutSeconds, env);
		// Validate and arm the launch match before capacity checks, on a tail that has no bytes yet.
		const tail = new OutputTail(JOB_LIMITS.logBytes);
		if (match) tail.arm(match.literal);
		let active = 0;
		for (const job of this.jobs.values()) {
			if (job.snapshot.status === "running" && ++active === JOB_LIMITS.active)
				throw new Error("Active job limit reached");
		}
		if (this.jobs.size >= JOB_LIMITS.retained) {
			const terminal = [...this.jobs.values()]
				.filter((job) => job.snapshot.status !== "running")
				.sort((a, b) => (a.snapshot.endedAt ?? 0) - (b.snapshot.endedAt ?? 0))[0];
			if (!terminal) throw new Error("Retained job limit reached");
			this.jobs.delete(terminal.snapshot.id);
		}
		const job: Job = {
			snapshot: {
				id: randomUUID(),
				commandPreview: preview ?? commandPreview(command),
				cwd,
				...(owner === undefined ? {} : { owner }),
				status: "running",
				startedAt: Date.now(),
				cancellationRequested: false,
				...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
			},
			controller: new AbortController(),
			tail,
			...(match ? { notify: match.notify } : {}),
			done: Promise.resolve(),
		};
		const environment = env === undefined ? undefined : { ...env };
		this.jobs.set(job.snapshot.id, job);
		job.done = Promise.resolve().then(() =>
			this.#executeJob(job, command, cwd, operations, environment, timeoutSeconds),
		);
		return this.snapshot(job);
	}

	private snapshot(job: Job): JobSnapshot {
		return {
			...job.snapshot,
			...(job.tail.match === undefined ? {} : { match: job.tail.match }),
			observedAt: Date.now(),
		};
	}

	/** Run one job after the caller has its snapshot; every terminal path sets endedAt. */
	async #executeJob(
		job: Job,
		command: string,
		cwd: string,
		operations: BashOperations,
		environment: NodeJS.ProcessEnv | undefined,
		timeoutSeconds: number | undefined,
	): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			if (job.stopReason) return;
			if (timeoutSeconds !== undefined) timer = setTimeout(() => this.stop(job, "timed_out"), timeoutSeconds * 1000);
			const result = await operations.exec(command, cwd, {
				signal: job.controller.signal,
				env: environment,
				onData: (data) => {
					appendOutput(job, data);
				},
			});
			if (!result || (result.exitCode !== null && !Number.isInteger(result.exitCode)))
				throw new Error("Invalid bash exit result");
			job.snapshot.exitCode = result.exitCode;
			job.snapshot.status = result.exitCode === 0 ? "succeeded" : "failed";
		} catch (error) {
			job.snapshot.status = "failed";
			job.snapshot.error = Buffer.from(failureMessage(error))
				.subarray(0, JOB_LIMITS.errorBytes - 3)
				.toString("utf8");
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			if (job.stopReason) job.snapshot.status = job.stopReason;
			job.snapshot.endedAt = Date.now();
			job.notify = undefined;
		}
	}

	list(): JobSnapshot[] {
		return [...this.jobs.values()].map((job) => this.snapshot(job));
	}
	status(id: string): JobSnapshot {
		return this.snapshot(this.get(id));
	}
	async wait(id: string): Promise<JobSnapshot> {
		const job = this.get(id);
		await job.done;
		return this.snapshot(job);
	}
	logs(id: string, cursor?: number, options?: PageLogsOptions): JobLogs {
		if (options?.tail && cursor !== undefined) throw new Error("tail cannot be combined with cursor");
		const job = this.get(id);
		return pageLogs(id, job.tail.read(), job.tail.end, job.snapshot.status === "running", cursor, options);
	}
	/**
	 * Arm the one output matcher of an owned running job. Retained output is scanned before later bytes;
	 * either hit sends one notice. A job that already armed, including one whose match fired, refuses.
	 */
	arm(id: string, literal: string, notify: (id: string, hit: MatchExcerpt) => void, owner?: string): JobSnapshot {
		if (this.closed) throw new Error("Job manager is closed");
		const job = this.get(id, owner);
		if (job.snapshot.status !== "running" || job.stopReason) throw new Error("Only a running job can match.");
		const hit = job.tail.arm(literal);
		if (hit) notify(job.snapshot.id, hit);
		else job.notify = notify;
		return this.snapshot(job);
	}
	cancel(id: string): JobSnapshot {
		const job = this.get(id);
		this.stop(job, "cancelled");
		return this.snapshot(job);
	}
	dispose(): Promise<void> {
		if (!this.disposal) {
			this.closed = true;
			for (const job of this.jobs.values()) this.stop(job, "cancelled");
			this.disposal = Promise.all([...this.jobs.values()].map((job) => job.done)).then(() => {});
		}
		return this.disposal;
	}
	private get(id: string, owner?: string): Job {
		const job = this.jobs.get(id);
		// A job owned by another session is not observable as a different job.
		if (!job || (owner !== undefined && job.snapshot.owner !== owner)) throw new Error("Unknown job ID");
		return job;
	}
	private stop(job: Job, reason: "cancelled" | "timed_out"): void {
		if (job.snapshot.status !== "running" || job.stopReason) return;
		job.stopReason = reason;
		job.snapshot.cancellationRequested = true;
		job.notify = undefined;
		job.controller.abort();
	}
}
