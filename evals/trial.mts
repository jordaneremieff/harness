import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type DecisionResult, runDecision } from "./decision.mts";
import type { Expectation, Feature } from "./expectation.mts";
import { writeImmutableJson } from "./ledger.mts";
import {
	checkoutStamp,
	type Declaration,
	declarations,
	Meter,
	type Observation,
	type Scheduled,
	select,
	summarise,
	type TrialPlan,
} from "./measurement.mts";
import { summarisePairs } from "./pairs.mts";
import { writeJson } from "./store.mts";
import type { Participant } from "./types.mts";
import { buildWorlds, type World } from "./worlds.mts";

type Selector = Exclude<Feature, { notice: string }>;
type Surface = DecisionResult["exposure"]["requests"][number];
type Arm = "baseline" | "removed";

function hash(value: unknown): string {
	const json = JSON.stringify(value, (_, item) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(
					Object.keys(item)
						.sort()
						.map((key) => [key, item[key]]),
				)
			: item,
	);
	return createHash("sha256").update(json).digest("hex");
}

function removeOnce(text: string, sentence: string): string {
	const start = text.indexOf(sentence);
	if (!sentence || start < 0 || text.indexOf(sentence, start + 1) >= 0)
		throw new Error("The selector is absent or ambiguous.");
	return text.slice(0, start) + text.slice(start + sentence.length);
}

/** Independently reconstruct the one allowed change to the first model request. */
function expectedRemoval(surface: Surface, feature: Selector) {
	const { sentence } = feature;
	if ("tool" in feature) {
		const matches = surface.tools.filter(({ name }) => name === feature.tool);
		if (matches.length !== 1) throw new Error("The baseline must expose exactly one selected tool.");
		const tool = matches[0];
		const amended = sentence === undefined ? [] : [{ ...tool, description: removeOnce(tool.description, sentence) }];
		return {
			surface: { ...surface, tools: surface.tools.flatMap((entry) => (entry === tool ? amended : [entry])) },
			removed: sentence ?? tool,
		};
	}
	const sections = { ...surface.sections };
	const section = sections[feature.section];
	if (!section) throw new Error("The baseline does not expose the selected section.");
	const tail = Object.values(sections).filter(Boolean).join("\n\n");
	const prefix = surface.systemPrompt.slice(0, -tail.length);
	if (!surface.systemPrompt.endsWith(tail) || (prefix && !prefix.endsWith("\n\n")))
		throw new Error("The baseline prompt does not match its sections.");
	if (sentence === undefined) delete sections[feature.section];
	else sections[feature.section] = removeOnce(section, sentence);
	const systemPrompt = [prefix.slice(0, -2), ...Object.values(sections)].filter(Boolean).join("\n\n");
	return { surface: { ...surface, sections, systemPrompt }, removed: sentence ?? section };
}

function removedFrom(surface: Surface, feature: Selector): boolean {
	const text =
		"tool" in feature
			? surface.tools.find(({ name }) => name === feature.tool)?.description
			: surface.sections[feature.section];
	return feature.sentence === undefined
		? text === undefined
		: typeof text === "string" && !text.includes(feature.sentence);
}

function prove(baseline: DecisionResult, removed: DecisionResult, feature: Selector): boolean {
	const b = baseline.exposure;
	const r = removed.exposure;
	if (r.requests.some((request) => !removedFrom(request, feature)))
		throw new Error("The removal did not persist in the model requests.");
	if (!b.requests[0] || !r.requests[0]) return false;
	const expected = expectedRemoval(b.requests[0], feature);
	if (
		b.knockout ||
		!isDeepStrictEqual(r.knockout, { feature, removed: expected.removed }) ||
		!isDeepStrictEqual(expected.surface, r.requests[0]) ||
		!isDeepStrictEqual(b.loaded, r.loaded) ||
		!isDeepStrictEqual(b.candidate, r.candidate) ||
		!isDeepStrictEqual(b.core, r.core) ||
		!isDeepStrictEqual(b.cue, r.cue)
	) {
		throw new Error("The first requests differ beyond the selected removal.");
	}
	return true;
}

function selector(e: Expectation, variant: NonNullable<TrialPlan["variant"]>): Selector {
	const feature = e.feature[variant.featureIndex];
	if (!feature || "notice" in feature) throw new Error("Select a declared tool or section.");
	if (variant.sentence === undefined) return feature;
	if (feature.sentence !== undefined && feature.sentence !== variant.sentence)
		throw new Error("The plan cannot replace a declared exact sentence.");
	return { ...feature, sentence: variant.sentence };
}

function variantFamilies(plan: TrialPlan): string[] {
	if (!plan.variant) return [];
	const labels = plan.participants.map(({ id }) => plan.variant?.families[id] ?? "");
	const models = new Set(plan.participants.map(({ model }) => model.toLowerCase()));
	if (
		labels.includes("") ||
		new Set(labels).size !== labels.length ||
		Object.keys(plan.variant.families).length !== labels.length ||
		models.size !== labels.length
	)
		throw new Error("A variant needs one distinct model for each explicit family.");
	return labels;
}

type Slot = { world: World; d: Declaration; p: Participant; scheduled: Scheduled };
type Reading = { result: DecisionResult; cost: number | null; error: string | null };
type Arms = Partial<Record<Arm, Reading>>;

async function observe(
	root: string,
	{ d, world, p }: Slot,
	meter: Meter,
	timeoutMs: number,
	feature?: Selector,
): Promise<Reading> {
	const result = await runDecision(
		{
			extensions: d.extensions,
			tools: d.e.tools,
			sections: d.e.sections,
			history: world.cue.task ? [...world.history, { role: "user", text: world.cue.task }] : world.history,
			cue: world.cue,
			cueSource:
				world.cue.kind === "notice"
					? { notice: d.e.feature.find((part) => "notice" in part)?.notice ?? "synthetic.notice" }
					: undefined,
			counterparts: d.e.replies,
			participant: p,
			mode: "trial",
			knockout: feature,
			limits: { timeoutMs, maxTurns: meter.limit.maxTurns, maxOutputTokens: meter.limit.maxOutputTokens },
		},
		{
			candidateRoot: root,
			grant: {
				providerNetwork: "approved-effects-only",
				credentialSources: { home: true, environment: [] },
				grantedEffects: ["read-approved-model-credentials", `provider:${p.provider}`],
			},
		},
	);
	const value = result.usage.metadata?.cost;
	const cost = typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
	meter.charge(cost);
	return { result, cost, error: result.errors[0]?.type ?? (!result.choice.complete ? "incomplete" : null) };
}

function record(slot: Slot, repetition: number, observed: Reading | undefined, matched: boolean): Observation {
	const { world, expectation, participant, target } = slot.scheduled;
	const choice = matched ? observed?.result.choice : undefined;
	const input = choice && { calls: choice.calls, results: choice.results };
	return {
		world,
		expectation,
		participant,
		target,
		repetition,
		attempted: observed !== undefined,
		use: input ? slot.d.e.check(input) : null,
		pass: input && target === "act" ? (slot.d.e.outcome?.(input) ?? null) : null,
		cost: observed?.cost ?? null,
		tokens: observed?.result.usage.totalTokens ?? null,
		error: observed?.error ?? (matched ? null : "unpaired"),
	};
}

function armOrder({ world, p }: Slot, repetition: number, feature?: Selector): Arm[] {
	if (!feature) return ["baseline"];
	return (Number.parseInt(hash([world.id, p.id]).slice(-1), 16) + repetition) % 2
		? ["removed", "baseline"]
		: ["baseline", "removed"];
}

function verified(arms: Arms, p: Participant, feature?: Selector): boolean {
	const { baseline, removed } = arms;
	if (feature && (!baseline || !removed || !prove(baseline.result, removed.result, feature))) return false;
	const first = baseline?.result.effective;
	const second = removed?.result.effective;
	if (!first || (feature && !second)) return false;
	if (feature && first.responseModel !== second?.responseModel)
		throw new Error("The model echoes differ between arms.");
	for (const {
		result: { effective: m },
	} of Object.values(arms)) {
		if (!m || m.provider !== p.provider || m.model !== p.model || m.thinking !== p.thinking)
			throw new Error("The response did not use the selected model and reasoning level.");
		if (m.responseModel !== null && m.responseModel !== p.model)
			throw new Error("The model reported a different physical identity.");
	}
	return Object.values(arms).every(({ error }) => !error);
}

function slots(worlds: World[], chosen: Declaration[], plan: TrialPlan): Slot[] {
	return worlds.flatMap((world) => {
		const d = chosen.find(({ e }) => e.id === world.expectation);
		if (!d) throw new Error("The scheduled world has no declaration.");
		return plan.participants.map((p) => ({
			world,
			d,
			p,
			scheduled: {
				world: world.id,
				expectation: world.expectation,
				participant: p.id,
				target: world.need,
				repeats: plan.repetitions,
			},
		}));
	});
}

function compare(rows: Record<Arm, Observation[]>, schedule: Scheduled[], plan: TrialPlan, families: string[]) {
	const { variant, repetitions } = plan;
	const baseline = summarise(rows.baseline, repetitions, schedule);
	if (!variant) return { baseline };
	return {
		baseline,
		removed: summarise(rows.removed, repetitions, schedule),
		comparison: summarisePairs(
			rows.baseline.map((row, i) => ({
				world: row.world,
				family: variant.families[row.participant],
				need: row.target,
				repetition: row.repetition,
				baseline: row.use,
				removed: rows.removed[i].use,
			})),
			families,
			variant.margin,
			0.05,
			1,
		),
	};
}

function budgetStart(meter: Meter): number | null {
	try {
		return meter.begin();
	} catch {
		return null;
	}
}

function stopReason(plan: TrialPlan, error: unknown): string {
	return plan.set === "optimisation" && error instanceof Error ? error.message : "Trial did not complete.";
}

function checkExposure(result: DecisionResult): void {
	if (result.errors.some(({ type }) => ["surface", "extension-load", "unsupported", "blocked"].includes(type)))
		throw new Error("Candidate exposure failed.");
}

async function measure(root: string, plan: TrialPlan, units: Slot[], feature?: Selector) {
	const meter = new Meter(plan.budget);
	const rows: Record<Arm, Observation[]> = { baseline: [], removed: [] };
	const exposure: ReturnType<typeof armEvidence>[] = [];
	let stopped: string | null = null;
	let invalid = false;
	const read = async (slot: Slot, k: number, arms: Arms) => {
		for (const arm of armOrder(slot, k, feature)) {
			const timeout = budgetStart(meter);
			if (timeout === null) {
				stopped = "The trial budget stopped further execution.";
				return false;
			}
			const observed = await observe(root, slot, meter, timeout, arm === "removed" ? feature : undefined);
			arms[arm] = observed;
			exposure.push(armEvidence(slot, k, arm, observed));
			checkExposure(observed.result);
		}
		if (meter.spent > meter.limit.maxUsd || meter.unknownCharges) {
			stopped = "The trial reached an unknown or excess charge.";
			return false;
		}
		return verified(arms, slot.p, feature);
	};
	const repetitions = Array.from({ length: plan.repetitions }, (_, i) => i + 1);
	for (const [slot, k] of units.flatMap((slot) => repetitions.map((k) => [slot, k] as const))) {
		const arms: Arms = {};
		try {
			const matched = !stopped && (await read(slot, k, arms));
			const baseline = record(slot, k, arms.baseline, matched);
			if (feature) rows.removed.push(record(slot, k, arms.removed, matched));
			rows.baseline.push(baseline);
		} catch (error) {
			stopped = stopReason(plan, error);
			invalid = true;
			rows.baseline.push(record(slot, k, arms.baseline, false));
			if (feature) rows.removed.push(record(slot, k, arms.removed, false));
		}
	}
	return {
		rows,
		exposure,
		invalid,
		stopped,
		executions: meter.executions,
		cost: meter.spent,
		unknownCharges: meter.unknownCharges,
	};
}

function armEvidence(slot: Slot, repetition: number, arm: Arm, observed: Reading) {
	const { requests, knockout } = observed.result.exposure;
	return {
		world: slot.world.id,
		participant: slot.p.id,
		repetition,
		arm,
		requests: requests.map(hash),
		removal: knockout ? hash(knockout) : null,
		model: observed.result.effective,
		error: observed.error,
	};
}

function invalidate(rows: Observation[]): void {
	for (const row of rows) {
		row.use = null;
		row.pass = null;
		row.error ??= "invalidated";
	}
}

export async function runTrial(checkout: string, store: string, plan: TrialPlan, digest: string) {
	const root = realpathSync(checkout);
	const all = await declarations(root, plan.declarations);
	const chosen = select(all, plan.expectations);
	if (plan.variant && chosen.length !== 1) throw new Error("Select one expectation for a variant.");
	const feature = plan.variant ? selector(chosen[0].e, plan.variant) : undefined;
	const families = variantFamilies(plan);
	const worlds = buildWorlds(
		chosen.map(({ e }) => e),
		plan,
	);
	const units = slots(worlds, chosen, plan);
	const schedule = units.map(({ scheduled }) => scheduled);
	const planned = schedule.length * plan.repetitions * (feature ? 2 : 1);
	if (!planned || planned > plan.budget.maxExecutions)
		throw new Error("The trial schedule does not fit the execution limit.");
	const candidate = checkoutStamp(root, all);
	const setDigest = hash({
		worlds,
		fixtures: chosen.map(({ e }) => ({
			id: e.id,
			sections: Object.keys(e.sections ?? {}).sort(),
			tools: e.tools,
			replies: e.replies,
		})),
	});
	if (
		plan.set === "confirmation" &&
		!writeImmutableJson(join(store, "confirmation", `${hash([plan.seed, plan.set])}.json`), {
			candidate,
			setDigest,
			digest,
		})
	)
		throw new Error("Final confirmation already opened for this seed.");
	const directory = join(store, "measurements", randomUUID());
	const { rows, exposure, invalid, ...status } = await measure(root, plan, units, feature);
	const sourceUnchanged = isDeepStrictEqual(checkoutStamp(root, all), candidate);
	const observations = [...rows.baseline, ...rows.removed];
	if (!sourceUnchanged || invalid) invalidate(observations);
	const complete = !status.stopped && sourceUnchanged && observations.every(({ error }) => error === null);
	const summary = {
		candidate,
		set: plan.set,
		setDigest,
		variantDigest: feature ? hash(feature) : null,
		planned,
		...status,
		sourceUnchanged,
		complete,
		...compare(rows, schedule, plan, families),
	};
	writeJson(join(directory, "trial.json"), { digest, summary, rows, schedule, exposure });
	return { summary, rows, schedule };
}
