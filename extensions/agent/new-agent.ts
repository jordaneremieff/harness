/**
 * The creation input of an ordinary session's agent_spawn and agent_brief, and the Agent app's
 * form that produces the same input. One schema and one validation path serve the tools and
 * the form; the form adds no field that the tools lack.
 */
import { bool, compile, num, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { LabelParameter, ExclusionOverrideParameter, type PreferenceSnapshot } from "./agent-preferences.ts";
import { briefInputProblems, briefRefusal, renderBrief } from "./brief.ts";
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
	label: LabelParameter,
	exclusionOverride: ExclusionOverrideParameter,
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
	/** Why the machine settings exclude it; choosing it in the form carries the operator's override. */
	readonly excluded?: string;
	/** The machine settings' notes on this model and on its provider, shown beside the choice. */
	readonly notes?: string;
	readonly providerNotes?: string;
}

/** A configured label as the form shows it. */
export interface NewAgentLabel {
	readonly name: string;
	readonly model: string;
	readonly thinkingLevel?: string;
}

/** The defaults the New agent form shows before anything starts. */
export interface NewAgentDefaults {
	readonly cwd: string;
	readonly labels: readonly NewAgentLabel[];
	/** True when the installation configures labels or usual models, so creation needs a chosen model or label. */
	readonly modelRequired?: boolean;
	/** Where the answer to the first message goes, in plain words. */
	readonly ownership: string;
	/** Models the creating host can run; absent when the host cannot list them. */
	readonly models?: readonly NewAgentModel[];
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

const spawnValidator = compile(SpawnParameters);
const FORM_CITATION = "The operator chose this model in the /agent new form.";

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

type RequestDefaults = Pick<NewAgentDefaults, "cwd" | "models" | "labels" | "unsupported">;

/**
 * An excluded model that the operator picks here, directly or through the label he chose, carries his own
 * choice as the exclusion override.
 */
function exclusionChoice(
	values: Readonly<Record<string, string>>,
	defaults: RequestDefaults,
	fields: Record<string, unknown>,
) {
	const label = defaults.labels.find((entry) => entry.name === text(values.label));
	const chosen = text(values.model) || label?.model;
	if (chosen && defaults.models?.some((entry) => entry.identity === chosen && entry.excluded))
		fields.exclusionOverride = FORM_CITATION;
}

/** The execution and identity fields, each present only when the operator set it. */
function creationFields(values: Readonly<Record<string, string>>, defaults: RequestDefaults): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	const set = (key: string, value: unknown) => {
		if (value !== undefined && value !== "") fields[key] = value;
	};
	set("label", text(values.label));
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
	exclusionChoice(values, defaults, fields);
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
	defaults: Pick<NewAgentDefaults, "labels" | "modelRequired" | "models" | "unsupported">,
): string {
	const label = defaults.labels.find((entry) => entry.name === text(values.label));
	const model = text(values.model) || label?.model;
	const thinking = text(values.thinkingLevel) || label?.thinkingLevel || "off";
	if (!model)
		return defaults.modelRequired
			? "Choose a model or a label for this task"
			: `The workspace's configured model · ${thinking} reasoning`;
	const source = text(values.model) ? "chosen" : `label ${label?.name}`;
	const excluded = defaults.models?.find((entry) => entry.identity === model)?.excluded;
	const checkIn = defaults.unsupported?.includes("checkIn") ? undefined : text(values.checkInMinutes);
	return `${model} · ${thinking} reasoning · ${source}${checkIn ? ` · check-in ${checkIn} min` : ""}${excluded ? ` · ${excluded}: starts on your choice` : ""}`;
}

/** Why the machine settings exclude a model, or undefined when they do not. */
function exclusion(identity: string, snapshot: PreferenceSnapshot): string | undefined {
	const document = snapshot.document;
	const provider = identity.slice(0, identity.indexOf("/"));
	if (document?.excludedModels.includes(identity)) return "excluded model";
	if (document?.excludedProviders.includes(provider)) return "excluded provider";
	return undefined;
}

/** The form's defaults from the machine delegation settings and the models the creating host can run. */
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
	const labels = snapshot.document?.labels ?? {};
	const modelRequired = Object.keys(labels).length > 0 || Object.keys(snapshot.document?.models ?? {}).length > 0;
	return {
		cwd: options.cwd,
		ownership: options.ownership,
		labels: Object.keys(labels)
			.sort()
			.map((name) => ({ name, ...labels[name] })),
		...(modelRequired ? { modelRequired } : {}),
		...(options.models === undefined
			? {}
			: {
					models: options.models.map((model) => {
						const identity = `${model.provider}/${model.id}`;
						const excluded = exclusion(identity, snapshot);
						const notes = snapshot.document?.models[identity]?.notes;
						const providerNotes = snapshot.document?.providers[model.provider]?.notes;
						return {
							identity,
							...(model.name ? { name: model.name } : {}),
							levels: getSupportedThinkingLevels(model),
							...(excluded === undefined ? {} : { excluded }),
							...(notes ? { notes } : {}),
							...(providerNotes ? { providerNotes } : {}),
						};
					}),
				}),
		checkInMinutes: options.checkInMinutes,
		...(options.unsupported?.length ? { unsupported: options.unsupported } : {}),
	};
}
