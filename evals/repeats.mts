import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Expectation } from "./expectation.mts";
import type { Observation, TrialPlan } from "./measurement.mts";
import type { Participant } from "./types.mts";
import { planRepeats, type World, type WorldSetRef } from "./worlds.mts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maxChoices = 10_000;
const maxFileBytes = 4 * 1024 * 1024;
const maxReadBytes = 64 * 1024 * 1024;

function boundedReader() {
	let remaining = maxReadBytes;
	return <T,>(path: string): T => {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = fstatSync(fd);
			if (!info.isFile() || info.size > Math.min(remaining, maxFileBytes)) throw new Error("Unusable trial evidence");
			remaining -= info.size;
			return JSON.parse(readFileSync(fd, "utf8")) as T;
		} finally {
			closeSync(fd);
		}
	};
}

interface SavedPlan {
	instrument: string;
	id: string;
	candidate: { source: string };
	plan: Pick<TrialPlan, "set" | "participants" | "repetitions">;
}

interface SavedSummary {
	id: string;
	candidate: { source: string };
	sourceUnchanged: boolean;
	set: WorldSetRef;
	planned: number;
	completed: number;
	complete: boolean;
	stopped: string | null;
}

function usableSummary(summary: SavedSummary, id: string, source: string, ref: WorldSetRef): boolean {
	return (
		summary.id === id &&
		summary.candidate.source === source &&
		summary.sourceUnchanged === true &&
		summary.set.split === "optimisation" &&
		summary.set.digest === ref.digest &&
		summary.complete === true &&
		summary.stopped === null &&
		Number.isSafeInteger(summary.completed) &&
		summary.completed > 0 &&
		summary.completed <= maxChoices &&
		summary.completed === summary.planned
	);
}

function key(world: string, participant: string): string {
	return JSON.stringify([world, participant]);
}

function participantKey({ id, provider, model, thinking }: Participant): string {
	return JSON.stringify([id, provider, model, thinking]);
}

function validRow(row: Observation, participants: Set<string>, repetitions: number): boolean {
	return (
		typeof row.world === "string" &&
		typeof row.expectation === "string" &&
		participants.has(row.participant) &&
		Number.isSafeInteger(row.repetition) &&
		row.repetition > 0 &&
		row.repetition <= repetitions
	);
}

function loadPrior(store: string, id: string, source: string, ref: WorldSetRef) {
	const directory = join(store, "measurements", id);
	const read = boundedReader();
	try {
		if (!lstatSync(directory).isDirectory()) return;
		const { instrument, candidate, plan, id: savedId } = read<SavedPlan>(join(directory, "plan.json"));
		if (instrument !== "trial" || savedId !== id || plan.set !== "optimisation" || candidate.source !== source) return;
		const summary = read<SavedSummary>(join(directory, "summary.json"));
		if (!usableSummary(summary, id, source, ref)) return;
		const choices = join(directory, "choices");
		if (!lstatSync(choices).isDirectory()) return;
		const participants = new Set(plan.participants.map(({ id }) => id));
		const rows = new Map<string, Observation[]>();
		for (let i = 1; i <= summary.completed; i++) {
			const { row } = read<{ row: Observation }>(join(choices, `${i}.json`));
			if (!validRow(row, participants, plan.repetitions)) return;
			const id = key(row.world, row.participant);
			const group = rows.get(id) ?? [];
			group.push(row);
			rows.set(id, group);
		}
		return { rows, repetitions: plan.repetitions, participants: new Set(plan.participants.map(participantKey)) };
	} catch {
		// Missing or unreadable optional evidence never justifies fewer observations.
		return undefined;
	}
}

function outcomes(prior: ReturnType<typeof loadPrior>, world: World, p: Participant): (boolean | null)[] {
	if (!prior?.participants.has(participantKey(p)) || world.split !== "optimisation") return [];
	const rows = prior.rows.get(key(world.id, p.id));
	if (!rows || rows.length !== prior.repetitions || new Set(rows.map((r) => r.repetition)).size !== rows.length)
		return [];
	return rows.map((r) =>
		r.expectation === world.expectation &&
		r.target === world.need &&
		r.need === world.need &&
		r.error === null &&
		typeof r.pass === "boolean" &&
		typeof r.use === "boolean"
			? r.pass
			: null,
	);
}

/** Build a private schedule from one explicit complete optimisation trial, never from holdout evidence. */
export function repeatPlan(
	store: string,
	priorRun: string | undefined,
	source: string,
	ref: WorldSetRef,
	worlds: readonly World[],
	participants: readonly Participant[],
	expectations: readonly Expectation[],
	k: number,
) {
	if (priorRun !== undefined && !uuid.test(priorRun)) throw new Error("Expected a trial run UUID");
	const prior = priorRun && ref.split === "optimisation" ? loadPrior(store, priorRun, source, ref) : undefined;
	const rare = new Set(expectations.filter((e) => e.rareCritical).map((e) => e.id));
	const pairs = worlds.flatMap((world) => participants.map((participant) => ({ world, participant })));
	return planRepeats(
		pairs.map(({ world, participant }) => ({
			id: key(world.id, participant.id),
			rareCritical: world.rareCritical || rare.has(world.expectation),
			outcomes: outcomes(prior, world, participant),
		})),
		k,
	).map(({ repeats, rareCritical, alwaysFail }, i) => ({
		...pairs[i],
		repeats,
		rareCritical,
		alwaysFail,
		reduced: repeats < k,
	}));
}
