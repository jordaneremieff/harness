import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { DATA_LIMITS, lookupData, type NamedData, snapshotData, validateNamedData } from "./data.ts";
import { MAX_DATA_SOURCE_BYTES, normalizeDataArtifact, readDataArtifact } from "./data-import.ts";
import { MAX_DATA_EVENT_BYTES, MAX_RULE_EVENT_BYTES, namedDataRevision, RuleRegistry } from "./local-rules.ts";

const audit = { surface: "command" as const, at: "2026-09-14T00:00:00.000Z", session: "data-import", model: null };
function source(count = 1800) {
	return {
		data: {
			name: "aliases",
			kind: "table" as const,
			source: "operator-source",
			capturedAt: 1000,
			collation: "ascii-case-insensitive" as const,
			rows: Array.from({ length: count }, (_, i) => ({
				key: `Alias${i}`,
				value: `destination-${i}-${"x".repeat(32)}`,
			})),
		},
		expectedRevision: null as string | null,
	};
}
async function setup(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "policy-data-import-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const store = join(dir, "store");
	const registry = new RuleRegistry(store, { catalog: [], onNotice() {} });
	const path = join(dir, "source.json");
	const input = source();
	await writeFile(path, JSON.stringify(input));
	return { dir, path, input, registry };
}
function sizedData(bytes: number): NamedData {
	const raw = source(64).data;
	raw.rows = raw.rows.map((row) => ({ ...row, value: "" }));
	let remaining = bytes - Buffer.byteLength(JSON.stringify({ ...raw, revision: "000000000000" }));
	for (const row of raw.rows) {
		const controls = Math.min(700, Math.floor(remaining / 6));
		row.value = "\0".repeat(controls);
		remaining -= controls * 6;
	}
	assert.ok(remaining < 6);
	raw.rows[0].value += "x".repeat(remaining);
	return { ...raw, revision: namedDataRevision(raw) };
}
type ReplayKind = "data" | "proposal";
function replayEvent(kind: ReplayKind, registry: RuleRegistry) {
	if (kind === "data") return registry.setData(normalizeDataArtifact(source(1)).data, null, audit);
	return registry.proposeAdd(
		{
			id: "sample.rule",
			purpose: "Protect output.",
			authority: "steer-or-block",
			matcher: { kind: "declarative", language: "command-shape/v1", spec: { command: "sample" } },
			note: "Use bounded output.",
		},
		"Protect output.",
		{ ...audit, surface: "agent-tool" },
	);
}
async function snapshotReplay(dir: string, kind: ReplayKind, json: string, limit: number, delta: number) {
	const target = join(dir, `${kind}-${delta}`);
	await mkdir(target, { mode: 0o700 });
	await writeFile(join(target, "rules.jsonl"), `${json}${" ".repeat(limit - Buffer.byteLength(json) - 1 + delta)}\n`, {
		mode: 0o600,
	});
	return new RuleRegistry(target, { catalog: [], onNotice() {} }).snapshot();
}
function assertReplayBounds(
	snapshot: Awaited<ReturnType<typeof snapshotReplay>>,
	kind: ReplayKind,
	delta: number,
): void {
	assert.equal(snapshot.health.status, delta > 0 ? "degraded" : "ok");
	if (delta <= 0) assert.equal(kind === "data" ? snapshot.data.size : snapshot.pending.length, 1);
}

describe("complete named-data file import", () => {
	it("captures all rows in one event, replays them, and preserves data identity and freshness", async (t) => {
		const { path, input, registry } = await setup(t);
		const artifact = await readDataArtifact(path);
		await registry.setData(artifact.data, artifact.expectedRevision, audit);
		const lines = (await readFile(registry.path, "utf8")).trim().split("\n");
		const dataLines = lines.filter((line) => JSON.parse(line).kind === "data");
		assert.equal(dataLines.length, 1);
		assert.ok(Buffer.byteLength(dataLines[0]) > MAX_RULE_EVENT_BYTES);
		assert.ok(Buffer.byteLength(dataLines[0]) < MAX_DATA_EVENT_BYTES);
		const reloaded = new RuleRegistry(dirname(registry.path), { catalog: [] });
		const persisted = (await reloaded.snapshot()).data.get("aliases");
		assert.ok(persisted);
		assert.deepEqual(persisted, artifact.data);
		assert.equal(persisted.capturedAt, 1000);
		const captured = snapshotData([persisted], 1001);
		assert.deepEqual(lookupData(captured.aliases, "ALIAS1799"), {
			status: "unique",
			value: input.data.rows[1799].value,
		});
		const replacement = source(1);
		replacement.expectedRevision = persisted.revision;
		replacement.data.rows[0].value = "replacement";
		await writeFile(path, JSON.stringify(replacement));
		const next = await readDataArtifact(path);
		await registry.setData(next.data, next.expectedRevision, audit);
		assert.deepEqual(lookupData(captured.aliases, "alias0"), { status: "unique", value: input.data.rows[0].value });
		assert.equal((await reloaded.snapshot()).data.get("aliases")?.capturedAt, 1000);
		await assert.rejects(registry.setData(artifact.data, artifact.expectedRevision, audit), /revision changed/);
	});

	it("requires explicit file metadata and validates optional deterministic revision", () => {
		const input = source(1);
		for (const field of ["source", "capturedAt"]) {
			const data = { ...input.data } as Record<string, unknown>;
			delete data[field];
			assert.throws(() => normalizeDataArtifact({ ...input, data }), /explicit source and capturedAt/);
		}
		assert.throws(
			() => normalizeDataArtifact({ ...input, data: { ...input.data, revision: "0123456789ab" } }),
			/revision does not describe/,
		);
		const artifact = normalizeDataArtifact(input);
		assert.deepEqual(normalizeDataArtifact(artifact), artifact);
		assert.deepEqual(normalizeDataArtifact(JSON.parse(JSON.stringify(input))), artifact);
	});

	it("rejects nonregular files, symlinks, oversize files and malformed UTF-8", async (t) => {
		const { dir, path } = await setup(t);
		const linked = join(dir, "linked.json");
		await symlink(path, linked);
		const directory = join(dir, "directory");
		await mkdir(directory);
		for (const file of [linked, directory]) await assert.rejects(readDataArtifact(file), /regular non-symlink/);
		await writeFile(path, Buffer.alloc(MAX_DATA_SOURCE_BYTES + 1));
		await assert.rejects(readDataArtifact(path), /file byte bound/);
		await writeFile(path, Buffer.from([0xff]));
		await assert.rejects(readDataArtifact(path), /encoded data/);
	});

	it("accepts the exact source bound and rejects an additional byte", async (t) => {
		const { path } = await setup(t);
		const json = JSON.stringify(source(1));
		await writeFile(path, json + " ".repeat(MAX_DATA_SOURCE_BYTES - Buffer.byteLength(json)));
		assert.equal((await readDataArtifact(path)).data.name, "aliases");
		await appendFile(path, " ");
		await assert.rejects(readDataArtifact(path), /file byte bound/);
	});

	it("uses serialized normalized bytes including JSON escaping at the exact bound", async (t) => {
		const { path, registry } = await setup(t);
		for (const delta of [-1, 0, 1]) {
			const data = sizedData(DATA_LIMITS.bytes + delta);
			assert.equal(Buffer.byteLength(JSON.stringify(data)), DATA_LIMITS.bytes + delta);
			if (delta <= 0) assert.equal(validateNamedData(data), undefined);
			else {
				const error = validateNamedData(data);
				assert.ok(error);
				assert.match(error, /serialized byte bound/);
			}
		}
		const data = sizedData(DATA_LIMITS.bytes);
		await writeFile(path, JSON.stringify({ data, expectedRevision: null }));
		const next = await readDataArtifact(path);
		await registry.setData(next.data, next.expectedRevision, audit);
		assert.deepEqual((await registry.snapshot()).data.get(data.name), data);
	});

	it("applies the same inclusive data and ordinary event bounds during replay", async (t) => {
		for (const kind of ["data", "proposal"] as const) {
			const { registry, dir } = await setup(t);
			const event = await replayEvent(kind, registry);
			const json = JSON.stringify(event);
			const limit = kind === "data" ? MAX_DATA_EVENT_BYTES : MAX_RULE_EVENT_BYTES;
			for (const delta of [-1, 0, 1]) {
				const snapshot = await snapshotReplay(dir, kind, json, limit, delta);
				assertReplayBounds(snapshot, kind, delta);
			}
		}
	});

	it("preserves the approved copy while the store write waits", async (t) => {
		const { registry, path } = await setup(t);
		const artifact = await readDataArtifact(path);
		await registry.setData(artifact.data, null, audit);
		const replacement = normalizeDataArtifact(source(1)).data;
		const pending = registry.setData(replacement, artifact.data.revision, audit);
		if (replacement.kind === "table") replacement.rows[0].value = "unapproved";
		await pending;
		const stored = (await registry.snapshot()).data.get("aliases");
		assert.ok(stored);
		assert.notEqual(stored.kind === "table" && stored.rows[0].value, "unapproved");
	});
});
