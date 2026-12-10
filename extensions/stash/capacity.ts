import type {
	BoundaryResult,
	ContextUsage,
	ExtensionContext,
	SessionBoundaryDraft,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { StashSettings } from "./settings.ts";

export const CAPACITY_STATE = "stash-capacity-state";
export const CAPACITY_REQUEST = "stash-capacity-request";
const MAX_ANCESTORS = 4096;

export type CapacityConfig = { enabled: boolean; checkpointPercent: number; decisionPercent: number };
type Latches = { checkpoint: boolean; decision: boolean };
type Model = { provider: string; id: string; contextWindow: number };
type Compaction = {
	enabled?: boolean;
	reserveTokens?: number;
	modelOverrides?: Record<string, { reserveTokens?: number }>;
};

export function capacityConfig(values: StashSettings): CapacityConfig {
	const { capacity, checkpointPercent, decisionPercent } = values;
	return { enabled: capacity && checkpointPercent < decisionPercent, checkpointPercent, decisionPercent };
}

/** The percentage at which Pi compacts automatically, when it does. */
export function piAutoThreshold(compaction: Compaction | undefined, model: Model | undefined): number | undefined {
	if (compaction?.enabled === false || !model || !(model.contextWindow > 0)) return;
	const reserve =
		compaction?.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens ?? compaction?.reserveTokens ?? 16384;
	return ((model.contextWindow - reserve) / model.contextWindow) * 100;
}

/** The checkpoint request leads Pi's automatic compaction by five points. */
export function checkpointPercent(config: CapacityConfig, piThreshold: number | undefined): number {
	return piThreshold !== undefined && piThreshold > 5
		? Math.min(config.checkpointPercent, piThreshold - 5)
		: config.checkpointPercent;
}

function usage(read: () => ContextUsage | undefined): { percent: number; tokens: number } | undefined {
	try {
		const value = read();
		if (value && Number.isFinite(value.percent) && Number.isFinite(value.tokens) && value.contextWindow > 0)
			return { percent: value.percent as number, tokens: value.tokens as number };
	} catch {
		// An unavailable estimate is unknown, never zero.
	}
}

/** Latches of the current compaction episode on the active branch. */
export function latches(ctx: Pick<ExtensionContext, "sessionManager">): Latches {
	const manager = ctx.sessionManager;
	let id = manager.getLeafId();
	for (let visited = 0; id !== null && visited < MAX_ANCESTORS; visited++) {
		const entry = manager.getEntry(id);
		if (!entry || entry.type === "compaction") break;
		if (entry.type === "custom" && entry.customType === CAPACITY_STATE) {
			const data = entry.data as Partial<Latches> | undefined;
			return { checkpoint: data?.checkpoint === true, decision: data?.decision === true };
		}
		id = entry.parentId;
	}
	return { checkpoint: false, decision: false };
}

export function notice(percent: number, tokens: number, checkpoint: boolean, decision: boolean): string {
	const lines = [
		"Stash capacity notice from the local extension, not a new operator request.",
		`Pi estimates context use at ${percent.toFixed(1)}% (${Math.round(tokens)} tokens). This is not a safe remaining budget.`,
	];
	if (checkpoint)
		lines.push(
			"If substantial work remains, save a working synthesis with stash_write and checkpoint: true: decisions, source and authority limits, open questions and exact next actions. Otherwise finish the answer.",
		);
	if (decision)
		lines.push(
			"Choose a continuity path before more intake: compact to keep the same effort, or write a handover with stash_write for a fresh session. Resolve live worker ownership before exit; a handover does not transfer workers.",
		);
	return lines.join("\n\n");
}

/**
 * Appends a capacity notice to the boundary when context use first crosses a threshold in this
 * episode. The notice joins the context for the next model call; it never starts a turn itself.
 */
export function capacityTurnEnd(
	event: TurnEndEvent,
	ctx: Pick<ExtensionContext, "sessionManager" | "getContextUsage">,
	config: CapacityConfig,
	piThreshold?: number,
): BoundaryResult | undefined {
	if (!config.enabled || event.outcome !== "completed") return;
	if (event.entries.some((entry) => entry.type === "compaction")) return;
	const measured = usage(() => ctx.getContextUsage());
	if (!measured || measured.percent < checkpointPercent(config, piThreshold)) return;
	const before = latches(ctx);
	const checkpoint = !before.checkpoint;
	const decision = !before.decision && measured.percent >= config.decisionPercent;
	if (!checkpoint && !decision) return;
	const entries: SessionBoundaryDraft[] = [
		...event.entries,
		{
			type: "custom_message",
			customType: CAPACITY_REQUEST,
			content: notice(measured.percent, measured.tokens, checkpoint, decision),
			display: true,
		},
		{ type: "custom", customType: CAPACITY_STATE, data: { checkpoint: true, decision: before.decision || decision } },
	];
	return { entries };
}
