import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { sealDigest } from "./digest.mts";
import { defineExpectations, type Choice, type Cue, type Expectation } from "./expectation.mts";
import { collectField, fieldData, type FieldReport, readOrdinaryWindows, scoreFieldWindow } from "./field.mts";

const period = "2026-01";
const stamp = "2026-01-15T00:00:00.000Z";
const use = { name: "note", args: {} };
const choices = (calls: Choice["calls"], text = "") => ({ calls, complete: true, results: [], text });
const opportunity = (text: string): Cue => ({ kind: "user", text });
const expectation = defineExpectations([
	{
		id: "note-use",
		extensions: [],
		feature: [{ tool: "note" }],
		seed: { situation: "act", control: "abstain", tools: [] },
		opportunity: (c) =>
			c.kind === "user" && c.text === "act" ? "act" : c.kind === "user" && c.text === "abstain" ? "abstain" : null,
		expect: (c) => c.calls.some((call) => call.name === "note"),
		outcome: (c) => (c.text === "done" ? true : c.text === "missed" ? false : null),
		controls: {
			success: { cue: opportunity("act"), choice: choices([use], "done"), need: "act", use: true, pass: true },
			failure: { cue: opportunity("act"), choice: choices([], "missed"), need: "act", use: false, pass: false },
			alternative: { cue: opportunity("act"), choice: choices([]), need: "act", use: false, pass: null },
			noFeature: { cue: opportunity("abstain"), choice: choices([]), need: "abstain", use: false, pass: null },
		},
	},
]);

type Row = Record<string, unknown>;
const message = (role: string, fields: Row) => ({
	type: "message",
	message: { role, timestamp: Date.parse(stamp), ...fields },
});
const user = (content: string) => message("user", { content });
const system = message("system", {
	sections: { prompt: "synthetic prompt" },
	content: "",
	toolsAdded: [{ name: "note", description: "fixture", parameters: {} }],
});
const block = (text: string) => ({ type: "text", text });
const model = (text: string, dollar?: number, content: unknown[] = [block(text)], stopReason = "stop") =>
	message("assistant", {
		provider: "openai-codex",
		model: "gpt-synthetic",
		api: "openai-codex-responses",
		stopReason,
		content,
		usage: dollar === undefined ? undefined : { cost: { total: dollar } },
	});
const call = () =>
	model("", 0.005, [{ type: "toolCall", id: "synthetic-call", name: "note", arguments: {} }], "toolUse");
const result = message("toolResult", {
	toolCallId: "synthetic-call",
	toolName: "note",
	isError: false,
	content: [block("fixture receipt, not a downstream turn")],
});

async function workspace(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "eval-field-synthetic-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function fixture(dir: string, name: string, rows: Row[], options: { header?: Row; tail?: string } = {}) {
	const path = join(dir, `${name}.jsonl`);
	const header = {
		type: "session",
		version: 3,
		id: `fixture-${name}`,
		timestamp: stamp,
		cwd: "/synthetic-private-workdir",
		...options.header,
	};
	const records = rows.map((row, i) => ({
		id: String(i + 1),
		parentId: i === 0 ? null : String(i),
		timestamp: stamp,
		...row,
	}));
	const lines = [header, ...records].map((row) => JSON.stringify(row)).join("\n");
	await writeFile(path, `${lines}\n${options.tail ?? ""}`, { mode: 0o600 });
	return path;
}

function localRow(report: FieldReport) {
	const row = fieldData(report).rows.find(({ family }) => family === "gpt");
	assert.ok(row);
	return row;
}

test("use the reopened ancestry and preserve causal tool chains with typed private prefixes", async (t) => {
	const dir = await workspace(t);
	const active = await fixture(
		dir,
		"active",
		[
			system,
			user("abandoned"),
			model("old"),
			{ ...user("act"), parentId: "1" },
			{ type: "custom_message", customType: "synthetic.guidance", content: "An attached note", display: true },
			call(),
			result,
			model("done", 0.005),
			user("abstain"),
			model("skip"),
			user("no reply"),
		],
		{ tail: '{"type":' },
	);
	const w = await readOrdinaryWindows(active, period);
	assert.deepEqual(
		w.map(({ cue }) => cue.kind),
		["user", "tool", "user"],
	);
	assert.deepEqual(w[0].cue.tools, ["note"]);
	assert.equal(w[0].choice.complete, true);
	assert.equal(w[0].cost, 0.01);
	assert.deepEqual(w[0].choice.calls, [{ ...use, id: "synthetic-call", batch: 0 }]);
	assert.equal(w[0].choice.results[0].callId, "synthetic-call");
	assert.deepEqual(
		w[0].prefix()?.messages.map((m) => m.role),
		["system", "user", "custom"],
	);
	assert.deepEqual(
		w[1].prefix()?.messages.map((m) => m.role),
		["system", "user", "custom", "assistant", "toolResult"],
	);
	assert.deepEqual(w[1].choice.calls, []);
	assert.equal(w[1].choice.text, "done");
	assert.equal(w[2].choice.text, "skip");
	const needNotice: Expectation = {
		...expectation[0],
		feature: [{ notice: "synthetic.marker" }],
		opportunity: () => "act",
	};
	assert.equal(scoreFieldWindow(needNotice, w[0]).need, null);
	const withNotice = await fixture(dir, "with-notice", [
		system,
		user("act"),
		call(),
		result,
		{ type: "custom_message", customType: "synthetic.marker", content: "Outside event", display: true },
		model("done"),
	]);
	const notice = (await readOrdinaryWindows(withNotice, period)).at(-1);
	assert.equal(notice?.cue.kind, "notice");
	assert.equal(notice.cue.task, "act");
	assert.equal(scoreFieldWindow(needNotice, notice).need, "act");
});

test("distinguish abstention, missing action, uncertain response, unknown availability and invalid sources", async (t) => {
	const dir = await workspace(t);
	const group = join(dir, "ordinary");
	await mkdir(group);
	const complete = await fixture(group, "complete", [
		system,
		user("act"),
		model("missed"),
		user("act"),
		call(),
		result,
		model("done"),
	]);
	const abstains = await fixture(group, "abstain", [system, user("abstain"), model("skip")]);
	const incomplete = await fixture(group, "incomplete", [system, user("act"), call()]);
	const unrecorded = await fixture(group, "unrecorded", [user("act"), model("unknown")]);
	await fixture(group, "missing-parent", [{ ...user("act"), parentId: "missing" }, model("done")]);
	await fixture(group, "fork", [user("act"), model("done")], { header: { parentSession: "/synthetic-parent" } });
	await fixture(group, "older", [], { header: { timestamp: "2025-12-01T00:00:00Z" } });
	await fixture(group, "foreign", [
		user("act"),
		message("assistant", { provider: "fixture", model: "private-model-label", stopReason: "stop", content: [] }),
	]);
	const report = await collectField({ source: dir, period, expectations: expectation });
	assert.deepEqual(report.coverage, {
		selected: 8,
		outside: 1,
		invalid: 2,
		unreadable: 0,
		limit: 0,
		duplicate: 0,
		unknownFamily: 1,
		windows: 7,
		discoveryLimited: false,
	});
	const row = localRow(report);
	assert.equal(row.population, 4);
	assert.equal(row.opportunities, 3);
	assert.equal(row.uses, 0);
	assert.equal(row.nonUses, 2);
	assert.equal(row.passes, 0);
	assert.equal(row.failures, 1);
	assert.equal(row.available, 3);
	assert.equal(row.availabilityUnknown, 1);
	assert.equal((await readOrdinaryWindows(incomplete, period))[0].choice.complete, false);
	assert.equal((await readOrdinaryWindows(unrecorded, period))[0].prefix(), null);
	assert.equal(
		localRow(await collectField({ files: [complete, abstains, complete], period, expectations: expectation }))
			.population,
		2,
	);
});

async function digestFixtures(
	dir: string,
	n: number,
	stats: (i: number) => { used: boolean; passed: boolean; cost?: number },
) {
	const files: string[] = [];
	for (let i = 0; i < n + 5; i++) {
		const { used, passed, cost } = stats(i);
		files.push(
			await fixture(dir, `distinct-${i}`, [
				system,
				user(i < n ? "act" : "abstain"),
				...(used ? [call(), result] : []),
				model(passed ? "done" : "missed", cost),
			]),
		);
	}
	return files;
}

const trusted = (evidenceRoot: string, expectations: readonly Expectation[] = expectation) => ({
	period,
	commit: "a".repeat(40),
	evidenceRoot,
	expectations,
});
function digestRow(text: string, symbol = "note-use") {
	const found = JSON.parse(text).rows.find((row: Row) => row.family === "gpt" && row.symbol === symbol);
	assert.ok(found);
	return found;
}

test("seal one canonical release even when a neighbour crosses a disclosure threshold", async (t) => {
	const dir = await workspace(t);
	const files = await digestFixtures(dir, 10, (i) => ({ used: i < 5, passed: i < 5 }));
	const root = join(dir, "release");
	const opts = trusted(root);
	const baseline = await sealDigest(opts, () => collectField({ ...opts, files }));
	assert.equal(digestRow(baseline).uses, "5-14");
	assert.equal(digestRow(baseline).opportunities, "5-14");
	const crossingCheck = await sealDigest(trusted(join(dir, "synthetic-separate-store")), () =>
		collectField({ ...opts, files: files.slice(1) }),
	);
	assert.equal(digestRow(crossingCheck).uses, null);
	const repeat = await sealDigest({ ...opts, commit: "b".repeat(40) }, () => {
		throw new Error("must not rescan the neighbouring selection");
	});
	assert.equal(repeat, baseline);
	const withoutComplement = await sealDigest(trusted(join(dir, "no-complement")), () =>
		collectField({ ...opts, files: files.slice(0, -1) }),
	);
	assert.equal(digestRow(withoutComplement).opportunities, null);
	assert.equal(digestRow(withoutComplement).uses, null);
	assert.doesNotMatch(baseline, /distinct-|synthetic-private|openai-codex|gpt-synthetic|fixture receipt/);
	await assert.rejects(
		sealDigest({ ...opts, period: "2099-01" }, () => {
			throw new Error("must not scan an open month");
		}),
		/closed UTC month/,
	);
	await assert.rejects(
		sealDigest(trusted(join(dir, "untrusted")), async () => ({ coverage: {} }) as FieldReport),
		/does not match/,
	);
	const modified = { ...JSON.parse(baseline), extra: "private fixture" };
	await writeFile(join(root, "field-digests", `${period}.json`), JSON.stringify(modified));
	await assert.rejects(
		sealDigest(opts, () => {
			throw new Error("must not replace an invalid seal");
		}),
		/no alternate release/,
	);
});

test("suppress rare and linked cells, allow coarse costs with supported complements", async (t) => {
	const dir = await workspace(t);
	const symbols = [
		...expectation,
		{ ...expectation[0], id: "rare-critical", rareCritical: true },
		{ ...expectation[0], id: "lexical-lead", category: "workaround" as const },
	];
	const files = await digestFixtures(dir, 11, (i) => ({ used: i < 6, passed: i < 5, cost: 0.01 }));
	const opts = trusted(join(dir, "linked"), symbols);
	const text = await sealDigest(opts, () => collectField({ ...opts, files }));
	assert.doesNotMatch(text, /rare-critical/);
	assert.equal(digestRow(text).uses, "5-14");
	assert.equal(digestRow(text).passes, null);
	assert.equal(digestRow(text).costUsd, null);
	assert.equal(digestRow(text, "lexical-lead").candidates, "5-14");

	const regular = join(dir, "coarse");
	await mkdir(regular);
	const bucketFiles = await digestFixtures(regular, 30, (i) => ({
		used: i < 15,
		passed: i < 15,
		cost: [0.001, 0.03, 0.25][Math.floor(i / 5) % 3],
	}));
	const coarse = trusted(join(dir, "coarse-store"));
	const [first, second] = await Promise.all([
		sealDigest(coarse, () => collectField({ ...coarse, files: bucketFiles })),
		sealDigest(coarse, () => collectField({ ...coarse, files: bucketFiles })),
	]);
	assert.equal(first, second);
	assert.deepEqual(digestRow(first).costUsd, {
		"positive-under-0.01": "5-14",
		"0.01-under-0.10": "5-14",
		"0.10-or-more": "5-14",
	});
});
