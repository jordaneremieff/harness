import { bool, int, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import {
	CONTAINS_MAX,
	CONTAINS_MIN,
	CURSOR_MAX_BYTES,
	LIMIT_DEFAULT,
	LIMIT_MAX,
	LIMIT_MIN,
	NAME_MAX,
	NAME_MIN,
	QUERY_KINDS,
} from "./query.ts";

/** Plain `{ type: "string", enum: [...] }` so providers without anyOf/const support accept the declaration. */
const stringEnum = <const T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): Schema<T[number]> => ({
	type: "string",
	enum: values,
	...(options?.description ? { description: options.description } : {}),
	...(options?.default ? { default: options.default } : {}),
});

const registryParams = obj({
	name: opt(
		str({
			minLength: NAME_MIN,
			maxLength: NAME_MAX,
			description: "Exact case-sensitive resource name. A skill also answers to its skill:<name> invocation form.",
		}),
	),
	match: opt(
		stringEnum(["exact", "substring"] as const, {
			description: "Name comparison mode; exact is the default. Both are case-sensitive.",
		}),
	),
	kind: opt(
		stringEnum(QUERY_KINDS, {
			description:
				"Resource kind. model queries chat models only, not classifiers or image models; context_file returns prior observed paths only. setting inspects fresh configured values from responding loaded publishers.",
		}),
	),
	search: opt(
		str({
			minLength: 1,
			maxLength: NAME_MAX,
			description:
				"Case-insensitive search that requires every whitespace-separated term as a literal substring, in any order, in any searched field: names, descriptions, tool guidance, and tool namespace names and aliases, not file contents. Models search canonical and display names; settings search names, descriptions, and environment variable names.",
		}),
	),
	detail: opt(
		bool({
			description: "Return parameters and promptGuidelines for kind tool and one exact name; no search or contains.",
		}),
	),
	provider: opt(str({ minLength: 1, maxLength: NAME_MAX, description: "Exact provider ID; requires kind model." })),
	available: opt(bool({ description: "Filter cached availability; requires kind model. Not remote health." })),
	health: opt(
		bool({
			description:
				"With kind model, true returns flagged local catalog records with reasons and checked boundaries. Offline only; false is an ordinary model query.",
		}),
	),
	contains: opt(
		str({
			minLength: CONTAINS_MIN,
			maxLength: CONTAINS_MAX,
			description: "Literal, case-insensitive content query against one uniquely resolved file-backed skill or prompt.",
		}),
	),
	limit: opt(
		int({
			minimum: LIMIT_MIN,
			maximum: LIMIT_MAX,
			description: `Records per page; default ${LIMIT_DEFAULT}.`,
		}),
	),
	cursor: opt(
		str({
			minLength: 1,
			maxLength: CURSOR_MAX_BYTES,
			description: "Opaque continuation from a previous page. Pass it as the only argument.",
		}),
	),
});
export const RegistryParams = registryParams as typeof registryParams & {
	readonly properties: Readonly<Record<string, Schema>>;
};

export const REGISTRY_DESCRIPTION = [
	"Read-only lookup of session tools, commands, skills, prompts, chat models, observed context-file paths, and harness settings. Use visible tools directly when they fit.",
	"Use search with a short task phrase when the name is unknown. If no record matches, change a term or list a kind. Use exact name and kind for full model metadata or resource provenance, and detail for tool parameters without activation. Use contains to quote matching lines from a resolved skill or prompt.",
	"Use kind model and name provider/id for model selection facts. Cached availability does not establish credential validity or remote health. Use kind setting for configured values, origins, validity and diagnostics; these do not prove that edits took effect. Secrets show set/unset only.",
	"With no arguments, read the current model, thinking level, context usage, and host facts. The context estimate is not a remaining budget. Partial, unavailable, or not_yet_observed results do not establish absence.",
].join(" ");
