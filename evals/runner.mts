import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { runManagedChild } from "./process-boundary.mts";
import { blindVariantLabels, plannedEvidenceSlots } from "./store.mts";
import type {
	EvaluationPlan,
	ExecutionReceipt,
	OperationalStatus,
	SubjectExecution,
	SubjectRunResult,
} from "./types.mts";

export const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MAX_RECEIPT_BYTES = 64 * 1024 * 1024;
const maxOutputBytes = 8 * 1024 * 1024;

export interface SuiteSummary {
	planDigest: string;
	executions: number;
	stopped: string | null;
}

interface ChildOutcome {
	status: OperationalStatus;
	exitCode: number | null;
	error?: string;
	receiptError?: true;
	receipts?: ExecutionReceipt[];
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function readSuiteFile(path: string): Buffer {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) throw new Error("Invalid size or kind of suite evidence file");
		const bytes = Buffer.allocUnsafe(stat.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, null);
			if (!count) break;
			offset += count;
		}
		if (offset !== stat.size) throw new Error("Suite evidence file changed size during the read");
		return bytes.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}

function optionalJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readSuiteFile(path).toString("utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export function bytesDigest(bytes: string | Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function suiteLabels(directory: string, plan: EvaluationPlan): Record<string, string> {
	const labels = blindVariantLabels(plan, basename(directory));
	if (!isDeepStrictEqual(optionalJson(join(directory, "variant-map.json")), { variantToLabel: labels })) {
		throw new Error("Blinded labels do not match the approved run");
	}
	return labels;
}

export function suiteExecution(
	slot: ReturnType<typeof plannedEvidenceSlots>[number],
	blindLabel: string,
): SubjectExecution {
	const { executionId, caseId, variantId, participant, repetition } = slot;
	return { executionId, caseId, variantId, participantId: participant.id, repetition, blindLabel };
}

function environmentFor(plan: EvaluationPlan): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = Object.create(null);
	for (const name of ["PATH", "TMPDIR", "LANG", "LC_ALL", "TERM", "NO_COLOR", "FORCE_COLOR"]) {
		if (process.env[name] !== undefined) env[name] = process.env[name];
	}
	const { home, environment } = plan.invocation.grant.credentialSources;
	if (home && process.env.HOME !== undefined) env.HOME = process.env.HOME;
	for (const name of environment) {
		if (process.env[name] === undefined)
			throw new Error(`Approved credential environment variable is not set: ${name}`);
		env[name] = process.env[name];
	}
	return env;
}

type Slot = ReturnType<typeof plannedEvidenceSlots>[number];

function checkReceipt(r: ExecutionReceipt, slot: Slot, plan: EvaluationPlan, runId: string, label: string): void {
	if (
		r.planDigest !== plan.digest ||
		r.runId !== runId ||
		r.case?.id !== slot.caseId ||
		!isDeepStrictEqual(r.execution, suiteExecution(slot, label)) ||
		!isDeepStrictEqual(r.participant, slot.participant)
	) {
		throw new Error("Execution receipt does not match its approved slot");
	}
	const result = r.result;
	if (
		!Array.isArray(result?.errors) ||
		!Array.isArray(result.events) ||
		!Array.isArray(result.output?.checks) ||
		typeof result.usage?.provider !== "string" ||
		typeof result.usage.model !== "string" ||
		!Object.hasOwn(result.output, "value") ||
		!Object.hasOwn(result.output, "effective")
	) {
		throw new Error("Malformed execution result");
	}
	const checks = plan.cases.find(({ id }) => id === slot.caseId)?.checks ?? [];
	if (!result.errors.length && !validChecks(result.output.checks, checks))
		throw new Error("Execution checks do not match the plan");
	if (result.errors.some((error) => !error || typeof error.type !== "string" || !error.type)) {
		throw new Error("Malformed execution error");
	}
}

function validChecks(
	actual: SubjectRunResult["output"]["checks"],
	expected: EvaluationPlan["cases"][number]["checks"],
): boolean {
	return (
		actual.length === expected.length &&
		expected.every(
			(check, i) =>
				actual[i]?.checkId === check.id && actual[i]?.type === check.type && typeof actual[i]?.passed === "boolean",
		)
	);
}

export function inspectSuiteReceipts(directory: string, plan: EvaluationPlan, settled: boolean) {
	const slots = plannedEvidenceSlots(plan);
	const labels = suiteLabels(directory, plan);
	const manifest = optionalJson<{ files: string[] }>(join(directory, "execution-files.json"));
	const files = manifest === undefined ? [] : manifest?.files;
	if (!Array.isArray(files) || files.length > slots.length || new Set(files).size !== files.length)
		throw new Error("Invalid execution receipt manifest");
	const expected = new Map(slots.slice(0, files.length).map((slot) => [`${slot.executionId}.json`, slot]));
	const receipts = files.map((file) => {
		const slot = expected.get(file);
		if (!slot) throw new Error("Unexpected execution receipt");
		const receipt = optionalJson<ExecutionReceipt>(join(directory, "executions", file));
		if (!receipt) throw new Error("Missing or malformed listed execution receipt");
		checkReceipt(receipt, slot, plan, basename(directory), labels[slot.variantId]);
		return receipt;
	});
	if (settled) checkReceiptFiles(directory, files);
	return { planned: slots.length, receipts };
}

function checkReceiptFiles(directory: string, files: string[]): void {
	const expected = new Set(files);
	try {
		const entries = readdirSync(join(directory, "executions"));
		if (entries.length !== expected.size || entries.some((name) => !expected.has(name))) {
			throw new Error("Execution files do not match the receipt manifest");
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || expected.size) throw error;
	}
}

function terminalStatus(
	directory: string,
	plan: EvaluationPlan,
	child: ManagedChild,
	inventory: Inventory,
): ChildOutcome {
	const { exitCode, cancellation, signal, spawnError } = child;
	const { receipts, planned } = inventory;
	const end = (status: OperationalStatus, error?: string) => ({ status, exitCode, receipts, error });
	if (cancellation === "watchdog") return end("timed_out", "The parent run watchdog expired.");
	if (cancellation === "parent_signal") return end("cancelled", "The caller cancelled the suite process group.");
	if (spawnError || cancellation === "io_error" || (signal && signal !== "SIGKILL"))
		return end("failed", spawnError ?? `The suite child ended with signal ${signal}.`);
	const summary = optionalJson<SuiteSummary>(join(directory, "suite-result.json"));
	if (exitCode === 2 && summary === undefined && !receipts.length)
		return end("blocked", "Child refused the approved suite plan; see suite.stderr.log.");
	if (!summary || summary.planDigest !== plan.digest || summary.executions !== receipts.length)
		throw new Error("Child termination record does not match the receipts; see suite.stderr.log.");
	if (summary.stopped === "execution-timeout" && (exitCode === 0 || exitCode === 124 || signal === "SIGKILL"))
		return end("timed_out", "An execution exceeded its wall-time limit.");
	if (exitCode !== 0) return end("failed", "The suite child did not exit normally.");
	return { ...dispatchOutcome(summary.stopped, receipts, planned), exitCode, receipts };
}

function dispatchOutcome(
	stopped: string | null,
	receipts: ExecutionReceipt[],
	planned: number,
): Pick<ChildOutcome, "status" | "error"> {
	if (stopped === "deadline") return { status: "timed_out", error: "The dispatch deadline expired." };
	const usable = receipts.filter(({ result }) => !result.errors.length).length;
	if (receipts.length < planned && stopped === "cost")
		return { status: usable ? "partial" : "blocked", error: "The observed cost limit stopped further executions." };
	if (receipts.length !== planned || (stopped !== null && stopped !== "cost"))
		throw new Error("The suite did not account for the approved execution slots.");
	return usable === planned ? { status: "completed" } : { status: "failed", error: "One or more executions failed." };
}

type ManagedChild = Awaited<ReturnType<typeof runManagedChild>>;
type Inventory = ReturnType<typeof inspectSuiteReceipts>;

export async function runSuiteChild(directory: string, plan: EvaluationPlan): Promise<ChildOutcome> {
	const path = resolve(directory);
	let environment: NodeJS.ProcessEnv;
	try {
		environment = environmentFor(plan);
		plannedEvidenceSlots(plan);
	} catch (error) {
		return { status: "blocked", exitCode: null, error: message(error) };
	}
	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	try {
		const child = await runManagedChild({
			executable: process.execPath,
			args: [
				fileURLToPath(new URL("./suite-child.mts", import.meta.url)),
				path,
				bytesDigest(`${JSON.stringify(plan, null, 2)}\n`),
			],
			cwd: REPOSITORY_ROOT,
			env: environment,
			stdoutPath: join(path, "suite.stdout.log"),
			stderrPath: join(path, "suite.stderr.log"),
			maxOutputBytes,
			watchdogMs: plan.limits.wall.runTimeoutMs,
			terminationGraceMs: 5_000,
			killWaitMs: 2_000,
			signal: controller.signal,
		});
		try {
			const settled =
				!child.cancellation && (child.exitCode === 0 || child.exitCode === 124 || child.signal === "SIGKILL");
			return terminalStatus(path, plan, child, inspectSuiteReceipts(path, plan, settled));
		} catch (error) {
			return { status: "failed", exitCode: child.exitCode, error: message(error), receiptError: true };
		}
	} catch (error) {
		return { status: "failed", exitCode: null, error: message(error) };
	} finally {
		process.removeListener("SIGINT", cancel);
		process.removeListener("SIGTERM", cancel);
	}
}
