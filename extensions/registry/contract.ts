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
			description: "Skills also accept skill:<name>.",
		}),
	),
	match: opt(
		stringEnum(["exact", "substring"] as const, {
			description: "Case-sensitive name match (default exact).",
		}),
	),
	kind: opt(
		stringEnum(QUERY_KINDS, {
			description:
				"model: chat only. context_file: observed paths only. setting: fresh values from responding loaded publishers.",
		}),
	),
	search: opt(
		str({
			minLength: 1,
			maxLength: NAME_MAX,
			description:
				"Every whitespace-separated term must match a case-insensitive substring of a name or description, tool guidance or namespace (name or alias), model display name, or setting environment name. No file contents.",
		}),
	),
	detail: opt(
		bool({
			description: "Return parameters and promptGuidelines. Requires kind tool and exact name; no search or contains.",
		}),
	),
	provider: opt(str({ minLength: 1, maxLength: NAME_MAX, description: "Exact provider ID; kind model only." })),
	available: opt(bool({ description: "Filter cached availability; kind model only." })),
	health: opt(
		bool({
			description: "Kind model only. True shows offline flags, reasons and check scope; false is a regular lookup.",
		}),
	),
	contains: opt(
		str({
			minLength: CONTAINS_MIN,
			maxLength: CONTAINS_MAX,
			description: "Case-insensitive literal in one uniquely resolved file-backed skill or prompt.",
		}),
	),
	limit: opt(
		int({
			minimum: LIMIT_MIN,
			maximum: LIMIT_MAX,
			description: `Records per page (default ${LIMIT_DEFAULT}).`,
		}),
	),
	cursor: opt(
		str({
			minLength: 1,
			maxLength: CURSOR_MAX_BYTES,
			description: "Cursor from the previous page. Pass it alone.",
		}),
	),
});
export const RegistryParams = registryParams as typeof registryParams & {
	readonly properties: Readonly<Record<string, Schema>>;
};

export const REGISTRY_DESCRIPTION = [
	"Read-only metadata lookup for session tools, commands, skills, prompts, chat models, observed context-file paths, and harness settings. It reports provenance and exact model, host and context details; it does not activate or call tools.",
	"Use visible tools directly. For deferred activation, use the built-in tool_search when present. Inside codemode scripts, use api(...) (or searchTools, describeTool and describeNamespace) when present.",
	"Use search with a short task phrase when the name is unknown. If no record matches, change a term or list a kind. Use exact name and kind for full model metadata or resource provenance, and detail for tool parameters without activation. Use contains to quote matching lines from a resolved skill or prompt.",
	"Use kind model and name provider/id for model selection facts. Cached availability does not establish credential validity or remote health. Use kind setting for configured values, origins, validity and diagnostics; these do not prove that edits took effect. Secrets show set/unset only.",
	"With no arguments, read the current model, thinking level, context usage, and host facts. The context estimate is not a remaining budget. Partial, unavailable, or not_yet_observed results do not establish absence.",
].join(" ");
