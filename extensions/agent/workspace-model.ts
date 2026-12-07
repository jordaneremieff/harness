import { resolveModelScopeWithDiagnostics, type AgentSessionServices } from "@earendil-works/pi-coding-agent";

type ModelServices = Pick<AgentSessionServices, "settingsManager" | "modelRuntime">;
type ResolveScope = typeof resolveModelScopeWithDiagnostics;

export const WORKSPACE_MODEL_REFUSAL = "No safe Pi workspace model for creation:";

/** Explain a refused implicit model and the two choices that settle it. */
export function workspaceModelRefusal(reason: string): string {
	return `${WORKSPACE_MODEL_REFUSAL} ${reason} Name a model or preset, or set defaultPreset in harness.json.`;
}

type Candidate = ReturnType<ModelServices["modelRuntime"]["getAvailableSnapshot"]>[number];

async function permittedModels({ settingsManager, modelRuntime }: ModelServices, resolveScope: ResolveScope) {
	const patterns = settingsManager.getEnabledModels();
	// Pi reads an empty list as no scope.
	if (!patterns?.length) return { models: modelRuntime.getAvailableSnapshot(), clean: true };
	const scope = await resolveScope(patterns, modelRuntime);
	return {
		models: scope.scopedModels.map(({ model }) => model) as Candidate[],
		clean: scope.diagnostics.length === 0,
		scoped: true,
	};
}

/** Resolve only an exact saved model or one unambiguous workspace-scoped model. */
export async function resolveWorkspaceWorkerModel(
	services: ModelServices,
	resolveScope: ResolveScope = resolveModelScopeWithDiagnostics,
) {
	const { settingsManager, modelRuntime } = services;
	const refusal = (reason: string) => new Error(workspaceModelRefusal(reason));
	if (settingsManager.drainErrors().length > 0) throw refusal("Pi settings could not be read.");
	if (modelRuntime.getError()) throw refusal("the Pi model catalogue has an error.");
	const provider = settingsManager.getDefaultProvider();
	const id = settingsManager.getDefaultModel();
	if ((provider !== undefined || id !== undefined) && (!provider || !id))
		throw refusal("the saved provider and model do not form an exact pair.");
	const permitted = await permittedModels(services, resolveScope);
	const saved = provider && id;
	const model = saved
		? permitted.models.find((candidate) => candidate.provider === provider && candidate.id === id)
		: permitted.scoped && permitted.clean && permitted.models.length === 1
			? permitted.models[0]
			: undefined;
	if (model !== undefined && modelRuntime.hasConfiguredAuth(model.provider)) return model;
	throw refusal(
		saved
			? "the saved model is not available within the workspace's enabled models. It was not replaced."
			: "there is no saved model and the workspace's enabled models do not select exactly one available model.",
	);
}
