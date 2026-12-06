/**
 * Request and answer shapes of the policy panel's native route. The attached terminal transports
 * them as opaque JSON through the `policy` contribution command (docs/conventions/operator-panels.md).
 * Map-backed registry values cross the wire as entry arrays and are rebuilt by the reader.
 */

import type { NamedData } from "./data.ts";
import type { PendingProposal, RuleSnapshot, RuleStoreHealth } from "./local-rules.ts";
import type { ActivityReadResult, RuleFireSummary } from "./panel.ts";
import type { RuleMatchContext, RuleRecord } from "./rule.ts";

export type PolicyPanelRequest =
	| { op: "load" }
	| { op: "refresh" }
	| { op: "inspect"; view: "state" | "explain"; id?: string }
	| { op: "data"; args: string };

export interface SerializedSnapshot {
	records: Array<[string, RuleRecord]>;
	pending: PendingProposal[];
	data: Array<[string, NamedData]>;
	health: RuleStoreHealth;
}

export interface SerializedFireSummary {
	fires: Array<[string, number]>;
	firesByModel: Array<[string, Array<[string | null, number]>]>;
	partial: boolean;
}

export type PolicyPanelAnswer =
	| {
			op: "load";
			snapshot: SerializedSnapshot;
			fireSummary: SerializedFireSummary;
			activity: ActivityReadResult;
			scope: RuleMatchContext;
	  }
	| { op: "refresh"; snapshot: SerializedSnapshot }
	| { op: "inspect"; text: string; snapshot: SerializedSnapshot }
	| { op: "data"; outcome: string; snapshot: SerializedSnapshot };

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const identity = (value: unknown): value is string => typeof value === "string" && ID.test(value);
function explanationId(value: unknown): value is string {
	if (typeof value !== "string" || !value.startsWith("call:")) return identity(value);
	const callId = value.slice(5);
	return callId.length > 0 && callId.length <= 256 && !/\p{Cc}/u.test(callId);
}
const readers: Record<string, (value: Record<string, unknown>) => PolicyPanelRequest> = {
	load: () => ({ op: "load" }),
	refresh: () => ({ op: "refresh" }),
	inspect(value) {
		if (value.view !== "state" && value.view !== "explain")
			throw new Error("policy inspect needs the view state or explain");
		if (value.view === "explain" && !explanationId(value.id)) throw new Error("policy explain needs a rule or call id");
		return { op: "inspect", view: value.view, ...(value.id === undefined ? {} : { id: String(value.id) }) };
	},
	data(value) {
		const verb = typeof value.args === "string" ? value.args.trim().split(/\s+/u)[0] : undefined;
		if (typeof value.args !== "string" || (verb !== "list" && verb !== "show"))
			throw new Error("policy panel data accepts list or show. Ask an agent in chat to change policy.");
		return { op: "data", args: value.args };
	},
};

/** Reject anything outside the finite request union before the native runtime runs. */
export function readPanelRequest(value: unknown): PolicyPanelRequest {
	if (!record(value) || typeof value.op !== "string") throw new Error("policy panel request must name an op");
	const reader = Object.hasOwn(readers, value.op) ? readers[value.op] : undefined;
	if (!reader)
		throw new Error(`policy panel request op ${value.op} is not supported. Ask an agent in chat to change policy.`);
	return reader(value);
}

export function serializeSnapshot(snapshot: RuleSnapshot): SerializedSnapshot {
	return {
		records: [...snapshot.records.entries()],
		pending: snapshot.pending,
		data: [...snapshot.data.entries()],
		health: snapshot.health,
	};
}

export function deserializeSnapshot(value: SerializedSnapshot): RuleSnapshot {
	return { records: new Map(value.records), pending: value.pending, data: new Map(value.data), health: value.health };
}

export function serializeFireSummary(summary: RuleFireSummary): SerializedFireSummary {
	return {
		fires: [...summary.fires.entries()],
		firesByModel: [...summary.firesByModel.entries()].map(([id, models]) => [id, [...models.entries()]]),
		partial: summary.partial,
	};
}

export function deserializeFireSummary(value: SerializedFireSummary): RuleFireSummary {
	return {
		fires: new Map(value.fires),
		firesByModel: new Map(value.firesByModel.map(([id, models]) => [id, new Map(models)])),
		partial: value.partial,
	};
}

function serializedSnapshot(value: unknown): value is SerializedSnapshot {
	return (
		record(value) &&
		Array.isArray(value.records) &&
		Array.isArray(value.pending) &&
		Array.isArray(value.data) &&
		record(value.health) &&
		typeof value.health.status === "string"
	);
}

function serializedFires(value: unknown): value is SerializedFireSummary {
	return (
		record(value) &&
		Array.isArray(value.fires) &&
		Array.isArray(value.firesByModel) &&
		typeof value.partial === "boolean"
	);
}

function readLoadAnswer(value: Record<string, unknown>, snapshot: SerializedSnapshot): PolicyPanelAnswer {
	if (
		!serializedFires(value.fireSummary) ||
		!record(value.activity) ||
		!Array.isArray(value.activity.records) ||
		!record(value.scope) ||
		typeof value.scope.cwd !== "string"
	)
		throw new Error("the host answered an unreadable policy view");
	return {
		op: "load",
		snapshot,
		fireSummary: value.fireSummary,
		activity: value.activity as unknown as ActivityReadResult,
		scope: value.scope as unknown as RuleMatchContext,
	};
}

/** A malformed answer is an error the panel shows, never an empty registry. */
export function readPanelAnswer(request: PolicyPanelRequest, value: unknown): PolicyPanelAnswer {
	if (!record(value) || value.op !== request.op) throw new Error("the host answered a different policy request");
	if (!serializedSnapshot(value.snapshot)) throw new Error("the host answered an unreadable policy snapshot");
	if (request.op === "load") return readLoadAnswer(value, value.snapshot);
	if (request.op === "refresh") return { op: "refresh", snapshot: value.snapshot };
	if (request.op === "inspect") {
		if (typeof value.text !== "string") throw new Error("the host answered an unreadable inspection");
		return { op: "inspect", text: value.text, snapshot: value.snapshot };
	}
	if (typeof value.outcome !== "string") throw new Error("the host answered an unreadable policy outcome");
	return { op: request.op, outcome: value.outcome, snapshot: value.snapshot };
}
