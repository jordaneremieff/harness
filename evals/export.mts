import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseParticipant } from "./core.mts";
import type { SetName } from "./expectation.mts";
import { boundedMeanInterval } from "./interval.mts";

interface Count {
	worlds: number;
	used: number;
	missing: number;
}
const routeKeys = ["feature", "by-hand", "mixed", "none", "unknown"] as const;
type Routes = Record<(typeof routeKeys)[number], number>;
interface Reach {
	observed: number;
	present: number;
}

interface Totals {
	attempted: number;
	scheduled: number;
	observedOutcomes: number;
	passes: number;
	costPerSuccess: number | null;
	tokens: number | null;
	cost: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	reach: Reach;
	routes: Routes;
}

export interface Group extends Totals {
	expectation: string;
	participant: string;
	uptake: { required: Count; control: Count };
}
export interface ExportInput {
	commit: string;
	set: string;
	split: SetName;
	variant: string | null;
	versions: Record<string, string>;
	baseline: readonly Group[];
	removed?: readonly Group[];
	noise?: readonly Group[];
}

type Arm = "baseline" | "removed" | "noise";
type Row = Group & { arm: Arm; expectationVersion: string };
type TrialExport = Pick<ExportInput, "commit" | "set" | "split" | "variant"> & { version: 2; rows: Row[] };
type Interval = [number, number];
const sha256 = /^[a-f0-9]{64}$/u;

function invalid(): never {
	throw new Error("Invalid synthetic trial export");
}

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length)
		return invalid();
	if (!keys.every((key) => Object.hasOwn(value, key))) return invalid();
	return value as Record<string, unknown>;
}

function checkedString(value: unknown, pattern: RegExp): string {
	return typeof value === "string" && value.trim() === value && pattern.test(value) ? value : invalid();
}

function nonnegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : invalid();
}

function integer(value: unknown): number {
	const number = nonnegative(value);
	return Number.isSafeInteger(number) ? number : invalid();
}

function nullable(value: unknown, check: (v: unknown) => number): number | null {
	return value === null ? null : check(value);
}

function count(value: unknown): Count {
	const raw = fields(value, ["worlds", "used", "missing"]);
	const worlds = integer(raw.worlds);
	const used = integer(raw.used);
	const missing = integer(raw.missing);
	if (used > worlds - missing) return invalid();
	return { worlds, used, missing };
}

const totalKeys = [
	"attempted",
	"scheduled",
	"observedOutcomes",
	"passes",
	"costPerSuccess",
	"tokens",
	"cost",
	"cacheRead",
	"cacheWrite",
	"reach",
	"routes",
] as const satisfies readonly (keyof Totals)[];

function projectRoutes(routes: Routes): Routes {
	return {
		feature: integer(routes.feature),
		"by-hand": integer(routes["by-hand"]),
		mixed: integer(routes.mixed),
		none: integer(routes.none),
		unknown: integer(routes.unknown),
	};
}

function projectTotals(group: Totals): Totals {
	const { observed, present } = group.reach;
	return {
		attempted: integer(group.attempted),
		scheduled: integer(group.scheduled),
		observedOutcomes: integer(group.observedOutcomes),
		passes: integer(group.passes),
		costPerSuccess: nullable(group.costPerSuccess, nonnegative),
		cost: nullable(group.cost, nonnegative),
		tokens: nullable(group.tokens, integer),
		cacheRead: nullable(group.cacheRead, integer),
		cacheWrite: nullable(group.cacheWrite, integer),
		reach: { observed: integer(observed), present: integer(present) },
		routes: projectRoutes(group.routes),
	};
}

function checkDenominators(t: Totals, required: Count, control: Count): void {
	if (
		t.attempted > t.scheduled ||
		t.observedOutcomes > t.attempted ||
		t.passes > t.observedOutcomes ||
		(t.passes === 0 && t.costPerSuccess !== null) ||
		required.worlds > t.scheduled - control.worlds ||
		required.worlds - required.missing > t.attempted - (control.worlds - control.missing)
	)
		invalid();
	const worlds = required.worlds + control.worlds;
	if (t.reach.present > t.reach.observed || t.reach.observed > Math.min(worlds, t.attempted)) invalid();
	if (routeKeys.reduce((n, key) => n + t.routes[key], 0) !== worlds) invalid();
}

function row(value: unknown): Row {
	const { arm, expectation, expectationVersion, participant, uptake, ...rest } = fields(value, [
		"arm",
		"expectation",
		"expectationVersion",
		"participant",
		"uptake",
		...totalKeys,
	]);
	if (arm !== "baseline" && arm !== "removed" && arm !== "noise") return invalid();
	const { required, control } = fields(uptake, ["required", "control"]);
	const counts = { required: count(required), control: count(control) };
	fields(rest.reach, ["observed", "present"]);
	fields(rest.routes, routeKeys);
	const totals = projectTotals(rest as unknown as Totals);
	checkDenominators(totals, counts.required, counts.control);
	return {
		arm,
		expectation: checkedString(expectation, sha256),
		expectationVersion: checkedString(expectationVersion, sha256),
		participant: checkedString(participant, sha256),
		uptake: counts,
		...totals,
	};
}

function label({ arm, expectation, participant }: Row) {
	return { arm, expectation, participant };
}

function key(r: Row): string {
	return `${r.arm}/${r.expectation}/${r.participant}`;
}

function parse(value: unknown): TrialExport {
	const { commit, set, split, variant, version, rows } = fields(value, [
		"commit",
		"set",
		"split",
		"variant",
		"version",
		"rows",
	]);
	if (version !== 2 || !Array.isArray(rows)) return invalid();
	if (split !== "optimisation" && split !== "acceptance" && split !== "confirmation") return invalid();
	const sorted = rows.map(row).sort((a, b) => (key(a) < key(b) ? -1 : Number(key(a) !== key(b))));
	if (sorted.some((r, i) => (r.arm !== "baseline" && variant === null) || (i > 0 && key(r) === key(sorted[i - 1]))))
		return invalid();
	const versions = new Map<string, string>();
	for (const r of sorted) {
		if ((versions.get(r.expectation) ?? r.expectationVersion) !== r.expectationVersion) return invalid();
		versions.set(r.expectation, r.expectationVersion);
	}
	return {
		version,
		split,
		rows: sorted,
		commit: checkedString(commit, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),
		set: checkedString(set, sha256),
		variant: variant === null ? null : checkedString(variant, sha256),
	};
}

function projectCount({ worlds, used, missing }: Count): Count {
	return { worlds, used, missing };
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function participantDigest(id: string): string {
	try {
		return digest(parseParticipant(id).id);
	} catch {
		return invalid();
	}
}

function project(groups: readonly Group[], arm: Arm, versions: Record<string, string>): Row[] {
	return groups.map((group) => {
		const { expectation, participant, uptake } = group;
		if (!Object.hasOwn(versions, expectation)) return invalid();
		return {
			arm,
			expectation: digest(checkedString(expectation, /^[a-z][a-z0-9-]{0,63}$/u)),
			expectationVersion: checkedString(versions[expectation], sha256),
			participant: participantDigest(participant),
			uptake: { required: projectCount(uptake.required), control: projectCount(uptake.control) },
			...projectTotals(group),
		};
	});
}

function canonical(value: unknown): string {
	return `${JSON.stringify(value, (_key, entry) =>
		entry && typeof entry === "object" && !Array.isArray(entry)
			? Object.fromEntries(
					Object.keys(entry)
						.sort()
						.map((key) => [key, entry[key]]),
				)
			: entry,
	)}\n`;
}

/** The trial caller must verify it measured the clean checkout named by commit. */
export function writeExport(path: string, input: ExportInput): void {
	const { commit, set, split, variant, versions, baseline, removed = [], noise = [] } = input;
	const data = canonical(
		parse({
			commit,
			set,
			split,
			variant,
			version: 2,
			rows: [
				...project(baseline, "baseline", versions),
				...project(removed, "removed", versions),
				...project(noise, "noise", versions),
			],
		}),
	);
	const parent = dirname(path);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	const temporary = mkdtempSync(join(parent, ".eval-export-"));
	try {
		const staged = join(temporary, "data");
		writeFileSync(staged, data, { mode: 0o600 });
		try {
			linkSync(staged, path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (!lstatSync(path).isFile() || !readFileSync(path).equals(Buffer.from(data))) {
				throw new Error("Refusing to replace a different trial export");
			}
		}
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
}

function read(path: string): TrialExport {
	try {
		return parse(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return invalid();
	}
}

function rates({ worlds, used, missing }: Count) {
	const observed = worlds - missing;
	const bounds: Interval = worlds ? [used / worlds, (used + missing) / worlds] : [0, 1];
	return {
		observed: observed ? used / observed : null,
		bounds,
		interval: boundedMeanInterval(worlds, ...bounds, 0.025),
	};
}

function subtract([leftLo, leftHi]: Interval, [rightLo, rightHi]: Interval): Interval {
	return [rightLo - leftHi, rightHi - leftLo];
}

function difference(left: Count, right: Count) {
	const a = rates(left);
	const b = rates(right);
	return {
		left,
		right,
		observed: a.observed === null || b.observed === null ? null : b.observed - a.observed,
		missingBounds: subtract(a.bounds, b.bounds),
		interval95: subtract(a.interval, b.interval),
	};
}

function measures({ expectationVersion, uptake, ...row }: Row) {
	return { expectationVersion, uptake, ...projectTotals(row) };
}

/** Compare aggregate rates, not per-world paired observations. Intervals are per row. */
export function compareExports(leftPath: string, rightPath: string) {
	const left = read(leftPath);
	const right = read(rightPath);
	if (left.set !== right.set || left.split !== right.split || left.variant !== right.variant) {
		throw new Error("Trial export contexts differ");
	}
	const earlier = new Map(left.rows.map((r) => [key(r), r]));
	const later = new Map(right.rows.map((r) => [key(r), r]));
	const keys = [...new Set([...earlier.keys(), ...later.keys()])].sort();
	const rows = keys.map((id) => {
		const a = earlier.get(id);
		const b = later.get(id);
		if (!a && b) return { ...label(b), status: "right-only" as const, right: measures(b) };
		if (!b && a) return { ...label(a), status: "left-only" as const, left: measures(a) };
		if (!a || !b) return invalid();
		const raw = { ...label(a), left: measures(a), right: measures(b) };
		if (a.expectationVersion !== b.expectationVersion) return { ...raw, status: "version-changed" as const };
		return {
			...raw,
			status: "matched" as const,
			use: difference(a.uptake.required, b.uptake.required),
			overuse: difference(a.uptake.control, b.uptake.control),
		};
	});
	return {
		leftCommit: left.commit,
		rightCommit: right.commit,
		set: left.set,
		split: left.split,
		variant: left.variant,
		rows,
	};
}
