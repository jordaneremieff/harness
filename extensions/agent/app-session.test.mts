import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { APP_BOUNDS, appArgv, captureOrigin, openAppPane } from "./app-launch.ts";
import { AppSession, parseAppRequest } from "./app-session.ts";
import type { NewAgentDefaults } from "./new-agent.ts";

const defaults = (cwd: string): NewAgentDefaults => ({
	cwd,
	ownership: "Answers stay in the agent's conversation.",
	presets: [{ name: "worker", model: "codex/sol", thinkingLevel: "high" }],
	preset: "worker",
	models: [{ identity: "codex/sol", levels: ["off", "high"] }],
	checkInMinutes: 0,
	unsupported: ["checkIn"],
});

function session(cwd: string, options: { fail?: () => boolean; undecided?: boolean } = {}) {
	const lines: Array<Record<string, unknown>> = [];
	const created: Array<{ spawn: Record<string, unknown>; requestId: string }> = [];
	const app = new AppSession({
		controller: {
			caller: { id: "owner-session", cwd },
			create: async (input) => {
				created.push({ spawn: { ...input.request.spawn }, requestId: input.requestId });
				if (options.fail?.()) throw new Error("quota wall");
				return { text: "Started a conversation in work.", sessionId: "agent-1" };
			},
		},
		creation: { trustUndecided: () => options.undecided === true },
		defaults: async () => defaults(cwd),
		owner: "owner-session",
		write: (message) => lines.push(message),
	});
	return { app, lines, created };
}

it("the app backend refuses lines that are not a known request, naming the id when it can", () => {
	assert.equal(parseAppRequest("nope"), "The request is not JSON.");
	assert.equal(parseAppRequest('{"op":"init"}'), "The request has no id.");
	assert.equal(parseAppRequest('{"id":2,"op":"spawn"}'), "Unknown operation: spawn");
	assert.deepEqual(parseAppRequest('{"id":2,"op":"init"}'), { id: 2, op: "init" });
});

it("init, preview and start use the New agent checks and keep one request identity until a start succeeds", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "agent-app-"));
	try {
		let fail = true;
		const { app, lines, created } = session(cwd, { fail: () => fail });
		await app.handle('{"id":1,"op":"init"}');
		assert.deepEqual(lines.at(-1), { id: 1, ok: true, result: { defaults: defaults(cwd), owner: "owner-session" } });
		await app.handle(JSON.stringify({ id: 2, op: "preview", values: { handle: "Bad Handle" } }));
		assert.deepEqual(lines.at(-1), {
			id: 2,
			ok: true,
			result: {
				runsAs: "codex/sol · high reasoning · preset worker",
				problem: "Handle: use lowercase letters, digits and single hyphens, starting with a letter.",
			},
		});
		const start = JSON.stringify({ id: 3, op: "start", values: { task: "Plan it", cwd, trust: "ask" } });
		await app.handle(start);
		assert.deepEqual(lines.at(-1), { id: 3, ok: false, error: "quota wall" });
		fail = false;
		await app.handle(start);
		assert.deepEqual(lines.at(-1), {
			id: 3,
			ok: true,
			result: { sessionId: "agent-1", text: "Started a conversation in work." },
		});
		assert.deepEqual(created[0]?.spawn, { prompt: "Plan it" }, "the default directory binds nothing");
		assert.equal(created[0]?.requestId, created[1]?.requestId, "a retry keeps the request identity");
		await app.handle(start);
		assert.notEqual(created[2]?.requestId, created[1]?.requestId, "a new start after success gets a new identity");
		await app.handle(JSON.stringify({ id: 4, op: "start", values: { task: 7 } }));
		assert.deepEqual(lines.at(-1), { id: 4, ok: false, error: "The field task is not text." });
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("start refuses a missing directory and undecided trust before any creation", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "agent-app-"));
	try {
		const { app, lines, created } = session(cwd, { undecided: true });
		await app.handle(JSON.stringify({ id: 1, op: "start", values: { cwd: join(cwd, "missing") } }));
		assert.match(String(lines.at(-1)?.error), /^Not a directory: /u);
		await app.handle(JSON.stringify({ id: 2, op: "start", values: { cwd } }));
		assert.match(String(lines.at(-1)?.error), /no saved trust decision/u);
		await app.handle(JSON.stringify({ id: 3, op: "start", values: { cwd, trust: "no" } }));
		assert.equal(lines.at(-1)?.ok, true, "an explicit trust choice needs no saved decision");
		assert.equal(created.length, 1);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("the app opens as one float over the invoking tab, with Pi's Node running the loaded backend", async () => {
	const argv = appArgv("/apps/AgentApp.app", { owner: "s-1", cwd: "/work", agentDir: "/agent" });
	assert.equal(argv[0], "/apps/AgentApp.app/Contents/MacOS/AgentApp");
	assert.deepEqual(argv.slice(1, 3), ["--node", process.execPath]);
	assert.match(argv[4] ?? "", /extensions\/agent\/app-backend\.ts$/u);
	assert.deepEqual(argv.slice(5), ["--owner", "s-1", "--cwd", "/work", "--agent-dir", "/agent"]);
	const calls: Array<{ verb: string; input?: object }> = [];
	const origin = { version: 1, exact: { blockId: "b" } };
	const helper = async (_program: string, verb: "capture" | "float", input?: object) => {
		calls.push({ verb, ...(input ? { input } : {}) });
		return verb === "capture" ? origin : { outcome: "created", detail: "ok" };
	};
	assert.deepEqual(await captureOrigin(helper), origin);
	assert.equal(
		await captureOrigin(async () => ({ version: 1 })),
		undefined,
		"an origin without an exact block opens nothing",
	);
	assert.deepEqual(await openAppPane({ origin, argv, cwd: "/work" }, helper), { outcome: "created", detail: "ok" });
	assert.deepEqual(calls.at(-1), {
		verb: "float",
		input: { version: 1, origin, argv, cwd: "/work", bounds: APP_BOUNDS, label: "New agent" },
	});
	assert.equal((await openAppPane({ origin, argv, cwd: "/work" }, async () => ({}))).outcome, "uncertain");
});
