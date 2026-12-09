import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	type AppRoute,
	claimWindow,
	handRoute,
	parseRoute,
	rememberAgent,
	rememberedAgent,
	windowFiles,
} from "./app-window.ts";

const temporary = () => mkdtempSync(join(tmpdir(), "agent-app-window-"));

it("a route reads only the three known forms", () => {
	assert.deepEqual(parseRoute({ view: "agents" }), { view: "agents" });
	assert.deepEqual(parseRoute({ view: "new", sessionId: "x" }), { view: "new" });
	assert.deepEqual(parseRoute({ view: "agent", sessionId: "s:1" }), { view: "agent", sessionId: "s:1" });
	assert.equal(parseRoute({ view: "agent" }), undefined);
	assert.deepEqual(parseRoute({ view: "threads" }), { view: "threads" });
	assert.deepEqual(parseRoute({ view: "threads", threadId: "t" }), { view: "threads", threadId: "t" });
	assert.equal(parseRoute({ view: "threads", threadId: 4 }), undefined);
	assert.deepEqual(parseRoute({ view: "efforts", threadId: "t" }), { view: "efforts" });
	assert.equal(parseRoute({ view: "effort" }), undefined);
	assert.equal(parseRoute("agents"), undefined);
});

it("each opening session has its own files in the Agent directory's own state", () => {
	const one = windowFiles("/agent", "session-one");
	const two = windowFiles("/agent", "session-two");
	assert.equal(one.directory, "/agent/agent-app-windows");
	assert.notEqual(one.presence, two.presence);
	assert.notEqual(one.route, two.route);
});

it("without a live window the route waits for the window that opens, which takes it once", async (t) => {
	const dir = temporary();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(handRoute(dir, "owner", { view: "new" }), "absent");
	const window = await claimWindow(dir, "owner", () => assert.fail("the first route is not a later route"));
	t.after(() => window.close());
	assert.deepEqual(window.initial, { view: "new" });
	assert.equal(existsSync(windowFiles(dir, "owner").route), false, "the route is taken once");
});

it("a second /agent hands its route to the open window through the directory watch", async (t) => {
	const dir = temporary();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const routes: AppRoute[] = [];
	let arrived = () => {};
	const window = await claimWindow(dir, "owner", (route) => {
		routes.push(route);
		arrived();
	});
	t.after(() => window.close());
	assert.equal(window.initial, undefined);
	const delivered = new Promise<void>((resolve) => {
		arrived = resolve;
	});
	assert.equal(handRoute(dir, "owner", { view: "agent", sessionId: "s:2" }), "handed");
	await delivered;
	assert.deepEqual(routes, [{ view: "agent", sessionId: "s:2" }]);
	assert.equal(handRoute(dir, "other-owner", { view: "agents" }), "absent", "another session's window is not this one");
});

it("a presence file whose process is not alive counts as absent and is removed", async (t) => {
	const dir = temporary();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const window = await claimWindow(dir, "owner", () => {}, 2 ** 31 - 2);
	window.close();
	const files = windowFiles(dir, "owner");
	writeFileSync(files.presence, JSON.stringify({ pid: 2 ** 31 - 2 }));
	assert.equal(handRoute(dir, "owner", { view: "agents" }), "absent");
	assert.equal(existsSync(files.presence), false);
});

it("closing removes the presence file only while it still names this window", async (t) => {
	const dir = temporary();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const files = windowFiles(dir, "owner");
	const first = await claimWindow(dir, "owner", () => {});
	const second = await claimWindow(dir, "owner", () => {}, process.pid + 1);
	first.close();
	assert.equal(JSON.parse(readFileSync(files.presence, "utf8")).pid, process.pid + 1, "a newer window keeps its file");
	second.close();
	assert.equal(existsSync(files.presence), false);
});

it("a session's window remembers the agent it showed last, apart from other sessions", (t) => {
	const dir = temporary();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(rememberedAgent(dir, "owner"), undefined);
	rememberAgent(dir, "owner", "agent-1");
	rememberAgent(dir, "owner", "agent-2");
	rememberAgent(dir, "other", "agent-3");
	assert.equal(rememberedAgent(dir, "owner"), "agent-2");
	assert.equal(rememberedAgent(dir, "other"), "agent-3");
	writeFileSync(windowFiles(dir, "owner").selected, "{not json");
	assert.equal(rememberedAgent(dir, "owner"), undefined);
});
