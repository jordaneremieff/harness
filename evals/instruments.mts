import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { compareEvidence } from "./comparison.mts";
import { sealDigest } from "./digest.mts";
import { writeExport } from "./export.mts";
import { collectField, fieldManifest, type FieldOptions } from "./field.mts";
import { type Edit, type EditObservation, readEdits, recordEdit, recordEditObservation } from "./ledger.mts";
import {
	candidateRevision,
	type Declaration,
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

function structuralSources(checkout: string, commit: string, items: readonly Declaration[]) {
	const root = realpathSync(checkout);
	const manifest = new Set(fieldManifest(items.map(({ e }) => e)));
	const paths = items
		.filter(({ e }) => manifest.has(e))
		.map(({ e, path }) => [e.id, relative(root, path)] as const)
		.filter(([, path]) => !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
	if (!paths.length) return {};
	const tracked = new Set(
		execFileSync(
			"git",
			["--literal-pathspecs", "ls-tree", "-rz", "--name-only", commit, "--", ...new Set(paths.map(([, path]) => path))],
			{
				cwd: root,
				encoding: "utf8",
			},
		).split("\0"),
	);
	return Object.fromEntries(
		paths
			.filter(([, path]) => tracked.has(path))
			.map(([id, path]) => [
				id,
				createHash("sha256")
					.update(JSON.stringify([id, path]))
					.digest("hex"),
			]),
	);
}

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
		requireClean(checkout);
		const commit = candidateRevision(checkout);
		const items = await declarations(checkout, strings(p.declarations, "declarations"), true);
		const expectations = items.map(({ e }) => e);
		const output = await sealDigest(
			{
				evidenceRoot: fixedEvidenceRoot(checkout),
				commit,
				period,
				expectations,
				declarations: structuralSources(checkout, commit, items),
			},
			async () => {
				const report = await collectField({
					source,
					period,
					expectations,
					cohorts: p.cohorts as FieldOptions["cohorts"],
				});
				requireClean(checkout);
				if (candidateRevision(checkout) !== commit) throw new Error();
				return report;
			},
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
		if (args.length !== 2)
			throw new Error("compare requires two trial exports or one trial export and one monthly field seal");
		const result = await compareEvidence(path, destination, () => fixedEvidenceRoot(checkout));
		return { output: JSON.stringify(result, null, 2), ok: true };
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
		const items = await declarations(checkout, plan.declarations);
		const sources = structuralSources(checkout, summary.candidate.commit, items);
		requireClean(checkout);
		if (!summary.sourceUnchanged || candidateRevision(checkout) !== summary.candidate.commit)
			throw new Error("The source changed during this trial");
		writeExport(destination, {
			commit: summary.candidate.commit,
			set: summary.setDigest,
			split: summary.set,
			variant: summary.variantDigest,
			versions: summary.versions,
			structuralSources: sources,
			baseline: summary.baseline,
			removed: summary.removed,
			noise: summary.noise,
		});
	}
	return { output: JSON.stringify(summary, null, 2), ok: summary.complete };
}
