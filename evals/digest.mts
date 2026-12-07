import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Expectation } from "./expectation.mts";
import { cohortLabels, fieldManifest, fieldPeriod, type FieldReport, type FieldRow, fieldRows } from "./field.mts";

const SCHEMA = "harness-field-structural-v3";
const UNBOUND = "harness-field-structural-v2";
const UNKNOWN = "unknown";
const UNIT = "first retained structural match per symbol, session and cohort; not appropriateness or opportunity";
const PRIVACY = "No formal privacy guarantee";
const BANDS = ["5-14", "15-24", "25-49", "50-99", "100+"] as const;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SYMBOL = /^[a-z][a-z0-9-]{0,63}$/;
const IDENTITY = /^[a-f0-9]{64}$/;
const COST_UNIT = "session counts by recorded response USD: (0, 0.10) and [0.10, infinity)";
const enough = (n: number) => n >= 5;
const supported = (n: number) => n === 0 || enough(n);
const sum = (n: number[]) => n.reduce((a, b) => a + b, 0);
function bucket(n: number) {
	return enough(n) ? BANDS[[15, 25, 50, 100].filter((edge) => n >= edge).length] : null;
}

function release(row: FieldRow, category: Expectation["category"]) {
	const j = row.joint;
	const counts = [sum(j.slice(0, 3)), sum(j.slice(3, 6)), sum(j.slice(6, 9))];
	const total = sum(counts);
	const events = enough(row.population - total) ? bucket(total) : null;
	const passes = events && enough(counts[0]) && supported(counts[2]) ? bucket(counts[1]) : null;
	const base = { symbol: row.symbol, cohort: row.cohort, events };
	if (category === "workaround") return { ...base, candidates: passes };
	const costs = [0, 1, 2].map((i) => j[i] + j[i + 3] + j[i + 6]);
	// When checks and cost appear together, suppress sparse intersections as well as sparse margins.
	const priceVisible =
		events && enough(costs[0]) && enough(costs[1]) && supported(costs[2]) && (!passes || j.every(supported));
	return { ...base, passes, costUsd: priceVisible ? [bucket(costs[0]), bucket(costs[1])] : null };
}

export interface DigestOptions {
	/** Trusted, canonical runner store, independent of Git revision and source selection. */
	evidenceRoot: string;
	period: string;
	commit: string;
	expectations: readonly Expectation[];
	declarations: Readonly<Record<string, string>>;
}

type Range = ReturnType<typeof fieldPeriod>;
type IdentityMap = Readonly<Record<string, string>>;
type Band = (typeof BANDS)[number] | null;
type DigestRow = { symbol: string; cohort: "all" | (typeof cohortLabels)[number]; events: Band } & (
	| { passes: Band; costUsd: [Band, Band] | null }
	| { candidates: Band }
);
type ReleasedDigest = {
	schema: typeof SCHEMA;
	commit: string;
	from: string;
	untilExclusive: string;
	unit: string;
	applicability: typeof UNKNOWN;
	reach: typeof UNKNOWN;
	privacy: string;
	costUnit: string;
	declarations: IdentityMap;
	rows: DigestRow[];
};
type Seal = ReleasedDigest | typeof UNBOUND | null;

const code = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;
const isBucket = (v: unknown) => v === null || BANDS.some((b) => b === v);
function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function fields(o: Record<string, unknown>, keys: string[]) {
	return Object.keys(o).length === keys.length && keys.every((key) => Object.hasOwn(o, key));
}
function identities(value: unknown): value is IdentityMap {
	return (
		record(value) &&
		Object.entries(value).every(([id, hash]) => SYMBOL.test(id) && typeof hash === "string" && IDENTITY.test(hash))
	);
}
function validBands(row: Record<string, unknown>, workaround: boolean): boolean {
	const base = ["symbol", "cohort", "events"];
	const { events, candidates, passes, costUsd } = row;
	if (!isBucket(events)) return false;
	if (workaround)
		return fields(row, [...base, "candidates"]) && isBucket(candidates) && (events !== null || candidates === null);
	if (!fields(row, [...base, "passes", "costUsd"]) || !isBucket(passes)) return false;
	if (events === null) return passes === null && costUsd === null;
	return (
		costUsd === null ||
		(Array.isArray(costUsd) && costUsd.length === 2 && costUsd.every((v) => v !== null && isBucket(v)))
	);
}

function validRows(rows: unknown, declarations: IdentityMap): rows is DigestRow[] {
	if (!Array.isArray(rows)) return false;
	const cohorts = rows.some((row) => record(row) && row.cohort === "all") ? ["all"] : cohortLabels;
	if (rows.length !== Object.keys(declarations).length * cohorts.length) return false;
	const seen = new Set<string>();
	const categories = new Map<string, boolean>();
	return rows.every((row: unknown) => {
		if (!record(row)) return false;
		const { symbol, cohort } = row;
		if (
			typeof symbol !== "string" ||
			!Object.hasOwn(declarations, symbol) ||
			!cohorts.some((label) => cohort === label)
		)
			return false;
		const key = `${symbol}:${cohort}`;
		if (seen.has(key)) return false;
		seen.add(key);
		const workaround = Object.hasOwn(row, "candidates");
		if ((categories.get(symbol) ?? workaround) !== workaround) return false;
		categories.set(symbol, workaround);
		return validBands(row, workaround);
	});
}

async function existing(path: string, range: Range): Promise<Seal> {
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch((e) => {
		if (code(e) === "ENOENT") return null;
		throw e;
	});
	if (!file) return null;
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > 64 * 1024 || (stat.mode & 0o077) !== 0) throw new Error();
		const bytes = Buffer.alloc(stat.size + 1);
		const { bytesRead } = await file.read(bytes);
		if (bytesRead !== stat.size) throw new Error();
		const v: unknown = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
		if (!record(v) || v.from !== range.from || v.untilExclusive !== range.until) throw new Error();
		if (v.schema === UNBOUND) return UNBOUND;
		if (
			!fields(v, [
				"schema",
				"commit",
				"from",
				"untilExclusive",
				"unit",
				"applicability",
				"reach",
				"privacy",
				"costUnit",
				"declarations",
				"rows",
			]) ||
			v.schema !== SCHEMA ||
			typeof v.commit !== "string" ||
			!COMMIT.test(v.commit) ||
			v.unit !== UNIT ||
			v.applicability !== UNKNOWN ||
			v.reach !== UNKNOWN ||
			v.privacy !== PRIVACY ||
			v.costUnit !== COST_UNIT ||
			!identities(v.declarations) ||
			!validRows(v.rows, v.declarations)
		)
			throw new Error();
		return v as ReleasedDigest;
	} finally {
		await file.close();
	}
}

async function publish(directory: string, path: string, text: string) {
	const temp = join(directory, `pending-${randomUUID()}`);
	const file = await open(temp, "wx", 0o600);
	try {
		try {
			await file.writeFile(text);
			await file.sync();
		} finally {
			await file.close();
		}
		await link(temp, path).catch((e) => {
			if (code(e) !== "EEXIST") throw e;
		});
	} finally {
		await unlink(temp).catch(() => {});
	}
}

/** Recognise the field path without discovery or opening either compare operand. */
export function sealMonth(path: string): string | undefined {
	const file = resolve(path);
	return basename(dirname(file)) === "field-digests"
		? /^((?:20\d{2})-(?:0[1-9]|1[0-2]))\.json$/.exec(basename(file))?.[1]
		: undefined;
}

export async function readSealedDigest(path: string, evidenceRoot: string) {
	const month = sealMonth(path);
	if (month === undefined || resolve(path) !== join(evidenceRoot, "field-digests", `${month}.json`))
		throw new Error("Field comparison requires the canonical monthly seal path");
	const range = fieldPeriod(month);
	if (Date.now() < range.end) throw new Error("Field comparison requires a closed UTC month");
	try {
		const stat = await lstat(dirname(resolve(path))).catch((e) => {
			if (code(e) === "ENOENT") return null;
			throw e;
		});
		if (stat && (!stat.isDirectory() || (stat.mode & 0o077) !== 0)) throw new Error();
		const seal = stat ? await existing(resolve(path), range) : null;
		return {
			period: { from: range.from, untilExclusive: range.until },
			seal: typeof seal === "object" ? seal : null,
			reason: seal === UNBOUND ? ("unbound-seal" as const) : seal === null ? ("unreleased" as const) : null,
		};
	} catch {
		throw new Error("Invalid or non-private field seal");
	}
}

/** A prior seal, including one from another schema or manifest, always blocks replacement. */
export async function sealDigest(options: DigestOptions, collect: () => Promise<FieldReport>): Promise<string> {
	try {
		const range = fieldPeriod(options.period);
		const manifest = fieldManifest(options.expectations);
		const { declarations } = options;
		if (
			Date.now() < range.end ||
			!isAbsolute(options.evidenceRoot) ||
			!COMMIT.test(options.commit) ||
			!identities(declarations) ||
			!fields(
				declarations,
				manifest.map(({ id }) => id),
			)
		)
			throw new Error();
		const dir = join(options.evidenceRoot, "field-digests");
		const path = join(dir, `${options.period}.json`);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const stat = await lstat(dir);
		if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error();
		if ((await existing(path, range)) === null) {
			const rows = fieldRows(await collect(), options.period, options.expectations).map((row) =>
				release(row, manifest.find((e) => e.id === row.symbol)?.category),
			);
			const digest = {
				schema: SCHEMA,
				commit: options.commit,
				from: range.from,
				untilExclusive: range.until,
				unit: UNIT,
				applicability: UNKNOWN,
				reach: UNKNOWN,
				privacy: PRIVACY,
				costUnit: COST_UNIT,
				declarations,
				rows,
			};
			await publish(dir, path, `${JSON.stringify(digest, null, 2)}\n`);
		}
		const sealed = await existing(path, range);
		if (
			!sealed ||
			sealed === UNBOUND ||
			!fields(sealed.declarations, Object.keys(declarations)) ||
			manifest.some(({ id }) => sealed.declarations[id] !== declarations[id]) ||
			sealed.rows.some(
				(row) => (manifest.find(({ id }) => id === row.symbol)?.category === "workaround") !== "candidates" in row,
			)
		)
			throw new Error();
		const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
		return `${JSON.stringify(sealed, null, 2)}\n`;
	} catch {
		throw new Error("No field digest released; check the closed month, source and existing seal locally");
	}
}
