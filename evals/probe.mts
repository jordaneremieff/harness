import { type DecisionInput, type DecisionOptions, type DecisionResult, runDecision } from "./decision.mts";
import { route } from "./expectation.mts";
import { reach, removedFrom, type Selector, selector } from "./feature.mts";
import type { Declaration } from "./measurement.mts";
import type { Participant } from "./types.mts";

export interface Point {
	origin: "fabricated" | "session";
	provider: string;
	session: string;
	read(): Pick<DecisionInput, "history" | "cue" | "cueSource">;
}

interface ProbeOptions extends DecisionOptions {
	select?: { provider: string; session: string };
	participant: Participant;
	limits: Pick<DecisionInput["limits"], "timeoutMs" | "maxOutputTokens">;
	variant?: { featureIndex: number; sentence?: string; remove: boolean };
}

function errorOf(observed: DecisionResult, removed: Selector | undefined, participant: Participant) {
	if (observed.errors.length) return observed.errors[0].type;
	if (removed && observed.exposure.requests.some((r) => !removedFrom(r, removed))) return "surface";
	const echoed = observed.effective?.responseModel;
	return echoed != null && echoed !== participant.model ? "protocol" : null;
}

/** Read a selected prefix once and score one model choice. No tool or scripted counterpart runs. */
export async function probe(point: Point, { e, extensions }: Declaration, options: ProbeOptions) {
	const { select, participant, variant, limits } = options;
	if (
		!select?.session.trim() ||
		!select.provider.trim() ||
		point.session !== select.session ||
		point.provider !== select.provider ||
		participant.provider !== select.provider
	)
		return null;
	if (point.origin !== "fabricated") throw new Error("This probe host does not accept session data.");
	if (!options.transport && !options.grant) throw new Error("Select a model transport explicitly.");
	const feature = variant && selector(e, variant);
	const removed = variant?.remove ? feature : undefined;
	const { history, cue, cueSource } = point.read();
	const observed = await runDecision(
		{
			extensions,
			tools: e.tools,
			sections: e.sections,
			participant,
			cue,
			cueSource,
			history: cue.task ? [...history, { role: "user", text: cue.task }] : history,
			mode: "next-action",
			limits: { ...limits, maxTurns: 1 },
			knockout: removed,
		},
		options,
	);
	const error = errorOf(observed, removed, participant);
	const choice =
		!error && observed.choice.complete ? { calls: observed.choice.calls, results: observed.choice.results } : undefined;
	const use = choice ? e.check(choice) : null;
	const cost = observed.usage.metadata?.cost;
	return {
		error,
		use,
		reach: reach(observed, feature ? [feature] : e.feature),
		route: route(use, choice && e.alternative?.(choice)),
		tokens: observed.usage.totalTokens,
		cost: typeof cost === "number" ? cost : null,
	};
}
