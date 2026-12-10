import type { Catalogue, Entry, Json, Saved } from "./protocol.ts";

/** One drift finding: where it is and what is wrong. */
export type Finding = { where: string; problem: string };

const MODEL_REFERENCE = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function savedValues(entry: Entry): Json[] {
	return Object.values(entry.saved)
		.filter((saved): saved is Saved & { present: true } => saved?.present === true)
		.map((saved) => saved.value as Json);
}

function strings(value: Json, found: string[] = []): string[] {
	if (typeof value === "string") found.push(value);
	else if (Array.isArray(value)) for (const item of value) strings(item, found);
	else if (value && typeof value === "object") for (const item of Object.values(value)) strings(item, found);
	return found;
}

/**
 * Model references (`provider/id`, optionally `:level`) in saved values that no authenticated model
 * matches, when the host lists any. A reference counts when its provider has an authenticated model, or when it sits in
 * Pi's `enabledModels`; other slash-separated text, such as a path, is not a model reference.
 */
function unknownModels(entry: Entry, available: Set<string>, providers: Set<string>): string[] {
	const unknown = new Set<string>();
	for (const text of savedValues(entry).flatMap((value) => strings(value))) {
		if (!MODEL_REFERENCE.test(text)) continue;
		const reference = text.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
		if (!available.size || available.has(reference)) continue;
		if (providers.has(reference.slice(0, reference.indexOf("/"))) || entry.id === "pi:/enabledModels")
			unknown.add(reference);
	}
	return [...unknown];
}

function entryFindings(entry: Entry, available: Set<string>, providers: Set<string>): Finding[] {
	const where = entry.id;
	const findings: Finding[] = entry.diagnostics.map((problem) => ({ where, problem }));
	if (!savedValues(entry).length) return findings;
	const problems: string[] = [];
	if (entry.kind === "unregistered")
		problems.push(
			entry.group === "pi"
				? "Pi's settings schema does not declare this key."
				: "No loaded extension declares this key.",
		);
	if (entry.kind === "deprecated") problems.push("Pi marks this setting as deprecated.");
	if (entry.env?.set && !entry.env.secret)
		problems.push(`${entry.env.name} is set, so the saved value has no effect here.`);
	for (const model of unknownModels(entry, available, providers))
		problems.push(`No authenticated model matches ${model}.`);
	return [...findings, ...problems.map((problem) => ({ where, problem }))];
}

/**
 * Drift between the saved settings and what this process loads: values that Pi's schema or an
 * owner rejects, sections that no loaded extension owns, environment values that mask saved
 * ones, and model references that no authenticated model matches.
 */
export function doctor(catalogue: Catalogue): Finding[] {
	const available = new Set(catalogue.models.map((model) => model.id));
	const providers = new Set([...available].map((id) => id.slice(0, id.indexOf("/"))));
	const findings = catalogue.entries.flatMap((entry) => entryFindings(entry, available, providers));
	for (const owner of catalogue.owners)
		if (owner.group === "harness" && owner.section && owner.state !== "available")
			findings.push({ where: `harness:/${owner.owner}`, problem: owner.detail });
	return dedupe(findings);
}

function dedupe(findings: Finding[]): Finding[] {
	const seen = new Set<string>();
	return findings.filter((finding) => {
		const key = `${finding.where}\0${finding.problem}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export function doctorReport(findings: Finding[]): string {
	if (!findings.length) return "Doctor found no settings drift.";
	const lines = findings.map((finding) => `- ${finding.where}: ${finding.problem}`);
	return [`Doctor found ${findings.length} settings problem${findings.length === 1 ? "" : "s"}:`, ...lines].join("\n");
}
