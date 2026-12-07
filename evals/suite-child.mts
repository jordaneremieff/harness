import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { getSubjectAdapter } from "./adapters.mts";
import { loadSuite, verifyPlan } from "./core.mts";
import { dispatch } from "./dispatch.mts";
import {
	bytesDigest,
	MAX_RECEIPT_BYTES,
	readSuiteFile,
	suiteExecution,
	suiteLabels,
	type SuiteSummary,
} from "./runner.mts";
import { plannedEvidenceSlots, writeJson } from "./store.mts";
import type { EvaluationPlan, Participant, SubjectAdapter, SubjectRunResult } from "./types.mts";

const started = Date.now();

async function approvedSuite(directory: string, expectedDigest: string) {
	const bytes = readSuiteFile(join(directory, "plan.json"));
	if (bytesDigest(bytes) !== expectedDigest) throw new Error("Prepared plan bytes differ from the approved plan");
	const plan = JSON.parse(bytes.toString("utf8")) as EvaluationPlan;
	const path = realpathSync(plan.suite.path);
	if (path !== plan.suite.path || `sha256:${bytesDigest(readSuiteFile(path))}` !== plan.suite.digest) {
		throw new Error("Suite source differs from the approved plan");
	}
	const labels = suiteLabels(directory, plan);
	const { suite } = await loadSuite(path);
	const adapter = getSubjectAdapter(suite.subject.adapter);
	verifyPlan(suite, plan, adapter);
	return { plan, adapter, labels, slots: plannedEvidenceSlots(plan) };
}

function failure(participant: Participant, type: string, message: string): SubjectRunResult {
	return {
		output: {
			value: { text: "" },
			effective: {
				requestedProvider: participant.provider,
				requestedModel: participant.model,
				requestedThinking: participant.thinking,
			},
			checks: [],
		},
		events: [],
		usage: { provider: participant.provider, model: participant.model },
		errors: [{ type, message }],
	};
}

async function runSlot(adapter: SubjectAdapter, args: Parameters<SubjectAdapter["run"]>[0], limit: number) {
	const start = Date.now();
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), limit);
	let result: SubjectRunResult;
	try {
		result = await adapter.run({ ...args, signal: controller.signal });
	} catch (error) {
		result = failure(args.participant, error instanceof Error ? error.name : "Error", String(error));
	} finally {
		clearTimeout(timeout);
	}
	if (Date.now() - start >= limit || controller.signal.aborted) {
		result.errors = [
			...result.errors.filter(({ type }) => type !== "Cancelled" && type !== "CancellationError" && type !== "Timeout"),
			{ type: "Timeout", message: "The execution wall-time limit expired." },
		];
		return { result, stop: "execution-timeout" };
	}
	return { result };
}

async function execute(directory: string, { plan, adapter, labels, slots }: Awaited<ReturnType<typeof approvedSuite>>) {
	const files: string[] = [];
	const cases = new Map(plan.cases.map((c) => [c.id, c]));
	const variants = new Map(plan.variants.map((v) => [v.id, v]));
	const { wall, cost, execution: limits } = plan.limits;
	const runId = basename(directory);
	const summary = (executions: number, stopped: string | null) => {
		const record: SuiteSummary = { planDigest: plan.digest, executions, stopped };
		writeJson(join(directory, "suite-result.json"), record);
	};
	const done = await dispatch(
		slots,
		{
			maxExecutions: limits.maxTotal,
			maxUsd: cost.maxObserved,
			timeoutMs: wall.runTimeoutMs - (Date.now() - started),
			unknownCost: "continue",
		},
		async (slot, remainingMs) => {
			const evaluationCase = cases.get(slot.caseId);
			const variant = variants.get(slot.variantId);
			if (!evaluationCase || !variant) throw new Error("An execution slot is absent from the approved plan");
			const execution = suiteExecution(slot, labels[slot.variantId]);
			const args = {
				suitePath: plan.suite.path,
				subjectKind: plan.subjectResolution.kind,
				subjectConfig: plan.subjectResolution.config,
				variant,
				evaluationCase,
				participant: slot.participant,
				limits: plan.limits,
				authority: plan.authority,
				grant: plan.invocation.grant,
				runDirectory: directory,
				execution,
			};
			const limit = Math.min(wall.executionTimeoutMs, remainingMs);
			// If Pi does not settle after abort, stop the process rather than overlap SDK sessions.
			const watchdog = setTimeout(() => {
				summary(files.length, "execution-timeout");
				if (process.platform !== "win32") process.kill(-process.pid, "SIGKILL");
				process.exit(124);
			}, limit + 5_000);
			try {
				const { result, stop } = await runSlot(adapter, args, limit);
				const file = `${slot.executionId}.json`;
				writeJson(
					join(directory, "executions", file),
					{
						planDigest: plan.digest,
						runId,
						execution,
						case: { id: evaluationCase.id, title: evaluationCase.title, reviewMetadata: evaluationCase.reviewMetadata },
						participant: slot.participant,
						result,
					},
					MAX_RECEIPT_BYTES,
				);
				files.push(file);
				writeJson(join(directory, "execution-files.json"), { files: [...files].sort() }, MAX_RECEIPT_BYTES);
				const observed = result.usage.metadata?.cost;
				return { stop, cost: typeof observed === "number" ? observed : null };
			} finally {
				clearTimeout(watchdog);
			}
		},
	);
	summary(done.executions, done.stopped);
}

async function main(directory: string, expectedDigest: string): Promise<void> {
	let approved: Awaited<ReturnType<typeof approvedSuite>>;
	try {
		approved = await approvedSuite(directory, expectedDigest);
	} catch (error) {
		console.error(error);
		process.exitCode = 2;
		return;
	}
	try {
		await execute(directory, approved);
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
	}
}

await main(process.argv[2], process.argv[3]);
