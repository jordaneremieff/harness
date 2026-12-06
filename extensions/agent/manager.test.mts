import { machineConfig } from "./settings-fixture.mts";
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, it } from "node:test";
import { isJsonValue } from "@earendil-works/chord/json";

const preferenceOverride = process.env.PI_HARNESS_FILE;
delete process.env.PI_HARNESS_FILE;
after(() => {
	if (preferenceOverride !== undefined) process.env.PI_HARNESS_FILE = preferenceOverride;
});
import { AgentCatalog, hostMetadata, type CatalogRecord } from "./catalog.ts";
import { CALLER_ANSWER_WAIT_MS, stopColdStorage } from "./cold-stop.ts";
import { recipientHintPath, RecipientHintWriter } from "./recipient-hints.ts";
import { publishCatalogChange, subscribeCatalogChanges } from "./catalog-events.ts";
import { dashboardText } from "./dashboard-roster.ts";
import {
	acquireHost,
	connectHost,
	HostBusyEndpointUnavailableError,
	HostLaunchDemandEnded,
	HostEndpointUnavailableError,
	HostReadinessUnavailableError,
	HostRetiringError,
	type HostConnection,
	type OwnedHostExit,
} from "./host-client.ts";
import { runHost } from "./host-process.ts";
import { HostError, hostPaths, startGatePath, writerLeasePaths, type HostMetadata } from "./host-protocol.ts";
import { tryNativeWriterLease } from "./native-lease.ts";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { HOST_CONTRACT, contractRefusal, type RuntimeContract } from "./version-contract.ts";
import { eventLog, waitForConnectionClose } from "./host-fixture.mts";
import type { ContinuityFact } from "./continuity-facts.ts";
import { AgentManager, type AgentManagerOptions } from "./manager.ts";
import type { PrimaryLocationResolver } from "./effort-location.ts";
import { isThreadStorage, threadStorageId } from "./identity.ts";
import { DURABLE_TARGET_QUESTION } from "./peer-questions.ts";
import { PLACE_FILE_MAX_BYTES } from "./places.ts";
import { dispatchFacts } from "./result-reference.ts";
import type { ExecutionSelection } from "./agent-preferences.ts";
import {
	connectPrimaryChannel,
	type PrimaryChannel,
	type PrimaryChannelOptions,
	type PrimaryInfo,
} from "./primary-channel.ts";
import { primaryRefusalKind, createPrimaryChannel } from "./primary-channel.ts";

const fixtureRoots = new Set<string>();
after(() => {
	for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot(_t: { after(fn: () => void): void }): string {
	const root = mkdtempSync(join(tmpdir(), "agent-manager-"));
	fixtureRoots.add(root);
	mkdirSync(join(root, "agent"));
	writeFileSync(
		join(root, "agent", "harness.json"),
		JSON.stringify(
			machineConfig({ presets: { standard: { model: "acme/model-x" } }, preferences: { defaultPreset: "standard" } }),
		),
	);
	return root;
}

function managerOptions(root: string, overrides: Partial<AgentManagerOptions> = {}): AgentManagerOptions {
	return { root, agentDir: join(root, "agent"), packageDir: join(root, "package"), ...overrides };
}

function createRecord(manager: AgentManager, root: string, ownerId = "owner-1") {
	return manager.catalog.create({
		cwd: root,
		agentDir: join(root, "agent"),
		packageDir: join(root, "package"),
		model: { provider: "acme", modelId: "model-x" },
		thinkingLevel: "off",
		ownerId,
	});
}

function recoveryHint(root: string, source: string, party: string, execution = true): RecipientHintWriter {
	const writer = new RecipientHintWriter(root, source);
	writer.publish(new Map([[party, execution]]));
	return writer;
}

function recoveryNotice(manager: AgentManager, source: string): void {
	(manager as unknown as { catalogChanged(change: string[]): void }).catalogChanged([source]);
}

/** One syntactically valid writer claim owned by `pid` on this host. */
function claimFor(record: CatalogRecord, pid: number): unknown {
	return {
		token: randomUUID(),
		sessionId: record.storageId,
		cwd: resolve(record.cwd),
		host: hostname(),
		pid,
		createdAt: new Date().toISOString(),
	};
}

/** Write a claim file a startup scan would observe as live, dead, or unknown. */
function writeClaim(record: CatalogRecord, value: unknown): void {
	const paths = hostPaths(record);
	mkdirSync(join(paths.directory, ".claims"), { recursive: true, mode: 0o700 });
	writeFileSync(paths.claim, typeof value === "string" ? value : `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

/** A pid whose process has already exited, so a claim on it classifies as dead. */
function deadProcessId(): number {
	const child = spawnSync(process.execPath, ["-e", ""], { stdio: ["ignore", "ignore", "ignore"] });
	if (child.pid === undefined) throw new Error("the probe process did not report a pid");
	return child.pid;
}

interface FakeConnection extends HostConnection {
	/** Run every current change listener, as one native write notification would. */
	change(): void;
	exit(outcome: OwnedHostExit): Promise<void>;
}

function fakeConnection(
	metadata: HostMetadata,
	handler: (method: string, params: unknown) => Promise<unknown>,
	runtimeContract: RuntimeContract = HOST_CONTRACT,
	owned = false,
): FakeConnection {
	let closed = false;
	const listeners = new Set<() => void>();
	const changes = new Set<() => void>();
	let resolveExit: ((outcome: OwnedHostExit) => void) | undefined;
	const ownedExit = owned
		? new Promise<OwnedHostExit>((resolve) => {
				resolveExit = resolve;
			})
		: undefined;
	const close = async () => {
		if (closed) return;
		closed = true;
		for (const listener of [...listeners]) listener();
	};
	return {
		...(ownedExit === undefined ? {} : { ownedExit }),
		pid: 4242,
		socketPath: "/tmp/fake-host.sock",
		storageId: metadata.storageId,
		metadata,
		runtimeContract,
		get closed() {
			return closed;
		},
		async request(method, params) {
			return handler(method, params);
		},
		onClose(callback) {
			if (closed) {
				queueMicrotask(callback);
				return () => {};
			}
			listeners.add(callback);
			return () => {
				listeners.delete(callback);
			};
		},
		async subscribeChanges(listener: (frame: import("./host-changes.ts").HostChanges) => void): Promise<() => void> {
			const notify = () => listener({ revision: 0, writerId: "fixture" });
			changes.add(notify);
			notify();
			return () => {
				changes.delete(notify);
			};
		},
		change() {
			for (const listener of [...changes]) listener();
		},
		async exit(outcome) {
			if (!resolveExit) throw new Error("This fixture has no owned child-exit source");
			resolveExit(outcome);
			await close();
		},
		close,
	} as FakeConnection;
}

async function settleCatalogueRecovery(manager: AgentManager): Promise<void> {
	const state = manager as unknown as { catalogueScan?: Promise<void>; recoveryQueue: Promise<void> };
	await state.catalogueScan;
	await state.recoveryQueue;
}

/** Resolves once the catalog notices of every earlier write were sent, so none reaches a later subscriber. */
async function catalogNoticesSent(manager: AgentManager, root: string): Promise<void> {
	const noticed = eventLog<string>();
	const stop = subscribeCatalogChanges(
		manager.catalog.root,
		(change) => {
			for (const storageId of change ?? ["*"]) noticed.push(storageId);
		},
		() => {},
	);
	try {
		// Publications run in order, so the notice that names a last write follows every earlier one. A notice
		// for the whole catalog names nothing and may predate that write: then one more write decides.
		for (;;) {
			const from = noticed.length;
			const last = createRecord(manager, root, "last-write");
			while (!noticed.slice(from).some((storageId) => storageId === last.storageId || storageId === "*"))
				await noticed.waitForCount(noticed.length + 1);
			if (noticed.slice(from).includes(last.storageId)) return;
		}
	} finally {
		stop();
	}
}

/** A structural stand-in for one registered primary client. */
function fakePrimary(signal: AbortSignal) {
	const sent: Array<{ text: string; details: unknown }> = [];
	const statuses = eventLog<string | undefined>();
	return {
		sent,
		statuses,
		client: {
			send: (text: string, details: unknown) => {
				sent.push({ text, details });
			},
			status: (text?: string) => {
				statuses.push(text);
			},
			signal,
			cwd: process.cwd(),
			name: "primary",
		},
	};
}

function deferred() {
	let resolve: () => void = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** A source-ledger delivery addressed to `owner`, as the delivery watcher sends it. */
function addressedTo(owner: string, sourceId: string, text: string) {
	return { sourceId, text, details: { sourceId, originalOwnerId: owner, deliveryRecipient: owner } };
}

const { "task-submit": _taskSubmit, ...baseOperations } = HOST_CONTRACT.operations;
const BASE_SUBMIT_CONTRACT: RuntimeContract = { ...HOST_CONTRACT, operations: baseOperations };

function nativeAdmission(params: unknown, submissionId = 9): Record<string, unknown> {
	const input = params as Record<string, unknown>;
	const sessionId = String(input.sessionId);
	return {
		submissionId,
		identity: sessionId,
		requestId: input.requestId,
		result: { sessionId, submissionId, requestId: input.requestId },
	};
}

for (const failure of ["persistence", "status", "listener"] as const)
	it(`keeps successful admission and in-memory scope after a sent-work ${failure} callback throws`, async (t) => {
		const root = fixtureRoot(t);
		let failCallbacks = false;
		const scope = new Set<string>();
		const manager = new AgentManager(
			managerOptions(root, {
				createPrimary: primaryFactory().factory,
				acquire: async (metadata) =>
					fakeConnection(metadata, async (method, params) => {
						assert.equal(method, "task-submit");
						failCallbacks = true;
						return nativeAdmission(params);
					}),
			}),
		);
		let unsubscribe = () => {};
		t.after(async () => {
			failCallbacks = false;
			unsubscribe();
			await manager.close();
		});
		const target = createRecord(manager, root, "other-primary").storageId;
		manager.catalog.updateView(target, {
			updatedAt: new Date().toISOString(),
			coverage: { complete: true, omitted: 0 },
			rows: [
				{
					id: `${target}:2`,
					storageId: target,
					cwd: root,
					modifiedAt: 1,
					owner: "unknown",
					state: "idle",
					cost: 50,
					partial: false,
				},
			],
		});
		await manager.registerPrimary("primary", {
			signal: new AbortController().signal,
			send() {},
			sentWork: scope,
			retainSentWork: () => {
				if (failCallbacks && failure === "persistence") throw new Error("marker write failed");
			},
			status: () => {
				if (failCallbacks && failure === "status") throw new Error("status callback failed");
			},
		});
		unsubscribe = manager.subscribeRoster(() => {
			if (failCallbacks && failure === "listener") throw new Error("roster callback failed");
		});
		const outcome = (await manager.control(
			"submit",
			{ sessionId: `${target}:2`, message: "Task", requestId: "admission" },
			{ id: "primary", cwd: root },
		)) as { result: unknown; submissionId: number };
		assert.equal(outcome.submissionId, 9);
		assert.deepEqual(outcome.result, { sessionId: `${target}:2`, submissionId: 9, requestId: "admission" });
		assert.deepEqual([...scope], [`${target}:2`]);
		const page = await manager.dashboardPage();
		assert.equal(
			await manager.sessionFigures("primary", page),
			"agents: 0/1",
			"admitted scope survives callback failure and excludes reused cost",
		);
		const overview = (await manager.status()) as { failures: Array<{ error: string }> };
		assert.ok(
			overview.failures.some(({ error }) =>
				error.includes(
					failure === "persistence"
						? "marker write failed"
						: `${failure === "status" ? "status" : "roster"} callback failed`,
				),
			),
		);
	});

it("a withdrawn command carries its signal to the host connection and settles without the host answer", async (t) => {
	const root = fixtureRoot(t);
	const seen: Array<{ method: string; signal?: AbortSignal }> = [];
	let answers = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) => {
				const connection = fakeConnection(metadata, async () => undefined);
				// The real connection rejects a withdrawn call locally and drops a later answer; unsafe work is never cancelled on the wire.
				connection.request = (method, _params, options) => {
					seen.push({ method, signal: options?.signal });
					return new Promise((_resolve, reject) => {
						options?.signal?.addEventListener(
							"abort",
							() => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
							{ once: true },
						);
						setTimeout(() => {
							answers++;
						}, 50);
					});
				};
				return connection;
			},
		}),
	);
	t.after(() => manager.close());
	const target = createRecord(manager, root, "owner").storageId;
	const withdraw = new AbortController();
	const pending = manager.control(
		"command",
		{ sessionId: target, name: "browse", data: { op: "recent" }, origin: "operator", invocationId: "one" },
		{ id: "terminal", cwd: root },
		{ signal: withdraw.signal },
	);
	for (let step = 0; step < 20 && !seen.some((call) => call.method === "command"); step++)
		await new Promise((resolve) => setImmediate(resolve));
	const command = seen.find((call) => call.method === "command");
	assert.ok(command?.signal, "the manager passes the caller's signal to the host connection request");
	withdraw.abort();
	await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
	assert.equal(answers, 0, "the caller settled before any host answer");
	assert.equal(seen.filter((call) => call.method === "command").length, 1, "the withdrawn command is not resent");
});

it("omits undefined control fields, which the host transport refuses, before the host request", async (t) => {
	const root = fixtureRoot(t);
	const seen: Array<{ method: string; params: unknown }> = [];
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					seen.push({ method, params });
					return {};
				}),
		}),
	);
	t.after(() => manager.close());
	const target = createRecord(manager, root, "owner").storageId;
	await manager.control("compact", { sessionId: target, instructions: undefined }, { id: "terminal", cwd: root });
	const call = seen.find((entry) => entry.method === "compact");
	assert.ok(call);
	assert.equal(isJsonValue(call.params), true);
	assert.equal(Object.hasOwn(call.params as object, "instructions"), false);
});

it("sends a control once more through a fresh host after a retiring host refused it", async (t) => {
	const root = fixtureRoot(t);
	const seen: string[] = [];
	let acquisitions = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) => {
				const generation = ++acquisitions;
				const connection: FakeConnection = fakeConnection(metadata, async (method) => {
					if (method !== "compact") return {};
					seen.push(`host ${generation}`);
					if (generation === 1) {
						setImmediate(() => void connection.close());
						throw new HostRetiringError("The durable host process is shutting down");
					}
					return { compacted: generation };
				});
				return connection;
			},
		}),
	);
	t.after(() => manager.close());
	const target = createRecord(manager, root, "owner").storageId;
	assert.deepEqual(await manager.control("compact", { sessionId: target }, { id: "terminal", cwd: root }), {
		compacted: 2,
	});
	assert.deepEqual(seen, ["host 1", "host 2"]);
	assert.equal(acquisitions, 2);
});

it("sends only the refused step of an attach again after a retiring host refused it", async (t) => {
	const root = fixtureRoot(t);
	const seen: string[] = [];
	let acquisitions = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) => {
				const generation = ++acquisitions;
				const connection: FakeConnection = fakeConnection(metadata, async (method) => {
					seen.push(`${generation}:${method}`);
					if (method === "status" && generation === 1) {
						setImmediate(() => void connection.close());
						throw new HostRetiringError("The durable host process is shutting down");
					}
					return method === "configure" ? { outcome: "applied" } : { state: "idle" };
				});
				return connection;
			},
		}),
	);
	t.after(() => manager.close());
	const target = createRecord(manager, root, "owner").storageId;
	const attached = (await manager.control(
		"attach",
		{ sessionId: target, model: { provider: "acme", modelId: "model-x" } },
		{ id: "terminal", cwd: root },
	)) as { sessionId: string };
	assert.equal(attached.sessionId, target);
	assert.deepEqual(seen, ["1:configure", "1:status", "2:status"], "the applied configuration is not sent again");
});

for (const method of ["abort", "release"] as const)
	it(`selects the ${method} again after the host it found refused as retiring, without starting a host`, async (t) => {
		const root = fixtureRoot(t);
		let connects = 0;
		let launches = 0;
		const stops: string[] = [];
		const manager = new AgentManager(
			managerOptions(root, {
				connect: async (metadata) => {
					connects++;
					if (connects > 1) throw new HostEndpointUnavailableError(metadata.storageId, new Error("closed"));
					const connection: FakeConnection = fakeConnection(metadata, async (requested) => {
						if (requested !== method) return {};
						setImmediate(() => void connection.close());
						throw new HostRetiringError("The durable host process is shutting down");
					});
					return connection;
				},
				acquire: async () => {
					launches++;
					throw new Error("a stop never starts an executing host");
				},
				stopCold: async (_metadata, sessionId) => {
					stops.push(sessionId);
					return { result: { aborted: true, settled: true, pendingTasks: [] } } as never;
				},
			}),
		);
		t.after(() => manager.close());
		const target = createRecord(manager, root, "owner").storageId;
		const outcome = (await manager.control(method, { sessionId: target }, { id: "terminal", cwd: root })) as Record<
			string,
			unknown
		>;
		assert.deepEqual(stops, [target], "the cold stop runs once the retiring host ended");
		assert.equal(launches, 0);
		assert.equal(method === "release" ? (outcome.aborted as { cold?: boolean }).cold : outcome.cold, true);
	});

it("selects a stop again when the competing writer's host ends its retirement during the connection", async (t) => {
	const root = fixtureRoot(t);
	let connects = 0;
	const stops: string[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			connect: async (metadata) => {
				connects++;
				// The first look finds no host; the competing writer's host then retires during its hello.
				throw new HostEndpointUnavailableError(
					metadata.storageId,
					connects === 2 ? new HostRetiringError("The durable host process is shutting down", true) : new Error("none"),
				);
			},
			acquire: async () => {
				throw new Error("a stop never starts an executing host");
			},
			stopCold: async (_metadata, sessionId) => {
				stops.push(sessionId);
				return (
					stops.length === 1 ? { busy: true } : { result: { aborted: true, settled: true, pendingTasks: [] } }
				) as never;
			},
		}),
	);
	t.after(() => manager.close());
	const target = createRecord(manager, root, "owner").storageId;
	const outcome = (await manager.control("abort", { sessionId: target }, { id: "terminal", cwd: root })) as Record<
		string,
		unknown
	>;
	assert.deepEqual(stops, [target, target], "the stop is selected once more, and no more");
	assert.equal(outcome.cold, true);
});

it("starts no host for the status read of an attach that its caller withdrew", async (t) => {
	const root = fixtureRoot(t);
	const controller = new AbortController();
	const calls: string[] = [];
	let acquisitions = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) => {
				const generation = ++acquisitions;
				const connection: FakeConnection = fakeConnection(metadata, async (method) => {
					calls.push(`${generation}:${method}`);
					if (method === "configure") {
						await connection.close();
						controller.abort(new Error("caller withdrew"));
						return { outcome: "applied" };
					}
					return { state: "idle" };
				});
				return connection;
			},
		}),
	);
	t.after(() => manager.close());
	const target = createRecord(manager, root, "owner").storageId;
	await assert.rejects(
		manager.control(
			"attach",
			{ sessionId: target, model: { provider: "acme", modelId: "model-x" } },
			{ id: "terminal", cwd: root },
			{ signal: controller.signal },
		),
		/caller withdrew/u,
	);
	// The withdrawn call settles its remaining steps on the next turns of the event loop.
	for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(calls, ["1:configure"], "the applied configuration stays; no host is acquired for status");
	assert.equal(acquisitions, 1);
});

it("refuses a cold stop whose working directory was removed with the directory, not the executable", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const record = createRecord(manager, root, "owner");
	const metadata = { ...hostMetadata(record), cwd: join(root, "removed-work") };
	await assert.rejects(
		stopColdStorage(metadata, record.storageId, false),
		(error: unknown) =>
			error instanceof Error &&
			error.message.includes(`working directory no longer exists: ${metadata.cwd}`) &&
			!error.message.includes("spawn"),
	);
});

for (const withdrawal of ["gate bound", "caller signal"] as const)
	it(`ends a cold stop that waits on a starting host at its ${withdrawal} without stopping anything`, {
		timeout: 20000,
	}, async (t) => {
		const root = fixtureRoot(t);
		const manager = new AgentManager(managerOptions(root));
		t.after(() => manager.close());
		const record = createRecord(manager, root, "owner");
		const metadata = { ...hostMetadata(record), packageDir: getPackageDir() };
		const gatePath = startGatePath(metadata);
		mkdirSync(dirname(gatePath), { recursive: true, mode: 0o700 });
		const starting = tryNativeWriterLease(gatePath);
		assert.equal(starting.kind, "held");
		t.after(() => {
			if (starting.kind === "held") starting.lease.release();
		});
		const controller = new AbortController();
		const began = Date.now();
		const stopping = stopColdStorage(
			metadata,
			record.storageId,
			false,
			withdrawal === "gate bound" ? { gateWaitMs: 500 } : { signal: controller.signal },
		);
		if (withdrawal === "caller signal") setTimeout(() => controller.abort(new Error("caller withdrew")), 500);
		await assert.rejects(
			stopping,
			withdrawal === "gate bound"
				? /still starting after 1 s; nothing was stopped.*90 s, or within 7 minutes while it waits for a project trust decision/u
				: /caller withdrew/u,
		);
		assert.ok(Date.now() - began < 10000, "the stop ends at its bound, not at the other host's bootstrap deadline");
		for (const path of writerLeasePaths(metadata)) {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			const lease = tryNativeWriterLease(path);
			assert.equal(lease.kind, "held", "the withdrawn stop never took a writer lease");
			if (lease.kind === "held") lease.lease.release();
		}
	});

it("a cold stop writer whose caller does not answer leaves the start gate and stops nothing", {
	timeout: 20000,
}, async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const record = createRecord(manager, root, "owner");
	const metadata = { ...hostMetadata(record), packageDir: getPackageDir() };
	const runner = fileURLToPath(new URL("./durable-runner.ts", import.meta.url));
	const child = fork(runner, [JSON.stringify(metadata), "stop", record.storageId, "false"], {
		cwd: metadata.cwd,
		execArgv: [],
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	const messages: unknown[] = [];
	child.on("message", (message) => messages.push(message));
	t.after(() => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	});
	const began = Date.now();
	const [code] = await once(child, "exit");
	assert.equal(code, 0);
	assert.ok(Date.now() - began < 15000, "the writer leaves at its answer bound");
	assert.deepEqual(messages, [{ phase: "gate-passed" }, { unconfirmed: true }]);
	for (const path of [startGatePath(metadata), ...writerLeasePaths(metadata)]) {
		const lease = tryNativeWriterLease(path);
		assert.equal(lease.kind, "held", "the writer left every lock free");
		if (lease.kind === "held") lease.lease.release();
	}
	assert.equal(existsSync(record.storagePath), false, "the writer never opened the storage");
});

it("a cold stop caller that answers after its writer left gets the writer's no-stop outcome", {
	timeout: 30000,
}, async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const record = createRecord(manager, root, "owner");
	const metadata = { ...hostMetadata(record), packageDir: getPackageDir() };
	const stopping = stopColdStorage(metadata, record.storageId, false);
	// Block this caller's event loop past the writer's answer bound, as a stopped or busy caller does.
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CALLER_ANSWER_WAIT_MS + 3000);
	await assert.rejects(stopping, /did not receive this caller's confirmation in time .*nothing was stopped/u);
	assert.equal(existsSync(record.storagePath), false, "the writer never opened the storage");
});

it("stops a live target once and never acquires a serving host for a cold stop", async (t) => {
	const root = fixtureRoot(t);
	const cold: boolean[] = [];
	const wire: string[] = [];
	let running = true;
	let contender = false;
	const manager = new AgentManager(
		managerOptions(root, {
			connect: async (metadata) => {
				if (!running) throw new HostEndpointUnavailableError(metadata.storageId, new Error("no endpoint"));
				return fakeConnection(metadata, async (method) => {
					wire.push(method);
					return { settled: true };
				});
			},
			acquire: async () => assert.fail("abort must not launch a serving host"),
			stopCold: async (_metadata, identity, background) => {
				if (contender) {
					running = true;
					return { busy: true };
				}
				cold.push(background);
				return { result: { identity, conversationId: 1, background, settled: true } };
			},
		}),
	);
	t.after(() => manager.close());
	const caller = { id: "terminal", cwd: root };
	const live = createRecord(manager, root, "live").storageId;
	await manager.control("abort", { sessionId: live }, caller);
	running = false;
	const sessionId = createRecord(manager, root, "cold").storageId;
	await assert.rejects(
		manager.control("abort", { sessionId }, caller, { launch: false }),
		HostEndpointUnavailableError,
	);
	const release = (await manager.control("release", { sessionId }, caller)) as {
		aborted: { cold: boolean };
		retiring: boolean;
	};
	assert.equal(release.aborted.cold, true);
	assert.equal(release.retiring, true);
	for (const background of [true, false]) {
		const result = (await manager.control("abort", { sessionId, background }, caller)) as {
			cold?: true;
			settled: boolean;
		};
		assert.equal(result.cold, true);
		assert.equal(result.settled, true);
	}
	assert.deepEqual(cold, [false, true, false]);
	assert.deepEqual(wire, ["abort"]);
	contender = true;
	await manager.control("abort", { sessionId }, caller);
	assert.deepEqual(wire, ["abort", "abort"], "the competing owner received one stop and no retirement");
});

it("finishes the cold stop after the caller withdraws its wait", async (t) => {
	const root = fixtureRoot(t);
	const started = deferred(),
		finish = deferred(),
		ended = deferred();
	const manager = new AgentManager(
		managerOptions(root, {
			connect: async (metadata) => {
				throw new HostEndpointUnavailableError(metadata.storageId, new Error("cold"));
			},
			acquire: async () => assert.fail("no serving host"),
			stopCold: async (_metadata, identity, background) => {
				started.resolve();
				await finish.promise;
				ended.resolve();
				return { result: { identity, conversationId: 1, background, settled: true } };
			},
		}),
	);
	t.after(() => manager.close());
	const { storageId } = createRecord(manager, root, "owner");
	const controller = new AbortController();
	const stop = manager.control(
		"abort",
		{ sessionId: storageId },
		{ id: "caller", cwd: root },
		{ signal: controller.signal },
	);
	await started.promise;
	controller.abort();
	try {
		await assert.rejects(stop, { name: "AbortError", message: /can still be running.*Do not repeat/su });
	} finally {
		finish.resolve();
	}
	await ended.promise;
});

for (const [method, wireMethod] of [
	["release", "release"],
	["submit", "task-submit"],
] as const)
	it(`ends the caller's wait for an outstanding ${method === "submit" ? "steer" : "release"} without resending`, async (t) => {
		const root = fixtureRoot(t);
		const sent = deferred();
		const answer = deferred();
		const requests: string[] = [];
		const connect = async (metadata: HostMetadata) =>
			fakeConnection(metadata, async (name, params) => {
				requests.push(name);
				if (name !== wireMethod) return {};
				sent.resolve();
				await answer.promise;
				return method === "release" ? { retiring: true } : nativeAdmission(params);
			});
		const manager = new AgentManager(managerOptions(root, { connect, acquire: connect }));
		t.after(() => {
			answer.resolve();
			manager.close();
		});
		const { storageId } = createRecord(manager, root, "owner");
		const controller = new AbortController();
		const params = method === "release" ? {} : { message: "Change course", whenBusy: "steer", requestId: "steer" };
		const waiting = manager.control(
			method,
			{ sessionId: storageId, ...params },
			{ id: "terminal", cwd: root },
			{ signal: controller.signal },
		);
		await sent.promise;
		controller.abort();
		const winner = await Promise.race([
			waiting.then(
				() => "answered",
				(error: Error) => {
					if (method === "release") assert.match(error.message, /outcome is unconfirmed.*Do not repeat/su);
					return error.name;
				},
			),
			new Promise((resolve) => setImmediate(() => resolve("still waits"))),
		]);
		answer.resolve();
		assert.equal(winner, "AbortError");
		assert.equal(requests.filter((name) => name === wireMethod).length, 1);
	});

it("refuses a full place book before catalogue creation or host launch", async (t) => {
	const root = fixtureRoot(t);
	let launches = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			validateModel: () => {},
			acquire: async () => {
				launches += 1;
				throw new Error("unexpected launch");
			},
		}),
	);
	t.after(() => manager.close());
	mkdirSync(manager.catalog.root, { recursive: true });
	const places = Array.from({ length: 2500 }, (_, index) => ({
		area: `/other/${index}`,
		sessionId: "s".repeat(36),
		topic: "x".repeat(256),
		boundAt: "2026-01-01T00:00:00.000Z",
	}));
	let raw = `${JSON.stringify({ places }, null, 2)}\n`;
	while (Buffer.byteLength(raw) > PLACE_FILE_MAX_BYTES - 128) {
		places.pop();
		raw = `${JSON.stringify({ places }, null, 2)}\n`;
	}
	const remaining = PLACE_FILE_MAX_BYTES - Buffer.byteLength(raw);
	places[0].topic += "x".repeat(remaining);
	writeFileSync(manager.places.file, `${JSON.stringify({ places }, null, 2)}\n`);
	await assert.rejects(manager.place({ area: root, topic: "x".repeat(256) }, { id: "primary", cwd: root }), /exceeds/u);
	assert.equal(launches, 0);
	assert.equal(
		readdirSync(manager.catalog.root).filter((name) => name.endsWith(".json") && name !== "places.json").length,
		0,
	);
	assert.equal(manager.places.readState().kind, "ok");
});

it("saves a handle-less spawn role before prompt admission and preserves it on replay", async (t) => {
	const root = fixtureRoot(t);
	const calls: string[] = [];
	let role = "";
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			validateModel: () => {},
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					calls.push(method);
					if (method === "profile-read") return { role, revision: "a".repeat(64) };
					if (method === "profile-update") {
						role = (params as { role: string }).role;
						return { outcome: "applied" };
					}
					if (method === "task-submit") {
						assert.equal(role, "Review source");
						return nativeAdmission(params);
					}
					return {};
				}),
		}),
	);
	t.after(() => manager.close());
	const input = { role: "Review source", prompt: "Task", requestId: "spawn-role" };
	const caller = { id: "primary", cwd: root };
	const first = (await manager.spawn(input, caller)) as { sessionId: string; selection: ExecutionSelection };
	assert.equal(first.selection.values.role, input.role);
	assert.equal(first.selection.unapplied.includes("role"), false);
	assert.ok(calls.indexOf("profile-update") < calls.indexOf("task-submit"));
	await manager.spawn({ ...input, selection: first.selection }, caller);
	assert.equal(calls.filter((method) => method === "profile-update").length, 1);
});

it("serializes concurrent registrations for the same ordinary primary", async (t) => {
	const root = fixtureRoot(t);
	const owner = randomUUID();
	const entered = deferred();
	const release = deferred();
	const events: string[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: async (options) => {
				const name = options.name ?? "unnamed";
				events.push(`open:${name}`);
				if (name === "first") {
					entered.resolve();
					await release.promise;
				}
				const channel = await createPrimaryChannel(options);
				return {
					...channel,
					close: async () => {
						events.push(`close:${name}`);
						await channel.close();
					},
				};
			},
		}),
	);
	t.after(() => manager.close());
	const first = manager.registerPrimary(owner, {
		name: "first",
		cwd: root,
		signal: new AbortController().signal,
		send() {},
	});
	await Promise.race([first, entered.promise]);
	const second = manager.registerPrimary(owner, {
		name: "second",
		cwd: root,
		signal: new AbortController().signal,
		send() {},
	});
	await new Promise<void>(setImmediate);
	release.resolve();
	const results = await Promise.allSettled([first, second]);
	assert.deepEqual(
		results.map((result) => result.status),
		["fulfilled", "fulfilled"],
	);
	assert.deepEqual(events, ["open:first", "close:first", "open:second"]);
});

it("sends the reasoning level in a thinking-only attach before reading status", async (t) => {
	const root = fixtureRoot(t);
	const calls: Array<[string, unknown]> = [];
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					calls.push([method, params]);
					return {};
				}),
		}),
	);
	t.after(() => manager.close());
	const { storageId: sessionId } = createRecord(manager, root);
	await manager.control("attach", { sessionId, thinkingLevel: "high" }, { id: "primary", cwd: root });
	assert.deepEqual(calls, [
		["configure", { sessionId, thinkingLevel: "high" }],
		["status", { sessionId }],
	]);
});

it("names the peer's older loaded code and replacement steps on strict observation failure", async (t) => {
	const root = fixtureRoot(t);
	const peer = { ...HOST_CONTRACT, upstream: { ...HOST_CONTRACT.upstream, codingAgent: "1.3.0", durable: "1.3.0" } };
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) => fakeConnection(metadata, async () => ({ retiredShape: true }), peer),
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	await manager.control("attach", { sessionId: record.storageId }, { id: "primary", cwd: root });
	await assert.rejects(
		manager.control("inspect", { sessionId: record.storageId, view: "history" }, { id: "primary", cwd: root }),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /peer runs older code/u);
			assert.match(error.message, /Pi 1\.3\.0/u);
			assert.match(error.message, /agent_abort with release: true.*agent_attach/u);
			assert.match(error.message, /Observation output does not match its schema/u);
			return true;
		},
	);
});

it("retains successful work targets across manager submission paths, not reports, attachment, or failed admissions", async (t) => {
	const root = fixtureRoot(t);
	const retained: string[] = [];
	const primary = fakePrimary(new AbortController().signal);
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			validateModel: () => {},
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					const input = params as Record<string, unknown>;
					switch (method) {
						case "task-submit":
							if (input.message === "fail") throw new Error("admission refused");
							return nativeAdmission(params);
						case "profile-read":
							return { handle: "@reviewer", live: true, model: metadata.model, thinkingLevel: "off" };
						case "rewind":
							return { identity: `${metadata.storageId}:5`, submissionId: 10 };
						case "timer-schedule":
							return { identity: `${metadata.storageId}:6`, timerId: 1 };
						default:
							return {};
					}
				}),
		}),
	);
	t.after(() => manager.close());
	await manager.registerPrimary("primary", { ...primary.client, retainSentWork: (id) => retained.push(id) });
	const caller = { id: "primary", cwd: root };
	const target = createRecord(manager, root, "other-primary").storageId;
	for (const [method, suffix, whenBusy] of [
		["submit", 2, "followUp"],
		["submit", 3, "steer"],
		["task-submit", 4, "followUp"],
	] as const) {
		await manager.control(
			method,
			{ sessionId: `${target}:${suffix}`, message: "Task", whenBusy, replyTo: "another-primary" },
			caller,
		);
		assert.ok(retained.includes(`${target}:${suffix}`));
	}
	await manager.control("rewind", { sessionId: target, correction: "Correction", entryId: "1" }, caller);
	await manager.control("timer-schedule", { sessionId: target, message: "Task" }, caller);
	assert.ok(retained.includes(`${target}:5`));
	assert.ok(retained.includes(`${target}:6`));
	const beforeIdle = retained.length;
	await manager.control("submit", { sessionId: `${target}:2`, message: "Again" }, caller);
	await manager.control("report", { sessionId: target, message: "Report" }, caller);
	await manager.control("attach", { sessionId: target }, caller);
	await assert.rejects(manager.control("submit", { sessionId: target, message: "fail" }, caller), /admission refused/u);
	await manager.spawn({}, caller);
	assert.equal(retained.length, beforeIdle, "duplicate targets and non-work controls add no markers");
	const spawned = (await manager.spawn({ prompt: "Task" }, caller)) as { sessionId: string };
	assert.ok(retained.includes(spawned.sessionId));
	const handled = (await manager.spawn({ handle: "reviewer", role: "Review", prompt: "Task" }, caller)) as {
		sessionId: string;
	};
	assert.ok(retained.includes(handled.sessionId));
	const count = retained.length;
	await manager.spawn({ handle: "reviewer", prompt: "Again" }, caller);
	assert.equal(retained.length, count);
	const placed = (await manager.place({ area: root, prompt: "Task" }, caller)) as { sessionId: string };
	assert.ok(retained.includes(placed.sessionId));
	const placeCount = retained.length;
	await manager.place({ area: root, prompt: "Again" }, caller);
	assert.equal(retained.length, placeCount);
	const secondPrimary = fakePrimary(new AbortController().signal);
	const other: string[] = [];
	await manager.registerPrimary("second-primary", { ...secondPrimary.client, retainSentWork: (id) => other.push(id) });
	await manager.control("submit", { sessionId: target, message: "Task" }, { id: "second-primary", cwd: root });
	assert.deepEqual(other, [target]);
	assert.equal(retained.includes(target), false, "one primary never adopts another primary's work");
});

it("guards prompted handle reuse by cwd, including a concurrent winner", async (t) => {
	const root = realpathSync(fixtureRoot(t));
	const creatorCwd = join(root, "creator");
	const callerCwd = join(root, "caller");
	mkdirSync(creatorCwd);
	mkdirSync(callerCwd);
	symlinkSync(creatorCwd, join(callerCwd, "alias"));
	const entered = deferred();
	const release = deferred();
	let first = true;
	const submits: unknown[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: async () => {
				if (first) {
					first = false;
					entered.resolve();
					await release.promise;
				}
			},
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					if (method === "profile-read")
						return { handle: "@reviewer", live: true, model: metadata.model, thinkingLevel: metadata.thinkingLevel };
					if (method === "task-submit") {
						submits.push(params);
						return nativeAdmission(params);
					}
					return {};
				}),
		}),
	);
	t.after(() => manager.close());
	const caller = { id: "caller", cwd: callerCwd };
	const handle = { handle: "reviewer" };
	const mismatch = (error: Error) => {
		assert.match(error.message, /@reviewer is retained in a different cwd/u);
		assert.ok(error.message.includes(creatorCwd));
		assert.match(error.message, /agent_send or agent_brief\(sessionId\)/u);
		return true;
	};
	const loser = assert.rejects(manager.spawn({ ...handle, prompt: "Wrong in race" }, caller), mismatch);
	await entered.promise;
	try {
		await manager.spawn({ ...handle, prompt: "Winner" }, { id: "creator", cwd: creatorCwd });
	} finally {
		release.resolve();
	}
	await loser;
	assert.equal(submits.length, 1);
	await assert.rejects(manager.spawn({ ...handle, prompt: "Wrong after creation" }, caller), mismatch);
	await assert.rejects(manager.spawn({ ...handle, cwd: "." }, caller), mismatch);
	assert.equal(submits.length, 1);
	const retained = (await manager.spawn(handle, caller)) as { created: boolean; cwd: string };
	assert.equal(retained.created, false);
	assert.equal(retained.cwd, creatorCwd);
	await manager.spawn({ ...handle, cwd: "alias", prompt: "Reuse by directory" }, caller);
	await manager.control("submit", { sessionId: "@reviewer", message: "Direct send" }, caller);
	assert.deepEqual(
		submits.map((value) => (value as { message: string }).message),
		["Winner", "Reuse by directory", "Direct send"],
	);
});

for (const operation of ["submit", "task-submit"] as const)
	for (const minutes of [undefined, 0, 2.5])
		it(`preserves the place model interval ${minutes} through ${operation} on create and reuse`, async (t) => {
			const root = fixtureRoot(t);
			const submits: Array<Record<string, unknown>> = [];
			const manager = new AgentManager(
				managerOptions(root, {
					validateModel: () => {},
					acquire: async (metadata) =>
						fakeConnection(
							metadata,
							async (method, params) => {
								if (method === operation) {
									submits.push(params as Record<string, unknown>);
									return nativeAdmission(params, submits.length);
								}
								return { busy: false };
							},
							operation === "submit" ? BASE_SUBMIT_CONTRACT : HOST_CONTRACT,
						),
				}),
			);
			t.after(() => manager.close());
			const prior = process.env.PI_AGENT_CHECK_IN_MINUTES;
			process.env.PI_AGENT_CHECK_IN_MINUTES = "7";
			t.after(() => {
				if (prior === undefined) delete process.env.PI_AGENT_CHECK_IN_MINUTES;
				else process.env.PI_AGENT_CHECK_IN_MINUTES = prior;
			});
			const caller = {
				id: "owner-1",
				cwd: root,
				model: { provider: "acme", modelId: "model-x" },
				thinkingLevel: "off",
			};
			const input = { area: root, prompt: "Task", origin: "model" as const, checkInMinutes: minutes };
			if (operation === "submit") {
				await assert.rejects(manager.place(input, caller), /does not advertise task-submit/u);
				assert.equal(submits.length, 0, "no fallback admission occurs");
				return;
			}
			await manager.place(input, caller);
			await manager.place(input, caller);
			assert.equal(submits.length, 2);
			assert.deepEqual(
				submits.map((params) => params.checkInMinutes),
				[minutes ?? 7, minutes ?? 7],
			);
			assert.deepEqual(
				submits.map((params) => params.origin),
				["model", "model"],
			);
			assert.deepEqual(
				submits.map((params) => params.requester),
				[caller.id, caller.id],
			);
			await manager.place({ area: root, prompt: "Operator task", origin: "operator" }, caller);
			assert.equal(submits[2]?.checkInMinutes, 0);
		});

for (const prompt of [undefined, "", "  keep this prompt  "])
	it(`normalises place prompt ${JSON.stringify(prompt)} identically for creation and reuse`, async (t) => {
		const root = fixtureRoot(t);
		const submits: Record<string, unknown>[] = [];
		const manager = new AgentManager(
			managerOptions(root, {
				validateModel: () => {},
				acquire: async (metadata) =>
					fakeConnection(metadata, async (method, params) => {
						if (method === "task-submit") {
							submits.push(params as Record<string, unknown>);
							return nativeAdmission(params, submits.length);
						}
						return { busy: false };
					}),
			}),
		);
		t.after(() => manager.close());
		const caller = { id: "owner-1", cwd: root, model: { provider: "acme", modelId: "model-x" }, thinkingLevel: "off" };
		for (const requestId of ["place-create", "place-reuse"]) {
			const receipt = (await manager.place(
				{ area: root, prompt, requestId, origin: "model", checkInMinutes: 0 },
				caller,
			)) as { sessionId: string; result?: { sessionId: string; submissionId: number; requestId: string } };
			if (prompt) {
				assert.equal(receipt.result?.sessionId, receipt.sessionId);
				assert.equal(receipt.result?.requestId, requestId);
				assert.equal(dispatchFacts("place", { requestId }, receipt).submissionId, submits.length);
				assert.equal(submits.at(-1)?.message, prompt);
			} else assert.equal(receipt.result, undefined);
		}
		assert.equal(submits.length, prompt ? 2 : 0);
	});

it("preserves the place owner when the first task admission reply is lost", async (t) => {
	const root = realpathSync(fixtureRoot(t));
	const admitted = new Map<string, Record<string, unknown>>();
	const options = managerOptions(root, {
		validateModel: () => {},
		acquire: async (metadata) =>
			fakeConnection(metadata, async (method, params) => {
				if (method !== "task-submit") return { busy: false };
				const receipt = nativeAdmission(params);
				const key = JSON.stringify([receipt.identity, receipt.requestId]);
				if (admitted.has(key)) return admitted.get(key);
				admitted.set(key, receipt);
				throw new Error("admission reply lost");
			}),
	});
	const first = new AgentManager(options);
	const retry = new AgentManager(options);
	t.after(async () => {
		await first.close();
		await retry.close();
	});
	const caller = { id: "owner-1", cwd: root };
	const input = { prompt: "One task", requestId: "place-retry" };
	await assert.rejects(first.place(input, caller), /admission reply lost/u);
	await first.close();
	const binding = retry.places.exact(root);
	assert.equal(binding?.sessionId, admitted.values().next().value?.identity);
	assert.ok(binding);
	const other = (await retry.place({}, { ...caller, id: "other-caller" })) as { sessionId: string };
	assert.equal(other.sessionId, binding.sessionId, "another caller finds the same owner before the retry");
	const receipt = await retry.place(input, caller);
	assert.deepEqual(dispatchFacts("place", input, receipt).result, admitted.values().next().value?.result);
	assert.equal(admitted.size, 1);
});

it("admits no place task if the binding cannot be published", async (t) => {
	const root = realpathSync(fixtureRoot(t));
	const caller = { id: "owner-1", cwd: root };
	let submits = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: () => {},
			acquire: async (metadata) => {
				mkdirSync(join(root, "durable", "places.json"));
				return fakeConnection(metadata, async (method, params) => {
					if (method !== "task-submit") return { busy: false };
					submits += 1;
					return nativeAdmission(params);
				});
			},
		}),
	);
	t.after(() => manager.close());
	await assert.rejects(manager.place({ prompt: "No task", requestId: "place-write-failure" }, caller), {
		code: "EISDIR",
	});
	assert.equal(submits, 0);
});

it("uses the exact bound conversation for place evidence and task dispatch through an area alias", async (t) => {
	const root = realpathSync(fixtureRoot(t));
	const area = join(root, "area");
	mkdirSync(join(area, "nested"), { recursive: true });
	writeFileSync(join(area, "not-a-directory"), "file");
	symlinkSync(area, join(root, "alias"));
	const seen: Array<{ method: string; sessionId: unknown }> = [];
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					seen.push({ method, sessionId: (params as Record<string, unknown>).sessionId });
					return method === "profile-read"
						? { model: { provider: "acme", modelId: "child-model" }, thinkingLevel: "low" }
						: nativeAdmission(params);
				}),
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, area);
	const sessionId = `${record.storageId}:7`;
	manager.places.bind(area, sessionId);
	// Establish a connection so reuse's read-only evidence comes from the host.
	await manager.connectNative(sessionId);
	const caller = { id: "owner-1", cwd: root };
	await assert.rejects(manager.place({ area: "alias/not-a-directory", prompt: "No task" }, caller), /directory/u);
	assert.deepEqual(seen, []);
	const input = { area: "alias/nested", prompt: "Task", requestId: "place-child" };
	const receipt = await manager.place(input, caller);
	assert.equal(dispatchFacts("place", input, receipt).sessionId, sessionId);
	assert.deepEqual(seen, [
		{ method: "profile-read", sessionId },
		{ method: "task-submit", sessionId },
	]);
	assert.equal(manager.places.unbind(join(root, "alias"))?.sessionId, sessionId);
});

it("retains exact prompted handle references across creation and reuse", async (t) => {
	const root = fixtureRoot(t);
	const seen: Record<string, unknown>[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: () => {},
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					if (method === "profile-read")
						return { handle: "@reviewer", live: true, model: metadata.model, thinkingLevel: metadata.thinkingLevel };
					assert.equal(method, "task-submit");
					seen.push(params as Record<string, unknown>);
					return nativeAdmission(params, seen.length);
				}),
		}),
	);
	t.after(() => manager.close());
	const caller = { id: "owner", cwd: root, model: { provider: "acme", modelId: "model-x" } };
	for (const [index, requestId] of ["handle:first", "handle:next"].entries()) {
		const outcome = (await manager.spawn(
			{ handle: "reviewer", role: "Review work", prompt: "Task", requestId },
			caller,
		)) as { sessionId: string; created: boolean; result: unknown };
		assert.equal(outcome.created, index === 0);
		assert.deepEqual(outcome.result, { sessionId: outcome.sessionId, submissionId: index + 1, requestId });
	}
	assert.ok(seen.every((params) => params.whenBusy === "followUp" && params.requester === caller.id));
});

interface CapturedPrimaryChannel {
	readonly closedEvent: Promise<void>;
	readonly options: PrimaryChannelOptions;
	readonly updates: Array<{
		name: string | undefined;
		model: { provider: string; modelId: string } | undefined;
		thinkingLevel: string | undefined;
	}>;
	closed: boolean;
}

/** Fake primary channel server; tests call `options.deliver` as a host connection would. */
function primaryFactory(onClose?: (channel: CapturedPrimaryChannel, invocation: number) => void | Promise<void>) {
	const channels: CapturedPrimaryChannel[] = [];
	let invocations = 0;
	const factory = async (options: PrimaryChannelOptions): Promise<PrimaryChannel> => {
		invocations += 1;
		const invocation = invocations;
		const closedEvent = deferred();
		const captured: CapturedPrimaryChannel = { options, updates: [], closed: false, closedEvent: closedEvent.promise };
		channels.push(captured);
		const info = (): PrimaryInfo => ({
			id: options.id,
			cwd: options.cwd,
			...(options.name === undefined ? {} : { name: options.name }),
			...(options.model === undefined ? {} : { model: options.model }),
			...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
			hostname: "test-host",
			pid: process.pid,
			socketPath: join(options.sessionsRoot, ".primaries", `${options.id}.sock`),
			startedAt: new Date().toISOString(),
		});
		return {
			id: options.id,
			socketPath: join(options.sessionsRoot, ".primaries", `${options.id}.sock`),
			info,
			update: (info) => {
				captured.updates.push(info);
			},
			publishIntent: () => {},
			touch: () => {},
			setObservedPurpose: () => {},
			setWorkRefs: () => {},
			close: async () => {
				captured.closed = true;
				closedEvent.resolve();
				await onClose?.(captured, invocation);
			},
		};
	};
	return {
		channels,
		factory: factory as typeof createPrimaryChannel,
		get invocations() {
			return invocations;
		},
	};
}

const noHost = async () => {
	throw new Error("no live host");
};

for (const writer of ["absent", "dead"] as const)
	it(`releases through a stop writer without host acquisition for ${writer} metadata`, async (t) => {
		const root = fixtureRoot(t);
		let acquisitions = 0;
		const manager = new AgentManager(
			managerOptions(root, {
				acquire: async () => {
					acquisitions++;
					throw new Error("release acquisition is forbidden");
				},
				connect: noHost,
				stopCold: async (_metadata, identity, background) => ({
					result: { identity, conversationId: 1, background, settled: true },
				}),
			}),
		);
		t.after(() => manager.close());
		const record = createRecord(manager, root);
		manager.catalog.markRecoveryDue(record.storageId, true);
		if (writer === "dead") writeClaim(record, claimFor(record, deadProcessId()));
		const release = (await manager.control(
			"release",
			{ sessionId: record.storageId },
			{ id: randomUUID(), cwd: root },
		)) as { aborted: { cold: boolean } };
		assert.equal(release.aborted.cold, true);
		assert.equal(acquisitions, 0);
		assert.equal(
			manager.catalog.read(record.storageId).recoveryDue,
			true,
			"release does not resume or discard retained work",
		);
	});

for (const writer of ["live", "unknown"] as const)
	it(`preserves attachment failure on release when the writer is ${writer}`, async (t) => {
		const root = fixtureRoot(t);
		let acquisitions = 0;
		const manager = new AgentManager(
			managerOptions(root, {
				acquire: async () => {
					acquisitions++;
					throw new Error("release acquisition is forbidden");
				},
				connect: noHost,
				stopCold: async () => ({ busy: true }),
			}),
		);
		t.after(() => manager.close());
		const record = createRecord(manager, root);
		writeClaim(record, writer === "live" ? claimFor(record, process.pid) : "unreadable claim");
		await assert.rejects(
			manager.control("release", { sessionId: record.storageId }, { id: randomUUID(), cwd: root }),
			/no live host/u,
		);
		assert.equal(acquisitions, 0);
	});

it("preserves a successful spawn admission when its status snapshot fails", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: () => {},
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method) => {
					if (method === "status") throw new Error("snapshot unavailable");
					return { submissionId: 9, deduped: false };
				}),
		}),
	);
	try {
		const outcome = (await manager.spawn(
			{ prompt: "work" },
			{ id: "owner", cwd: root, model: { provider: "acme", modelId: "model-x" } },
		)) as { sessionId: string; admission: { submissionId: number }; snapshotError: string };
		assert.equal(outcome.admission.submissionId, 9);
		assert.equal(outcome.snapshotError, "snapshot unavailable");
		assert.equal(manager.catalog.read(outcome.sessionId).storageId, outcome.sessionId);
	} finally {
		await manager.close();
	}
});

for (const placement of ["placed", "unplaced"] as const)
	it(`labels a forwarded report as an event and preserves its ${placement} receipt`, async (t) => {
		const root = fixtureRoot(t);
		const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
		const manager = new AgentManager(
			managerOptions(root, {
				acquire: async (metadata) =>
					fakeConnection(metadata, async (method, params) => {
						seen.push({ method, params: params as Record<string, unknown> });
						return { submissionId: 7, placement };
					}),
			}),
		);
		t.after(() => manager.close());
		const record = createRecord(manager, root);
		const receipt = (await manager.control(
			"report",
			{ sessionId: record.storageId, message: "Progress", requestId: "report-progress" },
			{ id: "caller", cwd: root },
		)) as { submissionId: number; placement: string; boundary: string };
		assert.equal(receipt.submissionId, 7);
		assert.equal(receipt.placement, placement);
		assert.match(
			receipt.boundary,
			/report to a running agent is placed at the recipient's next tool boundary, not at the end of its run/u,
		);
		assert.match(receipt.boundary, /does not interrupt a running tool, and it starts no answer-bearing task/u);
		assert.match(receipt.boundary, /A report is an event for the recipient: it reads the report and continues/u);
		assert.match(receipt.boundary, /Use steer when the recipient must change its current work/u);
		assert.doesNotMatch(receipt.boundary, /agent_await|normally waits for the current run to end/u);
		const admission = seen.find((call) => call.method === "submit");
		assert.deepEqual(admission?.params, {
			sessionId: record.storageId,
			message: "Report from caller:\nProgress",
			requestId: "report-progress",
			whenBusy: "followUp",
			inputClass: "report",
			inputSender: "caller",
		});
	});

for (const operation of ["submit", "task-submit"] as const)
	it(`preserves caller admission keys and creates absent keys through ${operation}`, async (t) => {
		const root = fixtureRoot(t);
		const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
		const manager = new AgentManager(
			managerOptions(root, {
				acquire: async (metadata) =>
					fakeConnection(
						metadata,
						async (method, params) => {
							seen.push({ method, params: params as Record<string, unknown> });
							return method === "task-submit" ? nativeAdmission(params) : {};
						},
						operation === "submit" ? BASE_SUBMIT_CONTRACT : HOST_CONTRACT,
					),
			}),
		);
		const record = createRecord(manager, root);
		try {
			if (operation === "submit") {
				await assert.rejects(
					manager.control(
						"submit",
						{ sessionId: record.storageId, requestId: "stable:submit" },
						{ id: "caller", cwd: root },
					),
					/does not advertise task-submit/u,
				);
				assert.equal(seen.length, 0);
				return;
			}
			for (const method of ["submit", "rewind", "fork"]) {
				await manager.control(
					method,
					{ sessionId: record.storageId, requestId: `stable:${method}`, operationId: `operation:${method}` },
					{ id: "caller", cwd: root },
				);
				await manager.control(method, { sessionId: record.storageId }, { id: "caller", cwd: root });
			}
			const mutations = seen.filter((entry) => entry.method !== "status");
			assert.equal(mutations.length, 6);
			assert.deepEqual(
				mutations.map((entry) => entry.method),
				[operation, operation, "rewind", "rewind", "fork", "fork"],
			);
			const callerMethods = ["submit", "rewind", "fork"];
			for (let index = 0; index < mutations.length; index += 2) {
				assert.equal(mutations[index].params.requestId, `stable:${callerMethods[index / 2]}`);
				assert.equal(mutations[index].params.operationId, `operation:${callerMethods[index / 2]}`);
				assert.equal(typeof mutations[index + 1].params.requestId, "string");
				assert.notEqual(mutations[index + 1].params.requestId, mutations[index].params.requestId);
			}
			assert.ok(
				seen.some((entry) => entry.method === "status"),
				"mutation snapshots add filtered status requests",
			);
		} finally {
			await manager.close();
		}
	});

for (const rich of [false, true])
	it(`preserves an explicit reply recipient or reports the missing rich admission contract (${rich})`, async (t) => {
		const root = fixtureRoot(t);
		const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
		const manager = new AgentManager(
			managerOptions(root, {
				acquire: async (metadata) =>
					fakeConnection(
						metadata,
						async (method, params) => {
							seen.push({ method, params: params as Record<string, unknown> });
							return { submissionId: 9 };
						},
						rich ? HOST_CONTRACT : BASE_SUBMIT_CONTRACT,
					),
			}),
		);
		t.after(() => manager.close());
		const record = createRecord(manager, root);
		const send = manager.control(
			"submit",
			{ sessionId: record.storageId, message: "Task", replyTo: "recipient-c", origin: "model", requestId: "routed" },
			{ id: "requester-b", cwd: root },
		);
		if (!rich) {
			await assert.rejects(send, /task-submit|replyTo|request context|unavailable/iu);
			assert.equal(seen.length, 0, "an unavailable route guarantee admits no base input");
			return;
		}
		await send;
		assert.deepEqual(
			seen.map((entry) => entry.method),
			["task-submit"],
		);
		assert.equal(seen[0].params.requester, "requester-b");
		assert.equal(seen[0].params.replyTo, "recipient-c");
		assert.equal(seen[0].params.requestId, "routed");
		assert.equal(seen[0].params.origin, "model");
	});

it("closes a host opened for a primary that aborts mid-registration", { timeout: 15000 }, async (t) => {
	const root = fixtureRoot(t);
	let release: ((connection: HostConnection) => void) | undefined;
	const openingStarted = deferred();
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: () =>
				new Promise<HostConnection>((resolve) => {
					release = resolve;
					openingStarted.resolve();
				}),
			connect: noHost,
			observe: async () => ({ conversations: [{ busy: true }] }),
			createPrimary: primaryFactory().factory,
		}),
	);
	const record = createRecord(manager, root);
	const owner = randomUUID();
	recoveryHint(root, record.storageId, owner);
	const controller = new AbortController();
	const primary = fakePrimary(controller.signal);
	const registering = manager.registerPrimary(owner, primary.client);
	await openingStarted.promise;
	controller.abort();
	const connection = fakeConnection(hostMetadata(record), async () => ({}));
	release?.(connection);
	await registering;
	await waitForConnectionClose(connection);
	assert.equal(connection.closed, true, "the raced host client is closed");
	assert.deepEqual(manager.connectedStorageIds(), []);
	await manager.close();
});

it("dedups primary channel deliveries by source ID within the bounded memory", async (t) => {
	const root = fixtureRoot(t);
	const factory = primaryFactory();
	const manager = new AgentManager(managerOptions(root, { createPrimary: factory.factory, deliveredLimit: 1 }));
	const primary = fakePrimary(new AbortController().signal);
	try {
		await manager.registerPrimary("owner-1", primary.client);
		const channel = factory.channels[0];
		assert.ok(channel, "registration creates one primary channel");
		await channel.options.deliver(addressedTo("owner-1", "s1", "one"));
		await channel.options.deliver(addressedTo("owner-1", "s1", "one again"));
		assert.deepEqual(
			primary.sent.map((message) => message.text),
			["one"],
		);
		await channel.options.deliver(addressedTo("owner-1", "s2", "two"));
		assert.deepEqual(
			primary.sent.map((message) => message.text),
			["one", "two"],
		);
		await channel.options.deliver(addressedTo("owner-1", "s1", "one after eviction"));
		assert.deepEqual(
			primary.sent.map((message) => message.text),
			["one", "two", "one after eviction"],
			"the bounded memory evicts the oldest source ID",
		);
	} finally {
		await manager.close();
	}
});

it("refuses another owner's delivery and an informational copy before the replay memory", async (t) => {
	const root = fixtureRoot(t);
	const factory = primaryFactory();
	const manager = new AgentManager(managerOptions(root, { createPrimary: factory.factory }));
	const first = fakePrimary(new AbortController().signal);
	const replays: unknown[] = [];
	const second = fakePrimary(new AbortController().signal);
	try {
		await manager.registerPrimary("owner-1", first.client);
		await manager.registerPrimary("owner-2", {
			...second.client,
			receiveRetainedReplay: (details: unknown) => {
				replays.push(details);
			},
		});
		const firstChannel = factory.channels.find((channel) => channel.options.id === "owner-1");
		const secondChannel = factory.channels.find((channel) => channel.options.id === "owner-2");
		assert.ok(firstChannel);
		assert.ok(secondChannel);
		const delivery = addressedTo("owner-1", "report:owned", "owned report");
		await firstChannel.options.deliver(delivery);
		await firstChannel.options.deliver(delivery);
		assert.deepEqual(
			first.sent.map((message) => message.text),
			["owned report"],
			"the owner receives its delivery once",
		);
		const refusal = (kind: string) => (error: unknown) => primaryRefusalKind(error) === kind;
		assert.throws(() => secondChannel.options.deliver(delivery), refusal("misaddressed"));
		assert.throws(
			() => secondChannel.options.deliver(addressedTo("owner-1", "wrong-owner", "wrong owner")),
			refusal("misaddressed"),
		);
		assert.throws(() => secondChannel.options.deliver({ sourceId: "bare", text: "bare" }), refusal("misaddressed"));
		assert.equal(second.sent.length, 0, "no refused delivery reaches the session");
		assert.equal(replays.length, 0, "no refused delivery reaches the replay path");
		await secondChannel.options.deliver(addressedTo("owner-2", "report:owned", "same source for its own owner"));
		// A source ID carries a request ID of any text.
		await secondChannel.options.deliver(addressedTo("owner-2", "report:quarter:informational:totals", "totals"));
		assert.deepEqual(
			second.sent.map((message) => message.text),
			["same source for its own owner", "totals"],
			"each recipient keeps its own replay memory",
		);
	} finally {
		await manager.close();
	}
});

it("clears the footer and closes the primary channel when the primary aborts", { timeout: 15000 }, async (t) => {
	const root = fixtureRoot(t);
	const factory = primaryFactory();
	const manager = new AgentManager(managerOptions(root, { createPrimary: factory.factory }));
	const controller = new AbortController();
	const primary = fakePrimary(controller.signal);
	try {
		await manager.registerPrimary("owner-1", primary.client);
		const channel = factory.channels[0];
		assert.ok(channel);
		await channel.options.deliver(addressedTo("owner-1", "s1", "before"));
		assert.equal(primary.sent.length, 1);
		controller.abort();
		await channel.closedEvent;
		assert.equal(primary.statuses.at(-1), undefined, "abort clears the durable footer");
		assert.throws(() => channel.options.deliver(addressedTo("owner-1", "s2", "after")), /closed/u);
		assert.deepEqual(
			primary.sent.map((message) => message.text),
			["before"],
			"no delivery reaches a released primary",
		);
	} finally {
		await manager.close();
	}
});

it("awaits the previous channel close before re-registering the same primary", async (t) => {
	const root = fixtureRoot(t);
	const closeGate = deferred();
	let closeStarted: () => void = () => {};
	const started = new Promise<void>((resolve) => {
		closeStarted = resolve;
	});
	const factory = primaryFactory(async (_channel, invocation) => {
		if (invocation !== 1) return;
		closeStarted();
		await closeGate.promise;
	});
	const manager = new AgentManager(managerOptions(root, { createPrimary: factory.factory }));
	const controller = new AbortController();
	const first = fakePrimary(controller.signal);
	const second = fakePrimary(new AbortController().signal);
	try {
		await manager.registerPrimary("owner-1", first.client);
		controller.abort();
		await started;
		const reRegistering = manager.registerPrimary("owner-1", second.client);
		let secondDone = false;
		void reRegistering.then(() => {
			secondDone = true;
		});
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(factory.invocations, 1, "the re-registration waits for the previous channel close");
		assert.equal(secondDone, false);
		assert.equal(factory.channels[0]?.closed, true, "the previous channel close started");
		closeGate.resolve();
		await reRegistering;
		assert.equal(factory.invocations, 2, "the re-registration creates a channel after teardown");
		const secondChannel = factory.channels[1];
		assert.ok(secondChannel);
		await secondChannel.options.deliver(addressedTo("owner-1", "s1", "after re-register"));
		assert.deepEqual(
			second.sent.map((message) => message.text),
			["after re-register"],
		);
	} finally {
		closeGate.resolve();
		await manager.close();
	}
});

it("re-registers the same owner with the real primary channel after abort", { timeout: 30000 }, async (t) => {
	const root = fixtureRoot(t);
	const ownerId = randomUUID();
	const manager = new AgentManager(managerOptions(root));
	const controller = new AbortController();
	const first = fakePrimary(controller.signal);
	const second = fakePrimary(new AbortController().signal);
	try {
		await manager.registerPrimary(ownerId, first.client);
		controller.abort();
		await manager.registerPrimary(ownerId, second.client);
		const connection = await connectPrimaryChannel({ id: ownerId, sessionsRoot: root });
		try {
			await connection.deliver(addressedTo(ownerId, "s1", "real channel"));
		} finally {
			await connection.close();
		}
		assert.deepEqual(
			second.sent.map((message) => message.text),
			["real channel"],
		);
	} finally {
		await manager.close();
	}
});

it("refreshes the durable footer from published views at startup and after a host change", {
	timeout: 15000,
}, async (t) => {
	const root = fixtureRoot(t);
	const factory = primaryFactory();
	const methods: string[] = [];
	let connection: FakeConnection | undefined;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: factory.factory,
			acquire: async (metadata) => {
				connection = fakeConnection(metadata, async (method) => {
					methods.push(method);
					if (method === "recovery-state") return { workPending: true, deliveriesPending: true };
					return {};
				});
				return connection;
			},
			observe: async () => {
				throw new Error("the footer must read catalog views, not native state");
			},
		}),
	);
	const owner = randomUUID();
	const record = createRecord(manager, root, owner);
	recoveryHint(root, record.storageId, owner);
	writeClaim(record, claimFor(record, process.pid));
	const publish = (state: string) =>
		manager.catalog.updateView(record.storageId, {
			updatedAt: new Date().toISOString(),
			rows: [
				{
					id: `${record.storageId}:1`,
					storageId: record.storageId,
					cwd: record.cwd,
					modifiedAt: 1,
					owner: "here",
					state,
					cost: 0,
					partial: false,
				},
			],
			coverage: { complete: true, omitted: 0 },
		});
	publish("working");
	const primary = fakePrimary(new AbortController().signal);
	try {
		await manager.registerPrimary(owner, primary.client);
		await primary.statuses.waitFor((items) => items.includes("agents: 0/1+"));
		assert.ok(connection, "a source hint delegates endpoint attachment and lease exclusion to acquisition");
		publish("idle");
		let changes = 0;
		const changed = deferred();
		const unsubscribe = manager.subscribeRoster(() => {
			changes++;
			changed.resolve();
		});
		connection.change();
		await changed.promise;
		assert.ok(changes > 0);
		unsubscribe();
		const afterClose = changes;
		connection.change();
		assert.equal(changes, afterClose);
		await primary.statuses.waitFor((items) => items.includes("agents: 0/1+"));
		assert.equal(methods.includes("dashboard"), false, "the footer never requests native dashboard state");
	} finally {
		await manager.close();
	}
});

for (const scope of ["creation", "sent-work"] as const)
	it(`refreshes ${scope} footer counts from external catalog publications without a dashboard or host connection`, {
		timeout: 15000,
	}, async (t) => {
		const root = fixtureRoot(t);
		const manager = new AgentManager(
			managerOptions(root, {
				createPrimary: primaryFactory().factory,
				acquire: async () => {
					throw new Error("Footer observation must not acquire a host");
				},
				connect: async () => {
					throw new Error("Footer observation must not connect to a host");
				},
				observe: async () => {
					throw new Error("Footer observation must not read native state");
				},
			}),
		);
		t.after(() => manager.close());
		const record = createRecord(manager, root, scope === "creation" ? "primary" : "other-primary");
		writeClaim(record, claimFor(record, process.pid));
		const unrelated = createRecord(manager, root, "unrelated-primary");
		writeClaim(unrelated, claimFor(unrelated, process.pid));
		const writer = new AgentCatalog(root);
		const publish = (state: "idle" | "working") =>
			writer.updateView(record.storageId, {
				updatedAt: new Date().toISOString(),
				coverage: { complete: true, omitted: 0 },
				rows: [
					{
						id: record.storageId,
						storageId: record.storageId,
						cwd: root,
						owner: "here",
						state: "idle",
						modifiedAt: 1,
						cost: 0.25,
						partial: false,
					},
					{
						id: `${record.storageId}:2`,
						storageId: record.storageId,
						cwd: root,
						owner: "here",
						state,
						modifiedAt: 1,
						cost: 0.5,
						partial: false,
					},
				],
			});
		writer.updateView(unrelated.storageId, {
			updatedAt: new Date().toISOString(),
			coverage: { complete: true, omitted: 0 },
			rows: [
				{
					id: unrelated.storageId,
					storageId: unrelated.storageId,
					cwd: root,
					owner: "here",
					state: "working",
					modifiedAt: 1,
					cost: 50,
					partial: false,
				},
			],
		});
		publish("idle");
		const primary = fakePrimary(new AbortController().signal);
		await manager.registerPrimary("primary", {
			...primary.client,
			...(scope === "sent-work" ? { sentWork: new Set([record.storageId]) } : {}),
		});
		const idle = scope === "creation" ? "agents: 0/2+ · ~$0.75" : "agents: 0/1+";
		await primary.statuses.waitFor((items) => items.at(-1) === idle);
		const notices = eventLog<void>();
		const off = manager.subscribeRoster(() => notices.push(undefined));
		t.after(off);
		for (const state of ["working", "idle"] as const) {
			const before = notices.length;
			publish(state);
			await notices.waitForCount(before + 1);
			assert.equal(primary.statuses.at(-1), idle, "metadata does not establish an active native writer");
		}
		assert.deepEqual(manager.connectedStorageIds(), []);
	});

it("shares catalog observation across primary reload, replacement, and roster teardown", {
	timeout: 15000,
}, async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root, { createPrimary: primaryFactory().factory }));
	t.after(() => manager.close());
	const record = createRecord(manager, root, "primary");
	writeClaim(record, claimFor(record, process.pid));
	const writer = new AgentCatalog(root);
	const publish = (state: "idle" | "working") =>
		writer.updateView(record.storageId, {
			updatedAt: new Date().toISOString(),
			coverage: { complete: true, omitted: 0 },
			rows: [
				{
					id: record.storageId,
					storageId: record.storageId,
					cwd: root,
					owner: "here",
					state,
					modifiedAt: 1,
					cost: 0,
					partial: false,
				},
			],
		});
	publish("idle");
	const registrations = () => readdirSync(join(manager.catalog.root, ".observers"));
	const oldAbort = new AbortController();
	const old = fakePrimary(oldAbort.signal);
	await manager.registerPrimary("primary", old.client);
	assert.equal(registrations().length, 1);
	const off = manager.subscribeRoster(() => {});
	off();
	assert.equal(registrations().length, 1, "closing the dashboard keeps primary observation");
	const replacementAbort = new AbortController();
	const replacement = fakePrimary(replacementAbort.signal);
	await manager.registerPrimary("primary", replacement.client);
	const oldCount = old.statuses.length;
	oldAbort.abort();
	assert.equal(registrations().length, 1, "a replaced primary cannot stop its replacement's observer");
	publish("working");
	await replacement.statuses.waitFor((items) => items.at(-1) === "agents: 0/1+");
	assert.equal(old.statuses.length, oldCount, "the replaced callback receives no further status");
	replacementAbort.abort();
	assert.equal(replacement.statuses.at(-1), undefined);
	assert.deepEqual(registrations(), [], "the last primary releases observation without a dashboard");
	const reloadAbort = new AbortController();
	const reload = fakePrimary(reloadAbort.signal);
	await manager.registerPrimary("primary", reload.client);
	await reload.statuses.waitFor((items) => items.at(-1) === "agents: 0/1+");
	assert.equal(registrations().length, 1);
	publish("idle");
	await reload.statuses.waitFor((items) => items.at(-1) === "agents: 0/1+");
	const roster = eventLog<void>();
	const offRoster = manager.subscribeRoster(() => roster.push(undefined));
	reloadAbort.abort();
	assert.equal(registrations().length, 1, "an open dashboard retains observation after the last primary stops");
	const stoppedCount = reload.statuses.length;
	const notices = roster.length;
	publish("working");
	await roster.waitForCount(notices + 1);
	assert.equal(reload.statuses.length, stoppedCount, "an aborted primary receives no late publication");
	offRoster();
	assert.deepEqual(registrations(), []);
	await manager.close();
	offRoster();
	assert.deepEqual(registrations(), [], "repeated teardown leaves no observation registration");
});

it("names the next call when a read or control names an identity that nothing holds", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	mkdirSync(manager.catalog.root, { recursive: true });
	const caller = { id: randomUUID(), cwd: root };
	const ended = randomUUID();
	const remedy = new RegExp(
		`No retained agent and no registered ordinary session has the identity ${ended}\\. A session that ended cannot be read or reached\\. Find current agents with agent_list and live sessions with agent_status\\.`,
		"u",
	);
	await assert.rejects(manager.control("inspect", { sessionId: ended, view: "activity" }, caller), remedy);
	await assert.rejects(manager.status(ended, undefined, caller), remedy);
	await assert.rejects(manager.status(ended, undefined, caller), /No peer was contacted\.$/u);
});

it("records a roster listener that throws on a catalogue notice and keeps the notice path", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	mkdirSync(manager.catalog.root, { recursive: true });
	t.after(
		manager.subscribeRoster(() => {
			throw new Error("roster callback failed");
		}),
	);
	const notice = (manager as unknown as { catalogChanged(change: undefined): void }).catalogChanged.bind(manager);
	assert.doesNotThrow(() => notice(undefined), "a notice comes from a socket handler, which nothing guards");
	const overview = (await manager.status()) as { failures: Array<{ error: string }> };
	assert.ok(overview.failures.some(({ error }) => error.includes("roster callback failed")));
});

it("a roster listener that throws stops neither the listeners after it nor the change that tells them", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root, { createPrimary: primaryFactory().factory }));
	t.after(() => manager.close());
	await manager.registerPrimary("primary", fakePrimary(new AbortController().signal).client);
	let later = 0;
	t.after(
		manager.subscribeRoster(() => {
			throw new Error("roster callback failed");
		}),
	);
	t.after(manager.subscribeRoster(() => void later++));
	assert.doesNotThrow(() => manager.setPrimaryWorkRefs("primary", []), "the change is applied before its listeners");
	assert.equal(later, 1, "the listener after the failed one runs");
	const overview = (await manager.status()) as { failures: Array<{ error: string }> };
	assert.ok(overview.failures.some(({ error }) => error.includes("roster callback failed")));
});

it("opens a roster subscription when catalog observation cannot start and records the failure", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	mkdirSync(manager.catalog.root, { recursive: true });
	const observers = join(manager.catalog.root, ".observers");
	writeFileSync(observers, "blocked");
	const off = manager.subscribeRoster(() => {});
	const failures = async () =>
		((await manager.status()) as { failures: Array<{ storageId: string; error: string }> }).failures;
	assert.ok(
		(await failures()).some(
			(failure) =>
				failure.storageId === "catalog-observation" && failure.error.includes("Catalog updates are unavailable"),
		),
	);
	off();
	rmSync(observers);
	t.after(manager.subscribeRoster(() => {}));
	assert.equal(readdirSync(observers).length, 1, "a later subscription starts the observation");
});

it("clears a catalog observation startup failure after a successful subscription", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root, { createPrimary: primaryFactory().factory }));
	t.after(() => manager.close());
	createRecord(manager, root, "primary");
	const observers = join(manager.catalog.root, ".observers");
	writeFileSync(observers, "blocked");
	await manager.registerPrimary("primary", fakePrimary(new AbortController().signal).client);
	const failures = async () =>
		((await manager.status()) as { failures: Array<{ storageId: string; error: string }> }).failures;
	assert.ok(
		(await failures()).some(
			(failure) =>
				failure.storageId === "catalog-observation" && failure.error.includes("Catalog updates are unavailable"),
		),
	);
	rmSync(observers);
	const off = manager.subscribeRoster(() => {});
	t.after(off);
	assert.equal(readdirSync(observers).length, 1, "a later consumer retries subscription after the blocked path clears");
	assert.equal(
		(await failures()).some((failure) => failure.storageId === "catalog-observation"),
		false,
		"successful observation clears the stale failure without releasing its primary",
	);
});

it("resolves ordinary presets once for creation and preserves replay after file edits", async (t) => {
	const root = fixtureRoot(t);
	const options = managerOptions(root);
	mkdirSync(options.agentDir, { recursive: true });
	const path = join(options.agentDir, "harness.json");
	writeFileSync(
		path,
		JSON.stringify(
			machineConfig({
				presets: { review: { model: "acme/model-x", thinkingLevel: "high", role: "Review", checkInMinutes: 2 } },
			}),
		),
	);
	const admitted: Record<string, unknown>[] = [];
	const manager = new AgentManager({
		...options,
		validateModel: () => "off",
		acquire: async (metadata) =>
			fakeConnection(metadata, async (method, params) => {
				if (method === "task-submit") {
					admitted.push(params as Record<string, unknown>);
					return nativeAdmission(params);
				}
				return {};
			}),
	});
	t.after(() => manager.close());
	const caller = { id: "owner", cwd: root, model: { provider: "acme", modelId: "parent" }, thinkingLevel: "low" };
	const args = { preset: "review", requestId: "preset-create", prompt: "Review", origin: "model" as const };
	const first = (await manager.spawn(args, caller)) as { sessionId: string; selection: ExecutionSelection };
	assert.equal(manager.catalog.read(first.sessionId).model.modelId, "model-x");
	assert.equal(first.selection.origins.model, "preset");
	assert.deepEqual(first.selection.unapplied, ["role"]);
	assert.deepEqual(first.selection.thinking, { requested: "high", effective: "off" });
	assert.equal(admitted[0].checkInMinutes, 2);
	writeFileSync(path, "malformed");
	const replay = (await manager.spawn({ ...args, selection: first.selection }, caller)) as typeof first;
	assert.deepEqual(replay.selection, first.selection);
	assert.equal(replay.sessionId, first.sessionId);
	assert.equal(admitted[1].checkInMinutes, 2);
	await assert.rejects(manager.spawn({ preset: "review" }, caller), /review.*harness.json/u);
	await assert.rejects(
		manager.spawn({ ...args, thinkingLevel: "off", selection: first.selection }, caller),
		/different execution inputs/u,
	);
});

for (const kind of ["handle", "place"] as const)
	it(`awaits ${kind} selection retention before downstream admission`, async (t) => {
		const root = fixtureRoot(t);
		const options = managerOptions(root);
		let admissions = 0;
		const manager = new AgentManager({
			...options,
			validateModel: () => "off",
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					if (method === "task-submit" || method === "submit") {
						admissions++;
						return nativeAdmission(params);
					}
					return method === "profile-read"
						? { handle: "@reviewer", live: true, model: metadata.model, thinkingLevel: metadata.thinkingLevel }
						: {};
				}),
		});
		t.after(() => manager.close());
		const entered = deferred();
		const release = deferred();
		const caller = {
			id: "owner",
			cwd: root,
			model: { provider: "acme", modelId: "model-x" },
			retainExecutionSelection: async () => {
				entered.resolve();
				await release.promise;
			},
		};
		const run = () =>
			kind === "handle"
				? manager.spawn({ handle: "reviewer", prompt: "Work" }, caller)
				: manager.place({ area: root, prompt: "Work" }, caller);
		const pending = run();
		await entered.promise;
		assert.equal(admissions, 0);
		release.resolve();
		await pending;
		assert.equal(admissions, 1);
		caller.retainExecutionSelection = async () => {
			throw new Error("Selection commit failed");
		};
		await assert.rejects(run(), /Selection commit failed/u);
		assert.equal(admissions, 1, "a failed selection commit cannot admit another task");
	});

it("reports preset creation fields as unapplied for reused handles and places", async (t) => {
	const root = fixtureRoot(t);
	const options = managerOptions(root);
	mkdirSync(options.agentDir, { recursive: true });
	writeFileSync(
		join(options.agentDir, "harness.json"),
		JSON.stringify(
			machineConfig({
				presets: { review: { model: "acme/model-x", thinkingLevel: "high", role: "Review", checkInMinutes: 2 } },
			}),
		),
	);
	const manager = new AgentManager({
		...options,
		validateModel: () => "off",
		acquire: async (metadata) =>
			fakeConnection(metadata, async (method, params) =>
				method === "profile-read"
					? { handle: "@reviewer", live: true, model: metadata.model, thinkingLevel: metadata.thinkingLevel }
					: method === "task-submit"
						? nativeAdmission(params)
						: {},
			),
	});
	t.after(() => manager.close());
	const caller = { id: "owner", cwd: root, model: { provider: "acme", modelId: "parent" } };
	const first = (await manager.spawn({ handle: "reviewer", preset: "review", prompt: "Work" }, caller)) as {
		sessionId: string;
		selection: ExecutionSelection;
	};
	assert.equal(manager.catalog.read(first.sessionId).view?.profileSeed?.role, "Review");
	const reused = (await manager.spawn(
		{ handle: "reviewer", preset: "review", model: "acme/override", prompt: "More" },
		caller,
	)) as typeof first;
	assert.deepEqual(reused.selection.unapplied, ["model", "thinkingLevel", "role"]);
	assert.equal(reused.selection.values.model, "acme/model-x");
	const placed = (await manager.place(
		{ area: root, preset: "review", model: "acme/explicit", prompt: "Work" },
		caller,
	)) as typeof first;
	assert.equal(manager.catalog.read(placed.sessionId).model.modelId, "explicit");
	const again = (await manager.place({ area: root, preset: "review", prompt: "More" }, caller)) as typeof first;
	assert.deepEqual(again.selection.unapplied, ["model", "thinkingLevel", "role"]);
	assert.equal(again.selection.values.model, "acme/explicit");
});

it("ordinary spawn and place creation share defaults, errors, override receipts, and opt-in enforcement", async (t) => {
	const root = fixtureRoot(t);
	const options = managerOptions(root);
	const path = join(options.agentDir, "harness.json");
	const validated: Array<{ model: string; level: string }> = [];
	const manager = new AgentManager({
		...options,
		validateModel: (model, level) => {
			validated.push({ model: `${model.provider}/${model.modelId}`, level });
			return level;
		},
		acquire: async (metadata) =>
			fakeConnection(metadata, async (method) =>
				method === "profile-read" ? { model: metadata.model, thinkingLevel: metadata.thinkingLevel } : {},
			),
	});
	t.after(() => manager.close());
	const caller = { id: "owner", cwd: root, model: { provider: "parent", modelId: "model-z" }, thinkingLevel: "max" };
	const document = (enforceRoster = false) => ({
		version: 1,
		presets: { standard: { model: "acme/model-x" } },
		preferences: { defaultPreset: "standard", enforceRoster },
	});
	writeFileSync(path, JSON.stringify(machineConfig(document())));
	for (const method of ["spawn", "place"] as const) {
		const first = (await manager[method]({}, caller)) as { sessionId: string; selection: ExecutionSelection };
		assert.equal(first.selection.origins.model, "defaultPreset");
		assert.deepEqual(first.selection.values, { model: "acme/model-x", thinkingLevel: "off" });
		assert.deepEqual(first.selection.presetNames, ["standard"]);
		assert.match(first.selection.source.digest ?? "", /^[a-f0-9]{64}$/u);
	}
	assert.deepEqual(validated, [
		{ model: "acme/model-x", level: "off" },
		{ model: "acme/model-x", level: "off" },
	]);
	const override = (await manager.spawn({ model: "other/model-y" }, caller)) as { selection: ExecutionSelection };
	assert.equal(override.selection.origins.model, "explicit");
	assert.match(override.selection.diagnostics[0].message, /Explicit model override.*matches no preset/u);
	writeFileSync(path, JSON.stringify(machineConfig(document(true))));
	await assert.rejects(
		manager.spawn({ model: "other/model-y" }, caller),
		/enforceRoster.*Presets: \["standard"\].*digest/u,
	);
	const choice = { model: "other/model-y", rosterOverride: "Use other/model-y for this task." };
	const granted = (await manager.spawn(choice, caller)) as { sessionId: string; selection: ExecutionSelection };
	assert.deepEqual(manager.catalog.read(granted.sessionId).model, { provider: "other", modelId: "model-y" });
	assert.equal(granted.selection.diagnostics[0].field, "selection.rosterOverride");
	const reused = (await manager.place(choice, caller)) as { selection: ExecutionSelection };
	assert.equal(reused.selection.origins.model, "retained");
	assert.ok(reused.selection.unapplied.includes("model"));
	for (const content of [JSON.stringify(machineConfig({ presets: {} })), "malformed"]) {
		writeFileSync(path, content);
		await assert.rejects(manager.spawn({}, caller), /defaultPreset.*harness.json/u);
	}
	rmSync(path);
	await assert.rejects(manager.spawn({}, caller), /defaultPreset.*harness.json/u);
	const explicit = (await manager.spawn({ model: "acme/model-x" }, caller)) as { selection: ExecutionSelection };
	assert.equal(explicit.selection.source.status, "missing");
	assert.deepEqual(explicit.selection.presetNames, []);
});

it("retains ordinary reuse selections before dispatch and reports a raced handle as reused", async (t) => {
	const root = fixtureRoot(t);
	const options = managerOptions(root);
	mkdirSync(options.agentDir, { recursive: true });
	const path = join(options.agentDir, "harness.json");
	writeFileSync(
		path,
		JSON.stringify(
			machineConfig({ presets: { review: { model: "acme/model-x", role: "Review", checkInMinutes: 2 } } }),
		),
	);
	const entered = deferred();
	const release = deferred();
	let validation = 0;
	const selections: ExecutionSelection[] = [];
	const manager = new AgentManager({
		...options,
		validateModel: async () => {
			if (++validation === 1) {
				entered.resolve();
				await release.promise;
			}
			return "off";
		},
		acquire: async (metadata) =>
			fakeConnection(metadata, async (method, params) =>
				method === "profile-read"
					? { handle: "@reviewer", live: true, model: metadata.model, thinkingLevel: metadata.thinkingLevel }
					: method === "task-submit"
						? nativeAdmission(params)
						: {},
			),
	});
	t.after(() => manager.close());
	const caller = {
		id: "owner",
		cwd: root,
		model: { provider: "acme", modelId: "parent" },
		retainExecutionSelection: async (selection: ExecutionSelection) => {
			selections.push(structuredClone(selection));
		},
	};
	const losing = manager.spawn({ handle: "reviewer", preset: "review", prompt: "Task" }, caller) as Promise<{
		selection: ExecutionSelection;
		created: boolean;
	}>;
	await entered.promise;
	await manager.spawn({ handle: "reviewer", model: "acme/winner", prompt: "Winner" }, caller);
	writeFileSync(path, "malformed");
	release.resolve();
	const raced = await losing;
	assert.equal(raced.created, false);
	assert.equal(raced.selection.values.model, "acme/winner");
	assert.equal(raced.selection.values.checkInMinutes, 2);
	assert.deepEqual(raced.selection.unapplied, ["model", "role"]);
	const replay = (await manager.spawn(
		{ handle: "reviewer", preset: "review", prompt: "Task", selection: selections.at(-1) },
		caller,
	)) as typeof raced;
	assert.deepEqual(replay.selection, raced.selection);
	writeFileSync(
		path,
		JSON.stringify(machineConfig({ presets: { review: { model: "acme/model-x", checkInMinutes: 3 } } })),
	);
	await manager.place({ area: root, preset: "review" }, caller);
	const placed = (await manager.place({ area: root, preset: "review", prompt: "Work" }, caller)) as typeof raced;
	writeFileSync(path, "malformed");
	const placedReplay = (await manager.place(
		{ area: root, preset: "review", prompt: "Work", selection: selections.at(-1) },
		caller,
	)) as typeof raced;
	assert.deepEqual(placedReplay.selection, placed.selection);
	assert.equal(placedReplay.selection.values.checkInMinutes, 3);
});

it("a fresh admission selects a replacement provider after a valid preset edit without retuning earlier agents", async (t) => {
	const root = fixtureRoot(t);
	const options = managerOptions(root);
	mkdirSync(options.agentDir, { recursive: true });
	const path = join(options.agentDir, "harness.json");
	const writePreset = (model: string) =>
		writeFileSync(
			path,
			JSON.stringify(
				machineConfig({
					presets: { review: { model }, alternate: { model: "other/model-y" } },
					preferences: { excludedProviders: ["acme"], quotaSubstitutionOrder: ["alternate", "review"] },
				}),
			),
		);
	const validated: string[] = [];
	const manager = new AgentManager({
		...options,
		validateModel: (model) => {
			validated.push(`${model.provider}/${model.modelId}`);
			return "off";
		},
		acquire: async (metadata) => fakeConnection(metadata, async () => ({})),
	});
	t.after(() => manager.close());
	const caller = { id: "owner", cwd: root, model: { provider: "acme", modelId: "parent" } };
	writePreset("acme/model-x");
	const first = (await manager.spawn({ preset: "review", requestId: "first" }, caller)) as {
		sessionId: string;
		selection: ExecutionSelection;
	};
	assert.equal(
		first.selection.values.model,
		"acme/model-x",
		"exclusion and substitution guidance do not replace the selected provider",
	);
	writePreset("other/model-y");
	const second = (await manager.spawn({ preset: "review", requestId: "second" }, caller)) as typeof first;
	assert.equal(second.selection.values.model, "other/model-y");
	assert.notEqual(first.selection.source.digest, second.selection.source.digest);
	assert.notEqual(first.sessionId, second.sessionId);
	assert.deepEqual(manager.catalog.read(first.sessionId).model, { provider: "acme", modelId: "model-x" });
	assert.deepEqual(manager.catalog.read(second.sessionId).model, { provider: "other", modelId: "model-y" });
	const replay = (await manager.spawn(
		{ preset: "review", requestId: "first", selection: first.selection },
		caller,
	)) as typeof first;
	assert.deepEqual(replay.selection, first.selection);
	assert.deepEqual(validated, ["acme/model-x", "other/model-y"]);
});

it("handle and place reuse report current configured evidence rather than immutable creation metadata", async (t) => {
	const root = fixtureRoot(t);
	const options = managerOptions(root);
	mkdirSync(options.agentDir, { recursive: true });
	writeFileSync(
		join(options.agentDir, "harness.json"),
		JSON.stringify(machineConfig({ presets: { review: { model: "acme/model-x", thinkingLevel: "high" } } })),
	);
	const current = new Map<string, { model: { provider: string; modelId: string }; thinkingLevel: string }>();
	let evidenceUnavailable = false;
	const manager = new AgentManager({
		...options,
		validateModel: (_model, level) => level,
		acquire: async (metadata) => {
			const state = { model: metadata.model, thinkingLevel: metadata.thinkingLevel };
			current.set(metadata.storageId, state);
			return fakeConnection(metadata, async (method, params) => {
				if (method === "configure") {
					state.model = { provider: "other", modelId: "model-y" };
					state.thinkingLevel = "low";
					return { outcome: "applied" };
				}
				if (method === "profile-read") {
					if (evidenceUnavailable) throw new Error("profile unavailable");
					return { handle: "@reviewer", live: true, ...state };
				}
				if (method === "task-submit") return nativeAdmission(params);
				return {};
			});
		},
	});
	t.after(() => manager.close());
	const caller = { id: "owner", cwd: root, model: { provider: "acme", modelId: "parent" } };
	const handle = (await manager.spawn({ handle: "reviewer", preset: "review" }, caller)) as { sessionId: string };
	const place = (await manager.place({ area: root, preset: "review" }, caller)) as typeof handle;
	for (const target of [handle, place]) {
		await manager.control(
			"configure",
			{ sessionId: target.sessionId, model: "other/model-y", thinkingLevel: "low" },
			caller,
		);
		assert.deepEqual(manager.catalog.read(target.sessionId).model, { provider: "acme", modelId: "model-x" });
	}
	const reusedHandle = (await manager.spawn({ handle: "reviewer", preset: "review", prompt: "Task" }, caller)) as {
		selection: ExecutionSelection;
	};
	const reusedPlace = (await manager.place({ area: root, preset: "review" }, caller)) as typeof reusedHandle;
	for (const { selection } of [reusedHandle, reusedPlace]) {
		assert.equal(selection.values.model, "other/model-y");
		assert.equal(selection.values.thinkingLevel, "low");
		assert.deepEqual(selection.thinking, { requested: "low", effective: "low" });
		assert.equal(selection.origins.model, "retained");
		assert.equal(selection.origins.thinkingLevel, "retained");
		assert.deepEqual(selection.unapplied, ["model", "thinkingLevel"]);
	}
	for (const state of current.values())
		assert.deepEqual(state, { model: { provider: "other", modelId: "model-y" }, thinkingLevel: "low" });
	evidenceUnavailable = true;
	const unavailable = (await manager.place({ area: root, preset: "review" }, caller)) as typeof reusedHandle;
	assert.equal(unavailable.selection.values.model, undefined);
	assert.equal(unavailable.selection.values.thinkingLevel, undefined);
	assert.ok(
		unavailable.selection.diagnostics.some((fact) => fact.field === "retained" && /unavailable/u.test(fact.message)),
	);
});

it("validates the spawn model before writing a catalog record", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: () => {
				throw new Error("model is not in the configured catalog");
			},
		}),
	);
	try {
		await assert.rejects(manager.spawn({ model: "acme/missing" }, { id: "caller", cwd: root }), /configured catalog/u);
		const page = await manager.catalog.page({});
		assert.equal(page.records.length, 0, "no catalog record is written before validation");
	} finally {
		await manager.close();
	}
});

it("stores and reports the effective thinking level before ordinary dispatch", async (t) => {
	const root = fixtureRoot(t);
	const levels: string[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: (_model, requested) => {
				assert.equal(requested, "max");
				return "off";
			},
			acquire: async (metadata) => {
				levels.push(metadata.thinkingLevel);
				return fakeConnection(metadata, async () => ({}));
			},
		}),
	);
	try {
		const caller = { id: "caller", cwd: root, model: { provider: "acme", modelId: "plain" } };
		const outcome = (await manager.spawn({ thinkingLevel: "max" }, caller)) as { sessionId: string; thinking: unknown };
		assert.deepEqual(outcome.thinking, { requested: "max", effective: "off" });
		assert.deepEqual(levels, ["off"]);
		assert.equal(manager.catalog.read(outcome.sessionId).thinkingLevel, "off");
	} finally {
		await manager.close();
	}
});

it("discards its own catalog record when the first acquire fails", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: () => undefined,
			acquire: async () => {
				throw new Error("host process failed to start");
			},
		}),
	);
	try {
		await assert.rejects(
			manager.spawn({ model: "acme/model-x", prompt: "start" }, { id: "caller", cwd: root }),
			/host process failed to start/u,
		);
		const page = await manager.catalog.page({});
		assert.equal(page.records.length, 0, "the unopened record is discarded");
	} finally {
		await manager.close();
	}
});

it("returns a failed attach configuration instead of a recovery status", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(
		managerOptions(root, {
			connect: noHost,
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method) => {
					if (method === "configure")
						return { sessionId: metadata.storageId, outcome: "failed", error: "model unavailable" };
					if (method === "status") return { conversations: [] };
					return {};
				}),
		}),
	);
	const record = createRecord(manager, root);
	try {
		const outcome = (await manager.control(
			"attach",
			{ sessionId: record.storageId, model: { provider: "acme", modelId: "missing" } },
			{ id: "caller", cwd: root },
		)) as { outcome?: string; recovery?: string };
		assert.equal(outcome.outcome, "failed");
		assert.equal(outcome.recovery, undefined);
	} finally {
		await manager.close();
	}
});

for (const [kind, error] of [
	["busy", new HostBusyEndpointUnavailableError("private-storage", new Error("endpoint unavailable"))],
	["owned", new HostReadinessUnavailableError(new Error("owned launch has no exit"))],
	["protocol", new HostError("Host identity is malformed", "invalid")],
	["abort", Object.assign(new Error("Acquisition aborted"), { name: "AbortError" })],
	["other", new Error("Host launch failed")],
] as const)
	it(`qualifies the initial recovery acquisition outcome: ${kind}`, { timeout: 10000 }, async (t) => {
		const root = fixtureRoot(t);
		let acquisitions = 0;
		const manager = new AgentManager(
			managerOptions(root, {
				createPrimary: primaryFactory().factory,
				acquire: async () => {
					acquisitions++;
					throw error;
				},
			}),
		);
		t.after(() => manager.close());
		const record = createRecord(manager, root);
		const owner = randomUUID();
		recoveryHint(root, record.storageId, owner);
		// A later catalog notice would start a read of its own, and that read tries a failed launch again.
		await catalogNoticesSent(manager, root);
		await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
		await settleCatalogueRecovery(manager);
		const page = await manager.dashboardPage(),
			row = page.rows.find((value) => value.id === record.storageId);
		const status = (await manager.status()) as { failures: Array<{ storageId: string; error: string }> };
		assert.equal(acquisitions, 1, "qualification adds no acquire or retry");
		if (kind === "busy") {
			assert.match(row?.ownerLabel ?? "", /runner reported BUSY.*no native host endpoint was verified/u);
			assert.equal(row?.health?.lastError, undefined);
			assert.deepEqual(status.failures, []);
		} else {
			assert.equal(row?.health?.lastError, error.message);
			assert.deepEqual(status.failures, [{ storageId: record.storageId, error: error.message }]);
		}
	});

it("does not record a recovery failure when launch demand ends during attachment", { timeout: 5000 }, async (t) => {
	const root = fixtureRoot(t);
	let acquisitions = 0;
	const owner = randomUUID();
	let hint: RecipientHintWriter;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata, options) => {
				acquisitions++;
				assert.equal(options?.launchNeeded?.(), true);
				hint.withdraw(owner);
				assert.equal(options?.launchNeeded?.(), false);
				return acquireHost(metadata, { ...options, runner: "--eval", runnerArgs: ["process.exit(42)"] });
			},
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	hint = recoveryHint(root, record.storageId, owner);
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await settleCatalogueRecovery(manager);
	assert.equal(acquisitions, 1);
	assert.deepEqual(((await manager.status()) as { failures: unknown[] }).failures, []);
});

it("a BUSY recovery note preserves an earlier genuine error until successful recovery", {
	timeout: 10000,
}, async (t) => {
	const root = fixtureRoot(t);
	let acquisitions = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata) => {
				acquisitions++;
				if (acquisitions === 1) throw new Error("Owned launch failed");
				if (acquisitions === 2)
					throw new HostBusyEndpointUnavailableError(metadata.storageId, new Error("endpoint unavailable"));
				return fakeConnection(metadata, async () => ({ workPending: true, deliveriesActive: true }));
			},
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const owners = [randomUUID(), randomUUID(), randomUUID()];
	new RecipientHintWriter(root, record.storageId).publish(new Map(owners.map((owner) => [owner, true])));
	await catalogNoticesSent(manager, root);
	for (const owner of owners.slice(0, 2)) {
		await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
		await settleCatalogueRecovery(manager);
	}
	const busy = (await manager.dashboardPage()).rows.find((row) => row.id === record.storageId);
	assert.match(busy?.ownerLabel ?? "", /runner reported BUSY/u);
	assert.equal(busy?.health?.lastError, "Owned launch failed");
	assert.deepEqual(((await manager.status()) as { failures: unknown[] }).failures, [
		{ storageId: record.storageId, error: "Owned launch failed" },
	]);
	await manager.registerPrimary(owners[2], fakePrimary(new AbortController().signal).client);
	await settleCatalogueRecovery(manager);
	const recovered = (await manager.dashboardPage()).rows.find((row) => row.id === record.storageId);
	assert.equal(recovered?.health?.lastError, undefined);
	assert.doesNotMatch(recovered?.ownerLabel ?? "", /reported BUSY/u);
	assert.deepEqual(((await manager.status()) as { failures: unknown[] }).failures, []);
	assert.equal(acquisitions, 3);
});

for (const cached of [false, true])
	it(`keeps a live host's recovery contract difference neutral (${cached ? "cached" : "transient"} link)`, {
		timeout: 15000,
	}, async (t) => {
		const root = fixtureRoot(t);
		let current = false;
		const recoveryReads = eventLog<void>();
		let openings = 0;
		const clients: HostConnection[] = [];
		const open = async (metadata: HostMetadata): Promise<HostConnection> => {
			openings++;
			const client = await connectHost(metadata, { retryAttempts: 0 });
			const subscribeChanges = client.subscribeChanges;
			assert.ok(subscribeChanges);
			const peer = {
				...HOST_CONTRACT,
				operations: {
					...HOST_CONTRACT.operations,
					"recovery-state": { ...HOST_CONTRACT.operations["recovery-state"], response: "recovery-state/1.0.0" },
				},
			};
			// Control the handshake snapshot and its local refusal while preserving the real live transport.
			const connection: HostConnection = current
				? client
				: {
						pid: client.pid,
						socketPath: client.socketPath,
						storageId: client.storageId,
						metadata: client.metadata,
						runtimeContract: peer,
						get closed() {
							return client.closed;
						},
						request: async (method, params, options) => {
							const refusal = contractRefusal(method, peer);
							if (refusal) throw refusal;
							return client.request(method, params, options);
						},
						onClose: (listener) => client.onClose(listener),
						subscribeChanges: (listener, signal) => subscribeChanges.call(client, listener, signal),
						close: () => client.close(),
					};
			clients.push(connection);
			return connection;
		};
		const manager = new AgentManager(
			managerOptions(root, { connect: open, acquire: open, createPrimary: primaryFactory().factory }),
		);
		t.after(() => manager.close());
		t.after(() => Promise.all(clients.map((client) => client.close())).then(() => {}));
		const record = createRecord(manager, root);
		manager.catalog.updateView(record.storageId, {
			updatedAt: new Date().toISOString(),
			rows: [
				{
					id: record.storageId,
					storageId: record.storageId,
					cwd: root,
					modifiedAt: 1,
					owner: "here",
					state: "working",
					cost: 0,
					partial: false,
				},
			],
			coverage: { complete: true, omitted: 0 },
		});
		const runtime = {
			request: async (method: string) => {
				if (method === "recovery-state") {
					recoveryReads.push(undefined);
					return { workPending: !current, deliveriesPending: false, deliveriesActive: false };
				}
				return { busy: !current };
			},
			close: async () => {},
			isIdle: () => false,
		};
		const host = await runHost(() => runtime, { metadata: hostMetadata(record), idleMs: 0, announceReady: () => {} });
		t.after(() => host.close());
		if (cached) await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
		const owner = randomUUID(),
			nextOwner = randomUUID();
		new RecipientHintWriter(root, record.storageId).publish(
			new Map([
				[owner, true],
				[nextOwner, true],
			]),
		);
		await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
		await settleCatalogueRecovery(manager);
		const crashes = (manager as unknown as { crashes: { entries: Iterable<unknown> } }).crashes;
		assert.equal([...crashes.entries].length, 0, "an operation refusal is not a host loss");
		assert.equal(openings, 1);
		assert.equal(recoveryReads.length, 0, "the caller never requests a response shape it cannot read");
		const page = await manager.dashboardPage();
		assert.equal(page.rows[0]?.state, "unavailable");
		assert.equal(page.rows[0]?.health?.lastError, undefined);
		assert.match(page.rows[0]?.ownerLabel ?? "", /recovery-state.*1\.0\.0.*next start/iu);
		const status = (await manager.status()) as { sessions: Array<{ ownerLabel?: string }>; failures: unknown[] };
		assert.deepEqual(status.failures, []);
		assert.match(status.sessions[0]?.ownerLabel ?? "", /next start/u);
		await host.close();
		await Promise.all(clients.map((client) => waitForConnectionClose(client)));
		current = true;
		const updated = await runHost(() => runtime, {
			metadata: hostMetadata(record),
			idleMs: 0,
			announceReady: () => {},
		});
		t.after(() => updated.close());
		await manager.registerPrimary(nextOwner, fakePrimary(new AbortController().signal).client);
		await recoveryReads.waitForCount(1);
		assert.equal([...crashes.entries].length, 0);
		assert.doesNotMatch((await manager.dashboardPage()).rows[0]?.ownerLabel ?? "", /next start/u);
	});

it("stops repeated live host losses in Attention and permits an explicit attach retry", async (t) => {
	const root = fixtureRoot(t);
	const packageDir = join(root, "caller-installation");
	const connections = eventLog<FakeConnection>();
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			packageDir,
			acquire: async (metadata, options) => {
				assert.equal(
					metadata.packageDir,
					packageDir,
					"explicit acquisition and loss recovery use the caller installation",
				);
				assert.equal(options?.retryAttempts, 0);
				const client = fakeConnection(
					metadata,
					async (method) => (method === "recovery-state" ? { workPending: true, deliveriesPending: true } : {}),
					HOST_CONTRACT,
					true,
				);
				connections.push(client);
				return client;
			},
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	manager.catalog.updateView(record.storageId, {
		updatedAt: new Date().toISOString(),
		rows: [
			{
				id: record.storageId,
				storageId: record.storageId,
				cwd: root,
				modifiedAt: 1,
				owner: "unknown",
				state: "idle",
				cost: 0,
				partial: false,
			},
		],
		coverage: { complete: true, omitted: 0 },
	});
	const owner = randomUUID();
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
	recoveryHint(root, record.storageId, owner);
	writeClaim(record, claimFor(record, deadProcessId()));
	for (let index = 0; index < 3; index++) {
		await connections[index]?.exit({ code: null, signal: "SIGKILL", failed: true });
		await connections.waitForCount(index + 2);
	}
	await connections[3]?.exit({ code: null, signal: "SIGKILL", failed: true });
	await settleCatalogueRecovery(manager);
	assert.equal(connections.length, 4, "three replacements exhaust the short-window budget");
	const stopped = await manager.dashboardPage();
	assert.match(stopped.rows[0]?.health?.lastError ?? "", /Automatic recovery stopped/u);
	assert.match(
		stopped.rows[0]?.health?.lastError ?? "",
		/error output is not retained; use agent_attach to retry/u,
		"the notice names only an action that exists",
	);
	assert.match(dashboardText({ observedAt: Date.now(), sessions: stopped.rows }), /1 with errors/u);
	assert.doesNotMatch(
		await manager.sessionFigures("owner-1", stopped),
		/attention/u,
		"the roster names the error, not the footer",
	);
	await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
	assert.equal(connections.length, 5);
	const recovered = await manager.dashboardPage();
	assert.equal(recovered.rows[0]?.health?.lastError, undefined);
	assert.doesNotMatch(await manager.sessionFigures("owner-1", recovered), /attention/u);
});

for (const entry of ["cached", "recovery"] as const)
	for (const loss of ["foreign", "clean", "released"] as const)
		it(`catalogue recovery preserves ${loss} loss refusal for a ${entry} link`, { timeout: 10000 }, async (t) => {
			const root = fixtureRoot(t),
				connections = eventLog<FakeConnection>();
			const manager = new AgentManager(
				managerOptions(root, {
					createPrimary: primaryFactory().factory,
					observe: async () => ({ conversations: [] }),
					connect: noHost,
					acquire: async (metadata) => {
						const client = fakeConnection(
							metadata,
							async (method) =>
								method === "recovery-state"
									? { workPending: true, deliveriesPending: true, deliveriesActive: true }
									: {},
							HOST_CONTRACT,
							loss !== "foreign",
						);
						connections.push(client);
						return client;
					},
				}),
			);
			t.after(() => manager.close());
			const record = createRecord(manager, root),
				unrelated = createRecord(manager, root, "unrelated");
			const owner = randomUUID();
			if (entry === "recovery") recoveryHint(root, record.storageId, owner);
			await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
			if (entry === "cached") {
				await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
				recoveryHint(root, record.storageId, owner);
			}
			await settleCatalogueRecovery(manager);
			assert.equal(connections.length, 1, "initial registration or explicit attachment opens one link");
			const first = connections[0];
			assert.ok(first);
			if (loss === "released") Object.defineProperty(first, "ownerReleased", { value: true });
			if (loss === "foreign") await first.close();
			else await first.exit({ code: loss === "clean" ? 0 : 1, signal: null, failed: loss !== "clean" });
			await settleCatalogueRecovery(manager);
			assert.equal(connections.length, 1, "the close notification does not authorise acquisition");
			if (loss === "foreign")
				assert.match(
					(await manager.dashboardPage()).rows.find((row) => row.id === record.storageId)?.health?.lastError ?? "",
					/without an owned child-exit event/u,
				);
			(manager as unknown as { catalogChanged(change: string[]): void }).catalogChanged([unrelated.storageId]);
			await settleCatalogueRecovery(manager);
			assert.equal(connections.length, 1, "an unrelated catalogue change does not authorise acquisition");
			await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
			assert.equal(connections.length, 2, "explicit agent_attach retains acquisition authority");
		});

it("catalogue recovery waits for the current owned failed-exit source", { timeout: 10000 }, async (t) => {
	const root = fixtureRoot(t),
		connections = eventLog<FakeConnection>();
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			observe: async () => ({ conversations: [] }),
			connect: noHost,
			acquire: async (metadata) => {
				const client = fakeConnection(
					metadata,
					async () => ({ workPending: true, deliveriesPending: true, deliveriesActive: true }),
					HOST_CONTRACT,
					true,
				);
				connections.push(client);
				return client;
			},
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const owner = randomUUID();
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
	recoveryHint(root, record.storageId, owner);
	await settleCatalogueRecovery(manager);
	const first = connections[0];
	assert.ok(first);
	Object.defineProperty(first, "writerId", { value: "writer" });
	writeClaim(record, {
		token: "writer",
		sessionId: record.storageId,
		cwd: record.cwd,
		host: hostname(),
		pid: process.pid,
		createdAt: "2026-01-01T00:00:00.000Z",
		endedAt: "2026-01-01T00:00:01.000Z",
	});
	await first.close();
	recoveryNotice(manager, record.storageId);
	await settleCatalogueRecovery(manager);
	assert.equal(connections.length, 1, "catalogue scans and end metadata do not bypass a pending exit observation");
	await first.exit({ code: 1, signal: null, failed: true });
	await connections.waitForCount(2);
	assert.equal(connections.length, 2, "the exact failed exit admits one replacement");
});

it("an older owned exit cannot release a newer foreign loss hold", { timeout: 10000 }, async (t) => {
	const root = fixtureRoot(t),
		connections = eventLog<FakeConnection>();
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			observe: async () => ({ conversations: [] }),
			connect: noHost,
			acquire: async (metadata) => {
				const client = fakeConnection(
					metadata,
					async () => ({ workPending: true, deliveriesPending: true, deliveriesActive: true }),
					HOST_CONTRACT,
					connections.length === 0,
				);
				connections.push(client);
				return client;
			},
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	await manager.registerPrimary("owner-1", fakePrimary(new AbortController().signal).client);
	await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
	manager.catalog.markRecoveryDue(record.storageId, true);
	await settleCatalogueRecovery(manager);
	const older = connections[0];
	assert.ok(older);
	await older.close();
	await settleCatalogueRecovery(manager);
	await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
	const current = connections[1];
	assert.ok(current);
	assert.equal(current.ownedExit, undefined);
	await current.close();
	await settleCatalogueRecovery(manager);
	await older.exit({ code: 1, signal: null, failed: true });
	(manager as unknown as { catalogChanged(change: string[]): void }).catalogChanged([record.storageId]);
	await settleCatalogueRecovery(manager);
	assert.equal(
		connections.length,
		2,
		"an obsolete child outcome does not authorise replacement of the current foreign link",
	);
});

it("does not relaunch an unmarked host or a host released with the last primary", async (t) => {
	const root = fixtureRoot(t);
	const connections = eventLog<FakeConnection>();
	const controller = new AbortController();
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata) => {
				const client = fakeConnection(metadata, async () => ({}));
				connections.push(client);
				return client;
			},
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	await manager.registerPrimary("owner-1", fakePrimary(controller.signal).client);
	await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
	await connections[0]?.close();
	await manager.registerPrimary("owner-1", fakePrimary(controller.signal).client);
	assert.equal(connections.length, 1, "an unmarked loss admits no recovery");
	await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
	manager.catalog.markRecoveryDue(record.storageId, true);
	controller.abort();
	assert.equal(connections[1]?.closed, true);
	await Promise.resolve();
	assert.equal(connections.length, 2, "intentional primary release admits no recovery");
});

it("keeps hundreds of clean catalog records out of board reads and host launches", { timeout: 60000 }, async (t) => {
	const root = fixtureRoot(t);
	let acquires = 0;
	let observes = 0;
	const factory = primaryFactory();
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: factory.factory,
			acquire: async (metadata) => {
				acquires += 1;
				return fakeConnection(metadata, async () => ({}));
			},
			observe: async () => {
				observes += 1;
				return [];
			},
		}),
	);
	t.after(() => manager.close());
	for (let index = 0; index < 240; index += 1) createRecord(manager, root, `owner-${index}`);
	const primary = fakePrimary(new AbortController().signal);
	await manager.registerPrimary("owner-1", primary.client);
	assert.equal(acquires, 0, "clean records launch no host at startup");
	assert.equal(observes, 0, "startup reads no native host state");
	assert.equal(factory.invocations, 1, "the primary channel is the only startup work");
	const page = (await manager.dashboardPage()) as unknown as {
		rows: Array<{ storageId: string; state: string; owner: string; partial: boolean }>;
	};
	assert.equal(acquires, 0, "clean records launch no host");
	assert.equal(observes, 0, "the board reads no native host state");
	assert.equal(page.rows.length, 240, "every clean record has one explicit metadata row");
	for (const row of page.rows) {
		assert.equal(row.state, "unavailable");
		assert.equal(row.owner, "unknown");
		assert.equal(row.partial, true);
	}
	const again = (await manager.dashboardPage()) as unknown as { rows: Array<{ storageId: string; state: string }> };
	assert.deepEqual(
		again.rows.map((row) => row.storageId).sort(),
		page.rows.map((row) => row.storageId).sort(),
		"the second refresh returns the same records",
	);
	assert.equal(acquires, 0);
	assert.equal(observes, 0);
});

it("keeps unrelated registrations cold and delivers only for the exact primary", async (t) => {
	const root = fixtureRoot(t);
	const attempts: string[] = [];
	const deliveries: Array<[string, readonly string[]]> = [];
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata, options) => {
				attempts.push(metadata.storageId);
				assert.equal(options?.launchNeeded?.(), false);
				throw new HostLaunchDemandEnded();
			},
			deliverCold: async (metadata, recipients) => {
				deliveries.push([metadata.storageId, recipients]);
				return { result: { scheduling: "paused", remaining: [] } };
			},
		}),
	);
	t.after(() => manager.close());
	const owner = randomUUID();
	const source = createRecord(manager, root, owner);
	recoveryHint(root, source.storageId, owner, false);
	await catalogNoticesSent(manager, root);
	const unrelated = randomUUID();
	const control = createRecord(manager, root);
	manager.catalog.markRecoveryDue(control.storageId, true);
	await catalogNoticesSent(manager, root);
	const register = (id: string) => manager.registerPrimary(id, fakePrimary(new AbortController().signal).client);
	await register(unrelated);
	await settleCatalogueRecovery(manager);
	assert.deepEqual(attempts, [], "neither another party's hint nor a marker grants recovery");
	assert.deepEqual(deliveries, []);
	await register(owner);
	await settleCatalogueRecovery(manager);
	assert.deepEqual(deliveries, [[source.storageId, [owner]]]);
	await register(randomUUID());
	await settleCatalogueRecovery(manager);
	assert.deepEqual(attempts, [source.storageId]);
	assert.deepEqual(deliveries, [[source.storageId, [owner]]]);
});

function deliveryOnlyManager(root: string, deliveries: Array<[string, readonly string[]]>): AgentManager {
	return new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (_metadata, options) => {
				assert.equal(options?.launchNeeded?.(), false);
				throw new HostLaunchDemandEnded();
			},
			deliverCold: async (metadata, recipients) => {
				deliveries.push([metadata.storageId, recipients]);
				return { result: { scheduling: "paused", remaining: [...recipients] } };
			},
		}),
	);
}

it("retries delivery for a registered primary when that session first saves its transcript", async (t) => {
	const root = fixtureRoot(t);
	const deliveries: Array<[string, readonly string[]]> = [];
	const manager = deliveryOnlyManager(root, deliveries);
	t.after(() => manager.close());
	const owner = randomUUID();
	const source = createRecord(manager, root, owner);
	recoveryHint(root, source.storageId, owner, false);
	await catalogNoticesSent(manager, root);
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await settleCatalogueRecovery(manager);
	assert.deepEqual(deliveries, [[source.storageId, [owner]]]);
	manager.primaryRetains(randomUUID());
	await settleCatalogueRecovery(manager);
	assert.equal(deliveries.length, 1, "an unregistered session makes no delivery attempt");
	manager.primaryRetains(owner);
	await settleCatalogueRecovery(manager);
	assert.deepEqual(deliveries, [
		[source.storageId, [owner]],
		[source.storageId, [owner]],
	]);
});

it("a native recipient's new catalogue record does not grant recovery without registration", async (t) => {
	const root = fixtureRoot(t);
	const deliveries: Array<[string, readonly string[]]> = [];
	const manager = deliveryOnlyManager(root, deliveries);
	t.after(() => manager.close());
	const source = createRecord(manager, root),
		target = createRecord(manager, root);
	unlinkSync(manager.catalog.path(target.storageId));
	recoveryHint(root, source.storageId, target.storageId, false);
	await manager.registerPrimary(randomUUID(), fakePrimary(new AbortController().signal).client);
	assert.deepEqual(deliveries, []);
	writeFileSync(manager.catalog.path(target.storageId), JSON.stringify(target));
	recoveryNotice(manager, target.storageId);
	await settleCatalogueRecovery(manager);
	assert.deepEqual(deliveries, []);
	manager.registerRecoveryParty(target.storageId, new AbortController().signal);
	await settleCatalogueRecovery(manager);
	assert.deepEqual(deliveries, [[source.storageId, [target.storageId]]]);
});

it("fresh managers each try a registered primary's retained delivery hint once", async (t) => {
	const root = fixtureRoot(t);
	const deliveries: Array<[string, readonly string[]]> = [];
	const first = deliveryOnlyManager(root, deliveries);
	t.after(() => first.close());
	const owner = randomUUID();
	const source = createRecord(first, root, owner);
	recoveryHint(root, source.storageId, owner, false);
	await catalogNoticesSent(first, root);
	const register = (manager: AgentManager) =>
		manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await register(first);
	recoveryNotice(first, source.storageId);
	await settleCatalogueRecovery(first);
	assert.deepEqual(deliveries, [[source.storageId, [owner]]]);
	await first.close();
	const second = deliveryOnlyManager(root, deliveries);
	t.after(() => second.close());
	await register(second);
	recoveryNotice(second, source.storageId);
	await settleCatalogueRecovery(second);
	assert.deepEqual(deliveries, [
		[source.storageId, [owner]],
		[source.storageId, [owner]],
	]);
});

it("delivery-only attempts repeat after a hint or registration change, not an unchanged notice", async (t) => {
	const root = fixtureRoot(t);
	const deliveries: Array<[string, readonly string[]]> = [];
	const manager = deliveryOnlyManager(root, deliveries);
	t.after(() => manager.close());
	const owner = randomUUID();
	const source = createRecord(manager, root, owner);
	recoveryHint(root, source.storageId, owner, false);
	await catalogNoticesSent(manager, root);
	const register = () => manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await register();
	await settleCatalogueRecovery(manager);
	assert.equal(deliveries.length, 1);
	for (let index = 0; index < 2; index++) {
		recoveryNotice(manager, source.storageId);
		await settleCatalogueRecovery(manager);
	}
	assert.equal(deliveries.length, 1);
	const path = recipientHintPath(root, owner, source.storageId);
	utimesSync(path, 1, 1);
	recoveryNotice(manager, source.storageId);
	await settleCatalogueRecovery(manager);
	assert.equal(deliveries.length, 2);
	await register();
	await settleCatalogueRecovery(manager);
	assert.deepEqual(
		deliveries,
		Array.from({ length: 3 }, () => [source.storageId, [owner]]),
	);
});

it("a registered Durable party recovers only its own sources until its signal aborts", async (t) => {
	const root = fixtureRoot(t);
	const acquired: Array<[string, boolean | undefined]> = [];
	const delivered: Array<[string, readonly string[]]> = [];
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata, options) => {
				const launch = options?.launchNeeded?.();
				acquired.push([metadata.storageId, launch]);
				if (!launch) throw new HostLaunchDemandEnded();
				return fakeConnection(metadata, async () => ({ workPending: true }));
			},
			deliverCold: async (metadata, recipients) => {
				delivered.push([metadata.storageId, recipients]);
				return { result: { scheduling: "paused", remaining: [] } };
			},
		}),
	);
	t.after(() => manager.close());
	const party = randomUUID();
	const executing = createRecord(manager, root);
	const delivering = createRecord(manager, root);
	const unrelated = createRecord(manager, root);
	recoveryHint(root, executing.storageId, party);
	recoveryHint(root, delivering.storageId, party, false);
	recoveryHint(root, unrelated.storageId, randomUUID());
	const controller = new AbortController();
	manager.registerRecoveryParty(party, controller.signal);
	await settleCatalogueRecovery(manager);
	assert.deepEqual(
		acquired.slice().sort(),
		[
			[delivering.storageId, false],
			[executing.storageId, true],
		].sort(),
	);
	assert.deepEqual(delivered, [[delivering.storageId, [party]]]);
	controller.abort();
	const next = createRecord(manager, root);
	recoveryHint(root, next.storageId, party);
	utimesSync(recipientHintPath(root, party, delivering.storageId), 1, 1);
	recoveryNotice(manager, next.storageId);
	await settleCatalogueRecovery(manager);
	assert.equal(acquired.length, 2);
	assert.equal(delivered.length, 1);
});

it("returns from a primary registration while the launch for its own execution hint still runs", {
	timeout: 10000,
}, async (t) => {
	const root = fixtureRoot(t);
	let release = (): void => {};
	const opened = new Promise<void>((resolve) => {
		release = resolve;
	});
	const started = eventLog<string>();
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata) => {
				started.push(metadata.storageId);
				await opened;
				return fakeConnection(metadata, async () => ({ workPending: false, deliveriesActive: false }));
			},
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const owner = randomUUID();
	recoveryHint(root, record.storageId, owner);
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await started.waitForCount(1);
	release();
	await settleCatalogueRecovery(manager);
	assert.deepEqual([...started], [record.storageId]);
});

it("refreshes an existing recovery link at another primary registration", { timeout: 15000 }, async (t) => {
	const root = fixtureRoot(t);
	let connection: FakeConnection | undefined;
	let active = true;
	let reads = 0;
	let acquisitions = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata, options) => {
				assert.equal(options?.launchNeeded?.(), false);
				acquisitions++;
				connection = fakeConnection(metadata, async (method) => {
					if (method === "recovery-state") reads++;
					return { workPending: false, deliveriesPending: true, deliveriesActive: active };
				});
				return connection;
			},
			observe: async () => ({ conversations: [] }),
			connect: noHost,
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root, "recovering");
	const owner = randomUUID(),
		other = randomUUID();
	new RecipientHintWriter(root, record.storageId).publish(
		new Map([
			[owner, false],
			[other, false],
		]),
	);
	await catalogNoticesSent(manager, root);
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await settleCatalogueRecovery(manager);
	assert.equal(connection?.closed, false);
	const prior = reads;
	active = false;
	await manager.registerPrimary(other, fakePrimary(new AbortController().signal).client);
	await settleCatalogueRecovery(manager);
	assert.ok(reads > prior, "registration refreshes delivery even without a native commit");
	assert.equal(connection?.closed, true);
	assert.equal(acquisitions, 1, "both registrations use the same link");
});

/** A location resolver that settles without waiting for I/O, so a registration reaches its recovery read at once. */
const immediateLocations: PrimaryLocationResolver = {
	resolve: async (cwd) => ({ cwd, repositoryState: "outside-git" }),
	resolveMany: async (cwds) => ({
		locations: new Map([...cwds].map((cwd) => [cwd, { cwd, repositoryState: "outside-git" as const }])),
		unresolved: 0,
	}),
	invalidate() {},
	clear() {},
};

// With a resolver that never waits, the catalog notices of the fixture's own writes arrive after the manager
// subscribed, so a second read of the catalog follows the registration's read.
for (const [resolver, locations] of [
	["the default location resolver", undefined],
	["a location resolver that never waits", immediateLocations],
] as const)
	it(`launches only sources with execution hints and caps concurrent recovery at two with ${resolver}`, {
		timeout: 60000,
	}, async (t) => {
		const root = fixtureRoot(t);
		const owner = randomUUID();
		const acquired = eventLog<string>();
		const gates = new Map<string, () => void>();
		const activity = { active: 0, peak: 0 };
		let flowing = false;
		const packageDir = join(root, "caller-installation");
		const manager = new AgentManager(
			managerOptions(root, {
				packageDir,
				createPrimary: primaryFactory().factory,
				...(locations === undefined ? {} : { locations }),
				acquire: async (metadata, options) => {
					assert.equal(options?.launchNeeded?.(), true);
					assert.equal(metadata.packageDir, packageDir, "startup recovery uses the caller installation");
					const storageId = metadata.storageId;
					acquired.push(storageId);
					activity.active += 1;
					activity.peak = Math.max(activity.peak, activity.active);
					if (!flowing) {
						await new Promise<void>((release) =>
							gates.set(storageId, () => {
								flowing = true;
								release();
							}),
						);
					}
					activity.active -= 1;
					return fakeConnection(metadata, async (method) => {
						if (method !== "recovery-state") return {};
						new RecipientHintWriter(root, storageId).withdraw(owner);
						return { workPending: false, deliveriesPending: false, deliveriesActive: false };
					});
				},
				observe: async () => ({ conversations: [] }),
				connect: noHost,
			}),
		);
		t.after(() => manager.close());
		const due = Array.from({ length: 5 }, (_, index) => {
			const record = createRecord(manager, root, `due-${index}`);
			recoveryHint(root, record.storageId, owner);
			return record;
		});
		const clean = createRecord(manager, root, "clean");
		manager.catalog.markRecoveryDue(clean.storageId, true);
		recoveryHint(root, clean.storageId, randomUUID());
		const primary = fakePrimary(new AbortController().signal);
		const registering = manager.registerPrimary(owner, primary.client);
		await acquired.waitForCount(2);
		assert.equal(activity.peak, 2, "at most two recoveries run at once");
		assert.equal(acquired.length, 2, "the queue holds the other due records until a slot frees");
		for (const gate of [...gates.values()]) gate();
		await registering;
		await settleCatalogueRecovery(manager);
		assert.deepEqual(
			acquired.slice().sort(),
			due.map((record) => record.storageId).sort(),
			"every source with a hint for this party recovers once",
		);
		assert.equal(acquired.includes(clean.storageId), false);
		assert.deepEqual(manager.connectedStorageIds(), [], "completed recovery leaves no persistent link");
	});

it("recovers an execution hint after the first page of dangling hints", { timeout: 60000 }, async (t) => {
	const root = fixtureRoot(t);
	const owner = randomUUID();
	const acquired: string[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			locations: immediateLocations,
			acquire: async (metadata) => {
				acquired.push(metadata.storageId);
				return fakeConnection(metadata, async (method) => {
					if (method !== "recovery-state") return {};
					new RecipientHintWriter(root, metadata.storageId).withdraw(owner);
					return { workPending: false, deliveriesPending: false, deliveriesActive: false };
				});
			},
			observe: async () => ({ conversations: [] }),
			connect: noHost,
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	for (let index = 0; index < 399; index++) {
		const missing = `00000000-0000-0000-0000-${index.toString(16).padStart(12, "0")}`;
		assert.ok(missing < record.storageId);
		recoveryHint(root, missing, owner);
	}
	await catalogNoticesSent(manager, root);
	recoveryHint(root, record.storageId, owner);
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await settleCatalogueRecovery(manager);
	assert.deepEqual(acquired, [record.storageId], "the valid hint follows more than one page of dangling hints");
});

it("tries a failing launch once for two reads that overlap, and again for a later read", {
	timeout: 60000,
}, async (t) => {
	const root = fixtureRoot(t);
	const owner = randomUUID();
	const acquired = eventLog<string>();
	const gates: Array<() => void> = [];
	let held = true;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			locations: immediateLocations,
			acquire: async (metadata) => {
				acquired.push(metadata.storageId);
				if (held) await new Promise<void>((release) => gates.push(release));
				// No host starts, so the source keeps its execution hint.
				throw new Error("launch failed");
			},
			observe: async () => ({ conversations: [] }),
			connect: noHost,
		}),
	);
	t.after(() => manager.close());
	const due = [0, 1]
		.map((index) => {
			const record = createRecord(manager, root, `due-${index}`);
			recoveryHint(root, record.storageId, owner);
			return record.storageId;
		})
		.sort();
	await catalogNoticesSent(manager, root);
	const notice = () =>
		(manager as unknown as { catalogChanged(change: string[]): void }).catalogChanged([due[0] as string]);
	const registering = manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await acquired.waitForCount(2);
	// A catalog notice starts a second read of the same hinted sources while the first read's launches are open.
	notice();
	held = false;
	for (const release of gates.splice(0)) release();
	await registering;
	await settleCatalogueRecovery(manager);
	assert.deepEqual(acquired.slice().sort(), due, "the second read began before the launches failed");
	// A read that begins after the failure finds the records still hinted and tries again.
	notice();
	await settleCatalogueRecovery(manager);
	assert.deepEqual(acquired.slice().sort(), [...due, ...due].sort());
});

it("leaves a storage to a later batch when the launch of an earlier batch was no longer needed", {
	timeout: 60000,
}, async (t) => {
	const root = fixtureRoot(t);
	const owner = randomUUID();
	let hint: RecipientHintWriter;
	const acquired = eventLog<string>();
	let release = () => {};
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			locations: immediateLocations,
			acquire: async (metadata, options) => {
				assert.equal(options?.launchNeeded?.(), true);
				acquired.push(metadata.storageId);
				if (acquired.length === 1) {
					// The first read's demand ends while its acquisition is open, so no host is launched for it.
					await new Promise<void>((done) => {
						release = done;
					});
					hint.withdraw(owner);
					assert.equal(options?.launchNeeded?.(), false);
					hint.publish(new Map([[owner, true]]));
					throw new HostLaunchDemandEnded();
				}
				return fakeConnection(metadata, async (method) => {
					if (method !== "recovery-state") return {};
					hint.withdraw(owner);
					return { workPending: false, deliveriesPending: false, deliveriesActive: false };
				});
			},
			observe: async () => ({ conversations: [] }),
			connect: noHost,
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	hint = recoveryHint(root, record.storageId, owner);
	await catalogNoticesSent(manager, root);
	const registering = manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await acquired.waitForCount(1);
	// A second read lists the same record while the first acquisition is open; its own demand still holds.
	(manager as unknown as { catalogChanged(change: string[]): void }).catalogChanged([record.storageId]);
	release();
	await registering;
	await settleCatalogueRecovery(manager);
	assert.deepEqual(acquired.slice(), [record.storageId, record.storageId], "the second read acquires the storage");
	assert.equal(existsSync(recipientHintPath(root, owner, record.storageId)), false);
});

it("launches a host that never starts at most three times a minute under a burst of catalog notices", {
	timeout: 60000,
}, async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const root = fixtureRoot(t);
	let launches = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			locations: immediateLocations,
			acquire: async () => {
				launches++;
				throw new Error("Host launch failed");
			},
			observe: async () => ({ conversations: [] }),
			connect: noHost,
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const owner = randomUUID(),
		other = randomUUID();
	new RecipientHintWriter(root, record.storageId).publish(
		new Map([
			[owner, true],
			[other, true],
		]),
	);
	await catalogNoticesSent(manager, root);
	const burst = async (notices: number) => {
		for (let index = 0; index < notices; index++) {
			(manager as unknown as { catalogChanged(change: string[]): void }).catalogChanged([record.storageId]);
			await settleCatalogueRecovery(manager);
		}
	};
	const failure = async () =>
		((await manager.status()) as { failures: Array<{ storageId: string; error: string }> }).failures;
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	assert.equal(launches, 1, "the registration launches once");
	assert.deepEqual(await failure(), [{ storageId: record.storageId, error: "Host launch failed" }]);
	await burst(200);
	assert.equal(launches, 3, "two automatic retries follow, and 198 notices launch nothing");
	const waiting =
		"Recovery waits after 3 failed launches in 60 seconds; agent_attach or a primary registration tries at once. Last error: Host launch failed";
	assert.deepEqual(await failure(), [{ storageId: record.storageId, error: waiting }]);

	// A registration is an explicit act: it launches at once and leaves the automatic launches waiting.
	await manager.registerPrimary(other, fakePrimary(new AbortController().signal).client);
	assert.equal(launches, 4);
	await burst(20);
	assert.equal(launches, 4);

	// The window passes: the automatic launches of the next window run, and no more.
	t.mock.timers.tick(60_000);
	await burst(200);
	assert.equal(launches, 7);

	// An explicit attachment launches at once and ends the wait.
	await assert.rejects(manager.control("attach", { sessionId: record.storageId }, { id: "caller", cwd: root }));
	assert.equal(launches, 8);
	await burst(200);
	assert.equal(launches, 11, "the attachment cleared the window, so three automatic launches follow");
});

it("reads the hints again when a storage's launch wait ends, without a catalog notice", {
	timeout: 60000,
}, async (t) => {
	const root = fixtureRoot(t);
	let launches = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			locations: immediateLocations,
			acquire: async () => {
				launches++;
				throw new Error("Host launch failed");
			},
			observe: async () => ({ conversations: [] }),
			connect: noHost,
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const owner = randomUUID();
	recoveryHint(root, record.storageId, owner);
	await catalogNoticesSent(manager, root);
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const notice = async () => {
		(manager as unknown as { catalogChanged(change: string[]): void }).catalogChanged([record.storageId]);
		await settleCatalogueRecovery(manager);
	};
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	for (let index = 0; index < 200; index++) await notice();
	assert.equal(launches, 3, "the storage waits after its third failed launch");
	// A failed launch writes nothing to the catalog, so no notice follows on a quiet machine.
	t.mock.timers.tick(59_999);
	await settleCatalogueRecovery(manager);
	assert.equal(launches, 3);
	t.mock.timers.tick(1);
	await settleCatalogueRecovery(manager);
	assert.equal(launches, 4, "the first failure left the window, and the skipped read ran again once");
});

it("reads a delivery-only hint after the source's launch wait ends", {
	timeout: 60000,
}, async (t) => {
	const root = fixtureRoot(t);
	let launches = 0;
	let connections = 0;
	const deliveries: Array<[string, readonly string[]]> = [];
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			locations: immediateLocations,
			acquire: async (_metadata, options) => {
				if (!options?.launchNeeded?.()) {
					connections++;
					throw new HostLaunchDemandEnded();
				}
				launches++;
				throw new Error("Host launch failed");
			},
			deliverCold: async (metadata, recipients) => {
				deliveries.push([metadata.storageId, recipients]);
				return { result: { scheduling: "paused", remaining: [] } };
			},
			observe: async () => ({ conversations: [] }),
			connect: noHost,
		}),
	);
	t.after(() => manager.close());
	const source = createRecord(manager, root);
	const owner = randomUUID();
	const hint = recoveryHint(root, source.storageId, owner);
	await catalogNoticesSent(manager, root);
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const notice = async () => {
		recoveryNotice(manager, source.storageId);
		await settleCatalogueRecovery(manager);
	};
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await notice();
	await notice();
	assert.equal(launches, 3, "the source waits after three failed launches");
	hint.publish(new Map([[owner, false]]));
	await notice();
	assert.equal(connections, 0, "the wait defers the new delivery-only demand");
	assert.deepEqual(deliveries, []);
	t.mock.timers.tick(60_000);
	await settleCatalogueRecovery(manager);
	assert.equal(launches, 3, "replay must not launch a serving host");
	assert.equal(connections, 1);
	assert.deepEqual(deliveries, [[source.storageId, [owner]]]);
});

it("serializes simultaneous primary registrations without duplicate recovery", { timeout: 60000 }, async (t) => {
	const root = fixtureRoot(t);
	const owner = randomUUID(),
		other = randomUUID();
	const launched = eventLog<string>();
	const gates = new Map<string, () => void>();
	const activity = { active: 0, peak: 0 };
	let flowing = false;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata) => {
				const storageId = metadata.storageId;
				launched.push(storageId);
				activity.active += 1;
				activity.peak = Math.max(activity.peak, activity.active);
				if (!flowing) {
					await new Promise<void>((release) =>
						gates.set(`${storageId}:${launched.length}`, () => {
							flowing = true;
							release();
						}),
					);
				}
				activity.active -= 1;
				return fakeConnection(metadata, async (method) =>
					method === "recovery-state" ? { workPending: true, deliveriesPending: true, deliveriesActive: true } : {},
				);
			},
			observe: async () => ({ conversations: [] }),
			connect: noHost,
		}),
	);
	t.after(() => manager.close());
	const due = Array.from({ length: 5 }, (_, index) => {
		const record = createRecord(manager, root, `due-${index}`);
		new RecipientHintWriter(root, record.storageId).publish(
			new Map([
				[owner, true],
				[other, true],
			]),
		);
		return record;
	});
	const clean = createRecord(manager, root, "clean");
	const first = fakePrimary(new AbortController().signal);
	const second = fakePrimary(new AbortController().signal);
	const registering = Promise.all([
		manager.registerPrimary(owner, first.client),
		manager.registerPrimary(other, second.client),
	]);
	await launched.waitForCount(2);
	assert.equal(activity.peak, 2, "the global recovery queue runs at most two launches");
	assert.equal(launched.length, 2, "the queue holds the remaining due records until a slot frees");
	for (const gate of [...gates.values()]) gate();
	await registering;
	await settleCatalogueRecovery(manager);
	assert.deepEqual(
		launched.slice().sort(),
		due.map((record) => record.storageId).sort(),
		"each due record launches exactly once across both registrations",
	);
	assert.equal(new Set(launched).size, launched.length, "no duplicate launch");
	assert.equal(launched.includes(clean.storageId), false, "the clean control record never launches");
});

it("delegates execution-hint recovery to acquisition without diagnostic ownership assumptions", {
	timeout: 30000,
}, async (t) => {
	const root = fixtureRoot(t);
	const owner = randomUUID();
	const acquired = eventLog<string>();
	const connected: string[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata) => {
				acquired.push(metadata.storageId);
				return fakeConnection(metadata, async (method) => {
					if (method !== "recovery-state") return {};
					new RecipientHintWriter(root, metadata.storageId).withdraw(owner);
					return { workPending: false, deliveriesPending: false, deliveriesActive: false };
				});
			},
			connect: async (metadata) => {
				connected.push(metadata.storageId);
				return fakeConnection(metadata, async (method) =>
					method === "recovery-state" ? { workPending: false, deliveriesPending: false, deliveriesActive: false } : {},
				);
			},
			observe: async () => ({ conversations: [] }),
		}),
	);
	t.after(() => manager.close());
	const absent = createRecord(manager, root, "absent");
	recoveryHint(root, absent.storageId, owner);
	const dead = createRecord(manager, root, "dead");
	recoveryHint(root, dead.storageId, owner);
	writeClaim(dead, claimFor(dead, deadProcessId()));
	const unknown = createRecord(manager, root, "unknown");
	recoveryHint(root, unknown.storageId, owner);
	writeClaim(unknown, "{ not json");
	const live = createRecord(manager, root, "live");
	recoveryHint(root, live.storageId, owner);
	writeClaim(live, claimFor(live, process.pid));
	const primary = fakePrimary(new AbortController().signal);
	await manager.registerPrimary(owner, primary.client);
	await settleCatalogueRecovery(manager);
	assert.deepEqual(
		acquired.slice().sort(),
		[absent.storageId, dead.storageId, unknown.storageId, live.storageId].sort(),
	);
	assert.deepEqual(connected, [], "the acquiring boundary owns attach-first and kernel exclusion");
});

it("closes a delivery-only recovery connection when no work remains", { timeout: 30000 }, async (t) => {
	const root = fixtureRoot(t);
	let recoveryState = { workPending: false, deliveriesPending: true, deliveriesActive: true };
	let connection: FakeConnection | undefined;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata, options) => {
				assert.equal(options?.launchNeeded?.(), false);
				connection = fakeConnection(metadata, async (method) => (method === "recovery-state" ? recoveryState : {}));
				return connection;
			},
			observe: async () => ({ conversations: [] }),
			connect: noHost,
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const owner = randomUUID();
	recoveryHint(root, record.storageId, owner, false);
	const controller = new AbortController();
	const primary = fakePrimary(controller.signal);
	await manager.registerPrimary(owner, primary.client);
	const active = connection;
	assert.ok(active);
	assert.equal(active.closed, false, "pending deliveries keep the recovery connection open");
	recoveryState = { workPending: false, deliveriesPending: false, deliveriesActive: false };
	active.change();
	await waitForConnectionClose(active);
	assert.deepEqual(manager.connectedStorageIds(), [], "delivery-only connections stay out of the client map");
});

it("pages list rows and reports unavailable storages", { timeout: 15000 }, async (t) => {
	const root = fixtureRoot(t);
	const bootstrap = new AgentManager(managerOptions(root, { connect: noHost }));
	const first = createRecord(bootstrap, root, "owner-a");
	createRecord(bootstrap, root, "owner-a");
	await bootstrap.close();
	const manager = new AgentManager(
		managerOptions(root, {
			connect: noHost,
			observe: async (metadata, method, params) => {
				if (method !== "list") return { conversations: [] };
				if (metadata.storageId === first.storageId) {
					const cursor = (params as { cursor?: string }).cursor;
					return cursor === "next"
						? { items: [{ identity: `${metadata.storageId}:2` }] }
						: { items: [{ identity: `${metadata.storageId}:1` }], next: "next" };
				}
				throw new Error("storage is unavailable");
			},
		}),
	);
	const result = (await manager.list({ limit: 5 })) as {
		rows: Array<{ identity: string; storageId: string }>;
		coverage: { complete: boolean; basis: string; unavailable: Array<{ storageId: string }> };
	};
	assert.deepEqual(
		result.rows.map((row) => row.identity),
		[`${first.storageId}:1`, `${first.storageId}:2`],
	);
	assert.equal(
		result.rows.every((row) => row.storageId === first.storageId),
		true,
	);
	assert.equal(result.coverage.unavailable.length, 1);
	assert.equal(result.coverage.complete, true);
	assert.match(result.coverage.basis, /Missing matches remain unknown/u);
	await manager.close();
});

for (const operation of ["submit", "task-submit"] as const)
	it(`preserves explicit origins and uses the ${operation} contract for absent origin`, async (t) => {
		const root = fixtureRoot(t);
		const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
		const manager = new AgentManager(
			managerOptions(root, {
				validateModel: () => {},
				acquire: async (metadata) =>
					fakeConnection(
						metadata,
						async (method, params) => {
							seen.push({ method, params: params as Record<string, unknown> });
							return { submissionId: 9 };
						},
						operation === "submit" ? BASE_SUBMIT_CONTRACT : HOST_CONTRACT,
					),
			}),
		);
		const record = createRecord(manager, root);
		const caller = { id: "caller", cwd: root, model: { provider: "acme", modelId: "model-x" } };
		const previous = process.env.PI_AGENT_CHECK_IN_MINUTES;
		process.env.PI_AGENT_CHECK_IN_MINUTES = "7";
		try {
			if (operation === "submit") {
				await assert.rejects(
					manager.control(
						"submit",
						{ sessionId: record.storageId, message: "operator task", origin: "operator" },
						caller,
					),
					/does not advertise task-submit/u,
				);
				await assert.rejects(manager.spawn({ prompt: "task" }, caller), /does not advertise task-submit/u);
				assert.equal(seen.length, 0);
				return;
			}
			await manager.control(
				"submit",
				{ sessionId: record.storageId, message: "operator task", origin: "operator" },
				caller,
			);
			await manager.control("submit", { sessionId: record.storageId, message: "model task", origin: "model" }, caller);
			await manager.control("submit", { sessionId: record.storageId, message: "absent origin" }, caller);
			await manager.spawn({ prompt: "board task", origin: "operator" }, caller);
			await manager.spawn({ prompt: "model task", origin: "model" }, caller);
			await manager.spawn({ prompt: "opt out", origin: "model", checkInMinutes: 0 }, caller);
			await manager.spawn({ prompt: "unspecified origin" }, caller);
			await manager.spawn({ origin: "model" }, caller);
			const submits = seen.filter((entry) => entry.method === operation);
			assert.equal(submits[0]?.params.origin, "operator");
			assert.equal(submits[1]?.params.origin, "model");
			assert.equal(submits[2]?.params.origin, "operator");
			assert.equal(submits[3]?.params.origin, "operator");
			assert.equal(submits[3]?.params.checkInMinutes, 0);
			assert.equal(submits[4]?.params.checkInMinutes, 7);
			assert.equal(submits[5]?.params.checkInMinutes, 0);
			assert.equal(submits[6]?.params.origin, "operator");
			assert.equal(submits[6]?.params.checkInMinutes, 0);
			assert.equal(submits.length, 7, "a promptless spawn arms no task");
			assert.ok(submits.every((entry) => entry.params.requester === caller.id));
		} finally {
			await manager.close();
			if (previous === undefined) delete process.env.PI_AGENT_CHECK_IN_MINUTES;
			else process.env.PI_AGENT_CHECK_IN_MINUTES = previous;
		}
	});

it("preserves the resolved identity and supplied handle on configure refusals", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) =>
				fakeConnection(metadata, async () => {
					throw new Error(`conversation ${metadata.storageId} is busy; configuration requires an idle conversation`);
				}),
		}),
	);
	t.after(() => manager.close());
	const created = manager.catalog.createHandled(
		{
			cwd: root,
			agentDir: root,
			packageDir: root,
			model: { provider: "acme", modelId: "model-x" },
			thinkingLevel: "off",
		},
		"reviewer",
		"Review source",
	);
	await assert.rejects(
		manager.control("configure", { sessionId: "@reviewer", name: "Review" }, { id: "caller", cwd: root }),
		{
			message: `Configure of ${created.record.storageId} (@reviewer) failed: conversation ${created.record.storageId} is busy; configuration requires an idle conversation`,
		},
	);
});

it("creates an ordinary primary's thread in its own thread storage without an agent", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const primary = randomUUID();
	const other = randomUUID();
	await manager.registerPrimary(other, { signal: new AbortController().signal, cwd: root, send() {} });
	const frame = {
		action: "create",
		title: "Review",
		purpose: "Test",
		authority: "Task",
		source: "Test",
		restrictions: "Local",
		acceptance: "Verified",
	};
	const controls: Array<{ method: string; input: Record<string, unknown> }> = [];
	const control = manager.control.bind(manager);
	manager.control = async (method, input, caller, options) => {
		if (method === "collaboration-mutate" && input.sessionId === threadStorageId(primary, manager.catalog.root)) {
			controls.push({ method, input });
			return { threadId: `${String(input.sessionId)}/${"0".repeat(32)}`, sequence: 1, deduped: false };
		}
		return control(method, input, caller, options);
	};
	const caller = { id: primary, cwd: root, name: "Docs review", model: { provider: "acme", modelId: "model-x" } };
	await assert.rejects(manager.collaborate(frame, { id: primary, cwd: root }), {
		message: "Creating a thread storage needs this session's selected model; select a model and repeat create",
	});
	await manager.collaborate(frame, caller);
	await manager.collaborate({ ...frame, sessionId: primary }, caller);
	const storageId = threadStorageId(primary, manager.catalog.root);
	assert.deepEqual(
		controls.map((call) => [call.input.sessionId, call.input.senderIdentity]),
		[
			[storageId, primary],
			[storageId, primary],
		],
		"omitted sessionId and the caller's own identity both select its thread storage",
	);
	const record = manager.catalog.read(storageId);
	assert.equal(record.ownerId, primary);
	assert.equal(record.name, "Threads of Docs review");
	assert.equal(record.trust, false);
	assert.equal(isThreadStorage(record, manager.catalog.root), true);
	await assert.rejects(manager.collaborate({ ...frame, sessionId: other }, caller), {
		message:
			"Threads of an ordinary primary live in that primary's own thread storage; repeat agent_collaborate create without sessionId to create the thread in your own thread storage",
	});
	await assert.rejects(manager.control("task-submit", { sessionId: storageId, message: "work" }, caller), {
		message: `${storageId} is a thread storage of ${primary}; it holds threads and runs no agent work. Use agent_collaborate with a threadId it holds, or message its owner ${primary}`,
	});
	manager.catalog.create({ ...hostMetadata(record), ownerId: primary, name: "Agent" });
	const page = (await manager.list({})) as { coverage: { catalog: { storages: number } } };
	assert.equal(page.coverage.catalog.storages, 1, "agent views count the agent and omit the thread storage");
});

it("routes a verified handover only to its thread storage writer", async (t) => {
	const root = fixtureRoot(t);
	const calls: Array<{ storageId: string; method: string; params: unknown }> = [];
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					calls.push({ storageId: metadata.storageId, method, params });
					return { accepted: true };
				}),
		}),
	);
	t.after(() => manager.close());
	const predecessorId = randomUUID();
	const successorId = randomUUID();
	const { record } = manager.catalog.createThreadStorage({
		cwd: root,
		agentDir: root,
		packageDir: root,
		model: { provider: "acme", modelId: "model-x" },
		thinkingLevel: "off",
		ownerId: predecessorId,
	});
	const threadId = `${record.storageId}/${"0".repeat(32)}`;
	const handover = { threadId, predecessorId, successorId, handoverId: "handover" };
	await assert.rejects(
		manager.collaborate({ action: "accept-handover", ...handover }, { id: successorId, cwd: root }),
		/Unknown collaboration action/u,
	);
	assert.deepEqual(calls, []);
	await manager.acceptHandoverThread(handover);
	assert.deepEqual(calls, [{ storageId: record.storageId, method: "collaboration-accept-handover", params: handover }]);
});

it("routes only long posts and closes to the segmented mutation operation", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const storage = randomUUID();
	const threadId = `${storage}/${"0".repeat(32)}`;
	const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
	manager.control = async (method, input) => {
		calls.push({ method, input });
		return {};
	};
	const caller = { id: randomUUID(), cwd: root };
	const short = "x".repeat(8_000);
	const long = `${short}x`;
	for (const [action, message, method] of [
		["post", short, "collaboration-mutate"],
		["post", long, "collaboration-message-parts"],
		["close", long, "collaboration-message-parts"],
	] as const) {
		await manager.collaborate({ action, threadId, message, requestId: "request" }, caller);
		assert.deepEqual(calls.at(-1), {
			method,
			input: {
				action,
				threadId,
				message,
				requestId: "request",
				sessionId: storage,
				senderIdentity: caller.id,
				origin: "model",
			},
		});
	}
	await assert.rejects(
		manager.collaborate({ action: "post", threadId, message: long.repeat(3) }, caller),
		/24003 UTF-16 units/u,
	);
	assert.equal(calls.length, 3);
});

it("addresses the thread storage that the first create made when the catalog path crosses a symbolic link", async (t) => {
	const real = fixtureRoot(t);
	const root = join(real, "sessions-link");
	mkdirSync(join(real, "sessions"));
	symlinkSync(join(real, "sessions"), root);
	const manager = new AgentManager(managerOptions(root, { agentDir: join(real, "agent") }));
	t.after(() => manager.close());
	assert.equal(existsSync(manager.catalog.root), false, "no catalog directory exists before the first create");
	const primary = randomUUID();
	const addressed: string[] = [];
	const control = manager.control.bind(manager);
	manager.control = async (method, input, caller, options) => {
		if (method !== "collaboration-mutate") return control(method, input, caller, options);
		addressed.push(String(input.sessionId));
		// The real control resolves the target record before it starts a host.
		manager.nativeTarget(String(input.sessionId));
		return { threadId: `${String(input.sessionId)}/${"0".repeat(32)}`, sequence: 1, deduped: false };
	};
	const frame = {
		action: "create",
		title: "Review",
		purpose: "Test",
		authority: "Task",
		source: "Test",
		restrictions: "Local",
		acceptance: "Verified",
	};
	const caller = { id: primary, cwd: real, name: "Docs", model: { provider: "acme", modelId: "model-x" } };
	await manager.collaborate(frame, caller);
	await manager.collaborate(frame, caller);
	const storageId = threadStorageId(primary, manager.catalog.root);
	assert.deepEqual(addressed, [storageId, storageId]);
	assert.equal(isThreadStorage(manager.catalog.read(storageId), manager.catalog.root), true);
});

it("admits no agent work or input into a thread storage from an ordinary session", async (t) => {
	const root = fixtureRoot(t);
	const requests: Array<{ storageId: string; method: string }> = [];
	const manager = new AgentManager(
		managerOptions(root, {
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method) => {
					requests.push({ storageId: metadata.storageId, method });
					return {};
				}),
		}),
	);
	t.after(() => manager.close());
	const primary = randomUUID();
	const caller = { id: primary, cwd: root, name: "Docs review", model: { provider: "acme", modelId: "model-x" } };
	const storageId = manager.catalog.createThreadStorage({
		cwd: root,
		agentDir: join(root, "agent"),
		packageDir: join(root, "package"),
		model: caller.model,
		thinkingLevel: "off",
		ownerId: primary,
	}).record.storageId;
	const agent = createRecord(manager, root, primary);
	const refusal = `${storageId} is a thread storage of ${primary}; it holds threads and runs no agent work. Use agent_collaborate with a threadId it holds, or message its owner ${primary}`;
	for (const [method, input] of [
		["submit", { message: "work" }],
		["report", { message: "note" }],
		["rewind", { entryId: 1 }],
		["fork", {}],
		["compact", {}],
		["configure", { name: "Agent" }],
		["command", { name: "reload" }],
		["reset", {}],
		["timer-schedule", { message: "later", deliverAt: Date.now() + 60_000 }],
		["profile-update", { role: "Agent" }],
		["interrupt-continue", {}],
		["attach", { model: "acme/model-x" }],
	] as const)
		await assert.rejects(
			manager.control(method, { ...input, sessionId: storageId }, caller),
			{ message: refusal },
			method,
		);
	const recipient = (field: string, identity = storageId) =>
		`${field} ${identity} is a thread storage of ${primary}; it holds threads and receives no agent input. Name its owner ${primary} instead`;
	for (const replyTo of [storageId, `${storageId}:2`])
		await assert.rejects(manager.control("submit", { sessionId: agent.storageId, message: "work", replyTo }, caller), {
			message: recipient("replyTo", replyTo),
		});
	const frame = {
		action: "create",
		title: "Review",
		purpose: "Test",
		authority: "Task",
		source: "Test",
		restrictions: "Local",
		acceptance: "Verified",
	};
	await assert.rejects(manager.collaborate({ ...frame, notify: [agent.storageId, storageId] }, caller), {
		message: recipient("notify[1]"),
	});
	await assert.rejects(manager.collaborate({ ...frame, integrator: storageId }, caller), {
		message: recipient("integrator"),
	});
	assert.deepEqual(requests, [], "no refused control reaches a host");
});

it("lists an ordinary session's threads by its identity, before and after its thread storage exists", async (t) => {
	const root = fixtureRoot(t);
	const requests: Array<{ storageId: string; method: string; params: unknown }> = [];
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const primary = randomUUID();
	const peer = randomUUID();
	await manager.registerPrimary(peer, { signal: new AbortController().signal, cwd: root, send() {} });
	const caller = { id: primary, cwd: root, model: { provider: "acme", modelId: "model-x" } };
	const empty = { items: [], nextCursor: null, coverage: { complete: true, visited: 0, omitted: 0 } };
	assert.deepEqual(await manager.collaborate({ action: "list", sessionId: primary }, caller), empty);
	assert.deepEqual(await manager.collaborate({ action: "list", sessionId: peer }, caller), empty);
	await assert.rejects(
		manager.collaborate({ action: "list", sessionId: randomUUID() }, caller),
		/No retained agent and no registered ordinary session has the identity .* Find current agents with agent_list/u,
	);
	const storageId = manager.catalog.createThreadStorage({
		cwd: root,
		agentDir: join(root, "agent"),
		packageDir: join(root, "package"),
		model: caller.model,
		thinkingLevel: "off",
		ownerId: primary,
	}).record.storageId;
	const observe = (manager as unknown as { observe: (...args: unknown[]) => Promise<unknown> }).observe;
	(manager as unknown as { observe: unknown }).observe = async (
		record: CatalogRecord,
		method: string,
		params: unknown,
	) => {
		requests.push({ storageId: record.storageId, method, params });
		return { items: [], nextCursor: null, coverage: { complete: true, visited: 3, omitted: 0 } };
	};
	t.after(() => {
		(manager as unknown as { observe: unknown }).observe = observe;
	});
	const listed = (await manager.collaborate({ action: "list", sessionId: primary }, { id: peer, cwd: root })) as {
		coverage: { visited: number };
	};
	assert.equal(listed.coverage.visited, 3);
	assert.deepEqual(requests, [
		{ storageId, method: "collaboration-list", params: { action: "list", sessionId: storageId } },
	]);
});

it("refuses a question and a malformed reply to a Durable target, whose answer arrives through its request result", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const record = manager.catalog.create({
		cwd: root,
		agentDir: root,
		packageDir: root,
		model: { provider: "acme", modelId: "model-x" },
		thinkingLevel: "off",
	});
	for (const [field, message] of [
		[{ expectReply: true }, DURABLE_TARGET_QUESTION],
		[{ inReplyTo: "not-a-question" }, "inReplyTo requires the question ID that the question message names"],
	] as const)
		await assert.rejects(
			manager.control(
				"submit",
				{ sessionId: record.storageId, message: "Ready?", ...field },
				{ id: "caller", cwd: root },
			),
			{ message },
		);
});

it("attributes ordinary peer inputs without replacing the question or reply text", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const recipient = randomUUID();
	const asker = randomUUID();
	const delivered: Array<{ text: string; details: Record<string, unknown> }> = [];
	await manager.registerPrimary(recipient, {
		signal: new AbortController().signal,
		cwd: root,
		send(text: string, details: unknown) {
			delivered.push({ text, details: details as Record<string, unknown> });
		},
	});
	const id = `question:${asker}:call-1`;
	const receipt = (await manager.control(
		"submit",
		{ sessionId: recipient, message: "Ready?", expectReply: true, requestId: id, origin: "model" },
		{ id: asker, cwd: root, name: "Docs" },
	)) as Record<string, unknown>;
	assert.equal(receipt.question, id);
	assert.match(String(receipt.reply), /Do not wait or poll/u);
	await manager.control(
		"submit",
		{ sessionId: recipient, message: "Yes.", inReplyTo: id, origin: "model" },
		{ id: asker, cwd: root },
	);
	assert.equal(delivered[0].details.question, id);
	assert.match(delivered[0].text, new RegExp(`^Ready\\?\\n\\nReply expected\\. Session ${asker} \\("Docs"\\)`, "u"));
	assert.equal(delivered[1].details.inReplyTo, id);
	assert.match(
		delivered[1].text,
		new RegExp(`^Reply from session ${asker} to the question you asked \\(${id}\\):\\n\\nYes\\.$`, "u"),
	);

	for (const [method, input, inputClass, noAnswer] of [
		["submit", { origin: "model" }, "followUp", ""],
		["submit", { origin: "model", whenBusy: "steer" }, "steer", ""],
		["report", { origin: "model" }, "report", " No answer expected."],
		["submit", { origin: "operator" }, "operator", ""],
	] as const) {
		const body = `Source text for ${inputClass}.`;
		await manager.control(method, { sessionId: recipient, message: body, ...input }, { id: asker, cwd: root });
		const delivery = delivered.at(-1);
		assert.equal(
			delivery?.text,
			`From peer session ${asker}: ${inputClass} (origin: ${input.origin}).${noAnswer}\n\n${body}`,
		);
		assert.equal(delivery?.details.operatorMessage, body);
	}
});

it("returns a compact status snapshot from a mutation instead of the full status", async (t) => {
	const root = fixtureRoot(t);
	const fullStatus = {
		conversation: {
			conversationId: 1,
			identity: "storage-a",
			name: "Review parser",
			firstMessage: "review the parser and report every finding",
			cwd: root,
			busy: false,
			lastText: "working on it",
			agent: {
				model: { provider: "acme", modelId: "model-x" },
				thinkingLevel: "high",
				tools: ["bash", "write"],
				extensions: ["agent", "other"],
			},
			live: { run: { taskId: 4 }, tools: [{ name: "bash", status: "running" }] },
			submissions: [{ id: 1, type: "input", status: "done" }],
		},
		inventory: { contributions: [{ source: "a" }], ordinaryOnly: ["/opt/example/extensions/legacy.ts"] },
		pid: 42,
		storageId: "storage-a",
	};
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: () => {},
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method) => (method === "status" ? fullStatus : { submissionId: 5 })),
		}),
	);
	try {
		const outcome = (await manager.spawn(
			{ prompt: "review the parser", origin: "operator" },
			{ id: "caller", cwd: root, model: { provider: "acme", modelId: "model-x" } },
		)) as {
			status: {
				identity: string;
				conversationId: number;
				name?: string;
				cwd?: string;
				busy: boolean;
				state: string;
				agent: { model?: { provider: string; modelId: string }; thinkingLevel: string };
				limits?: { ordinaryOnly: string[] };
			};
		};
		assert.equal(outcome.status.identity, "storage-a");
		assert.equal(outcome.status.conversationId, 1);
		assert.equal(outcome.status.name, "Review parser");
		assert.equal(outcome.status.cwd, root);
		assert.equal(outcome.status.busy, false);
		assert.equal(outcome.status.state, "idle");
		assert.deepEqual(outcome.status.agent.model, { provider: "acme", modelId: "model-x" });
		assert.equal(outcome.status.agent.thinkingLevel, "high");
		assert.deepEqual(outcome.status.limits?.ordinaryOnly, ["/opt/example/extensions/legacy.ts"]);
		const serialized = JSON.stringify(outcome);
		assert.equal(serialized.includes("firstMessage"), false, "the prompt excerpt does not repeat in the spawn result");
		assert.equal(serialized.includes("lastText"), false, "live assistant text stays out of the spawn result");
		assert.equal(serialized.includes("submissions"), false, "the submission inventory stays out of the spawn result");
		assert.ok(
			JSON.stringify(outcome.status).length < 1024,
			"the compact status stays bounded independently of execution selection evidence",
		);
	} finally {
		await manager.close();
	}
});

it("shares one real attach across concurrent reads and a canceled live selection", { timeout: 15000 }, async (t) => {
	const root = fixtureRoot(t);
	const entered = deferred();
	const gate = deferred();
	const links: HostConnection[] = [];
	let acquisitions = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			connect: async (metadata) => {
				const link = await connectHost(metadata, { retryAttempts: 0 });
				links.push(link);
				entered.resolve();
				await gate.promise;
				return link;
			},
			acquire: async () => {
				acquisitions++;
				throw new Error("observation must not launch");
			},
		}),
	);
	const record = createRecord(manager, root);
	const host = await runHost(
		() => ({
			request: async () => ({
				conversations: [],
				coverage: { complete: true, returned: 0, scanned: 0, next: null },
				live: false,
				storageId: record.storageId,
			}),
			close: async () => {},
			isIdle: () => true,
		}),
		{ metadata: hostMetadata(record), idleMs: 0, announceReady: () => {} },
	);
	t.after(async () => {
		gate.resolve();
		await manager.close();
		await host.close();
	});
	const cancel = new AbortController();
	const reads = Promise.all([
		manager.status(record.storageId),
		manager.snapshot(record.storageId),
		manager.observeLive(record.storageId, "conversation", () => {}, cancel.signal),
	]);
	await entered.promise;
	assert.equal(links.length, 1);
	cancel.abort();
	gate.resolve();
	const results = await reads;
	assert.equal(results[2], undefined);
	assert.equal(links.length, 1);
	assert.equal(acquisitions, 0);
	await manager.close();
	await waitForConnectionClose(links[0]);
	assert.equal(
		links.every((link) => link.closed),
		true,
	);
});

it("retains a healthy attachment when its optional change subscription fails", async (t) => {
	const root = fixtureRoot(t);
	const links: FakeConnection[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			connect: async (metadata) => {
				const link = fakeConnection(metadata, async () => ({
					conversations: [],
					coverage: { complete: true, returned: 0, scanned: 0, next: null },
					live: false,
					storageId: metadata.storageId,
				}));
				link.subscribeChanges = async () => {
					throw new Error("subscription rejected");
				};
				links.push(link);
				return link;
			},
			acquire: noHost,
			observe: async () => ({}),
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	await manager.status(record.storageId);
	assert.equal(links.length, 1);
	assert.equal(links[0].closed, false);
	assert.deepEqual(manager.connectedStorageIds(), [record.storageId]);
	const overview = (await manager.status()) as { failures: Array<{ storageId: string; error: string }> };
	assert.ok(
		overview.failures.some(
			(failure) =>
				failure.storageId === `changes:${record.storageId}` && /Live change notices.*Restart/u.test(failure.error),
		),
	);
});

it("keeps acquired clients usable when only their current change contracts disagree", async (t) => {
	const root = fixtureRoot(t);
	const { changes: _changes, ...withoutChanges } = HOST_CONTRACT.operations;
	const peers: RuntimeContract[] = [
		{
			...HOST_CONTRACT,
			operations: {
				...HOST_CONTRACT.operations,
				changes: { ...HOST_CONTRACT.operations.changes, request: "changes/2.0.0" },
			},
		},
		{
			...HOST_CONTRACT,
			operations: {
				...HOST_CONTRACT.operations,
				changes: { ...HOST_CONTRACT.operations.changes, response: "changes/2.0.0" },
			},
		},
		{ ...HOST_CONTRACT, operations: withoutChanges },
	];
	for (const remote of peers) {
		let acquisitions = 0;
		let link: FakeConnection | undefined;
		const methods: string[] = [];
		const manager = new AgentManager(
			managerOptions(root, {
				acquire: async (metadata) => {
					acquisitions++;
					link = fakeConnection(
						metadata,
						async (method) => {
							assert.equal(contractRefusal(method, remote), undefined);
							methods.push(method);
							return method === "task-submit"
								? { submissionId: 7 }
								: {
										conversations: [],
										coverage: { complete: true, returned: 0, scanned: 0, next: null },
										live: false,
										storageId: metadata.storageId,
									};
						},
						remote,
					);
					link.subscribeChanges = async () => {
						throw contractRefusal("changes", remote);
					};
					return link;
				},
				connect: noHost,
			}),
		);
		t.after(() => manager.close());
		const record = createRecord(manager, root);
		assert.deepEqual(
			await manager.control(
				"submit",
				{ sessionId: record.storageId, message: "Compatible work", requestId: "compatible" },
				{ id: "caller", cwd: root },
			),
			{ submissionId: 7, result: { sessionId: record.storageId, submissionId: 7, requestId: "compatible" } },
		);
		assert.ok(link);
		assert.equal(link.closed, false);
		assert.equal(acquisitions, 1);
		assert.deepEqual(manager.connectedStorageIds(), [record.storageId]);
		assert.deepEqual(await manager.status(record.storageId), {
			conversations: [],
			coverage: { complete: true, returned: 0, scanned: 0, next: null },
			live: false,
			storageId: record.storageId,
		});
		assert.deepEqual(methods, ["task-submit", "status"]);
		const overview = (await manager.status()) as { failures: Array<{ storageId: string; error: string }> };
		assert.ok(
			overview.failures.some(
				(failure) =>
					failure.storageId === `changes:${record.storageId}` && /Live change notices.*Restart/u.test(failure.error),
			),
		);
		await link.close();
		assert.deepEqual(manager.connectedStorageIds(), []);
		const afterClose = (await manager.status()) as { failures: Array<{ storageId: string; error: string }> };
		assert.equal(
			afterClose.failures.some((failure) => failure.storageId === `changes:${record.storageId}`),
			false,
		);
		await manager.close();
	}
});

it("releases a genuinely closed attachment when its change subscription fails", async (t) => {
	const root = fixtureRoot(t);
	let link: FakeConnection | undefined;
	const manager = new AgentManager(
		managerOptions(root, {
			connect: async (metadata) => {
				link = fakeConnection(metadata, async () => ({}));
				link.subscribeChanges = async () => {
					await link?.close();
					throw new Error("connection closed during subscription");
				};
				return link;
			},
			acquire: noHost,
			observe: async () => ({}),
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	await manager.status(record.storageId);
	assert.equal(link?.closed, true);
	assert.deepEqual(manager.connectedStorageIds(), []);
});

it("closes a shared attachment that completes after manager shutdown", async (t) => {
	const root = fixtureRoot(t);
	const entered = deferred();
	const gate = deferred();
	const links: FakeConnection[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			connect: async (metadata) => {
				const link = fakeConnection(metadata, async () => ({}));
				links.push(link);
				entered.resolve();
				await gate.promise;
				return link;
			},
			acquire: noHost,
		}),
	);
	t.after(async () => {
		gate.resolve();
		await manager.close();
	});
	const record = createRecord(manager, root);
	const reading = manager.status(record.storageId);
	await entered.promise;
	assert.equal(links[0].closed, false);
	await manager.close();
	gate.resolve();
	await assert.rejects(reading, /released while opening/u);
	assert.equal(links[0].closed, true);
	assert.deepEqual(manager.connectedStorageIds(), []);
});

it("lets explicit acquisition follow a failed shared attachment without making the read launch", async (t) => {
	const root = fixtureRoot(t);
	const entered = deferred();
	const gate = deferred();
	let acquisitions = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			connect: async () => {
				entered.resolve();
				await gate.promise;
				throw new Error("absent");
			},
			acquire: async (metadata) => {
				acquisitions++;
				return fakeConnection(metadata, async () => ({}));
			},
			observe: async () => ({}),
		}),
	);
	t.after(async () => {
		gate.resolve();
		await manager.close();
	});
	const record = createRecord(manager, root);
	const read = manager.status(record.storageId);
	await entered.promise;
	const attach = manager.control("attach", { sessionId: record.storageId }, { id: "caller", cwd: root });
	assert.equal(acquisitions, 0);
	gate.resolve();
	await Promise.all([read, attach]);
	assert.equal(acquisitions, 1);
});

it("shows current-host publications without changing raw claim coverage", { timeout: 15000 }, async (t) => {
	const root = fixtureRoot(t);
	const clients: HostConnection[] = [];
	const open = async (metadata: HostMetadata) => {
		const client = await connectHost(metadata, { retryAttempts: 0 });
		clients.push(client);
		return client;
	};
	const manager = new AgentManager(managerOptions(root, { connect: open, acquire: open }));
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const retained = {
		storageId: record.storageId,
		updatedAt: "2026-01-01T00:00:00.000Z",
		rows: [
			{
				id: record.storageId,
				storageId: record.storageId,
				cwd: root,
				modifiedAt: 1,
				owner: "here",
				state: "working",
				currentTool: { name: "read", argument: "retained" },
				cost: 0,
				partial: false,
			},
		],
		coverage: { complete: true, omitted: 0 },
	};
	manager.catalog.updateView(record.storageId, retained);
	let publishedView: import("./catalog-view.ts").CatalogView | undefined;
	const changes = new Set<() => void>();
	const host = await runHost(
		() => ({
			request: async () => ({}),
			close: async () => {},
			isIdle: () => false,
			get publishedView() {
				return publishedView;
			},
			onChange: (listener) => {
				changes.add(listener);
				return () => {
					changes.delete(listener);
				};
			},
		}),
		{ metadata: hostMetadata(record), idleMs: 0, announceReady() {} },
	);
	t.after(() => host.close());
	await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
	const initial = await manager.dashboardPage();
	assert.equal(initial.rows[0].state, "unavailable");
	assert.match(initial.rows[0].error ?? "", /no successful bounded publication/u);
	assert.equal(initial.coverage.complete, false);
	publishedView = {
		...retained,
		updatedAt: "2026-01-01T00:00:01.000Z",
		rows: [{ ...retained.rows[0], currentTool: { name: "write", argument: "current" } }],
	};
	const received = eventLog<void>();
	assert.ok(clients[0].subscribeChanges);
	const stop = await clients[0].subscribeChanges((frame) => {
		if (frame.view?.updatedAt === publishedView?.updatedAt) received.push(undefined);
	});
	for (const notify of changes) notify();
	await received.waitForCount(1);
	stop();
	const current = await manager.dashboardPage();
	assert.equal(current.rows[0].state, "working");
	assert.equal(current.rows[0].currentTool?.argument, "current");
	assert.match(current.rows[0].ownerLabel ?? "", /Current host publication at 2026-01-01T00:00:01/u);
	assert.equal(current.coverage.inventory.unknownClaims, 1);
	assert.equal(current.coverage.complete, true);
	assert.equal(await manager.sessionFigures("owner-1", current), "agents: 1/1");
	const projection = manager as unknown as {
		catalogRows(
			record: CatalogRecord,
			claim: import("./claims.ts").ClaimObservation,
			observedAt: string,
		): { rows: Array<{ state: string; currentTool?: unknown }> };
	};
	const end = {
		kind: "dead" as const,
		label: "ended",
		writerId: clients[0].writerId,
		endedAt: "2026-01-01T00:00:02.000Z",
	};
	assert.equal(
		projection.catalogRows(manager.catalog.read(record.storageId), end, end.endedAt).rows[0].state,
		"interrupted",
		"the exact end overrides a retiring connected link",
	);
	assert.equal(
		projection.catalogRows(manager.catalog.read(record.storageId), { ...end, writerId: "previous" }, end.endedAt)
			.rows[0].state,
		"working",
		"a previous generation does not end this link",
	);
	const unknown = createRecord(manager, root);
	writeClaim(unknown, "invalid");
	manager.catalog.updateView(unknown.storageId, {
		...retained,
		storageId: unknown.storageId,
		rows: [{ ...retained.rows[0], id: unknown.storageId, storageId: unknown.storageId }],
	});
	publishCatalogChange(root, unknown.storageId);
	assert.equal((await manager.dashboardPage()).coverage.complete, false);
	await clients[0].close();
	assert.equal((await manager.dashboardPage()).rows.find((row) => row.id === record.storageId)?.currentTool, undefined);
	await manager.control("attach", { sessionId: record.storageId }, { id: "owner-1", cwd: root });
	const rebound = (await manager.dashboardPage()).rows.find((row) => row.id === record.storageId);
	assert.equal(rebound?.state, "working", "a new link consumes the retained initial frame without another write");
	assert.equal(rebound?.currentTool?.argument, "current");

	// Make the verified host older than a full page of unrelated cold records.
	const limit = current.coverage.inventory.outputLimit;
	for (let index = 0; index < limit; index++) createRecord(manager, root, "cold-owner");
	utimesSync(manager.catalog.path(record.storageId), 1, 1);
	const mixed = await manager.dashboardPage({ ownerId: "reader" });
	assert.equal(mixed.coverage.inventory.remaining, 2);
	assert.equal(mixed.coverage.inventory.priorityRemaining, 0);
	assert.equal(mixed.coverage.inventory.unknownClaims, 2, "raw classification is independent of the host link");
	assert.equal(mixed.rows[0]?.id, record.storageId, "verified live state ranks before newer cold records");
	assert.equal(mixed.rows[0]?.state, "working");
	assert.equal(mixed.rows[0]?.rosterOrder?.priority, true);
	await clients.at(-1)?.close();
	const detached = await manager.dashboardPage({ ownerId: "reader" });
	assert.equal(
		detached.rows.some((row) => row.id === record.storageId),
		false,
		"a closed link loses priority",
	);
});

it("uses a startup recovery link publication before explicit attachment", { timeout: 15000 }, async (t) => {
	const root = fixtureRoot(t),
		connections = eventLog<HostConnection>(),
		requests: string[] = [];
	const open = async (metadata: HostMetadata) => {
		const client = await connectHost(metadata, { retryAttempts: 0 });
		connections.push(client);
		return client;
	};
	const manager = new AgentManager(
		managerOptions(root, { connect: open, acquire: open, createPrimary: primaryFactory().factory }),
	);
	t.after(() => manager.close());
	const owner = randomUUID();
	const record = createRecord(manager, root, owner);
	const view = {
		storageId: record.storageId,
		updatedAt: "2026-01-01T00:00:00.000Z",
		rows: [
			{
				id: record.storageId,
				storageId: record.storageId,
				cwd: root,
				modifiedAt: 1,
				owner: "here",
				state: "working",
				currentTool: { name: "read", argument: "recovery publication" },
				cost: 0,
				partial: false,
			},
		],
		coverage: { complete: true, omitted: 0 },
	};
	manager.catalog.updateView(record.storageId, view);
	recoveryHint(root, record.storageId, owner);
	const host = await runHost(
		() => ({
			request: async (method) => {
				requests.push(method);
				return { workPending: true, deliveriesActive: true };
			},
			publishedView: view,
			close: async () => {},
			isIdle: () => false,
		}),
		{ metadata: hostMetadata(record), idleMs: 0, announceReady() {} },
	);
	t.after(() => host.close());
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await settleCatalogueRecovery(manager);
	assert.equal(connections.length, 1);
	const page = await manager.dashboardPage();
	assert.equal(page.rows[0].state, "working");
	assert.equal(page.rows[0].currentTool?.argument, "recovery publication");
	assert.equal(page.coverage.inventory.unknownClaims, 1);
	assert.equal(page.coverage.complete, true);
	assert.equal(await manager.sessionFigures(owner, page), "agents: 1/1");
	assert.ok(
		requests.every((method) => method === "recovery-state"),
		"presentation uses the existing recovery feed without a status request",
	);
	const regular = fakeConnection(hostMetadata(record), async () => ({}));
	Object.defineProperty(regular, "ownerEvidence", {
		value: { kind: "verified", storageId: record.storageId, socketPath: "synthetic", writerId: "newer-writer" },
	});
	const currentClients = (manager as unknown as { clients: Map<string, HostConnection> }).clients;
	currentClients.set(record.storageId, regular);
	const newer = await manager.dashboardPage();
	assert.equal(
		newer.rows[0].state,
		"unavailable",
		"a regular writer without a publication never uses an older recovery snapshot",
	);
	assert.equal(newer.rows[0].currentTool, undefined);
	currentClients.delete(record.storageId);
	await regular.close();
	await connections[0].close();
	await settleCatalogueRecovery(manager);
	const lost = await manager.dashboardPage();
	assert.notEqual(lost.rows[0].state, "working");
	assert.equal(lost.rows[0].currentTool, undefined);
	assert.equal(connections.length, 1, "loss of a foreign recovery link grants no replacement authority");
});

it("a clean exact foreign retirement does not report a recovery fault", { timeout: 15000 }, async (t) => {
	const root = fixtureRoot(t);
	const connections = eventLog<HostConnection>();
	const open = async (metadata: HostMetadata) => {
		const client = await connectHost(metadata, { retryAttempts: 0 });
		connections.push(client);
		return client;
	};
	const manager = new AgentManager(
		managerOptions(root, { connect: open, acquire: open, createPrimary: primaryFactory().factory }),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const owner = randomUUID();
	recoveryHint(root, record.storageId, owner);
	const host = await runHost(
		() => ({
			request: async () => ({ workPending: true, deliveriesActive: true }),
			close: async () => {},
			isIdle: () => false,
		}),
		{ metadata: hostMetadata(record), idleMs: 0, announceReady() {} },
	);
	await manager.registerPrimary(owner, fakePrimary(new AbortController().signal).client);
	await settleCatalogueRecovery(manager);
	await connections.waitForCount(1);
	await host.close();
	await waitForConnectionClose(connections[0]);
	await settleCatalogueRecovery(manager);
	assert.equal(connections.length, 1);
	assert.equal((await manager.dashboardPage()).rows[0]?.health?.lastError, undefined);
	const status = (await manager.status()) as { failures: unknown[] };
	assert.deepEqual(status.failures, []);
});

it("refreshes the registered primary identity after model, thinking, and name changes", async (t) => {
	const root = fixtureRoot(t);
	const factory = primaryFactory();
	const manager = new AgentManager(managerOptions(root, { createPrimary: factory.factory, connect: noHost }));
	const primary = fakePrimary(new AbortController().signal);
	try {
		await manager.registerPrimary("owner-1", primary.client);
		const channel = factory.channels[0];
		assert.ok(channel);
		manager.updatePrimary("owner-1", { model: { provider: "anthropic", modelId: "claude-opus-5-5" } });
		manager.updatePrimary("owner-1", { thinkingLevel: "xhigh" });
		manager.updatePrimary("owner-1", { name: "primary review" });
		assert.deepEqual(channel.updates.at(-1), {
			name: "primary review",
			model: { provider: "anthropic", modelId: "claude-opus-5-5" },
			thinkingLevel: "xhigh",
		});
		const status = (await manager.status()) as {
			primaries: Array<{
				sessionId: string;
				name?: string;
				model?: { provider: string; modelId: string };
				thinkingLevel?: string;
			}>;
		};
		assert.deepEqual(status.primaries, [
			{
				sessionId: "owner-1",
				cwd: process.cwd(),
				name: "primary review",
				model: { provider: "anthropic", modelId: "claude-opus-5-5" },
				thinkingLevel: "xhigh",
			},
		]);
	} finally {
		await manager.close();
	}
});

it("retains a primary's admission phases for both spawn forms, a send and a steer", async (t) => {
	const root = fixtureRoot(t);
	const facts: ContinuityFact[] = [];
	let submissions = 0;
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			validateModel: () => {},
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					if (method === "profile-read")
						return { handle: "@reviewer", live: true, model: metadata.model, thinkingLevel: metadata.thinkingLevel };
					if (method !== "task-submit") return {};
					const { requestId, requester } = params as { requestId: string; requester: string };
					if (requester === "primary")
						assert.deepEqual(
							[facts.at(-1)?.phase, facts.at(-1)?.requestId],
							["requested", requestId],
							"the request is retained before the host call",
						);
					return nativeAdmission(params, ++submissions);
				}),
		}),
	);
	t.after(() => manager.close());
	await manager.registerPrimary("primary", {
		signal: new AbortController().signal,
		send() {},
		retainContinuity: (fact) => {
			facts.push(fact);
		},
	});
	const caller = { id: "primary", cwd: root, model: { provider: "acme", modelId: "model-x" } };
	const plain = (await manager.spawn({ prompt: "Task", requestId: "spawn:plain" }, caller)) as { sessionId: string };
	const handled = (await manager.spawn({ handle: "reviewer", prompt: "Task", requestId: "spawn:handle" }, caller)) as {
		sessionId: string;
	};
	await manager.control(
		"submit",
		{
			sessionId: plain.sessionId,
			message: "Send",
			requestId: "send",
			whenBusy: "followUp",
			replyTo: `${handled.sessionId}:1`,
		},
		caller,
	);
	await manager.control(
		"submit",
		{ sessionId: `${plain.sessionId}:2`, message: "Steer", requestId: "steer", whenBusy: "steer" },
		caller,
	);
	const route = (sessionId: string, requestId: string, replyTo = "primary") => ({ sessionId, requestId, replyTo });
	const pair = (sessionId: string, requestId: string, submissionId: number, replyTo?: string) => [
		{ phase: "requested", ...route(sessionId, requestId, replyTo) },
		{ phase: "admitted", ...route(sessionId, requestId, replyTo), submissionId },
	];
	assert.deepEqual(facts, [
		...pair(plain.sessionId, "spawn:plain", 1),
		...pair(handled.sessionId, "spawn:handle", 2),
		...pair(plain.sessionId, "send", 3, handled.sessionId),
		...pair(`${plain.sessionId}:2`, "steer", 4),
	]);
	await manager.spawn({ requestId: "spawn:idle" }, caller);
	await manager.control("report", { sessionId: plain.sessionId, message: "Note", requestId: "report" }, caller);
	await manager.control(
		"submit",
		{ sessionId: plain.sessionId, message: "Other caller", requestId: "unregistered" },
		{ id: "terminal", cwd: root },
	);
	assert.equal(facts.length, 8, "a spawn without a prompt, a report and an unregistered caller retain no fact");
});

it("closes a refused request, keeps an unconfirmed one, and keeps an admission whose receipt fails its check", async (t) => {
	const root = fixtureRoot(t);
	const facts: ContinuityFact[] = [];
	const answers = new Map<string, () => unknown>([
		[
			"refused",
			() => {
				throw new HostError("Unknown conversation", "invalid");
			},
		],
		[
			"unavailable",
			() => {
				throw new HostError("Host observation deadline reached", "unavailable");
			},
		],
		[
			"claim",
			() => {
				throw new HostError("Storage claim is held", "claim");
			},
		],
		[
			"internal",
			() => {
				throw new HostError("Host failed");
			},
		],
		[
			"transport",
			() => {
				throw new Error("Host connection closed");
			},
		],
		["disagrees", () => ({ submissionId: 6, identity: "another-producer", requestId: "disagrees" })],
	]);
	const manager = new AgentManager(
		managerOptions(root, {
			createPrimary: primaryFactory().factory,
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					assert.equal(method, "task-submit");
					return answers.get((params as { requestId: string }).requestId)?.() ?? nativeAdmission(params);
				}),
		}),
	);
	t.after(() => manager.close());
	let failWrite = false;
	await manager.registerPrimary("primary", {
		signal: new AbortController().signal,
		send() {},
		retainContinuity: (fact) => {
			if (failWrite) throw new Error("entry write failed");
			facts.push(fact);
		},
	});
	const target = createRecord(manager, root, "primary").storageId;
	const send = (requestId: string) =>
		manager.control("submit", { sessionId: target, message: "Task", requestId }, { id: "primary", cwd: root });
	for (const [requestId, error] of [
		["refused", /Unknown conversation/u],
		["unavailable", /deadline/u],
		["claim", /claim is held/u],
		["internal", /Host failed/u],
		["transport", /connection closed/u],
		["disagrees", /Admission identity disagrees/u],
	] as const)
		await assert.rejects(send(requestId), error);
	const phases = (requestId: string) => facts.filter((fact) => fact.requestId === requestId).map((fact) => fact.phase);
	assert.deepEqual(phases("refused"), ["requested", "refused"]);
	for (const requestId of ["unavailable", "claim", "internal", "transport"])
		assert.deepEqual(phases(requestId), ["requested"], requestId);
	assert.deepEqual(
		phases("disagrees"),
		["requested", "admitted"],
		"a failure after admission keeps the request listed",
	);
	failWrite = true;
	const outcome = (await send("unsaved")) as { submissionId: number };
	assert.equal(outcome.submissionId, 9, "a fact that is not saved does not change the admission");
	const failures = async () =>
		((await manager.status()) as { failures: Array<{ storageId: string; error: string }> }).failures;
	assert.ok(
		(await failures()).some(
			(failure) => failure.storageId === "continuity:primary" && failure.error.includes("entry write failed"),
		),
	);
	manager.continuityNoteFailure("primary", "The continuity note for context head abc was not inserted: head-message");
	assert.ok(
		(await failures()).some(
			(failure) => failure.storageId === "continuity-note:primary" && failure.error.includes("head-message"),
		),
	);
	manager.continuityNoteFailure("primary", undefined);
	assert.equal(
		(await failures()).some((failure) => failure.storageId === "continuity-note:primary"),
		false,
	);
});

it("ends a cold status read's wait when the caller's signal aborts", async (t) => {
	const root = fixtureRoot(t);
	let finish: (value: unknown) => void = () => {};
	const reads: string[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			connect: noHost,
			observe: async (_metadata, method) => {
				reads.push(method);
				return new Promise((resolve) => {
					finish = resolve;
				});
			},
		}),
	);
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const controller = new AbortController();
	const read = manager.control(
		"status",
		{ sessionId: record.storageId },
		{ id: "owner-1", cwd: root },
		{ signal: controller.signal },
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(reads, ["status"]);
	controller.abort(new Error("another conversation was selected"));
	await assert.rejects(read, /another conversation was selected/u);
	finish({ conversation: {} });
	await assert.rejects(
		manager.control(
			"inspect",
			{ sessionId: record.storageId, view: "result", submissionId: 1 },
			{ id: "owner-1", cwd: root },
			{ signal: controller.signal },
		),
		/another conversation was selected/u,
	);
	assert.deepEqual(reads, ["status"], "an aborted signal starts no read");
});

it("passes the caller's signal to a live host's result read", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root, { connect: async () => connection }));
	t.after(() => manager.close());
	const record = createRecord(manager, root);
	const connection = fakeConnection(hostMetadata(record), async () => ({}));
	const signals: Array<AbortSignal | undefined> = [];
	connection.request = (_method, _params, options) => {
		signals.push(options?.signal);
		return new Promise((_resolve, reject) =>
			options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true }),
		);
	};
	const controller = new AbortController();
	const read = manager.control(
		"inspect",
		{ sessionId: record.storageId, view: "result", submissionId: 4, finalReport: true, offset: 0 },
		{ id: "owner-1", cwd: root },
		{ signal: controller.signal },
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(signals.length, 1);
	assert.equal(signals[0]?.aborted, false);
	controller.abort(new Error("view left"));
	await assert.rejects(read, /view left/u);
	assert.equal(signals[0]?.aborted, true, "the live request is cancelled, not only abandoned");
});

it("names a remedy for unknown handles, malformed identities and threads whose storage is gone", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const caller = { id: "caller", cwd: root };
	const noPath = (pattern: RegExp) => (error: Error) => {
		assert.match(error.message, pattern);
		assert.doesNotMatch(error.message, /ENOENT|\/durable\//u);
		return true;
	};
	const unknown =
		/No retained agent holds @nobody\. Find it with agent_list and query "nobody", or create it with agent_spawn and handle "nobody"/u;
	await assert.rejects(manager.control("submit", { sessionId: "@nobody", message: "hi" }, caller), noPath(unknown));
	await assert.rejects(manager.resolveTarget("@nobody"), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
	for (const selector of ["worker", "ad3718de"])
		await assert.rejects(
			manager.control("submit", { sessionId: selector, message: "hi" }, caller),
			noPath(/Invalid Durable agent identity .*Use @handle, or an exact identity from agent_status or agent_list/u),
		);
	const gone = randomUUID();
	await assert.rejects(
		manager.collaborate({ action: "read", threadId: `${gone}/${"a".repeat(32)}` }, caller),
		noPath(
			/Thread .* is not retained: its storage .* does not exist\. Find current threads with agent_collaborate action list/u,
		),
	);
	await assert.rejects(
		manager.collaborate({ action: "list", sessionId: `${gone}:2` }, caller),
		noPath(/No retained storage .*Find current agents and threads with agent_list/u),
	);
});

it("creates an idle agent for a blank creation prompt on spawn, handle spawn and place", async (t) => {
	const root = fixtureRoot(t);
	const submits: unknown[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: () => {},
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					if (method === "task-submit") {
						submits.push(params);
						return nativeAdmission(params);
					}
					if (method === "profile-read")
						return { handle: "@idle-one", live: true, model: metadata.model, thinkingLevel: metadata.thinkingLevel };
					return {};
				}),
		}),
	);
	t.after(() => manager.close());
	const caller = { id: "caller", cwd: root };
	const spawned = (await manager.spawn({ prompt: "", requestId: "spawn:blank:1" }, caller)) as Record<string, unknown>;
	assert.equal(spawned.admission, undefined);
	await manager.spawn({ prompt: " \n\t", requestId: "spawn:blank:2" }, caller);
	const handled = (await manager.spawn({ handle: "idle-one", prompt: "  " }, caller)) as Record<string, unknown>;
	assert.equal(handled.admission, undefined);
	const area = join(root, "area");
	mkdirSync(area);
	await manager.place({ area, prompt: "   " }, caller);
	assert.deepEqual(submits, [], "a blank prompt admits no task");
});

it("refuses a message, steer or report that a primary addresses to itself", async (t) => {
	const root = fixtureRoot(t);
	const ownerId = randomUUID();
	const manager = new AgentManager(managerOptions(root));
	t.after(() => manager.close());
	const primary = fakePrimary(new AbortController().signal);
	await manager.registerPrimary(ownerId, primary.client);
	for (const [method, whenBusy] of [
		["submit", "followUp"],
		["submit", "steer"],
		["report", "followUp"],
	] as const)
		await assert.rejects(
			manager.control(
				method,
				{ sessionId: ownerId, message: "to myself", origin: "model", whenBusy },
				{ id: ownerId, cwd: root },
			),
			/A session cannot send to itself; continue the work in this run, or name another session/u,
		);
	assert.deepEqual(primary.sent, [], "nothing reaches the primary's own channel");
});

it("admits a place in another area while a first place waits on its task admission", async (t) => {
	const root = fixtureRoot(t);
	const areas = [join(root, "area-a"), join(root, "area-b")];
	for (const area of areas) mkdirSync(area);
	const gate = deferred();
	const entered = deferred();
	let first = true;
	const submits: string[] = [];
	const manager = new AgentManager(
		managerOptions(root, {
			validateModel: () => {},
			acquire: async (metadata) =>
				fakeConnection(metadata, async (method, params) => {
					if (method !== "task-submit") return {};
					submits.push(String((params as { message: string }).message));
					if (first) {
						first = false;
						entered.resolve();
						await gate.promise;
					}
					return nativeAdmission(params);
				}),
		}),
	);
	t.after(() => manager.close());
	const caller = { id: "caller", cwd: root };
	const waiting = manager.place({ area: areas[0], prompt: "work A" }, caller);
	await entered.promise;
	try {
		await manager.place({ area: areas[1], prompt: "work B" }, caller);
	} finally {
		gate.resolve();
	}
	await waiting;
	assert.deepEqual(submits, ["work A", "work B"]);
	assert.deepEqual(
		manager.places
			.read()
			.map((binding) => binding.area)
			.sort(),
		areas.map((area) => realpathSync(area)).sort(),
	);
});
