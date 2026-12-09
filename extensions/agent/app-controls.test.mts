import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { AppControls } from "./app-controls.ts";
import { APP_OPERATIONS } from "./app-session.ts";
import { parseRoute } from "./app-window.ts";

type Call = { method: string; input: Record<string, unknown>; options?: { launch?: boolean } };

function controls(answers: Record<string, (input: Record<string, unknown>) => unknown> = {}) {
	const calls: Call[] = [];
	const manager = {
		control: async (
			method: string,
			input: Record<string, unknown>,
			_caller: unknown,
			options?: { launch?: boolean },
		) => {
			calls.push({ method, input, ...(options ? { options } : {}) });
			const answer = answers[method];
			if (!answer) throw new Error(`unexpected ${method}`);
			return answer(input);
		},
	};
	const app = new AppControls({ manager: manager as never, caller: { id: "owner", cwd: "/work" } }, (id) =>
		id === "a" ? "Parser" : id,
	);
	return { app, calls };
}

const profile = (revision: string, role = "") => ({
	identity: "a",
	handle: null,
	name: "Parser",
	role,
	expertise: "",
	revision,
	updatedAt: null,
	updatedBy: null,
	creator: "owner",
	model: { provider: "anthropic", modelId: "opus" },
	thinkingLevel: "high",
	cwd: "/work",
	live: true,
	requests: [],
});

it("refuses a control outside the fixed list before any manager call", async () => {
	const { app, calls } = controls();
	await assert.rejects(app.run("a", "delete", {}), /Unknown control: delete/);
	await assert.rejects(app.run("a", "configure", {}), /Nothing changed/);
	assert.deepEqual(calls, []);
});

it("configures with a label, carries the operator's override for an excluded model and names the outcome", async () => {
	const { app, calls } = controls({ configure: () => ({ outcome: "applied" }) });
	const result = await app.run("a", "configure", { label: "opus-high", model: "x/excluded", override: true });
	assert.equal(result.kind, "success");
	const sent = calls[0]?.input ?? {};
	assert.equal(sent.sessionId, "a");
	assert.equal(sent.label, "opus-high");
	assert.equal(sent.model, "x/excluded");
	assert.match(String(sent.exclusionOverride), /operator chose this model/);
	assert.match(String(sent.requestId), /^app-configure:/);
	const plain = await app.run("a", "configure", { name: "" });
	assert.equal(plain.kind, "success");
	assert.equal("exclusionOverride" in (calls[1]?.input ?? {}), false);
	assert.equal(calls[1]?.input.name, "");
});

it("forks and rewinds from a committed entry and names the new branch", async () => {
	const { app, calls } = controls({
		fork: () => ({ identity: "branch-1", status: { name: "Parser fork" } }),
		rewind: () => ({ identity: "branch-2" }),
	});
	const fork = await app.run("a", "fork", { entryId: "12" });
	assert.equal(fork.sessionId, "branch-1");
	assert.match(fork.text, /Parser fork/);
	await assert.rejects(app.run("a", "fork", { entryId: "12:0" }), /no committed entry/);
	await assert.rejects(app.run("a", "rewind", { entryId: "12", correction: "  " }), /correction/);
	const rewind = await app.run("a", "rewind", { entryId: "12", correction: "Keep the numbering" });
	assert.equal(rewind.sessionId, "branch-2");
	assert.deepEqual(calls.at(-1)?.input, {
		sessionId: "a",
		entryId: "12",
		correction: "Keep the numbering",
		origin: "operator",
	});
});

it("lists native commands only from a running host and never starts one for the list", async () => {
	const running = controls({
		status: () => ({
			inventory: { contributions: [{ commands: [{ name: "jobs", description: "Managed jobs" }] }] },
		}),
	});
	assert.deepEqual(await running.app.commands("a"), [
		{ name: "jobs", description: "Managed jobs" },
		{ name: "reload", description: "Reload host registrations (needs an idle storage)" },
	]);
	assert.deepEqual(running.calls[0]?.options, { launch: false });
	const stopped = controls({
		status: () => {
			throw new Error("not running");
		},
	});
	assert.equal(await stopped.app.commands("a"), undefined);
});

it("runs a command as the operator and keeps its text", async () => {
	const { app, calls } = controls({ command: () => ({ text: "line one\nline two" }) });
	const result = await app.run("a", "command", { name: "jobs", args: "list" });
	assert.deepEqual(result, { text: "line one\nline two", kind: "read" });
	assert.deepEqual(calls[0]?.input, { sessionId: "a", name: "jobs", args: "list", origin: "operator" });
	await assert.rejects(app.run("a", "command", { name: "two words" }), /one command name/);
});

it("schedules, lists and cancels messages through the timer controls", async () => {
	const { app, calls } = controls({
		"timer-schedule": (input) => ({ timerId: 4, deadline: Date.parse(String(input.deliverAt)), status: "pending" }),
		"timer-list": () => ({
			timers: [
				{ timerId: 5, deadline: 20, status: "pending", live: true, mode: "steer", messagePreview: "later" },
				{ timerId: 4, deadline: 10, status: "fired", live: true, mode: "followUp", messagePreview: "sooner" },
			],
		}),
		"timer-cancel": () => ({ timerId: 5, status: "cancelled", outcome: "marked" }),
	});
	const scheduled = await app.run("a", "schedule", {
		message: "Check the build",
		deliverAt: "2030-01-01T00:00:00.000Z",
		mode: "steer",
	});
	assert.equal(scheduled.kind, "success");
	assert.equal(calls[0]?.input.mode, "steer");
	assert.equal(calls[0]?.input.origin, "operator");
	assert.deepEqual(
		(await app.timers("a")).map((timer) => timer.timerId),
		[4, 5],
	);
	assert.equal((await app.run("a", "timer-cancel", { timerId: 5 })).kind, "success");
	await assert.rejects(app.run("a", "timer-cancel", { timerId: "5" }), /Choose a scheduled message/);
});

it("saves a profile against the revision read and answers a conflict with the current profile", async () => {
	const { app, calls } = controls({
		"profile-read": () => profile("r1"),
		"profile-update": (input) =>
			input.expectedRevision === "r1"
				? { outcome: "conflict", deduped: false, profile: profile("r2", "theirs") }
				: { outcome: "applied", deduped: false, profile: profile("r3", "mine") },
	});
	assert.equal((await app.profile("a")).revision, "r1");
	const conflict = await app.saveProfile("a", { expectedRevision: "r1", role: "mine" });
	assert.equal(conflict.outcome, "conflict");
	assert.equal(conflict.profile.role, "theirs");
	const applied = await app.saveProfile("a", { expectedRevision: "r2", role: "mine" });
	assert.equal(applied.outcome, "applied");
	assert.deepEqual(calls.at(-1)?.input, { sessionId: "a", expectedRevision: "r2", role: "mine" });
	await assert.rejects(app.saveProfile("a", { expectedRevision: "r2" }), /Nothing changed/);
});

it("releases through the host and reports a host that stays open", async () => {
	const { app } = controls({ release: () => ({ retiring: false, blockers: ["a job runs"] }) });
	const result = await app.run("a", "release", {});
	assert.equal(result.kind, "warning");
	assert.match(result.text, /stays open: a job runs/);
});

it("routes only the sheets a command may open", () => {
	assert.deepEqual(parseRoute({ view: "agent", sessionId: "a", sheet: "configure" }), {
		view: "agent",
		sessionId: "a",
		sheet: "configure",
	});
	assert.equal(parseRoute({ view: "agent", sessionId: "a", sheet: "release" }), undefined);
});

it("the native page bridge forwards every backend operation", () => {
	const swift = readFileSync(new URL("./native/Sources/AgentAppCore/BackendLines.swift", import.meta.url), "utf8");
	const cases = /enum PageOperation[\s\S]*?\n\}/u.exec(swift)?.[0] ?? "";
	for (const op of APP_OPERATIONS) assert.match(cases, new RegExp(`\\b${op}\\b|"${op}"`, "u"), op);
});
