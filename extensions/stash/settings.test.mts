import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { capacityConfig } from "./capacity.ts";
import { publishSettings, readSettings, SETTINGS_PUBLISH } from "./settings.ts";

test("selects defaults, file values and environment values, and derives the checkpoint directory", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "stash-settings-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const document = (stash: Record<string, unknown>) =>
		writeFile(join(agentDir, "harness.json"), JSON.stringify({ version: 1, stash }));
	await document({});
	let snapshot = readSettings({ agentDir, env: {} });
	assert.equal(snapshot.values.dir, join(agentDir, "stash"));
	assert.equal(snapshot.values.checkpointDir, join(agentDir, "stash", "checkpoints"));
	assert.deepEqual(capacityConfig(snapshot.values), { enabled: true, checkpointPercent: 85, decisionPercent: 90 });
	await document({ dir: "file-store", checkpointPercent: 60, decisionPercent: 75 });
	snapshot = readSettings({ agentDir, env: { PI_STASH_DIR: "env-store", PI_STASH_CHECKPOINT_PERCENT: "65" } });
	assert.equal(snapshot.values.dir, join(agentDir, "env-store"));
	assert.equal(snapshot.values.checkpointDir, join(agentDir, "env-store", "checkpoints"));
	assert.equal(snapshot.values.checkpointPercent, 65);
	assert.equal(snapshot.values.decisionPercent, 75);
	assert.equal(snapshot.records.find((record) => record.key === "dir")?.origin, "env");
	assert.equal(readSettings({ agentDir, env: { PI_STASH_CHECKPOINT_PERCENT: "0" } }).values.checkpointPercent, 85);
	await document({ checkpointPercent: 90, decisionPercent: 90 });
	assert.equal(capacityConfig(readSettings({ agentDir, env: {} }).values).enabled, false);
	const published: unknown[] = [];
	const bus = createEventBus();
	bus.on(SETTINGS_PUBLISH, (value) => published.push(value));
	const stop = publishSettings(bus, { agentDir, env: {} });
	stop();
	const diagnostics = (published[0] as { diagnostics: { field: string; code: string }[] }).diagnostics;
	assert.deepEqual(
		diagnostics.map(({ field, code }) => `${field}:${code}`),
		["stash.checkpointPercent:relation", "stash.decisionPercent:relation"],
	);
});
