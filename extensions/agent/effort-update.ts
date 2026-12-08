import { createHash } from "node:crypto";

/**
 * Per-run effort awareness keeps the `agent-efforts` prompt section byte-identical between baseline
 * points and reports later changes as compact updates. This module holds the runtime-independent
 * part: prompt rows, what a model has seen, the change between the two, and the update text.
 */

/** One row of the prompt section, keyed by its kind and identity. */
export interface EffortPromptRow {
	readonly key: string;
	readonly label: EffortRowLabel;
	readonly value: { readonly id: string } & Record<string, unknown>;
}
type EffortRowLabel = "Related effort" | "Active thread" | "Local main";
type PeerOmission = "bounded display" | "liveness unconfirmed" | "liveness incompatible";
type WithdrawalReason = PeerOmission | "partial read" | "prior display unverified";

/** Evidence for the current projection, never part of the persisted window. */
export interface EffortCoverage {
	readonly presenceComplete: boolean;
	readonly threadsComplete: boolean;
	readonly omitted: ReadonlyMap<string, PeerOmission>;
}

/** Row key to the digest of the row value as the model last saw it. */
export type EffortSeen = Readonly<Record<string, string>>;

/** Rows that an update sets, and keys it removes; applied in order on top of a baseline. */
export interface EffortChange {
	readonly set: EffortSeen;
	readonly removed: readonly string[];
}

/** Bytes of one update's text. A larger change replaces the section instead. */
export const EFFORT_UPDATE_BYTES = 4 * 1024;
/** Update bytes the model may carry since its baseline before the section is replaced. */
export const EFFORT_UPDATE_BUDGET = 16 * 1024;
/** Opening line that names a message as an awareness update. */
export const EFFORT_UPDATE_TAG = "agent-efforts-update";

/** Closing notice of a window whose change no longer fits an update. */
const EFFORT_STALE_NOTICE =
	"agent-efforts is out of date. Updates stopped. Use agent_intent read for current awareness.";
const STALE_TEXT = [`<${EFFORT_UPDATE_TAG}>`, EFFORT_STALE_NOTICE, `</${EFFORT_UPDATE_TAG}>`].join("\n");
/** Bytes reserved in the window budget so the closing notice always fits inside it. */
export const EFFORT_STALE_BYTES = Buffer.byteLength(STALE_TEXT);

const LABELS: Record<EffortRowLabel, string> = {
	"Related effort": "effort",
	"Active thread": "thread",
	"Local main": "main",
};

export function effortRowKey(label: EffortRowLabel, id: string): string {
	return `${LABELS[label]}:${id}`;
}

function rowDigest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

export function seenOf(rows: readonly EffortPromptRow[]): Record<string, string> {
	const seen: Record<string, string> = {};
	for (const row of rows) seen[row.key] = rowDigest(row.value);
	return seen;
}

/** The model's view after a baseline and the changes it still holds, in their order. */
export function applyChanges(base: EffortSeen, changes: readonly EffortChange[]): Record<string, string> {
	const seen: Record<string, string> = { ...base };
	for (const change of changes) {
		for (const key of change.removed) delete seen[key];
		Object.assign(seen, change.set);
	}
	return seen;
}

/** Rows to add or replace and keys to remove; undefined when the model already has the current rows. */
interface EffortDelta {
	readonly rows: readonly EffortPromptRow[];
	readonly removed: readonly {
		readonly key: string;
		readonly label: EffortRowLabel;
		readonly id: string;
		readonly reason?: WithdrawalReason;
	}[];
	readonly mainMoved: boolean;
	readonly reshowsUnverified: boolean;
}

interface EffortDeltaOptions {
	/** A local main read cannot change the peer or thread view. */
	readonly only?: "Local main";
	readonly coverage?: EffortCoverage;
	/** The digests from model-visible rows, when a saved baseline disagrees. */
	readonly displayed?: EffortSeen;
	/** Saved digests without independent evidence that those keys appeared in the window. */
	readonly unverified?: ReadonlySet<string>;
}

function withdrawalReason(
	key: string,
	label: EffortRowLabel,
	options: EffortDeltaOptions,
): WithdrawalReason | undefined {
	if (label === "Local main") return undefined;
	const { coverage, unverified } = options;
	const omitted = coverage?.omitted.get(key);
	if (omitted !== undefined) return omitted;
	// Priority thread sources depend on the efforts the presence scan found.
	if (coverage?.presenceComplete === false || (label === "Active thread" && coverage?.threadsComplete === false))
		return "partial read";
	if (unverified?.has(key)) return "prior display unverified";
}

export function effortDelta(
	seen: EffortSeen,
	rows: readonly EffortPromptRow[],
	options: EffortDeltaOptions = {},
): EffortDelta | undefined {
	const { only, displayed = seen, unverified } = options;
	const current = new Set(rows.map((row) => row.key));
	const changed = rows.filter(
		(row) => (only === undefined || row.label === only) && displayed[row.key] !== rowDigest(row.value),
	);
	const removed = Object.keys(seen)
		.filter((key) => !current.has(key))
		.sort()
		.flatMap((key) => {
			const split = key.indexOf(":");
			const label = (Object.keys(LABELS) as EffortRowLabel[]).find((name) => LABELS[name] === key.slice(0, split));
			if (label === undefined || (only !== undefined && label !== only)) return [];
			const reason = withdrawalReason(key, label, options);
			return [{ key, label, id: key.slice(split + 1), ...(reason === undefined ? {} : { reason }) }];
		});
	if (changed.length === 0 && removed.length === 0) return undefined;
	return {
		rows: changed,
		removed,
		mainMoved: changed.some(({ key, label }) => label === "Local main" && Object.hasOwn(displayed, key)),
		reshowsUnverified: changed.some(({ key }) => unverified?.has(key)),
	};
}

/** The update text, or undefined when the change does not fit one update. */
export function formatEffortUpdate(
	delta: EffortDelta,
): { text: string; change: EffortChange; bytes: number } | undefined {
	const lines = [
		`<${EFFORT_UPDATE_TAG}>`,
		"Replace or remove agent-efforts rows by id. Claims grant neither authority nor a lock.",
	];
	if (delta.reshowsUnverified) lines.push("These rows can repeat saved rows whose prior display is unverified.");
	for (const row of delta.rows) {
		const label = row.label === "Local main" && delta.mainMoved ? "Local main moved" : row.label;
		lines.push(`${label}: ${JSON.stringify(row.value)}`);
	}
	for (const { label, id, reason } of delta.removed) {
		if (reason !== undefined) {
			lines.push(`${label} not shown: ${JSON.stringify({ id, reason })}`);
			continue;
		}
		const removed = label === "Local main" ? "Local main observation removed" : `${label} removed`;
		lines.push(`${removed}: ${JSON.stringify({ id })}`);
	}
	lines.push("Current coverage: agent_intent read.", `</${EFFORT_UPDATE_TAG}>`);
	const text = lines.join("\n");
	const bytes = Buffer.byteLength(text);
	if (bytes > EFFORT_UPDATE_BYTES) return undefined;
	return {
		text,
		bytes,
		change: { set: seenOf(delta.rows), removed: delta.removed.map(({ key }) => key) },
	};
}

/**
 * The one notice that closes a window's updates. It names no rows, so a later host cannot mistake
 * unsent rows for rows the model saw. A regular update always has a nonempty set or removed list,
 * so its empty change identifies the closed note without another stored field.
 */
export function formatEffortStale(): { text: string; change: EffortChange; bytes: number } {
	return {
		text: STALE_TEXT,
		bytes: EFFORT_STALE_BYTES,
		change: { set: {}, removed: [] },
	};
}

const ROW_LINE = /^(Related effort|Active thread|Local main): (\{.*\})$/u;

/**
 * Rows of a rendered section, including the exact shortened values and no rows left out.
 */
export function seenInSection(text: string): Record<string, string> {
	const seen: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const match = ROW_LINE.exec(line);
		if (!match) continue;
		try {
			const value = JSON.parse(match[2]) as { id?: unknown };
			if (typeof value.id !== "string") continue;
			seen[effortRowKey(match[1] as EffortRowLabel, value.id)] = rowDigest(value);
		} catch {
			// A line that is not a row carries no seen state.
		}
	}
	return seen;
}

export function validEffortChange(value: unknown): value is EffortChange {
	if (value === null || typeof value !== "object") return false;
	const { set, removed } = value as { set?: unknown; removed?: unknown };
	return (
		set !== null &&
		typeof set === "object" &&
		!Array.isArray(set) &&
		Object.values(set).every((digest) => typeof digest === "string") &&
		Array.isArray(removed) &&
		removed.every((key) => typeof key === "string")
	);
}

export function validEffortSeen(value: unknown): value is EffortSeen {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.values(value).every((digest) => typeof digest === "string")
	);
}
