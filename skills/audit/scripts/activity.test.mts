import assert from "node:assert/strict";
import { appendFile, lstat, mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	captureHooks,
	collect,
	decode,
	defaults,
	parseArgs,
	type Filters,
	type Options,
	type StoreKind,
} from "./activity.mts";

const time = Date.parse("2026-10-20T12:00:00Z");
const hour = 3600000;
const usage = (total: number, cost: number) => ({
	input: 5,
	output: 3,
	cacheRead: 2,
	cacheWrite: 0,
	reasoning: 1,
	totalTokens: total,
	cost: { total: cost },
});
const assistant = (
	at = time,
	calls: Array<{ id: string; name: string; arguments?: unknown }> = [{ id: "outer", name: "codemode" }],
	extra: Record<string, unknown> = {},
) => ({
	role: "assistant",
	provider: "p",
	model: "m",
	timestamp: at,
	content: calls.map((call) => ({ type: "toolCall", ...call })),
	usage: usage(10, 0.125),
	stopReason: "toolUse",
	...extra,
});
const toolResult = (
	toolCallId: string,
	toolName: string,
	isError = false,
	at = time,
	extra: Record<string, unknown> = {},
) => ({ role: "toolResult", toolCallId, toolName, isError, timestamp: at, content: [], ...extra });
const codemode = (ids: unknown[]) =>
	toolResult("outer", "codemode", false, time, {
		details: { calls: ids.map((id, index) => ({ id, name: index % 2 ? "bash" : "read", status: "ok" })) },
	});
let sequence = 0;
const entry = (row: Record<string, unknown>, at = time) =>
	`${JSON.stringify({ id: `e${++sequence}`, timestamp: new Date(at).toISOString(), ...row })}\n`;
const line = (
	message: Record<string, unknown>,
	at = typeof message.timestamp === "number" ? message.timestamp : time,
) => entry({ type: "message", message }, at);

type Fixture = { root: string; o: Options; primary: string; native: string; durable: string };
async function fixture(t: { after: (fn: () => Promise<void>) => void }): Promise<Fixture> {
	const root = await mkdtemp(join(tmpdir(), "audit-activity-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const o: Options = {
		agentDir: root,
		agentSessionsDir: join(root, "agent-sessions"),
		from: time,
		to: time + hour,
		limits: { ...defaults },
	};
	const f = {
		root,
		o,
		primary: join(root, "sessions", "project"),
		native: join(o.agentSessionsDir, "native"),
		durable: join(o.agentSessionsDir, "durable"),
	};
	for (const path of [f.primary, f.native, f.durable]) await mkdir(path, { recursive: true });
	return f;
}
const only = (stores: StoreKind[], extra: Partial<Filters> = {}): Filters => ({
	stores,
	sources: [],
	tools: [],
	models: [],
	...extra,
});
function storage(t: { after: (fn: () => void) => void }, path: string) {
	const db = new DatabaseSync(path);
	t.after(() => {
		if (db.isOpen) db.close();
	});
	db.exec(`PRAGMA journal_mode=WAL;
		CREATE TABLE tasks(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, kind TEXT NOT NULL, record TEXT NOT NULL);
		CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL);
		CREATE TABLE documents(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, retired_at INTEGER, record TEXT NOT NULL);
		CREATE TABLE document_revisions(document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY (document_id, seq))`);
	let id = 0;
	return {
		db,
		task: (record: Record<string, unknown>) => {
			id++;
			db.prepare("INSERT INTO tasks VALUES (?, 1, ?, ?)").run(
				id,
				JSON.stringify(record.kind),
				JSON.stringify({ id, ...record }),
			);
		},
		entry: (kind: string, message: unknown, conversation = 1) => {
			id++;
			db.prepare("INSERT INTO entries VALUES (?, ?, NULL, ?, ?)").run(
				id,
				conversation,
				id,
				JSON.stringify({ kind, model: [message], id }),
			);
			return id;
		},
		raw: (record: Record<string, unknown>, conversation = 1) => {
			id++;
			db.prepare("INSERT INTO entries VALUES (?, ?, NULL, ?, ?)").run(
				id,
				conversation,
				id,
				JSON.stringify({ ...record, id }),
			);
			return id;
		},
		ledger: (owner: number, value: unknown, kind = "base") => {
			id++;
			db.prepare("INSERT INTO documents VALUES (?, ?, NULL, ?)").run(
				id,
				JSON.stringify("pi.usage"),
				JSON.stringify({ owner }),
			);
			db.prepare("INSERT INTO document_revisions VALUES (?, 1, ?, ?)").run(id, kind, JSON.stringify(value));
		},
	};
}
const durableResult = (ids: number[]) => ({ ...codemode(ids) });

test("separates top-level, nested, generation and response units across stores without changing WAL data", async (t) => {
	const f = await fixture(t);
	await writeFile(
		join(f.primary, "primary.jsonl"),
		line(assistant()) + line(codemode(["outer/read/1", "outer/bash/2"])),
	);
	await writeFile(join(f.native, "native.jsonl"), line(assistant()) + line(codemode(["outer/read/1", "outer/bash/2"])));
	const path = join(f.durable, "storage.sqlite");
	const s = storage(t, path);
	s.task({ kind: "pi.generation", startedAt: time });
	s.task({ kind: "pi.tool", startedAt: time, input: { kind: "model" } });
	s.task({ kind: "pi.tool", startedAt: time, input: { kind: "nested" } });
	s.task({ kind: "pi.compaction", startedAt: time });
	s.entry("pi.assistant", assistant());
	s.entry("pi.tool-result", durableResult([1, 2]));
	await writeFile(path.replace(/sqlite$/u, "json"), JSON.stringify({ storageId: "storage" }));
	const before = await readFile(`${path}-wal`);
	const report = await collect(f.o);
	assert.equal(report.total.topLevelToolCalls, 3);
	assert.equal(report.total.responseToolCalls, 3);
	assert.equal(report.total.nestedCodemodeCalls, 6);
	assert.equal(report.total.nestedToolTasks, 1);
	assert.equal(report.total.generationStarts, 1);
	assert.equal(report.total.compactionStarts, 1);
	assert.equal(report.total.modelResponses, 3);
	assert.equal(report.usage.responseOnly.tokens.totalTokens, 30);
	assert.equal(report.usage.responseOnly.cost, 0.375);
	assert.equal(report.modelRequests.exactProviderAttempts, null);
	assert.equal(report.complete, true);
	assert.deepEqual(report.unreadableSources, { files: 0, directories: 0 });
	assert.equal(report.continuation, null);
	assert.deepEqual(await readFile(`${path}-wal`), before);
	for (const store of report.stores) {
		assert.equal(store.coverage.filesRead, 1);
		assert.equal(store.coverage.filesUnreadable, 0);
		assert.deepEqual(store.coverage.capsReached, []);
	}
	assert.equal(report.stores[1].coverage.catalogRead, 1);
	const read = report.tools.rows.find((row) => row.tool === "read");
	assert.deepEqual([read?.nestedCalls, read?.calls], [3, 0]);
	const codemodeRow = report.tools.rows.find((row) => row.tool === "codemode");
	assert.deepEqual([codemodeRow?.calls, codemodeRow?.results], [3, 3]);
	assert.deepEqual(
		codemodeRow?.callRefs.find((ref) => "sessionId" in ref),
		{ sessionId: "storage:1", entryId: 5, at: new Date(time).toISOString() },
	);
	assert.ok(
		codemodeRow?.callRefs.some(
			(ref) =>
				"file" in ref &&
				String(ref.file).endsWith("primary.jsonl") &&
				ref.byte === 0 &&
				typeof ref.entryId === "string",
		),
	);
});

test("reports malformed lines, missing timestamps, window exclusions, and a trailing partial record", async (t) => {
	const f = await fixture(t);
	await writeFile(
		join(f.primary, "sample.jsonl"),
		`invalid\n${JSON.stringify({ type: "message", timestamp: "bad", message: assistant() })}\n${line(assistant(), time + hour)}${line(assistant())}{"type":`,
	);
	const report = await collect({ ...f.o, filters: only(["primary"]) });
	const c = report.stores[0].coverage;
	assert.equal(report.total.modelResponses, 1);
	assert.deepEqual(
		[c.malformedRecords, c.missingTimestamps, c.outsideWindow, c.trailingFragments, c.olderRecordStops],
		[1, 1, 1, 1, 0],
	);
});

test("bounds records, bytes, file discovery and oversized records", async (t) => {
	const f = await fixture(t);
	await writeFile(join(f.primary, "a.jsonl"), line(assistant()).repeat(3));
	await writeFile(join(f.primary, "b.jsonl"), line(assistant()));
	for (const [key, value] of [
		["records", 1],
		["bytes", 4],
		["files", 1],
		["recordBytes", 5],
	] as const) {
		const report = await collect({ ...f.o, filters: only(["primary"]), limits: { ...defaults, [key]: value } });
		const c = report.stores[0].coverage;
		assert.ok(c.capsReached.includes(key), key);
		if (key === "records") assert.equal(c.recordsRead, 1);
		if (key === "bytes") assert.equal(c.bytesRead, 4);
		if (key !== "recordBytes") assert.equal(report.complete, false, key);
		assert.deepEqual(report.unreadableSources, { files: 0, directories: 0 }, key);
	}
});

test("reports unavailable stores, catalogs and corrupt SQLite without treating them as zero coverage", async (t) => {
	const f = await fixture(t);
	await writeFile(join(f.durable, "broken.sqlite"), "broken");
	await writeFile(join(f.durable, "header.sqlite"), "x".repeat(64));
	const journaled = join(f.durable, "journaled.sqlite");
	storage(t, journaled).entry("pi.assistant", assistant());
	await writeFile(`${journaled}-journal`, "pending rollback");
	const report = await collect({ ...f.o, filters: only(["durable"]) });
	assert.equal(report.complete, true);
	assert.deepEqual(report.unreadableSources, { files: 3, directories: 0 });
	assert.equal(report.stores[0].coverage.filesUnreadable, 3);
	assert.equal(report.stores[0].coverage.catalogUnavailable, 3);
	assert.equal(report.stores[0].sources.unreadable, 3);
	assert.equal(report.stores[0].coverage.filesRead, 0);
	assert.equal(report.total.modelResponses, 0);
	const absent = await collect({ ...f.o, agentSessionsDir: join(f.root, "absent"), filters: only(["native"]) });
	assert.equal(absent.stores[0].coverage.storesVisited, 0);
	assert.equal(absent.stores[0].coverage.discoveryComplete, false);
	assert.equal(absent.complete, false);
	assert.deepEqual(absent.unreadableSources, { files: 0, directories: 1 });
});

test("missing usage is unknown and nested duplicates never increase top-level counts", async (t) => {
	const f = await fixture(t);
	const calls = [{ id: "a", name: "read" }, { id: "a", name: "read" }, {}];
	await writeFile(
		join(f.primary, "a.jsonl"),
		line({ role: "assistant", provider: "p", model: "m", content: [] }) +
			line(toolResult("x", "codemode", false, time, { details: { calls } })) +
			line(toolResult("y", "codemode")),
	);
	const report = await collect({ ...f.o, filters: only(["primary"]) });
	assert.equal(report.usage.responseOnly.missing, 1);
	assert.equal(report.usage.responseOnly.records, 0);
	assert.equal(report.total.nestedCodemodeCalls, 1);
	assert.equal(report.total.duplicateNestedCalls, 1);
	assert.equal(report.total.malformedNestedCalls, 1);
	assert.equal(report.total.codemodeResultsWithoutCalls, 1);
	assert.equal(report.total.topLevelToolCalls, 0);
});

test("reaches recent evidence beyond an initial bound and skips files last modified before the window", async (t) => {
	const f = await fixture(t);
	const old = Array.from({ length: 50 }, (_, index) => line(assistant(time - hour - index)))
		.reverse()
		.join("");
	await writeFile(join(f.primary, "long.jsonl"), old + line(assistant(time + 1)));
	await writeFile(join(f.primary, "stale.jsonl"), line(assistant()));
	await utimes(join(f.primary, "stale.jsonl"), new Date(time - hour), new Date(time - hour));
	const s = storage(t, join(f.durable, "big.sqlite"));
	for (let index = 0; index < 50; index++) s.entry("pi.assistant", assistant(time - hour - index));
	s.entry("pi.assistant", assistant(time + 1));
	const report = await collect({ ...f.o, filters: only(["primary", "durable"]), limits: { ...defaults, records: 2 } });
	const [primary, durable] = report.stores;
	assert.equal(primary.units.modelResponses, 1);
	assert.equal(primary.coverage.filesBeforeWindow, 1);
	assert.equal(primary.coverage.olderRecordStops, 1);
	assert.ok(primary.coverage.recordsRead <= 2);
	assert.equal(durable.units.modelResponses, 1);
	assert.equal(durable.coverage.recordsRead, 1);
	assert.equal(durable.coverage.outsideWindow, 50);
	assert.equal(report.complete, true);
});

test("keeps response-only usage apart from other carriers and the lifetime ledger without double counting", async (t) => {
	const f = await fixture(t);
	await writeFile(
		join(f.primary, "a.jsonl"),
		line(assistant(time, [])) +
			entry({ type: "usage", kind: "cache_warm", provider: "p", model: "m", usage: usage(7, 0.0625) }) +
			entry({ type: "compaction", summary: "s", usage: usage(5, 0.03125) }) +
			entry({ type: "branch_summary", summary: "s" }) +
			line(toolResult("t", "tool", false, time, { usage: usage(3, 0.015625) })),
	);
	const s = storage(t, join(f.durable, "store.sqlite"));
	s.entry("pi.assistant", assistant(time, []));
	s.ledger(1, { models: { "p/m": usage(40, 0.5) }, tools: { tool: usage(2, 0.02) } });
	s.ledger(2, { models: {}, tools: {} }, "delta");
	const report = await collect({ ...f.o, filters: only(["primary", "durable"]) });
	const u = report.usage;
	assert.equal(u.responseOnly.records, 2);
	assert.equal(u.responseOnly.cost, 0.25);
	assert.deepEqual(Object.keys(u.otherCarriers).sort(), ["compaction", "toolResults", "usage:cache_warm"]);
	assert.deepEqual(u.withoutUsage, { branchSummary: 1 });
	assert.equal(u.windowedRecorded.records, 5);
	assert.equal(u.windowedRecorded.cost, 0.359375);
	assert.equal(report.models.rows[0].usage.records, 2);
	assert.equal(u.ledger.storages, 1);
	assert.equal(u.ledger.models.rows[0]?.usage.cost, 0.5);
	assert.equal(u.ledger.tools.rows[0]?.key, "tool");
	assert.equal(report.stores[1].coverage.ledgerUnsupported, 1);
	const filtered = await collect({ ...f.o, filters: only(["primary"], { models: ["other/model"] }) });
	assert.equal(filtered.usage.windowedRecorded.records, 0);
	assert.equal(filtered.total.modelResponses, 0);
});

test("counts identical calls and calls after an error per session without emitting arguments", async (t) => {
	const f = await fixture(t);
	const args = { command: "secret-argument-text", flag: true };
	const rows = [
		line(assistant(time, [{ id: "c1", name: "bash", arguments: args }])),
		line(toolResult("c1", "bash", true, time + 1)),
		line(assistant(time + 2, [{ id: "c2", name: "bash", arguments: { flag: args.flag, command: args.command } }])),
		line(toolResult("c2", "bash", false, time + 3)),
		line(
			assistant(time + 4, [
				{ id: "c3", name: "bash", arguments: args },
				{ id: "c4", name: "read", arguments: { path: "x" } },
			]),
		),
		line(toolResult("c3", "bash", false, time + 5)),
	];
	await writeFile(join(f.primary, "a.jsonl"), rows.join(""));
	await writeFile(join(f.primary, "b.jsonl"), rows.slice(0, 2).join(""));
	const report = await collect({ ...f.o, filters: only(["primary"]) });
	const r = report.repetition;
	assert.deepEqual(
		[r.callFingerprints, r.repeatedFingerprints, r.calls, r.repeatedCalls, r.callsAfterError, r.errorResults],
		[3, 1, 3, 2, 2, 1],
	);
	assert.equal(r.callsWithoutResult, 1);
	assert.equal(r.rows[0].tool, "bash");
	assert.ok(r.rows[0].session.endsWith("a.jsonl"));
	assert.equal(r.rows[0].refs.length, 3);
	const bash = report.tools.rows.find((row) => row.tool === "bash");
	assert.deepEqual(
		[bash?.calls, bash?.results, bash?.errorResults, bash?.repeatedCalls, bash?.callsAfterError],
		[4, 4, 2, 2, 2],
	);
	assert.equal(bash?.errorRefs.length, 2);
	assert.ok(!JSON.stringify(report).includes("secret-argument-text"));
	const filtered = await collect({ ...f.o, filters: only(["primary"], { tools: ["read"] }) });
	assert.deepEqual(
		filtered.tools.rows.map((row) => row.tool),
		["read"],
	);
	assert.equal(filtered.repetition.calls, 0);
	const sessions = Object.fromEntries(report.sessions.rows.map((row) => [row.session.split("/").at(-1), row]));
	assert.deepEqual(
		[sessions["a.jsonl"]?.responses, sessions["a.jsonl"]?.toolCalls, sessions["a.jsonl"]?.errorResults],
		[3, 4, 1],
	);
	assert.equal(sessions["a.jsonl"]?.responseCost.cost, 0.375);
	assert.equal(sessions["a.jsonl"]?.first, new Date(time).toISOString());
	assert.equal(sessions["a.jsonl"]?.last, new Date(time + 5).toISOString());
	assert.equal(sessions["a.jsonl"]?.firstRef.byte, 0);
	assert.deepEqual([sessions["b.jsonl"]?.responses, sessions["b.jsonl"]?.errorResults], [1, 1]);
	const one = await collect({ ...f.o, filters: only(["primary"]), limits: { ...defaults, groups: 1 } });
	assert.deepEqual([one.sessions.rows.length, one.sessions.other?.sessions, one.sessions.other?.responses], [1, 1, 1]);
});

async function listing(directory: string) {
	const rows = [];
	for (const name of (await readdir(directory)).sort()) {
		const info = await lstat(join(directory, name), { bigint: true });
		rows.push([name, info.size, info.mtimeNs, info.ctimeNs]);
	}
	return rows;
}
test("reads private copies and leaves the source directory unchanged, with or without WAL companions", async (t) => {
	const f = await fixture(t);
	const closed = join(f.durable, "closed.sqlite");
	const quiet = storage(t, closed);
	quiet.entry("pi.assistant", assistant());
	quiet.db.close();
	const live = storage(t, join(f.durable, "live.sqlite"));
	live.entry("pi.assistant", assistant());
	await writeFile(join(f.durable, "live.json"), JSON.stringify({ storageId: "live" }));
	const names = (await readdir(f.durable)).sort();
	assert.ok(!names.includes("closed.sqlite-wal") && !names.includes("closed.sqlite-shm"));
	assert.ok(names.includes("live.sqlite-wal"));
	const before = await listing(f.durable);
	const scratch = join(f.root, "scratch");
	await mkdir(scratch);
	const inherited = process.env.TMPDIR;
	process.env.TMPDIR = scratch;
	t.after(() => {
		if (inherited === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = inherited;
	});
	const report = await collect({ ...f.o, filters: only(["durable"]) });
	assert.equal(report.total.modelResponses, 2);
	assert.equal(report.stores[0].sources.done, 2);
	assert.deepEqual(await listing(f.durable), before);
	assert.deepEqual(await readdir(scratch), []);
});

test("reports a storage that changes during every copy and counts none of its records", async (t) => {
	const f = await fixture(t);
	const s = storage(t, join(f.durable, "busy.sqlite"));
	s.entry("pi.assistant", assistant());
	let rows = 1;
	const append = () => {
		s.entry("pi.assistant", assistant());
		rows++;
	};
	captureHooks.afterCopy = append;
	t.after(() => {
		captureHooks.afterCopy = undefined;
	});
	const busy = await collect({ ...f.o, filters: only(["durable"]) });
	assert.equal(busy.total.modelResponses, 0);
	assert.equal(busy.stores[0].sources.changed, 1);
	captureHooks.afterCopy = () => {
		append();
		captureHooks.afterCopy = undefined;
	};
	const settled = await collect({ ...f.o, filters: only(["durable"]) });
	assert.equal(settled.total.modelResponses, rows);
	assert.equal(settled.changes.count, 0);
	captureHooks.afterCopy = undefined;
	const small = await collect({ ...f.o, filters: only(["durable"]), limits: { ...defaults, bytes: 1024 } });
	assert.equal(small.stores[0].sources.oversized, 1);
	assert.ok(small.stores[0].coverage.capsReached.includes("bytes"));
});

async function fullFixture(t: Parameters<typeof storage>[0] & { after: (fn: () => Promise<void>) => void }) {
	const f = await fixture(t);
	for (const name of ["a", "b", "c"]) {
		const rows = Array.from({ length: 6 }, (_, index) =>
			[
				line(
					assistant(
						time + index * 10,
						[{ id: `${name}${index}`, name: index % 2 ? "bash" : "read", arguments: { n: index % 3 } }],
						index === 4 ? { stopReason: "error" } : {},
					),
				),
				line(toolResult(`${name}${index}`, index % 2 ? "bash" : "read", index === 1, time + index * 10 + 1)),
			].join(""),
		).join("");
		await writeFile(
			join(name === "c" ? f.native : f.primary, `${name}.jsonl`),
			rows +
				entry({ type: "usage", kind: "cache_warm", provider: "p", model: "m", usage: usage(1, 0.0078125) }, time + 100),
		);
	}
	const s = storage(t, join(f.durable, "store.sqlite"));
	for (let index = 0; index < 6; index++) {
		s.task({ kind: "pi.tool", startedAt: time + index, input: { kind: "model" } });
		s.entry(
			"pi.assistant",
			assistant(time + index, [{ id: `d${index}`, name: "read", arguments: { n: 1 } }]),
			1 + (index % 2),
		);
		s.entry("pi.tool-result", toolResult(`d${index}`, "read", index === 0, time + index), 1 + (index % 2));
	}
	s.ledger(1, { models: { "p/m": usage(40, 0.5) }, tools: {} });
	return { f, s };
}
const comparable = (report: Awaited<ReturnType<typeof collect>>) => ({
	total: report.total,
	sessions: report.sessions,
	tools: report.tools,
	models: report.models,
	usage: report.usage,
	repetition: report.repetition,
	cache: report.cache,
	context: report.context,
	stores: report.stores.map((store) => ({
		units: store.units,
		records: store.coverage.recordsRead,
		outside: store.coverage.outsideWindow,
		sources: store.sources,
	})),
});

test("a resumed collection equals one complete pass", async (t) => {
	const { f } = await fullFixture(t);
	const single = await collect(f.o);
	assert.equal(single.continuation, null);
	let report = await collect({ ...f.o, limits: { ...defaults, records: 3 } });
	const output = join(f.root, "previous.json");
	let runs = 1;
	while (report.continuation !== null) {
		assert.ok(runs++ < 50, "resumption makes progress");
		assert.equal(report.complete, false);
		await writeFile(output, JSON.stringify(report));
		report = await collect({ ...parseArgs(["--resume", output, "--records", "3"]) });
	}
	assert.ok(runs > 3);
	assert.deepEqual(comparable(report), comparable(single));
	assert.equal(report.changes.count, 0);
	assert.equal(report.complete, true);
});

test("a resumed collection keeps its group bound and every cap an earlier run reached", async (t) => {
	const f = await fixture(t);
	await writeFile(join(f.primary, "a.jsonl"), line(assistant()).repeat(3));
	await writeFile(join(f.primary, "big.jsonl"), `${"x".repeat(64)}\n${line(assistant())}`);
	const output = join(f.root, "previous.json");
	let report = await collect({
		...f.o,
		filters: only(["primary"]),
		limits: { ...defaults, records: 1, recordBytes: 32, groups: 1 },
	});
	assert.ok(report.stores[0].coverage.capsReached.includes("records"));
	while (report.continuation !== null) {
		await writeFile(output, JSON.stringify(report));
		report = await collect(parseArgs(["--resume", output, "--records", "1", "--recordBytes", "32"]));
	}
	assert.equal(report.limitsPerStorePerRun.groups, 1);
	assert.ok(report.stores[0].coverage.capsReached.includes("records"));
	assert.ok(report.stores[0].coverage.capsReached.includes("recordBytes"));
	assert.equal(parseArgs(["--resume", output, "--groups", "7"]).groups, 7);
	assert.equal(parseArgs(["--resume", output]).groups, undefined);
});

test("counts explicit skill commands and model reads of SKILL.md", async (t) => {
	const f = await fixture(t);
	const command = {
		role: "user",
		timestamp: time,
		content: [{ type: "text", text: '<skill name="dig" location="/s/dig/SKILL.md">\nbody\n</skill>' }],
	};
	await writeFile(
		join(f.primary, "skills.jsonl"),
		line(command) +
			line(assistant(time, [{ id: "r1", name: "read", arguments: { path: "/s/dig/SKILL.md" } }])) +
			line(assistant(time, [{ id: "r2", name: "read", arguments: { path: "/s/audit/SKILL.md" } }])) +
			line(assistant(time, [{ id: "r3", name: "read", arguments: { path: "/s/audit/README.md" } }])),
	);
	const report = await collect({ ...f.o, filters: only(["primary"]) });
	assert.deepEqual(
		report.skills.rows.map(({ skill, commands, reads }) => [skill, commands, reads]),
		[
			["dig", 1, 1],
			["audit", 0, 1],
		],
	);
	assert.equal(report.skills.other, null);
});

test("reports sources changed between runs instead of counting them twice", async (t) => {
	const { f, s } = await fullFixture(t);
	const output = join(f.root, "previous.json");
	const first = await collect({ ...f.o, filters: only(["primary", "durable"]), limits: { ...defaults, records: 14 } });
	assert.notEqual(first.continuation, null);
	const state = decode(first.continuation ?? "");
	const [done, partial] = state.stores[0].sources;
	assert.deepEqual([done.status, partial.status], ["done", "partial"]);
	await appendFile(done.path, line(assistant(time + 200, [])));
	await appendFile(partial.path, line(assistant(time + 300, [])));
	s.entry("pi.assistant", assistant(time + 400, []));
	await writeFile(output, JSON.stringify(first));
	let report = await collect(parseArgs(["--resume", output]));
	while (report.continuation !== null) {
		await writeFile(output, JSON.stringify(report));
		report = await collect(parseArgs(["--resume", output]));
	}
	const fresh = await collect({ ...f.o, filters: only(["primary", "durable"]) });
	assert.equal(fresh.total.modelResponses - report.total.modelResponses, 3);
	assert.deepEqual(report.changes.rows.map((row) => row.change.split(";")[0]).sort(), [
		"appended after its snapshot",
		"modified after it was read",
		"rows added after its snapshot",
	]);
	assert.equal(report.changes.count, 3);
});

test("requires explicit zoned windows, finite positive bounds, known filters and a bound continuation", () => {
	const args = ["--from", "2026-10-20T00:00:00Z", "--to", "2026-10-21T00:00:00Z"];
	assert.equal(parseArgs(args).from, Date.parse(args[1]));
	const filtered = parseArgs([
		...args,
		"--store",
		"durable,native",
		"--tool",
		"bash,read",
		"--model",
		"p/m",
		"--source",
		"a.jsonl",
	]);
	assert.deepEqual(filtered.filters?.stores, ["durable", "native"]);
	assert.deepEqual(filtered.filters?.tools, ["bash", "read"]);
	assert.ok(filtered.filters?.sources[0].endsWith("a.jsonl"));
	for (const extra of [
		["--bytes", "Infinity"],
		["--files", "0"],
		["--unknown", "1"],
		["--from", args[1]],
		["--store", "other"],
		["--source", "a.txt"],
	])
		assert.throws(() => parseArgs([...args, ...extra]));
	assert.throws(() => parseArgs([]));
	assert.throws(() => parseArgs(["--from", "2026-10-20", "--to", "2026-10-21"]));
	assert.throws(() => parseArgs(["--resume", "x.json", "--tool", "bash"]));
	assert.equal(parseArgs(["--resume", "x.json", "--records", "5"]).limits.records, 5);
});

const cacheUsage = (input: number, cacheRead: number, cacheWrite: number, costInput = 0, costCacheWrite = 0) => ({
	input,
	cacheRead,
	cacheWrite,
	output: 1,
	reasoning: 0,
	totalTokens: input + cacheRead + cacheWrite + 1,
	cost: { input: costInput, output: 0, cacheRead: 0, cacheWrite: costCacheWrite, total: costInput + costCacheWrite },
});
const cached = (at: number, value: ReturnType<typeof cacheUsage>, extra: Record<string, unknown> = {}) => ({
	role: "assistant",
	provider: "p",
	model: "m",
	timestamp: at,
	content: [],
	usage: value,
	stopReason: "stop",
	...extra,
});
const bashExecution = (at: number, command: string, output: string, extra: Record<string, unknown> = {}) => ({
	role: "bashExecution",
	command,
	output,
	exitCode: 0,
	cancelled: false,
	truncated: false,
	timestamp: at,
	...extra,
});
type MetricRow = { at: number; row: Record<string, unknown> };
const metricEntry = (id: string, parentId: string | null, row: Record<string, unknown>, at: number) =>
	`${JSON.stringify({ id, parentId, timestamp: new Date(at).toISOString(), ...row })}\n`;
const messageRow = (message: Record<string, unknown>, at: number): MetricRow => ({
	row: { type: "message", message },
	at,
});
const activityRow = (row: Record<string, unknown>, at: number): MetricRow => ({ row, at });
function metricFile(prefix: string, rows: MetricRow[]) {
	let parent: string | null = null;
	return rows
		.map(({ row, at }, index) => {
			const id = `${prefix}${index + 1}`;
			const text = metricEntry(id, parent, row, at);
			parent = id;
			return text;
		})
		.join("");
}

test("measures cache hits and breaks at the threshold boundaries", async (t) => {
	const f = await fixture(t);
	const write = (name: string, first: Record<string, unknown>, second: Record<string, unknown>) =>
		writeFile(
			join(f.primary, `${name}.jsonl`),
			metricFile(name, [messageRow(first, time), messageRow(second, time + 1000)]),
		);
	await write("edge", cached(time, cacheUsage(20000, 0, 0)), cached(time + 1000, cacheUsage(20000, 0, 0)));
	await write(
		"over",
		cached(time, cacheUsage(20001, 0, 0)),
		cached(time + 1000, cacheUsage(1, 10000, 10000, 0.5, 0.25), { stopReason: "error" }),
	);
	await write("half", cached(time, cacheUsage(20002, 0, 0)), cached(time + 1000, cacheUsage(0, 10001, 0)));
	await write("rebill", cached(time, cacheUsage(20001, 0, 0)), cached(time + 1000, cacheUsage(10000, 10000, 0)));
	const report = await collect({ ...f.o, filters: only(["primary"]) });
	const cache = report.cache;
	assert.deepEqual([cache.responses, cache.usageMissing], [8, 0]);
	assert.deepEqual([cache.following, cache.eligible, cache.hits, cache.breaks, cache.other], [4, 3, 1, 1, 1]);
	assert.deepEqual(
		[cache.input, cache.cacheRead, cache.cacheWrite, cache.prompt, cache.output],
		[110005, 30001, 10000, 150006, 8],
	);
	assert.equal(cache.cacheHitRatio, 30001 / 150006);
	assert.deepEqual([cache.rebilled, cache.breakCost, cache.breakCostMissing], [10001, 0.75, 0]);
	const model = cache.models.rows[0];
	assert.deepEqual(
		[model?.model, model?.responses, model?.following, model?.eligible, model?.hits, model?.breaks, model?.other],
		["p/m", 8, 4, 3, 1, 1, 1],
	);
	assert.equal(model?.cacheHitRatio, 30001 / 150006);
	const idle = cache.causes.rows.find((row) => row.cause === "idle:unknown");
	assert.deepEqual(
		[idle?.model, idle?.breaks, idle?.rebilled, idle?.cost, idle?.refs.length],
		["p/m", 1, 10001, 0.75, 1],
	);
	const ref = idle?.refs[0];
	assert.ok(ref && "file" in ref && typeof ref.file === "string" && ref.file.endsWith("over.jsonl"));
});

test("counts a patched response even without a comparable previous prompt", async (t) => {
	const f = await fixture(t);
	const patch = messageRow({ role: "system", sections: { a: "x" }, timestamp: time + 1 }, time + 1);
	const current = messageRow(cached(time + 2, cacheUsage(12000, 0, 0)), time + 2);
	const other = messageRow(cached(time, cacheUsage(30000, 0, 0), { model: "b" }), time);
	const unknown = messageRow(assistant(time + 2, [], { usage: undefined }), time + 2);
	await writeFile(join(f.primary, "first.jsonl"), metricFile("first", [patch, current]));
	await writeFile(join(f.primary, "model.jsonl"), metricFile("model", [other, patch, current]));
	await writeFile(join(f.primary, "missing.jsonl"), metricFile("missing", [patch, unknown]));
	const report = await collect({ ...f.o, filters: only(["primary"], { models: ["p/m"] }) });
	const row = report.cache.patches.rows[0];
	assert.deepEqual([row?.patch, row?.following, row?.eligible, row?.breaks], ["section:a", 3, 0, 0]);
	assert.deepEqual([report.cache.following, report.cache.usageMissing], [0, 1]);
});

test("groups break causes by model and keeps individual patch outcomes", async (t) => {
	const f = await fixture(t);
	const prior = cached(time, cacheUsage(30000, 0, 0));
	const broken = cached(time + 1000, cacheUsage(15000, 0, 0, 0.5, 0.25));
	const hit = cached(time + 1000, cacheUsage(0, 20000, 0));
	const write = (name: string, middle?: MetricRow, second = broken) =>
		writeFile(
			join(f.primary, `${name}.jsonl`),
			metricFile(name, [messageRow(prior, time), ...(middle ? [middle] : []), messageRow(second, time + 1000)]),
		);
	await write("compaction", activityRow({ type: "compaction", summary: "s" }, time + 500));
	await write(
		"sections",
		messageRow({ role: "system", content: "", sections: { a: "x", b: "y" }, timestamp: time + 500 }, time + 500),
	);
	await write(
		"tools",
		messageRow(
			{
				role: "system",
				content: "",
				sections: { a: "x" },
				toolsAdded: [{ name: "read" }],
				toolsRemoved: [{ name: "bash" }],
				timestamp: time + 500,
			},
			time + 500,
		),
	);
	const many = Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`s${index}`, "x"]));
	await write("many", messageRow({ role: "system", content: "", sections: many, timestamp: time + 500 }, time + 500));
	await write("model", activityRow({ type: "model_change", provider: "p", modelId: "m" }, time + 500));
	await write("thinking", activityRow({ type: "thinking_level_change", thinkingLevel: "high" }, time + 500));
	await write(
		"hit",
		messageRow({ role: "system", content: "", sections: { a: "x" }, timestamp: time + 500 }, time + 500),
		hit,
	);
	await writeFile(
		join(f.primary, "idle.jsonl"),
		metricFile("idle", [
			messageRow(cached(time, cacheUsage(30000, 0, 0), { durationMs: 360000 }), time),
			messageRow({ role: "user", content: "x", timestamp: time + 100 }, time + 100),
			messageRow(cached(time + 420000, cacheUsage(15000, 0, 0)), time + 420000),
		]),
	);
	await writeFile(
		join(f.primary, "unknown.jsonl"),
		metricFile("unknown", [
			messageRow(prior, time),
			messageRow({ role: "user", content: "x", timestamp: time + 100 }, time + 100),
			messageRow(broken, time + 1000),
		]),
	);
	await writeFile(
		join(f.primary, "negative.jsonl"),
		metricFile("negative", [
			messageRow(cached(time, cacheUsage(30000, 0, 0), { durationMs: 600000 }), time),
			messageRow({ role: "user", content: "x", timestamp: time + 100 }, time + 100),
			messageRow(cached(time + 1000, cacheUsage(15000, 0, 0)), time + 1000),
		]),
	);
	for (const gap of [300000, hour, hour + 1]) {
		const start = time + gap;
		await writeFile(
			join(f.primary, `${gap}.jsonl`),
			metricFile(`${gap}-`, [
				messageRow({ ...prior, durationMs: 0 }, time),
				messageRow({ ...broken, timestamp: start }, start),
			]),
		);
	}
	const report = await collect({ ...f.o, to: time + 2 * hour, filters: only(["primary"]) });
	const causes = new Map(report.cache.causes.rows.map((row) => [`${row.model}|${row.cause}`, row]));
	assert.deepEqual([...causes.keys()].sort(), [
		"p/m|compaction",
		"p/m|idle:5-60m",
		"p/m|idle:<5m",
		"p/m|idle:>60m",
		"p/m|idle:unknown",
		"p/m|model",
		"p/m|sections:a+b",
		"p/m|sections:a+toolsAdded+toolsRemoved",
		"p/m|sections:many",
		"p/m|thinking",
	]);
	assert.equal(causes.get("p/m|idle:unknown")?.breaks, 2);
	assert.equal(causes.get("p/m|idle:5-60m")?.breaks, 2);
	assert.equal(causes.get("p/m|idle:>60m")?.breaks, 1);
	assert.deepEqual(
		[
			causes.get("p/m|sections:a+b")?.rebilled,
			causes.get("p/m|sections:a+b")?.cost,
			causes.get("p/m|sections:a+b")?.refs.length,
		],
		[15000, 0.75, 1],
	);
	const patches = new Map(report.cache.patches.rows.map((row) => [`${row.model}|${row.patch}`, row]));
	assert.deepEqual(
		[
			patches.get("p/m|section:a")?.following,
			patches.get("p/m|section:a")?.eligible,
			patches.get("p/m|section:a")?.breaks,
			patches.get("p/m|section:a")?.hits,
			patches.get("p/m|section:a")?.other,
		],
		[3, 3, 2, 1, 0],
	);
	for (const patch of ["section:b", "toolsAdded", "toolsRemoved", "sections:many"]) {
		const row = patches.get(`p/m|${patch}`);
		assert.deepEqual([row?.following, row?.eligible, row?.breaks, row?.hits, row?.other], [1, 1, 1, 0, 0]);
	}
	assert.equal(patches.has("p/m|section:s0"), false);
	assert.ok((patches.get("p/m|section:a")?.refs.length ?? 0) > 0);
	assert.deepEqual(
		[report.cache.following, report.cache.eligible, report.cache.hits, report.cache.breaks],
		[13, 13, 1, 12],
	);
});

test("measures context weight per input kind and filters downstream responses", async (t) => {
	const f = await fixture(t);
	await writeFile(
		join(f.primary, "context.jsonl"),
		metricFile("context", [
			messageRow({ role: "user", content: "abcdefghij", timestamp: time }, time),
			messageRow(assistant(time + 1, []), time + 1),
			messageRow(
				toolResult("t", "read", false, time + 2, {
					content: [{ type: "text", text: "x".repeat(100) }],
				}),
				time + 2,
			),
			activityRow({ type: "custom_message", customType: "note", content: "private-custom" }, time + 3),
			messageRow(bashExecution(time + 3.5, "echo hi", "hello"), time + 3.5),
			messageRow(bashExecution(time + 3.6, "xx", "yy", { excludeFromContext: true }), time + 3.6),
			messageRow(assistant(time + 4, []), time + 4),
			activityRow({ type: "compaction", summary: "s" }, time + 5),
			messageRow({ role: "user", content: "abcde", timestamp: time + 6 }, time + 6),
			messageRow(assistant(time + 7, []), time + 7),
		]),
	);
	const report = await collect({ ...f.o, filters: only(["primary"]) });
	const rows = Object.fromEntries(report.context.rows.map((row) => [row.kind, row]));
	assert.equal(report.context.totalWeight, 151);
	assert.deepEqual([rows.user?.count, rows.user?.chars, rows.user?.weight], [2, 15, 25]);
	assert.deepEqual([rows["tool:read"]?.count, rows["tool:read"]?.chars, rows["tool:read"]?.weight], [1, 100, 100]);
	assert.deepEqual([rows["custom:note"]?.count, rows["custom:note"]?.chars, rows["custom:note"]?.weight], [1, 14, 14]);
	assert.deepEqual([rows.bashExecution?.count, rows.bashExecution?.chars, rows.bashExecution?.weight], [1, 12, 12]);
	assert.equal(rows["tool:read"]?.share, 100 / 151);
	const selected = await collect({ ...f.o, filters: only(["primary"], { models: ["p/m"] }) });
	assert.equal(selected.context.totalWeight, 151);
	const excluded = await collect({ ...f.o, filters: only(["primary"], { models: ["other/model"] }) });
	assert.equal(excluded.context.totalWeight, 0);
	const noTools = await collect({ ...f.o, filters: only(["primary"], { tools: ["bash"] }) });
	const noToolRows = Object.fromEntries(noTools.context.rows.map((row) => [row.kind, row]));
	assert.equal(noTools.context.totalWeight, 51);
	assert.equal(noToolRows["tool:read"], undefined);
	assert.equal(noToolRows.user?.weight, 25);
	assert.ok(!JSON.stringify(report.context).includes("abcdefghij"));
	assert.ok(!JSON.stringify(report.context).includes("private-custom"));
	assert.ok(!JSON.stringify(report.context).includes("echo hi"));
	assert.ok(!JSON.stringify(report.context).includes("hello"));
	assert.ok(!JSON.stringify(report.context).includes("x".repeat(20)));
});

test("counts Durable user, system, tool result and arbitrary custom kinds", async (t) => {
	const f = await fixture(t);
	const path = join(f.durable, "store.sqlite");
	const s = storage(t, path);
	s.entry("pi.user", { role: "user", content: "abcdefghij", timestamp: time });
	s.entry("pi.assistant", cached(time + 1, cacheUsage(30000, 0, 0)));
	s.entry(
		"pi.tool-result",
		toolResult("t", "read", false, time + 2, { content: [{ type: "text", text: "y".repeat(50) }] }),
	);
	s.entry("pi.notice", { role: "user", content: "extension-notice", timestamp: time + 2.5 });
	s.entry("pi.system", { role: "system", content: "", sections: { a: "x" }, timestamp: time + 3 });
	s.entry("pi.assistant", cached(time + 4, cacheUsage(15000, 0, 0, 0.5, 0.25)));
	await writeFile(path.replace(/sqlite$/u, "json"), JSON.stringify({ storageId: "store" }));
	const report = await collect({ ...f.o, filters: only(["durable"]) });
	assert.deepEqual([report.cache.following, report.cache.eligible, report.cache.breaks], [1, 1, 1]);
	assert.equal(report.cache.causes.rows[0]?.model, "p/m");
	assert.equal(report.cache.causes.rows[0]?.cause, "sections:a");
	assert.equal(report.cache.causes.rows[0]?.refs[0]?.sessionId, "store:1");
	assert.equal(report.context.totalWeight, 86);
	const rows = Object.fromEntries(report.context.rows.map((row) => [row.kind, row]));
	assert.deepEqual([rows.user?.chars, rows.user?.weight], [10, 20]);
	assert.deepEqual([rows["tool:read"]?.chars, rows["tool:read"]?.weight], [50, 50]);
	assert.deepEqual(
		[rows["custom:pi.notice"]?.count, rows["custom:pi.notice"]?.chars, rows["custom:pi.notice"]?.weight],
		[1, 16, 16],
	);
	assert.ok(!JSON.stringify(report.context).includes("abcdefghij"));
	assert.ok(!JSON.stringify(report.context).includes("extension-notice"));
});

test("separates Durable episodes at a reset with no model or timestamp", async (t) => {
	const f = await fixture(t);
	const path = join(f.durable, "reset.sqlite");
	const s = storage(t, path);
	s.entry("pi.user", { role: "user", content: "abcdefghij", timestamp: time });
	s.entry("pi.assistant", cached(time + 1, cacheUsage(30000, 0, 0)));
	s.raw({ kind: "pi.reset" });
	s.entry("pi.user", { role: "user", content: "abcde", timestamp: time + 3 });
	s.entry("pi.assistant", cached(time + 4, cacheUsage(15000, 0, 0)));
	await writeFile(path.replace(/sqlite$/u, "json"), JSON.stringify({ storageId: "reset" }));
	const report = await collect({ ...f.o, filters: only(["durable"]) });
	assert.deepEqual([report.cache.responses, report.cache.following, report.cache.breaks], [2, 0, 0]);
	assert.equal(report.cache.causes.rows.length, 0);
	assert.equal(report.context.totalWeight, 15);
	const rows = Object.fromEntries(report.context.rows.map((row) => [row.kind, row]));
	assert.deepEqual([rows.user?.count, rows.user?.chars, rows.user?.weight], [2, 15, 15]);
});

test("resumes Durable reset and multi-message entries at the same window boundaries", async (t) => {
	const f = await fixture(t);
	const path = join(f.durable, "window.sqlite");
	const s = storage(t, path);
	const user = (content: string, timestamp: number) => ({ role: "user", content, timestamp });
	s.entry("pi.assistant", cached(time, cacheUsage(30000, 0, 0)));
	s.raw({ kind: "pi.reset", head: 2, model: [user("new", time + 1)] });
	s.entry("pi.assistant", cached(time + 2, cacheUsage(12500, 0, 0)));
	s.raw({ kind: "sample.notice", model: [user("outside", time - 1), user("inside", time + 1)] }, 2);
	s.entry("pi.assistant", cached(time + 2, cacheUsage(12500, 0, 0)), 2);
	const options = { ...f.o, filters: only(["durable"]) };
	const single = await collect(options);
	const rows = Object.fromEntries(single.context.rows.map((row) => [row.kind, row]));
	assert.deepEqual([rows.reset?.weight, rows["custom:sample.notice"]?.weight, single.cache.following], [3, 6, 0]);
	assert.equal(rows["custom:sample.notice"]?.refs[0]?.at, new Date(time + 1).toISOString());
	let report = await collect({ ...options, limits: { ...defaults, records: 1 } });
	const previous = join(f.root, "previous.json");
	for (let run = 1; report.continuation !== null; run++) {
		assert.ok(run <= 6, "each resume must advance past any earlier reset");
		await writeFile(previous, JSON.stringify(report));
		report = await collect(parseArgs(["--resume", previous, "--records", "1"]));
	}
	assert.deepEqual(report.context, single.context);
	assert.deepEqual(report.cache, single.cache);
});

test("blocks cache adjacency across a filtered intervening model", async (t) => {
	const f = await fixture(t);
	await writeFile(
		join(f.primary, "aba.jsonl"),
		metricFile("aba", [
			messageRow(cached(time, cacheUsage(30000, 0, 0), { model: "a" }), time),
			messageRow(cached(time + 1000, cacheUsage(25000, 0, 0), { model: "b" }), time + 1000),
			messageRow(cached(time + 2000, cacheUsage(12000, 0, 0), { model: "a" }), time + 2000),
		]),
	);
	const filtered = await collect({ ...f.o, filters: only(["primary"], { models: ["p/a"] }) });
	assert.deepEqual([filtered.cache.responses, filtered.cache.usageMissing], [2, 0]);
	assert.deepEqual([filtered.cache.following, filtered.cache.eligible, filtered.cache.breaks], [0, 0, 0]);
	assert.deepEqual(
		filtered.cache.models.rows.map((row) => row.model),
		["p/a"],
	);
	assert.deepEqual([filtered.cache.models.rows[0]?.responses, filtered.cache.models.rows[0]?.input], [2, 42000]);
	const unfiltered = await collect({ ...f.o, filters: only(["primary"]) });
	assert.deepEqual([unfiltered.cache.responses, unfiltered.cache.following, unfiltered.cache.breaks], [3, 0, 0]);
});

test("sums measured aborted usage and uses it as a cache predecessor", async (t) => {
	const f = await fixture(t);
	await writeFile(
		join(f.primary, "aborted.jsonl"),
		metricFile("aborted", [
			messageRow(cached(time, cacheUsage(30000, 0, 0)), time),
			messageRow(cached(time + 1000, cacheUsage(25000, 0, 0), { stopReason: "aborted" }), time + 1000),
			messageRow(cached(time + 2000, cacheUsage(12000, 0, 0)), time + 2000),
		]),
	);
	const report = await collect({ ...f.o, filters: only(["primary"]) });
	assert.deepEqual([report.cache.responses, report.cache.usageMissing], [3, 0]);
	assert.deepEqual([report.cache.following, report.cache.eligible, report.cache.breaks], [2, 2, 2]);
	assert.deepEqual([report.cache.models.rows[0]?.responses, report.cache.models.rows[0]?.input], [3, 67000]);
	const idle = report.cache.causes.rows.find((row) => row.cause === "idle:unknown");
	assert.equal(idle?.breaks, 2);
});

test("a response missing prompt fields blocks cache adjacency and is counted", async (t) => {
	const f = await fixture(t);
	const partial = { input: 20000 } as ReturnType<typeof cacheUsage>;
	await writeFile(
		join(f.primary, "partial.jsonl"),
		metricFile("partial", [
			messageRow(cached(time, cacheUsage(30000, 0, 0)), time),
			messageRow(cached(time + 1000, partial), time + 1000),
			messageRow(cached(time + 2000, cacheUsage(12000, 0, 0)), time + 2000),
		]),
	);
	await writeFile(
		join(f.primary, "absent.jsonl"),
		metricFile("absent", [
			messageRow(cached(time, cacheUsage(30000, 0, 0)), time),
			messageRow(cached(time + 1000, {} as ReturnType<typeof cacheUsage>), time + 1000),
			messageRow(cached(time + 2000, cacheUsage(12000, 0, 0)), time + 2000),
		]),
	);
	const report = await collect({ ...f.o, filters: only(["primary"]) });
	assert.deepEqual([report.cache.responses, report.cache.usageMissing], [6, 2]);
	assert.deepEqual([report.cache.following, report.cache.eligible, report.cache.breaks], [0, 0, 0]);
	assert.deepEqual([report.cache.models.rows[0]?.responses, report.cache.models.rows[0]?.input], [6, 104000]);
	assert.equal(report.cache.models.rows[0]?.cacheHitRatio, null);
});

test("sibling branches never share a cache pair or context weight", async (t) => {
	const f = await fixture(t);
	const root = messageRow({ role: "user", content: "abcdefghij", timestamp: time }, time);
	const base = messageRow(cached(time + 1, cacheUsage(100, 0, 0)), time + 1);
	const xTool = messageRow(
		toolResult("x", "x", false, time + 2, { content: [{ type: "text", text: "x".repeat(100) }] }),
		time + 2,
	);
	const xAssistant = messageRow(cached(time + 3, cacheUsage(30000, 0, 0)), time + 3);
	const yTool = messageRow(
		toolResult("y", "y", false, time + 4, { content: [{ type: "text", text: "y".repeat(100) }] }),
		time + 4,
	);
	const yAssistant = messageRow(cached(time + 5, cacheUsage(30000, 0, 0)), time + 5);
	const content =
		metricEntry("b1", null, root.row, root.at) +
		metricEntry("b2", "b1", base.row, base.at) +
		metricEntry("x1", "b2", xTool.row, xTool.at) +
		metricEntry("x2", "x1", xAssistant.row, xAssistant.at) +
		metricEntry("y1", "b2", yTool.row, yTool.at) +
		metricEntry("y2", "y1", yAssistant.row, yAssistant.at);
	await writeFile(join(f.primary, "branch.jsonl"), content);
	const report = await collect({ ...f.o, filters: only(["primary"]) });
	assert.deepEqual([report.cache.eligible, report.cache.breaks], [0, 0]);
	const rows = Object.fromEntries(report.context.rows.map((row) => [row.kind, row]));
	assert.equal(rows.user?.weight, 20);
	assert.deepEqual([rows["tool:x"]?.weight, rows["tool:y"]?.weight], [100, 100]);
	assert.ok(report.stores[0].coverage.attributionGaps > 0);
});

test("a resumed collection keeps a following response across an intervening patch", async (t) => {
	const f = await fixture(t);
	await writeFile(
		join(f.primary, "cross.jsonl"),
		metricFile("cross", [
			messageRow(cached(time, cacheUsage(30000, 0, 0)), time),
			messageRow({ role: "system", content: "", sections: { a: "x" }, timestamp: time + 500 }, time + 500),
			messageRow(cached(time + 1000, cacheUsage(12000, 0, 0)), time + 1000),
		]),
	);
	const single = await collect({ ...f.o, filters: only(["primary"]) });
	assert.deepEqual([single.cache.following, single.cache.eligible, single.cache.breaks], [1, 1, 1]);
	assert.equal(single.cache.causes.rows[0]?.model, "p/m");
	assert.equal(single.cache.causes.rows[0]?.cause, "sections:a");
	const output = join(f.root, "previous.json");
	let report = await collect({ ...f.o, filters: only(["primary"]), limits: { ...defaults, records: 1 } });
	let runs = 0;
	while (report.continuation !== null) {
		assert.ok(runs++ < 20, "resumption makes progress");
		await writeFile(output, JSON.stringify(report));
		report = await collect(parseArgs(["--resume", output, "--records", "1"]));
	}
	assert.deepEqual(report.cache, single.cache);
});
