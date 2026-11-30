/** Extract command-match evidence and redact command text for records. */

import { PACKAGE_CATALOG } from "./catalog.ts";
import { type CliEvidence, decodeGitPush } from "./cli.ts";
import type { Truth } from "./data.ts";
import {
	type CommandShapeSpec,
	effectiveState,
	type RuleMatchContext,
	type RuleRecord,
	type RuleScope,
} from "./rule.ts";
import { parseShellEvidence, type ShellEvidence, type Stage, type Statement } from "./shell.ts";
import {
	type CodeMatcher,
	captureShell,
	codeMatcherStageEligible,
	redactShell,
	resolveCodeMatcher,
	predicateSuggestions,
} from "./shell-rules.ts";

/** Truth and fixed reason codes share the same captured input snapshot. */
export class CommandEvidence extends Map<string, Truth> {
	readonly reasons = new Map<string, string[]>();
	/** Bounded normalized command segments for immediate inspection, never telemetry. */
	readonly segments = new Map<string, string>();
	readonly suggestions = new Map<string, readonly string[]>();
}

function commandSegment(stage: Stage): string {
	const words = [stage.command, ...stage.args].map((word) =>
		/^[A-Za-z0-9_./:=+-]+$/.test(word) ? word : JSON.stringify(word),
	);
	const safe = redactShell("bash", words.join(" ")).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
	let excerpt = "";
	for (const char of safe) {
		if (Buffer.byteLength(excerpt + char, "utf8") > 237) return `${excerpt}…`;
		excerpt += char;
	}
	return excerpt;
}

export type CodeMatcherResolver = (key: string) => CodeMatcher | undefined;

/** Command text from the declared argument field, or undefined. */
export function captureFor(tool: string, input: Record<string, unknown>): string | undefined {
	return captureShell(tool, input);
}

/** Command redaction applied before telemetry persistence. */
export function redactFor(tool: string, captured: string): string {
	return redactShell(tool, captured);
}

function excludingScopeField(scope: RuleScope | undefined, context: RuleMatchContext): keyof RuleScope | undefined {
	if (!scope) return undefined;
	if (scope.modelProviders && !scope.modelProviders.includes(context.provider ?? "")) return "modelProviders";
	if (scope.models && !scope.models.includes(context.model ?? "")) return "models";
	if (scope.cwdPrefixes && !scope.cwdPrefixes.some((prefix) => context.cwd.startsWith(prefix))) return "cwdPrefixes";
	return undefined;
}

export function ruleScopeMatches(scope: RuleScope | undefined, context: RuleMatchContext): boolean {
	return excludingScopeField(scope, context) === undefined;
}

/** Describe whether a definition's scope admits the supplied session context. */
export function ruleScopeVisibility(record: Pick<RuleRecord, "definition">, context: RuleMatchContext): string {
	const excludingField = excludingScopeField(record.definition.scope, context);
	return `scope matches this session: ${excludingField ? `no (${excludingField})` : "yes"}`;
}

/**
 * Fixed commands that run shell text or data as commands, which their declared
 * evidence cannot prove. A `function` keyword stage can also hold a compound body
 * that the reader does not split into stages.
 */
const INDIRECT_COMMANDS = new Set([
	"eval",
	"source",
	".",
	"sh",
	"bash",
	"zsh",
	"dash",
	"ksh",
	"csh",
	"tcsh",
	"fish",
	"xargs",
	"function",
]);

/**
 * Control grammar outside the plain `for` form leaves control flow unproved, not
 * command words: the reader still extracts every command position, so a CLI rule
 * decides these commands from their stages.
 */
const CONTROL_GRAMMAR_REASONS = new Set(["unsupported-for-syntax", "malformed-for-syntax"]);

/** Declarations that can make a variable a name reference, including to every element of an array. */
const DECLARATIONS = new Set(["declare", "typeset", "local"]);

function namerefPossible(stage: Stage): boolean {
	if (!DECLARATIONS.has(stage.command)) return false;
	return stage.args.some((arg, index) => stage.argLiterals?.[index] === false || /^-[A-Za-z]*n/.test(arg));
}

const COMMAND_OPERAND_WRAPPERS = new Set(["timeout", "setsid", "flock", "parallel", "xargs"]);
const FIND_EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

function pipeEvidenceMatches(
	pipe: CommandShapeSpec["pipe"],
	stage: Stage,
	position: number,
	statement: readonly Stage[],
): boolean {
	if (pipe === undefined) return true;
	if (pipe.from !== undefined && stage.fromPipe !== pipe.from) return false;
	if (pipe.to !== undefined && stage.toPipe !== pipe.to) return false;
	if (pipe.fromRedirect !== undefined && stage.fromRedirect !== pipe.fromRedirect) return false;
	if (pipe.toRedirect !== undefined && stage.toRedirect !== pipe.toRedirect) return false;
	if (pipe.next && !pipe.next.includes(statement[position + 1]?.command ?? "")) return false;
	const later = pipe.later;
	if (later && !statement.slice(position + 1).some((entry) => later.includes(entry.command))) return false;
	return true;
}

function flagsEvidenceMatches(flags: readonly string[], match: CommandShapeSpec): boolean {
	if (match.flags && !match.flags.every((flag) => flags.includes(flag))) return false;
	if (match.anyFlags && !match.anyFlags.some((flag) => flags.includes(flag))) return false;
	if (match.absentFlags?.some((flag) => flags.includes(flag))) return false;
	return true;
}

function operandsEvidenceMatch(operands: readonly string[], match: CommandShapeSpec): boolean {
	if (match.operands?.min !== undefined && operands.length < match.operands.min) return false;
	if (match.operands?.max !== undefined && operands.length > match.operands.max) return false;
	if (match.operands?.any) {
		const any = match.operands.any;
		if (!operands.some((operand) => any.includes(operand))) return false;
	}
	if (match.operands?.at) {
		for (const [index, choices] of Object.entries(match.operands.at)) {
			if (!choices.includes(operands[Number(index)])) return false;
		}
	}
	return true;
}

function declarativeStageMatches(
	stage: Stage,
	position: number,
	statement: readonly Stage[],
	match: CommandShapeSpec,
	cli?: CliEvidence,
): Truth {
	if (match.cli && stage.commandLiteral === false) return "unknown";
	if (stage.command !== match.command) return false;
	if (cli?.status === "unrelated") return false;
	if (!pipeEvidenceMatches(match.pipe, stage, position, statement)) return false;
	if (cli?.status === "unknown") return "unknown";
	const flags = cli?.status === "known" ? cli.options.map((option) => option.spelling) : stage.args;
	if (!flagsEvidenceMatches(flags, match)) return false;
	const operands = cli?.status === "known" ? cli.operands : stage.args.filter((arg) => !arg.startsWith("-"));
	return operandsEvidenceMatch(operands, match);
}

/** Decode CLI evidence for statements that a CLI candidate will read. */
function decodeStatementOptions(
	statements: readonly Statement[],
	needed: boolean,
	decoded: Map<Stage, CliEvidence>,
	parsed: ShellEvidence,
): void {
	if (!needed) return;
	// A name reference can turn a quoted variable into one word per array element.
	const namerefs = statements.some((statement) => statement.some(namerefPossible));
	let options = 0;
	for (const statement of statements) {
		for (const stage of statement) {
			const cli = decodeGitPush(namerefs ? { ...stage, argSplits: undefined } : stage);
			decoded.set(stage, cli);
			if (cli.status === "known") options += cli.globals.length + cli.options.length;
		}
	}
	if (parsed.wordCount + options <= 4096) return;
	parsed.complete = false;
	parsed.reasons.push("option-limit");
	for (const [stage, cli] of decoded)
		if (cli.status === "known") decoded.set(stage, { status: "unknown", reason: "option-limit" });
}

/**
 * Evaluate only active, available, in-scope records.
 *
 * Candidate selection precedes matcher resolution. A disabled or retired record
 * therefore cannot execute a package predicate or enter the declarative path.
 */
export function evaluateCommandRecords(
	tool: string,
	captured: string,
	records: Iterable<RuleRecord>,
	context: RuleMatchContext,
	resolveMatcher: CodeMatcherResolver = resolveCodeMatcher,
): CommandEvidence {
	const all = [...records];
	const result = new CommandEvidence(all.map((record) => [record.id, false]));
	if (tool !== "bash") return result;
	const candidates = all.filter(
		(record) =>
			effectiveState(record) === "active" &&
			record.matcherAvailable &&
			ruleScopeMatches(record.definition.scope, context),
	);
	if (candidates.length === 0) return result;
	const parsed = parseShellEvidence(captured);
	const statements = parsed.statements;
	// Compound commands do not establish the reader's working directory.
	const suggest = parsed.complete && statements.length === 1 && statements[0].length === 1;
	const decoded = new Map<Stage, CliEvidence>();
	decodeStatementOptions(
		statements,
		candidates.some(
			(record) =>
				record.matcher.kind === "declarative" &&
				record.matcher.language === "command-shape/v1" &&
				record.matcher.spec.cli,
		),
		decoded,
		parsed,
	);
	for (const record of candidates) {
		const onMatch = (stage: Stage) => {
			result.segments.set(record.id, commandSegment(stage));
			if (suggest && record.matcher.kind === "code") {
				const suggestions = predicateSuggestions(record.matcher.key, stage);
				if (suggestions.length) result.suggestions.set(record.id, suggestions);
			}
		};
		if (record.matcher.kind === "code") {
			const truth = evaluateCodeRecord(record, statements, resolveMatcher, onMatch);
			result.set(record.id, truth);
			if (truth === "unknown") result.reasons.set(record.id, ["command-shape-unavailable"]);
			continue;
		}
		if (record.matcher.language === "command-shape/v1") {
			const evaluated = evaluateDeclarativeRecord(record, statements, decoded, parsed, onMatch);
			result.set(record.id, evaluated.applies);
			if (evaluated.applies === "unknown") result.reasons.set(record.id, evaluated.reasons);
		}
	}
	return result;
}

/** Evaluate one code matcher against every eligible parsed stage. */
function evaluateCodeRecord(
	record: RuleRecord,
	statements: readonly Statement[],
	resolveMatcher: CodeMatcherResolver,
	onMatch: (stage: Stage) => void,
): Truth {
	if (record.matcher.kind !== "code") return false;
	const { key } = record.matcher;
	const predicate = resolveMatcher(key);
	if (!predicate) return false;
	let applies: Truth = false;
	for (const statement of statements) {
		for (let index = 0; index < statement.length; index++) {
			const stage = statement[index];
			if (!codeMatcherStageEligible(stage, key)) continue;
			const truth = predicate({ statement, stage, index });
			if (truth === true) {
				onMatch(stage);
				return true;
			}
			if (truth === "unknown") applies = "unknown";
		}
	}
	return applies;
}

/** Truth and fixed reason for one stage of one declarative candidate. */
function declarativeStageTruth(
	spec: CommandShapeSpec,
	statement: readonly Stage[],
	index: number,
	decoded: ReadonlyMap<Stage, CliEvidence>,
): { truth: Truth; reason: string | undefined } {
	const stage = statement[index];
	let cli: CliEvidence | undefined;
	if (spec.cli) {
		cli = decoded.get(stage);
		if (cli === undefined) cli = { status: "unknown", reason: "option-limit" };
	}
	if (
		spec.cli &&
		(COMMAND_OPERAND_WRAPPERS.has(stage.command) ||
			(stage.command === "find" &&
				(stage.args.some((arg) => FIND_EXEC_ACTIONS.has(arg)) || stage.argLiterals?.includes(false))))
	)
		return { truth: "unknown", reason: "opaque-command-operand" };
	const indirect =
		spec.cli &&
		(stage.commandLiteral === false ||
			stage.shellReasons?.includes("unresolved-command") ||
			INDIRECT_COMMANDS.has(stage.command));
	if (indirect) return { truth: "unknown", reason: "unresolved-command" };
	const truth = declarativeStageMatches(stage, index, statement, spec, cli);
	if (truth === "unknown")
		return { truth, reason: cli?.status === "unknown" ? cli.reason : "shell-evidence-unavailable" };
	return { truth, reason: undefined };
}

function declarativeStatementApplies(
	spec: CommandShapeSpec,
	statement: readonly Stage[],
	decoded: ReadonlyMap<Stage, CliEvidence>,
	reasons: Set<string>,
	onMatch: (stage: Stage) => void,
): Truth {
	let applies: Truth = false;
	for (let index = 0; index < statement.length; index++) {
		const evaluated = declarativeStageTruth(spec, statement, index, decoded);
		if (evaluated.truth === true) {
			onMatch(statement[index]);
			return true;
		}
		if (evaluated.truth === "unknown") {
			applies = "unknown";
			if (evaluated.reason) reasons.add(evaluated.reason);
		}
	}
	return applies;
}

/** Evaluate one command-shape matcher with fixed decoded Git evidence. */
function evaluateDeclarativeRecord(
	record: RuleRecord,
	statements: readonly Statement[],
	decoded: ReadonlyMap<Stage, CliEvidence>,
	parsed: ShellEvidence,
	onMatch: (stage: Stage) => void,
): { applies: Truth; reasons: string[] } {
	const spec =
		record.matcher.kind === "declarative" && record.matcher.language === "command-shape/v1"
			? record.matcher.spec
			: undefined;
	if (!spec) return { applies: false, reasons: [] };
	const reasons = new Set(spec.cli ? parsed.reasons.filter((reason) => !CONTROL_GRAMMAR_REASONS.has(reason)) : []);
	let applies: Truth = reasons.size ? "unknown" : false;
	for (const statement of statements) {
		const statementTruth = declarativeStatementApplies(spec, statement, decoded, reasons, onMatch);
		if (statementTruth === true) return { applies: true, reasons: [] };
		if (statementTruth === "unknown") applies = "unknown";
	}
	return { applies, reasons: [...reasons].slice(0, 16) };
}

/** True-only convenience view over the same evidence evaluator. */
export function matchRuleRecords(
	tool: string,
	captured: string,
	records: Iterable<RuleRecord>,
	context: RuleMatchContext,
	resolveMatcher: CodeMatcherResolver = resolveCodeMatcher,
): RuleRecord[] {
	const all = [...records];
	const evidence = evaluateCommandRecords(tool, captured, all, context, resolveMatcher);
	return all.filter((record) => evidence.get(record.id) === true);
}

function installedRecords(): RuleRecord[] {
	return PACKAGE_CATALOG.map((row) => ({
		id: row.id,
		source: { kind: "package" },
		matcher: structuredClone(row.matcher),
		definition: {
			purpose: row.purpose,
			authority: row.authority,
			...(row.applicability ? { applicability: structuredClone(row.applicability) } : {}),
			revision: row.revision,
			state: "active",
			effect: row.effect,
			note: row.note,
			...(row.suggestion ? { suggestion: structuredClone(row.suggestion) } : {}),
			...(row.scope ? { scope: structuredClone(row.scope) } : {}),
		},
		matcherAvailable: true,
		staleOverride: false,
	}));
}

/** Convenience classifier over installed package defaults only. */
export function classify(tool: string, input: Record<string, unknown>): string[] {
	const captured = captureFor(tool, input);
	if (captured === undefined) return [];
	return matchRuleRecords(tool, captured, installedRecords(), { cwd: process.cwd() }).map((record) => record.id);
}

/** Installed package guidance retained for callers that only have historical ids. */
export function notesFor(tool: string, ruleIds: readonly string[]): string[] {
	if (tool !== "bash") return [];
	const notes: string[] = [];
	for (const id of ruleIds) {
		const note = PACKAGE_CATALOG.find((row) => row.id === id)?.note;
		if (note !== undefined && !notes.includes(note)) notes.push(note);
	}
	return notes;
}
