import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import * as Durable from "@earendil-works/pi-durable";
import type { PolicyDurableContribution, PolicyDurableHost } from "./durable.ts";
import registerPolicy from "./index.ts";
import { readSettings, SETTINGS_PUBLISH, SETTINGS_REQUEST, type SettingsPublication } from "./settings.ts";

async function fixture(t: { after: (cleanup: () => Promise<void>) => void }): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "policy-settings-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function environment(t: { after: (cleanup: () => void) => void }, values: Record<string, string | undefined>): void {
	const prior = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
	for (const [name, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	t.after(() => {
		for (const [name, value] of prior) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
}

function hostAdapter(flag?: string) {
	const listeners = new Map<string, Set<(value: unknown) => void>>();
	const publications: SettingsPublication[] = [];
	let contribution: PolicyDurableContribution | undefined;
	const handlers = new Map<string, Array<() => unknown>>();
	const tools = new Map<string, ToolDefinition>();
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	const pi = {
		events: {
			on(channel: string, handler: (value: unknown) => void) {
				const entries = listeners.get(channel) ?? new Set();
				entries.add(handler);
				listeners.set(channel, entries);
				return () => {
					entries.delete(handler);
				};
			},
			emit(channel: string, value: unknown) {
				if (channel === SETTINGS_PUBLISH) publications.push(value as SettingsPublication);
				if (channel === "durable:contribution") contribution = value as PolicyDurableContribution;
				for (const handler of listeners.get(channel) ?? []) handler(value);
			},
		},
		on(name: string, handler: () => unknown) {
			const entries = handlers.get(name) ?? [];
			entries.push(handler);
			handlers.set(name, entries);
		},
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		registerFlag() {},
		getFlag() {
			return flag;
		},
		registerCommand(_name: string, definition: Parameters<ExtensionAPI["registerCommand"]>[1]) {
			command = definition;
		},
		registerShortcut() {},
		registerEntryRenderer() {},
	} as unknown as ExtensionAPI;
	return {
		pi,
		tools,
		publications,
		handlers,
		listeners,
		contribution: () => required(contribution),
		command: () => required(command),
	};
}

function required<T>(value: T | undefined): T {
	assert.ok(value);
	return value;
}

function record(snapshot: Pick<SettingsPublication, "records">, key: string) {
	return required(snapshot.records.find((entry) => entry.key === key));
}

test("policy settings use safe defaults after invalid environment overrides", async (t) => {
	const agentDir = await fixture(t);
	const path = join(agentDir, "harness.json");
	const defaults = readSettings({ agentDir, env: {} });
	assert.deepEqual(
		{ ...defaults.values },
		{ dir: join(agentDir, "policy"), mode: "annotate", telemetryMaxBytes: 1073741824, telemetryMaxAgeDays: 30 },
	);
	await writeFile(path, JSON.stringify({ version: 1, policy: { dir: "file-store", mode: "enforce" } }));
	assert.equal(readSettings({ agentDir, env: {} }).values.dir, join(agentDir, "file-store"));
	for (const value of ["", "Observe"]) {
		const rejected = readSettings({ agentDir, env: { PI_POLICY_MODE: value, PI_POLICY_DIR: "" } });
		assert.deepEqual(rejected.values, defaults.values);
		assert.deepEqual(
			rejected.records.filter((entry) => entry.status === "invalid").map((entry) => entry.key),
			["dir", "mode"],
		);
		assert.deepEqual(
			rejected.diagnostics.map(({ field, source }) => ({ field, source })),
			[
				{ field: "policy.dir", source: "env" },
				{ field: "policy.mode", source: "env" },
			],
		);
	}
});

test("telemetry retention settings refuse non-integer input without coercion", async (t) => {
	const agentDir = await fixture(t);
	const path = join(agentDir, "harness.json");
	const defaults = readSettings({ agentDir, env: {} });
	for (const input of ["1.5", "1e3"]) {
		const rejected = readSettings({
			agentDir,
			env: { PI_POLICY_TELEMETRY_MAX_BYTES: input, PI_POLICY_TELEMETRY_MAX_AGE_DAYS: input },
		});
		assert.deepEqual(rejected.values, defaults.values);
		assert.equal(record(rejected, "telemetryMaxBytes").status, "invalid");
		assert.equal(record(rejected, "telemetryMaxAgeDays").status, "invalid");
	}
	await writeFile(
		path,
		JSON.stringify({ version: 1, policy: { telemetryMaxBytes: "67108864", telemetryMaxAgeDays: 1.5 } }),
	);
	const rejected = readSettings({ agentDir, env: {} });
	assert.deepEqual(rejected.values, defaults.values);
	assert.equal(rejected.diagnostics.filter((entry) => entry.code === "invalid").length, 2);
});

test("ordinary flag overrides applied mode but publication stays a fresh machine snapshot", async (t) => {
	const agentDir = await fixture(t);
	environment(t, {
		PI_CODING_AGENT_DIR: agentDir,
		PI_HARNESS_FILE: join(agentDir, "harness.json"),
		PI_POLICY_DIR: undefined,
		PI_POLICY_MODE: "notice",
	});
	await writeFile(join(agentDir, "harness.json"), JSON.stringify({ version: 1, policy: { mode: "enforce" } }));
	for (const [flag, expected] of [
		[undefined, "notice"],
		["annotate", "annotate"],
		["invalid", "unavailable"],
	] as const) {
		const warn = mock.method(console, "warn", () => {});
		const adapter = hostAdapter(flag);
		registerPolicy(adapter.pi);
		const result = await required(adapter.tools.get("policy_control")).execute(
			"mode",
			{ operation: "mode" },
			undefined,
			undefined,
			{} as never,
		);
		assert.equal((result.details as { mode: string }).mode, expected);
		assert.equal(record(required(adapter.publications.at(-1)), "mode").value, "notice");
		assert.equal(record(required(adapter.publications.at(-1)), "mode").origin, "env");
		process.env.PI_POLICY_MODE = "notice";
		for (const shutdown of adapter.handlers.get("session_shutdown") ?? []) await shutdown();
		assert.equal(adapter.listeners.get(SETTINGS_REQUEST)?.size, 0);
		warn.mock.restore();
	}
	delete process.env.PI_POLICY_MODE;
	const adapter = hostAdapter();
	registerPolicy(adapter.pi);
	assert.equal(record(required(adapter.publications.at(-1)), "mode").origin, "file");
	process.env.PI_POLICY_MODE = "observe";
	adapter.pi.events.emit(SETTINGS_REQUEST, { version: 2 });
	assert.equal(record(required(adapter.publications.at(-1)), "mode").value, "observe");
	const result = await required(adapter.tools.get("policy_control")).execute(
		"mode",
		{ operation: "mode" },
		undefined,
		undefined,
		{} as never,
	);
	assert.equal((result.details as { mode: string }).mode, "enforce");
	for (const shutdown of adapter.handlers.get("session_shutdown") ?? []) await shutdown();
});

test("ordinary mode source distinguishes flag, environment, file, and default", async (t) => {
	const agentDir = await fixture(t);
	const path = join(agentDir, "harness.json");
	environment(t, {
		PI_CODING_AGENT_DIR: agentDir,
		PI_HARNESS_FILE: path,
		PI_POLICY_DIR: undefined,
		PI_POLICY_MODE: undefined,
	});
	for (const [file, env, flag, source] of [
		[undefined, undefined, undefined, "default"],
		["enforce", undefined, undefined, "policy.mode"],
		["enforce", "notice", undefined, "PI_POLICY_MODE"],
		["enforce", "notice", "annotate", "--policy-mode"],
	] as const) {
		await writeFile(
			path,
			JSON.stringify({ version: 1, policy: { dir: "file-store", ...(file === undefined ? {} : { mode: file }) } }),
		);
		if (env === undefined) delete process.env.PI_POLICY_MODE;
		else process.env.PI_POLICY_MODE = env;
		const adapter = hostAdapter(flag);
		registerPolicy(adapter.pi);
		const messages: string[] = [];
		await adapter.command().handler("mode", {
			mode: "rpc",
			hasUI: true,
			cwd: agentDir,
			model: undefined,
			ui: { notify: (message: string) => messages.push(message) },
		} as never);
		assert.ok(messages.at(-1)?.includes(source));
		assert.ok((await readFile(join(agentDir, "file-store", "rules.jsonl"), "utf8")).length > 0);
		for (const shutdown of adapter.handlers.get("session_shutdown") ?? []) await shutdown();
	}
});

test("native creation replaces the ordinary publisher with the host directory and cleans up", async (t) => {
	const ordinaryDir = await fixture(t);
	const nativeDir = await fixture(t);
	environment(t, {
		PI_CODING_AGENT_DIR: ordinaryDir,
		PI_HARNESS_FILE: undefined,
		PI_POLICY_DIR: undefined,
		PI_POLICY_MODE: undefined,
	});
	await writeFile(
		join(ordinaryDir, "harness.json"),
		JSON.stringify({ version: 1, policy: { dir: "ordinary-store", mode: "enforce" } }),
	);
	await writeFile(
		join(nativeDir, "harness.json"),
		JSON.stringify({ version: 1, policy: { dir: "native-store", mode: "notice" } }),
	);
	const adapter = hostAdapter("annotate");
	registerPolicy(adapter.pi);
	assert.equal(required(adapter.publications.at(-1)).source.path, join(ordinaryDir, "harness.json"));
	const cleanups: Array<() => void | Promise<void>> = [];
	const host = {
		durable: Durable,
		agentDir: nativeDir,
		harness: {},
		storageId: "fixture",
		cwd: nativeDir,
		onClose: (cleanup: () => void | Promise<void>) => cleanups.push(cleanup),
	} as unknown as PolicyDurableHost;
	await adapter.contribution().create(host);
	assert.equal(adapter.listeners.get(SETTINGS_REQUEST)?.size, 1);
	adapter.pi.events.emit(SETTINGS_REQUEST, { version: 2 });
	assert.equal(required(adapter.publications.at(-1)).source.path, join(nativeDir, "harness.json"));
	assert.equal(record(required(adapter.publications.at(-1)), "dir").value, join(nativeDir, "native-store"));
	assert.equal(record(required(adapter.publications.at(-1)), "mode").value, "notice");
	for (const shutdown of adapter.handlers.get("session_shutdown") ?? []) await shutdown();
	assert.equal(adapter.listeners.get(SETTINGS_REQUEST)?.size, 1);
	const beforeRequest = adapter.publications.length;
	adapter.pi.events.emit(SETTINGS_REQUEST, { version: 2 });
	assert.equal(adapter.publications.length, beforeRequest + 1);
	assert.equal(required(adapter.publications.at(-1)).source.path, join(nativeDir, "harness.json"));
	for (const cleanup of cleanups) await cleanup();
	assert.equal(adapter.listeners.get(SETTINGS_REQUEST)?.size, 0);
	const count = adapter.publications.length;
	adapter.pi.events.emit(SETTINGS_REQUEST, { version: 2 });
	assert.equal(adapter.publications.length, count);
});
