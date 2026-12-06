import assert from "node:assert/strict";
import { it } from "node:test";
import { fitStorageStatusPage } from "./storage-page-fit.ts";
import { storageStatusCoverage, storageStatusPageInput, type StorageStatusPageInput } from "./storage-status.ts";

const storageId = "01234567-0123-4123-8123-0123456789ab";
type ScanInput = StorageStatusPageInput & { readonly limit: number };

/** A storage of `size` conversations whose scan pages carry the same coverage as the storage scan. */
function storage(size: number, cold = false) {
	const rows = Array.from({ length: size }, (_, index) => ({
		identity: index === 0 ? storageId : `${storageId}:${index + 1}`,
		conversationId: index + 1,
		name: "n",
		busy: false,
		agent: { model: { provider: "test", modelId: "model" }, thinkingLevel: "off" },
		live: null,
		inbox: null,
		submissions: [],
		timers: [],
	}));
	const calls: ScanInput[] = [];
	async function scan(input: ScanInput) {
		calls.push(input);
		const start = Number(input.cursor?.after ?? 0);
		const conversations = rows.slice(start, start + input.limit),
			end = start + conversations.length;
		const coverage = storageStatusCoverage(
			storageId,
			input.limit,
			conversations.length,
			conversations.length,
			end < size ? { after: end } : undefined,
		);
		return { storageId, conversations, coverage, ...(cold ? { live: false } : { pid: 7, inventory: {} }) };
	}
	return { rows, calls, scan };
}

it("reaches every identity of a storage larger than one projected page through the returned cursors", async () => {
	for (const cold of [false, true]) {
		const { rows, calls, scan } = storage(51, cold);
		const identities: string[] = [];
		let input = storageStatusPageInput({ view: "storage-page", storageId });
		for (;;) {
			const request = Object.freeze(input);
			if (request.cursor !== undefined) Object.freeze(request.cursor);
			const start = calls.length;
			const { page, projected } = await fitStorageStatusPage(request.limit, (limit) => scan({ ...request, limit }));
			for (const call of calls.slice(start)) {
				assert.equal(call.cursor, request.cursor);
				assert.equal(Object.hasOwn(call, "cursor"), Object.hasOwn(request, "cursor"));
			}
			assert.ok(projected.format === "compact");
			assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= 16384);
			assert.deepEqual(projected.coverage, page.coverage);
			identities.push(...projected.conversations.map((row) => row.identity));
			if (page.coverage.next === null) {
				assert.deepEqual(projected.coverage, { complete: true, returned: 1, scanned: 1, next: null });
				break;
			}
			const { tool, ...next } = page.coverage.next;
			assert.equal(tool, "agent_status");
			input = storageStatusPageInput(next);
		}
		assert.deepEqual(
			calls.map((call) => call.limit),
			[50, 25, 25, 25],
		);
		assert.deepEqual(
			identities,
			rows.map((row) => row.identity),
		);
		assert.equal(new Set(identities).size, 51);
	}
});

it("scans a malformed storage source once and returns its source refusal", async () => {
	const { calls, scan } = storage(51);
	const { page, projected } = await fitStorageStatusPage(50, async (limit) => ({
		...(await scan({ view: "storage-page", storageId, limit })),
		coverage: undefined,
	}));
	assert.deepEqual(
		calls.map((call) => call.limit),
		[50],
	);
	assert.ok(projected.format === "refused");
	assert.equal(projected.cause, "source");
	assert.equal(page.conversations.length, 50);
});

it("returns the byte-limit refusal of one row that exceeds the page limit", async () => {
	const { calls, scan } = storage(51);
	const wide = async (limit: number) => {
		const page = await scan({ view: "storage-page", storageId, limit });
		return {
			...page,
			conversations: page.conversations.map((row) => ({ ...row, identity: `${row.identity}:${"a".repeat(20000)}` })),
		};
	};
	const { page, projected } = await fitStorageStatusPage(50, wide);
	assert.deepEqual(
		calls.map((call) => call.limit),
		[50, 25, 13, 7, 4, 2, 1],
	);
	assert.ok(projected.format === "refused");
	assert.equal(projected.cause, "byte-limit");
	assert.equal(Object.hasOwn(projected, "coverage"), false);
	assert.equal(page.conversations.length, 1);
	assert.deepEqual(page.coverage.next, {
		tool: "agent_status",
		view: "storage-page",
		storageId,
		cursor: { after: 1 },
		limit: 1,
	});
});
