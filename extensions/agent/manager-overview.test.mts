import { ProfiledListOutputSchema } from "./profile-discovery.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hostPaths } from "./host-protocol.ts";
import { it } from "node:test";
import { AgentManager } from "./manager.ts";
import { StatusToolOutputSchema, structuredObservation } from "./observation-schema.ts";
import { buildStatusOverview, STATUS_OVERVIEW_BYTE_LIMIT, type StatusOverview } from "./status-overview.ts";

function fixtureRoot(t: { after(fn: () => void): void }): string {
	const root = mkdtempSync(join(tmpdir(), "manager-overview-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function catalogInput(root: string): {
	cwd: string;
	agentDir: string;
	packageDir: string;
	model: { provider: string; modelId: string };
	thinkingLevel: string;
	ownerId: string;
} {
	return {
		cwd: "/work",
		agentDir: join(root, "agent"),
		packageDir: join(root, "package"),
		model: { provider: "test", modelId: "model" },
		thinkingLevel: "off",
		ownerId: "owner-1",
	};
}

it("returns a partial dashboard page with a cursor at the storage bound instead of throwing", async (t) => {
	const root = fixtureRoot(t);
	let observes = 0;
	const manager = new AgentManager({
		root,
		agentDir: join(root, "agent"),
		packageDir: join(root, "package"),
		observe: async () => {
			observes += 1;
			return [];
		},
	});
	t.after(() => manager.close());
	for (let index = 0; index < 321; index++) manager.catalog.create(catalogInput(root));
	const page = await manager.dashboardPage();
	assert.equal(observes, 0, "the board reads catalog metadata, not native host state");
	assert.equal(page.coverage.complete, false, "the output limit excludes one record after the complete scan");
	assert.ok(page.coverage.nextCursor !== null, "the ranked remainder returns a cursor");
	assert.equal(page.coverage.storagesVisited, 321, "the scan ranks every initial record before the output limit");
	assert.equal(page.coverage.inventory?.returned, 320);
	assert.equal(page.coverage.inventory?.remaining, 1);
	assert.equal(page.coverage.inventory?.remainingRows, 1);
	const continuation = await manager.dashboardPage({ cursor: page.coverage.nextCursor ?? undefined });
	assert.equal(continuation.rows.length, 1);
	assert.equal(continuation.coverage.complete, false, "catalogue exhaustion does not complete unpublished views");
	assert.equal(continuation.coverage.nextCursor, null);
	assert.equal(continuation.coverage.inventory?.remaining, 0, "no catalogue records remain after the continuation");
	assert.equal(continuation.coverage.skipped, 1, "the remaining record has no published view");
	assert.equal(
		continuation.rows.some((row) => page.rows.some((previous) => previous.id === row.id)),
		false,
	);
	assert.equal(observes, 0);
	const sampled = structuredObservation(StatusToolOutputSchema, buildStatusOverview(page, [], [])) as StatusOverview;
	assert.equal(sampled.summary.sessions.unavailable, 320);
	assert.equal(sampled.summary.sessions.attention, 0);
	assert.equal(sampled.sessions.length, 5);
	assert.equal(sampled.summary.sessions.summarizedUnavailable, 315);
	assert.equal(sampled.coverage.byteLimitReached, false, "unavailable observations have an intentional bounded sample");
	const byteBoundPage = {
		...page,
		rows: page.rows.map((row) => ({ ...row, name: "😀".repeat(160), health: { lastError: "independent host fault" } })),
	};
	const overview = structuredObservation(
		StatusToolOutputSchema,
		buildStatusOverview(byteBoundPage, [], []),
	) as StatusOverview;
	assert.equal(overview.coverage.byteLimitReached, true, "bounded multibyte names force the status byte limit");
	assert.equal(overview.coverage.complete, false);
	assert.ok(overview.sessions.length < byteBoundPage.rows.length, "the byte bound omits rows from the supplied page");
	const bytes = Buffer.byteLength(JSON.stringify(overview), "utf8");
	assert.equal(overview.coverage.bytes, bytes);
	assert.ok(bytes <= STATUS_OVERVIEW_BYTE_LIMIT);
});

it("keeps unknown host claims visible in roster and overview coverage", async (t) => {
	const root = fixtureRoot(t);
	const manager = new AgentManager({ root, agentDir: root, packageDir: root });
	t.after(() => manager.close());
	const record = manager.catalog.create(catalogInput(root));
	const paths = hostPaths(record);
	mkdirSync(dirname(paths.claim), { recursive: true });
	writeFileSync(paths.claim, "invalid");
	const page = await manager.dashboardPage();
	assert.equal(page.coverage.inventory?.unknownClaims, 1);
	assert.equal(page.coverage.complete, false);
	assert.equal(page.rows[0].owner, "unavailable");
	const overview = structuredObservation(StatusToolOutputSchema, await manager.status()) as StatusOverview;
	assert.equal(overview.coverage.inventory?.unknownClaims, 1);
	assert.ok(overview.coverage.reasons.some((reason) => /live-host priority is not established/u.test(reason)));
});

it("matches a list query against the first message", async (t) => {
	const root = fixtureRoot(t);
	let identity = "";
	const manager = new AgentManager({
		root,
		agentDir: join(root, "agent"),
		packageDir: join(root, "package"),
		observe: async (_metadata, method) =>
			method === "list"
				? { items: [{ conversationId: 1, identity, busy: false, firstMessage: "find the whale" }], next: undefined }
				: [],
	});
	t.after(() => manager.close());
	const record = manager.catalog.create(catalogInput(root));
	identity = `${record.storageId}:1`;
	const found = structuredObservation(ProfiledListOutputSchema, await manager.list({ query: "WHALE" }));
	assert.equal(found.rows.length, 1, "the query matched the retained first message case-insensitively");
	assert.equal(found.rows[0]?.firstMessage, "find the whale");
	assert.equal(found.rows[0]?.sessionId, identity);
	const missing = structuredObservation(ProfiledListOutputSchema, await manager.list({ query: "unicorn" }));
	assert.equal(missing.rows.length, 0);
});

it("shows a cold working publication as interrupted without observation or launch", async (t) => {
	const root = fixtureRoot(t);
	let acquires = 0;
	let observes = 0;
	const manager = new AgentManager({
		root,
		agentDir: join(root, "agent"),
		packageDir: join(root, "package"),
		acquire: async () => {
			acquires += 1;
			throw new Error("the board launched a host");
		},
		observe: async () => {
			observes += 1;
			throw new Error("the board observed native state");
		},
	});
	t.after(() => manager.close());
	const record = manager.catalog.create(catalogInput(root));
	manager.catalog.updateView(record.storageId, {
		updatedAt: new Date().toISOString(),
		rows: [
			{
				id: `${record.storageId}:1`,
				storageId: record.storageId,
				cwd: record.cwd,
				modifiedAt: 1,
				owner: "here",
				state: "working",
				cost: 0,
				partial: false,
			},
		],
		coverage: { complete: true, omitted: 0 },
	});
	const page = await manager.dashboardPage();
	const [interrupted] = page.rows;
	assert.equal(interrupted?.storageId, record.storageId);
	assert.equal(interrupted?.state, "interrupted", "an absent claim interrupts a working row");
	assert.equal(interrupted?.owner, "unknown");
	assert.match(interrupted?.ownerLabel ?? "", /^Host metadata at /u);
	assert.equal(acquires, 0);
	assert.equal(observes, 0);
});
