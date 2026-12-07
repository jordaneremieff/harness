import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { sealDigest } from "./digest.mts";
import type { Expectation } from "./expectation.mts";
import { collectField, fieldRows } from "./field.mts";

const stamp = "2026-01-01T00:00:00.000Z";
const period = "2026-01";
const [provider, model] = [randomUUID(), randomUUID()];
const text = (value = "") => [{ type: "text", text: value }];
const message = (role: string, data: object) => ({ type: "message", message: { role, ...data } });
const reply = () => message("assistant", { provider, model, content: text(), stopReason: "stop" });
const spec: Expectation = {
	id: "marker",
	extensions: [],
	feature: [],
	topic: "Test marker",
	tools: [],
	examples: [[], []],
	scenario: { kind: "user", text: "Sample" },
	control: { kind: "user", text: "Sample" },
	field: ({ calls, notice }) => notice === "example.marker" && calls.some((call) => call.name === "mark"),
	check: ({ calls, results }) =>
		calls.some((c) => c.args.flag === true && results.some((r) => r.callId === c.id && !r.error)),
};

function batch(flag: boolean, cost = 0.01, receipt = true) {
	const call = { type: "toolCall", name: "mark", id: randomUUID(), arguments: { flag } };
	return [
		{ type: "custom_message", customType: "example.marker", content: "Private fixture", display: true },
		message("assistant", { provider, model, content: [call], stopReason: "toolUse", usage: { cost: { total: cost } } }),
		...(receipt
			? [message("toolResult", { toolName: call.name, toolCallId: call.id, content: text(), isError: false })]
			: []),
	];
}

async function fixture(dir: string, rows: object[]) {
	const id = randomUUID();
	const path = join(dir, `${id}.jsonl`);
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: stamp };
	const entries = rows.map((row, i) => ({
		id: String(i + 1),
		parentId: i ? String(i) : null,
		timestamp: stamp,
		...row,
	}));
	await writeFile(path, `${[header, ...entries].map((row) => JSON.stringify(row)).join("\n")}\n`);
	return path;
}

test("use first eligible retained event, with notice provenance, cohort assignment and paired result", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "field-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await fixture(dir, [
		...batch(true),
		{ ...message("user", { content: "example.marker" }), parentId: null },
		...batch(false),
		...batch(true),
	]);
	await fixture(dir, [message("user", { content: "example.marker" }), ...batch(true).slice(1)]);
	await fixture(dir, batch(true, 0.01, false));
	const expectations = [
		spec,
		{ ...spec, id: "omitted", field: undefined },
		{ ...spec, id: "rare", rareCritical: true },
	];
	const opts = { source: dir, period, expectations, cohorts: [{ provider, model, cohort: "a" as const }] };
	const rows = fieldRows(await collectField(opts), period, expectations);
	assert.deepEqual(
		rows.map((r) => [r.symbol, r.cohort, r.population]),
		[
			["marker", "a", 3],
			["marker", "b", 0],
			["marker", "c", 0],
		],
	);
	assert.deepEqual(rows[0].joint, [1, 0, 0, 0, 0, 0, 1, 0, 0]);
	assert.equal(
		fieldRows(await collectField({ ...opts, cohorts: [] }), period, expectations).every((r) => r.population === 0),
		true,
	);
});

test("suppress complements and cost intersections; seal one result despite neighbour, race or manifest change", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "field-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const files = await Promise.all(
		Array.from({ length: 21 }, (_, i) =>
			fixture(dir, i < 6 ? batch(true, i === 0 ? 0.2 : 0.01) : i < 16 ? batch(false, 0.2) : [reply()]),
		),
	);
	const expectations = [spec];
	const opts = { evidenceRoot: join(dir, "sealed"), period, expectations, commit: "a".repeat(40) };
	const seal = (name: string, selected: string[]) =>
		sealDigest({ ...opts, evidenceRoot: join(dir, name) }, () =>
			collectField({ files: selected, period, expectations }),
		);
	const row = (released: string) => JSON.parse(released).rows[0];
	const first = await seal("sealed", files);
	assert.deepEqual(row(first), { symbol: "marker", cohort: "all", events: "15-24", passes: "5-14", costUsd: null });
	assert.equal(row(await seal("no-complement", files.slice(0, -1))).events, null);
	assert.deepEqual(row(await seal("supported-costs", files.slice(1))).costUsd, ["5-14", "5-14"]);
	const neighbour = files.slice(2);
	assert.equal(row(await seal("neighbour", neighbour)).passes, null);
	const [a, b] = await Promise.all([seal("race", files), seal("race", neighbour)]);
	assert.equal(a, b);
	let rescans = 0;
	const forbidden = async () => {
		rescans++;
		throw new Error("Unexpected collection");
	};
	assert.equal(await sealDigest(opts, forbidden), first);
	assert.ok(!first.includes(provider) && !first.includes(model) && !first.includes("Private fixture"));
	await assert.rejects(sealDigest({ ...opts, expectations: [] }, forbidden), /No field digest released/);
	await assert.rejects(sealDigest({ ...opts, period: "2099-01" }, forbidden), /No field digest released/);
	assert.equal(rescans, 0);
});
