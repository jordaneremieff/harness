#!/usr/bin/env node
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { getSubjectAdapter } from "./adapters.mts";
import { createPlan, loadSuite, parseParticipant } from "./core.mts";
import { REPOSITORY_ROOT, runSuiteChild } from "./runner.mts";
import {
	adjudicateRun,
	buildReviewArtifact,
	buildRunCoverage,
	deleteRun,
	inspectRun,
	plannedEvidenceSlots,
	prepareRun,
	writeJson,
} from "./store.mts";
import type { EvaluationPlan, InvocationGrant, OperationalStatus, QualityStatus, RunState } from "./types.mts";

interface ParsedArguments {
	command: string;
	values: Map<string, string[]>;
	flags: Set<string>;
	positionals: string[];
}

const VALUE_OPTIONS = new Set([
	"participant",
	"repetitions",
	"case",
	"variant",
	"approve",
	"credential-env",
	"grant-effect",
	"verdict",
	"notes",
	"preferred",
	"scope",
]);
const FLAG_OPTIONS = new Set(["allow-home-credentials", "reveal", "summary"]);
const EVIDENCE_ROOT = join(REPOSITORY_ROOT, ".evals");

function parseArguments(args: string[]): ParsedArguments {
	const [command, ...rest] = args;
	if (!command) return { command: "help", values: new Map(), flags: new Set(), positionals: [] };
	const values = new Map<string, string[]>();
	const flags = new Set<string>();
	const positionals: string[] = [];
	for (let index = 0; index < rest.length; index += 1) {
		const token = rest[index];
		if (!token.startsWith("--")) {
			positionals.push(token);
			continue;
		}
		const name = token.slice(2);
		if (FLAG_OPTIONS.has(name)) {
			flags.add(name);
			continue;
		}
		if (!VALUE_OPTIONS.has(name)) throw new Error(`Unknown option: --${name}`);
		const value = rest[index + 1];
		if (!value || value.startsWith("--")) throw new Error(`Option --${name} requires a value`);
		values.set(name, [...(values.get(name) ?? []), value]);
		index += 1;
	}
	return { command, values, flags, positionals };
}

function assertAllowed(parsed: ParsedArguments, allowedValues: string[], allowedFlags: string[]): void {
	for (const name of parsed.values.keys()) {
		if (!allowedValues.includes(name)) throw new Error(`Option --${name} is not valid for ${parsed.command}`);
	}
	for (const name of parsed.flags) {
		if (!allowedFlags.includes(name)) throw new Error(`Option --${name} is not valid for ${parsed.command}`);
	}
}

function values(parsed: ParsedArguments, name: string): string[] {
	return parsed.values.get(name) ?? [];
}

function one(parsed: ParsedArguments, name: string, required?: true): string;
function one(parsed: ParsedArguments, name: string, required: false): string | undefined;
function one(parsed: ParsedArguments, name: string, required = true): string | undefined {
	const found = values(parsed, name);
	if (found.length > 1) throw new Error(`Option --${name} must appear once`);
	if (required && found.length === 0) throw new Error(`Option --${name} is required`);
	return found[0];
}

function positional(parsed: ParsedArguments, label: string): string {
	if (parsed.positionals.length !== 1) throw new Error(`${parsed.command} requires one positional <${label}>`);
	return parsed.positionals[0];
}

function repetitions(parsed: ParsedArguments): number {
	const raw = one(parsed, "repetitions");
	const count = Number(raw);
	if (!Number.isSafeInteger(count) || count < 1) throw new Error("--repetitions must be a positive integer");
	return count;
}

function invocationGrant(parsed: ParsedArguments): InvocationGrant {
	const environment = values(parsed, "credential-env");
	const home = parsed.flags.has("allow-home-credentials");
	if (!home && environment.length === 0) {
		throw new Error("Select credential exposure with --allow-home-credentials or --credential-env NAME");
	}
	return {
		providerNetwork: "approved-effects-only",
		credentialSources: { home, environment },
		grantedEffects: values(parsed, "grant-effect"),
	};
}

async function planned(
	parsed: ParsedArguments,
): Promise<{ plan: EvaluationPlan; suite: Awaited<ReturnType<typeof loadSuite>>["suite"] }> {
	assertAllowed(
		parsed,
		[
			"participant",
			"repetitions",
			"case",
			"variant",
			"credential-env",
			"grant-effect",
			...(parsed.command === "run" ? ["approve"] : []),
		],
		["allow-home-credentials"],
	);
	const loaded = await loadSuite(positional(parsed, "suite"), REPOSITORY_ROOT);
	const participants = values(parsed, "participant").map(parseParticipant);
	if (participants.length === 0) throw new Error("At least one --participant is required");
	const adapter = getSubjectAdapter(loaded.suite.subject.adapter);
	const grant = invocationGrant(parsed);
	const requestedEffects = Object.values(loaded.suite.authority.requestedEffects).flat();
	for (const effect of requestedEffects) {
		if (!grant.grantedEffects.includes(effect))
			throw new Error(`Invocation grant is missing requested effect: ${effect}`);
	}
	if (grant.credentialSources.home && !grant.grantedEffects.includes("read-approved-model-credentials")) {
		throw new Error("--allow-home-credentials requires the read-approved-model-credentials grant");
	}
	const plan = createPlan(loaded.suite, loaded.path, participants, repetitions(parsed), adapter, grant, {
		caseIds: values(parsed, "case"),
		variantIds: values(parsed, "variant"),
	});
	plannedEvidenceSlots(plan);
	return { plan, suite: loaded.suite };
}

function help(): string {
	return `Usage: npm run evals -- <command> [options]

Commands:
  validate   <suite>
  plan       <suite> --participant <provider/model:thinking> --repetitions <n> <authority options>
  run        <suite> <plan options> --approve <sha256:digest>
  inspect    <run-id> [--summary | --reveal] [--case <case-id> ...]
  adjudicate <run-id> --verdict <pass|fail|inconclusive> --notes <text> [--preferred <label>] [--scope usable-executions]
  delete     <run-id> --approve <run-id>
  trial      <private-plan.json> [<export.json>]  Measure choices on seeded synthetic contexts.
  compare    <a.json> <b.json>                    Compare two trial exports, or one trial export and one sealed field month.
  field      <private-plan.json>  Print one reviewable digest for a closed UTC month.
  ledger     <private-plan.json>  Record a prediction, observe its effect, or read the private ledger.

Authority options:
  --allow-home-credentials
  --credential-env <NAME>       Repeat for each approved provider credential variable.
  --grant-effect <effect>        Repeat for each suite-requested effect.

Selection options --participant, --case, and --variant are repeatable. The run command requires the exact digest printed by plan.
Inspect --summary omits evidence payloads. Inspect --case selects planned cases and retains whole-run coverage; without --summary it includes full case evidence.
`;
}

export function refineOperationalStatus(
	errors: Record<string, unknown>[][],
	status: OperationalStatus = "failed",
): OperationalStatus {
	if (status === "completed") return status;
	const all = errors.flat();
	if (all.length && errors.some((group) => !group.length)) return "partial";
	if (status !== "failed" || !all.length) return status;
	const causes = new Set(
		all.map(({ type }): OperationalStatus => {
			if (type === "Timeout") return "timed_out";
			if (type === "Cancelled" || type === "CancellationError") return "cancelled";
			if (type === "AssistantError" || type === "AssistantStopReason" || type === "Blocked" || type === "BlockedError")
				return "blocked";
			return "failed";
		}),
	);
	return causes.size === 1 ? [...causes][0] : "failed";
}

async function executeRun(parsed: ParsedArguments, evidenceRoot: string): Promise<Record<string, unknown>> {
	const { plan, suite } = await planned(parsed);
	const approval = one(parsed, "approve");
	if (approval !== plan.digest) throw new Error(`Approval digest mismatch. Exact plan digest: ${plan.digest}`);
	const prepared = prepareRun(evidenceRoot, plan);
	const state = prepared.state;
	state.phase = "running";
	state.operational.startedAt = new Date().toISOString();
	writeJson(join(prepared.directory, "state.json"), state);
	const { receipts = [], ...outcome } = await runSuiteChild(prepared.directory, plan);
	state.phase = "terminal";
	state.operational = { ...state.operational, ...outcome, finishedAt: new Date().toISOString() };
	try {
		if (!outcome.receiptError) {
			state.coverage = buildRunCoverage(receipts, plan);
			state.operational.status = refineOperationalStatus(
				receipts.map(({ result }) => result.errors),
				outcome.status,
			);
			if (suite.adjudication.policy === "deterministic-only" && state.operational.status === "completed") {
				const passed = receipts.every(({ result }) => result.output.checks.every((check) => check.passed));
				state.quality.status = passed ? "pass" : "fail";
			}
			writeJson(join(prepared.directory, "review.json"), buildReviewArtifact(receipts, suite, state));
		}
	} catch (error) {
		delete state.coverage;
		state.quality = { status: "not_assessed" };
		state.operational = { ...state.operational, status: "failed", receiptError: true, error: String(error) };
	}
	writeJson(join(prepared.directory, "state.json"), state);
	return { runId: prepared.runId, directory: prepared.directory, planDigest: plan.digest, state };
}

export function runExitCode(state: RunState): number {
	return state.operational.status !== "completed" || state.quality.status === "fail" ? 1 : 0;
}

export async function runCli(args = process.argv.slice(2), evidenceRoot = EVIDENCE_ROOT): Promise<number> {
	try {
		const parsed = parseArguments(args);
		switch (parsed.command) {
			case "help":
			case "--help":
				process.stdout.write(help());
				return 0;
			case "trial":
			case "compare":
			case "field":
			case "ledger": {
				assertAllowed(parsed, [], []);
				const { runInstrument } = await import("./instruments.mts");
				const result = await runInstrument(parsed.command, parsed.positionals, REPOSITORY_ROOT, evidenceRoot);
				process.stdout.write(`${result.output}\n`);
				return result.ok ? 0 : 1;
			}
			case "validate": {
				assertAllowed(parsed, [], []);
				const loaded = await loadSuite(positional(parsed, "suite"), REPOSITORY_ROOT);
				const adapter = getSubjectAdapter(loaded.suite.subject.adapter);
				adapter.validate?.({
					suitePath: loaded.path,
					subjectKind: loaded.suite.subject.kind,
					subjectConfig: loaded.suite.subject.config,
					cases: loaded.suite.cases,
				});
				for (const variant of loaded.suite.subject.variants) {
					adapter.resolve({
						suitePath: loaded.path,
						subjectKind: loaded.suite.subject.kind,
						subjectConfig: loaded.suite.subject.config,
						variant,
					});
				}
				process.stdout.write(
					`${JSON.stringify({ valid: true, suite: loaded.suite.id, path: loaded.path }, null, 2)}\n`,
				);
				return 0;
			}
			case "plan": {
				const { plan } = await planned(parsed);
				process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
				return 0;
			}
			case "run": {
				const result = await executeRun(parsed, evidenceRoot);
				process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
				const state = result.state as RunState;
				return runExitCode(state);
			}
			case "inspect": {
				assertAllowed(parsed, ["case"], ["reveal", "summary"]);
				const inspected = inspectRun(evidenceRoot, positional(parsed, "run-id"), parsed.flags.has("reveal"), {
					summary: parsed.flags.has("summary"),
					caseIds: values(parsed, "case"),
				});
				process.stdout.write(`${JSON.stringify(inspected, null, 2)}\n`);
				return 0;
			}
			case "adjudicate": {
				assertAllowed(parsed, ["verdict", "notes", "preferred", "scope"], []);
				const verdict = one(parsed, "verdict") as QualityStatus;
				if (verdict !== "pass" && verdict !== "fail" && verdict !== "inconclusive") {
					throw new Error("--verdict must be pass, fail, or inconclusive");
				}
				const scope = one(parsed, "scope", false);
				if (scope !== undefined && scope !== "usable-executions") {
					throw new Error("--scope must be usable-executions");
				}
				const state = adjudicateRun(
					evidenceRoot,
					positional(parsed, "run-id"),
					verdict,
					one(parsed, "notes"),
					one(parsed, "preferred", false),
					scope,
				);
				process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
				return 0;
			}
			case "delete": {
				assertAllowed(parsed, ["approve"], []);
				const runId = positional(parsed, "run-id");
				deleteRun(evidenceRoot, runId, one(parsed, "approve"));
				process.stdout.write(`${JSON.stringify({ deleted: runId }, null, 2)}\n`);
				return 0;
			}
			default:
				throw new Error(`Unknown command: ${parsed.command}`);
		}
	} catch (error) {
		process.stderr.write(`evals: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) process.exitCode = await runCli();
