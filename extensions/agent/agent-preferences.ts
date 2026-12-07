import { str, num, nul, lit, union, arr, opt, obj } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { matchesSchema } from "./schema-check.ts";
import { THINKING_LEVELS, configurationModel } from "./configuration.ts";

import { readSettings, type Environment, type Source } from "./settings.ts";
import {
	name,
	presetProperties,
	AgentPreferencesSchema,
	validPresets,
	validPreferences,
	type AgentPreferences,
	type ExecutionPreset,
} from "./preference-schema.ts";
const presetSelectionGuidance =
	"Explicit fields override. Omit preset and model to use the machine preset, or the workspace's configured model on an unrostered installation.";
export function presetParameter(snapshot: PreferenceSnapshot) {
	return opt({ ...name, description: `${presetDeclaration(snapshot)} ${presetSelectionGuidance}` });
}
export const PresetParameter = opt({ ...name, description: presetSelectionGuidance });
const rosterCitation = str({
	minLength: 1,
	maxLength: 512,
	pattern: "\\S",
	description:
		"Creation with an explicit model only. Quote current operator authorisation for this task; cite its source if relayed.",
});
export const RosterOverrideParameter = opt(rosterCitation);
const model = presetProperties.model;
const thinking = union(THINKING_LEVELS.map((level) => lit(level)));
export type PreferenceCatalog = {
	getModel(provider: string, modelId: string): Model<Api> | undefined;
	getModels?(): readonly Model<Api>[];
};
type PreferenceDiagnostic = { field: string; message: string };
type PreferenceSource = Source;
export type PreferenceSnapshot = {
	source: PreferenceSource;
	document?: AgentPreferences;
	diagnostics: PreferenceDiagnostic[];
};
export type ExecutionFields = { model?: string; thinkingLevel?: string; role?: string; checkInMinutes?: number };
type SelectionInput = ExecutionFields & { preset?: string; rosterOverride?: string };
type ExecutionOrigin = "explicit" | "preset" | "defaultPreset" | "retained" | "default";
export type ExecutionSelection = {
	inputDigest: string;
	source: PreferenceSource;
	preset?: string;
	presetNames: string[];
	values: ExecutionFields;
	origins: Partial<Record<keyof ExecutionFields, ExecutionOrigin>>;
	unapplied: string[];
	diagnostics: PreferenceDiagnostic[];
	thinking?: { requested: string; effective: string };
};

const selectionProperties = {
	inputDigest: str({ pattern: "^[a-f0-9]{64}$" }),
	source: obj({
		path: str({ maxLength: 4096 }),
		digest: union([str({ pattern: "^[a-f0-9]{64}$" }), nul()]),
		observedAt: str({ maxLength: 64 }),
		status: union([lit("loaded"), lit("missing"), lit("invalid"), lit("unavailable")]),
	}),
	preset: opt(name),
	presetNames: arr(name, { maxItems: 64, uniqueItems: true }),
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
				opt(union([lit("explicit"), lit("preset"), lit("defaultPreset"), lit("retained"), lit("default")])),
			]),
		),
	),
	unapplied: arr(str({ maxLength: 32 }), { maxItems: 4 }),
	diagnostics: arr(obj({ field: str({ maxLength: 600 }), message: str({ maxLength: 1200 }) }), { maxItems: 512 }),
	thinking: opt(obj({ requested: str({ maxLength: 16 }), effective: str({ maxLength: 16 }) })),
};
const selectionSchema = obj(selectionProperties);

const snapshotSchema = obj({
	source: selectionProperties.source,
	document: opt(AgentPreferencesSchema),
	diagnostics: selectionProperties.diagnostics,
});

export function parsePreferenceSnapshot(value: unknown): PreferenceSnapshot {
	if (!matchesSchema(snapshotSchema, value)) throw new Error("Invalid machine preference snapshot");
	const snapshot = value as PreferenceSnapshot;
	if (snapshot.document === undefined) throw new Error("Machine preference snapshot has no effective settings");
	if (!validPresets(snapshot.document.presets) || !validPreferences(snapshot.document.preferences ?? {}))
		throw new Error("Invalid effective delegation settings");
	return structuredClone(snapshot);
}

export function parseExecutionSelection(value: unknown): ExecutionSelection {
	if (!matchesSchema(selectionSchema, value)) throw new Error("Invalid retained execution selection");
	return structuredClone(value) as ExecutionSelection;
}

function catalogDiagnostics(
	document: AgentPreferences,
	catalog: PreferenceCatalog | undefined,
): PreferenceDiagnostic[] {
	if (!catalog)
		return [
			{ field: "catalog", message: "Local model catalog is unavailable; model and provider checks are unknown." },
		];
	const facts: PreferenceDiagnostic[] = [];
	const preferences = document.preferences;
	const lookup = (identity: string, field: string) => {
		const { provider, modelId } = configurationModel(identity);
		const found = catalog.getModel(provider, modelId);
		if (!found) facts.push({ field, message: `Unknown model in the local catalog: ${identity}` });
		return found;
	};
	const checkPresets = () => {
		for (const [key, preset] of Object.entries(document.presets)) {
			const field = `presets.${key}`;
			const found = lookup(preset.model, `${field}.model`);
			if (
				found &&
				preset.thinkingLevel !== undefined &&
				!getSupportedThinkingLevels(found).includes(preset.thinkingLevel)
			)
				facts.push({
					field: `${field}.thinkingLevel`,
					message: `Unsupported thinking level ${preset.thinkingLevel} for ${preset.model}`,
				});
		}
	};
	const checkExclusions = () => {
		for (const identity of preferences?.excludedModels ?? []) lookup(identity, "preferences.excludedModels");
		const models = catalog.getModels?.();
		for (const providerId of preferences?.excludedProviders ?? []) {
			if (!models)
				facts.push({
					field: "preferences.excludedProviders",
					message: `Provider catalog coverage is unknown: ${providerId}`,
				});
			else if (!models.some((entry) => entry.provider === providerId))
				facts.push({
					field: "preferences.excludedProviders",
					message: `Unknown provider in the local model catalog: ${providerId}`,
				});
		}
	};
	const checkPlanning = () => {
		for (const [identity, budget] of Object.entries(preferences?.contextBudgetTokens ?? {})) {
			const found = lookup(identity, `preferences.contextBudgetTokens.${identity}`);
			if (found && budget > found.contextWindow)
				facts.push({
					field: `preferences.contextBudgetTokens.${identity}`,
					message: `Planning budget ${budget} exceeds catalog capacity ${found.contextWindow}`,
				});
		}
	};
	checkPresets();
	checkExclusions();
	checkPlanning();
	return facts;
}

/** One preset's fact against the machine document: an identity that does not parse, or a matching exclusion. */
function presetDiagnostic(
	key: string,
	model: string,
	preferences: AgentPreferences["preferences"],
): PreferenceDiagnostic | undefined {
	let providerId: string;
	try {
		providerId = configurationModel(model).provider;
	} catch (error) {
		return { field: `presets.${key}.model`, message: error instanceof Error ? error.message : String(error) };
	}
	if (!preferences?.excludedModels?.includes(model) && !preferences?.excludedProviders?.includes(providerId))
		return undefined;
	return {
		field: `presets.${key}`,
		message: `Preset model matches an operator exclusion preference: ${model}; ${preferences?.enforceRoster ? "creation requires an operator-directed roster override" : "this is advisory, not an admission gate"}.`,
	};
}

/** Checks of the machine document against itself; they change only when the document changes. */
function documentDiagnostics(document: AgentPreferences): PreferenceDiagnostic[] {
	const facts: PreferenceDiagnostic[] = [];
	const preferences = document.preferences;
	for (const [key, preset] of Object.entries(document.presets)) {
		const fact = presetDiagnostic(key, preset.model, preferences);
		if (fact !== undefined) facts.push(fact);
	}
	for (const key of preferences?.quotaSubstitutionOrder ?? [])
		if (!Object.hasOwn(document.presets, key))
			facts.push({ field: "preferences.quotaSubstitutionOrder", message: `Unknown preset: ${key}` });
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
	const document: AgentPreferences = {
		version: 1,
		presets: settings.values.presets,
		preferences: settings.values.preferences,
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
			message: `${facts.length - kept.length} diagnostic facts omitted; read current machine preference guidance for bounded catalog evidence.`,
		});
	return kept;
}

/** A citation belongs only to the creation that supplied it. Calls without one keep their own input identity. */
export function creationInputDigest(fields: readonly unknown[], rosterOverride: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify(rosterOverride === undefined ? fields : [...fields, rosterOverride]))
		.digest("hex");
}

export function executionInputDigest(input: SelectionInput): string {
	return creationInputDigest(
		[input.preset, input.model, input.thinkingLevel, input.role, input.checkInMinutes],
		input.rosterOverride,
	);
}

type ResolutionOptions = {
	creation?: boolean;
	role?: boolean;
	checkIn?: boolean;
	reused?: boolean;
	workspaceModel?: string;
};

/** Only an unrostered creation may take a workspace default. */
export function usesWorkspaceWorkerModel(snapshot: PreferenceSnapshot, input: SelectionInput): boolean {
	const { document, diagnostics, source } = snapshot;
	const preferences = document?.preferences;
	return (
		input.model === undefined &&
		input.preset === undefined &&
		input.rosterOverride === undefined &&
		document !== undefined &&
		Object.keys(document.presets).length === 0 &&
		preferences?.defaultPreset === undefined &&
		!preferences?.enforceRoster &&
		!preferences?.excludedModels?.length &&
		!preferences?.excludedProviders?.length &&
		(source.status === "loaded" || source.status === "missing") &&
		!diagnostics.some(({ field }) => ["agent", "agent.presets", "agent.preferences", "coverage"].includes(field))
	);
}

function presetNames(snapshot: PreferenceSnapshot): string[] {
	return Object.keys(snapshot.document?.presets ?? {}).sort();
}

/** Configured presets with their model and reasoning, the machine default first. */
export function presetChoices(snapshot: PreferenceSnapshot): {
	defaultPreset?: string;
	choices: Array<{ value: string; label: string; description: string }>;
} {
	const presets = snapshot.document?.presets ?? {};
	const defaultPreset = snapshot.document?.preferences?.defaultPreset;
	const names = presetNames(snapshot).sort((a, b) => Number(b === defaultPreset) - Number(a === defaultPreset));
	const choices = names.map((preset) => {
		const entry = presets[preset];
		const facts = [entry?.model, entry?.thinkingLevel, preset === defaultPreset ? "machine default" : ""].filter(
			Boolean,
		);
		return { value: preset, label: preset, description: facts.join(" \u00b7 ") };
	});
	return { ...(defaultPreset === undefined ? {} : { defaultPreset }), choices };
}

/** Declarations change with the available names, not a file digest or an unrelated setting. */
export function presetDeclaration(snapshot: PreferenceSnapshot): string {
	return `Presets: ${JSON.stringify(presetNames(snapshot))}.`;
}

export function presetInventory(snapshot: PreferenceSnapshot): string {
	return `Presets: ${JSON.stringify(presetNames(snapshot))}; digest ${snapshot.source.digest ?? "none"}; file ${JSON.stringify(snapshot.source.path)} (${snapshot.source.status}).`;
}

function selectedPreset(snapshot: PreferenceSnapshot, selector: string | undefined): ExecutionPreset | undefined {
	if (selector === undefined) return undefined;
	if (!matchesSchema(name, selector))
		throw new Error(`Invalid preset selector ${JSON.stringify(selector)}. ${presetInventory(snapshot)}`);
	const preset =
		snapshot.document && Object.hasOwn(snapshot.document.presets, selector)
			? snapshot.document.presets[selector]
			: undefined;
	if (!preset)
		throw new Error(
			`Cannot resolve preset ${JSON.stringify(selector)} in ${snapshot.source.path}: ${snapshot.diagnostics.find((fact) => fact.field === "document" || fact.field.startsWith("agent."))?.message ?? (snapshot.source.status === "missing" ? "file is missing" : "preset is absent")}. ${presetInventory(snapshot)}`,
		);
	return preset;
}

function supportsField(field: keyof ExecutionFields, options: ResolutionOptions): boolean {
	if (field === "role") return !!options.role && !options.reused;
	if (field === "checkInMinutes") return !!options.checkIn;
	return !options.reused;
}

function fieldOrigin(
	field: keyof ExecutionFields,
	input: ExecutionFields,
	preset: ExecutionPreset | undefined,
	options: ResolutionOptions,
): ExecutionOrigin {
	if (!supportsField(field, options)) return "retained";
	if (input[field] !== undefined) return "explicit";
	if (preset?.[field] !== undefined) return "preset";
	if (field === "checkInMinutes") return "default";
	return options.creation && !options.reused ? "default" : "retained";
}

function resolveField(
	result: ExecutionSelection,
	field: keyof ExecutionFields,
	input: ExecutionFields,
	preset: ExecutionPreset | undefined,
	defaults: ExecutionFields,
	options: ResolutionOptions,
): void {
	const proposed = input[field] ?? preset?.[field];
	const supported = supportsField(field, options);
	if (!supported && proposed !== undefined) {
		result.unapplied.push(field);
		result.origins[field] = input[field] !== undefined ? "explicit" : "preset";
	}
	const retained: ExecutionFields = { model: defaults.model, thinkingLevel: defaults.thinkingLevel };
	const fallback =
		options.creation && !options.reused
			? field === "thinkingLevel"
				? "off"
				: field === "model"
					? options.workspaceModel
					: undefined
			: defaults[field];
	const value = supported ? (proposed ?? fallback) : retained[field];
	if (value === undefined) return;
	Object.assign(result.values, { [field]: value });
	result.origins[field] = fieldOrigin(field, input, preset, options);
}

function creationSelection(options: ResolutionOptions): boolean {
	return !!options.creation && !options.reused;
}

function presetSelector(
	snapshot: PreferenceSnapshot,
	input: ExecutionFields & { preset?: string },
	options: ResolutionOptions,
): { selector?: string; useDefault: boolean } {
	const useDefault = creationSelection(options) && input.model === undefined && input.preset === undefined;
	const selector = input.preset ?? (useDefault ? snapshot.document?.preferences?.defaultPreset : undefined);
	if (useDefault && selector === undefined && options.workspaceModel === undefined)
		throw new Error(
			`Creation requires model, preset, or preferences.defaultPreset in ${snapshot.source.path}. ${presetInventory(snapshot)} ${snapshot.diagnostics.find((fact) => fact.field === "file")?.message ?? "No defaultPreset is configured."}`,
		);
	return { selector, useDefault };
}

const rosterOverrideGuidance =
	"If the operator directed this choice for this task, pass the exact model and quote that direction in rosterOverride. Otherwise use an allowed preset.";

function requireRosterOverride(
	snapshot: PreferenceSnapshot,
	citation: string | undefined,
	identity: string,
	excluded: boolean,
): PreferenceDiagnostic {
	const reason = excluded ? "matches an operator exclusion" : "matches no preset";
	if (citation === undefined)
		throw new Error(
			`Creation refused by preferences.enforceRoster: ${identity} ${reason}. ${rosterOverrideGuidance} ${presetInventory(snapshot)}`,
		);
	return {
		field: "selection.rosterOverride",
		message: `Roster exception for this creation: ${identity} ${reason}. The caller cited operator direction.`,
	};
}

function modelSelectionDiagnostics(
	snapshot: PreferenceSnapshot,
	input: SelectionInput,
	result: ExecutionSelection,
	options: ResolutionOptions,
): PreferenceDiagnostic[] {
	const identity = result.values.model;
	if (identity === undefined) return [];
	const preferences = snapshot.document?.preferences;
	const providerId = configurationModel(identity).provider;
	const excluded = !!(
		preferences?.excludedModels?.includes(identity) || preferences?.excludedProviders?.includes(providerId)
	);
	const outside = !Object.values(snapshot.document?.presets ?? {}).some((entry) => entry.model === identity);
	const facts: PreferenceDiagnostic[] = [];
	const enforced = creationSelection(options) && preferences?.enforceRoster;
	if (enforced && (excluded || (input.model !== undefined && outside)))
		facts.push(requireRosterOverride(snapshot, input.rosterOverride, identity, excluded));
	if (!options.reused && input.model !== undefined)
		facts.push({
			field: "selection.model",
			message: `Explicit model override: ${input.model}; ${outside ? "matches no preset" : "matches a preset model"}.`,
		});
	if (excluded && !enforced)
		facts.push({
			field: "selection.model",
			message: `Selected model matches an operator exclusion preference: ${identity}; advisory only.`,
		});
	return facts;
}

/** Resolve only supported fields. Retained state is a default, never caller inheritance. */
export function resolveExecutionPreset(
	snapshot: PreferenceSnapshot,
	input: SelectionInput,
	defaults: ExecutionFields,
	options: ResolutionOptions = {},
): ExecutionSelection {
	if (
		input.rosterOverride !== undefined &&
		(!matchesSchema(model, input.model) || !matchesSchema(rosterCitation, input.rosterOverride))
	)
		throw new Error(
			"rosterOverride requires an explicit model and a nonblank operator citation of at most 512 characters.",
		);
	if (
		options.workspaceModel !== undefined &&
		(!creationSelection(options) || !usesWorkspaceWorkerModel(snapshot, input))
	)
		throw new Error("Workspace model selection requires an unrostered creation without a model or preset.");
	const { selector, useDefault } = presetSelector(snapshot, input, options);
	const preset = selectedPreset(snapshot, selector);
	const result: ExecutionSelection = {
		inputDigest: executionInputDigest(input),
		source: { ...snapshot.source },
		...(selector === undefined ? {} : { preset: selector }),
		presetNames: presetNames(snapshot),
		values: {},
		origins: {},
		unapplied: [],
		diagnostics: [],
	};
	for (const field of ["model", "thinkingLevel", "role", "checkInMinutes"] as const) {
		resolveField(result, field, input, preset, defaults, options);
		if (useDefault && result.origins[field] === "preset") result.origins[field] = "defaultPreset";
	}
	result.diagnostics = boundedDiagnostics([
		...modelSelectionDiagnostics(snapshot, input, result, options),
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

/** Operator view omits planning prose but preserves every preset name and model. */
export function renderPreferenceStatus(snapshot: PreferenceSnapshot): string[] {
	return [
		`Preferences: ${snapshot.source.status === "missing" ? "absent" : snapshot.source.status}; default preset: ${snapshot.document?.preferences?.defaultPreset ?? "none"}`,
		`File: ${snapshot.source.path}`,
		`Digest: ${snapshot.source.digest ?? "none"}`,
		...snapshot.diagnostics
			.filter((fact) => fact.field !== "catalog")
			.map((fact) => `Diagnostic ${fact.field}: ${fact.message}`),
		`Roster enforcement: ${snapshot.document?.preferences?.enforceRoster ?? false}`,
		...presetNames(snapshot).map((key) => `Preset ${key}: ${snapshot.document?.presets[key].model}`),
		...(presetNames(snapshot).length ? [] : ["Presets: none"]),
	];
}

/** The only machine preference a worker without staffing controls needs. */
export function renderPlanningBudget(snapshot: PreferenceSnapshot, model?: string): string | undefined {
	const budget = model === undefined ? undefined : snapshot.document?.preferences?.contextBudgetTokens?.[model];
	return budget === undefined ? undefined : `Planning context budget: ${budget} tokens for ${model}.`;
}

export function renderAgentPreferences(snapshot: PreferenceSnapshot): string {
	const { source, document } = snapshot;
	const preferences = document?.preferences;
	const lines = [
		`Staffing preferences: ${JSON.stringify(source.path)} (${source.status}).`,
		`Default preset: ${preferences?.defaultPreset ?? "none"}; enforceRoster: ${preferences?.enforceRoster ?? false}.`,
	];
	if (source.status === "unavailable" || source.status === "invalid")
		lines.push("Previous preferences are not current. Valid environment settings still apply.");
	if (preferences?.enforceRoster) lines.push(rosterOverrideGuidance);
	for (const [label, values] of [
		["Excluded models", preferences?.excludedModels],
		["Excluded providers", preferences?.excludedProviders],
	] as const)
		if (values?.length) lines.push(`${label}:`, ...values.map((value) => JSON.stringify(value)));
	const budgets = Object.entries(preferences?.contextBudgetTokens ?? {});
	if (budgets.length)
		lines.push(
			"Planning context budgets (tokens):",
			...budgets.map(([id, value]) => `${JSON.stringify(id)}: ${value}`),
		);
	if (preferences?.quotaSubstitutionOrder !== undefined)
		lines.push(`Quota substitution order (not automatic): ${JSON.stringify(preferences.quotaSubstitutionOrder)}`);
	if (preferences?.reportingNotes !== undefined)
		lines.push(`Reporting notes: ${JSON.stringify(preferences.reportingNotes)}`);
	for (const [key, { role: _role, ...settings }] of Object.entries(document?.presets ?? {}))
		lines.push(`Preset ${JSON.stringify(key)}: ${JSON.stringify(settings)}`);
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
			`Omitted ${lines.length - output.length} lines; read the machine file for full definitions. Dispatch rechecks the selected values.`,
		);
	return output.join("\n");
}
