import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseParticipant } from "./core.mts";
import { defineExpectations, type Expectation, type SetName, type Verdict } from "./expectation.mts";
import type { PeerObservation } from "./peer.mts";
import type { Participant } from "./types.mts";

export interface Declaration {
	e: Expectation;
	path: string;
	extensions: string[];
}

export async function declarations(root: string, paths: string[]): Promise<Declaration[]> {
	const directory = realpathSync(root);
	const result: Declaration[] = [];
	for (const name of paths) {
		const path = realpathSync(resolve(directory, name));
		const rel = relative(directory, path);
		if (isAbsolute(rel) || rel.startsWith(`..${sep}`) || !rel.endsWith(".eval.mts")) {
			throw new Error("Use an explicit expectation declaration from this checkout");
		}
		const { default: items } = await import(pathToFileURL(path).href);
		if (!Array.isArray(items)) throw new Error("Expected a module that exports defineExpectations([...])");
		for (const e of defineExpectations(items)) {
			const extensions = e.extensions.map((entry) => {
				const extension = realpathSync(resolve(dirname(path), entry));
				if (!extension.startsWith(`${directory}${sep}`)) throw new Error("Extension escapes the candidate checkout");
				return extension;
			});
			if (e.peer && !e.extensions.includes(e.peer)) throw new Error("Peer observer must use a selected extension");
			result.push({ path, extensions, e });
		}
	}
	defineExpectations(result.map(({ e }) => e));
	if (!result.length) throw new Error("No expectations selected");
	return result;
}

export function candidateRevision(root: string): string {
	return execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
}

export function checkoutStamp(root: string, items: Declaration[]): { commit: string; source: string } {
	const scopes = [
		"evals",
		"transport",
		"package.json",
		"package-lock.json",
		...items.flatMap(({ path, extensions }) => [
			relative(root, path),
			...extensions.map((p) => relative(root, dirname(p))),
		]),
	];
	const paths = execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...new Set(scopes)],
		{ cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
	)
		.split("\0")
		.filter(Boolean);
	const hash = createHash("sha256");
	for (const path of [...new Set(paths)].sort()) {
		const full = resolve(root, path);
		hash.update(
			JSON.stringify([path, existsSync(full) ? createHash("sha256").update(readFileSync(full)).digest("hex") : null]),
		);
	}
	return { commit: candidateRevision(root), source: hash.digest("hex") };
}

export function fixedEvidenceRoot(root: string): string {
	const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
		cwd: root,
		encoding: "utf8",
	}).trim();
	return resolve(common, "..", ".evals");
}

export function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
	return value as Record<string, unknown>;
}
export function fields(row: Record<string, unknown>, names: string[]): void {
	if (Object.keys(row).some((key) => !names.includes(key))) throw new Error("Unrecognised plan field");
}
export function strings(value: unknown, name: string): string[] {
	if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== "string" || !v.trim())) {
		throw new Error(`${name} must be a non-empty list of strings`);
	}
	if (new Set(value).size !== value.length) throw new Error(`${name} contains a duplicate`);
	return value;
}
export function integer(value: unknown, name: string, max: number): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
		throw new Error(`${name} must be an integer from 1 through ${max}`);
	}
	return value;
}
export function positive(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${name}`);
	return value;
}
export function key(value: unknown, name: string): string {
	if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value)) throw new Error(`Invalid ${name}`);
	return value;
}

export interface Budget {
	maxExecutions: number;
	maxUsd: number;
	maxMinutes: number;
	maxOutputTokens: number;
	maxTurns: number;
}
export function parseBudget(input: unknown): Budget {
	const b = object(input);
	fields(b, ["maxExecutions", "maxUsd", "maxMinutes", "maxOutputTokens", "maxTurns"]);
	return {
		maxExecutions: integer(b.maxExecutions, "maxExecutions", 10_000),
		maxUsd: positive(b.maxUsd, "maxUsd"),
		maxMinutes: positive(b.maxMinutes, "maxMinutes"),
		maxOutputTokens: integer(b.maxOutputTokens, "maxOutputTokens", 32_768),
		maxTurns: integer(b.maxTurns, "maxTurns", 32),
	};
}

export class Meter {
	readonly deadline: number;
	spent = 0;
	executions = 0;
	unknownCharges = 0;
	readonly limit: Budget;
	constructor(limit: Budget) {
		this.limit = limit;
		this.deadline = Date.now() + limit.maxMinutes * 60_000;
	}
	begin(): number {
		const remaining = Math.floor(this.deadline - Date.now());
		if (
			remaining < 1 ||
			this.spent >= this.limit.maxUsd ||
			this.executions >= this.limit.maxExecutions ||
			this.unknownCharges
		) {
			throw new Error("The measurement budget stopped further inference");
		}
		this.executions++;
		return Math.min(remaining, 300_000);
	}
	charge(usd: number | null): void {
		if (usd === null || !Number.isFinite(usd) || usd < 0) this.unknownCharges++;
		else this.spent += usd;
	}
}

export interface TrialPlan {
	declarations: string[];
	expectations?: string[];
	series: string;
	set: SetName;
	generator: Participant;
	participants: Participant[];
	repetitions: number;
	worldsPerNeed: number;
	repeatFrom?: string;
	budget: Budget;
	credentials: "configured";
}
export function parseTrialPlan(value: unknown): TrialPlan {
	const p = object(value);
	fields(p, [
		"declarations",
		"expectations",
		"series",
		"set",
		"generator",
		"participants",
		"repetitions",
		"worldsPerNeed",
		"repeatFrom",
		"budget",
		"credentials",
	]);
	if (p.set !== "optimisation" && p.set !== "acceptance" && p.set !== "confirmation")
		throw new Error("Choose a world set");
	if (p.credentials !== "configured") throw new Error("Explicitly select configured model credentials in the run plan");
	if (typeof p.generator !== "string") throw new Error("Select a generator participant");
	return {
		declarations: strings(p.declarations, "declarations"),
		...(p.expectations !== undefined ? { expectations: strings(p.expectations, "expectations") } : {}),
		series: key(p.series, "series"),
		set: p.set,
		generator: parseParticipant(p.generator),
		participants: strings(p.participants, "participants").map(parseParticipant),
		repetitions: integer(p.repetitions, "repetitions", 100),
		worldsPerNeed: integer(p.worldsPerNeed, "worldsPerNeed", 100),
		...(p.repeatFrom === undefined ? {} : { repeatFrom: key(p.repeatFrom, "repeatFrom") }),
		budget: parseBudget(p.budget),
		credentials: p.credentials,
	};
}

export function select(items: Declaration[], selected?: string[]): Declaration[] {
	if (!selected) return items;
	if (selected.some((id) => !items.some(({ e }) => e.id === id))) throw new Error("Unknown expectation in plan");
	return items.filter(({ e }) => selected.includes(e.id));
}

export function planFile(path: string): { data: unknown; digest: string } {
	const content = readFileSync(path, "utf8");
	return { data: JSON.parse(content), digest: createHash("sha256").update(content).digest("hex") };
}

export interface Observation extends Verdict {
	world: string;
	expectation: string;
	participant: string;
	repetition: number;
	target: "act" | "abstain";
	cost: number | null;
	tokens: number | null;
	error: string | null;
	peer?: PeerObservation | null;
}

function peerCounts(rows: Observation[]) {
	const available = rows.flatMap((r) => (r.peer?.status === "observed" ? [r.peer] : []));
	const retained = available.filter((p) => p.retained === true);
	return {
		observed: available.length,
		admitted: available.filter((p) => p.admitted === true).length,
		retained: retained.length,
		wakeObserved: retained.filter((p) => p.wakeRequests !== null).length,
		withWake: retained.filter((p) => p.wakeRequests !== null && p.wakeRequests > 0).length,
	};
}

function grouped<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const id = keyOf(row);
		const group = groups.get(id);
		if (group) group.push(row);
		else groups.set(id, [row]);
	}
	return groups;
}

export function summarise(rows: Observation[], repetitions: number) {
	const groups = grouped(rows, (r) => JSON.stringify([r.expectation, r.participant]));
	return [...groups.values()].map((group) => {
		const required = group.filter((r) => r.target === "act" && r.need === "act");
		const observed = required.filter((r) => !r.error && r.use !== null);
		const controls = group.filter((r) => r.target === "abstain" && r.need === "abstain" && !r.error && r.use !== null);
		const outcomes = observed.filter((r) => r.pass !== null);
		const passes = outcomes.filter((r) => r.pass).length;
		const spent = group.every((r) => r.cost !== null) ? group.reduce((n, r) => n + (r.cost ?? 0), 0) : null;
		const costOfAttempts = required.every((r) => r.cost !== null)
			? required.reduce((n, r) => n + (r.cost ?? 0), 0)
			: null;
		const worldRuns = [...grouped(outcomes, (r) => r.world).values()].filter(
			(r) => new Set(r.map((x) => x.repetition)).size === repetitions,
		);
		return {
			expectation: group[0].expectation,
			participant: group[0].participant,
			scheduled: group.length,
			opportunities: required.length,
			observedOpportunities: observed.length,
			unresolvedOpportunities: required.length - observed.length,
			...(group.some((r) => r.peer !== undefined)
				? { peer: { required: peerCounts(required), control: peerCounts(controls) } }
				: {}),
			uses: observed.filter((r) => r.use).length,
			controls: controls.length,
			usesOnControls: controls.filter((r) => r.use).length,
			observedOutcomes: outcomes.length,
			passes,
			scoredControlOutcomes: controls.filter((r) => r.pass !== null).length,
			controlPasses: controls.filter((r) => r.pass === true).length,
			unrecognised: group.filter((r) => r.need !== r.target).length,
			excluded: group.filter((r) => r.error || r.use === null).length,
			allOfK: {
				k: repetitions,
				groups: worldRuns.length,
				passes: worldRuns.filter((r) => r.every((x) => x.pass)).length,
			},
			tokens: group.every((r) => r.tokens !== null) ? group.reduce((n, r) => n + (r.tokens ?? 0), 0) : null,
			cost: spent,
			costPerPositiveSuccess: passes && costOfAttempts !== null ? costOfAttempts / passes : null,
		};
	});
}
