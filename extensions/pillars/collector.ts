import { randomBytes } from "node:crypto";
import {
	addCounters,
	bytes,
	type Batch,
	type Cell,
	type CommitStatus,
	type HealthDelta,
	inWindow,
	key,
	LIMITS,
	safeAdd,
	zero,
} from "./capacity.ts";

import { StoreBusyError, StoreCorruptError, StoreLockIdentityError, StorePlatformError } from "./store.ts";

export interface Publisher {
	commit(batch: Batch, today: string, signal?: AbortSignal): Promise<CommitStatus>;
}
export interface DiagnosticNotice {
	text: string;
	level?: "warning" | "error";
}
export interface CollectorOptions {
	now?: () => number;
	diagnostic?: (message: string, notice?: DiagnosticNotice) => void;
}
export const utcDay = (now = Date.now()): string => new Date(now).toISOString().slice(0, 10);
export function folded(cell: Cell): Cell {
	return {
		...cell,
		resourceClass: "overflow",
		resourceId: "overflow",
		model: "other",
		reasoning: "unknown",
		referenceBodyDigest: "unresolved",
		observerVersion: "other",
		piVersion: "other",
		counters: {
			...cell.counters,
			bodyVerifiedAtObservation: 0,
			bodyMismatchedAtObservation: 0,
			bodyUnverifiable: cell.counters.readResults,
		},
	};
}

const REFUSED_STATUSES: readonly CommitStatus[] = [
	"receipt_quota",
	"sequence_gap",
	"counter_saturated",
	"revision_saturated",
	"byte_quota",
	"outside_window",
];

/** A sealed delta never changes after its first publication attempt. */
export class Collector {
	private readonly owner = randomBytes(16).toString("hex");
	private readonly now: () => number;
	private readonly diagnostic: NonNullable<CollectorOptions["diagnostic"]>;
	private pending = new Map<string, Cell>();
	private health = new Map<string, HealthDelta>();
	private sequences = new Map<string, number>();
	private refused = new Set<string>();
	private sealed?: Batch;
	private active?: Promise<void>;
	private closing?: Promise<void>;
	private publicationBlocked = false;
	private busyAttempts = 0;
	private platformWarned = false;
	private corruptWarned = false;
	private shuttingDown = false;
	private lastAttempt = -Infinity;
	private first = true;
	private closed = false;
	private saturated = false;
	private throughDay = "";
	private readonly publisher: Publisher;
	constructor(publisher: Publisher, options: CollectorOptions = {}) {
		this.publisher = publisher;
		this.now = options.now ?? Date.now;
		this.diagnostic = options.diagnostic ?? (() => {});
	}
	get bufferedEvents(): number {
		let count = 0;
		for (const cell of this.pending.values())
			count = safeAdd(count, safeAdd(cell.counters.readRequests, cell.counters.readResults));
		for (const cell of this.sealed?.cells ?? [])
			count = safeAdd(count, safeAdd(cell.counters.readRequests, cell.counters.readResults));
		return count;
	}
	private prune(): boolean {
		const today = utcDay(this.now());
		if (today < this.throughDay) return false;
		this.throughDay = today;
		for (const [cellKey, cell] of this.pending) if (!inWindow(cell.day, today)) this.pending.delete(cellKey);
		for (const day of this.health.keys()) if (!inWindow(day, today)) this.health.delete(day);
		for (const day of this.sequences.keys()) if (!inWindow(day, today)) this.sequences.delete(day);
		for (const day of this.refused) if (!inWindow(day, today)) this.refused.delete(day);
		return true;
	}
	incident(name: keyof HealthDelta, count = 1): void {
		if (this.closed || this.saturated) return;
		if (!this.prune()) return;
		const day = utcDay(this.now());
		if (this.refused.has(day)) return;
		const health = this.health.get(day) ?? {};
		try {
			health[name] = safeAdd(health[name] ?? 0, count);
			this.health.set(day, health);
		} catch {
			this.saturated = true;
			this.diagnostic("Pillars access counters reached their limit. Unpersisted loss remains unknown.", {
				text: "Pillars access counters reached their limit; unpersisted loss remains unknown.",
			});
		}
	}
	private normalCells(): number {
		let normal = 0;
		for (const value of this.pending.values()) if (value.resourceClass !== "overflow") normal++;
		return normal;
	}

	/** Restores the pending cell or removes it, then records the dropped event count. */
	private dropPending(cellKey: string, previous: Cell | undefined, source: Cell): false {
		if (previous) this.pending.set(cellKey, previous);
		else this.pending.delete(cellKey);
		this.incident("pendingDroppedEvents", safeAdd(source.counters.readRequests, source.counters.readResults));
		return false;
	}

	admit(source: Cell): boolean {
		if (this.closing || this.saturated) return false;
		if (!this.prune()) return false;
		if (!inWindow(source.day, utcDay(this.now())) || this.refused.has(source.day)) return false;
		let cell = structuredClone(source);
		let cellKey = key(cell);
		if (!this.pending.has(cellKey) && cell.resourceClass !== "overflow" && this.normalCells() >= LIMITS.cellsPerDay) {
			cell = folded(cell);
			cellKey = key(cell);
		}
		const previous = this.pending.get(cellKey);
		try {
			cell.counters = addCounters(previous?.counters ?? zero(), cell.counters);
			this.pending.set(cellKey, cell);
			if (bytes([...this.pending.values()]) + bytes([...this.health]) > LIMITS.shardBytes - 4096)
				return this.dropPending(cellKey, previous, source);
			return true;
		} catch {
			return this.dropPending(cellKey, previous, source);
		}
	}
	async observed(signal?: AbortSignal): Promise<void> {
		const immediate = this.first;
		this.first = false;
		await this.flush(immediate, signal);
	}
	private seal(): void {
		if (this.sealed) return;
		if (!this.prune()) return;
		const days = new Set([...this.pending.values()].map((cell) => cell.day));
		for (const day of this.health.keys()) days.add(day);
		const day = [...days].sort()[0];
		if (!day) return;
		const cells: Cell[] = [];
		for (const [cellKey, cell] of this.pending) {
			if (cell.day !== day || cells.length === LIMITS.batchCells) continue;
			cells.push(cell);
			this.pending.delete(cellKey);
		}
		const batch: Batch = {
			owner: this.owner,
			seq: (this.sequences.get(day) ?? 0) + 1,
			day,
			cells,
			health: this.health.get(day) ?? {},
		};
		this.health.delete(day);
		for (const cell of cells) {
			Object.freeze(cell.counters);
			Object.freeze(cell);
		}
		Object.freeze(batch.cells);
		Object.freeze(batch.health);
		Object.freeze(batch);
		this.sealed = batch;
	}

	private async attempt(batch: Batch, signal?: AbortSignal): Promise<void> {
		try {
			const status = await this.publisher.commit(batch, utcDay(this.now()), signal);
			this.busyAttempts = 0;
			if (status === "committed" || status === "duplicate") {
				this.sequences.set(batch.day, batch.seq);
				this.sealed = undefined;
			} else if (REFUSED_STATUSES.includes(status)) {
				this.sealed = undefined;
				this.refused.add(batch.day);
				for (const [cellKey, cell] of this.pending) if (cell.day === batch.day) this.pending.delete(cellKey);
				this.health.delete(batch.day);
				this.diagnostic("Pillars storage refused a delta. Unpersisted loss remains unknown.", {
					text: "Pillars storage refused an update; unpersisted loss remains unknown.",
				});
			} else if (status === "publication_failed") this.incident("writeFailures");
		} catch (error) {
			this.failed(error);
		}
	}

	private failed(error: unknown): void {
		if (error instanceof StoreBusyError) {
			this.busyAttempts = Math.min(4, this.busyAttempts + 1);
			if (this.shuttingDown) {
				this.incident("writeFailures");
				this.diagnostic(
					"Pillars shutdown publication is busy. The unpublished delta is lost when this collector closes.",
					{ text: "Pillars lost an unpublished update at shutdown because the writer was busy.", level: "error" },
				);
			} else if (this.busyAttempts === 3) {
				this.incident("writeFailures");
				this.diagnostic(error.message, {
					text: "Pillars will retry the busy write at the next publication event; leave the lock file in place.",
				});
			}
			return;
		}
		this.busyAttempts = 0;
		this.incident("writeFailures");
		if (error instanceof StoreLockIdentityError) {
			this.publicationBlocked = true;
			this.diagnostic(error.message, {
				text: "Pillars stopped the write because the lock path changed; leave the lock file in place.",
				level: "error",
			});
		} else if (error instanceof StorePlatformError && !this.platformWarned) {
			this.platformWarned = true;
			this.diagnostic(error.message);
		} else if (error instanceof Error && error.message === "store_corrupt" && !this.corruptWarned) {
			this.reportCorruption(error);
		}
	}

	private reportCorruption(error: Error): void {
		this.corruptWarned = true;
		const slot = error instanceof StoreCorruptError ? error.slot : undefined;
		this.diagnostic(
			`Pillars access evidence is not recorded: the aggregate store is invalid${slot ? ` (${slot} fails validation)` : ""}. Recording resumes when the invalid file leaves the aggregate directory.`,
			{
				text: `Pillars cannot record access evidence until the invalid store file${slot ? ` (${slot})` : ""} leaves the aggregate directory.`,
			},
		);
	}

	async flush(immediate = false, signal?: AbortSignal): Promise<void> {
		if (this.closing) return this.closing;
		while (this.active) {
			await this.active;
			if (this.closing) return this.closing;
			if (!immediate) return;
		}
		if (signal?.aborted || this.publicationBlocked || (!immediate && this.now() - this.lastAttempt < 1000)) return;
		this.seal();
		if (this.sealed) await this.publishOne(this.sealed, signal);
	}

	private async publishOne(batch: Batch, signal?: AbortSignal): Promise<void> {
		this.lastAttempt = this.now();
		this.active = this.attempt(batch, signal);
		try {
			await this.active;
		} finally {
			this.active = undefined;
		}
	}
	shutdown(): Promise<void> {
		this.closing ??= this.drain();
		return this.closing;
	}

	private async drain(): Promise<void> {
		await this.active;
		this.shuttingDown = true;
		try {
			while (!this.publicationBlocked) {
				this.seal();
				const batch = this.sealed;
				if (!batch) break;
				await this.publishOne(batch);
				if (this.sealed === batch) break;
			}
		} finally {
			this.closed = true;
		}
	}
}
