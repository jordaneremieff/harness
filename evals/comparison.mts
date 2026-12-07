import { readSealedDigest, sealMonth } from "./digest.mts";
import { compareExports, expectationDigest, readTrialExport } from "./export.mts";

const SYNTHETIC_UNIT = "first eligible assistant batch in the first repetition per synthetic world";
const limits = [
	"The two units and populations differ. Bands are neither exact counts nor statistical intervals.",
	"The seal's analysis commit does not identify the revision used by real sessions.",
	"Participant IDs and cohort labels do not identify corresponding groups.",
	"No evidence of opportunity, appropriateness, delivery, or individual session behaviour.",
];

type Trial = ReturnType<typeof readTrialExport>;
type Seal = NonNullable<Awaited<ReturnType<typeof readSealedDigest>>["seal"]>;

function groupBy<T>(rows: readonly T[], key: (row: T) => string) {
	const grouped = new Map<string, T[]>();
	for (const row of rows) {
		const id = key(row);
		const group = grouped.get(id);
		if (group) group.push(row);
		else grouped.set(id, [row]);
	}
	return grouped;
}

function bands(row: Seal["rows"][number]) {
	const check = "candidates" in row ? "candidates" : "passes";
	const marked = "candidates" in row ? row.candidates : row.passes;
	return {
		cohort: row.cohort,
		events: row.events ?? "unknown",
		check,
		marked: marked ?? "unknown",
		unresolved: "unknown",
		status: row.events === null || marked === null ? "suppressed" : "released",
	};
}

type Band = ReturnType<typeof bands>;
type Structural = NonNullable<Trial["rows"][number]["structural"]>;
type Synthetic = { arm: string; participant: string; counts: Structural | null; sameDeclaration: boolean };

function rowStatus(seal: Seal | null, symbol: string | undefined, synthetic: Synthetic[], field: Band[]) {
	if (seal === null) return "field-unavailable";
	if (symbol === undefined) return "no-field-row";
	if (!synthetic.some((group) => group.counts !== null)) return "no-synthetic-counts";
	if (!synthetic.some((group) => group.sameDeclaration)) return "declaration-not-matched";
	const scored = synthetic.some(
		({ sameDeclaration, counts }) => sameDeclaration && counts && counts.eligible > counts.unknown,
	);
	if (!scored) return "no-synthetic-checks";
	return field.some((r) => r.status === "released") ? "comparable" : "field-suppressed";
}

function observable(seal: Seal | null, cohorts: Map<string, Seal["rows"]>, expectation: string, rows: Trial["rows"]) {
	const declared = new Map(Object.keys(seal?.declarations ?? {}).map((symbol) => [expectationDigest(symbol), symbol]));
	const symbol = declared.get(expectation);
	const source = symbol === undefined ? undefined : seal?.declarations[symbol];
	const synthetic: Synthetic[] = rows.map(({ arm, participant, structural, structuralSource }) => ({
		arm,
		participant,
		counts: structural ?? null,
		sameDeclaration: source !== undefined && structuralSource === source,
	}));
	const bound = synthetic.some((group) => group.sameDeclaration);
	const field: Band[] = bound && symbol !== undefined ? (cohorts.get(symbol) ?? []).map(bands) : [];
	const status = rowStatus(seal, symbol, synthetic, field);
	return { expectation, ...(symbol === undefined ? {} : { symbol }), status, synthetic, field };
}

function observables(trial: Trial, seal: Seal | null) {
	const groups = groupBy(trial.rows, (row) => row.expectation);
	const cohorts = groupBy(seal?.rows ?? [], (row) => row.symbol);
	return [...groups].map(([expectation, rows]) => observable(seal, cohorts, expectation, rows));
}

export async function compareEvidence(left: string, right: string, evidenceRoot: () => string) {
	const hasLeftSeal = sealMonth(left) !== undefined;
	const hasRightSeal = sealMonth(right) !== undefined;
	if (!hasLeftSeal && !hasRightSeal) return compareExports(left, right);
	if (hasLeftSeal && hasRightSeal) throw new Error("Compare one field seal with one synthetic trial export");
	const { period, seal, reason } = await readSealedDigest(hasLeftSeal ? left : right, evidenceRoot());
	const trial = readTrialExport(hasLeftSeal ? right : left);
	const sameCommit = seal?.commit === trial.commit;
	const rows = observables(trial, sameCommit ? seal : null);
	const comparable = rows.some((row) => row.status === "comparable");
	return {
		mode: "field",
		status: comparable ? "comparable" : "not-comparable",
		reason: reason ?? (!sameCommit ? "analysis-commit-differs" : comparable ? null : "no-comparable-observable"),
		synthetic: {
			analysisCommit: trial.commit,
			split: trial.split,
			set: trial.set,
			variant: trial.variant,
			unit: SYNTHETIC_UNIT,
		},
		field: {
			...period,
			analysisCommit: seal?.commit ?? null,
			unit: seal?.unit ?? null,
			applicability: "unknown",
			reach: "unknown",
		},
		limits,
		rows,
	};
}
