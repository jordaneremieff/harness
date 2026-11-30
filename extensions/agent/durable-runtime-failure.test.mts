import assert from "node:assert/strict";
import { it } from "node:test";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { SessionFailed, type ConversationId, type Storage } from "@earendil-works/pi-durable";
import { AgentCatalog } from "./catalog.ts";
import { DurableHost } from "./durable-host.ts";
import { deferred } from "./durable-host-fixture.mts";
import { createDurableRuntime } from "./durable-runtime.ts";
import { runtimeFixture } from "./durable-runtime-fixture.mts";
import { createTestRuntime, testModel } from "./test-runtime.mts";

it("joins a reload in progress without opening a replacement after shutdown starts", { timeout: 60000 }, async (t) => {
	const fixture = runtimeFixture(t);
	const models = await createTestRuntime();
	const open = t.mock.method(DurableHost, "open");
	const close = DurableHost.prototype.close;
	const entered = deferred();
	const release = deferred();
	let firstClose = true;
	t.mock.method(DurableHost.prototype, "close", async function (this: DurableHost) {
		if (firstClose) {
			firstClose = false;
			entered.resolve();
			await release.promise;
		}
		return close.call(this);
	});
	const runtime = await createDurableRuntime(fixture.metadata, { modelRuntime: models });
	const reload = runtime.request("command", { name: "reload" }, "reload-during-close");
	const outcome = reload.then(
		() => undefined,
		(error: unknown) => error,
	);
	try {
		await Promise.race([entered.promise, reload]);
		let settled = false;
		const shutdown = runtime.close().then(() => {
			settled = true;
		});
		await new Promise<void>(setImmediate);
		const settledBeforeReload = settled;
		release.resolve();
		const failure = await outcome;
		await shutdown;
		assert.equal(settledBeforeReload, false, "shutdown joined the reload before returning to the writer owner");
		assert.match(String(failure), /shutdown/u);
		assert.equal(open.mock.callCount(), 1, "no replacement store opened");
	} finally {
		release.resolve();
		await outcome;
		await runtime.close();
		// The pre-shutdown contract also leaves the original host closed.
		for (const call of open.mock.calls) await (await call.result)?.close();
	}
});

it("applies a thinking-only attach to the retained model", async (t) => {
	const { metadata } = runtimeFixture(t);
	const runtime = await createDurableRuntime(
		{ ...metadata, model: { provider: testModel.provider, modelId: testModel.id } },
		{ modelRuntime: await createTestRuntime() },
	);
	t.after(() => runtime.close());
	const result = (await runtime.request(
		"attach",
		{ sessionId: metadata.storageId, thinkingLevel: "high" },
		"thinking-only-attach",
	)) as {
		conversation: { agent: { thinkingLevel: string } };
	};
	assert.equal(result.conversation.agent.thinkingLevel, "high");
});

// Construction and reload each load the host services and the Agent extension stack in this process; the bound matches the other host-loading tests.
for (const reloaded of [false, true])
	it(`publishes fatal Session closure${reloaded ? " after reload" : ""} to runtime supervision and retains recovery due`, {
		timeout: 60000,
	}, async (t) => {
		const fixture = runtimeFixture(t);
		const models = await createTestRuntime();
		const open = DurableHost.open;
		let host: DurableHost | undefined;
		t.mock.method(DurableHost, "open", async (...args: Parameters<typeof open>) => {
			host = await open(...args);
			return host;
		});
		const runtime = await createDurableRuntime(
			{ ...fixture.metadata, model: { provider: testModel.provider, modelId: testModel.id } },
			{ modelRuntime: models },
		);
		t.after(() => runtime.close());
		assert.ok(host);
		assert.equal(runtime.shutdownRequired, false);
		if (reloaded) {
			const previous = host;
			const outcome = (await runtime.request("command", { name: "reload" }, "reload-before-failure")) as {
				reloaded: boolean;
			};
			assert.equal(outcome.reloaded, true);
			assert.notEqual(host, previous);
			assert.equal(runtime.shutdownRequired, false);
		}
		let signaled = false;
		const stop = runtime.onActivity?.(() => {
			if (host?.sessionEnded) signaled = true;
		});
		t.after(() => stop?.());
		const cause = new Error("synthetic runtime storage failure");
		const storage = (host as unknown as { storage: Storage }).storage;
		storage.conversation = async () => {
			throw cause;
		};
		await assert.rejects(host.harness.conversation(999 as ConversationId, context), (error) => error === cause);
		assert.deepEqual(await host.harness.closed, { kind: "failed", error: cause });
		assert.equal(runtime.shutdownRequired, true);
		assert.equal(runtime.isIdle(), false);
		assert.equal(signaled, true);
		assert.equal(
			new AgentCatalog(dirname(dirname(fixture.storagePath))).read(fixture.metadata.storageId).recoveryDue,
			true,
		);
		await assert.rejects(
			runtime.request("submit", { message: "unadmitted", requestId: "after-failure" }, "after-failure"),
			(error) => error instanceof SessionFailed && error.cause === cause,
		);
		assert.equal(await runtime.close(), "failed-process-exit");
	});
