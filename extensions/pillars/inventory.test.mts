import assert from "node:assert/strict";
import test from "node:test";
import { type AccessPage, digest as bodyDigest } from "./access.ts";
import { browserEntries, type SourceReader } from "./inventory.ts";
import {
	type AncestrySource,
	type DurableEntry,
	fullInventoryFromContent,
	inventoryAlreadyInDurableEntries,
	inventoryAlreadyInOrdinaryContext,
	isDefaultInventoryRequest,
	isFullInventoryPage,
	MAX_INSPECTED_DURABLE_ENTRIES,
	MAX_INSPECTED_ENTRIES,
	type OrdinaryEntry,
	repeatInventoryDetails,
	repeatInventoryReceipt,
} from "./inventory-repeat.ts";

const digest = "a".repeat(64);

function page(text: string): AccessPage {
	const bytes = Buffer.from(text, "utf8");
	return {
		schema: "pillars-source",
		resource: "inventory",
		referenceBodyDigest: bodyDigest(bytes),
		bodyBytes: bytes.length,
		offset: 0,
		endOffset: bytes.length,
		text,
	};
}

function toolContent(message: AccessPage): unknown {
	return [{ type: "text", text: JSON.stringify(message) }];
}

function ordinaryAssistant(
	id: string,
	parentId: string | null,
	callId: string,
	name = "pillars",
	stopReason?: string,
): OrdinaryEntry {
	return {
		id,
		parentId,
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name }],
			...(stopReason === undefined ? {} : { stopReason }),
		},
	};
}

function ordinaryResult(
	id: string,
	parentId: string | null,
	value: AccessPage,
	callId = "call",
	tool = "pillars",
	isError = false,
): OrdinaryEntry {
	return {
		id,
		parentId,
		type: "message",
		message: { role: "toolResult", toolCallId: callId, toolName: tool, content: toolContent(value), isError },
	};
}

interface PairOptions {
	readonly tool?: string;
	readonly isError?: boolean;
	readonly assistantStop?: string;
}

function ordinaryPair(
	value: AccessPage,
	options: PairOptions = {},
): {
	entries: OrdinaryEntry[];
	leaf: string;
} {
	const tool = options.tool ?? "pillars";
	return {
		entries: [
			ordinaryResult("result", "assistant", value, "call", tool, options.isError),
			ordinaryAssistant("assistant", null, "call", tool, options.assistantStop),
		],
		leaf: "result",
	};
}

function ancestry(entries: readonly OrdinaryEntry[], leaf: string | null): AncestrySource {
	const byId = new Map(entries.map((entry) => [entry.id as string, entry]));
	return { getLeafId: () => leaf, getEntry: (id) => byId.get(id) };
}

function durableAssistant(id: number, callId: string, name = "pillars", stopReason?: string): DurableEntry {
	return {
		id,
		model: [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name }],
				...(stopReason === undefined ? {} : { stopReason }),
			},
		],
	};
}

function durableResult(
	id: number,
	value: AccessPage,
	callId = "call",
	tool = "pillars",
	isError = false,
): DurableEntry {
	return {
		id,
		model: [{ role: "toolResult", toolCallId: callId, toolName: tool, content: toolContent(value), isError }],
	};
}

function durablePair(value: AccessPage, options: PairOptions = {}): DurableEntry[] {
	const tool = options.tool ?? "pillars";
	return [
		durableResult(2, value, "call", tool, options.isError),
		durableAssistant(1, "call", tool, options.assistantStop),
	];
}

test("a full inventory page is identified by its actual complete body, not its request", () => {
	const full = page("# Inventory\n[Example](principle-example.md)\n");
	assert.equal(isFullInventoryPage(full), true);
	for (const candidate of [
		{ ...full, resource: "governance" },
		{ ...full, offset: 1 },
		{ ...full, endOffset: full.bodyBytes - 1, nextOffset: full.bodyBytes - 1 },
		{ ...full, text: "different", bodyBytes: full.bodyBytes },
		{ ...full, referenceBodyDigest: "b".repeat(64) },
	]) {
		assert.equal(isFullInventoryPage(candidate as AccessPage), false, JSON.stringify(candidate).slice(0, 120));
	}
	assert.equal(fullInventoryFromContent(toolContent(full))?.text, full.text);
	assert.equal(fullInventoryFromContent([{ type: "text", text: "not JSON" }]), undefined);
});

test("ordinary evidence needs the active call and its direct result on the leaf ancestry", () => {
	const current = page("# Inventory\n[Example](principle-example.md)\n");
	const changed = page("# Inventory\n[Changed](principle-example.md)\n");
	const paired = ordinaryPair(current);
	assert.equal(inventoryAlreadyInOrdinaryContext(ancestry([], null), current), false);
	assert.equal(inventoryAlreadyInOrdinaryContext(ancestry(paired.entries, paired.leaf), current), true);
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(ordinaryPair(current, { tool: "read" }).entries, "result"), current),
		false,
		"another tool's text is not evidence",
	);
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(ordinaryPair(current, { isError: true }).entries, "result"), current),
		false,
		"an error is not evidence",
	);
	assert.equal(
		inventoryAlreadyInOrdinaryContext(
			ancestry(ordinaryPair(current, { assistantStop: "error" }).entries, "result"),
			current,
		),
		false,
		"an assistant the host excludes leaves its result orphaned",
	);
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(ordinaryPair(changed).entries, "result"), current),
		false,
		"a changed full page means the source changed",
	);
	const retained: OrdinaryEntry[] = [
		{ id: "compaction", parentId: "result", type: "compaction" },
		...ordinaryPair(current).entries,
	];
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(retained, "compaction"), current),
		false,
		"a page retained before the latest head is not active evidence",
	);
	const edited: OrdinaryEntry[] = [
		{ id: "edit", parentId: "result", type: "context_edit", targetId: "result" },
		...ordinaryPair(current).entries,
	];
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(edited, "edit"), current),
		false,
		"an edited or omitted result is uncertain evidence",
	);
	const editedCaller: OrdinaryEntry[] = [
		{ id: "edit", parentId: "result", type: "context_edit", targetId: "assistant" },
		...ordinaryPair(current).entries,
	];
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(editedCaller, "edit"), current),
		false,
		"an omitted requesting assistant leaves the intact result orphaned",
	);
	const sibling: OrdinaryEntry[] = [
		{ id: "root", parentId: null, type: "message", message: { role: "user" } },
		...ordinaryPair(current).entries.map((entry) => ({
			...entry,
			parentId: entry.id === "assistant" ? "root" : entry.parentId,
		})),
		{ id: "leaf", parentId: "root", type: "message", message: { role: "user" } },
	];
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(sibling, "leaf"), current),
		false,
		"a result on another branch is not in this leaf's ancestry",
	);
	const duplicate: OrdinaryEntry[] = [
		ordinaryResult("second", "first", current),
		ordinaryResult("first", "assistant", changed),
		ordinaryAssistant("assistant", null, "call"),
	];
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(duplicate, "second"), current),
		false,
		"a duplicate call id whose first result is not this page is not evidence",
	);
	const postCompaction: OrdinaryEntry[] = [
		ordinaryResult("new-result", "new-assistant", current),
		ordinaryAssistant("new-assistant", "compaction", "call"),
		{ id: "compaction", parentId: "result", type: "compaction" },
		...ordinaryPair(current).entries,
	];
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(postCompaction, "new-result"), current),
		true,
		"messages newer than the compaction remain evidence",
	);
	const laterChanged: OrdinaryEntry[] = [
		ordinaryResult("b2-result", "b2-assistant", changed, "call-b2"),
		ordinaryAssistant("b2-assistant", "a-result", "call-b2"),
		ordinaryResult("a-result", "a-assistant", current, "call-a"),
		ordinaryAssistant("a-assistant", null, "call-a"),
	];
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(laterChanged, "b2-result"), current),
		false,
		"the latest full result decides, so a later changed page returns full",
	);
	const laterCurrent: OrdinaryEntry[] = [
		ordinaryResult("a2-result", "a2-assistant", current, "call-a2"),
		ordinaryAssistant("a2-assistant", "b-result", "call-a2"),
		ordinaryResult("b-result", "b-assistant", changed, "call-b"),
		ordinaryAssistant("b-assistant", "a-result", "call-b"),
		ordinaryResult("a-result", "a-assistant", current, "call-a"),
		ordinaryAssistant("a-assistant", null, "call-a"),
	];
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(laterCurrent, "a2-result"), current),
		true,
		"a later return to the same body is the latest full result",
	);
});

test("ordinary inspection is bounded and treats missing ancestry as uncertain", () => {
	const current = page("# Inventory\n[Example](principle-example.md)\n");
	const fillers: OrdinaryEntry[] = [];
	for (let index = 0; index < MAX_INSPECTED_ENTRIES; index++) {
		fillers.push({
			id: `filler-${index}`,
			parentId: index === 0 ? "result" : `filler-${index - 1}`,
			type: "message",
			message: { role: "user" },
		});
	}
	const version = [...fillers, ...ordinaryPair(current).entries];
	assert.equal(
		inventoryAlreadyInOrdinaryContext(ancestry(version, `filler-${MAX_INSPECTED_ENTRIES - 1}`), current),
		false,
		"a paired result beyond the inspection bound is uncertain evidence",
	);
});

test("Durable evidence needs the active call and its direct result after the latest head", () => {
	const current = page("# Inventory\n[Example](principle-example.md)\n");
	const changed = page("# Inventory\n[Changed](principle-example.md)\n");
	assert.equal(inventoryAlreadyInDurableEntries([], current), false);
	assert.equal(inventoryAlreadyInDurableEntries(durablePair(current), current), true);
	assert.equal(inventoryAlreadyInDurableEntries(durablePair(current, { tool: "read" }), current), false);
	assert.equal(inventoryAlreadyInDurableEntries(durablePair(current, { isError: true }), current), false);
	assert.equal(
		inventoryAlreadyInDurableEntries(durablePair(current, { assistantStop: "error" }), current),
		false,
		"an assistant the host excludes leaves its result orphaned",
	);
	assert.equal(inventoryAlreadyInDurableEntries(durablePair(changed), current), false);
	assert.equal(
		inventoryAlreadyInDurableEntries([{ id: 3, head: 4 }, ...durablePair(current)], current),
		false,
		"a head marker stops the scan",
	);
	assert.equal(
		inventoryAlreadyInDurableEntries([{ id: 3, head: 1 }, ...durablePair(current)], current),
		false,
		"kept entries older than the head marker are not evidence",
	);
	assert.equal(
		inventoryAlreadyInDurableEntries(
			[
				durableResult(5, current, "call-new"),
				durableAssistant(4, "call-new"),
				{ id: 3, head: 1 },
				...durablePair(current),
			],
			current,
		),
		true,
		"messages newer than the head marker remain evidence",
	);
	assert.equal(
		inventoryAlreadyInDurableEntries(
			[
				durableResult(4, changed, "call-b"),
				durableAssistant(3, "call-b"),
				durableResult(2, current, "call-a"),
				durableAssistant(1, "call-a"),
			],
			current,
		),
		false,
		"the latest full result decides, so a later changed page returns full",
	);
	assert.equal(
		inventoryAlreadyInDurableEntries(
			[
				durableResult(6, current, "call-a2"),
				durableAssistant(5, "call-a2"),
				durableResult(4, changed, "call-b"),
				durableAssistant(3, "call-b"),
				durableResult(2, current, "call-a"),
				durableAssistant(1, "call-a"),
			],
			current,
		),
		true,
		"a later return to the same body is the latest full result",
	);
	assert.equal(
		inventoryAlreadyInDurableEntries(
			[{ id: 3, edits: [{ target: 2, action: "omit" }] }, ...durablePair(current)],
			current,
		),
		false,
		"an edited or omitted result is uncertain evidence",
	);
	assert.equal(
		inventoryAlreadyInDurableEntries(
			[{ id: 3, edits: [{ target: 1, action: "omit" }] }, ...durablePair(current)],
			current,
		),
		false,
		"an omitted requesting assistant leaves the intact result orphaned",
	);
	assert.equal(
		inventoryAlreadyInDurableEntries(
			[durableResult(3, current), durableResult(2, changed), durableAssistant(1, "call")],
			current,
		),
		false,
		"a duplicate call id whose first result is not this page is not evidence",
	);
	const [result, assistant] = durablePair(current);
	const orphanFirst = [...(result.model ?? []), ...(assistant.model ?? [])];
	assert.equal(
		inventoryAlreadyInDurableEntries([{ id: 1, model: orphanFirst }], current),
		false,
		"a result earlier than its call in a compound entry does not enter the context",
	);
	const replacedSeparator = [
		{ id: 4, edits: [{ target: 2, action: "replace", messages: assistant.model }] },
		{ ...result, id: 3 },
		{ id: 2, model: [{ role: "user" }] },
		assistant,
	];
	assert.equal(
		inventoryAlreadyInDurableEntries(replacedSeparator, current),
		false,
		"a replacement between the call and result can change their pairing",
	);
	const recent: DurableEntry[] = [];
	for (let index = 0; index < MAX_INSPECTED_DURABLE_ENTRIES; index++) recent.push({ id: index + 3 });
	recent.push(...durablePair(current));
	assert.equal(
		inventoryAlreadyInDurableEntries(recent, current),
		false,
		"a paired result beyond the recent-entry bound is uncertain evidence",
	);
});

test("a repeat needs the same enumerated resources, not only the same body", () => {
	const body = "# Inventory\n[Example](principle-example.md)\n";
	const listed = { ...page(body), resources: ["example"] };
	const relisted = { ...page(body), resources: ["example", "governance"] };
	assert.equal(inventoryAlreadyInDurableEntries(durablePair(listed), listed), true);
	assert.equal(inventoryAlreadyInDurableEntries(durablePair(listed), relisted), false);
	assert.equal(inventoryAlreadyInOrdinaryContext(ancestry(ordinaryPair(listed).entries, "result"), relisted), false);
});

test("a repeat is a short plain receipt with no source extent or resource list", () => {
	const current = page("# Inventory\n[Example](principle-example.md)\n");
	assert.equal(isDefaultInventoryRequest({}), true);
	assert.equal(isDefaultInventoryRequest({ draft: "proposal" }), true);
	assert.equal(isDefaultInventoryRequest({ resource: "inventory" }), false);
	assert.equal(isDefaultInventoryRequest({ offset: 0 }), false);
	assert.equal(isDefaultInventoryRequest({ referenceBodyDigest: "a".repeat(64) }), false);
	const receipt = repeatInventoryReceipt(current);
	assert.match(receipt, new RegExp(current.referenceBodyDigest));
	assert.ok(receipt.includes('{"resource":"inventory"}'), "the receipt names the explicit full read");
	assert.ok(!receipt.includes("principle-example.md"), "the receipt omits the resource list");
	assert.ok(!receipt.includes('"schema":"pillars-source"'), "the receipt is not a source page");
	assert.ok(Buffer.byteLength(receipt) < 1024, "the receipt stays short");
	assert.deepEqual(repeatInventoryDetails(current), {
		resource: "inventory",
		referenceBodyDigest: current.referenceBodyDigest,
		bodyBytes: current.bodyBytes,
	});
});

test("inventory rows quote the source index statements with canonical titles and types", async () => {
	const catalog = {
		resources: [
			{ resourceClass: "inventory" as const, resourceId: "inventory", path: "README.md" },
			{ resourceClass: "governance" as const, resourceId: "governance", path: "GOVERNANCE.md" },
			{ resourceClass: "entry" as const, resourceId: "pattern-frame-inspection", path: "pattern.md" },
		],
	};
	const pages: AccessPage[] = [
		{
			schema: "pillars-source",
			resource: "inventory",
			referenceBodyDigest: digest,
			bodyBytes: 200,
			offset: 0,
			endOffset: 40,
			nextOffset: 40,
			text: "### Patterns\n\n| Pattern | Structure |\n|---|---|\n",
		},
		{
			schema: "pillars-source",
			resource: "inventory",
			referenceBodyDigest: digest,
			bodyBytes: 200,
			offset: 40,
			endOffset: 200,
			text: "| [Frame Inspection](pattern-frame-inspection.md) | At an option set, name the frame. |\n",
		},
	];
	const requests: unknown[] = [];
	const read: SourceReader = async (request) => {
		requests.push(request);
		const next = pages.shift();
		assert.ok(next);
		return next;
	};
	assert.deepEqual(await browserEntries(catalog, read), [
		{ resource: "inventory", title: "Pillars", type: "inventory", index: "" },
		{ resource: "governance", title: "Pillars Governance", type: "governance", index: "" },
		{
			resource: "pattern-frame-inspection",
			title: "Frame Inspection",
			type: "pattern",
			index: "At an option set, name the frame.",
		},
	]);
	assert.deepEqual(
		requests,
		[{ resource: "inventory" }, { resource: "inventory", offset: 40, referenceBodyDigest: digest }],
		"every page of the inventory binds the first page's digest",
	);
});
