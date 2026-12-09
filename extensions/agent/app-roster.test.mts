import assert from "node:assert/strict";
import { it } from "node:test";
import { appAgentRow, AppRoster, type AppRosterView } from "./app-roster.ts";
import type { AgentConversationPage, AgentConversationSummary } from "./dashboard-types.ts";

function row(id: string, patch: Partial<AgentConversationSummary> = {}): AgentConversationSummary {
	return {
		id,
		storageId: id.split(":")[0] ?? id,
		cwd: "/work/harness",
		modifiedAt: 1_000,
		owner: "unknown",
		state: "idle",
		cost: 0,
		partial: false,
		...patch,
	};
}

function page(rows: AgentConversationSummary[], nextCursor: string | null = null): AgentConversationPage {
	return {
		rows,
		observedAt: new Date(0).toISOString(),
		coverage: {
			inventory: {} as never,
			projections: {},
			complete: nextCursor === null,
			storagesVisited: 1,
			skipped: 0,
			omitted: 0,
			nextCursor,
		},
	};
}

const emptyThreads = async () => ({
	items: [],
	sources: [],
	nextCursor: null,
	coverage: { complete: true, visited: 0, omitted: 0 },
});

it("a row carries what the list shows: state, model and level, current work or fault, place and search text", () => {
	const working = appAgentRow(
		row("a", {
			name: "Fix the parser",
			state: "working",
			model: { provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high" },
			currentTool: { name: "bash", argument: '{"command":"npm test"}' },
			openWorkCount: 2,
		}),
		true,
	);
	assert.equal(working.title, "Fix the parser");
	assert.equal(working.stateLabel, "Working");
	assert.equal(working.working, true);
	assert.equal(working.model, "anthropic/claude-opus-5-5");
	assert.equal(working.level, "high");
	assert.equal(working.activity, "bash npm test");
	assert.equal(working.place, "harness");
	assert.equal(working.openWork, 2);
	assert.equal(working.fault, undefined);
	assert.match(working.search, /fix the parser/);
	const failed = appAgentRow(row("b", { state: "failed", error: "429 quota" }), false);
	assert.equal(failed.fault, "429 quota");
	assert.equal(failed.working, false);
	assert.equal(failed.related, false);
});

it("the roster marks the opening session's own agents as related and reads more pages on request", async () => {
	const views: AppRosterView[] = [];
	const lists: Array<string | undefined> = [];
	let notice = () => {};
	const roster = new AppRoster({
		source: {
			list: async (input) => {
				lists.push(input?.cursor);
				return input?.cursor
					? page([row("c", { modifiedAt: 500 })])
					: page([row("own", { creatingOwnerId: "owner", modifiedAt: 2_000 }), row("other")], "next");
			},
			subscribeRoster: (listener) => {
				notice = listener;
				return () => {};
			},
		},
		owner: "owner",
		taskTargets: () => [],
		collaborate: emptyThreads,
		readLineage: async () => undefined,
		emit: (view) => views.push(view),
	});
	const first = await roster.start();
	assert.deepEqual(
		first.rows.map((item) => item.id),
		["own", "other"],
	);
	assert.equal(first.more, true);
	await new Promise((resolve) => setImmediate(resolve));
	const settled = views.at(-1) ?? first;
	assert.equal(settled.related, "ready");
	assert.deepEqual(
		settled.rows.filter((item) => item.related).map((item) => item.id),
		["own"],
	);
	const more = await roster.more();
	assert.deepEqual(
		more.rows.map((item) => item.id),
		["own", "other", "c"],
	);
	assert.equal(more.more, false);
	assert.deepEqual(lists, [undefined, undefined, "next"]);
	assert.equal(roster.listed("c")?.title, "c");
	notice();
	roster.close();
});

it("a failed read names its reason in the view", async () => {
	const roster = new AppRoster({
		source: {
			list: async () => {
				throw new Error("store locked");
			},
			subscribeRoster: () => () => {},
		},
		owner: "owner",
		taskTargets: () => [],
		collaborate: emptyThreads,
		readLineage: async () => undefined,
		emit: () => {},
	});
	const view = await roster.start();
	assert.equal(view.error, "Agents could not be read: store locked");
	assert.deepEqual(view.rows, []);
	roster.close();
});
