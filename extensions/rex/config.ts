import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@earendil-works/chord/json";
import type { RexBudget } from "./deadline.ts";
import { LUA_LOCALITY, OPEN_CLAIMS, type RexCoreOptions, type RexResult } from "./core.ts";
import { STATUS_TRUST, validateStatusBinding, type RexExecutor, type StatusStore } from "./status.ts";
import {
	initialOwnershipState,
	validateOwnershipState,
	type OwnershipState,
	type OwnershipStore,
} from "./ownership.ts";

function rexResultData(result: RexResult): unknown {
	const { outcome, data } = result;
	if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
	const fields = data as Record<string, unknown>;
	if (outcome === "environment" && typeof fields.luaLocality === "string")
		return { ...fields, luaLocality: fields.luaLocality.replace(`${LUA_LOCALITY} `, "") };
	if (outcome === "owned" && typeof fields.note === "string")
		return {
			...fields,
			note: fields.note.replace(` ${OPEN_CLAIMS}`, ""),
			inheritedRecords: fields.inheritedRecords === 0 ? undefined : fields.inheritedRecords,
		};
	if (outcome === "catalog" && Array.isArray(fields.methods)) {
		const count = fields.methods.length;
		const redundant = (value: unknown) => (value === count ? undefined : value);
		return {
			...fields,
			totalMethods: redundant(fields.totalMethods),
			matchedMethods: redundant(fields.matchedMethods),
			returnedMethods: redundant(fields.returnedMethods),
			omittedMethods: fields.omittedMethods === 0 ? undefined : fields.omittedMethods,
		};
	}
	return data;
}

/** The receipts keep their full structured values; only the text condenses the evidence. */
function rexResultText(result: RexResult): string {
	const { coverage, data: _data, ok, ...receipt } = result;
	const { bounded: _bounded, note, deadline, ...facts } = coverage;
	const qualification = note?.endsWith(STATUS_TRUST) ? note.slice(0, -STATUS_TRUST.length).trimEnd() : note;
	const incomplete = coverage.truncated || coverage.dataOmitted || coverage.omittedRecordRefs;
	const count = result.records?.length;
	const redundant = (value: number | undefined) => (value === count ? undefined : value);
	return JSON.stringify({
		...receipt,
		ok: ok ? undefined : false,
		data: rexResultData(result),
		coverage: incomplete
			? qualification
				? `incomplete: ${qualification}`
				: "incomplete"
			: qualification || "complete",
		...facts,
		deadline: deadline && (ok && !deadline.overrunMs ? { ...deadline, elapsedMs: undefined } : deadline),
		totalRecords: redundant(coverage.totalRecords),
		returnedRecords: redundant(coverage.returnedRecords),
		omittedRecords: coverage.omittedRecords || undefined,
		dataOmitted: coverage.dataOmitted || undefined,
		emittedRecordRefs: redundant(coverage.emittedRecordRefs),
	});
}

/** A wait whose budget ended without the condition is a normal ending, not a tool error: terminal work continues. */
export function resultChannels(result: RexResult): {
	content: Array<{ type: "text"; text: string }>;
	structuredContent: JsonValue;
	isError: boolean;
	details: { outcome: string; effects: string };
} {
	return {
		content: [{ type: "text", text: rexResultText(result) }],
		structuredContent: JSON.parse(JSON.stringify(result)) as JsonValue,
		isError: !result.ok && result.outcome !== "not_observed",
		details: { outcome: result.outcome, effects: result.effects.state },
	};
}

export interface RexAdapterOptions {
	createCore?: (options: RexCoreOptions) => RexExecutor;
}

/** Live invocation identity ends only after the owning tool finishes its cleanup. */
export function liveCalls(): {
	enter(ownerId: string, callId: string): () => void;
	isCallActive(ownerId: string, callId: string): boolean;
	drain(): Promise<void>;
} {
	const owners = new Map<string, Map<string, number>>();
	const waiters = new Set<() => void>();
	return {
		enter: (ownerId, callId) => {
			const calls = owners.get(ownerId) ?? new Map<string, number>();
			owners.set(ownerId, calls);
			calls.set(callId, (calls.get(callId) ?? 0) + 1);
			let released = false;
			return () => {
				if (released) return;
				released = true;
				const count = calls.get(callId) ?? 0;
				if (count > 1) calls.set(callId, count - 1);
				else calls.delete(callId);
				if (calls.size === 0) owners.delete(ownerId);
				if (owners.size === 0) {
					for (const resolve of waiters) resolve();
					waiters.clear();
				}
			};
		},
		isCallActive: (ownerId, callId) => owners.get(ownerId)?.has(callId) ?? false,
		drain: () =>
			owners.size === 0
				? Promise.resolve()
				: new Promise<void>((resolve) => {
						waiters.add(resolve);
					}),
	};
}

/** Serialise a complete read/change/write operation, not only the final write. */
export function serialiseOwners(): <T>(owner: string, action: () => Promise<T>) => Promise<T> {
	const tails = new Map<string, Promise<unknown>>();
	return async <T>(owner: string, action: () => Promise<T>): Promise<T> => {
		const previous = tails.get(owner) ?? Promise.resolve();
		const current = previous.catch(() => undefined).then(action);
		tails.set(owner, current);
		try {
			return await current;
		} finally {
			if (tails.get(owner) === current) tails.delete(owner);
		}
	};
}

export function ordinaryStatusStore(
	pi: Pick<ExtensionAPI, "appendEntry">,
	ctx: Pick<ExtensionContext, "sessionManager">,
	serialise: ReturnType<typeof serialiseOwners>,
	signal?: AbortSignal,
	budget?: RexBudget,
): StatusStore {
	const ownerId = ordinaryOwner(ctx);
	const check = () => {
		if (ordinaryOwner(ctx) !== ownerId) throw new Error("The Rex caller changed sessions.");
	};
	return {
		read: async () => {
			budget?.check("resolve");
			check();
			const entries = ctx.sessionManager.getEntries();
			for (let index = entries.length - 1; index >= 0; index--) {
				const entry = entries[index];
				if (entry.type !== "custom" || entry.customType !== "rex.status") continue;
				const data = entry.data as { ownerId?: unknown; binding?: unknown } | undefined;
				if (data?.ownerId === ownerId) return validateStatusBinding(data.binding, ownerId);
			}
			return undefined;
		},
		write: (binding) =>
			serialise(ownerId, async () => {
				if (signal?.aborted) throw new Error("The status call was cancelled before state write.");
				budget?.check("effect");
				check();
				pi.appendEntry("rex.status", { ownerId, binding: validateStatusBinding(binding, ownerId) ?? null });
			}),
	};
}

export function ordinaryOwner(ctx: Pick<ExtensionContext, "sessionManager">): string {
	return `ordinary:${ctx.sessionManager.getSessionId()}`;
}

/** Session entries retain claims without placing them in model context. */
export function ordinaryOwnershipStore(
	pi: Pick<ExtensionAPI, "appendEntry">,
	ctx: Pick<ExtensionContext, "sessionManager">,
	maxRecords: number,
	serialise: ReturnType<typeof serialiseOwners>,
	budget?: RexBudget,
): OwnershipStore {
	const owner = ordinaryOwner(ctx);
	const assertOwner = (ownerId: string) => {
		if (ownerId !== owner || ordinaryOwner(ctx) !== owner)
			throw new Error("The Rex caller changed sessions. Reconcile in the original session.");
	};
	const read = async (ownerId: string, phase: "work" | "finalise" = "work"): Promise<OwnershipState> => {
		budget?.check(phase === "finalise" ? "finalise" : "resolve");
		assertOwner(ownerId);
		const entries = ctx.sessionManager.getEntries();
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (entry.type !== "custom" || entry.customType !== "rex.ownership") continue;
			const data = entry.data as { ownerId?: unknown; state?: unknown } | undefined;
			if (data?.ownerId === owner) {
				const state = validateOwnershipState(data.state, maxRecords);
				if (state.records.some((record) => record.ownerId !== owner))
					throw new Error("Rex ownership records belong to another caller.");
				return state;
			}
		}
		return initialOwnershipState();
	};
	const checkWrite = (phase: "work" | "finalise") => budget?.check(phase === "finalise" ? "finalise" : "effect");
	return {
		read,
		update: (ownerId, change, phase) =>
			serialise(ownerId, async () => {
				checkWrite(phase);
				const state = validateOwnershipState(change(await read(ownerId, phase)), maxRecords);
				assertOwner(ownerId);
				if (state.records.some((record) => record.ownerId !== ownerId))
					throw new Error("Rex ownership records belong to another caller.");
				if (state.records.some((record) => record.phase === "pending") && ctx.sessionManager.getSessionFile()) {
					const admitted = ctx.sessionManager
						.getEntries()
						.some(
							(entry) =>
								entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"),
						);
					if (!admitted) throw new Error("A persistent Rex effect requires an admitted user or assistant message.");
				}
				checkWrite(phase);
				pi.appendEntry("rex.ownership", { ownerId, state });
				return state;
			}),
	};
}
