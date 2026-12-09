/**
 * The creation input of an ordinary session's agent_spawn and agent_brief, and the operator's New
 * agent form that produces the same input. One schema and one validation path serve the tools and
 * the form; the form adds no field that the tools lack.
 */
import { bool, compile, num, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { PresetParameter, RosterOverrideParameter, type PreferenceSnapshot } from "./agent-preferences.ts";
import { BRIEF_KINDS, briefInputProblems, briefRefusal, renderBrief } from "./brief.ts";
import { THINKING_LEVELS } from "./configuration.ts";
import { HandleSchema } from "./profile-schema.ts";
import { HANDLE_PATTERN } from "./identity.ts";
import type { AgentConversationSummary } from "./dashboard-types.ts";

/** Provider tool declarations retain an explicit string type. */
const StringEnum = <const T extends readonly string[]>(values: T): Schema<T[number]> => ({
	type: "string",
	enum: [...values],
});

export const SPAWN_CHECK_IN = opt(
	num({
		minimum: 0,
		maximum: 35791,
		description: "Minutes while unanswered. Defaults to agent.checkInMinutes; 0 disables.",
	}),
);

/** Creation fields shared by agent_spawn and agent_brief in an ordinary session. */
export const SPAWN_FIELDS = {
	handle: opt(HandleSchema),
	preset: PresetParameter,
	rosterOverride: RosterOverrideParameter,
	role: opt(
		str({
			maxLength: 2000,
			description: "Save to a new agent's profile, with or without a handle. Ignored on reuse.",
		}),
	),
	cwd: opt(str()),
	name: opt(str({ maxLength: 256 })),
	model: opt(str({ description: "Exact provider/model ID." })),
	thinkingLevel: opt(StringEnum(THINKING_LEVELS)),
	trust: opt(bool()),
};
export const SpawnParameters = obj({ ...SPAWN_FIELDS, prompt: opt(str()), checkInMinutes: SPAWN_CHECK_IN }, {});
export const SPAWN_CREATION_KEYS = Object.keys(SPAWN_FIELDS);

/** One model the creating host can run, with the reasoning levels Pi supports for it. */
export interface NewAgentModel {
	readonly identity: string;
	readonly name?: string;
	readonly levels?: readonly string[];
	/** Why a machine preference advises against it. Advice, not a refusal, unless the roster is enforced. */
	readonly excluded?: string;
}

/** A configured preset as the form shows it. */
export interface NewAgentPreset {
	readonly name: string;
	readonly model: string;
	readonly thinkingLevel?: string;
	readonly role?: string;
	readonly checkInMinutes?: number;
}

/** The defaults the New agent form shows before anything starts. */
export interface NewAgentDefaults {
	readonly cwd: string;
	readonly presets: readonly NewAgentPreset[];
	/** The machine default preset, which applies when neither preset nor model is chosen. */
	readonly preset?: string;
	/** Where the answer to the first message goes, in plain words. */
	readonly ownership: string;
	/** Models the creating host can run; absent when the host cannot list them. */
	readonly models?: readonly NewAgentModel[];
	/** True when an excluded model needs an operator-directed override. */
	readonly enforceRoster?: boolean;
	/** Check-in minutes when the field is blank. */
	readonly checkInMinutes: number;
	/** Fields this host cannot apply at creation. */
	readonly unsupported?: readonly ("checkIn" | "trust")[];
}

/** The validated creation input: agent_spawn's own fields, and the brief kind when the prompt is a rendered brief. */
export interface NewAgentRequest {
	readonly spawn: Readonly<Record<string, unknown>>;
	readonly brief?: string;
	/** One identity per form until a start succeeds, so a retry after a lost answer never creates a second agent. */
	readonly requestId?: string;
}

/** What the New agent form hands its host. */
export interface NewAgentInput {
	readonly request: NewAgentRequest;
	readonly onCreated: (row: AgentConversationSummary) => void;
}

/** "message" sends the task as written; a brief kind renders the agent_brief structure from the same fields. */
export const START_CHOICES = [
	{ value: "message", label: "Plain message", description: "Your words, as written" },
	...BRIEF_KINDS.map((kind) => ({
		value: kind,
		label: `${kind[0]?.toUpperCase()}${kind.slice(1)} brief`,
		description: {
			task: "Objective, done-when and report",
			lead: "Owns the whole result, may delegate",
			review: "Judges evidence independently",
			partner: "Shares the inquiry, may challenge the frame",
			handoff: "Continues existing work",
		}[kind],
	})),
] as const;

const spawnValidator = compile(SpawnParameters);
const ROSTER_CITATION = "The operator chose this model in the /agent new form.";

const text = (value: string | undefined) => (value ?? "").trim();

function briefName(task: string): string {
	const line = task.split(/\r?\n/u, 1)[0]?.replace(/\s+/gu, " ").trim() ?? "";
	return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

function checkIn(value: string): number | undefined {
	const typed = value.trim();
	if (!typed) return undefined;
	const minutes = Number(typed);
	if (!/^\d+(?:\.\d+)?$/u.test(typed) || !Number.isFinite(minutes) || minutes > 35791)
		throw new Error("Check-in takes minutes from 0 through 35791, or blank for the default.");
	return minutes;
}

type RequestDefaults = Pick<NewAgentDefaults, "cwd" | "models" | "presets" | "enforceRoster" | "unsupported">;

/**
 * Under an enforced roster, a model the operator picks here (directly or through the preset he
 * chose) that is excluded or matches no preset carries his own choice as the roster override,
 * which agent_spawn accepts only with an explicit model. A default he did not pick carries none.
 */
function rosterChoice(
	values: Readonly<Record<string, string>>,
	defaults: RequestDefaults,
	fields: Record<string, unknown>,
) {
	if (!defaults.enforceRoster) return;
	const model = text(values.model);
	const preset = defaults.presets.find((entry) => entry.name === text(values.preset));
	const chosen = model || preset?.model;
	if (!chosen) return;
	const excluded = defaults.models?.some((entry) => entry.identity === chosen && entry.excluded);
	const outside = !defaults.presets.some((entry) => entry.model === chosen);
	if (!excluded && !(model && outside)) return;
	fields.model = chosen;
	fields.rosterOverride = ROSTER_CITATION;
}

/** The execution and identity fields, each present only when the operator set it. */
function creationFields(values: Readonly<Record<string, string>>, defaults: RequestDefaults): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	const set = (key: string, value: unknown) => {
		if (value !== undefined && value !== "") fields[key] = value;
	};
	set("preset", text(values.preset));
	set("model", text(values.model));
	set("thinkingLevel", text(values.thinkingLevel));
	set("name", text(values.name));
	// A typed handle always reaches the schema, so a bare "@" is refused rather than dropped.
	if (text(values.handle)) {
		fields.handle = text(values.handle).replace(/^@/u, "");
		if (!new RegExp(HANDLE_PATTERN, "u").test(String(fields.handle)))
			throw new Error("Handle: use lowercase letters, digits and single hyphens, starting with a letter.");
	}
	set("role", text(values.role));
	if (text(values.cwd) !== defaults.cwd) set("cwd", text(values.cwd));
	if (!defaults.unsupported?.includes("checkIn")) set("checkInMinutes", checkIn(values.checkInMinutes ?? ""));
	if (!defaults.unsupported?.includes("trust") && (values.trust === "yes" || values.trust === "no"))
		fields.trust = values.trust === "yes";
	rosterChoice(values, defaults, fields);
	return fields;
}

/** The rendered agent_brief text for a brief kind, after agent_brief's own section checks. */
function briefPrompt(start: string, task: string, values: Readonly<Record<string, string>>): string {
	const input = { kind: start, objective: task, endCondition: values.endCondition, result: values.result };
	const problems = briefInputProblems(input, SPAWN_CREATION_KEYS).map((problem) =>
		problem
			.replace(/^objective/u, "Task")
			.replace(/^endCondition/u, "Done when")
			.replace(/^result/u, "Report"),
	);
	if (problems.length) throw new Error(briefRefusal(problems, []));
	return renderBrief(input).text;
}

/**
 * The form's staged values as agent_spawn input, checked by the tool's own schema and, for a
 * brief, by agent_brief's own section checks. A problem throws with the field to change.
 */
export function newAgentRequest(values: Readonly<Record<string, string>>, defaults: RequestDefaults): NewAgentRequest {
	const task = text(values.task);
	const start = values.start || "message";
	const fields = creationFields(values, defaults);
	if (start !== "message") {
		fields.prompt = briefPrompt(start, task, values);
		// A brief's first line is its kind, so an unnamed agent takes its name from the task.
		fields.name ??= briefName(task);
	} else if (task) fields.prompt = values.task;
	const errors = spawnValidator.errors(fields);
	if (errors.length)
		throw new Error(
			errors
				.map((error) => `${error.path.replace(/^\//u, "") || "input"}: ${error.message}`)
				.slice(0, 3)
				.join("; "),
		);
	return { spawn: fields, ...(start === "message" ? {} : { brief: start }) };
}

/** The model and reasoning that creation is expected to select, in the order agent_spawn resolves them. */
export function expectedExecution(
	values: Readonly<Record<string, string>>,
	defaults: Pick<NewAgentDefaults, "presets" | "preset" | "models" | "unsupported">,
): string {
	const presetName = text(values.preset) || (text(values.model) ? "" : (defaults.preset ?? ""));
	const preset = defaults.presets.find((entry) => entry.name === presetName);
	const model = text(values.model) || preset?.model;
	const thinking = text(values.thinkingLevel) || preset?.thinkingLevel || "off";
	if (!model) return `The workspace's configured model · ${thinking} reasoning`;
	const source = text(values.model) ? "chosen" : `preset ${preset?.name}`;
	const advice = defaults.models?.find((entry) => entry.identity === model)?.excluded;
	// A host that cannot apply a check-in at creation applies none, a preset's included.
	const checkIn = defaults.unsupported?.includes("checkIn")
		? undefined
		: text(values.checkInMinutes) || (text(values.task) ? preset?.checkInMinutes : undefined);
	return `${model} · ${thinking} reasoning · ${source}${checkIn ? ` · check-in ${checkIn} min` : ""}${advice ? ` · advice: ${advice}` : ""}`;
}

/** A model's exclusion advice from the machine preferences, or undefined when none applies. */
function exclusion(identity: string, snapshot: PreferenceSnapshot): string | undefined {
	const preferences = snapshot.document?.preferences;
	const provider = identity.slice(0, identity.indexOf("/"));
	if (preferences?.excludedModels?.includes(identity)) return "excluded model";
	if (preferences?.excludedProviders?.includes(provider)) return "excluded provider";
	return undefined;
}

/** The form's defaults from the machine preferences and the models the creating host can run. */
export function newAgentDefaults(
	snapshot: PreferenceSnapshot,
	options: {
		readonly cwd: string;
		readonly ownership: string;
		readonly models?: readonly Model<Api>[];
		readonly checkInMinutes: number;
		readonly unsupported?: NewAgentDefaults["unsupported"];
	},
): NewAgentDefaults {
	const presets = snapshot.document?.presets ?? {};
	const preset = snapshot.document?.preferences?.defaultPreset;
	const names = Object.keys(presets).sort((a, b) => Number(b === preset) - Number(a === preset) || a.localeCompare(b));
	return {
		cwd: options.cwd,
		ownership: options.ownership,
		presets: names.map((name) => ({ name, ...presets[name] })) as NewAgentPreset[],
		...(preset === undefined ? {} : { preset }),
		...(options.models === undefined
			? {}
			: {
					models: options.models.map((model) => {
						const identity = `${model.provider}/${model.id}`;
						const excluded = exclusion(identity, snapshot);
						return {
							identity,
							...(model.name ? { name: model.name } : {}),
							levels: getSupportedThinkingLevels(model),
							...(excluded === undefined ? {} : { excluded }),
						};
					}),
				}),
		...(snapshot.document?.preferences?.enforceRoster ? { enforceRoster: true } : {}),
		checkInMinutes: options.checkInMinutes,
		...(options.unsupported?.length ? { unsupported: options.unsupported } : {}),
	};
}
