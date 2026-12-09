import { str, num, nul, lit, union, arr, opt, obj } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { matchesSchema } from "./schema-check.ts";
import { THINKING_LEVELS, configurationModel } from "./configuration.ts";

import { readSettings, type Environment, type Source } from "./settings.ts";
import {
	name,
	model,
	DelegationSettingsSchema,
	validDelegationSettings,
	type DelegationSettings,
} from "./preference-schema.ts";

const labelSelectionGuidance =
	"Shorthand for a model and thinking level; it carries no role. Explicit model and thinkingLevel win over it.";
export function labelParameter(snapshot: PreferenceSnapshot) {
	return opt({ ...name, description: `${labelDeclaration(snapshot)} ${labelSelectionGuidance}` });
}
export const LabelParameter = opt({ ...name, description: labelSelectionGuidance });
const exclusionCitation = str({
	minLength: 1,
	maxLength: 512,
	pattern: "\\S",
	description:
		"Only to use an excluded model or provider. Quote the operator's current direction for this task; cite its source if relayed.",
});
export const ExclusionOverrideParameter = opt(exclusionCitation);
const thinking = union(THINKING_LEVELS.map((level) => lit(level)));
export type PreferenceCatalog = {
	getModel(provider: string, modelId: string): Model<Api> | undefined;
	getModels?(): readonly Model<Api>[];
};
type PreferenceDiagnostic = { field: string; message: string };
type PreferenceSource = Source;
export type PreferenceSnapshot = {
	source: PreferenceSource;
	document?: DelegationSettings;
	diagnostics: PreferenceDiagnostic[];
};
export type ExecutionFields = { model?: string; thinkingLevel?: string; role?: string; checkInMinutes?: number };
type SelectionInput = ExecutionFields & { label?: string; exclusionOverride?: string };
type ExecutionOrigin = "explicit" | "label" | "retained" | "default";
export type ExecutionSelection = {
	inputDigest: string;
	source: PreferenceSource;
	label?: string;
	labelNames: string[];
	values: ExecutionFields;
	origins: Partial<Record<keyof ExecutionFields, ExecutionOrigin>>;
	unapplied: string[];
	diagnostics: PreferenceDiagnostic[];
	thinking?: { requested: string; effective: string };
};

const sourceSchema = obj({
	path: str({ maxLength: 4096 }),
	digest: union([str({ pattern: "^[a-f0-9]{64}$" }), nul()]),
	observedAt: str({ maxLength: 64 }),
	status: union([lit("loaded"), lit("missing"), lit("invalid"), lit("unavailable")]),
});
const diagnosticsSchema = arr(obj({ field: str({ maxLength: 600 }), message: str({ maxLength: 1200 }) }), {
	maxItems: 512,
});
const snapshotSchema = obj({
	source: sourceSchema,
	document: opt(DelegationSettingsSchema),
	diagnostics: diagnosticsSchema,
});
const selectionSchema = obj({
	inputDigest: str({ pattern: "^[a-f0-9]{64}$" }),
	source: sourceSchema,
	label: opt(name),
	labelNames: arr(name, { maxItems: 64, uniqueItems: true }),
	values: obj({
		model: opt(model),
		thinkingLevel: opt(thinking),
		role: opt(str({ maxLength: 2000 })),
		checkInMinutes: opt(num({ minimum: 0, maximum: 35791 })),
	}),
	origins: obj(
		Object.fromEntries(
			["model", "thinkingLevel", "role", "checkInMinutes"].map((field) => [
				field,
				opt(union([lit("explicit"), lit("label"), lit("retained"), lit("default")])),
			]),
		),
	),
	unapplied: arr(str({ maxLength: 32 }), { maxItems: 4 }),
	diagnostics: diagnosticsSchema,
	thinking: opt(obj({ requested: str({ maxLength: 16 }), effective: str({ maxLength: 16 }) })),
});

export function parsePreferenceSnapshot(value: unknown): PreferenceSnapshot {
	if (!matchesSchema(snapshotSchema, value)) throw new Error("Invalid machine delegation snapshot");
	const snapshot = value as PreferenceSnapshot;
	if (snapshot.document === undefined) throw new Error("Machine delegation snapshot has no effective settings");
	if (!validDelegationSettings(snapshot.document)) throw new Error("Invalid effective delegation settings");
	return structuredClone(snapshot);
}

export function parseExecutionSelection(value: unknown): ExecutionSelection {
	if (!matchesSchema(selectionSchema, value)) throw new Error("Invalid retained execution selection");
	return structuredClone(value) as ExecutionSelection;
}

function catalogDiagnostics(
	document: DelegationSettings,
	catalog: PreferenceCatalog | undefined,
): PreferenceDiagnostic[] {
	if (!catalog)
		return [
			{ field: "catalog", message: "Local model catalog is unavailable; model and provider checks are unknown." },
		];
	const facts: PreferenceDiagnostic[] = [];
	const lookup = (identity: string, field: string) => {
		const { provider, modelId } = configurationModel(identity);
		const found = catalog.getModel(provider, modelId);
		if (!found) facts.push({ field, message: `Unknown model in the local catalog: ${identity}` });
		return found;
	};
	for (const [key, label] of Object.entries(document.labels)) {
		const found = lookup(label.model, `labels.${key}.model`);
		if (found && label.thinkingLevel !== undefined && !getSupportedThinkingLevels(found).includes(label.thinkingLevel))
			facts.push({
				field: `labels.${key}.thinkingLevel`,
				message: `Unsupported thinking level ${label.thinkingLevel} for ${label.model}`,
			});
	}
	for (const [identity, entry] of Object.entries(document.models)) {
		const found = lookup(identity, `models.${identity}`);
		if (found && entry.contextBudgetTokens !== undefined && entry.contextBudgetTokens > found.contextWindow)
			facts.push({
				field: `models.${identity}.contextBudgetTokens`,
				message: `Planning budget ${entry.contextBudgetTokens} exceeds catalog capacity ${found.contextWindow}`,
			});
	}
	for (const identity of document.excludedModels) lookup(identity, "excludedModels");
	const models = catalog.getModels?.();
	for (const providerId of document.excludedProviders) {
		if (!models)
			facts.push({ field: "excludedProviders", message: `Provider catalog coverage is unknown: ${providerId}` });
		else if (!models.some((entry) => entry.provider === providerId))
			facts.push({ field: "excludedProviders", message: `Unknown provider in the local model catalog: ${providerId}` });
	}
	return facts;
}

function excluded(document: DelegationSettings | undefined, identity: string): boolean {
	return !!(
		document?.excludedModels.includes(identity) ||
		document?.excludedProviders.includes(configurationModel(identity).provider)
	);
}

/** Checks of the machine document against itself; they change only when the document changes. */
function documentDiagnostics(document: DelegationSettings): PreferenceDiagnostic[] {
	const facts: PreferenceDiagnostic[] = [];
	for (const [key, label] of Object.entries(document.labels)) {
		try {
			if (excluded(document, label.model))
				facts.push({ field: `labels.${key}`, message: `Label names an excluded model: ${label.model}` });
		} catch (error) {
			facts.push({ field: `labels.${key}.model`, message: error instanceof Error ? error.message : String(error) });
		}
	}
	return facts;
}

/**
 * One read of the machine document. `snapshot` adds the local catalog checks for creation and receipts.
 * `prompt` leaves them out: a provider can change its model list during a session, and the prompt section
 * then keeps its bytes until the machine document changes.
 */
export function readPreferenceViews(
	agentDir = process.env.PI_AGENT_DIR ?? getAgentDir(),
	catalog?: PreferenceCatalog,
	env?: Environment,
): { snapshot: PreferenceSnapshot; prompt: PreferenceSnapshot } {
	const settings = readSettings({ agentDir, env });
	const { labels, models, providers, excludedModels, excludedProviders, guidance } = settings.values;
	const document: DelegationSettings = {
		labels,
		models,
		providers,
		excludedModels,
		excludedProviders,
		...(guidance === undefined ? {} : { guidance }),
	};
	const read = settings.diagnostics.map((fact) => ({ field: fact.field, message: `${fact.source}: ${fact.message}` }));
	const own = documentDiagnostics(document);
	let checks: PreferenceDiagnostic[];
	try {
		checks = catalogDiagnostics(document, catalog);
	} catch {
		checks = [{ field: "catalog", message: "Local catalog checks are unavailable." }];
	}
	return {
		snapshot: { source: settings.source, document, diagnostics: [...read, ...checks, ...own] },
		prompt: { source: settings.source, document, diagnostics: [...read, ...own] },
	};
}

/** Read effective delegation settings; file status never substitutes for field validation. */
export function readAgentPreferences(
	agentDir = process.env.PI_AGENT_DIR ?? getAgentDir(),
	catalog?: PreferenceCatalog,
	env?: Environment,
): PreferenceSnapshot {
	return readPreferenceViews(agentDir, catalog, env).snapshot;
}

function boundedDiagnostics(facts: PreferenceDiagnostic[]): PreferenceDiagnostic[] {
	const kept: PreferenceDiagnostic[] = [];
	let size = 0;
	for (const fact of facts) {
		const length = JSON.stringify(fact).length;
		if (size + length > 4000) break;
		kept.push({ ...fact });
		size += length;
	}
	if (kept.length < facts.length)
		kept.push({
			field: "coverage",
			message: `${facts.length - kept.length} diagnostic facts omitted; read the current machine delegation settings for bounded catalog evidence.`,
		});
	return kept;
}

/** A citation belongs only to the selection that supplied it. Calls without one keep their own input identity. */
export function creationInputDigest(fields: readonly unknown[], exclusionOverride: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify(exclusionOverride === undefined ? fields : [...fields, exclusionOverride]))
		.digest("hex");
}

export function executionInputDigest(input: SelectionInput): string {
	return creationInputDigest(
		[input.label, input.model, input.thinkingLevel, input.role, input.checkInMinutes],
		input.exclusionOverride,
	);
}

type ResolutionOptions = {
	creation?: boolean;
	role?: boolean;
	checkIn?: boolean;
	reused?: boolean;
	workspaceModel?: string;
};

/** Only an installation that configures no labels and no usual models lets a creation take the workspace model. */
export function usesWorkspaceModel(snapshot: PreferenceSnapshot, input: SelectionInput): boolean {
	const { document, diagnostics, source } = snapshot;
	return (
		input.model === undefined &&
		input.label === undefined &&
		document !== undefined &&
		Object.keys(document.labels).length === 0 &&
		Object.keys(document.models).length === 0 &&
		(source.status === "loaded" || source.status === "missing") &&
		!diagnostics.some(({ field }) => ["document", "agent", "agent.labels", "agent.models", "coverage"].includes(field))
	);
}

function labelNames(snapshot: PreferenceSnapshot): string[] {
	return Object.keys(snapshot.document?.labels ?? {}).sort();
}

/** Declarations change with the available names, not a file digest or an unrelated setting. */
export function labelDeclaration(snapshot: PreferenceSnapshot): string {
	return `Labels: ${JSON.stringify(labelNames(snapshot))}.`;
}

function choiceInventory(snapshot: PreferenceSnapshot): string {
	const labels = Object.entries(snapshot.document?.labels ?? {})
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, label]) => `${key} = ${label.model}${label.thinkingLevel ? ` at ${label.thinkingLevel}` : ""}`);
	const models = Object.keys(snapshot.document?.models ?? {}).sort();
	return `Labels: ${JSON.stringify(labels)}; usual models: ${JSON.stringify(models)}; file ${JSON.stringify(snapshot.source.path)} (${snapshot.source.status}).`;
}

function selectedLabel(snapshot: PreferenceSnapshot, selector: string | undefined) {
	if (selector === undefined) return undefined;
	if (!matchesSchema(name, selector))
		throw new Error(`Invalid label ${JSON.stringify(selector)}. ${choiceInventory(snapshot)}`);
	const label =
		snapshot.document && Object.hasOwn(snapshot.document.labels, selector)
			? snapshot.document.labels[selector]
			: undefined;
	if (!label) throw new Error(`Unknown label ${JSON.stringify(selector)}. ${choiceInventory(snapshot)}`);
	return label;
}

function supportsField(field: keyof ExecutionFields, options: ResolutionOptions): boolean {
	if (field === "role") return !!options.role && !options.reused;
	if (field === "checkInMinutes") return !!options.checkIn;
	return !options.reused;
}

function creationSelection(options: ResolutionOptions): boolean {
	return !!options.creation && !options.reused;
}

type LabelValues = { model: string; thinkingLevel?: string } | undefined;

function assign(
	result: ExecutionSelection,
	field: keyof ExecutionFields,
	value: string | number | undefined,
	origin: ExecutionOrigin,
): void {
	if (value === undefined) return;
	Object.assign(result.values, { [field]: value });
	result.origins[field] = origin;
}

/** A creation's value for an omitted field: thinking off, the workspace model when permitted, otherwise none. */
function creationDefault(field: keyof ExecutionFields, options: ResolutionOptions): string | undefined {
	if (field === "thinkingLevel") return "off";
	return field === "model" ? options.workspaceModel : undefined;
}

function resolveField(
	result: ExecutionSelection,
	field: keyof ExecutionFields,
	input: ExecutionFields,
	label: LabelValues,
	defaults: ExecutionFields,
	options: ResolutionOptions,
): void {
	const fromLabel = field === "model" || field === "thinkingLevel" ? label?.[field] : undefined;
	const proposed = input[field] ?? fromLabel;
	const proposedOrigin = input[field] !== undefined ? "explicit" : "label";
	if (!supportsField(field, options)) {
		if (proposed !== undefined) {
			result.unapplied.push(field);
			result.origins[field] = proposedOrigin;
		}
		const retained = field === "model" || field === "thinkingLevel" ? defaults[field] : undefined;
		assign(result, field, retained, "retained");
		return;
	}
	if (proposed !== undefined) assign(result, field, proposed, proposedOrigin);
	else if (creationSelection(options)) assign(result, field, creationDefault(field, options), "default");
	else assign(result, field, defaults[field], field === "checkInMinutes" ? "default" : "retained");
}

/** Exclusions bind every newly selected model; a retained model is not a new selection. */
function exclusionDiagnostics(
	snapshot: PreferenceSnapshot,
	input: SelectionInput,
	result: ExecutionSelection,
): PreferenceDiagnostic[] {
	const identity = result.values.model;
	if (identity === undefined || result.origins.model === "retained") return [];
	if (!excluded(snapshot.document, identity)) return [];
	if (input.exclusionOverride === undefined)
		throw new Error(
			`Selection refused: ${identity} is excluded in ${snapshot.source.path}. Choose another model, or pass exclusionOverride quoting the operator's direction for this task. ${choiceInventory(snapshot)}`,
		);
	return [
		{
			field: "selection.exclusionOverride",
			message: `Exclusion override for this selection: ${identity}. The caller cited operator direction.`,
		},
	];
}

/** Resolve only supported fields. Retained state is a default, never caller inheritance. */
export function resolveExecution(
	snapshot: PreferenceSnapshot,
	input: SelectionInput,
	defaults: ExecutionFields,
	options: ResolutionOptions = {},
): ExecutionSelection {
	if (input.exclusionOverride !== undefined && !matchesSchema(exclusionCitation, input.exclusionOverride))
		throw new Error("exclusionOverride requires a nonblank operator citation of at most 512 characters.");
	if (options.workspaceModel !== undefined && (!creationSelection(options) || !usesWorkspaceModel(snapshot, input)))
		throw new Error(
			"Workspace model selection requires a creation without a model or label on an installation without labels or usual models.",
		);
	const label = selectedLabel(snapshot, input.label);
	if (
		creationSelection(options) &&
		input.model === undefined &&
		label === undefined &&
		options.workspaceModel === undefined
	)
		throw new Error(`Creation requires a model or label: choose one for this task. ${choiceInventory(snapshot)}`);
	const result: ExecutionSelection = {
		inputDigest: executionInputDigest(input),
		source: { ...snapshot.source },
		...(input.label === undefined ? {} : { label: input.label }),
		labelNames: labelNames(snapshot),
		values: {},
		origins: {},
		unapplied: [],
		diagnostics: [],
	};
	for (const field of ["model", "thinkingLevel", "role", "checkInMinutes"] as const)
		resolveField(result, field, input, label, defaults, options);
	result.diagnostics = boundedDiagnostics([
		...exclusionDiagnostics(snapshot, input, result),
		...(options.workspaceModel === undefined
			? []
			: [{ field: "selection.model", message: "Selected the workspace's configured Pi model." }]),
		...snapshot.diagnostics.map((fact) => ({ ...fact })),
	]);
	return result;
}

/** Add execution evidence without changing the requested snapshot. */
export function effectiveExecutionSelection(
	selection: ExecutionSelection,
	effective: string | undefined,
): ExecutionSelection {
	return {
		...selection,
		...(selection.values.thinkingLevel === undefined || effective === undefined
			? {}
			: { thinking: { requested: selection.values.thinkingLevel, effective } }),
	};
}

function labelLine(key: string, label: { model: string; thinkingLevel?: string }): string {
	return `${key} = ${label.model}${label.thinkingLevel ? ` at ${label.thinkingLevel}` : ""}`;
}

/** Operator view omits notes and guidance but keeps every label, exclusion count and file fact. */
export function renderPreferenceStatus(snapshot: PreferenceSnapshot): string[] {
	const document = snapshot.document;
	return [
		`Delegation settings: ${snapshot.source.status === "missing" ? "absent" : snapshot.source.status}`,
		`File: ${snapshot.source.path}`,
		`Digest: ${snapshot.source.digest ?? "none"}`,
		...snapshot.diagnostics
			.filter((fact) => fact.field !== "catalog")
			.map((fact) => `Diagnostic ${fact.field}: ${fact.message}`),
		`Excluded: ${document?.excludedModels.length ?? 0} models, ${document?.excludedProviders.length ?? 0} providers`,
		`Usual models: ${Object.keys(document?.models ?? {}).length}; provider notes: ${Object.keys(document?.providers ?? {}).length}`,
		...Object.entries(document?.labels ?? {})
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, label]) => `Label ${labelLine(key, label)}`),
		...(labelNames(snapshot).length ? [] : ["Labels: none"]),
	];
}

/** The only machine setting a worker without staffing controls needs. */
export function renderPlanningBudget(snapshot: PreferenceSnapshot, identity?: string): string | undefined {
	const budget = identity === undefined ? undefined : snapshot.document?.models[identity]?.contextBudgetTokens;
	return budget === undefined ? undefined : `Planning context budget: ${budget} tokens for ${identity}.`;
}

/** The planning budget of one exact model, or undefined. */
export function planningBudget(snapshot: PreferenceSnapshot, identity: string): number | undefined {
	return snapshot.document?.models[identity]?.contextBudgetTokens;
}

const DELEGATION_RULES = [
	"You choose the model and the thinking level for each task. A label is shorthand for a model and a level; it carries no role.",
	"Any model in Pi's catalog that is not excluded is available; the models listed here are the usual ones.",
	"Creation and model changes refuse excluded models and providers unless exclusionOverride quotes the operator's direction for this task.",
	"When a provider's usage limit blocks an agent you own, configure it to an allowed model of another provider, send the work again, and report the change in one line.",
];

function choiceLines(document: DelegationSettings | undefined): string[] {
	const lines: string[] = [];
	const labels = Object.entries(document?.labels ?? {});
	if (labels.length) lines.push("Labels:", ...labels.map(([key, label]) => `- ${labelLine(key, label)}`));
	const models = Object.entries(document?.models ?? {});
	if (models.length)
		lines.push(
			"Models:",
			...models.map(([identity, entry]) => {
				const budget =
					entry.contextBudgetTokens === undefined
						? ""
						: ` (planning context budget ${entry.contextBudgetTokens} tokens)`;
				return `- ${JSON.stringify(identity)}${budget}${entry.notes === undefined ? "" : `: ${JSON.stringify(entry.notes)}`}`;
			}),
		);
	const providers = Object.entries(document?.providers ?? {});
	if (providers.length)
		lines.push(
			"Providers:",
			...providers.map(([id, entry]) => `- ${JSON.stringify(id)}: ${JSON.stringify(entry.notes)}`),
		);
	return lines;
}

export function renderAgentPreferences(snapshot: PreferenceSnapshot): string {
	const { source, document } = snapshot;
	const lines = [`Delegation settings: ${JSON.stringify(source.path)} (${source.status}).`, ...DELEGATION_RULES];
	if (source.status === "unavailable" || source.status === "invalid")
		lines.push("The machine file is not current. Valid environment settings still apply.");
	if (!Object.keys(document?.labels ?? {}).length && !Object.keys(document?.models ?? {}).length)
		lines.push("No labels or usual models are configured; a creation without a model uses the workspace's Pi model.");
	for (const [label, values] of [
		["Excluded models", document?.excludedModels],
		["Excluded providers", document?.excludedProviders],
	] as const)
		if (values?.length) lines.push(`${label}: ${values.map((value) => JSON.stringify(value)).join(", ")}`);
	lines.push(...choiceLines(document));
	if (document?.guidance !== undefined) lines.push(`Guidance: ${JSON.stringify(document.guidance)}`);
	for (const { field, message } of snapshot.diagnostics)
		lines.push(`Diagnostic ${JSON.stringify(field)}: ${JSON.stringify(message)}`);
	return boundedLines(lines);
}

function boundedLines(lines: string[]): string {
	const output: string[] = [];
	let size = 0;
	for (const line of lines) {
		if (size + line.length > 12000) break;
		output.push(line);
		size += line.length + 1;
	}
	if (output.length < lines.length)
		output.push(
			`Omitted ${lines.length - output.length} lines; read the machine file for full settings. Dispatch rechecks the selected values.`,
		);
	return output.join("\n");
}
