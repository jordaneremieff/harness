import assert from "node:assert/strict";
import { it } from "node:test";
import { resolveWorkspaceWorkerModel } from "./workspace-model.ts";

type Model = { provider: string; id: string };
const a: Model = { provider: "acme", id: "a" };
const b: Model = { provider: "acme", id: "b" };

function services(options: {
	provider?: string;
	id?: string;
	enabled?: string[];
	available?: Model[];
	auth?: boolean;
	settingsErrors?: unknown[];
}) {
	const settingsManager = {
		drainErrors: () => options.settingsErrors ?? [],
		getDefaultProvider: () => options.provider,
		getDefaultModel: () => options.id,
		getEnabledModels: () => options.enabled,
	};
	const modelRuntime = {
		getError: () => undefined,
		getAvailableSnapshot: () => options.available ?? [a, b],
		hasConfiguredAuth: () => options.auth ?? true,
	};
	return { settingsManager, modelRuntime } as unknown as Parameters<typeof resolveWorkspaceWorkerModel>[0];
}

const scope = (models: Model[], diagnostics: unknown[] = []) =>
	(async () => ({ scopedModels: models.map((model) => ({ model })), diagnostics })) as unknown as Parameters<
		typeof resolveWorkspaceWorkerModel
	>[1];

it("uses the exact saved model only inside the enabled scope", async () => {
	assert.deepEqual(await resolveWorkspaceWorkerModel(services({ provider: "acme", id: "b" })), b);
	assert.deepEqual(await resolveWorkspaceWorkerModel(services({ provider: "acme", id: "b", enabled: [] })), b);
	assert.deepEqual(
		await resolveWorkspaceWorkerModel(services({ provider: "acme", id: "b", enabled: ["acme/*"] }), scope([a, b])),
		b,
	);
	await assert.rejects(
		resolveWorkspaceWorkerModel(services({ provider: "acme", id: "b", enabled: ["acme/a"] }), scope([a])),
		/not available within the workspace's enabled models\. It was not replaced\..*Name a model or label for the task\./u,
	);
});

it("without a saved model, takes only a single warning-free enabled model", async () => {
	assert.deepEqual(await resolveWorkspaceWorkerModel(services({ enabled: ["acme/a"] }), scope([a])), a);
	for (const [enabled, resolved] of [
		[["acme/*"], scope([a, b])],
		[["acme/a"], scope([a], [{ message: "warning" }])],
		[undefined, scope([])],
	] as const) {
		await assert.rejects(
			resolveWorkspaceWorkerModel(services({ enabled: enabled as string[] | undefined }), resolved),
			/do not select exactly one available model/u,
		);
	}
});

it("refuses a half-saved pair, unreadable settings and a provider without credentials", async () => {
	await assert.rejects(resolveWorkspaceWorkerModel(services({ provider: "acme" })), /exact pair/u);
	await assert.rejects(
		resolveWorkspaceWorkerModel(services({ settingsErrors: [new Error("bad")] })),
		/could not be read/u,
	);
	await assert.rejects(
		resolveWorkspaceWorkerModel(services({ provider: "acme", id: "a", auth: false })),
		/not replaced/u,
	);
});
