import { isAbsolute } from "node:path";
import { sealDigest } from "./digest.mts";
import { collectField } from "./field.mts";
import { readEdits, recordEdit, recordEditObservation, type Edit, type EditObservation } from "./ledger.mts";
import {
	candidateRevision,
	declarations,
	fields,
	fixedEvidenceRoot,
	Meter,
	object,
	parseTrialPlan,
	planFile,
	strings,
} from "./measurement.mts";
import { measurementStatus, prepareTrial, runTrials } from "./trial.mts";

async function field(path: string, checkout: string) {
	try {
		const p = object(planFile(path).data);
		fields(p, ["declarations", "source", "period"]);
		if (typeof p.period !== "string" || typeof p.source !== "string" || !isAbsolute(p.source)) throw new Error();
		const { source, period } = p;
		const expectations = (await declarations(checkout, strings(p.declarations, "declarations"))).map((d) => d.e);
		const output = await sealDigest(
			{ evidenceRoot: fixedEvidenceRoot(checkout), commit: candidateRevision(checkout), period, expectations },
			() => collectField({ source, period, expectations }),
		);
		return { output, ok: true };
	} catch {
		// Parser and filesystem errors can include private input or source paths.
		throw new Error(
			"No field digest released. Check the local plan, completed UTC month, consented source and existing seal.",
		);
	}
}

export async function runInstrument(
	command: string,
	path: string,
	checkout: string,
	store: string,
): Promise<{ output: string; ok: boolean }> {
	if (command === "field") return field(path, checkout);
	const { data, digest } = planFile(path);
	if (command === "calibrate") {
		const { runCalibration } = await import("./calibration.mts");
		return runCalibration(checkout, store, data);
	}
	if (command === "ledger") {
		const p = object(data);
		if (p.action === "predict") {
			fields(p, ["action", "id", "rationale", "prediction", "baseline", "candidate", "scope"]);
			recordEdit(store, p as unknown as Edit);
		} else if (p.action === "observe" && typeof p.id === "string") {
			fields(p, ["action", "id", "observed", "scope", "metrics"]);
			recordEditObservation(store, p.id, p as unknown as EditObservation);
		} else if (p.action === "list") {
			fields(p, ["action"]);
			return { output: JSON.stringify(readEdits(store), null, 2), ok: true };
		} else throw new Error("Select predict, observe or list for the private edit ledger");
		return { ok: true, output: JSON.stringify({ recorded: true }) };
	}
	const plan = parseTrialPlan(data);
	const meter = new Meter(plan.budget);
	const setup = await prepareTrial(checkout, store, plan, digest, meter, command);
	if (command === "worlds") return { output: JSON.stringify(measurementStatus(setup), null, 2), ok: true };
	const report = await runTrials(setup);
	return { output: JSON.stringify(report, null, 2), ok: report.complete };
}
