import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import {
	parsePreferenceSnapshot,
	readAgentPreferences,
	renderAgentPreferences,
	resolveExecution,
} from "./agent-preferences.ts";
import { checkInMinutes } from "./check-in-options.ts";
import type { AgentContributionHost } from "./durable-agents.ts";
import { resolveIdleMs } from "./host-process.ts";
import registerAgentExtension from "./index.ts";
import { publishSettings, readSettings, type SettingsPublication, settings } from "./settings.ts";

function fixture(t: { after(fn: () => void): void }) {
	const agentDir = mkdtempSync(join(tmpdir(), "agent-settings-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	return agentDir;
}
function bus() {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		emit(channel: string, data: unknown) {
			for (const handler of handlers.get(channel) ?? []) handler(data);
		},
		on(channel: string, handler: (data: unknown) => void) {
			let set = handlers.get(channel);
			if (!set) {
				set = new Set();
				handlers.set(channel, set);
			}
			set.add(handler);
			return () => {
				set.delete(handler);
			};
		},
	};
}

it("selects each agent field from injected environment, document, or default without inheritance", (t) => {
	const agentDir = fixture(t);
	writeFileSync(
		join(agentDir, "harness.json"),
		JSON.stringify({
			version: 1,
			agent: {
				idleMinutes: 0.5,
				checkInMinutes: 3,
				labels: { standard: { model: "acme/model-x" } },
				guidance: "File guidance",
			},
		}),
	);
	const env = {
		PI_AGENT_IDLE_MINUTES: "1.25",
		PI_AGENT_CHECK_IN_MINUTES: "",
		PI_AGENT_LABELS: '{"override":{"model":"acme/model-x","thinkingLevel":"low"}}',
	};
	const snapshot = readSettings({ agentDir, env });
	assert.equal(snapshot.values.idleMinutes, 1.25);
	assert.equal(snapshot.values.checkInMinutes, 0);
	assert.ok(snapshot.diagnostics.some((fact) => fact.field === "agent.checkInMinutes" && fact.source === "env"));
	assert.equal(snapshot.records.find((record) => record.key === "checkInMinutes")?.status, "invalid");
	assert.equal(resolveIdleMs(undefined, env, agentDir), 75000);
	assert.equal(checkInMinutes(undefined, "model", agentDir, env), 0);
	assert.equal(checkInMinutes(undefined, "model", agentDir, {}), 3);
	assert.equal(checkInMinutes(undefined, "operator", agentDir, env), 0);
	assert.equal(checkInMinutes(0, "model", agentDir, env), 0);
	const preferences = readAgentPreferences(agentDir, undefined, env);
	assert.deepEqual(snapshot.values.labels, { override: { model: "acme/model-x", thinkingLevel: "low" } });
	assert.equal(snapshot.values.guidance, "File guidance");
	const guidance = snapshot.records.find((record) => record.key === "guidance");
	assert.equal(guidance?.status, "valid");
	assert.equal(guidance?.origin, "file");
	assert.equal(
		readSettings({ agentDir, env: { ...env, PI_AGENT_GUIDANCE: "Prefer source evidence for review" } }).values.guidance,
		"Prefer source evidence for review",
	);
	const unset = readSettings({ agentDir: mkdtempSync(join(tmpdir(), "agent-settings-")), env: {} }).records.find(
		(record) => record.key === "guidance",
	);
	assert.equal(unset?.status, "unset");
	assert.equal(Object.hasOwn(unset ?? {}, "value"), false);
	const selection = resolveExecution(
		preferences,
		{ label: "override" },
		{ model: "acme/parent", thinkingLevel: "high" },
		{ creation: true },
	);
	assert.equal(selection.values.model, "acme/model-x");
	assert.equal(selection.values.thinkingLevel, "low");
	assert.equal(selection.origins.model, "label");
	assert.equal(selection.origins.thinkingLevel, "label");
	assert.deepEqual(
		snapshot.records.map((record) => record.key),
		[
			"idleMinutes",
			"providerProgressIdleMs",
			"toolCallMaxMinutes",
			"hostCheckMinutes",
			"stuckHostMinutes",
			"checkInMinutes",
			"labels",
			"models",
			"providers",
			"excludedModels",
			"excludedProviders",
			"guidance",
		],
	);
});

it("keeps valid structured settings and environment labels usable beside invalid selected fields and documents", (t) => {
	const agentDir = fixture(t);
	writeFileSync(
		join(agentDir, "harness.json"),
		JSON.stringify({
			version: 1,
			agent: {
				idleMinutes: -1,
				checkInMinutes: 0.25,
				labels: { standard: { model: "acme/model-x", unknown: true } },
				presets: { standard: { model: "acme/model-x" } },
				preferences: { defaultPreset: "standard" },
				unknown: true,
			},
		}),
	);
	let snapshot = readSettings({ agentDir, env: {} });
	assert.equal(snapshot.values.idleMinutes, 5);
	assert.equal(snapshot.values.checkInMinutes, 0.25);
	assert.deepEqual(snapshot.values.labels, {});
	assert.deepEqual(snapshot.diagnostics.map((fact) => fact.field).sort(), [
		"agent.idleMinutes",
		"agent.labels",
		"agent.preferences",
		"agent.presets",
		"agent.unknown",
	]);
	assert.ok(
		snapshot.diagnostics
			.filter((fact) => ["agent.presets", "agent.preferences"].includes(fact.field))
			.every((fact) => fact.code === "unknown"),
	);
	writeFileSync(join(agentDir, "harness.json"), "invalid");
	const env = { PI_AGENT_LABELS: '{"standard":{"model":"acme/model-x"}}' };
	const preferences = readAgentPreferences(agentDir, undefined, env);
	assert.equal(preferences.source.status, "invalid");
	assert.deepEqual(parsePreferenceSnapshot(preferences), preferences);
	assert.equal(
		resolveExecution(preferences, { label: "standard" }, {}, { creation: true }).values.model,
		"acme/model-x",
	);
	assert.match(renderAgentPreferences(preferences), /- standard = acme\/model-x/u);
	rmSync(join(agentDir, "harness.json"));
	assert.match(renderAgentPreferences(readAgentPreferences(agentDir, undefined, env)), /- standard = acme\/model-x/u);
	snapshot = readSettings({ agentDir, env: { PI_AGENT_LABELS: "not json" } });
	assert.equal(snapshot.records.find((record) => record.key === "labels")?.status, "invalid");
	assert.deepEqual(snapshot.values.labels, {});
});

it("retains structured settings within contract byte bounds without a second document limit", (t) => {
	const agentDir = fixture(t);
	const models = Object.fromEntries(
		Array.from({ length: 40 }, (_, i) => [`acme/m${i}`, { notes: "y".repeat(2000), contextBudgetTokens: 1 }]),
	);
	const input = JSON.stringify(models);
	assert.ok(Buffer.byteLength(input) > 65536);
	const snapshot = readAgentPreferences(agentDir, undefined, { PI_AGENT_MODELS: input });
	assert.equal(Object.keys(snapshot.document?.models ?? {}).length, 40);
	assert.deepEqual(parsePreferenceSnapshot(snapshot), snapshot);
});

it("reports removed settings keys as unknown and bounds the guidance text", (t) => {
	const agentDir = fixture(t);
	writeFileSync(
		join(agentDir, "harness.json"),
		JSON.stringify({ version: 1, agent: { presets: {}, preferences: {}, guidance: "x".repeat(4000) } }),
	);
	let snapshot = readSettings({ agentDir, env: {} });
	assert.deepEqual(snapshot.diagnostics.map((fact) => [fact.field, fact.code]).sort(), [
		["agent.preferences", "unknown"],
		["agent.presets", "unknown"],
	]);
	assert.equal(snapshot.values.guidance, "x".repeat(4000));
	snapshot = readSettings({ agentDir, env: { PI_AGENT_GUIDANCE: "x".repeat(4001) } });
	assert.equal(snapshot.values.guidance, undefined);
	assert.deepEqual(
		snapshot.diagnostics.find((fact) => fact.field === "agent.guidance"),
		{
			field: "agent.guidance",
			source: "env",
			code: "invalid",
			message: "Selected input is invalid; the safe default is in effect.",
		},
	);
	snapshot = readSettings({ agentDir, env: { PI_AGENT_GUIDANCE: "Prefer source evidence 😀" } });
	assert.equal(snapshot.values.guidance, "Prefer source evidence 😀");
	for (const raw of ["bad\u0000text", "bad\u001b[2Jtext", "bad\u200btext"]) {
		snapshot = readSettings({ agentDir, env: { PI_AGENT_GUIDANCE: raw } });
		assert.equal(snapshot.values.guidance, undefined);
		assert.equal(snapshot.records.find((record) => record.key === "guidance")?.status, "invalid");
	}
});

it("reads exclusions, provider notes and model notes from the document and the environment", (t) => {
	const agentDir = fixture(t);
	writeFileSync(
		join(agentDir, "harness.json"),
		JSON.stringify({
			version: 1,
			agent: {
				models: { "acme/model-x": { notes: "Usual", contextBudgetTokens: 200000 } },
				providers: { acme: { notes: "Shared meter" } },
				excludedModels: ["other/model-y"],
				excludedProviders: ["blocked"],
			},
		}),
	);
	let snapshot = readSettings({ agentDir, env: {} });
	assert.deepEqual(snapshot.values.models, { "acme/model-x": { notes: "Usual", contextBudgetTokens: 200000 } });
	assert.deepEqual(snapshot.values.providers, { acme: { notes: "Shared meter" } });
	assert.deepEqual(snapshot.values.excludedModels, ["other/model-y"]);
	assert.deepEqual(snapshot.values.excludedProviders, ["blocked"]);
	assert.equal(snapshot.records.find((record) => record.key === "excludedModels")?.origin, "file");
	const env = {
		PI_AGENT_EXCLUDED_MODELS: '["acme/model-x","other/model-y"]',
		PI_AGENT_EXCLUDED_PROVIDERS: "[]",
		PI_AGENT_PROVIDERS: '{"other":{"notes":"Weekly limit"}}',
	};
	snapshot = readSettings({ agentDir, env });
	assert.deepEqual(snapshot.values.excludedModels, ["acme/model-x", "other/model-y"]);
	assert.deepEqual(snapshot.values.excludedProviders, []);
	assert.deepEqual(snapshot.values.providers, { other: { notes: "Weekly limit" } });
	for (const [name, raw] of [
		["PI_AGENT_EXCLUDED_MODELS", '["model-x"]'],
		["PI_AGENT_EXCLUDED_MODELS", '["acme/model-x","acme/model-x"]'],
		["PI_AGENT_EXCLUDED_PROVIDERS", '"acme"'],
		["PI_AGENT_PROVIDERS", '{"acme":{}}'],
		["PI_AGENT_MODELS", '{"acme/model-x":{"contextBudgetTokens":0}}'],
	] as const) {
		snapshot = readSettings({ agentDir, env: { [name]: raw } });
		assert.equal(snapshot.diagnostics.length, 1, `${name}=${raw}`);
		assert.equal(snapshot.diagnostics[0].code, "invalid");
	}
	assert.deepEqual(
		readSettings({ agentDir, env: { PI_AGENT_EXCLUDED_MODELS: '["model-x"]' } }).values.excludedModels,
		[],
		"an invalid selected input leaves the safe default in effect, not the document value",
	);
});

it("rejects invalid declared defaults before selected input without exposing validator details", (t) => {
	const agentDir = fixture(t);
	const cases = [
		{ key: "idleMinutes", invalid: -1, input: "2" },
		{ key: "labels", invalid: { standard: { model: "invalid-default-detail" } }, input: "{}" },
	] as const;
	for (const { key, invalid, input } of cases) {
		const field = settings.fields[key] as { default: unknown; env: string };
		const original = field.default;
		try {
			field.default = invalid;
			for (const env of [{}, { [field.env]: input }]) {
				assert.throws(() => readSettings({ agentDir, env }), {
					name: "Error",
					message: `Invalid default for agent.${key}`,
				});
			}
		} finally {
			field.default = original;
		}
	}
	assert.equal(readSettings({ agentDir, env: {} }).values.idleMinutes, 5);
	assert.deepEqual(readSettings({ agentDir, env: {} }).values.labels, {});
});

it("rejects unbounded or unsafe structured input without leaking parser or validator text", (t) => {
	const agentDir = fixture(t);
	const valid = { standard: { model: "acme/model-x", thinkingLevel: "high" } };
	assert.deepEqual(readSettings({ agentDir, env: { PI_AGENT_LABELS: JSON.stringify(valid) } }).values.labels, valid);
	const notes = { "acme/model-x": { notes: "line one\nline two 😀" } };
	assert.deepEqual(readSettings({ agentDir, env: { PI_AGENT_MODELS: JSON.stringify(notes) } }).values.models, notes);
	const inputs = [
		" ".repeat(131073),
		JSON.stringify({ standard: { model: "acme/model-x", notes: "\u0000" } }),
		JSON.stringify({ standard: { model: "acme/model-x", notes: "\ud800" } }),
		JSON.stringify({ "hidden\u200b": { model: "acme/model-x" } }),
		`${"[".repeat(33)}0${"]".repeat(33)}`,
		JSON.stringify(Array.from({ length: 10001 }, () => 0)),
		'{"standard":',
	];
	for (const input of inputs) {
		const snapshot = readSettings({ agentDir, env: { PI_AGENT_LABELS: input } });
		assert.deepEqual(snapshot.values.labels, {});
		assert.deepEqual(snapshot.diagnostics, [
			{
				field: "agent.labels",
				source: "env",
				code: "invalid",
				message: "Selected input is invalid; the safe default is in effect.",
			},
		]);
	}
});

it("isolates default objects, rejects non-JSON numbers, and bounds unknown diagnostics", (t) => {
	const agentDir = fixture(t);
	const snapshot = readSettings({ agentDir, env: {} });
	snapshot.values.labels.modified = { model: "acme/model-x" };
	assert.deepEqual(readSettings({ agentDir, env: {} }).values.labels, {});
	snapshot.values.excludedModels.push("acme/model-x");
	assert.deepEqual(readSettings({ agentDir, env: {} }).values.excludedModels, []);
	for (const raw of ["", " 1", "01", "+1", "NaN", "Infinity", "1e999", "-1", "35792"]) {
		const result = readSettings({ agentDir, env: { PI_AGENT_IDLE_MINUTES: raw } });
		assert.equal(result.values.idleMinutes, 5);
		assert.equal(result.records[0].status, "invalid");
	}
	assert.equal(readSettings({ agentDir, env: { PI_AGENT_IDLE_MINUTES: "1.25e1" } }).values.idleMinutes, 12.5);
	writeFileSync(
		join(agentDir, "harness.json"),
		JSON.stringify({
			version: 1,
			agent: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`extra${i}`, true])),
		}),
	);
	const crowded = readSettings({ agentDir, env: {} });
	assert.equal(crowded.diagnostics.length, 257);
	assert.equal(crowded.diagnostics.at(-1)?.code, "coverage");
});

it("keeps bounded document evidence and environment values when a document is invalid", (t) => {
	const agentDir = fixture(t);
	const path = join(agentDir, "alternate.json");
	const input = '{"version":1,"agent":{"idleMinutes":2}}';
	writeFileSync(path, input);
	const options = { agentDir, env: { PI_HARNESS_FILE: "alternate.json" } };
	const snapshot = readSettings(options);
	assert.equal(snapshot.source.path, path);
	assert.equal(snapshot.source.digest, createHash("sha256").update(input).digest("hex"));
	assert.equal(snapshot.values.idleMinutes, 2);
	for (const bytes of [Buffer.from("\ufeff{}"), Buffer.from([0xff]), Buffer.from("{}")]) {
		writeFileSync(path, bytes);
		const invalid = readSettings({ agentDir, env: { ...options.env, PI_AGENT_IDLE_MINUTES: "3" } });
		assert.equal(invalid.source.status, "invalid");
		assert.equal(invalid.source.digest, createHash("sha256").update(bytes).digest("hex"));
		assert.equal(invalid.values.idleMinutes, 3);
		assert.equal(invalid.diagnostics[0].code, "document");
	}
	const invalidPath = readSettings({ agentDir, env: { PI_HARNESS_FILE: "" } });
	assert.equal(invalidPath.source.status, "unavailable");
	assert.equal(invalidPath.diagnostics[0].field, "PI_HARNESS_FILE");
});

it("publishes fresh protocol data without local values and stops after disposal", (t) => {
	const agentDir = fixture(t);
	const events = bus();
	const publications: SettingsPublication[] = [];
	events.on("harness:settings:publish", (value) => publications.push(value as SettingsPublication));
	const dispose = publishSettings(events, { agentDir, env: {} });
	assert.equal(publications.length, 1);
	assert.equal(Object.hasOwn(publications[0], "values"), false);
	assert.equal(publications[0].source.status, "missing");
	for (const request of [null, {}, { version: 1 }, { version: "1" }]) events.emit("harness:settings:request", request);
	assert.equal(publications.length, 1);
	writeFileSync(join(agentDir, "harness.json"), JSON.stringify({ version: 1, agent: { idleMinutes: 2 } }));
	events.emit("harness:settings:request", { version: 2 });
	assert.equal(publications.length, 2);
	assert.equal(publications[1].records[0].value, 2);
	dispose();
	dispose();
	events.emit("harness:settings:request", { version: 2 });
	assert.equal(publications.length, 2);
});

it("replaces the factory publisher with the native host directory and keeps cleanup ownership separate", async (t) => {
	const ordinaryDir = fixture(t);
	const nativeDir = fixture(t);
	writeFileSync(join(ordinaryDir, "harness.json"), JSON.stringify({ version: 1, agent: { checkInMinutes: 9 } }));
	writeFileSync(
		join(nativeDir, "harness.json"),
		JSON.stringify({ version: 1, agent: { checkInMinutes: 2, labels: { standard: { model: "acme/model-x" } } } }),
	);
	const prior = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = ordinaryDir;
	t.after(() => {
		if (prior === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = prior;
	});
	const events = bus();
	let contribution: { create(host: AgentContributionHost): Durable.Extension | Promise<Durable.Extension> } | undefined;
	events.on("durable:contribution", (value) => {
		contribution = value as { create(host: AgentContributionHost): Durable.Extension | Promise<Durable.Extension> };
	});
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	await registerAgentExtension({
		events,
		on(name: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(name, handler);
		},
		registerFlag() {},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerToolRenderer() {},
	} as unknown as ExtensionAPI);
	let publications: SettingsPublication[] = [];
	const stopObserving = events.on("harness:settings:publish", (value) =>
		publications.push(value as SettingsPublication),
	);
	t.after(stopObserving);
	const collector = {
		refresh() {
			publications = [];
			events.emit("harness:settings:request", { version: 2 });
			assert.ok(publications.length <= 1, "Only one agent publisher owns the lifecycle");
		},
		snapshots: () => publications,
	};
	collector.refresh();
	assert.equal(collector.snapshots()[0].source.path, join(ordinaryDir, "harness.json"));
	const disposers: Array<() => void> = [];
	assert.ok(contribution);
	await contribution.create({
		get harness(): Durable.Harness {
			throw new Error("No Harness opens in this registration test");
		},
		durable: Durable,
		storageId: "fixture",
		cwd: nativeDir,
		agentDir: nativeDir,
		onClose(fn) {
			disposers.push(fn);
		},
		services: { modelRuntime: { getModel: () => undefined } },
	});
	collector.refresh();
	assert.equal(collector.snapshots()[0].source.path, join(nativeDir, "harness.json"));
	assert.equal(collector.snapshots()[0].records.find((record) => record.key === "checkInMinutes")?.value, 2);
	writeFileSync(join(nativeDir, "harness.json"), JSON.stringify({ version: 1, agent: { checkInMinutes: 4 } }));
	collector.refresh();
	assert.equal(collector.snapshots()[0].records.find((record) => record.key === "checkInMinutes")?.value, 4);
	const ordinaryShutdown = handlers.get("session_shutdown");
	assert.ok(ordinaryShutdown);
	ordinaryShutdown({}, { sessionManager: { getSessionId: () => "fixture-primary" } });
	collector.refresh();
	assert.equal(collector.snapshots()[0].source.path, join(nativeDir, "harness.json"));
	assert.equal(collector.snapshots()[0].records.find((record) => record.key === "checkInMinutes")?.value, 4);
	for (const dispose of disposers) dispose();
	collector.refresh();
	assert.deepEqual(collector.snapshots(), []);
});

it("unknown diagnostic fields stay bounded and preserve Unicode and publication data", async (t) => {
	const agentDir = fixture(t);
	const section = { idleMinutes: 2, checkInMinutes: "invalid" };
	writeFileSync(join(agentDir, "harness.json"), JSON.stringify({ version: 1, agent: section }));
	const baseline = readSettings({ agentDir, env: {} });
	const prefix = "agent.";
	const cases = [
		[`${"x".repeat(63)}😀`, `${prefix}${"x".repeat(63)}`],
		[`${"x".repeat(62)}😀`, `${prefix}${"x".repeat(62)}😀`],
		["x".repeat(64), `${prefix}${"x".repeat(64)}`],
		[`${"x".repeat(64)}\ud800`, `${prefix}<invalid-key>`],
		["bad\u0000key", `${prefix}<invalid-key>`],
	] as const;
	for (const [key, expected] of cases) {
		writeFileSync(join(agentDir, "harness.json"), JSON.stringify({ version: 1, agent: { ...section, [key]: true } }));
		const events = bus();
		const publications: SettingsPublication[] = [];
		const off = events.on("harness:settings:publish", (value) => publications.push(value as SettingsPublication));
		const stop = publishSettings(events, { agentDir, env: {} });
		try {
			assert.equal(publications.length, 1);
			const publication = publications[0];
			assert.deepEqual(publication.records, baseline.records);
			assert.deepEqual(
				publication.diagnostics.filter((issue) => issue.code !== "unknown"),
				baseline.diagnostics,
			);
			const unknown = publication.diagnostics.filter((issue) => issue.code === "unknown");
			assert.equal(unknown.length, 1);
			assert.equal(unknown[0].field, expected);
			assert.ok(unknown[0].field.slice(prefix.length).length <= 64);
			assert.doesNotMatch(unknown[0].field, /[\p{Cc}\p{Cf}\ud800-\udfff]/u);
			assert.equal(unknown[0].source, "file");
		} finally {
			stop();
			off();
		}
	}
});
