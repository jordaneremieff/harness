import { arr, bool, int, obj, opt, str, unknown, type Schema } from "@earendil-works/pi-schema";

export const QUERY_KINDS = ["tool", "command", "skill", "prompt", "model", "context_file", "setting"] as const;
export type QueryKind = (typeof QUERY_KINDS)[number];
export type MatchMode = "exact" | "substring";

export const LIMIT_MIN = 1;
export const LIMIT_MAX = 100;
export const LIMIT_DEFAULT = 20;
export const NAME_MAX = 256;

const stringEnum = <const T extends readonly string[]>(
	values: T,
	options?: { description?: string },
): Schema<T[number]> => ({
	type: "string",
	enum: values,
	...(options?.description ? { description: options.description } : {}),
});

const registryParams = obj({
	kind: opt(
		stringEnum(QUERY_KINDS, {
			description:
				"model: chat catalogue only. context_file: observed paths. setting: fresh values from responding loaded publishers.",
		}),
	),
	name: opt(
		str({
			minLength: 1,
			maxLength: NAME_MAX,
			description: "Exact or substring name. Skills also match skill:<name>; models use provider/id.",
		}),
	),
	match: opt(
		stringEnum(["exact", "substring"] as const, {
			description: "Case-sensitive name match (default exact).",
		}),
	),
	search: opt(
		str({
			minLength: 1,
			maxLength: NAME_MAX,
			description:
				"Whitespace-separated terms that must all match case-insensitively in names, descriptions, guidance, namespaces, or env names.",
		}),
	),
	detail: opt(
		bool({
			description: "Return parameter and output schemas plus promptGuidelines. Requires kind tool and exact name.",
		}),
	),
	provider: opt(str({ minLength: 1, maxLength: NAME_MAX, description: "Exact provider ID (kind model only)." })),
	available: opt(bool({ description: "Filter cached availability (kind model only)." })),
	health: opt(
		bool({
			description: "Kind model only. True runs an offline catalogue review for expiry cues, auth gaps, and conflicts.",
		}),
	),
	limit: opt(
		int({
			minimum: LIMIT_MIN,
			maximum: LIMIT_MAX,
			description: `Maximum records returned (default ${LIMIT_DEFAULT}, max ${LIMIT_MAX}).`,
		}),
	),
});

export const RegistryParams = registryParams as typeof registryParams & {
	readonly properties: Readonly<Record<string, Schema>>;
};

export const RegistryOutputSchema = obj(
	{
		outcome: str(),
		total: opt(int({ minimum: 0 })),
		truncated: opt(bool()),
		records: opt(arr(unknown())),
	},
	{ open: true },
);

export const REGISTRY_DESCRIPTION = [
	"Read-only metadata lookup for host facts, harness settings, chat models, and session resources (tools, commands, skills, prompts, context_file).",
	"Use visible tools directly; use tool_search for deferred activation and codemode api(...) for script discovery.",
	"Call with {} for current model, thinking level, context usage, and Pi host paths.",
	"Use kind setting for live effective harness values, origins, diagnostics, and redacted secret state.",
	"Use kind model for catalogue metadata, cached availability, configured auth, or health:true offline review.",
].join(" ");
