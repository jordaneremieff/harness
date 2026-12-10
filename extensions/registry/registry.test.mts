import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, SourceInfo } from "@earendil-works/pi-coding-agent";
import { fakePublisher, publication } from "./configuration-fixtures.mts";
import { SETTINGS_PUBLISH, SETTINGS_REQUEST, type SettingsBus } from "./configuration-protocol.ts";
import { createRegistryDurableContribution } from "./durable.ts";
import { catalogHealth } from "./health.ts";
import registerRegistry from "./index.ts";
import { lookup, lookupIsError, settingsReader, type HostSnapshot } from "./lookup.ts";
import type { ModelSnapshot } from "./models.ts";

const sourceInfo: SourceInfo = {
	path: "/ext/sample/index.ts",
	source: "local",
	scope: "user",
	origin: "top-level",
};

function makeBus(): SettingsBus {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	return {
		on(channel, handler) {
			let set = listeners.get(channel);
			if (!set) {
				set = new Set();
				listeners.set(channel, set);
			}
			set.add(handler);
			return () => {
				set?.delete(handler);
			};
		},
		emit(channel, payload) {
			for (const handler of listeners.get(channel) ?? []) handler(payload);
		},
	};
}

function sampleSnapshot(): HostSnapshot {
	return {
		tools: [
			{
				name: "agent_compact",
				description: "Compact an agent context",
				sourceInfo,
				parameters: { type: "object", properties: { sessionId: { type: "string" } } },
				exposure: "direct",
				namespace: { name: "agent", aliases: ["agents"] },
				promptGuidelines: ["Compact without stopping work."],
			},
			{
				name: "registry",
				description: "Metadata lookup",
				sourceInfo,
				parameters: { type: "object", properties: {} },
				exposure: "deferred",
				namespace: { name: "registry" },
			},
		],
		activeTools: ["agent_compact"],
		callableTools: ["agent_compact", "registry"],
		commands: [
			{ name: "troll", description: "Challenge an answer", source: "skill", sourceInfo },
			{ name: "doctor", description: "Check setup", source: "extension", sourceInfo },
		],
		contextFiles: ["/workspace/AGENTS.md"],
		availability: { tools: true, activeTools: true, callableTools: true, commands: true },
		at: 1796890000000,
	};
}

function sampleModels(): ModelSnapshot {
	return {
		catalogAvailable: true,
		availableSnapshot: true,
		catalogError: false,
		scopeConfigured: true,
		scopeOrder: null,
		records: [
			{
				kind: "model",
				name: "example/expires-on-2026-12-31",
				provider: "example",
				id: "expires-on-2026-12-31",
				displayName: "Expiring Model",
				metadataAvailable: true,
				catalog: true,
				selected: true,
				reasoning: true,
				input: ["text"],
				contextWindow: 128000,
				maxTokens: 16000,
				supportedThinkingLevels: ["low", "high"],
				available: true,
				configuredAuth: false,
				authSource: "stored",
				oauth: false,
				subscriptionRecognized: false,
				catalogCost: null,
				catalogCostHasTiers: false,
				providerHasScopedModels: false,
				providerNamedInSettings: null,
				extensionProvider: false,
				inScope: false,
				evidence: "registration",
				at: 1796890000000,
			},
		],
	};
}

describe("registry lookup", () => {
	it("returns host summary for empty arguments", () => {
		const res = lookup({
			params: {},
			snapshot: sampleSnapshot(),
			session: { cwd: "/workspace", mode: "interactive", hasUI: true, sessionId: "s-1", sessionFile: null },
			readContext: () => ({
				at: 1796890000000,
				evidence: "host_estimate",
				state: "available",
				model: "anthropic/claude-opus-5-5",
				thinkingLevel: "high",
				tokens: 12000,
				contextWindow: 200000,
				percent: 6,
			}),
		});
		assert.equal(res.outcome, "host_summary");
		assert.equal(lookupIsError(res.outcome), false);
		assert.match(res.text, /anthropic\/claude-opus-5-5/);
		assert.match(res.text, /cwd: \/workspace/);
	});

	it("looks up tools with detail schemas and rejects invalid parameter combinations", () => {
		const found = lookup({
			params: { kind: "tool", name: "agent_compact", detail: true },
			snapshot: sampleSnapshot(),
			session: {},
			readContext: () => ({
				at: 0,
				evidence: "host_estimate",
				state: "unavailable",
				model: null,
				thinkingLevel: null,
				tokens: null,
				contextWindow: null,
				percent: null,
			}),
		});
		assert.equal(found.outcome, "ok");
		assert.match(found.text, /parameters:/);
		assert.match(found.text, /Compact without stopping work/);

		const bad = lookup({
			params: { kind: "setting", detail: true },
			snapshot: sampleSnapshot(),
			session: {},
			readContext: () => ({
				at: 0,
				evidence: "host_estimate",
				state: "unavailable",
				model: null,
				thinkingLevel: null,
				tokens: null,
				contextWindow: null,
				percent: null,
			}),
		});
		assert.equal(bad.outcome, "invalid_arguments");
		assert.equal(lookupIsError(bad.outcome), true);
	});

	it("matches skills by bare name and skill:<name> prefix, and lists observed context files", () => {
		const skill = lookup({
			params: { kind: "skill", name: "skill:troll" },
			snapshot: sampleSnapshot(),
			session: {},
			readContext: () => ({
				at: 0,
				evidence: "host_estimate",
				state: "unavailable",
				model: null,
				thinkingLevel: null,
				tokens: null,
				contextWindow: null,
				percent: null,
			}),
		});
		assert.equal(skill.outcome, "ok");
		assert.equal(skill.structuredContent.total, 1);

		const ctxFiles = lookup({
			params: { kind: "context_file" },
			snapshot: sampleSnapshot(),
			session: {},
			readContext: () => ({
				at: 0,
				evidence: "host_estimate",
				state: "unavailable",
				model: null,
				thinkingLevel: null,
				tokens: null,
				contextWindow: null,
				percent: null,
			}),
		});
		assert.equal(ctxFiles.outcome, "ok");
		assert.match(ctxFiles.text, /\/workspace\/AGENTS\.md/);
	});

	it("collects live harness settings over the settings event bus with secrets redacted", () => {
		const bus = makeBus();
		const stop = fakePublisher(bus, () => publication());
		const reader = settingsReader(bus);
		try {
			const res = lookup({
				params: { kind: "setting", name: "example.token" },
				snapshot: sampleSnapshot(),
				session: {},
				settings: reader.read(),
				readContext: () => ({
					at: 0,
					evidence: "host_estimate",
					state: "unavailable",
					model: null,
					thinkingLevel: null,
					tokens: null,
					contextWindow: null,
					percent: null,
				}),
			});
			assert.equal(res.outcome, "ok");
			assert.match(res.text, /example\.token = unset/);
		} finally {
			reader.dispose();
			stop();
		}
	});

	it("reports offline model health findings for expiry markers and unresolved auth", () => {
		const models = sampleModels();
		const findings = catalogHealth(models);
		assert.equal(findings.length, 1);
		assert.deepEqual(
			findings[0].findings.map((f) => f.code),
			["expiry_marker", "selected_auth_unresolved"],
		);
		const res = lookup({
			params: { kind: "model", health: true },
			snapshot: sampleSnapshot(),
			session: {},
			models,
			readContext: () => ({
				at: 0,
				evidence: "host_estimate",
				state: "unavailable",
				model: null,
				thinkingLevel: null,
				tokens: null,
				contextWindow: null,
				percent: null,
			}),
		});
		assert.equal(res.outcome, "ok");
		assert.match(res.text, /expiry_marker/);
		assert.match(res.text, /selected_auth_unresolved/);
	});

	it("registers deferred registry tool without any tool_result note hook", () => {
		const events = makeBus();
		const registeredTools: string[] = [];
		const hooks: string[] = [];
		const emissions: string[] = [];
		const api = {
			events: {
				on: events.on.bind(events),
				emit(channel: string, payload: unknown) {
					emissions.push(channel);
					events.emit(channel, payload);
				},
			},
			on(event: string) {
				hooks.push(event);
			},
			registerTool(tool: { name: string; exposure?: string }) {
				registeredTools.push(`${tool.name}:${tool.exposure ?? ""}`);
			},
			getAllTools: () => [],
			getActiveTools: () => [],
			getCommands: () => [],
		} as unknown as ExtensionAPI;

		registerRegistry(api);
		assert.deepEqual(registeredTools, ["registry:deferred"]);
		assert.ok(!hooks.includes("tool_result"), "registry does not attach a tool_result note hook");
		assert.ok(emissions.includes("durable:contribution"));
		assert.ok(emissions.includes(SETTINGS_REQUEST));
		assert.ok(!emissions.includes(SETTINGS_PUBLISH), "registry publishes no settings of its own");

		const contrib = createRegistryDurableContribution("/ext/registry/index.ts", events);
		assert.equal(contrib.name, "registry");
		void ({} as ExtensionContext);
	});
});
