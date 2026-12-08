import assert from "node:assert/strict";
import { it } from "node:test";
import { createAgentObservationSource, type AgentObservationHost } from "./agent-observation.ts";
import { AgentTasksView } from "./agent-tasks.ts";
import { deferred, theme, turn } from "./dashboard-test-fixture.mts";
import type { TasksFrame } from "./live-frames.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
const frame: TasksFrame = {
	scope: "tasks",
	storageId: "storage",
	revision: 1,
	observedAt: new Date(0).toISOString(),
	coverage: { complete: true, live: true },
	labels: [
		{ conversationId: 1, identity: "storage", name: "Root" },
		{ conversationId: 2, identity: "storage:2", name: "Child" },
	],
	tasks: Array.from({ length: 30 }, (_, index) => ({
		id: index + 1,
		kind: "turn",
		conversationId: 1,
		background: false,
		abortRequested: false,
		status: "running",
		phase: "model",
		waitsOn: [],
		conversations: [2],
	})),
};
it("task counts distinguish pending, partial, complete live, and retained observations", async () => {
	const id = "00000000-0000-4000-8000-000000000001";
	const attachment = deferred<() => void>();
	let publish: Parameters<AgentObservationHost["observeLive"]>[2] | undefined;
	const source = createAgentObservationSource({
		list: async () => assert.fail("Tasks does not read the roster"),
		snapshot: async () => assert.fail("Tasks does not read the transcript"),
		subscribeRoster: () => () => {},
		observeLive: (_id, scope, listener) => {
			assert.equal(scope, "tasks");
			publish = listener;
			return attachment.promise;
		},
	});
	const view = new AgentTasksView({ theme, id, source });
	const shown = () => view.render(100, 5).join("\n");
	const empty = { ...frame, storageId: id, tasks: [] };
	try {
		assert.match(shown(), /TASKS +unread[\s\S]*Reading the live task graph/u);
		await view.refresh();
		assert.match(shown(), /TASKS +observation unavailable[\s\S]*No live task observation is available/u);
		assert.doesNotMatch(shown(), /0 tasks|no live host|No live tasks/u);
		assert.ok(publish);
		publish({ ...empty, coverage: { complete: false, live: true } }, true, "live");
		attachment.resolve(() => {});
		await turn();
		assert.match(shown(), /TASKS +live · partial · 0 shown/u);
		assert.doesNotMatch(shown(), /No live tasks/u);
		publish({ ...empty, revision: 2 }, true, "live");
		await turn();
		assert.match(shown(), /TASKS +live · 0 tasks[\s\S]*No live tasks/u);
		publish({ ...empty, revision: 2 }, false, "retired");
		await turn();
		assert.match(shown(), /TASKS +last observed · 0 tasks[\s\S]*No tasks in the last observation/u);
		assert.doesNotMatch(shown(), /No live tasks|no live host/iu);
		const nonEmpty = { ...empty, revision: 3, tasks: [frame.tasks[0]] };
		publish(nonEmpty, true, "live");
		await turn();
		publish(nonEmpty, false, "retired");
		await turn();
		assert.match(shown(), /TASKS +last observed · 1 task[\s\S]*turn · running/u);
		assert.doesNotMatch(shown(), /no live host/iu);
	} finally {
		view.dispose();
		source.releaseTasks();
	}
});
it("subscription reads do not retry attachments and explicit refresh stops after disposal", async () => {
	let notify = () => {};
	const refreshed: string[] = [];
	let reads = 0;
	const view = new AgentTasksView({
		theme,
		id: "storage:2",
		source: {
			tasks: async () => {
				reads++;
				return frame;
			},
			refreshTasks: (id) => {
				refreshed.push(id);
			},
			subscribe: (listener) => {
				notify = listener;
				return () => {};
			},
		},
	});
	try {
		await turn();
		notify();
		await turn();
		assert.equal(reads, 2);
		assert.deepEqual(refreshed, []);
		await view.refresh();
		assert.deepEqual(refreshed, ["storage:2"]);
		assert.equal(reads, 3);
	} finally {
		view.dispose();
	}
	notify();
	await view.refresh();
	assert.equal(reads, 3);
	assert.deepEqual(refreshed, ["storage:2"]);
});
it("shows sleeping deadlines and blocked task reasons as distinct native states", async () => {
	const tasks: TasksFrame["tasks"] = [
		{ ...frame.tasks[0], status: "sleeping", phase: "wait", until: 5000 },
		{ ...frame.tasks[0], id: 2, blocked: "missing_task" },
	];
	const view = new AgentTasksView({
		theme,
		id: "storage",
		source: { refreshTasks() {}, tasks: async () => ({ ...frame, tasks }) },
	});
	try {
		await view.refresh();
		const text = view.render(140, 10).join("\n");
		assert.match(text, /sleeping until 1970-01-01T00:00:05\.000Z/u);
		assert.match(text, /blocked: missing_task/u);
	} finally {
		view.dispose();
	}
});

for (const [width, height] of [
	[140, 42],
	[80, 21],
]) {
	it(`Tasks shows focus, neighbors and hidden counts at ${width}`, async () => {
		const tasks = Array.from({ length: 100 }, (_, index) => ({
			...frame.tasks[0],
			id: index + 1,
			kind: `task-${index + 1}`,
		}));
		const view = new AgentTasksView({
			theme,
			id: "storage",
			source: { refreshTasks() {}, tasks: async () => ({ ...frame, tasks }) },
		});
		try {
			await view.refresh();
			for (const position of [0, 49, 99]) {
				view.handleInput("\x1b[H");
				for (let step = 0; step < position; step++) view.handleInput("\x1b[B");
				const lines = view.render(width, height);
				const text = lines.join("\n");
				assert.match(text, new RegExp(`› task-${position + 1} ·`));
				if (position > 0) assert.match(text, new RegExp(`task-${position} ·`));
				if (position < 99) assert.match(text, new RegExp(`task-${position + 2} ·`));
				assert.match(text, new RegExp(`\\+${100 - (height - 2)} more`));
				assert.ok(lines.every((line) => visibleWidth(line) <= width));
			}
		} finally {
			view.dispose();
		}
	});
}
it("Tasks selection stays visible under paging and resolves full identities", async () => {
	const choices: string[][] = [];
	const view = new AgentTasksView({
		theme,
		id: "storage",
		source: { refreshTasks() {}, tasks: async () => frame },
		onChooseConversations: (labels) => choices.push(labels.map((label) => label.identity)),
	});
	await view.refresh();
	view.render(80, 10);
	view.handleInput("\x1b[F");
	const screen = view.render(80, 10).join("\n");
	assert.match(screen, /› turn/);
	assert.equal(view.selected()?.row.id, 30);
	view.handleInput("\r");
	assert.deepEqual(choices, [["storage", "storage:2"]]);
	view.dispose();
});
it("task row clicks select the visible row and wheels do not open a conversation", async () => {
	const choices: string[][] = [];
	const view = new AgentTasksView({
		theme,
		id: "storage",
		source: { refreshTasks() {}, tasks: async () => frame },
		onChooseConversations: (labels) => choices.push(labels.map((label) => label.identity)),
	});
	try {
		await view.refresh();
		view.render(80, 10);
		assert.equal(view.clickRow(0), false);
		assert.equal(view.clickRow(9), false);
		assert.equal(view.clickRow(3), true);
		assert.equal(view.selected()?.row.id, 3);
		view.scroll(10);
		view.render(80, 10);
		assert.equal(view.clickRow(1), true);
		assert.equal(view.selected()?.row.id, 9);
		assert.deepEqual(choices, []);
		view.handleInput("\r");
		assert.deepEqual(choices, [["storage", "storage:2"]]);
	} finally {
		view.dispose();
	}
});
it("task clicks reject stale row positions after refresh and error renders", async () => {
	let fail = false;
	let current = frame;
	const view = new AgentTasksView({
		theme,
		id: "storage",
		source: {
			refreshTasks() {},
			tasks: async () => {
				if (fail) throw new Error("offline");
				return current;
			},
		},
	});
	try {
		await view.refresh();
		view.render(80, 10);
		current = { ...frame, tasks: [...frame.tasks].reverse() };
		await view.refresh();
		assert.equal(view.clickRow(1), false);
		view.render(80, 10);
		assert.equal(view.clickRow(1), true);
		fail = true;
		await view.refresh();
		view.render(80, 10);
		assert.equal(view.clickRow(1), false);
		fail = false;
		current = { ...frame, tasks: [] };
		await view.refresh();
		view.render(80, 10);
		assert.equal(view.clickRow(1), false);
	} finally {
		view.dispose();
	}
});
it("an unresolved conversation does not dispatch a numeric ID", async () => {
	const identities: string[] = [];
	const notices: string[] = [];
	const view = new AgentTasksView({
		theme,
		id: "storage",
		source: {
			refreshTasks() {},
			tasks: async () => ({ ...frame, labels: [], tasks: [{ ...frame.tasks[0], conversations: [] }] }),
		},
		onSelectConversation: (id) => identities.push(id),
		onNotice: (text) => notices.push(text),
	});
	await view.refresh();
	view.handleInput("\r");
	assert.deepEqual(identities, []);
	assert.match(notices[0], /no resolved/);
	view.dispose();
});
