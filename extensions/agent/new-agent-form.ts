/**
 * The New agent form: every creation option of agent_spawn and agent_brief, with the machine
 * defaults staged. The task comes first and Ctrl+S starts from any field; the other fields keep
 * their defaults until changed.
 */
import { randomUUID } from "node:crypto";
import { THINKING_LEVELS } from "./configuration.ts";
import { expectedExecution, newAgentRequest, START_CHOICES, type NewAgentDefaults } from "./new-agent.ts";
import { type Choice, type FieldSpec, Form } from "./view-form.ts";
import type { ViewHost } from "./view-model.ts";
import { plainLine } from "./view-text.ts";

/** The staged values a New form keeps across openings until a creation succeeds. */
export type NewAgentDraft = Record<string, string>;

const ANY = "";

function presetChoices(defaults: NewAgentDefaults): Choice[] {
	const fallback = defaults.preset ? `machine default: ${defaults.preset}` : "the workspace's configured model";
	return [
		{ value: ANY, label: "Default", description: fallback },
		...defaults.presets.map((preset) => ({
			value: preset.name,
			label: preset.name,
			description: plainLine([preset.model, preset.thinkingLevel].filter(Boolean).join(" · ")),
		})),
	];
}

const providerOf = (identity: string) => identity.slice(0, identity.indexOf("/"));

function providerChoices(defaults: NewAgentDefaults): Choice[] {
	const counts = new Map<string, number>();
	for (const model of defaults.models ?? [])
		counts.set(providerOf(model.identity), (counts.get(providerOf(model.identity)) ?? 0) + 1);
	return [
		{ value: ANY, label: "Any provider" },
		...[...counts]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([provider, count]) => ({
				value: provider,
				label: plainLine(provider),
				description: `${count} ${count === 1 ? "model" : "models"}`,
			})),
	];
}

function modelChoices(defaults: NewAgentDefaults, values: Readonly<Record<string, string>>): Choice[] {
	const provider = values.provider ?? ANY;
	const models = (defaults.models ?? [])
		.filter((model) => !provider || providerOf(model.identity) === provider)
		.sort((a, b) => a.identity.localeCompare(b.identity));
	return [
		{ value: ANY, label: "From preset", description: "The preset or machine default decides" },
		...models.map((model) => ({
			value: model.identity,
			label: plainLine(model.identity),
			description: plainLine(
				[
					model.name && model.name !== model.identity ? model.name : "",
					model.excluded ? `advice: ${model.excluded}` : "",
				]
					.filter(Boolean)
					.join(" · "),
			),
		})),
	];
}

function levelChoices(defaults: NewAgentDefaults, values: Readonly<Record<string, string>>): Choice[] {
	const model = defaults.models?.find((entry) => entry.identity === values.model);
	const levels = model?.levels?.length ? model.levels : THINKING_LEVELS;
	return [
		{ value: ANY, label: "From preset", description: "The preset's level, otherwise off" },
		...levels.map((level) => ({ value: level, label: level })),
	];
}

const briefShown = (values: Readonly<Record<string, string>>) => (values.start ?? "message") !== "message";

function fields(defaults: NewAgentDefaults, draft: NewAgentDraft): FieldSpec[] {
	const value = (id: string, fallback = "") => draft[id] ?? fallback;
	const listed = defaults.models !== undefined;
	return [
		{
			kind: "area",
			id: "task",
			label: "Task",
			value: value("task"),
			rows: 4,
			hint: "The first message. Leave it empty to create an idle agent.",
		},
		{
			kind: "choice",
			id: "start",
			label: "Start as",
			value: value("start", "message"),
			choices: START_CHOICES,
			rows: START_CHOICES.length,
			hint: "A brief adds the structure agent_brief gives: kind, done-when and report.",
		},
		{
			kind: "area",
			id: "endCondition",
			label: "Done when",
			value: value("endCondition"),
			rows: 2,
			when: briefShown,
		},
		{ kind: "area", id: "result", label: "Report", value: value("result"), rows: 2, when: briefShown },
		{
			kind: "choice",
			id: "preset",
			label: "Preset",
			value: value("preset"),
			choices: presetChoices(defaults),
			rows: Math.min(8, defaults.presets.length + 1),
			hint: "A preset sets model and reasoning. Model and Reasoning below override it.",
		},
		...(listed
			? [
					{
						kind: "choice" as const,
						id: "provider",
						label: "Provider",
						value: value("provider"),
						choices: providerChoices(defaults),
						rows: 6,
						hint: "Narrows the model list.",
					},
					{
						kind: "choice" as const,
						id: "model",
						label: "Model",
						value: value("model"),
						choices: (values: Readonly<Record<string, string>>) => modelChoices(defaults, values),
						filter: true,
						rows: 7,
						hint: "Type a family such as opus, gpt or glm to narrow.",
					},
				]
			: [
					{
						kind: "text" as const,
						id: "model",
						label: "Model",
						value: value("model"),
						placeholder: "provider/model, or blank for the preset",
					},
				]),
		{
			kind: "choice",
			id: "thinkingLevel",
			label: "Reasoning",
			value: value("thinkingLevel"),
			choices: (values) => levelChoices(defaults, values),
			rows: 8,
			hint: "Pi clamps the level to the model.",
		},
		{ kind: "info", id: "runs", label: "Runs as", value: (values) => expectedExecution(values, defaults) },
		{ kind: "text", id: "name", label: "Name", value: value("name"), placeholder: "optional display name" },
		{
			kind: "text",
			id: "handle",
			label: "Handle",
			value: value("handle"),
			placeholder: "optional @handle",
			hint: "A handle names a standing agent. An existing handle is reused with its settings.",
		},
		{
			kind: "area",
			id: "role",
			label: "Role",
			value: value("role"),
			rows: 2,
			hint: "Saved on the new agent's profile. A preset's role applies only to a new handle.",
		},
		{ kind: "text", id: "cwd", label: "Directory", value: value("cwd", defaults.cwd) },
		...(defaults.unsupported?.includes("checkIn")
			? []
			: [
					{
						kind: "text" as const,
						id: "checkInMinutes",
						label: "Check-in",
						value: value("checkInMinutes"),
						placeholder: `blank: the preset's, else ${defaults.checkInMinutes ? `${defaults.checkInMinutes} min` : "off"}`,
						hint: "Minutes until this session's model is reminded of an unanswered task. 0 turns it off.",
					},
				]),
		...(defaults.unsupported?.includes("trust")
			? []
			: [
					{
						kind: "choice" as const,
						id: "trust",
						label: "Trust",
						value: value("trust", "ask"),
						choices: [
							{ value: "ask", label: "Saved decision, else ask me" },
							{ value: "yes", label: "Trust project files", description: "Load its extensions and settings" },
							{ value: "no", label: "Do not trust", description: "Start without them" },
						],
						hint: "Project resources in the directory load only with trust.",
					},
				]),
	];
}

/** Open the New agent form; `submit` receives the validated agent_spawn input. */
export function newAgentForm(options: {
	readonly defaults: NewAgentDefaults;
	readonly draft: NewAgentDraft;
	readonly host: ViewHost;
	readonly submit: (
		request: ReturnType<typeof newAgentRequest>,
	) => ReturnType<ConstructorParameters<typeof Form>[0]["submit"]>;
}): Form {
	const { defaults, draft } = options;
	let requestId = randomUUID();
	return new Form({
		title: "New conversation",
		heading: "Start a Durable agent",
		intro: `${defaults.ownership} Closing this view does not stop it. Ctrl+S starts from any field; blank fields keep their defaults.`,
		fields: fields(defaults, draft),
		action: { label: "Start" },
		submitKey: "ctrl+s",
		host: options.host,
		change: (values) => {
			for (const key of Object.keys(draft)) delete draft[key];
			Object.assign(draft, values);
		},
		validate: (values) => {
			try {
				newAgentRequest(values, defaults);
				return undefined;
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		},
		submit: async (values) => {
			const result = await options.submit({ ...newAgentRequest(values, defaults), requestId });
			requestId = randomUUID();
			return result;
		},
	});
}
