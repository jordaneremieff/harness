import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { readLocalMainRows, type EffortPrompt } from "./effort-awareness.ts";
import {
	applyChanges,
	EFFORT_STALE_BYTES,
	EFFORT_UPDATE_BUDGET,
	type EffortChange,
	type EffortCoverage,
	type EffortSeen,
	type EffortPromptRow,
	effortDelta,
	formatEffortStale,
	formatEffortUpdate,
	seenInSection,
	seenOf,
	validEffortChange,
	validEffortSeen,
} from "./effort-update.ts";

/**
 * Ordinary sessions keep the `agent-efforts` section byte-identical for a window. A baseline entry on
 * the branch holds the section text and the rows it stands for; each later change arrives as a hidden
 * persistent update message whose details hold the change. A change that cannot fit, or updates past
 * the byte budget, close the window with one stale notice; a compaction newer than the baseline opens
 * the next window. What the model has seen is the branch's newest baseline plus the updates that its
 * context still holds.
 */
export const EFFORT_BASELINE_ENTRY = "agent.effort-baseline";
export const EFFORT_UPDATE_MESSAGE = "agent.effort-update";

interface BaselineData {
	readonly version: 1;
	readonly text: string;
	readonly seen: EffortSeen;
}
interface UpdateDetails extends EffortChange {
	readonly version: 1;
	readonly bytes: number;
}

type Session = Pick<SessionManager, "getLeafId" | "getEntry">;
type Entry = NonNullable<ReturnType<Session["getEntry"]>>;

function baselineData(entry: Entry): BaselineData | undefined {
	if (entry.type !== "custom" || entry.customType !== EFFORT_BASELINE_ENTRY) return undefined;
	const data = entry.data as Partial<BaselineData> | undefined;
	return data?.version === 1 && typeof data.text === "string" && validEffortSeen(data.seen)
		? (data as BaselineData)
		: undefined;
}
function updateDetails(entry: Entry): UpdateDetails | undefined {
	if (entry.type !== "custom_message" || entry.customType !== EFFORT_UPDATE_MESSAGE) return undefined;
	const details = entry.details as Partial<UpdateDetails> | undefined;
	return details?.version === 1 && typeof details.bytes === "number" && validEffortChange(details)
		? (details as UpdateDetails)
		: undefined;
}

/** A regular update always changes a row, so an empty change is the one closed-note notice. */
function closedNote(change: EffortChange): boolean {
	return change.removed.length === 0 && Object.keys(change.set).length === 0;
}

/** What the model on the current branch has: the section text and the rows behind it. */
export interface BranchAwareness {
	readonly text: string;
	readonly seen: EffortSeen;
	/** Displayed digests when they differ from the saved ledger. */
	readonly displayed?: EffortSeen;
	/** Saved keys without evidence that any value appeared in the window. */
	readonly unverified?: ReadonlySet<string>;
	/** Update bytes in the current context since the baseline. */
	readonly bytes: number;
	/** A retained closed notice stops the window's updates; the section must not change until a new window. */
	readonly stale: boolean;
	/** A compaction newer than the baseline starts a new window when the next read succeeds. */
	readonly compacted: boolean;
}

interface Walk {
	compacted: boolean;
	sawCompaction: boolean;
	firstKept: string | undefined;
	inContext: boolean;
}

/** The newest compaction decides what left the context; older ones only mark the window. */
function noteCompaction(walk: Walk, entry: Entry): void {
	if (entry.type !== "compaction") return;
	walk.compacted = true;
	if (walk.sawCompaction) return;
	walk.sawCompaction = true;
	walk.firstKept = entry.firstKeptEntryId;
}

/** A failed refresh can fold updates still kept before the restated baseline. */
function foldedDisplay(session: Session, baseline: Entry, firstKept: string | undefined): EffortSeen {
	const kept: UpdateDetails[] = [];
	for (let id = baseline.parentId; id !== null; ) {
		const entry = session.getEntry(id);
		if (!entry) break;
		if (firstKept === undefined) {
			if (entry.type === "compaction") firstKept = entry.firstKeptEntryId;
			else if (baselineData(entry)) break;
		}
		const update = updateDetails(entry);
		if (update) kept.push(update);
		if (id === firstKept) return applyChanges({}, kept.reverse());
		id = entry.parentId;
	}
	return {};
}

function displayEvidence(session: Session, entry: Entry, walk: Walk, seen: EffortSeen, inWindow: EffortSeen) {
	const discrepancies = Object.keys(seen).filter((key) => seen[key] !== inWindow[key]);
	if (discrepancies.length === 0) return {};
	const folded = walk.inContext && walk.firstKept !== entry.id ? foldedDisplay(session, entry, walk.firstKept) : {};
	const displayed = { ...seen };
	const unverified = new Set<string>();
	for (const key of discrepancies) {
		if (folded[key] === seen[key]) continue;
		if (Object.hasOwn(inWindow, key)) displayed[key] = inWindow[key];
		else {
			delete displayed[key];
			unverified.add(key);
		}
	}
	return { displayed, ...(unverified.size === 0 ? {} : { unverified }) };
}

/**
 * Walk from the leaf to the newest baseline. A compaction keeps the system section and the entries
 * from its first kept entry; updates before that entry left the context, so their changes are
 * not seen and the next update reports them again. A compaction newer than the baseline marks the
 * section for a fresh window; it never changes the text by itself.
 */
export function branchAwareness(session: Session): BranchAwareness | undefined {
	const kept: UpdateDetails[] = [];
	const walk: Walk = { compacted: false, sawCompaction: false, firstKept: undefined, inContext: true };
	for (let id = session.getLeafId(); id !== null; ) {
		const entry = session.getEntry(id);
		if (!entry) return undefined;
		const baseline = baselineData(entry);
		if (baseline) {
			const changes = kept.reverse();
			const seen = applyChanges(baseline.seen, changes);
			const inWindow = applyChanges(seenInSection(baseline.text), changes);
			return {
				text: baseline.text,
				seen,
				...displayEvidence(session, entry, walk, seen, inWindow),
				bytes: changes.reduce((total, change) => total + change.bytes, 0),
				stale: changes.some(closedNote),
				compacted: walk.compacted,
			};
		}
		noteCompaction(walk, entry);
		const update = walk.inContext ? updateDetails(entry) : undefined;
		if (update) kept.push(update);
		if (walk.sawCompaction && entry.id === walk.firstKept) walk.inContext = false;
		id = entry.parentId;
	}
	return undefined;
}

interface OrdinaryEffortRun {
	/** The section text for this run. */
	readonly section: string;
	/** A new baseline entry to append before the run, when the section changed. */
	readonly baseline?: BaselineData;
	/** A hidden persistent message for this run, when only rows changed. */
	readonly update?: {
		readonly customType: typeof EFFORT_UPDATE_MESSAGE;
		readonly content: string;
		readonly display: false;
		readonly details: UpdateDetails;
	};
}

/** Section text of a run whose first awareness read failed; the failed text is the window's baseline. */
export const EFFORT_AWARENESS_UNAVAILABLE =
	"Current effort and active thread awareness is unavailable. Use agent_intent read for a new bounded observation.";

/**
 * Establish the failed read's text as the window's section. A later working read reports its rows
 * as an update, or closes the window with one notice, so the section keeps its bytes.
 */
function unavailableRun(): OrdinaryEffortRun {
	const baseline: BaselineData = { version: 1, text: EFFORT_AWARENESS_UNAVAILABLE, seen: {} };
	return { section: baseline.text, baseline };
}

/**
 * One run start. The section never changes inside a window: a branch without a baseline, a first
 * run, and a compaction newer than the baseline open the next window. A compaction whose read fails
 * records the current section as the new window's baseline, so a later working read reports an
 * update instead of replacing the section. Otherwise the section keeps its bytes and the rows that
 * changed become one update, or one closed notice when the change cannot fit. A failed read after
 * the window is recorded keeps the current section and records nothing.
 */
export function ordinaryEffortRun(
	current: BranchAwareness | undefined,
	prompt: EffortPrompt | undefined,
): OrdinaryEffortRun {
	if (prompt === undefined) {
		if (current === undefined) return unavailableRun();
		if (current.compacted)
			return { section: current.text, baseline: { version: 1, text: current.text, seen: current.seen } };
		return { section: current.text };
	}
	const rebaseline = (): OrdinaryEffortRun => {
		const baseline: BaselineData = { version: 1, text: prompt.text, seen: seenOf(prompt.rows) };
		return { section: prompt.text, baseline };
	};
	if (current === undefined || current.compacted) return rebaseline();
	const update = awarenessUpdate(current, prompt.rows, { coverage: prompt.coverage });
	return update === undefined ? { section: current.text } : { section: current.text, update };
}

function awarenessUpdate(
	current: BranchAwareness,
	rows: readonly EffortPromptRow[],
	options: { only?: "Local main"; coverage?: EffortCoverage },
): OrdinaryEffortRun["update"] {
	if (current.stale) return undefined;
	const delta = effortDelta(current.seen, rows, {
		...options,
		displayed: current.displayed,
		unverified: current.unverified,
	});
	if (delta === undefined) return undefined;
	let update = formatEffortUpdate(delta);
	if (update === undefined || current.bytes + update.bytes + EFFORT_STALE_BYTES > EFFORT_UPDATE_BUDGET)
		update = formatEffortStale();
	return {
		customType: EFFORT_UPDATE_MESSAGE,
		content: update.text,
		display: false,
		details: { version: 1, ...update.change, bytes: update.bytes },
	};
}

/** A tool boundary may add an update to an open window, without refreshing the section or peers. */
export async function ordinaryLocalMainUpdate(
	session: Session,
	cwd: string,
	signal?: AbortSignal,
): Promise<OrdinaryEffortRun["update"]> {
	const current = branchAwareness(session);
	if (current === undefined || current.stale || signal?.aborted) return undefined;
	const rows = await readLocalMainRows(cwd, signal);
	return signal?.aborted ? undefined : awarenessUpdate(current, rows, { only: "Local main" });
}
