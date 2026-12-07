import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createBoundedFileSink } from "./bounded-file.mts";
import { createPlan } from "./core.mts";
import { writePiSuite } from "./fixture.mts";
import { inspectSuiteReceipts, runSuiteChild, suiteExecution } from "./runner.mts";
import { listExecutionEvidence, plannedEvidenceSlots, prepareRun, readJson, writeJson } from "./store.mts";
import { piSdkAdapter } from "./subjects/pi-sdk.mts";

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "eval-suite-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const {
		path: suitePath,
		suite,
		text,
	} = writePiSuite(root, {
		id: "case",
		title: "Case",
		input: { seed: [], prompt: "Do nothing." },
		checks: [{ id: "length", type: "max-characters", config: { maximum: 10 } }],
	});
	const participant = { id: "fixture/missing:off", provider: "fixture", model: "missing", thinking: "off" } as const;
	const plan = createPlan(suite, suitePath, [participant], 1, piSdkAdapter, {
		providerNetwork: "approved-effects-only",
		credentialSources: { home: false, environment: [] },
		grantedEffects: [],
	});
	return { root, plan, suitePath, text, ...prepareRun(join(root, "runs"), plan) };
}

test("the controlled child checks approval before import and records an SDK refusal without inference", async (t) => {
	const { root, suitePath, text, plan, directory } = fixture(t);
	const marker = join(root, "not-approved");
	writeFileSync(
		suitePath,
		`import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n${text}`,
	);
	const refused = await runSuiteChild(directory, plan);
	assert.equal(refused.status, "blocked");
	assert.throws(() => readFileSync(marker), { code: "ENOENT" });
	assert.match(readFileSync(join(directory, "suite.stderr.log"), "utf8"), /Suite source differs/);

	writeFileSync(suitePath, text);
	const changedPlan = prepareRun(join(root, "runs"), plan).directory;
	writeFileSync(join(changedPlan, "plan.json"), `${JSON.stringify(plan)}\n`);
	assert.equal((await runSuiteChild(changedPlan, plan)).status, "blocked");
	assert.match(readFileSync(join(changedPlan, "suite.stderr.log"), "utf8"), /Prepared plan bytes differ/);

	const next = prepareRun(join(root, "runs"), plan);
	const outcome = await runSuiteChild(next.directory, plan);
	assert.equal(outcome.status, "failed");
	assert.equal(outcome.receiptError, undefined);
	assert.deepEqual(outcome.receipts, listExecutionEvidence(next.directory));
	assert.match(JSON.stringify(listExecutionEvidence(next.directory)[0].result), /BlockedError/);
});

test("receipt checks bind the file, run, approved slot, checks and labels", (t) => {
	const { plan, directory, runId } = fixture(t);
	const [slot] = plannedEvidenceSlots(plan);
	const collision = ["a/b", "a_b"].map((model) => ({ ...slot.participant, model, id: `fixture/${model}:off` }));
	assert.throws(() => plannedEvidenceSlots({ ...plan, participants: collision }), /distinct receipt IDs/);
	const name = `${slot.executionId}.json`;
	const labels = readJson<{ variantToLabel: Record<string, string> }>(join(directory, "variant-map.json"));
	const receipt = {
		planDigest: plan.digest,
		runId,
		execution: suiteExecution(slot, labels.variantToLabel[slot.variantId]),
		case: { id: slot.caseId, title: "Case" },
		participant: slot.participant,
		result: {
			errors: [],
			events: [],
			usage: { provider: slot.participant.provider, model: slot.participant.model },
			output: { value: {}, effective: {}, checks: [{ checkId: "length", type: "max-characters", passed: true }] },
		},
	};
	const manifest = join(directory, "execution-files.json");
	const path = join(directory, "executions", name);
	writeJson(manifest, { files: [name] });
	assert.throws(() => inspectSuiteReceipts(directory, plan, true), /Missing or malformed listed/);
	writeJson(path, receipt);
	assert.deepEqual(inspectSuiteReceipts(directory, plan, true), { planned: 1, receipts: [receipt] });
	assert.equal(statSync(path).mode & 0o777, 0o600);
	writeJson(path, { ...receipt, execution: { ...receipt.execution, blindLabel: "V9" } });
	assert.throws(() => inspectSuiteReceipts(directory, plan, true), /approved slot/);
	writeJson(manifest, { files: [name, name] });
	assert.throws(() => inspectSuiteReceipts(directory, plan, true), /manifest/);
	writeJson(manifest, { files: ["unexpected.json"] });
	assert.throws(() => inspectSuiteReceipts(directory, plan, true), /Unexpected execution/);
});

test("bounds private child output files", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "eval-output-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "output.log");
	const sink = createBoundedFileSink(path, 128);
	sink.accept(Buffer.alloc(1_024, 65));
	const result = sink.close();
	assert.deepEqual({ bytes: result.bytes, truncated: result.truncated }, { bytes: 128, truncated: true });
	assert.equal(statSync(path).mode & 0o777, 0o600);
});
