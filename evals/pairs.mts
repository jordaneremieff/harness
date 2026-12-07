import type { Need } from "./expectation.mts";
import { boundedMeanInterval } from "./interval.mts";

export interface PairRow {
	world: string;
	family: string;
	need: Need;
	repetition: number;
	baseline: boolean | null;
	removed: boolean | null;
}

function counts(worlds: readonly string[], rows: ReadonlyMap<string, PairRow>) {
	let paired = 0;
	let baselineUses = 0;
	let removedUses = 0;
	for (const world of worlds) {
		const row = rows.get(world);
		if (typeof row?.baseline !== "boolean" || typeof row.removed !== "boolean") continue;
		paired++;
		baselineUses += Number(row.baseline);
		removedUses += Number(row.removed);
	}
	return { worlds: worlds.length, paired, missing: worlds.length - paired, baselineUses, removedUses };
}

/**
 * One fixed final look. Supply every planned world, even if neither arm ran.
 * Each family must represent one distinct, caller-verified model family and one participant.
 * Fresh worlds must execute independently; families on the same worlds need not be independent.
 */
export function summarisePairs(
	rows: readonly PairRow[],
	families: readonly string[],
	margin: number,
	alpha: number,
	minControlWorlds: number,
) {
	const byFamily = new Map(families.map((family) => [family, new Map<string, PairRow>()]));
	if (!families.length || byFamily.has("") || byFamily.size !== families.length)
		throw new Error("Invalid declared families");
	if (
		!(margin > 0 && margin < 1) ||
		!(alpha > 0 && alpha < 1) ||
		!Number.isSafeInteger(minControlWorlds) ||
		minControlWorlds < 1
	) {
		throw new Error("Invalid contrast parameters");
	}
	const needs = new Map<string, Need>();
	for (const row of rows) {
		if (row.repetition !== 1) continue;
		const group = byFamily.get(row.family);
		const need = needs.get(row.world);
		if (!group || !row.world || (need !== undefined && need !== row.need) || group.has(row.world)) {
			throw new Error("Duplicate or inconsistent first pair");
		}
		group.set(row.world, row);
		needs.set(row.world, row.need);
	}
	const worlds = { act: [] as string[], abstain: [] as string[] };
	for (const [world, need] of needs) worlds[need].push(world);
	const alphaPerFamily = alpha / families.length;
	const reports = [...byFamily].map(([family, group]) => {
		const act = counts(worlds.act, group);
		const abstain = counts(worlds.abstain, group);
		const n = act.worlds;
		const scale = 2 * (n || 1);
		const centre = n + act.baselineUses - act.removedUses;
		const [lo, hi] = boundedMeanInterval(
			n,
			(centre - act.missing) / scale,
			(centre + act.missing) / scale,
			alphaPerFamily,
		);
		const interval: [number, number] = [2 * lo - 1, 2 * hi - 1];
		const controls =
			abstain.paired >= minControlWorlds && abstain.missing === 0 && abstain.baselineUses + abstain.removedUses === 0;
		return { family, act, abstain, interval, controls };
	});
	const equivalent =
		reports.length >= 2 &&
		reports.every(
			({ act, controls, interval: [lo, hi] }) =>
				controls && act.missing === 0 && act.baselineUses > 0 && act.removedUses > 0 && lo > -margin && hi < margin,
		);
	return {
		alpha,
		alphaPerFamily,
		margin,
		minControlWorlds,
		equivalent,
		families: reports.map((report) => {
			const [lo, hi] = report.interval;
			const effect = lo > margin ? "helps" : hi < -margin ? "hurts" : equivalent ? "equivalent" : "inconclusive";
			return { ...report, effect };
		}),
	};
}
