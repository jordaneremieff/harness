import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { labelsSchema, modelsSchema, validDelegationSettings, validValue } from "./preference-schema.ts";
import { machineConfig } from "./settings-fixture.mts";

const preferenceOverride = process.env.PI_HARNESS_FILE;
delete process.env.PI_HARNESS_FILE;
after(() => {
	if (preferenceOverride !== undefined) process.env.PI_HARNESS_FILE = preferenceOverride;
});

import type { Api, Model } from "@earendil-works/pi-ai";
import {
	effectiveExecutionSelection,
	labelDeclaration,
	labelParameter,
	parseExecutionSelection,
	parsePreferenceSnapshot,
	planningBudget,
	readAgentPreferences,
	renderAgentPreferences,
	renderPlanningBudget,
	renderPreferenceStatus,
	resolveExecution,
	usesWorkspaceModel,
} from "./agent-preferences.ts";

const catalogModel = {
	provider: "acme",
	id: "model-x",
	name: "Test",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
} as Model<Api>;
const catalog = {
	getModel: (provider: string, model: string) =>
		provider === "acme" && model === "model-x" ? catalogModel : undefined,
	getModels: () => [catalogModel],
};
const settings = () => ({
	labels: {
		review: { model: "acme/model-x", thinkingLevel: "high" },
		economy: { model: "acme/model-x" },
	},
	models: { "acme/model-x": { notes: "Prefer source evidence", contextBudgetTokens: 2000 } },
	providers: { acme: { notes: "Shared meter" } },
	excludedModels: ["acme/model-x"],
	excludedProviders: ["other"],
	guidance: "State catalog limits",
});
function fixture(t: { after(fn: () => void): void }) {
	const root = mkdtempSync(join(tmpdir(), "agent-preferences-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

it("validates the closed delegation settings", () => {
	assert.equal(validDelegationSettings(settings()), true);
	for (const value of [
		[],
		{ review: { model: "acme/model-x", cwd: "." } },
		{ Review: { model: "acme/model-x" } },
		{ ["a".repeat(65)]: { model: "acme/model-x" } },
		{ review: { model: "not-exact" } },
		{ review: { model: "acme/model-x", thinkingLevel: "unbounded" } },
		{ review: { model: "acme/model-x", checkInMinutes: 2 } },
		{ review: { model: "acme/model-x", role: "Review sources" } },
		{ review: { model: "acme/model-x", notes: "\ud800" } },
	])
		assert.equal(validValue(labelsSchema, value), false);
	for (const value of [
		{ extra: true },
		{ excludedModels: ["model-x"] },
		{ models: { "acme/model-x": { contextBudgetTokens: 0 } } },
		{ models: { "acme/model-x": { contextBudgetTokens: 1.5 } } },
		{ excludedProviders: "acme" },
		{ excludedModels: ["acme/model-x", "acme/model-x"] },
		{ providers: { acme: {} } },
	])
		assert.equal(validDelegationSettings({ ...settings(), ...value }), false);
	assert.equal(validDelegationSettings({ ...settings(), guidance: undefined }), true);
});

it("enforces numeric, collection, and character bounds in structured fields", () => {
	for (const value of [{ notes: "x".repeat(2000) }, { notes: "x".repeat(2000), contextBudgetTokens: 1 }])
		assert.equal(validValue(modelsSchema, { "acme/model-x": value }), true);
	for (const value of [
		{ notes: "x".repeat(2001) },
		{ contextBudgetTokens: 0 },
		{ contextBudgetTokens: 1.5 },
		{ contextBudgetTokens: Number.MAX_SAFE_INTEGER + 1 },
		{ contextBudgetTokens: "1" },
	])
		assert.equal(validValue(modelsSchema, { "acme/model-x": value }), false);
	const many = Array.from({ length: 65 }, (_, i) => `m${i}`);
	assert.equal(
		validValue(labelsSchema, Object.fromEntries(many.map((key) => [key, { model: "acme/model-x" }]))),
		false,
	);
	assert.equal(validValue(modelsSchema, Object.fromEntries(many.map((key) => [key, { notes: "Usual" }]))), false);
	assert.equal(
		validValue(
			modelsSchema,
			Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`acme/m${i}`, { contextBudgetTokens: 1 }])),
		),
		true,
	);
	assert.equal(validValue(modelsSchema, { [`acme/${"x".repeat(513)}`]: 1 }), false);
	const base = settings();
	for (const [key, values] of [
		["excludedModels", Array.from({ length: 65 }, (_, i) => `acme/m${i}`)],
		["excludedProviders", Array.from({ length: 65 }, (_, i) => `p${i}`)],
	] as const) {
		assert.equal(validDelegationSettings({ ...base, [key]: [...values] }), false);
		assert.equal(validDelegationSettings({ ...base, [key]: values.slice(0, 64) }), true);
	}
	assert.equal(validDelegationSettings({ ...base, guidance: "x".repeat(4001) }), false);
	assert.equal(validDelegationSettings({ ...base, guidance: "x".repeat(4000) }), true);
	assert.equal(validDelegationSettings({ ...base, guidance: "\ud800" }), false);
});

it("reads fresh snapshots, preserves digests and resolution, and treats exclusions as facts", (t) => {
	const root = fixture(t);
	const path = join(root, "harness.json");
	const text = JSON.stringify(machineConfig(settings()));
	writeFileSync(path, text);
	const snapshot = readAgentPreferences(root, catalog);
	assert.equal(snapshot.source.digest, createHash("sha256").update(text).digest("hex"));
	assert.equal(renderPlanningBudget(snapshot, "other/unconfigured"), undefined);
	assert.equal(planningBudget(snapshot, "other/unconfigured"), undefined);
	assert.equal(planningBudget(snapshot, "acme/model-x"), 2000);
	assert.match(renderPlanningBudget(snapshot, "acme/model-x") ?? "", /2000 tokens for acme\/model-x/u);
	assert.ok(snapshot.diagnostics.some((fact) => /excluded model/u.test(fact.message)));
	assert.ok(snapshot.diagnostics.some((fact) => /capacity/u.test(fact.message)));
	assert.ok(snapshot.diagnostics.some((fact) => /Unknown provider/u.test(fact.message)));
	const input = { label: "review", thinkingLevel: "low", checkInMinutes: 0 };
	const defaults = { model: "other/model-y", thinkingLevel: "off" };
	const options = { creation: true, role: true, checkIn: true };
	assert.throws(() => resolveExecution(snapshot, input, defaults, options), /Selection refused: acme\/model-x/u);
	const selection = resolveExecution(
		snapshot,
		{ ...input, exclusionOverride: "Use acme/model-x for this review." },
		defaults,
		options,
	);
	assert.deepEqual(selection.values, { model: "acme/model-x", thinkingLevel: "low", checkInMinutes: 0 });
	assert.deepEqual(selection.origins, { model: "label", thinkingLevel: "explicit", checkInMinutes: "explicit" });
	assert.equal(selection.label, "review");
	assert.deepEqual(selection.labelNames, ["economy", "review"]);
	assert.deepEqual(parseExecutionSelection(selection), selection);
	assert.deepEqual(parsePreferenceSnapshot(snapshot), snapshot);
	writeFileSync(path, JSON.stringify(machineConfig({ ...settings(), labels: { review: { model: "other/model-y" } } })));
	assert.equal(
		resolveExecution(snapshot, { ...input, exclusionOverride: "Use acme/model-x." }, defaults, options).values.model,
		"acme/model-x",
	);
	assert.notEqual(readAgentPreferences(root, catalog).source.digest, selection.source.digest);
	assert.deepEqual(effectiveExecutionSelection(selection, "off").thinking, { requested: "low", effective: "off" });
});

it("keeps prompt text and label declarations stable across unrelated file edits and formatting", (t) => {
	const root = fixture(t);
	const path = join(root, "harness.json");
	const config = machineConfig(settings());
	writeFileSync(path, JSON.stringify(config));
	const before = readAgentPreferences(root, catalog);
	const edited = { ...config, unrelated: { note: "edited elsewhere" } };
	let prior = before;
	for (const text of [JSON.stringify(edited), JSON.stringify(edited, null, 2)]) {
		writeFileSync(path, text);
		const after = readAgentPreferences(root, catalog);
		assert.notEqual(after.source.digest, prior.source.digest);
		assert.equal(renderAgentPreferences(after), renderAgentPreferences(before));
		assert.equal(labelDeclaration(after), labelDeclaration(before));
		assert.equal(JSON.stringify(labelParameter(after).schema), JSON.stringify(labelParameter(before).schema));
		assert.throws(
			() => resolveExecution(after, { label: "absent" }, {}),
			(error: unknown) => {
				assert.ok(String(error).includes(`file ${JSON.stringify(after.source.path)} (loaded)`));
				return true;
			},
			"refusals still name the file",
		);
		assert.ok(renderPreferenceStatus(after).includes(`Digest: ${after.source.digest}`));
		prior = after;
	}
	writeFileSync(path, JSON.stringify(machineConfig({ ...settings(), labels: { other: { model: "other/model-y" } } })));
	const changed = readAgentPreferences(root, catalog);
	assert.match(renderAgentPreferences(changed), /- other = other\/model-y/u);
	assert.notEqual(labelDeclaration(changed), labelDeclaration(before));
});

it("renders identical guidance for unchanged facts regardless of observation time", (t) => {
	const root = fixture(t);
	for (const content of [undefined, JSON.stringify(machineConfig(settings())), "malformed"]) {
		if (content !== undefined) writeFileSync(join(root, "harness.json"), content);
		const first = readAgentPreferences(root, catalog);
		const next = readAgentPreferences(root, catalog);
		first.source.observedAt = "2026-01-01T00:00:00.000Z";
		next.source.observedAt = "2026-01-02T00:00:00.000Z";
		assert.equal(renderAgentPreferences(first), renderAgentPreferences(next));
	}
});

it("preserves retained targets and reports unsupported fields", (t) => {
	const root = fixture(t);
	writeFileSync(join(root, "harness.json"), JSON.stringify(machineConfig(settings())));
	const snapshot = readAgentPreferences(root, catalog);
	const configure = resolveExecution(
		snapshot,
		{ label: "economy", model: "acme/override", role: "Configured role", checkInMinutes: 3 },
		{ model: "acme/retained", thinkingLevel: "off" },
	);
	assert.equal(configure.values.model, "acme/override");
	assert.equal(configure.origins.model, "explicit");
	assert.equal(configure.values.thinkingLevel, "off");
	assert.deepEqual(configure.unapplied, ["role", "checkInMinutes"]);
	const reused = resolveExecution(
		snapshot,
		{ label: "economy" },
		{ model: "acme/retained", thinkingLevel: "off" },
		{ reused: true, checkIn: true },
	);
	assert.equal(reused.values.model, "acme/retained");
	assert.equal(reused.values.checkInMinutes, undefined);
	assert.deepEqual(reused.unapplied, ["model"]);
	const levelled = resolveExecution(
		snapshot,
		{ label: "review" },
		{ model: "acme/retained", thinkingLevel: "off" },
		{ reused: true },
	);
	assert.deepEqual(levelled.unapplied, ["model", "thinkingLevel"]);
	const scheduled = resolveExecution(
		snapshot,
		{ label: "economy", checkInMinutes: 1 },
		{ model: "acme/retained", thinkingLevel: "off", checkInMinutes: 5 },
		{ reused: true, checkIn: true },
	);
	assert.equal(scheduled.values.checkInMinutes, 1);
	assert.equal(scheduled.origins.checkInMinutes, "explicit");
	const kept = resolveExecution(
		snapshot,
		{ label: "economy" },
		{ model: "acme/retained", thinkingLevel: "off", checkInMinutes: 5 },
		{ reused: true, checkIn: true },
	);
	assert.equal(kept.values.checkInMinutes, 5);
	assert.equal(kept.origins.checkInMinutes, "default");
	assert.throws(
		() => resolveExecution(snapshot, {}, { model: "acme/retained", thinkingLevel: "high" }, { creation: true }),
		/Creation requires a model or label:.*harness\.json/u,
	);
});

it("missing and malformed files never replace explicit selections with inheritance", (t) => {
	const root = fixture(t);
	const path = join(root, "harness.json");
	const absent = readAgentPreferences(root, catalog);
	assert.equal(absent.source.status, "missing");
	assert.throws(
		() => resolveExecution(absent, {}, { model: "acme/model-x" }, { creation: true }),
		/Creation requires a model or label:.*harness\.json/u,
	);
	assert.equal(
		resolveExecution(absent, { model: "acme/model-x" }, {}, { creation: true }).values.model,
		"acme/model-x",
	);
	assert.throws(() => resolveExecution(absent, { label: "review" }, {}), /Unknown label "review".*\(missing\)/u);
	writeFileSync(path, "not json");
	const malformed = readAgentPreferences(root, catalog);
	assert.equal(malformed.source.status, "invalid");
	assert.throws(
		() => resolveExecution(malformed, {}, { model: "acme/model-x" }, { creation: true }),
		/Creation requires a model or label:.*harness\.json/u,
	);
	assert.equal(
		resolveExecution(malformed, { model: "acme/model-x" }, {}, { creation: true }).values.model,
		"acme/model-x",
	);
	assert.throws(() => resolveExecution(malformed, { label: "review" }, {}), /Unknown label "review".*harness\.json/u);
	assert.match(renderAgentPreferences(malformed), /\(invalid\)\..*The machine file is not current/su);
	rmSync(path);
	mkdirSync(path);
	assert.equal(readAgentPreferences(root, catalog).source.status, "unavailable");
});

it("permits the workspace model only for a creation on an installation without labels or usual models", (t) => {
	const root = fixture(t);
	const path = join(root, "harness.json");
	const options = { creation: true, workspaceModel: "workspace/model-w" };
	const empty = readAgentPreferences(root, catalog);
	assert.equal(usesWorkspaceModel(empty, {}), true);
	assert.equal(usesWorkspaceModel(empty, { model: "acme/model-x" }), false);
	assert.equal(usesWorkspaceModel(empty, { label: "review" }), false);
	const selection = resolveExecution(empty, {}, {}, options);
	assert.deepEqual(selection.values, { model: "workspace/model-w", thinkingLevel: "off" });
	assert.deepEqual(selection.origins, { model: "default", thinkingLevel: "default" });
	assert.deepEqual(selection.diagnostics, [
		{ field: "selection.model", message: "Selected the workspace's configured Pi model." },
	]);
	for (const configured of [
		{ labels: { review: { model: "acme/model-x" } } },
		{ models: { "acme/model-x": { notes: "Usual" } } },
	]) {
		writeFileSync(path, JSON.stringify(machineConfig(configured)));
		const snapshot = readAgentPreferences(root, catalog);
		assert.equal(usesWorkspaceModel(snapshot, {}), false);
		assert.throws(() => resolveExecution(snapshot, {}, {}, options), /Workspace model selection requires/u);
	}
	writeFileSync(path, "not json");
	assert.equal(usesWorkspaceModel(readAgentPreferences(root, catalog), {}), false);
	writeFileSync(path, JSON.stringify(machineConfig({ labels: { Review: { model: "acme/model-x" } } })));
	assert.equal(usesWorkspaceModel(readAgentPreferences(root, catalog), {}), false);
});

it("keeps valid labels usable when catalog observations fail and rejects inconsistent snapshots", (t) => {
	const root = fixture(t);
	writeFileSync(
		join(root, "harness.json"),
		JSON.stringify(machineConfig({ ...settings(), excludedModels: [], labels: { review: { model: "acme/model-x" } } })),
	);
	const snapshot = readAgentPreferences(root, {
		getModel: () => {
			throw new Error("catalog unavailable");
		},
	});
	assert.equal(snapshot.source.status, "loaded");
	assert.match(snapshot.diagnostics[0].message, /catalog checks are unavailable/u);
	assert.equal(resolveExecution(snapshot, { label: "review" }, {}).values.model, "acme/model-x");
	assert.throws(() => parsePreferenceSnapshot({ ...snapshot, document: undefined }), /no effective settings/u);
	assert.throws(
		() => parsePreferenceSnapshot({ ...snapshot, document: { ...snapshot.document, presets: {} } }),
		/Invalid machine delegation snapshot/u,
	);
	assert.throws(
		() =>
			parseExecutionSelection({ ...resolveExecution(snapshot, { label: "review" }, {}), origins: { model: "preset" } }),
		/Invalid retained execution selection/u,
	);
});

it("uses the explicit machine file override without cwd discovery", (t) => {
	const root = fixture(t);
	process.env.PI_HARNESS_FILE = "selected.json";
	t.after(() => {
		delete process.env.PI_HARNESS_FILE;
	});
	assert.equal(readAgentPreferences(root, catalog).source.path, join(root, "selected.json"));
	writeFileSync(join(root, "selected.json"), JSON.stringify(machineConfig(settings())));
	assert.equal(readAgentPreferences(root, catalog).source.status, "loaded");
	process.env.PI_HARNESS_FILE = join(root, "absolute.json");
	assert.equal(readAgentPreferences(root, catalog).source.path, join(root, "absolute.json"));
});

it("independent machine roots resolve separate documents with the same label name", (t) => {
	const first = fixture(t);
	const second = fixture(t);
	writeFileSync(
		join(first, "harness.json"),
		JSON.stringify(machineConfig({ labels: { review: { model: "acme/model-x" } } })),
	);
	writeFileSync(
		join(second, "harness.json"),
		JSON.stringify(machineConfig({ labels: { review: { model: "other/model-y" } } })),
	);
	const left = readAgentPreferences(first, catalog);
	const right = readAgentPreferences(second, catalog);
	assert.equal(resolveExecution(left, { label: "review" }, {}).values.model, "acme/model-x");
	assert.equal(resolveExecution(right, { label: "review" }, {}).values.model, "other/model-y");
	assert.notEqual(left.source.path, right.source.path);
	assert.notEqual(left.source.digest, right.source.digest);
	writeFileSync(join(first, "harness.json"), "malformed");
	assert.equal(readAgentPreferences(first, catalog).source.status, "invalid");
	assert.deepEqual(readAgentPreferences(second, catalog).document, right.document);
	assert.equal(readAgentPreferences(second, catalog).source.digest, right.source.digest);
});

it("guidance includes current settings and bounds omitted coverage", (t) => {
	const root = fixture(t);
	writeFileSync(join(root, "harness.json"), JSON.stringify(machineConfig(settings())));
	const snapshot = readAgentPreferences(root, catalog);
	const text = renderAgentPreferences(snapshot);
	for (const expected of [
		/Excluded models: "acme\/model-x"/u,
		/Excluded providers: "other"/u,
		/planning context budget 2000 tokens\): "Prefer source evidence"/u,
		/Providers:\n- "acme": "Shared meter"/u,
		/Guidance: "State catalog limits"/u,
		/Labels:\n- review = acme\/model-x at high\n- economy = acme\/model-x\n/u,
		/Diagnostic "labels\.economy"/u,
		/carries no role/u,
		/exclusionOverride quotes the operator's direction/u,
	])
		assert.match(text, expected);
	assert.doesNotMatch(text, /labels\.economy\.model/u, "the prompt leaves out catalog checks");
	assert.match(labelParameter(snapshot).schema.description ?? "", /Labels: \["economy","review"\]\./u);
	const status = renderPreferenceStatus(snapshot);
	for (const expected of [
		"Delegation settings: loaded",
		`File: ${snapshot.source.path}`,
		`Digest: ${snapshot.source.digest}`,
		"Excluded: 1 models, 1 providers",
		"Usual models: 1; provider notes: 1",
		"Label economy = acme/model-x",
		"Label review = acme/model-x at high",
		"Diagnostic labels.review: Label names an excluded model: acme/model-x",
	])
		assert.ok(status.includes(expected), `${expected} in ${JSON.stringify(status)}`);
	const absent = renderPreferenceStatus(readAgentPreferences(mkdtempSync(join(tmpdir(), "agent-status-")), undefined));
	assert.ok(absent.includes("Delegation settings: absent"), JSON.stringify(absent));
	assert.ok(absent.includes("Labels: none"), JSON.stringify(absent));
	assert.ok(absent.includes("Excluded: 0 models, 0 providers"), JSON.stringify(absent));
	const large = machineConfig({
		models: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`acme/m${i}`, { notes: "x".repeat(2000) }])),
	});
	writeFileSync(join(root, "harness.json"), JSON.stringify(large));
	const bounded = renderAgentPreferences(readAgentPreferences(root, catalog));
	assert.ok(bounded.length < 12500);
	assert.match(bounded, /Omitted \d+ lines/u);
});

it("a label supplies only the model and the thinking level, and nothing imports parent fields", (t) => {
	const root = fixture(t);
	writeFileSync(
		join(root, "harness.json"),
		JSON.stringify(
			machineConfig({
				labels: {
					standard: { model: "acme/model-x", thinkingLevel: "high" },
					spare: { model: "other/model-y" },
				},
			}),
		),
	);
	const snapshot = readAgentPreferences(root, catalog);
	const parent = { model: "parent/model-z", thinkingLevel: "max", role: "Parent role", checkInMinutes: 9 };
	const options = { creation: true, role: true, checkIn: true };
	assert.throws(() => resolveExecution(snapshot, {}, parent, options), /Creation requires a model or label/u);
	const labelled = resolveExecution(snapshot, { label: "standard" }, parent, options);
	assert.deepEqual(labelled.values, { model: "acme/model-x", thinkingLevel: "high" });
	assert.deepEqual(labelled.origins, { model: "label", thinkingLevel: "label" });
	assert.deepEqual(labelled.labelNames, ["spare", "standard"]);
	assert.equal(labelled.source.digest, snapshot.source.digest);
	assert.deepEqual(parseExecutionSelection(labelled), labelled);
	const explicit = resolveExecution(
		snapshot,
		{ label: "standard", thinkingLevel: "low", checkInMinutes: 0, role: "Explicit" },
		parent,
		options,
	);
	assert.deepEqual(explicit.values, {
		model: "acme/model-x",
		thinkingLevel: "low",
		role: "Explicit",
		checkInMinutes: 0,
	});
	assert.deepEqual(explicit.origins, {
		model: "label",
		thinkingLevel: "explicit",
		role: "explicit",
		checkInMinutes: "explicit",
	});
	const direct = resolveExecution(snapshot, { model: "other/model-y" }, parent, options);
	assert.equal(direct.label, undefined);
	assert.deepEqual(direct.values, { model: "other/model-y", thinkingLevel: "off" });
	assert.equal(direct.origins.model, "explicit");
	assert.equal(direct.origins.thinkingLevel, "default");
	const spare = resolveExecution(snapshot, { label: "spare" }, parent, options);
	assert.deepEqual(spare.values, { model: "other/model-y", thinkingLevel: "off" });
	assert.equal(spare.origins.thinkingLevel, "default");
	const mixed = resolveExecution(snapshot, { label: "standard", model: "other/model-y" }, parent, options);
	assert.equal(mixed.values.thinkingLevel, "high");
	assert.equal(mixed.origins.model, "explicit");
	assert.equal(mixed.origins.thinkingLevel, "label");
	const inherited = resolveExecution(snapshot, {}, parent);
	assert.deepEqual(inherited.values, { model: parent.model, thinkingLevel: parent.thinkingLevel });
	assert.deepEqual(inherited.origins, { model: "retained", thinkingLevel: "retained" });
	assert.equal(inherited.label, undefined);
	assert.equal(resolveExecution(snapshot, {}, parent, { reused: true }).label, undefined);
});

it("exclusions refuse every new selection unless exclusionOverride cites the operator", (t) => {
	const root = fixture(t);
	writeFileSync(
		join(root, "harness.json"),
		JSON.stringify(
			machineConfig({
				labels: { standard: { model: "acme/model-x" }, excluded: { model: "other/model-y" } },
				models: { "outside/model-z": { notes: "Usual" } },
				excludedModels: ["other/model-y"],
				excludedProviders: ["blocked"],
			}),
		),
	);
	const snapshot = readAgentPreferences(root, catalog);
	const available = resolveExecution(snapshot, { model: "outside/model-z" }, {}, { creation: true });
	assert.equal(available.origins.model, "explicit");
	assert.ok(!available.diagnostics.some((fact) => fact.field === "selection.exclusionOverride"));
	for (const input of [
		{ model: "other/model-y" },
		{ model: "blocked/model-x" },
		{ label: "excluded" },
		{ label: "standard", model: "other/model-y" },
	]) {
		assert.throws(
			() => resolveExecution(snapshot, input, {}, { creation: true }),
			(error: unknown) => {
				const message = String(error);
				const identity = "model" in input ? input.model : "other/model-y";
				assert.match(message, new RegExp(`Selection refused: ${identity} is excluded in .*harness\\.json\\. `, "u"));
				assert.match(message, /Labels: \["excluded = other\/model-y","standard = acme\/model-x"\]; usual models/u);
				assert.ok(message.includes(`file ${JSON.stringify(snapshot.source.path)} (loaded)`));
				return true;
			},
		);
	}
	assert.match(renderAgentPreferences(snapshot), /unless exclusionOverride quotes the operator's direction/u);
	for (const input of [
		{ model: "outside/model-z" },
		{ model: "other/model-y" },
		{ model: "blocked/model-x" },
		{ label: "excluded" },
	]) {
		const selected = resolveExecution(
			snapshot,
			{ ...input, exclusionOverride: `Use ${"model" in input ? input.model : "other/model-y"} for this review.` },
			{},
			{ creation: true },
		);
		assert.equal(selected.values.model, "model" in input ? input.model : "other/model-y");
		assert.equal(selected.origins.model, "model" in input ? "explicit" : "label");
		const override = selected.diagnostics.find((fact) => fact.field === "selection.exclusionOverride");
		if ("model" in input && input.model === "outside/model-z") assert.equal(override, undefined);
		else assert.match(override?.message ?? "", /Exclusion override for this selection/u);
	}
	for (const exclusionOverride of ["  ", "x".repeat(513), ""])
		assert.throws(
			() => resolveExecution(snapshot, { model: "other/model-y", exclusionOverride }, {}, { creation: true }),
			/exclusionOverride requires/u,
		);
	const citation = "Use other/model-y for this task.";
	assert.notEqual(
		resolveExecution(snapshot, { model: "other/model-y", exclusionOverride: citation }, {}, { creation: true })
			.inputDigest,
		resolveExecution(
			snapshot,
			{ model: "other/model-y", exclusionOverride: `${citation} Later.` },
			{},
			{ creation: true },
		).inputDigest,
		"a citation belongs to the selection that supplied it",
	);
	assert.equal(
		resolveExecution(snapshot, { model: "outside/model-z" }, {}).values.model,
		"outside/model-z",
		"configure remains a target override, not a creation gate",
	);
	assert.throws(() => resolveExecution(snapshot, { label: "excluded" }, {}), /Selection refused: other\/model-y/u);
	for (const defaults of [{ model: "other/model-y", thinkingLevel: "low" }, { model: "blocked/model-x" }]) {
		const retained = resolveExecution(snapshot, { exclusionOverride: citation }, defaults, { reused: true });
		assert.equal(retained.values.model, defaults.model);
		assert.equal(retained.origins.model, "retained");
		assert.ok(!retained.diagnostics.some((fact) => fact.field === "selection.exclusionOverride"));
	}
	const reused = resolveExecution(
		snapshot,
		{ model: "outside/model-z", label: "excluded", exclusionOverride: "Use outside/model-z for this task." },
		{ model: "outside/retained", thinkingLevel: "low" },
		{ reused: true },
	);
	assert.equal(reused.values.model, "outside/retained");
	assert.ok(!reused.diagnostics.some((fact) => fact.field === "selection.exclusionOverride"));
	assert.ok(reused.unapplied.includes("model"));
});

it("selection errors always list the file, all label names and the usual models", (t) => {
	const root = fixture(t);
	for (const content of [
		undefined,
		"malformed",
		JSON.stringify(
			machineConfig({
				labels: { standard: { model: "acme/model-x" } },
				models: { "acme/model-x": { notes: "Usual" } },
			}),
		),
	]) {
		if (content !== undefined) writeFileSync(join(root, "harness.json"), content);
		const snapshot = readAgentPreferences(root, catalog);
		for (const input of [{ label: "absent" }, { label: "INVALID" }, {}]) {
			assert.throws(
				() => resolveExecution(snapshot, input, {}, { creation: true }),
				(error: unknown) => {
					const message = String(error);
					assert.ok(message.includes(snapshot.source.path));
					assert.ok(message.includes(`file ${JSON.stringify(snapshot.source.path)} (${snapshot.source.status})`));
					const configured = snapshot.source.status === "loaded";
					assert.ok(message.includes(configured ? 'Labels: ["standard = acme/model-x"]' : "Labels: []"), message);
					assert.ok(message.includes(configured ? 'usual models: ["acme/model-x"]' : "usual models: []"), message);
					return true;
				},
			);
		}
	}
});

it("reports a label model that is not an exact identity instead of failing the read", (t) => {
	const root = fixture(t);
	writeFileSync(
		join(root, "harness.json"),
		JSON.stringify(
			machineConfig({
				labels: { standard: { model: "acme/model-x\u001b[2J" }, economy: { model: "acme/model-x" } },
				excludedModels: ["acme/model-x"],
			}),
		),
	);
	const snapshot = readAgentPreferences(root, catalog);
	assert.equal(snapshot.source.status, "loaded");
	const facts = snapshot.diagnostics.map((fact) => fact.field);
	assert.ok(facts.includes("labels.standard.model"), JSON.stringify(facts));
	assert.ok(facts.includes("labels.economy"), "the other label keeps its exclusion fact");
	assert.match(renderAgentPreferences(snapshot), /Diagnostic "labels\.standard\.model"/u);
});
