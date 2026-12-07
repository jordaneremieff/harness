import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EvaluationSuite } from "./types.mts";

/** A local SDK suite with no remote effects or credentials, for child and CLI tests. */
export function writePiSuite(directory: string, ...cases: EvaluationSuite["cases"]) {
	const path = join(directory, "fixture.eval.mts");
	const suite: EvaluationSuite = {
		schemaVersion: 1,
		id: "fixture",
		title: "Fixture",
		subject: {
			adapter: "pi-sdk",
			kind: "adhoc",
			description: "Fixture",
			config: {},
			variants: [{ id: "baseline", description: "Baseline", config: {} }],
		},
		cases,
		limits: {
			wall: { runTimeoutMs: 20_000, executionTimeoutMs: 10_000 },
			execution: { maxTotal: 8, maxTurnsEach: 1, maxOutputTokensEach: 32 },
			cost: { currency: "USD", maxObserved: 0, enforcement: "observed-after-each-execution", hardCap: false },
		},
		authority: { requestedEffects: { providerNetwork: [], credentials: [], subject: [] } },
		adjudication: { policy: "deterministic-only", criteria: [] },
	};
	const text = `export default ${JSON.stringify(suite)};\n`;
	writeFileSync(path, text);
	return { suite, path, text };
}
