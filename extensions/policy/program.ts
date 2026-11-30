/** Closed facts grammar and private correction plans. No action commits occur here. */

import {
	arr,
	compile,
	int,
	obj,
	opt,
	str,
	type JsonSchema,
	type Schema,
	type Static,
	union,
} from "@earendil-works/pi-schema";
import { type CommandEvidence, captureEvidence, type RuleEvidence } from "./compiler.ts";
import {
	cloneJson,
	DataNameSchema,
	type DataSnapshot,
	isOwnedInput,
	lookupData,
	type OwnedInput,
	ownInput,
	readPath,
	type Scalar,
	ScalarSchema,
	safeKey,
	type Truth,
	UNKNOWN,
	validPath,
	type PreparedNamedData,
	type PreparedSchema,
	prepareSchema,
} from "./data.ts";
import type { PolicyMode } from "./mode.ts";
import type { RuleMatchContext } from "./rule.ts";
import type { ObservationState, StateView } from "./state.ts";

export type { Truth } from "./data.ts";
export { UNKNOWN } from "./data.ts";
export const RULE_CAPACITY = { catalog: 1280, active: 1280 } as const;
export const GUIDANCE_BYTES = 2048;
export const GUIDANCE_PREFIX = "[policy]";
export const PROGRAM_LIMITS = {
	rules: RULE_CAPACITY.active,
	nodes: 128,
	depth: 8,
	children: 16,
	paths: 16,
	data: 16,
	text: 2000,
} as const;
export type Condition =
	| { all: Condition[] }
	| { any: Condition[] }
	| { not: Condition }
	| {
			op:
				| "eq"
				| "in"
				| "exists"
				| "type"
				| "gt"
				| "gte"
				| "lt"
				| "lte"
				| "starts-with"
				| "ends-with"
				| "contains"
				| "lookup";
			path: string[];
			value?: Scalar | Scalar[];
			table?: string;
	  };
export interface StateSpec {
	observe: Condition;
	resetWhen?: Condition;
	keyPath?: string[];
	totalPath?: string[];
	/** The last maxEvents matching completions intersected with the age bound. */
	window?: { maxEvents: number; maxAgeMs: number };
	cooldownMs?: number;
	once?: "period" | "turn";
	expiresAfterMs?: number;
}
export type ProgramAction =
	| { kind: "deny" }
	| { kind: "require-approval" }
	| { kind: "rename-key"; path: string[]; from: string; to: string }
	| { kind: "substitute"; path: string[]; table: string; stage?: "logical-target" | "values" }
	| { kind: "assert-error" }
	| { kind: "guide"; text: string }
	| { kind: "observe"; label: string };
/** Every program phase; `ProgramPhase` derives from this list. */
export const PROGRAM_PHASES = Object.freeze(["input", "result", "completion", "context"] as const);
export type ProgramPhase = (typeof PROGRAM_PHASES)[number];
/** The phases each action runs in. Its keys are every action kind, so a new kind cannot go unlisted. */
const ACTION_PHASES: Readonly<Record<ProgramAction["kind"], readonly ProgramPhase[]>> = Object.freeze({
	deny: ["input"],
	"require-approval": ["input"],
	"rename-key": ["input"],
	substitute: ["input"],
	"assert-error": ["result"],
	guide: PROGRAM_PHASES,
	observe: ["completion"],
});
/** Every action kind that a facts program, an evaluation record, or a capability report can name. */
export const PROGRAM_ACTIONS: readonly ProgramAction["kind"][] = Object.freeze(
	Object.keys(ACTION_PHASES) as ProgramAction["kind"][],
);
export interface ArgumentCodec {
	argumentsPath: string[];
	operationPath?: string[];
}
export interface FactsProgram {
	phase: ProgramPhase;
	selector?: { tools?: string[]; operations?: string[]; codec?: ArgumentCodec };
	when: Condition;
	action: ProgramAction;
	onUnavailable: "skip" | "deny";
	inputView?: "original" | "effective";
	data?: string[];
	state?: StateSpec;
}
const StringEnum = <const T extends readonly string[]>(values: T): Schema<T[number]> => ({
	type: "string",
	enum: [...values],
});
const StringLiteral = <const V extends string>(value: V): Schema<V> => ({ type: "string", const: value });
const objectUnion = <S extends readonly Schema[]>(schemas: S): Schema<Static<S[number]>> => ({
	...union(schemas),
	type: "object",
});
const ScalarValueSchema: Schema = {
	type: ["string", "number", "boolean", "null", "array"],
	maxLength: 4096,
	items: ScalarSchema,
	maxItems: 64,
};
const PathSchema = arr(str({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 16 });
const ParentPathSchema = arr(str({ minLength: 1, maxLength: 128 }), { maxItems: 16 });
const closed = { open: false };
function conditionShape<C extends Schema>(child: C) {
	return objectUnion([
		obj({ all: arr(child, { minItems: 1, maxItems: PROGRAM_LIMITS.children }) }, closed),
		obj({ any: arr(child, { minItems: 1, maxItems: PROGRAM_LIMITS.children }) }, closed),
		obj({ not: child }, closed),
		obj(
			{
				op: StringEnum([
					"eq",
					"in",
					"exists",
					"type",
					"gt",
					"gte",
					"lt",
					"lte",
					"starts-with",
					"ends-with",
					"contains",
					"lookup",
				]),
				path: PathSchema,
				value: opt(ScalarValueSchema),
				table: opt(DataNameSchema),
			},
			closed,
		),
	]);
}
const conditionReference: Schema<Condition> = { $ref: "#/$defs/Condition" };
const conditionDefinitions = {
	$defs: {
		Condition: objectUnion([
			obj({ all: arr(conditionReference, { minItems: 1, maxItems: PROGRAM_LIMITS.children }) }),
			obj({ any: arr(conditionReference, { minItems: 1, maxItems: PROGRAM_LIMITS.children }) }),
			obj({ not: conditionReference }),
			obj({
				op: StringEnum([
					"eq",
					"in",
					"exists",
					"type",
					"gt",
					"gte",
					"lt",
					"lte",
					"starts-with",
					"ends-with",
					"contains",
					"lookup",
				]),
				path: { ...PathSchema },
				value: opt({ ...ScalarValueSchema }),
				table: opt({ ...DataNameSchema }),
			}),
		]),
	},
};
export const ConditionSchema: Schema<Condition> = { ...conditionReference, ...conditionDefinitions };

export const PROPOSAL_CONDITION_GRAMMAR = `Conditions use exactly one of {all:[conditions]}, {any:[conditions]}, {not:condition}, or {op,path,value?,table?}. Nested conditions use the same leaf operators and field types. All/any arrays have 1-${PROGRAM_LIMITS.children} children. Conditions share a ${PROGRAM_LIMITS.nodes}-node budget across applicability, when, observe, and resetWhen; maximum nesting depth is ${PROGRAM_LIMITS.depth} from each root. Every nested object receives strict local validation. Read policy_rules view=authoring for operator semantics.`;

/** Provider descriptions stop at child objects; recursive validation owns every nested condition. */
export const ProposalConditionSchema = conditionShape(
	obj(
		{},
		{
			open: true,
			description: "Nested condition; same grammar. See policy_rules view=authoring.",
		},
	),
);
function stateShape<C extends Schema>(condition: C) {
	return obj(
		{
			observe: condition,
			resetWhen: opt(condition),
			keyPath: opt({
				...PathSchema,
				minItems: 2,
				description:
					"Input fact path for per-key observation counts. Starts with input. Propose a keyed rule only when every reader of this policy directory supports keyPath.",
			}),
			totalPath: opt(PathSchema),
			window: opt(
				obj(
					{
						maxEvents: int({ minimum: 1, maximum: 1024 }),
						maxAgeMs: int({ minimum: 1, maximum: 86400000 }),
					},
					closed,
				),
			),
			cooldownMs: opt(int({ minimum: 0, maximum: 86400000 })),
			once: opt(StringEnum(["period", "turn"])),
			expiresAfterMs: opt(int({ minimum: 1, maximum: 86400000 })),
		},
		closed,
	);
}
function programShape<C extends Schema>(condition: C) {
	return obj(
		{
			phase: StringEnum(PROGRAM_PHASES),
			selector: opt(
				obj(
					{
						tools: opt(arr(str({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 64 })),
						operations: opt(arr(str({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 64 })),
						codec: opt(
							obj(
								{
									argumentsPath: PathSchema,
									operationPath: opt(PathSchema),
								},
								closed,
							),
						),
					},
					closed,
				),
			),
			when: condition,
			action: objectUnion([
				obj({ kind: StringLiteral("deny") }, closed),
				obj({ kind: StringLiteral("require-approval") }, closed),
				obj(
					{
						kind: StringLiteral("rename-key"),
						path: ParentPathSchema,
						from: str({ minLength: 1, maxLength: 128 }),
						to: str({ minLength: 1, maxLength: 128 }),
					},
					closed,
				),
				obj(
					{
						kind: StringLiteral("substitute"),
						path: PathSchema,
						table: DataNameSchema,
						stage: opt(StringEnum(["logical-target", "values"])),
					},
					closed,
				),
				obj({ kind: StringLiteral("assert-error") }, closed),
				obj({ kind: StringLiteral("guide"), text: str({ minLength: 1, maxLength: PROGRAM_LIMITS.text }) }, closed),
				obj({ kind: StringLiteral("observe"), label: str({ minLength: 1, maxLength: 80 }) }, closed),
			]),
			onUnavailable: StringEnum(["skip", "deny"]),
			inputView: opt(StringEnum(["original", "effective"])),
			data: opt(arr(DataNameSchema, { maxItems: PROGRAM_LIMITS.data, uniqueItems: true })),
			state: opt(stateShape(condition)),
		},
		closed,
	);
}
export const ProposalProgramSchema = programShape(ProposalConditionSchema);
export const FactsProgramSchema: Schema<FactsProgram> = {
	...programShape(conditionReference),
	...conditionDefinitions,
};
const programValidator = compile(FactsProgramSchema);
const conditionValidator = compile(ConditionSchema);
const roots = new Set([
	"input",
	"original",
	"outer",
	"originalOuter",
	"result",
	"outcome",
	"state",
	"tool",
	"operation",
	"schema",
	"data",
	"context",
]);

function typedConditionValueError(condition: LeafCondition): string | undefined {
	if (["gt", "gte", "lt", "lte"].includes(condition.op) && typeof condition.value !== "number")
		return "Numeric condition requires a number";
	if (["starts-with", "ends-with", "contains"].includes(condition.op) && typeof condition.value !== "string")
		return "String condition requires a string";
	if (
		condition.op === "type" &&
		!["string", "number", "integer", "boolean", "null", "array", "object"].includes(String(condition.value))
	)
		return "Unknown JSON type";
	return undefined;
}

function conditionValueError(condition: LeafCondition): string | undefined {
	if (condition.op === "exists")
		return condition.value !== undefined || condition.table !== undefined ? "exists has no value or table" : undefined;
	if (condition.op === "lookup")
		return !condition.table || !["missing", "unique", "ambiguous"].includes(String(condition.value))
			? "lookup requires a table and lookup status"
			: undefined;
	if (condition.table !== undefined) return "Only lookup accepts a table";
	if (condition.value === undefined) return "Condition requires a value";
	if (condition.op === "in")
		return !Array.isArray(condition.value) || condition.value.length === 0
			? "in requires a nonempty scalar array"
			: undefined;
	if (Array.isArray(condition.value)) return "Only in accepts an array";
	return typedConditionValueError(condition);
}

function leafConditionError(condition: LeafCondition): string | undefined {
	if (!validPath(condition.path) || !roots.has(condition.path[0]))
		return "Condition requires a safe declared fact path";
	return conditionValueError(condition);
}

function conditionError(condition: Condition, budget: { nodes: number }, depth = 0): string | undefined {
	if (++budget.nodes > PROGRAM_LIMITS.nodes || depth > PROGRAM_LIMITS.depth) return "Condition exceeds grammar bounds";
	if ("all" in condition || "any" in condition) {
		const children = "all" in condition ? condition.all : condition.any;
		for (const child of children) {
			const error = conditionError(child, budget, depth + 1);
			if (error) return error;
		}
		return undefined;
	}
	if ("not" in condition) return conditionError(condition.not, budget, depth + 1);
	return leafConditionError(condition);
}

function bindingsValid(condition: Condition, bindings: ReadonlySet<string>): boolean {
	return "all" in condition
		? condition.all.every((child) => bindingsValid(child, bindings))
		: "any" in condition
			? condition.any.every((child) => bindingsValid(child, bindings))
			: "not" in condition
				? bindingsValid(condition.not, bindings)
				: condition.op !== "lookup" || bindings.has(condition.table ?? "");
}

/** Applicability and the approved program share one condition budget and data authority. */
export function validateApplicability(value: unknown, program?: FactsProgram): string | undefined {
	try {
		const copied = cloneJson(value);
		if (!conditionValidator.check(copied)) return "Invalid applicability condition shape";
		const condition = copied as Condition;
		const budget = { nodes: 0 };
		for (const entry of [condition, program?.when, program?.state?.observe, program?.state?.resetWhen]) {
			if (!entry) continue;
			const error = conditionError(entry, budget);
			if (error) return error;
		}
		return bindingsValid(condition, new Set(program?.data ?? []))
			? undefined
			: "Applicability requires declared data bindings";
	} catch {
		return "Applicability exceeds bounds or contains unsafe JSON";
	}
}

/** Phase, action, and path compatibility for one validated facts program. */
function programActionError(program: FactsProgram): string | undefined {
	if (!ACTION_PHASES[program.action.kind].includes(program.phase)) return "Action is unavailable in this phase";
	if (program.onUnavailable === "deny" && program.phase !== "input")
		return "Unavailable denial requires the input phase";
	if (program.action.kind === "require-approval" && (program.inputView !== undefined || program.state !== undefined))
		return "Approval gates always use final input and do not use observation state";
	if (program.inputView && program.phase !== "input") return "inputView requires the input phase";
	if (program.inputView === "effective" && program.action.kind !== "deny" && program.action.kind !== "guide")
		return "Only denial or guidance uses an effective-input gate";
	if ("path" in program.action && !validPath(program.action.path, program.action.kind === "rename-key"))
		return "Unsafe correction path";
	if (
		program.action.kind === "rename-key" &&
		(!safeKey(program.action.from) || !safeKey(program.action.to) || program.action.from === program.action.to)
	)
		return "Invalid key rename";
	return undefined;
}

/** Selector, codec, and data-binding compatibility for one validated facts program. */
function programSelectorError(program: FactsProgram): string | undefined {
	const selector = program.selector;
	if (
		selector?.codec &&
		(!validPath(selector.codec.argumentsPath) ||
			(selector.codec.operationPath && !validPath(selector.codec.operationPath)))
	)
		return "Unsafe codec path";
	if (
		selector?.codec &&
		(program.action.kind === "rename-key" ||
			(program.action.kind === "substitute" && program.action.stage !== "logical-target"))
	)
		return "Decoded argument corrections are unsupported; use a direct-tool correction";
	const bindings = new Set(program.data ?? []);
	if (program.action.kind === "substitute" && !bindings.has(program.action.table))
		return "Substitution table requires a declared data binding";
	if (
		![program.when, program.state?.observe, program.state?.resetWhen].every(
			(entry) => !entry || bindingsValid(entry, bindings),
		)
	)
		return "Lookup requires a declared data binding";
	return undefined;
}

function programConditionsError(program: FactsProgram, budget: { nodes: number }): string | undefined {
	for (const condition of [program.when, program.state?.observe, program.state?.resetWhen]) {
		if (condition) {
			const error = conditionError(condition, budget);
			if (error) return error;
		}
	}
	return undefined;
}

function programStateError(program: FactsProgram): string | undefined {
	const { keyPath, totalPath } = program.state ?? {};
	if (keyPath && (!validPath(keyPath) || keyPath.length < 2 || keyPath[0] !== "input"))
		return "Observation keyPath requires a safe path to an input field";
	if (keyPath && program.phase === "context") return "Observation keyPath requires a tool call phase";
	if (totalPath && (!validPath(totalPath) || !roots.has(totalPath[0]))) return "Invalid aggregate total path";
	return undefined;
}

export function validateFactsProgram(value: unknown): string | undefined {
	try {
		const copied = cloneJson(value);
		if (!programValidator.check(copied)) return "Invalid facts program shape";
		const program = copied as FactsProgram;
		const conditionsError = programConditionsError(program, { nodes: 0 });
		if (conditionsError) return conditionsError;
		const stateError = programStateError(program);
		if (stateError) return stateError;
		if (program.phase === "context" && program.selector && !program.state)
			return "Context selectors require an observation state";
		if (
			program.action.kind === "guide" &&
			(!program.action.text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim() ||
				Buffer.byteLength(`${GUIDANCE_PREFIX} ${program.action.text}`, "utf8") > GUIDANCE_BYTES)
		)
			return "Guidance exceeds its UTF-8 projection bound or has no text";
		const actionError = programActionError(program);
		if (actionError) return actionError;
		const selectorError = programSelectorError(program);
		if (selectorError) return selectorError;
		return undefined;
	} catch {
		return "Facts program exceeds bounds or contains unsafe JSON";
	}
}

interface ConditionBudget {
	nodes: number;
}

function typeComparison(value: unknown, expected: unknown): Truth {
	if (expected === "null") return value === null;
	if (expected === "array") return Array.isArray(value);
	if (expected === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
	if (expected === "integer") return typeof value === "number" && Number.isInteger(value);
	return typeof value === expected;
}

function numericComparison(value: unknown, expected: unknown, op: "gt" | "gte" | "lt" | "lte"): Truth {
	if (op === "gt") return typeof value === "number" && typeof expected === "number" && value > expected;
	if (op === "gte") return typeof value === "number" && typeof expected === "number" && value >= expected;
	if (op === "lt") return typeof value === "number" && typeof expected === "number" && value < expected;
	if (op === "lte") return typeof value === "number" && typeof expected === "number" && value <= expected;
	return "unknown";
}

function stringComparison(value: unknown, expected: unknown, op: "starts-with" | "ends-with" | "contains"): Truth {
	if (op === "starts-with")
		return typeof value === "string" && typeof expected === "string" && value.startsWith(expected);
	if (op === "ends-with") return typeof value === "string" && typeof expected === "string" && value.endsWith(expected);
	if (op === "contains") return typeof value === "string" && typeof expected === "string" && value.includes(expected);
	return "unknown";
}

/** Kleene comparison of one actual value against its declared expectation. */
function compareValue(value: unknown, expected: unknown, op: LeafCondition["op"]): Truth {
	if (op === "type") return typeComparison(value, expected);
	if (op === "in") return Array.isArray(expected) ? expected.some((candidate) => candidate === value) : "unknown";
	if (op === "gt" || op === "gte" || op === "lt" || op === "lte") return numericComparison(value, expected, op);
	if (op === "starts-with" || op === "ends-with" || op === "contains") return stringComparison(value, expected, op);
	return value === expected;
}

type LeafCondition = Extract<Condition, { op: string; path: string[] }>;

function evaluateLeaf(entry: LeafCondition, facts: Record<string, unknown>): Truth {
	const found = readPath(facts, entry.path);
	if (found.value === UNKNOWN) return "unknown";
	if (entry.op === "exists") return found.exists;
	if (!found.exists || found.value === undefined) return "unknown";
	if (entry.op !== "lookup") return compareValue(found.value, entry.value, entry.op);
	const data = readPath(facts, ["data", entry.table ?? ""]);
	const lookup = lookupData(data.value as DataSnapshot | undefined, found.value);
	return lookup.status === "unavailable" ? "unknown" : lookup.status === entry.value;
}

function evaluateComposition(
	entry: Condition,
	facts: Record<string, unknown>,
	budget: ConditionBudget,
	depth: number,
): Truth {
	const children: readonly Condition[] = "all" in entry ? entry.all : "any" in entry ? entry.any : [];
	if (!children.length || children.length > PROGRAM_LIMITS.children) return "unknown";
	const values = children.map((child: Condition) => evaluateEntry(child, facts, budget, depth + 1));
	if ("all" in entry) return values.includes(false) ? false : values.includes("unknown") ? "unknown" : true;
	return values.includes(true) ? true : values.includes("unknown") ? "unknown" : false;
}

function evaluateEntry(
	entry: Condition,
	facts: Record<string, unknown>,
	budget: ConditionBudget,
	depth: number,
): Truth {
	if (++budget.nodes > PROGRAM_LIMITS.nodes || depth > PROGRAM_LIMITS.depth) return "unknown";
	if ("not" in entry) {
		const truth = evaluateEntry(entry.not, facts, budget, depth + 1);
		return truth === "unknown" ? truth : !truth;
	}
	if ("all" in entry || "any" in entry) return evaluateComposition(entry, facts, budget, depth);
	return evaluateLeaf(entry, facts);
}

/** Kleene logic preserves unavailable evidence under negation and composition. */
export function evaluateCondition(condition: Condition, facts: Record<string, unknown>): Truth {
	const budget: ConditionBudget = { nodes: 0 };
	try {
		return evaluateEntry(condition, facts, budget, 0);
	} catch {
		return "unknown";
	}
}

export interface ProgramStep extends FactsProgram {
	/** A later step requires a true input match from this admitted call. */
	requiresMatch?: boolean;
}
export interface ProgramRule {
	id: string;
	revision: string;
	program: ProgramStep;
	applicability?: Condition;
	/** Internal steps share the rule identity and its single observation period. */
	steps?: ProgramStep[];
	evidence?: RuleEvidence;
	projectionModes?: PolicyMode[];
}
export function programSteps(rule: ProgramRule): ProgramRule[] {
	return [rule.program, ...(rule.steps ?? [])].map((program) => ({ ...rule, program, steps: undefined }));
}
export interface EvaluationContext {
	tool: string;
	operation?: string;
	facts?: Record<string, unknown>;
	data?: Record<string, DataSnapshot>;
	states?: Record<string, StateView>;
	observation?: { state: ObservationState; turn: number };
	schema?: JsonSchema;
	/** Boundary-prepared schema; absent for direct evaluation calls. */
	preparedSchema?: PreparedSchema;
	/** One schema-truth cache shared by every phase of one tool operation. */
	schemaTruth?: Map<unknown, Truth>;
	/** Boundary-prepared named data; absent for direct evaluation calls. */
	namedData?: PreparedNamedData;
	now?: number;
	/** False keeps candidate effects hypothetical and checks effective gates on actual input. */
	applyCorrections?: boolean;
	mode?: PolicyMode;
	scope?: RuleMatchContext;
	/** Input evidence uses a fixed snapshot; later phases use admitted matches. */
	evidence?: ReadonlyMap<string, Truth> & {
		readonly reasons?: ReadonlyMap<string, readonly string[]>;
		readonly segments?: ReadonlyMap<string, string>;
		readonly suggestions?: ReadonlyMap<string, readonly string[]>;
	};
	matched?: ReadonlySet<string>;
	staleRules?: ReadonlySet<string>;
}
export interface ProgramEvaluation {
	id: string;
	revision: string;
	phase: ProgramPhase;
	inputView?: "original" | "effective";
	applicable: Truth;
	truth: Truth;
	action: ProgramAction;
	unavailable: boolean;
	/** Fixed evidence codes only, without raw arguments or command text. */
	unavailableReasons?: readonly string[];
	/** Immediate inspection only; metadata projection excludes command text. */
	matchedSegment?: string;
	/** Immediate command guidance only; excluded from telemetry metadata. */
	commandSuggestions?: readonly string[];
	deny: boolean;
}
export interface InputPlan {
	candidate?: Record<string, unknown>;
	changed: boolean;
	denied: boolean;
	valid: boolean;
	evaluations: ProgramEvaluation[];
	problems: string[];
	matches: string[];
	corrections: { id: string; stage: "logical-target" | "keys" | "values"; path: string[] }[];
}

function decoded(input: unknown, codec: ArgumentCodec | undefined): unknown {
	if (!codec) return input;
	const raw = readPath(input, codec.argumentsPath).value;
	if (typeof raw !== "string") return UNKNOWN;
	if (Buffer.byteLength(raw, "utf8") > 131072) return UNKNOWN;
	try {
		const value = cloneJson(JSON.parse(raw));
		return value !== null && typeof value === "object" && !Array.isArray(value) ? value : UNKNOWN;
	} catch {
		return UNKNOWN;
	}
}

export type ProgramFacts = Record<string, unknown>;

/** Facts, schema truth, and applicability reused across one evaluation phase. */
export interface EvaluationFrame {
	readonly now: number;
	readonly turn: number;
	/** Input before any correction in this frame. */
	readonly original: OwnedInput | undefined;
	readonly schema: PreparedSchema;
	readonly namedData: Readonly<Record<string, DataSnapshot>>;
	factsFor(rule: ProgramRule, candidate?: OwnedInput, original?: OwnedInput): ProgramFacts;
	applicabilityFor(rule: ProgramRule, candidate?: OwnedInput, original?: OwnedInput): Truth;
	checkSchema(value: unknown): Truth;
}

class PreparedFrame implements EvaluationFrame {
	readonly now: number;
	readonly turn: number;
	readonly original: OwnedInput | undefined;
	readonly schema: PreparedSchema;
	readonly namedData: Readonly<Record<string, DataSnapshot>>;
	private readonly context: EvaluationContext;
	private readonly facts = new Map<unknown, Map<unknown, Map<string, ProgramFacts>>>();
	private readonly applicability = new Map<unknown, Map<unknown, Map<string, Truth>>>();
	private readonly schemaTruth = new Map<unknown, Truth>();

	constructor(context: EvaluationContext, original?: OwnedInput) {
		this.context = context;
		this.now = context.now ?? 0;
		const turnFact = context.facts?.turn;
		this.turn = typeof turnFact === "number" ? turnFact : 0;
		this.original = original ?? (context.facts?.original as OwnedInput | undefined);
		this.schema = context.preparedSchema ?? prepareSchema(context.schema);
		this.namedData = context.data ?? {};
	}

	checkSchema(value: unknown): Truth {
		if (value === undefined || (value as unknown) === UNKNOWN) return "unknown";
		const shared = this.context.schemaTruth;
		const cached = shared ? shared.get(value) : this.schemaTruth.get(value);
		if (cached !== undefined) return cached;
		const truth = this.schema.checkOwned(value as OwnedInput);
		if (shared) shared.set(value, truth);
		else this.schemaTruth.set(value, truth);
		return truth;
	}

	private keys(
		candidate: OwnedInput | undefined,
		original: OwnedInput | undefined,
	): { outer: unknown; originalOuter: unknown } {
		const outer = candidate === undefined ? this.context.facts?.input : candidate;
		const originalOuter = original ?? (Object.hasOwn(this.context.facts ?? {}, "original") ? this.original : outer);
		return { outer, originalOuter };
	}

	private cache<T>(
		entries: Map<unknown, Map<unknown, Map<string, T>>>,
		originalOuter: unknown,
		outer: unknown,
	): Map<string, T> {
		const byOriginal = entries.get(originalOuter) ?? new Map<unknown, Map<string, T>>();
		const byCandidate = byOriginal.get(outer) ?? new Map<string, T>();
		byOriginal.set(outer, byCandidate);
		entries.set(originalOuter, byOriginal);
		return byCandidate;
	}

	factsFor(rule: ProgramRule, candidate?: OwnedInput, original?: OwnedInput): ProgramFacts {
		const context = this.context;
		const { outer, originalOuter } = this.keys(candidate, original);
		const cache = this.cache(this.facts, originalOuter, outer);
		const cached = cache.get(rule.id);
		if (cached) return cached;
		const codec = rule.program.selector?.codec;
		const args = decoded(outer, codec);
		const operation = codec?.operationPath ? readPath(outer, codec.operationPath).value : context.operation;
		const schemaTruth = codec ? "unknown" : this.checkSchema(args);
		const facts: ProgramFacts = {
			...context.facts,
			tool: context.tool || UNKNOWN,
			operation: operation ?? UNKNOWN,
			input: args ?? UNKNOWN,
			original: decoded(originalOuter, codec) ?? UNKNOWN,
			outer: outer ?? UNKNOWN,
			originalOuter: originalOuter ?? UNKNOWN,
			state: context.states?.[rule.id] ?? context.facts?.state ?? UNKNOWN,
			data: context.data ?? {},
			schema: { valid: schemaTruth === "unknown" ? UNKNOWN : schemaTruth },
		};
		if (rule.program.state?.keyPath) {
			const observation = context.observation;
			facts.state = observation?.state.viewFor(rule.id, facts, this.now, observation.turn) ?? UNKNOWN;
		}
		cache.set(rule.id, facts);
		return facts;
	}

	applicabilityFor(rule: ProgramRule, candidate?: OwnedInput, original?: OwnedInput): Truth {
		if (!rule.applicability) return true;
		const { outer, originalOuter } = this.keys(candidate, original);
		const cache = this.cache(this.applicability, originalOuter, outer);
		const cached = cache.get(rule.id);
		if (cached !== undefined) return cached;
		const truth = evaluateCondition(rule.applicability, this.factsFor(rule, candidate, original));
		cache.set(rule.id, truth);
		return truth;
	}
}

/** Build one frame from a boundary context, or a direct evaluation call. */
export function createEvaluationFrame(context: EvaluationContext, original?: OwnedInput): EvaluationFrame {
	return new PreparedFrame(context, original);
}

export function programFacts(
	rule: ProgramRule,
	context: EvaluationContext,
	input?: unknown,
	original?: unknown,
): ProgramFacts {
	return createEvaluationFrame(context, original as OwnedInput | undefined).factsFor(
		rule,
		input as OwnedInput | undefined,
		original as OwnedInput | undefined,
	);
}

/** Capture only rules whose applicability facts authorize this snapshot. */
export function captureProgramEvidence(
	rules: readonly ProgramRule[],
	context: EvaluationContext,
	input?: unknown,
	original?: unknown,
	frame?: EvaluationFrame,
): CommandEvidence {
	const evaluator = frame ?? createEvaluationFrame(context, original as OwnedInput | undefined);
	const applicable = new Map(
		rules.map((rule) => [
			rule.id,
			evaluator.applicabilityFor(rule, input as OwnedInput | undefined, original as OwnedInput | undefined),
		]),
	);
	const evidence = captureEvidence(
		rules.filter((rule) => applicable.get(rule.id) === true),
		context.tool,
		input ?? context.facts?.input,
		context.scope ?? { cwd: "" },
	);
	for (const rule of rules) {
		const truth = applicable.get(rule.id) ?? "unknown";
		if (rule.evidence && truth !== true) evidence.set(rule.id, truth);
	}
	return evidence;
}

/** Tool and operation selector truth for one compiled rule. */
function selectorTruth(rule: ProgramRule, context: EvaluationContext, facts: Record<string, unknown>): Truth {
	const program = rule.program;
	if (program.phase !== "context" && program.selector?.tools && !program.selector.tools.includes(context.tool))
		return false;
	if (program.phase !== "context" && program.selector?.operations) {
		const operation = facts.operation;
		const selected: Truth =
			operation === UNKNOWN || typeof operation !== "string"
				? "unknown"
				: program.selector.operations.includes(operation);
		return selected === false ? false : selected === "unknown" ? "unknown" : true;
	}
	return true;
}

/** Evidence, match, and projection-mode gates for one compiled rule. */
function truthGates(rule: ProgramRule, context: EvaluationContext, truth: Truth): Truth {
	const program = rule.program;
	if (truth !== false && rule.evidence) {
		const evidence = context.evidence?.get(rule.id) ?? context.matched?.has(rule.id) ?? "unknown";
		truth = evidence === false ? false : truth === "unknown" || evidence === "unknown" ? "unknown" : true;
	}
	if (truth !== false && program.requiresMatch && !context.matched?.has(rule.id)) truth = false;
	if (
		truth !== false &&
		program.phase !== "input" &&
		program.action.kind === "guide" &&
		rule.projectionModes &&
		!rule.projectionModes.includes(context.mode ?? "enforce")
	)
		truth = false;
	return truth;
}

/** Completed evaluation record with unavailable reasons and denial truth. */
function evaluationResult(
	rule: ProgramRule,
	context: EvaluationContext,
	applicable: Truth,
	truth: Truth,
): ProgramEvaluation {
	const program = rule.program;
	return {
		id: rule.id,
		revision: rule.revision,
		phase: program.phase,
		applicable,
		...(program.phase === "input" ? { inputView: program.inputView ?? "original" } : {}),
		truth,
		action: program.action,
		unavailable: truth === "unknown",
		...(truth === "unknown" && context.evidence?.reasons?.has(rule.id)
			? { unavailableReasons: context.evidence.reasons.get(rule.id) }
			: {}),
		...(truth === true && context.evidence?.segments?.has(rule.id)
			? { matchedSegment: context.evidence.segments.get(rule.id) }
			: {}),
		...(truth === true && context.evidence?.suggestions?.has(rule.id)
			? { commandSuggestions: context.evidence.suggestions.get(rule.id) }
			: {}),
		deny:
			applicable === true &&
			((truth === true && program.action.kind === "deny") || (truth === "unknown" && program.onUnavailable === "deny")),
	};
}

function evaluateRule(
	rule: ProgramRule,
	context: EvaluationContext,
	input?: unknown,
	original?: unknown,
	frame?: EvaluationFrame,
): ProgramEvaluation {
	const program = rule.program;
	const evaluator = frame ?? createEvaluationFrame(context, original as OwnedInput | undefined);
	const candidate = input as OwnedInput | undefined;
	const sourceInput = original as OwnedInput | undefined;
	const facts = evaluator.factsFor(rule, candidate, sourceInput);
	const applicable = evaluator.applicabilityFor(rule, candidate, sourceInput);
	let truth: Truth = applicable;
	if (truth !== false) {
		const selected = selectorTruth(rule, context, facts);
		truth = selected === false ? false : truth === "unknown" || selected === "unknown" ? "unknown" : true;
	}
	truth = truthGates(rule, context, truth);
	if (truth !== false) {
		const missing = program.data?.some((name) => context.data?.[name]?.status !== "ready");
		if (missing || truth === "unknown") truth = "unknown";
		else truth = evaluateCondition(program.when, facts);
	}
	return evaluationResult(rule, context, applicable, truth);
}
export function observationSelected(rule: ProgramRule, context: EvaluationContext, frame?: EvaluationFrame): Truth {
	return evaluateRule(
		{
			...rule,
			program: {
				...rule.program,
				phase: "completion",
				requiresMatch: false,
				when: { op: "exists", path: ["tool"] },
				action: { kind: "observe", label: "state" },
			},
		},
		context,
		undefined,
		undefined,
		frame,
	).truth;
}
export function evaluatePrograms(
	rules: readonly ProgramRule[],
	phase: ProgramPhase,
	context: EvaluationContext,
	frame?: EvaluationFrame,
): ProgramEvaluation[] {
	if (rules.length > PROGRAM_LIMITS.rules) throw new Error("Too many facts programs");
	const evaluator = frame ?? createEvaluationFrame(context);
	return rules
		.flatMap(programSteps)
		.filter((rule) => rule.program.phase === phase)
		.sort((left, right) => left.id.localeCompare(right.id))
		.map((rule) => evaluateRule(rule, context, undefined, undefined, evaluator));
}
function overlap(left: readonly string[], right: readonly string[]): boolean {
	return left.slice(0, Math.min(left.length, right.length)).every((part, index) => part === right[index]);
}
function parentAt(input: unknown, path: readonly string[]): Record<string, unknown> | undefined {
	const value = readPath(input, path).value;
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
function writeAt(input: unknown, path: readonly string[], value: unknown): boolean {
	if (!validPath(path)) return false;
	const parent = parentAt(input, path.slice(0, -1));
	const key = path.at(-1);
	if (!parent || key === undefined || !Object.hasOwn(parent, key)) return false;
	parent[key] = value;
	return true;
}
interface Patch {
	rule: ProgramRule;
	paths: string[][];
	apply: (input: Record<string, unknown>) => boolean;
}

interface PlanState {
	plan: InputPlan;
	original: OwnedInput | undefined;
	ordered: ProgramRule[];
	captured: ProgramRule[];
	rules: readonly ProgramRule[];
	context: EvaluationContext;
	frame: EvaluationFrame;
	matches: Set<string>;
	evidence: Map<unknown, CommandEvidence>;
	originalEvidence: ReadonlyMap<string, Truth>;
}

function freshPlan(): InputPlan {
	return {
		changed: false,
		denied: false,
		valid: true,
		evaluations: [],
		problems: [],
		matches: [],
		corrections: [],
	};
}

function captureEvidenceFor(
	state: PlanState,
	candidate: Record<string, unknown> | undefined,
): ReadonlyMap<string, Truth> {
	const cached = state.evidence.get(candidate);
	const evidence =
		cached ??
		captureProgramEvidence(
			state.rules.filter((rule) => !state.context.staleRules?.has(rule.id)),
			state.context,
			candidate,
			state.original,
			state.frame,
		);
	if (!cached) state.evidence.set(candidate, evidence);
	for (const [id, truth] of evidence) if (truth === true) state.matches.add(id);
	state.plan.matches = [...state.matches];
	return evidence;
}

function recordRule(
	state: PlanState,
	rule: ProgramRule,
	candidate: Record<string, unknown> | undefined,
	evidence?: ReadonlyMap<string, Truth>,
): ProgramEvaluation {
	const evaluation = evaluateRule(
		rule,
		{ ...state.context, evidence: evidence ?? state.originalEvidence },
		candidate,
		state.original,
		state.frame,
	);
	const action = evaluation.action.kind;
	if (
		candidate === undefined &&
		evaluation.truth === true &&
		(action === "require-approval" || action === "rename-key" || action === "substitute")
	) {
		evaluation.truth = "unknown";
		evaluation.unavailable = true;
		evaluation.deny = rule.program.onUnavailable === "deny";
	}
	state.plan.evaluations.push(evaluation);
	if (evaluation.truth === true) state.matches.add(rule.id);
	state.plan.matches = [...state.matches];
	state.plan.denied ||= evaluation.deny;
	return evaluation;
}

/** Stage-gated patch for one evaluated correction rule, or its plan problem. */
function correctionPatch(
	rule: ProgramRule,
	snapshot: Record<string, unknown>,
	context: EvaluationContext,
): { patch?: Patch; problem?: string; unknownTruth?: boolean } {
	const action = rule.program.action;
	if (action.kind === "rename-key") {
		const parent = parentAt(snapshot, action.path);
		if (!parent || !Object.hasOwn(parent, action.from)) return {};
		if (Object.hasOwn(parent, action.to)) return { problem: `${rule.id}: rename destination exists` };
		const paths = [
			[...action.path, action.from],
			[...action.path, action.to],
		];
		const apply = (value: Record<string, unknown>): boolean => {
			const object = parentAt(value, action.path);
			if (!object || !Object.hasOwn(object, action.from) || Object.hasOwn(object, action.to)) return false;
			object[action.to] = object[action.from];
			delete object[action.from];
			return true;
		};
		return { patch: { rule, paths, apply } };
	}
	if (action.kind !== "substitute") return {};
	const path = action.path;
	const current = readPath(snapshot, path);
	if (!current.exists || current.value === UNKNOWN) return {};
	const lookup = lookupData(context.data?.[action.table], current.value);
	if (lookup.status === "ambiguous") return { problem: `${rule.id}: substitution is ambiguous` };
	if (lookup.status !== "unique") return { unknownTruth: true };
	if (current.value === lookup.value) return {};
	const paths = [path];
	const apply = (value: Record<string, unknown>): boolean => writeAt(value, path, lookup.value);
	return { patch: { rule, paths, apply } };
}

/** Evaluate one correction rule on the stage snapshot and build its pending patch. */
function buildStagePatch(
	state: PlanState,
	stage: "logical-target" | "keys" | "values",
	rule: ProgramRule,
	snapshot: Record<string, unknown> | undefined,
	pending: Patch[],
): Patch | undefined {
	const plan = state.plan;
	const action = rule.program.action;
	const actionStage =
		action.kind === "rename-key" ? "keys" : action.kind === "substitute" ? (action.stage ?? "values") : undefined;
	if (actionStage !== stage) return undefined;
	const evaluation = recordRule(state, rule, snapshot);
	if (evaluation.truth !== true) return undefined;
	if (snapshot === undefined) return undefined;
	if (state.frame.checkSchema(null) === "unknown") {
		evaluation.truth = "unknown";
		evaluation.unavailable = true;
		evaluation.deny = rule.program.onUnavailable === "deny";
		plan.denied ||= evaluation.deny;
		return undefined;
	}
	const built = correctionPatch(rule, snapshot, state.context);
	if (built.unknownTruth) {
		evaluation.truth = "unknown";
		evaluation.unavailable = true;
		evaluation.deny = rule.program.onUnavailable === "deny";
		plan.denied ||= evaluation.deny;
		return undefined;
	}
	if (built.problem) {
		plan.valid = false;
		plan.problems.push(built.problem);
		return undefined;
	}
	const patch = built.patch;
	if (!patch) return undefined;
	if (pending.some((prior) => prior.paths.some((left) => patch.paths.some((right) => overlap(left, right))))) {
		plan.valid = false;
		plan.problems.push(`${rule.id}: conflicting correction writes`);
	}
	return patch;
}

function planCorrectionStage(state: PlanState, stage: "logical-target" | "keys" | "values"): void {
	const plan = state.plan;
	if (plan.denied || !plan.valid) return;
	const snapshot = plan.candidate;
	const patches: Patch[] = [];
	for (const rule of state.ordered) {
		const patch = buildStagePatch(state, stage, rule, snapshot, patches);
		if (patch) patches.push(patch);
	}
	if (!plan.valid || plan.denied || !patches.length || snapshot === undefined) return;
	let next: Record<string, unknown>;
	try {
		next = cloneJson(snapshot);
	} catch {
		plan.valid = false;
		plan.problems.push("Corrected input exceeds JSON bounds");
		return;
	}
	for (const patch of patches) {
		if (!patch.apply(next)) {
			plan.valid = false;
			plan.problems.push(`${patch.rule.id}: invalid correction target`);
			return;
		}
		plan.corrections.push({ id: patch.rule.id, stage, path: patch.paths[0] });
	}
	plan.candidate = next;
}

function finalizePlan(state: PlanState): void {
	const plan = state.plan;
	plan.changed = plan.corrections.length > 0;
	if (plan.valid && plan.changed) {
		try {
			plan.candidate = ownInput(plan.candidate);
		} catch {
			plan.valid = false;
			plan.problems.push("Corrected input exceeds JSON bounds");
		}
	}
	if (plan.valid && plan.changed && state.frame.checkSchema(plan.candidate) !== true) {
		plan.valid = false;
		plan.problems.push("Corrected input fails or lacks the tool schema");
	}
	if (
		state.context.applyCorrections !== false &&
		plan.changed &&
		state.captured.some(
			(rule) =>
				state.context.staleRules?.has(rule.id) &&
				rule.program.action.kind === "deny" &&
				rule.program.inputView === "effective" &&
				state.frame.applicabilityFor(rule, plan.candidate as OwnedInput, state.original) === true &&
				(!rule.program.selector?.tools || rule.program.selector.tools.includes(state.context.tool)),
		)
	) {
		plan.valid = false;
		plan.problems.push("Captured final-input rule observation periods changed before candidate validation");
	}
	const effective =
		state.context.applyCorrections === false || !plan.valid || plan.denied
			? state.original
			: (plan.candidate as OwnedInput);
	const effectiveEvidence = captureEvidenceFor(state, effective);
	for (const rule of state.ordered.filter(
		(entry) =>
			(entry.program.action.kind === "deny" || entry.program.action.kind === "guide") &&
			entry.program.inputView === "effective",
	))
		recordRule(state, rule, effective, effectiveEvidence);
	if (!plan.valid || plan.denied) {
		plan.candidate = state.original;
		plan.changed = false;
	}
}

/** Fixed stages use fixed snapshots. Any invalid or conflicting write invalidates the whole plan. */
export function planInput(
	rules: readonly ProgramRule[],
	input: Record<string, unknown> | undefined,
	context: EvaluationContext,
): InputPlan {
	const plan = freshPlan();
	if (rules.length > PROGRAM_LIMITS.rules) {
		plan.valid = false;
		plan.problems.push("Too many facts programs");
		return plan;
	}
	let original: OwnedInput | undefined;
	if (input !== undefined) {
		try {
			original = isOwnedInput(input) ? input : ownInput(input);
			plan.candidate = original;
		} catch {
			plan.valid = false;
			plan.problems.push("Input is unavailable or exceeds JSON bounds");
		}
	}
	if (original === undefined)
		context = { ...context, facts: { ...context.facts, input: undefined, original: undefined } };
	const captured = rules.flatMap(programSteps).filter((rule) => rule.program.phase === "input");
	const ordered = captured
		.filter((rule) => !context.staleRules?.has(rule.id))
		.sort((left, right) => left.id.localeCompare(right.id));
	const frame = createEvaluationFrame(context, original);
	const state: PlanState = {
		plan,
		original,
		ordered,
		captured,
		rules,
		context,
		frame,
		matches: new Set(),
		evidence: new Map(),
		originalEvidence: new Map(),
	};
	state.originalEvidence = captureEvidenceFor(state, original);
	for (const rule of ordered.filter(
		(entry) =>
			(entry.program.action.kind === "deny" || entry.program.action.kind === "guide") &&
			entry.program.inputView !== "effective",
	))
		recordRule(state, rule, original);
	for (const stage of ["logical-target", "keys", "values"] as const) planCorrectionStage(state, stage);
	finalizePlan(state);
	// Approval checks observe actual final input without admitting hypothetical command evidence.
	const approvalRules = ordered.filter((entry) => entry.program.action.kind === "require-approval");
	const approvalInput = context.applyCorrections === false ? state.original : plan.candidate;
	const approvalEvidence = approvalRules.length ? captureEvidenceFor(state, approvalInput) : undefined;
	for (const rule of approvalRules) {
		const evaluation = recordRule(state, rule, approvalInput, approvalEvidence);
		evaluation.inputView = "effective";
		evaluation.deny = evaluation.applicable === true && evaluation.truth !== false;
		plan.denied ||= evaluation.deny;
	}
	removeUnavailableCorrectionMatches(plan);
	return plan;
}

function removeUnavailableCorrectionMatches(plan: InputPlan): void {
	const unavailable = new Set(
		plan.evaluations
			.filter(
				({ truth, action }) => truth === "unknown" && (action.kind === "rename-key" || action.kind === "substitute"),
			)
			.map(({ id }) => id),
	);
	for (const { id, truth } of plan.evaluations) if (truth === true) unavailable.delete(id);
	plan.matches = plan.matches.filter((id) => !unavailable.has(id));
}
