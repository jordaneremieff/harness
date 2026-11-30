import assert from "node:assert/strict";
import { test } from "node:test";
import type { JsonValue } from "@earendil-works/chord/json";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { operatorPanel } from "./operator-panel.ts";
import type { PanelSnapshot } from "./panel-protocol.ts";

function fixture() {
	const module = operatorPanel();
	const abort = new AbortController();
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
	const pending: {
		data: JsonValue;
		signal: AbortSignal | undefined;
		reply(data: JsonValue): void;
		fail(message: string): void;
	}[] = [];
	let renders = 0;
	let nested: ReturnType<typeof module.open> | undefined;
	const host = {
		theme,
		signal: abort.signal,
		requestRender: () => renders++,
		push: (open: (host: Omit<Parameters<typeof module.open>[0], "request">) => ReturnType<typeof module.open>) => {
			nested = open(host);
		},
		request: (data: JsonValue, signal?: AbortSignal) =>
			new Promise<{ text: string; data: JsonValue }>((resolve, reject) => {
				pending.push({
					data,
					signal,
					reply: (data) => resolve({ text: "jobs", data }),
					fail: (message) => reject(new Error(message)),
				});
			}),
	};
	assert.equal(pending.length, 0, "loading the module starts no reads");
	const view = module.open(host);
	assert.equal(module.version, 2);
	assert.equal(view.title, "Jobs");
	return { abort, pending, view, renders: () => renders, nested: () => nested };
}

const observedAt = 1_800_000_000_000;
const next = { after: 5, order: "descending" };
const firstPage: PanelSnapshot = {
	observedAt,
	jobs: [
		{
			id: 3,
			state: "Running",
			startedAt: observedAt - 65_000,
			command: "printf \u001b]52;c;clipboard\u0007first\nnext",
		},
		{
			id: 5,
			state: "Failed",
			startedAt: observedAt - 10_000,
			endedAt: observedAt - 8_000,
			command: "build project",
			exitCode: 7,
			cwd: "/work/project",
		},
	],
	next,
};

function pageJob(id: number) {
	const job = firstPage.jobs.find((entry) => entry.id === id);
	assert.ok(job);
	return job;
}

function mouse(type: TuiMouseEvent["type"], x: number, y: number, width: number, height: number): TuiMouseEvent {
	return { type, x, y, width, height, button: "left", screenX: x, screenY: y, shift: false, alt: false, ctrl: false };
}

test("the panel reads list and selected output on demand, cancels stale output reads, and shows bound job details", async () => {
	const { view, pending, nested } = fixture();
	const action = (id: string) => view.actions?.().find((entry) => entry.id === id);
	assert.deepEqual(
		pending.map((entry) => entry.data),
		[{ op: "list" }],
	);
	assert.match(view.render(60, 8).join("\n"), /Reading jobs/u);
	assert.ok(action("refresh")?.disabled);
	action("refresh")?.run();
	assert.equal(pending.length, 1);
	pending[0]?.reply(firstPage);
	await Promise.resolve();
	// Selecting the first job triggers a single output request for job #3.
	assert.deepEqual(pending[1]?.data, { op: "output", id: 3 });
	pending[1]?.reply({
		id: 3,
		job: pageJob(3),
		observedAt,
		available: true,
		source: "live",
		text: "live line 1\nlive line 2\n",
		outputBytes: 24,
		omitted: false,
	});
	await Promise.resolve();
	const wide = view.render(110, 14).join("\n");
	assert.match(wide, /Latest jobs.*More finished jobs/u);
	assert.match(wide, /Running 1m 5s · printf first next/u);
	assert.doesNotMatch(wide, /clipboard|\u001b/u);
	assert.match(wide, /Failed 2s · build project/u);
	assert.match(wide, /Live output · 24 bytes/u);
	assert.match(wide, /live line 2/u);
	assert.equal(view.handleMouse?.(mouse("press", 4, 2, 110, 14)), undefined);
	assert.doesNotMatch(view.render(110, 14).join("\n"), /exit 7/u);
	assert.equal(view.handleMouse?.(mouse("click", 4, 2, 100, 14)), undefined);
	assert.ok(view.handleMouse?.(mouse("click", 4, 2, 110, 14))?.handled);
	assert.deepEqual(pending[2]?.data, { op: "output", id: 5 });
	pending[2]?.reply({
		id: 5,
		job: pageJob(5),
		observedAt,
		available: true,
		source: "completion",
		text: "FAIL src/app.test.ts\n",
		outputBytes: 21,
		omitted: false,
	});
	await Promise.resolve();
	assert.match(view.render(110, 14).join("\n"), /#5 · Failed · 2s · exit 7/u);
	assert.match(view.render(110, 14).join("\n"), /FAIL src\/app\.test\.ts/u);
	// Rapidly moving selection up then back down aborts the superseded output request for job #3.
	assert.equal(view.handleInput("\u001b[A"), true);
	const superseded = pending[3];
	assert.deepEqual(superseded?.data, { op: "output", id: 3 });
	assert.equal(superseded?.signal?.aborted, false);
	assert.match(view.render(110, 14).join("\n"), /#3 · Running/u);
	assert.equal(view.handleInput("\u001b[B"), true);
	assert.equal(superseded?.signal?.aborted, true, "selection change aborts in-flight output request");
	assert.deepEqual(pending[4]?.data, { op: "output", id: 5 });
	pending[4]?.reply({
		id: 5,
		job: pageJob(5),
		observedAt,
		available: true,
		source: "completion",
		text: "FAIL src/app.test.ts\n",
		outputBytes: 21,
		omitted: false,
	});
	await Promise.resolve();
	assert.equal(view.render(35, 4).length, 4);
	assert.equal(view.handleInput("\r"), true);
	const detail = nested();
	assert.ok(detail);
	assert.match(
		detail.render(35, 14).join("\n"),
		/exit 7[\s\S]*build project[\s\S]*\/work\/project[\s\S]*FAIL src\/app\.test\.ts/u,
	);
	detail.dispose?.();
	assert.equal(pending.length, 5, "render and opening detail reuse loaded output without an extra read");
	assert.equal(action("older")?.key, "]");
	action("older")?.run();
	assert.deepEqual(pending[5]?.data, { op: "list", cursor: next });
	pending[5]?.reply({ observedAt, jobs: [{ id: 1, command: "earlier", state: "Succeeded" }] });
	await Promise.resolve();
	assert.deepEqual(pending[6]?.data, { op: "output", id: 1 });
	assert.match(view.render(80, 6).join("\n"), /Older finished jobs[\s\S]*earlier/u);
	assert.equal(action("older"), undefined);
	assert.equal(action("refresh")?.label, "Latest jobs");
	action("refresh")?.run();
	assert.deepEqual(pending[7]?.data, { op: "list" });
	pending[7]?.fail("host disconnected\u001b[31m");
	await Promise.resolve();
	const stale = view.render(80, 6).join("\n");
	assert.match(stale, /Stale snapshot.*host disconnected[\s\S]*earlier/u);
	assert.doesNotMatch(stale, /\u001b/u);
	view.dispose?.();
});

test("cancel stays enabled during pending reads, transitions the row to Stopping, and detail scrolls output", async () => {
	const { view, pending, nested } = fixture();
	const action = (id: string) => view.actions?.().find((entry) => entry.id === id);
	pending[0]?.reply(firstPage);
	await Promise.resolve();
	// Leave the initial output read pending and also trigger a list refresh to prove cancel is never blocked by reads.
	assert.deepEqual(pending[1]?.data, { op: "output", id: 3 });
	action("refresh")?.run();
	assert.deepEqual(pending[2]?.data, { op: "list" });
	const cancel = action("cancel");
	assert.ok(cancel);
	assert.equal(cancel.key, "c");
	assert.equal(cancel.tone, "danger");
	assert.equal(cancel.disabled, undefined, "operator cancel stays reachable while reads are in flight");
	cancel.run();
	assert.deepEqual(pending[3]?.data, { op: "cancel", id: 3 });
	assert.ok(action("cancel")?.disabled, "in-flight cancel disables duplicate cancel");
	pending[3]?.reply({
		observedAt: observedAt + 1000,
		job: { ...firstPage.jobs[0], state: "Stopping" },
	});
	await Promise.resolve();
	assert.match(view.render(110, 10).join("\n"), /Stopping/u);
	assert.ok(action("cancel")?.disabled, "Stopping job disables cancel");

	// Resolve output with many lines and verify Enter detail view scrolls with PageUp/PageDown and refreshes manually.
	const manyLines = `${Array.from({ length: 40 }, (_, i) => `out-${String(i).padStart(2, "0")}`).join("\n")}\n`;
	pending[1]?.reply({
		id: 3,
		job: pageJob(3),
		observedAt,
		available: true,
		source: "live",
		text: manyLines,
		outputBytes: manyLines.length,
		omitted: false,
	});
	await Promise.resolve();
	assert.match(view.render(110, 10).join("\n"), /Stopping/u, "older output cannot undo cancellation");
	assert.equal(view.handleInput("\r"), true);
	const detail = nested();
	assert.ok(detail);
	const bottom = detail.render(50, 8).join("\n");
	assert.match(bottom, /out-39/u);
	assert.equal(detail.handleInput("\u001b[5~"), true);
	const scrolledUp = detail.render(50, 8).join("\n");
	assert.doesNotMatch(scrolledUp, /out-39/u);
	assert.equal(detail.handleInput("\u001b[6~"), true);
	assert.match(detail.render(50, 8).join("\n"), /out-39/u);
	const refreshDetail = detail.actions?.().find((entry) => entry.id === "refresh");
	assert.equal(refreshDetail?.key, "r");
	refreshDetail?.run();
	assert.deepEqual(pending.at(-1)?.data, { op: "output", id: 3 });
	detail.dispose?.();
	view.dispose?.();
});

test("a detail output refresh replaces the running job state with its terminal state", async () => {
	const { view, pending, nested } = fixture();
	try {
		pending[0]?.reply(firstPage);
		await Promise.resolve();
		pending[1]?.reply({
			id: 3,
			job: pageJob(3),
			observedAt,
			available: true,
			source: "live",
			text: "started",
			outputBytes: 7,
			omitted: false,
		});
		await Promise.resolve();
		view.render(65, 10);
		assert.equal(view.handleInput("\r"), true);
		const detail = nested();
		assert.ok(detail);
		assert.ok(detail.actions?.().some((action) => action.id === "cancel"));
		detail
			.actions?.()
			.find((action) => action.id === "refresh")
			?.run();
		assert.deepEqual(pending[2]?.data, { op: "output", id: 3 });
		pending[2]?.reply({
			id: 3,
			job: { ...pageJob(3), state: "Succeeded", exitCode: 0, endedAt: observedAt + 1000 },
			observedAt: observedAt + 1000,
			available: true,
			source: "completion",
			text: "finished",
			outputBytes: 8,
			omitted: false,
		});
		await Promise.resolve();
		assert.match(detail.render(65, 10).join("\n"), /#3 · Succeeded.*exit 0[\s\S]*finished/u);
		assert.equal(
			detail.actions?.().find((action) => action.id === "cancel")?.disabled,
			"Only queued or running jobs can be cancelled.",
		);
	} finally {
		nested()?.dispose?.();
		view.dispose?.();
	}
});

test("empty and unavailable are distinct, and an answer after withdrawal cannot update the panel", async () => {
	const failed = fixture();
	failed.pending[0]?.fail("host unavailable");
	await Promise.resolve();
	assert.match(failed.view.render(60, 4)[0] ?? "", /^Jobs unavailable/u);
	const { view, pending, abort, renders } = fixture();
	pending[0]?.reply({ observedAt, jobs: [] });
	await Promise.resolve();
	assert.match(view.render(60, 4)[0] ?? "", /^No managed jobs for this agent\./u);
	view.actions?.()[0]?.run();
	assert.equal(pending[1]?.signal, abort.signal);
	const beforeClose = renders();
	abort.abort();
	view.dispose?.();
	pending[1]?.reply(firstPage);
	await Promise.resolve();
	assert.equal(renders(), beforeClose);
	view.actions?.()[0]?.run();
	assert.equal(pending.length, 2);
});
