import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	CONFIG_DIR_NAME,
	createEventBus,
	getPackageDir,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import { ConfigBridge } from "./bridge.ts";
import { ConfigBackend } from "./operations.ts";
import { publishSettings } from "./settings.ts";

function fixture(pollMs = 2000) {
	const root = mkdtempSync(join(tmpdir(), "config-bridge-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(cwd);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
	const bus = createEventBus();
	const stop = publishSettings(bus, { agentDir, env: {} });
	const backend = new ConfigBackend(() => ({
		kind: "ordinary",
		agentDir,
		cwd,
		projectTrusted: true,
		bus,
		env: {},
		pi: { version: VERSION, packageDir: getPackageDir(), configDir: CONFIG_DIR_NAME, SettingsManager },
	}));
	const bridge = new ConfigBridge({
		backend,
		agentDir,
		label: () => "test",
		expectedBuild: () => "sha256:new",
		pollMs,
	});
	return {
		agentDir,
		backend,
		bridge,
		close: () => {
			bridge.close();
			stop();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("the bridge serves authorised finite operations and wakes panes after edits", { timeout: 20000 }, async () => {
	const { agentDir, backend, bridge, close } = fixture();
	try {
		const capability = await bridge.capability();
		assert.equal(statSync(capability.path).mode & 0o777, 0o600);
		const live = JSON.parse(readFileSync(capability.path, "utf8"));
		assert.equal(live.version, 1);
		const client = randomUUID();
		const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
			fetch(`${live.endpoint}${path}`, {
				method: "POST",
				redirect: "error",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${live.token}`, ...headers },
				body: JSON.stringify(body),
			});

		assert.equal((await post("/connect", { version: 1, client }, { Authorization: "Bearer wrong" })).status, 403);
		assert.equal((await post("/connect", { version: 1, client }, { Origin: "http://evil.example" })).status, 403);
		assert.equal((await post("/files", { client })).status, 404);
		assert.equal((await post("/catalogue", { client, generation: 1 })).status, 409);

		const connect = await (await post("/connect", { version: 1, client, build: "sha256:old" })).json();
		assert.equal(connect.ok, true);
		assert.equal(connect.context.agentDir, agentDir);
		assert.deepEqual(connect.build, { expected: "sha256:new", current: false });

		const catalogue = await (await post("/catalogue", { client, generation: 7 })).json();
		assert.equal(catalogue.generation, 7);
		assert.equal(catalogue.catalogue.generation, 7);
		assert.ok(catalogue.catalogue.entries.some((entry: { id: string }) => entry.id === "pi:/theme"));

		const poll = post("/poll", { client, after: 0 }).then((response) => response.json());
		const edit = await backend.edit({
			mode: "commit",
			changes: [
				{ id: "pi:/theme", scope: "global", action: "set", value: "light", base: { present: true, value: "dark" } },
			],
		});
		assert.equal(edit.outcome, "committed");
		assert.deepEqual(await poll, { ok: true, sequence: 1, command: null, changed: true });

		const viaBridge = await (
			await post("/edit", {
				client,
				request: {
					mode: "commit",
					requestId: "pane-1",
					changes: [
						{ id: "pi:/theme", scope: "global", action: "set", value: "dark", base: { present: true, value: "light" } },
					],
				},
			})
		).json();
		assert.equal(viaBridge.result.outcome, "committed");
		assert.equal(viaBridge.result.requestId, "pane-1");

		assert.equal(bridge.reveal("compaction"), true);
		const revealed = await (await post("/poll", { client, after: 1 })).json();
		assert.deepEqual(revealed.command, { op: "reveal", query: "compaction" });

		await post("/catalogue", { client, generation: 9 });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "another-process" }));
		const external = await (await post("/poll", { client, after: 2 })).json();
		assert.equal(external.changed, true);

		const tools = await (await post("/tools", { client })).json();
		assert.equal(tools.tools.session, false);
		assert.equal((await post("/close", { client })).status, 200);
		assert.equal((await post("/catalogue", { client, generation: 8 })).status, 409);

		const second = await bridge.capability();
		bridge.close();
		assert.throws(() => statSync(second.path));
		await assert.rejects(post("/connect", { version: 1, client: randomUUID() }));
	} finally {
		close();
	}
});

function lifecycle(bridge: ConfigBridge) {
	return bridge as unknown as {
		open: ConfigBridge["open"];
		hold: ConfigBridge["hold"];
		startup: ConfigBridge["startup"];
		clients: ConfigBridge["clients"];
	};
}

test("a failed bridge start does not prevent a later start", async (t) => {
	const { bridge, close } = fixture();
	t.after(close);
	const probe = lifecycle(bridge);
	const open = probe.open.bind(bridge);
	let attempts = 0;
	probe.open = () => (++attempts === 1 ? Promise.reject(new Error("Fixture bind failure.")) : open());
	const first = bridge.start();
	assert.equal(bridge.start(), first);
	await assert.rejects(first, /Fixture bind failure/);
	assert.match((await bridge.start()).endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
	assert.equal(attempts, 2);
	bridge.close();
	await assert.rejects(bridge.start(), /bridge closed/);
	assert.equal(probe.startup, undefined);
});

function latch<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("overlapping bridge polls release the old wait and release a disconnected wait", {
	timeout: 10000,
}, async (t) => {
	const { bridge, close } = fixture(20000);
	t.after(close);
	const firstEntered = latch<void>();
	const secondEntered = latch<void>();
	const thirdEntered = latch<void>();
	const disconnected = latch<boolean>();
	const entered = [firstEntered, secondEntered, thirdEntered];
	const probe = lifecycle(bridge);
	const hold = probe.hold.bind(bridge);
	probe.hold = (...args) => {
		const waiting = hold(...args);
		const current = entered.shift();
		current?.resolve();
		if (current === thirdEntered) void waiting.then(disconnected.resolve);
		return waiting;
	};
	const { endpoint, token } = await bridge.start();
	const client = randomUUID();
	const post = (path: string, body: object, signal?: AbortSignal) =>
		fetch(`${endpoint}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
			body: JSON.stringify({ client, ...body }),
			signal,
		}).then((response) => response.json());
	assert.equal((await post("/connect", { version: 1 })).ok, true);
	const first = post("/poll", { after: 0 }, AbortSignal.timeout(2500));
	void first.catch(() => {});
	await firstEntered.promise;
	const second = post("/poll", { after: 0 }, AbortSignal.timeout(5000));
	void second.catch(() => {});
	await secondEntered.promise;
	assert.deepEqual(await first, { ok: true, sequence: 0, command: null, changed: false });
	assert.equal(bridge.reveal("next"), true);
	assert.deepEqual(await second, { ok: true, sequence: 1, command: { op: "reveal", query: "next" }, changed: false });

	const controller = new AbortController();
	const third = post("/poll", { after: 1 }, controller.signal);
	void third.catch(() => {});
	await thirdEntered.promise;
	controller.abort();
	await assert.rejects(third, { name: "AbortError" });
	assert.equal(await disconnected.promise, false);
	assert.equal(probe.clients.get(client)?.wake, undefined);
});
