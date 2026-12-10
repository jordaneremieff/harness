import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import stashExtension from "./index.ts";

type Tool = {
	name: string;
	exposure?: string;
	execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }>;
};

test("writes, lists, picks up and closes a handover with its operator source", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "stash-ordinary-"));
	const saved = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = root;
	delete process.env.PI_HARNESS_FILE;
	delete process.env.PI_STASH_DIR;
	t.after(async () => {
		process.env = saved;
		await rm(root, { recursive: true, force: true });
	});
	const events = createEventBus();
	const tools = new Map<string, Tool>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const sent: [string, unknown][] = [];
	const notices: string[] = [];
	const emitted: [string, unknown][] = [];
	const sessionId = randomUUID();
	const snapshotId = randomUUID();
	events.on("harness:handover-capture", (value) => {
		const capture = value as { sessionId: string; accept: (source: unknown) => void };
		capture.accept({ sessionId: capture.sessionId, snapshotId });
	});
	for (const channel of ["harness:handover-pickup", "harness:work-reference"])
		events.on(channel, (value) => emitted.push([channel, value]));
	const pi = {
		events,
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, command.handler),
		sendUserMessage: (text: string, options?: unknown) => sent.push([text, options]),
		getSettings: () => ({}),
	};
	const ctx = {
		cwd: root,
		hasUI: true,
		isIdle: () => true,
		sessionManager: { getSessionId: () => sessionId },
		ui: { notify: (text: string) => notices.push(text) },
	};
	stashExtension(pi as never);
	assert.deepEqual(
		[...tools.values()].map((tool) => `${tool.name}:${tool.exposure ?? "direct"}`),
		["stash_write:direct", "stash_list:deferred", "stash_read:deferred", "stash_complete:deferred"],
	);
	const call = async (name: string, input: unknown) =>
		(await tools.get(name)?.execute("id", input, undefined, undefined, ctx))?.content[0].text ?? "";

	const written = await call("stash_write", { title: "Plan", summary: "Where it stands.", nextActions: ["Next."] });
	const id = /Handover saved: (\S+)/.exec(written)?.[1] ?? "";
	assert.match(id, /-plan$/);
	assert.doesNotMatch(written, /No operator source receipt/);
	await call("stash_write", { title: "Working notes", summary: "Provisional.", checkpoint: true });
	assert.match(await call("stash_list", {}), /\[open\] Plan/);
	assert.match(await call("stash_list", { collection: "checkpoints" }), /Working notes/);
	assert.match(await call("stash_read", { id }), /## Next actions\n\n- Next\./);

	await commands.get("stash")?.(`get ${id} Prefer the short path.`, ctx);
	assert.equal(sent.length, 1);
	const [message] = sent[0];
	assert.match(message, /^Operator note for this pickup[^\n]*\nPrefer the short path\./);
	assert.match(message, new RegExp(`Verified operator source: sessionId ${sessionId}, snapshotId ${snapshotId}`));
	assert.match(await call("stash_list", {}), /\[active\] Plan/);
	assert.deepEqual(emitted.find(([channel]) => channel === "harness:handover-pickup")?.[1], {
		version: 1,
		sessionId,
		handoverId: id,
		operatorSource: { sessionId, snapshotId },
	});
	assert.equal(emitted.filter(([channel]) => channel === "harness:work-reference").length, 3);

	assert.match(await call("stash_complete", { id, outcome: "Shipped." }), /Closed/);
	await commands.get("stash")?.(`get ${id}`, ctx);
	assert.match(notices.at(-1) ?? "", /is closed/);
});
