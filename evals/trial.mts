import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { runDecision, type DecisionResult } from "./decision.mts";
import { score } from "./expectation.mts";
import { historyGenerator } from "./generation.mts";
import {
	checkoutStamp,
	type Declaration,
	declarations,
	type Meter,
	type Observation,
	select,
	summarise,
	type TrialPlan,
} from "./measurement.mts";
import { observePeer } from "./peer.mts";
import { repeatPlan } from "./repeats.mts";
import { writeJson } from "./store.mts";
import type { InvocationGrant, Participant } from "./types.mts";
import {
	hydrateWorlds,
	openOptimisation,
	runHeldOut,
	type World,
	type WorldSetRef,
	type GapSignal,
	sweepGaps,
} from "./worlds.mts";

function grant(p: Participant): InvocationGrant {
	return {
		providerNetwork: "approved-effects-only",
		credentialSources: { home: true, environment: [] },
		grantedEffects: ["read-approved-model-credentials", `provider:${p.provider}`],
	};
}

/** Select matched required/abstention windows without looking at choices or outcomes. */
export function sampleWorlds(worlds: readonly World[], maxPerNeed: number): World[] {
	const groups = new Map<string, World[]>();
	for (const world of worlds) {
		const key = JSON.stringify([world.expectation, world.family, world.need]);
		const group = groups.get(key);
		if (group) group.push(world);
		else groups.set(key, [world]);
	}
	return [...groups.values()].flatMap((group) => {
		const n = Math.min(group.length, maxPerNeed);
		return Array.from({ length: n }, (_, i) => group[n === 1 ? 0 : Math.round((i * (group.length - 1)) / (n - 1))]);
	});
}

export async function observeWorld(
	root: string,
	scratch: string,
	d: Declaration,
	world: World,
	p: Participant,
	repetition: number,
	meter: Meter,
	knockout?: Parameters<typeof runDecision>[0]["knockout"],
) {
	const result = await runDecision(
		{
			extensions: d.extensions,
			tools: world.fixture.tools,
			history: world.cue.task ? [...world.history, { role: "user", text: world.cue.task }] : world.history,
			cue: world.cue,
			...(world.cue.kind === "notice"
				? { cueSource: { notice: d.e.feature.find((f) => "notice" in f)?.notice ?? "synthetic.notice" } }
				: {}),
			counterparts: world.fixture.replies,
			participant: p,
			mode: "trial",
			knockout,
			limits: {
				timeoutMs: meter.begin(),
				maxTurns: meter.limit.maxTurns,
				maxOutputTokens: meter.limit.maxOutputTokens,
			},
		},
		{ runDirectory: scratch, candidateRoot: root, grant: grant(p) },
	);
	const usage = decisionUsage(result);
	meter.charge(usage.cost);
	const verdict = score(d.e, world.cue, result.choice);
	const error = result.errors.length > 0 ? "decision" : !result.choice.complete ? "incomplete" : null;
	const peer = d.e.peer ? d.extensions[d.e.extensions.indexOf(d.e.peer)] : undefined;
	const row: Observation = {
		world: world.id,
		...(peer ? { peer: error ? null : await observePeer(peer, result.choice) } : {}),
		expectation: d.e.id,
		participant: p.id,
		repetition,
		target: world.need,
		...verdict,
		...(error ? { use: null, pass: null } : {}),
		...usage,
		error,
	};
	return { row, result };
}

function decisionUsage(result: DecisionResult): { cost: number | null; tokens: number | null } {
	const cost = result.usage.metadata?.cost;
	return {
		cost: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
		tokens: result.usage.totalTokens ?? null,
	};
}

export interface Setup {
	root: string;
	store: string;
	directory: string;
	id: string;
	plan: TrialPlan;
	meter: Meter;
	selected: Declaration[];
	all: Declaration[];
	candidate: ReturnType<typeof checkoutStamp>;
	ref: WorldSetRef;
	generation: ReturnType<Awaited<ReturnType<typeof historyGenerator>>["summary"]>;
}

export async function prepareTrial(
	root: string,
	store: string,
	plan: TrialPlan,
	digest: string,
	meter: Meter,
	instrument: string,
): Promise<Setup> {
	const all = await declarations(root, plan.declarations);
	const selected = select(all, plan.expectations);
	const candidate = checkoutStamp(root, all);
	const id = randomUUID();
	const directory = join(store, "measurements", id);
	writeJson(join(directory, "plan.json"), { instrument, id, plan, digest, candidate });
	const g = await historyGenerator(plan.generator, meter, (detail) => {
		writeJson(join(directory, "generator-error.json"), { detail });
	});
	try {
		const ref = await hydrateWorlds(
			store,
			{ series: plan.series, generator: `${plan.generator.id}:history-v1`, expectations: all.map((d) => d.e) },
			plan.set,
			g.generate,
		);
		return { root, store, directory, id, plan, meter, selected, all, candidate, ref, generation: g.summary() };
	} finally {
		writeJson(join(directory, "generation.json"), g.summary());
		await g.close();
	}
}

export async function withWorlds<T>(s: Setup, run: (worlds: World[]) => Promise<T>): Promise<T> {
	const evaluate = (worlds: readonly World[]) =>
		run(
			sampleWorlds(
				worlds.filter((w) => s.selected.some((d) => d.e.id === w.expectation)),
				s.plan.worldsPerNeed,
			),
		);
	if (s.plan.set === "optimisation") return evaluate(openOptimisation(s.store, s.plan.series));
	return runHeldOut(s.store, s.plan.series, { split: s.plan.set, candidate: s.candidate.source, run: s.id }, evaluate);
}

export function measurementStatus(s: Setup) {
	const current = checkoutStamp(s.root, s.all);
	return {
		id: s.id,
		candidate: s.candidate,
		sourceUnchanged: current.source === s.candidate.source,
		set: s.ref,
		budget: s.plan.budget,
		executions: s.meter.executions,
		cost: s.meter.spent,
		unknownCharges: s.meter.unknownCharges,
		generation: s.generation,
	};
}

function* slots(pairs: ReturnType<typeof repeatPlan>, s: Setup) {
	for (let repetition = 1; repetition <= s.plan.repetitions; repetition++) {
		for (const { world, participant, repeats } of pairs) {
			if (repetition > repeats) continue;
			const declaration = s.selected.find(({ e }) => e.id === world.expectation);
			if (!declaration) throw new Error("Missing declaration for world");
			yield { world, declaration, participant, repetition };
		}
	}
}

function gap(world: World, d: Declaration, row: Observation): GapSignal | undefined {
	if (row.need !== "act" || row.error) return;
	const kind =
		d.e.category === "workaround"
			? row.use && "workaround"
			: !row.use && (row.pass ? "alternative-route" : "failed-expectation");
	if (kind) return { world: world.id, kind, signature: row.pass ? "alternative-observed" : "inspect-choice" };
}

export async function runTrials(s: Setup) {
	const rows: Observation[] = [];
	const signals: GapSignal[] = [];
	let planned = 0;
	let reducedPairs = 0;
	const sentinelIds = new Set<string>();
	let stopped: string | undefined;
	try {
		await withWorlds(s, async (worlds) => {
			const pairs = repeatPlan(
				s.store,
				s.plan.repeatFrom,
				s.candidate.source,
				s.ref,
				worlds,
				s.plan.participants,
				s.selected.map(({ e }) => e),
				s.plan.repetitions,
			);
			planned = pairs.reduce((n, pair) => n + pair.repeats, 0);
			reducedPairs = pairs.filter((pair) => pair.reduced).length;
			for (const p of pairs) if (p.alwaysFail || p.rareCritical) sentinelIds.add(p.world.expectation);
			for (const { world, declaration, participant, repetition } of slots(pairs, s)) {
				const { result, row } = await observeWorld(
					s.root,
					s.directory,
					declaration,
					world,
					participant,
					repetition,
					s.meter,
				);
				rows.push(row);
				if (s.plan.set !== "optimisation") continue;
				writeJson(join(s.directory, "choices", `${rows.length}.json`), { row, cue: world.cue, result });
				const signal = gap(world, declaration, row);
				if (signal && signals.length < 1000) signals.push(signal);
			}
		});
	} catch (error) {
		stopped =
			s.plan.set === "optimisation" && error instanceof Error ? error.message : "Held-out evaluation did not complete";
	}
	const status = measurementStatus(s);
	const groups = summarise(rows, s.plan.repetitions);
	const report = {
		...status,
		planned,
		reducedPairs,
		completed: rows.length,
		stopped: stopped ?? null,
		complete: !stopped && status.sourceUnchanged && rows.length === planned && rows.every((r) => !r.error),
		groups,
		sentinels: groups.filter((g) => sentinelIds.has(g.expectation) || (g.observedOutcomes >= 3 && g.passes === 0)),
		...(s.plan.set === "optimisation" ? { leads: sweepGaps(s.store, s.plan.series, signals) } : {}),
	};
	writeJson(join(s.directory, "summary.json"), report);
	return report;
}
