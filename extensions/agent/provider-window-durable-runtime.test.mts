import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { createAgentContribution } from "./durable-agents.ts";
import { answerMessage, executionFixture, fixtureModelId, fixtureProvider } from "./durable-execution-fixture.mts";
import { toolCallMessage } from "./durable-host-fixture.mts";
import { processProviderBlockNotes } from "./provider-block-notes.ts";

const agent = createAgentContribution({
	configureSettings() {},
	source: fileURLToPath(new URL("./index.ts", import.meta.url)),
});

function refuse() {
	assert.ok(
		processProviderBlockNotes().observeBlock({
			blockId: "refusal",
			conversationId: 1,
			providerSessionId: "fixture-session",
			epoch: 0,
			model: { provider: fixtureProvider, modelId: fixtureModelId },
			error: "429: monthly usage limit reached",
			errorRedacted: false,
			errorTruncated: false,
			source: "provider",
			timestamp: Date.now(),
			originalResults: [],
			omittedOriginalResults: 0,
		}),
	);
}

it("reports a new refusal on a native model choice without adding it to the window's system section", async (t) => {
	const notes = processProviderBlockNotes();
	notes.clear();
	t.after(() => notes.clear());
	const fixture = await executionFixture(t, {
		stream: (_context, requests) =>
			requests.length === 2
				? toolCallMessage("agent_spawn", { name: "receipt-target", model: `${fixtureProvider}/${fixtureModelId}` })
				: answerMessage(),
		builtinExtensions: (host) => [agent.create(host)],
	});
	await fixture.submit("First input");
	refuse();
	const result = await fixture.submit("Create an idle agent");
	const spawned = result.toolResults.find((entry) => entry.toolName === "agent_spawn");
	assert.ok(spawned && !spawned.isError);
	const receipt = spawned.content.find(
		(part) => part.type === "text" && part.text.startsWith("Earlier provider refusal"),
	);
	assert.ok(
		receipt?.type === "text" && receipt.text.includes(fixtureProvider) && receipt.text.includes("monthly usage limit"),
	);
	for (const { messages } of fixture.requests) {
		assert.ok(!messages.some((message) => message.role === "system" && message.sections?.["agent-provider-blocks"]));
	}
});

it("keeps the refusal snapshot when model-choice tools leave the window", async (t) => {
	const notes = processProviderBlockNotes();
	notes.clear();
	t.after(() => notes.clear());
	refuse();
	const fixture = await executionFixture(t, {
		stream: () => answerMessage(),
		builtinExtensions: (host) => [agent.create(host)],
	});
	await fixture.submit("Open the window with model choice");
	const shown = (i: number) =>
		getCurrentSystemMessage(fixture.requests[i].messages)?.sections?.["agent-provider-blocks"];
	assert.match(shown(0) ?? "", /monthly usage limit/u);
	await fixture.conversation.configure({ modelTools: [] }, BACKGROUND_CONTEXT);
	await fixture.submit("Continue without model choice");
	assert.equal(shown(1), shown(0));
});
