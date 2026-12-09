import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { openSplitPane } from "./app-launch.ts";
import { AppViews, VIEW_BASE } from "./app-views.ts";
import { readViewDescriptor, resolveViewEntry } from "./view-descriptor.ts";

const view = { version: 1, title: "Jobs", entry: "./agent-view.ts", export: "agentView", command: "jobs" } as const;

function owner(t: { after(fn: () => void): void }) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-views-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const directory = join(root, "jobs");
	mkdirSync(join(directory, "parts"), { recursive: true });
	writeFileSync(join(directory, "index.ts"), "export default 1;\n");
	writeFileSync(
		join(directory, "agent-view.ts"),
		'import { helper } from "./parts/helper.ts";\nimport type { X } from "./types.ts";\nexport const agentView = (): number => helper(1 as number);\n',
	);
	writeFileSync(join(directory, "parts", "helper.ts"), "export const helper = (value: number): number => value;\n");
	writeFileSync(join(root, "secret.ts"), "export const secret = 1;\n");
	symlinkSync(join(root, "secret.ts"), join(directory, "escape.ts"));
	return { root, source: join(directory, "index.ts") };
}

function views(source: string, origin?: Record<string, unknown>) {
	const calls: Array<{ method: string; input: Record<string, unknown>; options?: unknown }> = [];
	const manager = {
		status: async () => ({
			inventory: {
				contributions: [
					{ name: "jobs", source, commands: [{ name: "jobs", description: "" }], view },
					{ name: "broken", source, commands: [], view: { ...view, entry: "../outside.ts" } },
					{ name: "plain", source, commands: [] },
				],
			},
		}),
		control: async (method: string, input: Record<string, unknown>, _caller: unknown, options?: unknown) => {
			calls.push({ method, input, options });
			return { text: "Jobs snapshot", data: { jobs: [] } };
		},
	};
	return { app: new AppViews({ manager: manager as never, caller: { id: "owner", cwd: "/work" } }, origin), calls };
}

it("descriptors take a short title, an owned entry and an owner command, and nothing else", (t) => {
	const { source } = owner(t);
	assert.deepEqual(readViewDescriptor(view), view);
	for (const bad of [
		{ ...view, version: 2 },
		{ ...view, export: "operatorPanel" },
		{ ...view, title: " Jobs" },
		{ ...view, title: "x".repeat(41) },
		{ ...view, entry: "../x.ts" },
		{ ...view, entry: "/abs.ts" },
		{ ...view, command: "Bad Name" },
		{ ...view, extra: true },
	])
		assert.throws(() => readViewDescriptor(bad), /View/u, JSON.stringify(bad));
	assert.match(resolveViewEntry(source, view), /jobs\/agent-view\.ts$/u);
	assert.throws(() => resolveViewEntry(source, { ...view, entry: "./escape.ts" } as never), /escapes/u);
});

it("lists only admitted views and serves their modules from the owner directory with types erased", async (t) => {
	const { source } = owner(t);
	const { app } = views(source);
	const listed = await app.views("agent-1");
	assert.deepEqual(
		listed.views.map((entry) => [entry.title, entry.contribution]),
		[["Jobs", "jobs"]],
	);
	const [jobs] = listed.views;
	assert.ok(jobs);
	assert.equal(jobs.url, `${VIEW_BASE}${jobs.token}/agent-view.ts`);
	const entry = app.module(`${jobs.token}/agent-view.ts`).text;
	assert.match(entry, /import \{ helper \} from "\.\/parts\/helper\.ts";/u);
	assert.doesNotMatch(entry, /import type|: number/u);
	assert.match(app.module(`${jobs.token}/parts/helper.ts`).text, /export const helper = \(value\s*\)\s*=> value/u);
	for (const path of [
		`${jobs.token}/../secret.ts`,
		`${jobs.token}/escape.ts`,
		`${jobs.token}/.hidden.ts`,
		`${jobs.token}/index.json`,
		"unknown/agent-view.ts",
		jobs.token,
	])
		assert.throws(() => app.module(path), /view module|owner directory/u, path);
});

it("a view's requests go through its owner's command as the operator's, without starting a host", async (t) => {
	const { source } = owner(t);
	const { app, calls } = views(source);
	const [jobs] = (await app.views("agent-1")).views;
	assert.ok(jobs);
	assert.deepEqual(await app.request(jobs.token, { op: "list" }), { text: "Jobs snapshot", data: { jobs: [] } });
	const [call] = calls;
	assert.equal(call?.method, "command");
	assert.deepEqual(
		{ ...call?.input, invocationId: "x" },
		{
			sessionId: "agent-1",
			name: "jobs",
			data: { op: "list" },
			origin: "operator",
			invocationId: "x",
		},
	);
	assert.deepEqual(call?.options, { launch: false });
	await assert.rejects(app.request("unknown", {}), /not registered/u);
});

it("a host that is not running advertises no views", async () => {
	const app = new AppViews({
		manager: { status: async () => ({ conversation: {} }) } as never,
		caller: { id: "o", cwd: "/" },
	});
	assert.deepEqual(await app.views("agent-1"), {
		views: [],
		note: "The agent's host is not running, so it shows no extension views.",
	});
});

it("a pane opens only beside the Pi pane that opened the app, to its left at half its width", async (t) => {
	const { source } = owner(t);
	const { app } = views(source);
	const [jobs] = (await app.views("agent-1")).views;
	assert.ok(jobs);
	const outcome = await app.openPane(jobs.token, ["/app", "--pane"]);
	assert.equal(outcome.opened, false);
	assert.match(outcome.text, /no Rex pane to open beside/u);
	await assert.rejects(app.openPane(jobs.token, []), /list of arguments/u);
	const inputs: unknown[] = [];
	const result = await openSplitPane(
		{ origin: { version: 1 }, argv: ["/app"], cwd: "/work" },
		async (_program, verb, input) => {
			inputs.push([verb, input]);
			return { outcome: "created", detail: "placed" };
		},
	);
	assert.deepEqual(result, { outcome: "created", detail: "placed" });
	assert.deepEqual(inputs, [
		[
			"split",
			{ version: 1, origin: { version: 1 }, argv: ["/app"], cwd: "/work", placement: { side: "left", share: 0.5 } },
		],
	]);
	assert.equal(
		(await openSplitPane({ origin: {}, argv: ["/app"], cwd: "/" }, async () => ({ nonsense: true }))).outcome,
		"uncertain",
	);
});
