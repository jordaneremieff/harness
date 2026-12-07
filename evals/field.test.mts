import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, type ToolCall } from "@earendil-works/pi-ai";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import {
	AssistantEntry,
	type Conversation,
	createRegistry,
	type EntryDraft,
	type EntryRecord,
	Harness,
	ResetEntry,
	ToolResultEntry,
	UserEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { sealDigest } from "./digest.mts";
import type { Expectation } from "./expectation.mts";
import { collectField, fieldRows } from "./field.mts";

const stamp = "2026-01-01T00:00:00.000Z";
const period = "2026-01";
const declarations = { marker: "b".repeat(64) };
const [provider, model] = [randomUUID(), randomUUID()];
const text = (value = "") => [{ type: "text" as const, text: value }];
const message = (role: string, data: object) => ({ type: "message", message: { role, ...data } });
const reply = () => message("assistant", { provider, model, content: text(), stopReason: "stop" });
const spec: Expectation = {
	id: "marker",
	extensions: [],
	feature: [],
	topic: "Test marker",
	tools: [],
	examples: [[], []],
	scenario: { kind: "user", text: "Use the marker." },
	control: { kind: "user", text: "Leave the marker unchanged." },
	distractor: { kind: "user", text: "Count the markers." },
	cutRule: "Compare marker calls with and without the rule.",
	field: ({ calls, notice }) => notice === "example.marker" && calls.some((call) => call.name === "mark"),
	check: ({ calls, results }) =>
		calls.some((c) => c.args.flag === true && results.some((r) => r.callId === c.id && !r.error)),
};

const withRoutes: Expectation = { ...spec, alternative: ({ calls }) => calls.some((call) => call.name === "manual") };
function batch(flag: boolean, cost = 0.01, receipt = true, manual = false) {
	const calls = [{ type: "toolCall", name: "mark", id: randomUUID(), arguments: { flag } }];
	if (manual) calls.push({ type: "toolCall", name: "manual", id: randomUUID(), arguments: { flag: false } });
	return [
		{ type: "custom_message", customType: "example.marker", content: "Private fixture", display: true },
		message("assistant", { provider, model, content: calls, stopReason: "toolUse", usage: { cost: { total: cost } } }),
		...(receipt
			? calls.map((call) =>
					message("toolResult", {
						toolName: call.name,
						toolCallId: call.id,
						content: text(),
						isError: false,
					}),
				)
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
	assert.equal(rows[0].routes, null);
	assert.equal(
		fieldRows(await collectField({ ...opts, cohorts: [] }), period, expectations).every((r) => r.population === 0),
		true,
	);
	for (const [feature, manual] of [
		[true, false],
		[false, true],
		[true, true],
	]) {
		await fixture(dir, batch(feature, 0.01, true, manual));
	}
	const local = [withRoutes];
	const routes = await collectField({ ...opts, expectations: local });
	assert.deepEqual(fieldRows(routes, period, local)[0].routes, { feature: 1, "by-hand": 1, mixed: 1, none: 1 });
});

const nativeTime = Date.parse(stamp);
const privateText = "Fictional private native text";
const nativeUser = (kind: string, timestamp = nativeTime): EntryDraft => ({
	kind,
	model: [{ role: "user", content: privateText, timestamp }],
});

function nativeBatch(flag: boolean, resultTime: number | null = nativeTime): EntryDraft[] {
	const call: ToolCall = { type: "toolCall", name: "mark", id: randomUUID(), arguments: { flag, note: privateText } };
	return [
		{
			kind: AssistantEntry.kind,
			model: [
				{
					role: "assistant",
					api: "openai-responses",
					provider,
					model,
					content: [call],
					stopReason: "toolUse",
					timestamp: nativeTime,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.01 },
					},
				},
			],
		},
		{ kind: "example.event", data: { text: privateText } },
		...(resultTime === null
			? []
			: [
					{
						kind: ToolResultEntry.kind,
						model: [
							{
								role: "toolResult" as const,
								toolCallId: call.id,
								toolName: call.name,
								content: text(privateText),
								isError: false,
								timestamp: resultTime,
							},
						],
					},
				]),
	];
}

async function addNative(conversation: Conversation, ...entries: EntryDraft[]) {
	return conversation.commit(async (tx) => {
		let lastId: EntryRecord["id"] | undefined;
		for (const entry of entries) lastId = (await tx.appendEntry(conversation.id, entry)).id;
		if (!lastId) throw new Error();
		return lastId;
	}, context);
}

async function nativeHarness(path: string) {
	return Harness.open(
		await openNodeSqliteStorage(path),
		{ models: createModels(), registry: createRegistry() },
		context,
	);
}

async function filesBefore(dir: string) {
	return Promise.all(
		(await readdir(dir)).sort().map(async (name) => {
			const path = join(dir, name);
			const s = await stat(path, { bigint: true });
			return { name, bytes: await readFile(path), ino: s.ino, mtime: s.mtimeNs, ctime: s.ctimeNs };
		}),
	);
}

test("project committed Durable WAL entries, with no source writes or inherited fork duplicates", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "field-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const store = join(dir, "native");
	await mkdir(store);
	const source = join(store, "native.sqlite");
	const harness = await nativeHarness(source);
	const ownerless = { ownership: { kind: "ownerless" as const } };
	const root = await harness.root(context);
	const other = () => harness.createConversation(ownerless, context);
	try {
		const notice = nativeUser("example.marker");
		const last = await addNative(
			root,
			notice,
			...nativeBatch(false),
			{ kind: ResetEntry.kind, head: "self" },
			notice,
			...nativeBatch(true),
		);
		const fork = await root.fork(last, ownerless, context);
		await addNative(fork, notice, ...nativeBatch(false));
		await addNative(await other(), notice, ...nativeBatch(false));
		await addNative(await other(), notice, ...nativeBatch(true, Date.parse("2026-02-01")));
		await addNative(
			await other(),
			{ ...nativeUser(UserEntry.kind), model: [{ role: "user", content: "example.marker", timestamp: nativeTime }] },
			...nativeBatch(true),
		);
		await addNative(await other(), nativeUser(UserEntry.kind, Date.parse("2025-12-31")), notice, ...nativeBatch(true));
		await fixture(dir, [reply()]);

		const before = await filesBefore(store);
		assert.ok(before.some((file) => file.name === `${basename(source)}-wal` && file.bytes.length > 0));
		const expectations = [spec];
		const options = { source: dir, period, expectations };
		const [row] = fieldRows(await collectField(options), period, expectations);
		assert.equal(row.population, 5);
		assert.deepEqual(row.joint, [1, 0, 0, 1, 0, 0, 1, 0, 0]);
		const digest = await sealDigest(
			{ evidenceRoot: join(dir, "output"), period, commit: "a".repeat(40), expectations, declarations },
			() => collectField(options),
		);
		assert.deepEqual(JSON.parse(digest).rows, [
			{ symbol: spec.id, cohort: "all", events: null, passes: null, costUsd: null },
		]);
		for (const privateValue of [privateText, source, provider, model, "native.sqlite"])
			assert.ok(!digest.includes(privateValue));
		assert.deepEqual(await filesBefore(store), before);
	} finally {
		await harness.close(context);
	}

	await copyFile(source, join(store, "copied.sqlite"));
	const before = await filesBefore(store);
	assert.deepEqual(
		before.map((f) => f.name),
		["copied.sqlite", "native.sqlite"],
	);
	const expectations = [spec];
	const [row] = fieldRows(await collectField({ source: store, period, expectations }), period, expectations);
	assert.equal(row.population, 4);
	assert.deepEqual(row.joint, [1, 0, 0, 1, 0, 0, 1, 0, 0]);
	assert.deepEqual(await filesBefore(store), before);
});

test("refuse an unreadable Durable source instead of releasing an empty count", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "field-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const options = { source: dir, period, expectations: [spec] };
	const path = join(dir, "fiction.sqlite");
	await writeFile(`${path}-wal`, "Orphaned fixture");
	await assert.rejects(collectField(options), { message: "Local field collection did not complete" });
	await rm(`${path}-wal`);
	await writeFile(path, Buffer.alloc(512));
	await assert.rejects(collectField(options), { message: "Local field collection did not complete" });
	await rm(path);
	const harness = await nativeHarness(path);
	await harness.root(context);
	await harness.close(context);
	await writeFile(`${path}-wal`, "Unreadable WAL fixture");
	const badWal = await filesBefore(dir);
	await assert.rejects(collectField(options), { message: "Local field collection did not complete" });
	assert.deepEqual(await filesBefore(dir), badWal);
	await rm(`${path}-wal`);
	await writeFile(`${path}-journal`, "Incomplete fixture");
	const before = await filesBefore(dir);
	await assert.rejects(collectField(options), { message: "Local field collection did not complete" });
	assert.deepEqual(await filesBefore(dir), before);
});

test("suppress complements and cost intersections; seal one result despite neighbour, race or manifest change", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "field-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const files = await Promise.all(
		Array.from({ length: 21 }, (_, i) =>
			fixture(dir, i < 6 ? batch(true, i === 0 ? 0.2 : 0.01) : i < 16 ? batch(false, 0.2) : [reply()]),
		),
	);
	const expectations = [withRoutes];
	const opts = { evidenceRoot: join(dir, "sealed"), period, expectations, commit: "a".repeat(40), declarations };
	const seal = (name: string, selected: string[]) =>
		sealDigest({ ...opts, evidenceRoot: join(dir, name) }, () =>
			collectField({ files: selected, period, expectations }),
		);
	const row = (released: string) => JSON.parse(released).rows[0];
	const first = await seal("sealed", files);
	assert.equal(JSON.parse(first).applicability, "unknown");
	assert.equal(JSON.parse(first).reach, "unknown");
	assert.deepEqual(row(first), { symbol: "marker", cohort: "all", events: "15-24", passes: "5-14", costUsd: null });
	assert.equal(row(await seal("no-complement", files.slice(0, -1))).events, null);
	const supported = files.slice(1);
	const supportedSeal = await seal("supported-costs", supported);
	assert.equal(row(supportedSeal).passes, "5-14");
	assert.deepEqual(row(supportedSeal).costUsd, ["5-14", "5-14"]);
	const neighbour = supported.slice(1);
	assert.equal(row(await seal("neighbour", neighbour)).passes, null);
	assert.equal(await seal("supported-costs", neighbour), supportedSeal);
	const [a, b] = await Promise.all([seal("race", supported), seal("race", neighbour)]);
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
	const { applicability: _, reach: _reach, ...previous } = JSON.parse(first);
	await writeFile(
		join(opts.evidenceRoot, "field-digests", `${period}.json`),
		JSON.stringify({ ...previous, schema: "harness-field-structural-v1" }),
	);
	await assert.rejects(sealDigest(opts, forbidden), /No field digest released/);
	assert.equal(rescans, 0);
});
