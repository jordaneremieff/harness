import { isAbsolute } from "node:path";
import { sealDigest } from "./digest.mts";
import { compareExports, writeExport } from "./export.mts";
import { collectField, type FieldOptions } from "./field.mts";
import { type Edit, type EditObservation, readEdits, recordEdit, recordEditObservation } from "./ledger.mts";
import {
	candidateRevision,
	declarations,
	fields,
	fixedEvidenceRoot,
	object,
	parseTrialPlan,
	planFile,
	requireClean,
	strings,
} from "./measurement.mts";
import { runTrial } from "./trial.mts";

async function field(path: string, checkout: string) {
	try {
		const p = object(planFile(path).data);
		fields(p, ["declarations", "source", "period", "cohorts"]);
		if (
			typeof p.period !== "string" ||
			typeof p.source !== "string" ||
			!isAbsolute(p.source) ||
			(p.cohorts !== undefined && !Array.isArray(p.cohorts))
		)
			throw new Error();
		const { source, period } = p;
		const expectations = (await declarations(checkout, strings(p.declarations, "declarations"), true)).map((d) => d.e);
		const output = await sealDigest(
			{ evidenceRoot: fixedEvidenceRoot(checkout), commit: candidateRevision(checkout), period, expectations },
			() => collectField({ source, period, expectations, cohorts: p.cohorts as FieldOptions["cohorts"] }),
		);
		return { output, ok: true };
	} catch {
		throw new Error(
			"No field digest released. Check the local plan, closed UTC month, consented source and existing seal.",
		);
	}
}

function ledger(store: string, data: unknown) {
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
	} else throw new Error("Select predict, observe or list for the private ledger");
	return { output: JSON.stringify({ recorded: true }), ok: true };
}

export async function runInstrument(
	command: string,
	args: string[],
	checkout: string,
	store: string,
): Promise<{ output: string; ok: boolean }> {
	const [path, destination] = args;
	if (command === "compare") {
		if (args.length !== 2) throw new Error("compare requires two local export files");
		return { output: JSON.stringify(compareExports(path, destination), null, 2), ok: true };
	}
	if (!path || args.length > (command === "trial" ? 2 : 1)) throw new Error(`Invalid arguments for ${command}`);
	if (command === "field") return field(path, checkout);
	const { data, digest } = planFile(path);
	if (command === "ledger") return ledger(store, data);
	if (command !== "trial") throw new Error("Unknown measurement command");
	const plan = parseTrialPlan(data);
	if (destination) requireClean(checkout);
	const { summary } = await runTrial(checkout, store, plan, digest);
	if (destination) {
		requireClean(checkout);
		if (!summary.sourceUnchanged || candidateRevision(checkout) !== summary.candidate.commit)
			throw new Error("The source changed during this trial");
		writeExport(destination, {
			commit: summary.candidate.commit,
			set: summary.setDigest,
			split: summary.set,
			variant: summary.variantDigest,
			versions: summary.versions,
			baseline: summary.baseline,
			removed: summary.removed,
			noise: summary.noise,
		});
	}
	return { output: JSON.stringify(summary, null, 2), ok: summary.complete };
}
