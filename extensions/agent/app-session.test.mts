import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it } from "node:test";
import { APP_BOUNDS, appArgv, captureOrigin, forwardedEnvironment, openAppPane } from "./app-launch.ts";
import { appConversation, VIEW_ENTRIES } from "./app-conversation.ts";
import { AppSession, parseAppRequest, RequestLines } from "./app-session.ts";
import type { NewAgentDefaults } from "./new-agent.ts";

const defaults = (cwd: string): NewAgentDefaults => ({
	cwd,
	ownership: "Answers stay in the agent's conversation.",
	labels: [{ name: "sol-high", model: "codex/sol", thinkingLevel: "high" }],
	modelRequired: true,
	models: [{ identity: "codex/sol", levels: ["off", "high"] }],
	checkInMinutes: 0,
	unsupported: ["checkIn"],
});

/** A roster that holds no agents. */
const roster = {
	start: async () => ({ rows: [], more: false, related: "ready" as const }),
	more: async () => ({ rows: [], more: false, related: "ready" as const }),
	listed: () => undefined,
	close() {},
};

function session(cwd: string, options: { fail?: () => boolean; undecided?: boolean } = {}) {
	const lines: Array<Record<string, unknown>> = [];
	const created: Array<{ spawn: Record<string, unknown>; requestId: string }> = [];
	const app = new AppSession({
		controller: {
			caller: { id: "owner-session", cwd },
			admit: async () => ({ raw: {}, text: "admitted" }),
			connect: async () => {},
			source: {} as never,
			manager: {} as never,
			create: async (input) => {
				created.push({ spawn: { ...input.request.spawn }, requestId: input.requestId });
				if (options.fail?.()) throw new Error("quota wall");
				return input.request.spawn.prompt === "Unconfirmed"
					? { text: "Created, first message not confirmed", sessionId: "agent-1" }
					: { text: "Started a conversation in work.", receipt: "admitted", sessionId: "agent-1" };
			},
		},
		creation: { trustUndecided: () => options.undecided === true },
		defaults: async () => defaults(cwd),
		roster,
		controls: {} as never,
		views: {} as never,
		threads: {} as never,
		efforts: {} as never,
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
		assert.deepEqual(lines.at(-1), {
			id: 1,
			ok: true,
			result: { defaults: defaults(cwd), owner: "owner-session", route: { view: "agents" } },
		});
		await app.handle(JSON.stringify({ id: 2, op: "preview", values: { handle: "Bad Handle", label: "sol-high" } }));
		assert.deepEqual(lines.at(-1), {
			id: 2,
			ok: true,
			result: {
				runsAs: "codex/sol · high reasoning · label sol-high",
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
			result: { sessionId: "agent-1", text: `Started in ${basename(cwd)}.` },
		});
		assert.deepEqual(created[0]?.spawn, { prompt: "Plan it" }, "the default directory binds nothing");
		assert.equal(created[0]?.requestId, created[1]?.requestId, "a retry keeps the request identity");
		await app.handle(start);
		assert.notEqual(created[2]?.requestId, created[1]?.requestId, "a new start after success gets a new identity");
		await app.handle(JSON.stringify({ id: 5, op: "start", values: { task: "Unconfirmed" } }));
		assert.equal(
			(lines.at(-1)?.result as { unconfirmed?: boolean } | undefined)?.unconfirmed,
			true,
			"an unadmitted first message is flagged",
		);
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
		assert.match(String(lines.at(-1)?.error), /^Directory: .* is not a directory\.$/u);
		await app.handle(JSON.stringify({ id: 2, op: "start", values: { cwd } }));
		assert.match(String(lines.at(-1)?.error), /^Trust: .*no saved trust decision/u);
		await app.handle(JSON.stringify({ id: 5, op: "preview", values: { cwd } }));
		assert.match(
			String((lines.at(-1)?.result as { problem?: string } | undefined)?.problem),
			/^Trust:/u,
			"preview makes the same checks",
		);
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
	assert.deepEqual(argv.slice(5, 11), ["--owner", "s-1", "--cwd", "/work", "--agent-dir", "/agent"]);
	assert.deepEqual(argv.slice(11), forwardedEnvironment(), "this process's harness settings go with the launch");
	assert.deepEqual(
		forwardedEnvironment({
			PI_HARNESS_FILE: "/h.json",
			PI_AGENT_LABELS: "{}",
			PI_BRAVE_API_KEY: "secret",
			PI_MANAGED_INSTALL_ROOT: "/pi",
			HOME: "/home",
		}),
		["--env", "PI_AGENT_LABELS={}", "--env", "PI_HARNESS_FILE=/h.json", "--env", "PI_MANAGED_INSTALL_ROOT=/pi"],
		"only the harness document, the Agent settings and the Pi install travel; other values stay",
	);
	const calls: Array<{ verb: string; input?: object }> = [];
	const origin = { version: 1, exact: { blockId: "b" } };
	const helper = async (_program: string, verb: "capture" | "float" | "split", input?: object) => {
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
		input: { version: 1, origin, argv, cwd: "/work", bounds: APP_BOUNDS, label: "Agents" },
	});
	assert.equal((await openAppPane({ origin, argv, cwd: "/work" }, async () => ({}))).outcome, "uncertain");
});

it("a conversation becomes bounded plain items: thinking apart, tool calls and results by name, the live tail marked", () => {
	const entries = [
		{ id: "1", kind: "pi.user", model: [{ role: "user", content: "Plan it", timestamp: 0 }] },
		{
			id: "2",
			kind: "pi.assistant",
			model: [
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "private" },
						{ type: "text", text: "Reading." },
						{ type: "toolCall", id: "t", name: "read", arguments: { path: "a.ts" } },
					],
				},
			],
		},
		{
			id: "3",
			kind: "pi.tool-result",
			model: [
				{ role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(900) }], isError: true },
			],
		},
		{ id: "4", kind: "pi.compaction" },
	] as never;
	const conversation = appConversation(
		"agent-1",
		{ entries, nextBefore: null },
		{
			live: [
				{ id: "live", kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "Writ" }] }] },
			],
			status: { busy: true, name: "Planner", agent: { model: { provider: "p", modelId: "m" } }, unplaced: 2 },
		} as never,
		"live",
	);
	assert.deepEqual(
		conversation.items.map((item) => [
			item.role,
			item.name,
			item.text.length > 40 ? item.text.length : item.text,
			item.error,
			item.live,
		]),
		[
			["user", undefined, "Plan it", undefined, undefined],
			["thinking", undefined, "private", undefined, undefined],
			["assistant", undefined, "Reading.", undefined, undefined],
			["tool", "read", '{"path":"a.ts"}', undefined, undefined],
			["result", "read", 600, true, undefined],
			["note", undefined, "Context compacted", undefined, undefined],
			["assistant", undefined, "Writ", undefined, true],
		],
	);
	assert.deepEqual(
		{ ...conversation, items: undefined },
		{
			sessionId: "agent-1",
			items: undefined,
			before: null,
			availability: "live",
			busy: true,
			name: "Planner",
			model: "p/m",
			queued: 2,
		},
	);
	const many = Array.from({ length: VIEW_ENTRIES + 5 }, (_, index) => ({
		id: String(index + 1),
		kind: "pi.user",
		model: [{ role: "user", content: `m${index}` }],
	})) as never;
	const bounded = appConversation("agent-1", { entries: many, nextBefore: null }, undefined, "unavailable");
	assert.equal(bounded.items.length, VIEW_ENTRIES);
	assert.equal(bounded.before, 6, "earlier entries are read from before the first entry shown");
	assert.equal(bounded.items.at(-1)?.text, `m${VIEW_ENTRIES + 4}`);
	const start = appConversation(
		"agent-1",
		{ entries: (many as unknown[]).slice(0, 3) as never, nextBefore: null },
		undefined,
		"unavailable",
	);
	assert.equal(start.before, null, "the start of the conversation leaves nothing to read");
});

it("watch emits the stored transcript, then live changes; send and stop act on the watched agent", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "agent-app-"));
	try {
		const listeners = new Set<() => void>();
		let frame: unknown;
		let availability: string | undefined;
		const calls: unknown[] = [];
		const lines: Array<Record<string, unknown>> = [];
		const app = new AppSession({
			controller: {
				caller: { id: "owner-session", cwd },
				create: async () => ({ text: "" }),
				admit: async (id, text, mode) => {
					calls.push(["admit", id, text, mode]);
					return {};
				},
				connect: async (id) => {
					calls.push(["connect", id]);
				},
				source: {
					select: (id: string) => calls.push(["select", id]),
					subscribe: (listener: () => void) => {
						listeners.add(listener);
						return () => listeners.delete(listener);
					},
					frame: () => frame,
					availability: () => (availability ? { state: availability, at: "" } : undefined),
					snapshot: async () => ({
						entries: [{ id: "1", kind: "pi.user", model: [{ role: "user", content: "stored" }] }],
						partial: false,
						revision: "r",
						nextBefore: null,
					}),
					refresh: (id: string) => calls.push(["refresh", id]),
				} as never,
				manager: {
					control: async (method: string, input: unknown) => calls.push([method, input]),
					snapshot: async (_id: string, params?: { before?: number; limit?: number }) =>
						params?.before
							? {
									entries: [{ id: "0", kind: "pi.user", model: [{ role: "user", content: "older" }] }],
									nextBefore: null,
								}
							: {
									entries: [{ id: "1", kind: "pi.user", model: [{ role: "user", content: "stored" }] }],
									nextBefore: 1,
								},
				} as never,
			},
			creation: { trustUndecided: () => false },
			defaults: async () => defaults(cwd),
			roster,
			controls: {} as never,
			views: {} as never,
			threads: {} as never,
			efforts: {} as never,
			owner: "owner-session",
			write: (message) => lines.push(message),
		});
		await app.handle(JSON.stringify({ id: 1, op: "watch", sessionId: "agent-1" }));
		const events = () =>
			lines.filter((line) => line.event === "conversation") as Array<{
				conversation: { items: Array<{ text: string }> };
			}>;
		assert.deepEqual(
			events()[0]?.conversation.items.map((item) => item.text),
			["stored"],
		);
		frame = {
			entries: [{ id: "2", kind: "pi.user", model: [{ role: "user", content: "live entry" }] }],
			live: [],
			nextBefore: null,
			status: { busy: true },
		};
		availability = "live";
		for (const listener of listeners) listener();
		for (const listener of listeners) listener();
		await new Promise((resolve) => setTimeout(resolve, 250));
		assert.equal(events().length, 2, "changes inside one interval emit once");
		assert.deepEqual(
			events()[1]?.conversation.items.map((item) => item.text),
			["stored", "live entry"],
		);
		await app.handle(JSON.stringify({ id: 2, op: "send", sessionId: "agent-1", text: "more", mode: "steer" }));
		assert.deepEqual(lines.at(-1), {
			id: 2,
			ok: true,
			result: { text: "Correction sent. The agent reads it at its next step." },
		});
		await app.handle(JSON.stringify({ id: 3, op: "send", sessionId: "agent-1", text: "  " }));
		assert.deepEqual(lines.at(-1), { id: 3, ok: false, error: "Write a message first." });
		await app.handle(JSON.stringify({ id: 4, op: "stop", sessionId: "agent-1" }));
		await app.handle(JSON.stringify({ id: 6, op: "reconnect", sessionId: "agent-1" }));
		assert.deepEqual(lines.at(-1), {
			id: 6,
			ok: true,
			result: { text: "Reconnected. Unfinished work resumes; nothing new was sent." },
		});
		await app.handle(JSON.stringify({ id: 7, op: "earlier", sessionId: "agent-1", before: 1 }));
		assert.deepEqual(lines.at(-1), {
			id: 7,
			ok: true,
			result: { items: [{ id: "0:0", role: "user", text: "older", entry: "0" }], before: null },
		});
		await app.handle(JSON.stringify({ id: 8, op: "earlier", sessionId: "agent-1" }));
		assert.deepEqual(lines.at(-1), { id: 8, ok: false, error: "The history position is missing." });
		assert.deepEqual(calls, [
			["select", "agent-1"],
			["admit", "agent-1", "more", "steer"],
			["refresh", "agent-1"],
			["abort", { sessionId: "agent-1" }],
			["connect", "agent-1"],
			["refresh", "agent-1"],
		]);
		await app.handle(JSON.stringify({ id: 5, op: "unwatch" }));
		assert.deepEqual(lines.at(-1), { id: 5, ok: true, result: {} });
		assert.equal(listeners.size, 0, "the page ends the watch when it leaves the conversation");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("request lines end only at newline, so U+2028 and U+2029 inside a JSON string keep the request whole", () => {
	const lines = new RequestLines();
	const request = JSON.stringify({ id: 1, op: "preview", values: { task: "a\u2028b\u2029c" } });
	assert.ok(request.includes("\u2028"), "JSON.stringify leaves the separator raw");
	const half = Math.floor(request.length / 2);
	assert.deepEqual(lines.push(request.slice(0, half)), []);
	assert.deepEqual(lines.push(`${request.slice(half)}\r\n\n{"id":2`), [request]);
	assert.deepEqual(lines.end(), ['{"id":2']);
	assert.equal(parseAppRequest(request) instanceof Object, true);
});

it("a line without an id is refused as an event, so the app can fail its waiting requests", async () => {
	const lines: Array<Record<string, unknown>> = [];
	const app = new AppSession({
		controller: {} as never,
		creation: { trustUndecided: () => false },
		defaults: async () => defaults("/"),
		roster,
		controls: {} as never,
		views: {} as never,
		threads: {} as never,
		efforts: {} as never,
		owner: "o",
		write: (message) => lines.push(message),
	});
	await app.handle('{"op":"pre');
	assert.deepEqual(lines, [{ event: "protocol-error", error: "The request is not JSON." }]);
});

it("agents answers the roster, and roster changes and handed routes reach the page as events", async () => {
	const lines: Array<Record<string, unknown>> = [];
	const view = { rows: [], more: true, related: "reading" as const };
	const app = new AppSession({
		controller: {} as never,
		creation: { trustUndecided: () => false },
		defaults: async () => defaults("/"),
		roster: { ...roster, start: async () => view },
		controls: {} as never,
		views: {} as never,
		threads: {} as never,
		efforts: {} as never,
		owner: "o",
		route: { view: "agent", sessionId: "agent-1" },
		write: (message) => lines.push(message),
	});
	await app.handle(JSON.stringify({ id: 1, op: "agents" }));
	assert.deepEqual(lines.at(-1), { id: 1, ok: true, result: view });
	await app.handle(JSON.stringify({ id: 2, op: "init" }));
	const init = lines.at(-1) as { result: { route?: unknown } };
	assert.deepEqual(init.result.route, { view: "agent", sessionId: "agent-1" });
	app.roster(view);
	app.route({ view: "new" });
	assert.deepEqual(lines.slice(-2), [
		{ event: "agents", agents: view },
		{ event: "route", route: { view: "new" } },
	]);
});
