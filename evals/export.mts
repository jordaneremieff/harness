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
export interface Group {
	expectation: string;
	participant: string;
	uptake: { required: Count; control: Count };
	tokens: number | null;
	cost: number | null;
}
export interface ExportInput {
	commit: string;
	set: string;
	split: SetName;
	variant: string | null;
	baseline: readonly Group[];
	removed?: readonly Group[];
}

type Arm = "baseline" | "removed";
type Row = Group & { arm: Arm };
type TrialExport = Pick<ExportInput, "commit" | "set" | "split" | "variant"> & { version: 1; rows: Row[] };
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

function count(value: unknown): Count {
	const raw = fields(value, ["worlds", "used", "missing"]);
	const worlds = nonnegative(raw.worlds);
	const used = nonnegative(raw.used);
	const missing = nonnegative(raw.missing);
	if (![worlds, used, missing].every(Number.isSafeInteger) || used > worlds - missing) return invalid();
	return { worlds, used, missing };
}

function row(value: unknown): Row {
	const { arm, expectation, participant, uptake, tokens, cost } = fields(value, [
		"arm",
		"expectation",
		"participant",
		"uptake",
		"tokens",
		"cost",
	]);
	if (arm !== "baseline" && arm !== "removed") return invalid();
	const { required, control } = fields(uptake, ["required", "control"]);
	return {
		arm,
		expectation: checkedString(expectation, /^[a-z][a-z0-9-]{0,63}$/u),
		participant: checkedString(participant, sha256),
		uptake: { required: count(required), control: count(control) },
		tokens: tokens === null ? null : nonnegative(tokens),
		cost: cost === null ? null : nonnegative(cost),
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
	if (version !== 1 || !Array.isArray(rows)) return invalid();
	if (split !== "optimisation" && split !== "acceptance" && split !== "confirmation") return invalid();
	const sorted = rows.map(row).sort((a, b) => (key(a) < key(b) ? -1 : Number(key(a) !== key(b))));
	if (sorted.some((r, i) => (r.arm === "removed" && variant === null) || (i > 0 && key(r) === key(sorted[i - 1]))))
		return invalid();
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

function participantDigest(id: string): string {
	try {
		return createHash("sha256").update(parseParticipant(id).id).digest("hex");
	} catch {
		return invalid();
	}
}

function project(groups: readonly Group[], arm: Arm) {
	return groups.map(({ expectation, participant, uptake, tokens, cost }) => ({
		arm,
		expectation,
		tokens,
		cost,
		participant: participantDigest(participant),
		uptake: { required: projectCount(uptake.required), control: projectCount(uptake.control) },
	}));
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
export function writeExport(path: string, { commit, set, split, variant, baseline, removed = [] }: ExportInput): void {
	const data = canonical(
		parse({
			commit,
			set,
			split,
			variant,
			version: 1,
			rows: [...project(baseline, "baseline"), ...project(removed, "removed")],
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
		if (!a && b) return { ...label(b), status: "right-only" as const };
		if (!b && a) return { ...label(a), status: "left-only" as const };
		if (!a || !b) return invalid();
		return {
			...label(a),
			status: "matched" as const,
			use: difference(a.uptake.required, b.uptake.required),
			overuse: difference(a.uptake.control, b.uptake.control),
			cost: { left: a.cost, right: b.cost },
			tokens: { left: a.tokens, right: b.tokens },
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
