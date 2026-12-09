import { str, int, lit, union, arr, opt, obj, type Schema, type Static } from "@earendil-works/pi-schema";
import { matchesSchema } from "./schema-check.ts";
import { THINKING_LEVELS } from "./configuration.ts";

export const name = str({
	title: "Name",
	description: "Use lowercase letters and digits, with hyphens between parts. Start with a letter.",
	minLength: 1,
	maxLength: 64,
	pattern: "^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$",
});
export const model = str({
	title: "Model",
	description: "Use the exact model identity in provider/model form.",
	format: "model",
	minLength: 3,
	maxLength: 512,
	pattern: "^[^/\\s]+/[^\\s]+$",
});
const provider = str({
	title: "Provider",
	description: "Use the exact provider identity.",
	format: "provider",
	minLength: 1,
	maxLength: 256,
	pattern: "^[^/\\s]+$",
});
const thinkingTitles = {
	off: "Off",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
} satisfies Record<(typeof THINKING_LEVELS)[number], string>;
const notes = str({
	title: "Notes",
	description: "Facts that a delegating agent weighs when it chooses.",
	minLength: 1,
	maxLength: 2000,
});
const labelSchema = obj(
	{
		model,
		thinkingLevel: opt(
			union(
				THINKING_LEVELS.map((level) => lit(level, { title: thinkingTitles[level] })),
				{ title: "Thinking level", description: "Select the Pi thinking level that this label names." },
			),
		),
	},
	{ title: "Label" },
);
export const labelsSchema: Schema<Record<string, Static<typeof labelSchema>>> = {
	type: "object",
	title: "Labels",
	description: "Shorthand names for a model and a thinking level. A label carries no role.",
	propertyNames: name,
	additionalProperties: labelSchema,
	maxProperties: 64,
};
const modelEntry = obj(
	{
		notes: opt(notes),
		contextBudgetTokens: opt(
			int({
				title: "Planning context budget in tokens",
				description: "A planning figure for agents on this model. It does not limit context use.",
				minimum: 1,
				maximum: Number.MAX_SAFE_INTEGER,
			}),
		),
	},
	{ title: "Model" },
);
export const modelsSchema: Schema<Record<string, Static<typeof modelEntry>>> = {
	type: "object",
	title: "Models",
	description: "Notes and planning budgets for the usual models. Models not listed stay available.",
	propertyNames: model,
	additionalProperties: modelEntry,
	maxProperties: 64,
};
const providerEntry = obj({ notes }, { title: "Provider" });
export const providersSchema: Schema<Record<string, Static<typeof providerEntry>>> = {
	type: "object",
	title: "Providers",
	description: "Notes for each provider: meters, shared allowances and routing rules.",
	propertyNames: provider,
	additionalProperties: providerEntry,
	maxProperties: 64,
};
export const excludedModelsSchema = arr(model, {
	title: "Excluded models",
	description: "Exact model identities that creation and configuration refuse.",
	maxItems: 64,
	uniqueItems: true,
});
export const excludedProvidersSchema = arr(provider, {
	title: "Excluded providers",
	description: "Exact provider identities whose models creation and configuration refuse.",
	maxItems: 64,
	uniqueItems: true,
});
export const GUIDANCE_MAX_LENGTH = 4000;

export type Labels = Static<typeof labelsSchema>;
export type ModelNotes = Static<typeof modelsSchema>;
export type ProviderNotes = Static<typeof providersSchema>;

/** The machine's delegation settings: what is available, what binds, and the shorthand labels. */
export type DelegationSettings = {
	labels: Labels;
	models: ModelNotes;
	providers: ProviderNotes;
	excludedModels: string[];
	excludedProviders: string[];
	guidance?: string;
};
export const DelegationSettingsSchema = obj({
	labels: labelsSchema,
	models: modelsSchema,
	providers: providersSchema,
	excludedModels: excludedModelsSchema,
	excludedProviders: excludedProvidersSchema,
	guidance: opt(str({ maxLength: GUIDANCE_MAX_LENGTH })),
});

function wellFormed(value: unknown): boolean {
	if (typeof value === "string") return !/[\u0000\ud800-\udfff]/u.test(value);
	if (Array.isArray(value)) return value.every(wellFormed);
	return (
		value === null ||
		typeof value !== "object" ||
		Object.entries(value).every(([key, item]) => wellFormed(key) && wellFormed(item))
	);
}

export function validValue(schema: object, value: unknown): boolean {
	return matchesSchema(schema, value) && wellFormed(value);
}
export function validDelegationSettings(value: unknown): value is DelegationSettings {
	return validValue(DelegationSettingsSchema, value);
}
