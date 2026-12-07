import { validateSuite } from "./core.mts";
import type { EvaluationSuite } from "./types.mts";

export type {
	EvaluationCheck,
	EvaluationSuite,
	JsonValue,
	TranscriptEvent,
	UsageSummary,
} from "./types.mts";
export { defineExpectations, route } from "./expectation.mts";
export type { Call, Choice, Cue, Expectation, Feature, Need, Route, SetName } from "./expectation.mts";

export function defineSuite<T extends EvaluationSuite>(suite: T): T {
	validateSuite(suite);
	return suite;
}
