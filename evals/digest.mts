import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Expectation } from "./expectation.mts";
import { cohortLabels, fieldManifest, fieldPeriod, type FieldReport, type FieldRow, fieldRows } from "./field.mts";

const SCHEMA = "harness-field-structural-v2";
const UNKNOWN = "unknown";
const UNIT = "first retained structural match per symbol, session and cohort; not appropriateness or opportunity";
const PRIVACY = "No formal privacy guarantee";
const BANDS = ["5-14", "15-24", "25-49", "50-99", "100+"] as const;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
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
}

const code = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;
const isBucket = (v: unknown) => v === null || BANDS.some((b) => b === v);
function fields(o: object, keys: string[]) {
	return Object.keys(o).length === keys.length && keys.every((key) => Object.hasOwn(o, key));
}
function validRow(row: Record<string, unknown>, manifest: readonly Expectation[], seen: Set<string>) {
	const declaration = manifest.find((e) => e.id === row.symbol);
	if (!declaration || !["all", ...cohortLabels].some((cohort) => cohort === row.cohort) || !isBucket(row.events))
		return false;
	const key = `${declaration.id}:${row.cohort}`;
	if (seen.has(key)) return false;
	seen.add(key);
	const base = ["symbol", "cohort", "events"];
	if (declaration.category === "workaround") {
		return (
			fields(row, [...base, "candidates"]) &&
			isBucket(row.candidates) &&
			(row.events !== null || row.candidates === null)
		);
	}
	if (!fields(row, [...base, "passes", "costUsd"]) || !isBucket(row.passes)) return false;
	if (row.events === null) return row.passes === null && row.costUsd === null;
	const cost = row.costUsd;
	return cost === null || (Array.isArray(cost) && cost.length === 2 && cost.every((v) => v !== null && isBucket(v)));
}

async function existing(path: string, range: ReturnType<typeof fieldPeriod>, manifest: readonly Expectation[]) {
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
		const v = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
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
				"rows",
			]) ||
			v.schema !== SCHEMA ||
			typeof v.commit !== "string" ||
			!COMMIT.test(v.commit) ||
			v.from !== range.from ||
			v.untilExclusive !== range.until ||
			v.unit !== UNIT ||
			v.applicability !== UNKNOWN ||
			v.reach !== UNKNOWN ||
			v.privacy !== PRIVACY ||
			v.costUnit !== COST_UNIT
		)
			throw new Error();
		const seen = new Set<string>();
		if (!Array.isArray(v.rows) || !v.rows.every((r: Record<string, unknown>) => validRow(r, manifest, seen))) {
			throw new Error();
		}
		return `${JSON.stringify(v, null, 2)}\n`;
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

const COST_UNIT = "session counts by recorded response USD: (0, 0.10) and [0.10, infinity)";
/** A prior seal, including one from another schema or manifest, always blocks replacement. */
export async function sealDigest(options: DigestOptions, collect: () => Promise<FieldReport>): Promise<string> {
	try {
		const range = fieldPeriod(options.period);
		const manifest = fieldManifest(options.expectations);
		if (Date.now() < range.end || !isAbsolute(options.evidenceRoot) || !COMMIT.test(options.commit)) throw new Error();
		const dir = join(options.evidenceRoot, "field-digests");
		const path = join(dir, `${options.period}.json`);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const stat = await lstat(dir);
		if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error();
		if ((await existing(path, range, manifest)) === null) {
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
				rows,
			};
			await publish(dir, path, `${JSON.stringify(digest, null, 2)}\n`);
		}
		const sealed = await existing(path, range, manifest);
		if (sealed === null) throw new Error();
		const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
		return sealed;
	} catch {
		throw new Error("No field digest released; check the closed month, source and existing seal locally");
	}
}
