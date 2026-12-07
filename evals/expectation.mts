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
	tools: string[];
	sections?: Record<string, string>;
	replies?: Record<string, { text: string; error?: boolean }[]>;
	check: (choice: Readonly<Pick<Choice, "calls" | "results">>) => boolean;
	/** Outcome evidenced by a scripted reply; null when the choice shows no outcome. */
	outcome?: (choice: Readonly<Pick<Choice, "calls" | "results">>) => boolean | null;
	examples: [Call[], Call[]];
	field?: (event: { calls: readonly Call[]; notice?: string }) => boolean;
	rareCritical?: boolean;
	category?: "workaround";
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
		const [positive, negative] = e.examples;
		if (e.check(exampleChoice(positive, e.replies)) !== true || e.check(exampleChoice(negative, e.replies)) !== false) {
			throw new Error(`Examples disagree with check: ${e.id}`);
		}
	}
	return items;
}
