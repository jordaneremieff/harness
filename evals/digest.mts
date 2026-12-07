import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Expectation } from "./expectation.mts";
import {
	fieldData,
	fieldFamilies,
	fieldManifest,
	fieldPeriod,
	type FieldReport,
	fieldReportMatches,
} from "./field.mts";

const MIN = 5;
const MAX_SEAL_BYTES = 128 * 1024;
const BANDS = ["5-14", "15-24", "25-49", "50-99", "100+"] as const;
type Bucket = (typeof BANDS)[number] | null;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PRIVACY = "No formal privacy guarantee";
const SCHEMA = "harness-field-v1";
const UNIT = "distinct sessions: first matching decision per expectation and family";
const COST = ["positive-under-0.01", "0.01-under-0.10", "0.10-or-more"] as const;
type Cost = Record<(typeof COST)[number], Bucket>;
type PublicRow = { symbol: string; family: (typeof fieldFamilies)[number]; opportunities: Bucket } & (
	| { category: "workaround"; candidates: Bucket }
	| { category: "expectation"; uses: Bucket; passes: Bucket; costUsd: Cost | null }
);

function bucket(count: number): Bucket {
	if (count < MIN) return null;
	if (count < 15) return BANDS[0];
	if (count < 25) return BANDS[1];
	if (count < 50) return BANDS[2];
	if (count < 100) return BANDS[3];
	return BANDS[4];
}

function splits(whole: number, ...parts: number[]): boolean {
	const remainder = whole - parts.reduce((total, part) => total + part, 0);
	return parts.every((part) => part >= MIN) && (remainder === 0 || remainder >= MIN);
}

// Marginal thresholds alone can expose a rare intersection of two published columns.
function linked(joint: number[], use: boolean, pass: boolean, cost: boolean): boolean {
	const counts = new Array<number>(36).fill(0);
	for (const [index, count] of joint.entries()) {
		const u = use ? Math.floor(index / 12) : 0;
		const p = pass ? Math.floor(index / 4) % 3 : 0;
		const c = cost ? index % 4 : 0;
		counts[(u * 3 + p) * 4 + c] += count;
	}
	return counts.every((count) => count === 0 || count >= MIN);
}

export interface DigestOptions {
	/** Canonical local runner evidence root. Do not vary this with the selection or checkout. */
	evidenceRoot: string;
	period: string;
	/** Trusted git commit of the code that evaluates the session, not a log value or a feature availability claim. */
	commit: string;
	/** Load from the repository's trusted public manifest, never from the field source. */
	expectations: readonly Expectation[];
}

function publicRow(row: ReturnType<typeof fieldData>["rows"][number], unreliable: boolean): PublicRow {
	const show = !unreliable && row.opportunities >= MIN && row.population - row.opportunities >= MIN;
	const base = { symbol: row.id, family: row.family, opportunities: show ? bucket(row.opportunities) : null };
	const use = show && splits(row.opportunities, row.uses, row.nonUses) ? bucket(row.uses) : null;
	if (row.category === "workaround") return { ...base, category: "workaround", candidates: use };
	const pass =
		show && splits(row.opportunities, row.passes, row.failures) && linked(row.joint, use !== null, true, false)
			? bucket(row.passes)
			: null;
	// A partial band table or total could reveal a suppressed complement.
	const showCosts = base.opportunities !== null && splits(row.opportunities, ...row.costs);
	const costUsd =
		showCosts && linked(row.joint, use !== null, pass !== null, true)
			? (Object.fromEntries(COST.map((band, index) => [band, bucket(row.costs[index])])) as Cost)
			: null;
	return { ...base, category: "expectation", uses: use, passes: pass, costUsd };
}

function makeDigest(options: DigestOptions, range: ReturnType<typeof fieldPeriod>, report: FieldReport) {
	if (!fieldReportMatches(report, options.period, options.expectations))
		throw new Error("Field report does not match the digest manifest and month");
	const { rows } = fieldData(report);
	const manifest = fieldManifest(options.expectations);
	const allowed = new Set(manifest.filter((item) => !item.rareCritical).map((item) => item.id));
	const { discoveryLimited, limit, unreadable } = report.coverage;
	const unreliable = discoveryLimited || limit > 0 || unreadable > 0;
	return {
		schema: SCHEMA,
		commit: options.commit,
		from: range.from,
		untilExclusive: range.until,
		unit: UNIT,
		privacy: PRIVACY,
		rows: rows.filter((row) => allowed.has(row.id)).map((row) => publicRow(row, unreliable)),
	};
}

const record = (x: unknown): Record<string, unknown> =>
	x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
function exactKeys(value: object, keys: string[]) {
	return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function isBucket(value: unknown): value is Bucket {
	return value === null || BANDS.some((label) => label === value);
}
function validCosts(value: unknown): boolean {
	if (value === null) return true;
	const costs = record(value);
	return exactKeys(costs, [...COST]) && COST.every((band) => costs[band] !== null && isBucket(costs[band]));
}

function validRow(row: Record<string, unknown>): boolean {
	if (!isBucket(row.opportunities)) return false;
	const common = ["symbol", "family", "opportunities", "category"];
	const cells = row.category === "workaround" ? ["candidates"] : ["uses", "passes", "costUsd"];
	if (!exactKeys(row, [...common, ...cells])) return false;
	if (row.opportunities === null) return cells.every((key) => row[key] === null);
	return cells.every((key) => (key === "costUsd" ? validCosts(row[key]) : isBucket(row[key])));
}

function validHeader(
	seal: Record<string, unknown>,
	range: ReturnType<typeof fieldPeriod>,
): seal is typeof seal & { rows: unknown[] } {
	return (
		exactKeys(seal, ["schema", "commit", "from", "untilExclusive", "unit", "privacy", "rows"]) &&
		seal.schema === SCHEMA &&
		typeof seal.commit === "string" &&
		COMMIT.test(seal.commit) &&
		seal.from === range.from &&
		seal.untilExclusive === range.until &&
		seal.unit === UNIT &&
		seal.privacy === PRIVACY &&
		Array.isArray(seal.rows)
	);
}

function validSeal(value: unknown, range: ReturnType<typeof fieldPeriod>, manifest: ReturnType<typeof fieldManifest>) {
	const seal = record(value);
	if (!validHeader(seal, range)) return false;
	const seen = new Map<string, Set<string>>();
	for (const raw of seal.rows) {
		const row = record(raw);
		const symbol = manifest.find(
			(item) => item.id === row.symbol && !item.rareCritical && item.category === row.category,
		);
		const family = fieldFamilies.find((item) => item === row.family);
		if (!symbol || !family || !validRow(row)) return false;
		const families = seen.get(symbol.id) ?? new Set<string>();
		if (families.has(family)) return false;
		families.add(family);
		seen.set(symbol.id, families);
	}
	return [...seen.values()].every((families) => families.size === fieldFamilies.length);
}

function isError(error: unknown, code: string): boolean {
	return record(error).code === code;
}

async function readSeal(
	path: string,
	range: ReturnType<typeof fieldPeriod>,
	manifest: ReturnType<typeof fieldManifest>,
) {
	try {
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size > MAX_SEAL_BYTES || (stat.mode & 0o077) !== 0) throw new Error();
			const bytes = Buffer.alloc(stat.size + 1);
			let pos = 0;
			while (pos < bytes.length) {
				const { bytesRead } = await file.read(bytes, pos, bytes.length - pos, pos);
				if (bytesRead === 0) break;
				pos += bytesRead;
			}
			if (pos !== stat.size) throw new Error();
			const value: unknown = JSON.parse(bytes.subarray(0, pos).toString("utf8"));
			if (!validSeal(value, range, manifest)) throw new Error();
			return `${JSON.stringify(value, null, 2)}\n`;
		} finally {
			await file.close();
		}
	} catch (error) {
		if (isError(error, "ENOENT")) return null;
		throw new Error(
			"The existing monthly field seal is not valid for the trusted manifest; no alternate release was created",
		);
	}
}

async function privateDirectory(directory: string): Promise<void> {
	try {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const stat = await lstat(directory);
		if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error();
	} catch {
		throw new Error("The private field seal directory is unavailable");
	}
}

async function syncDirectory(directory: string): Promise<void> {
	const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		await dir.sync();
	} finally {
		await dir.close();
	}
}

async function createSeal(directory: string, path: string, text: string): Promise<void> {
	const pending = join(directory, `pending-${randomUUID()}`);
	let created = false;
	try {
		const file = await open(pending, "wx", 0o600);
		created = true;
		try {
			await file.writeFile(text, "utf8");
			await file.sync();
		} finally {
			await file.close();
		}
		await link(pending, path);
	} catch (error) {
		if (!isError(error, "EEXIST")) throw new Error("The monthly field seal was not confirmed");
	} finally {
		if (created) await unlink(pending).catch(() => {});
	}
}

/** Returns review text only. This never transmits a digest or returns the underlying report. */
export async function sealDigest(options: DigestOptions, collect: () => Promise<FieldReport>): Promise<string> {
	const range = fieldPeriod(options.period);
	const manifest = fieldManifest(options.expectations);
	if (!isAbsolute(options.evidenceRoot) || !COMMIT.test(options.commit))
		throw new Error("Invalid trusted digest metadata");
	if (Date.now() < range.end) throw new Error("Field release requires a closed UTC month");
	const directory = join(options.evidenceRoot, "field-digests");
	const path = join(directory, `${options.period}.json`);
	await privateDirectory(directory);
	let sealed = await readSeal(path, range, manifest);
	if (sealed === null) {
		const digest = makeDigest(options, range, await collect());
		await createSeal(directory, path, `${JSON.stringify(digest, null, 2)}\n`);
		sealed = await readSeal(path, range, manifest);
	}
	if (sealed === null) throw new Error("The monthly field seal is unavailable");
	await syncDirectory(directory).catch(() => {
		throw new Error("The monthly field seal was not confirmed");
	});
	return sealed;
}
