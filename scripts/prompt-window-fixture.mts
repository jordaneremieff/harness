import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage, normalizeContext, resolveTranscript } from "@earendil-works/pi-ai/utils/transcript";
import type { ProviderBlockFact } from "../extensions/agent/provider-block-facts.ts";
import { PROVIDER_BLOCK_NOTE_AGE_MS } from "../extensions/agent/provider-block-notes.ts";
import { saveEntry } from "../extensions/slop/store.ts";

export function windowClock(t: TestContext) {
	const now = new Date(2026, 4, 12, 23, 59).getTime();
	t.mock.timers.enable({ apis: ["Date"], now });
	return now;
}

const catalogRepair = "Name the affected file in the answer.";
const refusal = "fixture provider limit, try again later";

type Call = readonly [name: string, args: ToolCall["arguments"]];
interface Fixture {
	native: boolean;
	slopDir: string;
	ask(input: string, call?: Call): Promise<Message[]>;
	refuse(block: ProviderBlockFact): void;
	reopen(): Promise<void>;
	compact(): Promise<void>;
}

function section(messages: Message[], key: string): string | null | undefined {
	return getCurrentSystemMessage(messages)?.sections?.[key];
}

function toolText(messages: Message[], name: string) {
	const result = messages.findLast((message) => message.role === "toolResult" && message.toolName === name);
	assert.ok(result?.role === "toolResult" && !result.isError, `${name} delivered a result`);
	return result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** Require both an unchanged section and an unchanged prefix: a positional patch alone preserves the latter. */
async function stable(t: TestContext, label: string, key: string, before: Message[], after: Message[]) {
	for (const positional of [true, false]) {
		await t.test(`${label}, ${positional ? "positional" : "folded"}`, () => {
			const project = (messages: Message[]) => resolveTranscript(normalizeContext({ messages }), positional).messages;
			const [first, next] = [project(before), project(after)];
			assert.equal(section(next, key) === section(first, key), true, `${label} changed ${key}`);
			const mismatch = first.findIndex((message, i) => JSON.stringify(message) !== JSON.stringify(next[i]));
			if (mismatch >= 0) {
				const old = JSON.stringify(first[mismatch]),
					changed = JSON.stringify(next[mismatch] ?? null);
				let i = 0;
				while (i < old.length && old[i] === changed[i]) i++;
				assert.fail(
					`${label}: message ${mismatch}, offset ${i}: ${old.slice(i, i + 90)} became ${changed.slice(i, i + 90)}`,
				);
			}
			assert.ok(next.length > first.length, `${label} did not extend the request`);
			assert.ok(
				!next
					.slice(first.length)
					.some((message) => message.role === "system" && Object.hasOwn(message.sections ?? {}, key)),
				`${label} sent ${key} again`,
			);
		});
	}
}

async function repeatInventory(t: TestContext, label: string, messages: Message[]) {
	for (const positional of [true, false]) {
		await t.test(`${label}, ${positional ? "positional" : "folded"}`, () => {
			const projected = resolveTranscript(normalizeContext({ messages }), positional).messages;
			const result = toolText(projected, "pillars");
			assert.ok(!result.includes("# Pillars"), "the second result must not carry the inventory body");
			assert.ok(Buffer.byteLength(result) < 1024, "the repeated inventory has a short receipt");
		});
	}
}

export async function checkPromptWindow(t: TestContext, f: Fixture, start: number) {
	let before = await f.ask("Open the context window.");
	assert.equal(section(before, "agent-provider-blocks"), undefined);
	if (f.native) assert.match(section(before, "preamble") ?? "", /2026-05-12/u);
	else assert.doesNotMatch(section(before, "preamble") ?? "", /2026-05-12/u, "ordinary Pi owns its undated preamble");
	assert.ok(!section(before, "slop")?.includes(catalogRepair));
	saveEntry(
		f.slopDir,
		{
			id: "fixture-repair",
			title: "Missing filename",
			domain: "prose",
			applies: ["reply"],
			recognition: "A reply refers to an unnamed file.",
			cost: "The file is unclear.",
			repair: catalogRepair,
			operator: "Record the missing filename.",
			prompt: true,
		},
		{ session: "fixture", model: null },
	);
	let next = await f.ask("Continue after the catalogue edit.");
	await stable(t, "catalogue edit", "slop", before, next);
	before = next;
	t.mock.timers.setTime(start + 120_000);
	next = await f.ask("Continue after midnight.");
	await stable(t, "midnight", "preamble", before, next);
	before = next;
	next = await f.ask("Join the editor room.", ["editor", { op: "join" }]);
	toolText(next, "editor");
	await stable(t, "editor room joined", "editor", before, next);
	before = next;
	await f.reopen();
	next = await f.ask("Continue without the editor room.");
	await stable(t, "editor room closed", "editor", before, next);
	before = next;
	const block: ProviderBlockFact = {
		blockId: "fixture-refusal",
		conversationId: 1,
		providerSessionId: "fixture",
		epoch: 0,
		model: { provider: "fixture-limited", modelId: "fixture-model" },
		error: refusal,
		errorRedacted: false,
		errorTruncated: false,
		source: "provider",
		timestamp: Date.now(),
		originalResults: [{ sessionId: "fixture-agent", submissionId: 1 }],
		omittedOriginalResults: 0,
	};
	f.refuse(block);
	next = await f.ask("Continue after the provider refusal.");
	await stable(t, "provider refusal", "agent-provider-blocks", before, next);
	before = await f.ask("Read the inventory.", ["pillars", {}]);
	const inventory = JSON.parse(toolText(before, "pillars")) as { text: string };
	assert.match(inventory.text, /# Pillars/u);
	await repeatInventory(t, "same inventory", await f.ask("Read it again.", ["pillars", {}]));
	const explicit = await f.ask("Read the whole inventory.", ["pillars", { resource: "inventory" }]);
	assert.match(toolText(explicit, "pillars"), /# Pillars/u, "an explicit inventory read returns the full page");
	await f.compact();
	before = await f.ask("First input in the next window.");
	await t.test("new window receives fresh facts", () => {
		assert.ok(section(before, "slop")?.includes(catalogRepair), "the current catalogue reaches the next window");
		if (f.native) assert.match(section(before, "preamble") ?? "", /2026-05-13/u);
		assert.ok(section(before, "agent-provider-blocks")?.includes(refusal), "the next window receives the refusal");
	});
	t.mock.timers.setTime(start + 180_000);
	f.refuse({
		...block,
		blockId: "replaced",
		error: "fixture limit on the next provider request",
		timestamp: Date.now(),
	});
	await f.reopen();
	next = await f.ask("Continue after the next refusal on the same provider.");
	await stable(t, "provider replacement", "agent-provider-blocks", before, next);
	before = next;
	t.mock.timers.setTime(start + 180_000 + PROVIDER_BLOCK_NOTE_AGE_MS + 1);
	next = await f.ask("Continue after the provider note expired.");
	await stable(t, "provider expiry", "agent-provider-blocks", before, next);
	const again = await f.ask("Read the inventory in the new window.", ["pillars", {}]);
	assert.match(toolText(again, "pillars"), /# Pillars/u, "the new window gets a full inventory");
	await repeatInventory(t, "same inventory after compaction", await f.ask("Read it again here.", ["pillars", {}]));
	await f.compact();
	await f.reopen();
	const fresh = await f.ask("Resume immediately after compaction.");
	assert.equal(section(fresh, "agent-provider-blocks"), undefined, "the new window drops an expired refusal");
	if (f.native) assert.match(section(fresh, "preamble") ?? "", /2026-05-20/u);
}
