import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import register from "./index.ts";
import { DurableHost } from "./durable-host.ts";
import { DurableObservation } from "./durable-observation.ts";
import { eventLog } from "./host-fixture.mts";
import { fixtureRuntime, fixtureRegistry, hostOptions } from "./durable-host-fixture.mts";
import { AgentManager } from "./manager.ts";
import type { HostConnection } from "./host-client.ts";
import { SENT_WORK_ENTRY } from "./session-work.ts";
import { HOST_CONTRACT, MANAGER_CONTRACT } from "./version-contract.ts";
import { matchesSchema } from "./schema-check.ts";
import type { FleetStatus } from "./fleet-status.ts";

test("ordinary shutdown preserves primary and roster owners and awaits final cold snapshot disposal", async (t) => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "co-")));
	const root = join(base, "store"),
		scratch = join(base, "t");
	mkdirSync(root);
	mkdirSync(scratch);
	const saved = new Map(
		["PI_AGENT_SESSIONS_DIR", "PI_AGENT_DIR", "PI_HARNESS_FILE", "TMPDIR"].map((key) => [key, process.env[key]]),
	);
	process.env.PI_AGENT_SESSIONS_DIR = root;
	process.env.PI_AGENT_DIR = root;
	process.env.PI_HARNESS_FILE = join(root, "harness.json");
	process.env.TMPDIR = scratch;
	writeFileSync(join(root, "harness.json"), "{}");
	const manager = new AgentManager({
		root,
		agentDir: root,
		packageDir: root,
		connect: async () => {
			throw new Error("No live host");
		},
		acquire: async () => {
			throw new Error("Observation must not acquire a host");
		},
		createPrimary: async (options) => ({
			id: options.id,
			socketPath: "unused",
			info: () => ({
				id: options.id,
				cwd: root,
				hostname: "fixture",
				pid: process.pid,
				socketPath: "unused",
				startedAt: new Date().toISOString(),
			}),
			update() {},
			publishIntent() {},
			touch() {},
			setObservedPurpose() {},
			setWorkRefs() {},
			close: async () => {},
		}),
	});
	const owners = (globalThis as unknown as Record<symbol, { managers: Map<string, AgentManager> }>)[
		Symbol.for("pi.extension.agent.owners")
	];
	owners.managers.set(root, manager);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	t.after(async () => {
		release();
		await manager.close();
		owners.managers.delete(root);
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(base, { recursive: true, force: true });
	});
	const record = manager.catalog.create({
		cwd: root,
		agentDir: root,
		packageDir: root,
		model: { provider: "fixture", modelId: "fixture" },
		thinkingLevel: "off",
	});
	const source = await DurableHost.open({
		...hostOptions(record.storagePath, await fixtureRuntime("answer"), fixtureRegistry()),
		storageId: record.storageId,
	});
	const input = await source.submit({
		message: "retained dashboard history",
		requestId: "history",
		origin: "operator",
	});
	await source.wait(input.submissionId);
	await source.close();
	// Write-ahead log bytes keep this storage on the copy path, whose private directories this test counts.
	const pending = new DatabaseSync(record.storagePath);
	pending.exec("PRAGMA wal_autocheckpoint=0; PRAGMA user_version=1");
	t.after(() => pending.close());
	const start = async () => {
		const events = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
		await register({
			events: { emit() {}, on: () => () => {} },
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => {
				events.set(name, handler);
			},
			registerFlag() {},
			getFlag: () => undefined,
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			registerToolRenderer() {},
			getThinkingLevel: () => "off",
			appendEntry() {},
		} as unknown as ExtensionAPI);
		const ctx = {
			cwd: root,
			sessionManager: SessionManager.create(root, join(root, "sessions")),
			ui: { setStatus() {} },
			modelRegistry: { getAll: () => [] },
		} as unknown as ExtensionContext;
		await events.get("session_start")?.({ reason: "resume" }, ctx);
		return async () => {
			await events.get("session_shutdown")?.({}, ctx);
		};
	};
	const first = await start(),
		second = await start();
	await manager.snapshot(record.storageId);
	assert.equal(readdirSync(scratch).filter((name) => name.startsWith("pi-durable-snapshot-")).length, 1);
	await first();
	await manager.snapshot(record.storageId);
	assert.equal(readdirSync(scratch).filter((name) => name.startsWith("pi-durable-snapshot-")).length, 1);
	const offRoster = manager.subscribeRoster(() => {});
	await second();
	const selected = await manager.snapshot(record.storageId, { limit: 1 });
	assert.equal(selected.entries.length, 1);
	assert.ok(selected.nextBefore);
	const history = await manager.snapshot(record.storageId, { before: selected.nextBefore });
	assert.match(JSON.stringify(history), /retained dashboard history/);
	let started!: () => void;
	const closing = new Promise<void>((resolve) => {
		started = resolve;
	});
	const original = DurableObservation.prototype.close;
	t.mock.method(DurableObservation.prototype, "close", async function (this: DurableObservation) {
		started();
		await gate;
		await original.call(this);
	});
	offRoster();
	await closing;
	assert.equal(readdirSync(scratch).filter((name) => name.startsWith("pi-durable-snapshot-")).length, 1);
	await assert.rejects(manager.snapshot(record.storageId), /cache is closed/);
	const offLaterRoster = manager.subscribeRoster(() => {});
	let settled = false;
	const reacquired = manager.snapshot(record.storageId).then((value) => {
		settled = true;
		return value;
	});
	assert.equal(settled, false);
	release();
	assert.match(JSON.stringify(await reacquired), /retained dashboard history/);
	offRoster();
	assert.match(
		JSON.stringify(await manager.snapshot(record.storageId)),
		/retained dashboard history/,
		"old disposal is idempotent after reacquisition",
	);
	offLaterRoster();
	const resumed = await start();
	await manager.snapshot(record.storageId);
	await resumed();
	assert.deepEqual(readdirSync(scratch), []);
});

test("ordinary fleet calls forward exact selection and reject incompatible query shapes", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fleet-selection-")));
	const saved = new Map(
		["PI_AGENT_SESSIONS_DIR", "PI_AGENT_DIR", "PI_HARNESS_FILE"].map((key) => [key, process.env[key]]),
	);
	process.env.PI_AGENT_SESSIONS_DIR = root;
	process.env.PI_AGENT_DIR = root;
	process.env.PI_HARNESS_FILE = join(root, "harness.json");
	writeFileSync(join(root, "harness.json"), "{}");
	const manager = new AgentManager({
		root,
		agentDir: root,
		packageDir: root,
		acquire: async () => {
			throw new Error("fleet must not acquire a host");
		},
		observe: async () => {
			throw new Error("fleet must not observe native storage");
		},
	});
	const owners = (globalThis as unknown as Record<symbol, { managers: Map<string, AgentManager> }>)[
		Symbol.for("pi.extension.agent.owners")
	];
	owners.managers.set(root, manager);
	t.after(async () => {
		await manager.close();
		owners.managers.delete(root);
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	const target = manager.catalog.create({
		cwd: root,
		agentDir: root,
		packageDir: root,
		model: { provider: "sample", modelId: "a" },
		thinkingLevel: "off",
	});
	manager.catalog.updateView(target.storageId, {
		updatedAt: "2026-10-01T00:00:00.000Z",
		rows: ["a", "b"].map((modelId) => ({
			id: `${target.storageId}:${modelId}`,
			storageId: target.storageId,
			cwd: root,
			modifiedAt: 1,
			owner: "unknown",
			state: "idle",
			cost: 0,
			partial: false,
			model: { provider: "sample", modelId, thinkingLevel: "off" },
		})),
		coverage: { complete: true, omitted: 0 },
	});
	const tools = new Map<string, ToolDefinition>();
	await register({
		events: { emit() {}, on: () => () => {} },
		on() {},
		registerFlag() {},
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerToolRenderer() {},
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI);
	const tool = tools.get("agent_status");
	assert.ok(tool);
	const input = { view: "fleet", model: "sample/a", provider: "sample" };
	assert.equal(matchesSchema(tool.parameters, input), true);
	const session = SessionManager.create(root, join(root, "sessions"));
	const ctx = { cwd: root, sessionManager: session } as unknown as ExtensionToolContext;
	const result = await tool.execute("fleet", input, new AbortController().signal, undefined, ctx);
	const value = result.details as FleetStatus;
	assert.deepEqual(
		value.models.map((row) => row.model),
		["sample/a"],
	);
	assert.equal(value.selection?.filter, "model-and-provider");
	assert.equal(value.coverage.unknownEvidenceStorages, 1);
	for (const { input, error } of [
		{ input: { model: "sample/a" }, error: /require view: fleet/u },
		{
			input: { view: "fleet", sessionId: target.storageId, model: "sample/a" },
			error: /Fleet status does not accept sessionId/u,
		},
		{ input: { view: "fleet", model: "broken" }, error: /Fleet model/u },
	])
		await assert.rejects(tool.execute("invalid", input, new AbortController().signal, undefined, ctx), error);
	await assert.rejects(manager.status(undefined, undefined, undefined, { model: "sample/a" }), /require view: fleet/u);
	for (const version of ["manager/4.0.0", "manager/5.0.0", "manager/6.0.0"]) {
		Object.defineProperty(manager, "managerProtocol", { value: version, configurable: true });
		await assert.rejects(tool.execute("stale", input, new AbortController().signal, undefined, ctx), {
			message: `The retained agent manager uses ${version}; this code requires ${MANAGER_CONTRACT}. Restart Pi before agent controls.`,
		});
	}
});

test("session start restores sent-work figures in a fresh manager and admissions persist without footer history scans", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-footer-reload-")));
	const saved = new Map(
		["PI_AGENT_SESSIONS_DIR", "PI_CODING_AGENT_DIR", "PI_AGENT_DIR", "PI_HARNESS_FILE"].map((key) => [
			key,
			process.env[key],
		]),
	);
	process.env.PI_AGENT_SESSIONS_DIR = root;
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.PI_AGENT_DIR = root;
	process.env.PI_HARNESS_FILE = join(root, "harness.json");
	writeFileSync(join(root, "harness.json"), "{}");
	const owners = (globalThis as unknown as Record<symbol, { managers: Map<string, AgentManager> }>)[
		Symbol.for("pi.extension.agent.owners")
	];
	t.after(async () => {
		await owners.managers.get(root)?.close();
		owners.managers.delete(root);
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	const createManager = () =>
		new AgentManager({
			root,
			agentDir: root,
			packageDir: root,
			createPrimary: async (options) => ({
				id: options.id,
				socketPath: "unused",
				info: () => ({
					id: options.id,
					cwd: root,
					hostname: "fixture",
					pid: process.pid,
					socketPath: "unused",
					startedAt: new Date().toISOString(),
				}),
				update() {},
				publishIntent() {},
				touch() {},
				setObservedPurpose() {},
				setWorkRefs() {},
				close: async () => {},
			}),
			observe: async () => {
				throw new Error("footer must not observe native storage");
			},
			connect: async () => {
				throw new Error("footer must not connect");
			},
			acquire: async (metadata) =>
				({
					metadata,
					storageId: metadata.storageId,
					closed: false,
					runtimeContract: HOST_CONTRACT,
					request: async (method: string, params: Record<string, unknown>) => {
						assert.equal(method, "task-submit");
						return { submissionId: 1, identity: params.sessionId, requestId: params.requestId };
					},
					onClose: () => () => {},
					subscribeChanges: async () => () => {},
					close: async () => {},
				}) as unknown as HostConnection,
		});
	let manager = createManager();
	owners.managers.set(root, manager);
	let session = SessionManager.create(root, join(root, "sessions"));
	const user = session.appendMessage({ role: "user", content: "Review the patch", timestamp: 1 });
	const target = manager.catalog.create({
		cwd: root,
		agentDir: root,
		packageDir: root,
		ownerId: "other-primary",
		model: { provider: "test", modelId: "model" },
		thinkingLevel: "off",
	}).storageId;
	manager.catalog.updateView(target, {
		updatedAt: new Date().toISOString(),
		coverage: { complete: true, omitted: 0 },
		rows: [target, `${target}:2`, `${target}:3`].map((id) => ({
			id,
			storageId: target,
			cwd: root,
			owner: "unknown",
			state: "idle",
			modifiedAt: 1,
			cost: 100,
			partial: false,
		})),
	});
	session.appendMessage({
		role: "toolResult",
		toolName: "agent_send",
		toolCallId: "prior",
		content: [],
		details: { result: { sessionId: `${target}:2`, submissionId: 9 } },
		isError: false,
		timestamp: 2,
	});
	session.branch(user);
	const start = async () => {
		let reads = 0;
		const getEntries = session.getEntries.bind(session);
		session.getEntries = () => {
			reads++;
			return getEntries();
		};
		const events = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
		const tools = new Map<string, ToolDefinition>();
		const statuses = eventLog<string | undefined>();
		await register({
			events: { emit() {}, on: () => () => {} },
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => {
				events.set(name, handler);
				return () => {};
			},
			registerFlag() {},
			getFlag: () => undefined,
			registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			registerToolRenderer() {},
			getThinkingLevel: () => "off",
			appendEntry: (kind: string, data: unknown) => session.appendCustomEntry(kind, data),
		} as unknown as ExtensionAPI);
		const ctx = {
			cwd: root,
			sessionManager: session,
			ui: { setStatus: (_key: string, value: string | undefined) => statuses.push(value) },
			modelRegistry: { getAll: () => [], find: () => undefined },
		} as unknown as ExtensionContext;
		await events.get("session_start")?.({ reason: "resume" }, ctx);
		assert.equal(reads, 1, "all session entries are scanned once at start");
		await statuses.waitFor((rows) => rows.includes("○ agents: 0/1"));
		assert.equal(statuses.at(-1), "○ agents: 0/1");
		const page = await manager.dashboardPage();
		manager.catalog.page = async () => {
			throw new Error("figures must reuse the supplied page");
		};
		assert.equal(await manager.sessionFigures(session.getSessionId(), page), "agents: 0/1");
		const send = tools.get("agent_send");
		assert.ok(send);
		await send.execute(
			"nested-work",
			{ sessionId: `${target}:3`, message: "Task", replyTo: "another-primary" },
			new AbortController().signal,
			undefined,
			ctx as ExtensionToolContext,
		);
		session.appendMessage({
			role: "toolResult",
			toolName: "codemode",
			toolCallId: "script",
			content: [],
			isError: false,
			timestamp: 3,
			nestedCalls: {
				complete: true,
				calls: [
					{
						id: "nested-work",
						name: "agent_send",
						arguments: { sessionId: `${target}:3`, message: "Task" },
						status: "ok",
					},
				],
			},
		});
		assert.equal(reads, 1, "incremental work does not rescan history");
		assert.equal(
			statuses.at(-1),
			"○ agents: 0/2",
			"admission reuses already observed rows without scanning the catalog",
		);
		assert.equal(await manager.sessionFigures(session.getSessionId(), page), "agents: 0/2");
		assert.ok(getEntries().some((entry) => entry.type === "custom" && entry.customType === SENT_WORK_ENTRY));
	};
	await start();
	const path = session.getSessionFile();
	assert.ok(path);
	await manager.close();
	manager = createManager();
	owners.managers.set(root, manager);
	session = SessionManager.open(path, join(root, "sessions"));
	let startHandler: ((event: unknown, ctx: ExtensionContext) => Promise<void>) | undefined;
	const statuses = eventLog<string | undefined>();
	await register({
		events: { emit() {}, on: () => () => {} },
		on: (name: string, handler: typeof startHandler) => {
			if (name === "session_start") startHandler = handler;
			return () => {};
		},
		registerFlag() {},
		getFlag: () => undefined,
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerToolRenderer() {},
		getThinkingLevel: () => "off",
		appendEntry: (kind: string, data: unknown) => session.appendCustomEntry(kind, data),
	} as unknown as ExtensionAPI);
	await startHandler?.({ reason: "resume" }, {
		cwd: root,
		sessionManager: session,
		ui: { setStatus: (_key: string, value: string | undefined) => statuses.push(value) },
		modelRegistry: { getAll: () => [] },
	} as unknown as ExtensionContext);
	await statuses.waitFor((rows) => rows.includes("○ agents: 0/2"));
	assert.equal(
		statuses.at(-1),
		"○ agents: 0/2",
		"a fresh manager restores historical top-level work and a forward nested send through its marker",
	);
});
