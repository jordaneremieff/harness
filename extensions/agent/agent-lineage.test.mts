import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import * as Durable from "@earendil-works/pi-durable";
import { readCreatedAgents } from "./agent-lineage.ts";

const context = BACKGROUND_CONTEXT;
type Child = { name?: string; conversationId?: Durable.ConversationId; foreignSessionId?: string };
const Children = Durable.defineDoc<{ children: Child[] }>({
	kind: "agent.children",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ children: [] }),
	checkpointWhen: () => false,
});

async function fixture(t: { after(fn: () => Promise<void>): void }) {
	const harness = await Durable.Harness.open(
		new Durable.MemoryStorage(),
		{ models: createModels(), registry: Durable.createRegistry() },
		context,
	);
	t.after(async () => {
		await harness.close(context);
	});
	const root = await harness.root(context);
	return { harness, root, caller: { storageId: "lineage-storage", conversationId: root.id } };
}

it("omits lineage for an absent or empty child document", async (t) => {
	const { harness, root, caller } = await fixture(t);
	assert.equal(await readCreatedAgents(harness, Children, caller, context), undefined);
	await harness.commit(async (tx) => {
		await tx.doc(Children, root.id);
	}, context);
	assert.equal(await readCreatedAgents(harness, Children, caller, context), undefined);
});

it("returns native and foreign children newest first with retained names", async (t) => {
	const { harness, root, caller } = await fixture(t);
	await harness.commit(async (tx) => {
		(await tx.doc(Children, root.id)).children.push(
			{ conversationId: 2 as Durable.ConversationId, name: "reader" },
			{ foreignSessionId: "foreign-storage", name: "writer" },
			{ conversationId: 3 as Durable.ConversationId },
		);
	}, context);
	assert.deepEqual(await readCreatedAgents(harness, Children, caller, context), {
		agents: [
			{ identity: "lineage-storage:3", kind: "conversation" },
			{ identity: "foreign-storage", kind: "storage", name: "writer" },
			{ identity: "lineage-storage:2", kind: "conversation", name: "reader" },
		],
		omitted: 0,
	});
	assert.equal(
		(await harness.snapshot(Children, root.id, context))?.children[0]?.name,
		"reader",
		"reading does not reorder retained state",
	);
});

it("caps lineage rows and reports the exact omitted count", async (t) => {
	const { harness, root, caller } = await fixture(t);
	await harness.commit(async (tx) => {
		(await tx.doc(Children, root.id)).children = Array.from({ length: 23 }, (_, index) => ({
			foreignSessionId: `foreign-${index}`,
			name: "repeat",
		}));
	}, context);
	const lineage = await readCreatedAgents(harness, Children, caller, context);
	assert.equal(lineage?.agents.length, 20);
	assert.equal(lineage?.agents[0]?.identity, "foreign-22");
	assert.equal(lineage?.agents.at(-1)?.identity, "foreign-3");
	assert.equal(lineage?.omitted, 3);
});

it("bounds the retained name in the result", async (t) => {
	const { harness, root, caller } = await fixture(t);
	await harness.commit(async (tx) => {
		(await tx.doc(Children, root.id)).children.push({
			foreignSessionId: "foreign",
			name: `line\nbreak${"x".repeat(200)}`,
		});
	}, context);
	assert.equal(
		(await readCreatedAgents(harness, Children, caller, context))?.agents[0]?.name,
		`line\nbreak${"x".repeat(150)}…`,
	);
});
