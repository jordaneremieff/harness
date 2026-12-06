import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, SystemEntry, type ConversationId } from "@earendil-works/pi-durable";
import { fixtureRegistry, fixtureRuntime } from "./durable-host-fixture.mts";
import { NativePromptWindow } from "./prompt-window.ts";

it("requires a system entry after the latest head, including on a cold fork", async (t) => {
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: await fixtureRuntime("answer"), registry: fixtureRegistry() },
		context,
	);
	t.after(() => harness.close(context));
	const root = await harness.root(context);
	const newReader = () =>
		new NativePromptWindow(
			() => harness,
			(dispose) => t.after(dispose),
		);
	const warm = newReader();
	const check = async (conversationId: ConversationId, expected: boolean) => {
		for (const reader of [warm, newReader()])
			assert.equal(await reader.established({ conversationId }, context), expected);
	};
	const baseline = (conversationId: ConversationId) =>
		harness.commit(
			(tx) =>
				tx.appendEntry(SystemEntry, conversationId, {
					model: [{ role: "system", content: "", sections: { preamble: "old" }, timestamp: 1 }],
				}),
			context,
		);
	await check(root.id, false);
	const prior = await baseline(root.id);
	await check(root.id, true);
	const head = await harness.commit(
		(tx) => tx.appendEntry(root.id, { kind: "pi.compaction", head: prior.id }),
		context,
	);
	assert.ok((await root.context(context)).messages.some((message) => message.role === "system"));
	await check(root.id, false);
	const written = await baseline(root.id);
	await check(root.id, true);
	for (const [at, expected] of [
		[prior.id, true],
		[head.id, false],
		[written.id, true],
	] as const) {
		const fork = await root.fork(at, { ownership: { kind: "ownerless" } }, context);
		await check(fork.id, expected);
	}
	await harness.commit((tx) => tx.appendEntry(root.id, { kind: "pi.reset", head: "self" }), context);
	await check(root.id, false);
});
