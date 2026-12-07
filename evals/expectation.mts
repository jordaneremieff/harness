export interface Call {
	id?: string;
	batch?: number;
	name: string;
	args: Record<string, unknown>;
}

export interface Cue {
	kind: "user" | "notice" | "tool";
	text: string;
	task?: string;
	tools?: string[];
}

export interface Choice {
	calls: Call[];
	text: string;
	results: { callId?: string; name: string; text: string; error: boolean }[];
	complete: boolean;
}

export type Need = "act" | "abstain";
export type SetName = "optimisation" | "acceptance" | "confirmation";
export type Feature = { tool: string; sentence?: string } | { section: string; sentence?: string } | { notice: string };

export interface Expectation {
	id: string;
	extensions: string[];
	feature: Feature[];
	topic: string;
	scenario: Cue;
	control: Cue;
	distractor: Cue;
	cutRule: string;
	tools: string[];
	/** Score the first reply without delivering tool results, even in a multi-turn plan. */
	nextActionOnly?: true;
	sections?: Record<string, string>;
	replies?: Record<string, { text: string; error?: boolean }[]>;
	check: (choice: Readonly<Pick<Choice, "calls" | "results">>) => boolean;
	alternative?: Expectation["check"];
	/** Outcome evidenced by a scripted reply; null when the choice shows no outcome. */
	outcome?: (choice: Readonly<Pick<Choice, "calls" | "results">>) => boolean | null;
	examples: [Call[], Call[]];
	alternativeExample?: Call[];
	field?: (event: { calls: readonly Call[]; notice?: string }) => boolean;
	/** A structural mark depends on the calls, not their receipts. */
	fieldEvidence?: "call";
	rareCritical?: boolean;
	category?: "workaround";
}

export type StructuralMatch = "unmatched" | "marked" | "unmarked" | "unknown";

type StructuralEvent = Readonly<Pick<Choice, "calls" | "results" | "complete">> & { notice?: string };

function correlated(calls: Choice["calls"], results: Choice["results"]): boolean {
	if (calls.length !== results.length) return false;
	const pending = new Map<string, string>();
	for (const { id, name } of calls) {
		if (!id || pending.has(id)) return false;
		pending.set(id, name);
	}
	for (const { callId, name } of results) {
		if (!callId || pending.get(callId) !== name) return false;
		pending.delete(callId);
	}
	return pending.size === 0;
}

export function structuralMatch(
	e: Expectation,
	{ calls, results, complete, notice }: StructuralEvent,
): StructuralMatch {
	if (e.rareCritical || (!calls.length && !notice) || !e.field?.({ calls, notice })) return "unmatched";
	if (e.fieldEvidence === "call") return e.check({ calls, results: [] }) === true ? "marked" : "unmarked";
	if (!complete || !correlated(calls, results)) return "unknown";
	return e.check({ calls, results }) === true ? "marked" : "unmarked";
}

export type Route = "feature" | "by-hand" | "mixed" | "none" | "unknown";

export function route(check: boolean | null | undefined, alternative?: boolean | null): Route {
	if (check == null) return "unknown";
	if (check) return alternative === true ? "mixed" : "feature";
	if (alternative == null) return "unknown";
	return alternative ? "by-hand" : "none";
}

function exampleChoice(calls: readonly Call[], replies: Expectation["replies"]): Pick<Choice, "calls" | "results"> {
	const offsets = new Map<string, number>();
	const identified = calls.map((call, index) => ({ ...call, id: call.id ?? `example-${index + 1}` }));
	const results = identified.flatMap(({ name, id }) => {
		const offset = offsets.get(name) ?? 0;
		offsets.set(name, offset + 1);
		const reply = replies?.[name]?.[offset];
		return reply ? [{ name, callId: id, text: reply.text, error: reply.error === true }] : [];
	});
	return { calls: identified, results };
}

export function defineExpectations(items: Expectation[]): Expectation[] {
	const ids = new Set<string>();
	for (const e of items) {
		if (!/^[a-z][a-z0-9-]{0,63}$/.test(e.id) || ids.has(e.id)) throw new Error("Invalid or repeated expectation ID");
		ids.add(e.id);
		const positive = exampleChoice(e.examples[0], e.replies);
		const negative = exampleChoice(e.examples[1], e.replies);
		if (e.check(positive) !== true || e.check(negative) !== false) {
			throw new Error(`Examples disagree with check: ${e.id}`);
		}
		if (e.alternative === undefined && e.alternativeExample === undefined) continue;
		const alternative = e.alternativeExample && exampleChoice(e.alternativeExample, e.replies);
		if (
			!alternative ||
			!e.alternative ||
			e.alternative(negative) !== false ||
			e.alternative(alternative) !== true ||
			e.check(alternative) !== false
		) {
			throw new Error(`Examples disagree with alternative: ${e.id}`);
		}
	}
	return items;
}
