import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseParticipant } from "./core.mts";
import {
	type Choice,
	defineExpectations,
	type Expectation,
	type Need,
	type SetName,
	type StructuralMatch,
	structuralMatch,
} from "./expectation.mts";
import { boundedMeanInterval } from "./interval.mts";
import type { Participant } from "./types.mts";

export interface Declaration {
	e: Expectation;
	path: string;
	extensions: string[];
}

export async function declarations(root: string, paths: string[], repositoryOnly = false): Promise<Declaration[]> {
	const directory = realpathSync(root);
	const result: Declaration[] = [];
	for (const name of paths) {
		const path = realpathSync(resolve(directory, name));
		const rel = relative(directory, path);
		if (!path.endsWith(".eval.mts") || (repositoryOnly && (isAbsolute(rel) || rel.startsWith(`..${sep}`))))
			throw new Error("Select a trusted expectation declaration for this instrument");
		const { default: items } = await import(pathToFileURL(path).href);
		if (!Array.isArray(items)) throw new Error("Expected a module that exports defineExpectations([...])");
		for (const e of items as Expectation[]) {
			const extensions = e.extensions.map((entry) => realpathSync(resolve(dirname(path), entry)));
			if (extensions.some((p) => !p.startsWith(`${directory}${sep}`)))
				throw new Error("Extension escapes the checkout");
			result.push({ path, extensions, e });
		}
	}
	defineExpectations(result.map(({ e }) => e));
	if (!result.length) throw new Error("No expectations selected");
	return result;
}

function git(root: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
}
export const candidateRevision = (root: string) => git(root, "rev-parse", "--verify", "HEAD").trim();
export const fixedEvidenceRoot = (root: string) =>
	resolve(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trim(), "..", ".evals");
export function requireClean(root: string): void {
	if (git(root, "status", "--porcelain", "--untracked-files=all"))
		throw new Error("The export requires a clean checkout");
}
export function checkoutStamp(root: string, items: Declaration[]) {
	const scopes = [
		"evals",
		"transport",
		"package.json",
		"package-lock.json",
		...items.flatMap(({ path, extensions }) => [
			...(path.startsWith(`${root}${sep}`) ? [relative(root, path)] : []),
			...extensions.map((p) => relative(root, dirname(p))),
		]),
	];
	const files = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...new Set(scopes))
		.split("\0")
		.filter(Boolean);
	const hash = createHash("sha256");
	for (const path of new Set(items.map((d) => d.path).filter((p) => !p.startsWith(`${root}${sep}`))))
		hash.update(createHash("sha256").update(readFileSync(path)).digest());
	for (const path of [...new Set(files)].sort()) {
		const full = resolve(root, path);
		hash.update(
			JSON.stringify([path, existsSync(full) ? createHash("sha256").update(readFileSync(full)).digest("hex") : null]),
		);
	}
	return { commit: candidateRevision(root), source: hash.digest("hex") };
}

export function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
	return value as Record<string, unknown>;
}
export function fields(row: Record<string, unknown>, names: string[]): void {
	if (Object.keys(row).some((key) => !names.includes(key))) throw new Error("Unrecognised plan field");
}
export function strings(value: unknown, name: string): string[] {
	if (
		!Array.isArray(value) ||
		!value.length ||
		value.some((v) => typeof v !== "string" || !v.trim()) ||
		new Set(value).size !== value.length
	)
		throw new Error(`Invalid ${name} list`);
	return value;
}
function positive(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${name}`);
	return value;
}
function integer(value: unknown, name: string, max: number, min = 1): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
		throw new Error(`Invalid ${name}`);
	return value;
}
export function planFile(path: string) {
	const text = readFileSync(path, "utf8");
	return { data: JSON.parse(text) as unknown, digest: createHash("sha256").update(text).digest("hex") };
}
export function select(items: Declaration[], selected?: string[]): Declaration[] {
	if (!selected) return items;
	if (selected.some((id) => !items.some(({ e }) => e.id === id))) throw new Error("Unknown expectation in plan");
	return items.filter(({ e }) => selected.includes(e.id));
}

function budget(value: unknown) {
	const b = object(value);
	fields(b, ["maxExecutions", "maxUsd", "maxMinutes", "maxOutputTokens", "maxTurns"]);
	return {
		maxExecutions: integer(b.maxExecutions, "maxExecutions", 10_000),
		maxUsd: positive(b.maxUsd, "maxUsd"),
		maxMinutes: positive(b.maxMinutes, "maxMinutes"),
		maxOutputTokens: integer(b.maxOutputTokens, "maxOutputTokens", 32_768),
		maxTurns: integer(b.maxTurns, "maxTurns", 32),
	};
}
export interface TrialPlan {
	declarations: string[];
	expectations?: string[];
	seed: string;
	set: SetName;
	participants: Participant[];
	repetitions: number;
	worldsPerNeed: number;
	depth: number;
	kinds?: ("fresh" | "unfinished" | "late" | "distractor")[];
	credentials: "configured";
	budget: ReturnType<typeof budget>;
	variant?: { featureIndex: number; sentence?: string; margin: number; families: Record<string, string> };
}
function variant(value: unknown): NonNullable<TrialPlan["variant"]> {
	const v = object(value);
	fields(v, ["featureIndex", "sentence", "margin", "families"]);
	const margin = positive(v.margin, "margin");
	if (margin >= 1 || (v.sentence !== undefined && (typeof v.sentence !== "string" || !v.sentence.trim())))
		throw new Error("Invalid removal sentence or margin");
	const families = Object.fromEntries(
		Object.entries(object(v.families)).map(([id, label]) => {
			if (typeof label !== "string" || !label.trim()) throw new Error("Select an explicit family for each participant");
			return [id, label];
		}),
	);
	return {
		featureIndex: integer(v.featureIndex, "featureIndex", 1023, 0),
		margin,
		families,
		...(v.sentence === undefined ? {} : { sentence: v.sentence as string }),
	};
}
function parseKinds(value: unknown): NonNullable<TrialPlan["kinds"]> {
	return strings(value, "kinds").map((kind) => {
		if (kind !== "fresh" && kind !== "unfinished" && kind !== "late" && kind !== "distractor")
			throw new Error("Unknown case kind");
		return kind;
	});
}
export function parseTrialPlan(value: unknown): TrialPlan {
	const p = object(value);
	fields(p, [
		"declarations",
		"expectations",
		"seed",
		"set",
		"participants",
		"credentials",
		"repetitions",
		"worldsPerNeed",
		"depth",
		"kinds",
		"budget",
		"variant",
	]);
	if (p.set !== "optimisation" && p.set !== "acceptance" && p.set !== "confirmation")
		throw new Error("Choose a world set");
	if (typeof p.seed !== "string" || !p.seed.trim() || Buffer.byteLength(p.seed) > 256)
		throw new Error("Choose a short seed");
	if (p.credentials !== "configured") throw new Error("Explicitly select configured credentials for inference");
	return {
		declarations: strings(p.declarations, "declarations"),
		...(p.expectations === undefined ? {} : { expectations: strings(p.expectations, "expectations") }),
		seed: p.seed,
		set: p.set,
		participants: strings(p.participants, "participants").map(parseParticipant),
		credentials: p.credentials,
		repetitions: integer(p.repetitions, "repetitions", 100),
		worldsPerNeed: integer(p.worldsPerNeed, "worldsPerNeed", 100),
		depth: integer(p.depth ?? 2, "depth", 8),
		...(p.kinds === undefined ? {} : { kinds: parseKinds(p.kinds) }),
		budget: budget(p.budget),
		...(p.variant === undefined ? {} : { variant: variant(p.variant) }),
	};
}

export interface Observation {
	world: string;
	expectation: string;
	participant: string;
	repetition: number;
	target: Need;
	attempted: boolean;
	use: boolean | null;
	reach: boolean | null;
	route: "feature" | "by-hand" | "mixed" | "none" | null;
	pass: boolean | null;
	structural?: StructuralMatch | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	cost: number | null;
	tokens: number | null;
	error: string | null;
}
export type Scheduled = Pick<Observation, "world" | "expectation" | "participant" | "target"> & { repeats: number };

export function firstStructuralMatch(e: Expectation, choice: Choice, batches: number, notice?: string) {
	if (!e.field || e.rareCritical || !choice.complete || batches < 1) return null;
	for (let batch = 1; batch <= batches; batch++) {
		const calls = choice.calls.filter((call) => call.batch === batch);
		const ids = new Set(calls.map(({ id }) => id).filter((id) => id !== undefined));
		const results = choice.results.filter(({ callId }) => callId !== undefined && ids.has(callId));
		const match = structuralMatch(e, { calls, results, complete: true, notice: batch === 1 ? notice : undefined });
		if (match !== "unmatched") return match;
	}
	return "unmatched";
}

function structuralCounts(schedule: Scheduled[], first: Observation[]) {
	const worlds = new Set(schedule.map(({ world }) => world));
	const byWorld = new Map(first.filter((row) => !row.error).map(({ world, structural }) => [world, structural]));
	const counts = { eligible: 0, marked: 0, unknown: 0, unmatched: 0, missing: 0 };
	for (const world of worlds) {
		const match = byWorld.get(world);
		if (match == null) counts.missing++;
		else if (match === "unmatched") counts.unmatched++;
		else {
			counts.eligible++;
			if (match === "marked") counts.marked++;
			if (match === "unknown") counts.unknown++;
		}
	}
	return counts;
}

function uptake(schedule: Scheduled[], rows: Observation[], target: Need) {
	const worlds = new Set(schedule.filter((s) => s.target === target).map((s) => s.world));
	const first = rows.filter((r) => r.repetition === 1 && worlds.has(r.world) && !r.error && r.use !== null);
	const used = first.filter((r) => r.use).length;
	const missing = worlds.size - first.length;
	const range: [number, number] = worlds.size ? [used / worlds.size, (used + missing) / worlds.size] : [0, 1];
	return { worlds: worlds.size, used, missing, range, interval95: boundedMeanInterval(worlds.size, ...range, 0.05) };
}
function sum(rows: Observation[], key: "cost" | "tokens" | "cacheRead" | "cacheWrite") {
	return rows.every((r) => r[key] !== null) ? rows.reduce((n, r) => n + (r[key] ?? 0), 0) : null;
}
export function summarise(
	rows: Observation[],
	repetitions: number,
	schedule: Scheduled[],
	structuralExpectations: ReadonlySet<string> = new Set(),
) {
	const group = ({ expectation, participant }: Scheduled | Observation) => JSON.stringify([expectation, participant]);
	const groups = new Map<string, Scheduled[]>();
	for (const slot of schedule) {
		const id = group(slot);
		if (!groups.has(id)) groups.set(id, []);
		groups.get(id)?.push(slot);
	}
	return [...groups].map(([id, slots]) => {
		const attempted = rows.filter((r) => group(r) === id && r.attempted);
		const required = attempted.filter((r) => r.target === "act");
		const outcomes = required.filter((r) => !r.error && r.pass !== null);
		const passes = outcomes.filter((r) => r.pass).length;
		const requiredCost = sum(required, "cost");
		const first = attempted.filter((r) => r.repetition === 1);
		const reach = first.filter((r) => r.reach !== null);
		const routes = { feature: 0, "by-hand": 0, mixed: 0, none: 0, unknown: slots.length - first.length };
		for (const r of first) routes[r.error ? "unknown" : (r.route ?? "unknown")]++;
		return {
			expectation: slots[0].expectation,
			participant: slots[0].participant,
			repetitions,
			scheduled: slots.reduce((n, s) => n + s.repeats, 0),
			attempted: attempted.length,
			uptake: { required: uptake(slots, attempted, "act"), control: uptake(slots, attempted, "abstain") },
			structural: structuralExpectations.has(slots[0].expectation) ? structuralCounts(slots, first) : null,
			reach: { observed: reach.length, present: reach.filter((r) => r.reach).length },
			routes,
			observedOutcomes: outcomes.length,
			passes,
			cacheRead: sum(attempted, "cacheRead"),
			cacheWrite: sum(attempted, "cacheWrite"),
			tokens: sum(attempted, "tokens"),
			cost: sum(attempted, "cost"),
			costPerSuccess: passes && requiredCost !== null ? requiredCost / passes : null,
		};
	});
}
